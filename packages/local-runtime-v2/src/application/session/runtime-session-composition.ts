import { bunnyRootOwnsModelDefaults } from './bunny-root-participant.js';
import { settleInBackground } from '../../service/plugin-system/index.js';
import { servesDesktopClients } from './runtime-client-capabilities.js';
import { isLocalSourceProvenanceEnabled, resolveEffectivePtc } from '@mavis/config';
import type { AgentExtension } from '@mavis/agent-runtime';
import type { GlobalEventInput, WorktreeCreationProgress } from '@mavis/shared/global-events';
import { incrementMetric } from '@mavis/shared/local-runtime-logging/metrics';

import type { V1SessionCompatibility } from './session-host-capabilities.js';
import type { LocalAgentService } from '../../service/agent/index.js';
import {
  BUNNY_LIBRARY_ROOT_AGENTS,
  projectBunnyGreetingOrigin,
  bunnyTaskHistoryObserver,
} from '../../service/bunny/index.js';
import type { BrowserUseService } from '../../service/browser-use/index.js';
import type { ContentSafetyService } from '../../service/content-safety/index.js';
import type { CronMetricsClient } from '../../service/cron/index.js';
import { initializeBunnySpaceReview } from '../../service/write-review/index.js';
import type { ComposedInspector } from '../../service/llm-context-inspector/index.js';
import {
  CUSTOM_PROVIDER_ID_PREFIX,
  ModelAccessRelist,
  initializeModelSystem,
  freezeManagedQueueModel,
  resolveRequestedSessionModel,
  LocalModelProviderError,
  resolveBuiltinAgentModelGroup,
  previewAgentModelSelection,
  resolveEffectiveAgentModelSelection,
  AgentModelSelectionError,
  type ModelSystemConfigPort,
  type ModelSystemOwner,
} from '../../service/model-system/index.js';
import {
  createSessionSystemPinBridge,
  initializePinService,
  type PinService,
} from '../../service/pin/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import {
  ArtifactLibraryService,
  createAssignmentTaskRepository,
  createCanonicalRecoveryLoggerAdapter,
  initializeSessionSystem,
  QueueServiceError,
  type CoordinatorRoster,
  type SessionCommittedFact,
  type SessionSystemFactPorts,
  type SessionSystemOwner,
  type QueueEnqueueInput,
  type QueueModelOverride,
  type QueueSessionRecord,
  type SessionRecord,
} from '../../service/session-system/index.js';
import {
  createFileApiRuntime,
  createProductionAgentPreparation,
  createPtcStoreDecision,
  createProductionRootArchiveTitleModel,
  createProductionSessionTitleModel,
  createSessionModelRepair,
  queuedTurnPinsSessionModel,
  agentHostModelFromQueue,
  resolveRuntimeLocale,
  type GlobalInstructions,
  type AgentHostTurnProvenance,
  type AgentHostUserInput,
  type AgentHostTurnCapabilityLifecycle,
  type ProductionAgentPreparation,
  type ProductionAgentProductCapabilities,
  type QueueSubmissionRejectionDelivery,
  type SystemPromptOverrides,
} from '../../service/turn-system/index.js';
import type { AgentSessionPorts } from '../agent/agent-application.js';
import { createBuiltinAgentSurfacePolicy } from '../agent/agent-surface-policy.js';
import { createRuntimeAgentProduct } from '../agent/runtime-agent-product.js';
import { bunnyMessageWriteObservers } from './bunny-message-writes.js';
import { withAdvisorAgentProduct } from './advisor-agent-product.js';
import { bindProjectAdditionalWorkspaceRoots } from './project-workspace-roots-binding.js';
import { withGoalAgentProduct } from './goal-agent-product.js';
import { withQuotaAutoResumeProduct } from './quota-auto-resume-product.js';
import type { QuotaAutoResumeTurnObserver } from '../../service/quota-auto-resume/index.js';
import type { SubscriptionQuotaReader } from '../../service/subscription-quota/index.js';
import type { RuntimeGoalPort } from './runtime-goal-port.js';
import { createSkillUsageExtension, SkillUsageStore } from '../../service/skill/index.js';
import type { GoalCapability, RuntimeGoalHost } from '../../service/goal/index.js';
import { composeGoalOwner } from './goal-owner-composition.js';
import {
  createApplicationFactPorts,
  createCommittedModelProviderSessionPort,
  modelRepairRecords,
} from './fact-ports.js';
import type { RuntimePtcDefault } from './ptc-default-state.js';
import { createSessionToolCallModePolicy } from './session-tool-call-mode-policy.js';
import { createPinnedAgentLookup } from './pin-agent-lookup.js';
import { ModelProviderApplication } from './model-provider-application.js';
import {
  ChannelAgentModelSelectionError,
  previewChannelAgentModelSelection,
  resolveChannelAgentQueueModel,
  selectChannelAgentModel,
} from './channel-agent-model-selection.js';
import { createRuntimeCompactionFactSink } from './runtime-compaction-facts.js';
import {
  createSessionSystemByokChecker,
  createSessionTitlePolicy,
} from './session-title-policy.js';
import { describeError } from './turn-message-delivery.js';
import {
  createQueueSubmissionRejectionDelivery,
  queryCollapseSteeringProjection,
  type ChannelModelInvalidDisplayTextInput,
} from '../conversation/index.js';
import type { ReplacedModelReference } from './model-provider-contracts.js';
import {
  initializeSystemPromptOverride,
  type SystemPromptOverrideService,
} from '../../service/system-prompt-override/index.js';
import { SystemPromptOverrideApplication } from './system-prompt-override-application.js';
import {
  createProjectHistoryRepairOptions,
  createSessionBackfillDiagnostics,
} from './session-startup-diagnostics.js';

interface ChannelTurnAdmission {
  readonly queueSubmissionRejections: QueueSubmissionRejectionDelivery;
  readonly resolveChannelInputModel: (input: {
    readonly sessionId: string;
    readonly input: AgentHostUserInput;
    readonly provenance: AgentHostTurnProvenance;
  }) => Promise<AgentHostUserInput['model'] | undefined>;
}

