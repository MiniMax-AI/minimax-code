import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { spawn } from 'node:child_process';
import { redactSecretText } from '@mavis/shared/logging/redact-log-secret';
import { z } from 'zod';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ContentBlock,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import { attachmentDisplayName } from '../../../infra/file/assets-store.js';
import {
  HarnessError,
  type ExternalTurn,
  type DriverResult,
  type HarnessOptions,
} from '../contracts.js';
import {
  acpCommand,
  assistantFor,
  driverEnvironment,
  verifyAssistant,
  type Command,
  type AcpSpec,
  type Assistant,
} from './catalog.js';
import { readEnvironment } from './custom-acp.js';
import { assistantPrompts } from '../messages.js';
import { localLaunch } from './discovery.js';
import { stage, webhookDispatchErrors } from './bundled.js';
import { classifyDriverFailure } from './errors.js';
import { processTree } from './process.js';

// codex-acp 的 configOptions 会包含本机曾选过的模型，只有 models 是当前可用清单。
const sessionModels = z.object({
  models: z.object({
    currentModelId: z.string(),
    availableModels: z.array(z.object({ modelId: z.string() })),
  }),
});

const modelDefault = z.object({ provider: z.string().min(1), model: z.string().min(1) });

// Cordis 的用户级设置覆盖 profile。只取模型标识，配置文件内容不进入任务、日志或问卷。
async function preferredModel(artifact: Extract<AcpSpec['artifact'], { kind: 'local_binary' }>) {
  const pref = artifact.modelPreference;
  if (!pref) return;
  const home =
    driverEnvironment()[`${artifact.binary.toUpperCase()}_HOME`] ??
    path.join(homedir(), `.${artifact.binary}`);
  if (!path.isAbsolute(home)) return;
  for (const dir of [home, path.join(home, 'profiles', pref.profile)]) {
    try {
      const raw = await readFile(path.join(dir, 'cordis.patch.yml'), 'utf8');
      const entries = parse(raw, { logLevel: 'silent', maxAliasCount: 0 });
      if (!Array.isArray(entries)) continue;
      const config = entries.reverse().find((row) => row?.id === pref.entry)?.config;
      if (!config) continue;
      if (modelDefault.safeParse(config).success)
        return JSON.stringify([config.provider, config.model]);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
  }
}

type Session = Awaited<ReturnType<ClientSideConnection['loadSession']>>;
type Models = z.infer<typeof sessionModels>['models'];

async function chooseModel(
  options: { name: string; value: string }[],
  turn: ExternalTurn,
  available?: Models,
  preferred?: string,
) {
  const allowed = new Set(available?.availableModels.map((m) => m.modelId));
  const models = options.filter((m) => !available || allowed.has(m.value));
  if (!models.length) throw new HarnessError('model_unavailable');
  if (preferred && models.some((m) => m.value === preferred)) return preferred;
  const prompts = assistantPrompts();
  const choice = await turn.permission(
    available ? prompts.unsupportedModel : prompts.chooseModel,
    models.map((m) => ({ optionId: m.value, name: m.name, kind: 'model' })),
  );
  if (!choice || !models.some((m) => m.value === choice)) throw new HarnessError('cancelled');
  return choice;
}

function modelOptionsOf(session: Session) {
  const modelOption = session.configOptions?.find((o) => o.category === 'model');
  if (modelOption?.type !== 'select') return undefined;
  const options = modelOption.options.flatMap((o) =>
    'value' in o ? [o] : o.options.map((m) => ({ ...m, name: `${m.name} · ${o.name}` })),
  );
  return { modelOption, options };
}

function hasValidDefaultModel(
  available: Models | undefined,
  select: ReturnType<typeof modelOptionsOf>,
) {
  const currentListed =
    !select ||
    (Boolean(select.modelOption.currentValue) &&
      select.options.some((m) => m.value === select.modelOption.currentValue));
  if (!currentListed) return false;
  return (
    !available || available.availableModels.some((v) => v.modelId === available.currentModelId)
  );
}

async function ensureModel(
  { session, id: sessionId }: { session: Session; id: string },
  connection: ClientSideConnection,
  turn: ExternalTurn,
  artifact?: AcpSpec['artifact'],
) {
  const available = sessionModels.safeParse(session).data?.models;
  const usePreference = artifact?.kind === 'local_binary' && artifact.modelPreference;
  const select = modelOptionsOf(session);
  if (!usePreference && hasValidDefaultModel(available, select)) return;
  if (!select) throw new HarnessError('model_unavailable');
  const preferred = usePreference ? await preferredModel(artifact) : undefined;
  const choice = await chooseModel(select.options, turn, available, preferred);
  if (choice === select.modelOption.currentValue) return;
  turn.signal.throwIfAborted();
  const result = await connection.setSessionConfigOption({
    sessionId,
    configId: select.modelOption.id,
    value: choice,
  });
  if (
    !result.configOptions.some((o) => o.id === select.modelOption.id && o.currentValue === choice)
  )
    throw new HarnessError('model_unavailable');
}

function checkBinding(spec: Assistant, turn: ExternalTurn) {
  const { binding } = turn;
  const paid = spec.capabilities.some((c) => c === 'per_request');
  if (
    spec.driver !== 'acp' ||
    binding.harnessId !== spec.harnessId ||
    paid !== binding.capabilities.includes('per_request') ||
    (binding.pinnedDriverVersion !== spec.version && !(turn.resumeWait && paid))
  )
    throw new HarnessError('driver_mismatch');
  if (paid && !binding.targetRef) throw new HarnessError('target_required');
}

function classifyAcpFailure(text: string, code?: number, paid?: boolean) {
  if (paid) {
    const specific = webhookDispatchErrors.find((reason) => text.split(/\W+/).includes(reason));
    if (specific) return specific;
    if (text.includes('app_not_running')) return 'app_not_running';
  }
  if (code === RequestError.authRequired().code) return 'cli_login';
  return classifyDriverFailure(text);
}

function acpError(error: unknown, paid: boolean, stderr = ''): never {
  if (error instanceof HarnessError) throw error;
  if (error instanceof RequestError) {
    const detail = [
      error.message,
      typeof error.data === 'string' ? error.data : JSON.stringify(error.data ?? ''),
      stderr,
    ].join(' ');
    throw new HarnessError(
      classifyAcpFailure(detail, error.code, paid) ?? (paid ? 'unconfirmed' : 'provider_error'),
    );
  }
  const fromStderr = stderr ? classifyAcpFailure(stderr, undefined, paid) : undefined;
  if (fromStderr) throw new HarnessError(fromStderr);
  throw error;
}

export async function runAcp(options: HarnessOptions, turn: ExternalTurn) {
  const { binding } = turn;
  const spec = assistantFor(options, binding.pluginId);
  verifyAssistant(options, spec);
  const config = 'builtin' in spec ? undefined : spec.manifest?.driver.preferred;
  checkBinding(spec, turn);
  const staged =
    config?.artifact.kind === 'bundled_adapter' ? await stage(options, spec) : undefined;
  try {
    let command: Command | undefined;
    if ('local' in spec && spec.local)
      command = await localLaunch(spec.local, await readEnvironment(spec.local));
    else if (staged) command = { file: process.execPath, args: [staged.entry] };
    else command = await acpCommand(options.dataDir, spec);
    if (!command) throw new HarnessError('driver_mismatch');
    verifyAssistant(options, spec);
    return await runAcpCommand(
      { ...command, args: [...command.args, ...(config?.args ?? [])] },
      turn,
      config,
    );
  } catch (error) {
    acpError(error, binding.capabilities.includes('per_request'));
  } finally {
    await staged?.close();
  }
}

function initialize(connection: ClientSideConnection) {
  return connection.initialize({
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: 'minimax-code', version: '1.0.0' },
  });
}

