import {
  RuntimeEventStatus,
  RuntimeStopReasonType,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import { RespDataType, Role } from '@mavis/agent-core/protocol/agent-message';
import type { CompactionTokenUsage, GlobalEventPublisher } from '@mavis/shared/global-events';
import { isStorageFullError } from '../../infra/util/storage-full-error.js';

import {
  CanonicalAssistantBoundaryLinker,
  type CanonicalAssistantBoundaryChange,
} from './messages/query/canonical-assistant-boundaries.js';
import {
  readPostCompactionContextUsage,
  type SessionPostCompactionContextUsage,
} from './messages/compaction-context-usage.js';
import type { DisplayMessageRecord, MessageRepository } from './messages/repo/contract.js';
import {
  createPendingDisplayDraftTracker,
  type PendingDisplayDraftLookup,
} from './messages/pending-display/pending-display-draft.js';
import {
  prewritePendingAssistantDisplay,
  projectDisplayRuntimeEvent,
} from './messages/pending-display/pending-display-projection.js';
import { streamMessageOrigin, type MessageOriginProjectionOptions } from './messages/source.js';
import { projectPtcSafetyDisplay } from './messages/ptc/safety-reconcile.js';
import { describeRetractedInput, type RetractedGoalKickoff } from './messages/retracted-input.js';
import type { QueryCollapseProjector } from './query-collapse-projector.js';
import type {
  ConversationActionProjectionService,
  ConversationMessageActionDelta,
} from './messages/query/conversation-action-projection.js';
import {
  abortInitiatorOf,
  stopSourceOf,
  type AgentSessionEventIdentity,
  type SessionStateWriter,
} from './sessions/recovery/capabilities.js';
import type { SessionRepository } from './sessions/repo/contract.js';
import type {
  SubagentExecutionEvents,
  SubagentExecutionStatus,
} from './session-send/subagent-execution-events.js';
import {
  isCommittedCompactionMethod,
  refreshToolCallModeAfterCompaction,
  type CommittedCompactionMethod,
  type SessionToolCallModeRefresh,
} from './sessions/support/tool-call-mode.js';
import {
  describeError,
  describePublicError,
  parseRuntimePreparationFailure,
  persistPreparationFailure,
  publishFallbackTerminal,
  readPublicPreparationFailure,
  rememberProjectedTurn,
} from './stream/preparation-failure-projection.js';
import type { SessionFrameInput, SessionStreamWriter } from './stream/session-frame.js';
import type {
  ProjectedFrameContext,
  SessionStreamProjectionWriter,
} from './stream/projection-writer.js';
import { logger } from '../../infra/logging/logger.js';

export interface SessionAgentEventContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly turnSequence: number;
  readonly clientRequestId?: string;
  readonly queueItemIds?: readonly string[];
  readonly provenance?: {
    readonly source: string;
    readonly routingFingerprint: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
  };
  /** Why the Turn started, from its starting batch. */
  readonly wakeReasons?: readonly string[];
}

export interface SessionAgentProjectionInput {
  readonly context: SessionAgentEventContext;
  readonly event: RuntimeEvent;
  readonly signal?: AbortSignal;
}

export interface SessionSystemAgentProjectionOptions extends MessageOriginProjectionOptions {
  readonly subagentExecutions?: SubagentExecutionEvents;
  readonly state: Pick<SessionStateWriter, 'markStarted' | 'markIdle' | 'markTerminal'>;
  readonly sessions: Pick<SessionRepository, 'update'> & Partial<Pick<SessionRepository, 'get'>>;
  readonly messages: Pick<
    MessageRepository,
    'get' | 'upsert' | 'listTurn' | 'rewind' | 'addPendingDisplayText'
  >;
  readonly stream: Pick<SessionStreamWriter, 'write'>;
  /**
   * Where the stream projection writes a Turn's frames; absent, `stream`. Its other frames
   * (rewinds, compaction, safety reconcile) are written to `stream` directly.
   */
  readonly projectionStream?: SessionStreamProjectionWriter;
  readonly conversationActions?: Pick<ConversationActionProjectionService, 'projectTerminalTurn'>;
  readonly conversationFacts: SessionConversationFactSink;
  /** Display sidecar is read only for Session-owned message/stream projection. */
  readonly queryKeyForTurn?: (sessionId: string, turnId: string) => Promise<string | undefined>;
  /** Injected steered-provenance derivation; the query-key format stays owned upstream. */
  readonly steeringProjection?: (queryKey: string) => Readonly<Record<string, unknown>>;
  /** Best-effort lifecycle projection; it never changes a Turn outcome. */
  readonly queryCollapse?: QueryCollapseProjector;
  readonly compactionFacts?: SessionCompactionFactSink;
  readonly toolCallMode?: SessionToolCallModeRefresh;
  /** Fallback global event publisher when a Turn ends outside TURN_TERMINAL (e.g. ENOSPC). */
  readonly publishGlobalEvent?: GlobalEventPublisher;
  readonly nowMs?: () => number;
}

