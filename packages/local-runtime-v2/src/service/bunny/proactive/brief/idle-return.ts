import {
  readBunnyProactiveBriefState,
  type BunnyProactiveBriefState,
} from '../../../../infra/db/bunny-store.js';
import type {
  ViewportReturnOutcome,
  ViewportReturnSnapshotInput,
} from './brief-delivery-runtime.js';
import { listCompletedTasksForMainSession, type BriefFactsContext } from './brief-facts.js';
import { finiteNonNegativeMs, partitionIdleUnreadMessageIds } from './brief-messages.js';
import { BRIEF_MAX_LOOKBACK_MS, IDLE_BRIEF_AWAY_THRESHOLD_MS } from './idle-timing.js';

const CROSS_BRIEF_COOLDOWN_MS = 60 * 60_000;
const IDLE_BRIEF_MIN_UNREAD = 5;
const IDLE_BRIEF_MIN_COMPLETED_TASKS = 3;

/**
 * Where a return brief's absence and its content start.
 *
 * - `leftAtMs`: the leave this runtime stored. Every client reports its leaves here and a write
 *   keeps the later one, so it already is the latest leave any client reported. The returning
 *   client's own memory only fills in when nothing is stored, e.g. another client's return used it.
 * - `awayStartMs`: the last moment the user is known to have been with Bunny: `leftAtMs`, the
 *   previous return to Bunny from any client, and the last message or answer the user gave Bunny.
 * - `sinceMs`: where what no brief has covered yet starts: `awayStartMs`, or later when a brief
 *   (usually the timer's daily brief) went out while the user was away.
 */
export interface IdleReturnWindow {
  readonly leftAtMs: number;
  readonly awayStartMs: number;
  readonly sinceMs: number;
}

export function resolveIdleReturnWindow(input: {
  readonly persistedLeftAtMs: number | undefined;
  readonly clientLeftAtMs: number | undefined;
  readonly lastViewportReturnAtMs: number | undefined;
  readonly lastUserActiveAtMs: number;
  readonly lastBriefAtMs: number;
  readonly returnedAtMs: number;
}): IdleReturnWindow | undefined {
  const leftAtMs = [input.persistedLeftAtMs, input.clientLeftAtMs].find(
    (ms): ms is number => ms !== undefined && ms > 0,
  );
  if (leftAtMs === undefined) return undefined;
  const awayStartMs = Math.min(
    input.returnedAtMs,
    Math.max(leftAtMs, input.lastViewportReturnAtMs ?? 0, input.lastUserActiveAtMs),
  );
  const sinceMs = Math.min(
    input.returnedAtMs,
    Math.max(awayStartMs, input.lastBriefAtMs, input.returnedAtMs - BRIEF_MAX_LOOKBACK_MS),
  );
  return { leftAtMs, awayStartMs, sinceMs };
}

function isAwayLongEnough(
  window: IdleReturnWindow | undefined,
  returnedAtMs: number,
): window is IdleReturnWindow {
  return window !== undefined && returnedAtMs - window.awayStartMs >= IDLE_BRIEF_AWAY_THRESHOLD_MS;
}

/**
 * Checks a queued return brief once more before its Turn starts: activity the user gave Bunny
 * before coming back, recorded after the row was queued (or missed by an older build that stored
 * only the leave), shortens the absence. Activity after coming back does not: the brief covers the
 * absence, and a desktop message merges it into the user's own Turn anyway.
 */
export function staleIdleReturnReason(
  payload: Readonly<Record<string, unknown>>,
  lastUserActiveAtMs: number,
): string | undefined {
  const returnedAtMs = finiteNonNegativeMs(payload['returnedAtMs']);
  if (returnedAtMs === undefined) return undefined;
  const storedStart =
    finiteNonNegativeMs(payload['awayStartMs']) ?? finiteNonNegativeMs(payload['leftAtMs']) ?? 0;
  const activeBeforeReturn = lastUserActiveAtMs <= returnedAtMs ? lastUserActiveAtMs : 0;
  const awayStartMs = Math.max(storedStart, activeBeforeReturn);
  return returnedAtMs - awayStartMs < IDLE_BRIEF_AWAY_THRESHOLD_MS ? 'away-under-1h' : undefined;
}

