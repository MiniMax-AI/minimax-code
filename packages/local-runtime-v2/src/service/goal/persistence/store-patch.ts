import {
  THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON,
  ThreadGoalBudgetLimitedError,
  ThreadGoalEpochConflictError,
  ThreadGoalObjectiveConflictError,
  ThreadGoalStatusConflictError,
  ThreadGoalTokenBudgetExhaustedError,
  type ThreadGoalPatchInput,
  type ThreadGoalState,
} from '@mavis/goal';

import { and, eq, ne, type SQL } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import { localRuntimeV2Goals as goals } from '../../../infra/db/schema/goal.js';
import {
  isKnownThreadGoalStatus,
  ownLimitFields,
  positiveOrNull,
  readRawGoalRow,
  rowToThreadGoalState,
  withGoalAccounting,
} from './store-row.js';

type PatchedFields = Pick<
  ThreadGoalState,
  | 'status'
  | 'objective'
  | 'objectiveResources'
  | 'tokenBudget'
  | 'replyFingerprint'
  | 'noProgressStreak'
  | 'noToolStreak'
  | 'lastVerification'
  | 'lastWorkerProposal'
  | 'statusReason'
  | 'usageRecoveryAtMs'
>;

/** Apply a user-authored Goal mutation and advance the admission epoch. */
export function patchThreadGoal(
  db: AppDb,
  nowMs: () => number,
  goalId: string,
  input: ThreadGoalPatchInput,
): ThreadGoalState {
  const existing = readRawGoalRow(db, eq(goals.goalId, goalId));
  const state = rowToThreadGoalState(existing);
  if (!state) {
    throw new Error(`Thread goal not found: ${goalId}`);
  }
  assertPatchGuards(state, input);
  const reopensBudgetLimited = assertStatusTransition(state, existing?.status, input);

  // `updated_at_ms` is also the Goal decision epoch. A user-authored
  // mutation must invalidate an in-flight settlement even when both
  // writes happen inside the same wall-clock millisecond.
  const now = Math.max(nowMs(), state.updatedAt + 1);
  const next = planPatchedFields(state, input, reopensBudgetLimited);
  const requestLimit = nextOwnLimit(state.requestLimit, input.requestLimit);
  const activeSecondsLimit = nextOwnLimit(state.activeSecondsLimit, input.activeSecondsLimit);
  const result = db
    .update(goals)
    .set({
      status: next.status,
      objective: next.objective,
      tokenBudget: next.tokenBudget,
      requestLimit,
      activeSecondsLimit,
      replyFingerprint: next.replyFingerprint,
      noProgressStreak: next.noProgressStreak,
      noToolStreak: next.noToolStreak,
      lastVerification: jsonOrNull(next.lastVerification),
      lastWorkerProposal: jsonOrNull(next.lastWorkerProposal),
      usageRecoveryAtMs: next.usageRecoveryAtMs,
      statusReason: next.statusReason,
      updatedAtMs: now,
      objectiveResourcesJson: JSON.stringify(next.objectiveResources ?? []),
    })
    .where(and(...patchGuards(goalId, input)))
    .run();

  if (isGuardedPatch(input) && result.changes === 0) {
    throw explainGuardedPatchMiss(db, goalId, input);
  }

  return withGoalAccounting(db, {
    ...withoutOwnLimits(state),
    ...next,
    ...ownLimitFields(requestLimit, activeSecondsLimit),
    updatedAt: now,
    executionWait: null,
  });
}

/** Caller-supplied optimistic guards, checked against the row just read. */
function assertPatchGuards(state: ThreadGoalState, input: ThreadGoalPatchInput): void {
  if (state.status === input.rejectIfCurrentStatus) {
    throw new ThreadGoalStatusConflictError(state.goalId, state.status);
  }
  if (
    input.rejectIfObjectiveChangedFrom !== undefined &&
    state.objective !== input.rejectIfObjectiveChangedFrom
  ) {
    throw new ThreadGoalObjectiveConflictError(
      state.goalId,
      input.rejectIfObjectiveChangedFrom,
      state.objective,
    );
  }
  if (
    input.rejectIfUpdatedAtChangedFrom !== undefined &&
    state.updatedAt !== input.rejectIfUpdatedAtChangedFrom
  ) {
    throw new ThreadGoalEpochConflictError(
      state.goalId,
      input.rejectIfUpdatedAtChangedFrom,
      state.updatedAt,
    );
  }
  if (typeof input.tokenBudget === 'number' && input.tokenBudget <= state.tokensUsed) {
    throw new ThreadGoalTokenBudgetExhaustedError(
      state.goalId,
      state.tokensUsed,
      input.tokenBudget,
    );
  }
}

