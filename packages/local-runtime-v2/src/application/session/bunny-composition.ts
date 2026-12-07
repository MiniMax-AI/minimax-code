import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { isBunnyVerdictGateEnabledInConfig } from '@mavis/config';
import type { LocalMavisSessionAdapter } from '@mavis/agent-tools/desktop';
import type { RuntimeConversation } from '@mavis/conversation-contract';
import type { LocalAgentService } from '../../service/agent/index.js';
import {
  assignmentTaskId,
  createMainSessionIndex,
  sweepSessionOrphans,
  type AssignmentCleanupPort,
  type AssignmentDispatchTrigger,
  type MessageSourceRecord,
  type SessionOrphanGuard,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';
import {
  assistantReplyProgress,
  isUserSourcedWakeReason,
  type TurnStateLayerPort,
  type TurnSystemOwner,
  type TurnWakeReason,
} from '../../service/turn-system/index.js';
import type { CronService } from '../../service/cron/index.js';
import type { RuntimeApplications } from '../initialize.js';
import {
  initializeBunny,
  hasSavedBunnyTaskModel,
  createBunnyResetData,
  bunnyMessageReactionResetOwner,
  bunnyReadStateResetOwner,
  createBunnyFeedbackReport,
  createBunnyRoundBudgetObserver,
  recordingBunnyTraceSink,
  BunnyTelemetry,
  BunnyTraceStore,
  bunnyTraceJournalFromEnv,
  BunnyWorklineService,
  type BunnyOptions,
  markBunnyFirstUse,
} from '../../service/bunny/index.js';
import type { GlobalEvent } from '@mavis/shared/global-events';
import { createRuntimeGlobalEventWriter, type GlobalEventPublisher } from '../events.js';
import {
  initializeAssignments,
  clearDeliveryBaselines,
  createAssignmentFacts,
  exportDeliveryBaselines,
  ownContextState,
  ownGoalState,
  readAssignmentAssets,
  refuseSend,
  resolveApprovalProject,
  sessionCreateProject,
  spaceContextKey,
  type AssignmentService,
  type AssignmentOptions,
  type AssignmentStatusOptions,
  type DeliveryBaselineMerge,
} from '../../service/assignment/index.js';
import { SPACE_CONTEXT_NOTICE_HINT } from '../../service/coordinator-text/index.js';
import { toAssignmentStateView } from './wire.js';
import { BunnyTurnSilenceObserver } from './bunny-turn-silence.js';
import { createBunnyBackgroundReplyChannel } from './bunny-background-reply-channel.js';
import { continuedFromTurnIdOf, createEffectiveTurnSource } from './effective-turn-source.js';
import { bindBunnyArtifactRoles } from './bunny-artifact-roles.js';
import { createBunnyLifecycle } from './bunny-composition-lifecycle.js';
import {
  createBunnyTaskAskChannel,
  type BunnyTaskAskChannelPorts,
} from './bunny-task-ask-channel.js';
import {
  createBunnyPermissionAskOrigin,
  type BunnyPermissionAskOriginPorts,
} from './bunny-permission-ask-origin.js';
import {
  scopeCoordinatorTurnObservers,
  scopeCoordinatorTurnTiming,
  type CoordinatorSessionJudge,
  type CoordinatorTurnTiming,
} from './coordinator-turn-scope.js';
import {
  bindLateBunnyState,
  composeBunnyStateDelivery,
  isBunnyMainConversation,
  type LateBunnyState,
} from './assignment-snapshot-product.js';
import {
  clearWorkingStateLedger,
  exportWorkingStateLedger,
  type WorkingStateService,
} from '../../service/working-state/index.js';
import { resolvePluginServiceLogger } from './plugin-service-logger.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import type { BunnyRemoteModelDefaults } from './bunny-model-defaults.js';
import { createBunnyModelPlans } from './bunny-model-plans.js';
import { bunnyCallerCheck, bunnyRootParticipant } from './bunny-root-participant.js';
import { createBunnySteerTiming, type BunnySteerTimingOptions } from './bunny-steer-timing.js';
import {
  bunnyTaskModel,
  withTaskModelCheck,
  type BunnyTaskModelOwners,
} from './bunny-task-model-selection.js';
import { taskModelTools, type TaskModelCatalogEntry } from './bunny-task-model-tools.js';

export type AssignmentTools = Pick<
  LocalMavisSessionAdapter,
  | 'createAssignment'
  | 'prepareAssignment'
  | 'resolveAssignmentProject'
  | 'createWorkline'
  | 'updateWorkline'
  | 'listWorklines'
  | 'getWorkline'
  | 'readSpaceContext'
  | 'writeSpaceContext'
  | 'listTaskModels'
  | 'setTaskModel'
  | 'cancelAssignment'
  | 'claimAssignmentVerdict'
  | 'summarizeAssignments'
  | 'stopAssignment'
  | 'resolveSessionProject'
> & {
  /** Whether a Session is one of Bunny's own task Sessions, from the in-process task index. */
  readonly isBunnyTask: (sessionId: string) => boolean;
  /** {@link isBunnyTask}, confirmed in the store on a miss; the session adapter's Bunny target check. */
  readonly confirmBunnyTask: (sessionId: string) => boolean;
  /**
   * Throws the refusal a follow-up assignment_send to this task meets (queued, cancelled, taken
   * over), without preparing anything: a shadow host checks a send it only records.
   */
  readonly refuseTaskSend: (sessionId: string) => Promise<void>;
  readonly screenTaskMessages: ReturnType<typeof initializeAssignments>['screenTaskMessages'];
};
interface Options {
  readonly withMemoryLock: BunnyOptions['withMemoryLock'];
  /** Bunny's working-state ledger. */
  readonly workingState?: WorkingStateService;
  /** Bunny's delta-block delivery (spec 8, 9); absent, Turns get no delta block. */
  readonly bunnyState?: {
    readonly prefixes: LateBunnyState['prefixes'];
    readonly conversationSearch?: Parameters<
      typeof composeBunnyStateDelivery
    >[0]['conversationSearch'];
    /** The remote switches the emergency rebuild runs under (emergency rebuild spec 13). */
    readonly getBunnyContextConfig?: Parameters<
      typeof composeBunnyStateDelivery
    >[0]['getBunnyContextConfig'];
    /** Memory could not be read for the Session's last system prompt (spec 7.1). */
    readonly memoryUnreadable?: (sessionId: string) => boolean;
    /** Where the emergency rebuild's handlings are traced (spec 12.1). */
    readonly emergencyTrace?: Parameters<typeof composeBunnyStateDelivery>[0]['emergencyTrace'];
  };
  /** Bunny's telemetry (decision 5); absent, nothing is traced or reported. */
  readonly telemetry?: BunnyTelemetry;
  /** The per-Turn trace the issue feedback carries (`bunny/trace.json`). */
  readonly trace?: Pick<BunnyTraceStore, 'list'>;
  /**
   * False for a Session that is not a coordinator Agent's own: its rewind has
   * no baseline to clear, and Bunny's memory triggers never hear of it.
   */
  readonly mayCoordinate?: CoordinatorSessionJudge;
  /** The current segment's handoff header for issue feedback (13.9). */
  readonly handoffHeader?: (mainSessionId: string) => Promise<string | undefined>;
  /** Bunny Turns that took the user's own input; space create needs one (R3.5). */
  readonly userInputTurns?: Partial<Pick<UserInputTurns, 'trigger'>>;
  readonly db: Parameters<typeof createBunnyResetData>[0]['db'];
  /** Bunny's own database: spaces, space links, memory cursors and settings. */
  readonly bunnyStore: Parameters<typeof createBunnyResetData>[0]['bunnyStore'];
  readonly bunnyDb: Parameters<typeof initializeBunny>[0]['bunnyDb'];
  readonly dataDir: string;
  readonly agentService: LocalAgentService;
  readonly eventBus: AssignmentOptions['events'] & { write(event: GlobalEvent): void };
  readonly logger?: PluginServiceLogger;
  /**
   * The live Apollo `agent_config.bunny` model defaults injected by the owning product. Read only
   * where the user has never chosen a model; absent (TUI, CLI) leaves the built-in defaults in
   * place, exactly as a build without this feature behaves.
   */
  readonly getBunnyModelDefaults?: () => BunnyRemoteModelDefaults | undefined;
  /** False for a quarantined clone; startup orphan sweeps then keep every Bunny row. */
  readonly recoverPersistedState?: boolean;
  /** The main database booted in safe-mode or with quarantined migrations. */
  readonly mainDatabaseSafeMode?: boolean;
  /** Background tasks a Bunny task runs; while one runs, the quiet task is not stalled. */
  readonly backgroundTasks?: AssignmentStatusOptions['backgroundTasks'];
  /** Computer Use grants for tasks (see `AssignmentComputerUseGrantPorts`); absent without it. */
  readonly computerUseGrants?: AssignmentOptions['computerUseGrants'];
  /** The ledger's pre-write review, shared by task records and reports; absent, nothing is reviewed. */
  readonly writeReview?: AssignmentOptions['writeReview'];
  /**
   * The channel system's Bunny Bot creator check for an IM grant's address (Feishu / WeChat
   * registration proof). Absent where no channel system runs: IM grants are then refused.
   */
  readonly verifyCoordinatorChannelCreator?: NonNullable<
    AssignmentOptions['computerUseGrants']
  >['verifyChannelSender'];
  /** Routes a closed task's late background results away from a new round in the task (6.1). */
  readonly bindClosedTaskBackgroundRoute?: (
    route: Pick<
      ReturnType<typeof initializeAssignments>['closedTaskBackground'],
      'deliver' | 'ownsUnreportedDelivery' | 'recordedWakePage'
    > & {
      readonly continuedFromTurnId?: (sessionId: string, turnId: string) => string | undefined;
      /** The IM chat a batch of Bunny's own background tasks was started from. */
      readonly replyChannel?: ReturnType<typeof createBunnyBackgroundReplyChannel>;
      /** The source a Turn was recorded with, so a notice never joins another chat's Turn. */
      readonly turnSource?: (
        sessionId: string,
        turnId: string,
      ) => Promise<MessageSourceRecord | undefined>;
    },
  ) => void;
  readonly compatibility: {
    readonly peripherals: Pick<AssignmentStatusOptions, 'permissions' | 'questionnaires'>;
    /**
     * The Runtime's own working directory. A task Bunny dispatches without naming a
     * project runs there, so a coordinator started in a repository dispatches into that
     * repository; the data directory is excluded, so a host that has no working directory
     * of its own keeps such a task in its space's `artifacts/` directory.
     */
    readonly sessionV2?: { readonly workspace: { defaultDirectory(): string } };
    bindAssignmentTools?(tools: AssignmentTools): void;
    /** Where a task's ask_user goes besides the desktop: the chat Bunny dispatched it from. */
    bindQuestionnaireTaskChannel?(resolve: ReturnType<typeof createBunnyTaskAskChannel>): void;
    /**
     * Where a permission ask with no inbound origin may be answered: the chat a task
     * was dispatched from, or the chat a system-woken Bunny Turn answers in.
     */
    bindPermissionAskOrigin?(resolve: ReturnType<typeof createBunnyPermissionAskOrigin>): void;
  };
}
interface Owners extends BunnyTaskModelOwners {
  readonly applications: RuntimeApplications;
  readonly runtimeConversation: RuntimeConversation;
  readonly turnSystem: Pick<TurnSystemOwner, 'inspection' | 'turns'> &
    Partial<Pick<TurnSystemOwner, 'receipts'>>;
  readonly cron?: { readonly service: CronService };
  /** The models the Bunny settings page offers; Bunny checks a name the user gave against them. */
  readonly listModels?: () => Promise<readonly TaskModelCatalogEntry[]>;
}

/**
 * Binds where a closed task's late background results go, plus the two reads that keep
 * a completion notice inside its own chat: the chat the work was started from, and the
 * source of the Turn Bunny's main conversation is currently running.
 */
function bindClosedTaskBackground(
  options: Pick<Options, 'bindClosedTaskBackgroundRoute'>,
  assignments: Pick<ReturnType<typeof initializeAssignments>, 'closedTaskBackground'>,
  sessionSystem: SessionSystemOwner,
  turns: {
    readonly resolveTurnSource: (sessionId: string, turnId: string) => Promise<MessageSourceRecord | undefined>;
    readonly inspection: TurnSystemOwner['inspection'];
  },
): void {
  const { resolveTurnSource, inspection } = turns;
  options.bindClosedTaskBackgroundRoute?.({
    deliver: (ownerSessionId, tasks, onDelivered, readEligible) =>
      assignments.closedTaskBackground.deliver(ownerSessionId, tasks, onDelivered, readEligible),
    continuedFromTurnId: (sessionId, turnId) =>
      inspection?.activeTurnId(sessionId) === turnId
        ? continuedFromTurnIdOf(inspection.activeTurnProvenance?.(sessionId))
        : undefined,
    ownsUnreportedDelivery: (sessionId) =>
      assignments.closedTaskBackground.ownsUnreportedDelivery(sessionId),
    recordedWakePage: (afterSeq, limit) =>
      assignments.closedTaskBackground.recordedWakePage(afterSeq, limit),
    // A wake for background tasks Bunny started from an IM chat also replies there.
    replyChannel: createBunnyBackgroundReplyChannel({
      sessions: sessionSystem.repositories.sessions,
      root: sessionSystem.sessions.root,
      messages: { resolveTurnSource },
    }),
    // The same read answers 'which chat is Bunny's running Turn in', so a completion
    // notice for one chat is never merged into another chat's Turn.
    turnSource: async (sessionId, turnId) =>
      (await isBunnyMainConversation(sessionSystem, sessionId))
        ? resolveTurnSource(sessionId, turnId)
        : undefined,
  });
}

/**
 * Binds the two IM surfaces a Bunny Turn reaches without an inbound message of its
 * own: where an ask_user goes, and where a tool-permission ask goes.
 *
 * Both answer from the same trusted addresses — the chat a task was dispatched from,
 * or the chat a system-woken Turn of Bunny's own main conversation answers in, found
 * through that Turn's persisted source. Neither ever approves anything: the user still
 * decides, and the outbound gate still verifies a coordinator chat's creator.
 */
function bindBunnyReplyChannels(
  options: Pick<Options, 'compatibility'>,
  sessionSystem: SessionSystemOwner,
  turnSource: (sessionId: string, turnId: string) => Promise<MessageSourceRecord | undefined>,
  logger: BunnyTaskAskChannelPorts['logger'] & BunnyPermissionAskOriginPorts['logger'],
): void {
  const ports = {
    tasks: sessionSystem.repositories.assignmentTasks,
    sessions: sessionSystem.repositories.sessions,
    root: sessionSystem.sessions.root,
    // The effective source, so a resumed Turn still names the chat it answers in.
    messages: { resolveTurnSource: turnSource },
    logger,
  };
  options.compatibility.bindQuestionnaireTaskChannel?.(createBunnyTaskAskChannel(ports));
  options.compatibility.bindPermissionAskOrigin?.(createBunnyPermissionAskOrigin(ports));
}

function spaceTools(
  system: SessionSystemOwner,
  worklines: BunnyWorklineService,
  assignments: AssignmentService,
  requireCaller: (id: string) => Promise<void>,
): Pick<AssignmentTools, 'listWorklines' | 'getWorkline'> {
  return {
    listWorklines: async ({ callerSessionId }) => {
      await requireCaller(callerSessionId);
      const tasks = await assignments.list(BUNNY_AGENT_NAME, 10000);
      return {
        spaces: (await worklines.list()).map((space) => ({
          ...space,
          unfinishedTasks: tasks.filter(
            (task) => task.worklineId === space.id && !task.assignment?.completion,
          ).length,
        })),
      };
    },
    getWorkline: async ({ callerSessionId, spaceId }) => {
      await requireCaller(callerSessionId);
      const detail = await worklines.get(spaceId);
      const tasks = (await assignments.list(BUNNY_AGENT_NAME, 10000)).filter(
        (task) => task.worklineId === spaceId && !task.assignment?.completion,
      );
      const { artifacts } = await system.artifactCatalog.list({ spaceId, limit: 10 });
      return { ...detail, tasks: tasks.map(toAssignmentStateView), assets: artifacts };
    },
  };
}

interface AssignmentToolCallbacks {
  readonly dispatched?: (input: {
    readonly callerSessionId: string;
    readonly callerTurnId?: string;
  }) => void;
  readonly called?: (action: 'send' | 'stop', reason?: string) => void;
  readonly triggerOf?: (callerTurnId: string | undefined) => AssignmentDispatchTrigger;
  readonly summarized?: (input: { readonly callerSessionId: string }) => void;
}

/**
 * The assignment lifecycle tools bound for Bunny's mavis commands. `called` hears a send once its
 * message was admitted (a rejected one is rolled back) and a stop that took effect.
 * @internal Exported only for focused tests.
 */
export function assignmentTools(
  service: AssignmentService,
  callbacks: AssignmentToolCallbacks = {},
): Pick<
  AssignmentTools,
  | 'summarizeAssignments'
  | 'claimAssignmentVerdict'
  | 'cancelAssignment'
  | 'resolveAssignmentProject'
  | 'resolveSessionProject'
  | 'createAssignment'
  | 'prepareAssignment'
  | 'stopAssignment'
> {
  const {
    dispatched = () => undefined,
    called = () => undefined,
    triggerOf = () => 'unknown',
    summarized = () => undefined,
  } = callbacks;
  return {
    summarizeAssignments: async (input) => {
      const result = await service.summarize(input);
      summarized(input);
      return result;
    },
    claimAssignmentVerdict: (input) => service.claimVerdict(input),
    cancelAssignment: async ({ reason, ...input }) => ({
      assignment: toAssignmentStateView(
        await service.setCompletion({
          ...input,
          summary: reason,
          state: 'cancelled',
          by: 'assigner',
        }),
      ),
    }),
    stopAssignment: async (input) => {
      const stopped = await service.stop(input);
      called('stop');
      return { assignment: toAssignmentStateView(stopped) };
    },
    resolveAssignmentProject: (caller, toolName, args) =>
      resolveApprovalProject(service, caller, toolName, args),
    // Not a Bunny tool: session_create of any Agent names its project through it.
    resolveSessionProject: (project) => sessionCreateProject(service, project),
    createAssignment: async (input, signal) => {
      signal?.throwIfAborted();
      const accepted = await service.createFromTool({
        ...input,
        trigger: triggerOf(input.callerTurnId),
      });
      if (!accepted.reused) dispatched(input);
      return accepted;
    },
    prepareAssignment: async (input, signal) => {
      signal?.throwIfAborted();
      const prepared = await service.prepareSend(input);
      // The session adapter calls this once the message was admitted.
      const admitted = () => called('send', input.reason);
      return Object.assign(prepared, { admitted });
    },
  };
}

interface SpaceContextToolOptions {
  /** Bunny rewrote a space summary itself; its next delta block does not report it. */
  readonly written: (spaceId: string, written: { summary: string; revision: string }) => void;
  readonly worklines: BunnyWorklineService;
  readonly assignments: AssignmentService;
  readonly requireCaller: (id: string) => Promise<void>;
}

/**
 * Bunny creates a space whenever a task it dispatches belongs to none, in any Turn: a Turn woken
 * by a task report or a schedule creates one too. A goal it changes is absorbed.
 */
function worklineTools(
  worklines: BunnyWorklineService,
  requireCaller: (id: string) => Promise<void>,
  goalChanged: (spaceId: string, goal: string) => void,
): Pick<AssignmentTools, 'createWorkline' | 'updateWorkline'> {
  return {
    createWorkline: async ({ callerSessionId, ...input }) => {
      await requireCaller(callerSessionId);
      return { space: await worklines.create(input) };
    },
    updateWorkline: async ({ callerSessionId, workline_id, ...input }) => {
      await requireCaller(callerSessionId);
      const space = await worklines.update(workline_id, input);
      if (input.goal !== undefined) goalChanged(space.id, space.goal ?? '');
      return { space };
    },
  };
}

/** A changed summary lists the space's open tasks so Bunny notifies each one itself (S9). */
async function openSpaceTasks(assignments: AssignmentService, spaceId: string) {
  return (await assignments.list('bunny', 10000))
    .filter((task) => task.worklineId === spaceId && !task.assignment?.completion)
    .map((task) => ({
      sessionId: task.session.sessionId,
      title: task.session.title,
      state: task.state,
    }));
}

/** context.md's `<summary>` is Bunny's to write; a stale revision is a conflict, never an overwrite. */
function spaceContextTools(
  options: SpaceContextToolOptions,
): Pick<AssignmentTools, 'readSpaceContext' | 'writeSpaceContext'> {
  const { worklines, requireCaller } = options;
  const space = async (callerSessionId: string, spaceId: string) => {
    await requireCaller(callerSessionId);
    return (await worklines.get(spaceId)).space.id;
  };
  return {
    readSpaceContext: async ({ callerSessionId, spaceId }) => {
      const { goal, summary, revision, directory } = worklines.readContext(
        await space(callerSessionId, spaceId),
      );
      return { goal, summary, revision, directory };
    },
    writeSpaceContext: async ({ callerSessionId, spaceId, signal, ...input }) => {
      const id = await space(callerSessionId, spaceId);
      const { summary, sections, revision } = input;
      const written = await worklines.writeContext(id, {
        ...(sections ? { sections, revision } : { summary: summary ?? '', revision }),
        ...(signal ? { signal } : {}),
      });
      options.written(id, { summary: written.summary, revision: written.revision });
      if (!written.changed) return { revision: written.revision, changed: false };
      const openTasks = await openSpaceTasks(options.assignments, id);
      return openTasks.length
        ? { revision: written.revision, changed: true, openTasks, hint: SPACE_CONTEXT_NOTICE_HINT }
        : { revision: written.revision, changed: true, openTasks };
    },
  };
}

/** Records Bunny's own context.md writes and goal changes in the delivery baseline (spec 9.2). */
function lateAbsorb() {
  type Absorb = (key: string, change: string | null | DeliveryBaselineMerge) => void;
  let absorb: Absorb | undefined;
  return {
    bind: (value: Absorb) => {
      absorb = value;
    },
    context: (spaceId: string, written: { summary: string; revision: string }) =>
      absorb?.(spaceContextKey(spaceId), (delivered) => ownContextState(delivered, written)),
    goal: (spaceId: string, goal: string) =>
      absorb?.(spaceContextKey(spaceId), (delivered) => ownGoalState(delivered, goal)),
  };
}

/** Bunny's delta-block delivery, and the rewind that clears its baseline (spec 9.4). */
function composeBunnyState(
  options: Options,
  sessionSystem: SessionSystemOwner,
  owners: Owners,
  input: Pick<Parameters<typeof composeBunnyStateDelivery>[0], 'stateView' | 'viewState' | 'nowMs'>,
) {
  if (!options.bunnyState) return undefined;
  const telemetry = options.telemetry;
  const composed = composeBunnyStateDelivery({
    ...input,
    bunnyDb: options.bunnyDb,
    dataDir: options.dataDir,
    sessionSystem,
    inspection: owners.turnSystem.inspection,
    prefixes: options.bunnyState.prefixes,
    ...(options.workingState ? { workingState: options.workingState } : {}),
    ...(options.bunnyState.conversationSearch
      ? { conversationSearch: options.bunnyState.conversationSearch }
      : {}),
    ...(telemetry
      ? {
          trace: telemetry.stateTrace,
          failure: (error: unknown) => telemetry.failure({ scope: 'delivery_baseline', error }),
        }
      : {}),
    ...(options.bunnyState.getBunnyContextConfig
      ? { getBunnyContextConfig: options.bunnyState.getBunnyContextConfig }
      : {}),
    ...(options.bunnyState.memoryUnreadable
      ? { memoryUnreadable: options.bunnyState.memoryUnreadable }
      : {}),
    ...(options.bunnyState.emergencyTrace
      ? { emergencyTrace: options.bunnyState.emergencyTrace }
      : {}),
  });
  const unsubscribe = options.eventBus.subscribe({
    next: (event) => {
      if (event.type !== 'message.rewind') return;
      if (options.mayCoordinate?.(event.payload.sessionId) === false) return;
      composed.delivery.clear(event.payload.sessionId);
    },
  });
  return { ...composed, unsubscribe };
}

/**
 * Local reconciliation in ready(), before startup recovery resumes any task: each space's
 * meta.json is rewritten from its database row. A failure only defers the repair to the next
 * startup; it never blocks Bunny from starting.
 */
async function reconcileSpaceMirrors(
  sessionSystem: Pick<SessionSystemOwner, 'artifactCatalog'>,
  logger: PluginServiceLogger,
  sessionLinks: SessionOrphanGuard,
): Promise<void> {
  try {
    await sessionSystem.artifactCatalog.library.reconcileSpaceMirrors({ sessionLinks });
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'Space meta.json reconciliation failed; it runs again at the next startup',
    );
  }
}

