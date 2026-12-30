import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isBunnyEnabledInConfig,
  isBunnyHelperAgentsEnabledInConfig,
  isBunnyMemoryEnabledInConfig,
  type MemoryConfig,
} from '@mavis/config';
import { resolveSegmentRebuildShares } from '@mavis/context-manager';
import { resolveSegmentContextBudget } from '@mavis/shared/segment-context-budget';
import type { GlobalEvent } from '@mavis/shared/global-events';
import { createSqliteBunnyAlertActionStore } from '../../service/bunny/index.js';
import {
  renderBunnyHelperAgentSections,
  renderBunnyMemorySections,
  resolveBuiltinPromptAssetsDir,
} from '../../service/agent/index.js';
import {
  createGlobalMemoryModelCompletion,
  type CoordinatorTurnExtension,
  type SegmentContextConfig,
  type ProductionAgentPreparation,
  type TurnSystemOwner,
} from '../../service/turn-system/index.js';
import {
  computeMemoryModelConfigFingerprint,
  extractProviderKeyFromModelName,
  MemoryExecutionLedger,
  MemoryModelConfigCircuitBreaker,
  MemorySubscriptionQuota,
  MemoryV2ModelGateway,
  resolveMemoryV2Config,
  type MemoryAgentToolDefinition,
  type MemorySubscriptionQuotaOptions,
} from '../../service/memory-system/index.js';
import {
  BUNNY_AGENT_NAME,
  bunnyMemoryRoot,
  memoryRelativePath,
  BunnyMemoryFileStore,
  BunnyMemorySessionSource,
  BunnyMemoryService,
  BunnyConversationSearch,
  createBunnyRememberTool,
  createConversationSearchTools,
  bindBunnyMemoryTriggers,
  BunnyIdleUpkeepCoordinator,
  type BunnyProactiveBriefService,
  type BunnyProactiveScanService,
  BunnySpaceTidyService,
  createBunnyProactiveIdleJobStore,
  readBunnyProactiveLastUserActiveAtMs,
  type ProactiveDevQuotaOverride,
  recordingBunnyTraceSink,
  createBunnyTaskTelemetry,
  createBunnyStoreSearchSpaceLinks,
  storedMediaDescriptions,
  memoryFailure,
  memoryModelFailure,
  upkeepModelFailure,
  type BunnyMemoryWrite,
  type BunnyStateTraceSink,
  type BunnyTelemetry,
  type SpaceTidySpaces,
  createBunnyMessageReactions,
  createBunnyReadStates,
} from '../../service/bunny/index.js';
import {
  FULL_BLOCK_LEDGER_TOKENS,
  initializeWorkingState,
} from '../../service/working-state/index.js';
import { SAFETY_SCENE, type ContentSafetyService } from '../../service/content-safety/index.js';
import { initializeBunnyWriteReview } from '../../service/write-review/index.js';
import {
  createComputerUseTaskGrantStore,
  type ComputerUseSelectionResolver,
} from '../../service/computer-use/index.js';

import { composeBunnyOwners } from './bunny-composition.js';
import {
  buildBunnyDebugService,
  composeBunnyProactiveFromOwners,
  createExecutorSkillOption,
  createProactiveResetHooks,
  composeProactiveBriefAndDevControls,
  composeProactiveScanService,
  resolveSessionModelLimits,
} from './bunny-proactive-composition.js';
import {
  createSessionSystemByokChecker,
  isUnmanagedModelSelection,
} from './session-title-policy.js';
import {
  isBunnyMainConversation,
  type LateBunnyState,
  withShadowConclusions,
} from './assignment-snapshot-product.js';
import { createBunnyCompactionFeatures, readHandoffHeader } from './bunny-compaction-features.js';
import { gateBunnyCommunication } from './bunny-enabled-gate.js';
import { createTaskModelCheck } from './bunny-task-model-check.js';
import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import {
  createBriefModelCompleters,
  createDefaultModelQuotaChecker,
  executeLegacyMemoryToolLoop,
  executeTidyToolLoop,
  reportingUpkeepFailures,
} from './bunny-background-model.js';
import type { WorkspaceFileService } from '../../service/workspace/index.js';
import { startupRecoveryControls } from './runtime-services-lifecycle.js';
import {
  scopeEventsToCoordinatorSessions,
  type CoordinatorSessionJudge,
} from './coordinator-turn-scope.js';

function computerUseGrants(facts: ComputerUseSelectionResolver | undefined): {
  computerUseGrants?: { save(sessionId: string): Promise<boolean> };
} {
  const store = createComputerUseTaskGrantStore(facts);
  return store ? { computerUseGrants: store } : {};
}

type ReviewTelemetry = { failure(input: { scope: 'ledger'; error: unknown }): void } | undefined;

