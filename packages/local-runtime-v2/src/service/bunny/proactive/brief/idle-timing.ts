import { finiteNonNegativeMs } from './brief-messages.js';

export const BRIEF_MAX_LOOKBACK_MS = 48 * 3_600_000;
export const IDLE_BRIEF_AWAY_THRESHOLD_MS = 3_600_000;

/** The away time, the start of what no brief covered, and the minutes since the last brief. */
export function resolveIdleBriefTiming(
  payload: Readonly<Record<string, unknown>>,
  nowMs: number,
): {
  readonly returnedAtMs: number;
  readonly awayMinutes: number;
  readonly sinceMs: number;
  readonly minutesSinceLastBrief: number | undefined;
} {
  const returnedAtMs = finiteNonNegativeMs(payload['returnedAtMs']) ?? nowMs;
  const awayStartMs =
    finiteNonNegativeMs(payload['awayStartMs']) ??
    finiteNonNegativeMs(payload['leftAtMs']) ??
    Math.max(0, returnedAtMs - IDLE_BRIEF_AWAY_THRESHOLD_MS);
  const sinceMs =
    finiteNonNegativeMs(payload['sinceMs']) ??
    Math.max(awayStartMs, returnedAtMs - BRIEF_MAX_LOOKBACK_MS);
  const previousBriefAtMs = finiteNonNegativeMs(payload['previousLastBriefAtMs']) ?? 0;
  return {
    returnedAtMs,
    awayMinutes: Math.max(1, Math.round((returnedAtMs - awayStartMs) / 60_000)),
    sinceMs,
    minutesSinceLastBrief:
      previousBriefAtMs > 0 && previousBriefAtMs <= returnedAtMs
        ? Math.round((returnedAtMs - previousBriefAtMs) / 60_000)
        : undefined,
  };
}
