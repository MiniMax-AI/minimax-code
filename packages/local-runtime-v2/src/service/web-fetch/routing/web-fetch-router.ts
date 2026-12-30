import type {
  LocalWebFetchAdapter,
  LocalWebFetchAdapterResult,
  LocalWebFetchCallContext,
  LocalWebFetchRouteReason,
  LocalWebFetchToolInput,
} from '@mavis/agent-tools/desktop';

import type { AllowedMetricName, ModuleMetricsReporter } from '../../../infra/logging/metrics.js';
import { LocalWebFetchClient } from '../local-web-fetch-client.js';
import { join } from 'node:path';

import { IntranetGuard, intranetHostOf, type IntranetClassification } from './intranet-guard.js';
import { WebFetchClientConfigCache } from '../server/client-config.js';
import {
  anyServerSwitch,
  buildEnvServerSwitch,
  type WebFetchServerSwitch,
} from '../server/build-env-switch.js';
import { ArchonServerSwitch, WEB_FETCH_CONFIG_PATH } from '../server/archon-server-switch.js';
import { LocalMatrixClient, type LocalMatrixClientOptions } from '../../matrix/index.js';
import { LearnedIntranetHosts } from '../local-state/learned-intranet-hosts.js';
import {
  WebFetchDailyUsage,
  WEB_FETCH_USER_DAILY_CALLS_METRIC,
} from '../local-state/daily-usage.js';
import { NonHtmlHint } from './non-html-hint.js';
import {
  ServerWebFetchReader,
  type ServerReadOutcome,
  type ServerReadStatus,
} from '../server/server-web-fetch-reader.js';
import type { LocalRuntimeAuthContext } from '../../model-system/index.js';
import type { LocalRuntimeRoutingContext } from '../../../infra/config/routing-headers.js';
import type { MatrixToolLogger } from '@mavis/agent-tools/desktop';

import { accountHoldOf, type AccountHoldSender } from '../../account-hold/index.js';

/** Consecutive server failures that open the breaker. */
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 60_000;
/** Backoff after a 402, which carries no server-supplied window. */
const QUOTA_BACKOFF_MS = 10 * 60_000;
/**
 * Server answers that, followed by a usable local read, count as a miss toward
 * learning an intranet host. `invalid_url` and `empty_content` are left out: a
 * malformed URL, a provider parameter error or a page without readable text say
 * nothing about where the host is reachable from.
 */
const SERVER_CANNOT_REACH = new Set<ServerReadStatus>(['unreachable']);
/**
 * Server answers that say nothing about the host being reachable only from here,
 * which starts a miss count over. `blocked` is usually the target refusing the
 * reader, so the reader got there.
 */
const SERVER_REACHED_HOST = new Set<ServerReadStatus>(['non_html', 'empty_content', 'blocked']);
/** The server reader returns Markdown, whatever the page was. */
const SERVER_CONTENT_TYPE = 'text/markdown';
/**
 * Providers the server can name. Anything else becomes one `other` series, so a
 * response cannot mint metric series.
 */
const KNOWN_PROVIDERS = new Set(['open_platform', 'aliyun', 'jina']);

export interface WebFetchRouterOptions {
  readonly localClient: LocalWebFetchAdapter;
  readonly configCache: WebFetchClientConfigCache;
  readonly guard: IntranetGuard;
  readonly nonHtmlHint?: NonHtmlHint;
  /** Hosts learned to be reachable only from this device. */
  readonly learnedIntranetHosts?: LearnedIntranetHosts;
  readonly dailyUsage?: WebFetchDailyUsage;
  /** State with writes that may still be in flight when the Runtime closes. */
  readonly stateOwners?: readonly { flush(): Promise<void> }[];
  /** Absent on minimal test routers that never reach the server. */
  readonly serverReader?: ServerWebFetchReader;
  readonly authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  readonly metrics?: ModuleMetricsReporter;
  readonly now?: () => number;
}

interface UserRoutingState {
  consecutiveFailures: number;
  circuitOpenUntilMs: number;
  backoffUntilMs: number;
}

/** One `web_fetch` call, carried as a unit so routing helpers stay small. */
interface WebFetchCall {
  readonly ctx: LocalWebFetchCallContext;
  readonly input: LocalWebFetchToolInput;
  readonly signal: AbortSignal | undefined;
}