export function createSessionSystemAgentProjection(options: SessionSystemAgentProjectionOptions) {
  const compactionLane = createCompactionProjectionLane();
  const assistantBoundaries = new CanonicalAssistantBoundaryLinker(options);
  const pendingDisplay = createPendingDisplayDraftTracker();
  const terminalProjectedTurns = new Set<string>();
  const failureFramesWritten = new Set<string>();
  const displayCapabilities = {
    assistantBoundaries,
    pendingDisplay,
    queryKeyForTurn: (context: { readonly sessionId: string; readonly turnId: string }) =>
      queryKeyForTurn(options, context),
  };
  const startedCompactions = new Set<string>();
  // Attempts without display records (started quietly, or committed/failed as a hidden
  // rebuild), until their terminal observation publishes the fact.
  const hiddenCompactions = new Set<string>();
  const shown = (input: { readonly attemptId: string; readonly metadata?: unknown }) =>
    !hiddenCompactions.has(input.attemptId) && !isHiddenCompaction(input.metadata);
  return {
    preparation: {
      // The origin only feeds the display-only Subagent execution facts.
      projectStarted: async (
        input: AgentSessionEventIdentity & { readonly provenance?: { readonly source: string } },
      ) => {
        // No AgentHost runtime sequence yet: reuse the fenced writer, invent no Runtime event.
        const { provenance, ...stateInput } = input;
        const result = await options.state.markStarted(stateInput);
        assertStateWrite(result.status);
        await projectSubagentStarted(options, { ...stateInput, provenance }, result.status);
      },
    },
    session: {
      projectRuntimeEvent: async (input: SessionAgentProjectionInput) => {
        const outcome = await projectSessionRuntime(options, input);
        // The Turn is over: nothing it streamed may be written into history any more.
        if (outcome.terminal) {
          pendingDisplay.invalidateTurn(input.context);
          rememberProjectedTurn(terminalProjectedTurns, input.context);
        }
        return outcome;
      },
    },
    messages: {
      projectRuntimeEvent: async (input: SessionAgentProjectionInput) => {
        await projectDisplayRuntimeEvent(options, displayCapabilities, input);
        await projectQueryCollapse(() => options.queryCollapse?.projectRuntimeEvent(input));
      },
      projectHistoryCommitted: async (input: SessionAgentHistoryProjectionInput) => {
        await assistantBoundaries.committed(input);
        // A rewind and a pre-write of the same Turn must not interleave: whichever runs
        // first decides whether the row exists, and neither may resurrect the other's row.
        await pendingDisplay.exclusive(input.context, async () => {
          if (input.change.operation.kind === 'output-recall') {
            pendingDisplay.invalidateTurn(input.context);
          }
          await projectCommittedConversation(options, input);
        });
        await projectQueryCollapse(() =>
          options.queryCollapse?.projectHistoryCommitted({
            context: input.context,
            change: input.change,
          }),
        );
      },
    },
    attemptRecall: {
      recallAssistantAttempt: (input: SessionAssistantAttemptRecallInput) =>
        pendingDisplay.exclusive(input, async () => {
          // A single-message retraction leaves the rest of the Turn running: only the named
          // messages stop being writable, and a retraction that names none stops nothing.
          if (input.messagesOnly) pendingDisplay.invalidateMessages(input, input.messageIds);
          else pendingDisplay.invalidateTurn(input);
          assistantBoundaries.recalled(input);
          return recallAssistantAttempt(options, input);
        }),
    },
    /**
     * A sync questionnaire is readable before the assistant message it belongs to has a
     * display row: the complete `agent_message` is only emitted once the last tool ends,
     * and this tool blocks until the user answers. Writing the message's already approved
     * text under its own `msg_id` first keeps it in history for a client that reloads
     * during the wait; the terminal message then upserts the same row.
     */
    pendingDisplay: {
      prewrite: (input: PendingDisplayDraftLookup) =>
        prewritePendingAssistantDisplay(options, displayCapabilities, input),
    },
    stream: {
      projectRuntimeEvent: (input: SessionAgentProjectionInput) =>
        projectStreamFrame(options, input),
    },
    historyFailures: {
      projectHistoryFailure: async (input: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly metadata?: unknown;
      }) => {
        const updated = await options.sessions.update(input.sessionId, {
          status: 'error',
          errorMessage: `Canonical history commit failed for ${input.turnId}`,
          errorSource: 'canonical-history',
          ...(input.metadata === undefined ? {} : { errorDetail: safeJson(input.metadata) }),
        });
        if (!updated) throw new Error(`Session not found: ${input.sessionId}`);
      },
    },
    failures: {
      project: async (input: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly turnSequence: number;
        readonly eventId: string;
        readonly error: unknown;
        readonly status?: 'aborted';
        readonly abortInitiator?: string;
        readonly provenance?: { readonly source: string };
        readonly skipGlobalTerminalEvent?: boolean;
      }) => {
        const status = input.status ?? 'failed';
        // The Turn ended outside its runtime events: nothing it streamed may be written later.
        pendingDisplay.invalidateTurn(input);
        const publicFailure = readPublicPreparationFailure(input.error);
        const errorMessage = describePublicError(input.error, publicFailure);
        const emitFailureFrameAndEvent = async (
          deltas: Parameters<typeof writeFailureFrame>[2],
        ) => {
          if (rememberProjectedTurn(failureFramesWritten, input)) {
            writeFailureFrame(options, input, deltas, {
              status,
              ...(status === 'failed' ? { error: errorMessage } : {}),
              ...(publicFailure ? { errorSource: publicFailure.code } : {}),
            });
          }
          if (!input.skipGlobalTerminalEvent) {
            await publishFallbackTerminal(options, terminalProjectedTurns, {
              ...input,
              status,
              errorMessage,
              ...(publicFailure ? { errorSource: publicFailure.code } : {}),
            });
          }
        };
        const markInput: Parameters<
          SessionSystemAgentProjectionOptions['state']['markTerminal']
        >[0] = {
          sessionId: input.sessionId,
          turnId: input.turnId,
          turnSequence: input.turnSequence,
          eventId: input.eventId,
          outcome: status,
          ...(status === 'failed'
            ? { errorMessage, errorSource: publicFailure?.code ?? 'turn-system' }
            : stopSourceOf(input.error, input.abortInitiator)),
        };
        try {
          if (status === 'failed' && publicFailure) {
            const queryKey = await queryKeyForTurn(options, input);
            await persistPreparationFailure(options, input, publicFailure, queryKey);
          }
          await projectSubagentExecution(options, input, status);
          const result = await options.state.markTerminal(markInput);
          assertStateWrite(result.status);
          await projectQueryCollapse(() => options.queryCollapse?.projectFailure(input));
          const messageActionDeltas = await terminalConversationActions(options, {
            sessionId: input.sessionId,
            turnId: input.turnId,
          });
          await emitFailureFrameAndEvent(messageActionDeltas);
        } catch (failureError) {
          if (isStorageFullError(failureError)) await emitFailureFrameAndEvent([]);
          throw failureError;
        }
      },
    },
    compactionLifecycle: {
      completeCommittedHistory: (input: SessionCompactionLifecycleInput) =>
        compactionLane.run(input.attemptId, async () => {
          if (isHiddenCompaction(input.metadata)) hiddenCompactions.add(input.attemptId);
          // A background segment rebuild commits silently: no "context compacted" card.
          if (!isBackgroundCompaction(input.metadata) && shown(input)) {
            await writeCompactionFact(options, input, 'compaction');
          }
          // Reached only after AgentHost durably committed the replacement history (automatic
          // and manual alike); failed, skipped or deferred compactions never get here. The mode
          // follows the switch only when the method is a summary (`llm_checkpoint`).
          await refreshToolCallModeAfterCompaction(
            options.toolCallMode,
            input.context.sessionId,
            readCompactionMethod(input.metadata),
          );
        }),
      failCommittedHistory: (input: SessionCompactionFailureInput) =>
        compactionLane.run(input.attemptId, async () => {
          // A quiet attempt can fail before it started, so it is marked here too.
          if (isHiddenCompaction(input.metadata) || input.display === false) {
            hiddenCompactions.add(input.attemptId);
          }
          if (!shown(input)) return;
          await writeCompactionFact(options, input, 'compaction_failed');
        }),
    },
    compactionObserver: {
      observe: (input: SessionCompactionObservation) =>
        compactionLane.run(input.attemptId, async () => {
          // Manual compaction never settles Session state; mark it idle before its start is shown.
          if (input.status === 'started' && input.reason === 'manual') {
            const { sessionId, turnId, turnSequence } = input.context;
            const eventId = `compaction:${input.attemptId}:started`;
            try {
              await options.state.markIdle({ sessionId, turnId, turnSequence, eventId });
            } catch {
              // Best-effort like this observation path (no logger here); never block the display.
            }
          }
          await projectCompactionObservation(
            options,
            { started: startedCompactions, hidden: hiddenCompactions },
            input,
          );
        }),
    },
  };
}