export async function testAcp(command: Command, cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(command.file, command.args, {
    cwd,
    env: driverEnvironment(command),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const tree = processTree(child);
  const cancel = () => {
    tree.stop();
  };
  const timeout = setTimeout(cancel, 15000);
  const failed = new Promise<never>((_, reject) => {
    const fail = () => reject(new HarnessError('acp_failed'));
    child.once('error', fail);
    child.once('exit', fail);
    child.stdin.on('error', fail);
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const connection = new ClientSideConnection(
      () => ({
        async sessionUpdate() {},
        async requestPermission() {
          return { outcome: { outcome: 'cancelled' as const } };
        },
      }),
      ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ),
    );
    const result = await Promise.race([initialize(connection), failed]);
    if (result.protocolVersion !== PROTOCOL_VERSION) throw new HarnessError('acp_failed');
    return !!(
      result.agentCapabilities?.loadSession || result.agentCapabilities?.sessionCapabilities?.resume
    );
  } catch {
    throw new HarnessError('acp_failed');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
    await tree.finish();
    child.stdin.end();
  }
}

function missingSession(error: unknown) {
  return (
    error instanceof RequestError &&
    error.code !== RequestError.authRequired().code &&
    (error.code === RequestError.resourceNotFound().code ||
      /unknown session|session[_ -]not[_ -]found|session .+ (?:not found|does not exist)/i.test(
        error.message,
      ))
  );
}

async function openSession(connection: ClientSideConnection, turn: ExternalTurn) {
  const { cwd, binding, signal } = turn;
  const result = await initialize(connection);
  signal.throwIfAborted();
  const caps = result.agentCapabilities;
  const canResume = caps?.loadSession || caps?.sessionCapabilities?.resume;
  // 不支持恢复的计费插件通过 dispatchId 查询原单，另开 ACP 会话不会重发正文。
  const standalone = binding.capabilities.includes('per_request') && !canResume;
  const id = standalone ? undefined : binding.externalThreadId;
  if (!id) {
    const session = await connection.newSession({ cwd, mcpServers: [] });
    if (!standalone) turn.thread(session.sessionId);
    return { id: session.sessionId, session };
  }
  if (!canResume) throw new HarnessError('followup_unsupported');
  try {
    const params = { sessionId: id, cwd, mcpServers: [] };
    const session = caps?.loadSession
      ? await connection.loadSession(params)
      : await connection.resumeSession(params);
    return { id, session };
  } catch (error) {
    if (missingSession(error)) throw new HarnessError('session_not_found');
    throw error;
  }
}

// 固定版本 Codex 的编辑操作标题可能只有「Edit files」，目标文件在 locations 中。
// 只展示协议给用户的标题和路径，避免把 rawInput、文件差异或凭据写入问卷。
function permissionQuestion(tool: ToolCallUpdate) {
  const title = tool.title?.trim();
  const paths = [...new Set(tool.locations?.map((item) => item.path.trim()).filter(Boolean))];
  const action = title || (paths.length && tool.kind && tool.kind !== 'other' ? tool.kind : '');
  if (!action) return;
  return redactSecretText([action, ...paths].join('\n'));
}

function stepFinished(status?: string | null) {
  if (status === 'completed') return true;
  if (status === 'failed') return false;
  return undefined;
}

async function runAcpCommand(
  command: Command,
  turn: ExternalTurn,
  config?: AcpSpec,
): Promise<DriverResult> {
  const { signal, binding, cwd } = turn;
  signal.throwIfAborted();
  const child = spawn(command.file, command.args, {
    cwd,
    env: driverEnvironment(command),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const tree = processTree(child);
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-8192);
  });
  const opened = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', () => reject(new HarnessError('driver_unavailable_before_start')));
  });
  // 后代可能仍持有 stdout；父进程退出必须独立于 SDK 的管道关闭结束当前请求。
  const exited = new Promise<never>((_, reject) => {
    const disconnected = () => reject(new Error('ACP connection closed'));
    child.once('exit', disconnected);
    child.stdin.once('error', disconnected);
  });
  const wait = <T>(operation: Promise<T>) => Promise.race([operation, exited]);
  const paid = binding.capabilities.includes('per_request');
  const questionnaires = new AbortController();
  const permissionSignal = AbortSignal.any([signal, questionnaires.signal]);
  const pendingPermissions = new Set<Promise<string | undefined>>();
  const permission: ExternalTurn['permission'] = async (question, options) => {
    if (permissionSignal.aborted) return undefined;
    const operation = turn.permission(question, options, permissionSignal);
    pendingPermissions.add(operation);
    try {
      const choice = await operation;
      return permissionSignal.aborted ? undefined : choice;
    } finally {
      pendingPermissions.delete(operation);
    }
  };
  let current = '';
  let received = false;
  let hasAnswer = false;
  let noticeOnly = false;
  let replaying = true;
  let pending = Promise.resolve();
  let projectionError: unknown;
  const accept = () => {
    if (!received) {
      turn.accepted(paid ? turn.request.dispatchId : current);
      received = true;
    }
  };
  const enqueue = async (previous: Promise<void>, write: () => Promise<void>) => {
    try {
      await previous;
      if (!projectionError) await write();
    } catch (error) {
      projectionError = error;
      tree.stop();
    }
  };
  const updates = (write: () => Promise<void>) => {
    pending = enqueue(pending, write);
    return pending;
  };
  const answer = async (text: string, messageId?: string | null) => {
    // Codex ACP 把配置告警作为无 messageId 的通知发来。它既不是回答也不代表完成。
    if (config?.requireMessageId && !messageId) {
      if (!/^(?:Config warning|Warning): /.test(text)) noticeOnly = true;
      return;
    }
    if (text.trim()) hasAnswer = true;
    accept();
    await updates(() => turn.text(text));
  };
  await wait(opened);
  child.stdin.on('error', tree.stop);
  const skip = (sessionId: string) => replaying || sessionId !== current || signal.aborted;
  const toolStarted = async (update: {
    toolCallId: string;
    title: string;
    status?: string | null;
  }) => {
    if (paid && update.toolCallId !== turn.request.dispatchId) {
      projectionError = new HarnessError('receipt_mismatch');
      tree.stop();
      return;
    }
    accept();
    if (!paid)
      await updates(() => turn.step(update.toolCallId, update.title, stepFinished(update.status)));
  };
  const connection = new ClientSideConnection(
    () => ({
      async sessionUpdate({ sessionId, update }) {
        if (skip(sessionId)) return;
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          await answer(update.content.text, update.messageId);
        } else if (update.sessionUpdate === 'tool_call') {
          await toolStarted(update);
        } else if (
          update.sessionUpdate === 'tool_call_update' &&
          (update.status === 'completed' || update.status === 'failed')
        ) {
          await updates(() =>
            turn.step(update.toolCallId, update.title ?? '', stepFinished(update.status)),
          );
        }
      },
      async requestPermission({ sessionId, toolCall, options }) {
        if (skip(sessionId)) return { outcome: { outcome: 'cancelled' as const } };
        accept();
        await pending;
        const question = permissionQuestion(toolCall);
        if (!question) return { outcome: { outcome: 'cancelled' as const } };
        const optionId = await permission(question, options);
        if (!optionId || signal.aborted || !options.some((o) => o.optionId === optionId))
          return { outcome: { outcome: 'cancelled' as const } };
        return { outcome: { outcome: 'selected' as const, optionId } };
      },
    }),
    ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  let kill: ReturnType<typeof setTimeout> | undefined;
  const cancel = async () => {
    kill = setTimeout(tree.stop, 1000);
    kill.unref();
    if (!current) return;
    try {
      await connection.cancel({ sessionId: current });
    } catch {
      tree.stop();
    }
  };
  let cancellation: Promise<void> | undefined;
  const abort = () => {
    cancellation ??= cancel();
  };
  signal.addEventListener('abort', abort, { once: true });
  const setupTimer = setTimeout(tree.stop, 45_000);
  setupTimer.unref();
  try {
    signal.throwIfAborted();
    const isNew = !turn.binding.externalThreadId;
    const openedSession = await wait(openSession(connection, turn));
    current = openedSession.id;
    signal.throwIfAborted();
    clearTimeout(setupTimer);
    await wait(
      ensureModel(
        openedSession,
        connection,
        { ...turn, permission },
        isNew ? config?.artifact : undefined,
      ),
    );
    signal.throwIfAborted();
    replaying = false;
    const reply = await wait(sendPrompt(connection, current, turn));
    await pending;
    if (projectionError) throw projectionError;
    signal.throwIfAborted();
    return finishPrompt(reply, turn, { hasAnswer, noticeOnly }, accept);
  } catch (error) {
    signal.throwIfAborted();
    return acpError(error, paid, stderr);
  } finally {
    clearTimeout(setupTimer);
    if (kill) clearTimeout(kill);
    signal.removeEventListener('abort', abort);
    // permission 的 finally 会持久化问卷过期并发布状态；故障回报必须等待这段清理。
    questionnaires.abort();
    await Promise.allSettled(pendingPermissions);
    await tree.finish();
    child.stdin.end();
  }
}

