import { RuntimeEventStatus } from '@mavis/agent-core/protocol';
import type { AgentHost, AgentHostTurnOutcome, HostEventPorts } from '@mavis/harness';
import { HarnessError, type HostInput, type ExternalTurn, type DriverResult } from './contracts.js';
import { runAcp } from './drivers/acp.js';
import { webhookConfigErrors } from './drivers/bundled.js';
import { runCli } from './drivers/cli.js';
import { assistantFor, checkTask } from './drivers/catalog.js';

import { ExternalEvents } from './events.js';
import { assistantPrompts, failureMessage } from './messages.js';
import type { ExternalHarnessService } from './external-harness.service.js';
import { canWait, promptHash, type Binding, type Dispatch } from './ledger.js';

interface Ports {
  session(id: string): Promise<{ agentName: string; workspaceDir: string } | undefined | null>;
  permission(input: {
    sessionId: string;
    turnId: string;
    agentName: string;
    signal: AbortSignal;
    title: string;
    question: string;
    options: Parameters<ExternalTurn['permission']>[1];
  }): Promise<string | undefined>;
}

export function withExternalHarness(
  host: AgentHost,
  service: ExternalHarnessService,
  events: HostEventPorts,
  ports: Ports,
): AgentHost {
  return {
    run(input) {
      const binding = service.ledger.binding(input.lease.sessionId);
      if (!binding) return host.run(input);
      const delivery = new ExternalEvents(events, input, service.options.nowMs);
      const signal = service.connections.operationSignal(binding.pluginId, input.lease.signal);
      return new ExternalRun({ service, binding, input, events: delivery, ports, signal }).run();
    },
    async compact(input) {
      if (service.ledger.binding(input.lease.sessionId))
        return { status: 'unchanged', reason: 'nothing-to-compact' };
      return host.compact(input);
    },
  };
}

function externalFiles(input: HostInput) {
  return (input.request.input.attachments ?? []).map((file) => {
    // desktopPath 是可变化的来源。和普通会话一样，只发送提交时登记的副本。
    if (!file.filePath || file.error) throw new HarnessError('external_attachment_refused');
    return file.filePath;
  });
}

function checkSource({ request }: HostInput) {
  const { input, provenance } = request;
  if (
    request.executionMode === 'continuation' ||
    input.channelContext ||
    input.queuedMessages?.length ||
    provenance.sourceContext?.remoteControl ||
    input.origin?.kind === 'background-task-terminal' ||
    input.origin?.remote
  ) {
    throw new HarnessError('explicit_request_required');
  }
}

interface RunContext {
  signal: AbortSignal;
  service: ExternalHarnessService;
  binding: Binding;
  input: HostInput;
  events: ExternalEvents;
  ports: Ports;
}

interface PreparedDispatch {
  row: Dispatch;
  resumeWait: boolean;
  prompt: string;
}

// Bunny 追问必须在 assignment_send 已登记。只有本机用户能在原会话中直接追加新请求。
function localRequest({ input, service, binding }: RunContext, prompt: string, latest: Dispatch) {
  const { userMessageId, provenance } = input.request;
  if (
    provenance.source !== 'api' ||
    input.request.input.origin ||
    !userMessageId ||
    // 本机消息出队时，Bunny 可能已登记排在它之后的追问。只有首发未开始时才需阻止插队。
    (latest.phase === 'pre_submit' && !service.ledger.hasStarted(binding.sessionId))
  )
    throw new HarnessError('explicit_request_required');
  service.checkFollowUp(binding);
  const files = externalFiles(input);
  if (binding.capabilities.includes('per_request') && files.length)
    throw new HarnessError('unsupported_capability');
  const row = service.ledger.followUp(binding, userMessageId, prompt, files);
  if (!row) throw new HarnessError('already_dispatched');
  return row;
}

function resolveDispatch(context: RunContext): PreparedDispatch {
  const { service, binding, input } = context;
  checkSource(input);
  const { request } = input;
  const { sessionId } = binding;
  // 排队再次投递时，运行时有新的回执号。仍须精确匹配原单，不能仅凭正文相同就外发。
  const id = request.queuedClientRequestId ?? request.clientRequestId;
  if (id?.startsWith('pa-wait-'))
    return waitRequest(binding, service.ledger.latest(sessionId, 'submitted'), id);
  const latest = service.ledger.latest(sessionId);
  if (!latest) throw new HarnessError('external_binding_missing');
  const prompt = request.input.text.trim();
  if (!prompt) throw new HarnessError('external_prompt_required');
  const reserved = id ? service.ledger.get(sessionId, id) : undefined;
  const row = reserved ?? localRequest(context, prompt, latest);
  return preparedRequest(row, binding, prompt);
}

function preparedRequest(
  row: Dispatch | undefined,
  binding: Binding,
  prompt: string,
): PreparedDispatch {
  if (!row || row.pluginId !== binding.pluginId || row.promptHash !== promptHash(prompt))
    throw new HarnessError('dispatch_mismatch');
  if (row.phase === 'failed' && row.errorCode === 'disabled') throw new HarnessError('disabled');
  if (row.phase !== 'pre_submit') throw new HarnessError('already_dispatched');
  return { row, resumeWait: false, prompt };
}

