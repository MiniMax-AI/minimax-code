import {
  createNetworkWaitWindow,
  overranSystemSleep,
  type LLMConnectivityCheckOptions,
  type LLMConnectivityVerdict,
  type LLMNetworkRecovery,
} from '@mavis/agent-core/pi-turn-runner';
import {
  createFetchConnectivityProbe,
  hasRoutableNetworkInterface,
  networkEndpoint,
  probeEndpointConnectivity,
  type ConnectivityProbe,
  type FetchProbeOutcome,
  type NetworkEndpoint,
} from './connectivity-probe.adapter.js';
import {
  createNetworkOnlineDetector,
  type NetworkOnlineDetector,
} from './network-online-detector.js';
import { createSystemResumeDetector, type SystemResumeDetector } from './system-resume-detector.js';

/** One offline period a model call or a content review waits through before the Turn gives up. */
export const NETWORK_OFFLINE_WAIT_LIMIT_MS = 6 * 60 * 60 * 1_000;
/**
 * Bounded wait when an independent host probe confirms the endpoint is reachable,
 * meaning the device is online and only the runtime's own transport is congested.
 */
const NETWORK_CONGESTED_WAIT_LIMIT_MS = 15 * 60 * 1_000;

const OFFLINE_POLL_BASE_MS = 1_000;
const OFFLINE_POLL_MAX_MS = 30_000;

/** One evidence record per offline decision, for the runtime log. */
export interface OfflineCheck {
  readonly hostOnline?: boolean;
  readonly routableInterface: boolean;
  readonly probe?: 'online' | 'offline';
  readonly probeError?: string;
  readonly hostProbe?: 'online' | 'offline';
  readonly congested?: boolean;
  readonly offline: boolean;
}

/** Reports one offline wait of a content review so the UI can show it; failures are ignored. */
export interface OfflineWaitObserver {
  waiting(delayMs: number): void | Promise<void>;
  resolved(online: boolean): void | Promise<void>;
}

/** Holds one review sequence while the device is offline; a fresh wait per sequence. */
interface OfflineWait {
  /** Resolves true once the device is back online, false when not offline or giving up. */
  untilOnline(): Promise<boolean>;
}

export interface LocalNetworkRecovery extends LLMNetworkRecovery {
  readonly maxCongestedWaitMs: number;
  classifyConnectivity(
    baseUrl: string,
    signal?: AbortSignal,
    options?: LLMConnectivityCheckOptions,
  ): Promise<LLMConnectivityVerdict>;
  createOfflineWait(input: {
    readonly signal?: AbortSignal;
    readonly observer?: OfflineWaitObserver;
  }): OfflineWait;
}

export interface LocalNetworkRecoveryOptions {
  readonly probe?: ConnectivityProbe;
  /**
   * The fetch the runtime's model and review requests use. The probe sends
   * its HEAD through it, so it follows their proxy route; without one it
   * falls back to a direct TCP connect.
   */
  readonly fetchImpl?: typeof fetch;
  /**
   * Optional independent host reachability probe (Electron Main's own `net.fetch`
   * over an unblocked `URLLoaderFactory`). Consulted when `probe` fails while
   * device signals still report an active network, separating true offline
   * outages from head-of-line blocking on the runtime's upload queue.
   */
  readonly probeHostReachable?: (
    origin: string,
    signal?: AbortSignal,
  ) => Promise<boolean | undefined>;
  /**
   * Host reachability signal. Electron supplies Chromium's `net.isOnline()`,
   * which follows the OS state across VPN tunnels and docked adapters.
   */
  readonly isDeviceOnline?: () => boolean;
  readonly hasRoutableInterface?: () => boolean;
  readonly resumeDetector?: SystemResumeDetector;
  /** Watches the device signals while a wait listens; see `createNetworkOnlineDetector`. */
  readonly onlineDetector?: NetworkOnlineDetector;
  /** Where a content review goes; its offline wait probes this endpoint. */
  readonly reviewEndpoint?: () => string | undefined;
  readonly maxOfflineWaitMs?: number;
  readonly maxCongestedWaitMs?: number;
  readonly nowMs?: () => number;
  readonly onOfflineCheck?: (check: OfflineCheck) => void;
}

/**
 * Process-wide connectivity view for model calls and content reviews. A
 * transport failure is offline when the failing endpoint cannot be reached at
 * all: a HEAD sent through the runtime's own fetch gets no HTTP answer. When
 * an independent host probe is available and reaches the endpoint while the
 * runtime's own probe times out, the verdict is `congested` rather than
 * `offline`, bounding the wait to `maxCongestedWaitMs` instead of six hours.
 */
