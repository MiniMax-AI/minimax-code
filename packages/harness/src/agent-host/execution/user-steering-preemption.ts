import { buildRuntimeWarningEvent, buildStreamRespEvent } from '@mavis/agent-core/event-bridge';
import {
  createLLMCallPreemption,
  type LLMCallPreemption,
  type LLMCallPreemptionSource,
  type RuntimeEvent,
} from '@mavis/agent-core/pi-turn-runner';
import { MsgType, RespDataType } from '@mavis/agent-core/protocol';
import { isTrustedCoordinatorTurn } from '../assembly/payload/local-turn-payload-transform.js';
import type { AgentHostTurnTimingPort } from '../contracts.js';
import {
  resolveInputWakeReason,
  resolveTurnWakeReasons,
} from '../preparation/turn-wake-reasons.js';
import { readBunnyAssignmentOwner } from '../preparation/session-read.js';
import {
  isPreemptingAssignmentSteering,
  isPreemptingUserSteering,
  type AgentHostSteeringMessage,
  type LocalTurnExecutionInput,
} from '../runner/contracts.js';
import { showsSendToUserText } from '../runner/output/send-to-user-display-projection.js';
import type { TurnSideEventRouter } from '../events/turn-side-event-router.js';

/** @internal `runtime.warning` code of the receipt shown when a preemption could not be requested. */
export const USER_STEERING_QUEUED_CODE = 'USER_STEERING_QUEUED';
const USER_STEERING_QUEUED_MESSAGE = '已收到，会在当前这一步完成后处理。';
/** System event that removes the streamed part of a discarded response from display. */
const ASSISTANT_RESPONSE_DISCARDED_EVENT_TYPE = 'assistant.response_discarded';

interface PreemptionLogger {
  info?(obj: unknown, msg?: string): void;
  warn?(obj: unknown, msg?: string): void;
}

/** Receipts written after their preemption attempt returned; tracked, never awaited. */
const detachedReceipts = new WeakSet<Promise<void>>();

export interface UserSteeringPreemption {
  readonly llmPreemption: LLMCallPreemption;
  /** Steering the Turn took in also woke it: a task report steered mid-Turn is still owed. */
  recordConsumedSteering(message: AgentHostSteeringMessage): void;
  close(): void;
}

type PreemptionTurnInput = Pick<
  LocalTurnExecutionInput,
  | 'session'
  | 'request'
  | 'preparation'
  | 'lease'
  | 'control'
  | 'pluginHookEventReporter'
  | 'steeringPreemptionObserver'
>;

/** Bunny's own main conversation: the trusted coordinator, not a child task Session. */
export function isBunnyMainConversationTurn(
  input: Pick<PreemptionTurnInput, 'session' | 'preparation'>,
): boolean {
  return isTrustedCoordinatorTurn(input) && !input.session.parentSessionId;
}

/**
 * Human steering can interrupt Bunny or a local Worker. Only the Worker's own
 * assigner can also interrupt it via assignment_send. It remains a machine
 * producer for consumption, display and teardown. Pi only cancels a model call.
 */
