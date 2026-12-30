/**
 * Drizzle-backed Goal store owned by local-runtime-v2.
 *
 * The table is `local_runtime_v2_goals` (migration 46). `session_id` is unique,
 * so each Session has at most one Goal row at any time. `updated_at_ms` is the
 * Goal decision epoch: every compare-and-set write below guards on it, and
 * only writers that take over the Goal's next step advance it.
 *
 * Timestamps are Unix ms (project rule — no ISO strings in storage / API).
 */

import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  ThreadGoalAlreadyExistsError,
  type GoalTurnBinding,
  type ThreadGoalBoundUsageDelta,
  type ThreadGoalBoundUsageResult,
  type ThreadGoalBudgetLimits,
  type ThreadGoalBreakerInput,
  type ThreadGoalBreakerResult,
  type ThreadGoalCreateInput,
  type ThreadGoalDecisionResult,
  type ThreadGoalKickoffState,
  type ThreadGoalOwnLimits,
  type ThreadGoalPatchInput,
  type ThreadGoalRecordVerificationInput,
  type ThreadGoalSettleBoundTurnInput,
  type ThreadGoalState,
  type ThreadGoalStatusReason,
  type ThreadGoalStore,
  type ThreadGoalWaitReason,
} from '@mavis/goal';

import type { AppDb } from '../../../infra/db/client.js';
import {
  FULL_USAGE_TOKEN_ACCOUNTING,
  localRuntimeV2Goals as goals,
} from '../../../infra/db/schema/goal.js';
import { runWithWriteLock } from '../../../infra/db/write-transaction.js';
import { updateThreadGoalBreaker } from './store-breaker.js';
import { bumpThreadGoalBoundUsage, settleThreadGoalBoundTurn } from './store-bound-settlement.js';
import {
  clearThreadGoalExecutionWait,
  listThreadGoalsWaitingOnVerification,
  setThreadGoalExecutionWait,
} from './store-execution.js';
import { patchThreadGoal } from './store-patch.js';
import {
  clearThreadGoalsUsageRecovery,
  listThreadGoalsAwaitingUsageRecovery,
  resumeThreadGoalAfterUsageRecovery,
  resumeThreadGoalFromQuotaAutoResume,
  type ThreadGoalUsageRecoveryOutcome,
} from './store-usage-recovery.js';
import { recordThreadGoalVerification } from './store-verification.js';
import {
  markGoalRequestDispatching,
  recordGoalRequestAttempts,
  recoverInterruptedGoalRequests,
  reserveGoalRequest,
  settleGoalRequest,
  type GoalRequestAttemptsRecord,
  type GoalRequestReservation,
  type GoalRequestSettlement,
} from '../accounting/request-ledger.js';
import {
  countTurnGraceRequests,
  extractLastAttemptPromptTokens,
  listGoalRequestTurnIds,
  readLatestGoalPromptTokens,
} from '../accounting/request-projection.js';
import {
  chargeGoalTokenRequest,
  recoverInterruptedGoalTokenCharges,
  type GoalTokenChargeInput,
  type GoalTokenChargeResult,
} from '../accounting/token-charges.js';
import {
  newThreadGoalId,
  positiveOrNull,
  readGoalRow,
  rowsToThreadGoalStates,
  withGoalAccounting,
} from './store-row.js';

export type { ThreadGoalUsageRecoveryOutcome } from './store-usage-recovery.js';

/** The dismissed Goal is not this Session's current completed Goal. */
class ThreadGoalDismissConflictError extends Error {
  readonly statusCode = 409;
  readonly code = 'GOAL_DISMISS_CONFLICT';

  constructor(sessionId: string, goalId: string) {
    super(`Goal ${goalId} is not the current completed Goal for session ${sessionId}`);
    this.name = 'ThreadGoalDismissConflictError';
  }
}

export class DrizzleGoalStore implements ThreadGoalStore {
  private readonly latestAttemptPromptTokens = new Map<string, number>();