/** A runtime event's frame: its Turn's progress, or its end. */
async function projectStreamFrame(
  options: SessionSystemAgentProjectionOptions,
  input: SessionAgentProjectionInput,
): Promise<void> {
  const terminal = terminalOutcome(input.event);
  const streamData = terminal
    ? undefined
    : streamProjectionData(options, input, await queryKeyForTurn(options, input.context));
  const messageActionDeltas = terminal
    ? await terminalConversationActions(options, input.context)
    : [];
  writeProjected(
    options,
    {
      identity: `runtime:${input.event.event_id}`,
      sessionId: input.context.sessionId,
      turnId: input.context.turnId,
      kind: terminal ? 'turn-terminal' : 'runtime-event',
      data: terminal ? terminalFrameData(input.event, terminal) : (streamData ?? input.event),
      ...(messageActionDeltas.length > 0 ? { messageActionDeltas } : {}),
    },
    {
      eventId: input.event.event_id,
      event: input.event,
      ...(input.context.provenance ? { provenance: input.context.provenance } : {}),
      ...(input.context.wakeReasons ? { wakeReasons: input.context.wakeReasons } : {}),
    },
  );
}

/** The end frame of a Turn that failed or was stopped outside its runtime events. */
function writeFailureFrame(
  options: Pick<SessionSystemAgentProjectionOptions, 'stream' | 'projectionStream'>,
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly eventId: string;
    readonly provenance?: { readonly source: string };
  },
  messageActionDeltas: readonly ConversationMessageActionDelta[],
  data: { readonly status: 'failed' | 'aborted' } & Readonly<Record<string, unknown>>,
): void {
  writeProjected(
    options,
    {
      identity: `turn-${data.status === 'aborted' ? 'abort' : 'failure'}:${input.eventId}`,
      sessionId: input.sessionId,
      turnId: input.turnId,
      kind: 'turn-terminal',
      data,
      ...(messageActionDeltas.length > 0 ? { messageActionDeltas } : {}),
    },
    input.provenance ? { provenance: input.provenance } : {},
  );
}

