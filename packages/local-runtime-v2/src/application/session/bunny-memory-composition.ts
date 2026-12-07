import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isBunnyEnabledInConfig,
  isBunnyHelperAgentsEnabledInConfig,
  isBunnyMemoryEnabledInConfig,
  type MemoryConfig,
} from '@mavis/config';
import type { PromptSnapshotSource } from '@mavis/agent-runtime';
import type { GlobalEvent } from '@mavis/shared/global-events';
import {
  readPromptWithBuiltinFallback,
  renderBunnyHelperAgentSections,
  renderBunnyMemorySections,
} from '../../service/agent/index.js';
import { resolveBuiltinPromptAssetsDir } from '../../service/prompt-config/index.js';
import {
  createGlobalMemoryModelCompletion,
  type CoordinatorTurnExtension,
  type SegmentContextConfig,
  type ProductionAgentPreparation,
  type TurnSystemOwner,
} from '../../service/turn-system/index.js';
import {
  MemoryExecutionLedger,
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
  BunnySpaceTidyService,
  recordingBunnyTraceSink,
  createBunnyTaskTelemetry,
  createBunnyStoreSearchSpaceLinks,
  storedMediaDescriptions,
  memoryFailure,
  memoryModelFailure,
  type BunnyMemoryWrite,
  type BunnyStateTraceSink,
  type BunnyTelemetry,
  type SpaceTidySpaces,
  createBunnyMessageReactions,
  createBunnyReadStates,
} from '../../service/bunny/index.js';
import {
  clearWorkingStateLedger,
  initializeWorkingState,
} from '../../service/working-state/index.js';
import { SAFETY_SCENE, type ContentSafetyService } from '../../service/content-safety/index.js';
import { initializeBunnyWriteReview } from '../../service/write-review/index.js';
import { clearDeliveryBaselines } from '../../service/assignment/index.js';
import {
  createComputerUseTaskGrantStore,
  type ComputerUseSelectionResolver,
} from '../../service/computer-use/index.js';

import { composeBunnyOwners } from './bunny-composition.js';
import {
  isBunnyMainConversation,
  type LateBunnyState,
  withShadowConclusions,
} from './assignment-snapshot-product.js';
import { createBunnyCompactionFeatures, readHandoffHeader } from './bunny-compaction-features.js';
import { gateBunnyCommunication } from './bunny-enabled-gate.js';
import { createTaskModelCheck } from './bunny-task-model-check.js';
import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import type { WorkspaceFileService } from '../../service/workspace/index.js';
import { startupRecoveryControls } from './runtime-services-lifecycle.js';
import {
  scopeEventsToCoordinatorSessions,
  type CoordinatorSessionJudge,
} from './coordinator-turn-scope.js';

/** A task grant reuses the explicit-selection store: one record, one set of gates. */
function computerUseGrants(facts: ComputerUseSelectionResolver | undefined): {
  computerUseGrants?: { save(sessionId: string): Promise<boolean> };
} {
  const store = createComputerUseTaskGrantStore(facts);
  return store ? { computerUseGrants: store } : {};
}

/**
 * The ledger's pre-write review. A stored entry is replayed into every later turn's prompt, so
 * it is reviewed while the caller can still reword it. Without a safety service every write
 * fails open and is recorded, rather than the gate silently disappearing.
 */
type ReviewTelemetry = { failure(input: { scope: 'ledger'; error: unknown }): void } | undefined;

/**
 * A Bunny write review under one scene. Its errors are counted under the ledger's failure scope,
 * as every Bunny write review's are.
 */
function bunnyWriteReview(
  input: { readonly safety?: ContentSafetyService },
  telemetry: ReviewTelemetry,
  scene: (typeof SAFETY_SCENE)[keyof typeof SAFETY_SCENE],
) {
  return initializeBunnyWriteReview({
    ...(input.safety ? { review: input.safety } : {}),
    scene,
    // Without telemetry the gate's default warn logs the error name, so a review error is never silent.
    ...(telemetry
      ? { warn: (error: unknown) => telemetry.failure({ scope: 'ledger', error }) }
      : {}),
    // onDegraded is left to the gate's default: a `bunny.write_review.degraded` warn line
    // with reason, scene and length (never the text), so a fail-open write is never silent.
  });
}

