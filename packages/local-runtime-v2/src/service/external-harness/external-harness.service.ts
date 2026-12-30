import { randomUUID } from 'node:crypto';
import { labelAssistantTargets } from '@mavis/shared/bunny-assistant-targets';
import type {
  BunnyExternalAssistant,
  ManageBunnyExternalAssistantReq,
  ManageBunnyExternalAssistantResp,
} from '@mavis/protocol/local';
import {
  dispatchAttachments,
  refusedDispatchAttachments,
} from '../../infra/conversation/dispatch-attachments.js';
import { readBunnySetting, writeBunnySetting } from '../../infra/db/bunny-store.js';
import { canShareAssetSource } from '../../infra/file/assets-store.js';
import { Connections } from './connection.js';
import { HarnessError, type Executor, type HarnessOptions } from './contracts.js';
import { assistantPrompts, failureMessage } from './messages.js';
import { isLocalAcp, localCommands } from './drivers/custom-acp.js';
import { checkTask, assistantFor, verifyAssistant, type Assistant } from './drivers/catalog.js';
import { canWait, DispatchLedger, type Dispatch, type NewBinding } from './ledger.js';

type SubmitWait = (sessionId: string, dispatchId: string, content: string) => Promise<void>;

const pendingTtl = 15 * 60_000;
const dismissedKey = 'externalHarness.dismissedConnections';
const maxDismissed = 200;

interface PendingRequest {
  pluginId: string;
  requestKey?: string;
  targetRef?: string;
  expiresAt: number;
  readonly cancellation: AbortController;
  submission?: Promise<{ sessionId: string }>;
  run(id: string, targetRef?: string): Promise<{ sessionId: string }>;
}

interface PrepareRequest {
  connectionId?: string;
  executor: Executor;
  prompt: string;
  files: readonly string[];
  requestKey?: string;
  userText: string;
  requiresWorkdir: boolean;
  resume?: PendingRequest['run'];
}

function assistantLimits(capabilities: readonly string[]) {
  if (capabilities.includes('per_request'))
    return '仅支持文字。继续等待不重发，用户在原任务确认后可另付费提问';
  return capabilities.includes('attachments') ? undefined : '不支持附件';
}

export class ExternalHarnessService {
  readonly connections: Connections;
  readonly ledger: DispatchLedger;
  private readonly unsubscribeConfig?: () => void;
  private readonly pending = new Map<string, PendingRequest>();
  private dismissedCache?: Map<string, string>;
  private rosterReady = false;
  private submitWait?: SubmitWait;
  /** 本机核对方只观察实际执行窗口，不能接触外发请求或取得重派能力。 */
  observeWorkdir?: (
    sessionId: string,
    turnId: string,
    directory: string,
  ) => Promise<(() => Promise<void>) | undefined>;

  constructor(readonly options: HarnessOptions) {
    this.connections = new Connections(options);
    this.ledger = new DispatchLedger(options.db, options.nowMs);
    let enabled = options.enabled();
    let ids = options.assistantIds();
    this.unsubscribeConfig = options.subscribeConfigChanges?.(() => {
      const previous = ids;
      const wasEnabled = enabled;
      ids = options.assistantIds();
      enabled = options.enabled();
      if (wasEnabled && !enabled) {
        this.stopAll();
        this.ledger.disableUnsent();
      } else if (enabled) {
        if (previous.length && !ids.length) {
          this.connections.stop('custom-acp');
          for (const item of localCommands(options)) this.disable(item.id);
        }
        for (const id of previous) if (!ids.includes(id)) this.disable(id);
        this.connections.marketplace.warm();
      }
    });
  }

  checkFollowUp(binding: NewBinding) {
    // 按次计费的助手通过新请求提问，不依赖原会话的恢复能力。
    if (!binding.capabilities.includes('thread') && !binding.capabilities.includes('per_request'))
      throw new HarnessError('followup_unsupported', failureMessage('followup_unsupported'));
  }

  private checkAttachmentSupport(pluginId: string, allowUninstalled: boolean) {
    const spec = assistantFor(this.options, pluginId);
    const installed = 'builtin' in spec || spec.manifest || spec.local;
    if (
      (installed || !allowUninstalled) &&
      !spec.capabilities.some((capability) => capability === 'attachments')
    )
      throw new HarnessError(
        'attachments_unsupported',
        `${spec.name} 暂不支持附件，本次请求未发送。`,
      );
  }