/** What a server status says about the account, and how the router reacts. */
type ServerStatusHealth = 'healthy' | 'unhealthy' | 'capacity' | 'quota' | 'disabled';

interface ServerStatusHandling {
  readonly routeReason: LocalWebFetchRouteReason;
  readonly health: ServerStatusHealth;
}

const LOCAL_FALLBACK: ServerStatusHandling = {
  routeReason: 'server_fallback_local',
  health: 'healthy',
};

/**
 * Every non-`ok` status the server can answer with. A status is only unhealthy
 * when the server itself failed; a page it could not read says nothing about
 * whether the next one will succeed.
 */
const SERVER_STATUS_HANDLING: Record<ServerReadStatus, ServerStatusHandling> = {
  non_html: { routeReason: 'server_non_html', health: 'healthy' },
  unreachable: LOCAL_FALLBACK,
  empty_content: LOCAL_FALLBACK,
  blocked: LOCAL_FALLBACK,
  invalid_url: LOCAL_FALLBACK,
  provider_error: { routeReason: 'server_fallback_local', health: 'unhealthy' },
  busy: { routeReason: 'server_busy', health: 'capacity' },
  quota_exceeded: { routeReason: 'server_quota_fallback', health: 'quota' },
  not_enabled: { routeReason: 'server_disabled', health: 'disabled' },
};

/**
 * `status` stays unset: the default provider cannot report the target's HTTP
 * status for a successful read, and a made-up 200 would claim what nobody saw.
 */
function serverResult(
  outcome: Extract<ServerReadOutcome, { kind: 'ok' }>,
): LocalWebFetchAdapterResult {
  return {
    via: 'server',
    routeReason: 'server_ok',
    content: outcome.content,
    contentType: SERVER_CONTENT_TYPE,
    ...(outcome.title ? { title: outcome.title } : {}),
    ...(outcome.finalUrl ? { finalUrl: outcome.finalUrl } : {}),
    retrievalOutcome: 'usable_content',
    base_resp: { status_code: 0 },
    server: {
      ...(outcome.provider ? { provider: outcome.provider } : {}),
      ...(outcome.cacheHit !== undefined ? { cacheHit: outcome.cacheHit } : {}),
      ...(outcome.fetchedAtMs !== undefined ? { fetchedAtMs: outcome.fetchedAtMs } : {}),
    },
  };
}

/**
 * Decides, per call, whether `web_fetch` reads a page on this machine or through
 * the server reader, and falls back to this machine whenever the server cannot
 * serve the request.
 *
 * One instance per Runtime: backoff and circuit state must outlive a Turn. That
 * state is keyed by platform user, so a login change needs no reset.
 */
export class WebFetchRouter implements LocalWebFetchAdapter {
  private readonly localClient: LocalWebFetchAdapter;
  private readonly configCache: WebFetchClientConfigCache;
  private readonly guard: IntranetGuard;
  private readonly nonHtmlHint: NonHtmlHint;
  private readonly learnedIntranetHosts: LearnedIntranetHosts | undefined;
  private readonly dailyUsage: WebFetchDailyUsage | undefined;
  private readonly stateOwners: readonly { flush(): Promise<void> }[];
  private readonly serverReader: ServerWebFetchReader | undefined;
  private readonly authContextGetter: (() => LocalRuntimeAuthContext | undefined) | undefined;
  private readonly metrics: ModuleMetricsReporter | undefined;
  private readonly now: () => number;
  private readonly state = new Map<string, UserRoutingState>();

  constructor(options: WebFetchRouterOptions) {
    this.localClient = options.localClient;
    this.configCache = options.configCache;
    this.guard = options.guard;
    this.nonHtmlHint =
      options.nonHtmlHint ?? new NonHtmlHint(options.now ? { now: options.now } : {});
    this.learnedIntranetHosts = options.learnedIntranetHosts;
    this.dailyUsage = options.dailyUsage;
    this.stateOwners = options.stateOwners ?? [];
    this.serverReader = options.serverReader;
    this.authContextGetter = options.authContextGetter;
    this.metrics = options.metrics;
    this.now = options.now ?? Date.now;
  }

  /** Lets in-flight state writes finish before the process exits. */
  async flushState(): Promise<void> {
    await Promise.all(this.stateOwners.map((owner) => owner.flush()));
  }

