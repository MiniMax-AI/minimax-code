/**
 * 本地送审和网关模式两条 runner 路径共用的辅助函数：Pi 输入映射、终态事件、侧事件上报、
 * 撤回与中止落库。从 `local-agent-turn-runner.ts` 原样移出，行为不变。
 */
import {
  agentKindField,
  wakeField,
  type PiEventWriter,
  type RunTurnInput,
  type RunTurnResult,
} from '@mavis/agent-core/pi-turn-runner';
import {
  buildCompletedTerminalStatusEvent,
  buildAbortedTerminalStatusEvent,
} from '@mavis/agent-core/event-bridge';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import { RespDataType } from '@mavis/agent-core/protocol/agent-message';
import { RUNTIME_EVENT_SCHEMA, RuntimeEventStatus, RuntimeEventType } from '@mavis/protocol';

import type {
  LocalRuntimeTurnRunnerInput,
  LocalRuntimeTurnRunnerResult,
  LocalRuntimeTurnToolContext,
} from '../execution/executor.js';
import { turnYieldRunOptions } from '../execution/turn-execution-policy.js';
import { forwardAbortSignals, type ForwardedAbortSignal } from '../turn-yield/abort-forwarding.js';
import { isCoordinatorAgent, type AgentCoordinationConfig } from '@mavis/shared/agent-coordination';
import { nonCoordinatorBunnyToolRefusal } from './policy/mavis-moved-refusal.js';
import { deriveLocalTurnRuntimeOutcome } from './turn-outcome.js';

export interface LocalPiTurnRunner {
  /** PiTurnRunner 返回网关打回结果；本地送审路径不读它。 */
  runTurn(input: RunTurnInput<LocalRuntimeTurnToolContext>): Promise<RunTurnResult | void>;
}

export interface LocalAgentTurnRunnerResult extends LocalRuntimeTurnRunnerResult {
  readonly events: LocalRuntimeTurnRunnerInput['eventWriter']['events'];
  readonly retracted: boolean;
  readonly networkStopped: boolean;
  /** 网关模式下输出被拦，只删了被拦的那一条回复；只在为 true 时出现。 */
  readonly replyWithdrawn?: true;
  readonly outcome: NonNullable<LocalRuntimeTurnRunnerResult['outcome']>;
}

/** 事件 id 与 runtime 序号的生成器，两条路径的 runner 状态都带着。 */
interface TurnEventIdentity {
  readonly eventIdGenerator: NonNullable<LocalRuntimeTurnRunnerInput['eventIdGenerator']>;
  readonly runtimeSeqGenerator: NonNullable<LocalRuntimeTurnRunnerInput['runtimeSeqGenerator']>;
}

export function missingTurnToolMessage(
  toolName: string,
  childTools: readonly RuntimeTool[] | undefined,
  coordination?: AgentCoordinationConfig,
): string | undefined {
  if (!childTools && toolName === 'run_code')
    return 'run_code is disabled for this turn. Use the current native tool catalog.';
  if (isCoordinatorAgent(coordination)) return undefined;
  return nonCoordinatorBunnyToolRefusal(toolName);
}

export function isTerminalStatus(event: Parameters<PiEventWriter['pushRuntime']>[0]): boolean {
  if (event.type !== RuntimeEventType.SESSION_STATUS) return false;
  const status = event.payload?.status;
  return (
    status === RuntimeEventStatus.COMPLETED ||
    status === RuntimeEventStatus.ABORTED ||
    status === RuntimeEventStatus.FAILED
  );
}

export function withTurnEventReporter(
  context: LocalRuntimeTurnToolContext,
  state: TurnEventIdentity & { readonly activeWriter?: Pick<PiEventWriter, 'appendEvents'> },
): LocalRuntimeTurnToolContext {
  return {
    ...context,
    reporter: {
      nextEventId: state.eventIdGenerator,
      nextRuntimeSeq: state.runtimeSeqGenerator,
      appendEvents: async (events) => {
        // Native side-events must share the attempt writer with Pi so safety buffering
        // cannot deliver a newer runtime sequence before an older buffered event.
        const writer = state.activeWriter;
        if (!writer) throw new Error('Turn event reporter requires an active safety writer.');
        await writer.appendEvents(events);
      },
    },
  };
}

