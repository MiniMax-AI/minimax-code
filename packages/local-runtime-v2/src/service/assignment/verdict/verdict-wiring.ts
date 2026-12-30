/**
 * The async review path's wiring, kept out of the two services that host it so neither grows
 * past the layout budget for one feature.
 *
 * Two owners, two classes: the assignment service owns every verdict write and the gated
 * conclusion, the report service owns turning a review task's finished round into a verdict
 * and releasing a gate whose review will never report. Each takes the smallest host port its
 * side needs; nothing here reaches into the services' private state, and no method body was
 * changed when it moved.
 */
import type { GlobalEvent } from '@mavis/shared/global-events';
import { readRoundReply } from '../external/round-result.js';
import {
  VERDICT_REVIEW_GAVE_UP,
  verdictReviewTimedOut,
  verdictUnreadTimedOut,
} from '../../coordinator-text/index.js';
import {
  isRemoteAssignment,
  parseVerdict,
  type AssignmentReviewOf,
  type AssignmentReviewTask,
  type AssignmentVerdict,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import {
  deliveredArtifacts,
  type AssignmentConclusion,
  type AssignmentOptions,
  type ReviewVerdictPort,
} from '../contracts.js';
import { resolveAssignmentTaskSession } from '../boundary/index.js';
import { readReportPayload, sameAssignment } from '../report-inbox/report-events.js';
import { underReviewBy } from '../state/assignment-status-facts.js';
import { isBlockingWrapUpReport } from '../state/origin-routing.js';
import {
  claimStoredVerdict,
  conclusionNotRecorded,
  recordVerdict,
  startVerdictReview,
  verdictGateBlock,
  type VerdictGateStore,
} from './verdict-gate.js';
import { giveUpReason } from './review-give-up.js';
import {
  isByokCoordinatorTarget,
  reviewedReply,
  writableSummary,
} from '../text-review/task-text.js';

/** The terminal events a review round can end with. */
type TerminalEvent = Extract<
  GlobalEvent,
  { type: 'session.finish' | 'session.error' | 'session.abort' }
>;

/** Why a dispatched review stopped holding a task's conclusion. */
type VerdictGiveUp =
  | 'session.error'
  | 'session.abort'
  | 'timeout'
  | 'missing'
  | 'closed'
  /** The review reported and its verdict was never read; the gate opens, the verdict stays. */
  | 'unread'
  /** The gate was switched off; every gate still linked is released rather than left shut. */
  | 'switched-off';

/** What a coordinator turn gets back when it takes a stored verdict into itself. */
export interface VerdictClaim {
  /** False when this coordinator had already claimed this very revision. */
  readonly claimed: boolean;
  /** Who holds the claim now: the assigner, or its current root. */
  readonly by: string;
  /** Unix ms the claim was recorded. */
  readonly at: number;
  /** The revision claimed; a newer verdict is unclaimed again. */
  readonly revision: number;
  /** The verdict that was read, exactly as stored. */
  readonly verdict: AssignmentVerdict;
}

type ConclusionOutcome =
  | 'written'
  | 'already-closed'
  | 'not-written'
  | 'write-failed'
  | 'review-stopped';

/** What closing a task through the report it is under review for did, and who owned it. */
interface ReviewedClosure {
  readonly outcome: ConclusionOutcome;
}

/** An error carrying the code the assignment tools report it under. */
function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Why a task whose review the user stopped may not be concluded on Bunny's own reading, and the
 * one way through. Shared by the check that refuses a batch and the refusal a write still finds.
 */
const STOPPED_REVIEW_NOTE =
  'The user stopped that review, so do not re-check it or conclude it on your own. ' +
  'Only when the user asks you to re-check it and conclude: re-check it, then submit ' +
  'that item again with user_asked_recheck set to true.';

/** What the verdict writes need from the assignment service that owns the task graph. */
export interface AssignmentVerdictHost {
  readonly options: AssignmentOptions;
  /** Every verdict write stays serialized by the service that owns the task graph. */
  serialize<T>(run: () => Promise<T>): Promise<T>;
  require(id: string): Promise<SessionRecord>;
  requireSummaryAssignment(task: SessionRecord, caller: SessionRecord): Promise<SessionAssignment>;
  mark(id: string): void;
  /** A verdict was stored: wake this task's assigner in a Turn of its own. */
  verdictRecorded(id: string, verdict: AssignmentVerdict): void;
}

/** Every verdict write, and the conclusion a gated task closes through. */
export class AssignmentVerdictWiring {
  constructor(private readonly host: AssignmentVerdictHost) {}

  /** What the verdict writes need from this service; every write stays serialized here. */
  private verdictStore(): VerdictGateStore {
    return {
      tasks: this.host.options.tasks,
      nowMs: () => this.host.options.nowMs(),
      mark: (id) => this.host.mark(id),
      onRecorded: (id, verdict) => this.host.verdictRecorded(id, verdict),
    };
  }

  /** Whether config.yaml turns the async review gate on for this runtime. */
  verdictGateOn(): boolean {
    return this.host.options.verdictGate?.() === true;
  }

  /**
   * Links a review task to the task it checks, so that task's conclusion becomes gated on
   * the review's verdict. Any verdict an earlier review left is dropped.
   */
  async startVerdictReview(input: {
    readonly callerSessionId: string;
    readonly sessionId: string;
    readonly reviewTaskId: string;
    readonly reportKey: string;
  }): Promise<boolean> {
    return this.host.serialize(async () => {
      // Only the task's own assigner, or its current root, may gate its conclusion.
      const caller = await this.host.require(input.callerSessionId);
      await this.checkVerdictReview(caller, input);
      return startVerdictReview(this.verdictStore(), input);
    });
  }

  /**
   * Stores a review verdict and wakes the assigner once per verdict.
   *
   * Idempotency is enforced by the store, not by the caller: the same verdict (same review
   * task and revision) delivered twice applies once, and the wake is claimed through a
   * dedupe key so a redelivery never produces a second turn. Nothing here has to be told
   * not to resend.
   */
  async recordVerdict(input: {
    readonly callerSessionId: string;
    readonly sessionId: string;
    readonly verdict: AssignmentVerdict;
  }): Promise<{ readonly applied: boolean; readonly claimed: boolean }> {
    return this.host.serialize(async () => {
      await this.requireVerdictWriter(input.callerSessionId, input.sessionId);
      const result = await recordVerdict(this.verdictStore(), input);
      if (!result.applied) this.logDroppedVerdict(input.sessionId, input.verdict);
      return result;
    });
  }

  /**
   * A review task's round ended: its final reply becomes the verdict of the task it checks.
   *
   * The revision is this review task's own, monotonic from 1, so a second round of the same
   * review supersedes the first and its claim, while a redelivery of the same round stores
   * nothing. Unreadable reviewer output is recorded as an inconclusive partial rather than
   * dropped, because a review that said nothing is still news the coordinator has to read.
   */
  async recordReviewerVerdict(input: {
    readonly reviewTaskId: string;
    readonly text: string;
    readonly at: number;
  }): Promise<{ readonly applied: boolean; readonly claimed: boolean }> {
    return this.host.serialize(async () => {
      const caller = await this.host.require(input.reviewTaskId);
      const reviewOf = (await this.host.options.tasks.get(caller.sessionId))?.reviewOf;
      if (!reviewOf)
        throw coded(
          'Only a task dispatched as a review records a verdict',
          'ASSIGNMENT_VERDICT_NOT_REVIEWER',
        );
      await this.requireVerdictWriter(caller.sessionId, reviewOf.sessionId);
      const checkedTask = await this.host.options.tasks.get(reviewOf.sessionId);
      const stored = checkedTask?.verdict;
      const revision = stored?.reviewTaskId === caller.sessionId ? stored.revision + 1 : 1;
      const parsed = parseVerdict({
        reviewTaskId: caller.sessionId,
        revision,
        source: 'runtime',
        at: input.at,
        text: input.text,
      });
      const byokTarget = await isByokCoordinatorTarget(
        this.host.options.writeReview,
        checkedTask,
        this.host.options.agents.currentRoot,
      );
      const verdict =
        parsed.summary && byokTarget
          ? {
              ...parsed,
              summary: await writableSummary(
                this.host.options.writeReview?.summary,
                parsed.summary,
              ),
            }
          : parsed;
      const result = await recordVerdict(this.verdictStore(), {
        sessionId: reviewOf.sessionId,
        verdict,
      });
      if (!result.applied) this.logDroppedVerdict(reviewOf.sessionId, verdict);
      return result;
    });
  }

  /**
   * A dispatched review will not report: release the gate of the task it checks, with the
   * reason the user reads. Only the review actually linked to the task may be abandoned, so a
   * stale sweep can never release a gate a newer review installed.
   */
  async abandonVerdictReview(input: {
    readonly sessionId: string;
    readonly reviewTaskId: string;
    readonly reason: string;
    readonly at: number;
    /** The user stopped this review: stored so the conclusion path refuses Bunny's own close. */
    readonly stopped?: boolean;
  }): Promise<boolean> {
    return this.host.serialize(async () => {
      const assignment = await this.host.options.tasks.get(input.sessionId);
      const reviewTask = assignment?.reviewTask;
      if (!reviewTask || reviewTask.sessionId !== input.reviewTaskId) return false;
      const abandoned = await this.host.options.tasks.abandonVerdictReview(input.sessionId, {
        reportKey: reviewTask.reportKey,
        reason: input.reason,
        at: input.at,
        ...(input.stopped === true ? { stopped: true as const } : {}),
      });
      if (!abandoned) return false;
      this.host.mark(input.sessionId);
      this.host.options.logger.warn(
        { sessionId: input.sessionId, reviewTaskId: input.reviewTaskId },
        'A dispatched review will not report; the task waits for the user with the reason',
      );
      return true;
    });
  }

  /** Only the review task linked to `sessionId` may write that task's verdict. */
  private async requireVerdictWriter(callerSessionId: string, sessionId: string): Promise<void> {
    const caller = await this.host.require(callerSessionId);
    const checked = await this.host.require(sessionId);
    const callerTask = await this.host.options.tasks.get(caller.sessionId);
    const checkedTask = await this.host.options.tasks.get(checked.sessionId);
    if (
      callerTask?.reviewOf?.sessionId !== checked.sessionId ||
      checkedTask?.reviewTask?.sessionId !== caller.sessionId
    )
      throw coded(
        'Only the review task linked to a task can record its verdict',
        'ASSIGNMENT_VERDICT_NOT_REVIEWER',
      );
  }

  /** A verdict the store refused is never silent: the coordinator has to be able to see it. */
  private logDroppedVerdict(sessionId: string, verdict: AssignmentVerdict): void {
    this.host.options.logger.warn(
      { sessionId, reviewTaskId: verdict.reviewTaskId, revision: verdict.revision },
      'A review verdict was not stored: the task is closed, or that revision is already stored',
    );
  }

  /**
   * Why this task's conclusion is still held, or undefined when it may be written.
   *
   * The one place the switch is read for the gate: with `bunny.verdictGate` off the gate stops
   * being a gate, so nothing it holds can be left waiting on a verdict that will never land and
   * a release that will never run. `verdictGateBlock` stays a pure reading of the task, which is
   * what its other readers want.
   */
  conclusionBlock(assignment: SessionAssignment): string | undefined {
    return this.verdictGateOn() ? verdictGateBlock(assignment) : undefined;
  }

  /**
   * A coordinator turn takes the stored verdict into itself: only the assigner or its current
   * root may, and only a task the gate is holding with a verdict already stored has one.
   *
   * Explicit rather than a side effect of the wake or of concluding. The mechanism exists to
   * make "Bunny read the verdict" provable, and an implicit claim would record it without
   * anyone having read anything. A task whose gate was released keeps its verdict as evidence
   * but has no gate left for a claim to open, so claiming it would write a fact nothing reads;
   * that is refused rather than silently accepted.
   *
   * Returns the verdict itself, so the caller reads it from the same call that records who read
   * it — a claim that hands back nothing would prove nothing.
   */
  async claimVerdict(input: {
    readonly callerSessionId: string;
    readonly sessionId: string;
  }): Promise<VerdictClaim> {
    return this.host.serialize(async () => {
      const caller = await this.host.require(input.callerSessionId);
      const task = await this.host.require(input.sessionId);
      await this.host.requireSummaryAssignment(task, caller);
      const assignment = await this.host.options.tasks.get(input.sessionId);
      if (!assignment || assignment.completion || !assignment.reviewTask || !assignment.verdict)
        throw coded(
          'Only a task whose conclusion is gated on a stored review verdict has a verdict to read',
          'ASSIGNMENT_VERDICT_NOT_CLAIMABLE',
        );
      const verdict = assignment.verdict;
      const claimed = await claimStoredVerdict(this.verdictStore(), {
        sessionId: input.sessionId,
        by: caller.sessionId,
      });
      // Read back rather than assume: a claim this call did not write (this coordinator already
      // held this revision) keeps whatever was stored, and the caller has to be told who and when.
      const stored = (await this.host.options.tasks.get(input.sessionId))?.verdictClaim;
      return {
        claimed,
        by: stored?.by ?? caller.sessionId,
        at: stored?.at ?? this.host.options.nowMs(),
        revision: stored?.revision ?? verdict.revision,
        verdict,
      };
    });
  }

  private awaitsExternalReport(assignment: SessionAssignment) {
    return (
      assignment.external &&
      assignment.reportBack &&
      !isRemoteAssignment(assignment) &&
      !assignment.completion &&
      !assignment.review &&
      (!assignment.reviewTask || assignment.reviewTask.reportKey !== assignment.lastReportedKey) &&
      !assignment.reviewError &&
      this.host.options.reviewChecks?.()
    );
  }

  /**
   * Why this task's conclusion is held because the user stopped its review, or undefined when it
   * is not held. The one place that rule is decided: the check that refuses a whole batch before
   * it writes anything, and the write itself, both read it from here.
   *
   * A review the user stopped is theirs to restart: Bunny neither re-checks it nor concludes the
   * task from its own reading, exactly as the prompt tells it. Saying so beats returning nothing,
   * which would read as a conclusion that landed.
   *
   * The user asking for it is the one thing that changes that, and it arrives as an explicit
   * statement on the conclusion rather than as anything inferred here: the difference between
   * "the user asked" and "Bunny decided to" is not something the task graph can tell, and a
   * stopped review is exactly the case where guessing it wrong closes a task the user deliberately
   * stopped checking. The closure still records `reReviewed`, so a conclusion that went through
   * this door reads as Bunny's own re-check.
   */
  stoppedReviewBlock(
    assignment: SessionAssignment | undefined,
    userAskedRecheck: boolean,
  ): string | undefined {
    // 普通队列允许提前写结论。外部验收结果要到本轮回报交付时才能确定。
    if (assignment && this.awaitsExternalReport(assignment))
      return 'Wait for the external delivery checks in the task report before concluding. Do not resend.';
    if (userAskedRecheck) return undefined;
    if (assignment?.reviewError?.deliveryUnverified)
      return 'This external delivery is unverified. Report the gaps and wait for the user. Only after the user asks you to re-check and conclude, set user_asked_recheck=true. Do not resend or rework.';
    return assignment?.reviewError?.stopped ? STOPPED_REVIEW_NOTE : undefined;
  }

  /** Whether this conclusion is refused for a stopped review; logs the door the user's request opened. */
  private stoppedReviewHolds(
    result: AssignmentConclusion,
    assignment: SessionAssignment | undefined,
  ): boolean {
    const asked = result.userAskedRecheck === true;
    const block = this.stoppedReviewBlock(assignment, asked);
    if (block && !assignment?.reviewError?.stopped)
      throw conclusionNotRecorded([result.sessionId], block);
    if (block) return true;
    if (assignment?.reviewError?.stopped !== true) return false;
    this.host.options.logger.warn(
      { sessionId: result.sessionId },
      'Concluding a task whose review the user stopped, on the user\u2019s own request',
    );
    return false;
  }

  private async isRoundStillLatest(
    sessionId: string,
    turnId: string,
    reportKey: string,
  ): Promise<boolean> {
    const [latest, last] = await Promise.all([
      this.host.options.facts.latestTurn?.(sessionId),
      this.host.options.facts.lastTurn(sessionId),
    ]);
    if (latest && latest.turnId !== turnId) return false;
    if (last && `${sessionId}:${last.turnId}:${last.state}` !== reportKey) return false;
    return true;
  }

  private async queuedReviewReports(
    assignment: SessionAssignment,
    sessionId: string,
    reportKey: string,
  ): Promise<readonly { readonly seq: number }[]> {
    try {
      const open =
        this.host.options.inbox?.open({ type: 'turn_ended', taskSessionId: sessionId }) ?? [];
      const matching = open.flatMap((event) => {
        const parsed = readReportPayload(event.payload);
        if (!parsed || !parsed.checked || parsed.state !== 'completed') return [];
        if (isBlockingWrapUpReport(parsed)) return [];
        if (parsed.key !== reportKey || !sameAssignment(assignment, parsed)) return [];
        return [{ seq: event.seq, turnId: parsed.turnId }];
      });
      const first = matching[0];
      if (!first) return [];
      const current = await this.isRoundStillLatest(sessionId, first.turnId, reportKey);
      return current ? matching : [];
    } catch {
      return [];
    }
  }

  private async resolveReviewedClosureMode(
    assignment: SessionAssignment,
    callerSessionId: string,
    sessionId: string,
    reportKey: string,
  ): Promise<
    | {
        readonly reReviewed: boolean;
        readonly queuedReports: readonly { readonly seq: number }[];
      }
    | undefined
  > {
    // A review that gave up left no link to close through, on either path: the report path
    // dropped `review` when it wrote `reviewError`, and the verdict path never writes one at
    // all. Bunny re-checking the delivered work itself is the review that was owed — the
    // dispatched one never ran — so it may conclude here, and the closure says the conclusion
    // is its own reading rather than the review task's.
    //
    // `reviewError` alone decides that, not `verdictGateReleased`. The two are written together,
    // but only `reviewError` is the reason the panel shows a task waiting for the user, and only it is
    // dropped when a later report arrives. A released gate that outlived its reason would
    // otherwise close a task the panel says is fine as Bunny's own re-check, with nothing on the
    // card telling the user a review had given up at all. With no reason left, this task reads
    // like any other nobody put under review.
    const reReview = assignment.reviewError !== undefined;
    const underReview =
      assignment.review !== undefined && underReviewBy(assignment, callerSessionId, reportKey);
    if (this.verdictGateOn() && assignment.reviewTask !== undefined) {
      return {
        reReviewed: false,
        queuedReports: await this.queuedReviewReports(assignment, sessionId, reportKey),
      };
    }
    if (underReview) return { reReviewed: false, queuedReports: [] };
    if (reReview) return { reReviewed: true, queuedReports: [] };
    const queuedReports = await this.queuedReviewReports(assignment, sessionId, reportKey);
    return queuedReports.length > 0 ? { reReviewed: false, queuedReports } : undefined;
  }

  private bypassQueuedReports(queuedReports: readonly { readonly seq: number }[]): void {
    for (const event of queuedReports) {
      try {
        this.host.options.inbox?.bypass?.(event.seq);
      } catch {
        // Delivery backstop skips completed tasks even if inbox bypass fails.
      }
    }
  }

  private preCloseHold(
    result: AssignmentConclusion,
    assignment: SessionAssignment,
  ): ConclusionOutcome | undefined {
    if (result.assignedAt !== undefined && assignment.assignedAt !== result.assignedAt) {
      return 'not-written';
    }
    const blocked = this.conclusionBlock(assignment);
    if (blocked) throw coded(blocked, 'ASSIGNMENT_VERDICT_REQUIRED');
    if (
      assignment.reviewError?.deliveryUnverified &&
      assignment.reviewError.reportKey !== result.reportKey
    )
      return 'write-failed';
    if (this.stoppedReviewHolds(result, assignment)) return 'review-stopped';
    return undefined;
  }

  /**
   * Closes a task through the report Bunny is reviewing now, through a completed report still
   * queued in BunnyInbox awaiting turn delivery, or through Bunny's own re-check of one whose
   * dispatched review gave up, keeping its conclusion and delivered files.
   *
   * Says what it did rather than returning nothing: a task nobody put under review has nothing
   * this can close, and the caller has to tell that apart both from a closure that landed and
   * from a write that lost a race.
   */
  private closeReviewed(
    result: AssignmentConclusion,
    callerSessionId: string,
  ): Promise<ReviewedClosure> {
    return this.host.serialize(async () => {
      const { sessionId, reportKey } = result;
      const current = await this.host.options.tasks.get(sessionId);
      if (current?.completion) return { outcome: 'already-closed' };
      const caller = await this.host.require(callerSessionId);
      const task = await this.host.require(sessionId);
      const assignment = await this.host.requireSummaryAssignment(task, caller);
      const holdOutcome = this.preCloseHold(result, assignment);
      if (holdOutcome) return { outcome: holdOutcome };
      const mode = await this.resolveReviewedClosureMode(
        assignment,
        callerSessionId,
        sessionId,
        reportKey,
      );
      // A task nobody put under review has no conclusion of this kind to write.
      if (!mode) return { outcome: 'not-written' };
      const closed = await this.host.options.tasks.finishReview(sessionId, {
        completion: {
          state: 'completed',
          by: 'assigner',
          at: this.host.options.nowMs(),
          reason: 'review_passed',
          ...(mode.reReviewed ? { reReviewed: true as const } : {}),
          summary: result.summary,
          ...(await deliveredArtifacts(
            this.host.options.assets,
            sessionId,
            result.deliverables,
            result,
          )),
        },
        clearReportedKey: false,
        result: 'passed',
      });
      if (!closed?.completion) return { outcome: 'write-failed' };
      this.bypassQueuedReports(mode.queuedReports);
      this.host.mark(sessionId);
      return { outcome: 'written' };
    });
  }

  /**
   * Writes every conclusion of a validated batch.
   *
   * Every conclusion now has somewhere to land, so the only failure left is losing a race with
   * something that closed the task in between: a conclusion that wrote nothing used to read as
   * success while the task stayed open for good, and it is an error naming the tasks again.
   *
   * A task that is already closed, and one no review was ever dispatched for, are left exactly
   * as they were: repeating a conclusion is not a failure, and a task nobody put under review
   * has no conclusion of this kind to write.
   */
  async recordConclusions(
    results: readonly AssignmentConclusion[],
    gated: ReadonlySet<string>,
    callerSessionId: string,
  ): Promise<void> {
    const failed: string[] = [];
    const stopped: string[] = [];
    for (const result of results) {
      if (gated.has(result.sessionId)) {
        if (!(await this.closeGated(result))) failed.push(result.sessionId);
        else await this.host.options.quotaAutoResume?.forgetSession?.(result.sessionId);
        continue;
      }
      const { outcome } = await this.closeReviewed(result, callerSessionId);
      if (outcome === 'written') {
        await this.host.options.quotaAutoResume?.forgetSession?.(result.sessionId);
      }
      if (outcome === 'write-failed') failed.push(result.sessionId);
      if (outcome === 'review-stopped') stopped.push(result.sessionId);
    }
    // A race-only fallback: the check before the batch writes already refused a stopped review,
    // so reaching here means the task changed in between. Named apart from a write that lost a
    // race, because re-submitting this one the same way only repeats the refusal — the way out is
    // the user's request on the item, not another try.
    if (stopped.length) throw conclusionNotRecorded(stopped, STOPPED_REVIEW_NOTE);
    if (failed.length) throw conclusionNotRecorded(failed);
  }

  /**
   * A verdict-gated task concludes through the gate, not through a report Bunny happened to
   * be reviewing.
   *
   * The verdict path never writes assignment.review, and the wake that brought Bunny here is
   * a Turn of its own whose last round is not the report under review, so neither half of
   * underReviewBy can hold. Returning whether the closure was really written keeps a
   * conclusion that changed nothing from reading as success.
   */
  private closeGated(result: AssignmentConclusion): Promise<boolean> {
    return this.host.serialize(async () => {
      const { sessionId } = result;
      const assignment = await this.host.options.tasks.get(sessionId);
      if (!assignment || assignment.completion) return false;
      if (this.preCloseHold(result, assignment)) return false;
      if (assignment.external && assignment.reviewTask?.reportKey !== result.reportKey)
        return false;
      const closed = await this.host.options.tasks.finishReview(sessionId, {
        completion: {
          state: 'completed',
          by: 'assigner',
          at: this.host.options.nowMs(),
          reason: 'review_passed',
          summary: result.summary,
          ...(await deliveredArtifacts(
            this.host.options.assets,
            sessionId,
            result.deliverables,
            result,
          )),
        },
        clearReportedKey: false,
        result: 'passed',
      });
      if (!closed?.completion) return false;
      this.host.mark(sessionId);
      return true;
    });
  }

  /**
   * Everything about this review that can refuse the dispatch, and nothing that writes.
   *
   * The checked task has to exist, the caller has to be allowed to conclude it, and it has to
   * have a finished round to review. The report under review is the one the dispatch named,
   * else the report the checked task last delivered, else the key of its last finished round.
   * A checked task with no finished round has nothing to review: saying so is better than
   * dispatching a review whose gate nothing would ever open.
   *
   * Kept apart from {@link linkVerdictReview} so the create can run it with the other checks
   * that can refuse it, before anything is written. A dispatch that names `takes_over` stops
   * the task it takes over and closes its queue; refusing after that would leave the user with
   * a failed dispatch and a task that is no longer running, with nothing to show for it.
   */
  async checkVerdictReview(caller: SessionRecord, reviewOf: AssignmentReviewOf): Promise<string> {
    const task = await this.host.require(reviewOf.sessionId);
    const assignment = await this.host.requireSummaryAssignment(task, caller);
    // 独立复核会接管结案，不能让它抢在外部验收前或代替用户决定。
    if (assignment.external) {
      const block = this.stoppedReviewBlock(assignment, false);
      if (block) throw conclusionNotRecorded([task.sessionId], block);
    }
    const reportKey = await this.reviewReportKey(reviewOf);
    if (!reportKey)
      throw coded('That task has no finished round to review yet', 'ASSIGNMENT_REVIEW_NO_REPORT');
    return reportKey;
  }

  /**
   * Links a freshly dispatched review task to the task it checks, so that task's conclusion
   * becomes gated on the review's verdict. Any verdict an earlier review left is dropped.
   *
   * Only the write: every check that can refuse the dispatch ran in
   * {@link checkVerdictReview}, before the create touched the disk.
   *
   * Called from inside the create's own serialization, so it writes through the gate directly
   * rather than through the serialized public entry point.
   */
  async linkVerdictReview(
    reviewOf: AssignmentReviewOf,
    reviewTaskId: string,
    reportKey: string,
  ): Promise<void> {
    await startVerdictReview(this.verdictStore(), {
      sessionId: reviewOf.sessionId,
      reviewTaskId,
      reportKey,
    });
  }

  /** The report this review checks: the one it names, the one last delivered, or the last round. */
  private async reviewReportKey(reviewOf: AssignmentReviewOf): Promise<string | undefined> {
    if (reviewOf.reportKey) return reviewOf.reportKey;
    const assignment = await this.host.options.tasks.get(reviewOf.sessionId);
    if (assignment?.lastReportedKey) return assignment.lastReportedKey;
    const turn = await this.host.options.facts.lastTurn(reviewOf.sessionId);
    return turn ? `${reviewOf.sessionId}:${turn.turnId}:${turn.state}` : undefined;
  }
}

/** What the report service's side of the verdict path needs from it. */
export interface ReportVerdictHost {
  readonly options: AssignmentOptions;
  /**
   * How long a dispatched review may hold a task's conclusion before the gate is released and
   * the user is told why: the report path's own give-up horizon (MAX_BACKSTOP_RETRIES backstop
   * ticks), so moving a task onto the verdict path does not lengthen how long its user can be
   * left waiting with nothing to do about it.
   */
  readonly reviewTimeoutMs: number;
  /** Whether the round's input was typed by the user in the task itself. */
  userTurn(signal: { readonly sessionId: string; readonly turnId: string }): Promise<boolean>;
  /** Runs `run` on the report service's serial chain. */
  track(run: () => Promise<unknown>): void;
  /** Runs `run` beside that chain: a write review, whose result `run` hands back to it. */
  offChainInOrder<T>(
    task: string,
    review: () => Promise<T | undefined>,
    apply: (reviewed: T) => void,
  ): void;
}

/** Turning a review round into a verdict, and releasing a gate whose review will never report. */
export class ReportVerdictWiring {
  /** The assignment service owns every verdict write; bound once it exists. */
  private port?: ReviewVerdictPort;

  constructor(private readonly host: ReportVerdictHost) {}

  /**
   * The assignment service is built after the report service, so the verdict writes it owns are
   * bound here rather than passed to the constructor. Until then no review round is turned into
   * a verdict, which is also what a runtime with the gate off does.
   */
  bind(port: ReviewVerdictPort): void {
    this.port = port;
  }

  private gateOn(): boolean {
    return this.switchOn() && this.port !== undefined;
  }

  /** Whether config.yaml turns the async review gate on, whatever else is wired up. */
  private switchOn(): boolean {
    return this.host.options.verdictGate?.() === true;
  }

  /**
   * A review task's round ended: its output becomes the verdict of the task it checks, or,
   * when the round failed or was stopped, the gate of that task is released so nobody is
   * left waiting behind a gate nothing will open.
   *
   * A round the user started in the review task is neither: someone talking to a review is
   * not the review reporting, and reading their words as a verdict would put a conclusion
   * in the user's mouth.
   *
   * The verdict path is a bypass beside the report path, never a stage of it: a verdict write
   * that throws must not take this round's report, the batch reshuffle or the verdict retries
   * down with it. Those all have their own recovery, and losing them to a failure on this side
   * is worse than a verdict that is stored one backstop tick later.
   */
  async reviewVerdict(event: TerminalEvent): Promise<void> {
    if (!this.gateOn()) return;
    await this.guard('reading a finished review round', () => this.readReviewVerdict(event));
  }

  private async readReviewVerdict(event: TerminalEvent): Promise<void> {
    const { sessionId, turnId } = event.payload;
    if (!turnId) return;
    const assignment = await this.host.options.tasks.get(sessionId);
    const reviewOf = assignment?.reviewOf;
    if (!reviewOf || assignment?.completion?.state === 'cancelled') return;
    if (await this.host.userTurn({ sessionId, turnId })) return;
    if (event.type !== 'session.finish') {
      await this.releaseVerdictGate(reviewOf.sessionId, sessionId, event.type);
      return;
    }
    // The reply is reviewed beside the serial chain, so a slow review holds no other report;
    // results for the same review task hand over in round-end order so an earlier round's slow
    // review cannot overwrite a later round's verdict.
    this.host.offChainInOrder(
      `verdict:${sessionId}`,
      async () => {
        const reply = (await readRoundReply(this.host.options, sessionId, turnId)) ?? '';
        if (
          await isByokCoordinatorTarget(
            this.host.options.writeReview,
            assignment,
            this.host.options.agents.currentRoot,
          )
        ) {
          return { text: reply };
        }
        // A refused reply becomes a notice that parses as no verdict, so the gate still settles.
        return reviewedReply(this.host.options.writeReview?.verdict, reply, sessionId);
      },
      (text) => {
        this.host.track(() =>
          this.guard('recording a review verdict', () =>
            this.recordVerdict(sessionId, reviewOf.sessionId, turnId, text),
          ),
        );
      },
    );
  }

  /** Records a reviewed verdict, unless the review task moved on while its reply was reviewed. */
  private async recordVerdict(
    sessionId: string,
    checked: string,
    turnId: string,
    { text }: { text: string },
  ): Promise<void> {
    if (!this.gateOn()) return;
    const assignment = await this.host.options.tasks.get(sessionId);
    if (assignment?.reviewOf?.sessionId !== checked || assignment.completion?.state === 'cancelled')
      return;
    const latest = await this.host.options.facts.latestTurn?.(sessionId);
    if (latest && latest.turnId !== turnId) return;
    await this.port?.record({ reviewTaskId: sessionId, text, at: this.host.options.nowMs() });
  }

  /**
   * Every dispatched review that will not hold a task's conclusion any longer has its gate
   * released, with the reason the user reads.
   *
   * A review that will not report — its task failed, was stopped or closed, its Session is
   * gone, or it ran past the deadline without reporting — releases the gate so no task waits
   * for good. A review that did report keeps its gate until a coordinator turn has read the
   * verdict, bounded by its own horizon below.
   *
   * One task whose cause or release throws must not stop the sweep for the others: the next
   * tick would try them again anyway, and a task that could be released now is better
   * released now.
   */
  async sweep(): Promise<void> {
    // Nothing to release through without the assignment service's writes.
    if (!this.port) return;
    const switchedOff = !this.switchOn();
    const now = this.host.options.nowMs();
    for (const { sessionId, assignment } of await this.host.options.tasks.list({
      archived: false,
    })) {
      const reviewTask = assignment.reviewTask;
      if (!reviewTask || assignment.completion) continue;
      // With the switch off, a gate that is still linked is a gate nothing will ever open: both
      // ways out — a verdict landing and the deadline — are switched off with it, while the
      // readers of `reviewTask` do not consult the switch. Leaving it in place would hold the
      // task shut for good. So the link is released here, with a reason the user reads; the
      // verdict stays as evidence and nothing is ever concluded by it.
      const cause = switchedOff
        ? ('switched-off' as const)
        : await this.guard('reading why a review gave up', () =>
            this.reviewGaveUpCause(assignment, reviewTask, now),
          );
      if (!cause) continue;
      await this.guard('releasing a verdict gate', () =>
        this.releaseVerdictGate(sessionId, reviewTask.sessionId, cause),
      );
    }
  }

  /** Why this review will not hold the task's conclusion any longer, or undefined while it might. */
  private async reviewGaveUpCause(
    assignment: SessionAssignment,
    reviewTask: AssignmentReviewTask,
    now: number,
  ): Promise<VerdictGiveUp | undefined> {
    // A review that already stored a verdict has reported. Whatever became of its own task —
    // it reported back and was closed, it was archived, its Session is gone — the gate must
    // not be torn down for a review that never reported: doing so turns a task whose review
    // succeeded into `review_failed` and quietly takes the verdict path's own conclusion with
    // it. The only thing still missing is a coordinator turn that read the verdict, so that is
    // the only thing that can run out of time, and it is measured from the verdict itself: a
    // review that took 25 of its 30 minutes to report gets the full horizon to be read, not
    // the minutes it left over.
    const verdict = assignment.verdict;
    if (verdict) {
      // What this horizon waits for is a coordinator turn that read the verdict, and a claim of
      // this very revision is exactly that. Once it exists the wait is over, whatever the clock
      // says: Bunny reading a verdict and then waiting for the user to decide is a normal state,
      // not a verdict nobody read. Counting time alone called that state 'unread', released the
      // gate, turned a passing review into `review_failed` and deleted the claim that disproved
      // it — so the clock only runs while the verdict really is unread.
      //
      // Revision-bound, like every other reader of a claim (verdictGateBlock, verdictStatus): a
      // claim of an older verdict says nothing about this one. A newer verdict drops the claim
      // outright, so this holds even if one ever outlives its revision.
      const claim = assignment.verdictClaim;
      if (claim && claim.revision === verdict.revision) return undefined;
      return now - verdict.at >= this.host.reviewTimeoutMs ? 'unread' : undefined;
    }
    const lost = await this.reviewWillNotReport(reviewTask.sessionId);
    if (lost) return lost;
    // Nothing has gone wrong; only the deadline from the link can end this wait.
    return now - reviewTask.at >= this.host.reviewTimeoutMs ? 'timeout' : undefined;
  }

  /** Why this review will not report at all, or undefined while it still might. */
  private async reviewWillNotReport(reviewTaskId: string): Promise<VerdictGiveUp | undefined> {
    const reviewAssignment = await this.host.options.tasks.get(reviewTaskId);
    const review = await resolveAssignmentTaskSession(
      this.host.options,
      reviewTaskId,
      reviewAssignment,
    );
    if (!review || review.archived) return 'missing';
    const completion = reviewAssignment?.completion;
    if (completion?.state === 'cancelled') return 'closed';
    const last = await this.host.options.facts.lastTurn(reviewTaskId);
    // The normal report can close the review task while its verdict is still being checked.
    if (completion && !last) return 'closed';
    if (!last || last.state === 'completed') return undefined;
    // A round the user started is not the review reporting. The event path already refuses to
    // read one as a verdict; reading one here as a give-up would let anyone unlock a gate by
    // typing in the review task and stopping the round. Both paths apply one rule to one round.
    if (await this.host.userTurn({ sessionId: reviewTaskId, turnId: last.turnId }))
      return undefined;
    return last.state === 'stopped' ? 'session.abort' : 'session.error';
  }

  /** The verdict path never fails the report path beside it; what broke is logged and nothing else. */
  private async guard<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (error) {
      this.host.options.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        `The verdict path failed while ${what}; the report path is untouched`,
      );
      return undefined;
    }
  }

  /** Releases one gate with a reason whose first line is written for the user. */
  private async releaseVerdictGate(
    sessionId: string,
    reviewTaskId: string,
    cause: VerdictGiveUp,
  ): Promise<void> {
    // A review the user stopped does not owe Bunny a re-check, so it neither offers one nor
    // lets a conclusion through on Bunny's own reading.
    const stopped = cause === 'session.abort';
    await this.port?.abandon({
      sessionId,
      reviewTaskId,
      reason: giveUpReason(this.gaveUpHeadline(cause), stopped),
      at: this.host.options.nowMs(),
      ...(stopped ? { stopped: true } : {}),
    });
  }

  private gaveUpHeadline(cause: VerdictGiveUp): string {
    switch (cause) {
      case 'session.error':
        return VERDICT_REVIEW_GAVE_UP.failed;
      case 'session.abort':
        return VERDICT_REVIEW_GAVE_UP.stopped;
      case 'timeout':
        return verdictReviewTimedOut(Math.round(this.host.reviewTimeoutMs / 60_000));
      case 'unread':
        return verdictUnreadTimedOut(Math.round(this.host.reviewTimeoutMs / 60_000));
      case 'switched-off':
        return VERDICT_REVIEW_GAVE_UP.switchedOff;
      case 'missing':
        return VERDICT_REVIEW_GAVE_UP.missing;
      case 'closed':
        return VERDICT_REVIEW_GAVE_UP.closed;
    }
  }
}
