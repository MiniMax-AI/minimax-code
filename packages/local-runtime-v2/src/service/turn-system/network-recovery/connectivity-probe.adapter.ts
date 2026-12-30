import { lookup } from 'node:dns/promises';
import { connect, isIP } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

export interface NetworkEndpoint {
  /** The scheme, host and port a request to this endpoint goes to. */
  readonly origin: string;
  readonly host: string;
  readonly port: number;
}

/** `offline`: the device cannot reach the endpoint at all, as opposed to the endpoint failing. */
export type ConnectivityProbe = (
  endpoint: NetworkEndpoint,
  signal?: AbortSignal,
) => Promise<'online' | 'offline'>;

export interface FetchProbeOutcome {
  readonly verdict: 'online' | 'offline';
  /** Allowlisted transport code or `timeout` when `verdict` is `offline`; never raw text or URLs. */
  readonly probeError?: string;
}

export type FetchConnectivityProbe = ConnectivityProbe & {
  withOutcome(endpoint: NetworkEndpoint, signal?: AbortSignal): Promise<FetchProbeOutcome>;
};

export interface FetchConnectivityProbeOptions {
  /** Base delay between retries after a local Chromium cert-store reload abort. */
  readonly certReloadRetryBaseMs?: number;
}

const PROBE_TIMEOUT_MS = 3_000;
/**
 * How long a HEAD may take before the endpoint counts as unreachable. A
 * degraded link still answers, only slowly: requests on one took 10 to 20
 * seconds while the service stayed up. Within this budget a slow answer is
 * online and keeps the bounded retries; only a link that gives no answer at
 * all is waited out as offline.
 */
const FETCH_PROBE_TIMEOUT_MS = 15_000;
const CERT_RELOAD_PROBE_RETRIES = 2;
const CERT_RELOAD_RETRY_BASE_MS = 150;
/** Connect failures that mean no route to the endpoint, not a refusing endpoint. */
const UNREACHABLE_CONNECT_CODES = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'ETIMEDOUT',
]);
/**
 * Transport errors that still mean the endpoint answered. Chromium names
 * ERR_CONNECTION_REFUSED only for the endpoint itself. Chromium rejects a 3xx
 * with an invalid Location as ERR_INVALID_REDIRECT before the host fetch can
 * return it, which is still an HTTP answer from the endpoint. Electron's net
 * fails a 3xx with "Redirect was cancelled" when the host fetch does not return
 * a manual redirect; kept as a fallback for such a host fetch.
 */
const ENDPOINT_ANSWERED_MESSAGE =
  /ECONNREFUSED|ERR_CONNECTION_REFUSED|ERR_INVALID_REDIRECT|Redirect was cancelled/u;
/**
 * Chromium aborts in-flight TLS sockets and HTTP/2 sessions locally with
 * ERR_CERT_DATABASE_CHANGED / ERR_CERT_VERIFIER_CHANGED whenever the OS
 * notifies it that the system certificate store changed. That abort originates
 * inside the local TLS verifier reloading certificates, never an offline link.
 */
const LOCAL_CERT_RELOAD_MESSAGE =
  /\bnet::(?:ERR_CERT_DATABASE_CHANGED|ERR_CERT_VERIFIER_CHANGED)\b/u;
const CHROMIUM_NET_ERROR_TOKEN = /\bnet::ERR_[A-Z0-9_]{1,64}\b/u;
const SAFE_SYSTEM_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/u;

/**
 * Whether any non-loopback interface holds a routable address. Link-local
 * addresses (169.254/16, fe80::/10) appear while a link is still negotiating
 * and do not count. A device with such an interface is online as far as this
 * module can tell, even when one gateway does not answer.
 */
export function hasRoutableNetworkInterface(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): boolean {
  return Object.values(interfaces).some((addresses) =>
    (addresses ?? []).some((address) => !address.internal && !isLinkLocal(address.address)),
  );
}

function isLinkLocal(address: string): boolean {
  return address.startsWith('169.254.') || /^fe[89ab]/iu.test(address);
}

export function networkEndpoint(baseUrl: string): NetworkEndpoint | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  if (!host || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined;
  return {
    origin: url.origin,
    host,
    port: url.port ? Number(url.port) : defaultPort(url.protocol),
  };
}