export async function appendCancelledTurn(
  input: LocalRuntimeTurnRunnerInput,
  state: TurnEventIdentity & {
    readonly approvedPartial?: LocalRuntimeTurnRunnerResult['approvedPartial'];
  },
): Promise<void> {
  // Stopped at waiting tool calls: the continuation writes this output under the same Display id.
  if (input.isYieldStopped?.()) return;
  if (deriveLocalTurnRuntimeOutcome(input.eventWriter.events).status === 'aborted') return;
  const partial = state.approvedPartial;
  if (partial?.msgId && partial.content.trim()) {
    // Pi suppresses the final assistant frame on abort. Persist the released text
    // under its streaming identity before the terminal closes Display delivery.
    await input.eventWriter.appendEvents([
      {
        schema: RUNTIME_EVENT_SCHEMA,
        event_id: state.eventIdGenerator('aborted-partial'),
        runtime_seq: state.runtimeSeqGenerator(),
        session_id: input.sessionId,
        turn_id: input.turnId,
        type: RuntimeEventType.STREAM_RESP,
        payload: {
          stream_resp: JSON.stringify({
            type: RespDataType.AgentMessage,
            agent_message: {
              msg_id: partial.msgId,
              role: 'assistant',
              msg_content: partial.content,
              finish_reason: 'aborted',
            },
          }),
        },
      },
    ]);
  }
  await input.eventWriter.appendEvents([
    buildAbortedTerminalStatusEvent({
      sessionId: input.sessionId,
      turnId: input.turnId,
      statusEventId: state.eventIdGenerator('safety-review-aborted'),
    }),
  ]);
}

export async function recallAttempt(
  input: LocalRuntimeTurnRunnerInput,
  safetyWriter: { getAttemptMessageIds(): readonly string[] },
  attempt: number,
): Promise<void> {
  if (!input.onOutputRecall) {
    throw new Error('Output recall Display retraction is unavailable.');
  }
  if (!input.recallOutputAttemptHistory) {
    throw new Error('Output recall canonical history retraction is unavailable.');
  }
  await input.onOutputRecall({ attempt, messageIds: safetyWriter.getAttemptMessageIds() });
  await input.recallOutputAttemptHistory(attempt);
}

export async function appendSyntheticCompleted(
  input: LocalRuntimeTurnRunnerInput,
  statusEventId: string,
): Promise<void> {
  await input.eventWriter.appendEvents([
    buildCompletedTerminalStatusEvent({
      sessionId: input.sessionId,
      turnId: input.turnId,
      statusEventId,
    }),
  ]);
}

export function requireToolContext(
  input: LocalRuntimeTurnRunnerInput,
): LocalRuntimeTurnToolContext {
  if (!input.toolContext) {
    throw new Error('LocalAgentTurnRunner requires a v2 LocalRuntimeTurnToolContext.');
  }
  return input.toolContext;
}

export function toPiRunTurnInput(
  input: LocalRuntimeTurnRunnerInput,
): Omit<RunTurnInput<LocalRuntimeTurnToolContext>, 'eventWriter' | 'toolConfig'> {
  return {
    ...toPiCoreInput(input),
    ...toPiControlInput(input),
    ...(input.toolCallContent ? { toolCallContent: input.toolCallContent } : {}),
  };
}

function llmPreemptionField(
  llmPreemption: LocalRuntimeTurnRunnerInput['llmPreemption'],
): Pick<RunTurnInput<LocalRuntimeTurnToolContext>, 'llmPreemption'> {
  return llmPreemption ? { llmPreemption } : {};
}

function runMessageFields(
  input: LocalRuntimeTurnRunnerInput,
): Pick<
  RunTurnInput<LocalRuntimeTurnToolContext>,
  'beforeUserMessages' | 'continuationMessages' | 'startMode' | 'history'
