import type {
  AssignmentClosure,
  AssignmentFinishReviewInput,
  AssignmentIdentity,
  AssignmentRestartRetries,
  AssignmentRecordReportInput,
  AssignmentReviewError,
  AssignmentReviewTask,
  SessionAssignment,
} from './contract.js';
import { isRemoteAssignment } from './contract.js';
import type { AssignmentVerdict } from './verdict.js';

/** The transition left the task untouched; nothing is written. */
export const SKIP = Symbol('skip');
type Skip = typeof SKIP;

/**
 * The next projection of one named write: a task, `undefined` to remove it, or
 * `SKIP` to leave storage untouched. Pure, so every storage applies the same
 * delegation rules.
 */
export type AssignmentTransition = (
  current: SessionAssignment | undefined,
) => SessionAssignment | undefined | Skip;

function canReopen(current: SessionAssignment, startedAt: number, turnId?: string) {
  const completion = current.completion;
  if (!completion) return Boolean(current.review || current.reviewError);
  if (completion.state !== 'completed') return false;
  if (!isRemoteAssignment(current)) return completion.at <= startedAt;
  // 老账本没有执行端边界，仍由拉取端在同一台执行机的事件和快照之间校验轮次。
  const previous = completion.executorTurn;
  return !previous || (startedAt > previous.at && (!turnId || turnId !== previous.id));
}

