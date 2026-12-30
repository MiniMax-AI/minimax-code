import { dirname } from 'node:path';
import { createSavePtcScriptTool } from '@mavis/agent-tools/desktop';
import { mutableTitleContext } from './agent-host/preparation/text-completion.js';
import { createHostCompactionModelWiring } from './agent-host/preparation/compaction-model/host-compaction-model-wiring.js';
import { resolveSegmentContextBudget } from '@mavis/shared/segment-context-budget';
import {
  overridesGenericReminders,
  readTrustedAgentProfileCoordination,
  type AgentCoordinationConfig,
} from '@mavis/shared/agent-coordination';
import { createProductionRunawayGuardExtension } from './runaway-guard/extension.js';
import { streamSimple, type Api, type Model } from '@earendil-works/pi-ai';
import type { AgentExtension } from '@mavis/agent-runtime';
import { sessionReportExtension, webSearchContentBudgetExtension } from '@mavis/agent-extension';
import { withLLMRetry, type PiBeforeLlmCallHook } from '@mavis/agent-core/pi-turn-runner';
import type { IAgentConfig } from '@mavis/protocol';
import { adaptCanonicalHistory } from './lifecycle/canonical-history.adapter.js';
import { createHostPtcWiring } from './lifecycle/ptc-session-store-composition.js';
import type { HostPtcOptions } from './lifecycle/ptc-session-store-composition.js';
import {
  parseRequestMediaConfig,
  type RequestImageSettings,
  type RequestMediaSettings,
  type ResolvedAgentCapabilities,
  type RunawayGuardOverride,
} from '@mavis/config';
import type { AppDb } from '../../infra/db/client.js';
import type { ManagedSkillReceiptStore } from '@mavis/shared/local-runtime-managed-skills';
import type { ContentSafetyService } from '../content-safety/index.js';
import { withGenUiPublishIntentHost } from '../gen-ui/index.js';
import {
  SIDECHAT_PROMOTED_CUSTOM_TYPE,
  createSideChatModeMessage,
  createSideChatPromotedMessage,
  hasUnclosedSideChatModeInWindow,
  isPeekSession,
  isSideChatControlMessage,
  ArchiveTitleModelAdapter,
  type RootArchiveTitleModel,
  type SessionRecord,
  type SessionSystemOwner,
  readApolloWrittenCompactionModel,
  resolveSessionHistoryPaths,
} from '../session-system/index.js';
import {
  createDesktopSafetyCheck,
  createLocalHarness,
  createLocalMachineCompute,
  createLocalRunScopes,
  withForceReleaseProbe,
  createNativeLocalAgentPreparation,
  createNativePtcResultProjection,
  type LocalAgentHostComposition,
  type LocalAgentPreparationService,
  type NativeAgentPreparationOptions,
  type NativeLocalAgentPreparationOptions,
} from './agent-host/index.js';
import {
  type AgentEventBestEffortObserver,
  type AgentExecutionSource,
  type AgentHostAssemblyObserver,
  type AgentHostTurnCapabilityLifecycle,
  type AgentHostTurnCapabilityView,
  type LocalAgentTurnRunnerOptions,
  type LocalRuntimeTurnExecutorOptions,
  type LocalRuntimeTurnToolContext,
  type LocalToolResultHistoryFinalizer,
  type LocalTurnAskUserPolicySource,
  type LocalTurnOutputTokenCapResolver,
  type LocalTurnToolPolicyGuard,
  type LocalTurnRawToolSources,
  type TurnRequestControlResolver,
  type TurnUsageRecorderResolver,
  type LocalTurnPermissionGateOptions,
  type AgentExecutionSnapshot,
  type AgentHostDependencies,
  type RequiredAgentEventProjector,
  type RequiredAgentRuntimeProjector,
  type HarnessActiveRuns,
  type HarnessCompactionScope,
  type HarnessDependencies,
  type HarnessObservability,
  type HarnessProductPolicy,
  type HostBinding,
  type HostCompactionBinding,
  type HostEventPorts,
  type HostInputPreparation,
  type HostToolSourceRequest,
  type PluginHookSource,
  type ProductRequestHooks,
  type MessagesFileApiPatcherLogger,
  type MemorySummaryContextLoader,
  combineAgentEventObservers,
  createAssetsUploadSyncRecorder,
  projectTurnRequestContext,
  readSessionAgentExecutionSnapshot,
  scopeSegmentCompaction,
  UNBOUNDED_HARNESS_LIMITS,
} from '@mavis/harness';
import {
  ContextUsageAnchorState,
  createMainRequestProjection,
  type EarlierFilesResolver,
  type MainRequestProjection,
  type ToolResultCompactionConfig,
  type SubagentCheckpointStateSource,
} from '@mavis/harness/compaction';
import type { TurnSystemHostCapabilities } from './contracts.js';
import { createHostCapabilityRegistry } from './product-tools/host-capability-adapters.js';
import { desktopPromptBlocks } from './product-tools/desktop-catalog-rules.js';
import { prepareDesktopBashTools } from './product-tools/desktop-bash-tools.js';
import { createFileApiRuntime } from './persistence/file-api-upload.repository.js';
import { createSegmentCompactionCoordinator } from './compaction/segment/composition.js';
import type {
  CoordinatorConfigRepairPort,
  SegmentContextConfig,
  SegmentMediaDescriptionStore,
} from './compaction/segment/ports.js';
import { ToolOutputArtifactRepository } from './persistence/tool-output-artifact.repository.js';
import { productionRuntimeErrorPolicy } from './runtime-error-retry-policy.js';
import { packagedPtcWorkerUrl } from './runtime/ptc-worker-url.js';
import {
  productionEmergencyFilesGrant,
  productionEmergencyPorts,
  segmentProfileSessions,
} from './runtime/emergency/production.js';
import { productionContextResetPort } from './runtime/emergency/context-reset.js';
import {
  agentHomeGrantSource,
  assignmentSpaceGrantSource,
  compactionSnapshotGrantSource,
  createSessionReadableGrantResolver,
  runtimeWorkspaceGrantSource,
  sessionAttachmentGrantSource,
  toolOutputGrantSource,
} from './runtime/session-readable-grants.js';
import { pluginReadGrantSources } from './runtime/plugin-grant-sources.js';
import { createToolResultCompactionConfigGetter } from './runtime/tool-result-compaction-config.js';
import type { ComputerUseCaptureResolver } from './computer-use-capture/contracts.js';
import { createComputerUseCaptureStarter } from './computer-use-capture/session.js';

