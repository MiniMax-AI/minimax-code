import { and, eq, gte, inArray, like, or, sql } from 'drizzle-orm';

import type { BunnyDb, BunnyTx } from '../../../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../../../infra/db/client.js';
import { bunnyAssignmentTaskEvents as assignmentTaskEvents } from '../../../../../infra/db/schema/bunny-store.js';
import { messageRows } from '../../../../../infra/db/schema/messages.js';
import { sessions } from '../../../../../infra/db/schema/sessions.js';
import { tokenUsage } from '../../../../../infra/db/schema/usage.js';
import { TASK_ROUND_ENDED, type TaskCloseStats } from '../events.js';
import { chunks } from './chunks.js';

type BunnyDbOrTx = BunnyDb | BunnyTx;

/** Sources of input typed by the person; agent, cron and system sources are not. */
const USER_TYPED_SOURCES = new Set([
  'api',
  'conversation-mutation',
  'miniapp',
  'code_review',
  'channel',
]);

export interface TaskTokenSnapshot {
  readonly totalTokens: number;
  readonly netTokens: number;
  readonly maxRowId: number;
  readonly cursorDelta?: number;
  readonly netCursorDelta?: number;
}

export function hasAssignmentOrigin(contextJson: string | null): boolean {
  if (!contextJson) return false;
  try {
    const context = JSON.parse(contextJson) as { origin?: { assignment?: unknown } } | null;
    return Boolean(context?.origin?.assignment);
  } catch {
    return false;
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function maxPositiveFinite(current: number, candidate: unknown): number {
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > current
    ? candidate
    : current;
}

function maxCursorValue(current: number | undefined, candidate: unknown): number | undefined {
  if (!isNonNegativeInteger(candidate)) return current;
  return current === undefined || candidate > current ? candidate : current;
}

function priorCloseBaseline(
  rows: readonly { readonly type: string; readonly payload: Record<string, unknown> }[],
): {
  readonly hasPriorClose: boolean;
  readonly hasLegacyCloseWithoutNet: boolean;
  readonly previousMaxTokens: number;
  readonly previousMaxNetTokens: number;
  readonly previousCursor?: number;
} {
  let hasPriorClose = false;
  let hasLegacyCloseWithoutNet = false;
  let previousMaxTokens = 0;
  let previousMaxNetTokens = 0;
  let previousCursor: number | undefined;
  for (const row of rows) {
    if (row.type !== 'task.closed') continue;
    hasPriorClose = true;
    if (typeof row.payload.netTotalTokens !== 'number') {
      hasLegacyCloseWithoutNet = true;
    }
    previousMaxTokens = maxPositiveFinite(previousMaxTokens, row.payload.totalTokens);
    previousMaxNetTokens = maxPositiveFinite(previousMaxNetTokens, row.payload.netTotalTokens);
    previousCursor = maxCursorValue(previousCursor, row.payload.tokenUsageCursor);
  }
  return {
    hasPriorClose,
    hasLegacyCloseWithoutNet,
    previousMaxTokens,
    previousMaxNetTokens,
    ...(previousCursor === undefined ? {} : { previousCursor }),
  };
}

function resolveNetTokenDelta(
  tokens: TaskTokenSnapshot,
  netTotalTokens: number,
  baseline: ReturnType<typeof priorCloseBaseline>,
): number | undefined {
  if (baseline.previousCursor !== undefined) {
    return tokens.netCursorDelta ?? tokens.cursorDelta ?? 0;
  }
  if (baseline.hasPriorClose && baseline.hasLegacyCloseWithoutNet) {
    return undefined;
  }
  return Math.max(0, netTotalTokens - baseline.previousMaxNetTokens);
}

/**
 * Rounds and user rounds are counted from the task's own round history in the
 * Bunny store; the user message count and cumulative token total come from the
 * shared database. `tokenDelta` sums rows inserted into `local_runtime_token_usage`
 * after the highest prior `tokenUsageCursor` (an AUTOINCREMENT primary key that
 * survives child-session deletion and turn rewind), falling back to the
 * non-negative difference over historical `totalTokens` only when upgrading
 * from legacy `task.closed` events written without a cursor.
 */
export function closeStats(
  db: BunnyDbOrTx,
  task: {
    readonly taskId: string;
    readonly openedAtMs: number;
    readonly readLocal?: (afterCursor?: number) => {
      readonly userMessages: number;
      readonly tokens: TaskTokenSnapshot;
    };
  },
): TaskCloseStats {
  const { taskId, openedAtMs, readLocal } = task;
  const rows = db
    .select({ type: assignmentTaskEvents.type, payload: assignmentTaskEvents.payload })
    .from(assignmentTaskEvents)
    .where(
      and(
        eq(assignmentTaskEvents.taskId, taskId),
        inArray(assignmentTaskEvents.type, [TASK_ROUND_ENDED, 'task.closed']),
      ),
    )
    .all();
  const rounds = rows.filter(({ type }) => type === TASK_ROUND_ENDED);
  const baseStats = {
    rounds: rounds.length,
    userTurns: rounds.filter(({ payload }) => payload.initiator === 'user').length,
    openedAtMs,
  };
  if (!readLocal) return baseStats;
  const baseline = priorCloseBaseline(rows);
  const { userMessages, tokens } = readLocal(baseline.previousCursor);
  const tokenDelta =
    baseline.previousCursor !== undefined
      ? (tokens.cursorDelta ?? 0)
      : Math.max(0, tokens.totalTokens - baseline.previousMaxTokens);
  const netTotalTokens = tokens.netTokens ?? tokens.totalTokens;
  const netTokenDelta = resolveNetTokenDelta(tokens, netTotalTokens, baseline);
  const tokenUsageCursor = Math.max(baseline.previousCursor ?? 0, tokens.maxRowId);
  return {
    ...baseStats,
    userMessages,
    totalTokens: tokens.totalTokens,
    netTotalTokens,
    tokenDelta,
    ...(netTokenDelta !== undefined ? { netTokenDelta } : {}),
    tokenUsageCursor,
  };
}

/**
 * Four-category token sum (input + cacheRead + cacheWrite + output) and net sum
 * (excluding cacheRead) recorded since `openedAtMs` across the task session and
 * its direct child sessions (`parent_session_id = task.sessionId`), plus the
 * monotonic maximum `local_runtime_token_usage.id` and optional post-cursor delta.
 */
export function taskTokenSnapshot(
  db: AppDb,
  task: {
    readonly sessionId: string;
    readonly openedAtMs: number;
    readonly afterCursor?: number;
  },
): TaskTokenSnapshot {
  const directChildIds = db
    .select({ sessionId: sessions.sessionId })
    .from(sessions)
    .where(eq(sessions.parentSessionId, task.sessionId))
    .all()
    .map((row) => row.sessionId);
  const scopedIds = [...new Set([task.sessionId, ...directChildIds])];
  const fourCols = sql`${tokenUsage.inputTokens} + ${tokenUsage.cacheReadTokens} + ${tokenUsage.cacheWriteTokens} + ${tokenUsage.outputTokens}`;
  const netCols = sql`${tokenUsage.inputTokens} + ${tokenUsage.cacheWriteTokens} + ${tokenUsage.outputTokens}`;
  let totalTokens = 0;
  let netTokens = 0;
  let maxRowId = 0;
  let cursorDelta = 0;
  let netCursorDelta = 0;
  for (const chunk of chunks(scopedIds)) {
    const row = db
      .select({
        total: sql<number>`coalesce(sum(${fourCols}), 0)`,
        netTotal: sql<number>`coalesce(sum(${netCols}), 0)`,
        maxId: sql<number>`coalesce(max(${tokenUsage.id}), 0)`,
        ...(task.afterCursor === undefined
          ? {}
          : {
              delta: sql<number>`coalesce(sum(case when ${tokenUsage.id} > ${task.afterCursor} then ${fourCols} else 0 end), 0)`,
              netDelta: sql<number>`coalesce(sum(case when ${tokenUsage.id} > ${task.afterCursor} then ${netCols} else 0 end), 0)`,
            }),
      })
      .from(tokenUsage)
      .where(and(inArray(tokenUsage.sessionId, chunk), gte(tokenUsage.timestamp, task.openedAtMs)))
      .get();
    totalTokens += Number(row?.total ?? 0);
    netTokens += Number(row?.netTotal ?? 0);
    maxRowId = Math.max(maxRowId, Number(row?.maxId ?? 0));
    if (task.afterCursor !== undefined) {
      cursorDelta += Number((row as { delta?: number } | undefined)?.delta ?? 0);
      netCursorDelta += Number((row as { netDelta?: number } | undefined)?.netDelta ?? 0);
    }
  }
  return {
    totalTokens,
    netTokens,
    maxRowId,
    ...(task.afterCursor === undefined ? {} : { cursorDelta, netCursorDelta }),
  };
}

/**
 * Messages the person typed into the task session since it opened, including
 * ones merged into a running turn. Messages carrying an assignment origin
 * (the assigner's create/send) and permission replies are not the person's.
 */
export function userMessageCount(
  db: AppDb,
  task: { readonly sessionId: string; readonly openedAtMs: number },
): number {
  return db
    .select({ context: messageRows.sourceContextJson })
    .from(messageRows)
    .where(
      and(
        eq(messageRows.sessionId, task.sessionId),
        eq(messageRows.role, 'user'),
        gte(messageRows.createdAtMs, task.openedAtMs),
        or(
          inArray(messageRows.source, [...USER_TYPED_SOURCES]),
          like(messageRows.source, 'channel:%'),
        ),
        sql`instr(${messageRows.dataJson}, '<permission-response>') = 0`,
      ),
    )
    .all()
    .filter(({ context }) => !hasAssignmentOrigin(context)).length;
}
