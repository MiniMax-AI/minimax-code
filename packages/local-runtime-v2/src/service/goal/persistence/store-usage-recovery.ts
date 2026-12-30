/**
 * Durable reads and the one guarded write behind automatic account-quota
 * recovery.
 *
 * The Goal row *is* the schedule. Keeping it there rather than in a separate
 * timer table is what makes the feature survive a restart with no bookkeeping:
 * whatever the process was tracking in memory is reconstructed by reading the
 * same rows again, and a recovery time that elapsed while the process was down
 * simply reads as overdue.
 */

import { THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON, type ThreadGoalState } from '@mavis/goal';

import { and, asc, eq, isNotNull } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import { localRuntimeV2Goals as goals } from '../../../infra/db/schema/goal.js';
import { readGoalRow, rowsToThreadGoalStates } from './store-row.js';

/**
 * Clear persisted `usage_recovery_at_ms` timestamps on `usage_limited(provider_quota)`
 * Goals when Desktop quota auto-resume is turned off, without advancing `updatedAt`
 * or disturbing non-quota stops. Returns the rows whose schedules were cleared.
 */
export function clearThreadGoalsUsageRecovery(db: AppDb): ThreadGoalState[] {
  const scheduled = listThreadGoalsAwaitingUsageRecovery(db);
  if (scheduled.length === 0) return [];
  const cleared: ThreadGoalState[] = [];
  for (const goal of scheduled) {
    const result = db
      .update(goals)
      .set({ usageRecoveryAtMs: null })
      .where(
        and(
          eq(goals.goalId, goal.goalId),
          eq(goals.updatedAtMs, goal.updatedAt),
          eq(goals.status, 'usage_limited'),
          eq(goals.statusReason, THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON),
        ),
      )
      .run();
    if (result.changes > 0) {
      cleared.push({ ...goal, usageRecoveryAtMs: null });
    }
  }
  return cleared;
}

/**
 * Every Goal parked on an account quota that carries a recovery time.
 *
 * Read once at startup to rebuild the in-memory timers and to compensate for
 * any recovery time that passed while this process was not running. The query
 * mirrors the visibility predicate in `rowToThreadGoalState`, so a row it
 * returns is guaranteed to project a non-null `usageRecoveryAtMs`.
 */
export function listThreadGoalsAwaitingUsageRecovery(db: AppDb): ThreadGoalState[] {
  return rowsToThreadGoalStates(
    db,
    db
      .select()
      .from(goals)
      .where(
        and(
          eq(goals.status, 'usage_limited'),
          eq(goals.statusReason, THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON),
          isNotNull(goals.usageRecoveryAtMs),
        ),
      )
      .orderBy(asc(goals.usageRecoveryAtMs), asc(goals.goalId))
      .all(),
  );
}

export type ThreadGoalUsageRecoveryOutcome =
  | { readonly status: 'resumed'; readonly goal: ThreadGoalState }
  /**
   * The row no longer matches the stop this recovery was scheduled for: it was
   * paused, cleared, replaced, completed, resumed by hand or re-parked under a
   * newer epoch. Dropping the attempt is the whole point — a fired timer must
   * never revive a Goal the user has since moved on from.
   */
  | { readonly status: 'stale' }
  /** The recovery time has not arrived yet; the caller should re-arm. */
  | { readonly status: 'early'; readonly recoverAtMs: number };

/**
 * Resume exactly the quota-stopped Goal this recovery was scheduled for.
 *
 * Shared by Goal-owned explicit-header recovery (`resumeThreadGoalAfterUsageRecovery`)
 * and Desktop `QuotaAutoResumeService` (`resumeThreadGoalFromQuotaAutoResume`).
 * The write is guarded on the full identity of that stop — goal id, decision
 * epoch, status and status reason — and advances `updated_at_ms` so the resumed
 * Goal owns a fresh admission epoch. Per-turn reply and tool breaker counters
 * clear so the resumed Turn is not penalized for the interrupted window, while
 * `lastVerification.notMetStreak` is intentionally preserved across unattended
 * quota recoveries so repeated `not_met` verdicts cannot bypass `repeatedNotMetLimit`.
 */
function commitQuotaLimitedGoalResume(
  db: AppDb,
  current: ThreadGoalState,
  decisionEpoch: number,
): ThreadGoalState | undefined {
  const result = db
    .update(goals)
    .set({
      status: 'active',
      statusReason: null,
      updatedAtMs: decisionEpoch,
      usageRecoveryAtMs: null,
      replyFingerprint: null,
      noProgressStreak: 0,
      noToolStreak: 0,
    })
    .where(
      and(
        eq(goals.goalId, current.goalId),
        eq(goals.updatedAtMs, current.updatedAt),
        eq(goals.status, 'usage_limited'),
        eq(goals.statusReason, THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON),
      ),
    )
    .run();
  if (result.changes === 0) return undefined;
  return {
    ...current,
    status: 'active',
    statusReason: null,
    updatedAt: decisionEpoch,
    usageRecoveryAtMs: null,
    replyFingerprint: null,
    noProgressStreak: 0,
    noToolStreak: 0,
    executionWait: null,
  };
}

export function resumeThreadGoalAfterUsageRecovery(
  db: AppDb,
  nowMs: () => number,
  input: {
    readonly goalId: string;
    readonly expectedUpdatedAt: number;
  },
): ThreadGoalUsageRecoveryOutcome {
  const current = readGoalRow(db, eq(goals.goalId, input.goalId));
  if (
    !current ||
    current.updatedAt !== input.expectedUpdatedAt ||
    current.status !== 'usage_limited' ||
    current.statusReason !== THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON ||
    current.usageRecoveryAtMs === null
  ) {
    return { status: 'stale' };
  }
  const now = nowMs();
  if (current.usageRecoveryAtMs > now) {
    return { status: 'early', recoverAtMs: current.usageRecoveryAtMs };
  }
  const resumed = commitQuotaLimitedGoalResume(db, current, Math.max(now, current.updatedAt + 1));
  return resumed ? { status: 'resumed', goal: resumed } : { status: 'stale' };
}

/**
 * Resume the exact `usage_limited(provider_quota)` Goal stop owned by Desktop
 * `QuotaAutoResumeService` (where the schedule lives in the shared session
 * auto-resume table rather than `usage_recovery_at_ms`).
 */
export function resumeThreadGoalFromQuotaAutoResume(
  db: AppDb,
  nowMs: () => number,
  input: {
    readonly goalId: string;
    readonly expectedUpdatedAt: number;
  },
): ThreadGoalState | undefined {
  const current = readGoalRow(db, eq(goals.goalId, input.goalId));
  if (
    !current ||
    current.updatedAt !== input.expectedUpdatedAt ||
    current.status !== 'usage_limited' ||
    current.statusReason !== THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON
  ) {
    return undefined;
  }
  return commitQuotaLimitedGoalResume(db, current, Math.max(nowMs(), current.updatedAt + 1));
}
