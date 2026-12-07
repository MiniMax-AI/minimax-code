import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  createPtcScriptHost,
  readPtcScriptCatalog,
  renderPtcScriptCatalog,
  type PtcScriptHost,
  type PtcScriptRoots,
  type PtcSkillRootInput,
} from "@mavis/agent-tools";
import { readConfiguredSkillRoots, type LocalRuntimeConfig } from "@mavis/local-runtime";
import { logger as runtimeLogger } from "@mavis/shared/local-runtime-logging";
import {
  ManagedSkillReceipts,
  type ManagedSkillReceiptStore,
} from "@mavis/shared/local-runtime-managed-skills";
import { resolveBunnyHomeDir } from "@mavis/shared/local-runtime-paths";
import { composeBunnyUnlessUnavailable } from "./application/session/bunny-availability.js";
import {
  bindLateBunnyOwners,
  type LateBunnyPorts,
} from "./application/session/bunny-composition.js";
import { scopeCoordinatorTurnExtensions } from "./application/session/coordinator-turn-scope.js";
import { createRuntimeAssignmentExecutionExtension } from "./application/session/assignment-snapshot-product.js";
import { withAssignmentTurnSettlement } from "./application/session/assignment-turn-settlement.js";
import { createTurnAgentKindResolver } from "./application/session/turn-agent-kind.js";
import { agentHomeDirectories } from "./application/session/agent-homes.js";
import {
  bunnyMemoryRoot,
  createBunnyFirstLookupDispatchCheck,
  type BunnyFirstLookupDispatchCheck,
  createBunnyMediaDescriptionRepository,
  createBunnyRoundBudgetExtension,
} from "./service/bunny/index.js";
import { createAssignmentPermissionDecisions } from "./service/assignment/index.js";
import {
  createProtectedRootDecisions,
  readLocalPermissionMode,
  runtimeStateProtectedRoots,
} from "./service/permission/index.js";
import type { BunnyDb } from "./infra/db/bunny-store.js";
import { createMiniAppControlExtension } from "@mavis/agent-extension";
import type {
  AgentExtension,
  InternalTurnPromptReadRegistry,
} from "@mavis/agent-runtime";
import type {
  PromptSuggestionRemotePolicy,
  RunawayGuardOverride,
} from "@mavis/config";
import {
  currentBetaResolutionContext,
  getRuntimeRegion,
  isLocalSourceProvenanceEnabled,
  resolveBetaFeature,
} from "@mavis/config";
import type { RuntimeConversation } from "@mavis/conversation-contract";
import type {
  GlobalEvent,
  GlobalEventInput,
} from "@mavis/shared/global-events";
import { isOrdinaryQuestionnaireResponseOrigin } from "@mavis/shared/questionnaire";
import { createGoalBudgetSummaryExtension } from "./application/agent/goal-budget-summary-reminder.js";
import { createGoalFinalReply } from "./application/agent/goal-final-reply.js";
import {
  combineLocalTurnToolPolicyGuards,
  createGoalBudgetToolPolicyGuard,
} from "./application/agent/goal-budget-tool-policy.js";
import { createGoalVerificationTranscriptReader } from "./application/agent/goal-verification-transcript.js";
import { createRuntimeSourceReferenceExtension } from "./application/agent/source-reference-extension.js";
import {
  createQueryCollapseKeyResolver,
  type ConversationApplication,
  type UserMessageTurnDelivery,
} from "./application/conversation/index.js";
import { createRuntimeMessageDelivery } from "./application/conversation/runtime-message-delivery.js";
import {
  AgentApplication,
  AppError,
  closeRuntimeServiceOwnersAfterFailure,
  composeRuntimeGlobalEventWriter,
  createRuntimePluginHookAuthNotifier,
  createRuntimePluginHookConfig,
  createAgentSessionPorts,
  createGoalEvaluatorVerifier,
  createGoalSubagentVerifierRuntime,
  createRuntimeAgentApplication,
  createRuntimeBrowserUseComposition,
  createRuntimePluginSessionLifecycle,
  createRuntimeServicesLifecycle,
  createRuntimeSkillApplication,
  initializeApplications,
  isCommandLineRuntimeOwner,
  ModelProviderApplication,
  ownsElectronRuntimeCapabilities,
  type ForkWorktreePort,
  type GoalSubagentVerifierRuntime,
  type RuntimeApplications,
  type RuntimeSkillApplication,
} from "./application/index.js";
import { createRuntimeQueueSelection } from "./application/session/runtime-queue-selection.js";
import { createForkState } from "./application/session/conversation-fork-state.js";
import {
  createProductionConversationMutationWorkflow,
  unavailableForkWorktree,
} from "./application/session/conversation-mutation-workflow.js";
import { createMemoryRecallAdmissionPolicy } from "./application/session/memory-recall-admission.js";
import { createHostSessionMiniAppLifecycle } from "./application/session/miniapp-host.js";
import { resolvePluginServiceLogger } from "./application/session/plugin-service-logger.js";
import {
  sessionActivityFor,
  type SessionActivityApplication,
} from "./application/session/activity-application.js";
import type { LocalRuntimeApplication } from "./application/session/process-local-application-contract.js";
import { composeProcessLocalApplication } from "./application/session/process-local-composition.js";
import { initializeRuntimeServicePromptSupport } from "./application/session/runtime-prompt-support.js";
import {
  createRuntimeAgentReferenceProjection,
  createServiceWorkspace,
  resolveServicesCompatibility,
} from "./application/session/runtime-services-composition.js";
import {
  createProductionSessionComposition,
  type ProductionSessionComposition,
} from "./application/session/runtime-session-composition.js";
import { createRuntimeUserApplications } from "./application/session/runtime-user-applications.js";
import { bindTaskAgentBindingCapture } from "./application/session/task-agent-ready-inventory.js";
import {
  createSessionTurnLifecycleEvents,
  type SessionTurnLifecycleEventObserver,
} from "./application/session/turn-lifecycle-event-observer.js";
import {
  createApprovedTitleHandler,
  createConsumedSteeringHandler,
  createQueueWakeFailureReporter,
  createTurnSystemMessageDelivery,
  describeError,
  reportRootBestEffortFailure,
} from "./application/session/turn-message-delivery.js";
import type {
  V1ServiceCompatibility,
  V1ServiceFactory,
} from "./compat/v1/runtime.js";
import type { AppDb } from "./infra/db/client.js";
import type { EventBusClient } from "./infra/event-bus/index.js";
import type { RuntimeOwnerIdentity } from "./infra/runtime-owner/index.js";
import type { SchedulerClient } from "./infra/scheduler/index.js";
import {
  AgentFavorites,
  type LocalAgentService,
} from "./service/agent/index.js";
import type {
  BrowserUseService,
  BrowserUseServiceOptions,
} from "./service/browser-use/index.js";
import {
  initializeRuntimeCanvas,
  type CanvasService,
} from "./service/canvas/index.js";
import {
  initializeOptionalChannelSystem,
  LegacyCredentialMigrationReceipt,
  type ChannelSystemOwner,
} from "./service/channel-system/index.js";
import {
  initializeContentSafetyService,
  type ContentSafetyService,
} from "./service/content-safety/index.js";
import {
  createOptionalRuntimeCronTurnDelivery,
  createRuntimeCronSessionPorts,
  hasActiveCronSessionOwner,
  initializeCronService,
  type CronMetricsClient,
  type CronService,
  type CronSessionPorts,
  type CronTurnDeliveryPort,
  type InitializedCronService,
} from "./service/cron/index.js";
import {
  createRuntimeInspector,
  type ComposedInspector,
} from "./service/llm-context-inspector/index.js";
import {
  initializeMcpServiceWithOAuth,
  pluginMcpAuthDependencies,
  type InitializedMcpService,
  type McpAuthFacade,
  type McpSettingsService,
} from "./service/mcp/index.js";
import {
  composeMiniAppRuntimeCapability,
  createDeferredRuntimeOwnersLifecycle,
  resolveRuntimeMiniAppOptions,
  type RuntimeMiniAppServiceOptions,
  type RuntimeMiniAppServices,
} from "./service/miniapp/index.js";
import {
  createLocalModelSystemConfigPort,
  ModelFavoritesPreference,
  resolveLocalRuntimeModelKey,
  type ModelSystemOwner,
} from "./service/model-system/index.js";
import type { PinService } from "./service/pin/index.js";
import {
  bindConversationMutationPlanState,
  createPlanEntryReaders,
  createPlanEntrySubmissionPreparation,
  initializePlanService,
  type PlanService,
} from "./service/plan/index.js";
import {
  createPluginNameReservations,
  initializePluginService,
  SkillEnabledState,
  type InitializedPluginService,
  type PluginServiceLogger,
} from "./service/plugin-system/index.js";
import {
  bindRuntimeServicePromptLifecycle,
  createRuntimePromptAuthNotifier,
  withRuntimePromptSupportRollback,
  type LocalPromptFileReader,
  type RuntimePromptSupport,
} from "./service/prompt-config/index.js";
import {
  composeLocalSandboxService,
  type DeferredLocalSandboxBashOperationsFactory,
  type LocalSandboxService,
} from "./service/sandbox/index.js";
import {
  BUNNY_DATABASE_DIR,
  BUNNY_TRASH_DIR,
  ComposerSendBehaviorPreference,
  createCoordinatorRoster,
  initializeSessionApplicationSystem,
  sessionIsCoordinator,
  type CoordinatorRoster,
  type InitializedSessionApplicationSystem,
  type SessionLifecycleService,
  type SessionSystemOwner,
} from "./service/session-system/index.js";
import {
  AgentHostTurnCapabilityLifecycle,
  CliSunsetNotice,
  combineAgentEventObservers,
  composeTurnAdmissionPolicies,
  composeTurnSubmissionPreparations,
  createGoalTurnSubmissionPreparation,
  createLocalAgentHost,
  createSessionLLMRetryEventObserver,
  contextResetSessions,
  normalizePtcScriptSpecifier,
  report,
  requireHarnessHistory,
  type HarnessPluginHookConfig,
  type LocalAgentHostComposition,
  type PtcScriptCatalogInjection,
  type PtcScriptCatalogLoader,
  type PtcSessionStore,
  type PtcSessionStoreLogger,
  GlobalInstructions,
  hasPriorityUserQueueItem,
  initializeTurnSystem,
  readLocalInstructionSources,
  requireAgentRuntime,
  requireTurnSystem,
  type ToolResultCompactionConfig,
  type TurnSystemOwner,
  type SystemPromptOverrides,
} from "./service/turn-system/index.js";
import { composeV1Conversation } from "./service/v1-conversation-compat/index.js";
import type { WorkspaceSystem } from "./service/workspace/index.js";