export const assignmentTransitions = {
  open:
    (sessionId: string, assignment: SessionAssignment): AssignmentTransition =>
    (current) => {
      if (current) throw new Error(`Session already has an assignment task: ${sessionId}`);
      return assignment;
    },
  reassign:
    (assignment: SessionAssignment): AssignmentTransition =>
    () =>
      assignment,
  restore:
    (applied: AssignmentIdentity, previous: SessionAssignment | undefined): AssignmentTransition =>
    (current) => {
      if (!current || !sameIdentity(current, applied)) return SKIP;
      return previous
        ? {
            ...withoutKeys(previous, ['completion']),
            ...(current.completion ? { completion: current.completion } : {}),
            ...(current.pendingStart ? { pendingStart: current.pendingStart } : {}),
          }
        : undefined;
    },
  close:
    (completion: AssignmentClosure): AssignmentTransition =>
    (current) => {
      if (!current) throw new Error('Session has no assignment');
      return {
        ...withoutKeys(current, ['pendingStart', 'reviewError', 'steeredReviewRetries']),
        completion,
      };
    },
  /**
   * A cancelled or taken-over task is over for good: no later turn reopens it.
   *
   * A reopened task is a new round whose work nobody has checked, so everything the last round's
   * review left goes with it. `reviewError` is the fact that decides whether a conclusion may
   * close a task as Bunny's own re-check (see closeReviewed); dropping it puts the reopened round
   * back on the normal path, where it is reviewed like any other. `verdictGateReleased` is
   * dropped with it only to keep the record tidy: nothing reads it to decide a conclusion, and a
   * release outliving the round it belonged to would only mislead the next reader.
   */
  reopen:
    (startedAt: number, turnId?: string): AssignmentTransition =>
    (current) => {
      if (!current || !canReopen(current, startedAt, turnId)) return SKIP;
      const reopened = withoutKeys(current, [
        'completion',
        'review',
        'reviewError',
        'steeredReviewRetries',
        'verdictGateReleased',
      ]);
      return current.dispatchState === 'close_pending'
        ? { ...reopened, dispatchState: 'dispatched' }
        : reopened;
    },
  clearPendingStart: (): AssignmentTransition => (current) =>
    current ? withoutKeys(current, ['pendingStart']) : SKIP,
  recordRestartRetry:
    (
      expected: AssignmentIdentity,
      input: {
        readonly restartRetries: AssignmentRestartRetries;
        readonly pendingStart?: SessionAssignment['pendingStart'];
      },
    ): AssignmentTransition =>
    (current) => {
      if (
        !current ||
        !sameIdentity(current, expected) ||
        current.completion ||
        current.pendingStart
      )
        return SKIP;
      return {
        ...current,
        restartRetries: input.restartRetries,
        ...(input.pendingStart ? { pendingStart: input.pendingStart } : {}),
      };
    },
  recordReport:
    (expected: AssignmentIdentity, input: AssignmentRecordReportInput): AssignmentTransition =>
    (current) => {
      if (!current || !sameIdentity(current, expected)) return SKIP;
      if (input.unverifiedDelivery && !current.completion) {
        return {
          ...withoutKeys(current, [
            'review',
            'reviewRetries',
            'steeredReviewRetries',
            'reviewTask',
            'verdict',
            'verdictClaim',
          ]),
          lastReportedKey: input.reportKey,
          reviewError: { ...input.unverifiedDelivery, deliveryUnverified: true },
        };
      }
      const keepSteered = current.steeredReviewRetries?.reportKey === input.reportKey;
      return {
        ...withoutKeys(current, [
          'reviewError',
          ...(keepSteered ? [] : (['steeredReviewRetries'] as const)),
        ]),
        lastReportedKey: input.reportKey,
        ...(input.review && !current.completion ? { review: input.review } : {}),
      };
    },
  resumeReview:
    (turnId: string): AssignmentTransition =>
    (current) =>
      current?.review ? { ...current, review: { ...current.review, turnId } } : SKIP,
  /**
   * A review task starts checking this one. A fresh review has concluded nothing, so any
   * verdict and claim an earlier review left are dropped: the close gate is shut again
   * until the new review reports. Re-linking the very same review changes nothing.
   *
   * Why the earlier review gave up (`reviewError`, including the user's `stopped` mark) goes
   * too, as it does in beginReview and reopen: it described a review that is over. Keeping it
   * refused the new review's own passing verdict as "the user stopped that review", and left the
   * card saying so while the new review ran.
   */
  startVerdictReview:
    (reviewTask: AssignmentReviewTask): AssignmentTransition =>
    (current) => {
      if (!current || current.completion || current.reviewError?.deliveryUnverified) return SKIP;
      if (
        current.reviewTask?.sessionId === reviewTask.sessionId &&
        current.reviewTask?.reportKey === reviewTask.reportKey
      )
        return SKIP;
      return {
        ...withoutKeys(current, ['verdict', 'verdictClaim', 'verdictGateReleased', 'reviewError']),
        reviewTask: { ...reviewTask },
      };
    },
  /**
   * A review reported a verdict. Redelivering the same verdict (same review task and
   * revision) and a revision older than the one stored are both no-ops, so a caller that
   * retries never double-applies. A newer verdict supersedes the old one and drops its
   * claim: the coordinator has to take the new verdict before the task can close.
   */
  recordVerdict:
    (verdict: AssignmentVerdict): AssignmentTransition =>
    (current) => {
      if (!current || current.completion) return SKIP;
      const stored = current.verdict;
      if (stored && stored.reviewTaskId === verdict.reviewTaskId) {
        if (stored.revision >= verdict.revision) return SKIP;
        return {
          ...withoutKeys(current, ['verdictClaim']),
          verdict,
        };
      }
      return { ...withoutKeys(current, ['verdictClaim']), verdict };
    },
  /**
   * A coordinator turn took the stored verdict. Claiming the same revision again as the
   * same coordinator changes nothing; a different coordinator takes it over.
   */
  claimVerdict:
    (claim: { readonly by: string; readonly at: number }): AssignmentTransition =>
    (current) => {
      const verdict = current?.verdict;
      if (!current || !verdict) return SKIP;
      const stored = current.verdictClaim;
      if (stored?.revision === verdict.revision && stored.by === claim.by) return SKIP;
      return {
        ...current,
        verdictClaim: { by: claim.by, at: claim.at, revision: verdict.revision },
      };
    },
  /**
   * A dispatched review will not report: its task failed, stopped, closed or ran past the
   * deadline. The gate is released so the task can be concluded or sent back, and the reason
   * is kept where the panel shows a task waiting for the user (reviewError).
   *
   * A verdict the review did manage to store is kept: it is the evidence of what the review
   * found, and dropping it would throw away the only trace of work the user paid for. Only
   * the link goes, so verdictGateBlock stops holding the task shut.
   *
   * A claim is kept with it. Releasing a gate is not a fact about who read what: the claim
   * records that a coordinator turn read a revision at a time, and that stays true once the
   * gate is gone. Dropping it destroyed the one fact that tells a released gate apart from a
   * verdict nobody ever read, which is what made a real "Bunny read this 65 seconds in" case
   * unprovable from the task itself. Keeping it cannot make a later round read as already
   * read: every reader of a claim is revision-bound, a new review drops it outright
   * ({@link assignmentTransitions.startVerdictReview}) and so does a newer verdict
   * ({@link assignmentTransitions.recordVerdict}).
   *
   * Which review's gate this was stays behind (verdictGateReleased). A gated task never
   * carries `assignment.review`, so once the link is gone nothing else would say a
   * conclusion for it belongs to the verdict path rather than to a report nobody is
   * reviewing — and a conclusion that writes nothing has to be able to say so.
   */
  abandonVerdictReview:
    (input: AssignmentReviewError): AssignmentTransition =>
    (current) => {
      if (!current || current.completion || !current.reviewTask) return SKIP;
      return {
        ...withoutKeys(current, ['reviewTask']),
        verdictGateReleased: { reviewTaskId: current.reviewTask.sessionId, at: input.at },
        reviewError: {
          reportKey: input.reportKey,
          reason: input.reason,
          at: input.at,
          ...(input.stopped ? { stopped: true as const } : {}),
        },
      };
    },
  finishReview:
    (input: AssignmentFinishReviewInput): AssignmentTransition =>
    (current) => {
      if (!current) return SKIP;
      const ordinary = nextOrdinaryRetries(current, input);
      const steered = nextSteeredRetries(current, input);
      const next = withoutKeys(current, [
        'review',
        'reviewRetries',
        'steeredReviewRetries',
        'reviewError',
        ...(input.clearReportedKey ? (['lastReportedKey'] as const) : []),
      ]);
      return {
        ...next,
        ...(ordinary ? { reviewRetries: ordinary } : {}),
        ...(steered ? { steeredReviewRetries: steered } : {}),
        ...(input.completion ? { completion: input.completion } : {}),
        ...(input.reviewError ? { reviewError: input.reviewError } : {}),
      };
    },
};

