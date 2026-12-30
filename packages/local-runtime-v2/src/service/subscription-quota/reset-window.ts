import type { SubscriptionQuotaResult } from './contracts.js';

type FiveHourQuotaResetSkipReason =
  | 'quota-not-applicable'
  | 'quota-unavailable'
  | 'weekly-window-exhausted'
  | 'five-hour-window-available'
  | 'reset-time-unavailable';

type FiveHourQuotaResetEvaluation =
  | { readonly kind: 'resume'; readonly delaySeconds: number }
  | { readonly kind: 'skip'; readonly reason: FiveHourQuotaResetSkipReason };

/**
 * Shared 5h Token Plan window reset evaluation used by both Desktop
 * `QuotaAutoResumeService` and Goal headerless builtin quota recovery.
 *
 * Only an exhausted 5h window whose 7-day weekly window is confirmed to still
 * have remaining share is eligible for automatic 5h reset continuation.
 */
export function evaluateFiveHourQuotaResetWindow(
  result: SubscriptionQuotaResult,
): FiveHourQuotaResetEvaluation {
  if (result.status === 'not-applicable') return { kind: 'skip', reason: 'quota-not-applicable' };
  if (result.status !== 'available') return { kind: 'skip', reason: 'quota-unavailable' };
  const { fiveHour, weekly } = result.windows;
  if (weekly.remainingPercent === 0) return { kind: 'skip', reason: 'weekly-window-exhausted' };
  if (weekly.remainingPercent === 'unknown') return { kind: 'skip', reason: 'quota-unavailable' };
  if (fiveHour.remainingPercent !== 0) {
    return { kind: 'skip', reason: 'five-hour-window-available' };
  }
  const delaySeconds = fiveHour.resetSeconds;
  if (typeof delaySeconds !== 'number' || !Number.isFinite(delaySeconds) || delaySeconds <= 0) {
    return { kind: 'skip', reason: 'reset-time-unavailable' };
  }
  return { kind: 'resume', delaySeconds };
}