export interface ProductionSessionComposition {
  readonly product: ProductionAgentProductCapabilities;
  readonly preparation: ProductionAgentPreparation;
  readonly modelSystem: ModelSystemOwner;
  /** Hourly model list refresh of model access providers (Electron, TUI owners only). */
  readonly modelAccessRelistLifecycle?: { start(): void; close(): Promise<void> };
  readonly modelProviderApplication: ModelProviderApplication;
  readonly sessionSystem: SessionSystemOwner;
  readonly pinService: PinService;
  readonly globalInstructions: GlobalInstructions;
  readonly archiveTitleModel: ReturnType<typeof createProductionRootArchiveTitleModel>;
  readonly facts: SessionSystemFactPorts & {
    /** Late-binds background observers of committed Session facts (worktree cleanup, eval captures). */
    bindSessionObserver(observer: (fact: SessionCommittedFact) => void): void;
  };
  /** Bound-Agent model admission and its durable pre-queue rejection receipt. */
  readonly channelTurnAdmission: ChannelTurnAdmission;
  /** The single Goal owner and the port other owners call it through, when V2 owns Goal. */
  readonly goal?: GoalCapability;
  readonly goalPort?: RuntimeGoalPort;
  /** Cron owns the schedule side of the Goal automation-owner conflict. */
  bindGoalCronOwnerReader?(reader: (sessionId: string) => boolean): void;
  /**
   * Development System Prompt override (Electron owner only): the file every
   * Turn reads and the Developer Tools editor behind it.
   */
  readonly promptOverride?: {
    readonly service: SystemPromptOverrideService;
    readonly application: SystemPromptOverrideApplication;
  };
}

export interface RuntimeSessionCompositionInput {
  readonly db: Parameters<typeof initializeSessionSystem>[0]['db'];
  readonly bunnyDb: Parameters<typeof createAssignmentTaskRepository>[0]['db'];
  /** Whether the Bunny store may hold anything yet; without it no task row can exist. */
  readonly bunnyStore: { hasData(): boolean };
  readonly dataDir: string;
  readonly baseProduct: Omit<ProductionAgentProductCapabilities, 'agents'>;
  readonly compatibility: V1SessionCompatibility;
  /** Shared capabilities the Goal owner borrows from the v1 host, when V2 owns Goal. */
  readonly goalHost?: RuntimeGoalHost;
  readonly agentSessionPorts: AgentSessionPorts;
  readonly agentService: LocalAgentService;
  /** Built-in coordinator Agents, read once from the bundled catalog. */
  readonly coordinatorRoster?: CoordinatorRoster;
  readonly agentReferenceProjection: NonNullable<
    ProductionAgentProductCapabilities['inputPreparation']['agentReferenceProjection']
  >;
  readonly modelConfig: ModelSystemConfigPort;
  readonly modelAccess?: import('../../service/model-system/index.js').LocalModelResolverOptions['modelAccess'];
  readonly refreshOfficialModels?: () => Promise<void>;
  readonly safety: ContentSafetyService;
  readonly logger: PluginServiceLogger;
  readonly metrics?: CronMetricsClient;
  readonly ptcDefault?: RuntimePtcDefault;
  readonly runtimeOwnerKind?: string;
  readonly capabilityProfile?: 'cli';
  readonly mainDatabaseSafeMode?: boolean;
  readonly recoverPersistedState?: boolean;
  readonly systemPromptOverrides?: SystemPromptOverrides;
  readonly runtimeOwnerIdentity: Parameters<
    typeof initializeSessionSystem
  >[0]['runtimeOwnerIdentity'];
  readonly inspector: ComposedInspector | undefined;
  readonly miniappAvailable: boolean;
  readonly pptPreviewAvailable?: boolean;
  readonly browserUse: BrowserUseService;
  readonly globalInstructions: GlobalInstructions;
  /** V1 owns locale-aware channel wording; V2 only persists the supplied safe text. */
  readonly formatChannelModelInvalid: (input: ChannelModelInvalidDisplayTextInput) => string;
  readonly publishGlobalEvent: (event: GlobalEventInput) => void;
  readonly nowMs: () => number;
  /** Present only where a Desktop-owned Runtime may continue a quota-limited Turn. */
  readonly quotaAutoResume?: QuotaAutoResumeTurnObserver;
  /** Shared account quota reader for headerless builtin platform Goal quota stops. */
  readonly subscriptionQuota?: SubscriptionQuotaReader;
  readonly usesBuiltinAccountModel?: (modelName: string) => boolean;
  /** Leased by the System Prompt preview so Plugin Skills match the next Turn. */
  readonly turnCapabilities?: Pick<AgentHostTurnCapabilityLifecycle, 'acquire'>;
}

function createRuntimeToolCallModePolicy(input: RuntimeSessionCompositionInput) {
  return createSessionToolCallModePolicy(input.modelConfig.read, input.logger, {
    ...(input.ptcDefault ? { ptcDefault: input.ptcDefault } : {}),
    ...(input.metrics ? { metrics: input.metrics } : {}),
  });
}