function bunnyWriteReview(
  input: { readonly safety?: ContentSafetyService },
  telemetry: ReviewTelemetry,
  scene: (typeof SAFETY_SCENE)[keyof typeof SAFETY_SCENE],
) {
  return initializeBunnyWriteReview({
    ...(input.safety ? { review: input.safety } : {}),
    scene,
    ...(telemetry
      ? { warn: (error: unknown) => telemetry.failure({ scope: 'ledger', error }) }
      : {}),
  });
}

function taskWriteReviews(
  input: { readonly safety?: ContentSafetyService },
  telemetry: ReviewTelemetry,
  byok?: {
    readonly isByokSession?: (sessionId?: string) => Promise<boolean>;
    readonly isByokModel?: (selection?: {
      readonly providerId?: string;
      readonly modelId?: string;
    }) => boolean;
  },
) {
  const dispatch = bunnyWriteReview(input, telemetry, SAFETY_SCENE.BunnyTaskDispatch);
  return {
    taskTitle: dispatch,
    taskGoal: dispatch,
    doneWhen: dispatch,
    userWords: dispatch,
    summary: bunnyWriteReview(input, telemetry, SAFETY_SCENE.BunnyTaskSummary),
    cancelReason: bunnyWriteReview(input, telemetry, SAFETY_SCENE.BunnyTaskCancelReason),
    report: bunnyWriteReview(input, telemetry, SAFETY_SCENE.BunnyTaskReport),
    verdict: bunnyWriteReview(input, telemetry, SAFETY_SCENE.BunnyReviewConclusion),
    ...(byok?.isByokSession ? { isByokSession: byok.isByokSession } : {}),
    ...(byok?.isByokModel ? { isByokModel: byok.isByokModel } : {}),
  };
}

function createFullLedgerBudgetResolver(params: {
  readonly sessions: Parameters<typeof composeBunnyOwners>[1]['repositories']['sessions'];
  readonly preparation: Parameters<typeof initializeRuntimeBunnyMemory>[0]['preparation'];
  readonly runtimeConfig: () => LocalRuntimeConfig;
}): (sessionId: string) => Promise<number> {
  return async (sessionId) => {
    const session = await params.sessions.get(sessionId);
    const config = params.runtimeConfig();
    const limits = await resolveSessionModelLimits(params.preparation, sessionId, session, config);
    if (!limits.contextWindow || limits.contextWindow <= 0) return FULL_BLOCK_LEDGER_TOKENS;
    const foreground = resolveSegmentContextBudget({
      contextWindow: limits.contextWindow,
      ...(limits.maxOutputTokens && limits.maxOutputTokens > 0
        ? { maxOutputTokens: limits.maxOutputTokens }
        : {}),
    });
    const shares = resolveSegmentRebuildShares(foreground.rebuildBudget);
    return Math.max(FULL_BLOCK_LEDGER_TOKENS, shares.ledger);
  };
}

function buildBunnyStateCompositionPart(input: {
  readonly state:
    | Pick<
        LateBunnyState,
        'prefixes' | 'traceStore' | 'port' | 'telemetry' | 'memoryReads' | 'segmentRebuilt'
      >
    | undefined;
  readonly conversationSearch: BunnyConversationSearch;
  readonly getBunnyContextConfig: (() => SegmentContextConfig | undefined) | undefined;
  readonly runner: { readonly evalReporterFactory?: BunnyStateTraceSink } | undefined;
  readonly resolveFullLedgerBudgetTokens: (sessionId: string) => Promise<number>;
}) {
  const {
    state,
    conversationSearch,
    getBunnyContextConfig,
    runner,
    resolveFullLedgerBudgetTokens,
  } = input;
  if (!state) return {};
  return {
    bunnyState: {
      prefixes: state.prefixes,
      conversationSearch,
      ...(getBunnyContextConfig ? { getBunnyContextConfig } : {}),
      memoryUnreadable: state.memoryReads.unreadable,
      emergencyTrace: segmentTraceSink(state, runner),
      resolveFullLedgerBudgetTokens,
    },
    trace: state.traceStore,
  };
}

