import { isBunnyVerdictGateEnabledInConfig } from '@mavis/config';
import {
  createLateProactiveBriefPorts,
  notifyProactiveBriefUserSteering,
} from './bunny-proactive-composition.js';
import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import {
  assignmentTaskId,
  createMainSessionIndex,
  sweepSessionOrphans,
  type AssignmentCleanupPort,
  type SessionOrphanGuard,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';
import { assistantReplyProgress } from '../../service/turn-system/index.js';
import { bunnyEventTelemetry } from './bunny-event-telemetry.js';
import type {
  BunnyCompositionOptions as Options,
  BunnyCompositionOwners as Owners,
} from './bunny-composition-contracts.js';
import {
  composeMainConversations,
  composeOwnersInbox,
  composeOwnersOutbox,
} from './bunny-event-stores-composition.js';
import {
  initializeBunny,
  hasSavedBunnyTaskModel,
  createBunnyRoundBudgetObserver,
  recordingBunnyTraceSink,
  BunnyTelemetry,
  BunnyTraceStore,
  bunnyTraceJournalFromEnv,
  BunnyWorklineService,
  type BunnyOptions,
  type BunnyProactiveBriefService,
  markBunnyFirstUse,
} from '../../service/bunny/index.js';
import { createRuntimeGlobalEventWriter, type GlobalEventPublisher } from '../events.js';
import type { PeerRuntimeRegistry } from '../../service/peer-runtime/index.js';
import {
  type ExternalAssignmentExecutor,
  type ExternalAssignmentTasksReader,
  type SshAssignmentGate,
  type SshSidebarProjectView,
  initializeAssignments,
  ownContextState,
  ownGoalState,
  readAssignmentAssets,
  refuseSend,
  resolveApprovalProject,
  spaceContextKey,
  type AssignmentOptions,
  type AssignmentService,
  type DeliveryBaselineMerge,
} from '../../service/assignment/index.js';
import {
  buildSshBunnyServices,
  composeExternalAssignmentExecutor,
  composeRemoteCoordinator,
} from './bunny-ssh-composition.js';
import { toAssignmentStateView } from './wire.js';
import { BunnyTurnSilenceObserver } from './bunny-turn-silence.js';
import { createEffectiveTurnSource } from './effective-turn-source.js';
import { bindBunnyArtifactRoles } from './bunny-artifact-roles.js';
import { createBunnyLifecycle } from './bunny-composition-lifecycle.js';
import {
  scopeCoordinatorTurnObservers,
  scopeCoordinatorTurnTiming,
  type CoordinatorTurnTiming,
} from './coordinator-turn-scope.js';
import {
  bindLateBunnyState,
  composeBunnyStateDelivery,
  type LateBunnyState,
} from './assignment-snapshot-product.js';
import {
  closeQuestionsOnDispatchInTx,
  reopenQuestionsOnFailedDispatch,
} from '../../service/working-state/index.js';
import {
  composeBunnyAssignmentFacts,
  bindBunnyReplyChannels,
  bindClosedTaskBackground,
  composeBunnyFeedback,
  composeBunnyResetData,
  createBackgroundSummaryReviewer,
  hasCoordinatorOpenTasks,
  optionalAssignmentHooks,
  recordFirstReportReview,
  subscribeSelfReminderFailureWake,
} from './bunny-composition-assignments.js';
import { readLocalPermissionMode } from '../../service/permission/index.js';
import { resolvePluginServiceLogger } from './plugin-service-logger.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import {
  spaceTools,
  wireBunnySpaceEventsAndRefresher,
  worklineTools,
} from './bunny-space-ops-composition.js';
import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import { createBunnyModelPlans } from './bunny-model-plans.js';
import {
  bunnyCallerCheck,
  bunnyRootParticipant,
  readExistingCoordinatorRootId,
} from './bunny-root-participant.js';
import { createBunnySteerTiming, type BunnySteerTimingOptions } from './bunny-steer-timing.js';
import {
  bunnyDispatchModelOverride,
  bunnyTaskModel,
  withTaskModelCheck,
} from './bunny-task-model-selection.js';
import { taskModelTools } from './bunny-task-model-tools.js';
import { assignmentTools, spaceContextTools } from './bunny-assignment-tools.js';
import {
  USER_INPUT_TURN_LIMIT,
  UserInputTurns,
  recordingUserInputTurns,
} from './bunny-user-input-turns.js';
import type { BunnyPluginExtensionNotifier } from './plugin-extension-bunny.js';

