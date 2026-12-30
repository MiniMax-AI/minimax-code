import { Buffer } from 'node:buffer';
import { promisify } from 'node:util';
import { gzip as gzipCallback } from 'node:zlib';
import type { IAgentConfig } from '@mavis/protocol';
import { withMiniMaxCodeUserAgent } from '@mavis/shared';
import {
  managedBackendRoutingHeaders,
  type ManagedBackendRoutingContext,
} from '@mavis/agent-tools/desktop';
import type { MavisBuildEnv, ModelAvailabilityConfigView, ModelCallRoute } from '@mavis/config';
import type { LLMModelConfig } from '@mavis/agent-core/pi-turn-runner';

import type { LocalRuntimeAuthContext } from '../../../infra/config/auth-context.js';
import type { LocalByokProviderConfig, LocalModelsConfig } from '../contracts.js';

const MANAGED_PROVIDER_USER_AGENT = 'MiniMaxAgent';
/** 托管模型请求所属的本地 turn id，网关写进诊断和审核记录。 */
const TURN_ID_HEADER = 'X-Mavis-Turn-Id';

/**
 * Turn phase of each model request (initial, iteration, compaction), read by
 * biz-gateway. Only managed Token Plan requests carry it: BYOK and third-party
 * upstreams never see it.
 */
const TURN_PHASE_HEADER = 'X-Mavis-Turn-Phase';

/** Minimum serialized UTF-8 byte size (> 32 KiB) before managed request-body gzip is considered. */
const MANAGED_REQUEST_GZIP_MIN_BYTES = 32 * 1024;
const MANAGED_REQUEST_GZIP_LEVEL = 3;
const gzipAsync = promisify(gzipCallback);

export function turnPhaseHeaderFor(route: ModelCallRoute): { readonly turnPhaseHeader?: string } {
  return route === 'managed_token_plan' ? { turnPhaseHeader: TURN_PHASE_HEADER } : {};
}

export function buildLocalProviderHeaders(input: {
  readonly headers?: Record<string, string>;
  readonly managedProvider: boolean;
  readonly routingContext?: ManagedBackendRoutingContext;
  readonly sessionId: string;
  /** 发起这次模型解析的 turn；只带给托管模型。 */
  readonly turnId?: string;
  readonly agentId: string;
}): Record<string, string> {
  // Third-party providers see MiniMax Code instead of the SDK default unless the
  // user configured a User-Agent; managed routes keep their own identity below.
  const headers: Record<string, string> = {
    ...(input.managedProvider ? input.headers : withMiniMaxCodeUserAgent(input.headers)),
    'X-Mavis-Session-Id': input.sessionId,
    'X-Mavis-Agent-Id': input.agentId,
    'X-Mavis-Timezone-Offset': String(new Date().getTimezoneOffset() * -60),
  };
  for (const key of Object.keys(headers)) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey === 'bedrock-lane' || normalizedKey === 'bedrock_lane') delete headers[key];
  }
  if (input.managedProvider) {
    headers['User-Agent'] = MANAGED_PROVIDER_USER_AGENT;
    Object.assign(headers, managedBackendRoutingHeaders(input.routingContext, currentBuildEnv()));
    if (input.turnId?.trim()) headers[TURN_ID_HEADER] = input.turnId;
  }
  return headers;
}

/** The part of the effective config `resolveModelCallRoute` reads. */
export function modelCallRouteView(
  providerConfig: LocalModelsConfig | undefined,
  byok: LocalByokProviderConfig | undefined,
): ModelAvailabilityConfigView {
  return {
    ...(providerConfig ? { provider: providerConfig } : {}),
    ...(byok?.minimaxModelSource ? { minimaxModelSource: byok.minimaxModelSource } : {}),
  };
}

function currentBuildEnv(): MavisBuildEnv | undefined {
  const value = process.env.MAVIS_BUILD_ENV;
  return value === 'dev' || value === 'test' || value === 'staging' || value === 'prod'
    ? value
    : undefined;
}

export function readAgentHeaderId(agentConfig: IAgentConfig): string {
  const id = agentConfig.agent_id;
  if (typeof id === 'string' && id.trim()) return id.trim();
  return typeof id === 'number' && Number.isFinite(id) ? String(id) : 'main';
}

export function stripUrlCredentials(value: string): string {
  try {
    const parsed = new URL(value);
    if (!parsed.username && !parsed.password) return value;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return value;
  }
}