export function composeBunnyWithMemory(
  input: Parameters<typeof initializeRuntimeBunnyMemory>[0] & {
    product: {
      preparation: { configBuilder: { config: () => LocalRuntimeConfig } };
      runner?: { readonly evalReporterFactory?: BunnyStateTraceSink };
      turnRuntimeFacts?: ComputerUseSelectionResolver;
    };
    listModels?: Parameters<typeof composeBunnyOwners>[2]['listModels'];
    safety?: ContentSafetyService;
    options: Omit<Parameters<typeof composeBunnyOwners>[0], 'withMemoryLock'> & {
      readonly runtimeOwnerKind?: string;
      readonly getBunnyContextConfig?: () => SegmentContextConfig | undefined;
      readonly bunnyProactiveDevControls?: boolean;
    };
    sessionSystem: Parameters<typeof composeBunnyOwners>[1];
    owners: Parameters<typeof composeBunnyOwners>[2] & {
      turnSystem: Pick<TurnSystemOwner, 'bindCoordinatorExtension'>;
      miniAppComposition: { ready(): Promise<void> };
      mcp: { runtime: { onDidChangeServers(listener: () => void): () => void } };
    };
    bunnyState?: Pick<
      LateBunnyState,
      'prefixes' | 'traceStore' | 'port' | 'telemetry' | 'memoryReads' | 'segmentRebuilt'
    >;
  },
  files: Pick<WorkspaceFileService, 'bindSaveInterceptor'>,
  close: () => Promise<void>,
  bindLate: (
    owners: ReturnType<typeof composeBunnyOwners>['services'] & {
      readonly bunnyProactiveBrief?: BunnyProactiveBriefService;
    },
  ) => void,
) {
  const state = input.bunnyState;
  const telemetry = state?.telemetry;
  const workingState = initializeWorkingState({
    db: input.options.bunnyDb,
    messages: input.options.db,
    nowMs: input.nowMs,
    agentName: BUNNY_AGENT_NAME,
    onChanged: (id, action) =>
      bunny.services.extensionNotifier?.ledgerUpdated(workingState.service, id, action),
    warn: (error) => telemetry?.failure({ scope: 'ledger', error }),
    writeReview: bunnyWriteReview(input, telemetry, SAFETY_SCENE.BunnyLedgerText),
  });
  let idleUpkeep: BunnyIdleUpkeepCoordinator | undefined;
  const memory = initializeRuntimeBunnyMemory(input, files, {
    tools: (source) => (identity) => workingState.tools(source, identity),
    readWorkingState: () => workingState.service.renderEvidence(),
    afterLint: {
      run: async () => idleUpkeep?.run(),
      stop: () => idleUpkeep?.stop(),
    },
    ...(state
      ? { memoryEdited: () => state.prefixes.memoryEdited(), memoryRead: state.memoryReads.read }
      : {}),
    ...(telemetry ? { telemetry } : {}),
  });
  const warnUpkeep = (error: unknown) => telemetry?.failure({ scope: 'upkeep', error });
  const spaceTidy = new BunnySpaceTidyService({
    spaces: spaceTidySpaces(input.sessionSystem.artifactCatalog.library),
    model: { run: (work) => memory.runBackgroundModel({ ...work, kind: 'tidy' }) },
    readPrompt: () => memory.readPrompt('space-tidy.md'),
    nowMs: input.nowMs,
    warn: warnUpkeep,
  });
  const modelConfig = (): LocalRuntimeConfig & ReturnType<MemoryOptions['config']> =>
    input.product.preparation.configBuilder.config() as LocalRuntimeConfig &
      ReturnType<MemoryOptions['config']>;
  const executorSkills = createExecutorSkillOption(
    {
      configBuilder: input.product.preparation.configBuilder,
      compatibility: input.options.compatibility,
    },
    input.options.agentService.defaultExecutionAgentName,
  );
  const resolveModelLimits = async (id: string) =>
    resolveSessionModelLimits(
      input.preparation,
      id,
      await input.sessionSystem.repositories.sessions.get(id),
      modelConfig(),
    );
  const isBunnyEnabled = () => isBunnyEnabledInConfig(modelConfig());
  let lateStateView: Pick<typeof bunny.services.stateView, 'read'> | undefined;
  const proactiveScan: BunnyProactiveScanService = composeProactiveScanService({
    db: input.options.db,
    bunnyDb: input.options.bunnyDb,
    dataDir: input.options.dataDir,
    nowMs: input.nowMs,
    isBunnyEnabled,
    getActiveMainSessionId: () => memory.conversationSearch.currentMainSessionId(),
    library: input.sessionSystem.artifactCatalog.library,
    cronService: input.owners.cron?.service,
    readStateView: () => lateStateView,
    listAvailableSkills: executorSkills.listAvailableSkills,
    resolveModelLimits,
    readPrompt: (name) => memory.readPrompt(name),
    completeScanModel: (work) => memory.completeProactiveScanModel(work),
    warn: warnUpkeep,
  });
  idleUpkeep = new BunnyIdleUpkeepCoordinator({
    spaceTidy,
    proactiveScan,
    checkQuotaAllowed: () => memory.checkDefaultModelQuotaAllowed(),
  });
  const isByokSession = createSessionSystemByokChecker({
    config: modelConfig,
    getSessionSystem: () => input.sessionSystem,
    rootAgents: [BUNNY_AGENT_NAME],
  });
  const resolveFullLedgerBudgetTokens = createFullLedgerBudgetResolver({
    sessions: input.sessionSystem.repositories.sessions,
    preparation: input.preparation,
    runtimeConfig: modelConfig,
  });
  const { runtimeConversation } = input.owners;
  const gatedConversation = gateBunnyCommunication(runtimeConversation, isBunnyEnabled);
  let lateProactiveBrief: BunnyProactiveBriefService | undefined;
  const bunny = composeBunnyOwners(
    {
      ...input.options,
      ...executorSkills,
      conversationSearch: memory.conversationSearch,
      withMemoryLock: (run) => memory.service.store.withReplacement(run),
      onHighWaterSpaceContext: (spaceId) => spaceTidy.scheduleHighWaterTidy(spaceId),
      proactiveResetHooks: createProactiveResetHooks(
        () => proactiveScan,
        () => lateProactiveBrief,
      ),
      briefRefresh: {
        model: { complete: (work) => memory.completeBackgroundModel(work) },
        readPrompt: () => memory.readPrompt('space-brief-refresh.md'),
      },
      workingState: workingState.service,
      writeReview: taskWriteReviews(input, telemetry, {
        isByokSession,
        isByokModel: (selection) => isUnmanagedModelSelection(modelConfig(), selection),
      }),
      ...buildBunnyStateCompositionPart({
        state,
        conversationSearch: memory.conversationSearch,
        getBunnyContextConfig: input.options.getBunnyContextConfig,
        runner: input.product.runner,
        resolveFullLedgerBudgetTokens,
      }),
      ...(telemetry ? { telemetry } : {}),
      handoffHeader: (sessionId) =>
        readHandoffHeader(input.sessionSystem.canonicalHistory, sessionId),
      ...computerUseGrants(input.product.turnRuntimeFacts),
    },
    input.sessionSystem,
    {
      ...input.owners,
      runtimeConversation: gatedConversation,
      rawRuntimeConversation: runtimeConversation,
      isBunnyEnabled,
      modelConfig,
      taskModelCheck: createTaskModelCheck({ config: modelConfig, resolver: input.preparation }),
      ...(input.listModels ? { listModels: input.listModels } : {}),
    },
    input.nowMs,
  );
  lateStateView = bunny.services.stateView;
  const { proactiveBrief, proactiveDevControls, disposeImSpy } = composeBunnyProactiveFromOwners({
    options: input.options,
    sessionSystem: input.sessionSystem,
    nowMs: input.nowMs,
    bunnyServices: bunny.services,
    memory,
    gatedConversation,
    modelConfig,
    resolveModelLimits,
    automation: {
      cronService: input.owners.cron?.service,
      listAvailableSkills: executorSkills.listAvailableSkills,
      dataDir: input.options.dataDir,
    },
    warn: warnUpkeep,
  });
  lateProactiveBrief = proactiveBrief;
  bindLate({ ...bunny.services, bunnyProactiveBrief: proactiveBrief });
  if (state) {
    input.owners.mcp.runtime.onDidChangeServers(() => state.prefixes.toolSettingsChanged());
  }
  wireBunnyCoordinatorExtension({ input, memory, workingState, bunny, state });
  return assembleBunnyWithMemoryResult({
    input,
    bunny,
    memory,
    workingState,
    proactiveBrief,
    proactiveScan,
    idleUpkeep,
    proactiveDevControls,
    disposeImSpy,
    state,
    close,
  });
}

