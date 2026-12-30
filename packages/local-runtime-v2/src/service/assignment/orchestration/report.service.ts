import { resolveAssignmentTaskSession } from '../boundary/index.js';
import { BUNNY_AGENT_NAME } from '../../bunny/index.js';
import { assignmentForRound, readRoundReply } from '../external/round-result.js';
import { isAbnormalTaskRoundFailureDetail } from '../../coordinator-text/index.js';
import {
  stoppedByRestart,
  type AssignmentClosure,
  type AssignmentVerdict,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import { settleInBackground } from '../../../infra/async/settle.js';
import type { GlobalEvent } from '@mavis/shared/global-events';
import type { BunnyInboxEvent, BunnyInboxOutcome } from '../../bunny-inbox/index.js';
import {
  deliveredArtifacts,
  type AssignmentOptions,
  type AssignmentReportItem,
  type AssignmentReportState,
  type AssignmentStallSignal,
  type ReviewVerdictPort,
} from '../contracts.js';
import { hasPendingTaskBackgroundWork, reviewConclusionHeld } from '../state/conclusion-facts.js';
import {
  OffChainReviews,
  reviewedReport,
  type ReviewedReport,
} from '../text-review/report-reply.js';
import { isVerdictGated } from '../verdict/verdict-gate.js';
import { VerdictWakeDelivery } from '../verdict/verdict-wake.js';
import { MainTurnEnds } from '../report-inbox/main-turn-ends.js';
import {
  acknowledgeDeliveredReport,
  buildReportBatchMessage,
  processInboxReportBatch,
  ReportBatchDelivery,
  recoverInterruptedReview,
  resolveReportTarget,
  reportTargetSession,
  safeReportTarget,
} from '../report-inbox/report-delivery.js';
import { ReviewedReplyCache, warmUncachedReplyReview } from '../report-inbox/reviewed-reply-cache.js';
import {
  buildPendingReportParts,
  buildRecoveredBaseSignal,
  isAlreadyReportedRoundKey,
  isBackstopRoundDeferred,
  classifyAbnormalRoundSignal,
  closeCompletedUserRound,
  flushReleasedQuotaDeferrals,
  HELD_REVIEW_END,
  isReportedRoundState,
  isQuestionReleaseEvent,
  isTerminalEvent,
  isUserStartedRound,
  newestPerTask,
  recordObservedFailure,
  readReportPayload,
  reviewRoundReply,
  recordReports,
  reportKey,
  reportPayload,
  reportSignal,
  REVIEW_RESULT,
  ROUND_STATE,
  roundEnded,
  roundErrorKind,
  roundKey,
  shouldDeferQuotaAutoResumeReport,
  toVerdictTerminalEvent,
  type PendingReport,
  type ReportableTask,
  type ReportSignal,
  type RoundErrorKind,
  type RoundGate,
  type TerminalEvent,
} from '../report-inbox/report-events.js';
import { ReportVerdictWiring } from '../verdict/verdict-wiring.js';
import {
  givenUpError,
  reviewRetry,
  reviewCooldownMs,
  type ReviewEnd,
  type ReviewRetry,
} from '../verdict/review-give-up.js';
import { SteeredReviewTracker } from '../report-inbox/steered-review.js';

/** How a report is captured: a retry's own event and hold, and the backstop's retry. */
interface CaptureOptions {
  readonly generation?: string;
  readonly holdUntilMs?: number;
  /** The backstop's retry: a report still waiting for its assigner is tried again. */
  readonly backstop?: boolean;
  /** Re-verify `resolveRecoverableLastTurn` before landing so rewound turns never close or report. */
  readonly verifyCurrentTurn?: boolean;
}
interface ReviewingTask {
  readonly session: SessionRecord;
  readonly assignment: SessionAssignment & { review: NonNullable<SessionAssignment['review']> };
}
/** Periodic backstop retrying stalled reports/reviews (at most MAX_BACKSTOP_RETRIES per report). */
const BACKSTOP_INTERVAL_MS = 5 * 60_000;
const MAX_BACKSTOP_RETRIES = 6;
const MAX_REVIEWED_REPLIES = 256;
/** Fallback wake when an uncached report reply is reviewed off-chain; `dueNow` wakes it at once. */
const UNREVIEWED_RETRY_MS = 5_000;

/** Owns round observation, restart recovery, inbox coalescing and report delivery. */
export class AssignmentReportService {
  /** Verdict wakes: separate from report batches, a wake is not a task report. */
  private readonly verdicts: VerdictWakeDelivery;
  /** The verdict path's report-side wiring; see verdict/verdict-wiring.ts. */
  private readonly verdictWiring: ReportVerdictWiring;
  private readonly reported = new Set<string>();
  /** Bunny sessions that asked a questionnaire in the turn currently running. */
  private readonly askedThisTurn = new Set<string>();
  /**
   * Failed rounds of Bunny's tasks whose report reached Bunny: the task and the Bunny Turn
   * handling its error. A failure has no review to record; process memory only, like a held report.
   */
  private readonly handling = new Map<string, { readonly coordinatorId: string; turnId: string }>();
  /** Backstop retries spent per report; only reports still outstanding stay here. */
  private readonly backstopRetries = new Map<string, number>();
  /** Local open Bunny tasks whose 42212 failure report is deferred while a 5h reset plan is pending. */
  private readonly quotaDeferredSessions = new Set<string>();
  /** Live `session.error` turnId observed in memory when disk-full left SQLite status stale. */
  private readonly observedFailures = new Map<string, string>();
  private readonly observedFailureDetails = new Map<string, string>();
  private readonly steeredReviews = new SteeredReviewTracker(MAX_REVIEWED_REPLIES);
  private backstopTimer?: ReturnType<typeof setInterval>;
  /** Report batches out of the inbox; see report-inbox/report-delivery.ts. */
  private readonly delivery: ReportBatchDelivery;
  /** Main-conversation Turn ends; see report-inbox/main-turn-ends.ts. */
  private readonly mainTurnEnds: MainTurnEnds;
  private readonly unsubscribe: () => void;
  /** Reviewed replies remembered by reportKey so delivery never calls the gateway on the chain. */
  private readonly replyCache = new ReviewedReplyCache<{
    readonly targetSessionId: string | undefined;
    readonly reply: ReviewedReport;
  }>(MAX_REVIEWED_REPLIES);
  private readonly writeRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private work: Promise<unknown> = Promise.resolve();
  private readonly offChain: OffChainReviews;
  private closed = false;

  constructor(
    private readonly options: AssignmentOptions,
    private readonly onDelivered?: (sessionId: string) => void,
  ) {
    this.offChain = new OffChainReviews(options.logger);
    this.verdicts = new VerdictWakeDelivery({
      options,
      reportTarget: (assignment) => resolveReportTarget(this.options, assignment),
      track: (run) => this.track(run),
      serialized: (run) => this.serialized(run),
      isClosed: () => this.closed,
      onDelivered,
    });
    this.delivery = new ReportBatchDelivery({
      options,
      reported: this.reported,
      hasObservedFailure: (sessionId, turnId) => this.hasObservedFailure(sessionId, turnId),
      reportable: (sessionId) => this.reportable(sessionId),
      // A report read back from its event carries its reply reviewed again (see deliveredReport).
      makePending: (session, assignment, signal, initiator) =>
        this.deliveredReport({ session, assignment }, signal, initiator),
      currentTarget: (assigner) => reportTargetSession(this.options, assigner),
      message: (items) => buildReportBatchMessage(items),
      acknowledge: (pending, target, turnId) =>
        acknowledgeDeliveredReport(pending, target, turnId, {
          reported: this.reported,
          options: this.options,
          handling: this.handling,
          onDelivered: this.onDelivered,
        }),
    });
    this.mainTurnEnds = new MainTurnEnds(options, BUNNY_AGENT_NAME);
    // Reports leave the inbox one batch per coordinator, in this service's own order of work.
    options.inbox.register('turn_ended', {
      batch: true,
      process: (events) => this.processReportEvents(events),
    });
    // The one startup scan (2.15): rounds the last process left unreported become events.
    options.inbox.addReconciliation('task-reports', () => this.reconcile());
    this.unsubscribe = options.events.subscribe({
      next: (event) => this.track(() => this.observe(event)),
    });
    this.verdictWiring = new ReportVerdictWiring({
      options: this.options,
      reviewTimeoutMs: MAX_BACKSTOP_RETRIES * BACKSTOP_INTERVAL_MS,
      userTurn: (signal) => this.userTurn(signal),
      track: (run) => this.track(run),
      offChainInOrder: (task, review, apply) => this.offChain.inOrder(task, review, apply),
    });
  }

  private restartContinuation?: (sessionId: string) => Promise<'started' | 'queued' | 'fallback'>;

  /** @see ReportVerdictWiring.bind */
  bindVerdictPort(port: ReviewVerdictPort): void {
    this.verdictWiring.bind(port);
  }

  bindRestartContinuation(
    fn: (sessionId: string) => Promise<'started' | 'queued' | 'fallback'>,
  ): void {
    this.restartContinuation = fn;
  }

  /** A round that ended outside a terminal event: a failed queued start, or a background stop. */
  ended(signal: AssignmentStallSignal, state: 'failed' | 'stopped'): void {
    this.captureOffChain({ ...signal, state });
  }

  /** Whether this task's finished round has a report the coordinator has not received yet. */
  awaiting(sessionId: string): boolean {
    return this.openReports(sessionId).length > 0;
  }

  /**
   * Whether Bunny is about to check or is handling this task's last round: its report waits to
   * reach Bunny, or the failed round's report is in Bunny's Turn. A round the user started is not
   * Bunny's to check. The review of a finished round is on the task itself.
   */
  reviewing(sessionId: string): boolean {
    if (this.handling.has(sessionId)) return true;
    return this.openReports(sessionId).some((event) => event.payload['checked'] === true);
  }

  /** The task's report events still waiting in the inbox; none when it cannot be read. */
  private openReports(sessionId: string): readonly BunnyInboxEvent[] {
    try {
      const open = this.options.inbox.open({ type: 'turn_ended', taskSessionId: sessionId });
      return this.delivery.waiting(open);
    } catch (error) {
      this.options.logger.warn(
        { sessionId, error: error instanceof Error ? error.message : String(error) },
        'Assignment report inbox unreadable',
      );
      return [];
    }
  }

  /** @see MainTurnEnds.settled and MainTurnEnds.freeWaiting */
  settled(sessionId: string, turnId?: string): void {
    this.mainTurnEnds.settled(sessionId, turnId);
    this.track(() => this.mainTurnEnds.freeWaiting(sessionId, turnId));
  }

  /**
   * A review verdict was stored: wake the checked task's assigner in a Turn of its own,
   * so Bunny reads the verdict, tells the user, and only then concludes the task.
   *
   * Call this only for a verdict the store actually applied. Redelivery safety does not
   * rely on that: a verdict already marked delivered in task history is never woken
   * again, so a retry after a crash cannot produce a second Turn.
   */
  verdictRecorded(sessionId: string, verdict: AssignmentVerdict): void {
    this.verdicts.recorded(sessionId, verdict);
  }

  /** Startup recovery; the rounds left unreported are reconciled by the inbox's recovery. */
  async ready(): Promise<void> {
    this.startBackstop();
  }

  /**
   * The startup scan: every task's last round the previous process did not report, and every
   * stored verdict nobody woke, become inbox events. One already written is not written again.
   */
  private async reconcile(): Promise<void> {
    for (const { sessionId, assignment } of await this.options.tasks.list({ archived: false })) {
      if (!assignment.reportBack) continue;
      try {
        await this.reconcileTask(sessionId, assignment);
      } catch (error) {
        this.options.logger.warn(
          { sessionId, error: error instanceof Error ? error.message : String(error) },
          'Failed to reconcile task report on startup',
        );
      }
    }
    await this.verdicts.recover();
    await this.verdictWiring.sweep();
  }

  private async reconcileTask(sessionId: string, assignment: SessionAssignment): Promise<void> {
    const session = await resolveAssignmentTaskSession(this.options, sessionId, assignment);
    if (!session || session.archived || session.status === 'started') return;
    // Verdict-gated review is owned by verdictWiring.sweep(); skip coordinator-Turn review recovery.
    if (
      !isVerdictGated(assignment) &&
      assignment.review &&
      !(await this.recoverReview({ session, assignment } as ReviewingTask))
    )
      return;
    if (await this.delivery.recoverInterruptedDelivery(session, assignment)) return;
    if (await this.tryRestartContinuation(session)) return;
    await this.recoverRound(session, undefined, { settled: true });
  }

  private async tryRestartContinuation(session: SessionRecord): Promise<boolean> {
    if (!stoppedByRestart(session) || !this.restartContinuation) return false;
    return (await this.restartContinuation(session.sessionId)) !== 'fallback';
  }

  private hasOpenReportForTurn(sessionId: string, turnId: string): boolean {
    return this.openReports(sessionId).some((event) => event.payload['turnId'] === turnId);
  }

  private async isRoundAlreadyReportedOrQueued(signal: ReportSignal, settled: boolean) {
    const { sessionId, turnId, key } = signal;
    if (settled && this.hasOpenReportForTurn(sessionId, turnId)) return true;
    if (this.reported.has(key)) return true;
    const current = await this.options.tasks.get(sessionId);
    // 重启时可能读不到失败通知键中的错误原文，已送达的待确认回报仍按实际轮次去重。
    return (
      current?.lastReportedKey === key ||
      (current?.reviewError?.deliveryUnverified === true && current.reviewError.reportKey === key)
    );
  }

  private async recoverRound(
    session: SessionRecord,
    detail?: string,
    { backstop = false, settled = false } = {},
  ): Promise<void> {
    const last = await this.resolveRecoverableLastTurn(session);
    if (!last) return;
    const { baseSignal, interrupted } = buildRecoveredBaseSignal(session, last, detail);
    if (interrupted)
      this.options.externalHarness?.ledger.interrupted(session.sessionId, last.turnId);
    if (!interrupted && (await this.isRoundAlreadyReportedOrQueued(baseSignal, settled))) return;
    const signal = interrupted ? baseSignal : await this.classifyRoundSignal(baseSignal);
    if (await this.deferForQuota(await this.options.tasks.get(session.sessionId), signal, false)) {
      return;
    }
    if (interrupted) await this.appendRound(session.sessionId, last.turnId, 'interrupted');
    else if (signal.state === 'failed')
      await this.appendRound(
        session.sessionId,
        signal.turnId,
        'failed',
        roundErrorKind(undefined, signal),
      );
    this.captureOffChain(
      signal,
      { ...(backstop ? { backstop } : {}), verifyCurrentTurn: true },
      settled,
    );
  }

  private startBackstop(): void {
    if (this.closed || this.backstopTimer) return;
    this.backstopTimer = setInterval(
      () => this.track(() => this.runBackstop()),
      BACKSTOP_INTERVAL_MS,
    );
    this.backstopTimer.unref?.();
  }

  /** Runs one backstop scan pass immediately and wakes held `turn_ended` rows (used by verification replay). */
  async runBackstopNow(): Promise<void> {
    await this.runBackstop();
    this.options.inbox.recheckAll('turn_ended');
  }

  private async runBackstop(): Promise<void> {
    const outstanding = new Set<string>();
    for (const { sessionId, assignment } of await this.options.tasks.list({ archived: false })) {
      if (!assignment.reportBack) continue;
      try {
        const key = await this.retryTask(sessionId, assignment);
        if (key) outstanding.add(key);
      } catch (error) {
        this.options.logger.warn(
          { sessionId, error: error instanceof Error ? error.message : String(error) },
          'Assignment report retry failed',
        );
      }
    }
    for (const key of this.backstopRetries.keys())
      if (!outstanding.has(key)) this.backstopRetries.delete(key);
    for (const coordinatorId of new Set([...this.handling.values()].map((e) => e.coordinatorId)))
      if (await this.heldReviewEnd(coordinatorId)) this.releaseHandling(coordinatorId);
    // A review that will never report releases the gate it holds, so no task waits for good.
    await this.verdictWiring.sweep();
    // A verdict wake held by a busy assigner is retried here too, and one given up is written
    // again: the wake was retried until it went out (spec 3.6).
    await this.verdicts.recover();
    this.verdicts.retryAll({ backstop: true });
  }

  /** One task's backstop retry. Returns the key of the report still outstanding. */
  private async retryTask(
    sessionId: string,
    assignment: SessionAssignment,
  ): Promise<string | undefined> {
    const session = await resolveAssignmentTaskSession(this.options, sessionId, assignment);
    if (!session || session.archived) return undefined;
    // Same as in ready(): the verdict sweep owns a gated task's review, not this retry. An
    // undelivered report of a gated task is still retried below like any other.
    if (!isVerdictGated(assignment) && assignment.review) {
      const task = { session, assignment } as ReviewingTask;
      const key = task.assignment.review.reportKey;
      const end = await this.heldReviewEnd(
        task.assignment.review.sessionId,
        this.steeredReviews.hasPendingReport(key),
      );
      if (!end || (await this.options.facts.status(session)).pendingQuestionCount) return undefined;
      if (this.spendBackstopRetry(sessionId, key)) await this.closeHeldReview(task, end);
      return key;
    }
    const key = await this.unreportedRound(session, assignment);
    if (key && this.spendBackstopRetry(sessionId, key))
      await this.recoverRound(session, session.errorMessage, { backstop: true });
    return key;
  }

  private spendBackstopRetry(sessionId: string, key: string): boolean {
    const spent = this.backstopRetries.get(key) ?? 0;
    if (spent >= MAX_BACKSTOP_RETRIES) return false;
    this.backstopRetries.set(key, spent + 1);
    if (spent + 1 === MAX_BACKSTOP_RETRIES)
      this.options.logger.warn(
        { sessionId, reportKey: key },
        'Assignment report retries are spent; it waits for the next event or restart',
      );
    return true;
  }

  private async unreportedRound(
    session: SessionRecord,
    assignment: SessionAssignment,
  ): Promise<string | undefined> {
    const last = await this.settledRound(session, assignment);
    if (!last) return undefined;
    const baseKey = `${session.sessionId}:${last.turnId}:${last.state}`;
    if (assignment.lastReportedKey === baseKey || this.reported.has(baseKey)) return undefined;
    const effective =
      last.state === 'completed'
        ? await this.classifyRoundSignal({
            sessionId: session.sessionId,
            turnId: last.turnId,
            state: last.state,
            key: baseKey,
            ...(last.detail ? { detail: last.detail } : {}),
          })
        : last;
    if (
      isAlreadyReportedRoundKey(
        session,
        assignment,
        { ...effective, harness: this.options.externalHarness },
        this.reported,
      )
    )
      return undefined;
    const deferred = await isBackstopRoundDeferred({
      options: this.options,
      deferredSessions: this.quotaDeferredSessions,
      assignment,
      signal: { sessionId: session.sessionId, turnId: effective.turnId, state: effective.state },
    });
    return deferred ? undefined : `${session.sessionId}:${effective.turnId}:${effective.state}`;
  }

  /** The task's last round, when it finished and nothing still holds the task. */
  private async settledRound(session: SessionRecord, assignment: SessionAssignment) {
    const obsFail = this.hasObservedFailure(session.sessionId);
    if (assignment.pendingStart || !roundEnded(session, obsFail ? 'failed' : undefined, obsFail)) return undefined;
    if (assignment.completion && assignment.completion.reason !== 'user_round') return undefined;
    const last = await this.options.facts.lastTurn(session.sessionId);
    if (last && (await this.allowsSettledBackstopRound(session.sessionId, assignment, last)) && (await this.matchesSettledState(session, last.state, obsFail))) return last;
    return obsFail ? this.observedFailureRound(session, assignment, last) : undefined;
  }
  private async resolveRecoverableLastTurn(session: SessionRecord) {
    const rawLast = await this.options.facts.lastTurn(session.sessionId);
    return this.observedFailureTurn(session, rawLast) ?? rawLast;
  }
  private observedFailureTurn(session: SessionRecord, last?: { readonly turnId: string; readonly state: AssignmentReportState }) {
    const turnId = this.observedFailures.get(session.sessionId);
    if (!turnId || session.status !== 'started' || (last?.turnId === turnId && last.state === 'failed')) return undefined;
    const detail = this.observedFailureDetails.get(session.sessionId);
    return { turnId, state: 'failed' as const, ...(detail ? { detail } : {}) };
  }
  private async observedFailureRound(session: SessionRecord, assignment: SessionAssignment, last?: { readonly turnId: string; readonly state: AssignmentReportState }) {
    const obs = assignment.completion ? undefined : this.observedFailureTurn(session, last);
    return obs && (await this.matchesSettledState(session, 'failed', true)) ? obs : undefined;
  }
  private async matchesSettledState(session: SessionRecord, lastState: AssignmentReportState, obsFail: boolean) {
    const status = await this.options.facts.status(session);
    if (status.pendingQuestionCount) return false;
    if (status.state === lastState) return true;
    return obsFail && lastState === 'failed' && session.status === 'started' && !(await this.hasPendingBackground(session.sessionId));
  }

  private async allowsSettledBackstopRound(
    sessionId: string,
    assignment: SessionAssignment,
    last: { readonly turnId: string; readonly state: AssignmentReportState },
  ): Promise<boolean> {
    if (last.state !== 'completed' && last.state !== 'failed') return false;
    if (!assignment.completion) return true;
    return last.state === 'completed' && (await this.userTurn({ sessionId, turnId: last.turnId }));
  }

  /** How a held review ends once the coordinator is idle with no question or background work left. */
  private async heldReviewEnd(
    coordinatorId: string,
    ignorePendingQuestion = false,
  ): Promise<TerminalEvent['type'] | undefined> {
    const coordinator = await this.options.sessions.get(coordinatorId);
    if (!coordinator || coordinator.status === 'started') return undefined;
    if (
      !ignorePendingQuestion &&
      (await this.options.facts.status(coordinator)).pendingQuestionCount
    )
      return undefined;
    if (await this.hasPendingBackground(coordinatorId)) return undefined;
    const last = await this.options.facts.lastTurn(coordinatorId);
    return last && HELD_REVIEW_END[last.state];
  }

  private closeHeldReview(task: ReviewingTask, type: TerminalEvent['type']): Promise<void> {
    return this.finishReview(task, { type, payload: { turnId: task.assignment.review.turnId } });
  }

  /** A failure Bunny did not handle before its Turn ended now waits for the user. */
  private releaseHandling(coordinatorId: string): void {
    for (const entry of [...this.handling.values()])
      if (entry.coordinatorId === coordinatorId) this.endHandling(coordinatorId, entry.turnId);
  }

  /** Triggers a held-report recheck after an external hold (e.g. self-reminder) clears. */
  recheckHeld(sessionId: string): void {
    if (this.closed) return;
    this.track(async () => {
      await this.questionDismissed(sessionId);
      this.options.inbox.recheckAll('turn_ended');
    });
  }

  /** Closes held coordinator reviews or reports a finished task after a question is dismissed. */
  private async questionDismissed(sessionId: string): Promise<void> {
    const session = await this.options.sessions.get(sessionId);
    if (!session) return;
    if (session.agentName === BUNNY_AGENT_NAME) await this.closeHeldReviews(session.sessionId);
    const assignment = await this.options.tasks.get(sessionId);
    if (!assignment?.reportBack || session.archived) return;
    if (assignment.review) return this.closeHeldReviews(assignment.review.sessionId);
    if (await this.unreportedRound(session, assignment))
      await this.recoverRound(session, session.errorMessage);
  }

  private async closeHeldReviews(coordinatorId: string): Promise<void> {
    const end = await this.heldReviewEnd(coordinatorId);
    if (!end) return;
    for (const task of await this.reviewingTasks(coordinatorId))
      await this.closeHeldReview(task, end);
    this.releaseHandling(coordinatorId);
  }

  private recoverReview(task: ReviewingTask): Promise<boolean> {
    return recoverInterruptedReview(this.options, task, this.reviewRetryFor(task, true));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    if (this.backstopTimer) clearInterval(this.backstopTimer);
    for (const timer of this.writeRetryTimers.values()) clearTimeout(timer);
    this.writeRetryTimers.clear();
    await this.offChain.settled();
    await this.work;
  }

  private track(run: () => Promise<unknown>, skipped?: () => void): void {
    const previous = this.work;
    this.work = (async () => {
      await previous;
      if (this.closed) {
        skipped?.();
        return;
      }
      try {
        await run();
      } catch (error) {
        this.options.logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'Assignment report operation failed',
        );
      }
    })();
  }

  /** Runs `run` in this service's order of work and answers what it answers, or its error. */
  private serialized<T>(run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.track(
        async () => {
          try {
            resolve(await run());
          } catch (error) {
            reject(error);
          }
        },
        () => reject(new Error('Assignment report service is closed')),
      );
    });
  }

  /**
   * Reviews a round's reply beside the chain, then captures its report on it, a task's rounds in
   * the order they ended. Capture checks there whether the round still reports.
   */
  private captureOffChain(
    signal: ReportSignal,
    options: CaptureOptions = {},
    settled = false,
  ): void {
    this.offChain.inOrderOnce({
      key: roundKey(signal.sessionId, signal.turnId),
      task: signal.sessionId,
      review: () => this.reviewRound(signal, settled),
      apply: (reviewed) => this.track(() => this.capture(signal, options, reviewed)),
    });
  }

  /**
   * The round's reply as its report would carry it; nothing for a round that never reports, so no
   * reply of a concluded or reported round is sent for review. Unless the session's state is
   * `settled`, only the task record is asked: an event can arrive before its session reads ended.
   */
  private async reviewRound(
    signal: ReportSignal,
    settled: boolean,
  ): Promise<
    { readonly targetSessionId: string | undefined; readonly reply: ReviewedReport } | undefined
  > {
    const gate = settled ? await this.reportGate(signal) : await this.recordGate(signal);
    if (!gate) return undefined;
    if (await this.deferForQuota(gate.task.assignment, signal, !settled)) {
      return undefined;
    }
    const targetSessionId =
      'target' in gate ? gate.target : await this.safeReportTarget(gate.task.assignment);
    if (signal.state === 'failed' && isAbnormalTaskRoundFailureDetail(signal.detail)) {
      return { targetSessionId, reply: { text: '', summary: '' } };
    }
    const reply = await this.reviewReply(signal.sessionId, signal, targetSessionId);
    return { targetSessionId, reply };
  }

  private async reviewReply(sessionId: string, signal: Pick<ReportSignal, 'turnId' | 'state' | 'wrapUp' | 'wrapUpUnverified'>, targetSessionId: string | undefined): Promise<ReviewedReport> {
    if (signal.wrapUpUnverified && signal.turnId) return reviewRoundReply(this.options, sessionId, signal, targetSessionId);
    const raw = await readRoundReply(this.options, sessionId, signal.turnId);
    return reviewedReport(this.options.writeReview, raw ?? '', sessionId, {
      completed: signal.state === 'completed',
      targetSessionId,
      ...(signal.wrapUp ? { wrapUp: signal.wrapUp } : {}),
    });
  }

  private classifyRoundSignal(signal: ReportSignal): Promise<ReportSignal> {
    return classifyAbnormalRoundSignal(this.options, signal, (s) => this.userTurn(s));
  }

  private async observe(event: GlobalEvent): Promise<void> {
    if (event.type === 'quota.auto_resume.updated') return flushReleasedQuotaDeferrals(this.options, this.quotaDeferredSessions, (s) => this.recoverRound(s, s.errorMessage, { settled: true }));
    if (event.type === 'background_task.updated') return this.onBackgroundTaskUpdated(event);
    this.trackSessionLifecycle(event);
    if (isQuestionReleaseEvent(event)) return this.questionDismissed(event.payload.sessionId);
    const rawSignal = reportSignal(event);
    const signal = rawSignal ? await this.classifyRoundSignal(rawSignal) : undefined;
    const terminal = isTerminalEvent(event) ? event : undefined;
    if (terminal) {
      try { await this.recordRound(terminal, signal); } catch (error) { this.options.logger.warn({ sessionId: terminal.payload.sessionId, turnId: terminal.payload.turnId, error }, 'Failed to record assignment round'); }
      await this.verdictWiring.reviewVerdict(toVerdictTerminalEvent(terminal, signal));
    }
    await this.reviewEvent(event);
    if (signal) this.captureOffChain(signal);
    if (terminal) await this.finalizeObservedTerminal(terminal);
  }
  private trackSessionLifecycle(event: GlobalEvent): void {
    if (event.type === 'session.start') {
      const id = event.payload.sessionId;
      this.handling.delete(id); this.quotaDeferredSessions.delete(id); this.observedFailures.delete(id); this.observedFailureDetails.delete(id);
    } else if (event.type === 'session.error') {
      recordObservedFailure(this.observedFailures, event.payload.sessionId, event.payload.turnId ?? '');
      const detail = typeof event.payload.error === 'string' ? event.payload.error.trim() : '';
      if (detail) recordObservedFailure(this.observedFailureDetails, event.payload.sessionId, detail); else this.observedFailureDetails.delete(event.payload.sessionId);
    }
  }

  private async finalizeObservedTerminal(terminal: TerminalEvent): Promise<void> {
    await this.mainTurnEnds.ended(terminal);
    this.options.inbox.recheckAll('turn_ended');
    this.verdicts.retryAll();
  }

  /** Every finished round of a task enters its history once, whoever started it. */
  private async recordRound(event: TerminalEvent, signal?: ReportSignal): Promise<void> {
    const { sessionId, turnId } = event.payload;
    if (!turnId) return;
    const state = signal?.state === 'failed' ? 'failed' : ROUND_STATE[event.type];
    const written = await this.appendRound(sessionId, turnId, state, roundErrorKind(event, signal));
    // The stop or abnormal reclassification reaches the panel and timeline here; its report goes out through capture().
    if (written && (state === 'aborted' || (state === 'failed' && event.type === 'session.finish')))
      this.onDelivered?.(sessionId);
  }

  private async appendRound(
    sessionId: string,
    turnId: string,
    state: string,
    errorKind?: RoundErrorKind,
  ): Promise<boolean> {
    const initiator = (await this.userTurn({ sessionId, turnId })) ? 'user' : 'assigner';
    return this.options.tasks.appendEvent(sessionId, {
      type: 'task.round_ended',
      payload: { turnId, state, initiator, ...(errorKind ? { errorKind } : {}) },
      dedupeKey: `round:${sessionId}:${turnId}`,
    });
  }

  private async reviewEvent(event: GlobalEvent): Promise<void> {
    if (event.type === 'questionnaire.ask') return this.noteAsk(event);
    if (event.type !== 'session.start' && !isTerminalEvent(event)) return;
    const coordinator = await this.options.sessions.get(event.payload.sessionId);
    if (coordinator?.agentName !== BUNNY_AGENT_NAME) return;
    const asked = this.askedThisTurn.delete(coordinator.sessionId);
    const tasks = await this.reviewingTasks(coordinator.sessionId);
    if (event.type === 'session.start') {
      this.resumeHandling(coordinator.sessionId, event.payload.turnId);
      return this.resumeReview(tasks, event.payload.turnId);
    }
    const userSteered = this.steeredReviews.consumeTurn(
      coordinator.sessionId,
      event.payload.turnId,
      tasks,
    );
    if (
      event.type === 'session.finish' &&
      (await this.reviewHeldOpen(coordinator, asked, userSteered))
    )
      return;
    await this.steeredReviews.settleTasks(tasks, (task) =>
      this.finishReview(task, event, userSteered),
    );
    this.endHandling(coordinator.sessionId, event.payload.turnId);
  }

  private async reviewHeldOpen(
    coordinator: SessionRecord,
    asked: boolean,
    userSteered: boolean,
  ): Promise<boolean> {
    const askedWithPendingQuestion =
      !userSteered &&
      asked &&
      (await this.options.facts.status(coordinator)).pendingQuestionCount > 0;
    const hasPendingBackground = await this.hasPendingBackground(coordinator.sessionId);
    return this.steeredReviews.shouldHoldFinishedReview({
      userSteered,
      askedWithPendingQuestion,
      hasPendingBackground,
    });
  }
  private async hasPendingBackground(id: string): Promise<boolean> {
    return hasPendingTaskBackgroundWork(this.options.facts, id);
  }

  /** The answer to Bunny's question carries the handling of a failure on in a new Turn. */
  private resumeHandling(coordinatorId: string, turnId: string | undefined): void {
    if (!turnId) return;
    for (const entry of this.handling.values())
      if (entry.coordinatorId === coordinatorId) entry.turnId = turnId;
  }

  /**
   * Bunny's Turn ended without sending the task on or closing it: the error is
   * one Bunny did not handle, and it now waits for the user.
   */
  private endHandling(coordinatorId: string, turnId: string | undefined): void {
    for (const [sessionId, entry] of this.handling) {
      if (entry.coordinatorId !== coordinatorId || entry.turnId !== turnId) continue;
      this.handling.delete(sessionId);
      this.onDelivered?.(sessionId);
    }
  }

  /** A recovery redelivery after restart re-shows an old question; it was not asked now. */
  private async noteAsk(event: Extract<GlobalEvent, { type: 'questionnaire.ask' }>) {
    if (event.payload.deliveryReason === 'recovery') return;
    const session = await this.options.sessions.get(event.payload.sessionId);
    if (session?.agentName === BUNNY_AGENT_NAME) this.askedThisTurn.add(session.sessionId);
  }

  /** Open tasks whose report this coordinator is reviewing. */
  private async reviewingTasks(coordinatorId: string): Promise<ReviewingTask[]> {
    const tasks: ReviewingTask[] = [];
    for (const { sessionId, assignment } of await this.options.tasks.list({
      archived: false,
      reviewSessionId: coordinatorId,
    })) {
      if (assignment.review?.sessionId !== coordinatorId || assignment.completion) continue;
      const session = await resolveAssignmentTaskSession(this.options, sessionId, assignment);
      if (session && !session.archived)
        tasks.push({ session, assignment: assignment as ReviewingTask['assignment'] });
    }
    return tasks;
  }

  private async resumeReview(tasks: ReviewingTask[], turnId: string | undefined): Promise<void> {
    if (!turnId) return;
    // A questionnaire answer resumes review in a new Turn without a duplicate report.
    for (const task of tasks) await this.options.tasks.resumeReview(task.session.sessionId, turnId);
  }

  /**
   * A successful review closes the task. A failed review redelivers a bounded
   * number of times, then gives up. A stopped review did not get done either:
   * it gives up at once, since the user stopped it (R6.4). A review that gave
   * up keeps the task open with its report marked as delivered: the report is
   * already in the coordinator's history, so nothing restarts it, here or after
   * a restart, and the task waits for the user with the reason.
   */
  noteUserSteering(turn: { readonly sessionId: string; readonly turnId: string }): void {
    this.steeredReviews.noteUserSteering(turn);
  }

  private async finishReview(
    task: ReviewingTask,
    event: ReviewEnd,
    userSteered = false,
  ): Promise<void> {
    const assignment = task.assignment;
    const review = assignment.review;
    if (review.turnId !== event.payload.turnId) return;
    const effectiveSteered = userSteered || this.steeredReviews.isSteeredReview(review);
    const success = event.type === 'session.finish';
    if (success && (await this.options.facts.status(task.session)).state !== 'completed') return;
    const sessionId = task.session.sessionId;
    if (await reviewConclusionHeld(assignment, success, sessionId, this.options.facts)) {
      await this.options.tasks.finishReview(sessionId, {
        clearReportedKey: false,
        result: REVIEW_RESULT[event.type],
      });
      this.steeredReviews.clearDeferrals(review.reportKey);
      this.onDelivered?.(sessionId);
      return;
    }
    if (success && effectiveSteered) {
      await this.steeredReviews.deferSteeredReview(task, {
        options: this.options,
        onDelivered: this.onDelivered,
        redeliver: (id, key, retry) => this.redeliver(id, key, retry),
      });
      return;
    }
    const { retry, reviewRetries, gaveUp } = this.reviewRetryFor(
      task,
      event.type === 'session.error',
    );
    await this.completeReview(task, event, { retry, reviewRetries, gaveUp });
    this.steeredReviews.onReviewSettled(review, effectiveSteered);
  }

  private async completeReview(
    task: ReviewingTask,
    event: ReviewEnd,
    { retry, reviewRetries, gaveUp }: ReviewRetry,
  ): Promise<void> {
    const sessionId = task.session.sessionId;
    const review = task.assignment.review;
    const success = event.type === 'session.finish';
    const reviewError = givenUpError(review, event, gaveUp === true, this.options.nowMs());
    const closed = await this.options.tasks.finishReview(sessionId, {
      ...(reviewRetries ? { reviewRetries } : {}),
      ...(success ? { completion: await this.reviewedCompletion(task) } : {}),
      ...(reviewError ? { reviewError } : {}),
      clearReportedKey: retry,
      result: REVIEW_RESULT[event.type],
    });
    if (success && closed) {
      this.options.onReviewConcluded?.({ sessionId, coordinatorSessionId: review.sessionId });
      if (this.options.quotaAutoResume?.forgetSession) {
        settleInBackground(Promise.resolve(this.options.quotaAutoResume.forgetSession(sessionId)));
      }
    }
    this.onDelivered?.(sessionId);
    if (retry)
      await this.redeliver(sessionId, review.reportKey, {
        retryCount: reviewRetries?.count ?? 0,
        cooldownMs: reviewCooldownMs(event),
      });
  }

  /**
   * Bunny's review ended without a conclusion: the report's summary stands for it. The
   * closure is marked automatic, so a background result the task started that finishes
   * later reopens the task instead of only telling Bunny.
   */
  private async reviewedCompletion(task: ReviewingTask): Promise<AssignmentClosure> {
    return {
      state: 'completed',
      by: 'assigner',
      at: this.options.nowMs(),
      reason: 'review_passed',
      automatic: true,
      summary: task.assignment.review.summary,
      ...(await deliveredArtifacts(this.options.assets, task.session.sessionId)),
    };
  }

  /** The retry decision for one review attempt, logging once the retries are spent. */
  private reviewRetryFor(task: ReviewingTask, unfinished: boolean): ReviewRetry {
    const retry = reviewRetry(task.assignment, unfinished);
    if (retry.gaveUp)
      this.options.logger.warn(
        { sessionId: task.session.sessionId, reportKey: task.assignment.review.reportKey },
        'Assignment review kept failing; the report waits for the user',
      );
    return retry;
  }

  /**
   * A failed or steered-deferred review's report goes out again as an event of its own, keyed by
   * its generation; a refusal cool-down that failed it is its earliest processing time (spec 4.2).
   */
  private async redeliver(
    sessionId: string,
    deliveredKey: string,
    retry: {
      readonly retryCount: number;
      readonly generation?: string;
      readonly cooldownMs: number | undefined;
    },
  ): Promise<void> {
    const { retryCount, generation, cooldownMs } = retry;
    this.reported.delete(deliveredKey);
    const last = await this.options.facts.lastTurn(sessionId);
    const nowMs = this.options.nowMs();
    if (last) {
      const classified = await this.classifyRoundSignal({
        sessionId,
        turnId: last.turnId,
        state: last.state,
        key: `${sessionId}:${last.turnId}:${last.state}`,
        ...(last.detail ? { detail: last.detail } : {}),
      });
      this.captureOffChain(classified, {
        // The delivered report's event ended; its retry is an event of its own.
        generation: generation ?? `retry-${retryCount}`,
        ...(cooldownMs === undefined ? {} : { holdUntilMs: nowMs + cooldownMs }),
      });
    }
  }

  async ingestRemote(rawSignal: ReportSignal): Promise<void> {
    const signal = await this.classifyRoundSignal(rawSignal);
    const { sessionId, turnId, state } = signal;
    const type = HELD_REVIEW_END[state];
    const reviewed = await this.reviewRound(signal, false);
    await this.serialized(async () => {
      if (type && turnId) {
        const event = { type, payload: { sessionId, turnId } } as TerminalEvent;
        await this.recordRound(event, signal);
        await this.verdictWiring.reviewVerdict(event);
      }
      if (reviewed) await this.capture(signal, {}, reviewed);
    });
  }

  /**
   * Every finished, failed or stopped round reports back, marked with who started it. A round the
   * user started in the task is never reviewed: it closes here as completed by the user (R5.3). A
   * reviewed round is already on its way, so the user marking the task done keeps its report.
   */
  private async capture(
    signal: ReportSignal,
    options: CaptureOptions,
    reviewed: { readonly targetSessionId: string | undefined; readonly reply: ReviewedReport },
  ): Promise<void> {
    const gate = await this.reportGate(signal, true, options.verifyCurrentTurn === true);
    if (!gate) return;
    const { task, key, initiator, target } = gate;
    const { session } = task;
    this.replyCache.remember(key, reviewed);
    const made = await this.makePending(task, { ...signal, key }, initiator, reviewed.reply);
    const pending = await this.closeUserRound(made);
    let written = false;
    try {
      written = this.delivery.write(
        {
          type: 'turn_ended',
          producer: 'worker',
          targetSessionId: target,
          taskSessionId: session.sessionId,
          payload: reportPayload(pending, signal, options.holdUntilMs),
        },
        `turn_ended:${key}${options.generation ? `:${options.generation}` : ''}`,
        options.backstop === true,
      );
    } catch (error) {
      this.scheduleReportWriteRetry(session.sessionId, pending.assignment);
      throw error;
    }
    // The task now waits for its report to reach the assigner; its status shows that.
    if (written) this.onDelivered?.(session.sessionId);
  }

  /** What the task record alone says of whether a round reports. */
  private async recordGate(signal: ReportSignal, alreadyPending = false) {
    if (!isReportedRoundState(signal.state)) return undefined;
    const task = await this.reportable(signal.sessionId);
    if (!task) return undefined;
    const key = reportKey(task.assignment, signal, this.options.externalHarness);
    const initiator: RoundGate['initiator'] = (await this.userTurn(signal)) ? 'user' : 'assigner';
    const gate = { key, reported: this.reported, initiator, state: signal.state, alreadyPending };
    return recordReports(task, gate) ? { task, key, initiator } : undefined;
  }

  /** Whether a round reports now and to whom; background work still running holds it back. */
  private async reportGate(
    signal: ReportSignal,
    alreadyPending = false,
    verifyCurrentTurn = false,
  ): Promise<(RoundGate & { target: string }) | undefined> {
    const gate = await this.recordGate(signal, alreadyPending);
    const observedFailure = this.hasObservedFailure(signal.sessionId, signal.turnId);
    if (!gate || !roundEnded(gate.task.session, signal.state, observedFailure)) return undefined;
    if (
      alreadyPending &&
      !(await this.isTurnStillReportable(gate.task.session, signal, verifyCurrentTurn))
    )
      return undefined;
    const { state, pendingQuestionCount } = await this.options.facts.status(gate.task.session);
    const held = await this.isHeldByBackground(signal, state, gate.task.session.status, observedFailure);
    if (held) this.options.logger.warn({ sessionId: signal.sessionId, turnId: signal.turnId }, 'Assignment report held by background work');
    if (signal.state !== 'stopped' && (pendingQuestionCount || held)) return;
    const target = await resolveReportTarget(this.options, gate.task.assignment);
    return target ? { ...gate, target } : undefined;
  }

  private async isTurnStillReportable(
    session: SessionRecord,
    signal: ReportSignal,
    verifyCurrentTurn: boolean,
  ): Promise<boolean> {
    if (!verifyCurrentTurn || !signal.turnId || signal.state === 'stopped') return true;
    const last = await this.resolveRecoverableLastTurn(session);
    return last?.turnId === signal.turnId;
  }
  private async isHeldByBackground(signal: ReportSignal, state: string, sessionStatus: string, observedFailure: boolean): Promise<boolean> {
    if (state !== 'running' || signal.state === 'stopped') return false;
    return !(observedFailure && signal.state === 'failed' && sessionStatus === 'started') || this.hasPendingBackground(signal.sessionId);
  }
  observedFailure(sessionId: string): { readonly turnId: string; readonly detail?: string } | undefined {
    const turnId = this.observedFailures.get(sessionId);
    if (turnId === undefined) return undefined;
    const detail = this.observedFailureDetails.get(sessionId);
    return { turnId, ...(detail ? { detail } : {}) };
  }
  private safeReportTarget(assignment: SessionAssignment): Promise<string | undefined> {
    return safeReportTarget(this.options, assignment);
  }
  private hasObservedFailure(sessionId: string, turnId?: string): boolean {
    const recorded = this.observedFailures.get(sessionId);
    return recorded !== undefined && (!turnId || !recorded || recorded === turnId);
  }
  private async onBackgroundTaskUpdated(event: Extract<GlobalEvent, { type: 'background_task.updated' }>): Promise<void> {
    const ownerId = event.payload.sessionId;
    if (!ownerId || (await this.hasPendingBackground(ownerId))) return;
    const assignment = await this.options.tasks.get(ownerId);
    if (assignment && !assignment.completion) await this.retryTask(ownerId, assignment);
  }
  private async currentReportTarget(sessionId: string, fallback: string): Promise<string | undefined> {
    const task = await this.reportable(sessionId);
    return task ? this.safeReportTarget(task.assignment) : fallback;
  }

  private userTurn(signal: Pick<ReportSignal, 'sessionId' | 'turnId'>): Promise<boolean> {
    return isUserStartedRound(this.options, signal);
  }

  private closeUserRound(pending: PendingReport): Promise<PendingReport> {
    return closeCompletedUserRound(this.options, pending);
  }

  private async reportable(sessionId: string): Promise<ReportableTask | undefined> {
    if (this.options.worklines.isDeletedSpaceTask?.(sessionId)) return undefined;
    const assignment = await this.options.tasks.get(sessionId);
    if (!assignment) return undefined;
    const session = await resolveAssignmentTaskSession(this.options, sessionId, assignment);
    return session ? { session, assignment } : undefined;
  }

  /** Retries due `turn_ended` delivery off-chain when pre-write review is uncached. */
  private scheduleReportWriteRetry(sessionId: string, assignment: SessionAssignment): void {
    if (this.closed || this.writeRetryTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.writeRetryTimers.delete(sessionId);
      if (this.closed) return;
      this.track(async () => {
        const latest = (await this.options.tasks.get(sessionId)) ?? assignment;
        await this.retryTask(sessionId, latest);
      });
    }, 1_000);
    timer.unref?.();
    this.writeRetryTimers.set(sessionId, timer);
  }

  private processReportEvents(events: readonly BunnyInboxEvent[]): Promise<readonly BunnyInboxOutcome[]> {
    return processInboxReportBatch(events, {
      writeReviewEnabled: Boolean(this.options.writeReview),
      deliverReady: (ready) => this.serialized(() => this.delivery.deliverReports(ready)),
      newestSeqs: (batch) => new Set([...newestPerTask(batch).newest.values()].map((i) => i.seq)),
      currentEvent: (event) => this.delivery.currentEvent(event),
      readPayload: (payload) => readReportPayload(payload),
      warnUnreadable: (seq, taskSessionId) =>
        this.options.logger.warn({ seq, taskSessionId }, 'Report event payload is unreadable; its review is skipped'),
      pinIfCached: (key) => this.replyCache.pinIfCached(key),
      currentTarget: (sessionId, fallback) => this.currentReportTarget(sessionId, fallback),
      hasReviewedForTarget: (key, target) => this.replyCache.get(key)?.targetSessionId === target,
      takeFailure: (key) => this.replyCache.takeFailure(key),
      stillCurrent: (sessionId, payload) => this.delivery.stillCurrent(sessionId, payload),
      warmReplyReview: (sessionId, payload, event, target) =>
        warmUncachedReplyReview({
          cache: this.replyCache,
          offChain: this.offChain,
          roundId: roundKey(sessionId, payload.turnId),
          cacheKey: payload.key,
          dedupeKey: event.dedupeKey,
          review: () => this.reviewUncachedReply(sessionId, payload, target),
          onDueNow: (keys) => { if (!this.closed) for (const k of keys) this.options.inbox.dueNow(k); },
        }),
      retryAtMs: () => this.options.nowMs() + UNREVIEWED_RETRY_MS,
    });
  }

  private async reviewUncachedReply(
    sessionId: string,
    payload: NonNullable<ReturnType<typeof readReportPayload>>,
    targetSessionId: string | undefined,
  ): Promise<{ readonly targetSessionId: string | undefined; readonly reply: ReviewedReport }> {
    if (payload.state === 'failed' && isAbnormalTaskRoundFailureDetail(payload.detail)) {
      return { targetSessionId, reply: { text: '', summary: '' } };
    }
    try {
      const reply = await this.reviewReply(sessionId, payload, targetSessionId);
      return { targetSessionId, reply };
    } catch (error) {
      this.replyCache.recordFailure(payload.key, error);
      throw error;
    }
  }

  private async deliveredReport(
    task: ReportableTask,
    signal: ReportSignal,
    initiator: AssignmentReportItem['initiator'],
  ): Promise<PendingReport> {
    if (signal.state === 'failed' && isAbnormalTaskRoundFailureDetail(signal.detail)) {
      return this.makePending(task, signal, initiator, { text: '', summary: '' });
    }
    const targetSessionId = await this.safeReportTarget(task.assignment);
    const cached = this.replyCache.get(signal.key);
    if (cached && cached.targetSessionId === targetSessionId) {
      return this.makePending(task, signal, initiator, cached.reply);
    }
    const reply = await this.reviewReply(signal.sessionId, signal, targetSessionId);
    return this.makePending(task, signal, initiator, reply);
  }

  private deferForQuota(
    assignment: SessionAssignment | undefined,
    signal: Pick<ReportSignal, 'sessionId' | 'turnId' | 'state' | 'interrupted'>,
    waitForSettlement: boolean,
  ): Promise<boolean> {
    return shouldDeferQuotaAutoResumeReport({ options: this.options, deferredSessions: this.quotaDeferredSessions, assignment, signal, waitForSettlement });
  }
  private async makePending(task: ReportableTask, signal: ReportSignal, initiator: AssignmentReportItem['initiator'], reply: ReviewedReport): Promise<PendingReport> {
    const assignment = assignmentForRound(this.options, task.assignment, signal);
    return buildPendingReportParts({ options: this.options, task: { ...task, assignment }, signal, initiator, ...reply, text: reply.text, summary: reply.summary });
  }
}
