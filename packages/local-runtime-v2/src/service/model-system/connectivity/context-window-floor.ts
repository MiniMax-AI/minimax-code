/**
 * Minimum context window (in tokens) required for a conversation model.
 *
 * Below `reserveTokens (16,384) + safetyMarginTokens (2,048) = 18,432`,
 * `resolveCompactionTokenBudget` clamps `providerInputLimit` to 1 token.
 * Reserving room for the system prompt, tool definitions, and protected turn
 * skeleton (`H_min`) sets the operational floor at 32,000 tokens (decimal 32K,
 * matching the product's `400K = 400_000` display convention while accepting `32_768`).
 */
export const MIN_MODEL_CONTEXT_WINDOW = 32_000;

export const MODEL_CONTEXT_WINDOW_TOO_SMALL_CODE = 'MODEL_CONTEXT_WINDOW_TOO_SMALL';

const MIN_SUGGESTED_K_BASE = 32;
const MAX_SUGGESTED_K_BASE = 4_096;
const MIN_SUGGESTED_M_BASE = 1;
const MAX_SUGGESTED_M_BASE = 10;

export interface ContextWindowUnitTypoSuggestion {
  readonly shorthand: string;
  readonly suggested: number;
}

/**
 * Infers a `K` or `M` unit typo from a small raw integer (for example `400` -> `400K` / `400000`,
 * or `1` -> `1M` / `1000000`) when the expanded value meets `MIN_MODEL_CONTEXT_WINDOW`.
 */
export function suggestContextWindowFromUnitTypo(
  current: number,
): ContextWindowUnitTypoSuggestion | undefined {
  if (!Number.isSafeInteger(current) || current <= 0) return undefined;
  if (current >= MIN_SUGGESTED_K_BASE && current <= MAX_SUGGESTED_K_BASE) {
    return { shorthand: `${current}K`, suggested: current * 1_000 };
  }
  if (current >= MIN_SUGGESTED_M_BASE && current <= MAX_SUGGESTED_M_BASE) {
    return { shorthand: `${current}M`, suggested: current * 1_000_000 };
  }
  return undefined;
}

export function formatModelContextWindowTooSmallMessage(current: number): string {
  const suggestion = suggestContextWindowFromUnitTypo(current);
  const code = `${MODEL_CONTEXT_WINDOW_TOO_SMALL_CODE}:${current}`;
  if (suggestion) {
    return `[${code}] Configured model context window (${current} tokens) is too small for conversation. If you meant ${suggestion.shorthand}, set it to ${suggestion.suggested} in model settings.`;
  }
  return `[${code}] Configured model context window (${current} tokens) is too small for conversation. Update it to the actual token count in model settings.`;
}

export class ModelContextWindowTooSmallError extends Error {
  readonly contextWindow: number;
  readonly publicFailure: { readonly code: string; readonly message: string };

  constructor(contextWindow: number) {
    const message = formatModelContextWindowTooSmallMessage(contextWindow);
    super(message);
    this.name = 'ModelContextWindowTooSmallError';
    this.contextWindow = contextWindow;
    this.publicFailure = {
      code: `${MODEL_CONTEXT_WINDOW_TOO_SMALL_CODE}:${contextWindow}`,
      message,
    };
  }
}
