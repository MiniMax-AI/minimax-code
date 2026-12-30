import type { AgentExtension } from '@mavis/agent-runtime';

import type { ComputeEnvironment } from '../compute/contracts.js';
import type { SessionContextReader } from '../contracts/session.js';
import type {
  AcceptedTurnLease,
  AgentCompactionInput,
  AgentExecutionSnapshot,
  AgentExecutionSource,
  AgentHostAssemblyObserver,
  AgentHostCloseResult,
  AgentHostCompactionDependencies,
  AgentHostDependencies,
  AgentHostExecutionRequest,
  AgentHostRunOutcome,
  AgentHostSteeringMessage,
  AgentHostTurnCapabilityLifecycle,
  AgentHostUsageProjection,
  CompactionOutcome,
  ContextCompactionPreparationSource,
  LocalTurnPreparationSource,
} from '../agent-host/index.js';
import type { ModelCredential, ResolvedModelConfig } from '../agent-host/preparation/contracts.js';
import type { LocalTurnInputPreparerOptions } from '../agent-host/assembly/local-turn-input-preparation.js';
import type { HostCapabilityResolver } from '../agent-host/assembly/host-capability/contracts.js';
import type {
  LocalPluginHookConfig,
  LocalPluginHooks,
} from '../agent-host/assembly/local-turn-plugin-hooks.js';
import type {
  BuildLocalTurnToolCatalogInput,
  HostPromptBlocks,
  LocalTurnAgentProfileFacts,
  LocalTurnRawToolSources,
  LocalTurnToolCatalog,
} from '../agent-host/assembly/local-turn-tool-catalog.js';
import type { LocalTurnToolCatalogBuildInput } from '../agent-host/assembly/local-turn-tool-catalog-source.js';
import type {
  AgentHistoryFailureProjector,
  RequiredAgentEventDeliveryOptions,
} from '../agent-host/events/required-agent-event-delivery.js';
import type {
  LocalRuntimeTurnExecutorOptions,
  LocalRuntimeTurnToolContext,
  LocalToolResultHistoryFinalizer,
  LocalTurnFileChangeLifecycle,
  MemorySummaryContextLoader,
  PtcScriptCatalogInjection,
  PtcScriptCatalogLoader,
} from '../agent-host/execution/contracts.js';
import type { McpToolResultHistoryExternalizerOptions } from '../agent-host/execution/mcp-tool-result-history-externalizer.js';
import type { ContinuationTailWait } from '../agent-host/history/continuation-history.js';
import type { DurableCanonicalHistoryProvider } from '../agent-host/history/durable-canonical-history-store.js';
import type { LocalTurnAskUserPolicySource } from '../agent-host/preparation/config/ask-user-reminder.js';
import type { AgentHostCloseOptions } from '../agent-host/runner/contracts.js';
import type { LocalAgentTurnRunnerOptions } from '../agent-host/runner/local-agent-turn-runner.js';
import type { LocalTurnPermissionGateOptions } from '../agent-host/runner/policy/local-turn-permission-gate.js';
import type { PtcReturnArtifactWriter } from '../agent-host/execution/ptc/return-spill.js';
import type { PtcSessionStore } from '../agent-host/execution/ptc/session-store/index.js';
import type { PtcRunCodeToolOptions } from '../agent-host/runner/ptc/run-code-tool.js';
import type { HarnessSafetyConfig, SafetyCheck } from '../agent-host/safety/contracts.js';
import type { TurnYieldLimits } from '../agent-host/turn-yield/turn-yield-control.js';
import type {
  CheckpointImageFileWriterOptions,
  CheckpointRequestProjection,
  ContextUsageAnchorState,
  EarlierFilesResolver,
  RequestMessageFilter,
  SubagentCheckpointStateSource,
  ToolResultCompactionConfig,
} from '../compaction/index.js';

/**
 * Engine API of the unified harness. One instance per composition root; the
 * kernel (runner, executor, gates, tool catalog, compactors, history store,
 * event delivery) is assembled inside. The Host supplies policy through
 * `HarnessDependencies` and every tenant, Session or side-effecting capability
 * through the per-run scope.
 */
export interface Harness<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  run(input: HarnessRunInput<TAgent>): Promise<HarnessTurnOutcome>;
  compact(input: HarnessCompactionInput<TAgent>): Promise<CompactionOutcome>;
  readonly history: HarnessHistory;
  readonly lifecycle: HarnessRuntimeLifecycle;
}

/** Turn executor options with the desktop tool context; ports below copy their field types. */
type ExecutorOptions<TAgent extends AgentExecutionSnapshot> = LocalRuntimeTurnExecutorOptions<
  TAgent,
  LocalRuntimeTurnToolContext
>;