export { createMemoryContextCompactor } from './runtime/memory-context-compactor.js';
export { createGlobalMemoryModelCompletion } from '../memory-system/index.js';
export {
  createSessionLLMRetryEventObserver,
  createContentReviewSlowEventObserver,
} from './lifecycle/production-event-observers.js';

/** Per-turn facts a product uses to resolve its raw tool sources. */
interface LocalTurnToolSourcesInput {
  readonly session: SessionRecord;
  readonly turnId: string;
  readonly resourceAgentName: string;
  readonly builtinCapabilities?: ResolvedAgentCapabilities;
  readonly toolsDisabled: boolean;
  readonly computerUseActive: boolean;
  readonly excludeAgentResources?: boolean;
  readonly skipAgentResolution?: boolean;
  readonly expectedAgentInstanceId?: string;
  readonly agentMemoryEnabled?: boolean;
  readonly agentMemoryReadNames?: readonly string[];
  readonly allowedSkillNames?: readonly string[];
  readonly allowedExtensionSkillNames?: readonly string[];
  readonly miniappAvailable?: boolean;
  readonly pptPreviewAvailable?: boolean;
  readonly pluginRecommendationAvailable?: boolean;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  /** Trusted built-in coordinator capabilities; absent for every ordinary Agent. */
  readonly coordination?: AgentCoordinationConfig;
  readonly permissionDecisions?: LocalTurnPermissionGateOptions['decisions'];
}

export interface ProductionAgentProductCapabilities<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly agents: AgentExecutionSource<TAgent>;
  /** Rewrites a coordinator's corrupt built-in configuration (emergency rebuild spec 8). */
  readonly coordinatorConfigRepair?: CoordinatorConfigRepairPort;
  readonly capabilities?: { resolve(agentName: string): Promise<ResolvedAgentCapabilities> };
  readonly preparation: NativeAgentPreparationOptions;
  readonly turnRuntimeFacts: import('@mavis/harness').TurnRuntimeFactSource;
  readonly checkpointState: SubagentCheckpointStateSource;
  readonly toolSources: {
    resolve(input: LocalTurnToolSourcesInput): Promise<LocalTurnRawToolSources>;
  };
  readonly inputPreparation: HostInputPreparation;
  readonly terminalMemory: {
    record(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly agentName: string;
      readonly status: 'finished' | 'error' | 'aborted' | 'interrupted';
      readonly errorMessage?: string;
    }): Promise<unknown>;
  };
  readonly permission: LocalTurnPermissionGateOptions;
  /**
   * Asset files (attachments, generated media) the given Sessions registered.
   * They become part of the Session read grant; see `session-readable-grants.ts`.
   */
  readonly sessionAssets?: {
    listSessionReadablePaths(sessionIds: readonly string[]): Promise<readonly string[]>;
  };
  /** An Agent's homes in its private data directory, read-granted to its Sessions. */
  readonly agentHomeDirectories?: (agentName: string) => readonly string[];
  /** Runner sinks plus the live context-usage projection. */
  readonly runner: Omit<HarnessObservability, 'beginComputerUseCapture'> &
    Pick<LocalAgentTurnRunnerOptions, 'contextUsage'>;
  readonly executor: Pick<
    LocalRuntimeTurnExecutorOptions<TAgent, LocalRuntimeTurnToolContext>,
    | 'fileChanges'
    | 'reportFailure'
    | 'projectRuntimeEvent'
    | 'createChildBashLifecycle'
    | 'createTurnToolSafetyGuard'
    | 'ptcSurface'
    | 'onReplyCommitted'
    | 'productRequestHooks'
  >;
  readonly fileApi?: {
    readonly fetchImpl?: typeof fetch;
    readonly logger?: MessagesFileApiPatcherLogger;
  };
  /** Optional product-domain observer fed only immutable v2 Turn facts. */
  readonly eventObserver?: AgentEventBestEffortObserver;
  /** Required post-settlement product participant; failures remain visible to TurnSystem. */
  readonly turnSettlement?: RequiredAgentTurnSettlement;
  readonly normalExtensions?: readonly AgentExtension[];
  /** Request barrier and step stop for Turns the product accounts in logical requests. */
  readonly turnRequestControl?: TurnRequestControlResolver;
  /** Counting-only usage observation for Turns whose requests the product charges. */
  readonly turnUsageRecorder?: TurnUsageRecorderResolver;
}

interface RequiredAgentTurnSettlement {
  settle(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly status: 'completed' | 'failed' | 'aborted';
  }): Promise<void>;
  /** Called once TurnSystem has exhausted its settle retries for this Turn. */
  abandon?(input: { readonly sessionId: string; readonly turnId: string }): Promise<void>;
}

export type ProductionAgentPreparation = Pick<
  LocalAgentPreparationService,
  | 'prepare'
  | 'prepareCompaction'
  | 'credential'
  | 'buildAgentConfig'
  | 'previewSystemPrompt'
  | 'resolveModel'
  | 'modelAccessBindingState'
  | 'bindSessionModelRepair'
  | 'bindTaskSessionBindings'
  | 'bindCoordinatorScope'
  | 'bindPromptOverride'
  | 'bindAdditionalWorkspaceRoots'
  | 'bindAgentShellResolver'
  | 'bindCoordinatorMemoryProvider'
  | 'ptcStoreRequested'
