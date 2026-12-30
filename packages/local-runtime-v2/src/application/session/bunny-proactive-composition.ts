import type { AfterToolCallHandler, AgentExtension, TurnEndHandler } from '@mavis/agent-runtime';
import { isBunnyEnabledInConfig } from '@mavis/config';
import type { GlobalEvent } from '@mavis/shared/global-events';
import {
  BUNNY_AGENT_NAME,
  type bindBunnyMemoryTriggers,
  BunnyDebugResetService,
  BunnyProactiveBriefService,
  BunnyProactiveScanService,
  createBunnyProactiveDevControls,
  type BunnyMemoryService,
  type BunnyProactiveDevControls,
  type ProactiveDevQuotaOverride,
  type ProactiveModelWindowLimits,
} from '../../service/bunny/index.js';
import type { BunnyInbox } from '../../service/bunny-inbox/index.js';
import { registerVerifyImSpyDeliveryObserver } from '../../service/channel-system/index.js';
import {
  createAssignmentTaskDevFixtures,
  readSpaceContextActivityMap,
  type AssignmentTaskDevFixtures,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';
import {
  modelConfigForRef,
  parseSourceQualifiedModelKey,
  type LocalRuntimeConfig,
} from '../../service/model-system/index.js';
import {
  clearDeliveryBaselines,
  taskErrorReason,
  type AssignmentStateView,
} from '../../service/assignment/index.js';
import { clearWorkingStateLedger } from '../../service/working-state/index.js';
import type {
  ProductionAgentPreparation,
  TurnWakeReason,
} from '../../service/turn-system/index.js';
import type {
  BunnyCompositionOptions as CompositionOptions,
  BunnyCompositionOwners as CompositionOwners,
} from './bunny-composition-contracts.js';

export function createProactiveResetHooks(
  readScan: () => Pick<BunnyProactiveScanService, 'noteBunnyReset'> | undefined,
  readBrief: () => { resetRuntimeState?: () => void; armDailyTimer?: () => void } | undefined,
): { readonly onClear: () => void; readonly onRestore: () => void } {
  return {
    onClear: () => {
      readScan()?.noteBunnyReset();
      readBrief()?.resetRuntimeState?.();
    },
    onRestore: () => {
      readScan()?.noteBunnyReset();
      readBrief()?.resetRuntimeState?.();
      readBrief()?.armDailyTimer?.();
    },
  };
}

function createLateProactiveBriefExtension(
  readOwner: () => Pick<BunnyProactiveBriefService, 'extension'> | undefined,
): AgentExtension {
  let initializedFor: Pick<BunnyProactiveBriefService, 'extension'> | undefined;
  let computeReminder:
    | Parameters<Parameters<AgentExtension['init']>[0]['registerReminderProvider']>[0]['compute']
    | undefined;
  let afterTool: AfterToolCallHandler | undefined;
  let turnEnd: TurnEndHandler | undefined;

  const ensureBound = async () => {
    const current = readOwner();
    if (!current || current === initializedFor) return;
    initializedFor = current;
    await current.extension.init({
      params: {},
      registerReminderProvider: (provider) => {
        computeReminder = provider.compute;
      },
      on: (event: string, handler: unknown) => {
        if (event === 'after_tool_call') afterTool = handler as AfterToolCallHandler;
        else if (event === 'turn_end') turnEnd = handler as TurnEndHandler;
      },
      registerTool: () => undefined,
      contributeSystemPrompt: () => undefined,
      contributeUserPromptPrefix: () => undefined,
    } as Parameters<AgentExtension['init']>[0]);
  };

  return {
    id: 'bunny-proactive-brief-reminder',
    description:
      'Attach request-only proactive briefing instructions and tiered data to the opening turn message.',
    init(pi) {
      pi.registerReminderProvider({
        name: 'bunny-proactive-brief',
        compute: async (ctx) => {
          await ensureBound();
          return (await computeReminder?.(ctx)) ?? null;
        },
      });
      pi.on('after_tool_call', async (event, signal, ctx) => {
        await ensureBound();
        return afterTool?.(event, signal, ctx);
      });
      pi.on('turn_end', async (event, ctx) => {
        await ensureBound();
        return turnEnd?.(event, ctx);
      });
    },
  };
}

export function notifyProactiveBriefUserSteering(
  owner: Pick<BunnyProactiveBriefService, 'recordUserActivity' | 'noteUserSteering'> | undefined,
  turn: { readonly sessionId: string; readonly turnId: string },
  warn?: (error: unknown) => void,
): void {
  if (!owner) return;
  try {
    owner.recordUserActivity();
  } catch (error) {
    warn?.(error);
  }
  try {
    owner.noteUserSteering?.(turn);
  } catch (error) {
    warn?.(error);
  }
}

export function createLateProactiveBriefPorts(
  readOwners: () =>
    | {
        readonly isMainSession?: (sessionId: string) => boolean;
        readonly bunnyProactiveBrief?: Pick<
          BunnyProactiveBriefService,
          'extension' | 'prepareMainTurn' | 'settleMainTurn'
        >;
      }
    | undefined,
) {
  return {
    bunnyProactiveBriefExtension: createLateProactiveBriefExtension(
      () => readOwners()?.bunnyProactiveBrief,
    ),
    bunnyProactiveBriefBeforeStart: (turn: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly wakeReasons: readonly TurnWakeReason[];
      readonly origin?: unknown;
      readonly source?: string;
      readonly sourceContext?: Readonly<Record<string, unknown>>;
      readonly channelAnchored?: boolean;
    }) => {
      const current = readOwners();
      if (current?.isMainSession?.(turn.sessionId) === false) return;
      current?.bunnyProactiveBrief?.prepareMainTurn(turn);
    },
    bunnyProactiveBriefTurnSettled: (turn: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: 'completed' | 'failed' | 'aborted';
    }) => {
      readOwners()?.bunnyProactiveBrief?.settleMainTurn?.(turn);
    },
  };
}