/** A frame of the stream projection: through its writer when one is given (spec 6.4). */
function writeProjected(
  options: Pick<SessionSystemAgentProjectionOptions, 'stream' | 'projectionStream'>,
  input: SessionFrameInput,
  context: ProjectedFrameContext,
): void {
  if (options.projectionStream) options.projectionStream.write(input, context);
  else options.stream.write(input);
}

async function terminalConversationActions(
  options: SessionSystemAgentProjectionOptions,
  context: Pick<SessionAgentEventContext, 'sessionId' | 'turnId'>,
): Promise<readonly ConversationMessageActionDelta[]> {
  try {
    return (
      (await options.conversationActions?.projectTerminalTurn({
        sessionId: context.sessionId,
        turnId: context.turnId,
      })) ?? []
    );
  } catch {
    // Transient action projection must never suppress the durable terminal boundary.
    return [];
  }
}

export type SessionConversationFact =
  | {
      readonly kind: 'turn-retracted';
      readonly sessionId: string;
      readonly turnId: string;
      readonly variant: 'content' | 'network' | 'auth';
      readonly lastUserMsgId?: string;
      /**
       * 这条用户消息的展示文字，在 rewind 删掉它之前读出。只给本机输入和目标第一轮带
       * （见 `describeRetractedInput`）。
       */
      readonly lastUserContent?: string;
      /** 仅随 `variant: 'network'` 出现：导致失败的那次送审等了 15 秒以上。 */
      readonly slowNetworkRead?: true;
      /** 被撤回的用户输入是哪份普通问卷的回答。 */
      readonly questionnaireRequestId?: string;
      /** 被撤回的用户输入是哪个目标的第一轮。 */
      readonly goalKickoff?: RetractedGoalKickoff;
    }
  | {
      readonly kind: 'network-stopped';
      readonly sessionId: string;
      readonly turnId: string;
      /** 让输出停下的那次送审等了 15 秒以上。 */
      readonly slowNetworkRead?: true;
    }
  | {
      readonly kind: 'attempt-recalled';
      readonly sessionId: string;
      readonly turnId: string;
      readonly attempt: number;
    }
  | {
      /** 输出被拦，只删了被拦的那一条回复；用户消息和本轮之前的步骤都保留。 */
      readonly kind: 'reply-withdrawn';
      readonly sessionId: string;
      readonly turnId: string;
    };

export interface SessionConversationFactSink {
  handle(fact: SessionConversationFact): void | Promise<void>;
}

export type SessionCompactionFact = (
  | {
      readonly kind: 'started';
      readonly sessionId: string;
      readonly attemptId: string;
    }
  | {
      readonly kind: 'failed';
      readonly sessionId: string;
      readonly attemptId: string;
      readonly tokenUsage?: CompactionTokenUsage;
    }
  | {
      readonly kind: 'completed';
      readonly sessionId: string;
      readonly attemptId: string;
      /** Canonical snapshot identity emitted by the committed compaction. */
      readonly snapshotId: string;
      readonly messagesBefore: number;
      readonly messagesAfter: number;
      readonly tokensBefore: number;
      readonly tokensAfter: number;
      readonly contextUsage?: SessionPostCompactionContextUsage;
      readonly tokenUsage?: CompactionTokenUsage;
    }
) & {
  /**
   * The attempt writes no display record (a Bunny emergency rebuild and the recovery it
   * hands over quietly), so a client has nothing to reload for it.
   */
  readonly display?: false;
};

export interface SessionCompactionFactSink {
  handle(fact: SessionCompactionFact): void | Promise<void>;
}

export type SessionCompactionObservation = {
  readonly context: SessionAgentEventContext;
  readonly attemptId: string;
} & (
  | {
      readonly status: 'started';
      readonly reason?: string;
      /** The attempt shows no display record: no start, card or failure. */
      readonly display?: false;
    }
  | {
      readonly status: 'completed';
      readonly compactionId: string;
      readonly messagesBefore: number;
      readonly messagesAfter: number;
      readonly tokensBefore: number;
      readonly tokensAfter: number;
      readonly contextUsage?: SessionPostCompactionContextUsage;
      readonly tokenUsage?: CompactionTokenUsage;
    }
  | {
      readonly status: 'unchanged';
      readonly reason?: string;
    }
  | {
      readonly status: 'aborted' | 'failed';
      readonly compactionId?: string;
      readonly reason?: string;
      readonly tokenUsage?: CompactionTokenUsage;
    }
);

export interface SessionCompactionLifecycleInput {
  readonly context: SessionAgentEventContext;
  readonly attemptId: string;
  readonly operationId: string;
  readonly committedRevision: string;
  readonly metadata: unknown;
}

export interface SessionCompactionFailureInput {
  readonly context: SessionAgentEventContext;
  readonly attemptId: string;
  readonly error: unknown;
  readonly metadata?: unknown;
  /** The attempt shows no display record. */
  readonly display?: false;
  /** Present only when a model caused the failure; drives the card's one-line reason. */
  readonly failure?: SessionCompactionFailureDisplay;
}