function sessionOrphanGuard(options: Options): SessionOrphanGuard {
  return {
    mainDatabaseSafeMode: options.mainDatabaseSafeMode === true,
    persistedStateRecovered: options.recoverPersistedState !== false,
  };
}

/**
 * Startup backstop for C1: assignment tasks whose Session is gone from the main database are
 * deleted before assignment recovery resumes any of them. A failure is logged and only defers
 * the sweep; reads already filter such tasks out.
 */
async function sweepAssignmentOrphans(
  options: Options,
  sessionSystem: { readonly repositories: { readonly assignmentCleanup: AssignmentCleanupPort } },
  logger: PluginServiceLogger,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  try {
    const outcome = await sweepSessionOrphans({
      guard: sessionOrphanGuard(options),
      sessions: createMainSessionIndex(options.db),
      rows: sessionSystem.repositories.assignmentCleanup,
    });
    if (outcome.status === 'skipped')
      logger.info({ reason: outcome.reason }, 'Assignment orphan sweep skipped');
    else if (outcome.deleted > 0) logger.info(outcome, 'Removed tasks of deleted Sessions');
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'Assignment orphan sweep failed; it runs again at the next startup',
    );
  }
}

/** How many recent Turns are remembered; a dispatch runs in the Turn itself. */
const USER_INPUT_TURN_LIMIT = 64;