export function createExecutorSkillOption(
  sources: { readonly configBuilder: unknown; readonly compatibility: unknown },
  defaultAgentName: string,
): { readonly listAvailableSkills?: (projectDir: string) => Promise<readonly string[]> } {
  const builderSkills = (
    sources.configBuilder as {
      readonly skills?: {
        listRuntimeSkills?: (scope: {
          readonly agentName: string;
          readonly workspaceDir?: string;
        }) => Promise<{ readonly skills: readonly { readonly name: string }[] }>;
      };
    }
  ).skills;
  const listRuntime = builderSkills?.listRuntimeSkills;
  if (listRuntime) {
    return {
      listAvailableSkills: async (projectDir: string) => {
        const res = await listRuntime({ agentName: defaultAgentName, workspaceDir: projectDir });
        return res.skills.map((item) => item.name);
      },
    };
  }
  const skillRuntime = (
    sources.compatibility as {
      readonly skillRuntime?: {
        listHostedRuntimeSkills?: (
          scope: { agentName: string; workspaceDir: string },
          context: Record<string, unknown>,
        ) => Promise<readonly { name: string }[]>;
      };
    }
  ).skillRuntime;
  const listHosted = skillRuntime?.listHostedRuntimeSkills;
  if (!listHosted) return {};
  return {
    listAvailableSkills: async (projectDir: string) => {
      const items = await listHosted({ agentName: defaultAgentName, workspaceDir: projectDir }, {});
      return items.map((item) => item.name);
    },
  };
}

/**
 * Bunny's own schedules: `cron_create` from a coordinator whose schedules target its main
 * conversation always stores that Agent as the owner, so ownership is read from `agentName`
 * (as the extension's Bunny schedule list does), never from the model-written name.
 */