export interface SessionAgentHistoryProjectionInput {
  readonly context: SessionAgentEventContext;
  readonly change: CanonicalAssistantBoundaryChange & {
    readonly operation: {
      readonly kind: string;
      readonly variant?: 'content' | 'network' | 'auth';
      readonly slowNetworkRead?: true;
    };
  };
}

export interface SessionAssistantAttemptRecallInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly attempt: number;
  readonly messageIds: readonly string[];
  /**
   * true：只撤回 `messageIds` 里的 assistant 消息（网关打回单条回复，本轮前面已完成的消息保留）；
   * 缺省时连同本轮所有已落库的 assistant 行一起撤回。
   */
  readonly messagesOnly?: boolean;
}

async function recallAssistantAttempt(
  options: SessionSystemAgentProjectionOptions,
  input: SessionAssistantAttemptRecallInput,
): Promise<void> {
  const displayMessages = await options.messages.listTurn(input.sessionId, input.turnId);
  const userMessageIds = new Set(
    displayMessages.flatMap((message) =>
      message.role === Role.User && typeof message.msg_id === 'string' && message.msg_id.length > 0
        ? [message.msg_id]
        : [],
    ),
  );
  const durableAssistantIds = input.messagesOnly
    ? []
    : displayMessages.flatMap((message) =>
        message.role === Role.Assistant &&
        typeof message.msg_id === 'string' &&
        message.msg_id.length > 0
          ? [message.msg_id]
          : [],
      );
  const messageIds = [
    ...new Set([
      ...durableAssistantIds,
      ...input.messageIds.filter((messageId) => !userMessageIds.has(messageId)),
    ]),
  ];
  if (messageIds.length > 0) {
    await options.messages.rewind({ sessionId: input.sessionId, messageIds });
  }
  options.stream.write({
    identity: `messages-rewound:${input.turnId}:attempt:${String(input.attempt)}`,
    sessionId: input.sessionId,
    turnId: input.turnId,
    kind: 'messages-rewound',
    // 只撤单条时带 messagesOnly：本轮还会接着跑，客户端不能把它当成整轮被撤回。
    data: { messageIds, ...(input.messagesOnly ? { messagesOnly: true } : {}) },
  });
  await options.conversationFacts.handle({
    kind: 'attempt-recalled',
    sessionId: input.sessionId,
    turnId: input.turnId,
    attempt: input.attempt,
  });
}

async function projectCommittedConversation(
  options: SessionSystemAgentProjectionOptions,
  input: SessionAgentHistoryProjectionInput,
): Promise<void> {
  if (input.change.operation.kind === 'safety-reconcile') {
    await projectPtcSafetyDisplay(options.messages, options.stream, input.context);
    return;
  }
  if (input.change.operation.kind === 'reply-reconcile') {
    // 被拦那条已经在运行中单条撤回，其余展示行不动，只通知界面提示。
    await options.conversationFacts.handle({
      kind: 'reply-withdrawn',
      sessionId: input.context.sessionId,
      turnId: input.context.turnId,
    });
    return;
  }
  const slowNetworkRead = input.change.operation.slowNetworkRead
    ? { slowNetworkRead: true as const }
    : {};
  if (input.change.operation.kind === 'network-reconcile') {
    await options.conversationFacts.handle({
      kind: 'network-stopped',
      sessionId: input.context.sessionId,
      turnId: input.context.turnId,
      ...slowNetworkRead,
    });
    return;
  }
  if (input.change.operation.kind !== 'output-recall') return;
  const displayMessages = await options.messages.listTurn(
    input.context.sessionId,
    input.context.turnId,
  );
  const messageIds = displayMessages.flatMap((message) =>
    typeof message.msg_id === 'string' && message.msg_id.length > 0 ? [message.msg_id] : [],
  );
  const lastUser = displayMessages.reduce<DisplayMessageRecord | undefined>(
    (latest, message) =>
      message.role === Role.User && typeof message.msg_id === 'string' && message.msg_id.length > 0
        ? message
        : latest,
    undefined,
  );
  const lastUserMsgId = lastUser?.msg_id;
  const retractedInput = describeRetractedInput(lastUser);
  const variant = input.change.operation.variant ?? 'content';
  await options.messages.rewind({
    sessionId: input.context.sessionId,
    messageIds,
  });
  options.stream.write({
    identity: `messages-rewound:${input.context.turnId}`,
    sessionId: input.context.sessionId,
    turnId: input.context.turnId,
    kind: 'messages-rewound',
    data: { messageIds, variant },
  });
  await options.conversationFacts.handle({
    kind: 'turn-retracted',
    sessionId: input.context.sessionId,
    turnId: input.context.turnId,
    variant,
    ...(lastUserMsgId ? { lastUserMsgId } : {}),
    // 界面收到撤回时这些消息行已经删了；还没加载这一轮的界面（比如从首页发起的目标）
    // 只能用 `lastUserContent` 回填输入框。
    ...retractedInput,
    ...slowNetworkRead,
  });
}