function wireBunnyCoordinatorExtension(ctx: {
  readonly input: Parameters<typeof composeBunnyWithMemory>[0];
  readonly memory: ReturnType<typeof initializeRuntimeBunnyMemory>;
  readonly workingState: ReturnType<typeof initializeWorkingState>;
  readonly bunny: ReturnType<typeof composeBunnyOwners>;
  readonly state: Parameters<typeof composeBunnyWithMemory>[0]['bunnyState'];
}): void {
  const { input, memory, workingState, bunny, state } = ctx;
  input.owners.turnSystem.bindCoordinatorExtension({
    memoryTools: memory.memoryTools,
    memoryPrompt: memory.memoryPrompt,
    segmentFeatures: createBunnyCompactionFeatures({
      workingState: workingState.service,
      worklines: bunny.services.worklines,
      assignments: bunny.services.assignments,
      stateView: withShadowConclusions(bunny.services.stateView),
      messages: input.sessionSystem.repositories.messages,
      conversationSearch: memory.conversationSearch,
      nowMs: input.nowMs,
      isMainConversation: (sessionId) => isBunnyMainConversation(input.sessionSystem, sessionId),
      ...(bunny.services.bunnyState?.cachedBackgroundDetails
        ? { cachedBackgroundDetails: bunny.services.bunnyState.cachedBackgroundDetails }
        : {}),
    }),
    ...lateTurnStateParts(state, input.product.runner),
  });
}