/**
 * The recent Bunny Turns that took the user's own input, newest last, and what woke each
 * recent Turn, for the trigger of the tasks it dispatches.
 */
export class UserInputTurns {
  private readonly turns = new Set<string>();
  private readonly wakes = new Map<string, Exclude<AssignmentDispatchTrigger, 'unknown'>>();
  record(turnId: string): void {
    this.turns.delete(turnId);
    this.turns.add(turnId);
    if (this.turns.size > USER_INPUT_TURN_LIMIT) {
      const oldest = this.turns.values().next().value;
      if (oldest !== undefined) this.turns.delete(oldest);
    }
  }
  /** A Turn was prepared with these wake reasons. */
  woke(turnId: string, reasons: readonly TurnWakeReason[]): void {
    this.wakes.delete(turnId);
    this.wakes.set(turnId, dispatchTriggerOf(reasons));
    if (this.wakes.size > USER_INPUT_TURN_LIMIT) {
      const oldest = this.wakes.keys().next().value;
      if (oldest !== undefined) this.wakes.delete(oldest);
    }
  }
  /** What woke the Turn that dispatched a task; the user's input counts first. */
  trigger(turnId: string | undefined): AssignmentDispatchTrigger {
    if (!turnId) return 'unknown';
    if (this.turns.has(turnId)) return 'user';
    return this.wakes.get(turnId) ?? 'unknown';
  }
}