function defaultPort(protocol: string): number {
  return protocol === 'http:' ? 80 : 443;
}

/**
 * Probe with the fetch the runtime's own requests use, so the probe takes
 * their route: Chromium's network stack in Desktop (system proxy, PAC, TUN,
 * VPN, read live), the environment proxy dispatcher in the TUI. Any HTTP
 * answer, whatever its status (a redirect included), means the endpoint is reachable. A connection
 * the endpoint refuses means the device reached it and the endpoint itself is
 * down; a refusing proxy port means the route is down. A local Chromium
 * certificate-store reload abort is retried briefly and never misclassified as
 * offline. Any other transport failure, or no answer in time, means offline.
 */
export function createFetchConnectivityProbe(
  fetchImpl: typeof fetch,
  options: FetchConnectivityProbeOptions = {},
): FetchConnectivityProbe {
  const probe = async (
    endpoint: NetworkEndpoint,
    signal?: AbortSignal,
  ): Promise<'online' | 'offline'> =>
    (await probeEndpointViaFetch(fetchImpl, endpoint, signal, options)).verdict;
  return Object.assign(probe, {
    withOutcome: (endpoint: NetworkEndpoint, signal?: AbortSignal) =>
      probeEndpointViaFetch(fetchImpl, endpoint, signal, options),
  });
}

async function probeEndpointViaFetch(
  fetchImpl: typeof fetch,
  endpoint: NetworkEndpoint,
  signal?: AbortSignal,
  options: FetchConnectivityProbeOptions = {},
): Promise<FetchProbeOutcome> {
  // A cancelled caller no longer needs a verdict; online keeps it out of any wait.
  if (signal?.aborted) return { verdict: 'online' };
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, FETCH_PROBE_TIMEOUT_MS);
  const retryBaseMs = options.certReloadRetryBaseMs ?? CERT_RELOAD_RETRY_BASE_MS;
  try {
    return await runFetchProbeAttempts({
      fetchImpl,
      endpoint,
      attemptSignal: controller.signal,
      callerSignal: signal,
      isTimedOut: () => timedOut,
      retryBaseMs,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

interface FetchProbeAttemptContext {
  readonly fetchImpl: typeof fetch;
  readonly endpoint: NetworkEndpoint;
  readonly attemptSignal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
  readonly isTimedOut: () => boolean;
  readonly retryBaseMs: number;
}

async function runFetchProbeAttempts(ctx: FetchProbeAttemptContext): Promise<FetchProbeOutcome> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // A HEAD answer carries no body to drain.
      await ctx.fetchImpl(ctx.endpoint.origin, {
        method: 'HEAD',
        redirect: 'manual',
        signal: ctx.attemptSignal,
      });
      return { verdict: 'online' };
    } catch (error) {
      const outcome = await settleProbeAttemptError(ctx, error, attempt);
      if (outcome !== 'retry') return outcome;
    }
  }
}

async function settleProbeAttemptError(
  ctx: FetchProbeAttemptContext,
  error: unknown,
  attempt: number,
): Promise<FetchProbeOutcome | 'retry'> {
  if (ctx.callerSignal?.aborted) return { verdict: 'online' };
  if (!ctx.isTimedOut() && isLocalCertReloadError(error)) {
    if (attempt < CERT_RELOAD_PROBE_RETRIES) {
      const waited = await waitAbortable(ctx.retryBaseMs * 2 ** attempt, ctx.attemptSignal);
      if (waited) return 'retry';
    }
    if (!ctx.isTimedOut()) return { verdict: 'online' };
  }
  if (await endpointAnswered(error, ctx.endpoint)) return { verdict: 'online' };
  const probeError = extractProbeErrorCode(error, ctx.isTimedOut());
  return probeError ? { verdict: 'offline', probeError } : { verdict: 'offline' };
}

function isLocalCertReloadError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (typeof message === 'string' && LOCAL_CERT_RELOAD_MESSAGE.test(message)) return true;
    current = cause;
  }
  return false;
}

