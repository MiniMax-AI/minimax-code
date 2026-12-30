import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveBunnyHomeDir } from '@mavis/shared/local-runtime-paths';
import { settleInBackground } from '../../service/plugin-system/index.js';
import { preForkConclusions, shadowShownTime } from '../../service/bunny-shadow/index.js';
import { resolveBuiltinPromptAssetsDir } from '../../service/agent/index.js';
import {
  BUNNY_AGENT_NAME,
  BunnyTraceStore,
  type BunnyTelemetry,
  FIRST_MESSAGE_SECTIONS,
  firstUseSections,
  readPendingBunnyFirstUses,
  renderOnboarding,
  readBunnyWorklines,
  renderPrecheckPointers,
  type BunnyConversationSearch,
  type BunnyService,
} from '../../service/bunny/index.js';
import {
  readSpaceContextActivityMap,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';
import {
  readGlobalConstraintExcerpt,
  type WorkingStateService,
} from '../../service/working-state/index.js';
import {
  emergencyPayload,
  createEmergencyArtifacts,
  emergencyRebuildInEffect,
  FrozenTurnPrefixes,
  hasPriorityUserQueueItem,
  traceEmergency,
  type AgentEventBestEffortObserver,
  type EmergencyStore,
  type EmergencyFailureCategory,
  type EmergencyHandlingLevel,
  type SegmentContextConfig,
  type SegmentTraceSink,
  type TurnStateLayerPort,
  type TurnSystemOwner,
} from '../../service/turn-system/index.js';
import {
  AssignmentSnapshotService,
  createAssignmentExecutionReminderExtension,
  createAssignmentStateDelivery,
  DeliveryBaselineRepository,
  type AssignmentStateTrace,
  type AssignmentStateView,
  type DeliveryBaselineMerge,
  type OptionalInjectionSkip,
} from '../../service/assignment/index.js';
import type { BunnyTurnEndFacts } from './bunny-turn-silence.js';
import { readSegmentHandoff } from './bunny-compaction-features.js';

/** Bunny's current main conversation: its unarchived root conversation that the root points to. */
export async function isBunnyMainConversation(
  sessionSystem: Pick<SessionSystemOwner, 'repositories' | 'sessions'>,
  sessionId: string,
): Promise<boolean> {
  const session = await sessionSystem.repositories.sessions.get(sessionId);
  if (
    session?.agentName !== BUNNY_AGENT_NAME ||
    session.archived ||
    session.sessionType !== 'root' ||
    session.sessionKind !== 'conversation'
  )
    return false;
  const root = await sessionSystem.sessions.root.getRootSessionByAgent(BUNNY_AGENT_NAME);
  return root.sessionId === sessionId;
}

/** The execution reminder of Bunny-dispatched task sessions (spec 13.8). */
export function createRuntimeAssignmentExecutionExtension(
  input: {
    readonly sessionSystem: SessionSystemOwner;
    readonly options: {
      /** Bunny's own database: spaces and the working-state ledger. */
      readonly bunnyDb: Parameters<typeof readBunnyWorklines>[0] &
        Parameters<typeof readGlobalConstraintExcerpt>[0];
      readonly dataDir: string;
    };
    readonly externalAssignmentTasks?: import('../../service/assignment/index.js').ExternalAssignmentTasksReader;
    readonly nowMs: () => number;
  },
  turnInspection?: () => { hasPendingUserSteering?(sessionId: string): boolean } | undefined,
) {
  return createAssignmentExecutionReminderExtension({
    sessions: input.sessionSystem.repositories.sessions,
    tasks: input.sessionSystem.repositories.assignmentTasks,
    ...(input.externalAssignmentTasks ? { externalTasks: input.externalAssignmentTasks } : {}),
    worklines: {
      list: () => readBunnyWorklines(input.options.bunnyDb),
      sessionSpace: (id) => input.sessionSystem.artifactCatalog.library.sessionSpace(id),
      directory: (id) => input.sessionSystem.artifactCatalog.library.directory(id),
    },
    globalConstraints: (spaceId) =>
      readGlobalConstraintExcerpt(input.options.bunnyDb, input.nowMs(), spaceId),
    hasPendingUserInput: async (sessionId) =>
      (turnInspection?.()?.hasPendingUserSteering?.(sessionId) ?? false) ||
      hasPriorityUserQueueItem(await input.sessionSystem.queue.committed.list(sessionId)),
  });
}

type StateDelivery = ReturnType<typeof createAssignmentStateDelivery>;

/**
 * The spaces as the state block reads them. A brief edit records its time beside the space row
 * instead of on it, so it is folded into `updatedAt`, as the proactive brief does.
 * @internal Exported only for focused tests.
 */
export async function readSnapshotWorklines(db: Parameters<typeof readBunnyWorklines>[0]) {
  const briefEditedAt = readSpaceContextActivityMap(db);
  return (await readBunnyWorklines(db)).map((space) => ({
    ...space,
    updatedAt: Math.max(space.updatedAt, briefEditedAt[space.id] ?? 0),
  }));
}

/** Bunny's onboarding reminders, shipped with the application. */
async function readOnboardingSource(): Promise<string> {
  return readFile(join(await resolveBuiltinPromptAssetsDir(), 'bunny', 'onboarding.md'), 'utf8');
}

/**
 * Bunny's state ports the Turn System is composed with before Bunny exists:
 * the delta block and frozen prefix, the history observer that moves the
 * delivery baseline, and the Turn's end for Bunny's telemetry. The delivery
 * ports do nothing until bound.
 */
export function bindLateBunnyState(
  parts: {
    /** The Bunny trace Developer Tools reads (spec 17.1); every Bunny trace emitter records here. */
    readonly traceStore?: BunnyTraceStore;
    readonly telemetry?: BunnyTelemetry;
  } = {},
) {
  const prefixes = new FrozenTurnPrefixes();
  const traceStore = parts.traceStore ?? new BunnyTraceStore();
  /** Bunny Sessions whose last system prompt could not read memory (emergency rebuild spec 7.1). */
  const memoryUnread = new Set<string>();
  let delivery: StateDelivery | undefined;
  const port: TurnStateLayerPort = {
    prefixes,
    isMainConversation: (sessionId) =>
      delivery?.port.isMainConversation?.(sessionId) ?? Promise.resolve(false),
    isMemoryUnreadable: (sessionId) => delivery?.port.isMemoryUnreadable?.(sessionId) === true,
    prepare: (input) => delivery?.port.prepare(input) ?? Promise.resolve(undefined),
    prefixApplied: (facts) => delivery?.port.prefixApplied?.(facts),
    steeredRecallPointers: (input) => delivery?.port.steeredRecallPointers?.(input) ?? '',
  };
  const observer: AgentEventBestEffortObserver = {
    observeHistoryCommitted: (input) => delivery?.observer.observeHistoryCommitted(input),
  };
  return {
    prefixes,
    traceStore,
    telemetry: parts.telemetry,
    /** What the memory provider read for a Session's system prompt, and what the delta block asks. */
    memoryReads: {
      read: (sessionId: string, readable: boolean): void => {
        if (readable) memoryUnread.delete(sessionId);
        else memoryUnread.add(sessionId);
      },
      unreadable: (sessionId: string): boolean => memoryUnread.has(sessionId),
    },
    port,
    observer,
    turnEnded: (facts: BunnyTurnEndFacts) => parts.telemetry?.turnEnded(facts),
    /**
     * A segment rebuild committed outside the observed history commits: clears
     * the delivery baseline and refreshes the frozen prefix (spec 8.3, 9.4).
     */
    segmentRebuilt: (sessionId: string) => delivery?.segmentRebuilt(sessionId),
    bind: (value: { readonly delivery: StateDelivery }) => {
      delivery = value.delivery;
    },
  };
}

export type LateBunnyState = ReturnType<typeof bindLateBunnyState>;

/**
 * Composes Bunny's state delivery (spec 8, 9) once the Bunny owners exist: the
 * delta block renderer, the persisted delivery baseline and the trace.
 */
export function composeBunnyStateDelivery(input: {
  readonly externalAssistants?: () => Promise<string>;
  /** Bunny's own database: spaces and the delivery baseline. */
  readonly bunnyDb: Parameters<typeof readBunnyWorklines>[0] &
    ConstructorParameters<typeof DeliveryBaselineRepository>[0] &
    Parameters<typeof readPendingBunnyFirstUses>[0];
  readonly dataDir: string;
  readonly sessionSystem: SessionSystemOwner;
  readonly stateView: Pick<AssignmentStateView, 'read'>;
  readonly viewState: BunnyService['viewState'];
  readonly inspection: TurnSystemOwner['inspection'];
  readonly prefixes: FrozenTurnPrefixes;
  readonly workingState?: WorkingStateService;
  readonly conversationSearch?: Pick<BunnyConversationSearch, 'precheck'>;
  /** What each main-conversation Turn was given and delivered (spec 17.1). */
  readonly trace?: AssignmentStateTrace;
  readonly nowMs: () => number;
  /** A delivery baseline write that failed; the Turn goes on without it. */
  readonly failure?: (error: unknown) => void;
  /** The remote switches the compaction coordinator resolves (emergency rebuild spec 13). */
  readonly getBunnyContextConfig?: () => SegmentContextConfig | undefined;
  /** Memory could not be read for the Session's last system prompt (spec 7.1). */
  readonly memoryUnreadable?: (sessionId: string) => boolean;
  /** Where a part a Turn left out is traced, as the emergency rebuild's handlings are (12.1). */
  readonly emergencyTrace?: SegmentTraceSink;
  /** Resolves `<mcode-state mode="full">` ledger token budget from the main session's model. */
  readonly resolveFullLedgerBudgetTokens?: (
    sessionId: string,
  ) => Promise<number | undefined> | number | undefined;
  /** Screens raw background_only task summaries before writing them into <mcode-state>. */
  readonly reviewBackgroundSummary?: import('../../service/assignment/index.js').AssignmentSnapshotOptions['reviewBackgroundSummary'];
}) {
  const baseline = new DeliveryBaselineRepository(input.bunnyDb);
  const sessions = input.sessionSystem.repositories.sessions;
  const precheck = input.conversationSearch
    ? (request: Parameters<BunnyConversationSearch['precheck']>[0]) => {
        const result = input.conversationSearch!.precheck(request);
        return { text: renderPrecheckPointers(result.pointers), trace: result.trace };
      }
    : undefined;
  const snapshots = new AssignmentSnapshotService({
    sessions,
    tasks: input.sessionSystem.repositories.assignmentTasks,
    view: withShadowConclusions(input.stateView),
    baseline,
    worklines: {
      list: () => readSnapshotWorklines(input.bunnyDb),
      sessionSpace: (id) => input.sessionSystem.artifactCatalog.library.sessionSpace(id),
      directory: (id) => input.sessionSystem.artifactCatalog.library.directory(id),
      readContext: (id) => input.sessionSystem.artifactCatalog.library.readContext(id),
      deletedSpaceIds: () => input.sessionSystem.artifactCatalog.library.deletedSpaceIds(),
      deletedSpaceTaskIds: (deletedSpaces) =>
        new Set(
          input.sessionSystem.artifactCatalog.library.deletedAssignedSessionIds(deletedSpaces),
        ),
      isDeletedSpace: (id) => input.sessionSystem.artifactCatalog.library.deletedSpaceIds().has(id),
      isDeletedSpaceTask: (id) =>
        input.sessionSystem.artifactCatalog.library.isDeletedAssignedSession(id),
    },
    previousTurnStartedAt: (sessionId, turnId) => {
      const read = input.inspection?.previousTurnStartedAt;
      if (!read) throw new Error('Assignment snapshot turn clock is not bound');
      return read(sessionId, turnId);
    },
    nowMs: input.nowMs,
    // Only a shadow host (BUNNY_SHADOW_RUN_DIR) has one: 现在 and the ages run from the fork turn.
    ...shownTimeOption(input.nowMs),
    viewState: input.viewState,
    bunnyDir: resolveBunnyHomeDir(input.dataDir),
    ...(input.workingState
      ? {
          ledger: (delivered, options) => input.workingState!.renderDelta(delivered, options),
        }
      : {}),
    ...(input.resolveFullLedgerBudgetTokens
      ? { resolveFullLedgerBudgetTokens: input.resolveFullLedgerBudgetTokens }
      : {}),
    ...(input.reviewBackgroundSummary
      ? { reviewBackgroundSummary: input.reviewBackgroundSummary }
      : {}),
    handoffHeader: (sessionId) =>
      readSegmentHandoff(input.sessionSystem.canonicalHistory, sessionId),
    ...(precheck ? { precheck } : {}),
  });
  const mainConversation = async (sessionId: string): Promise<string | undefined> =>
    (await isBunnyMainConversation(input.sessionSystem, sessionId)) ? sessionId : undefined;
  const delivery = createAssignmentStateDelivery({
    externalAssistants: input.externalAssistants,
    snapshots,
    baseline,
    isMainConversation: async (sessionId) => (await mainConversation(sessionId)) !== undefined,
    prefixes: input.prefixes,
    nowMs: input.nowMs,
    ...(input.trace ? { trace: input.trace } : {}),
    ...(precheck ? { recallPointers: precheck } : {}),
    onError: (error) => input.failure?.(error),
    // The coordinator runs the emergency rebuild under the same switches (spec 13.2, 13.3).
    skipUnreadable: () => emergencyRebuildInEffect(input.getBunnyContextConfig),
    ...(input.memoryUnreadable ? { memoryUnreadable: input.memoryUnreadable } : {}),
    optionalSkipped: optionalSkipReporter({
      ...(input.emergencyTrace ? { trace: input.emergencyTrace } : {}),
      store: createEmergencyArtifacts(input.sessionSystem.artifacts).store,
      nowMs: input.nowMs,
    }),
    onboarding: {
      firstMessage: FIRST_MESSAGE_SECTIONS,
      pendingFirstUses: () => firstUseSections(readPendingBunnyFirstUses(input.bunnyDb)),
      render: async (sections) => renderOnboarding(await readOnboardingSource(), sections),
    },
  });
  /** A write Bunny or the system made itself: the current main conversation already knows. */
  const absorb = (key: string, state: string | null | DeliveryBaselineMerge): void => {
    settleInBackground(
      (async () => {
        try {
          const root =
            await input.sessionSystem.sessions.root.getRootSessionByAgent(BUNNY_AGENT_NAME);
          baseline.absorb(root.sessionId, key, state, input.nowMs());
        } catch (error) {
          input.failure?.(error);
        }
      })(),
    );
  };
  return { delivery, absorb, cachedBackgroundDetails: (tasks: Parameters<AssignmentSnapshotService['cachedBackgroundDetails']>[0]) => snapshots.cachedBackgroundDetails(tasks) };
}

function shownTimeOption(nowMs: () => number): { shownTime?: (ms: number) => number } {
  const shownTime = shadowShownTime(nowMs);
  return shownTime ? { shownTime } : {};
}

/**
 * The task view Bunny reads, both for its state block and its compaction handoff headers: in a
 * shadow host a pre-fork task the forked Bunny concluded there (accepted, never written) reads as
 * concluded, as the real Bunny's would. Outside a shadow host the view is returned as is.
 * @internal Exported only for focused tests.
 */
export function withShadowConclusions(
  view: Pick<AssignmentStateView, 'read'>,
  conclusions = preForkConclusions(),
): Pick<AssignmentStateView, 'read'> {
  if (!conclusions) return view;
  return {
    read: async (...args) => {
      const state = await view.read(...args);
      return {
        ...state,
        tasks: state.tasks.map((task) => {
          const at = conclusions.concludedAt(task.session.sessionId);
          if (at === undefined || !task.assignment || task.assignment.completion) return task;
          return {
            ...task,
            assignment: {
              ...task.assignment,
              // What Bunny's own conclusion writes (AssignmentService closeReviewed).
              completion: {
                state: 'completed' as const,
                by: 'assigner' as const,
                at,
                reason: 'review_passed' as const,
              },
            },
          };
        }),
      };
    },
  };
}

/** A skip is one handling of an optional part (emergency rebuild spec 2.4, 12.1). */
const OPTIONAL_INJECTION: EmergencyFailureCategory = 'optional_injection';
const NO_REBUILD: EmergencyHandlingLevel = 'none';

/**
 * Traces one part a Turn left out as a `bunny.emergency` handling (emergency
 * rebuild spec 12.1) and appends the same payload to the Session's
 * diagnostics record (12.4), as the other handlings do. The Turn goes on
 * without the part, so the skip is recorded as recovered when it happens; a
 * later failure of the Turn is a handling of its own.
 * @internal Exported only for focused tests.
 */
export function optionalSkipReporter(input: {
  readonly trace?: SegmentTraceSink;
  readonly store: Pick<EmergencyStore, 'appendRecord'>;
  readonly nowMs: () => number;
}): (skip: OptionalInjectionSkip) => void {
  return (skip) => {
    const payload = emergencyPayload(skip.sessionId, skip.turnId, {
      action: 'optional_skip',
      category: OPTIONAL_INJECTION,
      level: NO_REBUILD,
      result: 'recovered',
      item: skip.item,
      replacedCounts: { [skip.item]: skip.count },
      affinityRotated: false,
      // Leaving a part out does no work of its own.
      durationMs: 0,
    });
    traceEmergency(input.trace, skip.sessionId, skip.turnId, payload);
    const record = { recorded_at_ms: input.nowMs(), ...payload };
    settleInBackground(
      (async () => {
        try {
          await input.store.appendRecord(skip.sessionId, record);
        } catch {
          // The record is best effort, as the coordinator's are (emergency rebuild spec 12.4).
        }
      })(),
    );
  };
}

const PLUGIN_SETTINGS_MUTATIONS = [
  'installPlugin',
  'uninstallPlugin',
  'enablePlugin',
  'disablePlugin',
  'updatePlugin',
  'importGithubPlugin',
] as const;

/**
 * The plugin settings facade, refreshing Bunny's frozen tools after each
 * successful change the user makes to the installed or enabled plugins (spec 8.3).
 */
export function withToolSettingsSignal<
  TFacade extends Record<
    (typeof PLUGIN_SETTINGS_MUTATIONS)[number],
    (req: never) => Promise<unknown>
  >,
>(facade: TFacade, prefixes: Pick<FrozenTurnPrefixes, 'toolSettingsChanged'>): TFacade {
  const wrapped = Object.create(facade) as Record<string, unknown>;
  for (const name of PLUGIN_SETTINGS_MUTATIONS) {
    wrapped[name] = async (req: never) => {
      const result = await facade[name](req);
      prefixes.toolSettingsChanged();
      return result;
    };
  }
  return wrapped as TFacade;
}
