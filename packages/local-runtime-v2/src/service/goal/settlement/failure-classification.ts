import { ProtocolErrorCode } from '@mavis/protocol';
import { LLM_ERROR_CODES } from '@mavis/shared/llm-error-classifier';

import type { ThreadGoalFailureClass } from '@mavis/goal';

export interface ThreadGoalFailureInput {
  readonly code?: number | string;
  readonly message?: string;
  readonly details?: unknown;
}

/**
 * Collapse transport/provider failures into the bounded Goal settlement
 * catalog. Raw provider text is used only for classification and is never
 * persisted as a Goal status reason.
 */
export function classifyThreadGoalFailure(
  input: ThreadGoalFailureInput | undefined,
): ThreadGoalFailureClass {
  const code = Number(input?.code);
  const message = `${input?.message ?? ''} ${input?.details ?? ''}`.trim().toLowerCase();
  if (isProviderQuotaFailure(code, message)) return 'provider_quota';
  if (isRateLimitFailure(code, message)) return 'rate_limit';
  if (isSafetyFailure(code, message)) return 'safety';
  if (isRetryableInfraFailure(code, message)) return 'infra_retryable';
  return 'unknown';
}

const PROVIDER_QUOTA_CODES: ReadonlySet<number> = new Set([
  LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED,
  LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED,
]);
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
  LLM_ERROR_CODES.LLM_RATE_LIMITED,
  LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED,
  429,
]);
const RETRYABLE_INFRA_CODES: ReadonlySet<number> = new Set([
  ProtocolErrorCode.TIMEOUT,
  ProtocolErrorCode.RUNTIME_UNAVAILABLE,
  ProtocolErrorCode.INTERNAL,
  ProtocolErrorCode.SAFETY_UNAVAILABLE,
  LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
  LLM_ERROR_CODES.LLM_CLUSTER_OVERLOADED,
]);

/**
 * Structured provider-quota code check shared with Goal verifier child
 * runs, which must not infer quota exhaustion from free-form text.
 */
export function isProviderQuotaErrorCode(code: number | string | undefined): boolean {
  if (code === undefined) return false;
  const numeric = typeof code === 'number' ? code : Number(String(code).trim());
  return Number.isFinite(numeric) && PROVIDER_QUOTA_CODES.has(numeric);
}

/** Main-turn transport failures also fall back to provider error text when no structured code is mapped. */
function isProviderQuotaFailure(code: number, message: string): boolean {
  return (
    isProviderQuotaErrorCode(code) ||
    /\b(?:quota|credits? exhausted|insufficient (?:balance|credits?)|usage limit)\b/u.test(message)
  );
}

function isRateLimitFailure(code: number, message: string): boolean {
  return (
    RATE_LIMIT_CODES.has(code) ||
    /\b(?:rate limit|rate_limited|too many requests|tpm|rpm)\b/u.test(message)
  );
}

function isSafetyFailure(code: number, message: string): boolean {
  return (
    code === ProtocolErrorCode.SAFETY_SENSITIVE ||
    /\b(?:content[_ -]?filter|safety sensitive|sensitive content|policy violation)\b/u.test(message)
  );
}

function isRetryableInfraFailure(code: number, message: string): boolean {
  return (
    RETRYABLE_INFRA_CODES.has(code) ||
    (code >= 500 && code <= 599) ||
    /\b(?:timeout|timed out|network|upstream|overload|temporar(?:y|ily) unavailable)\b/u.test(
      message,
    )
  );
}
