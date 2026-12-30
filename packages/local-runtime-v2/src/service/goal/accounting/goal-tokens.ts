/**
 * Token arithmetic shared by every path that charges a Goal: the request
 * ledger (Goal main execution) and the token charges of requests outside it
 * (automatic compaction, sub-sessions, the subagent verifier).
 *
 * A Goal is metered under one accounting for its whole life
 * (`token_accounting_version`). Legacy Goals (version 1) count input + output;
 * full-usage Goals (version 2) count input + cache write + cache read +
 * output, the four parts pi-ai normalizes disjointly, summed directly, and
 * keep each part.
 */

import { isFirstPartyMinimaxMessagesRoute } from '@mavis/config';
import { eq, sql } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import {
  FULL_USAGE_TOKEN_ACCOUNTING,
  localRuntimeV2Goals as goals,
} from '../../../infra/db/schema/goal.js';

/** One attempt's receipt, as `withLLMRetry` reports it. */
export interface GoalAttemptReceipt {
  readonly outcome: 'success' | 'error' | 'abort';
  readonly usage?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  };
  readonly usageComplete: boolean;
  /** The protocol and provider the response came back through. */
  readonly route?: { readonly api: string; readonly provider: string };
}

export interface GoalTokenParts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface GoalRequestUsage extends GoalTokenParts {
  readonly incomplete: boolean;
  /**
   * An attempt with usage came back through a route that never reports cache
   * writes separately: its `cacheWrite` is not a measurement (see
   * `reportsCacheWrite`).
   */
  readonly cacheWriteUnreported: boolean;
}

export type GoalTokenAccounting = 'legacy' | 'full';

/** The accounting a Goal is metered under, or `undefined` when the Goal is gone. */
export function readGoalTokenAccounting(
  db: AppDb,
  goalId: string,
): GoalTokenAccounting | undefined {
  const row = db
    .select({ version: goals.tokenAccountingVersion })
    .from(goals)
    .where(eq(goals.goalId, goalId))
    .get();
  if (!row) return undefined;
  return row.version === FULL_USAGE_TOKEN_ACCOUNTING ? 'full' : 'legacy';
}

/**
 * MiniMax's first-party Messages route counts the tokens it writes to the
 * cache as input and always reports a cache write of 0, so on that route the
 * 0 says nothing. Every other route reports the cache write it made.
 */
function reportsCacheWrite(route: GoalAttemptReceipt['route']): boolean {
  return route === undefined || !isFirstPartyMinimaxMessagesRoute(route.api, route.provider);
}

/** Tokens a request's usage is worth under one accounting. */
export function countedTokens(accounting: GoalTokenAccounting, usage: GoalTokenParts): number {
  return accounting === 'full'
    ? usage.input + usage.cacheWrite + usage.cacheRead + usage.output
    : usage.input + usage.output;
}

/**
 * Sum every attempt's known usage. A sent attempt whose usage is unknown marks
 * the request incomplete, however it ended; missing usage is never read as
 * zero consumption. Unknown means, for a legacy Goal, no input or output
 * reported, or a partial report; for a full-usage Goal, also any attempt that
 * ended in `error` or `abort` (it reported only what arrived before it ended)
 * and an attempt whose four parts are all zero. A request that only read from
 * the cache reported real usage.
 */
export function sumAttemptUsage(
  accounting: GoalTokenAccounting,
  attempts: readonly GoalAttemptReceipt[],
): GoalRequestUsage {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let incomplete = false;
  let cacheWriteUnreported = false;
  for (const attempt of attempts) {
    const usage = attempt.usage;
    if (usage && !reportsCacheWrite(attempt.route)) cacheWriteUnreported = true;
    const parts = {
      input: tokenCount(usage?.input),
      output: tokenCount(usage?.output),
      cacheRead: tokenCount(usage?.cacheRead),
      cacheWrite: tokenCount(usage?.cacheWrite),
    };
    input += parts.input;
    output += parts.output;
    cacheRead += parts.cacheRead;
    cacheWrite += parts.cacheWrite;
    if (accounting === 'full') {
      if (!attempt.usageComplete || attempt.outcome !== 'success') incomplete = true;
    } else if (!attempt.usageComplete && usage) {
      incomplete = true;
    }
    if (countedTokens(accounting, parts) === 0) incomplete = true;
  }
  return { input, output, cacheRead, cacheWrite, incomplete, cacheWriteUnreported };
}

/**
 * Charge a Goal the growth of one request's usage over what was already
 * applied, in the caller's transaction. Returns the tokens newly counted. A
 * full-usage Goal charged any request whose cache write was unreported keeps
 * that mark for good: its cache write total is no longer a measurement.
 */
export function chargeGoalTokens(
  db: AppDb,
  charge: {
    readonly goalId: string;
    readonly accounting: GoalTokenAccounting;
    readonly applied: GoalTokenParts;
    readonly usage: GoalTokenParts & { readonly cacheWriteUnreported?: boolean };
  },
): number {
  const { goalId, accounting, applied, usage } = charge;
  const growth = {
    input: Math.max(0, usage.input - applied.input),
    output: Math.max(0, usage.output - applied.output),
    cacheRead: Math.max(0, usage.cacheRead - applied.cacheRead),
    cacheWrite: Math.max(0, usage.cacheWrite - applied.cacheWrite),
  };
  const tokens = countedTokens(accounting, growth);
  if (tokens <= 0) return 0;
  db.update(goals)
    .set(
      accounting === 'full'
        ? {
            tokensUsed: sql`${goals.tokensUsed} + ${tokens}`,
            inputTokens: sql`${goals.inputTokens} + ${growth.input}`,
            cacheWriteTokens: sql`${goals.cacheWriteTokens} + ${growth.cacheWrite}`,
            cacheReadTokens: sql`${goals.cacheReadTokens} + ${growth.cacheRead}`,
            outputTokens: sql`${goals.outputTokens} + ${growth.output}`,
            ...(usage.cacheWriteUnreported ? { cacheWriteUnreported: true } : {}),
          }
        : { tokensUsed: sql`${goals.tokensUsed} + ${tokens}` },
    )
    .where(eq(goals.goalId, goalId))
    .run();
  return tokens;
}

function tokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