/**
 * A dispatching Turn's trigger: the user's input, then a task report it followed up on, then a
 * cron run; any other wake reads as other.
 * @internal Exported only for focused tests.
 */
export function dispatchTriggerOf(
  reasons: readonly TurnWakeReason[],
): Exclude<AssignmentDispatchTrigger, 'unknown'> {
  if (reasons.some(isUserSourcedWakeReason)) return 'user';
  if (reasons.includes('task_report')) return 'task_report';
  if (reasons.includes('cron')) return 'cron';
  return 'other';
}

/**
 * Bunny's Turn state port, also recording each Turn that takes the user's own
 * input: woken by a message or a questionnaire answer, or given a steered
 * user message while it runs.
 */
function recordingUserInputTurns(
  port: TurnStateLayerPort,
  turns: UserInputTurns,
): TurnStateLayerPort {
  return {
    ...port,
    prepare: (input) => {
      turns.woke(input.turnId, input.wakeReasons);
      if (input.wakeReasons.some(isUserSourcedWakeReason)) turns.record(input.turnId);
      return port.prepare(input);
    },
    steeredRecallPointers: (input) => {
      turns.record(input.turnId);
      return port.steeredRecallPointers?.(input) ?? '';
    },
  };
}

/**
 * Bunny owners are composed after the Turn System, which reads them per call.
 * Bunny's Turn observers are reached for Bunny's own Sessions only.
 */