/**
 * Each task field reviewed under its own scene whichever entry writes it, so the review judges it
 * as what it is. The four dispatch fields share the dispatch scene, as the safety scenes list
 * them, so they share one gate and a dispatch goes for review as one request. A field that gets a
 * scene of its own gets a gate of its own, and is then reviewed apart.
 */
function taskWriteReviews(
  input: { readonly safety?: ContentSafetyService },
  telemetry: ReviewTelemetry,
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
  };
}

export function composeBunnyWithMemory(
  input: Parameters<typeof initializeRuntimeBunnyMemory>[0] & {
    product: {
      preparation: { configBuilder: { config: () => LocalRuntimeConfig } };
      /** The trajectory Bunny's state injections are recorded in (spec 17.1). */
      runner?: { readonly evalReporterFactory?: BunnyStateTraceSink };
      /**
       * Computer Use facts; `resolveComputerUseSelection` is the explicit-selection store a task
       * grant reuses. Absent, or without it, a dispatch asking for Computer Use is refused.
       */
      turnRuntimeFacts?: ComputerUseSelectionResolver;
    };
    /** The models the Bunny settings page offers. */
    listModels?: Parameters<typeof composeBunnyOwners>[2]['listModels'];
    /** Pre-write content review for the ledger; absent means every ledger write fails open. */
    safety?: ContentSafetyService;
    options: Omit<Parameters<typeof composeBunnyOwners>[0], 'withMemoryLock'> & {
      readonly runtimeOwnerKind?: string;
      /** The live Bunny remote switches; the emergency rebuild runs under them (spec 13). */
      readonly getBunnyContextConfig?: () => SegmentContextConfig | undefined;
    };
    sessionSystem: Parameters<typeof composeBunnyOwners>[1];
    owners: Parameters<typeof composeBunnyOwners>[2] & {
      turnSystem: Pick<TurnSystemOwner, 'bindCoordinatorExtension'>;
      miniAppComposition: { ready(): Promise<void> };
      mcp: { runtime: { onDidChangeServers(listener: () => void): () => void } };
    };
    /** Bunny's delta block, frozen prefix, trace and telemetry, bound before the Bunny owners exist. */
    bunnyState?: Pick<
      LateBunnyState,
      'prefixes' | 'traceStore' | 'port' | 'telemetry' | 'memoryReads' | 'segmentRebuilt'
    >;
  },
  files: Pick<WorkspaceFileService, 'bindSaveInterceptor'>,
  close: () => Promise<void>,
  /** Binds the owners that ports created before Bunny read late. */
  bindLate: (owners: ReturnType<typeof composeBunnyOwners>['services']) => void,
) {
  const state = input.bunnyState;
  const telemetry = state?.telemetry;
  const writeReview = bunnyWriteReview(input, telemetry, SAFETY_SCENE.BunnyLedgerText);
  const workingState = initializeWorkingState({
    db: input.options.bunnyDb,
    messages: input.options.db,
    nowMs: input.nowMs,
    agentName: BUNNY_AGENT_NAME,
    warn: (error) => telemetry?.failure({ scope: 'ledger', error }),
    // Reviewed before the row is written: a stored entry is replayed into every later turn's
    // prompt, and a verdict that only arrived then would leave nobody able to reword it.
    writeReview,
  });
  let spaceTidy: BunnySpaceTidyService | undefined;
  const memory = initializeRuntimeBunnyMemory(input, files, {
    // The ledger tool shares remember's main-conversation check and user-message source.
    tools: (source) => (identity) => workingState.tools(source, identity),
    readWorkingState: () => workingState.service.renderEvidence(),
    // The daily idle window tidies space summaries right after memory upkeep.
    afterLint: {
      run: async () => spaceTidy?.run(),
      stop: () => spaceTidy?.stop(),
    },
    // Spec 8.4: the user editing or deleting memory in settings refreshes the next Turn's prompt.
    ...(state
      ? { memoryEdited: () => state.prefixes.memoryEdited(), memoryRead: state.memoryReads.read }
      : {}),
    ...(telemetry ? { telemetry } : {}),
  });
  spaceTidy = new BunnySpaceTidyService({
    spaces: spaceTidySpaces(input.sessionSystem.artifactCatalog.library),
    model: { run: (work) => memory.runBackgroundModel({ ...work, kind: 'tidy' }) },
    readPrompt: () => memory.readPrompt('space-tidy.md'),
    nowMs: input.nowMs,
    warn: (error) => telemetry?.failure({ scope: 'memory', error: memoryFailure(error) }),
  });
  const modelConfig = input.product.preparation.configBuilder.config;
  const bunny = composeBunnyOwners(
    {
      ...input.options,
      // Reset and restore replace the memory directory; a restored memory over the limit is evicted.
      withMemoryLock: (run) => memory.service.store.withReplacement(run),
      workingState: workingState.service,
      // Task records and reports are reviewed too, whatever model the Session runs.
      writeReview: taskWriteReviews(input, telemetry),
      ...(state
        ? {
            bunnyState: {
              prefixes: state.prefixes,
              conversationSearch: memory.conversationSearch,
              ...(input.options.getBunnyContextConfig
                ? { getBunnyContextConfig: input.options.getBunnyContextConfig }
                : {}),
              memoryUnreadable: state.memoryReads.unreadable,
              // A part a Turn left out is traced where the coordinator's handlings are (12.1).
              emergencyTrace: segmentTraceSink(state, input.product.runner),
            },
            trace: state.traceStore,
          }
        : {}),
      ...(telemetry ? { telemetry } : {}),
      handoffHeader: (sessionId) =>
        readHandoffHeader(input.sessionSystem.canonicalHistory, sessionId),
      ...computerUseGrants(input.product.turnRuntimeFacts),
    },
    input.sessionSystem,
    {
      ...input.owners,
      // The Bunny beta switch holds task reports and handoff notices for Bunny.
      runtimeConversation: gateBunnyCommunication(input.owners.runtimeConversation, () =>
        isBunnyEnabledInConfig(modelConfig()),
      ),
      modelConfig,
      taskModelCheck: createTaskModelCheck({ config: modelConfig, resolver: input.preparation }),
      ...(input.listModels ? { listModels: input.listModels } : {}),
    },
    input.nowMs,
  );
  bindLate(bunny.services);
  // Spec 8.3: the user's MCP changes refresh Bunny's frozen tools next Turn.
  if (state)
    input.owners.mcp.runtime.onDidChangeServers(() => state.prefixes.toolSettingsChanged());
  // Everything Bunny's Turns read from the Bunny owners, bound in one go.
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
    }),
    ...lateTurnStateParts(state, input.product.runner),
  });
  const lifecycle = bunny.lifecycle(
    memory.readyOwners(input.owners.miniAppComposition.ready),
    close,
  );
  const cron = input.owners.cron;
  return {
    services: {
      ...bunny.services,
      bunnyStoreState: input.options.bunnyStore,
      bunnyTaskTelemetry: createBunnyTaskTelemetry(
        input.options.runtimeOwnerKind,
        input.options.bunnyStore,
      ),
      bunnyMemory: memory.service,
      workingState: workingState.service,
      bunnyMessageReactions: createBunnyMessageReactions({
        db: input.options.bunnyDb,
        nowMs: input.nowMs,
        isMainConversation: (sessionId) => isBunnyMainConversation(input.sessionSystem, sessionId),
      }),
      bunnyReadStates: createBunnyReadStates({ db: input.options.bunnyDb, nowMs: input.nowMs }),
      bunnyConversationSearch: memory.conversationSearch,
      ...(state ? { bunnyTrace: state.traceStore } : {}),
    },
    ready: lifecycle.ready,
    recoverAssignments: bunny.recoverAssignments,
    recovery: (owner: Parameters<typeof startupRecoveryControls>[0], beginClose?: () => void) =>
      memory.recovery(
        owner,
        async () => {
          workingState.service.stop();
          await lifecycle.close();
        },
        // A store that holds nothing has no ledger entry to expire.
        () => {
          if (input.options.bunnyStore.hasData()) workingState.service.start();
        },
        beginClose,
      ),
  };
}

