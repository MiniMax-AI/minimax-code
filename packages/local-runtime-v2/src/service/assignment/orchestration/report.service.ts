import { executionLocationLabel } from './execution-location.js';
import { BUNNY_AGENT_NAME } from '../../bunny/index.js';
import { ROUND_INTERRUPTED_BY_RESTART } from '../../coordinator-text/index.js';
import {
  stoppedByRestart,
  stoppedByUser,
  type AssignmentClosure,
  type AssignmentVerdict,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import { refusalCooldownMs } from '@mavis/agent-core/pi-turn-runner';
import { ConversationTurnRejectedError } from '@mavis/conversation-contract';
import type { GlobalEvent } from '@mavis/shared/global-events';
import { classifyFinishStepError } from '@mavis/shared/llm-error-classifier';
import {
  deliveredArtifacts,
  type AssignmentOptions,
  type AssignmentReportItem,
  type AssignmentReportState,
  type AssignmentStallSignal,
  type ReviewVerdictPort,
} from '../contracts.js';
import { reviewConclusionHeld } from '../state/conclusion-facts.js';
import { reportDeliveries, type ReportDeliveries } from '../review-checks/review-block.js';
import {
  OffChainReviews,
  renderTaskReport,
  reviewedReport,
  type ReviewedReport,
} from '../text-review/report-reply.js';
import { lastReply } from '../text-review/task-text.js';
import {
  assignmentReportOrigin,
  canReport,
  checkedByBunny,
  isTerminalEvent,
  recordReports,
  reportKey,
  reportRound,
  reportSignal,
  roundEnded,
  sameAssignment,
  sameOrigin,
  type ReportableTask,
  type ReportSignal,
  type RoundGate,
  type TerminalEvent,
} from '../state/origin-routing.js';
import { isVerdictGated } from '../verdict/verdict-gate.js';
import { VerdictWakeDelivery } from '../verdict/verdict-wake.js';
import { ReportVerdictWiring } from '../verdict/verdict-wiring.js';
import {
  givenUpError,
  MAX_REVIEW_RETRIES,
  reviewErrorFor,
  reviewRetry,
  type ReviewEnd,
  type ReviewRetry,
} from '../verdict/review-give-up.js';

interface ReviewingTask {
  readonly session: SessionRecord;
  readonly assignment: SessionAssignment & { review: NonNullable<SessionAssignment['review']> };
}
interface PendingReport extends ReportDeliveries {
  readonly item: AssignmentReportItem;
  readonly turnId: string;
  readonly assignment: SessionAssignment;
  readonly key: string;
  readonly text: string;
  /** The reply's first sentence, already reviewed; '' for a round that is not completed. */
  readonly summary: string;
  readonly spaceName?: string;
}
interface Batch {
  readonly pending: Map<string, PendingReport>;
  readonly deliveries: number[];
  timer?: ReturnType<typeof setTimeout>;
  delivering: boolean;
  /** Nothing goes out before then: a review retry waits out the refusal cool-down that failed it. */
  notBeforeMs?: number;
}
/**
 * The backstop for a report or review that an event should have moved on and
 * did not. Every few minutes the service looks for a finished task whose report
 * never went out or whose review never closed, and tries once more, at most
 * MAX_BACKSTOP_RETRIES times per report. A question still waiting for its answer
 * spends nothing: it is not a miss, and its answer or dismissal moves the task on.
 * The count is process memory; a restart recovers these tasks through `ready`.
 */
const BACKSTOP_INTERVAL_MS = 5 * 60_000;
const MAX_BACKSTOP_RETRIES = 6;

/**
 * What became of one attempt at the assigner: `held` waits for its next
 * terminal event; `compacting` is tried again, since a compaction or a context
 * reset holds the Session and ends without emitting one.
 */
type ReportDelivery =
  | { readonly kind: 'delivered'; readonly turnId: string }
  | { readonly kind: 'held' | 'compacting' };

/**
 * Owns observation, restart recovery, coalescing and delivery. A coordinator
 * gets its reports as a Turn of their own: while it runs a Turn they wait in
 * their batch and go out once that Turn has ended (3.3), never into it.
 */
/** Round end states that report back to the assigner. */
const REPORTED_ROUND_STATES: ReadonlySet<ReportSignal['state']> = new Set([
  'completed',
  'failed',
  'stopped',
]);

export class AssignmentReportService {
  private readonly batches = new Map<string, Batch>();
  /** Verdict wakes: separate from report batches, a wake is not a task report. */
  private readonly verdicts: VerdictWakeDelivery;
  /** The verdict path's report-side wiring; see verdict/verdict-wiring.ts. */
  private readonly verdictWiring: ReportVerdictWiring;
  private readonly reported = new Set<string>();
  /**
   * Bunny sessions that asked a questionnaire in the turn now running. A session
   * runs one turn at a time, so an ask seen since its last start belongs to the
   * turn that finishes next. Only such a question holds that review open.
   */
  private readonly askedThisTurn = new Set<string>();
  /**
   * Failed rounds of Bunny's tasks whose report reached Bunny: the task and the
   * Bunny Turn handling its error. A failure has no review to record; process
   * memory only, like a held report.
   */
  private readonly handling = new Map<string, { readonly coordinatorId: string; turnId: string }>();
  /** Backstop retries spent per report; only reports still outstanding stay here. */
  private readonly backstopRetries = new Map<string, number>();
  private backstopTimer?: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;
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
      reportTarget: (assignment) => this.reportTarget(assignment),
      track: (run) => this.track(run),
      isClosed: () => this.closed,
      onDelivered,
    });
    this.unsubscribe = options.events.subscribe({
      next: (event) => this.track(() => this.observe(event)),
    });
    this.verdictWiring = new ReportVerdictWiring({
      options: this.options,
      reviewTimeoutMs: MAX_BACKSTOP_RETRIES * BACKSTOP_INTERVAL_MS,
      userTurn: (signal) => this.userTurn(signal),
      lastReply: (messages) => lastReply(messages),
      track: (run) => this.track(run),
      offChainInOrder: (task, review, apply) => this.offChain.inOrder(task, review, apply),
    });
  }

  /** @see ReportVerdictWiring.bind */
  bindVerdictPort(port: ReviewVerdictPort): void {
    this.verdictWiring.bind(port);
  }

  /** A round that ended outside a terminal event: a failed queued start, or a background stop. */
  ended(signal: AssignmentStallSignal, state: 'failed' | 'stopped'): void {
    this.captureOffChain({ ...signal, state });
  }

  /**
   * Whether this task's finished round has a report the coordinator has not
   * received yet. Process memory only; restart recovery captures it again.
   */
  awaiting(sessionId: string): boolean {
    for (const batch of this.batches.values()) if (batch.pending.has(sessionId)) return true;
    return false;
  }

  /**
   * Whether Bunny is about to check or is handling this task's last round: its
   * report waits to reach Bunny, or the failed round's report is in Bunny's
   * Turn. A round the user started is not Bunny's to check. The review of a
   * finished round is on the task itself.
   */
  reviewing(sessionId: string): boolean {
    if (this.handling.has(sessionId)) return true;
    for (const batch of this.batches.values()) {
      const pending = batch.pending.get(sessionId);
      if (pending && checkedByBunny(pending)) return true;
    }
    return false;
  }

  /**
   * A Turn of `sessionId` has settled. When it was a coordinator holding
   * reports, they go out now: its terminal event may have come while the
   * Session still read as running.
   */
  settled(sessionId: string): void {
    const batch = this.batches.get(sessionId);
    if (batch?.pending.size) this.schedule(sessionId, batch);
    this.verdicts.settled(sessionId);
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

  async ready(): Promise<void> {
    this.startBackstop();
    for (const { sessionId, assignment } of await this.options.tasks.list({ archived: false })) {
      if (!assignment.reportBack) continue;
      const session = await this.options.sessions.get(sessionId);
      if (!session || session.archived || session.status === 'started') continue;
      // A verdict-gated task's review is the review task's, not a coordinator Turn's: the
      // sweep below owns whether it gave up, so the old review recovery must not touch it.
      // Its report still recovers like any other task's.
      if (
        !isVerdictGated(assignment) &&
        assignment.review &&
        !(await this.recoverReview({ session, assignment } as ReviewingTask))
      )
        continue;
      await this.recoverRound(session, undefined, { settled: true });
    }
    // A verdict stored before the last shutdown is woken again; the batches that held it
    // died with the previous process, and nothing else would pick it up.
    await this.verdicts.recover();
    await this.verdictWiring.sweep();
  }

  /**
   * Reports the task's last round if the previous process did not. A round the
   * app's restart cut off goes back to Bunny as a failed round, once for its
   * Turn; it is never run again by itself.
   */
  private async recoverRound(
    session: SessionRecord,
    detail?: string,
    { settled = false } = {},
  ): Promise<void> {
    const last = await this.options.facts.lastTurn(session.sessionId);
    if (!last) return;
    const interrupted = stoppedByRestart(session);
    if (interrupted) await this.appendRound(session.sessionId, last.turnId, 'interrupted');
    const signal: ReportSignal = {
      sessionId: session.sessionId,
      turnId: last.turnId,
      state: last.state,
      key: `${session.sessionId}:${last.turnId}:${last.state}`,
      ...(interrupted ? { detail: ROUND_INTERRUPTED_BY_RESTART, interrupted } : {}),
      ...(!interrupted && detail ? { detail } : {}),
    };
    // At startup the session's state is settled: most last rounds reported long ago, and only one
    // that still reports is reviewed. The review runs beside the chain, so verdicts recover at once.
    this.captureOffChain(signal, undefined, settled);
  }

  private startBackstop(): void {
    if (this.closed || this.backstopTimer) return;
    this.backstopTimer = setInterval(
      () => this.track(() => this.runBackstop()),
      BACKSTOP_INTERVAL_MS,
    );
    this.backstopTimer.unref?.();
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
    // A verdict wake held by a busy assigner is retried here too.
    this.verdicts.retryAll();
  }

  /** One task's backstop retry. Returns the key of the report still outstanding. */
  private async retryTask(
    sessionId: string,
    assignment: SessionAssignment,
  ): Promise<string | undefined> {
    const session = await this.options.sessions.get(sessionId);
    if (!session || session.archived) return undefined;
    // Same as in ready(): the verdict sweep owns a gated task's review, not this retry. An
    // undelivered report of a gated task is still retried below like any other.
    if (!isVerdictGated(assignment) && assignment.review) {
      const task = { session, assignment } as ReviewingTask;
      const end = await this.heldReviewEnd(task.assignment.review.sessionId);
      if (!end || (await this.options.facts.status(session)).pendingQuestionCount) return undefined;
      const key = task.assignment.review.reportKey;
      if (this.spendBackstopRetry(sessionId, key)) await this.closeHeldReview(task, end);
      return key;
    }
    const key = await this.unreportedRound(session, assignment);
    if (key && this.spendBackstopRetry(sessionId, key))
      await this.recoverRound(session, session.errorMessage);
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

  /**
   * The key of the task's last round when it finished and never reported. Null
   * when a report for it went out, the task moved on, or something still holds
   * it: a question or approval waiting for the user, or a next round in the queue.
   */
  private async unreportedRound(
    session: SessionRecord,
    assignment: SessionAssignment,
  ): Promise<string | undefined> {
    const last = await this.settledRound(session, assignment);
    if (!last) return undefined;
    // A failure is news once per assignment (reportKey), whatever its error reads now.
    const reported = assignment.lastReportedKey;
    const failurePrefix = `${session.sessionId}:${assignment.assignedAt}:failed:`;
    if (
      last.state === 'failed' &&
      !stoppedByRestart(session) &&
      reported?.startsWith(failurePrefix)
    )
      return undefined;
    const key = `${session.sessionId}:${last.turnId}:${last.state}`;
    return reported === key || this.reported.has(key) ? undefined : key;
  }

  /** The task's last round, when it finished and nothing still holds the task. */
  private async settledRound(session: SessionRecord, assignment: SessionAssignment) {
    if (assignment.completion || assignment.pendingStart || !roundEnded(session)) return undefined;
    const last = await this.options.facts.lastTurn(session.sessionId);
    if (!last || (last.state !== 'completed' && last.state !== 'failed')) return undefined;
    const status = await this.options.facts.status(session);
    return status.state === last.state && !status.pendingQuestionCount ? last : undefined;
  }

  /**
   * How a review held after its Turn ended comes out, once its coordinator is
   * idle with no question left to wait for. A running Turn ends it by event.
   */
  private async heldReviewEnd(coordinatorId: string): Promise<TerminalEvent['type'] | undefined> {
    const coordinator = await this.options.sessions.get(coordinatorId);
    if (!coordinator || coordinator.status === 'started') return undefined;
    if ((await this.options.facts.status(coordinator)).pendingQuestionCount) return undefined;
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

  /**
   * The user skipped a question, so what it held moves on now: a coordinator's
   * reviews close, and a finished task reports. An answer needs none of this: it
   * starts a Turn of its own, whose events carry the task on.
   */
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

  /**
   * The previous process ended this review before it finished. Returns whether
   * the report should be captured again; a review still running is left alone.
   */
  private async recoverReview(task: ReviewingTask): Promise<boolean> {
    const coordinator = await this.options.sessions.get(task.assignment.review.sessionId);
    if (coordinator?.status === 'started') return false;
    const retry = this.reviewRetryFor(task, true);
    await this.options.tasks.finishReview(task.session.sessionId, {
      ...(retry.reviewRetries ? { reviewRetries: retry.reviewRetries } : {}),
      ...(retry.gaveUp
        ? {
            reviewError: reviewErrorFor(
              task.assignment.review,
              { restart: true },
              this.options.nowMs(),
            ),
          }
        : {}),
      clearReportedKey: retry.retry,
      result: 'failed',
    });
    return retry.retry;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    if (this.backstopTimer) clearInterval(this.backstopTimer);
    for (const batch of this.batches.values()) if (batch.timer) clearTimeout(batch.timer);
    this.verdicts.close();
    await this.offChain.settled();
    await this.work;
  }

  private track(run: () => Promise<unknown>): void {
    const previous = this.work;
    this.work = (async () => {
      await previous;
      if (this.closed) return;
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

  /**
   * Reviews a round's reply beside the chain, then captures its report on it, a task's rounds in
   * the order they ended. Capture checks there whether the round still reports.
   */
  private captureOffChain(signal: ReportSignal, notBeforeMs?: number, settled = false): void {
    this.offChain.inOrder(
      signal.sessionId,
      () => this.reviewRound(signal, settled),
      (reviewed) => this.track(() => this.capture(signal, notBeforeMs, reviewed)),
    );
  }

  /**
   * The round's reply as its report would carry it; nothing for a round that never reports, so no
   * reply of a concluded or reported round is sent for review. Unless the session's state is
   * `settled`, only the task record is asked: an event can arrive before its session reads ended.
   */
  private async reviewRound(
    signal: ReportSignal,
    settled: boolean,
  ): Promise<ReviewedReport | undefined> {
    const gate = settled ? await this.reportGate(signal) : await this.recordGate(signal);
    if (!gate) return undefined;
    const messages = signal.turnId
      ? await this.options.facts.messages(signal.sessionId, signal.turnId)
      : [];
    const completed = signal.state === 'completed';
    return reviewedReport(
      this.options.writeReview,
      lastReply(messages),
      gate.task.session.sessionId,
      completed,
    );
  }

  private async observe(event: GlobalEvent): Promise<void> {
    // A new round of a task leaves the error Bunny was handling behind.
    if (event.type === 'session.start') this.handling.delete(event.payload.sessionId);
    if (isSkipEvent(event)) return this.questionDismissed(event.payload.sessionId);
    if (isTerminalEvent(event)) await this.recordRound(event);
    if (isTerminalEvent(event)) await this.verdictWiring.reviewVerdict(event);
    await this.reviewEvent(event);
    const signal = reportSignal(event);
    if (signal) this.captureOffChain(signal);
    if (isTerminalEvent(event)) {
      // A terminal may free a target whose reports were held while it ran.
      for (const [target, batch] of this.batches)
        if (batch.pending.size) this.schedule(target, batch);
      this.verdicts.retryAll();
    }
  }

  /** Every finished round of a task enters its history once, whoever started it. */
  private async recordRound(event: TerminalEvent): Promise<void> {
    const { sessionId, turnId } = event.payload;
    if (!turnId) return;
    const state = ROUND_STATE[event.type];
    const written = await this.appendRound(sessionId, turnId, state, roundErrorKind(event));
    // The stop reaches the panel and timeline here; its report goes out through capture().
    if (written && state === 'aborted') this.onDelivered?.(sessionId);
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
    // Only a question asked in this turn waits for its answer. An older question still
    // pending from an earlier turn has nothing to do with this review and must not hold it.
    if (
      event.type === 'session.finish' &&
      asked &&
      (await this.options.facts.status(coordinator)).pendingQuestionCount > 0
    )
      return;
    for (const task of tasks) await this.finishReview(task, event);
    this.endHandling(coordinator.sessionId, event.payload.turnId);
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
      const session = await this.options.sessions.get(sessionId);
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
  private async finishReview(task: ReviewingTask, event: ReviewEnd): Promise<void> {
    const assignment = task.assignment;
    const review = assignment.review;
    if (review.turnId !== event.payload.turnId) return;
    const success = event.type === 'session.finish';
    if (success && (await this.options.facts.status(task.session)).state !== 'completed') return;
    const { retry, reviewRetries, gaveUp } = this.reviewRetryFor(
      task,
      event.type === 'session.error',
    );
    const sessionId = task.session.sessionId;
    if (await reviewConclusionHeld(assignment, success, sessionId, this.options.facts)) {
      await this.options.tasks.finishReview(sessionId, {
        clearReportedKey: false,
        result: REVIEW_RESULT[event.type],
      });
      this.onDelivered?.(sessionId);
      return;
    }
    await this.completeReview(task, event, { retry, reviewRetries, gaveUp });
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
    }
    this.onDelivered?.(sessionId);
    if (retry) await this.redeliver(sessionId, review.reportKey, reviewCooldownMs(event));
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

  /** A retry of a review a refusal cool-down failed waits `cooldownMs` before it goes out. */
  private async redeliver(
    sessionId: string,
    deliveredKey: string,
    cooldownMs?: number,
  ): Promise<void> {
    this.reported.delete(deliveredKey);
    const last = await this.options.facts.lastTurn(sessionId);
    if (last)
      this.captureOffChain(
        {
          sessionId,
          turnId: last.turnId,
          state: last.state,
          key: `${sessionId}:${last.turnId}:${last.state}`,
        },
        cooldownMs === undefined ? undefined : this.options.nowMs() + cooldownMs,
      );
  }

  /**
   * Every finished, failed or stopped round reports back, marked with who started it. A round the
   * user started in the task is never reviewed: it closes here as completed by the user (R5.3). A
   * reviewed round is already on its way, so the user marking the task done keeps its report.
   */
  private async capture(
    signal: ReportSignal,
    notBeforeMs?: number,
    reviewed?: ReviewedReport,
  ): Promise<void> {
    const gate = reviewed && (await this.reportGate(signal, true));
    if (!gate) return;
    const { task, key, initiator, target } = gate;
    const made = await this.makePending(task, { ...signal, key }, initiator, reviewed);
    const pending = await this.closeUserRound(made);
    const batch = this.batches.get(target) ?? newBatch();
    batch.pending.set(task.session.sessionId, pending);
    this.batches.set(target, batch);
    if (notBeforeMs !== undefined) holdBatch(batch, notBeforeMs);
    // The task now waits for its report to reach the assigner; its status shows that.
    this.onDelivered?.(task.session.sessionId);
    this.schedule(target, batch);
  }

  /** What the task record alone says of whether a round reports. */
  private async recordGate(signal: ReportSignal, alreadyPending = false) {
    if (!REPORTED_ROUND_STATES.has(signal.state)) return undefined;
    const task = await this.reportable(signal.sessionId);
    if (!task) return undefined;
    const key = reportKey(task.assignment, signal);
    const initiator: RoundGate['initiator'] = (await this.userTurn(signal)) ? 'user' : 'assigner';
    const gate = { key, reported: this.reported, initiator, state: signal.state, alreadyPending };
    return recordReports(task, gate) ? { task, key, initiator } : undefined;
  }

  /** Whether a round reports now and to whom; background work still running holds it back. */
  private async reportGate(
    signal: ReportSignal,
    alreadyPending = false,
  ): Promise<(RoundGate & { target: string }) | undefined> {
    const gate = await this.recordGate(signal, alreadyPending);
    if (!gate || !roundEnded(gate.task.session, signal.state)) return undefined;
    const { state, pendingQuestionCount } = await this.options.facts.status(gate.task.session);
    if (pendingQuestionCount || (state === 'running' && signal.state !== 'stopped')) return;
    const target = await this.reportTarget(gate.task.assignment);
    return target ? { ...gate, target } : undefined;
  }

  /** Where a report goes: the assigner, or the current root when it was the root. */
  private async reportTarget(assignment: SessionAssignment): Promise<string | undefined> {
    const assigner = await this.options.sessions.get(assignment.assignerSessionId);
    if (!assigner) return undefined;
    return assignment.assignerWasRoot
      ? this.options.agents.currentRoot(assignment.assignerAgentName)
      : this.currentTarget(assigner);
  }

  /** Whether the user typed this round's input in the task; an unreadable source reads as Bunny's. */
  private async userTurn(signal: Pick<ReportSignal, 'sessionId' | 'turnId'>): Promise<boolean> {
    if (!signal.turnId) return false;
    try {
      return (await this.options.facts.startedByUser?.(signal.sessionId, signal.turnId)) === true;
    } catch (error) {
      this.options.logger.warn(
        { error: error instanceof Error ? error.message : String(error), ...signal },
        'Assignment round source unreadable; reporting it as the assigner round',
      );
      return false;
    }
  }

  /** The user's own round ended normally: the task is done, by the user. */
  private async closeUserRound(pending: PendingReport): Promise<PendingReport> {
    const { assignment, item } = pending;
    if (item.initiator !== 'user' || item.state !== 'completed' || assignment.completion)
      return pending;
    const closed = await this.options.tasks.close(item.sessionId, {
      state: 'completed',
      by: 'user',
      at: this.options.nowMs(),
      reason: 'user_round',
      summary: pending.summary,
      ...(await deliveredArtifacts(this.options.assets, item.sessionId)),
    });
    return closed ? { ...pending, assignment: closed } : pending;
  }

  private async reportable(sessionId: string): Promise<ReportableTask | undefined> {
    const session = await this.options.sessions.get(sessionId);
    const assignment = session && (await this.options.tasks.get(sessionId));
    return session && assignment ? { session, assignment } : undefined;
  }

  private async makePending(
    { session, assignment }: ReportableTask,
    signal: ReportSignal,
    initiator: AssignmentReportItem['initiator'],
    reply: ReviewedReport,
  ): Promise<PendingReport> {
    const item: AssignmentReportItem = {
      worklineId: this.options.worklines.sessionSpace(session.sessionId),
      sessionId: session.sessionId,
      title: session.title ?? '',
      projectName: executionLocationLabel(session),
      state: signal.state,
      initiator,
      ...(signal.detail ? { detail: signal.detail } : {}),
      ...(signal.state === 'stopped' && stoppedByUser(session)
        ? { stoppedByUser: true as const }
        : {}),
    };
    const spaceName = item.worklineId
      ? ((await this.options.worklines.list()).find((space) => space.id === item.worklineId)
          ?.name ?? item.worklineId)
      : undefined;
    return {
      ...(await reportDeliveries(this.options, session, assignment, { ...signal, initiator })),
      item,
      turnId: signal.turnId,
      assignment,
      key: signal.key,
      // The reply re-enters the coordinator's history and the task row: reviewed as input.
      text: reply.text,
      summary: reply.summary,
      spaceName,
    };
  }

  private schedule(target: string, batch: Batch): void {
    if (this.closed || batch.timer || batch.delivering) return;
    const now = this.options.nowMs();
    while (batch.deliveries.length && (batch.deliveries[0] ?? 0) <= now - 60_000)
      batch.deliveries.shift();
    const nextAvailable = (batch.deliveries[0] ?? now) + 60_000 - now;
    const delay = Math.max(
      batch.deliveries.length >= 3 ? Math.max(2000, nextAvailable) : 2000,
      (batch.notBeforeMs ?? now) - now,
    );
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      this.track(() => this.flush(target, batch));
    }, delay);
    batch.timer.unref?.();
  }

  private currentTarget(assigner: SessionRecord): Promise<string> {
    if (assigner.sessionType === 'root' || assigner.origin === 'root-repair')
      return this.options.agents.currentRoot(assigner.agentName);
    return Promise.resolve(assigner.sessionId);
  }

  private async redirect(target: string, batch: Batch, session: SessionRecord): Promise<boolean> {
    const rootAssignment = [...batch.pending.values()].find(
      (pending) => pending.assignment.assignerWasRoot,
    )?.assignment;
    const currentTarget = rootAssignment
      ? await this.options.agents.currentRoot(rootAssignment.assignerAgentName)
      : await this.currentTarget(session);
    if (currentTarget === target) return false;
    const current = this.batches.get(currentTarget) ?? newBatch(batch.deliveries);
    for (const [id, pending] of batch.pending)
      if (!current.pending.has(id)) current.pending.set(id, pending);
    if (batch.notBeforeMs !== undefined) holdBatch(current, batch.notBeforeMs);
    batch.pending.clear();
    this.batches.set(currentTarget, current);
    this.schedule(currentTarget, current);
    return true;
  }

  private async flush(target: string, batch: Batch): Promise<void> {
    if (!batch.pending.size || this.closed) return;
    const targetSession = await this.options.sessions.get(target);
    if (!targetSession) return;
    if (await this.redirect(target, batch, targetSession)) return;
    // A busy assigner is never interrupted: its reports wait for that Turn to end and
    // go out on its terminal event or settlement (3.3).
    if (targetSession.status === 'started') return;
    const items = sameOrigin(await this.currentReports(batch));
    if (!items.length) return;
    batch.delivering = true;
    let held = false;
    try {
      // The reports are a Turn of their own, never sent through the visible Session queue.
      // An assigner that cannot take them now keeps them here until its next terminal event.
      const delivery = await this.deliver(target, items);
      held = delivery.kind === 'held';
      if (delivery.kind !== 'delivered') return;
      const { turnId } = delivery;
      batch.deliveries.push(this.options.nowMs());
      await this.acknowledgeAll(batch, items, target, turnId);
    } finally {
      this.finishDelivery(target, batch, held);
    }
  }

  private finishDelivery(target: string, batch: Batch, held: boolean): void {
    batch.delivering = false;
    if (batch.pending.size && !held) this.schedule(target, batch);
  }

  private reportMessage(items: readonly PendingReport[]) {
    const reports = items.map(renderTaskReport);
    return {
      content: reports.map((report) => report.content).join('\n\n'),
      displayContent: reports.map((report) => report.displayContent).join('\n\n'),
      attachments: [],
      origin: assignmentReportOrigin(items, MAX_REVIEW_RETRIES),
    };
  }

  private async deliver(target: string, items: PendingReport[]): Promise<ReportDelivery> {
    try {
      const result = await this.options.conversation.ingress.submit({
        sessionId: target,
        source: 'communication',
        allowQueue: false,
        message: this.reportMessage(items),
      });
      if ('accepted' in result && result.accepted === false) return { kind: 'held' };
      return 'turnId' in result ? { kind: 'delivered', turnId: result.turnId } : { kind: 'held' };
    } catch (error) {
      if (!(error instanceof ConversationTurnRejectedError)) throw error;
      return { kind: error.reason === 'compaction-active' ? 'compacting' : 'held' };
    }
  }

  private async currentReports(batch: Batch): Promise<PendingReport[]> {
    const current: PendingReport[] = [];
    for (const pending of batch.pending.values()) {
      if (await this.supersededByNewerTurn(pending)) {
        batch.pending.delete(pending.item.sessionId);
        continue;
      }
      const task = await this.reportable(pending.item.sessionId);
      if (
        canReport(task, {
          key: pending.key,
          reported: this.reported,
          initiator: pending.item.initiator,
          state: pending.item.state,
          alreadyPending: true,
        }) &&
        sameAssignment(task.assignment, pending.assignment)
      )
        current.push({ ...pending, assignment: task.assignment });
      else batch.pending.delete(pending.item.sessionId);
    }
    return current;
  }

  private async supersededByNewerTurn(pending: PendingReport): Promise<boolean> {
    if (!pending.turnId) return false;
    const latest = await this.options.facts.latestTurn?.(pending.item.sessionId);
    if (!latest || latest.turnId === pending.turnId) return false;
    try {
      await this.options.tasks.appendEvent(pending.item.sessionId, {
        type: 'task.report_dropped',
        payload: {
          turnId: pending.turnId,
          latestTurnId: latest.turnId,
          state: pending.item.state,
        },
        dedupeKey: `report_dropped:${pending.key}:${latest.turnId}`,
      });
    } catch {
      // Best-effort history audit; never block report delivery on event write.
    }
    return true;
  }

  /** The batch is already delivered: one failed acknowledgement must not hold the rest. */
  private async acknowledgeAll(
    batch: Batch,
    items: readonly PendingReport[],
    target: string,
    turnId: string,
  ): Promise<void> {
    for (const pending of items) {
      try {
        await this.acknowledge(batch, pending, target, turnId);
      } catch (error) {
        this.options.logger.warn(
          { error: error instanceof Error ? error.message : String(error), target },
          'Assignment report acknowledgement failed',
        );
      }
    }
  }

  private async acknowledge(
    batch: Batch,
    pending: PendingReport,
    target: string,
    turnId: string,
  ): Promise<void> {
    this.reported.add(pending.key);
    if (this.reported.size > 1000) {
      const oldest = this.reported.values().next().value;
      if (oldest) this.reported.delete(oldest);
    }
    const checked = checkedByBunny(pending);
    // A verdict-gated task is checked by its own review task, not by Bunny's turn: writing
    // assignment.review here would hand the automatic conclusion path a task the gate owns.
    const gated = isVerdictGated(pending.assignment);
    // Only the round this report was made for records it; a newer send keeps its own state.
    await this.options.tasks.recordReport(pending.item.sessionId, pending.assignment, {
      reportKey: pending.key,
      ...reportRound(pending),
      // Only Bunny's own round is reviewed; the user's round is not an approval to check.
      ...(checked && !gated && pending.item.state === 'completed'
        ? {
            review: {
              sessionId: target,
              turnId,
              reportKey: pending.key,
              summary: pending.summary,
            },
          }
        : {}),
    });
    if (checked && pending.item.state === 'failed')
      this.handling.set(pending.item.sessionId, { coordinatorId: target, turnId });
    if (batch.pending.get(pending.item.sessionId)?.key === pending.key)
      batch.pending.delete(pending.item.sessionId);
    this.onDelivered?.(pending.item.sessionId);
  }
}

/**
 * A v2 skip: the question stays pending and answerable but has `dismissedAt`
 * set, so it no longer holds the task. Later state events of the same question
 * (answered, injected) also carry `dismissedAt`; only a pending one is the skip.
 */
function isSkipEvent(
  event: GlobalEvent,
): event is Extract<GlobalEvent, { type: 'questionnaire.state' }> {
  return (
    event.type === 'questionnaire.state' &&
    event.payload.state.status === 'pending' &&
    event.payload.state.dismissedAt !== undefined
  );
}

const REVIEW_RESULT = {
  'session.finish': 'passed',
  'session.error': 'failed',
  'session.abort': 'stopped',
} as const;
/** The terminal event a review held past its Turn would have seen, by how that Turn ended. */
const HELD_REVIEW_END: Partial<Record<AssignmentReportState, TerminalEvent['type']>> = {
  completed: 'session.finish',
  failed: 'session.error',
  stopped: 'session.abort',
};
const ROUND_STATE = {
  'session.finish': 'completed',
  'session.error': 'failed',
  'session.abort': 'aborted',
} as const;

type RoundErrorKind = 'network';

/**
 * Why a failed round failed, kept in its history only as a closed enum: `network` when the
 * error reads as a lost connection, nothing otherwise. The error text itself is not stored.
 */
function roundErrorKind(event: TerminalEvent): RoundErrorKind | undefined {
  if (event.type !== 'session.error') return undefined;
  const { error, errorCode } = event.payload as { error?: unknown; errorCode?: unknown };
  const reason = classifyFinishStepError({
    ...(typeof error === 'string' ? { errorMessage: error } : {}),
    ...(typeof errorCode === 'number' ? { statusCode: errorCode } : {}),
  });
  return reason === 'network' ? 'network' : undefined;
}

/** Holds a batch until `notBeforeMs`; a delivery already scheduled sooner is moved back. */
function holdBatch(batch: Batch, notBeforeMs: number): void {
  if ((batch.notBeforeMs ?? 0) >= notBeforeMs) return;
  batch.notBeforeMs = notBeforeMs;
  if (batch.timer) clearTimeout(batch.timer);
  batch.timer = undefined;
}

/** The refusal cool-down a failed review names, if any (dogfood fixes spec 5.4). */
function reviewCooldownMs(event: ReviewEnd): number | undefined {
  return event.type === 'session.error' ? refusalCooldownMs(event.payload.error) : undefined;
}

function newBatch(deliveries: number[] = []): Batch {
  return { pending: new Map(), deliveries, delivering: false };
}