  async checkFiles(
    pluginId: string,
    paths: readonly string[],
    reserved?: Dispatch,
    allowUninstalled = false,
  ) {
    if (!paths.length && !reserved?.attachments.length) return;
    this.checkAttachmentSupport(pluginId, allowUninstalled && !reserved);
    // Bunny 先按来源登记，消息接纳时再按相同顺序去重、复制到任务会话。
    const sources = reserved && dispatchAttachments(reserved.attachments);
    if (sources && sources.length !== paths.length)
      throw new HarnessError('external_attachment_refused');
    const errors = await refusedDispatchAttachments(paths, {
      policy: { secrets: true, limits: true },
    });
    const allowed = (file: string, index: number) => {
      const sourcePath = sources?.[index]?.filePath;
      const expected =
        reserved && sourcePath && sourcePath !== file
          ? { sessionId: reserved.sessionId, sourcePath }
          : undefined;
      return canShareAssetSource(this.options.dataDir, file, expected);
    };
    if (errors.length || !paths.every(allowed))
      throw new HarnessError(
        'external_attachment_refused',
        '附件包含敏感文件、无法读取或超过大小限制，未发送给外部助手。',
      );
  }

  bindWait(submit: SubmitWait) {
    this.submitWait = submit;
  }

  close() {
    this.unsubscribeConfig?.();
    this.stopAll();
  }

  private stopAll() {
    this.connections.close();
    this.pending.clear();
  }

  private disable(pluginId: string) {
    this.connections.stop(pluginId);
    this.ledger.disableUnsent(pluginId);
    for (const [id, entry] of this.pending)
      if (entry.pluginId === pluginId) this.pending.delete(id);
  }

  preparationSignal(pluginId: string, connectionId?: string) {
    if (!this.connections.marketplace.configured(pluginId)) throw new HarnessError('disabled');
    const entry = connectionId ? this.pending.get(connectionId) : undefined;
    return this.connections.operationSignal(pluginId, entry?.cancellation.signal);
  }

  pendingDispatch(sessionId: string, dispatchId: string) {
    const row = this.ledger.get(sessionId, dispatchId);
    if (!row || !this.ledger.binding(sessionId)) throw new HarnessError('external_binding_missing');
    if (row.phase === 'failed' && row.errorCode === 'disabled')
      throw new HarnessError('disabled', '任务排队期间助手已停用，此任务没有发送。');
    if (row.phase !== 'pre_submit') return undefined;
    // 队列持锁期间不等网络。重启后缓存可能为空，Host 在启动驱动前检查市场。
    if (
      !this.connections.marketplace.configured(row.pluginId) ||
      !this.connections.enabledLocally(row.pluginId)
    )
      throw new HarnessError('disabled', '外部助手已停用，此任务没有发送。');
    return row;
  }

  available(pluginId: string) {
    return this.connections.available(pluginId);
  }

  list(refresh = false) {
    return this.connections.list(refresh);
  }

  private expire() {
    const time = this.options.nowMs();
    for (const [id, entry] of this.pending) if (entry.expiresAt <= time) this.pending.delete(id);
  }

  async manage(input: ManageBunnyExternalAssistantReq): Promise<ManageBunnyExternalAssistantResp> {
    const { action, pluginId } = input;
    const { marketplace } = this.connections;
    if (pluginId === 'custom-acp') return this.connections.custom(input);
    if (!marketplace.configured(pluginId)) return this.history(input);
    this.expire();
    // 恢复历史和取消请求都不需要访问市场。
    if (['connection', 'dismiss'].includes(action)) return this.connection(input);
    if (action === 'disable' || (action === 'remove_acp' && isLocalAcp(pluginId)))
      this.disable(pluginId);
    else {
      const signal = this.preparationSignal(pluginId);
      await marketplace.load(pluginId);
      signal.throwIfAborted();
      if (!marketplace.has(pluginId)) throw new HarnessError('disabled');
    }
    if (action === 'wait') return this.wait(input);
    if (action === 'resume') return this.connection(input);
    return this.connections.manage(input);
  }

  private get dismissed() {
    if (this.dismissedCache) return this.dismissedCache;
    const saved = readBunnySetting<Record<string, string>>(this.options.bunnyDb, dismissedKey);
    this.dismissedCache = new Map(
      Object.entries(saved ?? {}).filter(([, pluginId]) => typeof pluginId === 'string'),
    );
    return this.dismissedCache;
  }

  private rememberDismissed(id: string, pluginId: string) {
    this.dismissed.delete(id);
    this.dismissed.set(id, pluginId);
    while (this.dismissed.size > maxDismissed) {
      const oldest = this.dismissed.keys().next().value;
      if (oldest === undefined) break;
      this.dismissed.delete(oldest);
    }
    writeBunnySetting(this.options.bunnyDb, dismissedKey, Object.fromEntries(this.dismissed));
  }

