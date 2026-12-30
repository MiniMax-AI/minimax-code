/**
 * Reads of the Goal request ledger: the accounting projection published on a
 * Goal and the per-Turn wrap-up count that the request barrier checks.
 */

import type { ThreadGoalRequestAccounting } from '@mavis/goal';

import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import { localRuntimeV2GoalRequests as requests } from '../../../infra/db/schema/goal.js';
import type { GoalAttemptReceipt } from './goal-tokens.js';
import type { GoalRequestKind } from './request-ledger.js';
import { goalTokenChargesIncomplete } from './token-charges.js';

/** Rows that occupy work budget: everything except a voided or discarded request. */
const OCCUPYING_PHASES = ['reserved', 'dispatching', 'settled', 'unresolved'] as const;

/**
 * Extract single-turn prompt occupancy (`input + cacheRead + cacheWrite`) from
 * the last physical attempt that reported prompt tokens, never summing across
 * retries.
 */
export function extractLastAttemptPromptTokens(
  attempts: readonly GoalAttemptReceipt[],
): number | undefined {
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const usage = attempts[index]?.usage;
    if (!usage) continue;
    const promptTokens =
      Math.max(0, Math.trunc(Number(usage.input) || 0)) +
      Math.max(0, Math.trunc(Number(usage.cacheRead) || 0)) +
      Math.max(0, Math.trunc(Number(usage.cacheWrite) || 0));
    if (Number.isFinite(promptTokens) && promptTokens > 0) return promptTokens;
  }
  return undefined;
}

/** The accounting projection of one Goal, from the ledger and its frozen legacy turns. */
export function readGoalRequestAccounting(
  db: AppDb,
  goalId: string,
  legacyTurns: number,
): ThreadGoalRequestAccounting {
  const rows = db
    .select({
      kind: requests.kind,
      phase: requests.phase,
      count: sql<number>`COUNT(*)`,
      incomplete: sql<number>`MAX(${requests.usageIncomplete})`,
    })
    .from(requests)
    .where(and(eq(requests.goalId, goalId), ne(requests.phase, 'voided')))
    .groupBy(requests.kind, requests.phase)
    .all();
  const count = (kind: GoalRequestKind | undefined, phases: readonly string[]) =>
    rows
      .filter((row) => (kind === undefined || row.kind === kind) && phases.includes(row.phase))
      .reduce((total, row) => total + Number(row.count), 0);
  const workRequests = count('work', ['settled']);
  const graceRequests = count('grace', ['settled']);
  const unknownRequests = count(undefined, ['unresolved']);
  return {
    version: 2,
    requestsUsed: workRequests + graceRequests + unknownRequests,
    workRequests,
    graceRequests,
    legacyTurns,
    reservedRequests: count(undefined, ['reserved', 'dispatching']),
    unknownRequests,
    // Requests charged outside the ledger (compaction, sub-sessions) count too.
    usageIncomplete:
      rows.some((row) => row.phase !== 'discarded' && Number(row.incomplete) > 0) ||
      goalTokenChargesIncomplete(db, goalId),
    workOccupied: legacyTurns + count('work', OCCUPYING_PHASES),
    goalTurns: legacyTurns + countWorkTurns(db, goalId),
  };
}

function countWorkTurns(db: AppDb, goalId: string): number {
  const row = db
    .select({ count: sql<number>`COUNT(DISTINCT ${requests.turnId})` })
    .from(requests)
    .where(
      and(
        eq(requests.goalId, goalId),
        eq(requests.kind, 'work'),
        inArray(requests.phase, OCCUPYING_PHASES),
      ),
    )
    .get();
  return Number(row?.count ?? 0);
}

/** Wrap-up requests of one Goal Turn that still occupy its wrap-up allowance. */
export function countTurnGraceRequests(db: AppDb, turnId: string): number {
  const row = db
    .select({ count: sql<number>`COUNT(*)` })
    .from(requests)
    .where(
      and(
        eq(requests.turnId, turnId),
        eq(requests.kind, 'grace'),
        inArray(requests.phase, OCCUPYING_PHASES),
      ),
    )
    .get();
  return Number(row?.count ?? 0);
}

/**
 * Every Turn that sent a ledger request for this Goal. A Goal Turn's id is
 * durable here, so it still identifies the Goal's own background work after
 * the in-memory Turn history is gone (for example after a restart).
 */
export function listGoalRequestTurnIds(db: AppDb, goalId: string): string[] {
  return db
    .selectDistinct({ turnId: requests.turnId })
    .from(requests)
    .where(eq(requests.goalId, goalId))
    .all()
    .map((row) => row.turnId);
}

/**
 * Durable fallback for single-turn prompt fill (`input + cacheRead + cacheWrite`)
 * after a restart. Ledger token columns sum physical retries (`attempts > 1`)
 * for billing, so only single-attempt rows (`attempts <= 1`) represent an exact
 * single-request prompt window occupancy.
 */
export function readLatestGoalPromptTokens(db: AppDb, goalId: string): number | undefined {
  const latest = db
    .select({
      turnId: requests.turnId,
      attempts: requests.attempts,
      inputTokens: requests.inputTokens,
      cacheReadTokens: requests.cacheReadTokens,
      cacheWriteTokens: requests.cacheWriteTokens,
    })
    .from(requests)
    .where(and(eq(requests.goalId, goalId), eq(requests.phase, 'settled')))
    .orderBy(desc(requests.updatedAtMs), desc(requests.createdAtMs), desc(requests.requestId))
    .limit(1)
    .get();
  if (!latest) return undefined;
  const target =
    Number(latest.attempts ?? 1) <= 1
      ? latest
      : db
          .select({
            turnId: requests.turnId,
            attempts: requests.attempts,
            inputTokens: requests.inputTokens,
            cacheReadTokens: requests.cacheReadTokens,
            cacheWriteTokens: requests.cacheWriteTokens,
          })
          .from(requests)
          .where(
            and(
              eq(requests.goalId, goalId),
              eq(requests.turnId, latest.turnId),
              eq(requests.phase, 'settled'),
              sql`${requests.attempts} <= 1`,
            ),
          )
          .orderBy(desc(requests.updatedAtMs), desc(requests.createdAtMs), desc(requests.requestId))
          .limit(1)
          .get();
  if (!target) return undefined;
  const total =
    Number(target.inputTokens ?? 0) +
    Number(target.cacheReadTokens ?? 0) +
    Number(target.cacheWriteTokens ?? 0);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}
