import {
  QUESTIONNAIRE_TTL_MS,
  type AskQuestionnaireReplyPayload,
} from '@mavis/shared/questionnaire';

import { logger } from '../../../infra/logging/logger.js';
import type {
  AsyncCountdownQueueHold,
  DismissQuestionnaireInput,
  DismissQuestionnaireResult,
  LocalQuestionnaireServiceDeps,
  ReplyQuestionnaireInput,
  ReplyQuestionnaireResult,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { LocalQuestionnaireError } from '../../../infra/legacy-db/questionnaire-errors.js';
import { getQuestionnaireCountdownSeconds } from '../orchestration/request-view.js';
import { prepareQuestionnaireContextImages } from './context-images.js';
import { haveSameAnswers } from '../lifecycle/generic-reply-lifecycle.js';
import {
  QuestionnaireValidationError,
  sanitizeReplyAnswers,
  validateQuestionnaireReply,
} from '../../../infra/legacy-db/questionnaire-normalize.js';
import type {
  QuestionnaireDismissReason,
  QuestionnaireRequestRecord,
} from '../../../infra/legacy-db/questionnaire-contracts.js';
import { deliverV2Answer, markV2Injected } from './v2-answer-delivery.js';
import {
  isExternalPermission,
  isSkipOnlyReply,
  isV2Questionnaire,
  publishQuestionnaireState,
  questionnaireState,
} from './v2-state.js';

/**
 * Reply / dismiss / recovery rules for v2 questionnaires (`response_mode`
 * set). Legacy rows never reach this class; `LocalQuestionnaireService`
 * routes by the stored column.
 *
 * Invariants: status only moves pending -> answered | expired; a v2 row is
 * never dismissed or superseded; `injected_at` is written once, when the
 * answer is handed to the model. Skip/close (manual, or the async card's
 * countdown reaching zero) only records `dismissed_at`: the question stays
 * pending and answerable, but no longer reads as waiting for the user.
 */
export class QuestionnaireV2Lifecycle {
  constructor(private readonly deps: LocalQuestionnaireServiceDeps) {}

  async reply(input: ReplyQuestionnaireInput): Promise<ReplyQuestionnaireResult> {
    const record = await this.requireRecord(
      input.requestId,
      input.agentName,
      input.source === 'auto' ? 'auto_reply' : 'reply',
    );
    await this.requireReplySession(record);
    this.requireLivePermission(record, input);
    // `auto`: the waiting ask_user call answers a Goal question nobody
    // answered in time (Goal + skip). It never replays or retries: an existing
    // answer, a lost race, or a call that stopped waiting all leave it unsent.
    const automatic = input.source === 'auto';
    const prepared = await prepareQuestionnaireContextImages(
      this.deps,
      record,
      validatedReply(record, input, automatic),
    );
    const reply = prepared.reply;
    if (record.status === 'answered') {
      if (automatic) throw automaticNotApplied(record, 'already_answered');
      return this.replayAnswered(record, reply);
    }
    if (isSkipOnlyReply(reply)) return this.endSkipOnlyReply(record, automatic);
    // Checked right before the write with no await in between, so an ending
    // (new message, skip, Stop) that settled the wait first wins.
    if (automatic && this.deps.syncWaits?.isAwaitingReply(record.requestId) !== true) {
      throw automaticNotApplied(record, 'sync_wait_ended');
    }
    const answeredAt = reply.submittedAt;
    if (!(await this.settlePrepared(record, prepared))) {
      return this.rejectLostRace(record, reply, automatic);
    }
    const answered = (await this.deps.store.get(record.requestId)) ?? {
      ...record,
      status: 'answered' as const,
      answeredAt,
      replyPayload: reply,
    };
    logger.info({ ...fieldsOf(answered), reason: 'answered' }, 'Questionnaire v2 answered');
    publishQuestionnaireState(this.deps, answered, 'answered');
    return this.deliver(answered, reply);
  }

  private requireLivePermission(
    record: QuestionnaireRequestRecord,
    input: ReplyQuestionnaireInput,
  ) {
    if (
      isExternalPermission(record) &&
      (input.source === 'auto' || !this.deps.syncWaits?.isAwaitingReply(record.requestId))
    )
      throw notPending('expired');
  }

  /** No real choice or text: the user skipped every step, handled like skip/close. */
  private async endSkipOnlyReply(
    record: QuestionnaireRequestRecord,
    automatic: boolean,
  ): Promise<ReplyQuestionnaireResult> {
    if (automatic) throw automaticNotApplied(record, 'no_option_selected');
    const skipped = await this.markSkipped(record, 'skip_only_reply');
    return {
      ...baseResult(skipped),
      answeredAt: skipped.dismissedAt ?? this.deps.nowMs(),
      injected: false,
      state: questionnaireState(skipped),
    };
  }

  /** A reply to a row whose session is gone deletes the orphan row and fails. */
  private async requireReplySession(record: QuestionnaireRequestRecord): Promise<void> {
    if (await this.deps.getSessionById(record.sessionId)) return;
    logger.warn(
      { ...fieldsOf(record), reason: 'session_not_found' },
      'Questionnaire v2 reply rejected; deleting orphan row',
    );
    await this.deps.store.delete(record.requestId);
    throw new LocalQuestionnaireError(404, 'SESSION_NOT_FOUND', record.sessionId);
  }

  /** Writes the answer only while the row is pending; context images created for a lost write are discarded. */
  private async settlePrepared(
    record: QuestionnaireRequestRecord,
    prepared: Awaited<ReturnType<typeof prepareQuestionnaireContextImages>>,
  ): Promise<boolean> {
    let settled: boolean;
    try {
      settled = await this.deps.store.settleReply(
        record.requestId,
        prepared.reply.submittedAt,
        prepared.reply,
        { requirePending: true },
      );
    } catch (error) {
      await prepared.discardCreated();
      throw error;
    }
    if (!settled) await prepared.discardCreated();
    return settled;
  }

  /** Another ending won the write: replay an identical user answer, otherwise reject. */
  private async rejectLostRace(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
    automatic: boolean,
  ): Promise<ReplyQuestionnaireResult> {
    const current = await this.deps.store.get(record.requestId);
    if (automatic) throw automaticNotApplied(current ?? record, 'reply_lost_race');
    if (current?.status === 'answered') return this.replayAnswered(current, reply);
    logger.info(
      { ...fieldsOf(record), status: current?.status, reason: 'reply_lost_race' },
      'Questionnaire v2 reply rejected',
    );
    throw notPending(current?.status ?? 'deleted');
  }

  async dismiss(input: DismissQuestionnaireInput): Promise<DismissQuestionnaireResult> {
    const record = await this.requireRecord(input.requestId, input.agentName, 'dismiss');
    if (record.status === 'answered') {
      // The answer is valid and is (or will be) delivered; skip/close cannot
      // retract it, unlike the legacy stranded-answer escape hatch.
      logger.info(
        { ...fieldsOf(record), reason: 'already_answered' },
        'Questionnaire v2 dismiss rejected',
      );
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_ALREADY_ANSWERED',
        'Questionnaire request is answered',
      );
    }
    const skipped = await this.markSkipped(record, 'dismiss');
    return { ...baseResult(skipped), dismissedAt: skipped.dismissedAt ?? this.deps.nowMs() };
  }

  /**
   * Skip/close records `dismissed_at` and nothing else: the row stays
   * pending, so the user can still answer it (the answer then reaches the
   * model like any late answer), while the task no longer reads as waiting
   * for the user and its report and review are no longer held. A sync
   * ask_user call returns as skipped; an async countdown releases the
   * messages it held. Publishes `questionnaire.state` with `dismissedAt`;
   * `questionnaire.dismiss` stays the "question finished" event, so a skip
   * does not publish it. A repeated skip (a manual close racing the
   * countdown, or a retry) changes nothing.
   */
  private async markSkipped(
    record: QuestionnaireRequestRecord,
    reason: QuestionnaireDismissReason,
    options: { readonly syncWaitAlreadyEnded?: boolean } = {},
  ): Promise<QuestionnaireRequestRecord> {
    if (record.dismissedAt !== undefined) return record;
    const dismissedAt = this.deps.nowMs();
    if (!(await this.deps.store.markV2Skipped(record.requestId, dismissedAt))) {
      const current = await this.deps.store.get(record.requestId);
      if (current?.status === 'pending' && current.dismissedAt !== undefined) return current;
      logger.info(
        { ...fieldsOf(record), status: current?.status, reason: 'skip_lost_race' },
        'Questionnaire v2 skip rejected',
      );
      if (current?.status === 'answered') {
        throw new LocalQuestionnaireError(
          409,
          'QUESTIONNAIRE_ALREADY_ANSWERED',
          'Questionnaire request is answered',
        );
      }
      throw notPending(current?.status ?? 'deleted');
    }
    const skipped = { ...record, dismissedAt };
    logger.info({ ...fieldsOf(skipped), reason }, 'Questionnaire v2 skipped');
    this.endSyncWait(record, reason, options.syncWaitAlreadyEnded === true);
    // Only an async row inside its countdown holds queued messages
    // (findAsyncCountdownHold); skip/close releases it and wakes the queue.
    this.releaseAsyncCountdown(record);
    publishQuestionnaireState(this.deps, skipped, reason, reason);
    return skipped;
  }

  /**
   * A new user message ended the sync wait (`new_message` /
   * `new_message_queued`): the user chose to go on instead of answering, so the
   * row records the same skip a manual close does — `dismissed_at`, status
   * still `pending` — and the committed state names
   * `dismissReason: 'new_message'` so an IM surface can tell it from a manual
   * skip or an async countdown collapse.
   *
   * Best-effort by contract. The wait already returned and its tool result is
   * fixed, so an answer, an earlier skip or a real expiry that landed first
   * simply wins and nothing is thrown; the sync wait registry is deliberately
   * left alone, because there is no waiter left to settle.
   */
  async markInterruptedByNewMessage(requestId: string): Promise<void> {
    const record = await this.deps.store.get(requestId);
    if (!record || !isV2Questionnaire(record) || record.status !== 'pending') {
      logger.info(
        { requestId, status: record?.status, reason: 'new_message_skip_not_applicable' },
        'Questionnaire v2 new-message skip not applied',
      );
      return;
    }
    // Already skipped: the first dismissal instant stands.
    if (record.dismissedAt !== undefined) return;
    try {
      await this.markSkipped(record, 'new_message', { syncWaitAlreadyEnded: true });
    } catch (error) {
      logger.info(
        { ...fieldsOf(record), reason: 'new_message_skip_lost_race', err: error },
        'Questionnaire v2 new-message skip not applied',
      );
    }
  }

  /**
   * Queue gate for AskUser v2 async questionnaires. An async ask_user returns
   * at once and its Turn goes on, while Desktop counts the card down in place
   * of the composer. A user message queued before the question must not start
   * the next Turn during that countdown: an answer given then could only be
   * steered into that Turn and reach the model after it acted on the older
   * message. So such a message waits until the countdown ends, the user
   * answers (the row leaves the unanswered list) or skips/closes it.
   *
   * Only a message queued before the question waits: one queued after it is
   * the user's newer instruction and goes first. A questionnaire also stops
   * holding anything once the user queued a message after it
   * (`latestUserQueuedAt`, the newest user-typed item in the Session queue):
   * the user chose to go on instead of answering, as a queued message ends a
   * sync wait (`new_message_queued`), and the held messages keep their FIFO
   * order. Returns the latest deadline among the rows holding a message queued
   * at `queuedAt`, or undefined when none does.
   */
  async findAsyncCountdownHold(input: {
    agentName: string;
    sessionId: string;
    queuedAt: number;
    latestUserQueuedAt?: number;
  }): Promise<AsyncCountdownQueueHold | undefined> {
    const now = this.deps.nowMs();
    let hold: AsyncCountdownQueueHold | undefined;
    for (const record of await this.listUnanswered(input)) {
      const deadlineAt = this.countdownHoldDeadline(record, input, now);
      if (deadlineAt === undefined || (hold && hold.deadlineAt >= deadlineAt)) continue;
      hold = { requestId: record.requestId, deadlineAt };
    }
    return hold;
  }

  /** The row's countdown deadline when it holds a message queued at `queuedAt`. */
  private countdownHoldDeadline(
    record: QuestionnaireRequestRecord,
    input: { readonly queuedAt: number; readonly latestUserQueuedAt?: number },
    now: number,
  ): number | undefined {
    if (record.responseMode !== 'async' || record.createdAt <= input.queuedAt) return undefined;
    if (input.latestUserQueuedAt !== undefined && record.createdAt <= input.latestUserQueuedAt) {
      return undefined;
    }
    if (this.deps.asyncCountdownReleases?.has(record.requestId)) return undefined;
    const deadlineAt = asyncCountdownDeadlineAt(record);
    return now < deadlineAt ? deadlineAt : undefined;
  }

  /**
   * Skip/close inside an async countdown: messages it held may run now.
   * Recorded in memory only (see `asyncCountdownReleases`), then the queue is
   * woken, because nothing else dispatches it before the deadline.
   */
  private releaseAsyncCountdown(record: QuestionnaireRequestRecord): void {
    const releases = this.deps.asyncCountdownReleases;
    if (record.responseMode !== 'async' || !releases) return;
    const now = this.deps.nowMs();
    const deadlineAt = asyncCountdownDeadlineAt(record);
    if (now >= deadlineAt) return;
    // A release only matters until its countdown ends; drop the spent ones.
    for (const [requestId, releasedUntil] of releases) {
      if (releasedUntil <= now) releases.delete(requestId);
    }
    releases.set(record.requestId, deadlineAt);
    logger.info(
      { ...fieldsOf(record), deadlineAt, reason: 'dismiss' },
      'Questionnaire v2 async countdown released; waking the queue',
    );
    this.deps.notifySessionTurnFinished?.(record.sessionId, 'finished');
  }

  /** Every unanswered v2 questionnaire in the session, newest first. */
  async listUnanswered(input: {
    agentName?: string;
    sessionId: string;
  }): Promise<QuestionnaireRequestRecord[]> {
    void input.agentName;
    return this.deps.store.findUnansweredV2BySession(
      input.sessionId,
      this.deps.nowMs() - QUESTIONNAIRE_TTL_MS,
    );
  }

  /**
   * Called by the v2 Turn system when the answer reaches the model: a Turn
   * whose input is the answer was admitted (`turn_admitted`), a steered
   * answer was consumed (`steering_consumed`), or a Stopped Turn's teardown
   * committed it into the conversation (`steering_teardown_committed`).
   */
  async markAnswerAdmitted(input: {
    requestId: string;
    sessionId: string;
    stage?: string;
  }): Promise<void> {
    const record = await this.deps.store.get(input.requestId);
    const fields = {
      requestId: input.requestId,
      sessionId: input.sessionId,
      stage: input.stage ?? 'turn_admitted',
    };
    if (!record || record.sessionId !== input.sessionId) {
      logger.info({ ...fields, reason: 'not_found' }, 'Questionnaire answer admission ignored');
      return;
    }
    if (!isV2Questionnaire(record)) {
      // Legacy replies mark injection on their own resume/queue path.
      logger.info(
        { ...fields, reason: 'legacy_questionnaire' },
        'Questionnaire answer admission ignored',
      );
      return;
    }
    if (record.status !== 'answered' || record.injectedAt !== undefined) {
      logger.info(
        { ...fieldsOf(record), stage: fields.stage, reason: 'not_waiting_for_injection' },
        'Questionnaire answer admission ignored',
      );
      return;
    }
    await markV2Injected(this.deps, record.requestId, fields.stage);
  }

  /**
   * Startup: answered-but-undelivered v2 rows go through steer again (the wait
   * died). Recovery runs after the runtime is ready, alongside live replies, so
   * it rereads the row and leaves an answer this process already delivered, or
   * a sync wait of this process still owns, alone.
   */
  async recoverAnswer(snapshot: QuestionnaireRequestRecord): Promise<boolean> {
    if (this.deps.syncWaits?.has(snapshot.requestId)) return false;
    const record = await this.deps.store.get(snapshot.requestId);
    if (!record?.replyPayload || record.status !== 'answered' || record.injectedAt !== undefined) {
      return false;
    }
    try {
      const delivery = await deliverV2Answer(this.deps, record, record.replyPayload, {
        allowToolResult: false,
      });
      logger.info({ ...fieldsOf(record), delivery }, 'Questionnaire v2 answer recovered');
      return true;
    } catch (error) {
      logger.error(
        { ...fieldsOf(record), reason: 'recovery_delivery_failed', err: error },
        'Questionnaire v2 answer recovery failed',
      );
      this.deps.emitBusEvent('questionnaire.recovery_inject_failed', {
        requestId: record.requestId,
        sessionId: record.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async replayAnswered(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
  ): Promise<ReplyQuestionnaireResult> {
    if (!record.replyPayload || !haveSameAnswers(record.replyPayload, reply)) {
      logger.info(
        { ...fieldsOf(record), reason: 'different_answer' },
        'Questionnaire v2 reply rejected',
      );
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_ALREADY_ANSWERED',
        'Questionnaire request was already answered with different content',
      );
    }
    if (record.injectedAt !== undefined) {
      logger.info(
        { ...fieldsOf(record), reason: 'idempotent_retry' },
        'Questionnaire v2 reply replayed',
      );
      return this.result(record);
    }
    if (record.replyPayload.source === 'automatic_timeout') {
      // The runtime's deadline answer is delivered by the runtime alone; a user
      // submitting the same options at that moment must not send it twice.
      logger.info(
        { ...fieldsOf(record), reason: 'automatic_answer_in_delivery' },
        'Questionnaire v2 reply replayed',
      );
      return this.result(record);
    }
    // Same answer retried after a failed delivery: try again (dedupes on the
    // queue identity, so an answer already parked there is not duplicated).
    logger.info(
      { ...fieldsOf(record), reason: 'retry_undelivered' },
      'Questionnaire v2 reply replayed',
    );
    return this.deliver(record, record.replyPayload);
  }

  private async deliver(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
  ): Promise<ReplyQuestionnaireResult> {
    try {
      await deliverV2Answer(this.deps, record, reply, { allowToolResult: true });
    } catch (error) {
      // The answer row is durable; startup recovery or a retried reply
      // redelivers it. Surface 503 like the legacy ordinary path.
      logger.error(
        { ...fieldsOf(record), reason: 'delivery_failed', err: error },
        'Questionnaire v2 answer delivery failed',
      );
      this.deps.emitBusEvent('questionnaire.inject_failed', {
        requestId: record.requestId,
        sessionId: record.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new LocalQuestionnaireError(
        503,
        'QUESTIONNAIRE_CONTINUATION_NOT_STARTED',
        `Questionnaire answer was saved, but it could not be delivered: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    // Baseline "questionnaire finished" event; Desktop and Remote Control
    // collapse the card on it, so v2 answers keep publishing it.
    this.deps.publishGlobalEvent?.({
      type: 'questionnaire.dismiss',
      payload: {
        requestId: record.requestId,
        sessionId: record.sessionId,
        agentName: record.agentName,
        status: 'answered',
      },
    });
    return this.result((await this.deps.store.get(record.requestId)) ?? record);
  }

  private result(record: QuestionnaireRequestRecord): ReplyQuestionnaireResult {
    return {
      ...baseResult(record),
      answeredAt: record.answeredAt ?? this.deps.nowMs(),
      injected: record.injectedAt !== undefined,
      state: questionnaireState(record),
    };
  }

  private endSyncWait(
    record: QuestionnaireRequestRecord,
    reason: string,
    alreadyEnded: boolean,
  ): void {
    if (alreadyEnded) {
      // The wait returned before this skip was recorded (a new message ended
      // it), so there is no waiter to settle and reporting "no ask_user call is
      // waiting" would misdescribe what happened.
      logger.info(
        { ...fieldsOf(record), reason },
        'Questionnaire v2 skip recorded after the sync wait had already ended',
      );
      return;
    }
    const ended = this.deps.syncWaits?.settleDismissed(record.requestId) === true;
    logger.info(
      { ...fieldsOf(record), reason, syncWaitEnded: ended },
      ended
        ? 'Questionnaire v2 skip ended the sync wait'
        : 'Questionnaire v2 skip is a no-op: no ask_user call is waiting',
    );
  }

  private async requireRecord(
    requestId: string,
    agentName: string,
    action: 'reply' | 'auto_reply' | 'dismiss',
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
    const cutoff = this.deps.nowMs() - QUESTIONNAIRE_TTL_MS;
    if (record.status === 'pending' && record.createdAt < cutoff) {
      // Same 24h lifetime as legacy rows: past it the question can no longer
      // be answered, and a sync wait on it (if any) is ended as a skip.
      if (await this.deps.store.expirePendingRequest(record.requestId, cutoff)) {
        const expired = { ...record, status: 'expired' as const };
        publishQuestionnaireState(this.deps, expired, 'expired');
        this.deps.syncWaits?.settleDismissed(record.requestId);
      }
      logger.info(
        { ...fieldsOf(record), action, reason: 'expired' },
        'Questionnaire v2 request rejected',
      );
      throw notPending('expired');
    }
    // A question the user skipped stays skipped; the deadline answer is not sent.
    if (action === 'auto_reply' && record.dismissedAt !== undefined) {
      throw automaticNotApplied(record, 'skipped');
    }
    if (record.status !== 'pending' && record.status !== 'answered') {
      logger.info(
        { ...fieldsOf(record), action, reason: `status_${record.status}` },
        'Questionnaire v2 request rejected',
      );
      throw notPending(record.status);
    }
    return record;
  }
}

// 只采信 Runtime 识别的提交渠道，忽略答案 JSON 里自报的来源。
function replySource(automatic: boolean, remoteControl?: boolean, fromLocalDesktop?: boolean) {
  if (automatic) return { source: 'automatic_timeout' as const };
  if (remoteControl) return { remoteControl: true as const };
  return fromLocalDesktop === true ? { fromLocalDesktop: true as const } : {};
}

function validatedReply(
  record: QuestionnaireRequestRecord,
  { reply: input, remoteControl, fromLocalDesktop }: ReplyQuestionnaireInput,
  automatic: boolean,
): AskQuestionnaireReplyPayload {
  try {
    validateQuestionnaireReply(record.request, input);
    if (
      isExternalPermission(record) &&
      input.answers.some((answer) => !answer.skipped && answer.selectedOther)
    ) {
      throw new QuestionnaireValidationError(
        'Choose one of the offered options or skip this request.',
      );
    }
    return {
      schemaVersion: 2,
      requestId: input.requestId,
      answers: sanitizeReplyAnswers(input),
      submittedAt: input.submittedAt,
      ...replySource(automatic, remoteControl, fromLocalDesktop),
    };
  } catch (err) {
    throw new LocalQuestionnaireError(
      400,
      err instanceof QuestionnaireValidationError
        ? 'QUESTIONNAIRE_INVALID_REPLY'
        : 'VALIDATION_ERROR',
      err instanceof Error ? err.message : String(err),
    );
  }
}

function baseResult(record: QuestionnaireRequestRecord) {
  return {
    ok: true as const,
    requestId: record.requestId,
    sessionId: record.sessionId,
    ...(record.agentName ? { agentName: record.agentName } : {}),
  };
}

function fieldsOf(record: QuestionnaireRequestRecord) {
  return {
    requestId: record.requestId,
    sessionId: record.sessionId,
    responseMode: record.responseMode,
    status: record.status,
  };
}

/** When the card's countdown ends (Unix ms); Desktop counts from the same `createdAt`. */
function asyncCountdownDeadlineAt(record: QuestionnaireRequestRecord): number {
  return record.createdAt + getQuestionnaireCountdownSeconds(record.request) * 1000;
}

function notPending(status: string): LocalQuestionnaireError {
  return new LocalQuestionnaireError(
    410,
    'QUESTIONNAIRE_NOT_PENDING',
    `Questionnaire request is ${status}`,
  );
}

/** The runtime's automatic answer was not saved; whatever ended the wait stands. */
function automaticNotApplied(
  record: QuestionnaireRequestRecord,
  reason: string,
): LocalQuestionnaireError {
  logger.info({ ...fieldsOf(record), reason }, 'Questionnaire v2 automatic answer not applied');
  return new LocalQuestionnaireError(
    410,
    'QUESTIONNAIRE_AUTO_REPLY_CANCELLED',
    `Questionnaire automatic answer was not applied: ${reason}`,
  );
}