  async fetch(
    ctx: LocalWebFetchCallContext,
    input: LocalWebFetchToolInput,
    signal?: AbortSignal,
  ): Promise<LocalWebFetchAdapterResult> {
    const userKey = platformUserOf(this.authContextGetter?.());
    if (!userKey) return this.localClient.fetch(ctx, input, signal);
    this.dailyUsage?.recordCall(userKey);
    if (!this.serverReader || !this.configCache.serverReaderSwitchedOn(userKey)) {
      // The server path is switched off for this Runtime: the router stays
      // transparent so the result matches the pre-router client exactly.
      return this.localClient.fetch(ctx, input, signal);
    }
    return this.routeForUser({ ctx, input, signal }, userKey);
  }

  private async routeForUser(
    call: WebFetchCall,
    userKey: string,
  ): Promise<LocalWebFetchAdapterResult> {
    const { input } = call;
    if ((input.method ?? 'GET') === 'HEAD') {
      return this.localRouted(call, 'head_method');
    }
    const config = this.configCache.get(userKey);
    if (!config.serverReaderEnabled) {
      return this.localRouted(call, 'server_disabled');
    }

    const state = this.stateFor(userKey);
    const nowMs = this.now();
    if (state.backoffUntilMs > nowMs) {
      return this.localRouted(call, 'server_backoff');
    }
    if (state.circuitOpenUntilMs > nowMs) {
      return this.localRouted(call, 'server_circuit_open');
    }
    if (this.nonHtmlHint.predicts(input.url)) {
      return this.localRouted(call, 'non_html_hint');
    }

    const classification = await this.guard.classify(input.url);
    if (classification !== 'forwardable') {
      return this.localRouted(call, intranetReason(classification));
    }
    // The lookup can outlast a login change. The request would then carry the new
    // account's token while every check above was made for this one.
    if (platformUserOf(this.authContextGetter?.()) !== userKey) {
      return this.localRouted(call, 'server_fallback_local');
    }

    const outcome = await this.readFromServer(call.ctx, input.url, call.signal);
    return this.routeServerOutcome(call, userKey, outcome);
  }

  private async readFromServer(
    ctx: LocalWebFetchCallContext,
    url: string,
    signal?: AbortSignal,
  ): Promise<ServerReadOutcome> {
    try {
      return await this.serverReaderOrThrow().read(ctx, url, signal);
    } catch (error) {
      // An abort is the caller's decision, not a server fault: propagate it and
      // do not spend the user's fallback on a request they cancelled.
      if (signal?.aborted) throw error;
      return { kind: 'failure' };
    }
  }

  private async routeServerOutcome(
    call: WebFetchCall,
    userKey: string,
    outcome: ServerReadOutcome,
  ): Promise<LocalWebFetchAdapterResult> {
    if (outcome.kind === 'ok') {
      this.recordSuccess(userKey);
      this.dailyUsage?.recordServerRead(userKey);
      this.withHostOf(call.input.url, (host) => this.learnedIntranetHosts?.recordServerRead(host));
      return this.report(serverResult(outcome));
    }
    if (outcome.kind === 'quota') {
      this.backOff(userKey, outcome.retryAfterMs ?? QUOTA_BACKOFF_MS);
      return this.localRouted(call, 'server_quota_fallback');
    }
    if (outcome.kind === 'account_hold') {
      // A refusal of this account is not a server fault: routing stays local and
      // the breaker, the backoff and the daily counters are all left untouched.
      return this.localRouted(call, 'account_on_hold');
    }
    if (outcome.kind === 'failure') {
      this.recordFailure(userKey);
      return this.localRouted(call, 'server_fallback_local');
    }

    if (outcome.status === 'non_html') this.nonHtmlHint.remember(call.input.url);
    if (SERVER_REACHED_HOST.has(outcome.status)) {
      this.withHostOf(call.input.url, (host) => this.learnedIntranetHosts?.recordServerRead(host));
    }
    const handling = SERVER_STATUS_HANDLING[outcome.status];
    this.applyServerStatusHandling(handling, userKey, outcome.retryAfterMs);
    const result = await this.localRouted(call, handling.routeReason);
    if (SERVER_CANNOT_REACH.has(outcome.status) && result.retrievalOutcome === 'usable_content') {
      this.withHostOf(call.input.url, (host) => this.learnedIntranetHosts?.recordServerMiss(host));
    }
    return result;
  }

  private withHostOf(url: string, use: (host: string) => void): void {
    const host = intranetHostOf(url);
    if (host) use(host);
  }