function waitRequest(binding: Binding, row: Dispatch | undefined, id: string): PreparedDispatch {
  if (!row || !id.startsWith(`pa-wait-${row.dispatchId}-`) || !canWait(binding, row))
    throw new HarnessError('cannot_resume_wait');
  return { row, resumeWait: true, prompt: '' };
}

const knownFailures = new Set([
  ...webhookConfigErrors,
  'webhook_unreadable',
  'provider_error',
  'cli_login',
  'cli_missing',
  'cli_start_failed',
  'cli_model',
  'cli_account',
  'attachments_unsupported',
  'model_unavailable',
  'app_not_running',
  'driver_mismatch',
  'driver_unavailable_before_start',
  'session_not_found',
  'followup_unsupported',
  'not_installed',
]);

function failurePhase(mayHaveSent: boolean, cancelled: boolean, code: string) {
  if (!mayHaveSent) return 'failed';
  if (cancelled) return 'cancelled';
  return knownFailures.has(code) ? 'failed' : 'unknown';
}

function classifyCaughtRunError(error: unknown, signal: AbortSignal) {
  const cancelled = signal.aborted || (error instanceof HarnessError && error.code === 'cancelled');
  if (error instanceof HarnessError) return { code: error.code, cancelled };
  const abortReason = signal.aborted ? signal.reason : undefined;
  if (abortReason instanceof HarnessError) return { code: abortReason.code, cancelled };
  return { code: cancelled ? 'cancelled' : 'driver_unavailable', cancelled };
}

// 取证失败不能改变请求的认领、外发或最终结果。缺少快照由回报时明确说明。
async function observe<T>(action: () => Promise<T> | undefined) {
  try {
    return await action();
  } catch {
    return undefined;
  }
}

class ExternalRun {
  private dispatch?: PreparedDispatch;
  private assistantName = '外部助手';
  private claimed = false;
  private mayHaveSent = false;

  constructor(private readonly context: RunContext) {}

  async run(): Promise<AgentHostTurnOutcome> {
    const { events, signal } = this.context;
    let result: DriverResult;
    try {
      await events.status(RuntimeEventStatus.RUNNING);
      this.dispatch = resolveDispatch(this.context);
      result = await this.execute(this.dispatch);
    } catch (error) {
      const { code, cancelled } = classifyCaughtRunError(error, signal);
      await this.recordFailure(code, cancelled, events.resultText);
      await events.flush(cancelled ? 'aborted' : false);
      if (cancelled) {
        await events.status(RuntimeEventStatus.ABORTED);
        return { status: 'aborted' };
      }
      result = { phase: 'unconfirmed', reason: code };
    }
    if (result.phase === 'completed') {
      await events.status(RuntimeEventStatus.COMPLETED);
      return { status: 'completed' };
    }
    const reason = result.reason ?? 'unconfirmed';
    const message = failureMessage(reason, this.assistantName);
    await events.status(RuntimeEventStatus.FAILED, message);
    return { status: 'failed', error: new HarnessError(reason, message) };
  }

  // 普通回复从会话消息读取。只有继续等待需要跨轮次拼接回复。
  private cumulativeReply(text: string) {
    return this.context.binding.capabilities.includes('resume_wait') ? text : null;
  }

  private recordAttemptFailure(code: string, cancelled: boolean) {
    if (cancelled) return;
    const { binding, service } = this.context;
    if (binding.targetRef && webhookConfigErrors.includes(code))
      service.connections.invalidateTarget(binding.pluginId, binding.targetRef);
    if (['cli_login', 'cli_model', 'cli_account'].includes(code))
      service.connections.recordAttempt(binding.pluginId, code);
  }

  private async recordFailure(code: string, cancelled: boolean, partial: string) {
    if (!this.dispatch || code === 'already_dispatched') return;
    this.recordAttemptFailure(code, cancelled);
    const { ledger, options } = this.context.service;
    const { row, resumeWait } = this.dispatch;
    const errorCode = code === 'cancelled' ? null : code;
    if (resumeWait) {
      // 等待失败或取消也会结束新的轮次，回报要能按该轮次取到此前的全部答复。
      ledger.saveWait(row, this.context.input.lease.turnId, partial, {
        phase: cancelled ? 'cancelled' : 'unconfirmed',
        ...(errorCode ? { reason: errorCode } : {}),
      });
      return;
    }
    ledger.transition(
      row.dispatchId,
      this.claimed ? ['sending', 'accepted'] : ['pre_submit'],
      failurePhase(this.mayHaveSent, cancelled, code),
      { errorCode, resultText: this.cumulativeReply(partial) },
    );
    if (!this.claimed) await options.clearPendingStart(row.sessionId);
  }