export function createProductionSessionComposition(
  input: RuntimeSessionCompositionInput,
): ProductionSessionComposition {
  const visible = createVisibleModelConfig(input.modelConfig);
  const visibleInput = { ...input, modelConfig: visible.port };
  const tuiProductPolicy = input.runtimeOwnerKind === 'tui';
  let executionSessionSystem: SessionSystemOwner | undefined;
  const baseProduct = createRuntimeAgentProduct({
    baseProduct: input.baseProduct,
    agentService: input.agentService,
    ensureSessionAgentDefinition: async (sessionId) => {
      const sessionSystem = executionSessionSystem;
      if (!sessionSystem)
        throw new Error(
          'Session Agent definition reader is unavailable during runtime composition.',
        );
      return await sessionSystem.sessions.records.ensureSessionAgentDefinition(sessionId);
    },
    modelConfig: visible.port,
    logger: input.logger,
    nowMs: input.nowMs,
    runtimeOwnerKind: input.runtimeOwnerKind,
    capabilityProfile: input.capabilityProfile,
    miniappAvailable: input.miniappAvailable,
    pptPreviewAvailable: input.pptPreviewAvailable,
    browserUse: input.browserUse,
    implicitCustomProviderThinking: tuiProductPolicy,
    ...(input.systemPromptOverrides ? { systemPromptOverrides: input.systemPromptOverrides } : {}),
    agentReferenceProjection: input.agentReferenceProjection,
    ...(input.inspector ? { inspector: input.inspector } : {}),
    globalInstructions: input.globalInstructions,
    modelAccessExtensionTool: input.modelAccess?.extensionTool,
  });
  const goalOwner = input.goalHost
    ? composeGoalOwner({ ...input, goalHost: input.goalHost }, baseProduct, () => ({
        sessionSystem: executionSessionSystem,
        modelSystem,
        modelProviderApplication,
        modelConfig: visible.read,
      }))
    : undefined;
  const skillUsage = new SkillUsageStore(input.db, input.logger);
  const product = withSkillUsageProduct(
    composeAdvisorProduct(
      composeSessionProduct(baseProduct, goalOwner?.goal, input.quotaAutoResume),
      input,
      {
        preparation: () => preparation,
        sessionSystem: () => executionSessionSystem,
      },
    ),
    createSkillUsageExtension({
      store: skillUsage,
      ...(input.metrics ? { metricsClient: input.metrics } : {}),
      nowMs: input.nowMs,
    }),
  );
  const modelSystem = createSessionModelSystem(input, product);
  visible.bind(() => modelSystem.providers.modelCatalogConfig?.());
  input.agentService.bindBuiltinModelGroupResolver(async ({ previous, bundled }) =>
    resolveBuiltinAgentModelGroup({ config: visible.read(), previous, bundled }),
  );
  bindAgentConfigModelPorts({
    agentService: input.agentService,
    modelConfig: visible.port,
    logger: input.logger,
  });
  const preparation = createProductionAgentPreparation({
    configBuilder: {
      ...product.preparation.configBuilder,
      // One decision for this whole assembly: the Agent Host's store and the PTC
      // prompt line that names it read this same getter, so they cannot disagree.
      ptcStoreRequested: createPtcStoreDecision(product.preparation.configBuilder.config()),
      skillUsage,
      ...(input.metrics ? { metricsClient: input.metrics } : {}),
      ...windowLogger(product.preparation.configBuilder.logger, input.logger),
    },
    modelResolver: modelSystem.resolver,
    ...(input.logger ? { logger: input.logger } : {}),
  });
  const facts = createSessionFactPorts(input, goalOwner?.goal);
  const archiveTitleModel = createProductionRootArchiveTitleModel(
    { agents: product.agents, preparation, safety: input.safety },
    input.nowMs,
  );
  const sessionPin = createSessionSystemPinBridge();
  const isByokSession = createRuntimeByokChecker(visible.read, () => executionSessionSystem);
  const sessionSystem = initializeSessionSystem({
    onSubagentExecutionCommitted: (payload) =>
      input.publishGlobalEvent({ type: 'subagent.execution', payload }),
    db: input.db,
    ...bunnyStoreRepositories(input, isByokSession),
    ...(input.coordinatorRoster ? { coordinatorRoster: input.coordinatorRoster } : {}),
    sourceProjectionEnabled: isLocalSourceProvenanceEnabled(input.runtimeOwnerKind),
    messageWriteObservers: bunnyMessageWriteObservers(input.bunnyDb),
    dataDir: input.dataDir,
    agents: input.agentSessionPorts.directory,
    rootAgents: input.agentSessionPorts.roots,
    ...sessionSurfaceOptions(input),
    defaultWorkspaceDir: input.compatibility.workspace.defaultDirectory,
    titlePolicy: createRuntimeTitlePolicy(input, visible.read, () => executionSessionSystem),
    resolveRequestedModel: (model) => resolveRequestedSessionModel(visible.read(), model),
    toolCallMode: createRuntimeToolCallModePolicy(input),
    backfillDiagnostics: createSessionBackfillDiagnostics({
      logger: input.logger,
      reportFailure: product.executor.reportFailure,
    }),
    ...createProjectHistoryRepairOptions(input),
    legacyMigration: {
      ...input.compatibility.legacyMigration,
      onCanonicalRecovery: createCanonicalRecoveryLoggerAdapter(input.logger),
    },
    inputNavigationDiffs: input.compatibility.diff.inputNavigation,
    storageRetention: {
      pruneTurnDiffs: input.compatibility.diff.pruneExpired,
      logger: input.logger,
    },
    onPinnedSessionImported: sessionPin.onImported,
    pinnedProjectIds: sessionPin.pinnedProjectIds,
    pinnedSessionIds: sessionPin.pinnedSessionIds,
    facts: facts.session,
    conversationFacts: facts.conversation,
    queueFacts: facts.queue,
    resolveQueueModel: createQueueModelResolver(visibleInput, () => executionSessionSystem),
    ...createRuntimeEventSinks(input.inspector, input.publishGlobalEvent),
    title: createSessionTitleOptions(input, { agents: product.agents, preparation }),
    nowMs: input.nowMs,
    runtimeOwnerIdentity: input.runtimeOwnerIdentity,
  });
  executionSessionSystem = sessionSystem;
  const channelTurnAdmission = createChannelTurnAdmission(input, visibleInput, sessionSystem);
  const pinService = createRuntimePinService(input, sessionSystem);
  sessionPin.bind(pinService);
  input.compatibility.bindSessionPinReader((sessionId) => pinService.isSessionPinned(sessionId));
  preparation.bindSessionModelRepair({
    ownsModelDefaults: bunnyRootOwnsModelDefaults,
    ...createSessionModelRepair(
      modelRepairRecords(sessionSystem.sessions.records),
      input.logger,
      modelUpdatedFactSink(facts),
    ),
  });
  preparation.bindTaskSessionBindings(sessionSystem.sessions.records);
  preparation.bindCoordinatorScope(coordinatorSessionScope(sessionSystem.coordinatorOwnership));
  bindProjectAdditionalWorkspaceRoots({
    runtimeOwnerKind: input.runtimeOwnerKind,
    preparation,
    projects: sessionSystem.repositories.projects,
    sessions: sessionSystem.repositories.sessions,
  });
  const modelProviderApplication = new ModelProviderApplication({
    publish: input.publishGlobalEvent,
    logger: input.logger,
    tuiProductPolicy,
    config: visible.read,
    providers: modelSystem.providers,
    sessions: createCommittedModelProviderSessionPort({
      get: async (sessionId) => {
        const session = await sessionSystem.repositories.sessions.get(sessionId);
        if (!session) return undefined;
        const binding =
          await sessionSystem.repositories.sessions.getSessionAgentDefinition(sessionId);
        const frozenModel =
          binding?.definition.definitionVersion === 2 ? binding.definition.model : undefined;
        return { ...session, frozenModel };
      },
      update: (sessionId, fields) =>
        sessionSystem.sessions.records.mutateSession(sessionId, fields),
      onCommittedUpdate: modelUpdatedFactSink(facts),
    }),
    setDefaultModel: input.modelConfig.setDefaultModel,
    setDefaultAdvisor: input.modelConfig.setDefaultAdvisor,
    refreshOfficialModels: input.refreshOfficialModels,
    resolveChannelSelection: ({ agentName }) => resolveChannelSelection(visibleInput, agentName),
    selectChannelModel: async ({ agentName, selection }) =>
      await selectChannelAgentModel({
        config: visible.read(),
        agents: input.agentService,
        agentName,
        selection,
      }),
    ...(tuiProductPolicy ? { implicitCustomProviderThinking: true } : {}),
  });
  return {
    product,
    preparation,
    modelSystem,
    modelAccessRelistLifecycle: createModelAccessRelistLifecycle(input, modelSystem),
    modelProviderApplication,
    sessionSystem,
    pinService,
    globalInstructions: input.globalInstructions,
    archiveTitleModel,
    facts,
    channelTurnAdmission,
    ...(goalOwner
      ? {
          goal: goalOwner.goal,
          goalPort: goalOwner.goalPort,
          bindGoalCronOwnerReader: goalOwner.bindGoalCronOwnerReader,
        }
      : {}),
    ...composeSystemPromptOverride(input, product, preparation, sessionSystem),
  };
}

