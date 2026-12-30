/**
 * Shared LLM error classifier — single source of truth for both daemon
 * (`runtime=llm-client`, `runtime=Vercel` finishStep) and the legacy local runtime
 * plugin (`finish-step` / `error` events).
 *
 * Why shared instead of two parallel copies:
 *   • The metric label `error_reason` on `llm_call_total` and
 *     `tool_call_total` consumes a fixed bounded enum. If daemon and
 *     plugin classify the same error differently, we get two different
 *     time series for the same incident — Grafana dashboards break.
 *   • The plugin only sees the post-SDK normalised shape (a plain
 *     `{ statusCode, errorMessage, finishReason }` triple) while the daemon
 *     sees the raw thrown value (often `APICallError` or a `DOMException`).
 *     Both inputs collapse into the same enum here.
 *
 * Adding a new bucket: append to `LLM_ERROR_REASONS`, update the matching
 * branch in `classifyLLMError`, and bump the
 * `metrics-runtime.test.ts > schema enum sync` snapshot if needed.
 *
 * Local resource exhaustion (`local-resource-errors.ts`) is not a reason:
 * retry decisions, protocol codes and retry events never carry it. Only the
 * failure metrics read it, through {@link toLLMFailureErrorKind}.
 */

import { parseByokErrorAttribution } from './byok-error-attribution.js';
import {
  ABORT_MESSAGE_RE,
  CHROMIUM_NETWORK_MESSAGE_RE,
  CHROMIUM_TIMEOUT_MESSAGE_RE,
  classifyLLMRequestRejectionMessage,
  classifyQuotaSignalFromMessage,
  CONNECTION_ERROR_MESSAGE_RE,
  inferMiniMaxGatewayQuotaErrorCode,
  isClassifiedErrorStatusCode,
  isLLMContextOverflowMessage,
  isLLMGoogleDeterministicToolStopMessage,
  isLLMGoogleMalformedResponseMessage,
  isLLMHttpTimeoutSignal,
  isLLMImageLimitMessage,
  isLLMIncompleteStreamMessage,
  isLLMProviderRefusalMessage,
  isLLMTpmRateLimitMessage,
  isLLMTransportNetworkCode,
  isLLMTransportNetworkSignal,
  isLLMTransportTimeoutCode,
  isLLMTransportTimeoutSignal,
  isLLMUsageLimitUpstreamStatusCode,
  LLM_CREDITS_EXHAUSTED_NUMERIC_CODE_RE,
  LLM_ERROR_CODES,
  LLM_ERROR_STATUS_CODES,
  LLM_IMAGE_LIMIT_MESSAGE_RE,
  LLM_INVALID_ARGUMENT_MESSAGE_RE,
  LLM_INVALID_REQUEST_MESSAGE_RE,
  LLM_MEDIA_CONTENT_REJECTION_MESSAGE_RES,
  LLM_MEDIA_COUNT_LIMIT_MESSAGE_RE,
  LLM_OVERLOADED_KEYWORD_RE,
  LLM_REQUEST_TOO_LARGE_MESSAGE_RES,
  LLM_STREAM_INTERVAL_TIMEOUT_MESSAGE_RE,
  LLM_STREAM_SOCKET_CLOSED_CODES,
  LLM_TIMEOUT_UPSTREAM_STATUS_CODE,
  LLM_TIMEOUT_UPSTREAM_STATUS_CODE_RE,
  LLM_TPM_RATE_LIMIT_MESSAGE_CODES,
  LLM_TRANSIENT_SERVER_ERROR_TYPE_RE,
  LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_RE,
  mapUpstreamHttpError,
  MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODE_SET,
  MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODES,
  MINIMAX_INSUFFICIENT_BALANCE_CODE,
  MINIMAX_TOKEN_PLAN_LIMIT_CODE,
  parseLLMMediaCountLimitMessage,
  SAFE_NETWORK_CODES,
  STREAM_DISCONNECT_MESSAGE_RE,
  TRANSIENT_NETWORK_MESSAGE_RE,
  TRANSIENT_TIMEOUT_MESSAGE_RE,
  UPSTREAM_STATUS_CODE_MAP,
  type ClassifiedErrorStatusCode,
  type LLMErrorStatusCode,
} from './llm-error-patterns.js';
import {
  classifyLocalResourceError,
  type LocalResourceErrorKind,
} from './local-resource-errors.js';

export {
  classifyLLMRequestRejectionMessage,
  inferMiniMaxGatewayQuotaErrorCode,
  isLLMContextOverflowMessage,
  isLLMGoogleDeterministicToolStopMessage,
  isLLMGoogleMalformedResponseMessage,
  isLLMImageLimitMessage,
  isLLMProviderRefusalMessage,
  isLLMTpmRateLimitMessage,
  LLM_ERROR_CODES,
  LLM_ERROR_STATUS_CODES,
  LLM_TPM_RATE_LIMIT_MESSAGE_CODES,
  mapUpstreamHttpError,
  MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODES,
  MINIMAX_INSUFFICIENT_BALANCE_CODE,
  MINIMAX_TOKEN_PLAN_LIMIT_CODE,
  parseLLMMediaCountLimitMessage,
  UPSTREAM_STATUS_CODE_MAP,
  type ClassifiedErrorStatusCode,
  type LLMErrorStatusCode,
};

export const LLM_ERROR_REASONS = [
  'abort',
  'timeout',
  'rate_limited',
  'tpm_rate_limited',
  'usage_limit',
  'credits_exhausted',
  'auth',
  'bad_request',
  'not_found',
  'content_filter',
  'server_error',
  'overloaded',
  'network',
  'empty_response',
  /** The reply was cut because it kept repeating itself (agent-core's loop guard). */
  'reply_loop',
  'unknown',
  'length',
] as const;
export type LLMErrorReason = (typeof LLM_ERROR_REASONS)[number];
export type LLMMetricErrorKind = LLMErrorReason;

export const LLM_RETRY_REASONS = [
  'timeout',
  'network',
  'rate_limited',
  'tpm_rate_limited',
  'overloaded',
  'server_error',
] as const;
export type LLMRetryReason = (typeof LLM_RETRY_REASONS)[number];

/** A retry caused by the connection itself (no answer or a broken transport), not by the provider's verdict. */
export function isLLMTransportRetryReason(reason: LLMRetryReason | LLMMetricErrorKind): boolean {
  return reason === 'network' || reason === 'timeout';
}

export type LLMRetryDecision =
  | { retryable: true; reason: LLMRetryReason }
  | { retryable: false; reason: LLMMetricErrorKind };

export type LLMErrorSignal =
  | 'usage_limit'
  | 'credits_exhausted'
  | 'tpm_rate_limit'
  | 'content_filter'
  | 'refusal'
  | 'network'
  | 'overloaded'
  | 'server_error'
  | 'empty_response'
  | 'length'
  | 'image_limit'
  | 'invalid_request'
  | 'invalid_argument'
  | 'request_too_large'
  | 'context_overflow'
  | 'incomplete_stream'
  | 'stream_interval_timeout'
  | 'stream_socket_closed';

export interface LLMErrorFacts {
  explicitAbort: boolean;
  timeout: boolean;
  /** Local resource the failed call ran out of, from the system error code. */
  localResource?: LocalResourceErrorKind;
  httpStatus?: number;
  structuredHttpStatus?: number;
  upstreamStatusCode?: number;
  providerMessageCode?: number;
  existingProtocolCode?: number;
  transportNetworkCode?: boolean;
  signals: ReadonlySet<LLMErrorSignal>;
}

export interface LLMErrorInput {
  raw?: unknown;
  /**
   * The error a provider reported through `onProviderError` when it encoded
   * the failure into the final message. Read only when `raw` is absent, and
   * only for its system error code, so no other classification changes.
   */
  providerError?: unknown;
  finishReason?: string;
  errorMessage?: string;
  statusCode?: number;
  explicitAbort?: boolean;
}

export interface NormalizedLLMError {
  facts: LLMErrorFacts;
  sanitizedMessage?: string;
}

export interface LLMProtocolClassification {
  code: number;
  message?: string;
}

const EMPTY_FACTS = (): LLMErrorFacts => ({
  explicitAbort: false,
  timeout: false,
  signals: new Set<LLMErrorSignal>(),
});

/**
 * 已输出后可以安全重发的临时流中断证据，只用既有 signal，不新增宽松匹配：
 * - `stream_interval_timeout` — 上游「输出分片间隔超时」（715 known shape）；
 * - `stream_socket_closed` — 传输层 typed code `UND_ERR_SOCKET`（连接中途断开）；
 * - `network` — 明确的传输层中断（ECONNRESET / socket 错误 / fetch failed）；
 * - `incomplete_stream` — provider 流在没有 stop_reason 的情况下截断；
 * - `facts.timeout` — provider 或本地 watchdog 判定的流超时。
 * 普通 unknown 错误没有任何一条，保持 fail closed。
 */
const RECOVERABLE_STREAM_INTERRUPTION_SIGNALS = [
  'stream_interval_timeout',
  'stream_socket_closed',
  'network',
  'incomplete_stream',
  'overloaded',
] as const satisfies readonly LLMErrorSignal[];

/** 出现任一即视为确定性拒绝，断流恢复必须让位（额度/参数/大小/上下文/安全）。 */
const DETERMINISTIC_STREAM_RECOVERY_SIGNALS = [
  'usage_limit',
  'credits_exhausted',
  'content_filter',
  'refusal',
  'image_limit',
  'invalid_request',
  'invalid_argument',
  'request_too_large',
  'context_overflow',
] as const satisfies readonly LLMErrorSignal[];