> {
  return {
    ...(input.beforeUserMessages ? { beforeUserMessages: input.beforeUserMessages } : {}),
    ...(input.continuationMessages ? { continuationMessages: input.continuationMessages } : {}),
    ...(input.startMode ? { startMode: input.startMode } : {}),
    ...(input.history ? { history: input.history } : {}),
  };
}

function runTelemetryFields(
  input: LocalRuntimeTurnRunnerInput,
): Pick<
  RunTurnInput<LocalRuntimeTurnToolContext>,
  'captureToolTiming' | 'includeDetailedUsage' | 'caller'
> {
  return {
    ...(input.captureToolTiming !== undefined
      ? { captureToolTiming: input.captureToolTiming }
      : {}),
    ...(input.includeDetailedUsage === true ? { includeDetailedUsage: true } : {}),
    ...(input.caller ? { caller: input.caller } : {}),
  };
}

function toPiCoreInput(
  input: LocalRuntimeTurnRunnerInput,
): Omit<
  RunTurnInput<LocalRuntimeTurnToolContext>,
  | 'eventWriter'
  | 'toolConfig'
  | 'eventIdGenerator'
  | 'runtimeSeqGenerator'
  | 'getSteeringMessages'
  | 'shouldStopAfterSteering'
  | 'shouldStopAfterTurn'
  | 'isWorkClosed'
  | 'tryBeginClose'
  | 'unexpectedToolCallFallback'
> {
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    workspaceDir: input.workspaceDir,
    systemPrompt: input.systemPrompt,
    userMessage: input.userMessage,
    ...runMessageFields(input),
    llm: input.llm,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.hooks ? { hooks: input.hooks } : {}),
    ...(input.llmRetry ? { llmRetry: input.llmRetry } : {}),
    ...llmPreemptionField(input.llmPreemption),
    ...runTelemetryFields(input),
    ...agentKindField(input.agentKind),
    ...wakeField(input.wake),
  };
}

function toPiControlInput(
  input: LocalRuntimeTurnRunnerInput,
): Pick<
  RunTurnInput<LocalRuntimeTurnToolContext>,
  | 'eventIdGenerator'
  | 'runtimeSeqGenerator'
  | 'getSteeringMessages'
  | 'shouldStopAfterSteering'
  | 'shouldStopAfterTurn'
  | 'isWorkClosed'
  | 'tryBeginClose'
  | 'unexpectedToolCallFallback'
  | 'isYieldStopped'
  | 'resumeAssistantMessageId'
> {
  return {
    ...turnYieldRunOptions(input),
    ...(input.eventIdGenerator ? { eventIdGenerator: input.eventIdGenerator } : {}),
    ...(input.runtimeSeqGenerator ? { runtimeSeqGenerator: input.runtimeSeqGenerator } : {}),
    ...(input.getSteeringMessages ? { getSteeringMessages: input.getSteeringMessages } : {}),
    ...(input.shouldStopAfterSteering
      ? { shouldStopAfterSteering: input.shouldStopAfterSteering }
      : {}),
    ...(input.shouldStopAfterTurn ? { shouldStopAfterTurn: input.shouldStopAfterTurn } : {}),
    ...(input.isWorkClosed ? { isWorkClosed: input.isWorkClosed } : {}),
    ...(input.tryBeginClose ? { tryBeginClose: input.tryBeginClose } : {}),
    ...(input.unexpectedToolCallFallback
      ? { unexpectedToolCallFallback: input.unexpectedToolCallFallback }
      : {}),
  };
}

/**
 * Aborts with the first of `signals` that aborts. The caller calls `release`
 * once it is done with the signal, so no listener stays on the Turn signal
 * after the attempt that needed it.
 */
export function combineAbortSignals(
  ...signals: readonly (AbortSignal | undefined)[]
): ForwardedAbortSignal {
  return forwardAbortSignals(signals);
}