  constructor(
    private readonly db: AppDb,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly genId: () => string = newThreadGoalId,
  ) {}

  async getBySession(sessionId: string): Promise<ThreadGoalState | undefined> {
    return readGoalRow(this.db, eq(goals.sessionId, sessionId));
  }

  async getById(goalId: string): Promise<ThreadGoalState | undefined> {
    return readGoalRow(this.db, eq(goals.goalId, goalId));
  }

  /**
   * Synchronous check for a questionnaire write that must see the Goal inside
   * its own transaction: true while the Session's Goal is this Goal and active.
   */
  isActiveGoal(sessionId: string, goalId: string): boolean {
    const goal = readGoalRow(this.db, eq(goals.sessionId, sessionId));
    return goal?.goalId === goalId && goal.status === 'active';
  }

  /**
   * Atomically pause the session's goal only while it is still active.
   * Used by the explicit session-abort path so a concurrent model update
   * cannot reopen or overwrite an already-terminal goal.
   */
  async pauseActiveBySession(
    sessionId: string,
    statusReason: ThreadGoalStatusReason = 'paused(user_requested)',
  ): Promise<ThreadGoalState | undefined> {
    return this.write((tx) => {
      const result = tx
        .update(goals)
        .set({
          status: 'paused',
          statusReason,
          updatedAtMs: sql`MAX(${this.nowMs()}, ${goals.updatedAtMs} + 1)`,
        })
        .where(and(eq(goals.sessionId, sessionId), eq(goals.status, 'active')))
        .run();
      if (result.changes === 0) return undefined;
      return readGoalRow(tx, eq(goals.sessionId, sessionId));
    });
  }

  /**
   * The user's explicit pause (spec §9: a pause carries no version and always
   * takes effect). Besides an `active` Goal it also pauses one waiting on the
   * account quota, and drops that Goal's automatic-recovery schedule: a Goal
   * paused while it waits does not resume on its own (spec §7). `complete`,
   * `blocked`, `budget_limited` and an already `paused` Goal are left as they
   * are. The stop cascade of an ordinary Turn keeps using
   * `pauseActiveBySession`, which never touches a quota-limited Goal.
   */
  async pauseByUser(
    sessionId: string,
    statusReason: ThreadGoalStatusReason = 'paused(user_requested)',
  ): Promise<ThreadGoalState | undefined> {
    return this.write((tx) => {
      const result = tx
        .update(goals)
        .set({
          status: 'paused',
          statusReason,
          usageRecoveryAtMs: null,
          updatedAtMs: sql`MAX(${this.nowMs()}, ${goals.updatedAtMs} + 1)`,
        })
        .where(
          and(eq(goals.sessionId, sessionId), inArray(goals.status, ['active', 'usage_limited'])),
        )
        .run();
      if (result.changes === 0) return undefined;
      return readGoalRow(tx, eq(goals.sessionId, sessionId));
    });
  }

  /** Apply a final-admission typed stop only to the exact active Goal epoch. */
  async transitionActiveAtEpoch(
    goalId: string,
    expectedEpoch: number,
    input: {
      readonly status: 'paused' | 'budget_limited' | 'usage_limited';
      readonly statusReason: ThreadGoalStatusReason;
    },
  ): Promise<ThreadGoalState | undefined> {
    return this.write((tx) => {
      const nextEpoch = Math.max(this.nowMs(), expectedEpoch + 1);
      const result = tx
        .update(goals)
        .set({ status: input.status, statusReason: input.statusReason, updatedAtMs: nextEpoch })
        .where(activeAtEpoch(goalId, expectedEpoch))
        .run();
      if (result.changes === 0) return undefined;
      return readGoalRow(tx, eq(goals.goalId, goalId));
    });
  }

