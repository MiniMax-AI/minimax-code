import { randomUUID } from 'node:crypto';

import { initializeQuestionnaireLifecycles } from '../initialize.js';
import {
  QUESTIONNAIRE_TTL_MS,
  type AskQuestionnaireReplyPayload,
} from '@mavis/shared/questionnaire';

import type {
  AsyncCountdownQueueHold,
  BeginQuestionnaireInput,
  BeginQuestionnaireResult,
  BeginOwnedQuestionnaireInput,
  DismissQuestionnaireInput,
  DismissQuestionnaireResult,
  LocalQuestionnaireServiceDeps,
  OwnedQuestionnaireOperations,
  QuestionnaireRecoveryStats,
  ReplyQuestionnaireInput,
  ReplyQuestionnaireResult,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { LocalQuestionnaireError } from '../../../infra/legacy-db/questionnaire-errors.js';
import { logger } from '../../../infra/logging/logger.js';
import {
  QuestionnaireValidationError,
  sanitizeReplyAnswers,
  validateQuestionnaireReply,
} from '../../../infra/legacy-db/questionnaire-normalize.js';
import {
  isOwnedQuestionnaireRequest,
  QuestionnaireOwnedActionLifecycle,
} from '../lifecycle/owned-action-lifecycle.js';
import { QuestionnaireGenericReplyLifecycle } from '../lifecycle/generic-reply-lifecycle.js';
import {
  injectOrdinaryQuestionnaireReply,
  type OrdinaryReplyInjectionResult,
} from './ordinary-reply-injection.js';
import { isStrandedAnsweredReply } from '../lifecycle/reply-fallback.js';
import {
  expireStaleQuestionnairesOnStartup,
  recoverQuestionnairesOnStartup,
  type QuestionnaireRecoveryTrigger,
} from '../recovery/startup-recovery.js';
import { QuestionnaireV2Lifecycle } from '../response-mode/v2-lifecycle.js';
import {
  buildSyncWaitInput,
  isExternalPermission,
  isV2Questionnaire,
  publishQuestionnaireState,
} from '../response-mode/v2-state.js';
import { markV2Injected } from '../response-mode/v2-answer-delivery.js';
import { QuestionnaireRequestLifecycle } from '../lifecycle/request-lifecycle.js';
import type {
  QuestionnaireReplyTarget,
  QuestionnaireRequestRecord,
} from '../../../infra/legacy-db/questionnaire-contracts.js';
import { runUserInput, submittedRequest } from '../../session-system/index.js';
import { QuestionnaireServiceSupport } from './service-support.js';

import { projectPluginPreparationOutcome, projectQuestionnaireRecord } from './request-view.js';

import {
  isExpiredPluginPreparation,
  isLocalPluginPreparationTarget,
  PLUGIN_PREPARATION_MODE,
} from '../lifecycle/plugin-preparation.js';

/** @internal Re-exported only for focused integration tests. */
export { QUESTIONNAIRE_TTL_MS };
export { LocalQuestionnaireError };
export type {
  BeginQuestionnaireInput,
  BeginQuestionnaireResult,
  BeginOwnedQuestionnaireInput,
  DismissQuestionnaireInput,
  DismissQuestionnaireResult,
  LocalQuestionnaireServiceDeps,
  OwnedQuestionnaireOperations,
  QuestionnaireWorkOwner,
  QuestionnaireRecoveryStats,
  QuestionnaireRequestAdmission,
  QuestionnaireOwnedActionHandler,
  ReplyQuestionnaireInput,
  ReplyQuestionnaireResult,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
export type { QuestionnaireRequestRecord };

// 外部助手可以请求编辑本机文件或确认计费。以持久化的请求和服务端来源为准。
function blockedExternalPermission(
  input: { fromLocalDesktop?: boolean },
  record: QuestionnaireRequestRecord | null | undefined,
) {
  return input.fromLocalDesktop !== true && record && isExternalPermission(record);
}

function normalizeOwnedReply(
  record: QuestionnaireRequestRecord,
  input: ReplyQuestionnaireInput,
): AskQuestionnaireReplyPayload {
  try {
    validateQuestionnaireReply(record.request, input.reply);
    const automatic = input.source === 'auto';
    return {
      schemaVersion: 2,
      requestId: input.reply.requestId,
      answers: sanitizeReplyAnswers(input.reply),
      submittedAt: input.reply.submittedAt,
      source: automatic ? 'automatic_timeout' : 'user',
      ...(!automatic && input.remoteControl === true ? { remoteControl: true } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err instanceof QuestionnaireValidationError
        ? 'QUESTIONNAIRE_INVALID_REPLY'
        : 'VALIDATION_ERROR';
    throw new LocalQuestionnaireError(400, code, message);
  }
}

export class LocalQuestionnaireService extends QuestionnaireServiceSupport {
  private readonly genericReplyLifecycle: QuestionnaireGenericReplyLifecycle;
  private readonly ownedActionLifecycle: QuestionnaireOwnedActionLifecycle;
  private readonly requestLifecycle: QuestionnaireRequestLifecycle;
  private readonly v2Lifecycle: QuestionnaireV2Lifecycle;

  constructor(deps: LocalQuestionnaireServiceDeps) {
    super(deps);
    const lifecycles = initializeQuestionnaireLifecycles(deps, {
      injectReply: (record, reply, continuationIdentity) =>
        this.injectReply(record, reply, continuationIdentity),
      wakeQueueAfterDuplicateResume: (record) => this.wakeQueueAfterDuplicateResume(record),
    });
    this.requestLifecycle = lifecycles.requestLifecycle;
    this.v2Lifecycle = lifecycles.v2Lifecycle;
    this.ownedActionLifecycle = lifecycles.ownedActionLifecycle;
    this.genericReplyLifecycle = lifecycles.genericReplyLifecycle;
  }

  async begin(input: BeginQuestionnaireInput): Promise<BeginQuestionnaireResult> {
    return this.requestLifecycle.begin(input);
  }

  /** 外部助手的权限选项属于原协议。只接受用户亲自选中的一项，不套用默认推荐或超时授权。 */
  async askExternalPermission(input: {
    sessionId: string;
    agentName: string;
    turnId: string;
    signal: AbortSignal;
    title: string;
    question: string;
    options: readonly { optionId: string; name: string; kind: string }[];
  }): Promise<string | undefined> {
    const { sessionId, agentName, turnId, signal, options } = input;
    const waits = this.deps.syncWaits;
    if (!waits || signal.aborted || !options.length) return;
    const choices = options.map((option, i) => ({ id: `choice_${i}`, label: option.name }));
    const { requestId, record } = await this.requestLifecycle.beginExternalPermission({
      sessionId,
      agentName,
      runId: turnId,
      toolInput: {
        title: input.title,
        steps: [
          { id: 'permission', question: input.question, selectionMode: 'single', options: choices },
        ],
      },
    });
    try {
      const outcome = await waits.wait(buildSyncWaitInput(this.deps, sessionId, requestId, signal));
      if (
        outcome.kind !== 'answered' ||
        !isLocalPermissionReply(outcome.reply, requestId) ||
        signal.aborted
      )
        return;
      if (outcome.buffered) await markV2Injected(this.deps, requestId, 'tool_result_buffered');
      const id = selectedExternalChoice(outcome.reply);
      return options[choices.findIndex((choice) => choice.id === id)]?.optionId;
    } finally {
      waits.release(requestId, 'ask_user_call_finished');
      waits.finishAnswerDelivery(requestId);
      await this.deps.store.expirePendingRequest(requestId, record.createdAt + 1);
      const current = await this.deps.store.get(requestId);
      if (current) publishQuestionnaireState(this.deps, current, 'sync_wait_finished');
    }
  }

  async beginOwned(input: BeginOwnedQuestionnaireInput): Promise<BeginQuestionnaireResult> {
    return this.requestLifecycle.beginOwned(input);
  }

  async reply(input: ReplyQuestionnaireInput): Promise<ReplyQuestionnaireResult> {
    const candidate = await this.deps.store.get(input.requestId);
    if (blockedExternalPermission(input, candidate))
      throw new LocalQuestionnaireError(403, 'LOCAL_ONLY', 'Local desktop only');
    const route = async () => {
      const result = await this.routeReply(input, candidate);
      this.deps.onQuestionnaireResolved?.(input.requestId);
      return result;
    };
    // The user's answer to a coordinator's main conversation is run by its inbox's Worker (spec
    // 5.1); the row is read here anyway, so the hand-over costs no extra read. An answer the
    // Runtime gave itself after a timeout is not the user's input.
    if (input.source === 'auto' || !candidate?.sessionId) return route();
    return runUserInput(
      this.deps.userInputInbox?.(),
      [
        {
          kind: 'questionnaire_answer',
          targetSessionId: candidate.sessionId,
          // A v2 question can be answered more than once: each submission is its own.
          dedupeKey: `questionnaire_answer:${input.requestId}:${randomUUID()}`,
          payload: submittedRequest(input),
        },
      ],
      route,
    );
  }

  private async routeReply(
    input: ReplyQuestionnaireInput,
    candidate: QuestionnaireRequestRecord | null | undefined,
  ): Promise<ReplyQuestionnaireResult> {
    // Route by the stored column: v2 rows have their own reply rules and are
    // never Goal-owned; legacy rows keep the original Goal / generic paths.
    if (candidate && isV2Questionnaire(candidate)) return this.v2Lifecycle.reply(input);
    if (
      Array.isArray(input.reply.answers) &&
      input.reply.answers.some((answer) => answer?.contextImages?.length)
    ) {
      throw new LocalQuestionnaireError(
        400,
        'QUESTIONNAIRE_CONTEXT_IMAGES_UNSUPPORTED',
        'Context images require a v2 questionnaire.',
      );
    }
    if (candidate?.request.purpose === 'goal') return this.replyOwned(input);
    return this.genericReplyLifecycle.reply(input);
  }

  /** The operations the work owner (the v2 Goal owner) drives for its own requests. */
  ownedOperations(): OwnedQuestionnaireOperations {
    return this.createOwnedOperations((input) => this.reply(input));
  }

  private async replyOwned(input: ReplyQuestionnaireInput): Promise<ReplyQuestionnaireResult> {
    const { record, workOwner } = await this.requireCurrentOwnedRecord(input);
    const reply = normalizeOwnedReply(record, input);

    const releaseInjection = this.tryAcquireReplyInjection(record.requestId);
    if (!releaseInjection) {
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_REPLY_IN_FLIGHT',
        'Questionnaire reply injection is already in progress',
      );
    }
    try {
      const answeredAt = reply.submittedAt;
      if (input.source === 'auto' && !this.canStartAutoReply(record.sessionId)) {
        throw new LocalQuestionnaireError(
          410,
          'QUESTIONNAIRE_AUTO_REPLY_CANCELLED',
          'Questionnaire auto reply was cancelled by the runtime lifecycle',
        );
      }
      const won =
        input.source === 'auto'
          ? await this.deps.store.markAnsweredIfLatestPendingWhen(
              {
                requestId: record.requestId,
                sessionId: record.sessionId,
                answeredAt,
                replyPayload: reply,
              },
              () => workOwner?.acceptsAutomaticAnswer(record) === true,
            )
          : await this.deps.store.markAnswered(record.requestId, answeredAt, reply);
      if (!won) await this.throwCurrentTerminalState(record.requestId);
      if (input.source !== 'auto') this.deps.autoReplyScheduler?.cancel(record.requestId);
      const injected = await this.injectPersistedReply(
        record,
        reply,
        'questionnaire.inject_failed',
        input.source === 'auto',
      );
      this.publishQuestionnaireEvent('questionnaire.dismiss', {
        requestId: record.requestId,
        sessionId: record.sessionId,
        agentName: record.agentName,
        status: 'answered',
      });
      return {
        ok: true,
        requestId: record.requestId,
        sessionId: record.sessionId,
        ...(record.agentName ? { agentName: record.agentName } : {}),
        answeredAt,
        injected,
      };
    } finally {
      releaseInjection();
    }
  }

  /** Resolves an owned reply target only while its session and owner work are still current. */
  private async requireCurrentOwnedRecord(input: ReplyQuestionnaireInput): Promise<{
    record: QuestionnaireRequestRecord;
    workOwner: LocalQuestionnaireServiceDeps['workOwner'];
  }> {
    const record = await this.requireMutableRecord(input.requestId, input.agentName, 'reply');
    const session = await this.deps.getSessionById(record.sessionId);
    if (!session) {
      await this.deps.store.delete(record.requestId);
      throw new LocalQuestionnaireError(404, 'SESSION_NOT_FOUND', record.sessionId);
    }
    const workOwner = this.deps.workOwner;
    const admission = workOwner ? await workOwner.admitReply(record) : { current: false as const };
    if (!admission.current) {
      await this.supersedeStaleOwnedRequest(record, admission.currentOwnerId);
      throw new LocalQuestionnaireError(
        410,
        'QUESTIONNAIRE_GOAL_NO_LONGER_CURRENT',
        'Questionnaire request no longer belongs to the current Goal',
      );
    }
    return { record, workOwner };
  }

  async dismiss(input: DismissQuestionnaireInput): Promise<DismissQuestionnaireResult> {
    const candidate = await this.deps.store.get(input.requestId);
    if (blockedExternalPermission(input, candidate))
      throw new LocalQuestionnaireError(403, 'LOCAL_ONLY', 'Local desktop only');
    // v2 skip/close only records the skip; the row stays pending and answerable.
    if (candidate && isV2Questionnaire(candidate)) return this.v2Lifecycle.dismiss(input);
    const record = await this.requireDismissibleRecord(input.requestId, input.agentName);
    // Retract before the CAS: a queued degraded reply that the dispatcher
    // already claimed cannot be recalled, and reporting a successful dismiss
    // over an answer that still executes would be a lie. Failing here leaves
    // the record answered and the queue untouched.
    if (record.status === 'answered') await this.retractPendingDegradedReply(record);
    const dismissedAt = this.deps.nowMs();
    const ok = await this.deps.store.markDismissed(record.requestId, dismissedAt);
    if (!ok) {
      throw new LocalQuestionnaireError(
        410,
        'QUESTIONNAIRE_NOT_PENDING',
        `Questionnaire request is ${record.status}`,
      );
    }
    if (record.request.purpose === 'goal') {
      this.deps.autoReplyScheduler?.cancel(record.requestId);
    }
    if (isOwnedQuestionnaireRequest(record.request)) {
      await this.dismissOwnedAction(record, dismissedAt);
    }
    this.deps.publishGlobalEvent?.({
      type: 'questionnaire.dismiss',
      payload: {
        requestId: record.requestId,
        sessionId: record.sessionId,
        agentName: record.agentName,
        status: 'dismissed',
      },
    });
    // Kick the turn-terminal fan-out so `dispatchApiQueuedTurns` /
    // cron BusyQueue / channel drain all get a chance to promote
    // whatever the user enqueued while the ask_user was pending. The
    // reply/answer path drains via its direct resume Turn,
    // but dismiss does not inject a synthetic turn by design — without
    // this explicit kick the session stays idle and queued messages
    // never leave the queue (fires only on hosts that wired the hook).
    this.deps.notifySessionTurnFinished?.(record.sessionId, 'finished');
    this.deps.onQuestionnaireResolved?.(record.requestId);
    return {
      ok: true,
      requestId: record.requestId,
      sessionId: record.sessionId,
      ...(record.agentName ? { agentName: record.agentName } : {}),
      dismissedAt,
    };
  }

  /** Hands a dismissed owned request to its owner; failures surface as questionnaire.inject_failed. */
  private async dismissOwnedAction(
    record: QuestionnaireRequestRecord,
    dismissedAt: number,
  ): Promise<void> {
    try {
      const dismissedRecord = { ...record, status: 'dismissed' as const, dismissedAt };
      const decision = await this.ownedActionLifecycle.route(
        dismissedRecord,
        { kind: 'dismiss' },
        true,
      );
      if (decision.kind !== 'handled') {
        throw new Error(`Owned Questionnaire dismiss must be handled for ${record.requestId}`);
      }
      await this.deps.store.markInjected(record.requestId, this.deps.nowMs());
      await this.ownedActionLifecycle.notifyAfterConsumed({
        record: dismissedRecord,
        action: { kind: 'dismiss' },
        dispatch: true,
      });
    } catch (error) {
      this.deps.emitBusEvent('questionnaire.inject_failed', {
        requestId: record.requestId,
        sessionId: record.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      this.deps.onOwnedActionFailure?.(record.requestId);
    }
  }

  /**
   * A dismiss over an answered-but-uninjected reply must retract the degraded
   * front-of-queue message while it is still undispatched, otherwise the
   * answer the user just dismissed would enter the next Turn anyway. Runs
   * before the dismissed CAS: once the dispatcher claimed the reply the
   * delivery is no longer recallable (409), and a transient queue failure
   * must surface as retryable (503) instead of a false success. A resume that
   * already started keeps winning by settling `injected_at` first, which
   * fails the later CAS.
   */
  private async retractPendingDegradedReply(record: QuestionnaireRequestRecord): Promise<void> {
    const conversation = this.deps.conversation;
    if (!conversation) return;
    let claimed = false;
    try {
      const queued = await conversation.ingress.findQueuedByClientRequestId(
        record.sessionId,
        `questionnaire-reply:${record.requestId}`,
      );
      if (!queued) return;
      claimed =
        (await conversation.ingress.cancelQueued(record.sessionId, queued.itemId)) ===
        'not_editable';
    } catch (err) {
      throw new LocalQuestionnaireError(
        503,
        'QUESTIONNAIRE_REPLY_RETRACT_FAILED',
        `Queued reply could not be retracted: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (claimed) {
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_REPLY_DELIVERING',
        'The answered reply is already being delivered to the next Turn',
      );
    }
  }

  async getPending(input: {
    fromLocalDesktop?: boolean;
    agentName: string;
    sessionId: string;
    legacyOnly?: boolean;
    excludeSkipped?: boolean;
  }): Promise<QuestionnaireRequestRecord | null> {
    const record = await this.requestLifecycle.getPending(input);
    return record && !blockedExternalPermission(input, record)
      ? projectQuestionnaireRecord(this.deps, record)
      : null;
  }

  /**
   * IM answer entry: the newest ordinary questionnaire of one IM reply target in
   * the session, in ANY status, or null when the session has none for that chat.
   *
   * Not filtered by status on purpose: once the newest row for a target was
   * answered or expired elsewhere, an older pending row must not become "the
   * newest" again, or a cold-start replay would revive an old IM card. The
   * caller decides whether the returned row is still answerable; older rows stay
   * answerable from the desktop regardless.
   *
   * Ordering is the stored one, so two rows created in the same millisecond
   * resolve by which was written last. Scoped to one session: an index-friendly
   * point query, never a whole-table scan.
   */
  async findLatestChannelQuestionnaire(input: {
    readonly sessionId: string;
    readonly channelContext: QuestionnaireReplyTarget;
  }): Promise<QuestionnaireRequestRecord | null> {
    const record = await this.deps.store.findLatestOrdinaryByOriginChannelTarget(
      input.sessionId,
      input.channelContext,
    );
    return record && !blockedExternalPermission({}, record) ? record : null;
  }

  /**
   * The same lookup anchored on a request id: the session comes from that row, so
   * a caller holding only a request id (an IM card, a replayed callback) needs no
   * separate session lookup and no whole-table scan. Null when the row is gone.
   */
  async findLatestChannelQuestionnaireForRequest(input: {
    readonly requestId: string;
    readonly channelContext: QuestionnaireReplyTarget;
  }): Promise<QuestionnaireRequestRecord | null> {
    const anchor = await this.deps.store.get(input.requestId);
    if (!anchor) return null;
    return this.findLatestChannelQuestionnaire({
      sessionId: anchor.sessionId,
      channelContext: input.channelContext,
    });
  }

  /** getPending `includeUnanswered`: every unanswered v2 questionnaire, newest first. */
  async listUnansweredV2(input: {
    fromLocalDesktop?: boolean;
    agentName: string;
    sessionId: string;
    excludeSkipped?: boolean;
  }): Promise<QuestionnaireRequestRecord[]> {
    const now = this.deps.nowMs();
    return (await this.v2Lifecycle.listUnanswered(input))
      .filter((record) => !blockedExternalPermission(input, record))
      .filter((record) => {
        if (record.request.mode !== PLUGIN_PREPARATION_MODE) return true;
        if (input.fromLocalDesktop === false) return false;
        if (isExpiredPluginPreparation(record, now)) return false;
        return isLocalPluginPreparationTarget(record.request);
      })
      .filter((record) => !input.excludeSkipped || record.dismissedAt === undefined)
      .map((record) => projectQuestionnaireRecord(this.deps, record));
  }

  /** Cross-session pending questionnaires waiting for the user, newest first. */
  async listPending(input?: {
    readonly fromLocalDesktop?: boolean;
    readonly bunnyMainSessionId?: string;
  }): Promise<QuestionnaireRequestRecord[]> {
    const cutoff = this.deps.nowMs() - QUESTIONNAIRE_TTL_MS;
    const records = this.deps.store.findAllPending
      ? await this.deps.store.findAllPending(cutoff)
      : (await this.deps.store.getAll())
          .filter(
            (record) =>
              record.status === 'pending' &&
              record.createdAt >= cutoff &&
              record.request.mode !== PLUGIN_PREPARATION_MODE &&
              (record.responseMode === undefined || record.dismissedAt === undefined),
          )
          .reverse();
    const projected = records
      .filter((record) => !blockedExternalPermission(input ?? {}, record))
      .map((record) => projectQuestionnaireRecord(this.deps, record));
    const filterMainId = input?.bunnyMainSessionId?.trim();
    return filterMainId
      ? projected.filter((record) => record.request.requester?.bunnyMainSessionId === filterMainId)
      : projected;
  }

  /** Queue gate: the async countdown a message queued at `queuedAt` waits for (v2 lifecycle). */
  async findAsyncCountdownHold(input: {
    agentName: string;
    sessionId: string;
    queuedAt: number;
    latestUserQueuedAt?: number;
  }): Promise<AsyncCountdownQueueHold | undefined> {
    return this.v2Lifecycle.findAsyncCountdownHold(input);
  }

  /** v2 Turn system hook: the answer reached the model (admission, consumption or teardown). */
  async markAnswerAdmitted(input: {
    requestId: string;
    sessionId: string;
    stage?: string;
  }): Promise<void> {
    return this.v2Lifecycle.markAnswerAdmitted(input);
  }

  /**
   * v2: a new user message ended the sync wait, so the row is recorded as
   * skipped. Best-effort — the waiting call already returned and its tool
   * result is fixed.
   */
  async markInterruptedByNewMessage(requestId: string): Promise<void> {
    return this.v2Lifecycle.markInterruptedByNewMessage(requestId);
  }

  async snapshotUnresolvedForRewind(sessionId: string): Promise<readonly string[]> {
    const records = await this.deps.store.findUnresolvedForRewind(sessionId);
    return records.map((record) => record.requestId);
  }

  async cancelUnresolvedForRewind(input: {
    readonly sessionId: string;
    readonly requestIds: readonly string[];
  }): Promise<void> {
    const deleted = await this.deps.store.deleteUnresolvedForRewind(input);
    deleted.forEach((record) =>
      this.deps.publishGlobalEvent?.({
        type: 'questionnaire.dismiss',
        payload: {
          requestId: record.requestId,
          sessionId: record.sessionId,
          agentName: record.agentName,
          status: 'dismissed',
          reason: 'rewind',
        },
      }),
    );
  }

  async get(input: {
    fromLocalDesktop?: boolean;
    agentName: string;
    requestId: string;
  }): Promise<QuestionnaireRequestRecord | null> {
    const record = await this.requestLifecycle.get(input);
    return record && !blockedExternalPermission(input, record)
      ? projectQuestionnaireRecord(this.deps, record)
      : null;
  }

  async getLatestPlanReview(input: {
    agentName: string;
    sessionId: string;
  }): Promise<QuestionnaireRequestRecord | null> {
    return this.requestLifecycle.getLatestPlanReview(input);
  }

  /** 同步回答只写成工具结果，派发校验需要按轮次核查本轮同步问卷来源。 */
  syncForTurn(sessionId: string, turnId: string) {
    return this.deps.store.listByMode(sessionId, 'questionnaire', turnId);
  }

  /** Every Plugin preparation card row of the session, oldest first. */
  async listPluginPreparations(sessionId: string): Promise<QuestionnaireRequestRecord[]> {
    return (await this.deps.store.listByMode(sessionId, PLUGIN_PREPARATION_MODE)).map(
      projectPluginPreparationOutcome,
    );
  }

  /** Recover unowned requests; the work owner recovers its own (see `ownedOperations`). */
  async recoverOnStartup(
    options: { ttlMs?: number; signal?: AbortSignal; trigger?: QuestionnaireRecoveryTrigger } = {},
  ): Promise<QuestionnaireRecoveryStats> {
    return recoverQuestionnairesOnStartup({
      deps: this.deps,
      injectReply: (record, reply) => this.injectReply(record, reply),
      recoverV2Answer: (record) => this.v2Lifecycle.recoverAnswer(record),
      wakeQueueAfterDuplicateResume: (record) => this.wakeQueueAfterDuplicateResume(record),
      wakeAsyncCountdownQueue: (sessionId) => this.wakeAsyncCountdownQueue(sessionId),
      ...options,
    });
  }

  /** Expire stale unowned pending requests only; `recoverOnStartup` repeats it idempotently. */
  async expireOnStartup(options: { ttlMs?: number } = {}): Promise<number> {
    return expireStaleQuestionnairesOnStartup({ deps: this.deps, ...options });
  }

  async reconcileOwnedActions(dispatch: boolean): Promise<number> {
    return this.ownedActionLifecycle.reconcile(dispatch);
  }

  private injectReply(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
    continuationIdentityOrAutomatic?: string | boolean,
  ): Promise<OrdinaryReplyInjectionResult> {
    return injectOrdinaryQuestionnaireReply(
      this.deps,
      record,
      reply,
      continuationIdentityOrAutomatic,
    );
  }

  private async wakeQueueAfterDuplicateResume(record: QuestionnaireRequestRecord): Promise<void> {
    try {
      await this.deps.conversation?.ingress.dispatchQueue(record.sessionId);
    } catch (err) {
      this.deps.emitBusEvent('questionnaire.queue_wake_failed', {
        requestId: record.requestId,
        sessionId: record.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Startup: dispatch a Session whose queue an async countdown may hold (see startup recovery). */
  private async wakeAsyncCountdownQueue(sessionId: string): Promise<void> {
    const ingress = this.deps.conversation?.ingress;
    if (!ingress) return;
    try {
      if ((await ingress.listQueued(sessionId)).length === 0) return;
      logger.info(
        { sessionId, reason: 'startup_recovery' },
        'Questionnaire v2 async countdown: waking a queue held before the restart',
      );
      await ingress.dispatchQueue(sessionId);
    } catch (err) {
      this.deps.emitBusEvent('questionnaire.queue_wake_failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async requireDismissibleRecord(
    requestId: string,
    agentName: string,
  ): Promise<QuestionnaireRequestRecord> {
    const record = await this.deps.store.get(requestId);
    if (!record) {
      throw new LocalQuestionnaireError(
        404,
        'QUESTIONNAIRE_NOT_FOUND',
        'Questionnaire request not found',
      );
    }
    void agentName;
    if (
      record.status === 'pending' &&
      record.createdAt < this.deps.nowMs() - QUESTIONNAIRE_TTL_MS
    ) {
      await this.deps.store.expirePendingRequest(
        record.requestId,
        this.deps.nowMs() - QUESTIONNAIRE_TTL_MS,
      );
      throw new LocalQuestionnaireError(
        410,
        'QUESTIONNAIRE_NOT_PENDING',
        'Questionnaire request is expired',
      );
    }
    if (record.status === 'answered') {
      if (isStrandedAnsweredReply(record)) return record;
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_ALREADY_ANSWERED',
        `Questionnaire request is ${record.status}`,
      );
    }
    if (record.status !== 'pending') {
      throw new LocalQuestionnaireError(
        410,
        'QUESTIONNAIRE_NOT_PENDING',
        `Questionnaire request is ${record.status}`,
      );
    }
    return record;
  }
}

function isLocalPermissionReply(reply: AskQuestionnaireReplyPayload, requestId: string) {
  return (
    reply.requestId === requestId &&
    reply.fromLocalDesktop === true &&
    !reply.remoteControl &&
    reply.source !== 'automatic_timeout'
  );
}

function selectedExternalChoice(reply: AskQuestionnaireReplyPayload) {
  const answer = reply.answers[0];
  if (!answer || answer.skipped || answer.selectedOther || answer.selectedOptionIds.length !== 1)
    return undefined;
  return answer.selectedOptionIds[0];
}