/** Bunny's Turn state and the trace segment compaction reports to, once the late state exists. */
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

/**
 * The trace segment compaction and the emergency rebuild report to: recorded for Developer
 * Tools, then projected to Session Clio (spec 17.1); the telemetry also reports each
 * compaction's result.
 */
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
      promptSnapshots?: PromptSnapshotSource;
    };
    preparation: MemoryOptions['preparation'];
    nowMs: () => number;
  },
  files: Pick<WorkspaceFileService, 'bindSaveInterceptor'>,
  extras: {
    /** Further Bunny product tools that read the main conversation through the memory source. */
    readonly tools?: (
      source: BunnyMemorySessionSource,
    ) => NonNullable<CoordinatorTurnExtension['memoryTools']>;
    /** The working-state ledger the memory recorder reads as evidence (13.7). */
    readonly readWorkingState?: () => string;
    /** The user saved a Bunny memory file in settings. */
    readonly memoryEdited?: () => void;
    /** Memory and search failures, and memory writes. */
    readonly telemetry?: Pick<BunnyTelemetry, 'failure' | 'memoryWritten' | 'searched'>;
    /** Whether memory could be read for a Session's system prompt (emergency rebuild spec 7.1). */
    readonly memoryRead?: (sessionId: string, readable: boolean) => void;
    /**
     * Upkeep run in the daily idle window after memory: the space context tidy, which needs the
     * Bunny owners that are built after this function returns.
     */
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
    promptSnapshots: input.product.promptSnapshots,
    quota: input.options.compatibility.sessionHandoff.cloud,
    nowMs: input.nowMs,
    // A known kind of memory failure is counted under its own code (spec 3.10).
    warn: (error) => telemetry?.failure({ scope: 'memory', error: memoryFailure(error) }),
    memoryWritten,
    // The consolidator checks notes against the main conversation's original text.
    search: {
      mainSessionId: () => conversationSearch.currentMainSessionId(),
      search: (sessionId, args) => conversationSearch.search(sessionId, args, { inTurn: false }),
      read: (sessionId, args) => conversationSearch.read(sessionId, args),
    },
  });
  const extra = extras.tools?.(memory.service.source);
  // `remember` follows the memory switch (see `memory.tools`); the history tools and the
  // working-state ledger are not memory and stay either way.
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
    /** The background model, for the space tidy's own runs outside any Turn. */
    runBackgroundModel: memory.runBackgroundModel,
    /** A Bunny prompt asset, read with the builtin fallback the memory prompts use. */
    readPrompt: memory.readPrompt,
    /** remember, conversation search and the extra tools, for Bunny's Turns. */
    memoryTools,
    /**
     * The `<bunny-memory>` block that closes Bunny's system prompt; whether memory could be read
     * for it is recorded per Session (emergency rebuild spec 7.1). Off, the block is empty and the
     * existing file is left alone.
     */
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
      // A user who never entered Bunny gets no memory directory and no background upkeep;
      // the first Bunny main-conversation event prepares memory (see the triggers). Off, nothing
      // is prepared: no directory is created and no stored idle timer is armed.
      if (
        conversationSearch.hasMainConversation() &&
        isBunnyMemoryEnabledInConfig(input.product.preparation.configBuilder.config())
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
            // Memory's own upkeep starts only while it is on; conversation backfill serves Bunny's
            // Turns either way.
            if (conversationSearch.hasMainConversation()) {
              if (isBunnyMemoryEnabledInConfig(input.product.preparation.configBuilder.config()))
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

/**
 * The space summaries the tidy reads and its one checked write, over the artifact catalog's
 * library: `readContext` is the same read `mavis space context read` does, and `tidyContext`
 * the same serialized write, with the replaced summary moved to the archive.
 */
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

/** Whether a failed save was of a memory file; a path that cannot be resolved is not. */
async function isMemoryFile(memoryRoot: string, path: string): Promise<boolean> {
  try {
    return (await memoryRelativePath(memoryRoot, path)) !== undefined;
  } catch {
    return false;
  }
}

/** A capture or lint run as a memory write: done, held back, or failed for the model. */
function memoryRunOutcome(result: {
  status: string;
  reason?: string;
}): BunnyMemoryWrite['outcome'] {
  if (result.status === 'ok') return 'ok';
  return result.reason === 'model-unavailable' ? 'failed' : 'skipped';
}

function retryTime(error: unknown): number {
  return typeof error === 'object' && error !== null && 'retryAtMs' in error
    ? Number(error.retryAtMs)
    : 0;
}

function initializeBunnyMemory(options: {
  db: ConstructorParameters<typeof BunnyMemorySessionSource>[0];
  bunnyDb: ConstructorParameters<typeof BunnyMemorySessionSource>[1];
  dataDir: string;
  scheduler?: Parameters<typeof bindBunnyMemoryTriggers>[0]['scheduler'];
  eventBus: { subscribe(observer: { next(event: GlobalEvent): void }): () => void };
  /** The triggers hear only of the Sessions that may be a coordinator's own. */
  mayCoordinate?: CoordinatorSessionJudge;
  preparation: Pick<ProductionAgentPreparation, 'resolveModel'>;
  config: () => {
    memory?: Partial<Omit<MemoryConfig, 'v2'>> & { v2?: Partial<MemoryConfig['v2']> };
    defaultModel?: string;
    bunny?: { enabled?: boolean; memory?: { enabled?: boolean }; helperAgents?: boolean };
  };
  promptSnapshots?: PromptSnapshotSource;
  quota?: Omit<MemorySubscriptionQuotaOptions, 'nowMs'>;
  nowMs: () => number;
  warn: (error: unknown) => void;
  /** A remember call, or a capture or lint model run, finished. */
  memoryWritten: (write: BunnyMemoryWrite) => void;
  readWorkingState?: () => string;
  search?: ConstructorParameters<typeof BunnyMemoryService>[0]['search'];
  /** Upkeep run in the daily idle window after memory: the space context tidy. */
  afterLint?: { run(): Promise<unknown>; stop(): void };
}) {
  const readPrompt = async (name: string) => {
    const key = `bunny/${name}`;
    const builtin = await readFile(join(await resolveBuiltinPromptAssetsDir(), key), 'utf8');
    return readPromptWithBuiltinFallback({ source: options.promptSnapshots, key, builtin });
  };
  const execution = new MemoryExecutionLedger(options.db, options.nowMs);
  const completion = createGlobalMemoryModelCompletion({
    preparation: options.preparation,
    defaultModelName: () => options.config().defaultModel ?? 'minimax/MiniMax-M3',
    nowMs: options.nowMs,
    modelCalls: execution.modelCalls,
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
  const gateway = new MemoryV2ModelGateway({
    config,
    completion,
    readPrompt: (kind) =>
      readPrompt(kind === 'consolidation' ? 'memory-lint.md' : 'memory-capture.md'),
    readSubscriptionQuota: quota ? (name) => quota.read(name) : undefined,
  });
  const service = new BunnyMemoryService({
    store: new BunnyMemoryFileStore(options.dataDir, options.nowMs, options.warn),
    source: new BunnyMemorySessionSource(options.db, options.bunnyDb, options.nowMs),
    ledger: execution,
    readWorkingState: options.readWorkingState,
    ...(options.search ? { search: options.search } : {}),
    nowMs: options.nowMs,
    warn: options.warn,
    readPrompt,
    // The lint model reads the methods Bunny follows now, helper paragraphs included or not.
    readMethods: async () =>
      renderBunnyMemorySections(
        renderBunnyHelperAgentSections(
          await readPrompt('system-prompt.md'),
          isBunnyHelperAgentsEnabledInConfig(options.config()),
        ),
        isBunnyMemoryEnabledInConfig(options.config()),
      ),
    // Off, no capture or lint runs, whoever asks: the idle timer, startup or developer replay.
    enabled: () => isBunnyMemoryEnabledInConfig(options.config()),
    model: {
      async run(input) {
        const result = await runBackgroundModel(input);
        options.memoryWritten({ op: input.kind, outcome: memoryRunOutcome(result) });
        return result;
      },
    },
  });
  /**
   * A background model run outside any Turn, under the memory pipeline's quota guard, model
   * choice and reporting: memory capture and lint, and the space context tidy.
   */
  async function runBackgroundModel(input: {
    readonly kind: 'capture' | 'lint' | 'tidy';
    readonly prompt: string;
    readonly briefing: string;
    readonly tools: readonly MemoryAgentToolDefinition[];
    readonly signal: AbortSignal;
  }): ReturnType<MemoryModel['run']> {
    const kind = input.kind === 'capture' ? 'capture' : 'consolidation';
    const quotaState = await gateway.readQuota(kind);
    if (
      quotaState.status === 'available' &&
      [quotaState.fiveHour, quotaState.weekly].some(
        (value) => typeof value === 'number' && value < 20,
      )
    )
      return { status: 'skipped', reason: 'quota-below-20-percent' };
    const reasoningEffort = input.kind === 'capture' ? ('low' as const) : ('medium' as const);
    const selected = kind === 'capture' ? config().captureModel : config().consolidationModel;
    try {
      const model = await completion.resolveModel({
        kind,
        reasoningEffort,
        modelName: selected,
      });
      const result = await completion.runToolLoop({
        kind,
        reasoningEffort,
        modelName: model.modelName,
        systemPrompt: input.prompt,
        briefing: input.briefing,
        tools: input.tools,
        maxTurns: 32,
        maxOutputTokens: model.maxOutputTokens,
        signal: input.signal,
      });
      if (result.status !== 'completed') throw new Error(result.status);
      return { status: 'ok' };
    } catch (error) {
      // The memory service backs off from this result; the failure is told by its kind.
      options.warn(memoryModelFailure(error));
      const retryAtMs = retryTime(error);
      return {
        status: 'skipped',
        reason: 'model-unavailable',
        ...(retryAtMs ? { retryAtMs } : {}),
      };
    }
  }
  const lifecycle = bindBunnyMemoryTriggers({
    service,
    scheduler: options.scheduler,
    nowMs: options.nowMs,
    events: scopeEventsToCoordinatorSessions(
      options.eventBus,
      options.mayCoordinate ?? (() => true),
    ),
    warn: options.warn,
    enabled: () => isBunnyMemoryEnabledInConfig(options.config()),
    ...(options.afterLint ? { afterLint: options.afterLint } : {}),
  });
  return {
    service,
    ...lifecycle,
    /** The background model under the memory pipeline's quota guard, for the space tidy too. */
    runBackgroundModel,
    readPrompt,
    tools: (input: { sessionId: string; turnId: string; agentName: string }) =>
      input.agentName === BUNNY_AGENT_NAME && isBunnyMemoryEnabledInConfig(options.config())
        ? [createBunnyRememberTool(service, input, options.memoryWritten)]
        : [],
  };
}