export function startUserSteeringPreemption(
  input: PreemptionTurnInput,
  logger?: PreemptionLogger,
  /**
   * Side events must share the running attempt's safety writer: they take their
   * runtime sequence from the same counter as Pi's output, so writing them
   * straight to the Turn writer would deliver a newer sequence ahead of an
   * older event still held for review.
   */
  sideEvents?: TurnSideEventRouter,
): UserSteeringPreemption | undefined {
  const { steeringSignal, peekLatestSteering } = input.control;
  if (!steeringSignal || !peekLatestSteering) return undefined;
  const assignerId = readBunnyAssignmentOwner(input.session);
  if (!assignerId && !isBunnyMainConversationTurn(input)) return undefined;
  const { sessionId, turnId } = input.lease;
  const reporter = input.pluginHookEventReporter;
  const log = { session_id: sessionId, turn_id: turnId };

  const append = async (event: RuntimeEvent): Promise<void> => {
    if (sideEvents) return sideEvents.appendEvents([event]);
    await reporter?.appendEvents([event]);
  };
  const notifyQueued = async (): Promise<void> => {
    if (!reporter) return;
    try {
      await append(
        buildRuntimeWarningEvent({
          sessionId,
          turnId,
          eventId: reporter.nextEventId('runtime_warning'),
          runtimeSeq: reporter.nextRuntimeSeq(),
          source: 'user-steering',
          category: 'notice',
          code: USER_STEERING_QUEUED_CODE,
          message: USER_STEERING_QUEUED_MESSAGE,
        }),
      );
    } catch (error) {
      logger?.warn?.(
        { ...log, error: errorMessage(error) },
        '[user-steering] queued receipt failed',
      );
    }
  };

  const wakeReasons = new Set<string>(resolveTurnWakeReasons(input.request));
  const llmPreemption = createLLMCallPreemption({
    onResendFallback: notifyQueued,
    wakeReasons: () => [...wakeReasons],
    deliversOnToolStart: showsSendToUserText,
    ...(reporter
      ? {
          onResponseDiscarded: (messageId: string) => {
            // The voided response may still hold unreleased text in review.
            sideEvents?.discardPendingMessage(messageId);
            return append(responseDiscardedEvent(reporter, sessionId, turnId, messageId));
          },
        }
      : {}),
  });

  const preempt = (source: LLMCallPreemptionSource): void => {
    try {
      const result = llmPreemption.request(source);
      logger?.info?.({ ...log, result }, '[user-steering] preemption requested');
      input.steeringPreemptionObserver?.({ sessionId, turnId }, result);
    } catch (error) {
      input.steeringPreemptionObserver?.({ sessionId, turnId }, 'failed');
      logger?.warn?.(
        { ...log, error: errorMessage(error) },
        '[user-steering] preemption failed; steering stays queued',
      );
      // Detached like compaction observations: notifyQueued catches and logs its own failure.
      detachedReceipts.add(notifyQueued());
    }
  };

  let closed = false;
  let watched: AbortSignal | undefined;
  const watch = (): void => {
    const signal = steeringSignal();
    if (!signal || signal.aborted) return;
    watched = signal;
    signal.addEventListener('abort', onSteering, { once: true });
  };
  // The controller replaces its wake signal on every admission: re-subscribe each time.
  function onSteering(): void {
    watched = undefined;
    if (closed) return;
    // An older eligible message may still be queued while a tool is running.
    const latest = peekLatestSteering?.();
    if (latest && isPreemptingUserSteering(latest)) {
      preempt('user');
    } else if (latest && assignerId && isPreemptingAssignmentSteering(latest, assignerId)) {
      preempt('assignment');
    }
    watch();
  }
  watch();

  return {
    llmPreemption,
    recordConsumedSteering: (item) => {
      const reason = resolveInputWakeReason({
        provenance: item.provenance,
        origin: item.message.origin,
      });
      if (reason) wakeReasons.add(reason);
    },
    close: () => {
      closed = true;
      watched?.removeEventListener('abort', onSteering);
      watched = undefined;
    },
  };
}

/** The runner option that enables a Turn's preemption; empty when it is off. */
export function preemptionRunOption(preemption: UserSteeringPreemption | undefined): {
  llmPreemption?: LLMCallPreemption;
} {
  return preemption ? { llmPreemption: preemption.llmPreemption } : {};
}

/** The execution input that reports each answer; latency checkpoints never fail a Turn. */
export function preemptionObserverOption(
  timing: Pick<AgentHostTurnTimingPort, 'steeringPreemption'> | undefined,
): Pick<LocalTurnExecutionInput, 'steeringPreemptionObserver'> {
  if (!timing?.steeringPreemption) return {};
  return {
    steeringPreemptionObserver: (turn, result) => {
      try {
        timing.steeringPreemption?.(turn, result);
      } catch {
        /* Observation only. */
      }
    },
  };
}

function responseDiscardedEvent(
  reporter: NonNullable<PreemptionTurnInput['pluginHookEventReporter']>,
  sessionId: string,
  turnId: string,
  messageId: string,
) {
  const eventId = reporter.nextEventId('response_discarded');
  return buildStreamRespEvent({
    sessionId,
    turnId,
    eventId,
    runtimeSeq: reporter.nextRuntimeSeq(),
    respData: {
      type: RespDataType.AgentMessage,
      agent_message: {
        msg_id: eventId,
        turn_id: turnId,
        timestamp: Date.now(),
        msg_type: MsgType.SystemEvent,
        msg_content: JSON.stringify({
          eventType: ASSISTANT_RESPONSE_DISCARDED_EVENT_TYPE,
          messageIds: [messageId],
        }),
      },
    },
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
