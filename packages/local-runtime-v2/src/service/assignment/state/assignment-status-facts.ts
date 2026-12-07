import { isAssignedByBunny, type SessionAssignment } from '../../session-system/index.js';
import type { AssignmentStatus } from '../contracts.js';

/** An open task whose report `reportKey` the coordinator is reviewing right now. */
export function underReviewBy(
  assignment: SessionAssignment,
  coordinatorId: string,
  reportKey: string,
): boolean {
  return (
    !assignment.completion &&
    assignment.review?.sessionId === coordinatorId &&
    assignment.review.reportKey === reportKey
  );
}

/** A running round without progress shows why (R5.5); waiting rounds are never stalled. */
export function stalled(
  reason: string | undefined,
): Pick<AssignmentStatus, 'stalled' | 'stallReason'> | Record<string, never> {
  return reason === undefined ? {} : { stalled: true, stallReason: reason };
}

/** A finished round whose review gave up waits for the user, with the reason (R6.4). */
export function reviewFailed(
  state: AssignmentStatus['state'],
  assignment: SessionAssignment | undefined,
): Pick<AssignmentStatus, 'state' | 'errorMessage'> | Record<string, never> {
  const error = assignment?.reviewError;
  if (!error || state !== 'completed' || assignment.completion || assignment.review) return {};
  return { state: 'review_failed', errorMessage: error.reason };
}

/** A round that finished or failed, on a task still open and not queued to run again. */
export function endedOpenRound(
  state: AssignmentStatus['state'],
  assignment: SessionAssignment | undefined,
): assignment is SessionAssignment {
  return (
    (state === 'completed' || state === 'failed') &&
    assignment !== undefined &&
    !assignment.completion &&
    !assignment.pendingStart
  );
}

function inReviewPhase(status: AssignmentStatus): boolean {
  return Boolean(status.reviewing || status.verdictReviewing || status.awaitingConclusion);
}

/**
 * The `reviewing` flag a Bunny task carries on the wire. Both the list codec and
 * `assignment.updated` carry this optional boolean: presence means a review phase, true means
 * active review work; `reportPending` stays an independent fact. Undefined leaves the status
 * as it is.
 */
export function wireReviewing(status: AssignmentStatus): boolean | undefined {
  const { assignment, state } = status;
  if (!endedOpenRound(state, assignment) || !isAssignedByBunny(assignment)) return undefined;
  if (!inReviewPhase(status)) return undefined;
  if (status.verdictReviewing === true) return true;
  return status.reviewing === true && !status.awaitingConclusion && !status.reportPending;
}