function assembleBunnyWithMemoryResult(ctx: {
  readonly input: Parameters<typeof composeBunnyWithMemory>[0];
  readonly bunny: ReturnType<typeof composeBunnyOwners>;
  readonly memory: ReturnType<typeof initializeRuntimeBunnyMemory>;
  readonly workingState: ReturnType<typeof initializeWorkingState>;
  readonly proactiveBrief: BunnyProactiveBriefService;
  readonly proactiveScan: BunnyProactiveScanService;
  readonly idleUpkeep: BunnyIdleUpkeepCoordinator;
  readonly proactiveDevControls: ReturnType<
    typeof composeProactiveBriefAndDevControls
  >['proactiveDevControls'];
  readonly disposeImSpy: () => void;
  readonly state: Parameters<typeof composeBunnyWithMemory>[0]['bunnyState'];
  readonly close: () => Promise<void>;
}) {
  const {
    input,
    bunny,
    memory,
    workingState,
    proactiveBrief,
    proactiveScan,
    idleUpkeep,
    proactiveDevControls,
    disposeImSpy,
    state,
    close,
  } = ctx;
  const lifecycle = bunny.lifecycle(
    memory.readyOwners(input.owners.miniAppComposition.ready),
    close,
  );
  return {
    services: {
      ...bunny.services,
      bunnyStoreState: input.options.bunnyStore,
      bunnyTaskTelemetry: createBunnyTaskTelemetry(
        input.options.runtimeOwnerKind,
        input.options.bunnyStore,
      ),
      bunnyAlertStore: createSqliteBunnyAlertActionStore(input.options.bunnyStore),
      bunnyMemory: memory.service,
      bunnyProactiveBrief: proactiveBrief,
      bunnyProactiveScan: proactiveScan,
      bunnyIdleUpkeep: idleUpkeep,
      bunnyProactiveDevControls: proactiveDevControls,
      workingState: workingState.service,
      bunnyMessageReactions: createBunnyMessageReactions({
        ...(bunny.services.extensionNotifier
          ? { onChanged: bunny.services.extensionNotifier.reactionUpdated }
          : {}),
        db: input.options.bunnyDb,
        nowMs: input.nowMs,
        isMainConversation: (sessionId) => isBunnyMainConversation(input.sessionSystem, sessionId),
      }),
      bunnyReadStates: createBunnyReadStates({ db: input.options.bunnyDb, nowMs: input.nowMs }),
      bunnyConversationSearch: memory.conversationSearch,
      ...(state ? { bunnyTrace: state.traceStore } : {}),
      bunnyDebug: buildBunnyDebugService({
        db: input.options.db,
        bunnyDb: input.options.bunnyDb,
        dataDir: input.options.dataDir,
        inspection: input.owners.turnSystem.inspection,
        cron: input.owners.cron,
        memory,
        assignmentTasks: input.sessionSystem.repositories.assignmentTasks,
        nowMs: input.nowMs,
      }),
    },
    ready: lifecycle.ready,
    recoverAssignments: bunny.recoverAssignments,
    recovery: (owner: Parameters<typeof startupRecoveryControls>[0], beginClose?: () => void) =>
      memory.recovery(
        owner,
        async () => {
          disposeImSpy();
          proactiveBrief.close();
          workingState.service.stop();
          await lifecycle.close();
        },
        () => {
          if (input.options.bunnyStore.hasData()) workingState.service.start();
          proactiveBrief.armDailyTimer();
        },
        beginClose,
      ),
  };
}

function lateTurnStateParts(
  state: Pick<LateBunnyState, 'port' | 'traceStore' | 'telemetry' | 'segmentRebuilt'> | undefined,
  runner: { readonly evalReporterFactory?: BunnyStateTraceSink } | undefined,
): Pick<CoordinatorTurnExtension, 'turnState' | 'segmentTrace' | 'segmentReset'> {
  if (!state) return {};
  return {
    turnState: state.port,
    segmentTrace: segmentTraceSink(state, runner),
    segmentReset: state.segmentRebuilt,
  };
}

function segmentTraceSink(
  state: Pick<LateBunnyState, 'traceStore' | 'telemetry'>,
  runner: { readonly evalReporterFactory?: BunnyStateTraceSink } | undefined,
): NonNullable<CoordinatorTurnExtension['segmentTrace']> {
  return (
    state.telemetry?.segmentTrace() ??
    recordingBunnyTraceSink(state.traceStore, runner?.evalReporterFactory)
  );
}