async function projectCompactionObservation(
  options: SessionSystemAgentProjectionOptions,
  attempts: {
    readonly started: Set<string>;
    readonly hidden: Set<string>;
  },
  input: SessionCompactionObservation,
): Promise<void> {
  const startedCompactions = attempts.started;
  if (input.status === 'started') {
    await projectCompactionStart(options, attempts, input);
    return;
  }
  const hidden = attempts.hidden.delete(input.attemptId);
  const display = hidden ? { display: false as const } : {};
  if (input.status === 'completed') {
    startedCompactions.delete(input.attemptId);
    await options.compactionFacts?.handle({
      kind: 'completed',
      sessionId: input.context.sessionId,
      attemptId: input.attemptId,
      ...display,
      snapshotId: input.compactionId,
      messagesBefore: input.messagesBefore,
      messagesAfter: input.messagesAfter,
      tokensBefore: input.tokensBefore,
      tokensAfter: input.tokensAfter,
      ...(input.contextUsage === undefined ? {} : { contextUsage: input.contextUsage }),
      ...compactionTokenUsageMetadata(input.tokenUsage),
    });
    return;
  }
  const started = startedCompactions.delete(input.attemptId);
  if (input.status === 'unchanged') {
    if (!started || hidden) return;
    await writeCompactionFact(
      options,
      {
        context: input.context,
        attemptId: input.attemptId,
        error: input.reason ?? 'nothing-to-compact',
      },
      'compaction_failed',
    );
  }
  await options.compactionFacts?.handle({
    kind: 'failed',
    sessionId: input.context.sessionId,
    attemptId: input.attemptId,
    ...display,
    ...terminalCompactionTokenUsageMetadata(input),
  });
}

async function projectCompactionStart(
  options: SessionSystemAgentProjectionOptions,
  attempts: Parameters<typeof projectCompactionObservation>[1],
  input: Extract<SessionCompactionObservation, { readonly status: 'started' }>,
): Promise<void> {
  if (attempts.started.has(input.attemptId)) return;
  attempts.started.add(input.attemptId);
  if (input.display === false) attempts.hidden.add(input.attemptId);
  else await writeCompactionFact(options, input, 'compaction_start');
  await options.compactionFacts?.handle({
    kind: 'started',
    sessionId: input.context.sessionId,
    attemptId: input.attemptId,
    ...(input.display === false ? { display: false as const } : {}),
  });
}

function readCompactionMethod(value: unknown): CommittedCompactionMethod | undefined {
  if (!isRecord(value)) return undefined;
  return isCommittedCompactionMethod(value.method) ? value.method : undefined;
}

function compactionTokenUsageMetadata(tokenUsage: CompactionTokenUsage | undefined): {
  readonly tokenUsage?: CompactionTokenUsage;
} {
  if (tokenUsage === undefined) return {};
  return { tokenUsage };
}

function terminalCompactionTokenUsage(
  input: Exclude<SessionCompactionObservation, { readonly status: 'started' | 'completed' }>,
): CompactionTokenUsage | undefined {
  if (input.status === 'unchanged') return undefined;
  return input.tokenUsage;
}

function terminalCompactionTokenUsageMetadata(
  input: Exclude<SessionCompactionObservation, { readonly status: 'started' | 'completed' }>,
): { readonly tokenUsage?: CompactionTokenUsage } {
  return compactionTokenUsageMetadata(terminalCompactionTokenUsage(input));
}

async function projectSessionRuntime(
  options: SessionSystemAgentProjectionOptions,
  input: SessionAgentProjectionInput,
): Promise<
  | { readonly terminal: false }
  | { readonly terminal: true; readonly outcome: 'completed' | 'failed' | 'aborted' }
> {
  const identity = eventIdentity(input);
  const terminal = terminalOutcome(input.event);
  if (terminal) {
    return projectTerminalSessionRuntime(options, input, identity, terminal);
  }
  if (isSessionStatus(input.event, RuntimeEventStatus.RUNNING)) {
    const result = await options.state.markStarted(identity);
    assertStateWrite(result.status);
    await projectSubagentStarted(
      options,
      { ...identity, provenance: input.context.provenance },
      result.status,
    );
  } else if (isSessionStatus(input.event, RuntimeEventStatus.IDLE)) {
    const result = await options.state.markIdle(identity);
    assertStateWrite(result.status);
  }
  return { terminal: false };
}

async function projectTerminalSessionRuntime(
  options: SessionSystemAgentProjectionOptions,
  input: SessionAgentProjectionInput,
  identity: ReturnType<typeof eventIdentity>,
  terminal: 'completed' | 'failed' | 'aborted',
): Promise<{ readonly terminal: true; readonly outcome: 'completed' | 'failed' | 'aborted' }> {
  await projectSubagentExecution(options, input.context, terminal);
  const error = terminalError(input.event);
  const preparationFailure =
    terminal === 'failed' ? parseRuntimePreparationFailure(error?.message) : undefined;
  if (preparationFailure) {
    const queryKey = await queryKeyForTurn(options, input.context);
    await persistPreparationFailure(options, input.context, preparationFailure, queryKey);
  }
  const result = await options.state.markTerminal({
    ...identity,
    outcome: terminal,
    ...terminalErrorFields(terminal, error, preparationFailure, input.signal),
  });
  assertStateWrite(result.status);
  return { terminal: true, outcome: terminal };
}

