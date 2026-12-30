import type { AskQuestionnaireRequest } from '@mavis/shared/questionnaire';
import {
  ASYNC_QUESTIONNAIRE_COUNTDOWN_SECONDS,
  type LocalQuestionnaireServiceDeps,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';

/** Read compatibility only: old persisted deadlines never become new UI deadlines. */
export function getQuestionnaireCountdownSeconds(request: AskQuestionnaireRequest): number {
  const legacyDeadline = (request as AskQuestionnaireRequest & { blockingExpiresAt?: number })
    .blockingExpiresAt;
  const duration =
    request.countdownSeconds ??
    (typeof legacyDeadline === 'number' && typeof request.createdAt === 'number'
      ? (legacyDeadline - request.createdAt) / 1000
      : undefined);
  return typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0
    ? duration
    : ASYNC_QUESTIONNAIRE_COUNTDOWN_SECONDS;
}

function projectQuestionnaireAttribution(
  deps: Pick<LocalQuestionnaireServiceDeps, 'resolveRequestAttribution'>,
  source: QuestionnaireRequestRecord,
): QuestionnaireRequestRecord {
  const existing = source.request.requester;
  const resolved = deps.resolveRequestAttribution?.(source.sessionId);
  if (!resolved?.taskSessionId && !resolved?.bunnyMainSessionId) return source;
  return {
    ...source,
    request: {
      ...source.request,
      requester: {
        sessionId: existing?.sessionId ?? source.sessionId,
        ...(existing ?? {}),
        ...(resolved.taskSessionId ? { taskSessionId: resolved.taskSessionId } : {}),
        ...(resolved.bunnyMainSessionId ? { bunnyMainSessionId: resolved.bunnyMainSessionId } : {}),
      },
    },
  };
}

/** Transient domain projection; never write syncWaiting back to request_json. */
export function projectQuestionnaireRecord(
  deps: Pick<
    LocalQuestionnaireServiceDeps,
    'syncWaits' | 'isOriginTurnRunning' | 'resolveRequestAttribution'
  >,
  source: QuestionnaireRequestRecord,
): QuestionnaireRequestRecord {
  const record = projectQuestionnaireAttribution(deps, projectPluginPreparationOutcome(source));
  if (!record.responseMode) return record;
  const request = { ...record.request } as AskQuestionnaireRequest & { blockingExpiresAt?: number };
  delete request.blockingExpiresAt;
  return {
    ...record,
    request: {
      ...request,
      status: record.status,
      responseMode: record.responseMode,
      ...(deps.isOriginTurnRunning && record.request.requester?.runId
        ? {
            originTurnRunning: deps.isOriginTurnRunning(
              record.sessionId,
              record.request.requester.runId,
            ),
          }
        : {}),
      ...projectResponseModeFields(deps, record),
      ...(record.answeredAt !== undefined ? { answeredAt: record.answeredAt } : {}),
      ...(record.injectedAt !== undefined ? { injectedAt: record.injectedAt } : {}),
    },
  };
}

/** Async rows carry their countdown; sync rows carry the live wait when the registry is wired. */
function projectResponseModeFields(
  deps: Pick<LocalQuestionnaireServiceDeps, 'syncWaits'>,
  record: QuestionnaireRequestRecord,
): Pick<AskQuestionnaireRequest, 'countdownSeconds' | 'syncWaiting'> {
  if (record.responseMode === 'async') {
    return { countdownSeconds: getQuestionnaireCountdownSeconds(record.request) };
  }
  return deps.syncWaits ? { syncWaiting: deps.syncWaits.isAwaitingReply(record.requestId) } : {};
}

/**
 * Plugin preparation outcome is derived from the row, never stored: an
 * answered card was verified ready; a dismissed card was declined.
 */
export function projectPluginPreparationOutcome(
  record: QuestionnaireRequestRecord,
): QuestionnaireRequestRecord {
  const preparation = record.request.modePayload?.pluginPreparation;
  if (record.request.mode !== 'plugin-preparation' || !preparation) return record;
  const projected = { ...preparation };
  delete projected.outcome;
  if (record.status === 'answered') projected.outcome = 'ready';
  if (record.status === 'dismissed') projected.outcome = 'declined';
  return {
    ...record,
    request: {
      ...record.request,
      modePayload: { ...record.request.modePayload, pluginPreparation: projected },
    },
  };
}