export {
  createRuntimeAgentComposition,
  type AgentCutoverLogEvent,
  type AgentRuntimeOwner,
  type LegacyCustomAgentMaterializationEvent,
  type LegacyIdentityDetachEvent,
} from "./service/agent/index.js";
export {
  createDeferredLocalSandboxBashOperationsFactory,
  type DeferredLocalSandboxBashOperationsFactory,
} from "./service/sandbox/index.js";
export interface RuntimeServices extends RuntimeMiniAppServices {
  readonly bunny?: any;
  readonly worklines?: any;
  readonly assignments?: any;
  /** V2 Agent owner and cross-capability Agent workflows. */
  readonly agent: AgentApplication;
  readonly safety: ContentSafetyService;
  readonly canvas: CanvasService;
  /** Electron-only scheduled execution capability; absent on embedded CLI. */
  readonly cron?: CronService;
  readonly cronDelivery?: CronTurnDeliveryPort;
  readonly globalEvents: Pick<EventBusClient<GlobalEvent>, "subscribe">;
  /** V1-owned Git implementation exposed through the V2 Desktop controller. */
  readonly managedWorktrees: V1ServiceCompatibility["managedWorktrees"];
  /** One V2 Workspace owner for Git and HTML previews. */
  readonly workspace: WorkspaceSystem;
  readonly sessionSystem: SessionSystemOwner;
  readonly pinService: PinService;
  readonly globalInstructions: GlobalInstructions;
  readonly agentFavorites: AgentFavorites;
  readonly composerSendBehavior: ComposerSendBehaviorPreference;
  /** Electron-only channel feedback capability; absent on embedded CLI. */
  readonly channelSystem?: ChannelSystemOwner;
  readonly turnSystem: TurnSystemOwner;
  /** V2-owned Browser Use policy, per-Session state, tools, and UI context. */
  readonly browserUse: BrowserUseService;
  /** Application use cases consumed by generated Desktop HTTP controllers. */
  readonly conversation: ConversationApplication;
  /** Required production Session/Queue/Project use cases. */
  readonly applications: RuntimeApplications;
  /** Process-local product surface implemented by the v2 owner. */
  readonly application: LocalRuntimeApplication;
  readonly sessionActivity?: SessionActivityApplication;
  readonly plugin: InitializedPluginService["plugin"];
  readonly mcp: McpSettingsService;
  readonly mcpRuntime: InitializedMcpService["runtime"];
  readonly mcpAuth?: McpAuthFacade;
  readonly modelSystem: ModelSystemOwner;
  readonly modelProviderApplication: ModelProviderApplication;
  readonly skill: RuntimeSkillApplication;
  readonly sandbox: LocalSandboxService;
  /** Development-only LLM Context Inspector; absent when the build hides it. */
  readonly llmContextInspector?: ComposedInspector["service"];
  notifyAuthContextChanged(
    authState?: "pending" | "authenticated" | "logged_out",
  ): void | Promise<void>;
  /** True after builtins are durably ensured and legacy custom materialization has settled. */
  readonly builtinAgentDefinitionsReady: Promise<boolean>;
  /** Completes service recovery after shared background infrastructure starts. */
  ready(): Promise<void>;
  close(): Promise<void>;
}
export interface RuntimeServicesTestOverrides {
  readonly cron?: {
    readonly sessionPorts?: CronSessionPorts;
    readonly turnDelivery?: CronTurnDeliveryPort;
  };
  /** @internal Read-only observation seam for native AgentHost capability integration tests. */
  readonly inspectTurnCapabilities?: (
    lifecycle: AgentHostTurnCapabilityLifecycle,
  ) => void;
  readonly sandbox?: {
    readonly descriptors?: Parameters<
      typeof composeLocalSandboxService
    >[0]["sandboxDescriptors"];
  };
}
export interface CreateRuntimeServicesOptions
  extends RuntimeMiniAppServiceOptions {
  readonly db: AppDb;
  readonly logger?: PluginServiceLogger;
  readonly scheduler?: SchedulerClient;
  readonly metrics?: CronMetricsClient & {
    gauge?(name: string, value: number, labels?: Record<string, string>): void;
  };
  readonly eventBus: EventBusClient<GlobalEvent>;
  readonly compatibility: V1ServiceCompatibility | V1ServiceFactory;
  /** Raw product Browser provider. Policy and composition remain entirely V2-owned. */
  readonly browserUse?: Pick<
    BrowserUseServiceOptions,
    "adapter" | "toolExposure"
  >;
  /** Prepared before V1 construction in production; omission is a test-only convenience. */
  readonly prepared?: PreparedRuntimeServices;
  /** AgentRuntimeOwner creates and closes this service outside the graph. */
  readonly agentService: LocalAgentService;
  /** Shared encrypted-template cache created by AgentRuntimeOwner. */
  readonly promptFileReader?: LocalPromptFileReader;
  /** Infrastructure-owned Git capability injected by the runtime composition boundary. */
  readonly forkWorktree?: ForkWorktreePort;
  readonly dataDir: string;
  readonly configSource?: "default" | "explicit";
  readonly nowMs?: () => number;
  readonly recoverPersistedState?: boolean;
  /** Composition owner mode; CLI omits Electron-only capabilities. */
  readonly runtimeOwnerKind?: string;
  /** Electron-owned fixed key for encrypted Desktop Prompt bundles. */
  readonly promptConfigKey?: Uint8Array;
  /** Client capability ceiling; omitted owners retain the shared legacy surface. */
  readonly capabilityProfile?: "cli";
  /** Launch-scoped main-Agent prompt overrides; process memory only. */
  readonly systemPromptOverrides?: SystemPromptOverrides;
  /** Electron owns greeting dispatch; embedded CLI only seeds V2 Agent/Root rows. */
  readonly greetingEnabled?: boolean;
  /** Live optional Runaway Guard override injected by the owning product. */
  readonly getRunawayGuardConfig?: () => RunawayGuardOverride | undefined;
  /** Live remote rollout policy for the next-message suggestion. */
  readonly getPromptSuggestionPolicy?: () => PromptSuggestionRemotePolicy | undefined;
  /** See `CreateLocalRuntimeHostOptions.promptSuggestionSurface`. */
  readonly promptSuggestionSurface?: boolean;
  /** True when the owning surface renders mid-stream recovery as two assistant messages. */
  readonly partialStreamRecoverySurface?: boolean;
  /** Live ToolResult compaction thresholds injected by the owning product. */
  readonly getToolResultCompactionConfig?: () =>
    | ToolResultCompactionConfig
    | undefined;
  readonly runtimeOwnerIdentity: RuntimeOwnerIdentity;
  readonly sandboxOperationsFactory?: DeferredLocalSandboxBashOperationsFactory;
  readonly sandboxConfig?: Parameters<
    typeof composeLocalSandboxService
  >[0]["sandboxConfig"];
  readonly overrides?: RuntimeServicesTestOverrides;
}
type ResolvedCreateRuntimeServicesOptions = Omit<
  CreateRuntimeServicesOptions,
  "compatibility"
> & {
  readonly compatibility: V1ServiceCompatibility;
};

export interface RuntimePtcStoreBinding {
  bind(store: PtcSessionStore | undefined): void;
  notifyContextReset(sessionId: string): void;
  readonly forkState: {
    copySession(input: {
      readonly sourceSessionId: string;
      readonly targetSessionId: string;
      readonly throughAssistantMessageId?: string;
    }): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
  };
}

export interface PreparedRuntimeServices {
  readonly ptcStoreBinding: RuntimePtcStoreBinding;
  readonly skillEnabledState: SkillEnabledState;
  readonly legacyCredentialMigrationReceipt: LegacyCredentialMigrationReceipt;
  readonly cliSunsetNotice: CliSunsetNotice;
  readonly v1: {
    readonly skillEnabledState: SkillEnabledState;
    readonly runLegacyImCredentialMigration: LegacyCredentialMigrationReceipt["run"];
    readonly cliSunsetNotice: CliSunsetNotice;
  };
}