export function createLocalNetworkRecovery(
  options: LocalNetworkRecoveryOptions = {},
): LocalNetworkRecovery {
  const probeWithDetail = resolveProbeWithDetail(options);
  const resumeDetector = options.resumeDetector ?? createSystemResumeDetector();
  const maxOfflineWaitMs = options.maxOfflineWaitMs ?? NETWORK_OFFLINE_WAIT_LIMIT_MS;
  const maxCongestedWaitMs =
    options.maxCongestedWaitMs ?? Math.min(maxOfflineWaitMs, NETWORK_CONGESTED_WAIT_LIMIT_MS);
  const nowMs = options.nowMs ?? Date.now;
  const deviceSignals = (): Pick<OfflineCheck, 'hostOnline' | 'routableInterface'> => ({
    ...(options.isDeviceOnline ? { hostOnline: readSignal(options.isDeviceOnline) } : {}),
    routableInterface: readSignal(options.hasRoutableInterface ?? hasRoutableNetworkInterface),
  });
  const onlineDetector =
    options.onlineDetector ??
    createNetworkOnlineDetector({ hasNetwork: () => hasNetwork(deviceSignals()) });
  const hints: WaitHints = {
    onResume: (listener) => resumeDetector.onResume(listener),
    onOnline: (listener) => onlineDetector.onOnline(listener),
  };
  const report = (check: OfflineCheck): void => {
    options.onOfflineCheck?.(check);
  };
  const reached = new Map<string, NetworkEndpoint>();
  const reviewEndpoint = (): NetworkEndpoint | undefined => {
    const url = options.reviewEndpoint?.();
    return url ? networkEndpoint(url) : undefined;
  };
  const endpointConnectivity = async (
    endpoint: NetworkEndpoint,
    signal: AbortSignal | undefined,
    checkOptions?: LLMConnectivityCheckOptions,
  ): Promise<LLMConnectivityVerdict> => {
    const signals = deviceSignals();
    // User-configured BYOK endpoints (custom_provider:*, minimax_api) may run on
    // a stopped localhost service, a dead SSH/WSL tunnel, or an unreachable
    // private gateway while the device itself is online. Keep those on the
    // bounded retry budget instead of holding the Turn in a 6-hour offline wait;
    // true device outages (hostOnline === false or no routable interface) still
    // wait for the network to return.
    if (checkOptions?.byokProvider && hasNetwork(signals)) {
      report({ ...signals, offline: false });
      return 'online';
    }
    const { verdict, probeError } = await probeWithDetail(endpoint, signal);
    if (verdict === 'online') {
      report({ ...signals, probe: 'online', offline: false });
      return 'online';
    }
    const probeErrorField = probeError ? { probeError } : {};
    if (hasNetwork(signals) && options.probeHostReachable && !signal?.aborted) {
      const hostReachable = await readHostReachability(
        options.probeHostReachable,
        endpoint.origin,
        signal,
      );
      if (hostReachable === true) {
        report({
          ...signals,
          probe: 'offline',
          ...probeErrorField,
          hostProbe: 'online',
          congested: true,
          offline: false,
        });
        return 'congested';
      }
      if (hostReachable === false) {
        report({
          ...signals,
          probe: 'offline',
          ...probeErrorField,
          hostProbe: 'offline',
          offline: true,
        });
        return 'offline';
      }
    }
    report({ ...signals, probe: 'offline', ...probeErrorField, offline: true });
    return 'offline';
  };
  /**
   * A content review asks the review service, or the most recently reached
   * model gateway when the service is unknown. Without either, only a device
   * without any routable interface is offline.
   */
  const anyGatewayConnectivity = async (
    signal: AbortSignal | undefined,
  ): Promise<LLMConnectivityVerdict> => {
    const target = reviewEndpoint() ?? [...reached.values()].at(-1);
    if (target) return endpointConnectivity(target, signal);
    const signals = deviceSignals();
    const offline = !signals.routableInterface;
    report({ ...signals, offline });
    return offline ? 'offline' : 'online';
  };

  return {
    maxOfflineWaitMs,
    maxCongestedWaitMs,
    markReachable(baseUrl) {
      const endpoint = networkEndpoint(baseUrl);
      if (!endpoint) return;
      const key = endpointKey(endpoint);
      reached.delete(key);
      reached.set(key, endpoint);
    },
    async isOffline(baseUrl, signal, checkOptions) {
      const endpoint = networkEndpoint(baseUrl);
      if (!endpoint) return false;
      return (await endpointConnectivity(endpoint, signal, checkOptions)) === 'offline';
    },
    async classifyConnectivity(baseUrl, signal, checkOptions) {
      const endpoint = networkEndpoint(baseUrl);
      if (!endpoint) return 'online';
      return endpointConnectivity(endpoint, signal, checkOptions);
    },
    onResume: hints.onResume,
    onOnline: hints.onOnline,
    createOfflineWait: ({ signal, observer }) =>
      createOfflineWait({
        gatewayConnectivity: () => anyGatewayConnectivity(signal),
        hints,
        maxOfflineWaitMs,
        maxCongestedWaitMs,
        nowMs,
        ...(signal ? { signal } : {}),
        ...(observer ? { observer } : {}),
      }),
  };
}

/** What ends an offline sleep before its backoff runs out. */
interface WaitHints {
  /** A system wake: the wait opens a fresh offline window. */
  readonly onResume: (listener: () => void) => () => void;
  /** The device has a network again: the wait checks now, within the same window. */
  readonly onOnline: (listener: () => void) => () => void;
}

