import {
  EXTERNAL_PERMISSION_PREFIX,
  type AskQuestionnaireReplyPayload,
  type AskQuestionnaireState,
} from '@mavis/shared/questionnaire';

import { logger } from '../../../infra/logging/logger.js';
import type { LocalQuestionnaireServiceDeps } from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import type {
  QuestionnaireDismissReason,
  QuestionnaireRequestRecord,
} from '../../../infra/legacy-db/questionnaire-contracts.js';
import type { QuestionnaireSyncWaitInput } from '../../../infra/legacy-db/questionnaire-sync-wait-registry.js';

export function buildSyncWaitInput(
  ctx: LocalQuestionnaireServiceDeps,
  sessionId: string,
  requestId: string,
  signal: AbortSignal | undefined,
): QuestionnaireSyncWaitInput {
  const steeringProbe = ctx.hasPendingUserSteering;
  const queueProbe = ctx.hasQueuedUserInputSince;
  return {
    requestId,
    sessionId,
    ...(signal ? { signal } : {}),
    ...(steeringProbe ? { hasPendingUserSteering: () => steeringProbe(sessionId) } : {}),
    ...(queueProbe
      ? { hasQueuedUserInputSince: (sinceMs: number) => queueProbe(sessionId, sinceMs) }
      : {}),
  };
}

// 这类选项只对正在等待的外部调用有效，不可当作普通消息恢复或重发。
export function isExternalPermission(record: QuestionnaireRequestRecord) {
  return (
    record.responseMode === 'sync' &&
    record.request.requester?.toolCallId?.startsWith(EXTERNAL_PERMISSION_PREFIX) === true
  );
}

/** v2 = the row carries the immutable `response_mode` column. */
export function isV2Questionnaire(
  record: Pick<QuestionnaireRequestRecord, 'responseMode'>,
): boolean {
  return record.responseMode !== undefined;
}

export function questionnaireState(record: QuestionnaireRequestRecord): AskQuestionnaireState {
  return {
    requestId: record.requestId,
    status: record.status,
    ...(record.responseMode ? { responseMode: record.responseMode } : {}),
    ...(record.answeredAt !== undefined ? { answeredAt: record.answeredAt } : {}),
    ...(record.injectedAt !== undefined ? { injectedAt: record.injectedAt } : {}),
    ...(record.dismissedAt !== undefined ? { dismissedAt: record.dismissedAt } : {}),
  };
}

/** The state both channels carry: the row projection plus the live sync wait. */
function committedState(
  deps: Pick<LocalQuestionnaireServiceDeps, 'syncWaits'>,
  record: QuestionnaireRequestRecord,
): AskQuestionnaireState {
  return {
    ...questionnaireState(record),
    ...(record.responseMode === 'sync' && deps.syncWaits
      ? { syncWaiting: deps.syncWaits.isAwaitingReply(record.requestId) }
      : {}),
  };
}

/**
 * `questionnaire.state` for a v2 row whose `status`, `injectedAt` or
 * `dismissedAt` (skipped) changed.
 * Publishing is best-effort after the durable write: a failure is logged and
 * never rolls the change back (clients reconcile through getPending).
 *
 * Two channels leave here:
 *
 *   1. The PUBLIC `questionnaire.state` global event, which carries the state
 *      and nothing else. `dismissReason` is deliberately NOT on it: only the
 *      IM adapters read it, and `packages/shared/src/global-events/README.md`
 *      admits a field to a shared product event only when a product front end
 *      (Electron UI / CLI / RC) consumes it.
 *   2. The runtime-INTERNAL committed-state notification, which carries the
 *      state AND the skip reason in ONE message. That is what keeps an IM
 *      surface from seeing the state first and the reason later — a split would
 *      leave a window where an interrupted ask still looks answerable, and
 *      would let a later reasonless state reopen a card already made read-only.
 *
 * `dismissReason` is passed explicitly rather than derived from `reason`,
 * because the same row is published again for other reasons (the ask_user
 * call's own `sync_wait_finished`) and those must not claim a skip cause they
 * did not observe.
 */
export function publishQuestionnaireState(
  deps: Pick<
    LocalQuestionnaireServiceDeps,
    'publishGlobalEvent' | 'syncWaits' | 'emitQuestionnaireState'
  >,
  record: QuestionnaireRequestRecord,
  reason: string,
  dismissReason?: QuestionnaireDismissReason,
): void {
  if (!isV2Questionnaire(record)) return;
  const state = committedState(deps, record);
  try {
    deps.publishGlobalEvent?.({
      type: 'questionnaire.state',
      payload: {
        requestId: record.requestId,
        sessionId: record.sessionId,
        ...(record.agentName ? { agentName: record.agentName } : {}),
        state,
      },
    });
  } catch (error) {
    logger.warn(
      {
        requestId: record.requestId,
        sessionId: record.sessionId,
        responseMode: record.responseMode,
        reason,
        err: error,
      },
      'Questionnaire state event publish failed',
    );
  }
  if (isExternalPermission(record)) return;
  // The internal half. Best-effort and never awaited: a subscriber failure
  // must not surface as a publish error, and the questionnaire service stays
  // authoritative either way.
  try {
    deps.emitQuestionnaireState?.({
      record,
      state,
      ...(dismissReason ? { dismissReason } : {}),
    });
  } catch (error) {
    logger.warn(
      { requestId: record.requestId, reason, err: error },
      'Questionnaire internal state notification failed',
    );
  }
}

/**
 * A reply in which every step was skipped with no option, no Others choice
 * and no text carries no answer. For v2 questionnaires it is handled like a
 * dismiss (the question stays answerable) instead of consuming the one
 * allowed answer.
 */
export function isSkipOnlyReply(reply: AskQuestionnaireReplyPayload): boolean {
  return (
    reply.answers.length > 0 &&
    reply.answers.every(
      (answer) =>
        (answer.selectedOptionIds ?? []).length === 0 &&
        answer.selectedOther !== true &&
        !answer.otherText?.trim(),
    )
  );
}