export function prepareRuntimeServices(options: {
  readonly db: AppDb;
  readonly runtimeOwnerKind?: string;
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}): PreparedRuntimeServices {
  const ptcStoreBinding = createRuntimePtcStoreBinding(options.logger);
  const skillEnabledState = new SkillEnabledState(options.db);
  const legacyCredentialMigrationReceipt = new LegacyCredentialMigrationReceipt(
    options.db,
  );
  const cliSunsetNotice = new CliSunsetNotice(options.db);
  return {
    ptcStoreBinding,
    skillEnabledState,
    legacyCredentialMigrationReceipt,
    cliSunsetNotice,
    v1: {
      skillEnabledState,
      runLegacyImCredentialMigration: (action) =>
        legacyCredentialMigrationReceipt.run(action),
      cliSunsetNotice,
    },
  };
}
interface RuntimeServiceState {
  closed: boolean;
  /** Bound after owner initialization; greeting events remain best-effort until then. */
  agentApplication?: AgentApplication;
}

interface InitializedRuntimeServiceOwners {
  readonly plan: PlanService;
  readonly turnSystem: TurnSystemOwner;
  /** Electron-only scheduled execution capability; absent on embedded CLI. */
  readonly cron: InitializedCronService | undefined;
  readonly plugin: ReturnType<typeof initializePluginService>;
  readonly miniAppComposition: RuntimeMiniAppComposition;
  readonly mcp: InitializedMcpService;
  readonly agentApplication: AgentApplication;
  readonly runtimeConversation: RuntimeConversation;
  readonly applications: RuntimeApplications;
  readonly sessionApplications: InitializedSessionApplicationSystem;
}

type RuntimeMiniAppComposition = Awaited<
  ReturnType<typeof composeMiniAppRuntimeCapability>
>;

/**
 * Builds SessionSystem, the Plugin service, optional Channel/Cron owner
 * capabilities, AgentHost, and TurnSystem over that graph.
 */
export async function createRuntimeServices(
  creation: CreateRuntimeServicesOptions,
): Promise<RuntimeServices> {
  const compatibility = resolveServicesCompatibility(creation.compatibility);
  const options: ResolvedCreateRuntimeServicesOptions = {
    ...creation,
    compatibility,
  };
  const browserUseComposition = createRuntimeBrowserUseComposition(options);
  const prepared = options.prepared ?? prepareRuntimeServices(options);
  const optionsWithPrepared: ResolvedCreateRuntimeServicesOptions = {
    ...options,
    prepared,
  };
  const nowMs = options.nowMs ?? Date.now;
  const processStartedAtMs = nowMs();
  const ownerLifecycle = createDeferredRuntimeOwnersLifecycle();
  const skillReceipts = new ManagedSkillReceipts();
  const state: RuntimeServiceState = { closed: false };
  const sandbox = initializeRuntimeSandbox(options);
  const { bindSessionSystem, inspector } =
    await createRuntimeInspector(options);
  const writeGlobalEvent = createServiceGlobalEventWriter(
    { ...options, ptcStoreBinding: prepared.ptcStoreBinding },
    state,
    browserUseComposition.service,
    sandbox,
  );
  const workspace = createServiceWorkspace(writeGlobalEvent);
  const turnCapabilities = new AgentHostTurnCapabilityLifecycle();
  options.overrides?.inspectTurnCapabilities?.(turnCapabilities);
  const safety = initializeContentSafetyService({
    review: options.compatibility.safety.review,
  });
  const globalInstructions = new GlobalInstructions(options.dataDir);
  const promptSupport = await initializeRuntimeServicePromptSupport({
    ...options,
    promptConfig: options.compatibility.promptConfig,
    plugin: options.compatibility.plugin,
  });
  const { promptConfig, promptSnapshots, internalTurnPromptReads } =
    promptSupport;
  const agentSessionPorts = createAgentSessionPorts(options.agentService);
  const serviceLogger = resolvePluginServiceLogger(options.logger);
  const readAgentHostConfig =
    options.compatibility.agentHost.preparation.configBuilder.config;
  const coordinatorRoster = await readRuntimeCoordinatorRoster(
    options.agentService,
    serviceLogger,
  );
  let productionSessionComposition: ProductionSessionComposition;
  try {
    productionSessionComposition = createProductionSessionComposition({
      ...options,
      baseProduct: options.compatibility.agentHost,
      compatibility: options.compatibility.sessionV2,
      refreshOfficialModels:
        options.compatibility.modelProvider?.refreshOfficialModels,
      safety,
      logger: serviceLogger,
      nowMs,
      publishGlobalEvent: writeGlobalEvent,
      agentSessionPorts,
      coordinatorRoster,
      modelConfig: createLocalModelSystemConfigPort(readAgentHostConfig),
      agentReferenceProjection: createRuntimeAgentReferenceProjection(
        options.compatibility,
        options.agentService,
        serviceLogger,
      ),
      inspector,
      internalTurnPromptReads,
      miniappAvailable: resolveRuntimeMiniAppOptions(options) !== undefined,
      browserUse: browserUseComposition.service,
      promptSnapshots,
      globalInstructions,
    });
  } catch (error) {
    coordinatorRoster.close?.();
    throw error;
  }
  bindSessionSystem(productionSessionComposition.sessionSystem);
  const {
    bunnyStore,
    bunnyDb,
    product,
    preparation,
    modelSystem,
    modelProviderApplication,
    sessionSystem,
    pinService,
    archiveTitleModel,
    facts,
  } = productionSessionComposition;
  const lateBunny = bindLateBunnyOwners(sessionSystem.coordinatorOwnership, {
    metrics: options.metrics,
    nowMs,
    trajectory: product.runner?.evalReporterFactory,
  });
  const { planEntryEnabled, agentPlanEntryEnabled } = createPlanEntryReaders(
    product.preparation.configBuilder.config,
  );
  const canvas = initializeRuntimeCanvas(options, sessionSystem);
  const promptBoundOwners = await initializePromptBoundRuntimeServiceOwners({
    ...lateBunny.ports,
    bunnyDb,
    skillReceipts,
    options: optionsWithPrepared,
    processStartedAtMs,
    product,
    preparation,
    sessionSystem,
    pinService,
    canvas,
    archiveTitleModel,
    facts,
    safety,
    turnCapabilities,
    agentSessionPorts,
    agentService: options.agentService,
    internalTurnPromptReads,
    writeGlobalEvent,
    nowMs,
    enableCron: ownsElectronRuntimeCapabilities(options.runtimeOwnerKind),
    runtimeOwnerIdentity: options.runtimeOwnerIdentity,
    planEntryEnabled,
    agentPlanEntryEnabled,
    inspector,
    promptSupport,
    enableChannel: ownsElectronRuntimeCapabilities(options.runtimeOwnerKind),
    readyOwners: ownerLifecycle.ready,
    closeOwners: ownerLifecycle.close,
  });
  const { channelSystem, owners, queryCollapseKeys } = promptBoundOwners;
  state.agentApplication = owners.agentApplication;
  const { conversation, skill } = createRuntimeUserApplications({
    options,
    owners,
    sessionSystem,
    queryCollapseKeys,
    agentSessionPorts,
    nowMs,
    createSkillApplication: createRuntimeSkillApplication,
  });
  const application = composeProcessLocalApplication({
    eventBus: options.eventBus,
    usageCommits: sessionSystem.usage.commits,
    compatibility: options.compatibility,
    listRuntimeSkills: (request) => skill.listRuntimeSkills(request),
    plugins: owners.plugin.plugin,
    pluginControl: owners.plugin,
    miniApp: owners.miniAppComposition.services.miniApp,
    planEntryEnabled,
    sessionReports: sessionSystem.reporting,
    instructions: {
      listSources: (input) =>
        readLocalInstructionSources({ ...input, dataDir: options.dataDir }),
    },
    mcp: owners.mcp.public,
    ...(owners.mcp.auth ? { mcpAuth: owners.mcp.auth } : {}),
    pluginHookSessions: {
      markNextSessionStart: (sessionId, source) =>
        owners.turnSystem.pluginHooks?.markNextSessionStart(sessionId, source),
      abortSessionTurn: async (sessionId) => {
        await owners.turnSystem.pluginHooks?.abortSessionTurn(sessionId, (targetSessionId: string) =>
          owners.turnSystem.turns.abort({ sessionId: targetSessionId, reason: "user" }),
        );
      },
      endSession: async (sessionId, reason) => {
        await owners.turnSystem.pluginHooks?.endSession(sessionId, reason, owners.plugin.enabledHookPluginNames());
      },
    },
    modelProvider: {
      application: modelProviderApplication,
      providers: modelSystem.providers,
      listProviderPresets: modelSystem.listProviderPresets,
      oauth: modelSystem.oauth,
      favorites: new ModelFavoritesPreference(options.db),
    },
  });
  if (owners.cron)
    options.compatibility.cron.bindAgentCleanup(owners.cron.service);
  const cronDelivery = createOptionalCronDelivery(
    owners.cron,
    options,
    owners.turnSystem,
    product,
  );
  const lifecycle = createRuntimeServicesLifecycle({
    recoverPersistedState: options.recoverPersistedState,
    state,
    bindGlobalEventPublisher: () =>
      options.compatibility.events.bindPublisher(writeGlobalEvent),
    reportFailure: options.compatibility.agentHost.executor.reportFailure,
    bindConversation: () =>
      options.compatibility.conversation.bind(owners.runtimeConversation),
    recoverQuestionnaires: async () =>
      void (await options.compatibility.questionnaires
        .createService()
        .recoverOnStartup()),
    shutdownConversation: () => options.compatibility.conversation.shutdown(),
    disposePluginHookSessions: async () => { await owners.turnSystem.closeHarness?.(); },
    sessionSystem,
    workspaceGit: workspace.git,
    workspaceHtmlPreview: workspace.htmlPreview,
    sandbox,
    closeBrowserUse: browserUseComposition.close,
    ...owners,
  });
  const notifyAuthContextChanged = createRuntimePluginHookAuthNotifier({
    plugin: owners.plugin,
    turnSystem: owners.turnSystem,
  });
  const bunny = composeBunnyUnlessUnavailable(
    {
      options: {
        ...options,
        bunnyStore,
        bunnyDb,
        userInputTurns: lateBunny.userInputTurns,
        mayCoordinate: lateBunny.mayCoordinate,
        backgroundTasks: undefined as any,
        bindClosedTaskBackgroundRoute: () => {},
      } as any,
      sessionSystem,
      owners: owners as any,
      product,
      preparation,
      nowMs,
      bunnyState: lateBunny.state,
      safety,
      listModels: () => modelProviderApplication.list(),
    },
    { bindSaveInterceptor: () => {} },
    async () => {
      await owners.miniAppComposition.close();
      bunnyStore.close();
    },
    lateBunny.bind,
  );
  const recovery = bunny.recovery(lifecycle);
  const promptLifecycle = bindRuntimeServicePromptLifecycle({
    compatibility: options.compatibility,
    support: promptSupport,
    lifecycle,
  });
  ownerLifecycle.bind(promptLifecycle);
  let readyPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  return {
    agent: owners.agentApplication,
    safety,
    canvas,
    cron: owners.cron?.service,
    ...(cronDelivery ? { cronDelivery } : {}),
    globalEvents: createRuntimeGlobalEventSubscription(options.eventBus),
    managedWorktrees: options.compatibility.managedWorktrees,
    workspace,
    sessionSystem,
    pinService,
    globalInstructions,
    agentFavorites: new AgentFavorites(options.db, options.agentService),
    composerSendBehavior: new ComposerSendBehaviorPreference(options.db),
    ...(channelSystem ? { channelSystem } : {}),
    turnSystem: owners.turnSystem,
    browserUse: browserUseComposition.service,
    conversation,
    applications: owners.applications,
    application,
    ...sessionActivityFor({
      sessionSystem,
      owners,
      application,
      goalPort: options.compatibility.sessionV2.goals,
      nowMs,
    }),
    plugin: owners.plugin.plugin,
    mcp: owners.mcp.service,
    mcpRuntime: owners.mcp.runtime,
    ...(owners.mcp.auth ? { mcpAuth: owners.mcp.auth } : {}),
    modelSystem,
    modelProviderApplication,
    skill,
    sandbox,
    ...(inspector ? { llmContextInspector: inspector.service } : {}),
    ...owners.miniAppComposition.services,
    notifyAuthContextChanged: createRuntimePromptAuthNotifier(
      notifyAuthContextChanged,
      promptConfig,
    ),
    builtinAgentDefinitionsReady: lifecycle.builtinAgentDefinitionsReady,
    ...(bunny.services as any),
    ready: () => {
      readyPromise ??= (async () => {
        await lifecycle.ready();
        await bunny.ready();
        await recovery.startStartupRecovery();
        if (options.recoverPersistedState !== false) {
          await bunny.recoverAssignments(new AbortController().signal);
        }
      })();
      return readyPromise;
    },
    close: () => {
      closePromise ??= (async () => {
        await recovery.close();
        bunnyStore.close();
      })();
      return closePromise;
    },
  };
}