async function sendPrompt(connection: ClientSideConnection, current: string, turn: ExternalTurn) {
  const { binding } = turn;
  const paid = binding.capabilities.includes('per_request');
  const prompt: ContentBlock[] = [{ type: 'text', text: turn.prompt }];
  for (const file of turn.request.attachments) {
    prompt.push({
      type: 'resource_link',
      uri: pathToFileURL(file).href,
      name: attachmentDisplayName(file),
    });
  }
  const meta = paid
    ? {
        mcode: {
          targetRef: binding.targetRef,
          dispatchId: turn.request.dispatchId,
          resumeWait: turn.resumeWait,
          ...(turn.resumeWait ? { afterText: turn.request.resultText ?? '' } : {}),
        },
      }
    : undefined;
  if (paid && !turn.resumeWait) turn.sentToBridge();
  return connection.prompt({
    sessionId: current,
    prompt,
    ...(meta ? { _meta: meta } : {}),
  });
}

function finishPrompt(
  reply: Awaited<ReturnType<ClientSideConnection['prompt']>>,
  turn: ExternalTurn,
  answer: { hasAnswer: boolean; noticeOnly: boolean },
  accept: () => void,
): DriverResult {
  const paid = turn.binding.capabilities.includes('per_request');
  let { hasAnswer } = answer;
  if (reply.stopReason === 'cancelled') throw new HarnessError('cancelled');
  if (paid) {
    const status = z
      .object({ mcode: z.object({ status: z.enum(['done', 'need_input', 'unconfirmed']) }) })
      .parse(reply._meta).mcode.status;
    if (status !== 'done') return { phase: 'unconfirmed', reason: status };
    if (turn.resumeWait && turn.request.resultText) hasAnswer = true;
  }
  accept();
  if (answer.noticeOnly && !hasAnswer) throw new HarnessError('provider_error');
  if (!hasAnswer) return { phase: 'unconfirmed', reason: 'empty_reply' };
  return reply.stopReason === 'end_turn'
    ? { phase: 'completed' }
    : { phase: 'unconfirmed', reason: reply.stopReason };
}