  // 关闭执行后，历史连接卡仍能打开已经创建的任务或保留取消状态。
  private history({ action, pluginId, connectionId }: ManageBunnyExternalAssistantReq) {
    const submitted =
      action === 'connection' && connectionId && this.ledger.connected(pluginId, connectionId);
    if (submitted) return submitted;
    if (action === 'connection' && connectionId && this.dismissed.get(connectionId) === pluginId)
      throw new HarnessError('connection_dismissed');
    throw new HarnessError('disabled');
  }

  private async wait({ sessionId, pluginId }: ManageBunnyExternalAssistantReq) {
    if (!sessionId || !this.submitWait || !this.available(pluginId))
      throw new HarnessError('cannot_resume_wait');
    const binding = this.ledger.binding(sessionId);
    const row = this.ledger.latest(sessionId, 'submitted');
    if (!binding || binding.pluginId !== pluginId || !row || !canWait(binding, row))
      throw new HarnessError('cannot_resume_wait');
    await this.submitWait(sessionId, row.dispatchId, assistantPrompts().wait);
    return { sessionId };
  }

  private dismissPending(connectionId: string, pluginId: string, entry: PendingRequest) {
    // 另一窗口可能正在准备。写入派发记录前，取消只影响这一张卡。
    this.pending.delete(connectionId);
    this.rememberDismissed(connectionId, pluginId);
    entry.cancellation.abort(new HarnessError('connection_dismissed'));
    return {};
  }

  private async submitPending(entry: PendingRequest, connectionId: string, targetRef?: string) {
    if (entry.submission) return entry.submission;
    entry.submission = this.resume(entry, connectionId, targetRef ?? entry.targetRef);
    try {
      return await entry.submission;
    } finally {
      delete entry.submission;
    }
  }

  private async connection({
    action,
    pluginId,
    connectionId,
    targetRef,
  }: ManageBunnyExternalAssistantReq) {
    if (!connectionId) throw new HarnessError('connection_expired');
    const entry = this.pending.get(connectionId);
    const result = this.ledger.connected(pluginId, connectionId);
    if (result) return entry?.submission ?? result;
    if (this.dismissed.get(connectionId) === pluginId) {
      if (action === 'dismiss') return {};
      throw new HarnessError('connection_dismissed');
    }
    if (!entry || entry.pluginId !== pluginId) throw new HarnessError('connection_expired');
    if (action === 'connection') return {};
    if (action === 'dismiss') return this.dismissPending(connectionId, pluginId, entry);
    return this.submitPending(entry, connectionId, targetRef);
  }

  private async resume(entry: PendingRequest, id: string, targetRef?: string) {
    if (
      assistantFor(this.options, entry.pluginId).capabilities.some((c) => c === 'per_request') &&
      !targetRef
    )
      throw new HarnessError('target_required');
    const { sessionId } = await entry.run(id, targetRef);
    this.pending.delete(id);
    return { sessionId };
  }

  private checkConnection(input: PrepareRequest, spec: Assistant) {
    // 提交可能先等待队列。停用时失效的连接卡，重新启用后仍然无效。
    if (!input.connectionId) return;
    this.expire();
    if (this.pending.get(input.connectionId)?.pluginId !== spec.pluginId)
      throw new HarnessError('connection_expired');
  }

  private async validate(input: PrepareRequest, spec: Assistant) {
    const { executor, files, prompt } = input;
    this.checkConnection(input, spec);
    if (executor.harnessId && executor.harnessId !== spec.harnessId)
      throw new HarnessError('invalid_executor');
    if (!prompt.trim()) throw new HarnessError('external_prompt_required');

    if (!input.userText.trim())
      throw new HarnessError(
        'explicit_request_required',
        failureMessage('explicit_request_required'),
      );
    await this.checkFiles(spec.pluginId, files, undefined, true);
    if ('builtin' in spec || spec.manifest || spec.local)
      checkTask(spec, prompt, input.requiresWorkdir);
  }

  private requireConfirmation(
    input: PrepareRequest,
    spec: Assistant,
    reason: string,
    targetRef?: string,
  ): never {
    if (!input.resume || reason === 'unsupported_platform') throw new HarnessError(reason);
    this.expire();
    // 同一主对话可以并行给同一助手派多个任务。只有原请求重试时才复用原卡。
    const existing = input.requestKey
      ? [...this.pending].find(
          ([, entry]) => entry.requestKey === input.requestKey && entry.pluginId === spec.pluginId,
        )
      : undefined;
    const id = existing ? existing[0] : randomUUID();
    if (existing) {
      if (targetRef) existing[1].targetRef = targetRef;
    } else {
      this.pending.set(id, {
        requestKey: input.requestKey,
        pluginId: spec.pluginId,
        targetRef,
        expiresAt: this.options.nowMs() + pendingTtl,
        cancellation: new AbortController(),
        run: input.resume,
      });
    }
    const resolvedTargetRef = targetRef ?? existing?.[1].targetRef;
    throw Object.assign(
      new HarnessError(
        'EXTERNAL_CONNECTION_REQUIRED',
        '任务尚未发送，用户可在卡片上选择是否继续。取消或过期后不会发送。以卡片为准，不要重复派发或展示内部编号和状态码。',
      ),
      {
        connection: {
          id,
          pluginId: spec.pluginId,
          reason,
          ...(resolvedTargetRef ? { targetRef: resolvedTargetRef } : {}),
        },
      },
    );
  }