function createRuntimeGlobalEventSubscription(
  eventBus: EventBusClient<GlobalEvent>,
): Pick<EventBusClient<GlobalEvent>, "subscribe"> {
  return { subscribe: (subscriber) => eventBus.subscribe(subscriber) };
}

function createServiceGlobalEventWriter(
  options: CreateRuntimeServicesOptions & {
    readonly ptcStoreBinding?: RuntimePtcStoreBinding;
  },
  state: RuntimeServiceState,
  browserUse: BrowserUseService,
  sandbox: LocalSandboxService,
) {
  return composeRuntimeGlobalEventWriter({
    isClosed: () => state.closed,
    nowMs: options.nowMs ?? Date.now,
    notifyContextReset: (sessionId) => {
      browserUse.notifyContextReset(sessionId);
      options.ptcStoreBinding?.notifyContextReset(sessionId);
    },
    notifySessionDeleted: (sessionId) => browserUse.clearSession(sessionId),
    notifyGreetingTurnTerminal: (turnId, status) =>
      state.agentApplication?.notifyGreetingTurnTerminal?.(turnId, status),
    observeTurn: (input) => sandbox.observeTurn(input),
    write: (event) => options.eventBus.write(event),
  });
}

function planFailureReporter(
  product: ProductionSessionComposition['product'],
  stage: 'lifecycle-reconcile' | 'review-fallback',
): (error: unknown) => void {
  return (error) => {
    product.executor.reportFailure?.(
      'plan-lifecycle',
      `owner=plan;stage=${stage};error=${describeError(error)}`,
    );
  };
}

async function initializeRuntimeServiceOwners(
  input: RuntimeServiceOwnerInitializationInput,
): Promise<InitializedRuntimeServiceOwners> {
  const pluginLogger = resolvePluginServiceLogger(input.options.logger);
  let plugin: ReturnType<typeof initializePluginService> | undefined;
  let mcp: InitializedMcpService | undefined;
  let turnSystem: TurnSystemOwner | undefined;
  let cron: InitializedCronService | undefined;
  let miniAppComposition: RuntimeMiniAppComposition | undefined;
  let resumeSessionDeletion: ((sessionId: string) => Promise<void>) | undefined;
  try {
    mcp = initializeMcpServiceWithOAuth({
      ...input.options.compatibility.mcp,
      dataDir: input.options.dataDir,
      nowMs: input.nowMs,
      metrics: input.options.metrics,
    });
    const mcpRuntime = mcp.runtime;
    plugin = initializePluginService(
      {
        ...input.options.compatibility.plugin,
        ...pluginMcpAuthDependencies(mcp),
        mcp: mcpRuntime,
        listReservations: createPluginNameReservations(
          input.options.compatibility.plugin.skill,
          mcpRuntime,
        ),
        database: input.options.db,
        logger: pluginLogger,
      },
      input.turnCapabilities,
      (pluginName) => turnSystem?.pluginHooks?.deactivatePlugin(pluginName),
    );
    const pluginHooks = createRuntimePluginHookConfig(input, plugin, () => turnSystem);
    if (plugin.mcpAuthPort) mcp.bindPluginAuthPort(plugin.mcpAuthPort);
    bindTaskAgentBindingCapture(input as any, { plugin, mcp }, pluginLogger);
    miniAppComposition = await composeMiniAppRuntimeCapability({
      options: resolveRuntimeMiniAppOptions(input.options),
      db: input.options.db,
      dataDir: input.options.dataDir,
      nowMs: input.nowMs,
      plugin,
      readyOwners: input.readyOwners,
      closeOwners: input.closeOwners,
    });
    const miniAppLifecycle = createHostSessionMiniAppLifecycle({
      plugins: plugin,
      supervisor: miniAppComposition.services.miniApp,
      sessions: input.sessionSystem.sessions.repository,
      surface: input.options.compatibility.miniAppSurface,
      logger: pluginLogger,
    });
    const miniAppExtensions = miniAppLifecycle
      ? [createMiniAppControlExtension(miniAppLifecycle)]
      : [];
    const plan = initializePlanService({
      db: input.options.db,
      modes: input.sessionSystem.sessions.interactionMode,
      documents: input.sessionSystem.planDocuments,
      questionnaires: input.options.compatibility.questionnaires,
      queue: input.sessionSystem.queue.committed,
      receipts: {
        findReceipt: (turnId) =>
          requireTurnSystem(turnSystem).receipts.findReceipt(turnId),
      },
      dispatchQueue: (sessionId) =>
        requireTurnSystem(turnSystem).turns.dispatchQueue(sessionId),
      entryEnabled: input.planEntryEnabled,
      agentEntryEnabled: input.agentPlanEntryEnabled,
      reportFailure: planFailureReporter(input.product, 'lifecycle-reconcile'),
      reportReviewFallbackFailure: planFailureReporter(input.product, 'review-fallback'),
      nowMs: input.nowMs,
    });
    bindConversationMutationPlanState({
      mutationState: input.sessionSystem.conversationMutationState,
      modes: input.sessionSystem.sessions.interactionMode,
      lifecycleFence: plan.lifecycleFence,
    });
    const subagentVerification = createGoalSubagentVerifierRuntime({
      createExecution: (registry) =>
        input.options.compatibility.sessionV2.goals.createSubagentExecution?.(
          registry,
        ),
      config: input.product.preparation.configBuilder.config,
      nowMs: input.nowMs,
    });
    turnSystem = await initializeRuntimeTurnSystem(input, {
      pluginHooks: pluginHooks.harness,
      plan,
      planEntryEnabled: input.planEntryEnabled,
      normalExtensions: miniAppExtensions,
      resumeSessionDeletion: (sessionId) => {
        if (!resumeSessionDeletion) {
          throw new Error(
            `Session deletion recovery is not bound: ${sessionId}`,
          );
        }
        return resumeSessionDeletion(sessionId);
      },
      disposeMcpSession: (sessionId) => mcpRuntime.disposeSession(sessionId),
      goalVerifierExtension: subagentVerification.extension,
      goalVerifierOutputTokenCap: subagentVerification.outputTokenCap,
    });
    const sessionApplications = await initializeSessionApplications(
      input,
      turnSystem,
      plugin,
      (sessionId) => cron?.isSessionOwnedByDefinition(sessionId) ?? false,
    );
    cron = input.enableCron
      ? initializeRuntimeCron(
          input,
          turnSystem,
          sessionApplications.applications,
          sessionApplications.sessionApplications.session.lifecycle,
        )
      : undefined;
    input.options.compatibility.sessionV2.goals.bindAutomationOwnerConflictReader?.(
      (sessionId) =>
        cron ? hasActiveCronSessionOwner(cron.service, sessionId) : false,
    );
    resumeSessionDeletion = (sessionId) =>
      sessionApplications.applications.session.lifecycle.deleteSessionById(
        sessionId,
      );
    const evaluatorVerifier = createGoalEvaluatorVerifier({
      tuiProductPolicy: input.options.runtimeOwnerKind === "tui",
      sessions: input.sessionSystem.sessions.execution,
      agents: input.product.agents,
      preparation: input.preparation,
      config: input.product.preparation.configBuilder.config,
      nowMs: input.nowMs,
    });
    input.options.compatibility.sessionV2.goals.bindVerifier?.(
      {
        dispatch: (attempt, signal) =>
          attempt.backend === "subagent"
            ? subagentVerification.verifier.dispatch(attempt, signal)
            : evaluatorVerifier.dispatch(attempt, signal),
      },
      createGoalVerificationTranscriptReader(
        input.sessionSystem.canonicalHistory,
      ),
    );
    return {
      plan,
      turnSystem,
      cron,
      plugin,
      miniAppComposition,
      mcp,
      agentApplication: sessionApplications.agentApplication,
      runtimeConversation: sessionApplications.runtimeConversation,
      applications: sessionApplications.applications,
      sessionApplications: sessionApplications.sessionApplications,
    };
  } catch (error) {
    input.options.compatibility.conversation.fail(error);
    await closeRuntimeServiceOwnersAfterFailure({
      cron,
      turnSystem,
      plugin,
      mcp,
      sessionSystem: input.sessionSystem,
      miniApp: miniAppComposition?.services.miniApp,
    });
    throw error;
  }
}