type MemoryOptions = Parameters<typeof initializeBunnyMemory>[0];
type MemoryModel = ConstructorParameters<typeof BunnyMemoryService>[0]['model'];
export function initializeRuntimeBunnyMemory(
  input: {
    options: Pick<
      MemoryOptions,
      'db' | 'bunnyDb' | 'dataDir' | 'scheduler' | 'eventBus' | 'mayCoordinate'
    > & {
      recoverPersistedState?: boolean;
      compatibility: { sessionHandoff: { cloud: MemoryOptions['quota'] } };
    };
    product: {
      preparation: { configBuilder: { config: MemoryOptions['config'] } };
    };
    preparation: MemoryOptions['preparation'];
    nowMs: () => number;
  },
  files: Pick<WorkspaceFileService, 'bindSaveInterceptor'>,
  extras: {
    readonly tools?: (
      source: BunnyMemorySessionSource,
    ) => NonNullable<CoordinatorTurnExtension['memoryTools']>;
    readonly readWorkingState?: () => string;
    readonly memoryEdited?: () => void;
    readonly telemetry?: Pick<BunnyTelemetry, 'failure' | 'memoryWritten' | 'searched'>;
    readonly memoryRead?: (sessionId: string, readable: boolean) => void;
    readonly afterLint?: { run(): Promise<unknown>; stop(): void };
  } = {},
) {
  const telemetry = extras.telemetry;
  const memoryWritten = (write: BunnyMemoryWrite) => telemetry?.memoryWritten(write);
  const conversationSearch = new BunnyConversationSearch({
    db: input.options.db,
    spaces: createBunnyStoreSearchSpaceLinks(input.options.bunnyDb),
    descriptions: storedMediaDescriptions(input.options.bunnyDb),
    nowMs: input.nowMs,
    warn: (error) => telemetry?.failure({ scope: 'search', error }),
  });
  const memory = initializeBunnyMemory({
    readWorkingState: extras.readWorkingState,
    ...(extras.afterLint ? { afterLint: extras.afterLint } : {}),
    ...input.options,
    preparation: input.preparation,
    config: input.product.preparation.configBuilder.config,
    quota: input.options.compatibility.sessionHandoff.cloud,
    nowMs: input.nowMs,
    warn: (error) => telemetry?.failure({ scope: 'memory', error: memoryFailure(error) }),
    warnUpkeep: (error) => telemetry?.failure({ scope: 'upkeep', error }),
    memoryWritten,
    search: {
      mainSessionId: () => conversationSearch.currentMainSessionId(),
      search: (sessionId, args) => conversationSearch.search(sessionId, args, { inTurn: false }),
      read: (sessionId, args) => conversationSearch.read(sessionId, args),
    },
  });
  const extra = extras.tools?.(memory.service.source);
  const memoryTools: NonNullable<CoordinatorTurnExtension['memoryTools']> = (identity) => [
    ...memory.tools(identity),
    ...createConversationSearchTools(conversationSearch, identity, (tool, ms, turn) =>
      telemetry?.searched(tool, ms, turn),
    ),
    ...(extra?.(identity) ?? []),
  ];
  const memoryRoot = bunnyMemoryRoot(input.options.dataDir);
  files.bindSaveInterceptor(
    async (path, content, save) => {
      let result: Awaited<ReturnType<typeof save>>;
      try {
        result = await memory.service.store.editFile(path, content, save);
      } catch (error) {
        if (await isMemoryFile(memoryRoot, path)) memoryWritten({ op: 'edit', outcome: 'failed' });
        throw error;
      }
      if ((await memoryRelativePath(memoryRoot, path)) !== undefined) {
        extras.memoryEdited?.();
        memoryWritten({ op: 'edit', outcome: 'ok' });
      }
      return result;
    },
    (path) => isMemoryFile(memoryRoot, path),
  );
  return {
    service: memory.service,
    conversationSearch,
    runBackgroundModel: memory.runBackgroundModel,
    completeBackgroundModel: memory.completeBackgroundModel,
    completeProactiveScanModel: memory.completeProactiveScanModel,
    checkDefaultModelQuotaAllowed: memory.checkDefaultModelQuotaAllowed,
    getDevQuotaOverride: memory.getDevQuotaOverride,
    setDevQuotaOverride: memory.setDevQuotaOverride,
    armIdleTimer: () => memory.start(),
    triggerIdleUpkeep: () => extras.afterLint?.run(),
    readPrompt: memory.readPrompt,
    memoryTools,
    memoryPrompt: async ({ sessionId }: { readonly sessionId: string }) => {
      if (!isBunnyMemoryEnabledInConfig(input.product.preparation.configBuilder.config()))
        return '';
      let readable = true;
      const text = await memory.service.renderBunnyMemory(() => {
        readable = false;
      });
      extras.memoryRead?.(sessionId, readable);
      return text;
    },
    readyOwners: (ready: () => Promise<void>) => async () => {
      await ready();
      if (
        conversationSearch.hasMainConversation() &&
        isBunnyEnabledInConfig(input.product.preparation.configBuilder.config())
      )
        await memory.ready();
    },
    recovery: (
      lifecycle: Parameters<typeof startupRecoveryControls>[0],
      close: () => Promise<void>,
      startOwners?: () => void,
      beginClose?: () => void,
    ) => {
      const recovery = startupRecoveryControls(
        lifecycle,
        async () => {
          await conversationSearch.close();
          await memory.close();
          await close();
        },
        beginClose,
      );
      return {
        ...recovery,
        startStartupRecovery: () => {
          if (input.options.recoverPersistedState !== false) {
            if (conversationSearch.hasMainConversation()) {
              if (isBunnyEnabledInConfig(input.product.preparation.configBuilder.config()))
                memory.start();
              conversationSearch.startBackfill();
            }
            startOwners?.();
          }
          return recovery.startStartupRecovery();
        },
      };
    },
  };
}