/** Records Bunny's own context.md writes and goal changes in the delivery baseline (spec 9.2). */
function lateAbsorb() {
  type Absorb = (key: string, change: string | null | DeliveryBaselineMerge) => void;
  let absorb: Absorb | undefined;
  return {
    bind: (value: Absorb) => {
      absorb = value;
    },
    context: (spaceId: string, written: { summary: string; revision: string; goal?: string }) =>
      absorb?.(spaceContextKey(spaceId), (delivered) => ownContextState(delivered, written)),
    goal: (spaceId: string, goal: string) =>
      absorb?.(spaceContextKey(spaceId), (delivered) => ownGoalState(delivered, goal)),
    drop: (spaceId: string) => absorb?.(spaceContextKey(spaceId), null),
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
    ...(owners.externalHarness
      ? { externalAssistants: () => owners.externalHarness!.snapshot() }
      : {}),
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
    ...(options.bunnyState.resolveFullLedgerBudgetTokens
      ? { resolveFullLedgerBudgetTokens: options.bunnyState.resolveFullLedgerBudgetTokens }
      : {}),
    reviewBackgroundSummary: createBackgroundSummaryReviewer(options.writeReview),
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
    bunnyProactiveBrief?: Pick<
      BunnyProactiveBriefService,
      'extension' | 'prepareMainTurn' | 'settleMainTurn' | 'recordUserActivity' | 'noteUserSteering'
    >;
    isMainSession?: (sessionId: string) => boolean;
    hasOpenTasksForCoordinator?: (coordinatorSessionId: string, turnId?: string) => Promise<boolean>;
    externalTasks?: ExternalAssignmentTasksReader &
      Pick<ExternalAssignmentExecutor['tasks'], 'sessionMarks'>;
    sshAssignmentGate?: Pick<SshAssignmentGate, 'isEnabled' | 'listSshProjectsForCaller'>;
    /** The inbox's idle signal for a context reset that ended (event-driven spec 3.7). */
    contextResetEnded?: (reset: ContextResetEnd) => void;
    extensionNotifier?: Pick<BunnyPluginExtensionNotifier, 'turnPrepared' | 'turnEnded'>;
  };
  let owners: LateOwners | undefined;
  const now = timing.nowMs ?? Date.now;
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
  const userSteeringListeners = new Set<
    (turn: { readonly sessionId: string; readonly turnId: string }) => void
  >();
  const steeredTurnKeys = new Set<string>();
  const noteUserSteering = (turn: { readonly sessionId: string; readonly turnId: string }) => {
    const key = `${turn.sessionId}\0${turn.turnId}`;
    steeredTurnKeys.delete(key);
    steeredTurnKeys.add(key);
    if (steeredTurnKeys.size > USER_INPUT_TURN_LIMIT) {
      const oldest = steeredTurnKeys.values().next().value;
      if (oldest !== undefined) steeredTurnKeys.delete(oldest);
    }
    owners?.assignments.noteUserSteering(turn);
    if (owners?.isMainSession?.(turn.sessionId) !== false) {
      notifyProactiveBriefUserSteering(owners?.bunnyProactiveBrief, turn, (error) =>
        timing.logger?.warn?.(
          { error: String(error), sessionId: turn.sessionId, turnId: turn.turnId },
          'Proactive brief user steering update failed; continuing turn normally',
        ),
      );
    }
    for (const listener of userSteeringListeners) listener(turn);
  };
  const observers = scopeCoordinatorTurnObservers(ownership, {
    silence: new BunnyTurnSilenceObserver({
      nowMs: now,
      turnEnded: (facts) => {
        state.turnEnded(facts);
        owners?.extensionNotifier?.turnEnded(facts);
      },
      userSteeringConsumed: noteUserSteering,
      hasOpenTasksForCoordinator: (id, turnId) =>
        owners?.hasOpenTasksForCoordinator?.(id, turnId) ?? Promise.resolve(true),
    }),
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
    state: {
      ...state,
      port: recordingUserInputTurns(
        state.port,
        userInputTurns,
        (prepared) => owners?.extensionNotifier?.turnPrepared(prepared, now),
        (input) => {
          if (owners?.isMainSession?.(input.sessionId) === false) return;
          owners?.bunnyProactiveBrief?.prepareMainTurn({
            sessionId: input.sessionId,
            turnId: input.turnId,
            wakeReasons: input.wakeReasons,
            origin: input.origin,
            ...(input.source !== undefined ? { source: input.source } : {}),
            ...(input.sourceContext !== undefined ? { sourceContext: input.sourceContext } : {}),
            nowMs: input.nowMs,
          });
        },
      ),
    },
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
      assignmentTurnSettled: (sessionId: string, turnId?: string) =>
        owners?.assignments.turnSettled(sessionId, turnId),
      /** A context reset of a main conversation ended and released it (event-driven spec 3.7). */
      bunnyContextResetEnded: (reset: ContextResetEnd) => owners?.contextResetEnded?.(reset),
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
      externalTaskMarks: (ids: readonly string[]) => owners?.externalTasks?.sessionMarks(ids),
      externalAssignmentTasks: {
        hasSync: (sessionId: string) => owners?.externalTasks?.hasSync(sessionId) === true,
        has: async (sessionId: string) => (await owners?.externalTasks?.has(sessionId)) === true,
        get: async (sessionId: string) => owners?.externalTasks?.get(sessionId),
      } satisfies ExternalAssignmentTasksReader,
      sshAssignmentGate: {
        isEnabled: async (sessionId: string | undefined) =>
          (await owners?.sshAssignmentGate?.isEnabled(sessionId)) === true,
        listSshProjectsForCaller: async (
          sessionId: string | undefined,
        ): Promise<readonly SshSidebarProjectView[] | undefined> =>
          owners?.sshAssignmentGate?.listSshProjectsForCaller(sessionId),
      },
      bunnySubscribeUserSteering: (
        listener: (turn: { readonly sessionId: string; readonly turnId: string }) => void,
      ) => {
        userSteeringListeners.add(listener);
        return () => {
          userSteeringListeners.delete(listener);
        };
      },
      bunnyHasConsumedUserSteering: (turn: {
        readonly sessionId: string;
        readonly turnId: string;
      }) => steeredTurnKeys.has(`${turn.sessionId}\0${turn.turnId}`),
      ...createLateProactiveBriefPorts(() => owners),
    },
  };
}

