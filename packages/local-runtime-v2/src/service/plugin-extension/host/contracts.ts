import type { Json, SiteSpec } from '@mavis/shared/plugin-extension';

import type {
  ActivationInput,
  ExtensionStreamEvent,
  ExtensionTier,
  InvocationKind,
  SessionFacts,
} from '../contracts.js';
/**
 * Host-internal contracts (two.md §0–§2, §4). Public request / response shapes live in the
 * service `contracts.ts`; every `ctx` service the host does not own is reached through
 * `ExtensionHostPort`, which `initialize.ts` binds to the `ctx` services.
 */

export type {
  ActivationInput,
  CommandAnswer,
  CompiledSurfaceBundle,
  DeclaredCall,
  ExpectedHook,
  ExtensionHostApi,
  ExtensionTier,
  HostAppliedRequest,
  HostDiagnostic,
  HostDisabledHook,
  HostErrorCode,
  HostErrorResponse,
  HostGestureRequest,
  HostGestureResponse,
  HostInspection,
  HostObserveMiss,
  HostObserveRequest,
  HostObserveResult,
  HostPreparation,
  HostRenderRequest,
  HostRenderResponse,
  HostRetriedPlugin,
  InspectFilter,
  InvocationKind,
  SessionFacts,
  IsolationMode,
  HostIslandFaultRequest,
  HostIslandMessageRequest,
  HostIslandMessageResponse,
  UiMessageAnswer,
  RenderTrace,
  RenderTraceLayer,
  SiteMatchFields,
  TraceOutcome,
} from '../contracts.js';

/** Chain order from outside to inside; core is always innermost and is not a tier. */
export const EXTENSION_TIER_ORDER: readonly ExtensionTier[] = ['preview', 'installed'];

export type GestureKind = 'press' | 'input' | 'select';

/** Identity the host stamps on every cross-thread `ctx` call (two.md §2.4 `activeInvocation`). */
export interface InvocationIdentity {
  readonly callId: number;
  readonly kind: InvocationKind;
  readonly pluginId: string;
  readonly source: string;
  readonly artifactDigest: string;
  readonly tier: ExtensionTier;
  readonly sessionId: string;
  readonly slot?: string;
  readonly key?: string;
  readonly acceptedAtMs?: number;
  readonly visibleToken?: string;
  /** Aborted when the Invocation settles, expires or its Worker dies. */
  readonly signal: AbortSignal;
}

interface HostStateSnapshot {
  readonly values: Readonly<Record<string, Json>>;
  /** Monotonic version per key; drives dirty checks and evaluation reuse. */
  readonly versions: Readonly<Record<string, number>>;
}

export type HostCallMethod =
  | import('../bunny/index.js').BunnyCall
  | 'agent.list'
  | 'agent.spawn'
  | 'model.complete'
  | 'mcp.call'
  | 'http.fetch'
  | 'store.get'
  | 'store.set'
  | 'store.delete'
  | 'store.keys'
  | 'ui.toast'
  | 'ui.open'
  | 'ui.close'
  | 'theme.set'
  | 'theme.clear'
  | 'prompt.fill'
  | 'prompt.suggest'
  | 'prompt.read'
  | 'session.usage'
  | 'command.register'
  | 'command.list';

export interface StoreChangeEvent {
  readonly key: string;
  readonly value: Json | undefined;
}

type HostEvent = Extract<ExtensionStreamEvent, { readonly type: 'invalidate' | 'entries-changed' }>;

/** Main-thread side the host calls on behalf of plugins. */
export interface ExtensionHostPort {
  readonly sessionFacts: (sessionId: string) => Promise<SessionFacts>;
  readonly state: {
    declare(
      pluginId: string,
      artifactDigest: string,
      defaults: Readonly<Record<string, Json>>,
    ): void;
    /** The `(pluginId, sessionId)` bucket as the activation's artifact declares it. */
    snapshot(activation: ActivationInput): HostStateSnapshot;
    set(identity: InvocationIdentity, key: string, value: Json): Promise<void> | void;
  };
  /** `signal` aborts when the author cancels this one call; the Invocation's own is on `identity`. */
  call(
    identity: InvocationIdentity,
    method: HostCallMethod,
    args: readonly Json[],
    signal?: AbortSignal,
  ): Promise<Json | undefined>;
  subscribeStore(
    identity: InvocationIdentity,
    listener: (change: StoreChangeEvent) => void,
  ): () => void;
  emit(event: HostEvent): void;
}