/** Policy, configuration and process-wide read-only resources; no Session or tenant state. */
export interface HarnessDependencies<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly policy: HarnessProductPolicy<TAgent>;
  /**
   * Builds the normal-turn extensions once, when the instance is created; the harness builds
   * one Agent runtime from them followed by its defaults (output-limit recovery, request media,
   * tool-output budget). A Host extension with a default's id is dropped. An extension reads
   * run capabilities through `runs`.
   */
  readonly extensions?: (runs: HarnessActiveRuns<TAgent>) => readonly AgentExtension[];
  readonly compaction: HarnessCompactionConfig;
  readonly pools: SharedResourcePools;
  /** Wait bounds of every run; `UNBOUNDED_HARNESS_LIMITS` keeps a run from ever yielding on its own. */
  readonly limits: HarnessLimits;
  readonly observability?: HarnessObservability;
  /** Product retry policy; the kernel fails closed when omitted. */
  readonly isRuntimeErrorRetryable?: AgentHostDependencies<TAgent>['isRuntimeErrorRetryable'];
  /** Host-owned product error code for a terminal failure; absent writes no `payload.error`. */
  readonly terminalProtocolError?: AgentHostDependencies<TAgent>['terminalProtocolError'];
  readonly promptSuggestion?: AgentHostDependencies<TAgent>['promptSuggestion'];
  /** Detached Host work for a completed, non-waiting Turn with a durable visible reply. */
  readonly onReplyCommitted?: ExecutorOptions<TAgent>['onReplyCommitted'];
  /**
   * Plugin and config Hook execution for this instance. Omitted, Hooks run on
   * the `@mavis/plugin-hooks` default runner with no config hooks, enabled
   * filter, SessionEnd fence or observability.
   */
  readonly pluginHooks?: HarnessPluginHookConfig;
  /**
   * PTC Worker entry, unavailable-call wording and optional compute-budget
   * override; omitted, run_code starts the Worker beside the harness module,
   * uses a Host-neutral sentence and keeps `PTC_LIMITS.maxComputeMs`. It also
   * carries the Session store and the saved-script pieces of the two PTC beta
   * switches; see `HarnessPtcConfig`.
   */
  readonly ptc?: HarnessPtcConfig;
  /**
   * How long `lifecycle.close()` waits for the runs and compactions in flight
   * before it releases the instance; calls still running then are not awaited.
   * 0 releases at once, for a Host whose own shutdown has already drained its
   * runs; omitted, close waits until they settle.
   */
  readonly closeDrainTimeoutMs?: number;
  /**
   * Wraps the tool-result History finalizer the harness built with Host-owned work that
   * runs beside it (product bookkeeping of a ToolResult the harness then externalizes).
   * The wrapper receives the harness finalizer and returns the one the executor calls;
   * omitted, the harness finalizer runs unchanged.
   */
  readonly toolResultHistoryFinalizer?: (
    base: LocalToolResultHistoryFinalizer,
  ) => LocalToolResultHistoryFinalizer;
}

/**
 * The runs of one instance in flight. An extension finds the scope of the run that owns its
 * Turn by the Session and Turn ids of its Turn context; a Turn that is not running has none.
 */
export interface HarnessActiveRuns<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  scope(turn: Pick<AcceptedTurnLease, 'sessionId' | 'turnId'>): RunScope<TAgent> | undefined;
}

/** Hook runner, config source, enabled filter, SessionEnd fence and metric sinks. */
export type HarnessPluginHookConfig = LocalPluginHookConfig;

export type HarnessProductPolicy<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> =
  Pick<
    ExecutorOptions<TAgent>,
    | 'cliProductPolicy'
    | 'tuiProductPolicy'
    | 'ptcSurface'
    | 'contentReviewEnabled'
    | 'nativeDelete'
    | 'ptcChildDisplayPreview'
    | 'createTurnToolSafetyGuard'
    | 'toolPolicyGuard'
    | 'nowMs'
    | 'suppressExecutionReminders'
  > &
    Pick<LocalTurnInputPreparerOptions, 'getImageEncoding'> & {
      /** Config + Goal facts for the Turn-start AskUser policy reminder. */
      readonly askUserPolicy?: LocalTurnAskUserPolicySource;
      /**
       * MCP Tool Search config, the environment snapshot the catalog reads and the
       * one managed-Skill receipt store this Runtime shares between the gate, the
       * first-Turn preload, the committed-compaction clear and the Host's own
       * rewind / session-deleted clears.
       */
      readonly toolCatalog: Pick<
        BuildLocalTurnToolCatalogInput,
        'config' | 'env' | 'skillReceipts'
      >;
      /** Content-safety stages, retries, timeout and metric label; omitted: the desktop policy. */
      readonly safety?: HarnessSafetyConfig;
      /**
       * Gives each assistant message an aligned Display id (`msg-<32 hex>`) and
       * stores it as that message's canonical identity, so a
       * `pending-tool-calls` continuation finishes the same Display message
       * instead of writing a second one. For Hosts whose Display store keys
       * messages by that id (cloud); omitted: Pi's default ids and host-derived
       * canonical identities.
       */
      readonly alignAssistantMessageIds?: boolean;
    };

/**
 * The saved-script resolver the tool catalog takes. Derived from the catalog's
 * own field, so the Engine API and the catalog can never disagree and
 * `src/engine/` keeps the architecture rule that forbids it from reaching
 * `@mavis/agent-tools` directly.
 */
type HarnessPtcScriptHost = NonNullable<BuildLocalTurnToolCatalogInput['ptcScripts']>;