export function createManagedAuthRetryFetch(input: {
  readonly authContext: LocalRuntimeAuthContext | undefined;
  readonly fetchImpl?: LLMModelConfig['fetch'];
  readonly authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  readonly authContextInvalidator?: (
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ) => void | Promise<void>;
}): LLMModelConfig['fetch'] | undefined {
  const { fetchImpl, authContextGetter, authContextInvalidator } = input;
  // A resolved model is reused across LLM steps; bind the login, not its expiring token.
  const loginEpoch = input.authContext?.loginEpoch;
  if (!authContextGetter || !loginEpoch) return fetchImpl;
  const managedFetch = fetchImpl ?? fetch;
  const recoverToken = async (rejectedToken: string, signal?: AbortSignal | null) => {
    if (!authContextInvalidator) return undefined;
    signal?.throwIfAborted();
    await authContextInvalidator(rejectedToken, loginEpoch);
    signal?.throwIfAborted();
    const token = tokenForLogin(authContextGetter(), loginEpoch);
    return token === rejectedToken ? undefined : token;
  };
  return async (request, init) => {
    const signal = requestSignal(request, init);
    signal?.throwIfAborted();
    const retryRequest = request instanceof Request ? request.clone() : request;
    const headers = mergedRequestHeaders(request, init);
    const currentAuth = authContextGetter();
    if (hasLoginChanged(currentAuth, loginEpoch)) {
      return Response.json(
        { error: { type: 'authentication_error', message: 'Authentication session changed.' } },
        { status: 401 },
      );
    }
    const currentToken = tokenForLogin(currentAuth, loginEpoch);
    if (currentToken) {
      headers.set('Authorization', `Bearer ${currentToken}`);
    }
    const requestInit = { ...init, headers };
    const rejectedToken = bearerToken(request, requestInit);
    const response = await managedFetch(request, requestInit);
    if (response.status !== 401 || !rejectedToken) return response;

    const freshToken = await recoverToken(rejectedToken, signal);
    if (!freshToken) return response;

    await discardResponseBody(response);
    signal?.throwIfAborted();
    const retryToken = tokenForLogin(authContextGetter(), loginEpoch, freshToken);
    if (!retryToken || retryToken === rejectedToken) {
      return response;
    }
    headers.set('Authorization', `Bearer ${retryToken}`);
    return managedFetch(retryRequest, { ...init, headers });
  };
}

function hasLoginChanged(auth: LocalRuntimeAuthContext | undefined, loginEpoch: string): boolean {
  return (
    auth?.authState === 'logged_out' || Boolean(auth?.loginEpoch && auth.loginEpoch !== loginEpoch)
  );
}

function tokenForLogin(
  auth: LocalRuntimeAuthContext | undefined,
  loginEpoch: string,
  recoveredToken?: string,
): string | undefined {
  if (hasLoginChanged(auth, loginEpoch)) return undefined;
  // A pending projection carries no credentials; retain the token just recovered for this login.
  if (auth?.authState === 'pending') return recoveredToken;
  if (auth?.loginEpoch !== loginEpoch) return undefined;
  return auth.accessToken?.trim();
}

function requestSignal(
  request: Parameters<typeof fetch>[0],
  init?: RequestInit,
): AbortSignal | null | undefined {
  if (init?.signal !== undefined) return init.signal;
  return request instanceof Request ? request.signal : undefined;
}

async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.arrayBuffer();
  } catch {
    // Some synthetic transports expose an unreadable body; retry does not depend on it.
  }
}

function bearerToken(request: Parameters<typeof fetch>[0], init?: RequestInit): string | undefined {
  const authorization = mergedRequestHeaders(request, init).get('Authorization')?.trim();
  const match = authorization?.match(/^Bearer\s+(.+)$/iu);
  return match?.[1]?.trim();
}