>;

export interface ProductionSessionTitleProductCapabilities<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly agents: AgentExecutionSource<TAgent>;
  readonly preparation: ProductionAgentPreparation;
}

export interface CreateLocalAgentHostOptions<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> extends HostPtcOptions {
  readonly product: ProductionAgentProductCapabilities<TAgent>;
  readonly db: AppDb;
  readonly preparation: ProductionAgentPreparation;
  /** Plugin Hook config of the one desktop harness; omitted, Hooks run without Host wiring. */
  readonly pluginHooks?: HarnessDependencies['pluginHooks'];
  readonly sessions: SessionSystemOwner;
  /**
   * 本轮输入、输出与思考的本地送审端口，也接到工具阶段的 `check`（桌面策略不开工具阶段）。
   * 某一轮是否改由模型网关审核看 `gatewayReviewEnabled`。
   */
  readonly safety: Pick<ContentSafetyService, 'review'>;
  /**
   * 服务端审核开关，每轮开始时读一次：返回 `true` 时本轮交给模型网关审核；不给、返回 `false`
   * 或抛错时在本地送审。桌面端的取值规则见 content-safety 的 `transport/review-mode.ts`。
   */
  readonly gatewayReviewEnabled?: LocalAgentTurnRunnerOptions['gatewayReviewEnabled'];
  /** 送审超过 15 秒时通知一次（发布成 `content.review.slow`）；离线时的送审等待由网络视图提供。 */
  readonly onSlowReview?: LocalAgentTurnRunnerOptions['onSlowReview'];
  readonly reviewOfflineWait?: LocalAgentTurnRunnerOptions['reviewOfflineWait'];
  /** The Runtime's one managed-Skill receipt store, shared with the rewind clear. */
  readonly skillReceipts: ManagedSkillReceiptStore;
  readonly coordinatorExtension?: TurnSystemHostCapabilities['coordinatorExtension'];
  readonly turnControl: TurnSystemHostCapabilities['turnControl'];
  readonly turnFacts: RequiredAgentEventProjector;
  readonly pluginHookSessionOwnership: TurnSystemHostCapabilities['pluginHookSessionOwnership'];
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  /** Config + Goal facts for the Turn-start AskUser policy reminder. */
  readonly askUserPolicy?: LocalTurnAskUserPolicySource;
  /** Binds the Goal verifier child's opt-in attempt cap to its provider requests. */
  readonly outputTokenCap?: LocalTurnOutputTokenCapResolver;
  readonly normalExtensions?: readonly AgentExtension[];
  /** Memory-owned summary text; the Turn system places it in history. Omitted when Memory V2 is off. */
  readonly memorySummaryContext?: MemorySummaryContextLoader;
  readonly eventObserver?: AgentEventBestEffortObserver;
  readonly contextUsageProjection?: RequiredAgentRuntimeProjector;
  readonly assemblyObserver?: AgentHostAssemblyObserver;
  readonly promptSuggestion?: AgentHostDependencies['promptSuggestion'];
  /** Best-effort latency checkpoints of each accepted Turn (the coordinator's TTFT segments). */
  readonly turnTiming?: AgentHostDependencies['turnTiming'];
  readonly onSteeringConsumed: NonNullable<
    LocalRuntimeTurnExecutorOptions<TAgent, LocalRuntimeTurnToolContext>['onSteeringConsumed']
  >;
  readonly reconcileSteering?: LocalRuntimeTurnExecutorOptions<
    TAgent,
    LocalRuntimeTurnToolContext
  >['reconcileSteering'];
  readonly onInputReviewResolved: NonNullable<
    LocalRuntimeTurnExecutorOptions<TAgent, LocalRuntimeTurnToolContext>['onInputReviewResolved']
  >;
  readonly resolveLlmRetry?: LocalRuntimeTurnExecutorOptions<
    TAgent,
    LocalRuntimeTurnToolContext
  >['resolveLlmRetry'];
  readonly compactionLlmRetry?: HostCompactionBinding['llmRetry'];
  readonly nowMs?: () => number;
  readonly turnCapabilities?: AgentHostTurnCapabilityLifecycle;
  readonly cliProductPolicy?: boolean;
  readonly tuiProductPolicy?: boolean;
  readonly getRunawayGuardConfig?: () => RunawayGuardOverride | undefined;
  readonly getToolResultCompactionConfig?: () => ToolResultCompactionConfig | undefined;
  /** Remote switch `agent_config.bunny_context`; each switch absent or not a boolean means on. */
  readonly getSegmentContextConfig?: () => SegmentContextConfig | undefined;
  /** Where segment compaction stores the media descriptions it commits; absent stores none. */
  readonly segmentMediaDescriptions?: SegmentMediaDescriptionStore;
  readonly resolveComputerUseCapture?: ComputerUseCaptureResolver;
  /** Mini App Agent gateway; decides whether a Mini App session's ask is denied or waits. */
  readonly miniAppApprovals?: LocalTurnPermissionGateOptions['miniAppApprovals'];
  /** Verification-only pause before a Turn's first history write. */
  readonly turnFaults?: LocalRuntimeTurnExecutorOptions<
    TAgent,
    LocalRuntimeTurnToolContext
  >['turnFaults'];
}

/** Creates the one process-local AgentConfig/model preparation shared by title and AgentHost. */
export function createProductionAgentPreparation(
  options: NativeLocalAgentPreparationOptions,
): ProductionAgentPreparation {
  return createNativeLocalAgentPreparation(options);
}

/** Memory V2 model call kinds (§5.4). */
export type { MemoryModelKind } from '../memory-system/index.js';

