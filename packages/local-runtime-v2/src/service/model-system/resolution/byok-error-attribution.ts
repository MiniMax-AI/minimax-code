import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  streamSimple,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import {
  classifyLLMErrorToCode,
  isLLMProviderRefusalMessage,
  LLM_ERROR_CODES,
  MINIMAX_INSUFFICIENT_BALANCE_CODE,
  MINIMAX_TOKEN_PLAN_LIMIT_CODE,
  normalizeLLMError,
  readMiniMaxCodeSuffix,
  readMiniMaxUsageLimitCode,
  tryExtractFromPayload,
} from '@mavis/shared/llm-error-classifier';
import {
  BYOK_UPSTREAM_ERROR_SOURCE,
  formatByokErrorAttribution,
  parseByokErrorAttribution,
} from '@mavis/shared/byok-error-attribution';
import { redactSecretText } from '@mavis/shared/logging/redact-log-secret';
import { isMiniMaxApiEndpoint } from '../catalog/minimax-api.js';
import { MINIMAX_API_PROVIDER_ID } from '../identity.js';

const MAX_ERROR_MESSAGE_LENGTH = 1_200;

/**
 * Protocols whose SDK error text carries no HTTP status: `@google/genai` throws an `ApiError`
 * whose `message` is the bare JSON body and whose `status` alone holds the code. Pi hands that
 * error to `onProviderError` before it flattens it to text, so the status is read there.
 */
const STATUS_FROM_PROVIDER_ERROR: ReadonlySet<string> = new Set(['google-generative-ai']);

/** The HTTP error status a provider's typed error carries, if any. */
function providerErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  for (const value of [status, statusCode]) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599)
      return value;
  }
  return undefined;
}

export function withByokErrorAttribution(input: {
  readonly streamFn?: StreamFn;
  readonly providerId: string;
  readonly apiKeyRoute?: boolean;
}): StreamFn {
  const base = input.streamFn ?? streamSimple;
  return (async (model, context, options) => {
    // One request's own status: every attempt calls this stream function anew.
    const directMiniMax = input.apiKeyRoute && isMiniMaxApiEndpoint(model.api, model.baseUrl);
    let observedStatus: number | undefined;
    let providerError: unknown;
    const callerOnProviderError = options?.onProviderError;
    const observedOptions: typeof options =
      directMiniMax || STATUS_FROM_PROVIDER_ERROR.has(model.api)
        ? {
            ...options,
            onProviderError: (error, responseModel) => {
              // OpenAI-compatible SDKs can drop error.code from the stream's error text.
              if (directMiniMax) providerError = error;
              else observedStatus = providerErrorStatus(error) ?? observedStatus;
              callerOnProviderError?.(error, responseModel);
            },
          }
        : options;
    const formatError = (raw: unknown) =>
      formatByokErrorMessage(
        raw,
        input.providerId,
        observedStatus,
        directMiniMax ? (providerError ?? raw) : undefined,
      );
    try {
      const stream = await base(model, context, observedOptions);
      return wrapStream(stream, formatError, options?.signal);
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      throw new Error(formatError(error));
    }
  }) as StreamFn;
}

function existingAttribution(rawMessage: string, providerId: string): string | undefined {
  const existing = parseByokErrorAttribution(rawMessage);
  if (existing) {
    if (!existing.viaMiniMaxApi) return rawMessage;
    // A provider response cannot attest to the route on which we received it.
    return formatByokErrorAttribution({
      providerId,
      errorCode: existing.errorCode ?? LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
      detail: existing.errorDetail,
    });
  }
}

function formatByokErrorMessage(
  raw: unknown,
  providerId: string,
  status: number | undefined,
  miniMaxError: unknown,
): string {
  const rawMessage = errorText(raw);
  const existing = existingAttribution(rawMessage, providerId);
  if (existing) return existing;
  // A status the text lacks is put in front of it, as other SDKs write it ("403 {...}"), so the
  // classification, the retry and the key switch read the same text for every protocol.
  const statusText =
    status !== undefined && rawMessage && !/^[1-5]\d\d /u.test(rawMessage)
      ? `${status} ${rawMessage}`
      : undefined;
  const text = statusText ?? rawMessage;
  const source = statusText ?? raw;
  const classified = classifyLLMErrorToCode(source);
  const errorCode = classified?.status_code ?? LLM_ERROR_CODES.LLM_UPSTREAM_ERROR;
  const detail = redactByokErrorMessage(
    withHttpStatus({
      detail: classified?.message ?? text,
      raw,
      observedStatus: status,
      rawMessage: text,
      errorCode,
    }) || 'LLM provider request failed',
  );
  return formatProviderFailure({ providerId, errorCode, detail }, raw, miniMaxError);
}