/** Counts only what no brief has covered: results from `sinceMs` on, unread without brief replies. */
export function checkIdleReturnGates(input: {
  readonly ctx: BriefFactsContext;
  readonly mainSessionId: string;
  readonly window: IdleReturnWindow | undefined;
  readonly input: ViewportReturnSnapshotInput;
  readonly returnedAtMs: number;
  readonly hasOpenBrief: () => boolean;
}):
  | { readonly reason: string }
  | {
      readonly window: IdleReturnWindow;
      readonly unreadMessageIds: readonly string[];
      readonly unreadCount: number;
    } {
  const { ctx, mainSessionId, window, returnedAtMs } = input;
  const lastBriefAtMs = readBunnyProactiveBriefState(ctx.bunnyDb).lastBriefAtMs;
  if (lastBriefAtMs > 0 && returnedAtMs - lastBriefAtMs < CROSS_BRIEF_COOLDOWN_MS) {
    return { reason: 'brief-cooldown-60m' };
  }
  if (!isAwayLongEnough(window, returnedAtMs)) return { reason: 'away-under-1h' };
  if (input.hasOpenBrief()) return { reason: 'already-open-in-inbox' };

  const completed = listCompletedTasksForMainSession(
    ctx,
    mainSessionId,
    { startMs: window.sinceMs, endMs: returnedAtMs },
    ctx.deletedSpaceIds(),
  );
  const unread = partitionIdleUnreadMessageIds(ctx.db, ctx.bunnyDb, {
    mainSessionId,
    unreadMessageIds: input.input.unreadMessageIds.filter(
      (id) => typeof id === 'string' && id.trim().length > 0,
    ),
    sinceMs: window.sinceMs,
  });
  const unreadCount = Math.max(
    0,
    Math.trunc(input.input.openingUnreadCount || 0) - unread.coveredCount,
  );
  if (unreadCount < IDLE_BRIEF_MIN_UNREAD && completed.length < IDLE_BRIEF_MIN_COMPLETED_TASKS) {
    return { reason: 'below-unread-and-completed-thresholds' };
  }
  return { window, unreadMessageIds: unread.kept, unreadCount };
}

export function buildIdleReturnPayload(input: {
  readonly window: IdleReturnWindow;
  readonly unreadMessageIds: readonly string[];
  readonly returnedAtMs: number;
  readonly openingUnreadCount: number;
  readonly composerActive: boolean;
  readonly notBeforeMs: number;
  readonly previousState: BunnyProactiveBriefState;
}): Record<string, unknown> {
  return {
    kind: 'idle_task',
    leftAtMs: input.window.leftAtMs,
    awayStartMs: input.window.awayStartMs,
    sinceMs: input.window.sinceMs,
    returnedAtMs: input.returnedAtMs,
    openingUnreadCount: input.openingUnreadCount,
    unreadMessageIds: [...input.unreadMessageIds],
    composerActive: input.composerActive,
    enqueuedAtMs: input.returnedAtMs,
    initialNotBeforeMs: input.notBeforeMs,
    previousLastBriefAtMs: input.previousState.lastBriefAtMs,
    previousLastDailyBriefAtMs: input.previousState.lastDailyBriefAtMs ?? null,
  };
}

/** One runtime log line per return decision, enough to rebuild it from a feedback log bundle. */
export function viewportReturnLogFields(input: {
  readonly sessionId: string;
  readonly state: BunnyProactiveBriefState;
  readonly clientLeftAtMs: number | undefined;
  readonly window: IdleReturnWindow | undefined;
  readonly returnedAtMs: number;
  readonly openingUnreadCount: number;
  readonly unreadCount: number | undefined;
  readonly outcome: ViewportReturnOutcome;
}): Record<string, unknown> {
  return {
    event: 'bunny_proactive_viewport_return',
    sessionId: input.sessionId,
    persistedLeftAtMs: input.state.leftAtMs,
    clientLeftAtMs: input.clientLeftAtMs,
    leftAtMs: input.window?.leftAtMs,
    previousReturnAtMs: input.state.lastViewportReturnAtMs,
    lastUserActiveAtMs: input.state.lastUserActiveAtMs,
    lastBriefAtMs: input.state.lastBriefAtMs,
    awayStartMs: input.window?.awayStartMs,
    sinceMs: input.window?.sinceMs,
    returnedAtMs: input.returnedAtMs,
    openingUnreadCount: input.openingUnreadCount,
    ...(input.unreadCount !== undefined ? { unreadCount: input.unreadCount } : {}),
    ...input.outcome,
  };
}