function spaceTidySpaces(library: {
  summary(): { readonly spaces: readonly { readonly id: string; readonly name: string }[] };
  readContext(id: string): {
    readonly goal: string;
    readonly summary: string;
    readonly revision: string;
  };
  tidyContext(input: {
    readonly id: string;
    readonly revision: string;
    readonly summary: string;
    readonly nowMs: number;
  }): Promise<{ readonly revision: string; readonly changed: boolean; readonly summary: string }>;
}): SpaceTidySpaces {
  return {
    list: () =>
      library.summary().spaces.map((space) => {
        const context = library.readContext(space.id);
        return {
          id: space.id,
          name: space.name,
          goal: context.goal,
          summary: context.summary,
          revision: context.revision,
        };
      }),
    publish: (input) => library.tidyContext(input),
  };
}

async function isMemoryFile(memoryRoot: string, path: string): Promise<boolean> {
  try {
    return (await memoryRelativePath(memoryRoot, path)) !== undefined;
  } catch {
    return false;
  }
}

function memoryRunOutcome(result: {
  status: string;
  reason?: string;
}): BunnyMemoryWrite['outcome'] {
  if (result.status === 'ok') return 'ok';
  return result.reason === 'model-unavailable' ? 'failed' : 'skipped';
}

type ToolLoopInput = {
  readonly prompt: string;
  readonly briefing: string;
  readonly tools: readonly MemoryAgentToolDefinition[];
  readonly signal: AbortSignal;
};