type PromptBoundRuntimeServiceOwnerInput = Omit<
  RuntimeServiceOwnerInitializationInput,
  "channelSystem" | "messageDelivery" | "turnLifecycleEvents"
> & {
  readonly promptSupport: RuntimePromptSupport;
  readonly enableChannel: boolean;
};

async function initializePromptBoundRuntimeServiceOwners(
  input: PromptBoundRuntimeServiceOwnerInput,
): Promise<{
  readonly channelSystem: ChannelSystemOwner | undefined;
  readonly owners: InitializedRuntimeServiceOwners;
  readonly queryCollapseKeys: ReturnType<typeof createQueryCollapseKeyResolver>;
}> {
  return withRuntimePromptSupportRollback(input.promptSupport, async () => {
    const channelSystem = initializeOptionalChannelSystem(input.enableChannel, {
      messages: input.sessionSystem.messages.repository,
      sessions: input.sessionSystem.sessions.repository,
      product: input.options.compatibility.channel,
    });
    const queryCollapseKeys = createQueryCollapseKeyResolver({
      state: input.sessionSystem.queryCollapse.state,
      messages: input.sessionSystem.messages.repository,
      getGoalBySession:
        input.options.compatibility.sessionV2.goals.getBySession,
    });
    const messageDelivery = createRuntimeMessageDelivery(
      input.sessionSystem,
      channelSystem,
      queryCollapseKeys,
    );
    const turnLifecycleEvents = createSessionTurnLifecycleEvents({
      sessions: input.sessionSystem.sessions.repository,
      publish: input.writeGlobalEvent,
      terminalMemory: input.product.terminalMemory,
      captureAfterTurn: async () => undefined,
      goals: {
        goalIdForTurn: () => undefined,
        takeDetachedTurn: () => false,
      },
      terminals: [input.bunnyTurnSilence],
    });
    const owners = await initializeRuntimeServiceOwners({
      ...input,
      channelSystem,
      messageDelivery,
      turnLifecycleEvents,
    });
    return { channelSystem, owners, queryCollapseKeys };
  });
}

interface RuntimeServiceOwnerInitializationInput
  extends Pick<RuntimeServices, "canvas">,
    LateBunnyPorts {
  readonly bunnyDb: BunnyDb;
  readonly options: ResolvedCreateRuntimeServicesOptions;
  readonly processStartedAtMs: number;
  readonly product: ProductionSessionComposition["product"];
  readonly preparation: ProductionSessionComposition["preparation"];
  readonly sessionSystem: SessionSystemOwner;
  readonly pinService: PinService;
  readonly archiveTitleModel: ProductionSessionComposition["archiveTitleModel"];
  readonly facts: ProductionSessionComposition["facts"];
  readonly safety: ContentSafetyService;
  /** Electron-only channel feedback capability; absent on embedded CLI. */
  readonly channelSystem: ChannelSystemOwner | undefined;
  readonly messageDelivery: UserMessageTurnDelivery;
  readonly turnLifecycleEvents: SessionTurnLifecycleEventObserver;
  readonly turnCapabilities: AgentHostTurnCapabilityLifecycle;
  readonly agentSessionPorts: ReturnType<typeof createAgentSessionPorts>;
  readonly agentService: LocalAgentService;
  readonly internalTurnPromptReads: InternalTurnPromptReadRegistry;
  readonly writeGlobalEvent: (event: GlobalEventInput) => void;
  readonly nowMs: () => number;
  readonly enableCron: boolean;
  readonly runtimeOwnerIdentity: RuntimeOwnerIdentity;
  readonly planEntryEnabled: () => boolean;
  readonly agentPlanEntryEnabled: () => boolean;
  readonly skillReceipts: ManagedSkillReceiptStore;
  readonly inspector: ComposedInspector | undefined;
  readonly readyOwners: () => Promise<void>;
  readonly closeOwners: () => Promise<void>;
}

interface RuntimeTurnSystemInitializationDeps {
  readonly pluginHooks: HarnessPluginHookConfig;
  readonly plan: PlanService;
  readonly planEntryEnabled: () => boolean;
  readonly normalExtensions: readonly AgentExtension[];
  readonly resumeSessionDeletion: (sessionId: string) => Promise<void>;
  readonly disposeMcpSession: (sessionId: string) => Promise<void>;
  readonly goalVerifierExtension: GoalSubagentVerifierRuntime["extension"];
  /** Host-clamped attempt cap the verifier child's provider requests must obey. */
  readonly goalVerifierOutputTokenCap: GoalSubagentVerifierRuntime["outputTokenCap"];
}

function withCoordinatorCapabilities(
  input: RuntimeServiceOwnerInitializationInput,
): RuntimeServiceOwnerInitializationInput["product"] {
  const { roster } = input.sessionSystem.coordinatorOwnership;
  return {
    ...input.product,
    inputPreparation: {
      ...input.product.inputPreparation,
      resolveAgentKind: createTurnAgentKindResolver(
        input.sessionSystem.coordinatorOwnership,
      ),
    },
    agentHomeDirectories: (agentName) =>
      agentHomeDirectories(roster, input.options.dataDir, agentName),
    ...(input.product.permission
      ? {
          permission: {
            ...input.product.permission,
            decisions: createProtectedRootDecisions(
              {
                sessions: input.sessionSystem.repositories.sessions,
                roots: runtimeStateProtectedRoots(input.options.dataDir),
              },
              createAssignmentPermissionDecisions(
                {
                  sessions: input.sessionSystem.repositories.sessions,
                  tasks: input.sessionSystem.repositories.assignmentTasks,
                  ownership: input.sessionSystem.coordinatorOwnership,
                  resolveAssignmentProject: input.resolveAssignmentProject,
                  localPermissionMode: async () =>
                    readLocalPermissionMode(
                      input.product.preparation.configBuilder.config().permissionMode,
                    ),
                },
                input.product.permission.decisions,
                input.bunnyPermissionMode,
                {
                  memory: bunnyMemoryRoot(input.options.dataDir),
                  spaces: path.join(resolveBunnyHomeDir(input.options.dataDir), "spaces"),
                  runtime: [
                    path.join(resolveBunnyHomeDir(input.options.dataDir), BUNNY_DATABASE_DIR),
                    path.join(resolveBunnyHomeDir(input.options.dataDir), BUNNY_TRASH_DIR),
                  ],
                },
              ),
            ),
          },
        }
      : {}),
  };
}