/** Reuses the native Agent/model preparation and product safety checker for archived Root titles. */
export function createProductionRootArchiveTitleModel<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
>(
  product: ProductionSessionTitleProductCapabilities<TAgent> & {
    readonly safety: Pick<ContentSafetyService, 'review'>;
  },
  nowMs?: () => number,
): RootArchiveTitleModel {
  const { preparation } = product;
  return new ArchiveTitleModelAdapter<IAgentConfig, Model<Api>>({
    buildAgentConfig: async (session) => {
      const agent = await readSessionAgentExecutionSnapshot(product.agents, session);
      if (!agent) throw new Error(`Archive title Agent not found: ${session.agentName}`);
      return preparation.buildAgentConfig({
        session,
        agent,
        isSessionFirstTurn: false,
        useOfficialTitleModel: true,
      });
    },
    resolveModel: async (input) => {
      const resolved = await preparation.resolveModel(input);
      const resolvedStream = resolved.callLifecycle
        ? withLLMRetry(resolved.streamFn ?? streamSimple, {
            sessionId: input.sessionId,
            turnId: input.turnId,
            scope: 'archive-title',
            lifecycle: resolved.callLifecycle,
          })
        : resolved.streamFn;
      return {
        model: resolved.model,
        ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
        ...(resolved.headers ? { headers: resolved.headers } : {}),
        ...(resolved.fetch ? { fetch: resolved.fetch } : {}),
        ...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
        ...(resolvedStream
          ? {
              stream: (model, context, options) =>
                resolvedStream(model, mutableTitleContext(context), options),
            }
          : {}),
        // 和本轮正文同一判断：BYOK 模型生成的归档标题不送 MiniMax 审核。
        contentReviewRequired: resolved.managedProvider === true,
      };
    },
    review: product.safety.review,
    stream: (model, context, options) => streamSimple(model, mutableTitleContext(context), options),
    ...(nowMs ? { nowMs } : {}),
  });
}

/**
 * Desktop Peek adds mutation approval; BTW shares the ordinary runtime permission policy.
 * A Mini App Agent session's ask waits only while its run has a listener to answer it.
 */
function createHostPermissionPolicy<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  toolOutputArtifacts: ToolOutputArtifactRepository,
) {
  const pluginGrants = pluginReadGrantSources(options.turnCapabilities, {
    // Read on use: a host without the repositories still composes.
    getSessionAgentDefinition: (sessionId) =>
      options.sessions.repositories.sessions.getSessionAgentDefinition(sessionId),
  });
  return {
    ...options.product.permission,
    sideSessions: {
      isSideSession: async (sessionId: string) => {
        const session = await options.sessions.sessions.execution.getExecutionSnapshot(sessionId);
        return session ? session.purpose !== 'peek_btw_session' && isPeekSession(session) : false;
      },
    },
    // Paths the runtime hands the Agent inside its private data directory are
    // granted by the runtime, never derived by the permission engine. Every
    // such feature registers one source here (see session-readable-grants.ts).
    resolveSessionOwnedReadablePaths: createSessionReadableGrantResolver({
      loadSession: (sessionId) =>
        options.sessions.sessions.execution.getExecutionSnapshot(sessionId),
      sources: [
        toolOutputGrantSource(toolOutputArtifacts),
        compactionSnapshotGrantSource({
          inspectSnapshotsDirectory: (sessionId) =>
            options.sessions.artifacts.inspectSnapshotsDirectory(sessionId),
        }),
        runtimeWorkspaceGrantSource({
          dataDir: () => options.product.preparation.configBuilder.config().dataDir,
        }),
        assignmentSpaceGrantSource({
          spaceDirectory: async (sessionId) => {
            // Only a coordinator's task Session works in a space: zero reads for every other one.
            if (!options.sessions.coordinatorOwnership.isAssignedTask(sessionId)) return undefined;
            const session = await options.sessions.sessions.repository.get(sessionId);
            if (!session || session.archived) return undefined;
            const library = options.sessions.artifactCatalog.library;
            const spaceId = library.sessionSpace(sessionId);
            return spaceId === undefined ? undefined : library.directory(spaceId);
          },
          spacesRoot: () => options.sessions.artifactCatalog.library.spacesRoot(),
        }),
        productionEmergencyFilesGrant(options.sessions),
        ...(options.product.sessionAssets
          ? [sessionAttachmentGrantSource(options.product.sessionAssets)]
          : []),
        ...(options.product.agentHomeDirectories
          ? [agentHomeGrantSource({ homeDirectories: options.product.agentHomeDirectories })]
          : []),
        ...pluginGrants,
      ],
      ...(options.product.permission.logger ? { logger: options.product.permission.logger } : {}),
    }),
    ...(options.miniAppApprovals ? { miniAppApprovals: options.miniAppApprovals } : {}),
  };
}

/** Turn-frozen capability views forwarded to tool sources only when present. */
function optionalTurnCapabilitySources(input: {
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly coordination?: AgentCoordinationConfig;
}): { desktopCapabilities?: AgentHostTurnCapabilityView; coordination?: AgentCoordinationConfig } {
  return {
    ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
    ...(input.coordination ? { coordination: input.coordination } : {}),
  };
}

