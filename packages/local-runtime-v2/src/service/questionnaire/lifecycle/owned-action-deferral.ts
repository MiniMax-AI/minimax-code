import { ConversationTurnRejectedError } from '@mavis/conversation-contract';

import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';

/** Rejections that only mean "not now"; a Plan review card holds the session like an active Turn. */
const TRANSIENT_REJECTIONS: Readonly<Record<string, true>> = {
  'active-turn': true,
  'compaction-active': true,
  'session-mutating': true,
  'policy:plan:lifecycle-active': true,
};

/**
 * A ready Plugin preparation card whose continuation met a busy session: the
 * answer is saved and the owner's reconciler resumes it once the session is
 * free, so this is a deferral, not a delivery failure.
 */
export function isDeferredPluginContinuation(
  record: QuestionnaireRequestRecord,
  err: unknown,
): boolean {
  return (
    err instanceof ConversationTurnRejectedError &&
    TRANSIENT_REJECTIONS[err.reason] === true &&
    record.request.mode === 'plugin-preparation'
  );
}

/** Thrown by owned-action reconciliation when only busy-session deferrals remain. */
export class OwnedActionDeferredError extends Error {
  override readonly name = 'OwnedActionDeferredError';

  constructor(readonly requestIds: readonly string[]) {
    super(
      `Owned Questionnaire continuation deferred until the session is idle: ${requestIds.join(', ')}`,
    );
  }
}