function extractProbeErrorCode(error: unknown, timedOut: boolean): string | undefined {
  if (timedOut) return 'timeout';
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const { code, message, cause } = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (typeof message === 'string') {
      const chromiumMatch = CHROMIUM_NET_ERROR_TOKEN.exec(message);
      if (chromiumMatch) return chromiumMatch[0];
    }
    if (typeof code === 'string' && SAFE_SYSTEM_ERROR_CODE.test(code)) {
      return code;
    }
    current = cause;
  }
  return undefined;
}

function waitAbortable(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (delayMs <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

type RefusedSocket = { address?: unknown; port?: unknown };

/**
 * Node reports ECONNREFUSED with the refused address and port on the error or
 * its cause. The endpoint refused only when that socket is the endpoint's own:
 * an environment proxy that is not running refuses from its own address, which
 * may share the endpoint's port. Chromium reports a refusing proxy as
 * ERR_PROXY_CONNECTION_FAILED.
 */
async function endpointAnswered(error: unknown, endpoint: NetworkEndpoint): Promise<boolean> {
  const answer = findEndpointAnswer(error);
  if (answer === undefined || answer === true) return answer === true;
  for (const socket of answer) {
    if (await isEndpointSocket(socket, endpoint)) return true;
  }
  return false;
}

async function isEndpointSocket(
  socket: RefusedSocket,
  endpoint: NetworkEndpoint,
): Promise<boolean> {
  if (typeof socket.port === 'number' && socket.port !== endpoint.port) return false;
  if (typeof socket.address !== 'string') return true;
  return isEndpointAddress(socket.address, endpoint.host);
}

/**
 * A connection over several addresses fails as an AggregateError whose own
 * code is ECONNREFUSED while each refused socket is one of its `errors`.
 */
function refusedSockets(error: unknown): RefusedSocket[] {
  const { errors } = error as { errors?: unknown };
  if (!Array.isArray(errors) || errors.length === 0) return [error as RefusedSocket];
  return errors.filter(
    (child) => (child as { code?: unknown } | null)?.code === 'ECONNREFUSED',
  ) as RefusedSocket[];
}

function findEndpointAnswer(error: unknown): RefusedSocket[] | true | undefined {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const { code, message, cause } = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (code === 'ECONNREFUSED') return refusedSockets(current);
    if (typeof message === 'string' && ENDPOINT_ANSWERED_MESSAGE.test(message)) return true;
    current = cause;
  }
  return undefined;
}

async function isEndpointAddress(address: string, host: string): Promise<boolean> {
  if (isIP(host)) return address === host;
  try {
    const resolved = await withTimeout(lookup(host, { all: true }), PROBE_TIMEOUT_MS);
    return resolved.some((entry) => entry.address === address);
  } catch {
    // A direct connect needs the name to resolve; the refusal came from elsewhere.
    return false;
  }
}

/**
 * Fallback for a host that supplies no fetch: resolve the endpoint, then open
 * one direct TCP connection to it. A failed lookup or an unreachable route
 * means offline; a connection that opens or is refused means the device is
 * online and the endpoint itself is the problem.
 */
export async function probeEndpointConnectivity(
  endpoint: NetworkEndpoint,
  signal?: AbortSignal,
): Promise<'online' | 'offline'> {
  let address: string;
  try {
    ({ address } = await withTimeout(lookup(endpoint.host), PROBE_TIMEOUT_MS));
  } catch {
    return 'offline';
  }
  return connectOnce(address, endpoint.port, signal);
}

function connectOnce(
  address: string,
  port: number,
  signal: AbortSignal | undefined,
): Promise<'online' | 'offline'> {
  return new Promise((resolve) => {
    // A cancelled caller no longer needs a verdict; online keeps it out of any wait.
    if (signal?.aborted) {
      resolve('online');
      return;
    }
    const socket = connect({ host: address, port, timeout: PROBE_TIMEOUT_MS });
    const finish = (result: 'online' | 'offline') => {
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(result);
    };
    const onAbort = () => finish('online');
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', () => finish('online'));
    socket.once('timeout', () => finish('offline'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code && UNREACHABLE_CONNECT_CODES.has(error.code) ? 'offline' : 'online');
    });
  });
}

async function withTimeout<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('connectivity probe timed out')), ms);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
