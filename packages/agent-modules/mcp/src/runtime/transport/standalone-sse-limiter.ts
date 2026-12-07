/**
 * Per-origin concurrency cap for Streamable HTTP's optional standalone GET SSE stream.
 *
 * Chromium's HTTP/1.1 socket pool allows at most 6 concurrent connections per origin.
 * `StreamableHTTPClientTransport` fires an unawaited long-lived `GET` (`Accept: text/event-stream`)
 * after `notifications/initialized` returns 202. Without a cap, >= 6 `streamable-http` servers
 * behind the same HTTP/1.1 reverse proxy occupy all 6 sockets with idle SSE listeners and starve
 * every subsequent `POST` (`initialize`, `tools/list`, `tools/call`) until the 120s timeout.
 *
 * Returning a synthetic `405 Method Not Allowed` once an origin reaches `maxPerOrigin` makes the
 * MCP SDK treat overflow connections on that origin as POST-only without raising `onerror` or
 * scheduling reconnects, while keeping host `fetch` (system proxy / PAC / enterprise CA) intact.
 */

/** Leaves >= 3 of Chromium's 6 per-origin HTTP/1.1 sockets free for concurrent POST RPCs. */
const DEFAULT_MAX_STANDALONE_SSE_PER_ORIGIN = 3;

export class StandaloneSseOriginLimiter {
  private readonly activeByOrigin = new Map<string, number>();
  private readonly maxPerOrigin: number;

  constructor(maxPerOrigin?: number) {
    this.maxPerOrigin =
      maxPerOrigin !== undefined && Number.isFinite(maxPerOrigin)
        ? Math.max(0, Math.floor(maxPerOrigin))
        : DEFAULT_MAX_STANDALONE_SSE_PER_ORIGIN;
  }

  tryAcquire(origin: string): (() => void) | null {
    const current = this.activeByOrigin.get(origin) ?? 0;
    if (current >= this.maxPerOrigin) {
      return null;
    }
    return this.recordAcquire(origin, current);
  }

  /**
   * Counts a `Last-Event-ID` stream resumption without rejecting it with 405:
   * resumed streams hold an open socket and must count toward `maxPerOrigin` so later
   * idle standalone listeners do not push the origin past its socket budget.
   */
  forceAcquire(origin: string): () => void {
    return this.recordAcquire(origin, this.activeByOrigin.get(origin) ?? 0);
  }

  private recordAcquire(origin: string, current: number): () => void {
    this.activeByOrigin.set(origin, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.activeByOrigin.get(origin) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeByOrigin.delete(origin);
      } else {
        this.activeByOrigin.set(origin, remaining);
      }
    };
  }

  getActiveCount(origin: string): number {
    return this.activeByOrigin.get(origin) ?? 0;
  }
}

export function createStandaloneSseLimitedFetch(
  fetchImpl: typeof fetch,
  limiter: StandaloneSseOriginLimiter,
): typeof fetch {
  return async (input, init) => {
    const classified = classifySseGetRequest(input, init);
    const signal = resolveSignal(input, init);
    if (!classified || signal?.aborted) {
      return fetchImpl(input, init);
    }

    const releaseSlot = classified.isResumption
      ? limiter.forceAcquire(classified.origin)
      : limiter.tryAcquire(classified.origin);
    if (!releaseSlot) {
      return new Response(null, { status: 405, statusText: 'Method Not Allowed' });
    }

    const release = createIdempotentRelease(releaseSlot, signal);
    if (signal?.aborted) {
      release();
      return fetchImpl(input, init);
    }

    return executeTrackedSseFetch(fetchImpl, input, init, release);
  };
}

function createIdempotentRelease(
  releaseSlot: () => void,
  signal: AbortSignal | undefined,
): () => void {
  let settled = false;
  const release = (): void => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', release);
    releaseSlot();
  };
  signal?.addEventListener('abort', release, { once: true });
  return release;
}

async function executeTrackedSseFetch(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  release: () => void,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(input, init);
  } catch (error) {
    release();
    throw error;
  }

  if (!response.ok || !response.body) {
    release();
    return response;
  }

  return new Response(trackResponseStream(response.body, release), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function classifySseGetRequest(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): { origin: string; isResumption: boolean } | null {
  if (resolveMethod(input, init) !== 'GET') return null;
  const headers = resolveHeaders(input, init);
  if (!headers || !isEventStreamOnlyAccept(headers)) return null;
  const origin = parseHttpOrigin(extractRawUrl(input));
  if (!origin) return null;
  return { origin, isResumption: headers.has('last-event-id') };
}

function resolveMethod(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): string {
  const raw = init?.method ?? (input instanceof Request ? input.method : undefined) ?? 'GET';
  return raw.toUpperCase();
}

function resolveHeaders(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): Headers | undefined {
  if (init?.headers !== undefined) return new Headers(init.headers);
  return input instanceof Request ? input.headers : undefined;
}

function isEventStreamOnlyAccept(headers: Headers): boolean {
  // Standalone / resumed GET SSE sets `Accept: text/event-stream` only; POST requests (including
  // after a 301/302/303 redirect to GET) include `application/json`.
  const accept = (headers.get('accept') ?? '').toLowerCase();
  return accept.includes('text/event-stream') && !accept.includes('application/json');
}

function extractRawUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function parseHttpOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

function resolveSignal(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): AbortSignal | undefined {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  return signal ?? undefined;
}

function trackResponseStream(
  body: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let closed = false;
  return new ReadableStream<Uint8Array>(
    {
      start() {
        reader = body.getReader();
      },
      async pull(controller) {
        if (!reader) return;
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            release();
            if (!closed) {
              closed = true;
              controller.close();
            }
            return;
          }
          if (!closed) controller.enqueue(chunk.value);
        } catch (error) {
          release();
          if (!closed) {
            closed = true;
            try {
              controller.error(error);
            } catch {
              // Stream may already be cancelled concurrently.
            }
          }
        }
      },
      async cancel(reason) {
        closed = true;
        release();
        try {
          await reader?.cancel(reason);
        } catch {
          // Underlying stream may already be closed or aborted.
        }
      },
    },
    { highWaterMark: 0 },
  );
}