/**
 * Refuse transitions the patch surface never allows and report whether this
 * patch reopens a budget-limited Goal by lifting the limit it used up.
 */
function assertStatusTransition(
  state: ThreadGoalState,
  persistedStatus: string | null | undefined,
  input: ThreadGoalPatchInput,
): boolean {
  if (input.status !== 'active') return false;
  const reopensBudgetLimited = reopensBudgetLimitedGoal(state, input);
  if (state.status === 'budget_limited' && !reopensBudgetLimited) {
    throw new ThreadGoalBudgetLimitedError(state.goalId);
  }
  if (!isKnownThreadGoalStatus(persistedStatus)) {
    throw new ThreadGoalStatusConflictError(state.goalId, 'paused');
  }
  if (state.status === 'complete') {
    throw new ThreadGoalStatusConflictError(state.goalId, state.status);
  }
  return reopensBudgetLimited;
}

/**
 * The same patch lifts the limit the Goal used up: the token budget cleared or
 * raised above the tokens used, or the request or time limit cleared (an
 * objective edit clears every limit it does not set itself).
 */
function reopensBudgetLimitedGoal(state: ThreadGoalState, input: ThreadGoalPatchInput): boolean {
  if (state.status !== 'budget_limited') return false;
  switch (state.statusReason) {
    case 'budget_limited(token)':
      return (
        input.tokenBudget !== undefined &&
        (input.tokenBudget === null || input.tokenBudget > state.tokensUsed)
      );
    case 'budget_limited(main_turn)':
      return input.requestLimit === null;
    case 'budget_limited(active_time)':
      return input.activeSecondsLimit === null;
    default:
      return (
        input.tokenBudget === null &&
        input.requestLimit === null &&
        input.activeSecondsLimit === null
      );
  }
}

function planPatchedFields(
  state: ThreadGoalState,
  input: ThreadGoalPatchInput,
  reopensBudgetLimited: boolean,
): PatchedFields {
  const objective = planObjective(state, input);
  const resumed = input.status === 'active' && (isResumableStop(state) || reopensBudgetLimited);
  const status = input.status ?? state.status;
  const statusReason = nextStatusReason(state, input);
  return {
    status,
    objective: objective.objective,
    objectiveResources: objective.objectiveResources,
    tokenBudget: nextTokenBudget(state, input),
    ...breakerFields(state, objective.changed || resumed),
    // A new objective invalidates what was learned about the old one; an
    // explicit user resume keeps prior missing items for feedback while
    // granting a fresh consecutive not_met streak.
    lastVerification: nextLastVerification(state.lastVerification, objective.changed, resumed),
    lastWorkerProposal: objective.changed ? undefined : state.lastWorkerProposal,
    statusReason,
    usageRecoveryAtMs: keptUsageRecoveryAtMs(state, status, statusReason),
  };
}

function nextLastVerification(
  verification: ThreadGoalState['lastVerification'],
  objectiveChanged: boolean,
  resumed: boolean,
): ThreadGoalState['lastVerification'] {
  if (objectiveChanged) return undefined;
  if (!resumed || !verification || verification.notMetStreak === 0) return verification;
  return { ...verification, notMetStreak: 0 };
}

function planObjective(
  state: ThreadGoalState,
  input: ThreadGoalPatchInput,
): {
  readonly objective: string;
  readonly objectiveResources: NonNullable<ThreadGoalState['objectiveResources']>;
  readonly changed: boolean;
} {
  const objectiveResources = input.objectiveResources ?? state.objectiveResources ?? [];
  const changed =
    (input.objective !== undefined && input.objective !== state.objective) ||
    JSON.stringify(objectiveResources) !== JSON.stringify(state.objectiveResources ?? []);
  return { objective: input.objective ?? state.objective, objectiveResources, changed };
}

/**
 * `tokenBudget === undefined` means "don't touch"; an explicit `null` clears
 * the cap; a positive integer sets it. Anything else collapses to `null` via
 * `positiveOrNull`.
 */
function nextTokenBudget(state: ThreadGoalState, input: ThreadGoalPatchInput): number | null {
  return input.tokenBudget === undefined ? state.tokenBudget : positiveOrNull(input.tokenBudget);
}