/** A context reset that ended and released its Session. */
type ContextResetEnd = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly compactionId?: string;
};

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
    retryChanged: (turn, waiting) => timing.retryChanged?.(turn, waiting),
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

function readBunnyVerdictGate(config: LocalRuntimeConfig | undefined): boolean {
  return isBunnyVerdictGateEnabledInConfig(
    config as { bunny?: { verdictGate?: boolean } } | undefined,
  );
}

function assignmentComputerUseGrants(
  options: Pick<Options, 'computerUseGrants' | 'verifyCoordinatorChannelCreator'>,
): Pick<AssignmentOptions, 'computerUseGrants'> {
  if (!options.computerUseGrants) return {};
  const verify = options.verifyCoordinatorChannelCreator;
  const sender = verify ? { verifyChannelSender: verify } : {};
  return { computerUseGrants: { ...options.computerUseGrants, ...sender } };
}

/** Bunny's assignment tools (worklines, spaces, task model, ledger, dispatch), refused to others. */
function bindBunnyAssignmentTools(input: {
  options: Options;
  sessionSystem: SessionSystemOwner;
  owners: Owners;
  bunny: ReturnType<typeof initializeBunny>;
  worklines: BunnyWorklineService;
  assignments: ReturnType<typeof initializeAssignments>;
  assignmentExecutor?: ExternalAssignmentExecutor;
  peerRegistry?: PeerRuntimeRegistry;
  absorbed: ReturnType<typeof lateAbsorb>;
  logger: PluginServiceLogger;
  nowMs: () => number;
}): void {
  const {
    options,
    sessionSystem,
    owners,
    bunny,
    worklines,
    assignments,
    assignmentExecutor,
    peerRegistry,
    absorbed,
    logger,
    nowMs,
  } = input;
  const requireBunnyCaller = bunnyCallerCheck(sessionSystem);
  options.compatibility.bindAssignmentTools?.({
    ...worklineTools(worklines, requireBunnyCaller, absorbed),
    ...spaceTools(sessionSystem, worklines, assignments.service, requireBunnyCaller),
    ...taskModelTools({
      bunny,
      ...(owners.listModels ? { listModels: owners.listModels } : {}),
      ...(owners.modelConfig ? { modelConfig: owners.modelConfig } : {}),
      ...(peerRegistry ? { peerRegistry } : {}),
      requireCaller: requireBunnyCaller,
      logger,
    }),
    ...spaceContextTools({
      written: absorbed.context,
      onHighWaterContextWritten: options.onHighWaterSpaceContext,
      worklines,
      assignments: assignments.service,
      requireCaller: requireBunnyCaller,
      logger,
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
      sessionSystem.repositories.assignmentTasks.assignerOf(sessionId) === BUNNY_AGENT_NAME ||
      assignmentExecutor?.tasks.hasSync(sessionId) === true,
    confirmBunnyTask: (sessionId) =>
      sessionSystem.repositories.assignmentTasks.storedAssignerOf(sessionId) === BUNNY_AGENT_NAME ||
      assignmentExecutor?.tasks.hasSync(sessionId) === true,
    isDeletedBunnyTask: (sessionId) => worklines.isDeletedSpaceTask(sessionId),
    refuseTaskSend: async (sessionId) =>
      refuseSend(await sessionSystem.repositories.assignmentTasks.get(sessionId)),
    screenTaskMessages: assignments.screenTaskMessages,
    isRemoteTask: async (sessionId: string) => {
      const task = await sessionSystem.repositories.assignmentTasks.get(sessionId);
      return Boolean(task?.executorRuntimeId && task.executorRuntimeId !== 'local');
    },
    sendRemoteAssignment: async (req, signal) => {
      const sent = await assignments.service.sendRemote({
        callerSessionId: req.callerSessionId ?? '',
        sessionId: req.sessionId,
        content: req.content,
        delivery: req.forceQueue === true ? 'queue' : 'steer',
        signal,
        idempotencyKey: req.callerTurnId
          ? `${req.callerTurnId}:${req.sessionId}:${String(nowMs())}`
          : `send:${req.sessionId}:${String(nowMs())}`,
        ...(req.reason ? { reason: req.reason as never } : {}),
        ...(req.callerTurnId ? { callerTurnId: req.callerTurnId } : {}),
        computerUse: req.computerUse,
        ...(req.originChannel ? { originChannel: req.originChannel as never } : {}),
        ...(req.attachments?.length ? { attachmentPaths: req.attachments.map(String) } : {}),
      });
      return {
        sessionId: req.sessionId,
        status: sent.mode === 'queued' ? 'queued' : 'started',
        ...(sent.turnId ? { turnId: sent.turnId } : {}),
        title: sent.title,
        reportBack: true,
      } as never;
    },
  });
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
      (await readExistingCoordinatorRootId(sessionSystem.repositories.sessions, name)) !==
      undefined,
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

function composeBunnyService(
  options: Options,
  sessionSystem: SessionSystemOwner,
  owners: Owners,
  {
    publish,
    stopRemoteTasks,
  }: {
    readonly publish: GlobalEventPublisher;
    readonly stopRemoteTasks: () => Promise<void>;
  },
) {
  const logger = resolvePluginServiceLogger(options.logger);
  const taskModelCheck = withTaskModelCheck(owners, logger);
  const roots = bunnyRoots(sessionSystem, owners);
  return initializeBunny({
    bunnyDb: options.bunnyDb,
    isEnabled: owners.isBunnyEnabled,
    opening: () => options.getBunnyModelDefaults?.()?.opening,
    dataDir: options.dataDir,
    globalPermissionMode: () =>
      owners.modelConfig
        ? readLocalPermissionMode(owners.modelConfig()?.permissionMode)
        : undefined,
    ...(options.accountOnHold ? { accountOnHold: options.accountOnHold } : {}),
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
    resetData: { ...composeBunnyResetData(options, sessionSystem, owners), stopRemoteTasks },
    logger,
    ...taskModelCheck,
  });
}

function assignmentQuestionHooks(
  options: Options,
  extensionNotifier: BunnyPluginExtensionNotifier | undefined,
): Pick<
  AssignmentOptions,
  'reviewCloseQuestionsNote' | 'closeQuestionsInTx' | 'reopenQuestionsOnFailedCreate'
> {
  return {
    reviewCloseQuestionsNote: async (note) => {
      await options.workingState?.reviewDispatchCloseNote(note);
    },
    closeQuestionsInTx: (tx, { questionIds, closeNote, nowMs: closedAtMs }) => {
      const closedIds = closeQuestionsOnDispatchInTx(tx, {
        questionIds,
        closeNote,
        nowMs: closedAtMs,
      });
      const workingState = options.workingState;
      if (extensionNotifier && workingState && closedIds.length > 0) {
        queueMicrotask(() => {
          for (const id of closedIds) {
            if (workingState.getVisible(id)?.status === 'done') {
              extensionNotifier.ledgerUpdated(workingState, id, 'close');
            }
          }
        });
      }
      return closedIds;
    },
    reopenQuestionsOnFailedCreate: ({ questionIds, expectedCloseNote, closedAtMs }) => {
      const reopenedIds = reopenQuestionsOnFailedDispatch(options.bunnyDb, {
        questionIds,
        expectedCloseNote,
        closedAtMs,
      });
      const workingState = options.workingState;
      if (extensionNotifier && workingState && reopenedIds.length > 0) {
        for (const id of reopenedIds) {
          if (workingState.getVisible(id)?.status === 'active') {
            extensionNotifier.ledgerUpdated(workingState, id, 'reopen');
          }
        }
      }
    },
  };
}

function composeBunnyAssignmentOwners(
  options: Options,
  sessionSystem: SessionSystemOwner,
  owners: Owners,
  context: {
    readonly bunny: ReturnType<typeof composeBunnyService>;
    readonly worklines: BunnyWorklineService;
    readonly logger: PluginServiceLogger;
    readonly nowMs: () => number;
    readonly publish: GlobalEventPublisher;
    readonly remoteModelDefaults: () =>
      | ReturnType<NonNullable<Options['getBunnyModelDefaults']>>
      | undefined;
    readonly extensionNotifier?: BunnyPluginExtensionNotifier;
  },
) {
  const { bunny, worklines, logger, nowMs, publish, remoteModelDefaults, extensionNotifier } =
    context;
  let assignmentRoutes:
    | Pick<
        ReturnType<typeof initializeAssignments>,
        | 'mark'
        | 'ingestRemote'
        | 'remoteTurnStarted'
        | 'remoteSlotReleased'
        | 'closedTaskBackground'
        | 'observedFailure'
      >
    | undefined;
  const { sharedFacts, executorFacts } = composeBunnyAssignmentFacts(
    options,
    sessionSystem,
    owners,
    (id) => assignmentRoutes?.observedFailure(id),
  );
  const sharedAssets = async (sessionId: string, turnId?: string) =>
    readAssignmentAssets(options.db, sessionId, turnId);
  const sharedTaskAgent = async (named?: string) => {
    const requested = named?.trim() || options.agentService.defaultExecutionAgentName;
    const primary = await options.agentService.resolvePrimaryExecutionIdentity(requested);
    return primary?.executionOwnerName ?? requested;
  };
  const assignmentExecutor = composeExternalAssignmentExecutor({
    runtimeOwnerKind: options.runtimeOwnerKind,
    bunnyDb: options.bunnyDb,
    bunnyStore: options.bunnyStore,
    sessionSystem,
    conversation: owners.rawRuntimeConversation ?? owners.runtimeConversation,
    eventBus: options.eventBus,
    facts: executorFacts,
    assets: sharedAssets,
    taskAgent: sharedTaskAgent,
    taskModelCheck: owners.taskModelCheck,
    listAvailableSkills: options.listAvailableSkills,
    logger,
    nowMs,
  });

  const questions = assignmentQuestionHooks(options, extensionNotifier);
  const {
    peerRegistry,
    remoteCoordinator,
    facts: routedFacts,
    assets: routedAssets,
  } = composeRemoteCoordinator({
    peerRuntimeHost: options.peerRuntimeHost,
    questions,
    permission: {
      bunnyMode: () => bunny.permissionMode(),
      globalMode: () => {
        const config = owners.modelConfig?.();
        if (!config) return 'default';
        return config.permissionMode === undefined
          ? readLocalPermissionMode(undefined)
          : config.permissionMode;
      },
    },
    bunnyDb: options.bunnyDb,
    sessionSystem,
    worklines,
    agentService: options.agentService,
    localFacts: sharedFacts,
    localAssets: sharedAssets,
    logger,
    nowMs,
    onRemoteReport: async (signal) => {
      await assignmentRoutes?.ingestRemote(signal);
    },
    onTaskChanged: (sessionId) => {
      assignmentRoutes?.mark(sessionId);
    },
    onRemoteSlotReleased: async (sessionId, state) => {
      await assignmentRoutes?.remoteSlotReleased(sessionId, state);
    },
    onRemoteTurnStarted: async (sessionId, startedAtMs, turnId) => {
      await assignmentRoutes?.remoteTurnStarted(sessionId, startedAtMs, turnId);
    },
    onClosedBackgroundTasks: async (sessionId, tasks) => {
      const delivery = await assignmentRoutes?.closedTaskBackground.deliver(
        sessionId,
        tasks.map(({ endedAt: _remoteClock, ...task }) => task),
      );
      if (!delivery || delivery === 'busy' || delivery === 'deferred') {
        throw new Error('SSH background result delivery will be retried');
      }
    },
  });

  const telemetry = options.telemetry && bunnyEventTelemetry(options.telemetry, nowMs);
  const mainConversations = composeMainConversations(options, sessionSystem);
  const stores = { nowMs, logger, telemetry, mainConversations, extensionNotifier };
  const inbox = composeOwnersInbox(options, owners, sessionSystem, stores);
  const outbox = composeOwnersOutbox(options, owners, sessionSystem, stores);
  // One resolver for every Bunny surface that has to know which chat a Turn answers
  // in: a resumed Turn writes no user row, so the durable source alone cannot say.
  const turnSource = createEffectiveTurnSource(
    owners.turnSystem.inspection,
    sessionSystem.repositories.messages,
  );
  const assignments = initializeAssignments(
    {
      externalHarness: owners.externalHarness,
      sessions: sessionSystem.repositories.sessions,
      tasks: sessionSystem.repositories.assignmentTasks,
      externalTasks: assignmentExecutor?.tasks,
      remote: remoteCoordinator,
      coordinators: sessionSystem.coordinatorOwnership.roster,
      projects: sessionSystem.repositories.projects,
      records: sessionSystem.sessions.records,
      taskModel: bunnyTaskModel(bunny, owners, logger, remoteModelDefaults),
      resolveToolModel: bunnyDispatchModelOverride({
        taskModel: bunnyTaskModel(bunny, owners, logger, remoteModelDefaults),
        ...(owners.listModels ? { listModels: owners.listModels } : {}),
        ...(owners.modelConfig ? { modelConfig: owners.modelConfig } : {}),
        logger,
      }),
      ...(owners.taskModelCheck ? { checkModel: owners.taskModelCheck } : {}),
      worklines,
      ...(options.compatibility.sessionV2
        ? { workingDirectory: options.compatibility.sessionV2.workspace.defaultDirectory }
        : {}),
      internalDirectories: () => [options.dataDir],
      assets: routedAssets,
      stream: sessionSystem.stream,
      messages: sessionSystem.repositories.messages,
      conversation: owners.runtimeConversation,
      continueTurn: (sessionId) =>
        owners.turnSystem.turns.continueTurn({ sessionId, unattended: true }),
      agents: {
        displayName: async (name) => (await options.agentService.get(name)).displayName,
        currentRoot: async (name) =>
          (await sessionSystem.sessions.root.getRootSessionByAgent(name)).sessionId,
        // `mavis`, or `main` on an install upgraded from a version that never seeded `mavis`
        //. Any other Agent is used as named.
        taskAgent: sharedTaskAgent,
      },
      facts: routedFacts,
      events: options.eventBus,
      inbox: inbox.inbox,
      inboxHand: inbox.hand,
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
      ...optionalAssignmentHooks(options, extensionNotifier),
      ...questions,
      onReviewConcluded: ({ coordinatorSessionId }) =>
        recordFirstReportReview(options, nowMs, coordinatorSessionId),
    },
    (status) => {
      const view = toAssignmentStateView(status);
      publish({ type: 'assignment.updated', payload: { assignment: view } });
      extensionNotifier?.assignmentUpdated(status, view);
    },
  );
  assignmentRoutes = assignments;
  remoteCoordinator?.start();
  return {
    assignments,
    assignmentExecutor,
    peerRegistry,
    remoteCoordinator,
    inbox,
    outbox,
    mainConversations,
    turnSource, sharedFacts,
  };
}

function bindBunnyRootModelParticipant(input: {
  options: Options;
  sessionSystem: SessionSystemOwner;
  owners: Owners;
  logger: PluginServiceLogger;
  publish: GlobalEventPublisher;
  remoteModelDefaults: () => ReturnType<NonNullable<Options['getBunnyModelDefaults']>> | undefined;
}): void {
  const { options, sessionSystem, owners, logger, publish, remoteModelDefaults } = input;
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
        ) {
          return {
            ...remote,
            defaultModelPresetId: undefined,
            defaultModelPresetPending: undefined,
          };
        }
        return remote;
      },
    }),
  );
}