/**
 * The Worker URL run_code starts, which the Host maps out of an archive (Electron
 * app.asar), the run_code failure text outside an active Turn, an optional
 * override of the guest compute budget (`PTC_LIMITS.maxComputeMs`), and the Host
 * capabilities behind the two PTC beta switches.
 *
 * Every added field is absent when its switch is off: no store is created, no
 * script host is offered and no script-catalog reminder is injected, which
 * leaves the catalog, the Turn executor and the reminders exactly as they were
 * before either switch existed.
 */
export interface HarnessPtcConfig extends Pick<
  PtcRunCodeToolOptions,
  'workerUrl' | 'unavailableMessage' | 'maxComputeMs'
> {
  /** Session values PTC programs `store` and `load`; absent when `beta.ptcStore` is off. */
  readonly sessionStore?: PtcSessionStore;
  /** Resolves the saved-script directories; absent when `beta.ptcScripts` is off. */
  readonly scripts?: HarnessPtcScriptHost;
  /** Saved-script catalog text the Turn reminder places in history. */
  readonly scriptCatalog?: PtcScriptCatalogLoader;
  /** Observes the catalog copies that really reach a provider request. */
  readonly scriptCatalogInjected?: PtcScriptCatalogInjection;
}

/** One sink set for runner, executor, gates, catalog and compaction. */
export type HarnessObservability = Pick<
  LocalAgentTurnRunnerOptions,
  | 'logger'
  | 'metricsClient'
  | 'onLLMRequestFailure'
  | 'observeLLMRequest'
  | 'evalReporterFactory'
  | 'llmCaptureFactory'
  | 'beginComputerUseCapture'
>;

/** Compaction switches and thresholds; the compactors themselves are built by the harness. */
export interface HarnessCompactionConfig {
  /** `contextManagement.compactionTriggerAt`, read per call; an invalid value is reported once. */
  readonly compactionTriggerAt: () => number | undefined;
  /**
   * Live tool-result settings read by the tool-output budget and the MCP
   * History externalizer; `undefined` or an absent field keeps the default.
   */
  readonly toolResults: () => ToolResultCompactionConfig | undefined;
  /** Removes Host-internal messages from every checkpoint request. */
  readonly checkpointRequestMessages: CheckpointRequestProjection;
  readonly checkpointSharedPrefixEnabled?: AgentHostCompactionDependencies['checkpointSharedPrefixEnabled'];
  /** A model dedicated to context compaction; absent keeps every compaction on the Turn's model. */
  readonly compactionModel?: AgentHostCompactionDependencies['compactionModel'];
  /** Optional Host-owned usage anchor instance (used by stateless cloud pods to hydrate from storage). */
  readonly usageAnchor?: ContextUsageAnchorState;
}

/** Process-local caches keyed by Session (MCP connections, plugin views, permission state). */
export interface SharedResourcePools {
  disposeSession(sessionId: string): Promise<void>;
}

export interface HarnessRuntimeLifecycle {
  /** Releases the in-process caches held for one Session. */
  disposeSession(sessionId: string): Promise<void>;
  /**
   * Ends the instance. From the first call, `run` and `compact` reject with
   * `HarnessClosedError`; the Promise settles once the runs and compactions in
   * flight have settled (at most `closeDrainTimeoutMs`) and the instance has
   * disposed its Plugin Hook coordinator. Every call returns the same Promise.
   * The Host aborts or yields its runs first; its pools and extensions stay
   * open. Unlike `pluginHooks.endAllForLogout`, which ends every Plugin Hook
   * Session with reason `logout` and keeps the instance serving, close emits
   * no SessionEnd.
   */
  close(): Promise<void>;
  /** Session-level Plugin Hook events owned by this instance's coordinator. */
  readonly pluginHooks: HarnessPluginHookLifecycle;
}

export type HarnessPluginHookLifecycle = Pick<
  LocalPluginHooks,
  | 'markNextSessionStart'
  | 'deactivatePlugin'
  | 'endSession'
  | 'abortSessionTurn'
  | 'endAllForLogout'
>;

export type HarnessExecutionRequest = AgentHostExecutionRequest;

/**
 * Each limit is Infinity or a delay from 0 to 2^31-1 ms; `createHarness`
 * rejects any other value. With every limit Infinity and no `yieldSignal`, a
 * run starts no timer and never yields.
 */
export type HarnessLimits = TurnYieldLimits;

/** `yielded` only when the run had a `yieldSignal` or a finite limit. */
export type HarnessTurnOutcome = AgentHostRunOutcome;

export interface HarnessRunInput<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  /** Accepted Turn lease; the Host keeps admission, queueing and lease ownership. */
  readonly lease: AcceptedTurnLease;
  readonly request: HarnessExecutionRequest;
  /** Capabilities of this run, already bound to `lease`. */
  readonly scope: RunScope<TAgent>;
  /**
   * Aborting asks the run to yield at its next resumable boundary. The reason
   * `'memory-pressure'` yields with that reason; any other yields with `drain`.
   */
  readonly yieldSignal?: AbortSignal;
}