/** Best-effort, bounded and no-throw extraction of stable LLM error facts. */
export function normalizeLLMError(input: LLMErrorInput): NormalizedLLMError {
  try {
    const facts = EMPTY_FACTS();
    const signals = facts.signals as Set<LLMErrorSignal>;
    facts.explicitAbort = input.explicitAbort === true || input.finishReason === 'aborted';
    if (input.finishReason === 'length') signals.add('length');
    if (input.finishReason === 'content-filter' || input.finishReason === 'content_filter') {
      signals.add('content_filter');
    }

    const localResource = classifyLocalResourceError(
      input.raw !== undefined ? input.raw : input.providerError,
    );
    if (localResource) facts.localResource = localResource;

    const extracted = safeExtract(input.raw);
    const structuredHttpStatus = preferSpecificHttpStatus(
      validErrorHttpStatus(input.statusCode),
      extracted.httpStatus,
    );
    if (structuredHttpStatus !== undefined) {
      facts.structuredHttpStatus = structuredHttpStatus;
    }
    facts.httpStatus = structuredHttpStatus;
    facts.upstreamStatusCode = preferUpstreamOrSpecificStatus(
      facts.upstreamStatusCode,
      extracted.upstreamStatusCode,
    );
    facts.providerMessageCode ??= extracted.providerMessageCode;
    const mergedExtractedCode = preferProtocolErrorCode(
      facts.existingProtocolCode,
      extracted.existingProtocolCode,
    );
    if (mergedExtractedCode !== undefined) facts.existingProtocolCode = mergedExtractedCode;
    facts.explicitAbort ||= extracted.explicitAbort === true;
    facts.timeout ||= extracted.timeout === true;
    if (extracted.network) signals.add('network');
    if (extracted.transportNetworkCode) facts.transportNetworkCode = true;
    if (extracted.socketClosed) signals.add('stream_socket_closed');
    const visibleMessage = extracted.message ?? input.errorMessage;
    if (
      isLLMProviderRefusalMessage(visibleMessage) ||
      isLLMProviderRefusalMessage(input.errorMessage)
    ) {
      const refusalMessage = isLLMProviderRefusalMessage(visibleMessage)
        ? visibleMessage
        : input.errorMessage;
      signals.add('refusal');
      signals.add('content_filter');
      return { facts, ...(refusalMessage ? { sanitizedMessage: refusalMessage } : {}) };
    }
    const legacy = extractLegacyMessageFacts(visibleMessage);
    const message = legacy.message ?? visibleMessage;
    if (isLLMIncompleteStreamMessage(visibleMessage)) {
      // Counts and millisecond timings in the diagnostics look like status codes
      // (429, 1008, 2066, ...); keep only the structural signal.
      signals.add('incomplete_stream');
      return { facts, ...(message ? { sanitizedMessage: message } : {}) };
    }
    if (
      isLLMGoogleDeterministicToolStopMessage(visibleMessage) ||
      isLLMGoogleDeterministicToolStopMessage(input.errorMessage)
    ) {
      const mergedLegacyCode = preferProtocolErrorCode(
        facts.existingProtocolCode,
        legacy.existingProtocolCode,
      );
      if (mergedLegacyCode !== undefined) facts.existingProtocolCode = mergedLegacyCode;
      signals.add('invalid_argument');
      return { facts, ...(message ? { sanitizedMessage: message } : {}) };
    }
    if (
      isLLMGoogleMalformedResponseMessage(visibleMessage) ||
      isLLMGoogleMalformedResponseMessage(input.errorMessage)
    ) {
      const mergedLegacyCode = preferProtocolErrorCode(
        facts.existingProtocolCode,
        legacy.existingProtocolCode,
      );
      if (mergedLegacyCode !== undefined) facts.existingProtocolCode = mergedLegacyCode;
      signals.add('network');
      applyNumericSignals(facts, signals);
      const confirmedStatus = effectiveStructuredHttpStatus(facts);
      if (
        confirmedStatus !== undefined &&
        confirmedStatus >= 400 &&
        confirmedStatus < 500 &&
        confirmedStatus !== 408 &&
        confirmedStatus !== 429
      ) {
        facts.timeout = false;
        signals.delete('network');
        signals.delete('stream_socket_closed');
      }
      return { facts, ...(message ? { sanitizedMessage: message } : {}) };
    }
    const explicitPrefix = preferSpecificHttpStatus(
      extracted.explicitPrefixHttpStatus,
      legacy.explicitPrefixHttpStatus,
    );
    const canPromotePrefixOverStructured =
      facts.structuredHttpStatus === undefined ||
      facts.structuredHttpStatus === 500 ||
      (facts.structuredHttpStatus >= 400 && facts.structuredHttpStatus < 500) ||
      legacy.fromByokAttribution === true ||
      explicitPrefix === 429 ||
      explicitPrefix === 529 ||
      isTerminalAuthOrCreditsHttpStatus(explicitPrefix);
    const confirmedLegacyHttpStatus = preferSpecificHttpStatus(
      legacy.structuredHttpStatus,
      canPromotePrefixOverStructured ? explicitPrefix : undefined,
    );
    const nextStructured = preferSpecificHttpStatus(
      facts.structuredHttpStatus,
      confirmedLegacyHttpStatus,
    );
    if (nextStructured !== undefined) facts.structuredHttpStatus = nextStructured;
    facts.httpStatus = preferSpecificHttpStatus(facts.httpStatus, confirmedLegacyHttpStatus);
    facts.httpStatus ??= legacy.httpStatus;
    facts.upstreamStatusCode = preferUpstreamOrSpecificStatus(
      facts.upstreamStatusCode,
      legacy.upstreamStatusCode,
    );
    const upstreamErrorHttp = validErrorHttpStatus(facts.upstreamStatusCode);
    if (upstreamErrorHttp !== undefined) {
      facts.httpStatus = preferSpecificHttpStatus(facts.httpStatus, upstreamErrorHttp);
      const promotedStructured = preferSpecificHttpStatus(
        facts.structuredHttpStatus,
        upstreamErrorHttp,
      );
      if (promotedStructured !== undefined) facts.structuredHttpStatus = promotedStructured;
    }
    if (
      facts.upstreamStatusCode !== undefined &&
      validHttpStatus(facts.upstreamStatusCode) !== undefined &&
      facts.httpStatus !== undefined
    ) {
      facts.upstreamStatusCode = preferSpecificHttpStatus(
        facts.upstreamStatusCode,
        facts.httpStatus,
      );
    }
    const mergedLegacyCode = preferProtocolErrorCode(
      facts.existingProtocolCode,
      legacy.existingProtocolCode,
    );
    if (mergedLegacyCode !== undefined) facts.existingProtocolCode = mergedLegacyCode;
    applyMessageSignals(message, facts, signals);
    // Payload extraction keeps only the inner `message`, which drops a JSON
    // `type` such as `invalid_request_error`; check the raw text for the two
    // deterministic-rejection signals as well.
    if (visibleMessage && visibleMessage !== message) {
      applyRawEnvelopeSignals(sanitizeMessage(visibleMessage), facts, signals);
    }
    applyNumericSignals(facts, signals);
    const confirmedStatus = effectiveStructuredHttpStatus(facts);
    if (
      confirmedStatus !== undefined &&
      confirmedStatus >= 400 &&
      confirmedStatus < 500 &&
      confirmedStatus !== 408 &&
      confirmedStatus !== 429
    ) {
      facts.timeout = false;
      signals.delete('network');
      signals.delete('stream_socket_closed');
    }
    return { facts, ...(message ? { sanitizedMessage: message } : {}) };
  } catch {
    return {
      facts: EMPTY_FACTS(),
      ...(typeof input.errorMessage === 'string' ? { sanitizedMessage: input.errorMessage } : {}),
    };
  }
}

/**
 * True when MiniMax rejected an image or video block the request carries for
 * its content, format or a per-block rule (see
 * {@link LLM_MEDIA_CONTENT_REJECTION_MESSAGE_RES}). Only the wording is read:
 * a caller acts on it only for a request that carries media. A request over a
 * size limit (`invalid params, 413 (2013)`) is not a rejection of one block:
 * {@link isLLMRequestTooLargeMessage} reads it.
 */
export function isLLMMediaContentRejectionMessage(message: string | undefined): boolean {
  if (typeof message !== 'string' || !message) return false;
  if (LLM_MEDIA_COUNT_LIMIT_MESSAGE_RE.test(message)) return false;
  if (isLLMContextOverflowMessage(message)) return false;
  if (isLLMRequestTooLargeMessage(message)) return false;
  return LLM_MEDIA_CONTENT_REJECTION_MESSAGE_RES.some((pattern) => pattern.test(message));
}

/**
 * True when an LLM error message reports a request over a size limit. Retry
 * classification and request media recovery both read it, so a rejection is
 * either recovered at once or not treated as a size rejection at all.
 */
export function isLLMRequestTooLargeMessage(message: string | undefined): boolean {
  // The missing-stop_reason diagnostics are counts and timings; a count of 413 is not a 413.
  if (
    typeof message !== 'string' ||
    !message ||
    isLLMIncompleteStreamMessage(message) ||
    isLLMGoogleDeterministicToolStopMessage(message) ||
    isLLMGoogleMalformedResponseMessage(message)
  ) {
    return false;
  }
  if (LLM_REQUEST_TOO_LARGE_MESSAGE_RES.some((pattern) => pattern.test(message))) {
    return true;
  }
  if (!/\b413\b/.test(stripStatusPrefixNoise(message))) {
    return false;
  }
  if (isLLMTransportNetworkSignal(message) || isLLMTransportTimeoutSignal(message)) {
    const parsed = extractFromMessageString(sanitizeMessage(message));
    return (
      parsed.structuredHttpStatus === 413 ||
      parsed.explicitPrefixHttpStatus === 413 ||
      parsed.upstreamStatusCode === 413
    );
  }
  return true;
}

/**
 * A provider rejection that repeats identically for the same request: an image
 * count limit, an HTTP 400 that names `invalid_request_error`, or a gateway
 * `invalid_argument` rejection (reported by some gateways as a 500).
 *
 * BYOK retries every pre-output failure because custom gateways report
 * transient errors inconsistently. These rejections are the exception: the
 * request is malformed or over a hard limit, so retrying only re-sends it and
 * delays the actionable error. Anything that also looks transient — timeout,
 * network, rate limiting, overload or a 5xx — stays retryable.
 */
export function isLLMDeterministicRequestRejection(normalized: NormalizedLLMError): boolean {
  const { facts } = normalized;
  if (facts.explicitAbort) return false;
  if (facts.timeout || facts.signals.has('network')) return false;
  const status = effectiveHttpStatus(facts);
  if (status === 408 || status === 429) return false;
  // Named argument rejection: the gateway refused this exact body, whatever
  // outer status it chose (often 500). Only `invalid_argument` crosses the 5xx
  // boundary; a bare `invalid_request_error` inside a 5xx stays retryable.
  if (facts.signals.has('invalid_argument') && status !== 503 && status !== 529) {
    return true;
  }
  if (status !== undefined && status >= 500) {
    return false;
  }
  if (facts.signals.has('image_limit')) {
    return status === undefined || status === 400 || status === 413 || status === 422;
  }
  if (isLLMRequestOversized(normalized)) return true;
  return status === 400 && facts.signals.has('invalid_request');
}

/**
 * 已产生可见输出之后的断流是否可安全恢复：只认明确的上游流中断证据
 * （见 {@link RECOVERABLE_STREAM_INTERRUPTION_SIGNALS} 与 `facts.timeout`）。
 *
 * abort 与确定性拒绝（鉴权、额度、请求/上下文超限、参数、安全拒绝）优先级更高，
 * 一律不恢复；普通 unknown 50113 不带任何证据时保持 fail closed。
 */
export function isLLMRecoverableStreamInterruption(normalized: NormalizedLLMError): boolean {
  const { facts } = normalized;
  const status = effectiveHttpStatus(facts);
  const transientStatus = status === 408 || status === 529;
  const transient =
    facts.timeout ||
    transientStatus ||
    RECOVERABLE_STREAM_INTERRUPTION_SIGNALS.some((signal) => facts.signals.has(signal));
  if (!transient) return false;
  // abort 与用户取消优先级最高。
  if (facts.explicitAbort) return false;
  return !isLLMDeterministicStreamRefusal(normalized);
}

/**
 * 确定性拒绝：把同一个请求原样重发只会再被拒一次——鉴权、额度/余额、参数、
 * 请求过大、上下文超限、安全拒绝。
 *
 * abort 不在此列：那是用户意图，不是「被拒绝」。判定同时服务两处：断流恢复是否
 * 可以重发，以及恢复路径内后续 attempt 的重试决策。后者必须让确定性拒绝最终
 * 否决，否则正文里出现的临时单词（例如 `invalid_request_error: timeout
 * parameter must be positive`）会把 4xx 翻回可重试，白白再发一次请求。
 *
 * 这里不复用 isLLMDeterministicRequestRejection：它只覆盖 image_limit / 超限 /
 * 400+invalid_request，鉴权与额度会漏。
 */