function mergedRequestHeaders(request: Parameters<typeof fetch>[0], init?: RequestInit): Headers {
  const headers = new Headers(request instanceof Request ? request.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  return headers;
}

function isManagedRequestGzipEnabled(explicitSetting?: boolean): boolean {
  if (explicitSetting === false) return false;
  if (isTruthyEnvFlag(process.env.MCODE_DISABLE_LLM_REQUEST_GZIP)) return false;
  const envToggle = process.env.MCODE_LLM_REQUEST_GZIP ?? process.env.MAVIS_LLM_REQUEST_GZIP;
  if (isFalsyEnvFlag(envToggle)) return false;
  if (explicitSetting === true || isTruthyEnvFlag(envToggle)) return true;
  return true;
}

/**
 * Wraps a managed biz-gateway `fetch` with default outbound `gzip` compression
 * and `HTTP 415` fallback:
 *
 * - Requests with compressible bodies `> 32 KiB` compress asynchronously via
 *   Node `zlib.gzip` (level 3) and send `Content-Encoding: gzip` from the first
 *   request without requiring a plaintext capability handshake.
 * - If a compressed request receives `HTTP 415`, that origin is pinned to
 *   plaintext for this rejected-origins set and the in-memory plaintext request
 *   is re-sent once. Other status codes (including `HTTP 400`) are returned
 *   as-is without falling back or disabling `gzip`.
 */
export function createManagedRequestGzipFetch(input: {
  readonly fetchImpl?: LLMModelConfig['fetch'];
  readonly enabled?: boolean;
  readonly minBytes?: number;
  readonly rejectedOrigins?: Set<string>;
}): NonNullable<LLMModelConfig['fetch']> {
  const baseFetch = input.fetchImpl ?? fetch;
  const rejectedOrigins = input.rejectedOrigins ?? new Set<string>();
  const minBytes = input.minBytes ?? MANAGED_REQUEST_GZIP_MIN_BYTES;

  return async (request, init) => {
    const origin = isManagedRequestGzipEnabled(input.enabled) ? requestOrigin(request) : undefined;
    if (!origin || rejectedOrigins.has(origin)) return baseFetch(request, init);

    const signal = requestSignal(request, init);
    signal?.throwIfAborted();

    const headers = mergedRequestHeaders(request, init);
    const candidate = selectCompressibleCandidate({
      headers,
      init,
      minBytes,
    });
    if (!candidate) {
      return baseFetch(request, init);
    }

    return sendCompressedWithPlaintextFallback({
      baseFetch,
      request,
      init,
      headers,
      candidate,
      origin,
      signal,
      rejectedOrigins,
    });
  };
}

function selectCompressibleCandidate(input: {
  readonly headers: Headers;
  readonly init: RequestInit | undefined;
  readonly minBytes: number;
}): { readonly byteLength: number; readonly gzipInput: string | Uint8Array } | undefined {
  if (input.headers.has('content-encoding')) return undefined;
  const candidate = readCompressibleBody(input.init);
  return candidate && candidate.byteLength > input.minBytes ? candidate : undefined;
}

async function sendCompressedWithPlaintextFallback(input: {
  readonly baseFetch: NonNullable<LLMModelConfig['fetch']>;
  readonly request: Parameters<typeof fetch>[0];
  readonly init: RequestInit | undefined;
  readonly headers: Headers;
  readonly candidate: { readonly byteLength: number; readonly gzipInput: string | Uint8Array };
  readonly origin: string;
  readonly signal: AbortSignal | null | undefined;
  readonly rejectedOrigins: Set<string>;
}): Promise<Response> {
  const { baseFetch, request, init, headers, candidate, origin, signal, rejectedOrigins } = input;
  const compressed = await gzipAsync(candidate.gzipInput, { level: MANAGED_REQUEST_GZIP_LEVEL });
  signal?.throwIfAborted();
  if (compressed.byteLength >= candidate.byteLength) {
    return baseFetch(request, init);
  }

  const retryRequest = request instanceof Request ? request.clone() : request;
  const compressedHeaders = new Headers(headers);
  compressedHeaders.set('Content-Encoding', 'gzip');
  compressedHeaders.delete('content-length');

  const response = await baseFetch(request, {
    ...init,
    headers: compressedHeaders,
    body: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
  });
  if (response.status !== 415) {
    return response;
  }

  rejectedOrigins.add(origin);
  await discardResponseBody(response);
  signal?.throwIfAborted();
  return baseFetch(retryRequest, init);
}

function requestOrigin(request: Parameters<typeof fetch>[0]): string | undefined {
  let rawUrl: string;
  if (typeof request === 'string') {
    rawUrl = request;
  } else if (request instanceof URL) {
    rawUrl = request.href;
  } else {
    rawUrl = request.url;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function readCompressibleBody(
  init: RequestInit | undefined,
): { readonly byteLength: number; readonly gzipInput: string | Uint8Array } | undefined {
  const body = init?.body;
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') {
    return { byteLength: Buffer.byteLength(body, 'utf8'), gzipInput: body };
  }
  if (body instanceof ArrayBuffer) {
    return { byteLength: body.byteLength, gzipInput: new Uint8Array(body) };
  }
  if (ArrayBuffer.isView(body)) {
    return {
      byteLength: body.byteLength,
      gzipInput: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    };
  }
  return undefined;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function isFalsyEnvFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off'
  );
}