/**
 * Capabilities of one run. Ordering state (history lane, event replay,
 * artifact references) is kept per port object: runs of one Session must pass
 * the same `host.history`, `host.events` and `artifacts` objects to share it.
 */
export interface RunScope<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  readonly agent: AgentExecutionBinding<TAgent>;
  readonly host: HostBinding<TAgent>;
  readonly model: ModelAccess;
  readonly artifacts: ArtifactStore;
  readonly turnDiff: TurnDiffRecorder;
  readonly telemetry?: HarnessTelemetry;
  /** The machine this run works on; building a scope never calls it. */
  readonly compute: ComputeEnvironment;
}

/**
 * Direct model transport: the harness calls the provider itself. It asks once
 * per Turn and per compaction, with the exact `llm` object the preparation
 * returned, and nothing caches the answer beyond that run.
 */
export interface ModelAccess {
  credential(model: ResolvedModelConfig): Promise<ModelCredential>;
}

/**
 * Agent execution facts are resolved lazily inside preflight, so a Turn keeps
 * its existing validation order (lease, request, capabilities, Agent).
 */
export interface AgentExecutionBinding<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly source: AgentExecutionSource<TAgent>;
  /** Prepares a Turn and a manual compaction from the same Agent facts. */
  readonly preparation: LocalTurnPreparationSource<TAgent> &
    ContextCompactionPreparationSource<TAgent>;
  readonly turnRuntimeFacts?: AgentHostDependencies<TAgent>['turnRuntimeFacts'];
}

export type TurnDiffRecorder = LocalTurnFileChangeLifecycle;

type ArtifactWriteInput =
  | Parameters<McpToolResultHistoryExternalizerOptions['writeArtifact']>[0]
  | Parameters<PtcReturnArtifactWriter>[0];

/** Session-owned storage for externalized tool output and checkpoint images. */
export interface ArtifactStore {
  readonly write: (input: ArtifactWriteInput) => ReturnType<PtcReturnArtifactWriter>;
  readonly writeImage: NonNullable<CheckpointImageFileWriterOptions['writeImageArtifact']>;
  /** Directories a compaction summary may point the Agent back to. */
  readonly resolveEarlierFiles: EarlierFilesResolver;
}

export interface HostBinding<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  readonly events: HostEventPorts;
  /** Canonical history; the harness writes it only through its committed-history writer. */
  readonly history: DurableCanonicalHistoryProvider;
  readonly control: HarnessTurnControl;
  readonly session: HostSessionBinding;
  readonly compaction: HostCompactionBinding;
  readonly permissions: PermissionHost;
  readonly input: HostInputPreparation;
  readonly tools: HostToolProvider;
  readonly safety: ContentSafetyGate<TAgent> | GatewaySafetyGate<TAgent>;
  readonly projection: HostTurnProjection<TAgent>;
  readonly accounting?: HostTurnAccounting<TAgent>;
  /** Provider File API upload state; absent keeps inline payloads. */
  readonly fileApi?: ExecutorOptions<TAgent>['fileApi'];
  readonly hooks?: PluginHookSource<TAgent>;
  readonly backgroundTasks?: AgentHostDependencies['backgroundTaskReads'];
  readonly resumedTaskReminders?: AgentHostDependencies['resumedTaskReminders'];
  /**
   * Memory-owned summary text the harness places in history. Absent (Memory V2
   * off) withdraws summaries an earlier Turn left there.
   */
  readonly memorySummary?: MemorySummaryContextLoader;
  /** Coordinator main-conversation state, read once per Turn; absent: no Turn state layer. */
  readonly turnState?: ExecutorOptions<TAgent>['turnStateLayer'];
  /**
   * Product hooks that may append one durable message to a main request after compaction and
   * the generic reminders (the proactive advisor review); absent installs none.
   */
  readonly productRequestHooks?: ExecutorOptions<TAgent>['productRequestHooks'];
  /** Verification-only pause before a Turn's input reaches history. */
  readonly turnFaults?: ExecutorOptions<TAgent>['turnFaults'];
}

/** Required event projectors; history failures settle through the same delivery. */
export type HostEventPorts = RequiredAgentEventDeliveryOptions & {
  readonly historyFailures: AgentHistoryFailureProjector;
};

/** Session-side compaction capabilities owned by the Host. */
export interface HostCompactionBinding {
  /** Lease owner that closes a manual compaction; Turn control never closes it. */
  readonly control: AgentHostCompactionDependencies['control'];
  /** Required projection that settles a committed or failed compaction. */
  readonly lifecycle: AgentHostCompactionDependencies['lifecycle'];
  /** History-mutation fence held for one compaction attempt. */
  readonly barrier?: AgentHostCompactionDependencies['barrier'];
  /** Non-authoritative live progress. */
  readonly observer?: AgentHostCompactionDependencies['observer'];
  /** Child Session checkpoint facts. */
  readonly checkpointState?: SubagentCheckpointStateSource;
  /** Session-specific reminder appended to a checkpoint request. */
  readonly checkpointReminder?: (sessionId: string, timestamp: number) => CheckpointReminder;
  /** Session-specific request-only filter of every post-compaction Provider request. */
  readonly requestMessages?: RequestMessageFilter;
  /** Segment compaction profile; absent: every Session uses the default profile. */
  readonly segments?: AgentHostCompactionDependencies['segments'];
  /** Records the last segment checkpoint wrote at the head of a Session's active history. */
  readonly segmentPrefixLength?: ExecutorOptions<AgentExecutionSnapshot>['segmentPrefixLength'];
  /** Optional host retry observer and offline network recovery for manual and segment compaction. */
  readonly llmRetry?: AgentHostCompactionDependencies['llmRetry'];
}