function nextOrdinaryRetries(
  current: SessionAssignment,
  input: AssignmentFinishReviewInput,
): SessionAssignment['reviewRetries'] {
  if (input.reviewRetries) return input.reviewRetries;
  const keepOnSteeredDeferral =
    Boolean(input.steeredReviewRetries) &&
    input.clearReportedKey &&
    !input.completion &&
    !input.reviewError;
  return keepOnSteeredDeferral &&
    current.reviewRetries?.reportKey === input.steeredReviewRetries?.reportKey
    ? current.reviewRetries
    : undefined;
}

function nextSteeredRetries(
  current: SessionAssignment,
  input: AssignmentFinishReviewInput,
): SessionAssignment['steeredReviewRetries'] {
  if (input.steeredReviewRetries) return input.steeredReviewRetries;
  const keepOnOrdinaryRetry =
    input.clearReportedKey && !input.completion && !input.reviewError && Boolean(current.review);
  return keepOnOrdinaryRetry &&
    current.steeredReviewRetries?.reportKey === current.review?.reportKey
    ? current.steeredReviewRetries
    : undefined;
}

function sameIdentity(current: SessionAssignment, expected: AssignmentIdentity): boolean {
  return (
    current.assignedAt === expected.assignedAt &&
    current.assignerSessionId === expected.assignerSessionId
  );
}

/** Facts a transition may drop; identity and routing fields always stay. */
type OptionalFact =
  | 'completion'
  | 'review'
  | 'pendingStart'
  | 'reviewRetries'
  | 'steeredReviewRetries'
  | 'reviewError'
  | 'lastReportedKey'
  | 'reviewTask'
  | 'verdict'
  | 'verdictClaim'
  | 'verdictGateReleased';

function withoutKeys(value: SessionAssignment, keys: readonly OptionalFact[]): SessionAssignment {
  const copy: { -readonly [P in keyof SessionAssignment]: SessionAssignment[P] } = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}