export function bindLateBunnyOwners(
  ownership: Pick<SessionSystemOwner['coordinatorOwnership'], 'standing' | 'agentOf'>,
  timing: BunnySteerTimingOptions & {
    /** The trajectory the trace is projected to (Session Clio). */
    readonly trajectory?: Parameters<typeof recordingBunnyTraceSink>[1];
    readonly logger?: ConstructorParameters<typeof BunnyTelemetry>[0]['logger'];
  } = {},
) {
  type LateOwners = {
    assignments: AssignmentService;
    bunny: ReturnType<typeof initializeBunny>;
    bunnyState?: Parameters<LateBunnyState['bind']>[0];
  };
  let owners: LateOwners | undefined;
  const get = () => {
    if (!owners) throw new Error('Bunny owners are not bound');
    return owners;
  };
  // A Bunny shadow run (dev/test only) also appends the trace to disk so it outlives the process.
  const traceStore = new BunnyTraceStore(Date.now, bunnyTraceJournalFromEnv());
  const telemetry = new BunnyTelemetry({
    trace: recordingBunnyTraceSink(traceStore, timing.trajectory),
    ...(timing.metrics ? { metrics: timing.metrics } : {}),
    ...(timing.logger ? { logger: timing.logger } : {}),
    taskIdOf: assignmentTaskId,
  });
  const state = bindLateBunnyState({ traceStore, telemetry });
  const userInputTurns = new UserInputTurns();
  const observers = scopeCoordinatorTurnObservers(ownership, {
    silence: new BunnyTurnSilenceObserver({ turnEnded: state.turnEnded }),
    state: state.observer,
  });
  return {
    bind: (value: LateOwners) => {
      owners = value;
      if (value.bunnyState) state.bind(value.bunnyState);
    },
    /**
     * Bunny's delta block, frozen prefix and trace (spec 8, 9, 17.1). Its Turn state port also
     * records each Turn that takes the user's own input.
     */
    state: { ...state, port: recordingUserInputTurns(state.port, userInputTurns) },
    userInputTurns,
    /** False for a Session whose Agent does not coordinate, or that does not exist. */
    mayCoordinate: observers.mayCoordinate,
    ports: {
      bunnyPermissionMode: () => get().bunny.permissionMode(),
      resolveAssignmentProject: (
        caller: string,
        toolName: string,
        args: Readonly<Record<string, unknown>>,
      ) => resolveApprovalProject(get().assignments, caller, toolName, args),
      // A Turn can settle before the owners are bound; nothing is published then.
      assignmentTurnSettled: (sessionId: string) => owners?.assignments.turnSettled(sessionId),
      bunnyStateObserver: observers.state,
      bunnyTurnSilence: observers.silence,
      /**
       * Bunny's Turn timing: the steering metrics, and the main request that lets the state
       * trace run after it.
       */
      bunnyTurnTiming: scopeCoordinatorTurnTiming(
        withRequestSent(createBunnySteerTiming(timing), telemetry),
        observers.mayCoordinate,
      ),
      /** The round budget's per-Turn summary: log and trace. */
      bunnyRoundBudgetSummary: createBunnyRoundBudgetObserver(telemetry),
      /**
       * Whether a Turn checks a task report, from the task graph; unbound owners record no review.
       * `bunnyReferencedSessionRead` is not supplied: until its probe is wired every Turn records
       * `unavailable`, never `not_read`.
       */
      bunnyReviewRound: async (turn: { sessionId: string; turnId: string }) =>
        owners?.assignments.reviewRoundCounts(turn.sessionId, turn.turnId),
    },
  };
}