type CheckpointReminder = ReturnType<CheckpointRequestProjection>[number] | undefined;

export interface HostSessionBinding extends SessionContextReader {
  /** Required for Plan sessions; without it only Default sessions can run. */
  readonly planDocuments?: AgentHostDependencies['planDocuments'];
}

/** Permission decisions, approvals and Session grants; the harness adds its sinks and builtin-tool policy. */
export type PermissionHost = Omit<
  LocalTurnPermissionGateOptions,
  'logger' | 'metricsClient' | 'enforceBuiltinTools'
>;

/** User-input materialization and reminder facts; image encoding is policy. */
export type HostInputPreparation = Omit<
  LocalTurnInputPreparerOptions,
  'persistComputerUseSelection' | 'computerUsePluginId' | 'getImageEncoding' | 'fs'
>;

/** What the Host contributes to one Turn's catalog, resolved once per Turn. */
export interface HostContribution {
  /** Raw tool sources (native tools, MCP, skills) and their catalog rules. */
  readonly tools: LocalTurnRawToolSources;
  readonly promptBlocks?: HostPromptBlocks;
}

export interface HostToolProvider {
  readonly contribute: (input: HostToolSourceRequest) => Promise<HostContribution>;
  /** Host interactive capability adapters (Browser, Computer Use). */
  readonly capabilities?: HostCapabilityResolver;
  readonly createChildBashLifecycle?: ExecutorOptions<AgentExecutionSnapshot>['createChildBashLifecycle'];
  /** Rewrites the native bash definition for each new Turn (Session shell, background, delete). */
  readonly prepareBashTools?: ExecutorOptions<AgentExecutionSnapshot>['prepareBashTools'];
  /** Projects run_code child results; the projection rules are Host product facts. */
  readonly createPtcResultProjection?: ExecutorOptions<AgentExecutionSnapshot>['createPtcResultProjection'];
  /**
   * Memory pipeline tools, appended after the catalog is built; they reach only a trusted
   * built-in Agent whose coordination declares `memoryPipeline`.
   */
  readonly coordinatorMemoryTools?: (
    input: Pick<LocalTurnToolCatalogBuildInput, 'sessionId' | 'turnId' | 'agentName'>,
  ) => LocalTurnToolCatalog['tools'];
}

export type HostToolSourceRequest = Pick<
  LocalTurnToolCatalogBuildInput,
  | 'sessionId'
  | 'turnId'
  | 'agentName'
  | 'resourceAgentName'
  | 'builtinCapabilities'
  | 'computerUseActive'
  | 'workspaceDir'
  | 'desktopCapabilities'
> &
  Pick<
    LocalTurnAgentProfileFacts,
    | 'excludeAgentResources'
    | 'skipAgentResolution'
    | 'expectedAgentInstanceId'
    | 'agentMemoryEnabled'
    | 'agentMemoryReadNames'
  > & {
    /** Coordinator capabilities of the executing profile; set only for a trusted built-in Agent. */
    readonly coordination?: LocalTurnAgentProfileFacts['coordination'];
  };

/**
 * Host review ports. Input, output and thinking keep their review point on `reviewContent`;
 * the harness runs the tool stages through `check` when the policy enables them.
 */
export type ContentSafetyGate<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> =
  Required<Pick<LocalAgentTurnRunnerOptions, 'reviewContent'>> &
    Pick<
      LocalAgentTurnRunnerOptions,
      'onSlowReview' | 'reviewOfflineWait' | 'gatewayReviewEnabled'
    > &
    Pick<ExecutorOptions<TAgent>, 'onInputReviewResolved'> & {
      readonly check: SafetyCheck;
    };

/**
 * 网关模式 Host 的审核端口：不给 `reviewContent`（本地整轮送审），runner 走 `agent-host/runner/gateway/`
 * 统一按单次模型调用处理打回结果。桌面端由模型网关返回 `content_error`；请求不经模型网关审核的 Host
 * （云端）可提供 `reviewOutput`，由 agent-core 在主对话回复收尾时审核并产出同一打回结果；工具阶段仍走 `check`。
 */
type GatewaySafetyGate<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> = Pick<
  ExecutorOptions<TAgent>,
  'onInputReviewResolved'
> &
  Pick<LocalAgentTurnRunnerOptions, 'reviewOutput'> & {
    readonly check: SafetyCheck;
    readonly reviewContent?: undefined;
    readonly onSlowReview?: undefined;
    readonly reviewOfflineWait?: undefined;
    readonly gatewayReviewEnabled?: undefined;
  };

