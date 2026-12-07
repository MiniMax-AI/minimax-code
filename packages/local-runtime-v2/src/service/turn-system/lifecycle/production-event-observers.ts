import type { LLMRetryOptions } from '@mavis/agent-core/pi-turn-runner';
import type { GlobalEventInput } from '@mavis/shared/global-events';
import type { LocalAgentTurnRunnerOptions } from '@mavis/harness';

type SessionLLMRetryEventPublisher = (event: GlobalEventInput<'session.llm_retry'>) => void;

/** Projects transient provider retry state from Turn execution onto the product event stream. */
export function createSessionLLMRetryEventObserver(
  publish: SessionLLMRetryEventPublisher,
): NonNullable<LLMRetryOptions['observer']> {
  return (event) => {
    // Only foreground/compaction retries belong to the Session retry UI wire contract.
    if (event.scope !== 'agent' && event.scope !== 'compaction') return;
    publish({
      type: 'session.llm_retry',
      payload: {
        schemaVersion: 1,
        sessionId: event.sessionId,
        turnId: event.turnId,
        callId: event.callId,
        scope: event.scope,
        status: event.status,
        retryAttempt: event.retryAttempt,
        maxRetries: event.maxRetries,
        requestAttempt: event.requestAttempt,
        ...(event.delayMs === undefined ? {} : { delayMs: event.delayMs }),
        ...(event.nextRetryAtMs === undefined ? {} : { nextRetryAtMs: event.nextRetryAtMs }),
        ...(event.waitingFor ? { waitingFor: event.waitingFor } : {}),
        ...(event.error ? { error: event.error } : {}),
      },
    });
  };
}

/** 把运行器的慢送审通知投到产品事件流，界面据此在输入框上方提示检查电脑负荷。 */
export function createContentReviewSlowEventObserver(
  publish: (event: GlobalEventInput<'content.review.slow'>) => void,
): NonNullable<LocalAgentTurnRunnerOptions['onSlowReview']> {
  return ({ sessionId, turnId, cleared }) =>
    publish({
      type: 'content.review.slow',
      payload: { sessionId, turnId, ...(cleared ? { cleared: true } : {}) },
    });
}