/** Late-bound Bunny ports the runtime owners take before the Bunny owners exist. */
export type LateBunnyPorts = ReturnType<typeof bindLateBunnyOwners>['ports'];

/**
 * Bunny's Turn timing port, also telling the state trace when the main request went out:
 * at the Turn's first streamed reply event, which arrives only after the provider took the
 * request. A prepared request may still wait for model access and credentials, so the trace is
 * never built before the request is on its way. Only a Turn whose trace still waits reads the
 * event, so a streaming Turn parses nothing more after its first reply event.
 * @internal Exported only for focused tests.
 */
export function withRequestSent(
  timing: CoordinatorTurnTiming,
  telemetry: Pick<BunnyTelemetry, 'awaitsRequest' | 'requestSent'> | undefined,
): CoordinatorTurnTiming {
  if (!telemetry) return timing;
  return {
    hostStarted: (turn) => timing.hostStarted(turn),
    mainRequestPrepared: (turn) => timing.mainRequestPrepared(turn),
    steeringPreemption: (turn, result) => timing.steeringPreemption?.(turn, result),
    steeringAdmitted: (input) => timing.steeringAdmitted?.(input),
    steeringConsumed: (input) => timing.steeringConsumed?.(input),
    steeringDiscarded: (input) => timing.steeringDiscarded?.(input),
    observeRuntimeEvent: (input) => {
      const turn = { sessionId: input.context.sessionId, turnId: input.context.turnId };
      if (telemetry.awaitsRequest(turn) && assistantReplyProgress(input.event))
        telemetry.requestSent(turn);
      return timing.observeRuntimeEvent?.(input);
    },
  };
}

function composeBunnyFeedback(
  options: Options,
  sessionSystem: SessionSystemOwner,
  owners: Owners,
  nowMs: () => number,
) {
  return createBunnyFeedbackReport({
    db: options.db,
    bunnyDb: options.bunnyDb,
    dataDir: options.dataDir,
    system: sessionSystem,
    latestTurnActivity: (sessionId) =>
      owners.turnSystem.inspection?.latestTurnActivity?.(sessionId) ?? Promise.resolve(undefined),
    handoffHeader: options.handoffHeader,
    ...(options.trace ? { trace: options.trace } : {}),
    nowMs,
  });
}

/**
 * The saved task model as a create selection. A model its official route no
 * longer lists becomes that provider's delivered default (parameters reset),
 * so a retired MiniMax model never silently turns into another provider's
 * Runtime default.
 */
/**
 * Whether config.yaml turns the async review gate on, read from the runtime config.
 * The `bunny` section is not part of that view, so the value is widened in here; the rule itself
 * lives in `@mavis/config` with the two other readers, so the three cannot drift. A host that
 * injects no runtime config keeps the gate off, because only an explicit
 * `bunny.verdictGate: true` turns it on.
 */
function readBunnyVerdictGate(config: LocalRuntimeConfig | undefined): boolean {
  return isBunnyVerdictGateEnabledInConfig(
    config as { bunny?: { verdictGate?: boolean } } | undefined,
  );
}

/** What Bunny initialization stops, backs up and clears (spec 2.3). */
function composeBunnyResetData(
  options: Options,
  sessionSystem: SessionSystemOwner,
  owners: Owners,
) {
  return createBunnyResetData(
    { db: options.db, bunnyStore: options.bunnyStore, dataDir: options.dataDir },
    sessionSystem,
    async (sessionId) => {
      const result = await owners.turnSystem.turns.abort({ sessionId, reason: 'bunny-reset' });
      if (result.status === 'abort-timeout' || result.status === 'turn-mismatch')
        throw new Error(`Bunny reset could not stop session: ${sessionId} (${result.status})`);
    },
    {
      deleteRoutine: owners.cron
        ? async (cronId) =>
            owners.cron!.service.deleteDefinition({ cronId }, { mutationSource: 'system' })
        : undefined,
      restoreRoutine: owners.cron
        ? (command) => owners.cron!.service.createDefinition(command, { mutationSource: 'system' })
        : undefined,
      owners: [
        ...(options.workingState
          ? [
              {
                name: 'workingState',
                snapshot: () => exportWorkingStateLedger(options.bunnyDb),
                clear: clearWorkingStateLedger,
              },
            ]
          : []),
        // Bunny initialization starts every main conversation over with a full state (spec 2.3).
        {
          name: 'deliveryBaseline',
          snapshot: () => exportDeliveryBaselines(options.bunnyDb),
          clear: clearDeliveryBaselines,
        },
        // The emoji belong to the main conversation the reset archives; a restore copies them back.
        bunnyMessageReactionResetOwner(options.bunnyDb),
        // Read states belong to the main conversation the reset archives, like its emoji.
        bunnyReadStateResetOwner(options.bunnyDb),
      ],
    },
  );
}

