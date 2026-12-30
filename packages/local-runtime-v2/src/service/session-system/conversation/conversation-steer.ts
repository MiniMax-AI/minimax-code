import { callbackify } from 'node:util';
import type { ConversationSteerResult } from '@mavis/conversation-contract';
import { logger } from '../../../infra/logging/logger.js';

import type { MatrixToolLogger } from '@mavis/agent-tools/desktop';

export interface SteerCompletionObserver {
  readonly sessionId: string;
  readonly matrixLogger?: MatrixToolLogger;
  /** Short producer label used in the runtime warning. */
  readonly producer: string;
}

/**
 * An `activated` steer starts a Turn and therefore owns its completion. A
 * producer that only needs the admission ACK still has to consume that
 * completion, otherwise a rejected Turn surfaces as an unhandled rejection in
 * the runtime process.
 */
export function observeSteerCompletion(
  result: ConversationSteerResult,
  observer: SteerCompletionObserver,
): ConversationSteerResult {
  if (result.mode !== 'activated') return result;
  callbackify(logSteerCompletion)(result, observer, (error) => {
    if (error) {
      logger.warn(
        { sessionId: observer.sessionId, turnId: result.turnId, error },
        'Steer completion observer failed',
      );
    }
  });
  return result;
}

async function logSteerCompletion(
  result: Extract<ConversationSteerResult, { mode: 'activated' }>,
  observer: SteerCompletionObserver,
): Promise<void> {
  try {
    await result.completion;
  } catch (error) {
    observer.matrixLogger?.warn(
      { sessionId: observer.sessionId, turnId: result.turnId },
      `${observer.producer} activated Turn failed after admission: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
