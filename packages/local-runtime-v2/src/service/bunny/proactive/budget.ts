import {
  estimateCharsToTokensCjkAware,
  resolveSegmentCompactionBudget,
} from '@mavis/context-manager';
import { resolveSegmentContextBudget } from '@mavis/shared/segment-context-budget';

export interface ProactiveModelWindowLimits {
  readonly contextWindow: number;
  readonly maxOutputTokens?: number;
}

export interface ProactiveContextEnvelope {
  /** E = contextWindow - outputReserve (via resolveSegmentContextBudget). */
  readonly effectiveWindow: number;
  /** Segment compaction synchronous hard line (~0.95E). */
  readonly hardLine: number;
  /** S = floor(0.6E). */
  readonly softLine: number;
}

const DEFAULT_FALLBACK_CONTEXT_WINDOW = 200_000;
const DEFAULT_FALLBACK_MAX_OUTPUT_TOKENS = 16_000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function estimateProactiveTokens(text: string): number {
  if (!text) return 0;
  return estimateCharsToTokensCjkAware(text);
}

export function resolveProactiveContextEnvelope(
  limits?: Partial<ProactiveModelWindowLimits>,
): ProactiveContextEnvelope {
  const contextWindow =
    typeof limits?.contextWindow === 'number' &&
    Number.isFinite(limits.contextWindow) &&
    limits.contextWindow > 0
      ? Math.trunc(limits.contextWindow)
      : DEFAULT_FALLBACK_CONTEXT_WINDOW;
  const maxOutputTokens =
    typeof limits?.maxOutputTokens === 'number' &&
    Number.isFinite(limits.maxOutputTokens) &&
    limits.maxOutputTokens > 0
      ? Math.trunc(limits.maxOutputTokens)
      : undefined;
  const foreground = resolveSegmentContextBudget({
    contextWindow,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  });
  const compaction = resolveSegmentCompactionBudget({
    contextWindow,
    configuredMaxOutputTokens: maxOutputTokens ?? DEFAULT_FALLBACK_MAX_OUTPUT_TOKENS,
    foreground,
  });
  return {
    effectiveWindow: foreground.effectiveWindow,
    hardLine: compaction.hardLine,
    softLine: foreground.softLine,
  };
}

/** Q_idle = clamp(floor(0.03 * E), 4_000, 16_000) tokens. */
export function computeIdleBriefQuotaTokens(effectiveWindow: number): number {
  const e = Math.max(0, Math.trunc(effectiveWindow));
  return clamp(Math.floor(0.03 * e), 4_000, 16_000);
}

/** Q_daily = clamp(floor(0.06 * E), 8_000, 36_000) tokens. */
export function computeDailyBriefQuotaTokens(effectiveWindow: number): number {
  const e = Math.max(0, Math.trunc(effectiveWindow));
  return clamp(Math.floor(0.06 * e), 8_000, 36_000);
}

/** Q_scan = clamp(floor(0.04 * E), 8_000, 24_000) tokens. */
export function computeProactiveScanQuotaTokens(effectiveWindow: number): number {
  const e = Math.max(0, Math.trunc(effectiveWindow));
  return clamp(Math.floor(0.04 * e), 8_000, 24_000);
}

export function computeAvailableRoomTokens(hardLine: number, usedTokens: number): number {
  const safeHard = Number.isFinite(hardLine) ? Math.max(0, Math.trunc(hardLine)) : 0;
  const safeUsed = Number.isFinite(usedTokens) ? Math.max(0, Math.trunc(usedTokens)) : 0;
  return Math.max(0, safeHard - safeUsed);
}