/** The segment compaction profile (spec 11) over the production ports. */
function createProductionSegmentCompaction<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  isSideChat: (sessionId: string) => boolean,
  mainRequest: MainRequestProjection,
  usageAnchor: ContextUsageAnchorState,
) {
  const { logger, evalReporterFactory, metricsClient } = options.product.runner;
  const coordinator = createSegmentCompactionCoordinator({
    history: options.sessions.canonicalHistory,
    foregroundBudget: resolveSegmentContextBudget,
    mainRequestMessages: mainRequest.project,
    usageAnchor,
    ...(options.segmentMediaDescriptions
      ? { mediaDescriptions: options.segmentMediaDescriptions }
      : {}),
    ...(options.getSegmentContextConfig ? { getConfig: options.getSegmentContextConfig } : {}),
    ...productionEmergencyPorts({
      sessions: options.sessions,
      getImageEncoding: () => requestImageEncoding(createRequestMediaConfigGetter(options)().image),
      configRepair: options.product.coordinatorConfigRepair,
      metrics: metricsClient,
    }),
    contextReset: productionContextResetPort(
      options.sessions,
      () => options.coordinatorExtension?.()?.segmentReset,
    ),
    // The coordinator's trace records it for Developer Tools and projects it to Session Clio (spec 17.1).
    reportRuntimeEvent: (sessionId, event) => {
      const trace = options.coordinatorExtension?.()?.segmentTrace;
      return trace
        ? trace.reportRuntimeEvent?.(sessionId, event)
        : evalReporterFactory?.reportRuntimeEvent?.(sessionId, event);
    },
    ...(logger ? { logger } : {}),
    // Each feature left unbound runs with an empty stand-in.
    features: () => options.coordinatorExtension?.()?.segmentFeatures,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  const segments = scopeSegmentCompaction(
    coordinator,
    segmentProfileSessions(options.sessions, isSideChat),
  );
  const prefixLength = (id: string) =>
    segments.onProfile(id) ? coordinator.segmentPrefixLength(id) : undefined;
  return { segments, segmentPrefixLength: prefixLength };
}

type ProductionSegmentCompaction = ReturnType<typeof createProductionSegmentCompaction>;

/**
 * The memory block that closes the system prompt of an Agent with a coordination memory pipeline,
 * read per Turn from the coordinator extension. A Host composed without that capability keeps the
 * preparation's own provider.
 */
function bindCoordinatorMemoryPrompt(
  options: Pick<CreateLocalAgentHostOptions, 'coordinatorExtension' | 'preparation'>,
): void {
  const extension = options.coordinatorExtension;
  if (!extension) return;
  options.preparation.bindCoordinatorMemoryProvider(
    (context) => extension()?.memoryPrompt?.(context) ?? Promise.resolve(''),
  );
}

/**
 * Connects the native v2 Harness only to injected product, owner and observer
 * ports. The kernel is assembled inside the Harness; this root supplies policy
 * and the Session-side ports.
 */
export async function createLocalAgentHost<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
>(
  options: CreateLocalAgentHostOptions<TAgent>,
): Promise<LocalAgentHostComposition & { readonly events: HostEventPorts }> {
  const isSideChat = (sessionId: string) =>
    options.sessions.sideChats.relation(sessionId) !== undefined;
  // PTC store/load values, their temp tree, and the saved-script pieces.
  const ptc = createHostPtcWiring(options);
  // The segment coordinator repeats the main request's request-only steps, with the Turn's
  // Tool Search context, for its shared-prefix checkpoint request (the PTC post-compaction
  // reminder is already persisted in canonical history).
  const mainRequest = createMainRequestProjection(undefined, projectTurnRequestContext);
  const toolOutputArtifacts = new ToolOutputArtifactRepository({
    resolveSessionReportsDirectory: (id) => options.sessions.artifacts.ensureReportsDirectory(id),
    inspectSessionReportsDirectory: (id) => options.sessions.artifacts.inspectReportsDirectory(id),
  });
  const getToolResultCompactionConfig = createToolResultCompactionConfigGetter(
    () => options.product.preparation.configBuilder.config().toolResultCompaction,
    options.getToolResultCompactionConfig,
  );
  const getRequestMediaConfig = createRequestMediaConfigGetter(options);
  const getImageEncoding = () => requestImageEncoding(getRequestMediaConfig().image);
  const { contextUsage, ...runnerSinks } = options.product.runner;
  const usageAnchor = new ContextUsageAnchorState();
  const segmentCompaction = createProductionSegmentCompaction(
    options,
    isSideChat,
    mainRequest,
    usageAnchor,
  );
  const compactionModelWiring = createHostCompactionModelWiring({
    resolveModel: (request) => options.preparation.resolveModel(request),
    readConfig: () => options.product.preparation.configBuilder.config(),
    ...(options.product.preparation.modelResolver?.authContextGetter
      ? { authContextGetter: options.product.preparation.modelResolver.authContextGetter }
      : {}),
    readApolloWrittenModel: () => readApolloWrittenCompactionModel(options.db),
    ...(runnerSinks.metricsClient ? { metricsClient: runnerSinks.metricsClient } : {}),
  });
  bindCoordinatorMemoryPrompt(options);
  const dependencies: HarnessDependencies<TAgent> = {
    policy: createHostProductPolicy(options, getImageEncoding),
    extensions: (runs) => createHostNormalExtensions(options, runs, toolOutputArtifacts),
    compaction: {
      usageAnchor,
      compactionTriggerAt: () =>
        options.product.preparation.configBuilder.config().contextManagement?.compactionTriggerAt,
      toolResults: getToolResultCompactionConfig,
      checkpointRequestMessages: (msgs) => msgs.filter((m) => !isSideChatControlMessage(m)),
      checkpointSharedPrefixEnabled: compactionModelWiring.checkpointSharedPrefixEnabled,
      compactionModel: compactionModelWiring.compactionModel,
    },
    pools: {
      disposeSession: async (sessionId) => {
        await options.product.permission.mutations?.clearSession(sessionId);
      },
    },
    limits: UNBOUNDED_HARNESS_LIMITS,
    observability: {
      ...runnerSinks,
      beginComputerUseCapture: createComputerUseCaptureStarter(
        options.resolveComputerUseCapture,
        runnerSinks.logger,
      ),
    },
    toolResultHistoryFinalizer: (base) => withAssetsUploadSyncRecorder(options, base),
    ...productionRuntimeErrorPolicy,
    promptSuggestion: options.promptSuggestion,
    onReplyCommitted: options.product.executor.onReplyCommitted,
    pluginHooks: options.pluginHooks,
    ptc: {
      workerUrl: packagedPtcWorkerUrl(),
      unavailableMessage: 'run_code is available only during an active Desktop turn.',
      // `ptc.catalog` is empty when both beta switches are off, and each field
      // is dropped on its own, so the harness sees no store and no script host
      // unless this Host really wired one. `ptc.executor` is not passed: the
      // harness derives the executor's store and `ptcScriptsEnabled` from these
      // two, so the two views of the same wiring can never disagree.
      ...(ptc.catalog.ptcSessionStore ? { sessionStore: ptc.catalog.ptcSessionStore } : {}),
      ...(ptc.catalog.ptcScripts
        ? {
            scripts: {
              ...ptc.catalog.ptcScripts,
              // The save tool writes files and the save boundary is path
              // arithmetic; both belong to this Host, so the harness reaches
              // them through its script port instead of agent-tools' desktop
              // entry, which carries that Node IO.
              createSaveTool: createSavePtcScriptTool,
              containingDirectory: (directory: string) => dirname(directory),
            },
          }
        : {}),
      ...(options.ptcScriptCatalog ? { scriptCatalog: options.ptcScriptCatalog } : {}),
      ...(options.ptcScriptCatalogInjected
        ? { scriptCatalogInjected: options.ptcScriptCatalogInjected }
        : {}),
    },
    // TurnController.close has already aborted and drained (bounded) every run and compaction.
    closeDrainTimeoutMs: 0,
  };
  const dataDir = () => options.product.preparation.configBuilder.config().dataDir;
  const compaction = createHostCompactionBinding(options, isSideChat, segmentCompaction);
  const scope: HarnessCompactionScope<TAgent> = {
    agent: {
      source: options.product.agents,
      preparation: options.preparation,
      turnRuntimeFacts: options.product.turnRuntimeFacts,
    },
    host: createHostBinding(options, toolOutputArtifacts, contextUsage, compaction),
    model: { credential: (model) => options.preparation.credential(model) },
    artifacts: {
      write: (input) => toolOutputArtifacts.write(input),
      writeImage: (input) => toolOutputArtifacts.writeImage(input),
      resolveEarlierFiles: createEarlierFilesResolver(options, toolOutputArtifacts),
    },
    turnDiff: options.product.executor.fileChanges,
    compute: createLocalMachineCompute({ dataDir }),
    telemetry: {
      usage: {
        projector: options.sessions.usage.projector,
        onFailure: ({ sessionId, error }) => {
          options.product.executor.reportFailure?.(
            sessionId,
            `agent_usage_projection_failed:${describeError(error)}`,
          );
        },
      },
      assemblyObserver: options.assemblyObserver,
      turnTiming: options.turnTiming,
    },
  };
  const composition = createLocalHarness(
    dependencies,
    withForceReleaseProbe(createLocalRunScopes(scope, options.turnControl), options.turnControl),
  );
  const host = withGenUiPublishIntentHost(
    composition.host,
    () => options.product.preparation.configBuilder.config().dataDir,
  );
  return {
    ...composition,
    events: scope.host.events,
    host,
    // Bound by the Runtime composition so a committed context reset reaches it.
    ...(ptc.store.store ? { ptcSessionStore: ptc.store.store } : {}),
    lifecycle: ptc.store.bindLifecycle(composition.lifecycle),
  };
}

function createHostProductPolicy<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  getImageEncoding: HarnessProductPolicy['getImageEncoding'],
): HarnessProductPolicy<TAgent> {
  const config = () => options.product.preparation.configBuilder.config();
  return {
    cliProductPolicy: options.cliProductPolicy,
    tuiProductPolicy: options.tuiProductPolicy,
    ptcSurface: options.product.executor.ptcSurface,
    // Desktop bounds a run_code child's display copy the same way Cloud does.
    // Without it a single child keeps its whole result in the display copy,
    // history and the UI, which is what the preview exists to prevent.
    ptcChildDisplayPreview: true,
    // Default SafetyPolicy: the desktop reviews input, output and thinking only.
    safety: { host: 'desktop' },
    nativeDelete: () => config().permission?.nativeDelete === true,
    createTurnToolSafetyGuard: options.product.executor.createTurnToolSafetyGuard,
    toolPolicyGuard: options.toolPolicyGuard,
    nowMs: options.nowMs,
    getImageEncoding,
    askUserPolicy: options.askUserPolicy,
    suppressExecutionReminders: (_session, agentConfig) =>
      overridesGenericReminders(readTrustedAgentProfileCoordination(agentConfig.agent_profile)),
    toolCatalog: {
      config: config().mcpToolSearch,
      env: process.env,
      // The Runtime's one receipt store: the catalog gate, the first-Turn
      // preload and the committed-compaction clear all read this instance, and
      // the Application layer's rewind / session-deleted clears share it.
      skillReceipts: options.skillReceipts,
    },
  };
}

/** Session-side ports shared by every run; Turn control is added per accepted lease. */
function createHostBinding<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  toolOutputArtifacts: ToolOutputArtifactRepository,
  contextUsage: LocalAgentTurnRunnerOptions['contextUsage'],
  compaction: HostCompactionBinding,
): Omit<HostBinding<TAgent>, 'control'> {
  return {
    events: createHostEventPorts(options),
    history: adaptCanonicalHistory(
      options.sessions.canonicalHistory,
      options.sessions.sessions.historyMutation,
    ),
    session: {
      get: (sessionId) => options.sessions.sessions.execution.getExecutionSnapshot(sessionId),
      planDocuments: options.sessions.planDocuments,
    },
    compaction,
    permissions: createHostPermissionPolicy(options, toolOutputArtifacts),
    input: options.product.inputPreparation,
    tools: {
      contribute: async (input) => ({
        tools: await resolveHostToolSources(options, input),
        promptBlocks: desktopPromptBlocks,
      }),
      capabilities: createHostCapabilityRegistry(options.cliProductPolicy),
      createChildBashLifecycle: options.product.executor.createChildBashLifecycle,
      prepareBashTools: prepareDesktopBashTools,
      createPtcResultProjection: createNativePtcResultProjection,
      // Read per Turn: the coordination owners bind their extension after the Host exists.
      coordinatorMemoryTools: (input) =>
        options.coordinatorExtension?.()?.memoryTools?.(input) ?? [],
    },
    // 本地送审端口一直给；服务端审核开关开着的轮次，runner 转去网关模式，由模型网关审核。
    safety: {
      reviewContent: options.safety.review,
      check: createDesktopSafetyCheck(options.safety.review),
      onSlowReview: options.onSlowReview,
      ...(options.reviewOfflineWait ? { reviewOfflineWait: options.reviewOfflineWait } : {}),
      ...(options.gatewayReviewEnabled
        ? { gatewayReviewEnabled: options.gatewayReviewEnabled }
        : {}),
      onInputReviewResolved: options.onInputReviewResolved,
    },
    projection: {
      attemptRecall: options.sessions.agentProjection.attemptRecall,
      onSteeringConsumed: options.onSteeringConsumed,
      ...(options.reconcileSteering ? { reconcileSteering: options.reconcileSteering } : {}),
      reportFailure: options.product.executor.reportFailure,
      projectRuntimeEvent: options.product.executor.projectRuntimeEvent,
      contextUsage,
    },
    accounting: {
      outputTokenCap: options.outputTokenCap,
      resolveLlmRetry: options.resolveLlmRetry,
      resolveTurnRequestControl: options.product.turnRequestControl,
      resolveTurnUsageRecorder: options.product.turnUsageRecorder,
    },
    fileApi: createFileApiRuntime({
      db: options.db,
      nowMs: options.nowMs,
      product: options.product.fileApi,
    }),
    hooks: createHostPluginHooks(options),
    backgroundTasks: {
      confirm: async (input) =>
        await options.product.inputPreparation.reminders.confirmBackgroundTaskReads(input),
    },
    // Reading the resumed facts marks nothing, so an unconfirmed round repeats.
    ...(options.product.inputPreparation.reminders.confirmResumedTaskReminders
      ? {
          resumedTaskReminders: {
            confirm: async (input: {
              readonly sessionId: string;
              readonly taskIds: readonly string[];
            }) =>
              (await options.product.inputPreparation.reminders.confirmResumedTaskReminders?.(
                input,
              )) ?? [],
          },
        }
      : {}),
    ...(options.memorySummaryContext ? { memorySummary: options.memorySummaryContext } : {}),
    turnState: () => options.coordinatorExtension?.()?.turnState,
    productRequestHooks: createHostProductRequestHooks(options),
    ...(options.turnFaults ? { turnFaults: options.turnFaults } : {}),
  };
}

