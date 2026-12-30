import { Buffer } from 'node:buffer';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { streamSimple, type SimpleStreamOptions } from '@earendil-works/pi-ai';

/**
 * Provider protocols whose Pi transport always serializes JSON and dispatches
 * over `options.fetch` (when no pre-built SDK `client` is injected).
 * Transports that may open WebSockets (e.g. `openai-codex-responses`) or use
 * vendor transports without `options.fetch` (e.g. Bedrock, Mistral, Vertex)
 * stay on the `onPayload` fallback gate.
 */
const FETCH_BACKED_JSON_APIS: ReadonlySet<string> = new Set([
  'anthropic-messages',
  'openai-completions',
  'openai-responses',
  'google-generative-ai',
]);

const FETCH_ADMITTED_PAYLOADS = new WeakSet<object>();

interface GuardedFetchMetadata {
  readonly baseFetch: SimpleStreamOptions['fetch'] | undefined;
  readonly maxRequestBodyBytes: number;
  readonly fallbackPayloadGetter?: () => unknown;
}

const GUARDED_FETCH_METADATA = new WeakMap<
  NonNullable<SimpleStreamOptions['fetch']>,
  GuardedFetchMetadata
>();

export function isFetchAdmittedRequestPayload(payload: unknown): boolean {
  return Boolean(payload && typeof payload === 'object' && FETCH_ADMITTED_PAYLOADS.has(payload));
}

export function formatRequestBodyTooLargeMessage(bytes: number, limit: number): string {
  return `Request body too large (request_too_large): ${bytes} bytes exceeds client limit ${limit} bytes.`;
}

export function createRequestBodyTooLargeError(
  bytes: number,
  limit: number,
): Error & { readonly code: 'REQUEST_BODY_TOO_LARGE'; readonly retryable: false } {
  return Object.assign(new Error(formatRequestBodyTooLargeMessage(bytes, limit)), {
    code: 'REQUEST_BODY_TOO_LARGE' as const,
    retryable: false as const,
  });
}

function normalizePositiveByteLimit(limit: number | undefined): number | undefined {
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

export function measureRequestInitBodyUtf8Bytes(init: RequestInit | undefined): number | undefined {
  const body = init?.body;
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return Buffer.byteLength(body.toString(), 'utf8');
  }
  return undefined;
}

async function resolveOutboundRequestUtf8Bytes(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  fallbackPayload: unknown,
): Promise<number> {
  const directBytes = measureRequestInitBodyUtf8Bytes(init);
  if (directBytes !== undefined) return directBytes;

  if ((init?.body === undefined || init.body === null) && input instanceof Request) {
    if (input.body === null) {
      return fallbackPayloadBytes(fallbackPayload);
    }
    const buffer = await input.clone().arrayBuffer();
    return buffer.byteLength;
  }

  // Non-buffer body (e.g. ReadableStream / FormData) or absent body after onPayload:
  // fall back to measuring the admitted payload object so no unguarded window exists.
  return fallbackPayloadBytes(fallbackPayload);
}

function fallbackPayloadBytes(fallbackPayload: unknown): number {
  if (fallbackPayload === undefined) return 0;
  return Buffer.byteLength(JSON.stringify(fallbackPayload), 'utf8');
}

/**
 * Enforces the uncompressed UTF-8 request-body byte cap on the already-serialized
 * outbound request at the `fetch` boundary, returning a synthetic HTTP 413 response
 * carrying `request_too_large` / `REQUEST_BODY_TOO_LARGE` before any compression
 * or network I/O runs. Returning 413 instead of throwing prevents provider SDKs
 * from masking the rejection as a generic `APIConnectionError`.
 */
export function createRequestBodyByteLimitFetch(
  fetchImpl: SimpleStreamOptions['fetch'] | undefined,
  maxRequestBodyBytes: number | undefined,
  fallbackPayloadGetter?: () => unknown,
): SimpleStreamOptions['fetch'] | undefined {
  const normalizedLimit = normalizePositiveByteLimit(maxRequestBodyBytes);
  if (normalizedLimit === undefined) return fetchImpl;

  const existing = fetchImpl ? GUARDED_FETCH_METADATA.get(fetchImpl) : undefined;
  if (
    existing &&
    existing.maxRequestBodyBytes <= normalizedLimit &&
    existing.fallbackPayloadGetter === fallbackPayloadGetter
  ) {
    return fetchImpl;
  }
  const baseFetch = existing ? existing.baseFetch : fetchImpl;
  const effectiveLimit = existing
    ? Math.min(existing.maxRequestBodyBytes, normalizedLimit)
    : normalizedLimit;
  const effectiveFallback = fallbackPayloadGetter ?? existing?.fallbackPayloadGetter;

  const guarded: NonNullable<SimpleStreamOptions['fetch']> = async (input, init) => {
    const bytes = await resolveOutboundRequestUtf8Bytes(input, init, effectiveFallback?.());
    if (bytes > effectiveLimit) {
      return new Response(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'request_too_large',
            code: 'REQUEST_BODY_TOO_LARGE',
            message: formatRequestBodyTooLargeMessage(bytes, effectiveLimit),
          },
        }),
        {
          status: 413,
          headers: { 'content-type': 'application/json' },
        },
      );
    }
    return (baseFetch ?? globalThis.fetch)(input, init);
  };

  GUARDED_FETCH_METADATA.set(guarded, {
    baseFetch,
    maxRequestBodyBytes: effectiveLimit,
    ...(effectiveFallback ? { fallbackPayloadGetter: effectiveFallback } : {}),
  });
  return guarded;
}

/**
 * Wraps `streamSimple` so fetch-backed JSON providers check `maxRequestBodyBytes`
 * once on the SDK-serialized `init.body` instead of running a duplicate throwaway
 * `JSON.stringify(payload)` inside `onPayload`. If a custom transport sends a
 * `Request` object or stream without a string/buffer `init.body`, `guardedFetch`
 * measures the `Request` body or falls back to `admittedPayload` so no request
 * can bypass the byte limit.
 */
export function withStreamSimpleBodyAdmission(maxRequestBodyBytes: number | undefined): StreamFn {
  const limit = normalizePositiveByteLimit(maxRequestBodyBytes);
  if (limit === undefined) return streamSimple;

  return ((model, context, options) => {
    if (
      !FETCH_BACKED_JSON_APIS.has(model.api) ||
      (options && Reflect.get(options, 'client') !== undefined)
    ) {
      return streamSimple(model, context, options);
    }
    let admittedPayload: unknown;
    const guardedFetch = createRequestBodyByteLimitFetch(
      options?.fetch,
      limit,
      () => admittedPayload,
    );
    const callerOnPayload = options?.onPayload;
    return streamSimple(model, context, {
      ...(options ?? {}),
      ...(guardedFetch ? { fetch: guardedFetch } : {}),
      onPayload: async (payload, payloadModel) => {
        admittedPayload = payload;
        if (payload && typeof payload === 'object') {
          FETCH_ADMITTED_PAYLOADS.add(payload);
        }
        const next = await callerOnPayload?.(payload, payloadModel);
        if (next !== undefined) {
          admittedPayload = next;
          if (next && typeof next === 'object') {
            FETCH_ADMITTED_PAYLOADS.add(next);
          }
        }
        return next;
      },
    });
  }) as StreamFn;
}