/**
 * Bunny's main conversation. One without a model of its own, fresh or created by initialization,
 * gets Apollo's `agent_config.bunny.default_model` when it sent a usable one, else the Runtime
 * default, at Bunny's default effort, before Bunny uses it (requirement 5.1); a restored backup
 * keeps the model it had.
 *
 * None of that is materialized here. `getRootSessionByAgent` reads through the Root application,
 * whose single participant carries the default for every Root it hands out — the ones `replaceRoot`
 * and `adoptRoot` adopt, and the ones a read has the invariant service repair or create, including
 * a Root a product reads through the shared application without ever passing through this port.
 * See {@link bunnyRootParticipant}.
 */
function bunnyRoots(
  sessionSystem: SessionSystemOwner,
  owners: Pick<Owners, 'applications'>,
): BunnyOptions['roots'] {
  return {
    hasRoot: async (name) =>
      (
        await sessionSystem.repositories.sessions.list({
          agentName: name,
          runtime: 'pi-agent',
          sessionType: 'root',
          includeSessionKinds: ['conversation'],
          archived: false,
          includeHidden: true,
        })
      ).length > 0,
    getRootSessionByAgent: (name) => owners.applications.session.root.getRootSessionByAgent(name),
    replaceRoot: async (name) => {
      const next = await sessionSystem.sessions.records.createRootSession({ agentName: name });
      return owners.applications.session.root.replaceRootSessionByAgent(name, next.sessionId, {
        inheritModelPlan: false,
      });
    },
    adoptRoot: (name, sessionId) =>
      owners.applications.session.root.replaceRootSessionByAgent(name, sessionId, {
        inheritModelPlan: false,
      }),
  };
}

/** Task grant ports: the selection store, with the channel creator check for IM grants. */
function assignmentComputerUseGrants(
  options: Pick<Options, 'computerUseGrants' | 'verifyCoordinatorChannelCreator'>,
): Pick<AssignmentOptions, 'computerUseGrants'> {
  if (!options.computerUseGrants) return {};
  const verify = options.verifyCoordinatorChannelCreator;
  const sender = verify ? { verifyChannelSender: verify } : {};
  return { computerUseGrants: { ...options.computerUseGrants, ...sender } };
}

function composeBunnyService(
  options: Options,
  sessionSystem: SessionSystemOwner,
  owners: Owners,
  publish: GlobalEventPublisher,
) {
  const logger = resolvePluginServiceLogger(options.logger);
  const taskModelCheck = withTaskModelCheck(owners, logger);
  const roots = bunnyRoots(sessionSystem, owners);
  return initializeBunny({
    bunnyDb: options.bunnyDb,
    dataDir: options.dataDir,
    agents: {
      requireBuiltin: async (name) => {
        const agent = await options.agentService.getPersistedOwner(name);
        if (agent?.creationSource !== 'builtin')
          throw new Error(
            'Bunny requires its built-in Agent; remove the conflicting custom Agent first.',
          );
      },
    },
    roots,
    modelPlans: createBunnyModelPlans({
      config: () => owners.modelConfig?.(),
      policy: () => options.getBunnyModelDefaults?.(),
      activeRoot: async () => {
        if (!(await roots.hasRoot(BUNNY_AGENT_NAME))) return undefined;
        const root = await roots.getRootSessionByAgent(BUNNY_AGENT_NAME);
        return sessionSystem.sessions.records.requireSession(root.sessionId);
      },
      records: sessionSystem.sessions.records,
      validate: taskModelCheck.validateTaskModel,
      publish,
    }),
    withMemoryLock: options.withMemoryLock,
    resetData: composeBunnyResetData(options, sessionSystem, owners),
    logger,
    ...taskModelCheck,
  });
}