function createCoordinatorTurnExtensions(
  input: RuntimeServiceOwnerInitializationInput,
): AgentExtension[] {
  const firstLookup = createBunnyFirstLookupDispatchCheck();
  const roundBudget = createBunnyRoundBudgetExtension({
    refuseFirstCall: (ctx: Parameters<BunnyFirstLookupDispatchCheck["refuse"]>[0], call: Parameters<BunnyFirstLookupDispatchCheck["refuse"]>[1]) =>
      firstLookup.refuse(ctx, call),
    isBlockEnabled: () =>
      input.product.preparation.configBuilder.config().runawayGuard?.bunnyRoundBudgetBlock === true,
    ...(input.bunnyRoundBudgetSummary ? { onTurnSummary: input.bunnyRoundBudgetSummary } : {}),
    ...(input.bunnyReviewRound ? { reviewRound: input.bunnyReviewRound } : {}),
  });
  return scopeCoordinatorTurnExtensions(input.sessionSystem.coordinatorOwnership, {
    executionReminder: createRuntimeAssignmentExecutionExtension({
      sessionSystem: input.sessionSystem,
      options: { bunnyDb: input.bunnyDb, dataDir: input.options.dataDir },
      nowMs: input.nowMs,
    }),
    roundBudget,
    firstLookupDispatchCheck: firstLookup.extension,
  });
}

async function initializeRuntimeTurnSystem(
  input: RuntimeServiceOwnerInitializationInput,
  dependencies: RuntimeTurnSystemInitializationDeps,
): Promise<TurnSystemOwner> {
  const {
    plan,
    planEntryEnabled,
    normalExtensions,
    resumeSessionDeletion,
    goalVerifierExtension,
    goalVerifierOutputTokenCap,
  } = dependencies;
  const llmRetryObserver = createSessionLLMRetryEventObserver(
    input.writeGlobalEvent,
  );
  const recoverPartialStream =
    input.options.partialStreamRecoverySurface !== undefined
      ? input.options.partialStreamRecoverySurface
      : input.options.runtimeOwnerKind === "electron";
  const ptcScriptsEnabled = resolveBetaFeature(
    "ptcScripts",
    input.product.preparation.configBuilder.config().beta?.ptcScripts,
    currentBetaResolutionContext(),
  );
  let agentHost: LocalAgentHostComposition | undefined;
  input.options.compatibility.backgroundTasks.bindRuntimeOwner({
    ownerId: input.runtimeOwnerIdentity.createOwnerId("background-task"),
    isOwnerAlive: input.runtimeOwnerIdentity.isOwnerAlive,
  });
  const baseTurnSystem = await initializeTurnSystem({
    db: input.options.db,
    steeringObserver: {
      admitted: (steer) => input.bunnyTurnTiming?.steeringAdmitted?.(steer),
      discarded: (batch) => input.bunnyTurnTiming?.steeringDiscarded?.(batch),
    },
    userStop: input.options.compatibility.backgroundTasks.userStop,
    contextReset: contextResetSessions(input.sessionSystem),
    harnessHistory: {
      inspectContinuation: (req) => requireHarnessHistory(agentHost?.history).inspectContinuation(req),
      rewind: (req) => requireHarnessHistory(agentHost?.history).rewind(req),
      fork: (req) => requireHarnessHistory(agentHost?.history).fork(req),
      inspectForkBoundary: (req) => requireHarnessHistory(agentHost?.history).inspectForkBoundary(req),
    },
    ...(input.options.logger ? { logger: input.options.logger } : {}),
    sessions: input.sessionSystem,
    processStartedAtMs: input.processStartedAtMs,
    makeLeaseId: () => input.runtimeOwnerIdentity.createOwnerId("turn-lease"),
    makeDeletionOwnerId: () =>
      input.runtimeOwnerIdentity.createOwnerId("session-delete"),
    isLeaseOwnerAlive: input.runtimeOwnerIdentity.isOwnerAlive,
    isLeaseOwnerCurrent: input.runtimeOwnerIdentity.ownsOwnerId,
    runtimeRecoveryRetryMs: input.runtimeOwnerIdentity.recoveryRetryMs,
    ...(input.options.recoverPersistedState !== false
      ? {
          onRuntimeRecovery:
            input.options.compatibility.backgroundTasks.recover,
          pollRuntimeRecovery:
            input.options.compatibility.backgroundTasks.pollRecovery,
        }
      : {}),
    resumeSessionDeletion,
    // Decision v5: teardown fall-to-session uses the delivery service's
    // consumeSteering directly — the wrapped handler above would publish a
    // `session.start` no ended Turn should emit.
    commitSteeringTeardownProjection: (steer) =>
      input.messageDelivery.consumeSteering(steer),
    receiverIsCoordinator: (sessionId) =>
      sessionIsCoordinator(input.sessionSystem, sessionId),
    createHost: async (capabilities) => {
      const goalFinalReply = createGoalFinalReply();
      const consumeSteering = createConsumedSteeringHandler(
        input.messageDelivery,
        input.sessionSystem,
        input.writeGlobalEvent,
        input.product.executor.reportFailure,
      );
      const production = await createLocalAgentHost({
        pluginHooks: dependencies.pluginHooks,
        skillReceipts: input.skillReceipts,
        product: withCoordinatorCapabilities(input),
        db: input.options.db,
        preparation: input.preparation,
        sessions: input.sessionSystem,
        safety: input.safety,
        ...capabilities,
        ...(await ptcScriptHostOptions(input, ptcScriptsEnabled)),
        turnCapabilities: input.turnCapabilities,
        // `sessionTitle.enabled: false` disables title generation: wire a
        // no-op so no title model request is issued. Read from the injected
        // config source (same as beta/custom_provider above), default on.
        onInputReviewResolved:
          (input.product.preparation.configBuilder.config().sessionTitle
            ?.enabled ?? true)
            ? createApprovedTitleHandler(
                input.sessionSystem,
                input.product.executor.reportFailure,
              )
            : () => {},
        onSteeringConsumed: async (steer) => {
          input.bunnyTurnSilence?.recordConsumedSteering(steer);
          input.bunnyTurnTiming?.steeringConsumed?.(steer);
          await consumeSteering(steer);
        },
        toolPolicyGuard: combineLocalTurnToolPolicyGuards(
          goalFinalReply.toolPolicyGuard,
          plan.toolGuard,
          createGoalBudgetToolPolicyGuard(),
        ),
        outputTokenCap: goalVerifierOutputTokenCap,
        resolveLlmRetry: () => ({
          observer: llmRetryObserver,
          ...(recoverPartialStream ? { recoverPartialStream: true } : {}),
        }),
        compactionLlmRetry: { observer: llmRetryObserver },
        normalExtensions: [
          ...createCoordinatorTurnExtensions(input),
          ...(!isLocalSourceProvenanceEnabled(input.options.runtimeOwnerKind)
            ? []
            : [
                createRuntimeSourceReferenceExtension(
                  input.options.compatibility.attachmentRegistration,
                ),
              ]),
          plan.extension,
          goalVerifierExtension,
          createGoalBudgetSummaryExtension(),
          goalFinalReply.extension,
          ...normalExtensions,
        ],
        eventObserver: combineAgentEventObservers(
          ...(input.channelSystem ? [input.channelSystem.terminalReplies] : []),
          input.bunnyTurnSilence,
          input.turnLifecycleEvents,
          input.bunnyStateObserver,
          input.bunnyTurnTiming,
        ),
        turnTiming: input.bunnyTurnTiming,
        segmentMediaDescriptions: createBunnyMediaDescriptionRepository({
          db: input.bunnyDb,
          messages: {
            get: (sessionId, id) =>
              input.sessionSystem.repositories.messages.get(sessionId, id),
          },
          nowMs: input.nowMs,
        }),
        nowMs: input.nowMs,
        ...(isCommandLineRuntimeOwner(input.options.runtimeOwnerKind)
          ? { cliProductPolicy: true }
          : {}),
        ...(input.options.runtimeOwnerKind === "tui"
          ? {
              tuiProductPolicy: true,
              contentReviewEnabled: getRuntimeRegion() === "cn",
            }
          : {}),
        ...(input.options.getRunawayGuardConfig
          ? { getRunawayGuardConfig: input.options.getRunawayGuardConfig }
          : {}),
        ...(input.options.getToolResultCompactionConfig
          ? {
              getToolResultCompactionConfig:
                input.options.getToolResultCompactionConfig,
            }
          : {}),
      });
      input.options.prepared?.ptcStoreBinding?.bind(production.ptcSessionStore);
      agentHost = production;
      return production.host;
    },
    disposeRuntimeSession: async (sessionId) => {
      try {
        await requireAgentRuntime(agentHost?.lifecycle).disposeSession(sessionId);
      } finally {
        await dependencies.disposeMcpSession(sessionId);
      }
    },
    admissionPolicy: composeTurnAdmissionPolicies(
      plan.admission,
      createMemoryRecallAdmissionPolicy(),
    ),
    submissionPreparation: composeTurnSubmissionPreparations(
      createPlanEntrySubmissionPreparation(plan),
      createGoalTurnSubmissionPreparation({
        prepare:
          input.options.compatibility.sessionV2.goals.prepareTurnAdmission,
        hasPendingPlan: (sessionId) =>
          plan.lifecycleFence.blocks({ sessionId }),
        hasPriorityMailboxWork: async (sessionId) =>
          hasPriorityUserQueueItem(
            await input.sessionSystem.queue.committed.list(sessionId),
          ),
      }),
    ),
    forkProjections: {
      forkPrefix: async (request) => {
        const sourcePlan =
          await input.sessionSystem.planDocuments.resolveAndEnsure(
            request.sourceSessionId,
          );
        await input.options.compatibility.sessionV2.diff.capability.forkPrefix({
          ...request,
          excludedFilePaths: [sourcePlan.canonicalPath],
        });
      },
    },
    rewindProjections: {
      preflight: (request) =>
        input.options.compatibility.sessionV2.diff.rewind.preflight(request),
      apply: (request) =>
        input.options.compatibility.sessionV2.diff.rewind.apply(request),
      deleteTurns: async (request) => {
        await input.options.compatibility.sessionV2.diff.rewind.deleteTurns(
          request,
        );
        await input.inspector?.service.deleteTurns(
          request.sessionId,
          request.turnIds,
        );
      },
    },
    onTurnDiffRewindSkipped: (event) =>
      input.options.logger?.warn(
        { ...event },
        "Turn diff rewind phase skipped",
      ),
    ...createRuntimeQueueSelection({
      questionnaires: input.options.compatibility.peripherals.questionnaires,
      goals: input.options.compatibility.sessionV2.goals,
      queue: input.sessionSystem.queue.committed,
      lifecycleFence: plan.lifecycleFence,
      entryEnabled: planEntryEnabled,
    }),
    createMessageDelivery: createTurnSystemMessageDelivery(
      input.messageDelivery,
    ),
    turnSettlement: withAssignmentTurnSettlement(
      {
        owns: async (sessionId) => {
          const session = await input.sessionSystem.repositories.sessions.get(sessionId);
          return (
            session !== undefined &&
            input.sessionSystem.coordinatorOwnership.standing(session) !== undefined
          );
        },
        settled: input.assignmentTurnSettled,
      },
      input.product.turnSettlement,
    ),
    onQueueWakeFailure: createQueueWakeFailureReporter(
      input.product.executor.reportFailure,
      "turn_submit_queue_wake_failed",
    ),
    onRuntimeRecoveryFailure: createQueueWakeFailureReporter(
      input.product.executor.reportFailure,
      "runtime_recovery_failed",
    ),
    nowMs: input.nowMs,
  });
  const harness = requireAgentRuntime(agentHost?.lifecycle);
  let harnessClosing: Promise<void> | undefined;
  const closeHarness = (): Promise<void> => {
    harnessClosing ??= harness.close ? harness.close() : Promise.resolve();
    return harnessClosing;
  };
  return {
    ...baseTurnSystem,
    pluginHooks: harness.pluginHooks,
    closeHarness,
    close: async () => {
      let failure: unknown;
      try {
        await baseTurnSystem.close();
      } catch (error) {
        failure = error;
      }
      try {
        await closeHarness();
      } catch (error) {
        failure ??= error;
      }
      if (failure !== undefined) throw failure;
    },
  };
}