function terminalErrorFields(
  terminal: 'completed' | 'failed' | 'aborted',
  error: ReturnType<typeof terminalError>,
  preparationFailure: { readonly code: string; readonly message: string } | undefined,
  signal: AbortSignal | undefined,
) {
  const errorMessage = preparationFailure?.message ?? error?.message;
  const errorSource = preparationFailure?.code ?? error?.errorSource;
  return {
    ...(errorMessage ? { errorMessage } : {}),
    ...(error?.code !== undefined ? { errorCode: error.code } : {}),
    ...(errorSource ? { errorSource } : {}),
    ...(error?.details ? { errorDetail: error.details } : {}),
    ...(terminal === 'aborted' && !error
      ? stopSourceOf(signal?.reason, abortInitiatorOf(signal))
      : {}),
  };
}

function eventIdentity(input: SessionAgentProjectionInput) {
  return {
    sessionId: input.context.sessionId,
    turnId: input.context.turnId,
    turnSequence: input.context.turnSequence,
    eventId: input.event.event_id,
    ...(typeof input.event.runtime_seq === 'number' ? { runtimeSeq: input.event.runtime_seq } : {}),
  };
}

function terminalOutcome(event: RuntimeEvent): 'completed' | 'failed' | 'aborted' | undefined {
  if (
    event.type !== RuntimeEventType.SESSION_STATUS &&
    event.type !== RuntimeEventType.TURN_TERMINAL
  ) {
    return undefined;
  }
  if (event.payload.status === RuntimeEventStatus.COMPLETED) return 'completed';
  if (event.payload.status === RuntimeEventStatus.FAILED) return 'failed';
  return event.payload.status === RuntimeEventStatus.ABORTED ? 'aborted' : undefined;
}

function terminalFrameData(
  event: RuntimeEvent,
  status: 'completed' | 'failed' | 'aborted',
): Readonly<Record<string, unknown>> {
  const error = terminalError(event);
  const preparationFailure =
    status === 'failed' ? parseRuntimePreparationFailure(error?.message) : undefined;
  const message = preparationFailure?.message ?? error?.message;
  return {
    status,
    ...(message ? { error: message } : {}),
    ...(preparationFailure ? { errorSource: preparationFailure.code } : {}),
    ...(error?.code !== undefined ? { errorCode: error.code } : {}),
    ...(error?.details ? { detail: error.details } : {}),
  };
}

function terminalError(event: RuntimeEvent):
  | {
      readonly message?: string;
      readonly code?: number;
      readonly details?: string;
      readonly errorSource?: 'agent-runtime';
    }
  | undefined {
  const protocolError = event.payload.error;
  const stopReasonMessage =
    event.payload.status === RuntimeEventStatus.FAILED &&
    event.payload.stop_reason?.type === RuntimeStopReasonType.ERROR
      ? event.payload.stop_reason.message
      : undefined;
  const message = protocolError?.message || stopReasonMessage;
  if (!protocolError && !message) return undefined;
  return {
    ...(message ? { message } : {}),
    ...(protocolError?.code !== undefined ? { code: protocolError.code } : {}),
    ...(protocolError?.details !== undefined ? { details: protocolError.details } : {}),
    ...(protocolError ? { errorSource: 'agent-runtime' as const } : {}),
  };
}

function isSessionStatus(event: RuntimeEvent, status: RuntimeEventStatus): boolean {
  return (
    (event.type === RuntimeEventType.SESSION_STATUS ||
      event.type === RuntimeEventType.TURN_TERMINAL) &&
    event.payload.status === status
  );
}

interface SubagentExecutionIdentity {
  readonly sessionId: string;
  readonly turnId: string;
  /** The child Turn's origin; absent where the caller cannot see it (pre-host failures). */
  readonly provenance?: { readonly source: string } | undefined;
}

/**
 * A child Turn fact follows its own Session state projection. Like the query-collapse
 * sidecar it is display-only: a failed write is logged and never blocks Session/Turn state.
 */
async function projectSubagentExecution(
  options: Pick<SessionSystemAgentProjectionOptions, 'subagentExecutions'>,
  identity: SubagentExecutionIdentity,
  status: SubagentExecutionStatus,
): Promise<void> {
  try {
    await options.subagentExecutions?.project({
      sessionId: identity.sessionId,
      turnId: identity.turnId,
      status,
      ...(identity.provenance ? { origin: { source: identity.provenance.source } } : {}),
    });
  } catch (error) {
    logger.warn(
      {
        error: error instanceof Error ? error.message : String(error),
        sessionId: identity.sessionId,
        turnId: identity.turnId,
        status,
      },
      'Subagent execution projection failed; Session state continues',
    );
  }
}

/** Only an applied or replayed start write projects a started child Turn. */
async function projectSubagentStarted(
  options: Pick<SessionSystemAgentProjectionOptions, 'subagentExecutions'>,
  identity: SubagentExecutionIdentity,
  writeStatus: string,
): Promise<void> {
  if (writeStatus !== 'applied' && writeStatus !== 'duplicate') return;
  await projectSubagentExecution(options, identity, 'started');
}

function assertStateWrite(status: string): void {
  if (status !== 'applied' && status !== 'duplicate') {
    throw new Error(`Session Agent state projection rejected: ${status}`);
  }
}