export type HostTurnProjection<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> =
  Pick<
    ExecutorOptions<TAgent>,
    | 'attemptRecall'
    | 'onSteeringConsumed'
    | 'reconcileSteering'
    | 'reportFailure'
    | 'projectRuntimeEvent'
  > &
    Pick<LocalAgentTurnRunnerOptions, 'contextUsage'>;

export type HostTurnAccounting<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> =
  Pick<
    ExecutorOptions<TAgent>,
    'outputTokenCap' | 'resolveLlmRetry' | 'resolveTurnRequestControl' | 'resolveTurnUsageRecorder'
  >;

export interface PluginHookSource<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  /** Plugin / App / MCP snapshot generation and the per-Turn capability lease. */
  readonly capabilities?: AgentHostTurnCapabilityLifecycle;
  /** Host-owned non-secret metadata for compatible Hook stdin. */
  readonly resolveRuntimeContext?: AgentHostDependencies['resolvePluginHookRuntimeContext'];
  readonly prepareSessionOwnership?: ExecutorOptions<TAgent>['preparePluginHookSessionOwnership'];
  readonly activateSessionOwnership?: ExecutorOptions<TAgent>['activatePluginHookSessionOwnership'];
  /**
   * Synchronous Host validation of a run, called after the capability
   * preparation waits and immediately before the Turn capability capture; a
   * throw fails the run without a capture. Compaction never calls it.
   */
  readonly beforeCapabilityCapture?: () => void;
}

export interface HarnessTelemetry {
  readonly usage?: AgentHostUsageProjection;
  readonly assemblyObserver?: AgentHostAssemblyObserver;
  /** Best-effort latency checkpoints of an accepted Turn. */
  readonly turnTiming?: AgentHostDependencies['turnTiming'];
}

/**
 * Turn control bound to one accepted lease. Methods returning a Promise may be
 * backed by a synchronous Host: wrapping a completed result in a resolved
 * Promise keeps the Host critical section atomic.
 */
export interface HarnessTurnControl {
  readonly setBackgroundTaskWaiting?: (waiting: boolean) => void;
  /** Publishes the fixed tool-catalog fact before the runner starts. */
  readonly setComputerUseAvailable?: (available: boolean) => void;
  /** Snapshot before draining; aborts when new ordinary steering is admitted. */
  readonly steeringSignal?: () => AbortSignal | undefined;
  /** Read synchronously on a steering wake, before claiming any pending messages. */
  readonly peekLatestSteering?: () => AgentHostSteeringMessage | undefined;
  /** Drains ordinary steering accepted before the close fence. */
  readonly drainSteering: () => Promise<readonly AgentHostSteeringMessage[]>;
  /** Releases a claim only after the required consumption projection succeeded. */
  readonly ackSteering: (messages: readonly AgentHostSteeringMessage[]) => Promise<void>;
  /** Restores a failed claim ahead of newer FIFO input. */
  readonly restoreSteering: (messages: readonly AgentHostSteeringMessage[]) => Promise<void>;
  readonly tryBeginClose: (options?: AgentHostCloseOptions) => Promise<AgentHostCloseResult>;
  /** Reverts a won close; `false` means the Turn must still end. */
  readonly cancelClose: () => Promise<boolean>;
  readonly sealAbnormalTerminal: () => Promise<void>;
  readonly toolResultTail: ToolResultTailControl;
  /**
   * The Turn's ownership was taken away by force after it did not stop in time (context
   * reset spec 3.1, 3.2); the run fence then drops everything it writes later. The probe
   * is lease-independent, so a Host may answer it straight from its Turn owner.
   */
  readonly isForceReleased?: (sessionId: string, turnId: string) => boolean;
}

/** Steering admitted while one tool call runs, appended to that tool result. */
export interface ToolResultTailControl {
  readonly open: () => Promise<boolean>;
  /** Atomically closes the tail and claims every message admitted before that fence. */
  readonly closeAndClaim: (toolCallId: string) => Promise<readonly AgentHostSteeringMessage[]>;
  readonly ack: (toolCallId: string) => Promise<void>;
}

export interface HarnessCompactionInput<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> extends AgentCompactionInput {
  readonly scope: HarnessCompactionScope<TAgent>;
}

/** Manual compaction closes through `host.compaction.control`, not Turn control. */
export type HarnessCompactionScope<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> =
  Omit<RunScope<TAgent>, 'host'> & { readonly host: Omit<HostBinding<TAgent>, 'control'> };

export interface HarnessHistory {
  /**
   * Read-only and lease-free. Whether a Turn is running stays a Host fact; a
   * continuation run validates the history again after admission.
   */
  inspectContinuation(input: HistoryReadInput): Promise<ContinuationInspection>;
  /**
   * Plans, projects, stages and publishes an inclusive rewind from one external
   * user message. A staged-but-unpublished operation with the same id resumes.
   */
  rewind(input: HarnessRewindInput): Promise<HistoryMutationOutcome>;
  /** Copies the selected settled prefix into a new target history. */
  fork(input: HarnessForkInput): Promise<HistoryForkOutcome>;
  /** Read-only preflight with the exact prefix rule of `fork()`; stages nothing. */
  inspectForkBoundary(input: HarnessForkBoundaryInput): Promise<HarnessForkBoundaryInspection>;
}

