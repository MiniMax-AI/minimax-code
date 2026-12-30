import type { RuntimeConversation } from '@mavis/conversation-contract';

import { logger } from '../../../infra/logging/index.js';
import { THREAD_GOAL_PAUSED_ABORT_REASON } from '../../turn-system/index.js';
import { detach } from './detach.js';
import type { GoalMessageInput, GoalOwnerDeps } from '../contracts.js';
import {
  readThreadGoalContinuationOrigin,
  threadGoalContinuationClientRequestId,
  threadGoalRearmClientRequestId,
} from '../continuation/kickoff.js';

type ConversationPort = Pick<RuntimeConversation, 'ingress'>;

type ConversationBackedDeps = Pick<
  GoalOwnerDeps,
  | 'startContinuationTurn'
  | 'steerContinuationTurn'
  | 'enqueuePostTurnContinuation'
  | 'abortThreadGoalTurn'
>;

/**
 * The Goal owner's four Turn-producing operations, expressed over the runtime
 * conversation ingress. Every Goal Turn is submitted with source `thread-goal`
 * and a hidden user message, so queue admission, the Goal binding and history
 * rendering all recognize it.
 */
export function createGoalConversationPorts(input: {
  readonly conversation: () => ConversationPort;
}): ConversationBackedDeps {
  const { conversation } = input;
  return {
    startContinuationTurn: async (sessionId, message, displayContent) => {
      const clientRequestId = epochContinuationClientRequestId(message);
      const accepted = await conversation().ingress.submit({
        sessionId,
        source: 'thread-goal',
        allowQueue: true,
        message: {
          ...message,
          hideUserMessage: true,
          ...(displayContent ? { displayContent } : {}),
        },
        ...(clientRequestId ? { clientRequestId } : {}),
      });
      return { status: 'started', turnId: accepted.turnId };
    },
    steerContinuationTurn: async ({
      sessionId,
      message,
      idempotencyKey,
      displayContent,
      onAccepted,
    }) => {
      const result = await conversation().ingress.steer({
        sessionId,
        source: 'thread-goal',
        producerId: 'thread-goal-objective',
        idempotencyKey,
        message: {
          content: message.content,
          attachments: message.attachments.map((attachment) => ({ ...attachment })),
          origin: message.origin,
          hideUserMessage: true,
          ...(displayContent ? { displayContent } : {}),
        },
        preDelivery: {
          accept: async (accepted) => {
            await onAccepted(accepted);
          },
        },
      });
      if (result.mode === 'queued') {
        // Only a user side message (raceFallback) is ever queued; Goal steers never ask for it.
        throw new Error(`Goal continuation steer was queued unexpectedly: ${result.turnId}`);
      }
      if (result.mode === 'activated') detach(observeActivatedSteer(sessionId, result));
      return result;
    },
    enqueuePostTurnContinuation: async (continuation) => {
      const accepted = await conversation().ingress.submit({
        sessionId: continuation.sessionId,
        source: 'thread-goal',
        allowQueue: true,
        message: { ...continuation.message, hideUserMessage: true },
        clientRequestId:
          continuation.clientRequestId ??
          threadGoalContinuationClientRequestId(continuation.turnId),
      });
      if (!accepted.queue) {
        throw new Error(`Thread Goal continuation submit did not queue: ${continuation.sessionId}`);
      }
    },
    abortThreadGoalTurn: (sessionId, turnId) =>
      conversation().ingress.abort(sessionId, THREAD_GOAL_PAUSED_ABORT_REASON, turnId),
  };
}

/**
 * Key an `active` continuation by the Goal epoch it was built at.
 *
 * Every path that hands the Goal its next Turn at one epoch — a resume, a
 * repeated resume, the re-arm after a busy Turn settles — then folds onto one
 * Queue item and one Turn receipt, so racing starts cannot run the Goal twice.
 * A new epoch gets a new key and therefore a Turn of its own.
 */
function epochContinuationClientRequestId(
  message: Pick<GoalMessageInput, 'origin'>,
): string | undefined {
  const origin = readThreadGoalContinuationOrigin(message.origin);
  if (!origin || origin.kind !== 'active') return undefined;
  return threadGoalRearmClientRequestId({ goalId: origin.goalId, updatedAt: origin.goalUpdatedAt });
}

async function observeActivatedSteer(
  sessionId: string,
  result: { readonly turnId: string; readonly completion: Promise<unknown> },
): Promise<void> {
  try {
    await result.completion;
  } catch (error) {
    logger.warn(
      { sessionId, turnId: result.turnId },
      `Thread Goal objective steering activated Turn failed after admission: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