function createRuntimeByokChecker(
  config: () => ReturnType<
    ProductionAgentProductCapabilities['preparation']['configBuilder']['config']
  >,
  getSessionSystem: () => SessionSystemOwner | undefined,
) {
  return createSessionSystemByokChecker({
    config,
    getSessionSystem,
    rootAgents: BUNNY_LIBRARY_ROOT_AGENTS,
  });
}

function createRuntimeTitlePolicy(
  input: RuntimeSessionCompositionInput,
  config: () => ReturnType<
    ProductionAgentProductCapabilities['preparation']['configBuilder']['config']
  >,
  getSessionSystem: () => SessionSystemOwner | undefined,
) {
  return createSessionTitlePolicy({
    config,
    safety: input.safety,
    readDefinition: async (id) =>
      getSessionSystem()?.repositories.sessions.getSessionAgentDefinition(id),
  });
}

/**
 * The development System Prompt override, on the Electron owner only: every
 * Turn's preparation reads the file, and the Developer Tools editor reads,
 * writes and previews it. Other owners compose nothing.
 */
function composeSystemPromptOverride(
  input: RuntimeSessionCompositionInput,
  product: ProductionAgentProductCapabilities,
  preparation: ProductionAgentPreparation,
  sessionSystem: SessionSystemOwner,
): Pick<ProductionSessionComposition, 'promptOverride'> {
  const service = initializeSystemPromptOverride({
    dataDir: input.dataDir,
    runtimeOwnerKind: input.runtimeOwnerKind,
    config: () => product.preparation.configBuilder.config(),
    coordinatorScope: coordinatorSessionScope(sessionSystem.coordinatorOwnership),
    logger: input.logger,
  });
  if (!service) return {};
  preparation.bindPromptOverride(service);
  return {
    promptOverride: {
      service,
      application: new SystemPromptOverrideApplication({
        service,
        agents: product.agents,
        preparation,
        sessions: {
          readSession: (sessionId) => sessionSystem.sessions.repository.get(sessionId),
          hasHistory: async (sessionId) =>
            (await sessionSystem.canonicalHistory.inspectActive(sessionId)).messages.length > 0,
          newConversationDefaults: () => ({
            workspaceDir: input.compatibility.workspace.defaultDirectory(),
            toolCallMode: resolveEffectivePtc(product.preparation.configBuilder.config()).mode,
          }),
        },
        ...(input.turnCapabilities ? { turnCapabilities: input.turnCapabilities } : {}),
      }),
    },
  };
}

/** Title generation for new Sessions. */
function createSessionTitleOptions(
  input: Pick<RuntimeSessionCompositionInput, 'logger' | 'metrics' | 'nowMs'>,
  owners: Parameters<typeof createProductionSessionTitleModel>[0],
): Parameters<typeof initializeSessionSystem>[0]['title'] {
  return {
    model: createProductionSessionTitleModel(owners, input.nowMs),
    // Same source as the main conversation's appLocale, so titles and replies agree.
    locale: resolveRuntimeLocale,
    ...(input.metrics
      ? {
          onOutcome: (outcome) =>
            input.metrics?.counter('session_title_generation_total', 1, { outcome }),
          onReviewOutcome: (outcome, mode) =>
            incrementMetric(input.metrics, 'session_title_review_total', 1, { outcome, mode }),
        }
      : {}),
    // Title failures stay Session-scoped diagnostics, never runtime turn failures.
    onFailure: ({ stage, sessionId, error }) =>
      input.logger.warn(
        { sessionId, stage, reason: `session_title_${stage}_failed:${describeError(error)}` },
        'session title generation failed',
      ),
  };
}

