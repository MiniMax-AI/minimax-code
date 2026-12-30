import {
  ThreadGoalBudgetLimitedError,
  ThreadGoalEpochConflictError,
  ThreadGoalTokenBudgetExhaustedError,
  type ThreadGoalLimitName,
  type ThreadGoalOwnLimits,
  type ThreadGoalState,
  type ThreadGoalTokenBudgetMutationInput,
  type ThreadGoalTokenBudgetMutationResult,
} from '@mavis/goal';

type RejectedTokenBudgetMutation = Extract<
  ThreadGoalTokenBudgetMutationResult,
  { readonly updated: false }
>;

const GOAL_CHANGED_ERROR = 'goal changed; call get_goal again before updating the token budget';

const LIMIT_NAMES: readonly ThreadGoalLimitName[] = [
  'tokenBudget',
  'requestLimit',
  'activeSecondsLimit',
];

const LIMIT_FIELDS: Readonly<Record<ThreadGoalLimitName, string>> = {
  tokenBudget: 'token_budget',
  requestLimit: 'request_limit',
  activeSecondsLimit: 'active_seconds_limit',
};

/** The Goal's own stored limits (`null` = none; the global default applies). */
export function ownGoalLimits(goal: ThreadGoalState): ThreadGoalOwnLimits {
  return {
    tokenBudget: goal.tokenBudget,
    requestLimit: goal.requestLimit ?? null,
    activeSecondsLimit: goal.activeSecondsLimit ?? null,
  };
}

/** The limits this call asks to change; omitted limits stay as they are. */
export function requestedGoalLimits(
  input: ThreadGoalTokenBudgetMutationInput,
): Partial<ThreadGoalOwnLimits> {
  const requested: { -readonly [K in ThreadGoalLimitName]?: number | null } = {};
  for (const name of LIMIT_NAMES) {
    const value = input[name];
    if (value !== undefined) requested[name] = value;
  }
  return requested;
}

/**
 * Split a budget update made inside the Goal's own Turn (spec 6.6). The only
 * user text such a Turn carries is the objective, so its numbers come from the
 * objective; a limit the user already set (the `/goal budget=` command at
 * creation, the API, an earlier explicit request) wins and is kept. Only
 * limits the Goal does not have yet are filled; clearing is never applied.
 */
export function partitionGoalTurnLimits(
  existing: ThreadGoalState,
  requested: Partial<ThreadGoalOwnLimits>,
): {
  readonly apply: Partial<ThreadGoalOwnLimits>;
  readonly kept: readonly ThreadGoalLimitName[];
} {
  const own = ownGoalLimits(existing);
  const apply: { -readonly [K in ThreadGoalLimitName]?: number | null } = {};
  const kept: ThreadGoalLimitName[] = [];
  for (const name of LIMIT_NAMES) {
    const value = requested[name];
    if (value === undefined) continue;
    if (own[name] !== null || value === null) kept.push(name);
    else apply[name] = value;
  }
  return { apply, kept };
}

/**
 * Who asks for a budget change. `user` adjusts an existing Goal and must leave
 * it room to work. `goal_turn` is the Goal's own Turn filling the caps its
 * objective states (spec 6.4): the requests, tokens and time the Turn spent
 * reading the objective (the request that returned the tool call, an earlier
 * `get_goal`) already counted, so any positive cap the objective states is
 * stored even at or below what was used. It takes effect at once and the Goal
 * stops under the existing budget rules (wrap-up grace, then `budget_limited`).
 */
export type TokenBudgetMutationScope = 'user' | 'goal_turn';

/**
 * Refuse a budget-mode `update_goal` call the stored Goal cannot accept, or
 * return `undefined` when the write may proceed.
 */
export function rejectTokenBudgetMutation(
  existing: ThreadGoalState,
  input: ThreadGoalTokenBudgetMutationInput,
  scope: TokenBudgetMutationScope = 'user',
): RejectedTokenBudgetMutation | undefined {
  const error = tokenBudgetMutationError(existing, input, scope);
  return error ? { updated: false, error, currentGoal: existing } : undefined;
}

function tokenBudgetMutationError(
  existing: ThreadGoalState,
  input: ThreadGoalTokenBudgetMutationInput,
  scope: TokenBudgetMutationScope,
): string | undefined {
  if (existing.goalId !== input.expectedGoalId || existing.updatedAt !== input.expectedUpdatedAt) {
    return GOAL_CHANGED_ERROR;
  }
  if (existing.status === 'complete') {
    return 'cannot update the token budget of a complete goal';
  }
  const exhausted = exhaustedLimitError(existing, input, scope);
  if (exhausted) return exhausted;
  if (existing.status === 'budget_limited' && existing.statusReason !== 'budget_limited(token)') {
    return `cannot resume ${existing.statusReason ?? 'budget_limited'} by changing the token budget`;
  }
  return undefined;
}

/**
 * A user's new limit must exceed what the Goal already used in that dimension;
 * the Goal's own Turn may set any positive one (see `TokenBudgetMutationScope`).
 */
function exhaustedLimitError(
  existing: ThreadGoalState,
  input: ThreadGoalTokenBudgetMutationInput,
  scope: TokenBudgetMutationScope,
): string | undefined {
  if (scope === 'goal_turn') return undefined;
  const used: Readonly<Record<ThreadGoalLimitName, { value: number; unit: string }>> = {
    tokenBudget: { value: existing.tokensUsed, unit: 'accounted tokens' },
    requestLimit: {
      value: existing.accounting?.workOccupied ?? existing.turnsUsed,
      unit: 'counted work requests',
    },
    activeSecondsLimit: { value: existing.timeUsedSeconds, unit: 'seconds of execution time' },
  };
  for (const name of LIMIT_NAMES) {
    const value = input[name];
    if (typeof value !== 'number') continue;
    if (value <= used[name].value) {
      return `${LIMIT_FIELDS[name]} must be greater than the goal's ${used[name].value} ${used[name].unit}`;
    }
  }
  return undefined;
}

/**
 * Translate a store conflict raised by a concurrent writer into the tool's
 * rejection, or return `undefined` for a failure the caller must rethrow.
 */
export function tokenBudgetConflictResult(
  error: unknown,
  currentGoal: ThreadGoalState | undefined,
): RejectedTokenBudgetMutation | undefined {
  const message = tokenBudgetConflictMessage(error);
  if (!message) return undefined;
  return { updated: false, error: message, ...(currentGoal ? { currentGoal } : {}) };
}

/** The rejection when a Goal Turn's limit write lost its epoch to another writer. */
export function goalChangedResult(
  currentGoal: ThreadGoalState | undefined,
): RejectedTokenBudgetMutation {
  return { updated: false, error: GOAL_CHANGED_ERROR, ...(currentGoal ? { currentGoal } : {}) };
}

function tokenBudgetConflictMessage(error: unknown): string | undefined {
  if (error instanceof ThreadGoalEpochConflictError) return GOAL_CHANGED_ERROR;
  if (error instanceof ThreadGoalTokenBudgetExhaustedError) {
    return `token_budget must be greater than the goal's ${error.tokensUsed} accounted tokens`;
  }
  if (error instanceof ThreadGoalBudgetLimitedError) {
    return 'cannot resume this budget-limited goal by changing the token budget';
  }
  return undefined;
}