  /**
   * Set some of the Goal's own limits from inside its running Goal Turn (a
   * budget update the kickoff takes from the objective). Writes only at the
   * exact active epoch and keeps that epoch: the running Turn still owns the
   * Goal's next step, so the edit must not retire it. Returns `undefined` when
   * the Goal moved on.
   */
  async setOwnLimitsAtEpoch(
    goalId: string,
    expectedEpoch: number,
    limits: Partial<ThreadGoalOwnLimits>,
  ): Promise<ThreadGoalState | undefined> {
    const columns = {
      ...(limits.tokenBudget !== undefined
        ? { tokenBudget: positiveOrNull(limits.tokenBudget) }
        : {}),
      ...(limits.requestLimit !== undefined
        ? { requestLimit: positiveOrNull(limits.requestLimit) }
        : {}),
      ...(limits.activeSecondsLimit !== undefined
        ? { activeSecondsLimit: positiveOrNull(limits.activeSecondsLimit) }
        : {}),
    };
    return this.write((tx) => {
      if (Object.keys(columns).length === 0) {
        const current = readGoalRow(tx, eq(goals.goalId, goalId));
        return current?.status === 'active' && current.updatedAt === expectedEpoch
          ? current
          : undefined;
      }
      const result = tx
        .update(goals)
        .set(columns)
        .where(activeAtEpoch(goalId, expectedEpoch))
        .run();
      if (result.changes === 0) return undefined;
      return readGoalRow(tx, eq(goals.goalId, goalId));
    });
  }

  /** Explicit user work resets breaker state, clears consecutive not_met streak for human turns, and invalidates older bindings. */
  async resetBreakerAtEpoch(
    goalId: string,
    expectedEpoch: number,
    options?: { readonly resetVerificationStreak?: boolean },
  ): Promise<ThreadGoalState | undefined> {
    const clearNotMetStreak = options?.resetVerificationStreak !== false;
    return this.write((tx) => {
      const current = readGoalRow(tx, eq(goals.goalId, goalId));
      if (!current || current.status !== 'active' || current.updatedAt !== expectedEpoch) {
        return undefined;
      }
      const nextEpoch = Math.max(this.nowMs(), expectedEpoch + 1);
      const resetVerification =
        clearNotMetStreak && current.lastVerification && current.lastVerification.notMetStreak > 0
          ? JSON.stringify({ ...current.lastVerification, notMetStreak: 0 })
          : undefined;
      const result = tx
        .update(goals)
        .set({
          replyFingerprint: null,
          noProgressStreak: 0,
          noToolStreak: 0,
          ...(resetVerification !== undefined ? { lastVerification: resetVerification } : {}),
          updatedAtMs: nextEpoch,
        })
        .where(activeAtEpoch(goalId, expectedEpoch))
        .run();
      if (result.changes === 0) return undefined;
      return readGoalRow(tx, eq(goals.goalId, goalId));
    });
  }