function worklinePublishCallbacks(
  sessionSystem: SessionSystemOwner,
  publish: GlobalEventPublisher,
): Pick<
  Parameters<typeof wireBunnySpaceEventsAndRefresher>[0],
  'publishWorklineUpdated' | 'publishWorklineDeleted'
> {
  return {
    publishWorklineUpdated: (spaceId) => {
      try {
        publish({
          type: 'workline.updated',
          payload: { workline: sessionSystem.artifactCatalog.library.getSpace(spaceId).space },
        });
      } catch {
        /* ignore if space vanished concurrently */
      }
    },
    publishWorklineDeleted: (_spaceId, spaceRow) => {
      if (!spaceRow) return;
      publish({
        type: 'workline.updated',
        payload: {
          workline: {
            id: spaceRow.id,
            name: spaceRow.name,
            color: spaceRow.color,
            objective: spaceRow.objective,
            context: spaceRow.context,
            projects: spaceRow.projects,
            createdAtMs: spaceRow.createdAtMs,
            updatedAtMs: spaceRow.updatedAtMs,
            count: 0,
          },
          deleted: true,
        },
      });
    },
  };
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
  bindBunnyRootModelParticipant({
    options,
    sessionSystem,
    owners,
    logger,
    publish,
    remoteModelDefaults,
  });
  let stopRemoteTasks: (() => Promise<void>) | undefined;
  const bunny = composeBunnyService(options, sessionSystem, owners, {
    publish,
    stopRemoteTasks: async () => {
      await stopRemoteTasks?.();
    },
  });
  const extension = owners.pluginExtension?.attachBunny({
    sessionSystem,
    isClosed: () => closed,
  });
  const extensionNotifier = extension?.notifier;
  const worklines = new BunnyWorklineService(sessionSystem.artifactCatalog.library, (workline) =>
    publish({
      type: 'workline.updated',
      payload: { workline: sessionSystem.artifactCatalog.library.getSpace(workline.id).space },
    }),
  );
  const absorbed = lateAbsorb();
  const {
    assignments,
    assignmentExecutor,
    peerRegistry,
    remoteCoordinator,
    inbox,
    outbox,
    mainConversations,
    turnSource, sharedFacts,
  } = composeBunnyAssignmentOwners(options, sessionSystem, owners, {
    bunny,
    worklines,
    logger,
    nowMs,
    publish,
    remoteModelDefaults,
    extensionNotifier,
  });
  stopRemoteTasks = () => remoteCoordinator?.stopForBunnyReset() ?? Promise.resolve();
  const unsubscribeSelfReminderFailure = subscribeSelfReminderFailureWake(owners.cron, assignments, nowMs);
  const disconnectExtension = extension?.connect({
    eventBus: options.eventBus,
    worklines,
    assignments: assignments.service,
    ...(remoteCoordinator
      ? {
          remoteTaskSession: (sessionId, task) =>
            remoteCoordinator.facts.getSessionView(sessionId, task),
        }
      : {}),
    workingState: options.workingState,
    conversationSearch: options.conversationSearch,
    cron: owners.cron?.service,
    publish,
  });
  bindClosedTaskBackground(
    options,
    { assignments, assignmentExecutor, handDelivery: inbox.backgroundDelivery },
    sessionSystem,
    { resolveTurnSource: turnSource, inspection: owners.turnSystem.inspection },
  );
  bindBunnyReplyChannels(options, sessionSystem, turnSource, logger);
  bindBunnyArtifactRoles(
    (sessionId) => readAssignmentAssets(options.db, sessionId),
    sessionSystem,
    (ids) => assignmentExecutor?.tasks.sessionMarks(ids),
  );
  const bunnyState = composeBunnyState(options, sessionSystem, owners, { stateView: assignments.stateView, viewState: () => bunny.viewState(), nowMs });
  if (bunnyState) absorbed.bind(bunnyState.absorb);
  const spaceWiring = wireBunnySpaceEventsAndRefresher({
    options,
    sessionSystem,
    owners,
    bunny,
    worklines,
    assignments,
    absorbed,
    ...worklinePublishCallbacks(sessionSystem, publish),
    isMainSession: (id) => mainConversations.isMain(id),
    logger,
    nowMs,
  });
  bindBunnyAssignmentTools({
    options,
    sessionSystem,
    owners,
    bunny,
    worklines,
    assignments,
    assignmentExecutor,
    peerRegistry,
    absorbed,
    logger,
    nowMs,
  });
  const sshBunnyServices = buildSshBunnyServices({
    sessionSystem,
    assignmentExecutor,
    peerRegistry,
    remoteCoordinator,
  });
  options.compatibility.bindBunnySshTools?.({
    taskFileAdapter: {
      readTaskFile: (input) => sshBunnyServices.taskFiles.read(input),
      searchTaskFiles: (input) => sshBunnyServices.taskFiles.search(input),
    },
    isSshAssignmentEnabled: (sessionId) => sshBunnyServices.sshAssignmentGate.isEnabled(sessionId),
  });
  return {
    services: {
      ...sshBunnyServices,
      bunny,
      worklines,
      assignments: assignments.service,
      runReportBackstop: assignments.runReportBackstop,
      /** The materialized task state Bunny's handoff headers read (spec 9.6, 12.9). */
      stateView: assignments.stateView,
      inbox: inbox.inbox,
      isMainSession: (id: string) => mainConversations.isMain(id),
      hasOpenTasksForCoordinator: (id: string, turnId?: string) => hasCoordinatorOpenTasks({
        coordinatorSessionId: id, turnId, isMain: mainConversations.isMain(id),
        repositories: sessionSystem.repositories, remoteCoordinator, facts: sharedFacts,
        questionnaires: options.compatibility.peripherals.questionnaires, backgroundTasks: options.backgroundTasks,
      }),
      contextResetEnded: inbox.contextResetEnded,
      bunnyFeedback: composeBunnyFeedback(options, sessionSystem, owners, nowMs),
      ...(bunnyState ? { bunnyState: { delivery: bunnyState.delivery, cachedBackgroundDetails: bunnyState.cachedBackgroundDetails } } : {}),
      ...(extensionNotifier ? { extensionNotifier } : {}),
    },
    /** A startup recovery step; the runtime skips it when persisted state is not recovered. */
    recoverAssignments: async (signal: AbortSignal) => {
      if (!options.bunnyStore.hasData()) return;
      await sweepAssignmentOrphans(options, sessionSystem, logger, signal);
      await assignments.recover(signal);
      if (!signal.aborted) await assignmentExecutor?.recover();
    },
    lifecycle: (ready: () => Promise<void>, close: () => Promise<void>) =>
      createBunnyLifecycle({
        hasData: () => options.bunnyStore.hasData(),
        startStores: async () => {
          await mainConversations.load(BUNNY_AGENT_NAME);
          inbox.ready(options.bunnyStore.hasData() ? {} : { storeEmpty: true });
          if (options.bunnyStore.hasData()) await outbox.start();
        },
        closeStores: async () => {
          assignmentExecutor?.closeService();
          remoteCoordinator?.close();
          peerRegistry?.close();
          await spaceWiring.close();
          mainConversations.close();
          await inbox.close();
          await outbox.close();
        },
        worklines,
        reconcileMirrors: () =>
          reconcileSpaceMirrors(sessionSystem, logger, sessionOrphanGuard(options)),
        closeAssignments: () => {
          unsubscribeSelfReminderFailure?.();
          return assignments.close();
        },
        unsubscribeState: () => bunnyState?.unsubscribe(),
        logger,
        markClosed: () => {
          closed = true;
          disconnectExtension?.();
        },
        ready,
        close,
      }),
  };
}