function listBunnyCronDefinitions(cronSvc: NonNullable<CompositionOwners['cron']>['service']) {
  const items: Array<{ cronId: string; name: string; prompt: string; enabled?: boolean }> = [];
  let cursor: string | undefined;
  let hasMore = true;
  while (hasMore) {
    const page = cronSvc.listDefinitions({
      agentName: BUNNY_AGENT_NAME,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    for (const def of page.items) {
      items.push({
        cronId: def.cronId,
        name: def.name,
        prompt: def.prompt,
        enabled: def.enabled,
      });
    }
    hasMore = page.hasMore && Boolean(page.nextCursor);
    cursor = page.nextCursor;
  }
  return items;
}

async function safeListPendingPerms(
  peripherals: CompositionOptions['compatibility'] extends { readonly peripherals?: infer P }
    ? P
    : undefined,
): Promise<
  readonly {
    readonly requestId?: string;
    readonly sessionId: string;
    readonly toolName?: string;
    readonly reason?: string;
  }[]
> {
  if (!peripherals) return [];
  try {
    return await peripherals.permissions.listPending();
  } catch {
    return [];
  }
}

async function readWaitingInteractionSessionIds(
  readStateView: (() => Pick<AssignmentStateView, 'read'> | undefined) | undefined,
): Promise<ReadonlySet<string>> {
  const view = readStateView?.();
  if (!view) return new Set();
  try {
    const snap = await view.read();
    return new Set(
      snap.tasks
        .filter((item) => item.state === 'waiting_answer' || item.state === 'waiting_approval')
        .map((item) => item.session.sessionId),
    );
  } catch {
    return new Set();
  }
}

function listActiveSpaceViews(
  bunnyDb: CompositionOptions['bunnyDb'],
  library: SessionSystemOwner['artifactCatalog']['library'],
) {
  const activityById = readSpaceContextActivityMap(bunnyDb);
  return library.summary().spaces.map((space) => {
    const context = library.readContext(space.id);
    return {
      id: space.id,
      name: space.name,
      goal: context.goal,
      projects: space.projects ?? [],
      updatedAtMs: Math.max(space.updatedAtMs ?? 0, activityById[space.id] ?? 0),
      summary: context.summary,
    };
  });
}

/** Bunny's schedules and installed skills, read the same way by the scan and by the brief. */
function bunnyAutomationReaders(input: {
  readonly cronService: NonNullable<CompositionOwners['cron']>['service'] | undefined;
  readonly listAvailableSkills?: (projectDir: string) => Promise<readonly string[]>;
  readonly dataDir: string;
}) {
  return {
    listBunnyCrons: () => (input.cronService ? listBunnyCronDefinitions(input.cronService) : []),
    listInstalledSkills: async () => (await input.listAvailableSkills?.(input.dataDir)) ?? [],
  };
}

export function composeProactiveScanService(input: {
  readonly db: CompositionOptions['db'];
  readonly bunnyDb: CompositionOptions['bunnyDb'];
  readonly dataDir: string;
  readonly nowMs: () => number;
  readonly isBunnyEnabled: () => boolean;
  readonly getActiveMainSessionId: () => string | undefined;
  readonly library: SessionSystemOwner['artifactCatalog']['library'];
  readonly cronService: NonNullable<CompositionOwners['cron']>['service'] | undefined;
  readonly readStateView?: () => Pick<AssignmentStateView, 'read'> | undefined;
  readonly listAvailableSkills?: (projectDir: string) => Promise<readonly string[]>;
  readonly resolveModelLimits: (sessionId: string) => Promise<Partial<ProactiveModelWindowLimits>>;
  readonly readPrompt: (name: string) => Promise<string>;
  readonly completeScanModel: ConstructorParameters<
    typeof BunnyProactiveScanService
  >[0]['completeScanModel'];
  readonly warn: (error: unknown) => void;
}): BunnyProactiveScanService {
  return new BunnyProactiveScanService({
    db: input.db,
    bunnyDb: input.bunnyDb,
    nowMs: input.nowMs,
    isBunnyEnabled: input.isBunnyEnabled,
    getActiveMainSessionId: input.getActiveMainSessionId,
    listActiveSpaces: () => listActiveSpaceViews(input.bunnyDb, input.library),
    canMoveTask: (req) => input.library.canMoveTask(req),
    ...bunnyAutomationReaders(input),
    readPendingInteractionSessionIds: () => readWaitingInteractionSessionIds(input.readStateView),
    resolveModelLimits: input.resolveModelLimits,
    readPrompt: () => input.readPrompt('proactive-scan.md'),
    completeScanModel: input.completeScanModel,
    warn: input.warn,
  });
}

export function composeProactiveBriefAndDevControls(input: {
  readonly db: CompositionOptions['db'];
  readonly bunnyDb: CompositionOptions['bunnyDb'];
  readonly hasBunnyStoreData?: () => boolean;
  readonly isKnownBunnyTaskSession?: (sessionId: string) => boolean;
  readonly inbox: BunnyInbox;
  readonly nowMs: () => number;
  readonly isBunnyEnabled: () => boolean;
  readonly getActiveMainSessionId: () => string | undefined;
  readonly gatedConversation: CompositionOwners['runtimeConversation'];
  readonly library: SessionSystemOwner['artifactCatalog']['library'];
  readonly peripherals?: CompositionOptions['compatibility']['peripherals'];
  readonly resolveModelLimits: (sessionId: string) => Promise<Partial<ProactiveModelWindowLimits>>;
  readonly stateView?: Pick<AssignmentStateView, 'read'>;
  readonly sessions?: SessionSystemOwner['repositories']['sessions'];
  readonly checkDefaultModelQuotaAllowed?: (
    modelOverride?: string,
  ) => Promise<{ readonly allowed: boolean; readonly reason?: string }>;
  /** The verification host's `bunnyProactiveDevControls` switch; off unless a host passes true. */
  readonly devControlsEnabled: boolean;
  readonly scheduler?: Parameters<typeof bindBunnyMemoryTriggers>[0]['scheduler'];
  readonly eventBus?: {
    subscribe(subscriber: { next(event: GlobalEvent): void }): () => void;
  };
  readonly taskDevFixtures?: AssignmentTaskDevFixtures;
  readonly getQuotaOverride: () => ProactiveDevQuotaOverride | null;
  readonly setQuotaOverride: (override: ProactiveDevQuotaOverride | null) => void;
  readonly armIdleTimer?: () => void;
  readonly runReportBackstop: () => Promise<void>;
  readonly automation?: Parameters<typeof bunnyAutomationReaders>[0];
  readonly warn: (error: unknown) => void;
}): {
  readonly proactiveBrief: BunnyProactiveBriefService;
  readonly proactiveDevControls: BunnyProactiveDevControls;
  readonly disposeImSpy: () => void;
} {
  const checkDailyManagedQuotaAllowed = input.checkDefaultModelQuotaAllowed
    ? async (mainSessionId: string) => {
        let effectiveModel: string | undefined;
        try {
          effectiveModel = (await input.sessions?.get(mainSessionId))?.effectiveModel ?? undefined;
        } catch {
          effectiveModel = undefined;
        }
        const gate = await input.checkDefaultModelQuotaAllowed!(effectiveModel);
        return gate.reason === 'quota-below-20-percent'
          ? { allowed: false, reason: 'quota-below-20-percent' }
          : { allowed: true };
      }
    : undefined;
  const proactiveBrief = new BunnyProactiveBriefService({
    db: input.db,
    bunnyDb: input.bunnyDb,
    ...(input.hasBunnyStoreData ? { hasBunnyStoreData: input.hasBunnyStoreData } : {}),
    ...(input.isKnownBunnyTaskSession
      ? { isKnownBunnyTaskSession: input.isKnownBunnyTaskSession }
      : {}),
    inbox: input.inbox,
    nowMs: input.nowMs,
    isBunnyEnabled: input.isBunnyEnabled,
    getActiveMainSessionId: input.getActiveMainSessionId,
    ...(checkDailyManagedQuotaAllowed ? { checkDailyManagedQuotaAllowed } : {}),
    submitBriefTurn: async (req) => {
      const result = await input.gatedConversation.ingress.submit({
        sessionId: req.sessionId,
        source: 'communication',
        allowQueue: false,
        requestedTurnId: req.requestedTurnId,
        message: {
          content: req.content,
          attachments: [],
          hideUserMessage: true,
          origin: req.origin,
        },
      });
      if ('accepted' in result && result.accepted === false) return { kind: 'held' };
      return 'turnId' in result ? { kind: 'delivered', turnId: result.turnId } : { kind: 'held' };
    },
    listActiveSpaces: () => listActiveSpaceViews(input.bunnyDb, input.library),
    deletedSpaceIds: () => input.library.deletedSpaceIds(),
    canMoveTask: (req) => input.library.canMoveTask(req),
    ...(input.automation ? bunnyAutomationReaders(input.automation) : {}),
    resolveModelLimits: input.resolveModelLimits,
    listPendingPermissions: () =>
      input.peripherals ? safeListPendingPerms(input.peripherals) : Promise.resolve([]),
    formatTaskFailureReason: taskErrorReason,
    ...(input.stateView
      ? {
          readPendingInteractionSessionIds: () =>
            readWaitingInteractionSessionIds(() => input.stateView),
          readLiveTaskStates: async () => {
            const snap = await input.stateView!.read();
            return new Map(
              snap.tasks.map((item) => [
                item.session.sessionId,
                {
                  sessionId: item.session.sessionId,
                  title: item.session.title ?? undefined,
                  state: item.state,
                  ...(item.errorMessage ? { errorMessage: item.errorMessage } : {}),
                  ...(item.waitingDetail ? { waitingDetail: item.waitingDetail } : {}),
                  ...(item.turnStartedAt !== undefined
                    ? { turnStartedAt: item.turnStartedAt }
                    : {}),
                },
              ]),
            );
          },
        }
      : {}),
    scheduler: input.scheduler,
    eventBus: input.eventBus,
    warn: input.warn,
  });

  const isDevControlsAllowed = (): boolean => input.devControlsEnabled;

  const proactiveDevControls = createBunnyProactiveDevControls({
    db: input.db,
    bunnyDb: input.bunnyDb,
    isEnabled: isDevControlsAllowed,
    taskDevFixtures: input.taskDevFixtures,
    getMainSessionId: input.getActiveMainSessionId,
    getViewportTelemetry: (sessionId: any) => proactiveBrief.viewportTelemetry(sessionId),
    getBudgetMetrics: (sessionId: any) => proactiveBrief.lastBudgetMetrics(sessionId),
    armDailyTimer: () => proactiveBrief.armDailyTimer(),
    ...(input.armIdleTimer ? { armIdleTimer: input.armIdleTimer } : {}),
    getQuotaOverride: input.getQuotaOverride,
    setQuotaOverride: input.setQuotaOverride,
    runReportBackstop: input.runReportBackstop,
    submitImTurn: async ({ sessionId, content, chatId, senderId }) => {
      const result = await input.gatedConversation.ingress.submit({
        sessionId,
        source: 'channel:telegram',
        allowQueue: true,
        message: {
          content,
          attachments: [],
          channelContext: {
            platform: 'telegram' as const,
            chatType: 'private' as const,
            chatId,
            senderId,
            clientName: 'verify_im_spy',
          },
        },
      });
      if ('accepted' in result && result.accepted === false) return { accepted: false };
      return {
        accepted: true,
        ...('turnId' in result && typeof result.turnId === 'string'
          ? { turnId: result.turnId }
          : {}),
      };
    },
  });

  const matchesActiveMainSession = (sessionId: string): boolean => {
    if (!isDevControlsAllowed()) return false;
    const mainId = input.getActiveMainSessionId();
    return Boolean(mainId) && sessionId === mainId;
  };

  const disposeImSpy = isDevControlsAllowed()
    ? (registerVerifyImSpyDeliveryObserver as any)(
        (record: any) => {
          if (!matchesActiveMainSession(record.sessionId)) return;
          proactiveDevControls.recordImDelivery(record);
        },
        { matchesSession: matchesActiveMainSession },
      )
    : () => undefined;

  return { proactiveBrief, proactiveDevControls, disposeImSpy };
}

export function composeBunnyProactiveFromOwners(ctx: {
  readonly options: {
    readonly db: CompositionOptions['db'];
    readonly bunnyDb: CompositionOptions['bunnyDb'];
    readonly bunnyStore: CompositionOptions['bunnyStore'];
    readonly compatibility?: {
      readonly peripherals?: CompositionOptions['compatibility']['peripherals'];
    };
    readonly scheduler?: Parameters<typeof bindBunnyMemoryTriggers>[0]['scheduler'];
    readonly eventBus?: {
      subscribe(subscriber: { next(event: GlobalEvent): void }): () => void;
    };
    readonly bunnyProactiveDevControls?: boolean;
  };
  readonly sessionSystem: SessionSystemOwner;
  readonly nowMs: () => number;
  readonly bunnyServices: {
    readonly inbox: BunnyInbox;
    readonly stateView: Pick<AssignmentStateView, 'read'>;
    readonly runReportBackstop: () => Promise<void>;
  };
  readonly memory: {
    readonly conversationSearch: { currentMainSessionId(): string | undefined };
    readonly checkDefaultModelQuotaAllowed?: (
      modelOverride?: string,
    ) => Promise<{ readonly allowed: boolean; readonly reason?: string }>;
    getDevQuotaOverride(): ProactiveDevQuotaOverride | null;
    setDevQuotaOverride(override: ProactiveDevQuotaOverride | null): void;
    armIdleTimer(): void;
  };
  readonly gatedConversation: CompositionOwners['runtimeConversation'];
  readonly modelConfig: () => Parameters<typeof isBunnyEnabledInConfig>[0];
  readonly resolveModelLimits: (sessionId: string) => Promise<Partial<ProactiveModelWindowLimits>>;
  readonly automation?: Parameters<typeof bunnyAutomationReaders>[0];
  readonly warn: (error: unknown) => void;
}) {
  return composeProactiveBriefAndDevControls({
    ...(ctx.automation ? { automation: ctx.automation } : {}),
    db: ctx.options.db,
    bunnyDb: ctx.options.bunnyDb,
    hasBunnyStoreData: () => ctx.options.bunnyStore.hasData(),
    isKnownBunnyTaskSession: (sid) =>
      ctx.sessionSystem.repositories.assignmentTasks.assignerOf(sid) === BUNNY_AGENT_NAME,
    inbox: ctx.bunnyServices.inbox,
    nowMs: ctx.nowMs,
    isBunnyEnabled: () => isBunnyEnabledInConfig(ctx.modelConfig()),
    getActiveMainSessionId: () => ctx.memory.conversationSearch.currentMainSessionId(),
    gatedConversation: ctx.gatedConversation,
    library: ctx.sessionSystem.artifactCatalog.library,
    peripherals: ctx.options.compatibility?.peripherals,
    resolveModelLimits: ctx.resolveModelLimits,
    stateView: ctx.bunnyServices.stateView,
    sessions: ctx.sessionSystem.repositories.sessions,
    checkDefaultModelQuotaAllowed: ctx.memory.checkDefaultModelQuotaAllowed,
    devControlsEnabled: ctx.options.bunnyProactiveDevControls === true,
    scheduler: ctx.options.scheduler,
    eventBus: ctx.options.eventBus,
    taskDevFixtures: createAssignmentTaskDevFixtures({
      getDb: () => ctx.options.bunnyDb,
      getSessionsDb: () => ctx.options.db,
      reloadAssigners: () => ctx.sessionSystem.repositories.assignmentTasks.reloadAssigners(),
    }),
    getQuotaOverride: () => ctx.memory.getDevQuotaOverride(),
    setQuotaOverride: (override) => ctx.memory.setDevQuotaOverride(override),
    armIdleTimer: () => ctx.memory.armIdleTimer(),
    runReportBackstop: () => ctx.bunnyServices.runReportBackstop(),
    warn: ctx.warn,
  });
}

function resolveCatalogFallbackLimits(
  config: LocalRuntimeConfig,
  parsed: NonNullable<ReturnType<typeof parseSourceQualifiedModelKey>>,
  initial: { readonly window?: number; readonly output?: number },
): { readonly contextWindow?: number; readonly maxOutputTokens?: number } {
  const catalogEntry = modelConfigForRef(config, parsed.providerId, parsed.modelId);
  return {
    contextWindow:
      initial.window ?? catalogEntry?.limit?.context ?? config.defaultModelContextWindow,
    maxOutputTokens: initial.output ?? catalogEntry?.limit?.output,
  };
}

function buildModelLimitsOverride(initial: {
  readonly window?: number;
  readonly output?: number;
}): { context_window?: number; max_tokens?: number } {
  const override: { context_window?: number; max_tokens?: number } = {};
  if (initial.window) override.context_window = initial.window;
  if (initial.output) override.max_tokens = initial.output;
  return override;
}

function readSessionInitialLimits(
  session: Awaited<ReturnType<SessionSystemOwner['repositories']['sessions']['get']>>,
): { readonly window?: number; readonly output?: number } {
  if (!session) return {};
  return {
    window: session.effectiveModelContextWindow ?? undefined,
    output: session.effectiveModelMaxOutputTokens ?? undefined,
  };
}

async function queryPreparedModelLimits(
  preparation: Pick<ProductionAgentPreparation, 'resolveModel'>,
  sessionId: string,
  parsed: NonNullable<ReturnType<typeof parseSourceQualifiedModelKey>>,
  initial: { readonly window?: number; readonly output?: number },
): Promise<{ readonly contextWindow?: number; readonly maxOutputTokens?: number }> {
  const resolved = await preparation.resolveModel({
    sessionId,
    turnId: 'turn_snapshot_budget',
    agentConfig: {
      system_prompt: '',
      model: {
        provider: parsed.providerId,
        model_id: parsed.modelId,
        ...buildModelLimitsOverride(initial),
      },
      tools: [],
      skills: [],
    },
  });
  return {
    contextWindow: initial.window ?? resolved.model.contextWindow,
    maxOutputTokens: initial.output ?? resolved.model.maxTokens,
  };
}

export async function resolveSessionModelLimits(
  preparation: Pick<ProductionAgentPreparation, 'resolveModel'>,
  sessionId: string,
  session: Awaited<ReturnType<SessionSystemOwner['repositories']['sessions']['get']>>,
  config: LocalRuntimeConfig,
): Promise<{ readonly contextWindow?: number; readonly maxOutputTokens?: number }> {
  const modelKey = session ? (session.effectiveModel ?? config.defaultModel) : config.defaultModel;
  const parsed = parseSourceQualifiedModelKey(modelKey);
  const initial = readSessionInitialLimits(session);
  if (!parsed) {
    return {
      contextWindow: initial.window ?? config.defaultModelContextWindow,
      maxOutputTokens: initial.output,
    };
  }
  try {
    return await queryPreparedModelLimits(preparation, sessionId, parsed, initial);
  } catch {
    return resolveCatalogFallbackLimits(config, parsed, initial);
  }
}

export function buildBunnyDebugService(input: {
  readonly db: CompositionOptions['db'];
  readonly bunnyDb: CompositionOptions['bunnyDb'];
  readonly dataDir: string;
  readonly inspection: CompositionOwners['turnSystem']['inspection'];
  readonly cron: CompositionOwners['cron'];
  readonly memory: { readonly service: Pick<BunnyMemoryService, 'store'> };
  readonly assignmentTasks: SessionSystemOwner['repositories']['assignmentTasks'];
  readonly nowMs: () => number;
}): BunnyDebugResetService {
  return new BunnyDebugResetService({
    db: input.db,
    bunnyDb: input.bunnyDb,
    dataDir: input.dataDir,
    activeTurnId: (sessionId: any) => input.inspection?.activeTurnId(sessionId),
    deleteRoutine: input.cron
      ? async (cronId: any) => {
          await input.cron?.service.deleteDefinition({ cronId }, { mutationSource: 'system' });
        }
      : undefined,
    withMemoryLock: (run: any) => input.memory.service.store.withLock(run),
    clearDeliveryBaseline: clearDeliveryBaselines,
    clearWorkingState: clearWorkingStateLedger,
    reloadTaskIndex: () => input.assignmentTasks.reloadAssigners(),
    nowMs: input.nowMs,
  });
}
