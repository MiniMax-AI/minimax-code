import { QUESTIONNAIRE_TTL_MS } from '@mavis/shared/questionnaire';

import type {
  LocalQuestionnaireServiceDeps,
  QuestionnaireRecoveryStats,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { emitQuestionnaireAsk } from '../orchestration/ask-delivery.js';
import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';
import { logger } from '../../../infra/logging/logger.js';
import {
  isExternalPermission,
  isV2Questionnaire,
  publishQuestionnaireState,
} from '../response-mode/v2-state.js';

interface StartupInjectReplyResult {
  completed: boolean;
  admissionMode?: 'started' | 'duplicate' | 'queued';
  status?: number;
  error?: string;
}

/**
 * Startup recovery for ordinary Questionnaire rows, split out of the service
 * so the class stays inside the local-runtime layout budget. Owned action
 * recovery is owner-managed after its dependencies are ready; this path keeps
 * ordinary reply injection and pending replay independent from owner failures.
 */
/**
 * Which caller started this pass. Both run in one process lifetime and only one
 * of them waits for `channelRestoreReady`, so the trigger is the first thing to
 * check when a restart rebuilt no IM answer entry.
 */
export type QuestionnaireRecoveryTrigger = 'startup' | 'auth';

interface StartupRecoveryInput {
  readonly deps: LocalQuestionnaireServiceDeps;
  /** Defaults to `startup`; see {@link QuestionnaireRecoveryTrigger}. */
  readonly trigger?: QuestionnaireRecoveryTrigger;
  readonly injectReply: (
    record: QuestionnaireRequestRecord,
    reply: NonNullable<QuestionnaireRequestRecord['replyPayload']>,
  ) => Promise<StartupInjectReplyResult>;
  /**
   * v2 rows (response_mode set) redeliver through steer / queue-front and own
   * their injected_at write; the legacy resume + unconditional markInjected
   * below would mark a merely queued answer as delivered.
   */
  readonly recoverV2Answer?: (record: QuestionnaireRequestRecord) => Promise<boolean>;
  readonly wakeQueueAfterDuplicateResume: (record: QuestionnaireRequestRecord) => Promise<void>;
  /**
   * Wakes a Session that may hold queued messages behind an async countdown;
   * a no-op when its queue is empty.
   */
  readonly wakeAsyncCountdownQueue?: (sessionId: string) => Promise<void>;
  readonly ttlMs?: number;
  /** Runtime close: no further reply injection or ask replay starts. */
  readonly signal?: AbortSignal;
}

export async function recoverQuestionnairesOnStartup(
  input: StartupRecoveryInput,
): Promise<QuestionnaireRecoveryStats> {
  const { deps } = input;
  const aborted = () => input.signal?.aborted === true;
  let expired = await expireStaleQuestionnairesOnStartup(input);
  let reinjected = 0;
  let reemitted = 0;
  if (aborted()) return { expired, reinjected, reemitted };
  for (const record of await deps.store.findAnsweredPendingInject()) {
    if (aborted()) return { expired, reinjected, reemitted };
    if (await recoverAnsweredQuestionnaire(input, record)) reinjected += 1;
  }
  if (aborted()) return { expired, reinjected, reemitted };
  const pendingForRecovery = await deps.store.findAllPendingForRecovery();
  // Counts only, never ids or payloads: this is the line that says whether the
  // pass had any IM row to replay at all, and which caller ran it.
  logger.info(
    {
      trigger: input.trigger ?? 'startup',
      pendingRows: pendingForRecovery.length,
      imRows: pendingForRecovery.filter((record) => record.originChannelContext !== undefined)
        .length,
    },
    'Questionnaire startup recovery replaying pending asks',
  );
  for (const record of [...pendingForRecovery].reverse()) {
    if (aborted()) return { expired, reinjected, reemitted };
    if (isExternalPermission(record)) {
      expired += await expireUnclaimedPermission(deps, record);
      continue;
    }
    emitQuestionnaireAsk(deps, record, 'recovery');
    reemitted += 1;
  }
  await wakeAsyncCountdownQueues(input, pendingForRecovery, aborted);
  return { expired, reinjected, reemitted };
}

/**
 * An async countdown holds earlier queued messages with an in-memory timer
 * that died with the last process, and nothing else dispatches an idle
 * Session's queue after a restart. Wake each Session with an unanswered async
 * questionnaire once: queue selection then re-arms the timer at the original
 * deadline, or lets the messages run when the countdown ended while the
 * runtime was down.
 */
async function wakeAsyncCountdownQueues(
  input: StartupRecoveryInput,
  pending: readonly QuestionnaireRequestRecord[],
  aborted: () => boolean,
): Promise<void> {
  if (!input.wakeAsyncCountdownQueue) return;
  const sessionIds = new Set(
    pending.filter((record) => record.responseMode === 'async').map((record) => record.sessionId),
  );
  for (const sessionId of sessionIds) {
    if (aborted()) return;
    await input.wakeAsyncCountdownQueue(sessionId);
  }
}

async function expireUnclaimedPermission(
  deps: LocalQuestionnaireServiceDeps,
  record: QuestionnaireRequestRecord,
) {
  if (deps.syncWaits?.has(record.requestId)) return 0;
  if (!(await deps.store.expirePendingRequest(record.requestId, record.createdAt + 1))) return 0;
  publishQuestionnaireState(deps, { ...record, status: 'expired' }, 'external_call_ended');
  return 1;
}

async function recoverAnsweredQuestionnaire(
  input: StartupRecoveryInput,
  record: QuestionnaireRequestRecord,
): Promise<boolean> {
  if (isExternalPermission(record)) return false;
  if (!record.replyPayload || record.request.purpose === 'goal') return false;
  if (record.responseMode && input.recoverV2Answer) return input.recoverV2Answer(record);
  return reinjectAnsweredReply(input, record, record.replyPayload);
}

async function reinjectAnsweredReply(
  input: StartupRecoveryInput,
  record: QuestionnaireRequestRecord,
  replyPayload: NonNullable<QuestionnaireRequestRecord['replyPayload']>,
): Promise<boolean> {
  const { deps } = input;
  try {
    const result = await input.injectReply(record, replyPayload);
    if (!result.completed) {
      deps.emitBusEvent('questionnaire.recovery_inject_failed', {
        requestId: record.requestId,
        sessionId: record.sessionId,
        ...(result.status !== undefined ? { status: result.status } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      return false;
    }
    await deps.store.markInjected(record.requestId, deps.nowMs());
    if (result.admissionMode === 'duplicate') {
      await input.wakeQueueAfterDuplicateResume(record);
    }
    return true;
  } catch (err) {
    deps.emitBusEvent('questionnaire.recovery_inject_failed', {
      requestId: record.requestId,
      sessionId: record.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Bulk-expires ordinary pending rows past the TTL. It only rewrites local
 * Questionnaire state, so the v2 runtime runs it before readiness while reply
 * injection and ask replay stay in the background startup recovery.
 */
export async function expireStaleQuestionnairesOnStartup(input: {
  readonly deps: LocalQuestionnaireServiceDeps;
  readonly ttlMs?: number;
}): Promise<number> {
  const { deps } = input;
  const cutoff = deps.nowMs() - (input.ttlMs ?? QUESTIONNAIRE_TTL_MS);
  // v2 clients merge `questionnaire.state` snapshots, so each v2 row this
  // bulk expiry flips must be announced; legacy rows keep the silent baseline.
  const expiringV2 = (await deps.store.findAllPendingForRecovery()).filter(
    (record) => isV2Questionnaire(record) && record.createdAt < cutoff,
  );
  const expired = await deps.store.expirePendingOlderThan(cutoff);
  await publishExpiredV2(deps, expiringV2);
  return expired;
}

async function publishExpiredV2(
  deps: LocalQuestionnaireServiceDeps,
  candidates: readonly QuestionnaireRequestRecord[],
): Promise<void> {
  for (const candidate of candidates) {
    const current = await deps.store.get(candidate.requestId);
    if (current?.status !== 'expired') {
      // Answered (or deleted) between the read and the expiry: nothing expired.
      logger.info(
        {
          requestId: candidate.requestId,
          sessionId: candidate.sessionId,
          responseMode: candidate.responseMode,
          status: current?.status ?? 'deleted',
          reason: 'not_expired_by_startup',
        },
        'Questionnaire v2 startup expiry skipped',
      );
      continue;
    }
    logger.info(
      {
        requestId: current.requestId,
        sessionId: current.sessionId,
        responseMode: current.responseMode,
        reason: 'expired_at_startup',
      },
      'Questionnaire v2 expired at startup',
    );
    publishQuestionnaireState(deps, current, 'expired_at_startup');
  }
}
