import { refusalCooldownMs } from '@mavis/agent-core/pi-turn-runner';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import {
  REVIEW_FAILURE_CAUSE,
    resolveReviewGaveUpWayOut,
  resolveReviewStopped,
  resolveReviewStoppedWayOut,
  reviewGaveUp,
  reviewSteeredDeferralExhausted,
} from '../../coordinator-text/index.js';
import type { AssignmentReviewError, SessionAssignment } from '../../session-system/index.js';

/** How a review ended: a Turn's terminal event, or the one a held review recovers from its Turn. */
export interface ReviewEnd {
  readonly type: 'session.finish' | 'session.error' | 'session.abort';
  readonly payload: { readonly turnId?: string; readonly error?: string };
}

/** An assignment carrying the review link the report path installed. */
export type ReviewedAssignment = SessionAssignment & {
  review: NonNullable<SessionAssignment['review']>;
};

/**
 * A review that does not finish (its turn fails, or a restart interrupts it)
 * redelivers its report at most this many times. The count is persisted on the
 * assignment, so restarting the runtime does not reset it.
 */
export const MAX_REVIEW_RETRIES = 2;

export function steeredReviewErrorFor(
  review: ReviewedAssignment['review'],
  at: number,
): AssignmentReviewError {
  return {
    reportKey: review.reportKey,
    reason: giveUpReason(reviewSteeredDeferralExhausted(MAX_REVIEW_RETRIES), false),
    at,
  };
}

/** What one finished review attempt decided about the report it was checking. */
export interface ReviewRetry {
  readonly retry: boolean;
  readonly gaveUp?: true;
  readonly reviewRetries?: SessionAssignment['reviewRetries'];
}

/**
 * Only an unfinished review is retried, a bounded number of times per report.
 * The returned count is persisted with the assignment; a finished, stopped or
 * exhausted review clears it. An exhausted one gives up: the task then waits
 * for the user with the reason (R6.4).
 */
export function reviewRetry(assignment: ReviewedAssignment, unfinished: boolean): ReviewRetry {
  const key = assignment.review.reportKey;
  const spent = assignment.reviewRetries?.reportKey === key ? assignment.reviewRetries.count : 0;
  if (unfinished && spent < MAX_REVIEW_RETRIES)
    return { retry: true, reviewRetries: { reportKey: key, count: spent + 1 } };
  if (!unfinished) return { retry: false };
  return { retry: false, gaveUp: true };
}

/** A stopped review gives up at once; an unfinished one once its retries are spent. */
export function givenUpError(
  review: ReviewedAssignment['review'],
  event: ReviewEnd,
  exhausted: boolean,
  at: number,
): AssignmentReviewError | undefined {
  if (event.type === 'session.abort') return reviewErrorFor(review, { stopped: true }, at);
  if (!exhausted) return undefined;
  const error = event.type === 'session.error' ? event.payload.error : undefined;
  return reviewErrorFor(review, error ? { error } : {}, at);
}

/**
 * Why the review gave up, and what can still happen to the task. The reason leads and the way
 * out follows it on the same line, exactly as the verdict path's own give-up reasons are built.
 *
 * Same line, not a line of its own, because the task card and the panel row render only the
 * first line of `errorMessage`: a way out written on a later line is stored and never read by
 * the two surfaces the user actually looks at. The raw upstream error keeps its own line after
 * both, since it is diagnostic detail rather than something to act on.
 *
 * Only the reason used to be here, which left every reader — the user and Bunny alike —
 * knowing the review had failed and nothing about who could still close the task.
 */
export function reviewErrorFor(
  review: ReviewedAssignment['review'],
  failure: { readonly error?: string; readonly restart?: true; readonly stopped?: true },
  at: number,
): AssignmentReviewError {
  const detail = failure.error?.trim();
  const headline = failure.stopped
    ? resolveReviewStopped()
    : reviewGaveUp(reviewFailureCause(failure.restart === true, detail), MAX_REVIEW_RETRIES);
  // The `stopped` fact travels with the error so the conclusion path can hold the same line.
  const reason = giveUpReason(headline, failure.stopped === true);
  return {
    reportKey: review.reportKey,
    reason: detail ? `${reason}\n${detail}` : reason,
    at,
    ...(failure.stopped ? { stopped: true as const } : {}),
  };
}

/**
 * The first line of a give-up reason: why the review gave up, then who can still close the task.
 * Both give-up paths (the report path above and the verdict path's gate release) build it here,
 * so the way out the user reads never drifts from the `stopped` fact the conclusion path reads.
 * A review the user stopped does not owe Bunny a re-check, so it does not offer one.
 */
export function giveUpReason(headline: string, stopped: boolean): string {
  const sep = isBunnyEnglishLocale() ? '; ' : '；';
  return `${headline}${sep}${stopped ? resolveReviewStoppedWayOut() : resolveReviewGaveUpWayOut()}`;
}

/** What stopped a review, in the user's words. */
function reviewFailureCause(restart: boolean, detail: string | undefined): string {
  if (restart) return REVIEW_FAILURE_CAUSE.restart;
  if (detail && /timed?\s*out|timeout|超时/i.test(detail)) return REVIEW_FAILURE_CAUSE.timeout;
  return REVIEW_FAILURE_CAUSE.failed;
}

/** The refusal cool-down a failed review names, if any (dogfood fixes spec 5.4). */
export function reviewCooldownMs(event: ReviewEnd): number | undefined {
  return event.type === 'session.error' ? refusalCooldownMs(event.payload.error) : undefined;
}