export interface HostLimits {
  readonly ownTimeBudgetMs: number;
  readonly renderDeadlineMs: number;
  /**
   * How long a session's first `theme` / `backdrop` answer is held for a theme-capable
   * `session.start` that has not called `theme.set` / `theme.clear` yet. Past it the window shows
   * whatever the session holds: a brief flash beats a new conversation wearing the previous one's
   * theme. The reference implementation holds the previous mode for the same 2 s.
   */
  readonly themeStartHoldMs: number;
  /** vm `timeout` for module body + `register`, and for the synchronous entry of each hook. */
  readonly syncTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly breakerThreshold: number;
  readonly suspectThreshold: number;
  readonly unattributedWindowMs: number;
  readonly handleTtlMs: number;
  readonly gestureQueueCapacity: number;
  /** Pending observe Invocations per `(session, plugin)`; the newest past it is dropped. */
  readonly observeQueueCapacity: number;
  readonly maxDirtyReruns: number;
  readonly resourceLimitMb: number;
  readonly consolePerMinute: number;
  readonly minClockIntervalMs: number;
  readonly diagnosticsCapacity: number;
  readonly tracesCapacity: number;
  /** @internal Test seam; production caps host-owned site instances at 512 per session. */
  readonly maxHostInstancesPerSession: number;
  /** @internal Test seam; production caps evicted host-site tombstones at 4,096 per session. */
  readonly maxEvictedHostTombstonesPerSession: number;
  /** @internal Test seam; bursts above this per session coalesce into one session refresh event. */
  readonly maxDirectInvalidationsPerBatch: number;
}

/** Phase-one initial values (two.md §15). */
export const HOST_LIMITS: HostLimits = Object.freeze({
  ownTimeBudgetMs: 10_000,
  renderDeadlineMs: 30_000,
  themeStartHoldMs: 2_000,
  syncTimeoutMs: 2_000,
  heartbeatIntervalMs: 1_000,
  heartbeatTimeoutMs: 10_000,
  breakerThreshold: 3,
  suspectThreshold: 2,
  unattributedWindowMs: 10 * 60_000,
  handleTtlMs: 2_000,
  gestureQueueCapacity: 10,
  observeQueueCapacity: 32,
  maxDirtyReruns: 3,
  resourceLimitMb: 256,
  consolePerMinute: 200,
  minClockIntervalMs: 1_000,
  diagnosticsCapacity: 500,
  tracesCapacity: 200,
  maxHostInstancesPerSession: 512,
  maxEvictedHostTombstonesPerSession: 4_096,
  maxDirectInvalidationsPerBatch: 64,
});

export interface HostClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** What `worker_threads.Worker` provides; tests substitute an in-thread port pair. */
export interface WorkerHandle {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

interface WorkerInit {
  /** Attribution memory shared with the Worker (two.md §2.3). */
  readonly attribution: SharedArrayBuffer;
  /** Worker lifetime within its slot; stamped on every request the Worker makes. */
  readonly generation: number;
  readonly name: string;
  readonly resourceLimitMb: number;
}

export type WorkerFactory = (init: WorkerInit) => WorkerHandle;

/** Runtime log sink; injected so the host also loads inside a test Worker. */
export interface HostLog {
  info(fields: Readonly<Record<string, unknown>>, message: string): void;
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
}

export interface ExtensionHostOptions {
  readonly services: ExtensionHostPort;
  readonly workerFactory: WorkerFactory;
  /** Production passes the runtime logger; without it worker deaths stay in `inspect()` only. */
  readonly log?: HostLog;
  /** @internal Test seam; production passes the service's site table. */
  readonly sites?: readonly SiteSpec[];
  /** @internal Test seam; production runs on `HOST_LIMITS`. */
  readonly limits?: Partial<HostLimits>;
  /** @internal Test seam; production uses the system clock. */
  readonly clock?: HostClock;
}