  async create(input: ThreadGoalCreateInput): Promise<ThreadGoalState> {
    return this.write((tx) => {
      // codex parity (`insert_thread_goal`'s `ON CONFLICT … WHERE
      // status = 'complete'`): silently replace ONLY a complete goal.
      // active / paused / blocked / budget_limited all count as
      // unfinished — the model (or user) must finish or clear them
      // before starting a new one.
      const existing = tx
        .select({ goalId: goals.goalId, status: goals.status })
        .from(goals)
        .where(eq(goals.sessionId, input.sessionId))
        .get();
      if (existing && existing.status !== 'complete') {
        throw new ThreadGoalAlreadyExistsError(existing.goalId);
      }
      if (existing) {
        // Complete goal — the model has signed off on it already, so a
        // new objective is semantically a fresh start. Replace it.
        this.latestAttemptPromptTokens.delete(existing.goalId);
        tx.delete(goals).where(eq(goals.sessionId, input.sessionId)).run();
      }

      const now = this.nowMs();
      const goalId = this.genId();
      const tokenBudget = positiveOrNull(input.tokenBudget ?? null);
      const kickoffAttachments = (input.kickoffAttachments ?? []).map((attachment) => ({
        ...attachment,
      }));
      tx.insert(goals)
        .values({
          goalId,
          sessionId: input.sessionId,
          objective: input.objective,
          status: 'active',
          createdAtMs: now,
          updatedAtMs: now,
          tokenBudget,
          kickoffAttachmentsJson: JSON.stringify(kickoffAttachments),
          kickoffState: 'pending',
          objectiveResourcesJson: JSON.stringify(input.objectiveResources ?? []),
          tokenAccountingVersion: FULL_USAGE_TOKEN_ACCOUNTING,
        })
        .run();

      return withGoalAccounting(tx, {
        goalId,
        sessionId: input.sessionId,
        objective: input.objective,
        objectiveResources: input.objectiveResources ?? [],
        status: 'active',
        createdAt: now,
        updatedAt: now,
        tokensUsed: 0,
        tokenUsage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
        turnsUsed: 0,
        timeUsedSeconds: 0,
        tokenBudget,
        replyFingerprint: null,
        noProgressStreak: 0,
        noToolStreak: 0,
        lastVerification: undefined,
        statusReason: null,
        kickoffAttachments,
        kickoffState: 'pending',
        executionWait: null,
        usageRecoveryAtMs: null,
      });
    });
  }

  async patch(goalId: string, input: ThreadGoalPatchInput): Promise<ThreadGoalState> {
    return this.write((tx) => patchThreadGoal(tx, this.nowMs, goalId, input));
  }

  /** User-authored Goal mutations; kept distinct from host settlement CAS. */
  async patchByUser(goalId: string, input: ThreadGoalPatchInput): Promise<ThreadGoalState> {
    return this.patch(goalId, input);
  }

  /**
   * Hide the completion notice of this Session's completed Goal. Idempotent and
   * display-only: it never advances the admission epoch.
   */
  async dismissCompleted(sessionId: string, goalId: string): Promise<ThreadGoalState> {
    return this.write((tx) => {
      const where = and(eq(goals.sessionId, sessionId), eq(goals.goalId, goalId));
      const result = tx
        .update(goals)
        .set({ dismissedAtMs: sql`COALESCE(${goals.dismissedAtMs}, ${this.nowMs()})` })
        .where(and(where, eq(goals.status, 'complete')))
        .run();
      const dismissed = result.changes === 0 ? undefined : readGoalRow(tx, where);
      if (!dismissed) throw new ThreadGoalDismissConflictError(sessionId, goalId);
      return dismissed;
    });
  }

  async bumpBoundUsage(
    binding: GoalTurnBinding,
    delta: ThreadGoalBoundUsageDelta,
    limits: ThreadGoalBudgetLimits,
  ): Promise<ThreadGoalBoundUsageResult> {
    return this.write((tx) => bumpThreadGoalBoundUsage(tx, this.nowMs, { binding, delta, limits }));
  }

  async settleBoundTurn(input: ThreadGoalSettleBoundTurnInput): Promise<ThreadGoalDecisionResult> {
    return this.write((tx) => settleThreadGoalBoundTurn(tx, this.nowMs, input));
  }

  async updateBreaker(
    goalId: string,
    input: ThreadGoalBreakerInput,
  ): Promise<ThreadGoalBreakerResult> {
    return this.write((tx) => updateThreadGoalBreaker(tx, this.nowMs, goalId, input));
  }

  async recordVerification(
    input: ThreadGoalRecordVerificationInput,
  ): Promise<ThreadGoalDecisionResult> {
    return this.write((tx) => recordThreadGoalVerification(tx, this.nowMs, input));
  }

  async delete(goalId: string): Promise<void> {
    this.latestAttemptPromptTokens.delete(goalId);
    await this.write((tx) => {
      tx.delete(goals).where(eq(goals.goalId, goalId)).run();
    });
  }

