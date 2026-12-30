import {
  evaluateFiveHourQuotaResetWindow,
  type SubscriptionQuotaResult,
} from '../subscription-quota/index.js';
import {
  QUOTA_AUTO_RESUME_JITTER_MAX_MS,
  QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS,
  type QuotaAutoResumeDeleteReason,
  type QuotaAutoResumeMiniAppForgetReason,
  type QuotaAutoResumeModelSource,
  type QuotaAutoResumePlan,
  type QuotaAutoResumeSessionFacts,
  type QuotaAutoResumeSkipReason,
} from './contracts.js';

export const defaultQuotaAutoResumeTimers = {
  setTimeout: (handler: () => void, delayMs: number) => setTimeout(handler, delayMs),
  clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface ResolvedPlanModel {
  readonly modelName: string;
  readonly modelSource?: QuotaAutoResumeModelSource;
  readonly miniAppPluginId?: string;
  readonly isOpenBunnyTask?: boolean;
}

/**
 * What the account's own quota says about waiting for a reset.
 *
 * Only an exhausted 5h window whose weekly window still has room is worth
 * waiting for: the weekly window has no useful reset to schedule, and a
 * 5h window that still has quota means the limit error was a transient one.
 */
export type QuotaResetDecision =
  | { readonly kind: 'resume'; readonly delaySeconds: number }
  | { readonly kind: 'skip'; readonly reason: QuotaAutoResumeSkipReason };

export function decideQuotaResetResume(result: SubscriptionQuotaResult): QuotaResetDecision {
  return evaluateFiveHourQuotaResetWindow(result);
}

export function isQuotaWindowRestored(result: SubscriptionQuotaResult): boolean {
  if (result.status !== 'available') return false;
  const { fiveHour, weekly } = result.windows;
  return hasRemainingQuota(fiveHour.remainingPercent) && hasRemainingQuota(weekly.remainingPercent);
}

const FIVE_HOUR_WINDOW_SECONDS = 5 * 60 * 60;
const FIVE_HOUR_WINDOW_MS = FIVE_HOUR_WINDOW_SECONDS * 1000;
const CROSS_RESET_SETTLEMENT_GRACE_MS = 120_000;
const RESET_SECOND_ROUNDING_TOLERANCE_MS = 1_000;

function freshlyOpenedFiveHourWindowElapsedMs(result: SubscriptionQuotaResult): number | undefined {
  if (!isQuotaWindowRestored(result) || result.status !== 'available') return undefined;
  const resetSeconds = result.windows.fiveHour.resetSeconds;
  if (
    typeof resetSeconds !== 'number' ||
    !Number.isFinite(resetSeconds) ||
    resetSeconds <= 0 ||
    resetSeconds > FIVE_HOUR_WINDOW_SECONDS
  ) {
    return undefined;
  }
  const elapsedMs = FIVE_HOUR_WINDOW_MS - resetSeconds * 1000;
  return elapsedMs >= 0 && elapsedMs <= CROSS_RESET_SETTLEMENT_GRACE_MS ? elapsedMs : undefined;
}

/**
 * True when a Turn failed on product quota code 42212 just before the 5h window
 * rolled over, so by the time settlement reads `/remains` the new 5h window has
 * already opened (`remainingPercent > 0`, `resetSeconds` near 5h) and its derived
 * start instant falls within `[startedAtMs, nowMs]`.
 */
function didFiveHourWindowResetDuringTurn(
  result: SubscriptionQuotaResult,
  startedAtMs: number | undefined,
  nowMs: number,
): boolean {
  if (startedAtMs === undefined || !Number.isFinite(startedAtMs) || startedAtMs > nowMs) {
    return false;
  }
  const elapsedInNewWindowMs = freshlyOpenedFiveHourWindowElapsedMs(result);
  if (elapsedInNewWindowMs === undefined) return false;
  const windowStartMs = nowMs - elapsedInNewWindowMs;
  return (
    windowStartMs + RESET_SECOND_ROUNDING_TOLERANCE_MS >= startedAtMs &&
    windowStartMs <= nowMs + RESET_SECOND_ROUNDING_TOLERANCE_MS
  );
}

type PlannedQuotaArrivalWindow =
  | {
      readonly kind: 'plan';
      readonly nowMs: number;
      readonly resetAtMs: number;
      readonly jitterMs: number;
      readonly crossedResetWindow: boolean;
    }
  | { readonly kind: 'skip'; readonly reason: QuotaAutoResumeSkipReason };

function planQuotaArrivalWindow(input: {
  readonly quota: SubscriptionQuotaResult;
  readonly carriedAutoRetryCount: number | undefined;
  readonly startedAtMs: number | undefined;
  readonly nowMs: number;
  readonly random: () => number;
}): PlannedQuotaArrivalWindow {
  const decision = decideQuotaResetResume(input.quota);
  if (decision.kind === 'resume') {
    return {
      kind: 'plan',
      nowMs: input.nowMs,
      resetAtMs: input.nowMs + decision.delaySeconds * 1000,
      jitterMs: arrivalJitterMs(input.random),
      crossedResetWindow: false,
    };
  }
  const crossed =
    decision.reason === 'five-hour-window-available' &&
    input.carriedAutoRetryCount === undefined &&
    didFiveHourWindowResetDuringTurn(input.quota, input.startedAtMs, input.nowMs);
  if (!crossed) {
    return { kind: 'skip', reason: decision.reason };
  }
  return {
    kind: 'plan',
    nowMs: input.nowMs,
    resetAtMs: input.nowMs,
    jitterMs: 0,
    crossedResetWindow: true,
  };
}

/**
 * Resolves the arrival window for a quota-failed Turn. Whenever a first-time
 * (`carriedAutoRetryCount === undefined`) 42212 failure reads a cached `/remains`
 * sample that reports `five-hour-window-available` — whether from a pre-reset
 * cached positive percentage (`F-073332`) or a post-reset cached countdown
 * (`F-967354`) — refreshes once with `bypassCache: true` before deciding.
 */
export async function readPlannedQuotaArrival(input: {
  readonly readQuota: (options?: {
    readonly bypassCache?: boolean;
  }) => Promise<SubscriptionQuotaResult>;
  readonly carriedAutoRetryCount: number | undefined;
  readonly startedAtMs: number | undefined;
  readonly nowMs: () => number;
  readonly random: () => number;
}): Promise<PlannedQuotaArrivalWindow> {
  const initialQuota = await input.readQuota();
  const initialDecision = decideQuotaResetResume(initialQuota);
  if (initialDecision.kind === 'resume') {
    const nowMs = input.nowMs();
    return {
      kind: 'plan',
      nowMs,
      resetAtMs: nowMs + initialDecision.delaySeconds * 1000,
      jitterMs: arrivalJitterMs(input.random),
      crossedResetWindow: false,
    };
  }
  if (
    initialDecision.reason !== 'five-hour-window-available' ||
    input.carriedAutoRetryCount !== undefined
  ) {
    return { kind: 'skip', reason: initialDecision.reason };
  }
  const freshQuota = await input.readQuota({ bypassCache: true });
  return planQuotaArrivalWindow({
    quota: freshQuota,
    carriedAutoRetryCount: input.carriedAutoRetryCount,
    startedAtMs: input.startedAtMs,
    nowMs: input.nowMs(),
    random: input.random,
  });
}

function hasRemainingQuota(percent: number | 'unlimited' | 'unknown'): boolean {
  return percent === 'unlimited' || (typeof percent === 'number' && percent > 0);
}

export function isPersistedTransientRecheckPlan(plan: QuotaAutoResumePlan): boolean {
  return (
    plan.updatedAtMs > plan.interruptedAtMs &&
    plan.resumeAtMs - plan.updatedAtMs === QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS
  );
}

function shouldHoldDuePlansForConfirmation(
  duePlans: ReadonlyArray<{ readonly isMiniApp: boolean }>,
): boolean {
  return duePlans.length >= 2 || duePlans.some((entry) => entry.isMiniApp);
}

export function partitionDuePlansForDispatch<
  T extends { readonly isMiniApp: boolean; readonly isOpenBunnyTask?: boolean },
>(
  duePlans: readonly T[],
  hasPendingConfirmation: boolean,
): {
  readonly hold: readonly T[];
  readonly enqueue: readonly T[];
} {
  const openBunny = duePlans.filter((entry) => entry.isOpenBunnyTask === true);
  const rest = duePlans.filter((entry) => entry.isOpenBunnyTask !== true);
  if (rest.length === 0) return { hold: [], enqueue: openBunny };
  if (shouldHoldDuePlansForConfirmation(rest) || hasPendingConfirmation) {
    return { hold: rest, enqueue: openBunny };
  }
  return { hold: [], enqueue: [...openBunny, ...rest] };
}

export function arrivalJitterMs(random: () => number): number {
  const drawn = random();
  if (!Number.isFinite(drawn) || drawn <= 0) return 0;
  return Math.min(
    Math.floor(drawn * QUOTA_AUTO_RESUME_JITTER_MAX_MS),
    QUOTA_AUTO_RESUME_JITTER_MAX_MS - 1,
  );
}

export function isTerminalRescheduleSkip(reason: QuotaAutoResumeSkipReason): boolean {
  return reason === 'quota-not-applicable' || reason === 'weekly-window-exhausted';
}

export function describeQuotaAutoResumeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function evaluateSessionPlanningSkip(
  session: QuotaAutoResumeSessionFacts,
  startedAtMs: number | undefined,
  deactivated:
    | { readonly atMs: number; readonly reason: QuotaAutoResumeMiniAppForgetReason }
    | undefined,
  isMiniAppRunning: boolean,
): QuotaAutoResumeSkipReason | undefined {
  if (deactivated && (startedAtMs === undefined || startedAtMs <= deactivated.atMs)) {
    return deactivated.reason;
  }
  if (session.miniAppPluginId && !isMiniAppRunning) return 'miniapp-not-running';
  if (session.archived) return 'session-archived';
  if (session.bunnyAssignmentState === 'closed') return 'bunny-task-closed';
  if (session.parentSessionId && session.bunnyAssignmentState !== 'open') {
    return 'not-root-session';
  }
  return undefined;
}

export function evaluateSessionGuardDropReason(
  plan: QuotaAutoResumePlan,
  session: QuotaAutoResumeSessionFacts | undefined,
  options: { readonly canResumeMiniApp: boolean; readonly isBuiltinModel: boolean },
): QuotaAutoResumeDeleteReason | undefined {
  if (!session || session.archived) return 'guard-session';
  if (session.bunnyAssignmentState === 'closed') return 'bunny-task-closed';
  if (session.miniAppPluginId && !options.canResumeMiniApp) {
    return 'guard-miniapp-not-running';
  }
  if (session.modelName?.trim() !== plan.modelName || !options.isBuiltinModel) {
    return 'guard-model';
  }
  return undefined;
}