function initializeBunnyMemory(options: {
  db: ConstructorParameters<typeof BunnyMemorySessionSource>[0];
  bunnyDb: ConstructorParameters<typeof BunnyMemorySessionSource>[1];
  dataDir: string;
  scheduler?: Parameters<typeof bindBunnyMemoryTriggers>[0]['scheduler'];
  eventBus: { subscribe(observer: { next(event: GlobalEvent): void }): () => void };
  mayCoordinate?: CoordinatorSessionJudge;
  preparation: Pick<ProductionAgentPreparation, 'resolveModel'> &
    Partial<Pick<ProductionAgentPreparation, 'modelAccessBindingState'>>;
  config: () => {
    memory?: Partial<Omit<MemoryConfig, 'v2'>> & { v2?: Partial<MemoryConfig['v2']> };
    defaultModel?: string;
    minimaxModelSource?: string;
    provider?: unknown;
    minimax_api?: unknown;
    custom_provider?: unknown;
    bunny?: { enabled?: boolean; memory?: { enabled?: boolean }; helperAgents?: boolean };
  };
  quota?: Omit<MemorySubscriptionQuotaOptions, 'nowMs'>;
  nowMs: () => number;
  warn: (error: unknown) => void;
  /** Failures of the background upkeep models: space brief refresh, space tidy, proactive scan. */
  warnUpkeep: (error: unknown) => void;
  memoryWritten: (write: BunnyMemoryWrite) => void;
  readWorkingState?: () => string;
  search?: ConstructorParameters<typeof BunnyMemoryService>[0]['search'];
  afterLint?: { run(): Promise<unknown>; stop(): void };
}) {
  const readPrompt = async (name: string) =>
    readFile(join(await resolveBuiltinPromptAssetsDir(), 'bunny', name), 'utf8');
  const execution = new MemoryExecutionLedger(options.db, options.nowMs);
  const defaultModelName = () => options.config().defaultModel ?? 'minimax/MiniMax-M3';
  const completion = createGlobalMemoryModelCompletion({
    preparation: options.preparation,
    defaultModelName,
    nowMs: options.nowMs,
    modelCalls: execution.modelCalls,
  });
  const backgroundCompletion = createGlobalMemoryModelCompletion({
    preparation: options.preparation,
    defaultModelName,
    nowMs: options.nowMs,
  });
  const config = () =>
    resolveMemoryV2Config({
      ...options.config().memory?.v2,
      captureReasoningEffort: 'low',
      consolidationReasoningEffort: 'medium',
    });
  const quota = options.quota
    ? new MemorySubscriptionQuota({ ...options.quota, nowMs: options.nowMs })
    : undefined;
  let devQuotaOverride: ProactiveDevQuotaOverride | null = null;
  const readEffectiveQuota = async (
    modelName: string,
    readOptions?: { readonly bypassCache?: boolean },
  ) => {
    if (devQuotaOverride !== null) return devQuotaOverride;
    return quota ? quota.read(modelName, readOptions) : undefined;
  };
  const gateway = new MemoryV2ModelGateway({
    config,
    completion,
    readPrompt: (kind) =>
      readPrompt(kind === 'consolidation' ? 'memory-lint.md' : 'memory-capture.md'),
    readSubscriptionQuota: quota ? (name) => quota.read(name) : undefined,
  });
  const isBunnyEnabled = () => isBunnyEnabledInConfig(options.config());
  const isMemoryEnabled = () => isBunnyMemoryEnabledInConfig(options.config());
  const warnMemoryModel = (error: unknown) => options.warn(memoryModelFailure(error));
  const warnUpkeepModel = (error: unknown) => options.warnUpkeep(upkeepModelFailure(error));
  const modelFingerprint = (modelName: string | undefined) => {
    const rawConfig = options.config();
    const effectiveModel = modelName ?? rawConfig.defaultModel;
    const providerKey = extractProviderKeyFromModelName(effectiveModel);
    return computeMemoryModelConfigFingerprint({
      modelName: effectiveModel,
      runtimeConfig: rawConfig,
      extensionBindingState: providerKey
        ? options.preparation.modelAccessBindingState?.(providerKey)
        : undefined,
    });
  };

  const runBackgroundModel = async (
    input: ToolLoopInput & { readonly kind: 'capture' | 'lint' | 'tidy' },
  ): ReturnType<MemoryModel['run']> => {
    if (input.kind === 'tidy') {
      return executeTidyToolLoop({
        isBunnyEnabled,
        defaultModelName,
        backgroundCompletion,
        readQuota: readEffectiveQuota,
        warn: warnUpkeepModel,
        input,
      });
    }
    return executeLegacyMemoryToolLoop({
      kind: input.kind,
      gateway,
      completion,
      config,
      warn: warnMemoryModel,
      input,
    });
  };

  const service = new BunnyMemoryService({
    store: new BunnyMemoryFileStore(options.dataDir, options.nowMs, options.warn),
    source: new BunnyMemorySessionSource(options.db, options.bunnyDb, options.nowMs),
    ledger: execution,
    readWorkingState: options.readWorkingState,
    ...(options.search ? { search: options.search } : {}),
    nowMs: options.nowMs,
    warn: options.warn,
    readPrompt,
    readMethods: async () =>
      renderBunnyMemorySections(
        renderBunnyHelperAgentSections(
          await readPrompt('system-prompt.md'),
          isBunnyHelperAgentsEnabledInConfig(options.config()),
        ),
        isMemoryEnabled(),
      ),
    enabled: isMemoryEnabled,
    model: {
      async run(input) {
        const result = await runBackgroundModel(input);
        options.memoryWritten({ op: input.kind, outcome: memoryRunOutcome(result) });
        return result;
      },
    },
  });

  const scanConfigBreaker = new MemoryModelConfigCircuitBreaker();
  const checkDefaultModelQuotaAllowed = createDefaultModelQuotaChecker({
    isBunnyEnabled,
    defaultModelName,
    modelFingerprint,
    configBreaker: scanConfigBreaker,
    backgroundCompletion,
    readQuota: readEffectiveQuota,
    warn: warnUpkeepModel,
  });

  const lifecycle = bindBunnyMemoryTriggers({
    service,
    scheduler: options.scheduler,
    nowMs: options.nowMs,
    events: scopeEventsToCoordinatorSessions(
      options.eventBus,
      options.mayCoordinate ?? (() => true),
    ),
    warn: options.warn,
    enabled: isBunnyEnabled,
    memoryEnabled: isMemoryEnabled,
    idleJobIdStore: createBunnyProactiveIdleJobStore(options.bunnyDb),
    lastUserActivityAtMs: () => readBunnyProactiveLastUserActiveAtMs(options.bunnyDb),
    ...(options.afterLint
      ? { afterLint: reportingUpkeepFailures(options.afterLint, options.warnUpkeep) }
      : {}),
  });
  const { completeBackgroundModel, completeProactiveScanModel } = createBriefModelCompleters({
    isBunnyEnabled,
    selectBackgroundModelName: () =>
      config().consolidationModel?.trim() || config().captureModel?.trim() || defaultModelName(),
    defaultModelName,
    modelFingerprint,
    scanConfigBreaker,
    backgroundCompletion,
    readQuota: readEffectiveQuota,
    warn: warnUpkeepModel,
  });
  return {
    service,
    ...lifecycle,
    runBackgroundModel,
    completeBackgroundModel,
    completeProactiveScanModel,
    checkDefaultModelQuotaAllowed,
    getDevQuotaOverride: () => devQuotaOverride,
    setDevQuotaOverride: (override: ProactiveDevQuotaOverride | null) => {
      devQuotaOverride = override;
    },
    readPrompt,
    tools: (input: { sessionId: string; turnId: string; agentName: string }) =>
      input.agentName === BUNNY_AGENT_NAME && isMemoryEnabled()
        ? [createBunnyRememberTool(service, input, options.memoryWritten)]
        : [],
  };
}