/**
 * What Session System applies without knowing who owns it: built-in Agent surface facts,
 * steered provenance, origin markers and the roots that feed the artifact library.
 */
function sessionSurfaceOptions(input: RuntimeSessionCompositionInput) {
  return {
    agentSurfaces: createBuiltinAgentSurfacePolicy({
      agents: input.agentService,
      dataDir: input.dataDir,
    }),
    steeringProjection: (queryKey: string) => ({ ...queryCollapseSteeringProjection(queryKey) }),
    originProjection: projectBunnyGreetingOrigin,
    ...(input.mainDatabaseSafeMode !== undefined
      ? { mainDatabaseSafeMode: input.mainDatabaseSafeMode }
      : {}),
    ...(input.recoverPersistedState !== undefined
      ? { recoverPersistedState: input.recoverPersistedState }
      : {}),
  };
}

/** The Session System's repositories over the Bunny store; it never holds that connection. */
function bunnyStoreRepositories(
  input: RuntimeSessionCompositionInput,
  isByokSession?: (
    sessionId?: string,
    options?: { readonly allowRootFallback?: boolean },
  ) => Promise<boolean>,
) {
  // context.md and an item's name and goal are replayed into later turns, so each is reviewed
  // before the write, under its own scene; the gates log a degraded (fail-open) review.
  const artifactLibrary = new ArtifactLibraryService(input.db, input.bunnyDb, input.dataDir, {
    rootAgents: BUNNY_LIBRARY_ROOT_AGENTS,
    storeHasData: () => input.bunnyStore.hasData(),
    ...initializeBunnySpaceReview({ review: input.safety, isByokSession }),
  });
  const metricsObserver = bunnyTaskHistoryObserver(input.runtimeOwnerKind, input.metrics, input.db);
  return {
    assignmentTasks: createAssignmentTaskRepository({
      db: input.bunnyDb,
      sessions: input.db,
      storeHasData: () => input.bunnyStore.hasData(),
      nowMs: input.nowMs,
      isSpaceAcceptingTasks: (spaceId) => artifactLibrary.isSpaceAcceptingTasks(spaceId),
      // Bunny's task events are counted in its assignment metrics and mirrored into the item ledger.
      historyWritten: (tx, events) => {
        metricsObserver?.(tx, events);
        artifactLibrary.recordTaskHistoryEvents(tx, events);
      },
    }),
    artifactLibrary,
  };
}

/** The skill catalog window logs its starts and resyncs through the builder's logger. */
function windowLogger<T>(builderLogger: T | undefined, logger: T | undefined): { logger?: T } {
  return !builderLogger && logger ? { logger } : {};
}

/** Counts the model's `skill` tool loads; the catalog window ranks descriptions by them. */
function withSkillUsageProduct(
  product: ProductionAgentProductCapabilities,
  extension: AgentExtension,
): ProductionAgentProductCapabilities {
  return { ...product, normalExtensions: [...(product.normalExtensions ?? []), extension] };
}

/** Adds the advisor tool; its owners are late-bound and both exist before any Turn runs. */
function composeAdvisorProduct(
  product: ProductionAgentProductCapabilities,
  input: Pick<RuntimeSessionCompositionInput, 'db' | 'logger' | 'nowMs'>,
  owners: {
    readonly preparation: () => ProductionAgentPreparation;
    readonly sessionSystem: () => SessionSystemOwner | undefined;
  },
): ProductionAgentProductCapabilities {
  return withAdvisorAgentProduct(product, {
    preparation: owners.preparation,
    sessions: () => {
      const owner = owners.sessionSystem();
      if (!owner) throw new Error('Session system is unavailable for the advisor tool.');
      return {
        getExecutionSnapshot: (sessionId) =>
          owner.sessions.execution.getExecutionSnapshot(sessionId),
      };
    },
    // The same Files API wiring as the Turn executor's requests.
    fileApi: createFileApiRuntime({ db: input.db, nowMs: input.nowMs, product: product.fileApi }),
    logger: input.logger,
    // 托管顾问模型和主模型一样由网关审核，这里不接本地送审。
    nowMs: input.nowMs,
  });
}

/** 已提交事实的端口；撤回时经各自的服务重开问卷、删除目标。 */
function createSessionFactPorts(
  input: RuntimeSessionCompositionInput,
  goal: GoalCapability | undefined,
): ProductionSessionComposition['facts'] {
  const observers: ((fact: SessionCommittedFact) => void)[] = [];
  const ports = createApplicationFactPorts({
    publish: input.publishGlobalEvent,
    questionnaires: { ...input.compatibility.questionnaires, reopenAfterSafetyRecall: async (req: any) => (input.compatibility.questionnaires as any).reopenAfterSafetyRecall?.(req) },
    ...(goal ? { goals: goal.service } : {}),
    logger: input.logger,
    observeSession: (fact) => {
      for (const observer of observers) observer(fact);
    },
  });
  return {
    ...ports,
    bindSessionObserver: (next) => {
      observers.push(next);
    },
  };
}

/**
 * The Turn product every Session runs on: the Goal wiring, plus the quota
 * auto-resume feed only where a Desktop-owned Runtime supplies its owner.
 */
function composeSessionProduct(
  baseProduct: ReturnType<typeof createRuntimeAgentProduct>,
  goal: GoalCapability | undefined,
  quotaAutoResume: QuotaAutoResumeTurnObserver | undefined,
): ProductionAgentProductCapabilities {
  const goalProduct = goal ? withGoalAgentProduct(baseProduct, goal) : baseProduct;
  return quotaAutoResume ? withQuotaAutoResumeProduct(goalProduct, quotaAutoResume) : goalProduct;
}

/** The model config with extension catalogs merged in, once `bind` names their source. */
function createVisibleModelConfig(config: ModelSystemConfigPort) {
  let catalog: (() => ReturnType<ModelSystemConfigPort['read']> | undefined) | undefined;
  const read = () => catalog?.() ?? config.read();
  return {
    read,
    port: { ...config, read },
    bind: (source: () => ReturnType<ModelSystemConfigPort['read']> | undefined) => {
      catalog = source;
    },
  };
}