function streamResponseData(event: RuntimeEvent): string | undefined {
  if (event.type !== RuntimeEventType.STREAM_RESP) return undefined;
  const raw = event.payload.stream_resp;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function streamProjectionData(
  options: Pick<SessionSystemAgentProjectionOptions, 'steeringProjection' | 'originProjection'>,
  input: SessionAgentProjectionInput,
  queryKey: string | undefined,
): string | undefined {
  const raw = streamResponseData(input.event);
  if (!raw) return undefined;
  let response: unknown;
  try {
    response = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!isRecord(response)) return raw;
  const messageField = streamMessageField(response);
  if (!messageField || !isRecord(response[messageField])) return raw;
  return JSON.stringify({
    ...response,
    [messageField]: {
      ...streamMessageOrigin(response[messageField], input.context.provenance, options),
      turn_id: input.context.turnId,
      ...(queryKey ? { query_key: queryKey } : {}),
      ...(queryKey ? (options.steeringProjection?.(queryKey) ?? {}) : {}),
    },
  });
}

async function queryKeyForTurn(
  options: SessionSystemAgentProjectionOptions,
  context: Pick<SessionAgentEventContext, 'sessionId' | 'turnId'>,
): Promise<string | undefined> {
  try {
    return await options.queryKeyForTurn?.(context.sessionId, context.turnId);
  } catch {
    return undefined;
  }
}

async function projectQueryCollapse(
  project: () => Promise<void> | void | undefined,
): Promise<void> {
  try {
    await project();
  } catch {
    // The sidecar is a display projection and must not change Session/Turn durability.
  }
}

function streamMessageField(
  response: Readonly<Record<string, unknown>>,
): 'agent_message' | 'agent_message_chunk' | undefined {
  if (response.type === RespDataType.AgentMessage) return 'agent_message';
  if (response.type === RespDataType.AgentMessageChunk) return 'agent_message_chunk';
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBackgroundCompaction(metadata: unknown): boolean {
  return isRecord(metadata) && metadata.background === true;
}

/** An attempt that shows no display record at all, committed or failed (an emergency rebuild). */
function isHiddenCompaction(metadata: unknown): boolean {
  return isRecord(metadata) && metadata.hidden === true;
}

async function writeCompactionFact(
  options: SessionSystemAgentProjectionOptions,
  input: SessionCompactionDisplayInput,
  kind: 'compaction_start' | 'compaction' | 'compaction_failed',
): Promise<void> {
  const contextUsage = readCommittedContextUsage(input, kind);
  const message = {
    msg_id: `compaction-${input.attemptId}`,
    role: 'assistant',
    kind,
    timestamp: (options.nowMs ?? Date.now)(),
    ...(input.metadata ? { metadata: input.metadata } : {}),
    ...(contextUsage ? { context_usage: contextUsage } : {}),
    ...compactionFailureFields(input, kind),
    ...(input.committedRevision !== undefined && input.operationId !== undefined
      ? {
          operationId: input.operationId,
          committedRevision: input.committedRevision,
        }
      : {}),
  } as const;
  await options.messages.upsert({
    sessionId: input.context.sessionId,
    turnId: input.context.turnId,
    message,
    source: input.context.provenance?.source ?? 'agent',
  });
  options.stream.write({
    identity: `compaction:${input.attemptId}:${kind}`,
    sessionId: input.context.sessionId,
    turnId: input.context.turnId,
    kind: 'message-committed',
    data: { messages: [message] },
  });
}

/**
 * The two display-only fields a failed compaction record carries, and nothing for a running or
 * committed one. `compaction_failure` names the model that caused the failure; the upstream
 * error text stays in the log, and a record without it renders exactly as it did before.
 */
function compactionFailureFields(
  input: SessionCompactionDisplayInput,
  kind: 'compaction_start' | 'compaction' | 'compaction_failed',
): {
  readonly error?: string;
  readonly compaction_failure?: { readonly reason: string; readonly model: string };
} {
  if (kind !== 'compaction_failed') return {};
  return {
    ...(input.error === undefined ? {} : { error: describeError(input.error) }),
    ...(input.failure === undefined
      ? {}
      : {
          compaction_failure: { reason: input.failure.reason, model: input.failure.model },
        }),
  };
}

function readCommittedContextUsage(
  input: SessionCompactionDisplayInput,
  kind: 'compaction_start' | 'compaction' | 'compaction_failed',
): SessionPostCompactionContextUsage | undefined {
  return kind === 'compaction' && isRecord(input.metadata)
    ? readPostCompactionContextUsage(input.metadata.contextUsage)
    : undefined;
}

interface SessionCompactionDisplayInput {
  readonly context: SessionAgentEventContext;
  readonly attemptId: string;
  readonly operationId?: string;
  readonly committedRevision?: string;
  readonly metadata?: unknown;
  readonly error?: unknown;
  /** Present only when a model caused the failure; drives the card's one-line reason. */
  readonly failure?: SessionCompactionFailureDisplay;
}

/** Which model a failed compaction used or wanted, and why it failed. Display only. */
export interface SessionCompactionFailureDisplay {
  readonly reason: 'model_unavailable' | 'model_error';
  readonly model: string;
}

function createCompactionProjectionLane() {
  const tails = new Map<string, Promise<void>>();
  return {
    async run<T>(attemptId: string, operation: () => Promise<T>): Promise<T> {
      const previous = tails.get(attemptId) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      tails.set(attemptId, current);
      try {
        await previous;
        return await operation();
      } finally {
        release();
        if (tails.get(attemptId) === current) tails.delete(attemptId);
      }
    },
  };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'undefined';
  } catch {
    return '[unserializable]';
  }
}