function initializeRuntimeCron(
  input: RuntimeServiceOwnerInitializationInput,
  turnSystem: TurnSystemOwner,
  applications: RuntimeApplications,
  lifecycle: Pick<SessionLifecycleService, "mutateSession">,
): InitializedCronService {
  if (!input.options.scheduler) {
    throw new Error("Runtime Cron services require an owned Scheduler client.");
  }
  const sessionPorts =
    input.options.overrides?.cron?.sessionPorts ??
    createRuntimeCronSessionPorts({
      agentSessionPorts: input.agentSessionPorts,
      sessions: input.sessionSystem,
      turns: turnSystem.turns,
      reportFailure: input.product.executor.reportFailure,
      lifecycle,
      deletion: applications.session.lifecycle,
      resolveDefaultWorkspaceDir:
        input.options.compatibility.sessionV2.workspace.defaultDirectory,
    });
  return initializeCronService({
    db: input.options.db,
    scheduler: input.options.scheduler,
    ...(input.options.metrics ? { metrics: input.options.metrics } : {}),
    sessionPorts,
    modelSelection: {
      resolve: (model) =>
        resolveLocalRuntimeModelKey(
          input.product.preparation.configBuilder.config(),
          model,
        ),
    },
    nowMs: input.nowMs,
    recoverPendingRuns: input.options.recoverPersistedState !== false,
  });
}
async function initializeSessionApplications(
  input: RuntimeServiceOwnerInitializationInput,
  turnSystem: TurnSystemOwner,
  plugin: InitializedPluginService,
  isSessionOwnedByScheduledTask: (sessionId: string) => boolean,
): Promise<{
  readonly sessionApplications: InitializedSessionApplicationSystem;
  readonly applications: RuntimeApplications;
  readonly agentApplication: AgentApplication;
  readonly runtimeConversation: RuntimeConversation;
}> {
  const sessionApplications = initializeSessionApplicationSystem({
    owner: input.sessionSystem,
    pin: input.pinService,
    canvas: input.canvas,
    compatibility: input.options.compatibility.sessionV2,
    archiveTitleModel: input.archiveTitleModel,
    maintenance: turnSystem.maintenance,
    facts: input.facts,
    processStartedAtMs: input.processStartedAtMs,
    ...(input.product.promptSnapshots
      ? { promptSnapshots: input.product.promptSnapshots }
      : {}),
  });
  const applications = initializeApplications({
    sessionSystem: sessionApplications,
    compatibility: input.options.compatibility.sessionV2,
    attachmentRegistration: input.options.compatibility.attachmentRegistration,
    resolveAgentWriteTarget: input.agentSessionPorts.resolveWriteTarget,
    requireExactAgentKey: input.agentSessionPorts.requireExactAgentKey,
    ...createRuntimePluginSessionLifecycle(turnSystem, plugin),
    turn: turnSystem.turns,
    assertSessionDeletionAllowed: async (sessionId) => {
      if (isSessionOwnedByScheduledTask(sessionId)) {
        throw new AppError(
          409,
          "CRON_OWNED_SESSION",
          "This session is owned by a scheduled task. Delete the scheduled task instead.",
        );
      }
    },
    conversationMutationPort: input.sessionSystem.conversationMutationState,
    conversationMutationWorkflow: createProductionConversationMutationWorkflow({
      sessionFork: input.sessionSystem.fork,
      forkState: createForkState({
        ...input.options.compatibility.sessionV2,
        ptcStore: input.options.prepared?.ptcStoreBinding?.forkState,
        plan: {
          documents: input.sessionSystem.planDocuments,
          modes: input.sessionSystem.sessions.interactionMode,
        },
      }),
      sessionRewind: input.sessionSystem.messages.rewind,
      rewindPreview: input.options.compatibility.sessionV2.diff.rewind,
      operations: input.sessionSystem.sessions.operationIntents,
      mutationPlanState: input.sessionSystem.conversationMutationState,
      ...rewindEditActiveTurn(turnSystem),
      stream: input.sessionSystem.stream,
      turn: turnSystem.turns,
      trustedEditSubmission: turnSystem.trustedEditSubmission,
      questionnaires:
        input.options.compatibility.questionnaires.createService(),
      worktree: input.options.forkWorktree ?? unavailableForkWorktree,
      attachmentRegistration:
        input.options.compatibility.attachmentRegistration,
      publishGlobalEvent: input.writeGlobalEvent,
    }),
    publishGlobalEvent: input.writeGlobalEvent,
    ...(input.options.nowMs ? { nowMs: input.options.nowMs } : {}),
    ...(input.options.metrics ? { metrics: input.options.metrics } : {}),
    onRootBestEffortFailure: (failure) =>
      reportRootBestEffortFailure(
        input.product.executor.reportFailure,
        failure,
      ),
  });
  const agentApplication = createRuntimeAgentApplication(input, applications);
  const runtimeConversation = composeV1Conversation({
    attachmentRegistration: input.options.compatibility.attachmentRegistration,
    rootAgents: input.agentSessionPorts.roots,
    resolveAgentWriteTarget: input.agentSessionPorts.resolveWriteTarget,
    sessions: input.sessionSystem,
    turns: turnSystem.turns,
    lifecycle: sessionApplications.session.lifecycle,
    deletion: applications.session.lifecycle,
    root: applications.session.root,
    onQueueWakeFailure: createQueueWakeFailureReporter(
      input.product.executor.reportFailure,
      "conversation_queue_wake_failed",
    ),
  });
  return {
    sessionApplications,
    applications,
    agentApplication,
    runtimeConversation,
  };
}