function createOfflineWait(input: {
  readonly gatewayConnectivity: () => Promise<LLMConnectivityVerdict>;
  readonly hints: WaitHints;
  readonly maxOfflineWaitMs: number;
  readonly maxCongestedWaitMs: number;
  readonly nowMs: () => number;
  readonly signal?: AbortSignal;
  readonly observer?: OfflineWaitObserver;
}): OfflineWait {
  // Bounded per offline/congested period: the device coming back, or a wake, opens a fresh window.
  const waitWindow = createNetworkWaitWindow();
  const cancelled = (): boolean => input.signal?.aborted === true;
  // A stop can land during any await, so it is checked before every probe and after it.
  const nextNonOnlineVerdict = async (): Promise<'offline' | 'congested' | undefined> => {
    if (cancelled()) return undefined;
    const verdict = await input.gatewayConnectivity();
    return verdict === 'online' ? undefined : verdict;
  };
  const giveUp = async (): Promise<false> => {
    await notify(() => input.observer?.resolved(false));
    return false;
  };
  const expired = (verdict: 'offline' | 'congested'): boolean =>
    cancelled() || waitWindow.recordAndIsExpired(verdict, input.nowMs(), input);
  return {
    async untilOnline() {
      const firstVerdict = await nextNonOnlineVerdict();
      if (firstVerdict === undefined) return false;
      waitWindow.recordAndIsExpired(firstVerdict, input.nowMs(), input);
      let polls = 0;
      let verdict: 'offline' | 'congested' | undefined;
      while ((verdict = await nextNonOnlineVerdict()) !== undefined) {
        if (expired(verdict)) return giveUp();
        polls += 1;
        const delayMs = Math.min(OFFLINE_POLL_MAX_MS, OFFLINE_POLL_BASE_MS * 2 ** (polls - 1));
        await notify(() => input.observer?.waiting(delayMs));
        const sleptFromMs = input.nowMs();
        const woke = await sleepUntilWake(delayMs, input.hints, input.signal);
        if (woke || overranSystemSleep(sleptFromMs, input.nowMs(), delayMs)) {
          waitWindow.reset();
          polls = 0;
        }
      }
      if (cancelled()) return giveUp();
      waitWindow.reset();
      await notify(() => input.observer?.resolved(true));
      return true;
    },
  };
}

/**
 * Sleep for `delayMs`; resolves true when a system wake cut it short, false
 * when it ran out, the Turn stopped or an online hint cut it short.
 */
function sleepUntilWake(
  delayMs: number,
  hints: WaitHints,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  return new Promise((resolve) => {
    // An abort that already fired never dispatches again.
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let unsubscribeResume: () => void = () => undefined;
    let unsubscribeOnline: () => void = () => undefined;
    const settle = (woke: boolean) => {
      clearTimeout(timer);
      unsubscribeResume();
      unsubscribeOnline();
      signal?.removeEventListener('abort', onAbort);
      resolve(woke);
    };
    const onAbort = () => settle(false);
    const timer = setTimeout(() => settle(false), delayMs);
    (timer as { unref?: () => void }).unref?.();
    unsubscribeResume = hints.onResume(() => settle(true));
    unsubscribeOnline = hints.onOnline(() => settle(false));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Reporting a wait never changes it. */
async function notify(report: () => void | Promise<void>): Promise<void> {
  try {
    await report();
  } catch {
    // Observability only.
  }
}

function hasNetwork(signals: Pick<OfflineCheck, 'hostOnline' | 'routableInterface'>): boolean {
  return signals.hostOnline !== false && signals.routableInterface;
}

/** A failing signal counts as online, so the bounded retry budget still applies. */
function readSignal(signal: () => boolean): boolean {
  try {
    return signal();
  } catch {
    return true;
  }
}

async function readHostReachability(
  probeHostReachable: NonNullable<LocalNetworkRecoveryOptions['probeHostReachable']>,
  origin: string,
  signal: AbortSignal | undefined,
): Promise<boolean | undefined> {
  try {
    return await probeHostReachable(origin, signal);
  } catch {
    return undefined;
  }
}

function resolveProbeWithDetail(
  options: Pick<LocalNetworkRecoveryOptions, 'probe' | 'fetchImpl'>,
): (endpoint: NetworkEndpoint, signal?: AbortSignal) => Promise<FetchProbeOutcome> {
  const customProbe = options.probe;
  if (customProbe) {
    return async (endpoint, signal) => ({ verdict: await customProbe(endpoint, signal) });
  }
  const fetchImpl = options.fetchImpl;
  if (fetchImpl) {
    const fetchProbe = createFetchConnectivityProbe(fetchImpl);
    return (endpoint, signal) => fetchProbe.withOutcome(endpoint, signal);
  }
  return async (endpoint, signal) => ({
    verdict: await probeEndpointConnectivity(endpoint, signal),
  });
}

function endpointKey(endpoint: { readonly host: string; readonly port: number }): string {
  return `${endpoint.host}:${String(endpoint.port)}`;
}