export interface HistoryReadInput {
  readonly sessionId: string;
  readonly history: ContinuationHistoryReader;
  /**
   * 上一个 Turn 以运行失败结束时的持久 id。历史尾部由这个 Turn 写下时，它留下的等用户标记不再拦住续跑；
   * 没有 Turn 终态事实的 Host 不传。
   */
  readonly failedTurnId?: string;
}

export interface ContinuationHistoryReader {
  /** Active history read that never initializes, repairs or rewrites stored artifacts. */
  inspect(sessionId: string): Promise<{
    readonly revision: string;
    readonly messages: readonly unknown[];
    /** 每条消息的持久 `turn_id`，用来判断历史尾部是否由失败的 Turn 写下。 */
    readonly turnIdVector?: readonly string[];
  }>;
}

export interface ContinuationInspection {
  readonly state: 'available' | 'waiting-for-user' | 'unavailable';
  /** Revision of the history the state was derived from. */
  readonly historyRevision: string;
  /** 尾部 tool result 的等用户标记，供 Host 记录诊断日志；尾部不是 tool result 时缺省。 */
  readonly tailWait?: ContinuationTailWait;
  /** 尾部消息的持久 `turn_id`；reader 提供 `turnIdVector` 时才有。 */
  readonly tailTurnId?: string;
}

/** Envelope identity of one Canonical History record without its message payload. */
export interface HistoryRecordIdentity {
  readonly message_id: string;
  readonly turn_id: string;
}

/** One Canonical History record; Host envelopes may carry more fields, which pass through. */
export interface HistoryRecord extends HistoryRecordIdentity {
  readonly message: HistoryRecordMessage;
}

export interface HistoryRecordMessage extends Readonly<Record<string, unknown>> {
  readonly role: string;
}

/** Immutable compaction archive. Hosts without archives return none. */
export interface HistorySnapshot {
  readonly generation: number;
  readonly records: readonly HistoryRecord[];
}

/** Archive indexed by envelope identities; full records load on demand for a single target. */
export interface IndexedHistorySnapshot {
  readonly generation: number;
  readonly records: readonly HistoryRecordIdentity[];
  readRecords(): Promise<readonly HistoryRecord[]>;
}

export interface HistoryMutationSource {
  readonly activeGeneration: number;
  readonly active: readonly HistoryRecord[];
  readonly snapshots: readonly HistorySnapshot[];
  readonly revision: string;
}

export interface IndexedHistoryMutationSource {
  readonly activeGeneration: number;
  readonly active: readonly HistoryRecord[];
  readonly snapshots: readonly IndexedHistorySnapshot[];
  readonly revision: string;
  /** Opaque single-use handoff token scoped to this read's verified lineage. */
  readonly lineageToken?: object;
}

export interface HistoryMutationReader {
  read(sessionId: string): Promise<HistoryMutationSource>;
  /** Optional streaming scan that keeps at most one archive in memory at a time. */
  readIndexed?(sessionId: string): Promise<IndexedHistoryMutationSource>;
  /**
   * Called only when a user boundary is missing from the first read. The Host
   * decides whether a running Turn may still persist it; `undefined` keeps the
   * first read.
   */
  waitForUserMessage?(input: {
    readonly sessionId: string;
    readonly userMessageId: string;
  }): Promise<HistoryMutationSource | undefined>;
  waitForUserMessageIndexed?(input: {
    readonly sessionId: string;
    readonly userMessageId: string;
  }): Promise<IndexedHistoryMutationSource | undefined>;
}

/** Host-owned Canonical History store; the harness never holds per-session state. */
export interface HistoryMutationPort extends HistoryMutationReader {
  stageRewind(request: HistoryRewindStageRequest): Promise<StagedHistoryRewind>;
  stageIndexedRewind?(request: IndexedHistoryRewindStageRequest): Promise<StagedHistoryMutation>;
  /** Returns the staged, unpublished rewind of this operation, if any. */
  resumeRewind?(input: {
    readonly sessionId: string;
    readonly operationId: string;
  }): Promise<StagedHistoryRewind | undefined>;
  stageFork(request: HistoryForkStageRequest): Promise<StagedHistoryMutation>;
  stageIndexedFork?(request: IndexedHistoryForkStageRequest): Promise<StagedHistoryMutation>;
}

export interface HistoryRewindStageRequest {
  readonly sessionId: string;
  readonly operationId: string;
  /** Revision the plan was derived from; the store rejects a changed head. */
  readonly expectedRevision: string;
  readonly sourceGeneration: number;
  readonly generation: number;
  readonly active: readonly HistoryRecord[];
  readonly snapshots: readonly HistorySnapshot[];
  /** Opaque to the store; persisted with the stage and handed back on resume. */
  readonly operationData: unknown;
}

export interface IndexedHistoryRewindStageRequest {
  readonly sessionId: string;
  readonly operationId: string;
  readonly expectedRevision: string;
  readonly sourceGeneration: number;
  readonly generation: number;
  readonly active: readonly HistoryRecord[];
  readonly snapshots: readonly Pick<HistorySnapshot, 'generation'>[];
  readonly operationData: unknown;
  readonly lineageToken?: object;
}