/** Lets Rewind/Edit refuse a Turn that another live Runtime owns. */
function rewindEditActiveTurn(turnSystem: TurnSystemOwner) {
  const inspection = turnSystem.inspection;
  return inspection
    ? { activeTurn: (sessionId: string) => inspection.activeTurn(sessionId) }
    : {};
}
function createOptionalCronDelivery(
  cron: InitializedCronService | undefined,
  options: CreateRuntimeServicesOptions,
  turnSystem: TurnSystemOwner,
  product: ProductionSessionComposition["product"],
): CronTurnDeliveryPort | undefined {
  return createOptionalRuntimeCronTurnDelivery(
    Boolean(cron),
    options.overrides?.cron?.turnDelivery,
    turnSystem.turns,
    product.executor.reportFailure,
  );
}
function initializeRuntimeSandbox(
  options: ResolvedCreateRuntimeServicesOptions,
) {
  return composeLocalSandboxService({
    ...options,
    configWriter: options.compatibility.sandbox.writeConfig,
    evalReporter: options.compatibility.sandbox.eval,
    sandboxDescriptors: options.overrides?.sandbox?.descriptors,
  });
}

const PTC_SCRIPT_RESOLUTION_ONLY_ROOTS: PtcScriptRoots = {
  user: "/nonexistent/user/ptc",
  skills: [],
  homeDir: "/nonexistent/home",
  workspaceDir: "/nonexistent/workspace",
};
const PTC_PROGRAM_BASE = "run_code.js";
type EsmLexerParse = typeof import("es-module-lexer")["parse"];

function createPtcScriptRefusedImport(
  initSync: () => void,
  parse: EsmLexerParse,
): (content: string) => string | undefined {
  let lexerReady = false;
  return (content: string): string | undefined => {
    if (!lexerReady) {
      initSync();
      lexerReady = true;
    }
    let imports: ReturnType<EsmLexerParse>[0];
    try {
      [imports] = parse(content);
    } catch {
      return undefined;
    }
  for (const item of imports) {
    if (item.d === -2 || item.n === undefined) continue;
    if (!item.n.trim()) continue;
    try {
      normalizePtcScriptSpecifier(
        PTC_PROGRAM_BASE,
        item.n,
        PTC_SCRIPT_RESOLUTION_ONLY_ROOTS,
      );
    } catch {
      return item.n;
    }
  }
    return undefined;
  };
}

function matchesAgentResourceInstanceSync(
  dataDir: string,
  agentName: string | undefined,
  expectedInstanceId: string,
): boolean {
  if (
    !agentName ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      expectedInstanceId,
    )
  ) {
    return false;
  }
  const agentsDir = path.resolve(dataDir, "agents");
  const agentDir = path.resolve(agentsDir, agentName);
  if (path.dirname(agentDir) !== agentsDir) return false;
  const marker = path.join(agentDir, ".agent-instance-id");
  try {
    const directory = lstatSync(agentDir);
    if (!directory.isDirectory() || directory.isSymbolicLink()) return false;
    const before = lstatSync(marker);
    if (!before.isFile() || before.isSymbolicLink() || before.size > 128)
      return false;
    const value = readFileSync(marker, "utf8").trim();
    const after = lstatSync(marker);
    return (
      value === expectedInstanceId &&
      after.isFile() &&
      !after.isSymbolicLink() &&
      after.ino === before.ino &&
      after.dev === before.dev &&
      after.mtimeMs === before.mtimeMs
    );
  } catch {
    return false;
  }
}

function ptcScriptSkillRoots(
  config: LocalRuntimeConfig,
  scope: {
    readonly agentName: string;
    readonly workspaceDir: string;
    readonly expectedAgentInstanceId?: string;
    readonly excludeAgentResources?: boolean;
  },
): readonly PtcSkillRootInput[] {
  const exclude =
    scope.excludeAgentResources === true ||
    (Boolean(scope.expectedAgentInstanceId) &&
      !matchesAgentResourceInstanceSync(
        config.dataDir,
        scope.agentName,
        scope.expectedAgentInstanceId!,
      ));
  return readConfiguredSkillRoots(
    config,
    scope.agentName,
    scope.workspaceDir,
    undefined,
    exclude,
  ).map((root) => ({
    rootPath: root.rootPath,
    ...(root.kind === "workspace"
      ? { workspaceBoundary: path.dirname(path.dirname(root.rootPath)) }
      : {}),
  }));
}

async function ptcScriptHostOptions(
  input: RuntimeServiceOwnerInitializationInput,
  scriptsEnabled: boolean,
): Promise<{
  readonly ptcScripts?: PtcScriptHost;
  readonly ptcScriptCatalog?: PtcScriptCatalogLoader;
  readonly ptcScriptCatalogInjected?: PtcScriptCatalogInjection;
}> {
  if (!scriptsEnabled) return {};
  const { initSync, parse } = await import("es-module-lexer");
  const config = () =>
    input.product.preparation.configBuilder.config() as LocalRuntimeConfig;
  const host = createPtcScriptHost({
    dataDir: () => config().dataDir,
    homeDir: () => homedir(),
    skillRoots: (scope) => ptcScriptSkillRoots(config(), scope),
    refusedImport: createPtcScriptRefusedImport(initSync, parse),
  });
  return {
    ptcScripts: host,
    ptcScriptCatalog: async (sessionId) => {
      const session =
        await input.sessionSystem.sessions.repository.get(sessionId);
      if (!session || session.toolCallMode !== "ptc")
        return { status: "disabled" };
      return {
        status: "enabled",
        load: async () => {
          const catalog = readPtcScriptCatalog(
            host.importable({
              workspaceDir: session.workspaceDir,
              agentName: session.agentName,
              ...(session.isDefaultWorkspace
                ? { isDefaultWorkspace: true }
                : {}),
            }),
          );
          const content = renderPtcScriptCatalog(catalog);
          return content
            ? {
                content,
                entries: catalog.entries.length,
                truncated: catalog.hidden > 0,
              }
            : undefined;
        },
      };
    },
    ptcScriptCatalogInjected: (injected) =>
      report(() =>
        input.product.runner?.metricsClient?.histogram(
          "ptc_script_catalog_entries",
          injected.entries,
          { truncated: injected.truncated ? "true" : "false" },
        ),
      ),
  };
}

function createRuntimePtcStoreBinding(
  logger?: PtcSessionStoreLogger,
): RuntimePtcStoreBinding {
  const sink = logger ?? runtimeLogger;
  let store: PtcSessionStore | undefined;
  let disabled = false;
  const pending = new Set<string>();
  return {
    bind(bound) {
      if (bound === undefined) {
        store = undefined;
        disabled = true;
        pending.clear();
        return;
      }
      store = bound;
      for (const sessionId of pending) bound.markContextReset(sessionId);
      pending.clear();
    },
    notifyContextReset(sessionId) {
      if (store) store.markContextReset(sessionId);
      else if (!disabled) pending.add(sessionId);
    },
    forkState: {
      copySession: async ({
        sourceSessionId,
        targetSessionId,
        throughAssistantMessageId,
      }) => {
        try {
          await store?.copySession(
            sourceSessionId,
            targetSessionId,
            throughAssistantMessageId
              ? { throughAssistantMessageId }
              : undefined,
          );
        } catch (error) {
          try {
            sink?.warn?.(
              {
                source_session_id: sourceSessionId,
                target_session_id: targetSessionId,
                error: describeError(error),
              },
              "ptc session store copy failed during fork",
            );
          } catch {
            // Best-effort diagnostic only.
          }
        }
      },
      deleteSession: async (sessionId) => {
        try {
          await store?.deleteSession(sessionId);
        } catch (error) {
          try {
            sink?.warn?.(
              { session_id: sessionId, error: describeError(error) },
              "ptc session store cleanup failed during fork compensation",
            );
          } catch {
            // Best-effort diagnostic only.
          }
        }
      },
    },
  };
}

const COORDINATOR_ROSTER_RETRY_DELAYS_MS: readonly number[] = [
  5_000, 30_000, 120_000, 600_000,
];

async function readRuntimeCoordinatorRoster(
  agents: Pick<LocalAgentService, "listBuiltinDefinitions">,
  logger: Pick<PluginServiceLogger, "error" | "info">,
): Promise<CoordinatorRoster> {
  if (typeof agents.listBuiltinDefinitions !== "function") {
    return createCoordinatorRoster([]);
  }
  try {
    return createCoordinatorRoster(await agents.listBuiltinDefinitions());
  } catch (error) {
    logger.error(
      { error: describeError(error) },
      "Built-in coordinator Agents could not be read; every Session is ordinary",
    );
    let read: CoordinatorRoster | undefined;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (index: number) => {
      timer = setTimeout(() => {
        timer = undefined;
        if (closed) return;
        void agents
          .listBuiltinDefinitions()
          .then((definitions) => {
            if (closed) return;
            read = createCoordinatorRoster(definitions);
            logger.info(
              { retry: index + 1 },
              "Built-in coordinator Agents were read on retry",
            );
          })
          .catch((retryError) => {
            if (closed) return;
            if (index + 1 < COORDINATOR_ROSTER_RETRY_DELAYS_MS.length) {
              schedule(index + 1);
              return;
            }
            logger.error(
              {
                error: describeError(retryError),
                retries: COORDINATOR_ROSTER_RETRY_DELAYS_MS.length,
              },
              "Built-in coordinator Agents could not be read after retries; every Session stays ordinary",
            );
          });
      }, COORDINATOR_ROSTER_RETRY_DELAYS_MS[index] ?? 0);
      timer.unref?.();
    };
    schedule(0);
    return {
      coordinationOf: (agentName) => read?.coordinationOf(agentName),
      available: () => read !== undefined,
      close: () => {
        closed = true;
        if (timer) clearTimeout(timer);
        timer = undefined;
      },
    };
  }
}