function formatProviderFailure(
  failure: Parameters<typeof formatByokErrorAttribution>[0],
  raw: unknown,
  miniMaxError: unknown,
): string {
  const { providerId, errorCode, detail } = failure;
  // The built-in plan limit already has its own wire format and impression counter.
  const builtInLimit =
    providerId === MINIMAX_API_PROVIDER_ID && errorCode === LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED;
  if (builtInLimit) {
    return formatByokErrorAttribution({
      ...failure,
      detail: withMiniMaxUsageLimitCode(detail, raw),
    });
  }
  const quotaCode = miniMaxApiQuotaCode(miniMaxError, detail, errorCode);
  return formatByokErrorAttribution({
    ...failure,
    viaMiniMaxApi: quotaCode !== undefined,
    detail: quotaCode === undefined ? detail : withCodeSuffix(detail, quotaCode),
  });
}

/** The SDK may drop provider codes when flattening a JSON response into the displayed detail. */
function collectResponseCodes(raw: unknown, codes: Set<number>): void {
  if (!raw) return;
  let data;
  if (typeof raw === 'string') {
    const start = raw.indexOf('{');
    if (start < 0) return;
    try {
      data = JSON.parse(raw.slice(start, raw.lastIndexOf('}') + 1));
    } catch {
      return;
    }
  } else {
    data = raw;
  }
  for (const item of [data, data.error, data.base_resp, data.error?.base_resp]) {
    if (!item || typeof item !== 'object') continue;
    for (const value of [item.status_code, item.code]) {
      const code = numericBusinessCode(value);
      if (code !== undefined) codes.add(code);
    }
    addSuffix(item.message, codes);
    addSuffix(item.status_msg, codes);
  }
}

function numericBusinessCode(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  return /^\d{4,}$/u.test(String(value)) ? Number(value) : undefined;
}

function addSuffix(message: unknown, codes: Set<number>): void {
  if (typeof message !== 'string') return;
  const suffix = readMiniMaxCodeSuffix(message);
  if (suffix !== undefined) codes.add(suffix);
}

/** Conflicting signals must stay on the generic provider banner. */
function readQuotaCode(raw: unknown, detail: string, protocolCode: number): number | undefined {
  const { statusCode, errorCode, message } = tryExtractFromPayload(
    typeof raw === 'string' ? { message: raw } : raw,
  );
  const codes = new Set<number>();
  if (statusCode !== undefined && statusCode >= 1000) codes.add(statusCode);
  if (errorCode !== undefined && errorCode >= 1000) codes.add(errorCode);
  collectResponseCodes(raw, codes);
  if (raw instanceof Error) collectResponseCodes(raw.message, codes);
  collectResponseCodes(rawResponseBody(raw), codes);
  addSuffix(message, codes);
  addSuffix(detail, codes);
  codes.delete(protocolCode);
  return codes.size === 1 ? codes.values().next().value : undefined;
}

function miniMaxApiQuotaCode(raw: unknown, detail: string, errorCode: number): number | undefined {
  if (raw === undefined) return;
  const balance = errorCode === LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED;
  if (!balance && errorCode !== LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED) return undefined;
  const code = readQuotaCode(raw, detail, errorCode);
  if (balance) {
    return code === MINIMAX_INSUFFICIENT_BALANCE_CODE &&
      /\binsufficient\s+balance\b|余额不足/iu.test(detail)
      ? code
      : undefined;
  }
  return code === MINIMAX_TOKEN_PLAN_LIMIT_CODE ? code : undefined;
}

/** Flattening JSON drops status_code. Preserve it in the numeric slot used by SDK errors. */
function withMiniMaxUsageLimitCode(detail: string, raw: unknown): string {
  const code = readMiniMaxUsageLimitCode(raw);
  if (code === undefined || readMiniMaxUsageLimitCode(detail) === code) return detail;
  return withCodeSuffix(detail, code);
}

function withCodeSuffix(detail: string, code: number): string {
  if (readMiniMaxCodeSuffix(detail) === code) return detail;
  const suffix = ` (${code})`;
  return detail.slice(0, MAX_ERROR_MESSAGE_LENGTH - suffix.length) + suffix;
}