export interface HistoryForkStageRequest {
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly operationId: string;
  readonly generation: number;
  readonly active: readonly HistoryRecord[];
  readonly snapshots: readonly HistorySnapshot[];
}

export interface IndexedHistoryForkStageRequest {
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly operationId: string;
  readonly generation: number;
  readonly active: readonly HistoryRecord[];
  readonly snapshots: readonly Pick<HistorySnapshot, 'generation'>[];
  readonly lineageToken?: object;
}

export interface HistoryPublication {
  /** Active history revision after publish, in the Host revision scheme. */
  readonly revision: string;
}

export interface StagedHistoryMutation {
  publish(): Promise<HistoryPublication>;
}

export interface StagedHistoryRewind {
  readonly sourceGeneration?: number;
  readonly generation: number;
  readonly active: readonly HistoryRecord[];
  readonly snapshots: readonly HistorySnapshot[];
  readonly sourceRevision: string;
  readonly operationData?: unknown;
  /** A resumed stage publishes over a head that an earlier attempt may have moved. */
  publish(options?: { readonly allowRevisionChange?: true }): Promise<HistoryPublication>;
}

/** A Display row committed before its Turn reached Canonical History. */
export interface HistoryDisplayOnlyBoundary {
  readonly turnId: string;
  readonly subsequentUserMessageIds: readonly string[];
  readonly affectedTurnIds: readonly string[];
}

export interface HarnessRewindInput {
  readonly sessionId: string;
  readonly operationId: string;
  readonly fromUserMessageIdInclusive: string;
  /** Part of the operation identity; projections read it from the plan. */
  readonly rewindTurnDiff?: boolean;
  readonly displayOnlyBoundary?: HistoryDisplayOnlyBoundary;
  /** Rejects the rewind when the read revision differs. */
  readonly expectedRevision?: string;
  readonly history: HistoryMutationPort;
  readonly projections?: readonly HistoryProjection[];
}

export interface HarnessForkBoundaryInput {
  readonly sourceSessionId: string;
  /** Inclusive complete-prefix boundary; the latest generation holding it wins. */
  readonly throughMessageId?: string;
  /** Inclusive Assistant boundary plus the contiguous results of its own tool calls. */
  readonly throughAssistantMessageId?: string;
  /** Exclusive user boundary; may wait for a running Turn to persist it. */
  readonly beforeUserMessageId?: string;
  readonly history: HistoryMutationReader;
}

export interface HarnessForkInput extends Omit<HarnessForkBoundaryInput, 'history'> {
  readonly targetSessionId: string;
  readonly operationId: string;
  readonly continuation?: {
    readonly previousWorkspaceDir: string;
    readonly currentWorkspaceDir: string;
    readonly currentBranch: string;
  };
  /** A durable hidden message separating inherited context from the new conversation. */
  readonly hiddenContextBoundary?: { readonly kind: string; readonly content: string };
  readonly history: HistoryMutationPort;
  readonly projections?: readonly HistoryProjection[];
}

export interface HarnessForkBoundaryInspection {
  /** True once the boundary resolves; the Fork prefix drops unpaired tool calls. */
  readonly settled: boolean;
}

export interface HistoryMutationOutcome {
  readonly generation: number;
  readonly historyRevision: string;
  readonly deletedMessageIds: readonly string[];
  readonly affectedTurnIds: readonly string[];
  readonly partiallyRetainedTurnIds: readonly string[];
  readonly projections: readonly HistoryProjectionResult[];
}

export interface HistoryForkOutcome {
  readonly generation: number;
  readonly historyRevision: string;
  /** Turns present in the target history, archives first. */
  readonly retainedTurnIds: readonly string[];
  readonly projections: readonly HistoryProjectionResult[];
}

/**
 * Derived state that follows a history mutation. Runs after planning and before
 * stage/publish, must be idempotent per operationId, and a throw never blocks
 * the mutation: it is reported in the outcome.
 */
export interface HistoryProjection {
  readonly name: string;
  rewind?(plan: HistoryRewindPlan): Promise<HistoryProjectionReport>;
  fork?(plan: HistoryForkPlan): Promise<HistoryProjectionReport>;
}

export interface HistoryRewindPlan {
  readonly sessionId: string;
  readonly operationId: string;
  readonly rewindTurnDiff: boolean;
  readonly generation: number;
  readonly deletedMessageIds: readonly string[];
  readonly affectedTurnIds: readonly string[];
  readonly fullyDeletedTurnIds: readonly string[];
  readonly partiallyRetainedTurnIds: readonly string[];
}

export interface HistoryForkPlan {
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly operationId: string;
  readonly generation: number;
  readonly retainedTurnIds: readonly string[];
}

export type HistoryProjectionReport =
  | { readonly status: 'applied' }
  | { readonly status: 'skipped'; readonly reason: string };

export type HistoryProjectionResult = { readonly name: string } & (
  | HistoryProjectionReport
  | { readonly status: 'failed'; readonly error: unknown }
);
