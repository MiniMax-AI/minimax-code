import type { SessionAssignment, SessionRecord } from '../../session-system/index.js';
import type { AssignmentOptions } from '../contracts.js';
import { MAX_REVIEW_RETRIES, steeredReviewErrorFor } from '../verdict/review-give-up.js';

interface SteeredReviewingTask {
  readonly session: SessionRecord;
  readonly assignment: SessionAssignment & { review: NonNullable<SessionAssignment['review']> };
}

/**
 * Tracks coordinator Turns that consumed mid-turn user steering, preserves per-`reportKey`
 * steering protection across held reviews and transient persistence failures until the deferral
 * state commits, and bounds consecutive steering-interrupted review deferrals per `reportKey`.
 */
export class SteeredReviewTracker {
  private readonly steeredTurns = new Set<string>();
  private readonly pendingSteeredReports = new Set<string>();
  private readonly steeredDeferrals = new Map<string, number>();

  constructor(private readonly maxEntries: number) {}

  noteUserSteering(turn: { readonly sessionId: string; readonly turnId: string }): void {
    const key = `${turn.sessionId}\0${turn.turnId}`;
    this.steeredTurns.delete(key);
    this.steeredTurns.add(key);
    if (this.steeredTurns.size > this.maxEntries) {
      const oldest = this.steeredTurns.values().next().value;
      if (oldest !== undefined) this.steeredTurns.delete(oldest);
    }
  }

  /**
   * Atomically transfers a steered coordinator Turn mark onto every matching open review's
   * `reportKey` before any async status check or repository write runs, so neither a held review
   * nor a failed `tasks.finishReview` write on an earlier sibling task can lose steering protection.
   */
  consumeTurn(
    coordinatorId: string,
    turnId: string | undefined,
    tasks: readonly SteeredReviewingTask[],
  ): boolean {
    if (turnId === undefined) return false;
    const steered = this.steeredTurns.delete(`${coordinatorId}\0${turnId}`);
    if (!steered) return false;
    for (const task of tasks) {
      if (task.assignment.review.turnId !== turnId) continue;
      this.rememberPendingReport(task.assignment.review.reportKey);
    }
    return true;
  }

  shouldHoldFinishedReview(input: {
    readonly userSteered: boolean;
    readonly askedWithPendingQuestion: boolean;
    readonly hasPendingBackground: boolean;
  }): boolean {
    if (!input.userSteered) {
      return input.askedWithPendingQuestion || input.hasPendingBackground;
    }
    // An async questionnaire asked after mid-turn user steering must not hold undecided reviews
    // open for an unrelated later user message or skip to auto-close (R22). Only running/pending
    // coordinator background work holds the review open.
    return input.hasPendingBackground;
  }

  hasPendingReport(reportKey: string): boolean {
    return this.pendingSteeredReports.has(reportKey);
  }

  isSteeredReview(review: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly reportKey: string;
  }): boolean {
    return (
      this.pendingSteeredReports.has(review.reportKey) ||
      this.steeredTurns.has(`${review.sessionId}\0${review.turnId}`)
    );
  }

  clearPendingReport(review: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly reportKey: string;
  }): void {
    this.pendingSteeredReports.delete(review.reportKey);
    this.steeredTurns.delete(`${review.sessionId}\0${review.turnId}`);
  }

  clearDeferrals(reportKey: string): void {
    this.steeredDeferrals.delete(reportKey);
    this.pendingSteeredReports.delete(reportKey);
  }

  onReviewSettled(
    review: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly reportKey: string;
    },
    effectiveSteered: boolean,
  ): void {
    if (effectiveSteered) {
      this.clearPendingReport(review);
    } else {
      this.clearDeferrals(review.reportKey);
    }
  }

  async settleTasks<TTask extends SteeredReviewingTask>(
    tasks: readonly TTask[],
    settleOne: (task: TTask) => Promise<void>,
  ): Promise<void> {
    let firstError: unknown;
    for (const task of tasks) {
      try {
        await settleOne(task);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  async deferSteeredReview(
    task: SteeredReviewingTask,
    deps: {
      readonly options: AssignmentOptions;
      readonly onDelivered?: (sessionId: string) => void;
      readonly redeliver: (
        sessionId: string,
        deliveredKey: string,
        retry: {
          readonly retryCount: number;
          readonly generation?: string;
          readonly cooldownMs: number | undefined;
        },
      ) => Promise<void>;
    },
  ): Promise<void> {
    const sessionId = task.session.sessionId;
    const review = task.assignment.review;
    const persistedSpent =
      task.assignment.steeredReviewRetries?.reportKey === review.reportKey
        ? task.assignment.steeredReviewRetries.count
        : 0;
    const spent = Math.max(persistedSpent, this.steeredDeferrals.get(review.reportKey) ?? 0);
    if (spent < MAX_REVIEW_RETRIES) {
      const nextCount = spent + 1;
      await deps.options.tasks.finishReview(sessionId, {
        steeredReviewRetries: { reportKey: review.reportKey, count: nextCount },
        clearReportedKey: true,
        result: 'failed',
      });
      this.clearPendingReport(review);
      this.steeredDeferrals.delete(review.reportKey);
      this.steeredDeferrals.set(review.reportKey, nextCount);
      if (this.steeredDeferrals.size > this.maxEntries) {
        const oldest = this.steeredDeferrals.keys().next().value;
        if (oldest !== undefined) this.steeredDeferrals.delete(oldest);
      }
      deps.onDelivered?.(sessionId);
      await deps.redeliver(sessionId, review.reportKey, {
        retryCount: nextCount,
        generation: `steered-${nextCount}`,
        cooldownMs: undefined,
      });
      return;
    }
    const reviewError = steeredReviewErrorFor(review, deps.options.nowMs());
    await deps.options.tasks.finishReview(sessionId, {
      reviewError,
      clearReportedKey: false,
      result: 'failed',
    });
    this.clearPendingReport(review);
    this.steeredDeferrals.delete(review.reportKey);
    deps.options.logger.warn(
      { sessionId, reportKey: review.reportKey },
      'Assignment review repeatedly interrupted by user steering; leaving task open for confirmation',
    );
    deps.onDelivered?.(sessionId);
  }

  private rememberPendingReport(reportKey: string): void {
    this.pendingSteeredReports.delete(reportKey);
    this.pendingSteeredReports.add(reportKey);
    if (this.pendingSteeredReports.size > this.maxEntries) {
      const oldest = this.pendingSteeredReports.values().next().value;
      if (oldest !== undefined) this.pendingSteeredReports.delete(oldest);
    }
  }
}