export function isLLMDeterministicStreamRefusal(normalized: NormalizedLLMError): boolean {
  const { facts } = normalized;
  if (DETERMINISTIC_STREAM_RECOVERY_SIGNALS.some((signal) => facts.signals.has(signal))) {
    return true;
  }
  // 鉴权与额度不一定带 message signal：网关可以把 typed code 放进 `errorCode`
  // 而正文只有包装后的文本。只看 signals 会漏挡，必须按 typed code 判定。
  // LLM_UPSTREAM_ERROR（=50113，本次事故码）不在此列，它是通用上游错误。
  if (isLLMTerminalProtocolErrorCode(facts.existingProtocolCode)) {
    return true;
  }
  if (isLLMUsageLimitUpstreamStatusCode(facts.upstreamStatusCode)) return true;
  const status =
    facts.timeout || facts.signals.has('network')
      ? effectiveStructuredHttpStatus(facts)
      : effectiveHttpStatus(facts);
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return true;
  }
  return isLLMRequestOversized(normalized);
}

/**
 * The request is too big to be accepted as sent: an HTTP 413, a size-limit
 * rejection (`isLLMRequestTooLargeMessage`) or a context window overflow. Resending the same request fails again, so it must not be
 * retried.
 * Anything that also looks transient (timeout, network, 408/429/5xx) is excluded.
 */
function isLLMRequestOversized(normalized: NormalizedLLMError): boolean {
  const { facts } = normalized;
  if (facts.explicitAbort || facts.timeout || facts.signals.has('network')) return false;
  if (facts.signals.has('tpm_rate_limit')) return false;
  const status = effectiveHttpStatus(facts);
  if (status !== undefined && (status === 408 || status === 429 || status >= 500)) return false;
  if (status === 413) return true;
  if (!facts.signals.has('request_too_large') && !facts.signals.has('context_overflow')) {
    return false;
  }
  return status === undefined || status === 400 || status === 413 || status === 422;
}

