import type {
  AssignmentReviewOf,
  AssignmentReviewTask,
  AssignmentVerdictClaim,
  AssignmentVerdictGateRelease,
  SessionAssignment,
} from './contract.js';
import { readVerdict, type AssignmentVerdict } from './verdict.js';

/**
 * The verdict facts a task keeps in its `task.details_set` event rather than in a
 * column: the review task checking it, the verdict that review produced, who claimed
 * which revision, and what this task was itself dispatched to check.
 *
 * Both directions live here so the stored shape has one owner: the facts written for a
 * task and the facts read back from the log cannot drift apart.
 */
export interface AssignmentVerdictFacts {
  /** The review task checking this one, and the verdict facts it produced. */
  readonly reviewTask?: AssignmentReviewTask;
  readonly verdict?: AssignmentVerdict;
  readonly verdictClaim?: AssignmentVerdictClaim;
  /** The gate this task's conclusion was held by, once it was released. */
  readonly verdictGateReleased?: AssignmentVerdictGateRelease;
  /** What this task was asked to check; set once when it was dispatched as a review. */
  readonly reviewOf?: AssignmentReviewOf;
}

/** The verdict facts of `assignment` that `task.details_set` stores, in storage order. */
export function verdictFactsOf(assignment: SessionAssignment | undefined): AssignmentVerdictFacts {
  const reviewTask = assignment?.reviewTask;
  const verdict = assignment?.verdict;
  const verdictClaim = assignment?.verdictClaim;
  const verdictGateReleased = assignment?.verdictGateReleased;
  const reviewOf = assignment?.reviewOf;
  return {
    ...(reviewTask ? { reviewTask: { ...reviewTask } } : {}),
    ...(verdict ? { verdict } : {}),
    ...(verdictClaim ? { verdictClaim: { ...verdictClaim } } : {}),
    ...(verdictGateReleased ? { verdictGateReleased: { ...verdictGateReleased } } : {}),
    ...(reviewOf ? { reviewOf: { ...reviewOf } } : {}),
  };
}

/** Reads the verdict facts back out of a stored details payload, throwing when malformed. */
export function readVerdictFacts(value: object): AssignmentVerdictFacts {
  const reviewTask: unknown = Reflect.get(value, 'reviewTask');
  const verdict: unknown = Reflect.get(value, 'verdict');
  const verdictClaim: unknown = Reflect.get(value, 'verdictClaim');
  const verdictGateReleased: unknown = Reflect.get(value, 'verdictGateReleased');
  const reviewOf: unknown = Reflect.get(value, 'reviewOf');
  return {
    ...(reviewTask === undefined ? {} : { reviewTask: readReviewTask(reviewTask) }),
    ...(verdict === undefined
      ? {}
      : { verdict: readVerdict(verdict, 'task.details_set.verdict') }),
    ...(verdictClaim === undefined ? {} : { verdictClaim: readVerdictClaim(verdictClaim) }),
    ...(verdictGateReleased === undefined
      ? {}
      : { verdictGateReleased: readGateRelease(verdictGateReleased) }),
    ...(reviewOf === undefined ? {} : { reviewOf: readReviewOf(reviewOf) }),
  };
}

/** A review task link; the Session and the report it checks are both required. */
function readReviewTask(value: unknown): AssignmentReviewTask {
  const field = (key: string): unknown =>
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  const sessionId = field('sessionId');
  const reportKey = field('reportKey');
  const at = field('at');
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    typeof reportKey !== 'string' ||
    !reportKey ||
    typeof at !== 'number'
  )
    throw new Error('task.details_set.reviewTask is malformed');
  return { sessionId, reportKey, at };
}

/** Who claimed which verdict revision; all three fields are required. */
function readVerdictClaim(value: unknown): AssignmentVerdictClaim {
  const field = (key: string): unknown =>
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  const by = field('by');
  const at = field('at');
  const revision = field('revision');
  if (
    typeof by !== 'string' ||
    !by ||
    typeof at !== 'number' ||
    !isCount(revision) ||
    revision < 1
  )
    throw new Error('task.details_set.verdictClaim is malformed');
  return { by, at, revision };
}

/** A released gate; the review it belonged to and when it was released are both required. */
function readGateRelease(value: unknown): AssignmentVerdictGateRelease {
  const field = (key: string): unknown =>
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  const reviewTaskId = field('reviewTaskId');
  const at = field('at');
  if (typeof reviewTaskId !== 'string' || !reviewTaskId || typeof at !== 'number')
    throw new Error('task.details_set.verdictGateReleased is malformed');
  return { reviewTaskId, at };
}

/** What a review task was asked to check; the Session is required, the report optional. */
function readReviewOf(value: unknown): AssignmentReviewOf {
  if (typeof value !== 'object' || value === null)
    throw new Error('task.details_set.reviewOf is malformed');
  const sessionId: unknown = Reflect.get(value, 'sessionId');
  const reportKey: unknown = Reflect.get(value, 'reportKey');
  if (typeof sessionId !== 'string' || !sessionId)
    throw new Error('task.details_set.reviewOf is malformed');
  if (reportKey !== undefined && typeof reportKey !== 'string')
    throw new Error('task.details_set.reviewOf is malformed');
  return reportKey === undefined ? { sessionId } : { sessionId, reportKey };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