  async listRecoverableKickoffs(): Promise<ThreadGoalState[]> {
    return rowsToThreadGoalStates(
      this.db,
      this.db
        .select()
        .from(goals)
        .where(
          and(inArray(goals.kickoffState, ['pending', 'enqueued']), ne(goals.status, 'complete')),
        )
        .orderBy(asc(goals.createdAtMs), asc(goals.goalId))
        .all(),
    );
  }

  /** Budget-limited Goals; startup uses them to retire pre-upgrade budget-summary items. */
  async listBudgetLimitedGoals(): Promise<ThreadGoalState[]> {
    return rowsToThreadGoalStates(
      this.db,
      this.db
        .select()
        .from(goals)
        .where(eq(goals.status, 'budget_limited'))
        .orderBy(asc(goals.updatedAtMs), asc(goals.goalId))
        .all(),
    );
  }

  async listRecoverableActiveGoals(): Promise<ThreadGoalState[]> {
    return rowsToThreadGoalStates(
      this.db,
      this.db
        .select()
        .from(goals)
        .where(and(eq(goals.kickoffState, 'consumed'), eq(goals.status, 'active')))
        .orderBy(asc(goals.updatedAtMs), asc(goals.goalId))
        .all(),
    );
  }

  async transitionKickoffState(
    goalId: string,
    expected: ThreadGoalKickoffState,
    next: ThreadGoalKickoffState,
  ): Promise<ThreadGoalState | undefined> {
    return this.write((tx) => {
      const result = tx
        .update(goals)
        .set({ kickoffState: next })
        .where(and(eq(goals.goalId, goalId), eq(goals.kickoffState, expected)))
        .run();
      if (result.changes === 0) return undefined;
      return readGoalRow(tx, eq(goals.goalId, goalId));
    });
  }

  async setExecutionWaitAtEpoch(input: {
    readonly goalId: string;
    readonly expectedUpdatedAt: number;
    readonly reason: ThreadGoalWaitReason;
  }): Promise<ThreadGoalState | undefined> {
    return this.write((tx) => setThreadGoalExecutionWait(tx, { ...input, nowMs: this.nowMs() }));
  }

  async clearExecutionWaitAtEpoch(input: {
    readonly goalId: string;
    readonly expectedUpdatedAt: number;
  }): Promise<ThreadGoalState | undefined> {
    return this.write((tx) => clearThreadGoalExecutionWait(tx, input));
  }

  /** Goals still showing `verification` — only ever stale rows at startup. */
  async listGoalsWaitingOnVerification(): Promise<ThreadGoalState[]> {
    return listThreadGoalsWaitingOnVerification(this.db);
  }

  /** Goals parked on an account quota that carries a durable recovery time. */
  async listGoalsAwaitingUsageRecovery(): Promise<ThreadGoalState[]> {
    return listThreadGoalsAwaitingUsageRecovery(this.db);
  }

  /** Clear durable recovery timestamps on quota-parked Goals when auto-resume is disabled. */
  async clearGoalsUsageRecovery(): Promise<ThreadGoalState[]> {
    return this.write((tx) => clearThreadGoalsUsageRecovery(tx));
  }

  /** Resume exactly the quota stop identified by `expectedUpdatedAt`. */
  async resumeAfterUsageRecoveryAtEpoch(input: {
    readonly goalId: string;
    readonly expectedUpdatedAt: number;
  }): Promise<ThreadGoalUsageRecoveryOutcome> {
    return this.write((tx) => resumeThreadGoalAfterUsageRecovery(tx, this.nowMs, input));
  }

  /** Resume a `usage_limited(provider_quota)` Goal stop driven by Desktop `QuotaAutoResumeService`. */
  async resumeQuotaLimitedAtEpoch(input: {
    readonly goalId: string;
    readonly expectedUpdatedAt: number;
  }): Promise<ThreadGoalState | undefined> {
    return this.write((tx) => resumeThreadGoalFromQuotaAutoResume(tx, this.nowMs, input));
  }