/** The state without its own caps, so a cleared cap does not survive the spread. */
function withoutOwnLimits(state: ThreadGoalState): ThreadGoalState {
  const base: { -readonly [K in keyof ThreadGoalState]: ThreadGoalState[K] } = { ...state };
  delete base.requestLimit;
  delete base.activeSecondsLimit;
  return base;
}

/**
 * The same tri-state for the Goal's own request and time caps: `undefined`
 * keeps the stored value, `null` clears it (back to the global default), a
 * positive integer sets it.
 */
function nextOwnLimit(
  current: number | null | undefined,
  requested: number | null | undefined,
): number | null {
  return requested === undefined ? (current ?? null) : positiveOrNull(requested);
}

/**
 * The no-tool streak is a separate column with its own explicit clear list:
 * advancing the epoch alone must never be read as "the user re-armed this
 * counter", so every user-authored reset writes it by name.
 */
function breakerFields(
  state: ThreadGoalState,
  reset: boolean,
): Pick<ThreadGoalState, 'replyFingerprint' | 'noProgressStreak' | 'noToolStreak'> {
  return reset
    ? { replyFingerprint: null, noProgressStreak: 0, noToolStreak: 0 }
    : {
        replyFingerprint: state.replyFingerprint,
        noProgressStreak: state.noProgressStreak,
        noToolStreak: state.noToolStreak,
      };
}

/**
 * A user mutation keeps the account-quota schedule only while it leaves the
 * Goal parked on that same quota — editing the objective of a quota-stopped
 * Goal should still continue automatically once the quota returns. Resuming,
 * pausing or any other status change retires the schedule, so no timer can
 * outlive the stop it was created for.
 */
function keptUsageRecoveryAtMs(
  state: ThreadGoalState,
  status: ThreadGoalState['status'],
  statusReason: ThreadGoalState['statusReason'],
): number | null {
  return status === 'usage_limited' && statusReason === THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON
    ? state.usageRecoveryAtMs
    : null;
}

function isResumableStop(state: ThreadGoalState): boolean {
  return (
    state.status === 'paused' || state.status === 'blocked' || state.status === 'usage_limited'
  );
}

function nextStatusReason(
  state: ThreadGoalState,
  input: ThreadGoalPatchInput,
): ThreadGoalState['statusReason'] {
  if (input.statusReason !== undefined) return input.statusReason;
  if (input.status !== undefined && input.status !== state.status) return null;
  return state.statusReason;
}

function patchGuards(goalId: string, input: ThreadGoalPatchInput): SQL[] {
  const guards: SQL[] = [eq(goals.goalId, goalId)];
  if (input.rejectIfCurrentStatus) guards.push(ne(goals.status, input.rejectIfCurrentStatus));
  if (input.rejectIfObjectiveChangedFrom !== undefined) {
    guards.push(eq(goals.objective, input.rejectIfObjectiveChangedFrom));
  }
  if (input.rejectIfUpdatedAtChangedFrom !== undefined) {
    guards.push(eq(goals.updatedAtMs, input.rejectIfUpdatedAtChangedFrom));
  }
  return guards;
}

function isGuardedPatch(input: ThreadGoalPatchInput): boolean {
  return (
    Boolean(input.rejectIfCurrentStatus) ||
    input.rejectIfObjectiveChangedFrom !== undefined ||
    input.rejectIfUpdatedAtChangedFrom !== undefined
  );
}

/** A guarded write changed nothing: name the guard a concurrent writer broke. */
function explainGuardedPatchMiss(db: AppDb, goalId: string, input: ThreadGoalPatchInput): Error {
  const current = rowToThreadGoalState(readRawGoalRow(db, eq(goals.goalId, goalId)));
  if (!current) return new Error(`Thread goal not found: ${goalId}`);
  const rejectStatus = input.rejectIfCurrentStatus;
  if (rejectStatus && current.status === rejectStatus) {
    return new ThreadGoalStatusConflictError(goalId, current.status);
  }
  const expectedObjective = input.rejectIfObjectiveChangedFrom;
  if (expectedObjective !== undefined && current.objective !== expectedObjective) {
    return new ThreadGoalObjectiveConflictError(goalId, expectedObjective, current.objective);
  }
  const expectedUpdatedAt = input.rejectIfUpdatedAtChangedFrom;
  if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
    return new ThreadGoalEpochConflictError(goalId, expectedUpdatedAt, current.updatedAt);
  }
  return new Error(`Thread goal guarded patch made no change: ${goalId}`);
}

function jsonOrNull(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}