export function toLLMMetricErrorKind(facts: LLMErrorFacts): LLMMetricErrorKind {
  try {
    if (facts.explicitAbort) return 'abort';
    if (facts.signals.has('refusal')) return 'content_filter';
    if (facts.signals.has('credits_exhausted')) return 'credits_exhausted';
    if (facts.signals.has('usage_limit')) return 'usage_limit';
    if (facts.signals.has('tpm_rate_limit')) return 'tpm_rate_limited';
    if (facts.signals.has('content_filter')) return 'content_filter';
    switch (facts.existingProtocolCode) {
      case LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED:
        return 'usage_limit';
      case LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED:
        return 'credits_exhausted';
      case LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED:
        return 'tpm_rate_limited';
      case LLM_ERROR_CODES.LLM_RATE_LIMITED:
        return 'rate_limited';
      case LLM_ERROR_CODES.LLM_AUTH_ERROR:
        return 'auth';
      case LLM_ERROR_CODES.LLM_CLUSTER_OVERLOADED:
        return 'overloaded';
    }
    const structuredStatus = effectiveStructuredHttpStatus(facts);
    if (structuredStatus === 408) return 'timeout';
    if (structuredStatus === 429) return 'rate_limited';
    if (structuredStatus === 401 || structuredStatus === 403) return 'auth';
    if (structuredStatus === 404) return 'not_found';
    if (structuredStatus !== undefined && structuredStatus >= 400 && structuredStatus < 500) {
      return 'bad_request';
    }
    if (structuredStatus === 529) return 'overloaded';
    if (facts.timeout && effectiveHttpStatus(facts) === 529 && facts.signals.has('overloaded')) {
      return 'overloaded';
    }
    if (facts.timeout) return 'timeout';
    if (facts.signals.has('empty_response')) return 'empty_response';
    if (facts.signals.has('length')) return 'length';
    if (facts.signals.has('network')) return 'network';
    const status = effectiveHttpStatus(facts);
    if (status === 401 || status === 403) return 'auth';
    if (status === 408) return 'timeout';
    if (status === 429) return 'rate_limited';
    if (status === 404) return 'not_found';
    if (status !== undefined && status >= 400 && status < 500) return 'bad_request';
    if (status === 529 || facts.signals.has('overloaded')) return 'overloaded';
    if ((status !== undefined && status >= 500) || facts.signals.has('server_error')) {
      return 'server_error';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** `errorKind` label of the failure metrics: a metric kind or a local resource kind. */
export type LLMFailureErrorKind = LLMMetricErrorKind | LocalResourceErrorKind;

/**
 * The metric kind, except that a call which ran out of a local resource names
 * that resource. Cancellation still reports `abort`.
 */
export function toLLMFailureErrorKind(facts: LLMErrorFacts): LLMFailureErrorKind {
  const kind = toLLMMetricErrorKind(facts);
  return kind !== 'abort' && facts.localResource ? facts.localResource : kind;
}

/** True when business limits, cancellation, local disk exhaustion or deterministic request rejections forbid retrying. */
function isNonRetryableBusinessOrDeterministic(
  normalized: NormalizedLLMError,
  metricKind: LLMMetricErrorKind,
): boolean {
  const { facts } = normalized;
  if (
    facts.explicitAbort ||
    facts.localResource === 'local_disk_full' ||
    facts.signals.has('usage_limit') ||
    facts.signals.has('credits_exhausted') ||
    facts.signals.has('content_filter') ||
    facts.signals.has('refusal') ||
    metricKind === 'abort' ||
    metricKind === 'usage_limit' ||
    metricKind === 'credits_exhausted' ||
    metricKind === 'auth'
  ) {
    return true;
  }
  if (isLLMTerminalProtocolErrorCode(facts.existingProtocolCode)) {
    return true;
  }
  return isLLMDeterministicRequestRejection(normalized);
}

/**
 * Shared retry policy across hosts that opt into framework retry.
 *
 * Product quota, credits, auth, safety refusals, deterministic request rejections
 * and explicit cancellation always win over an outer transient-looking HTTP status.
 * Timeouts (including 408), network/incomplete-stream disconnects, 409/429 throttles,
 * 529/overloaded errors and non-deterministic 5xx/server_error responses are retryable;
 * client 4xx rejections and un-evidenced unknown failures fail closed.
 */
export function toLLMRetryDecision(normalized: NormalizedLLMError): LLMRetryDecision {
  const { facts } = normalized;
  const metricKind = toLLMMetricErrorKind(facts);
  if (isNonRetryableBusinessOrDeterministic(normalized, metricKind)) {
    return { retryable: false, reason: metricKind };
  }
  const status = effectiveHttpStatus(facts);
  const structuredStatus = effectiveStructuredHttpStatus(facts);
  if (
    facts.existingProtocolCode === LLM_ERROR_CODES.LLM_AUTH_ERROR ||
    structuredStatus === 401 ||
    structuredStatus === 403
  ) {
    return { retryable: false, reason: 'auth' };
  }
  switch (facts.existingProtocolCode) {
    case LLM_ERROR_CODES.LLM_RATE_LIMITED:
      return { retryable: true, reason: 'rate_limited' };
    case LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED:
      return { retryable: true, reason: 'tpm_rate_limited' };
    case LLM_ERROR_CODES.LLM_CLUSTER_OVERLOADED:
      return { retryable: true, reason: 'overloaded' };
  }

  if (structuredStatus === 409) return { retryable: true, reason: 'rate_limited' };
  if (structuredStatus === 429) {
    return {
      retryable: true,
      reason: facts.signals.has('tpm_rate_limit') ? 'tpm_rate_limited' : 'rate_limited',
    };
  }
  if (structuredStatus === 529) {
    return { retryable: true, reason: 'overloaded' };
  }
  if (structuredStatus === 408) return { retryable: true, reason: 'timeout' };
  if (structuredStatus !== undefined && structuredStatus >= 400 && structuredStatus < 500) {
    return { retryable: false, reason: metricKind };
  }

  if (facts.timeout || status === 408) return { retryable: true, reason: 'timeout' };
  if (
    facts.signals.has('network') ||
    facts.signals.has('incomplete_stream') ||
    facts.signals.has('stream_socket_closed')
  ) {
    return { retryable: true, reason: 'network' };
  }
  if (status === 409) return { retryable: true, reason: 'rate_limited' };
  if (status === 429) {
    return {
      retryable: true,
      reason: facts.signals.has('tpm_rate_limit') ? 'tpm_rate_limited' : 'rate_limited',
    };
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return { retryable: false, reason: metricKind };
  }
  if (status === 529 || facts.signals.has('overloaded')) {
    return { retryable: true, reason: 'overloaded' };
  }
  if ((status !== undefined && status >= 500) || facts.signals.has('server_error')) {
    return { retryable: true, reason: 'server_error' };
  }
  return { retryable: false, reason: metricKind };
}

export function toLLMProtocolClassification(
  normalized: NormalizedLLMError,
): LLMProtocolClassification | null {
  try {
    const { facts, sanitizedMessage } = normalized;
    const confirmedStatus = effectiveStructuredHttpStatus(facts);
    const httpStatus = effectiveHttpStatus(facts);
    let code: number | undefined;
    if (facts.existingProtocolCode && isClassifiedErrorStatusCode(facts.existingProtocolCode)) {
      code = facts.existingProtocolCode;
    } else if (facts.signals.has('incomplete_stream')) {
      code = LLM_ERROR_CODES.LLM_UPSTREAM_ERROR;
    } else if (facts.signals.has('credits_exhausted')) {
      code = LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED;
    } else if (isLLMUsageLimitUpstreamStatusCode(facts.upstreamStatusCode)) {
      code = LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED;
    } else if (confirmedStatus === 429 && facts.signals.has('tpm_rate_limit')) {
      code = LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED;
    } else if (
      confirmedStatus !== undefined &&
      (confirmedStatus < 500 || confirmedStatus === 529)
    ) {
      code = mapUpstreamHttpError(confirmedStatus);
    } else if (facts.signals.has('overloaded')) {
      code = LLM_ERROR_CODES.LLM_CLUSTER_OVERLOADED;
    } else if (confirmedStatus !== undefined) {
      code = mapUpstreamHttpError(confirmedStatus);
    } else if (
      facts.timeout ||
      facts.transportNetworkCode === true ||
      facts.signals.has('stream_socket_closed') ||
      (sanitizedMessage !== undefined && isLLMTransportNetworkSignal(sanitizedMessage))
    ) {
      code = LLM_ERROR_CODES.LLM_UPSTREAM_ERROR;
    } else if (httpStatus === 429 && facts.signals.has('tpm_rate_limit')) {
      code = LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED;
    } else if (httpStatus !== undefined) {
      code = mapUpstreamHttpError(httpStatus);
    } else if (
      facts.signals.has('server_error') ||
      (facts.upstreamStatusCode !== undefined && facts.upstreamStatusCode >= 400)
    ) {
      code = LLM_ERROR_CODES.LLM_UPSTREAM_ERROR;
    }
    return code === undefined
      ? null
      : { code, ...(sanitizedMessage ? { message: sanitizedMessage } : {}) };
  } catch {
    return null;
  }
}

interface SafeExtracted {
  httpStatus?: number;
  explicitPrefixHttpStatus?: number;
  upstreamStatusCode?: number;
  providerMessageCode?: number;
  existingProtocolCode?: number;
  explicitAbort?: boolean;
  timeout?: boolean;
  network?: boolean;
  transportNetworkCode?: boolean;
  socketClosed?: boolean;
  message?: string;
}

function safeExtract(raw: unknown): SafeExtracted {
  const out: SafeExtracted = {};
  let typedProtocolCode: number | undefined;
  let textProtocolCode: number | undefined;
  let untypedProtocolCode: number | undefined;
  const seen = new WeakSet<object>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: raw, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited++ < 32) {
    const item = queue.shift()!;
    if (item.depth > 4 || typeof item.value !== 'object' || item.value === null) continue;
    if (seen.has(item.value)) continue;
    seen.add(item.value);
    if (
      item.value instanceof Error ||
      (typeof DOMException !== 'undefined' && item.value instanceof DOMException)
    ) {
      const builtinError = item.value;
      if (builtinError.name === 'AbortError') out.explicitAbort = true;
      if (/TimeoutError/u.test(builtinError.name)) out.timeout = true;
      if (!out.message && builtinError.message) out.message = sanitizeMessage(builtinError.message);
    }
    let descriptors: PropertyDescriptorMap;
    try {
      descriptors = Object.getOwnPropertyDescriptors(item.value);
    } catch {
      continue;
    }
    const value = (key: string): unknown => {
      const descriptor = descriptors[key];
      return descriptor && 'value' in descriptor ? descriptor.value : undefined;
    };
    const name = value('name');
    const code = value('code');
    if (name === 'AbortError') out.explicitAbort = true;
    if (typeof name === 'string' && /TimeoutError/u.test(name)) out.timeout = true;
    if (typeof code === 'string' && SAFE_NETWORK_CODES.has(code)) {
      out.network = true;
      if (isLLMTransportTimeoutCode(code)) out.timeout = true;
      else out.transportNetworkCode = true;
    }
    if (typeof code === 'string' && LLM_STREAM_SOCKET_CLOSED_CODES.has(code)) {
      out.socketClosed = true;
    }
    const anyHttpStatus = validHttpStatus(value('statusCode')) ?? validHttpStatus(value('status'));
    const statusCode = preferSpecificHttpStatus(
      validErrorHttpStatus(value('statusCode')),
      validErrorHttpStatus(value('status')),
    );
    out.httpStatus = preferSpecificHttpStatus(out.httpStatus, statusCode);
    if (name === 'APICallError' && anyHttpStatus === undefined && item.value instanceof Error) {
      out.network = true;
    }
    const upstream = validInteger(value('status_code'));
    out.upstreamStatusCode = preferUpstreamOrSpecificStatus(out.upstreamStatusCode, upstream);
    const existing = validInteger(value('errorCode'));
    if (existing !== undefined) {
      if (isClassifiedErrorStatusCode(existing)) {
        typedProtocolCode = preferProtocolErrorCode(typedProtocolCode, existing);
      } else {
        untypedProtocolCode ??= existing;
      }
    }
    const providerCode = validInteger(value('code'));
    if (providerCode !== undefined) {
      if (isClassifiedErrorStatusCode(providerCode)) {
        typedProtocolCode = preferProtocolErrorCode(typedProtocolCode, providerCode);
      } else if (providerCode < 10000) {
        out.providerMessageCode ??= providerCode;
      }
    }
    const statusMessage = value('status_message') ?? value('status_msg');
    const message = value('message');
    if (typeof statusMessage === 'string') out.message = sanitizeMessage(statusMessage);
    else if (!out.message && typeof message === 'string') out.message = sanitizeMessage(message);
    for (const candidateText of [statusMessage, message, value('error'), value('errorDetail')]) {
      if (typeof candidateText === 'string' && isLLMGoogleMalformedResponseMessage(candidateText)) {
        out.network = true;
      }
      if (
        typeof candidateText === 'string' &&
        candidateText.length > 0 &&
        !isLLMProviderRefusalMessage(candidateText) &&
        !isLLMIncompleteStreamMessage(candidateText)
      ) {
        const boundedText = sanitizeMessage(candidateText);
        const fromText = extractFromMessageString(boundedText, 1);
        out.httpStatus = preferSpecificHttpStatus(out.httpStatus, fromText.structuredHttpStatus);
        out.explicitPrefixHttpStatus = preferSpecificHttpStatus(
          out.explicitPrefixHttpStatus,
          fromText.explicitPrefixHttpStatus,
        );
        out.upstreamStatusCode = preferUpstreamOrSpecificStatus(
          out.upstreamStatusCode,
          fromText.upstreamStatusCode,
        );
        const textErrorCode = validInteger(fromText.errorCode);
        if (textErrorCode !== undefined && isClassifiedErrorStatusCode(textErrorCode)) {
          textProtocolCode = preferProtocolErrorCode(textProtocolCode, textErrorCode);
        }
      }
    }
    const responseBody = value('responseBody');
    if (typeof responseBody === 'string' && responseBody.length <= 64_000) {
      try {
        queue.push({ value: JSON.parse(responseBody), depth: item.depth + 1 });
      } catch {
        /* compatibility fallback */
      }
    }
    for (const key of ['cause', 'error', 'data']) {
      queue.push({ value: value(key), depth: item.depth + 1 });
    }
  }
  const chosenProtocolCode =
    preferProtocolErrorCode(typedProtocolCode, textProtocolCode) ?? untypedProtocolCode;
  if (chosenProtocolCode !== undefined) {
    out.existingProtocolCode = chosenProtocolCode;
  }
  return out;
}

function protocolErrorCodeRank(code: number): number {
  if (!isClassifiedErrorStatusCode(code)) return 0;
  if (code === LLM_ERROR_CODES.LLM_UPSTREAM_ERROR) return 1;
  if (
    code === LLM_ERROR_CODES.LLM_RATE_LIMITED ||
    code === LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED ||
    code === LLM_ERROR_CODES.LLM_CLUSTER_OVERLOADED
  ) {
    return 2;
  }
  return 3;
}

/** True when a classified protocol error code represents a non-retryable terminal business/auth/account/migration refusal. */
export function isLLMTerminalProtocolErrorCode(code: number | undefined): boolean {
  return code !== undefined && protocolErrorCodeRank(code) === 3;
}

function preferProtocolErrorCode(
  current: number | undefined,
  candidate: number | undefined,
): number | undefined {
  if (current === undefined) return candidate;
  if (candidate === undefined) return current;
  return protocolErrorCodeRank(candidate) > protocolErrorCodeRank(current) ? candidate : current;
}

function validInteger(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 2_000_000_000
    ? value
    : undefined;
}
function validHttpStatus(value: unknown): number | undefined {
  const n = validInteger(value);
  return n !== undefined && n >= 100 && n <= 599 ? n : undefined;
}
function validErrorHttpStatus(value: unknown): number | undefined {
  const n = validHttpStatus(value);
  return n !== undefined && n >= 400 ? n : undefined;
}
function isTerminalAuthOrCreditsHttpStatus(status: number | undefined): boolean {
  return status === 401 || status === 402 || status === 403;
}
function statusCodeRank(code: number): number {
  if (UPSTREAM_STATUS_CODE_MAP[code] !== undefined) return 7;
  if (code === LLM_TIMEOUT_UPSTREAM_STATUS_CODE) return 3;
  const http = validErrorHttpStatus(code);
  if (http !== undefined) {
    if (http >= 500 && http !== 529) return 2;
    if (http === 408 || http === 409 || http === 429 || http === 529) return 3;
    if (isTerminalAuthOrCreditsHttpStatus(http)) return 6;
    if (http === 404 || http === 413) return 5;
    return 4;
  }
  return code >= 600 ? 1 : 0;
}
function preferSpecificHttpStatus(
  current: number | undefined,
  candidate: number | undefined,
): number | undefined {
  if (current === undefined) return candidate;
  if (candidate === undefined) return current;
  return statusCodeRank(candidate) > statusCodeRank(current) ? candidate : current;
}
function preferUpstreamOrSpecificStatus(
  current: number | undefined,
  candidate: number | undefined,
): number | undefined {
  if (current === undefined) return candidate;
  if (candidate === undefined) return current;
  return statusCodeRank(candidate) > statusCodeRank(current) ? candidate : current;
}
function sanitizeMessage(message: string): string {
  return message.slice(0, 4096);
}

function extractLegacyMessageFacts(message: string | undefined): {
  httpStatus?: number;
  structuredHttpStatus?: number;
  explicitPrefixHttpStatus?: number;
  fromByokAttribution?: boolean;
  upstreamStatusCode?: number;
  existingProtocolCode?: number;
  message?: string;
} {
  if (!message) return {};
  const boundedMessage = sanitizeMessage(message);
  const fromString = extractFromMessageString(boundedMessage);
  const statusCode = validInteger(fromString.statusCode);
  const httpStatus = preferSpecificHttpStatus(
    fromString.structuredHttpStatus,
    validErrorHttpStatus(statusCode),
  );
  const upstreamStatusCode =
    fromString.upstreamStatusCode ??
    (statusCode !== undefined && validHttpStatus(statusCode) === undefined
      ? statusCode
      : undefined);
  const explicitErrorCode = validInteger(fromString.errorCode);
  const hasExplicitProtocolCode =
    explicitErrorCode !== undefined && isClassifiedErrorStatusCode(explicitErrorCode);
  const upstreamMappedCode =
    (upstreamStatusCode !== undefined ? UPSTREAM_STATUS_CODE_MAP[upstreamStatusCode] : undefined) ??
    (statusCode !== undefined ? UPSTREAM_STATUS_CODE_MAP[statusCode] : undefined);
  const extractedMessage = sanitizeMessage(fromString.message ?? boundedMessage);
  const quotaSignalCode =
    isLLMIncompleteStreamMessage(extractedMessage) ||
    isLLMGoogleDeterministicToolStopMessage(extractedMessage) ||
    isLLMGoogleMalformedResponseMessage(extractedMessage)
      ? undefined
      : classifyQuotaSignalFromMessage(extractedMessage)?.status_code;
  // Keep explicit JSON `errorCode` payloads and unambiguous quota/credits/rate-limit
  // business codes (`42212`, `50110`, `50111`). Generic `50113` inferred from
  // transport/timeout/HTTP text is left to `toLLMProtocolClassification` so outer
  // structured HTTP statuses (401/402/429/529) are never shadowed.
  const existingProtocolCode = hasExplicitProtocolCode
    ? explicitErrorCode
    : (upstreamMappedCode ?? quotaSignalCode);
  return {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(fromString.structuredHttpStatus !== undefined
      ? { structuredHttpStatus: fromString.structuredHttpStatus }
      : {}),
    ...(fromString.explicitPrefixHttpStatus !== undefined
      ? { explicitPrefixHttpStatus: fromString.explicitPrefixHttpStatus }
      : {}),
    ...(fromString.fromByokAttribution ? { fromByokAttribution: true } : {}),
    ...(upstreamStatusCode !== undefined ? { upstreamStatusCode } : {}),
    ...(existingProtocolCode !== undefined ? { existingProtocolCode } : {}),
    message: extractedMessage,
  };
}

function applyNumericSignals(facts: LLMErrorFacts, signals: Set<LLMErrorSignal>): void {
  const httpStatus = effectiveHttpStatus(facts);
  const nonTransientStatus =
    facts.timeout || signals.has('network') ? effectiveStructuredHttpStatus(facts) : httpStatus;
  if (
    (facts.upstreamStatusCode !== undefined &&
      UPSTREAM_STATUS_CODE_MAP[facts.upstreamStatusCode] ===
        LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED) ||
    (facts.providerMessageCode !== undefined &&
      MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODE_SET.has(facts.providerMessageCode)) ||
    nonTransientStatus === 402
  )
    signals.add('credits_exhausted');
  if (isLLMUsageLimitUpstreamStatusCode(facts.upstreamStatusCode)) signals.add('usage_limit');
  if (
    facts.upstreamStatusCode === LLM_TIMEOUT_UPSTREAM_STATUS_CODE ||
    facts.providerMessageCode === LLM_TIMEOUT_UPSTREAM_STATUS_CODE
  )
    facts.timeout = true;
  if (
    httpStatus === 429 &&
    [2045, 2046, 2047, 1039, 1041].includes(facts.providerMessageCode ?? -1)
  )
    signals.add('tpm_rate_limit');
}

function effectiveHttpStatus(facts: LLMErrorFacts): number | undefined {
  return preferSpecificHttpStatus(facts.httpStatus, validErrorHttpStatus(facts.upstreamStatusCode));
}

function effectiveStructuredHttpStatus(facts: LLMErrorFacts): number | undefined {
  return preferSpecificHttpStatus(
    facts.structuredHttpStatus,
    validErrorHttpStatus(facts.upstreamStatusCode),
  );
}
function applyMessageSignals(
  message: string | undefined,
  facts: LLMErrorFacts,
  signals: Set<LLMErrorSignal>,
): void {
  if (!message) return;
  const strippedProse = stripStatusPrefixNoise(message);
  if (/\brequest was aborted\b/i.test(message)) facts.explicitAbort = true;
  if (/\b429\b/u.test(strippedProse) || /rate[_\s-]?limit(?:ed)?/i.test(message))
    facts.httpStatus ??= 429;
  if (/\b529\b/u.test(strippedProse) || LLM_OVERLOADED_KEYWORD_RE.test(message)) {
    facts.httpStatus ??= 529;
    signals.add('overloaded');
  }
  if (LLM_TRANSIENT_SERVER_ERROR_TYPE_RE.test(message)) {
    signals.add('server_error');
  }
  if (/\b(?:2045|2046|2047|1039|1041)\b/u.test(message)) signals.add('tpm_rate_limit');
  if (
    LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_RE.test(message) ||
    /usage[_\s-](?:limit[_\s-])?(?:reached|exceeded|not[_\s-]included)/i.test(message)
  )
    signals.add('usage_limit');
  if (
    LLM_CREDITS_EXHAUSTED_NUMERIC_CODE_RE.test(message) ||
    /credits?\s+exhausted|insufficient\s+balance/i.test(message)
  )
    signals.add('credits_exhausted');
  if (
    ABORT_MESSAGE_RE.test(message) ||
    TRANSIENT_TIMEOUT_MESSAGE_RE.test(message) ||
    CHROMIUM_TIMEOUT_MESSAGE_RE.test(message) ||
    LLM_TIMEOUT_UPSTREAM_STATUS_CODE_RE.test(message)
  )
    facts.timeout = true;
  if (
    CONNECTION_ERROR_MESSAGE_RE.test(message) ||
    TRANSIENT_NETWORK_MESSAGE_RE.test(message) ||
    STREAM_DISCONNECT_MESSAGE_RE.test(message) ||
    CHROMIUM_NETWORK_MESSAGE_RE.test(message)
  )
    signals.add('network');
  if (LLM_STREAM_INTERVAL_TIMEOUT_MESSAGE_RE.test(message)) {
    signals.add('stream_interval_timeout');
  }
  if (/\bempty.?response/i.test(message)) signals.add('empty_response');
  if (LLM_IMAGE_LIMIT_MESSAGE_RE.test(message)) signals.add('image_limit');
  if (LLM_INVALID_REQUEST_MESSAGE_RE.test(message)) signals.add('invalid_request');
  if (LLM_INVALID_ARGUMENT_MESSAGE_RE.test(message)) signals.add('invalid_argument');
  if (isLLMRequestTooLargeMessage(message)) signals.add('request_too_large');
  if (isLLMContextOverflowMessage(message)) signals.add('context_overflow');
  const hasStructuredError =
    facts.existingProtocolCode !== undefined || effectiveHttpStatus(facts) !== undefined;
  if (!hasStructuredError && /\b(content.?filter|content.?policy|safety|blocked)\b/i.test(message))
    signals.add('content_filter');
}

function applyRawEnvelopeSignals(
  boundedVisible: string,
  facts: LLMErrorFacts,
  signals: Set<LLMErrorSignal>,
): void {
  if (LLM_IMAGE_LIMIT_MESSAGE_RE.test(boundedVisible)) signals.add('image_limit');
  if (LLM_INVALID_REQUEST_MESSAGE_RE.test(boundedVisible)) signals.add('invalid_request');
  if (LLM_INVALID_ARGUMENT_MESSAGE_RE.test(boundedVisible)) signals.add('invalid_argument');
  if (isLLMRequestTooLargeMessage(boundedVisible)) signals.add('request_too_large');
  if (isLLMContextOverflowMessage(boundedVisible)) signals.add('context_overflow');
  if (
    /\b529\b/u.test(stripStatusPrefixNoise(boundedVisible)) ||
    LLM_OVERLOADED_KEYWORD_RE.test(boundedVisible)
  ) {
    facts.httpStatus ??= 529;
    signals.add('overloaded');
  }
  if (LLM_TRANSIENT_SERVER_ERROR_TYPE_RE.test(boundedVisible)) {
    signals.add('server_error');
  }
}

/**
 * Plugin-friendly classifier — accepts a structured triple instead of a
 * thrown value. Mirrors the daemon-side `classifyLLMError` minus the
 * SDK-instance branches (no `APICallError.isInstance`, no `DOMException`).
 *
 * Returns `undefined` when there's no signal of an error at all (success
 * path); callers stamp `error_reason: ''` in that case so success and
 * failure series carry the same label keys and one query covers both.
 */
export interface FinishStepClassifierInput {
  finishReason?: string;
  statusCode?: number;
  errorMessage?: string;
}

export function classifyFinishStepError(
  input: FinishStepClassifierInput,
): LLMErrorReason | undefined {
  const { finishReason, statusCode, errorMessage } = input;
  if (finishReason === 'length') return 'length';
  if (isLLMProviderRefusalMessage(errorMessage)) return 'content_filter';
  if (finishReason === 'content-filter' || finishReason === 'content_filter') {
    return 'content_filter';
  }
  if (typeof statusCode === 'number') {
    if (statusCode === 408) return 'timeout';
    if (statusCode === 429) return 'rate_limited';
    if (statusCode === 529) return 'overloaded';
    if (statusCode === 401 || statusCode === 403) return 'auth';
    if (statusCode === 404) return 'not_found';
    if (statusCode >= 400 && statusCode < 500) return 'bad_request';
  }
  if (isLLMGoogleDeterministicToolStopMessage(errorMessage)) {
    return finishReason === 'error' ? 'unknown' : undefined;
  }
  if (isLLMGoogleMalformedResponseMessage(errorMessage)) {
    return 'network';
  }
  if (errorMessage) {
    if (
      ABORT_MESSAGE_RE.test(errorMessage) ||
      TRANSIENT_TIMEOUT_MESSAGE_RE.test(errorMessage) ||
      CHROMIUM_TIMEOUT_MESSAGE_RE.test(errorMessage) ||
      LLM_TIMEOUT_UPSTREAM_STATUS_CODE_RE.test(errorMessage)
    ) {
      return 'timeout';
    }
    if (
      CONNECTION_ERROR_MESSAGE_RE.test(errorMessage) ||
      TRANSIENT_NETWORK_MESSAGE_RE.test(errorMessage) ||
      STREAM_DISCONNECT_MESSAGE_RE.test(errorMessage) ||
      CHROMIUM_NETWORK_MESSAGE_RE.test(errorMessage)
    ) {
      return 'network';
    }
    if (/\bempty.?response/i.test(errorMessage)) return 'empty_response';
    if (/\b(content.?filter|content.?policy|safety|blocked)/i.test(errorMessage)) {
      return 'content_filter';
    }
  }
  if (typeof statusCode === 'number' && statusCode >= 500) return 'server_error';
  if (finishReason === 'error') return 'unknown';
  return undefined;
}

/**
 * Daemon-side classifier — accepts a raw thrown value (`APICallError`
 * instance, `DOMException`, plain `Error`, anything). Falls through to
 * `classifyFinishStepError` for the message-pattern branches and the
 * statusCode branches when the value carries those fields.
 *
 * Plugin code should prefer `classifyFinishStepError` directly because the
 * SDK has already normalised the shape. Daemon code uses this entry point.
 */
export function classifyLLMError(err: unknown): LLMErrorReason {
  if (err instanceof Error && isLLMProviderRefusalMessage(err.message)) return 'content_filter';
  if (
    typeof DOMException !== 'undefined' &&
    err instanceof DOMException &&
    err.name === 'AbortError'
  ) {
    return 'timeout';
  }

  // Vercel AI SDK's APICallError carries statusCode but isn't a subclass of
  // Error in older versions. Detect via duck-typing on `name === 'APICallError'`
  // (or via the SDK's `isInstance` when available — see daemon shim).
  const errorCode = extractErrorCode(err);
  const errorMessage = extractErrorMessage(err);
  const apiStatus = extractAPICallErrorStatus(err);
  if (apiStatus !== undefined) {
    if (apiStatus === 408) return 'timeout';
    if (apiStatus === 429) return 'rate_limited';
    if (apiStatus === 529) return 'overloaded';
    if (apiStatus === 401 || apiStatus === 403) return 'auth';
    if (apiStatus === 404) return 'not_found';
    if (apiStatus >= 400 && apiStatus < 500) return 'bad_request';
    if (errorCode !== undefined && SAFE_NETWORK_CODES.has(errorCode)) {
      return isLLMTransportTimeoutCode(errorCode) ? 'timeout' : 'network';
    }
    if (errorMessage !== undefined) {
      if (ABORT_MESSAGE_RE.test(errorMessage) || isLLMTransportTimeoutSignal(errorMessage)) {
        return 'timeout';
      }
      if (isLLMTransportNetworkSignal(errorMessage)) return 'network';
    }
    if (apiStatus >= 500) return 'server_error';
    // statusCode === undefined on APICallError is the SDK's "no response
    // came back at all" sentinel — treat as a network error.
  }

  if (isLLMGoogleDeterministicToolStopMessage(errorMessage)) {
    return 'unknown';
  }
  if (isLLMGoogleMalformedResponseMessage(errorMessage)) {
    return 'network';
  }

  if (
    err instanceof Error &&
    (ABORT_MESSAGE_RE.test(err.message) ||
      TRANSIENT_TIMEOUT_MESSAGE_RE.test(err.message) ||
      CHROMIUM_TIMEOUT_MESSAGE_RE.test(err.message))
  ) {
    return 'timeout';
  }

  if (errorCode !== undefined && SAFE_NETWORK_CODES.has(errorCode)) {
    return isLLMTransportTimeoutCode(errorCode) ? 'timeout' : 'network';
  }

  const isAPICallErrorWithoutStatus =
    apiStatus === undefined && err instanceof Error && err.name === 'APICallError';
  if (isAPICallErrorWithoutStatus) return 'network';

  if (
    err instanceof TypeError ||
    (err instanceof Error &&
      (CONNECTION_ERROR_MESSAGE_RE.test(err.message) ||
        TRANSIENT_NETWORK_MESSAGE_RE.test(err.message) ||
        STREAM_DISCONNECT_MESSAGE_RE.test(err.message) ||
        CHROMIUM_NETWORK_MESSAGE_RE.test(err.message)))
  ) {
    return 'network';
  }

  if (
    err instanceof Error &&
    /\b(content.?filter|content.?policy|safety|blocked)/i.test(err.message)
  ) {
    return 'content_filter';
  }

  if (err instanceof Error && /\bempty.?response/i.test(err.message)) {
    return 'empty_response';
  }

  return 'unknown';
}

/**
 * Best-effort extraction of `statusCode` from an unknown thrown value. We
 * read the field directly so this module stays free of the `ai` package
 * dependency (which `@mavis/shared` cannot import — it would pull the
 * Vercel AI SDK into the plugin bundle).
 */
function extractAPICallErrorStatus(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const candidate = err as { statusCode?: unknown; status?: unknown; name?: unknown };
  if (
    candidate.name !== 'APICallError' &&
    candidate.name !== 'APIError' &&
    !(err instanceof Error)
  ) {
    return undefined;
  }
  const errorStatus = preferSpecificHttpStatus(
    validErrorHttpStatus(candidate.statusCode),
    validErrorHttpStatus(candidate.status),
  );
  return errorStatus ?? validHttpStatus(candidate.statusCode) ?? validHttpStatus(candidate.status);
}

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const candidate = err as { code?: unknown };
  return typeof candidate.code === 'string' ? candidate.code : undefined;
}

function extractErrorMessage(err: unknown): string | undefined {
  if (err instanceof Error) return err.message;
  if (typeof err !== 'object' || err === null) return undefined;
  const candidate = err as { message?: unknown };
  return typeof candidate.message === 'string' ? candidate.message : undefined;
}

// ────────────────────────────────────────────────────────────────────────────
// LLM error → shared session-status status_code (cloud-runtime wire normalize)
// ────────────────────────────────────────────────────────────────────────────
//
// 跟上面 `classifyLLMError` 的 bounded metric label 互补:这里产出的是
// runtime numeric status_code,塞进 wire (BusEvent.errorCode /
// ProtocolError.code),让前端 typed error-code 文案和状态分支命中。
// 其中 42212 / 50110 / 50150 会进入 UI `ChatStatus.RunOutOfCredit`;
// 50111 是短期请求限流，进入 output retry；50151 展示集群高负载错误文案。
//
// 这些 code 是跨 runtime 共享 wire 常量。不能从某个宿主包反向 import,
// 否则 cloud-runtime/local-runtime 会重新耦合到本地宿主实现。

/** Numeric business code at the end of a MiniMax SDK error, outside the HTTP status. */
export function readMiniMaxCodeSuffix(message: string | undefined): number | undefined {
  const suffix = message?.match(/[（(]\s*(\d{4})\s*[）)]\s*$/u);
  return suffix ? Number(suffix[1]) : undefined;
}

/** A gateway status_code takes precedence over the numeric suffix in older SDK errors. */
export function readMiniMaxUsageLimitCode(raw: unknown): number | undefined {
  const { statusCode, message } = tryExtractFromPayload(
    typeof raw === 'string' ? { message: raw } : raw,
  );
  if (statusCode !== undefined && validHttpStatus(statusCode) === undefined) {
    return isLLMUsageLimitUpstreamStatusCode(statusCode) ? statusCode : undefined;
  }
  const code = readMiniMaxCodeSuffix(message);
  return isLLMUsageLimitUpstreamStatusCode(code) ? code : undefined;
}

/**
 * 从未知 raw value 抠 `{ status_code, errorCode, code, message }` 信号 — 兼容
 * 多种 envelope 嵌套(`{error: {responseBody: '{"status_code":...}'}}` 这种
 * Vercel AI SDK / DOMException 包装)。
 *
 * 递归 unwrap 三层:`err.responseBody` (JSON string) → `err.error` (nested obj)
 * → `err.data` → `err.status`。
 */
export function tryExtractFromPayload(raw: unknown): {
  statusCode?: number;
  errorCode?: number;
  message?: string;
} {
  if (typeof raw !== 'object' || raw === null) return {};
  const obj = raw as Record<string, unknown>;
  const out: { statusCode?: number; errorCode?: number; message?: string } = {};

  // ── pass 1: nested envelopes first ──────────────────────────────────────
  // Business-level codes (inner upstream `status_code`) MUST take priority
  // over transport-level codes (outer HTTP `statusCode`). AI SDK
  // APICallError wraps upstream payload as `{statusCode: 500,
  // responseBody: '{"status_code": 1400010161, ...}'}` — the inner 1400010161
  // is the real cause (MiniMax credit exhausted → 50110), the outer 500 is
  // just HTTP transport. We collect nested signals FIRST, then let outer
  // fields fill in only what nested didn't provide.

  let nested: { statusCode?: number; errorCode?: number; message?: string } = {};
  if (typeof obj.responseBody === 'string') {
    try {
      const inner = JSON.parse(obj.responseBody) as Record<string, unknown>;
      const innerExtract = tryExtractFromPayload(inner);
      nested = { ...innerExtract };
    } catch {
      // ignore parse fail
    }
  }
  if (typeof obj.error === 'object' && obj.error !== null) {
    const innerExtract = tryExtractFromPayload(obj.error);
    nested.statusCode = preferUpstreamOrSpecificStatus(nested.statusCode, innerExtract.statusCode);
    nested.errorCode = preferProtocolErrorCode(nested.errorCode, innerExtract.errorCode);
    nested.message ??= innerExtract.message;
  }
  if (typeof obj.data === 'object' && obj.data !== null) {
    const innerExtract = tryExtractFromPayload(obj.data);
    nested.statusCode = preferUpstreamOrSpecificStatus(nested.statusCode, innerExtract.statusCode);
    nested.errorCode = preferProtocolErrorCode(nested.errorCode, innerExtract.errorCode);
    nested.message ??= innerExtract.message;
  }
  // `obj.cause` (Error chain root cause via `new Error('...', { cause: orig })`)
  // — some SDK wrappers (Vercel AI / Vercel) re-throw the original
  // provider Error as `.cause` while putting their own format string in
  // `.message`. Recurse so the original typed signal isn't lost.
  if (typeof obj.cause === 'object' && obj.cause !== null) {
    const innerExtract = tryExtractFromPayload(obj.cause);
    nested.statusCode = preferUpstreamOrSpecificStatus(nested.statusCode, innerExtract.statusCode);
    nested.errorCode = preferProtocolErrorCode(nested.errorCode, innerExtract.errorCode);
    nested.message ??= innerExtract.message;
  }
  out.errorCode = nested.errorCode;
  out.message = nested.message;

  // ── pass 2: combine outer and nested status codes ────────────────────────
  const outerStatus = preferUpstreamOrSpecificStatus(
    typeof obj.status_code === 'number' ? obj.status_code : undefined,
    preferUpstreamOrSpecificStatus(
      typeof obj.statusCode === 'number' ? obj.statusCode : undefined,
      typeof obj.status === 'number' ? obj.status : undefined,
    ),
  );
  out.statusCode = preferUpstreamOrSpecificStatus(outerStatus, nested.statusCode);
  if (typeof obj.errorCode === 'number') {
    out.errorCode = preferProtocolErrorCode(out.errorCode, obj.errorCode);
  }
  if (typeof obj.code === 'number') {
    out.errorCode = preferProtocolErrorCode(out.errorCode, obj.code);
  }
  if (!out.message && typeof obj.message === 'string') out.message = obj.message;
  if (!out.message && typeof obj.status_message === 'string') out.message = obj.status_message;
  if (!out.message && typeof obj.status_msg === 'string') out.message = obj.status_msg;
  if (!out.message && typeof obj.error === 'string') out.message = obj.error;

  // ── pass 3: message string fallback ──────────────────────────────────────
  // Some SDKs throw APIError whose toString() is
  // `[Error] <status> <json-body>`, Vercel / Vercel AI re-wrappers, etc.)
  // collapse the typed fields into a plain text `message` string before
  // throwing. Try to recover the signal from that string when typed fields
  // didn't already cover it.
  for (const strKey of [
    'message',
    'status_message',
    'status_msg',
    'errorDetail',
    'error',
  ] as const) {
    const strVal = obj[strKey];
    if (
      typeof strVal !== 'string' ||
      strVal.length === 0 ||
      isLLMProviderRefusalMessage(strVal) ||
      isLLMIncompleteStreamMessage(strVal)
    ) {
      continue;
    }
    const fromMsg = extractFromMessageString(strVal);
    if (fromMsg.upstreamStatusCode !== undefined) {
      out.statusCode = preferUpstreamOrSpecificStatus(out.statusCode, fromMsg.upstreamStatusCode);
    }
    const confirmedFromMsg = preferSpecificHttpStatus(
      fromMsg.structuredHttpStatus,
      fromMsg.explicitPrefixHttpStatus,
    );
    if (confirmedFromMsg !== undefined) {
      out.statusCode = preferUpstreamOrSpecificStatus(out.statusCode, confirmedFromMsg);
    }
    out.statusCode ??= fromMsg.statusCode;
    out.errorCode = preferProtocolErrorCode(out.errorCode, fromMsg.errorCode);
    if (strKey === 'message' && fromMsg.message) out.message = fromMsg.message;
  }

  return out;
}

// extractFromMessageString — best-effort parse of a raw error-message
// string for an HTTP status prefix and an embedded JSON body.
//
// Handles shapes seen in real cloud-runtime logs:
//
//   `[Error] 401 {"type":"error","error":{"type":"authentication_error",
//                                          "message":"invalid api key"},
//                 "request_id":"..."}`   (Messages-compatible providers)
//   `Provider API error (429): rate limited`
//   `OpenAI 401: invalid api key`
//   `500 Internal Server Error - {"status_code":1400010161,...}`
//
// Returns `{ statusCode?, message? }`:
//   - statusCode: first 3-digit HTTP-shaped number in [400, 599] found in
//     the prefix segment (before the first `{`). Stops at 599 so random
//     numeric content in JSON body doesn't trigger false positives.
//   - message: the most specific human-readable message found in the
//     embedded JSON (`error.message` → `message` → `error` as string).
function extractNumericStatusesFromJson(
  raw: unknown,
  depth = 0,
): {
  structuredHttpStatus?: number;
  explicitPrefixHttpStatus?: number;
  upstreamStatusCode?: number;
} {
  if (depth > 3 || typeof raw !== 'object' || raw === null) return {};
  const obj = raw as Record<string, unknown>;
  let nestedHttp: number | undefined;
  let nestedPrefix: number | undefined;
  let nestedUpstream: number | undefined;
  if (typeof obj.responseBody === 'string' && obj.responseBody.length <= 64_000) {
    try {
      const inner = extractNumericStatusesFromJson(JSON.parse(obj.responseBody), depth + 1);
      nestedHttp = inner.structuredHttpStatus;
      nestedPrefix = inner.explicitPrefixHttpStatus;
      nestedUpstream = inner.upstreamStatusCode;
    } catch {
      // ignore parse fail
    }
  }
  const ownHttp = preferSpecificHttpStatus(
    preferSpecificHttpStatus(
      validErrorHttpStatus(obj.statusCode),
      validErrorHttpStatus(obj.status),
    ),
    validErrorHttpStatus(obj.status_code),
  );
  for (const strKey of [
    'errorDetail',
    'message',
    'status_message',
    'status_msg',
    'error',
  ] as const) {
    const strVal = obj[strKey];
    if (
      typeof strVal === 'string' &&
      strVal.length > 0 &&
      strVal.length <= 64_000 &&
      !isLLMProviderRefusalMessage(strVal) &&
      !isLLMIncompleteStreamMessage(strVal)
    ) {
      const inner = extractFromMessageString(strVal, depth + 1);
      const allowInnerPrefix =
        ownHttp === undefined ||
        ownHttp === 500 ||
        HAS_EXPLICIT_HTTP_WRAPPER_MARKER_RE.test(strVal);
      const effectiveInnerPrefix = allowInnerPrefix ? inner.explicitPrefixHttpStatus : undefined;
      nestedHttp = preferSpecificHttpStatus(
        nestedHttp,
        preferSpecificHttpStatus(inner.structuredHttpStatus, effectiveInnerPrefix),
      );
      nestedPrefix = preferSpecificHttpStatus(nestedPrefix, effectiveInnerPrefix);
      nestedUpstream = preferUpstreamOrSpecificStatus(nestedUpstream, inner.upstreamStatusCode);
    }
  }
  for (const key of ['error', 'data', 'cause']) {
    const inner = extractNumericStatusesFromJson(obj[key], depth + 1);
    nestedHttp = preferSpecificHttpStatus(nestedHttp, inner.structuredHttpStatus);
    nestedPrefix = preferSpecificHttpStatus(nestedPrefix, inner.explicitPrefixHttpStatus);
    nestedUpstream = preferUpstreamOrSpecificStatus(nestedUpstream, inner.upstreamStatusCode);
  }
  const ownUpstream = preferUpstreamOrSpecificStatus(
    validInteger(obj.status_code),
    preferUpstreamOrSpecificStatus(validInteger(obj.statusCode), validInteger(obj.status)),
  );
  const structuredHttpStatus = preferSpecificHttpStatus(ownHttp, nestedHttp);
  const upstreamStatusCode = preferUpstreamOrSpecificStatus(ownUpstream, nestedUpstream);
  return {
    ...(structuredHttpStatus !== undefined ? { structuredHttpStatus } : {}),
    ...(nestedPrefix !== undefined ? { explicitPrefixHttpStatus: nestedPrefix } : {}),
    ...(upstreamStatusCode !== undefined ? { upstreamStatusCode } : {}),
  };
}

const BOUNDED_STATUS_PREFIX_CHARS = 512;
const PREFIX_NETWORK_URL_RE = /\b(?:https?|wss?|socks4a?|socks5h?):\/\/[^\s/'"]+/gi;
const PREFIX_HOST_PORT_RE =
  /(?:\b[a-z0-9-]+(?:\.[a-z0-9-]+)+|\[[0-9a-f:]+\]|\blocalhost):\d{2,5}\b/gi;
const PREFIX_EXPLICIT_PORT_RE = /\bport\s+\d{2,5}\b/gi;
const HAS_EXPLICIT_HTTP_WRAPPER_MARKER_RE =
  /^(?:\s*(?:\[Error\]|(?:API(?:Call)?|HTTP)?Error:))+\s*[45]\d{2}\b|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:[\s_-]*code)?|error\s+code)\s*[:= ]\s*\(?[45]\d{2}\)?\b|^\s*[45]\d{2}\s*\{/i;
const TOKEN_QUALIFIER_SOURCE =
  '(?:(?:input|output|prompt|completion|cached|cache|reasoning|thinking|context|total|max|maximum|min|minimum|remaining|available|free|used|more|extra|additional)\\s+)?';
const QUANTITY_UNIT_SUFFIX_SOURCE =
  '(?:(?:s|m|h|d|b)\\b|\\s+(?:s|m|h|d)\\b(?=\\s*(?:$|[.,;)\\]}]|(?:until|remaining|left|ago|elapsed|later|backoff|delay|wait|cooldown|timeout|to\\b|before\\b|per\\b|\\/)))|\\s*(?:(?:ms|msecs?|milliseconds?|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|bytes?|kb|kib|mb|mib|gb|gib|rpm|tpm|qps|rps)\\b|' +
  `${TOKEN_QUALIFIER_SOURCE}(?:tokens\\b|token\\(s\\))|(?:sec|second|min|minute|hr|hour|day|byte)\\(s\\)|requests?(?:\\(s\\))?\\s*(?:per\\b|\\/|(?:remaining|left|allowed|used)\\b|in\\s+(?:the\\s+)?(?:\\d|last\\b|past\\b|current\\b|this\\b|window\\b))))` +
  '(?!(?:\\.[A-Za-z0-9_]|=))';
const PREFIX_QUANTITY_UNIT_RE = new RegExp(`\\b[45]\\d{2}${QUANTITY_UNIT_SUFFIX_SOURCE}`, 'gi');
const PREFIX_DIAGNOSTIC_COUNTER_RE =
  /(?:\b|[a-z0-9_-]+[_-])(?:(?:last|max|min|peer|local|remote|parent|child|root|current|next|prev|goaway|rst)?(?:frame|stream|chunk|packet|ping|window|conn|connection|channel|socket)|sequence|seq|line|column|col|offset|index|pos|position|attempt|step|turn|retry|fd|pid|id)s?(?:[_-]?(?:id|no|num|number|index|type|size)|\s+(?:id|no\.?|num(?:ber)?|index|type|size))?\s*(?:[:=#]\s*)?\(?[45]\d{2}\)?\b/gi;
const EXPLICIT_LEADING_OR_KEYWORD_HTTP_STATUS_RE = new RegExp(
  `^(?:\\s*(?:\\[Error\\]|(?:API(?:Call)?|HTTP)?Error:))*\\s*([45]\\d{2})(?=(?:\\s|$|:(?!\\d)))(?!${QUANTITY_UNIT_SUFFIX_SOURCE})|\\b(?:HTTP(?:\\/\\d(?:\\.\\d)?)?|status(?:[\\s_-]*code)?|error\\s+code)\\s*[:= ]\\s*\\(?([45]\\d{2})\\)?(?=\\b|\\s|$|:)`,
  'i',
);
const EXPLICIT_LABELED_HTTP_STATUS_RE =
  /^\s*([A-Za-z][A-Za-z0-9_.-]*(?:\s+[A-Za-z][A-Za-z0-9_.-]*){0,3})\s+\(?([45]\d{2})\)?\s*[:-](?!\d)/;
const NON_STATUS_PREFIX_LABEL_WORDS = new Set([
  'on',
  'at',
  'in',
  'after',
  'within',
  'for',
  'from',
  'to',
  'of',
  'by',
  'with',
  'frame',
  'stream',
  'chunk',
  'sequence',
  'seq',
  'line',
  'column',
  'col',
  'offset',
  'byte',
  'char',
  'index',
  'pos',
  'position',
  'attempt',
  'step',
  'turn',
  'retry',
  'packet',
  'id',
  'pid',
  'port',
  'fd',
  'item',
  'part',
  'block',
  'page',
  'row',
  'token',
  'tokens',
  'elapsed',
  'took',
  'waited',
  'remaining',
  'limit',
  'max',
  'min',
  'size',
  'length',
  'count',
  'number',
  'num',
  'no',
]);

function stripUrlAndPortNoise(prefix: string): string {
  return prefix
    .slice(0, BOUNDED_STATUS_PREFIX_CHARS)
    .replace(PREFIX_NETWORK_URL_RE, ' ')
    .replace(PREFIX_HOST_PORT_RE, ' ')
    .replace(PREFIX_EXPLICIT_PORT_RE, ' ');
}

function stripStatusPrefixNoise(prefix: string): string {
  return stripUrlAndPortNoise(prefix)
    .replace(PREFIX_DIAGNOSTIC_COUNTER_RE, ' ')
    .replace(PREFIX_QUANTITY_UNIT_RE, ' ');
}

function extractExplicitPrefixHttpStatus(prefix: string): number | undefined {
  if (!prefix) return undefined;
  const stripped = stripStatusPrefixNoise(prefix);
  const direct = stripped.match(EXPLICIT_LEADING_OR_KEYWORD_HTTP_STATUS_RE);
  const directRaw = direct?.[1] ?? direct?.[2];
  if (directRaw) {
    const n = Number(directRaw);
    return Number.isFinite(n) && n >= 400 && n <= 599 ? n : undefined;
  }
  const labeled = stripped.match(EXPLICIT_LABELED_HTTP_STATUS_RE);
  if (!labeled) return undefined;
  const label = labeled[1] ?? '';
  const lastWord = label.trim().split(/\s+/u).pop()?.toLowerCase() ?? '';
  if (
    NON_STATUS_PREFIX_LABEL_WORDS.has(lastWord) ||
    isLLMTransportNetworkSignal(label) ||
    isLLMTransportTimeoutSignal(label)
  ) {
    return undefined;
  }
  const n = Number(labeled[2]);
  return Number.isFinite(n) && n >= 400 && n <= 599 ? n : undefined;
}

function extractPrefixHttpStatus(prefix: string): number | undefined {
  if (!prefix) return undefined;
  const strippedPrefix = stripStatusPrefixNoise(prefix);
  const m = strippedPrefix.match(/\b([45]\d{2})\b/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 400 && n <= 599 ? n : undefined;
}

function extractFromMessageString(
  s: string,
  depth = 0,
): {
  statusCode?: number;
  structuredHttpStatus?: number;
  explicitPrefixHttpStatus?: number;
  fromByokAttribution?: boolean;
  upstreamStatusCode?: number;
  errorCode?: number;
  message?: string;
} {
  const out: {
    statusCode?: number;
    structuredHttpStatus?: number;
    explicitPrefixHttpStatus?: number;
    fromByokAttribution?: boolean;
    upstreamStatusCode?: number;
    errorCode?: number;
    message?: string;
  } = {};
  if (!s || depth > 4) return out;

  // 0. Unwrap BYOK attribution envelopes (`BYOK upstream error: {...}` or
  //    `BYOK provider <id> upstream error: <detail>`) so user-chosen provider IDs
  //    never feed status heuristics and inner 4xx/business statuses survive intact.
  const attributed = parseByokErrorAttribution(s);
  if (attributed && attributed.errorDetail !== s) {
    out.fromByokAttribution = true;
    const detailExtract = extractFromMessageString(attributed.errorDetail, depth + 1);
    if (detailExtract.structuredHttpStatus !== undefined) {
      out.structuredHttpStatus = detailExtract.structuredHttpStatus;
    }
    if (detailExtract.explicitPrefixHttpStatus !== undefined) {
      out.explicitPrefixHttpStatus = detailExtract.explicitPrefixHttpStatus;
    }
    if (detailExtract.upstreamStatusCode !== undefined) {
      out.upstreamStatusCode = detailExtract.upstreamStatusCode;
    }
    if (detailExtract.statusCode !== undefined) {
      out.statusCode = detailExtract.statusCode;
    }
    if (attributed.errorCode !== undefined) {
      out.errorCode = attributed.errorCode;
    } else if (detailExtract.errorCode !== undefined) {
      out.errorCode = detailExtract.errorCode;
    }
    out.message = detailExtract.message ?? attributed.message;
    return out;
  }

  if (
    isLLMProviderRefusalMessage(s) ||
    isLLMIncompleteStreamMessage(s) ||
    isLLMGoogleDeterministicToolStopMessage(s) ||
    isLLMGoogleMalformedResponseMessage(s)
  ) {
    return out;
  }

  // 1. Find the embedded JSON body (first `{` ... last `}`) and bounded prefix HTTP status.
  const firstBrace = s.indexOf('{');
  const lastBrace = s.lastIndexOf('}');
  const prefix = firstBrace >= 0 ? s.slice(0, firstBrace) : s;
  const explicitPrefixStatus = extractExplicitPrefixHttpStatus(prefix);
  const prefixStatusCode = explicitPrefixStatus ?? extractPrefixHttpStatus(prefix);
  if (explicitPrefixStatus !== undefined) {
    out.explicitPrefixHttpStatus = explicitPrefixStatus;
  }
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const jsonSlice = s.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(jsonSlice) as unknown;
      const innerExtract = tryExtractFromPayload(parsed);
      const jsonStatuses = extractNumericStatusesFromJson(parsed, depth + 1);
      if (jsonStatuses.structuredHttpStatus !== undefined) {
        out.structuredHttpStatus = preferSpecificHttpStatus(
          out.structuredHttpStatus,
          jsonStatuses.structuredHttpStatus,
        );
      }
      if (jsonStatuses.explicitPrefixHttpStatus !== undefined) {
        out.explicitPrefixHttpStatus = preferSpecificHttpStatus(
          out.explicitPrefixHttpStatus,
          jsonStatuses.explicitPrefixHttpStatus,
        );
      }
      if (jsonStatuses.upstreamStatusCode !== undefined) {
        out.upstreamStatusCode = preferUpstreamOrSpecificStatus(
          out.upstreamStatusCode,
          jsonStatuses.upstreamStatusCode,
        );
      }
      const combinedJsonStatus = preferUpstreamOrSpecificStatus(
        jsonStatuses.upstreamStatusCode,
        jsonStatuses.structuredHttpStatus,
      );
      out.statusCode =
        combinedJsonStatus !== undefined
          ? preferUpstreamOrSpecificStatus(explicitPrefixStatus, combinedJsonStatus)
          : prefixStatusCode;
      if (
        innerExtract.statusCode !== undefined &&
        (out.statusCode === undefined ||
          statusCodeRank(innerExtract.statusCode) > statusCodeRank(out.statusCode))
      ) {
        out.statusCode = innerExtract.statusCode;
      }
      if (innerExtract.errorCode !== undefined) out.errorCode = innerExtract.errorCode;
      if (innerExtract.message) out.message = innerExtract.message;
    } catch {
      // ignore — not JSON
    }
  }

  // 2. Fallback to bounded prefix HTTP status when no JSON status applied.
  if (out.statusCode === undefined && prefixStatusCode !== undefined) {
    out.statusCode = prefixStatusCode;
  }

  return out;
}

/**
 * 把 LLM 调用抛出的 raw err 归一化成 session-status status_code + sanitized message。
 *
 * 优先级:
 *   1. payload 里显式带的 `errorCode` / `code` (status_code enum) 直接用
 *   2. provider 流缺失 stop_reason(`stream ended without stop_reason`)→ LLM_UPSTREAM_ERROR(50113);
 *      其后诊断里的计数/毫秒数不参与下面的数字判定
 *   3. payload 里的上游 `status_code` 命中 UPSTREAM_STATUS_CODE_MAP(MiniMax 1400010161 / 2056 / 2067)
 *   4. message-only quota/credits signal, e.g. "usage limit exceeded (2056)"
 *   5. HTTP 429 + TPM provider message code → LLM_TPM_RATE_LIMITED(50150)
 *   6. LLM HTTP timeout signal → LLM_UPSTREAM_ERROR(50113)
 *   7. LLM transport network signal → LLM_UPSTREAM_ERROR(50113)
 *   8. payload / `err.statusCode` 是 HTTP status → mapUpstreamHttpError
 *
 * 返 `null` 表示不识别(caller 走 fallback ProtocolErrorCode.INTERNAL_ERROR)。
 *
 * `message` 字段优先用 payload 里 sanitized message(string_message / message /
 * error 文本字段);err.message 兜底。
 */
function extractConfirmedHttpStatusFromRaw(raw: unknown, depth = 0): number | undefined {
  if (depth > 3 || typeof raw !== 'object' || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  let nested: number | undefined;
  if (typeof obj.responseBody === 'string' && obj.responseBody.length <= 64_000) {
    try {
      nested = extractConfirmedHttpStatusFromRaw(JSON.parse(obj.responseBody), depth + 1);
    } catch {
      // ignore parse fail
    }
  }
  for (const key of ['error', 'data', 'cause']) {
    nested = preferSpecificHttpStatus(
      nested,
      extractConfirmedHttpStatusFromRaw(obj[key], depth + 1),
    );
  }
  const own = preferSpecificHttpStatus(
    preferSpecificHttpStatus(
      validErrorHttpStatus(obj.statusCode),
      validErrorHttpStatus(obj.status),
    ),
    validErrorHttpStatus(obj.status_code),
  );
  let status = preferSpecificHttpStatus(own, nested);
  for (const strKey of [
    'message',
    'status_message',
    'status_msg',
    'errorDetail',
    'error',
  ] as const) {
    const strVal = obj[strKey];
    if (
      typeof strVal === 'string' &&
      strVal.length > 0 &&
      !isLLMProviderRefusalMessage(strVal) &&
      !isLLMIncompleteStreamMessage(strVal)
    ) {
      const fromMsg = extractFromMessageString(strVal, depth + 1);
      status = preferSpecificHttpStatus(
        status,
        preferSpecificHttpStatus(fromMsg.structuredHttpStatus, fromMsg.explicitPrefixHttpStatus),
      );
    }
  }
  return status;
}

export function classifyLLMErrorToCode(
  err: unknown,
): { status_code: ClassifiedErrorStatusCode; message: string } | null {
  // Accept plain strings (some callers — notably pi-turn-runner capturing
  // `agent.state.errorMessage`) have already collapsed the typed error
  // shape into a single line. Wrap into `{message: str}` so the existing
  // `pass 3` string-fallback inside `tryExtractFromPayload` (status prefix
  // + embedded JSON parse) still fires.
  const normalized = typeof err === 'string' ? { message: err } : err;
  // A provider refusal is a policy outcome, not a transport/quota error. Its explanation text is
  // provider-controlled, so never derive status codes from it.
  if (isLLMProviderRefusalMessage(typeof err === 'string' ? err : extractErrorMessage(err))) {
    return null;
  }
  const extracted = tryExtractFromPayload(normalized);
  if (extracted.errorCode !== undefined) {
    if (isClassifiedErrorStatusCode(extracted.errorCode)) {
      return {
        status_code: extracted.errorCode,
        message: extracted.message ?? fallbackMessage(err),
      };
    }
  }
  // 1b. Provider stream truncated before a stop_reason. Its diagnostics are
  // event counts and timings, so stop before any numeric status/quota check.
  if (isLLMIncompleteStreamMessage(extracted.message ?? fallbackMessage(err))) {
    return {
      status_code: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
      message: extracted.message ?? fallbackMessage(err),
    };
  }
  if (isLLMGoogleDeterministicToolStopMessage(extracted.message ?? fallbackMessage(err))) {
    return null;
  }
  if (extracted.statusCode !== undefined && UPSTREAM_STATUS_CODE_MAP[extracted.statusCode]) {
    return {
      status_code: UPSTREAM_STATUS_CODE_MAP[extracted.statusCode]!,
      message: extracted.message ?? fallbackMessage(err),
    };
  }

  const codeMessage = extracted.message ?? fallbackMessage(err);
  const isMalformedResponse = isLLMGoogleMalformedResponseMessage(codeMessage);

  // 3. Message-only quota fallback. Some SDK/proxy wrappers collapse the
  // Treat the business signal in the text as stronger than the transport status.
  if (!isMalformedResponse) {
    const messageOnly = classifyQuotaSignalFromMessage(codeMessage);
    if (messageOnly) return messageOnly;
  }

  const transportCode = extractErrorCode(err);
  const confirmedHttpStatus = extractConfirmedHttpStatusFromRaw(normalized);
  const httpStatus = preferSpecificHttpStatus(
    confirmedHttpStatus,
    validErrorHttpStatus(extracted.statusCode),
  );

  // 4. Provider TPM/rate-window fallback. These 429s are short-term request
  // throttles, not quota exhaustion, so they get their own product code.
  if (
    confirmedHttpStatus === 429 &&
    !isMalformedResponse &&
    isLLMTpmRateLimitMessage(codeMessage)
  ) {
    return {
      status_code: LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED,
      message: codeMessage,
    };
  }

  // 5. Structured business HTTP statuses remain stronger than transport text.
  // Unstructured bare numbers in prose (such as `frame 429`) wait until after
  // timeout/network checks so real disconnects are never stamped as 50111.
  if (
    confirmedHttpStatus !== undefined &&
    (confirmedHttpStatus < 500 || confirmedHttpStatus === 529)
  ) {
    const mapped = mapUpstreamHttpError(confirmedHttpStatus);
    if (mapped !== undefined) {
      return { status_code: mapped, message: codeMessage };
    }
  }

  if (isMalformedResponse) {
    return {
      status_code: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
      message: codeMessage,
    };
  }

  // 6. LLM HTTP timeout fallback. A transport deadline does not prove that
  // the provider returned an explicit cluster-overload response.
  const timeoutMessage = codeMessage;
  if (
    extracted.statusCode === LLM_TIMEOUT_UPSTREAM_STATUS_CODE ||
    LLM_TIMEOUT_UPSTREAM_STATUS_CODE_RE.test(timeoutMessage) ||
    isLLMHttpTimeoutSignal(err, timeoutMessage)
  ) {
    return {
      status_code: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
      message: timeoutMessage,
    };
  }

  // 7. Generic 5xx HTTP status fallback, or transport network fallback before
  //    falling back to unstructured prose numbers.
  if (confirmedHttpStatus !== undefined) {
    const mapped = mapUpstreamHttpError(confirmedHttpStatus);
    if (mapped !== undefined) {
      return { status_code: mapped, message: extracted.message ?? fallbackMessage(err) };
    }
  }

  // 8. LLM transport network fallback. No dedicated daemon wire code exists for
  // network, so use the generic upstream code while preserving the raw detail.
  const networkMessage = codeMessage;
  if (isLLMTransportNetworkSignal(networkMessage) || isLLMTransportNetworkCode(transportCode)) {
    return {
      status_code: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
      message: networkMessage,
    };
  }

  // 9. Remaining unstructured HTTP status or unmapped upstream status_code (>= 400).
  if (httpStatus === 429 && isLLMTpmRateLimitMessage(codeMessage)) {
    return {
      status_code: LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED,
      message: codeMessage,
    };
  }
  if (httpStatus !== undefined) {
    const mapped = mapUpstreamHttpError(httpStatus);
    if (mapped !== undefined) {
      return { status_code: mapped, message: extracted.message ?? fallbackMessage(err) };
    }
  }
  if (extracted.statusCode !== undefined && extracted.statusCode >= 400) {
    return {
      status_code: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
      message: extracted.message ?? fallbackMessage(err),
    };
  }
  return null;
}

function fallbackMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'LLM call failed';
}