  /**
   * A status the server answered is not evidence that the server is unhealthy.
   * Only its own faults and transport failures move the breaker.
   */
  private applyServerStatusHandling(
    handling: ServerStatusHandling,
    userKey: string,
    retryAfterMs: number | undefined,
  ): void {
    switch (handling.health) {
      case 'healthy':
        this.recordSuccess(userKey);
        return;
      case 'unhealthy':
        this.recordFailure(userKey);
        return;
      case 'quota':
        this.backOff(userKey, retryAfterMs ?? QUOTA_BACKOFF_MS);
        return;
      case 'disabled':
        this.configCache.disableUntil(userKey, retryAfterMs);
        return;
      default:
        // Capacity, not health: retrying later is worthwhile, so a busy answer
        // clears the failure run without claiming the server is well.
        this.stateFor(userKey).consecutiveFailures = 0;
    }
  }

  private async localRouted(
    call: WebFetchCall,
    routeReason: LocalWebFetchRouteReason,
  ): Promise<LocalWebFetchAdapterResult> {
    const result = await this.localClient.fetch(call.ctx, call.input, call.signal);
    return this.report({ ...result, via: 'local', routeReason });
  }

  private report(result: LocalWebFetchAdapterResult): LocalWebFetchAdapterResult {
    // The URL is deliberately not reported: route mix is the signal, not which
    // pages were read.
    this.metrics?.incr('web_fetch_route_total', {
      via: result.via ?? 'local',
      route_reason: result.routeReason ?? 'no_user_session',
      ...(result.server?.provider ? { provider: providerLabel(result.server.provider) } : {}),
      ...(result.server?.cacheHit !== undefined
        ? { cache_hit: String(result.server.cacheHit) }
        : {}),
    });
    return result;
  }

  private stateFor(userKey: string): UserRoutingState {
    const existing = this.state.get(userKey);
    if (existing) return existing;
    const created: UserRoutingState = {
      consecutiveFailures: 0,
      circuitOpenUntilMs: 0,
      backoffUntilMs: 0,
    };
    this.state.set(userKey, created);
    return created;
  }

  private recordSuccess(userKey: string): void {
    const state = this.stateFor(userKey);
    state.consecutiveFailures = 0;
    state.circuitOpenUntilMs = 0;
  }

  private recordFailure(userKey: string): void {
    const state = this.stateFor(userKey);
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      state.circuitOpenUntilMs = this.now() + CIRCUIT_OPEN_MS;
      state.consecutiveFailures = 0;
    }
  }

  private backOff(userKey: string, durationMs: number): void {
    this.stateFor(userKey).backoffUntilMs = this.now() + durationMs;
  }

  private serverReaderOrThrow(): ServerWebFetchReader {
    if (!this.serverReader) throw new Error('Server web_fetch reader is not configured');
    return this.serverReader;
  }
}

export interface InitializeWebFetchRouterOptions {
  readonly fetchImpl?: typeof fetch;
  readonly authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** Lets a request rejected with 401 refresh the token and retry once. */
  readonly authContextInvalidator?: LocalMatrixClientOptions['authContextInvalidator'];
  readonly routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  /** 被动得知：服务端读取器的网关响应带 40321 时上报包体。 */
  readonly accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
  readonly metrics?: ModuleMetricsReporter;
  readonly matrixLogger?: MatrixToolLogger;
  /** Profile data dir; learned hosts and daily counts live under it. */
  readonly dataDir?: () => string | undefined;
  /** Histogram sink for the per-user daily call distribution. */
  readonly histogram?: (
    name: AllowedMetricName,
    value: number,
    labels: Record<string, string>,
  ) => void;
  readonly serverSwitch?: WebFetchServerSwitch;
  readonly now?: () => number;
}