function createSessionModelSystem(
  input: RuntimeSessionCompositionInput,
  product: ReturnType<typeof createRuntimeAgentProduct>,
) {
  return initializeModelSystem({
    config: input.modelConfig,
    resolverOptions: {
      ...product.preparation.modelResolver,
      ...(input.modelAccess ? { modelAccess: input.modelAccess } : {}),
    },
    ...(product.fileApi?.fetchImpl ? { fetchImpl: product.fileApi.fetchImpl } : {}),
    ...(input.runtimeOwnerKind === 'tui' ? { implicitCustomProviderThinking: true } : {}),
  });
}

/**
 * The product owners (Electron, the SSH app-server serving Desktop, TUI) re-read their
 * model-access providers' model lists hourly (ModelAccessRelist); other owners have none.
 */
function createModelAccessRelistLifecycle(
  input: RuntimeSessionCompositionInput,
  modelSystem: ReturnType<typeof initializeModelSystem>,
): { start(): void; close(): Promise<void> } | undefined {
  if (
    !input.modelAccess ||
    (!servesDesktopClients(input.runtimeOwnerKind) && input.runtimeOwnerKind !== 'tui')
  )
    return undefined;
  const relist = new ModelAccessRelist({
    config: input.modelConfig.read,
    refresh: (providerKey, signal) =>
      modelSystem.providers.discoverModels(`${CUSTOM_PROVIDER_ID_PREFIX}${providerKey}`, {
        modelAccess: { signal },
      }),
    usable: (providerKey) => input.modelAccess?.requests.owns(providerKey) !== false,
    warn: (fields, message) => input.logger.warn({ ...fields }, message),
  });
  let stopMigrations: (() => void) | undefined;
  const adoptMigratedEntries = async (providerKeys: readonly string[]) => {
    try {
      await modelSystem.providers.adoptModelAccessInstallations(providerKeys);
    } catch (error) {
      input.logger.warn(
        { event: 'model_access_migration_adopt_failed', error: String(error) },
        'model access provider entries were not re-pointed',
      );
    }
  };
  return {
    start: () => {
      relist.start();
      // A package split moved bindings: point their provider entries at the new installation.
      stopMigrations ??= input.modelAccess?.onCredentialsMigrated?.((providerKeys) => {
        settleInBackground(adoptMigratedEntries(providerKeys));
      });
    },
    close: () => {
      stopMigrations?.();
      stopMigrations = undefined;
      return relist.close();
    },
  };
}

/** Publishes a committed Session model write; `replacedFrom` marks a retired-model replacement. */
function modelUpdatedFactSink(facts: ReturnType<typeof createApplicationFactPorts>) {
  return (session: SessionRecord, replacedFrom?: ReplacedModelReference): void =>
    facts.session.handle({
      kind: 'model-updated',
      session,
      ...(replacedFrom ? { replacedFrom } : {}),
    });
}

function createChannelTurnAdmission(
  input: RuntimeSessionCompositionInput,
  visibleInput: RuntimeSessionCompositionInput,
  sessionSystem: SessionSystemOwner,
): ChannelTurnAdmission {
  return {
    queueSubmissionRejections: createQueueSubmissionRejections(input, sessionSystem),
    // Channel input resolves against the visible model catalog (extension catalogs included).
    resolveChannelInputModel: createChannelInputModelResolver(visibleInput, sessionSystem),
  };
}
/** Session-system facts the Runtime republishes as Global Events. */
function createRuntimeEventSinks(
  inspector: Parameters<typeof createRuntimeCompactionFactSink>[0],
  publishGlobalEvent: (event: GlobalEventInput) => void,
) {
  return {
    publishGlobalEvent,
    compactionFacts: createRuntimeCompactionFactSink(inspector, publishGlobalEvent),
    // Advisory progress while a worktree is created; the create request result stays authoritative.
    worktreeProgress: (progress: WorktreeCreationProgress) =>
      publishGlobalEvent({ type: 'workspace.worktree.progress', payload: progress }),
  };
}

function createQueueModelResolver(
  input: Pick<RuntimeSessionCompositionInput, 'agentService' | 'modelConfig'>,
  getSessionSystem: () => SessionSystemOwner | undefined,
): (
  session: QueueSessionRecord,
  model?: QueueModelOverride,
  queueInput?: QueueEnqueueInput,
  explicitModelUpdate?: boolean,
) => Promise<QueueModelOverride | undefined> {
  return async (session, model, queueInput, explicitModelUpdate) => {
    const sessionSystem = requireExecutionSessionSystem(getSessionSystem);
    const trustedRequeue = trustedFrozenChannelRequeueModel(session, queueInput);
    if (trustedRequeue) return trustedRequeue;
    if (session.sessionKind === 'channel' && (queueInput || explicitModelUpdate)) {
      return await resolveChannelAgentQueueModelAtAdmission({
        config: input.modelConfig.read(),
        agents: input.agentService,
        session,
        targetAgentId: await channelTargetAgentId(
          sessionSystem,
          session.sessionId,
          queueInput?.message.channelContext?.targetAgentId,
        ),
      });
    }
    return await freezeSessionQueueModel(input, sessionSystem, session, model);
  };
}

async function freezeSessionQueueModel(
  input: Pick<RuntimeSessionCompositionInput, 'modelConfig'>,
  sessionSystem: SessionSystemOwner,
  session: QueueSessionRecord,
  model: QueueModelOverride | undefined,
): Promise<QueueModelOverride | undefined> {
  const binding = model
    ? undefined
    : await sessionSystem.repositories.sessions.getSessionAgentDefinition(session.sessionId);
  const frozenModel =
    binding?.definition.definitionVersion === 2 ? binding.definition.model : undefined;
  // A Session without a model of its own takes one when its Turn starts; the global
  // default is not frozen into an automatic message here.
  // A root with its own model policy keeps its admission-time snapshot for this
  // message; queueing it must not persist the ordinary default onto the session.
  if (
    !bunnyRootOwnsModelDefaults(session) &&
    queuedTurnPinsSessionModel(session, model, frozenModel)
  ) {
    return undefined;
  }
  try {
    return freezeManagedQueueModel(input.modelConfig.read(), session, model, frozenModel);
  } catch (error) {
    if (error instanceof LocalModelProviderError)
      throw new QueueServiceError('model-invalid', error.message);
    throw error;
  }
}