function createHostProductRequestHooks<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): ProductRequestHooks {
  const { product, sessions, nowMs = Date.now } = options;
  return (turn) => {
    const sideChatExitHook: PiBeforeLlmCallHook = (input) => {
      if (!hasUnclosedSideChatModeInWindow(input.canonicalMessages)) return undefined;
      if (sessions.sideChats.relation(input.sessionId) !== undefined) return undefined;
      const message = createSideChatPromotedMessage(nowMs());
      if (turn.canAppend(input, message)) {
        try {
          product.runner.logger?.info?.(
            { session_id: input.sessionId, turn_id: turn.turnId, phase: input.phase },
            'sidechat promotion exit reminder appended',
          );
        } catch {
          // A failing logger must not fail the request.
        }
      }
      return { type: 'appendMessage', reason: SIDECHAT_PROMOTED_CUSTOM_TYPE, message };
    };
    const delegated = product.executor.productRequestHooks?.(turn);
    return {
      ...delegated,
      beforeLlmCall: [sideChatExitHook, ...(delegated?.beforeLlmCall ?? [])],
    };
  };
}

/**
 * Records every `space_upload` ToolResult beside the harness History finalizer, so the Working
 * folder can show its cloud sync state. The recorder only reads the ToolResult and never changes
 * it; the harness finalizer still decides what reaches History.
 */
