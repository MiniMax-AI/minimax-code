import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  streamSimple,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import { classifyLLMErrorToCode, LLM_ERROR_CODES } from '@mavis/shared/llm-error-classifier';
import {
  BYOK_UPSTREAM_ERROR_SOURCE,
  formatByokErrorAttribution,
  isByokErrorAttribution,
  parseByokErrorAttribution,
} from '@mavis/shared/byok-error-attribution';
import { redactSecretText } from '@mavis/shared/logging/redact-log-secret';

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
}): StreamFn {
  const base = input.streamFn ?? streamSimple;
  return (async (model, context, options) => {
    // One request's own status: every attempt calls this stream function anew.
    let observedStatus: number | undefined;
    const callerOnProviderError = options?.onProviderError;
    const observedOptions: typeof options = STATUS_FROM_PROVIDER_ERROR.has(model.api)
      ? {
          ...options,
          onProviderError: (error, responseModel) => {
            observedStatus = providerErrorStatus(error) ?? observedStatus;
            callerOnProviderError?.(error, responseModel);
          },
        }
      : options;
    const status = (): number | undefined => observedStatus;
    try {
      const stream = await base(model, context, observedOptions);
      return wrapStream(stream, input.providerId, options?.signal, status);
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      throw new Error(formatByokErrorMessage(error, input.providerId, status()));
    }
  }) as StreamFn;
}

function formatByokErrorMessage(raw: unknown, providerId: string, status?: number): string {
  const rawMessage = errorText(raw);
  if (isByokErrorAttribution(rawMessage)) return rawMessage;
  // A status the text lacks is put in front of it, as other SDKs write it ("403 {...}"), so the
  // classification, the retry and the key switch read the same text for every protocol.
  const statusText =
    status !== undefined && rawMessage && !/^[1-5]\d\d /u.test(rawMessage)
      ? `${status} ${rawMessage}`
      : undefined;
  const text = statusText ?? rawMessage;
  const classified = classifyLLMErrorToCode(statusText ?? raw);
  const detail = redactByokErrorMessage(
    withHttpStatus(classified?.message ?? text, text) || 'LLM provider request failed',
  );
  return formatByokErrorAttribution({
    errorCode: classified?.status_code ?? LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
    providerId,
    detail,
  });
}

/**
 * A JSON error body reduces to its inner `message`, which drops the HTTP status
 * (`413 {"type":"error",…}` becomes the bare sentence). Request-size recovery and
 * retry classification read this text and recognize the status, so keep it.
 */
function withHttpStatus(detail: string, rawMessage: string): string {
  const status = /^([1-5]\d\d) /u.exec(rawMessage)?.[1];
  return status && detail && !detail.startsWith(`${status} `) ? `${status} ${detail}` : detail;
}

function redactByokErrorMessage(message: string): string {
  return redactSecretText(message).slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

type ObservedStatus = () => number | undefined;

function wrapStream(
  stream: AssistantMessageEventStream,
  providerId: string,
  signal: AbortSignal | undefined,
  status: ObservedStatus,
): AssistantMessageEventStream {
  const wrapped: AssistantMessageEventStream = Object.create(stream);
  Object.defineProperty(wrapped, Symbol.asyncIterator, {
    value: () => attributedEvents(stream, providerId, signal, status),
  });
  Object.defineProperty(wrapped, 'result', {
    value: () => attributedResult(stream, providerId, signal, status),
  });
  return wrapped;
}

async function* attributedEvents(
  stream: AssistantMessageEventStream,
  providerId: string,
  signal: AbortSignal | undefined,
  status: ObservedStatus,
): AsyncGenerator<AssistantMessageEvent> {
  try {
    for await (const event of stream) {
      yield attributeEvent(event, providerId, status());
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(formatByokErrorMessage(error, providerId, status()));
  }
}

async function attributedResult(
  stream: AssistantMessageEventStream,
  providerId: string,
  signal: AbortSignal | undefined,
  status: ObservedStatus,
): Promise<AssistantMessage> {
  try {
    const final = await stream.result();
    return attributeMessage(final, providerId, status());
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(formatByokErrorMessage(error, providerId, status()));
  }
}

function attributeEvent(
  event: AssistantMessageEvent,
  providerId: string,
  status: number | undefined,
): AssistantMessageEvent {
  return event.type === 'error' && event.reason === 'error'
    ? { ...event, error: attributeMessage(event.error, providerId, status) }
    : event;
}

function attributeMessage(
  message: AssistantMessage,
  providerId: string,
  status: number | undefined,
): AssistantMessage {
  return message.stopReason === 'error' && message.errorMessage
    ? {
        ...message,
        errorMessage: formatByokErrorMessage(message.errorMessage, providerId, status),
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