function createChannelInputModelResolver(
  input: Pick<RuntimeSessionCompositionInput, 'agentService' | 'modelConfig'>,
  sessionSystem: SessionSystemOwner,
): ChannelTurnAdmission['resolveChannelInputModel'] {
  return async ({ sessionId, input: userInput }) => {
    const session = await sessionSystem.repositories.sessions.get(sessionId);
    if (!session || session.sessionKind !== 'channel') return undefined;
    return agentHostModelFromQueue(
      await resolveChannelAgentQueueModelAtAdmission({
        config: input.modelConfig.read(),
        agents: input.agentService,
        session,
        targetAgentId: await channelTargetAgentId(
          sessionSystem,
          sessionId,
          userInput.channelContext?.targetAgentId,
        ),
      }),
    );
  };
}

async function resolveChannelAgentQueueModelAtAdmission(
  input: Parameters<typeof resolveChannelAgentQueueModel>[0],
): Promise<QueueModelOverride> {
  try {
    return await resolveChannelAgentQueueModel(input);
  } catch (error) {
    if (error instanceof ChannelAgentModelSelectionError) {
      throw new QueueServiceError('model-invalid', error.message, error.details);
    }
    throw error;
  }
}

function requireExecutionSessionSystem(
  getSessionSystem: () => SessionSystemOwner | undefined,
): SessionSystemOwner {
  const sessionSystem = getSessionSystem();
  if (!sessionSystem) {
    throw new Error('Session model reader unavailable before composition completes');
  }
  return sessionSystem;
}

function trustedFrozenChannelRequeueModel(
  session: QueueSessionRecord,
  queueInput: QueueEnqueueInput | undefined,
): QueueModelOverride | undefined {
  if (
    session.sessionKind !== 'channel' ||
    queueInput?.queuePlacement !== 'front' ||
    queueInput.immediateSendBatch === undefined ||
    queueInput.model?.frozen !== true
  ) {
    return undefined;
  }
  return queueInput.model;
}

async function channelTargetAgentId(
  sessionSystem: SessionSystemOwner,
  sessionId: string,
  targetAgentId: string | undefined,
): Promise<string | undefined> {
  const explicitTarget = targetAgentId?.trim();
  if (explicitTarget) return explicitTarget;
  const binding = await sessionSystem.repositories.sessions.getSessionAgentDefinition(sessionId);
  return binding?.definition.definitionVersion === 2
    ? binding.definition.ownerInstanceId
    : undefined;
}

function createQueueSubmissionRejections(
  input: Pick<
    RuntimeSessionCompositionInput,
    'baseProduct' | 'formatChannelModelInvalid' | 'logger' | 'nowMs' | 'publishGlobalEvent'
  >,
  sessionSystem: SessionSystemOwner,
): QueueSubmissionRejectionDelivery {
  return createQueueSubmissionRejectionDelivery({
    messages: sessionSystem.messages.repository,
    sessions: sessionSystem.repositories.sessions,
    stream: sessionSystem.stream,
    publish: input.publishGlobalEvent,
    formatModelInvalid: input.formatChannelModelInvalid,
    onModelRejected: (event) => {
      input.logger.warn(
        {
          stage: 'model_invalid',
          sessionId: event.sessionId,
          ...(event.clientRequestId ? { clientRequestId: event.clientRequestId } : {}),
          ...(event.dedupeKey ? { dedupeKey: event.dedupeKey } : {}),
          ...(event.error.model ? { model: event.error.model } : {}),
          ...(event.error.modelSource ? { modelSource: event.error.modelSource } : {}),
          error: event.error.message,
        },
        'channel model admission rejected',
      );
    },
    onDisplayWriteFailure: (event) => reportQueueSubmissionRejectionWriteFailure(input, event),
    nowMs: input.nowMs,
  });
}

function reportQueueSubmissionRejectionWriteFailure(
  input: Pick<RuntimeSessionCompositionInput, 'baseProduct' | 'logger'>,
  event: {
    readonly sessionId: string;
    readonly clientRequestId?: string;
    readonly dedupeKey?: string;
    readonly error: unknown;
  },
): void {
  const error = describeError(event.error);
  const fields = {
    stage: 'display_write_failed',
    sessionId: event.sessionId,
    ...(event.clientRequestId ? { clientRequestId: event.clientRequestId } : {}),
    ...(event.dedupeKey ? { dedupeKey: event.dedupeKey } : {}),
    error,
  };
  input.logger.warn(fields, 'channel model rejection display write failed');
  input.baseProduct.executor.reportFailure?.(
    'channel-model-admission',
    `stage=display_write_failed;sessionId=${event.sessionId};clientRequestId=${event.clientRequestId ?? ''};dedupeKey=${event.dedupeKey ?? ''};error=${error}`,
  );
}

function createRuntimePinService(
  input: RuntimeSessionCompositionInput,
  sessionSystem: SessionSystemOwner,
): PinService {
  return initializePinService({
    db: input.db,
    // The lookup isolates one broken agent.md (AgentConfigError) per pinned
    // ref so a single invalid Agent cannot 500 the sidebar/pin aggregates;
    // see createPinnedAgentLookup for the layering rationale.
    agents: {
      get: createPinnedAgentLookup({ agentService: input.agentService, logger: input.logger }),
    },
    sessions: sessionSystem.repositories.sessions,
    projects: sessionSystem.projects.service,
    projectRepository: sessionSystem.repositories.projects,
    ...(input.compatibility.legacyMigration?.readPinnedItemsOrder
      ? { legacyOrder: input.compatibility.legacyMigration.readPinnedItemsOrder }
      : {}),
    legacyPinnedAgents: () => input.agentService.listLegacyPinnedAgentRefs(),
    nowMs: input.nowMs,
  });
}