function withAssetsUploadSyncRecorder<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  base: LocalToolResultHistoryFinalizer,
): LocalToolResultHistoryFinalizer {
  const record = createAssetsUploadSyncRecorder({
    record: (input) => options.sessions.files.recordSessionFileSync(input),
    logger: options.product.runner.logger,
  });
  return async (input, signal) => {
    await record(input, signal);
    return base(input, signal);
  };
}

function createHostEventPorts<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): HostEventPorts {
  const eventObserver = combineAgentEventObservers(
    options.product.eventObserver,
    options.eventObserver,
  );
  return {
    projectors: {
      session: options.sessions.agentProjection.session,
      messages: withContextUsageProjection(
        options.sessions.agentProjection.messages,
        options.contextUsageProjection,
      ),
      stream: options.sessions.agentProjection.stream,
      turnFacts: options.turnFacts,
    },
    historyFailures: options.sessions.agentProjection.historyFailures,
    ...(eventObserver ? { observer: eventObserver } : {}),
    onObservationFailure: ({ sessionId, error }) => {
      options.product.executor.reportFailure?.(
        sessionId,
        `agent_event_observation_failed:${describeError(error)}`,
      );
    },
  };
}

function createHostCompactionBinding<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  isSideChat: (sessionId: string) => boolean,
  segmentCompaction: ProductionSegmentCompaction,
): HostCompactionBinding {
  return {
    control: options.turnControl,
    lifecycle: options.sessions.agentProjection.compactionLifecycle,
    barrier: options.sessions.sessions.historyMutation.compactionBarrier,
    observer: options.sessions.agentProjection.compactionObserver,
    checkpointState: options.product.checkpointState,
    checkpointReminder: (id, ts) => (isSideChat(id) ? createSideChatModeMessage(ts) : undefined),
    segments: segmentCompaction.segments,
    segmentPrefixLength: segmentCompaction.segmentPrefixLength,
    ...(options.compactionLlmRetry ? { llmRetry: options.compactionLlmRetry } : {}),
  };
}

