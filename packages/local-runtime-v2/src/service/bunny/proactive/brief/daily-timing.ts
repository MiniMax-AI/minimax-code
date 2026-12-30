import type { BunnyProactiveBriefState } from '../../../../infra/db/bunny-store.js';

export const DAILY_BRIEF_IDLE_THRESHOLD_MS = 8 * 3_600_000;
/** @internal */
export const DAILY_BRIEF_COOLDOWN_MS = 24 * 3_600_000;

/**
 * The time gates every daily brief trigger shares: the user idle for 8h, 24h since the last daily
 * brief, and no retry before `dailyBriefRetryNotBeforeMs` after an undelivered brief Turn.
 * `lastActiveAtMs` is 0 when the user's last activity is unknown.
 */
export function dailyBriefTimingBlock(
  state: BunnyProactiveBriefState,
  lastActiveAtMs: number,
  nowMs: number,
): { readonly reason: string; readonly nextCheckAtMs?: number } | undefined {
  if (lastActiveAtMs <= 0 || nowMs - lastActiveAtMs < DAILY_BRIEF_IDLE_THRESHOLD_MS) {
    return {
      reason: 'active-within-8h',
      ...(lastActiveAtMs > 0
        ? { nextCheckAtMs: lastActiveAtMs + DAILY_BRIEF_IDLE_THRESHOLD_MS }
        : {}),
    };
  }
  const lastDaily = state.lastDailyBriefAtMs;
  if (lastDaily !== undefined && lastDaily > 0 && nowMs - lastDaily < DAILY_BRIEF_COOLDOWN_MS) {
    return { reason: 'daily-cooldown-24h', nextCheckAtMs: lastDaily + DAILY_BRIEF_COOLDOWN_MS };
  }
  const retryAt = state.dailyBriefRetryNotBeforeMs;
  if (retryAt !== undefined && nowMs < retryAt) {
    return { reason: 'undelivered-retry-wait', nextCheckAtMs: retryAt };
  }
  return undefined;
}

/** The earliest time the gates above can pass, for a user last active at `lastActiveAtMs` (> 0). */
export function dailyBriefDueAtMs(state: BunnyProactiveBriefState, lastActiveAtMs: number): number {
  const lastDaily = state.lastDailyBriefAtMs;
  return Math.max(
    lastActiveAtMs + DAILY_BRIEF_IDLE_THRESHOLD_MS,
    lastDaily !== undefined && lastDaily > 0 ? lastDaily + DAILY_BRIEF_COOLDOWN_MS : 0,
    state.dailyBriefRetryNotBeforeMs ?? 0,
  );
}