/**
 * Binds the three Agent-model ports the Agent service needs from ModelSystem.
 *
 * Extracted from `createProductionSessionComposition` to keep that function
 * within its size budget; the binding order carries no meaning, but all three
 * must be bound before the HTTP surface accepts Agent reads or writes.
 *
 * - preview diagnostics: observability for reads that degraded silently
 * - effective resolver: best-effort preview, degrades to `undefined`
 * - candidate validator: strict save gate, rejects instead of degrading
 */
function bindAgentConfigModelPorts(ports: {
  readonly agentService: RuntimeSessionCompositionInput['agentService'];
  readonly modelConfig: RuntimeSessionCompositionInput['modelConfig'];
  readonly logger: RuntimeSessionCompositionInput['logger'];
}): void {
  // Unexpected preview failures are invisible to the user by design (the
  // Config GET still succeeds with no effective model), so this sink is the
  // only way a degraded Agent detail page can be diagnosed after the fact.
  ports.agentService.bindConfigPreviewDiagnostics((event) => {
    ports.logger.warn(
      {
        event: 'agent_config_effective_model_preview_failed',
        agent_name: event.exactOwnerName,
        stage: event.stage,
        error_name: event.errorName,
        error_message: event.errorMessage,
        ...(event.errorStack === undefined ? {} : { error_stack: event.errorStack }),
      },
      'Agent Config effective-model preview failed; returning the configuration without it',
    );
  });
  ports.agentService.bindEffectiveConfigResolver(async ({ profile, configuredModelSelection }) => {
    const selection = profile.configSelection?.model
      ? profile.configSelection
      : configuredModelSelection;
    const resolved = previewAgentModelSelection({
      config: ports.modelConfig.read(),
      sources: selection.model
        ? [
            {
              source: 'agent-config-preview',
              selection,
              requireCatalog: true,
              allowCustomProviderPrefixFallback: true,
              defaultMissingEffortOff: true,
            },
          ]
        : [],
    });
    return resolved
      ? {
          providerId: resolved.providerId,
          modelId: resolved.modelId,
          ...(resolved.effort ? { effort: resolved.effort } : {}),
          ...(resolved.contextWindow === undefined
            ? {}
            : { contextWindow: resolved.contextWindow }),
          ...(resolved.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: resolved.maxOutputTokens }),
        }
      : undefined;
  });
  // Strict counterpart of the preview resolver above. Same catalog rules and
  // the same `sources: []` fallback, but it reports *why* the selection is
  // unusable instead of degrading to `undefined`, so a save can be rejected
  // with an actionable message.
  ports.agentService.bindCandidateModelValidator(
    async ({ exactOwnerName, configuredModelSelection }) => {
      // An absent `model` is NOT an error: the Agent inherits the runtime
      // default, which is how `definitionOnly` Agents and most Custom Agents
      // are created. Passing no source lets the resolver apply that default,
      // and only a runtime with no default at all yields `undefined`.
      const sources = configuredModelSelection.model
        ? [
            {
              source: 'agent-config-save',
              selection: configuredModelSelection,
              requireCatalog: true,
              allowCustomProviderPrefixFallback: true,
              defaultMissingEffortOff: true,
            },
          ]
        : [];
      // `resolveEffectiveAgentModelSelection` returns `undefined` only for
      // MODEL_SELECTION_INCOMPLETE (nothing configured anywhere) and throws
      // `AgentModelSelectionError` when a selection is present but unusable
      // — removed model, disabled catalog entry, missing provider. Both are
      // user-fixable and become a 422; anything else is a genuine defect and
      // is deliberately left to propagate.
      try {
        const resolved = resolveEffectiveAgentModelSelection({
          config: ports.modelConfig.read(),
          sources,
        });
        if (resolved) return { ok: true };
        ports.logger.warn(
          {
            event: 'agent_config_model_rejected',
            agent_name: exactOwnerName,
            reason: 'not_configured',
            has_explicit_model: Boolean(configuredModelSelection.model),
          },
          'Rejecting Agent write: no Agent model and no runtime default are configured',
        );
        return { ok: false, reason: 'not_configured' };
      } catch (error) {
        if (!(error instanceof AgentModelSelectionError)) throw error;
        ports.logger.warn(
          {
            event: 'agent_config_model_rejected',
            agent_name: exactOwnerName,
            reason: 'unavailable',
            model: configuredModelSelection.model,
            selection_error_code: error.code,
          },
          'Rejecting Agent write: selected model cannot be resolved against the current catalog',
        );
        return { ok: false, reason: 'unavailable', detail: error.message };
      }
    },
  );
}

/** The channel Agent's effective model selection, as the model provider application reads it. */
async function resolveChannelSelection(
  input: Pick<
    Parameters<typeof createProductionSessionComposition>[0],
    'modelConfig' | 'agentService'
  >,
  agentName: string,
) {
  const selection = await previewChannelAgentModelSelection({
    config: input.modelConfig.read(),
    agents: input.agentService,
    agentName,
  });
  return selection
    ? {
        providerId: selection.providerId,
        modelId: selection.modelId,
        ...(selection.reasoning === undefined ? {} : { reasoning: selection.reasoning }),
        ...(selection.contextWindow === undefined ? {} : { contextLimit: selection.contextWindow }),
        ...(selection.effort === undefined ? {} : { effort: selection.effort }),
      }
    : undefined;
}

/** A coordinator Agent's own Session or a task a coordinator assigned, judged without a read. */
function coordinatorSessionScope(ownership: {
  standing(session: { readonly sessionId: string; readonly agentName: string }): unknown;
}): (session: { readonly sessionId: string; readonly agentName: string }) => boolean {
  return (session) => ownership.standing(session) !== undefined;
}