/** Assembles the router for one Runtime. */
export function initializeWebFetchRouter(
  options: InitializeWebFetchRouterOptions = {},
): WebFetchRouter {
  const now = options.now ? { now: options.now } : {};
  const stateFile = (name: string) => () => {
    const dataDir = options.dataDir?.();
    return dataDir ? join(dataDir, 'web-fetch', name) : undefined;
  };
  const learnedIntranetHosts = new LearnedIntranetHosts({
    stateFilePath: stateFile('intranet-hosts.json'),
    ...now,
  });
  const dailyUsage = buildDailyUsage(options, stateFile('daily-usage.json'));
  dailyUsage?.reportFinishedDays();
  const archonSwitch = buildArchonSwitch(options, stateFile('server-switch.json'));
  return new WebFetchRouter({
    localClient: new LocalWebFetchClient({
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      isLearnedIntranetHost: (host) => learnedIntranetHosts.has(host),
    }),
    configCache: new WebFetchClientConfigCache({
      // The environment override is test-only, until archon_biz serves the test environments.
      serverSwitch: options.serverSwitch ?? anyServerSwitch(buildEnvServerSwitch(), archonSwitch),
      ...now,
    }),
    guard: new IntranetGuard({
      isLearnedIntranetHost: (host) => learnedIntranetHosts.has(host),
      ...now,
    }),
    learnedIntranetHosts,
    ...(dailyUsage ? { dailyUsage } : {}),
    stateOwners: [learnedIntranetHosts, archonSwitch, ...(dailyUsage ? [dailyUsage] : [])],
    serverReader: buildServerReader(options),
    ...(options.authContextGetter ? { authContextGetter: options.authContextGetter } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...now,
  });
}

/** Timeout for the archon_biz switch read; it never blocks a page read. */
const SWITCH_FETCH_TIMEOUT_MS = 5_000;

function buildArchonSwitch(
  options: InitializeWebFetchRouterOptions,
  stateFilePath: () => string | undefined,
): ArchonServerSwitch {
  const client = new LocalMatrixClient({
    ...managedAuth(options),
    routingContextGetter: options.routingContextGetter,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.accountHoldReporter ? { accountHoldReporter: options.accountHoldReporter } : {}),
  });
  return new ArchonServerSwitch({
    fetchConfig: () =>
      client.getGatewayJson(WEB_FETCH_CONFIG_PATH, undefined, SWITCH_FETCH_TIMEOUT_MS),
    currentLogin: () => {
      const auth = options.authContextGetter?.();
      const userKey = platformUserOf(auth);
      return userKey ? { userKey, loginEpoch: auth?.loginEpoch } : undefined;
    },
    stateFilePath,
    ...(options.now ? { now: options.now } : {}),
  });
}

function buildDailyUsage(
  options: InitializeWebFetchRouterOptions,
  stateFilePath: () => string | undefined,
): WebFetchDailyUsage | undefined {
  const histogram = options.histogram;
  if (!histogram) return undefined;
  return new WebFetchDailyUsage({
    observe: (value, labels) => histogram(WEB_FETCH_USER_DAILY_CALLS_METRIC, value, labels),
    stateFilePath,
    ...(options.now ? { now: options.now } : {}),
  });
}

function managedAuth(
  options: InitializeWebFetchRouterOptions,
): Pick<LocalMatrixClientOptions, 'authContextGetter' | 'authContextInvalidator'> {
  return {
    ...(options.authContextGetter ? { authContextGetter: options.authContextGetter } : {}),
    ...(options.authContextInvalidator
      ? { authContextInvalidator: options.authContextInvalidator }
      : {}),
  };
}

function buildServerReader(options: InitializeWebFetchRouterOptions): ServerWebFetchReader {
  return new ServerWebFetchReader({
    ...managedAuth(options),
    routingContextGetter: options.routingContextGetter,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.matrixLogger ? { matrixLogger: options.matrixLogger } : {}),
  });
}

function providerLabel(provider: string): string {
  return KNOWN_PROVIDERS.has(provider) ? provider : 'other';
}

/**
 * The user a call belongs to. Routing state, the stored switch answer and daily
 * counts are all per user, so a call that cannot name one stays on this device:
 * a shared bucket would let one account inherit another's answer.
 */
function platformUserOf(auth: LocalRuntimeAuthContext | undefined): string | undefined {
  if (auth?.authState === 'logged_out' || !auth?.accessToken?.trim()) return undefined;
  // An account on hold cannot use the server reader, so the call stays on this
  // device exactly as it does when nobody is signed in: no metric, no breaker.
  if (accountHoldOf(auth)) return undefined;
  return auth.realUserID?.trim() || undefined;
}

function intranetReason(classification: IntranetClassification): LocalWebFetchRouteReason {
  switch (classification) {
    case 'learned':
      return 'intranet_learned';
    case 'dns':
      return 'intranet_dns';
    case 'dns_notfound':
      return 'intranet_dns_notfound';
    case 'dns_error':
      return 'intranet_dns_error';
    default:
      return 'intranet_literal';
  }
}