function createHostPluginHooks<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): PluginHookSource<TAgent> {
  return {
    capabilities: options.turnCapabilities,
    resolveRuntimeContext: (session) => {
      const config = options.product.preparation.configBuilder.config();
      return {
        transcriptPath: resolveSessionHistoryPaths(config.dataDir, session).messages,
        permissionMode: config.permissionMode,
      };
    },
    prepareSessionOwnership: options.pluginHookSessionOwnership.prepare,
    activateSessionOwnership: options.pluginHookSessionOwnership.activate,
  };
}

async function resolveHostToolSources<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  input: HostToolSourceRequest,
): Promise<LocalTurnRawToolSources> {
  const session = await requireExecutionSession(options.sessions, input);
  return options.product.toolSources.resolve({
    session,
    turnId: input.turnId,
    resourceAgentName: input.resourceAgentName,
    ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
    ...(input.expectedAgentInstanceId
      ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
      : {}),
    ...(input.builtinCapabilities ? { builtinCapabilities: input.builtinCapabilities } : {}),
    toolsDisabled: process.env.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS === '1',
    computerUseActive: input.computerUseActive,
    ...(input.agentMemoryEnabled === undefined
      ? {}
      : { agentMemoryEnabled: input.agentMemoryEnabled }),
    ...(input.agentMemoryReadNames === undefined
      ? {}
      : { agentMemoryReadNames: input.agentMemoryReadNames }),
    ...optionalTurnCapabilitySources(input),
  });
}

/**
 * Host builtins; Turn progress comes from the scope of the run owning the Turn. The harness
 * appends output-limit recovery, request media and the tool-output budget after these.
 */
function createHostNormalExtensions<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  runs: HarnessActiveRuns<TAgent>,
  toolOutputArtifacts: ToolOutputArtifactRepository,
): readonly AgentExtension[] {
  return mergeNormalExtensions(
    [
      sessionReportExtension({
        reports: options.sessions.llmCalls,
        reportFailure: options.product.executor.reportFailure,
      }),
      createProductionRunawayGuardExtension({
        readLocalConfig: () => options.product.preparation.configBuilder.config().runawayGuard,
        readRemoteConfig: options.getRunawayGuardConfig,
        readVerifiedProgress: (input) =>
          runs.scope(input)?.turnDiff.takeToolProgress?.(input) ?? [],
        logger: options.product.runner.logger,
        reportComputerUseFilteredEvent: (sessionId, event) =>
          options.product.runner.evalReporterFactory?.reportRuntimeEvent?.(sessionId, event),
      }),
      // Before the output budget: each page is bounded first, so the whole result rarely needs a receipt.
      webSearchContentBudgetExtension({
        writeArtifact: (input) => toolOutputArtifacts.write(input),
        // The extension swallows observer errors, so a throwing logger cannot change the result.
        onArtifactError: (error, input) =>
          options.product.runner.logger?.error?.(
            {
              event: 'web_search_content_budget_failed',
              session_id: input.sessionId,
              turn_id: input.turnId,
              reason: safeErrorReason(error),
            },
            '[local-runtime-v2] web_search content kept whole: artifact write failed',
          ),
      }),
    ],
    options.product.normalExtensions,
    options.normalExtensions,
  );
}

function createEarlierFilesResolver<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  toolOutputArtifacts: ToolOutputArtifactRepository,
): EarlierFilesResolver {
  return async (sessionId) => {
    const [snapshots, toolOutputs] = await Promise.all([
      options.sessions.artifacts.resolveSnapshotsDirectory(sessionId),
      toolOutputArtifacts.directory(sessionId),
    ]);
    return { snapshots, toolOutputs };
  };
}

function createRequestMediaConfigGetter<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): () => RequestMediaSettings {
  return () => {
    let raw: unknown;
    try {
      raw = options.product.preparation.configBuilder.config().requestMedia;
    } catch {
      raw = undefined;
    }
    return parseRequestMediaConfig(raw);
  };
}

function requestImageEncoding(image: RequestImageSettings) {
  return {
    maxWidth: image.max_width,
    maxHeight: image.max_height,
    maxBase64Bytes: image.max_base64_bytes,
  };
}

function withContextUsageProjection(
  messages: RequiredAgentEventProjector,
  contextUsage: RequiredAgentRuntimeProjector | undefined,
): RequiredAgentEventProjector {
  if (!contextUsage) return messages;
  return {
    async projectRuntimeEvent(input) {
      const result = await messages.projectRuntimeEvent(input);
      await contextUsage.projectRuntimeEvent(input);
      return result;
    },
    projectHistoryCommitted: (input) => messages.projectHistoryCommitted(input),
  };
}

function mergeNormalExtensions(
  builtins: readonly AgentExtension[],
  product: readonly AgentExtension[] | undefined,
  additional: readonly AgentExtension[] | undefined,
): readonly AgentExtension[] {
  const configured = [...(product ?? []), ...(additional ?? [])];
  const builtinIds = new Set(builtins.map((extension) => extension.id));
  const merged = [
    ...configured.filter((extension) => !builtinIds.has(extension.id)),
    // Host-owned builtins establish terminal postconditions. They must observe every configured
    // after_tool_call rewrite and cannot be replaced by a configured extension with the same id.
    ...builtins,
  ];
  return merged;
}

async function requireExecutionSession(
  sessions: SessionSystemOwner,
  input: {
    readonly sessionId: string;
    readonly agentName: string;
    readonly workspaceDir: string;
  },
): Promise<SessionRecord> {
  const session = await sessions.sessions.repository.get(input.sessionId);
  if (
    !session ||
    session.agentName !== input.agentName ||
    session.workspaceDir !== input.workspaceDir
  ) {
    throw new Error(`AgentHost tool source Session mismatch: ${input.sessionId}`);
  }
  return session;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeErrorReason(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  return error instanceof Error && error.name.trim() ? error.name.trim() : 'unknown_error';
}