export function composeBunnyOwners(
  options: Options,
  sessionSystem: SessionSystemOwner,
  owners: Owners,
  nowMs: () => number,
) {
  const logger = resolvePluginServiceLogger(options.logger);
  const remoteModelDefaults = () => options.getBunnyModelDefaults?.();
  let closed = false;
  const publish = createRuntimeGlobalEventWriter({
    isClosed: () => closed,
    nowMs,
    write: (event) => options.eventBus.write(event),
  });
  owners.applications.session.root.bindRootParticipant(
    bunnyRootParticipant({
      records: sessionSystem.sessions.records,
      modelConfig: () => owners.modelConfig?.(),
      logger,
      publish,
      remote: () => {
        const remote = remoteModelDefaults();
        if (
          (remote?.defaultModelPresetId || remote?.defaultModelPresetPending) &&
          hasSavedBunnyTaskModel(options.bunnyDb)
        )
          return {
            ...remote,
            defaultModelPresetId: undefined,
            defaultModelPresetPending: undefined,
          };
        return remote;
      },
    }),
  );
  const bunny = composeBunnyService(options, sessionSystem, owners, publish);
  const worklines = new BunnyWorklineService(sessionSystem.artifactCatalog.library, (workline) =>
    publish({
      type: 'workline.updated',
      payload: { workline: sessionSystem.artifactCatalog.library.getSpace(workline.id).space },
    }),
  );
  // Writes Bunny makes itself never come back as news (spec 9.2).
  const absorbed = lateAbsorb();
  // One resolver for every Bunny surface that has to know which chat a Turn answers
  // in: a resumed Turn writes no user row, so the durable source alone cannot say.
  const turnSource = createEffectiveTurnSource(
    owners.turnSystem.inspection,
    sessionSystem.repositories.messages,
  );
  const assignments = initializeAssignments(
    {
      sessions: sessionSystem.repositories.sessions,
      tasks: sessionSystem.repositories.assignmentTasks,
      coordinators: sessionSystem.coordinatorOwnership.roster,
      projects: sessionSystem.repositories.projects,
      records: sessionSystem.sessions.records,
      taskModel: bunnyTaskModel(bunny, owners, logger, remoteModelDefaults),
      ...(owners.taskModelCheck ? { checkModel: owners.taskModelCheck } : {}),
      worklines,
      ...(options.compatibility.sessionV2
        ? { workingDirectory: options.compatibility.sessionV2.workspace.defaultDirectory }
        : {}),
      internalDirectories: () => [options.dataDir],
      assets: async (sessionId, turnId) => readAssignmentAssets(options.db, sessionId, turnId),
      stream: sessionSystem.stream,
      messages: sessionSystem.repositories.messages,
      conversation: owners.runtimeConversation,
      agents: {
        displayName: async (name) => (await options.agentService.get(name)).displayName,
        currentRoot: async (name) =>
          (await sessionSystem.sessions.root.getRootSessionByAgent(name)).sessionId,
        // `mavis`, or `main` on an install upgraded from a version that never seeded `mavis`
        // (MCT-202611-A95KOAXJ). Any other Agent is used as named.
        taskAgent: async (named) => {
          const requested = named?.trim() || options.agentService.defaultExecutionAgentName;
          const primary = await options.agentService.resolvePrimaryExecutionIdentity(requested);
          return primary?.executionOwnerName ?? requested;
        },
      },
      facts: createAssignmentFacts({
        sessions: sessionSystem,
        inspection: owners.turnSystem.inspection,
        ...options.compatibility.peripherals,
        ...(options.backgroundTasks ? { backgroundTasks: options.backgroundTasks } : {}),
      }),
      events: options.eventBus,
      turnSources: { resolveTurnSource: turnSource },
      closedTaskWakeReceipts: owners.turnSystem.receipts,
      logger,
      nowMs,
      // Off unless config.yaml sets bunny.verdictGate: true: a task Bunny dispatched a review for
      // may only be concluded once that review reported a verdict and Bunny read it.
      verdictGate: () => readBunnyVerdictGate(owners.modelConfig?.()),
      // On unless bunny.reviewChecks: false; a hint block only (see assignment/review-checks/).
      reviewChecks: () =>
        (owners.modelConfig?.() as { bunny?: { reviewChecks?: boolean } } | undefined)?.bunny
          ?.reviewChecks !== false,
      ...assignmentComputerUseGrants(options),
      ...(options.writeReview ? { writeReview: options.writeReview } : {}),
      onReviewConcluded: ({ coordinatorSessionId }) => {
        try {
          markBunnyFirstUse(options.bunnyDb, 'report', nowMs());
        } catch (error) {
          options.telemetry?.failure({
            scope: 'first_use',
            error,
            sessionId: coordinatorSessionId,
          });
        }
      },
    },
    (status) =>
      publish({
        type: 'assignment.updated',
        payload: { assignment: toAssignmentStateView(status) as unknown as Record<string, unknown> },
      }),
  );
  bindClosedTaskBackground(options, assignments, sessionSystem, {
    resolveTurnSource: turnSource,
    inspection: owners.turnSystem.inspection,
  });
  bindBunnyReplyChannels(options, sessionSystem, turnSource, logger);
  bindBunnyArtifactRoles((sessionId) => readAssignmentAssets(options.db, sessionId), sessionSystem);
  const bunnyState = composeBunnyState(options, sessionSystem, owners, {
    stateView: assignments.stateView,
    viewState: () => bunny.viewState(),
    nowMs,
  });
  if (bunnyState) absorbed.bind(bunnyState.absorb);
  const requireBunnyCaller = bunnyCallerCheck(sessionSystem);
  options.compatibility.bindAssignmentTools?.({
    ...worklineTools(worklines, requireBunnyCaller, absorbed.goal),
    ...spaceTools(sessionSystem, worklines, assignments.service, requireBunnyCaller),
    ...taskModelTools({
      bunny,
      ...(owners.listModels ? { listModels: owners.listModels } : {}),
      requireCaller: requireBunnyCaller,
      logger,
    }),
    ...spaceContextTools({
      written: absorbed.context,
      worklines,
      assignments: assignments.service,
      requireCaller: requireBunnyCaller,
    }),
    ...assignmentTools(assignments.service, {
      dispatched: ({ callerSessionId }) => {
        try {
          markBunnyFirstUse(options.bunnyDb, 'dispatch', nowMs());
        } catch (error) {
          options.telemetry?.failure({ scope: 'first_use', error, sessionId: callerSessionId });
        }
      },
      called: (action, reason) => options.telemetry?.assignmentCalled(action, reason),
      triggerOf: (turnId) => options.userInputTurns?.trigger?.(turnId) ?? 'unknown',
      summarized: ({ callerSessionId }) => {
        try {
          markBunnyFirstUse(options.bunnyDb, 'report', nowMs());
        } catch (error) {
          options.telemetry?.failure({ scope: 'first_use', error, sessionId: callerSessionId });
        }
      },
    }),
    isBunnyTask: (sessionId) =>
      sessionSystem.repositories.assignmentTasks.assignerOf(sessionId) === BUNNY_AGENT_NAME,
    confirmBunnyTask: (sessionId) =>
      sessionSystem.repositories.assignmentTasks.storedAssignerOf(sessionId) === BUNNY_AGENT_NAME,
    refuseTaskSend: async (sessionId) =>
      refuseSend(await sessionSystem.repositories.assignmentTasks.get(sessionId)),
    screenTaskMessages: assignments.screenTaskMessages,
  });
  return {
    services: {
      bunny,
      worklines,
      assignments: assignments.service,
      /** The materialized task state Bunny's handoff headers read (spec 9.6, 12.9). */
      stateView: assignments.stateView,
      bunnyFeedback: composeBunnyFeedback(options, sessionSystem, owners, nowMs),
      ...(bunnyState ? { bunnyState: { delivery: bunnyState.delivery } } : {}),
    },
    /** A startup recovery step; the runtime skips it when persisted state is not recovered. */
    recoverAssignments: async (signal: AbortSignal) => {
      // A store that holds nothing has no task to sweep or resume; reading it would create it.
      if (!options.bunnyStore.hasData()) return;
      // Before recover(), whose service.ready() would resume a task of a deleted Session.
      await sweepAssignmentOrphans(options, sessionSystem, logger, signal);
      await assignments.recover(signal);
    },
    lifecycle: (ready: () => Promise<void>, close: () => Promise<void>) =>
      createBunnyLifecycle({
        hasData: () => options.bunnyStore.hasData(),
        worklines,
        reconcileMirrors: () =>
          reconcileSpaceMirrors(sessionSystem, logger, sessionOrphanGuard(options)),
        closeAssignments: () => assignments.close(),
        unsubscribeState: () => bunnyState?.unsubscribe(),
        logger,
        markClosed: () => {
          closed = true;
        },
        ready,
        close,
      }),
  };
}