  private async start(
    { row, resumeWait }: PreparedDispatch,
    permission: ExternalTurn['permission'],
  ) {
    const { service, binding, input, signal } = this.context;
    const { turnId, sessionId } = input.lease;
    signal.throwIfAborted();
    if (resumeWait) {
      const request = service.ledger.beginWait(row, turnId);
      if (!request) throw new HarnessError('cannot_resume_wait');
      return request;
    }
    const attachments = externalFiles(input);
    await service.checkFiles(binding.pluginId, attachments, row);
    if (binding.capabilities.includes('per_request') && input.request.provenance.source === 'api') {
      const prompts = assistantPrompts();
      const choice = await permission(prompts.confirm(this.assistantName), [
        { optionId: 'stop', kind: 'reject_once', name: prompts.cancel },
        { optionId: 'send', kind: 'allow_once', name: prompts.send },
      ]);
      if (choice !== 'send') throw new HarnessError('cancelled');
    }
    signal.throwIfAborted();
    if (!service.available(binding.pluginId)) throw new HarnessError('disabled');
    input.beforeCapabilityCapture?.();
    const claimed = service.ledger.claim({ ...row, attachments }, turnId);
    if (!claimed) throw new HarnessError('already_dispatched');
    this.claimed = true;
    // Grok 认领后还要检查应用、校验插件。把请求交给插件后才可能产生费用。
    this.mayHaveSent = !binding.capabilities.includes('per_request');
    await service.options.clearPendingStart(sessionId);
    return claimed;
  }

  private async beginObservation(turn: ExternalTurn) {
    const { input, binding, service, signal } = this.context;
    if (
      turn.resumeWait ||
      !binding.capabilities.includes('workdir') ||
      input.request.provenance.source !== 'communication'
    )
      return undefined;
    const { sessionId, turnId } = input.lease;
    const finish = await observe(() => service.observeWorkdir?.(sessionId, turnId, turn.cwd));
    signal.throwIfAborted();
    if (!service.available(binding.pluginId)) throw new HarnessError('disabled');
    return finish;
  }

  private async execute(dispatch: PreparedDispatch): Promise<DriverResult> {
    const { row, prompt, resumeWait } = dispatch;
    const { service, binding, input, events, ports, signal } = this.context;
    const { turnId, sessionId } = input.lease;
    const { ledger, options } = service;
    signal.throwIfAborted();
    await service.connections.marketplace.load(binding.pluginId);
    const spec = assistantFor(options, binding.pluginId);
    this.assistantName = spec.name;
    signal.throwIfAborted();
    if (!service.available(spec.pluginId)) throw new HarnessError('disabled');
    if (binding.driverKind !== spec.driver) throw new HarnessError('driver_mismatch');
    const session = await ports.session(sessionId);
    if (!session) throw new HarnessError('session_not_found');
    const permission: ExternalTurn['permission'] = async (question, choices, overrideSignal) => {
      const activeSignal = overrideSignal ?? signal;
      const choice = await ports.permission({
        sessionId,
        turnId,
        signal: activeSignal,
        agentName: session.agentName,
        title: spec.name,
        question,
        options: choices,
      });
      return !activeSignal.aborted && service.available(binding.pluginId) ? choice : undefined;
    };
    checkTask(spec, prompt);
    const request = await this.start(dispatch, permission);
    const { dispatchId } = row;
    const turn: ExternalTurn = {
      binding,
      request,
      prompt,
      cwd: session.workspaceDir,
      signal,
      resumeWait,
      sentToBridge: () => {
        this.mayHaveSent = true;
      },
      accepted: (ref) => {
        if (!resumeWait)
          ledger.transition(dispatchId, ['sending'], 'accepted', { externalRef: ref });
      },
      thread: (id) => ledger.thread(sessionId, id),
      text: (delta) => {
        if (resumeWait && !ledger.saveWait(row, turnId, events.resultText + delta))
          throw new HarnessError('dispatch_mismatch');
        return events.text(delta);
      },
      step: (id, title, finished) => events.step(id, title, finished),
      permission,
    };
    const driver = spec.driver === 'acp' ? runAcp : runCli;
    const finishObservation = await this.beginObservation(turn);
    signal.throwIfAborted();
    const result = await driver(options, turn);
    signal.throwIfAborted();
    if (result.phase === 'completed') service.connections.recordAttempt(spec.pluginId, 'ready');
    await this.saveResult(dispatch, result);
    if (result.phase === 'completed' && finishObservation) await observe(finishObservation);
    return result;
  }

  private async saveResult({ row, resumeWait }: PreparedDispatch, result: DriverResult) {
    const {
      input,
      events,
      service: { ledger },
    } = this.context;
    const { turnId } = input.lease;
    // 一次继续等待只展示新增片段，任务回报和下一次等待都要保留完整答案。
    const delta = await events.flush(result.phase === 'completed');
    const saved = resumeWait
      ? ledger.saveWait(row, turnId, delta, result)
      : ledger.transition(row.dispatchId, ['sending', 'accepted'], result.phase, {
          turnId,
          resultText: this.cumulativeReply(delta),
          errorCode: result.reason ?? null,
        });
    if (!saved) throw new HarnessError('dispatch_mismatch');
  }
}