const JSON_INVALID_REQUEST_TYPE_RE = /["'](?:type|code)["']\s*:\s*["']invalid_request_error["']/iu;

interface ByokHttpStatusInput {
  readonly detail: string;
  readonly raw: unknown;
  readonly observedStatus: number | undefined;
  readonly rawMessage: string;
  readonly errorCode: number;
}

function rawResponseBody(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const body = (raw as { responseBody?: unknown }).responseBody;
  return typeof body === 'string' ? body : undefined;
}

function withInvalidRequestMarker(detail: string, raw: unknown, rawMessage: string): string {
  const body = rawResponseBody(raw);
  const hasInvalidRequestType =
    JSON_INVALID_REQUEST_TYPE_RE.test(rawMessage) ||
    (body !== undefined && JSON_INVALID_REQUEST_TYPE_RE.test(body));
  return hasInvalidRequestType && !/\binvalid_request_error\b/iu.test(detail)
    ? `[invalid_request_error] ${detail}`
    : detail;
}

function structuredStatusOf(input: ByokHttpStatusInput): number | undefined {
  const rawObj = typeof input.raw === 'object' && input.raw !== null ? { raw: input.raw } : {};
  const statusObj = input.observedStatus !== undefined ? { statusCode: input.observedStatus } : {};
  return normalizeLLMError({
    ...rawObj,
    ...statusObj,
    errorMessage: input.rawMessage,
  }).facts.structuredHttpStatus;
}

function preservedHttpStatus(input: ByokHttpStatusInput): number | undefined {
  const prefix = /^([1-5]\d\d) /u.exec(input.rawMessage)?.[1];
  const prefixNum = prefix !== undefined ? Number(prefix) : undefined;
  const structured = structuredStatusOf(input);
  if (input.errorCode !== LLM_ERROR_CODES.LLM_UPSTREAM_ERROR) {
    return prefixNum !== undefined ? (structured ?? prefixNum) : undefined;
  }
  return structured !== undefined && (structured < 500 || structured === 529)
    ? structured
    : prefixNum;
}

function alreadyCarriesEqualOrStrongerStatus(detail: string, status: number): boolean {
  if (detail.startsWith(`${status} `)) return true;
  const existing = normalizeLLMError({ errorMessage: detail }).facts.structuredHttpStatus;
  if (existing === undefined) return false;
  return (
    existing === status ||
    normalizeLLMError({ statusCode: status, errorMessage: detail }).facts.structuredHttpStatus ===
      existing
  );
}

function withHttpStatus(input: ByokHttpStatusInput): string {
  const { detail, raw, rawMessage, errorCode } = input;
  if (isLLMProviderRefusalMessage(rawMessage) || isLLMProviderRefusalMessage(detail)) {
    return detail;
  }
  const status = preservedHttpStatus(input);
  const keepInvalidMarker =
    errorCode === LLM_ERROR_CODES.LLM_UPSTREAM_ERROR &&
    (status === undefined || (status >= 400 && status < 500));
  const next = keepInvalidMarker ? withInvalidRequestMarker(detail, raw, rawMessage) : detail;
  if (status === undefined || !next) return next;
  return alreadyCarriesEqualOrStrongerStatus(next, status) ? next : `${status} ${next}`;
}
function redactByokErrorMessage(message: string): string {
  return redactSecretText(message).slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

type FormatError = (raw: unknown) => string;

function wrapStream(
  stream: AssistantMessageEventStream,
  formatError: FormatError,
  signal: AbortSignal | undefined,
): AssistantMessageEventStream {
  const wrapped: AssistantMessageEventStream = Object.create(stream);
  Object.defineProperty(wrapped, Symbol.asyncIterator, {
    value: () => attributedEvents(stream, formatError, signal),
  });
  Object.defineProperty(wrapped, 'result', {
    value: () => attributedResult(stream, formatError, signal),
  });
  return wrapped;
}

async function* attributedEvents(
  stream: AssistantMessageEventStream,
  formatError: FormatError,
  signal: AbortSignal | undefined,
): AsyncGenerator<AssistantMessageEvent> {
  try {
    for await (const event of stream) {
      yield attributeEvent(event, formatError);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(formatError(error));
  }
}

async function attributedResult(
  stream: AssistantMessageEventStream,
  formatError: FormatError,
  signal: AbortSignal | undefined,
): Promise<AssistantMessage> {
  try {
    const final = await stream.result();
    return attributeMessage(final, formatError);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(formatError(error));
  }
}

function attributeEvent(
  event: AssistantMessageEvent,
  formatError: FormatError,
): AssistantMessageEvent {
  return event.type === 'error' && event.reason === 'error'
    ? { ...event, error: attributeMessage(event.error, formatError) }
    : event;
}

function attributeMessage(message: AssistantMessage, formatError: FormatError): AssistantMessage {
  return message.stopReason === 'error' && message.errorMessage
    ? {
        ...message,
        errorMessage: formatError(message.errorMessage),
      }
    : message;
}

function errorText(raw: unknown): string {
  if (raw instanceof Error) return raw.message;
  return typeof raw === 'string' ? raw : '';
}

/** @internal Exported only for focused tests. */
export { BYOK_UPSTREAM_ERROR_SOURCE };

export interface ByokErrorStatus {
  errorCode: number;
  message: string;
  errorSource: typeof BYOK_UPSTREAM_ERROR_SOURCE;
  errorDetail: string;
  errorProviderId: string;
}

export function parseByokErrorStatus(
  raw: unknown,
  fallbackErrorCode?: number,
): ByokErrorStatus | undefined {
  const attributed = parseByokErrorAttribution(errorText(raw));
  if (!attributed) return undefined;
  return {
    errorCode: attributed.errorCode ?? fallbackErrorCode ?? LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
    message: attributed.message,
    errorSource: BYOK_UPSTREAM_ERROR_SOURCE,
    errorDetail: attributed.errorDetail,
    errorProviderId: attributed.errorProviderId,
  };
}