  /** Reserve one Goal main-execution request before it is sent. */
  async reserveRequest(input: GoalRequestReservation): Promise<'reserved' | 'duplicate'> {
    return this.write((tx) => reserveGoalRequest(tx, this.nowMs(), input));
  }

  async markRequestDispatching(input: {
    readonly requestId: string;
    readonly requestAttempt: number;
  }): Promise<void> {
    await this.write((tx) => markGoalRequestDispatching(tx, this.nowMs(), input));
  }

  /** Record an open request's attempt usage so far, charging the Goal only its growth. */
  async recordRequestAttempts(
    input: Parameters<typeof recordGoalRequestAttempts>[2],
  ): Promise<GoalRequestAttemptsRecord> {
    const result = await this.write((tx) => recordGoalRequestAttempts(tx, this.nowMs(), input));
    if (result.kind === 'recorded') {
      this.rememberLastAttemptPromptTokens(result.goalId, input.attempts);
    }
    return result;
  }

  /** Settle one request and charge its known usage to the Goal it was admitted for. */
  async settleRequest(
    input: Parameters<typeof settleGoalRequest>[2],
  ): Promise<GoalRequestSettlement> {
    const result = await this.write((tx) => settleGoalRequest(tx, this.nowMs(), input));
    if (result.kind === 'applied') {
      this.rememberLastAttemptPromptTokens(result.goalId, input.attempts);
    }
    return result;
  }

  private rememberLastAttemptPromptTokens(
    goalId: string,
    attempts: Parameters<typeof extractLastAttemptPromptTokens>[0],
  ): void {
    const promptTokens = extractLastAttemptPromptTokens(attempts);
    if (promptTokens === undefined) return;
    this.latestAttemptPromptTokens.delete(goalId);
    this.latestAttemptPromptTokens.set(goalId, promptTokens);
    while (this.latestAttemptPromptTokens.size > 256) {
      const oldest = this.latestAttemptPromptTokens.keys().next().value;
      if (oldest === undefined) break;
      this.latestAttemptPromptTokens.delete(oldest);
    }
  }

  /**
   * Release never-sent reservations, settle requests whose every attempt has a
   * receipt, and keep possibly in-flight requests as unknown. Token charges
   * left open keep what they charged and are marked unresolved.
   */
  async recoverInterruptedRequests(): Promise<{
    readonly voided: number;
    readonly settled: number;
    readonly unresolved: number;
  }> {
    return this.write((tx) => {
      recoverInterruptedGoalTokenCharges(tx, this.nowMs());
      return recoverInterruptedGoalRequests(tx, this.nowMs());
    });
  }

  /** Charge a full-usage Goal one request outside the ledger, only its growth. */
  async chargeTokens(input: GoalTokenChargeInput): Promise<GoalTokenChargeResult> {
    return this.write((tx) => chargeGoalTokenRequest(tx, this.nowMs(), input));
  }

  countTurnGraceRequests(turnId: string): number {
    return countTurnGraceRequests(this.db, turnId);
  }

  /** Turns that sent a request for this Goal (durable Goal Turn membership). */
  listGoalTurnIds(goalId: string): readonly string[] {
    return listGoalRequestTurnIds(this.db, goalId);
  }

  /** Most recent single physical attempt's prompt occupancy (`input + cacheRead + cacheWrite`). */
  readLatestPromptTokens(goalId: string): number | undefined {
    return (
      this.latestAttemptPromptTokens.get(goalId) ?? readLatestGoalPromptTokens(this.db, goalId)
    );
  }

  private write<T>(mutation: (tx: AppDb) => T): Promise<T> {
    return runWithWriteLock(this.db, mutation);
  }
}

function activeAtEpoch(goalId: string, expectedEpoch: number) {
  return and(
    eq(goals.goalId, goalId),
    eq(goals.updatedAtMs, expectedEpoch),
    eq(goals.status, 'active'),
  );
}