  private ensureEnabled(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.connections.marketplace.active()) throw new HarnessError('disabled');
  }

  async prepare(
    input: PrepareRequest,
    signal = this.preparationSignal(input.executor.pluginId, input.connectionId),
  ) {
    this.ensureEnabled(signal);
    await Promise.all([
      this.options.plugin.waitUntilReady?.(),
      this.connections.marketplace.load(input.executor.pluginId),
    ]);
    this.ensureEnabled(signal);
    const spec = assistantFor(this.options, input.executor.pluginId);
    if (!this.available(spec.pluginId)) throw new HarnessError('disabled');
    await this.validate(input, spec);
    const view = await this.connections.probe(spec, true);
    // 探测不占用任务写锁。排到这次创建后，才决定是否需要连接卡或允许提交。
    return () => {
      this.ensureEnabled(signal);
      this.checkConnection(input, spec);
      if (!this.available(spec.pluginId)) throw new HarnessError('disabled');
      return this.resolveAssistant(input, spec, view);
    };
  }

  private clearResolvedPending(requestKey: string | undefined, pluginId: string) {
    if (!requestKey) return;
    for (const [id, entry] of this.pending) {
      if (entry.requestKey === requestKey && entry.pluginId === pluginId) this.pending.delete(id);
    }
  }

  private matchedTarget(requestedRef: string | undefined, view: BunnyExternalAssistant) {
    return requestedRef
      ? labelAssistantTargets(view.targets ?? []).find((t) => t.ref === requestedRef)
      : undefined;
  }

  private selectTarget(input: PrepareRequest, spec: Assistant, view: BunnyExternalAssistant) {
    const matched = this.matchedTarget(input.executor.targetRef, view);
    const hintRef = matched?.ref ?? input.executor.targetRef;
    if (view.status !== 'ready' && view.reason !== 'login_unverified')
      this.requireConfirmation(input, spec, view.reason ?? view.status, hintRef);
    const target = matched?.configured ? matched : undefined;
    if (spec.capabilities.some((c) => c === 'per_request') && (input.resume || !target))
      this.requireConfirmation(input, spec, 'confirm_target', hintRef);
    return target;
  }

  private resolveAssistant(
    input: PrepareRequest,
    spec: Assistant,
    view: BunnyExternalAssistant,
  ): { binding: NewBinding; label: string } {
    // 按次计费时先由用户在卡片明确确认目标。不能用唯一已配置项代替用户选择。
    const target = this.selectTarget(input, spec, view);
    verifyAssistant(this.options, spec);
    // 就绪并获准放行后清理同一请求先前留下的连接卡，避免旧卡滞留。
    if (!input.connectionId) this.clearResolvedPending(input.requestKey, spec.pluginId);
    const label = target ? `${spec.name} · ${target.name}` : spec.name;
    return {
      label,
      binding: {
        label,
        pluginId: spec.pluginId,
        harnessId: spec.harnessId,
        targetRef: target?.ref ?? null,
        driverKind: spec.driver,
        pinnedDriverVersion: spec.version,
        capabilities: [...spec.capabilities],
      },
    };
  }

  async snapshot() {
    if (!this.connections.marketplace.active()) return '';
    // 冷启动先等本机插件恢复，后续轮次直接读内存，不等市场请求。
    if (!this.rosterReady) {
      await this.options.plugin.waitUntilReady?.();
      this.rosterReady = true;
    }
    const entries = this.connections.reminderEntries();
    if (!entries.length) return '';
    const rows = entries.map(({ spec, installed, targets }) => {
      return JSON.stringify({
        description: 'description' in spec ? spec.description : undefined,
        name: spec.name,
        plugin_id: spec.pluginId,
        status: installed ? undefined : 'not_installed',
        targets,
        limits:
          installed && spec.capabilities.length ? assistantLimits(spec.capabilities) : undefined,
      })
        .replaceAll('<', '\\u003c')
        .replaceAll('>', '\\u003e');
    });
    const route =
      'Use the latest list. Delegate via assignment_create only, never directly via MCP, skills or CLI. Check the tool result before reporting dispatch.';
    return `${route}\n<external-assistants>\n${rows.join('\n')}\n</external-assistants>`;
  }
}
