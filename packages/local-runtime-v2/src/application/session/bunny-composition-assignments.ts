import {
  isBunnyExternalAssignmentPurpose,
  parseBunnyAssignmentPurpose,
} from '@mavis/shared/bunny-assignment-purpose';
import { EXTERNAL_PERMISSION_PREFIX } from '@mavis/shared/questionnaire';
import { settleInBackground } from '../../service/plugin-system/index.js';
import { isTrackedActiveBackgroundTask } from '../../service/background-task/index.js';
import { CRON_DEFINITION_DELETED, CRON_DEFINITION_PAUSED } from '../../service/cron/index.js';
import {
  findSessionAncestor,
  isRemoteAssignment,
  type AssignmentTaskRepository,
  type CoordinatorOwnership,
  type MessageSourceRecord,
  type SessionAssignment,
  type SessionRepository,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';
import type { TurnTerminalExtension } from './turn-lifecycle-event-observer.js';
import type { TurnSystemOwner } from '../../service/turn-system/index.js';
import type { ClosedTaskBackgroundRoute } from './background-task-delivery.js';
import type {
  BunnyCompositionOptions as Options,
  BunnyCompositionOwners as Owners,
} from './bunny-composition-contracts.js';
import {
  BUNNY_AGENT_NAME,
  bunnyMessageReactionResetOwner,
  bunnyProactiveResetOwner,
  bunnyReadStateResetOwner,
  createBunnyFeedbackReport,
  createBunnyResetData,
  markBunnyFirstUse,
} from '../../service/bunny/index.js';
import {
  clearDeliveryBaselines,
  createAssignmentFacts,
  exportDeliveryBaselines,
  type initializeAssignments,
  type AssignmentOptions,
  type AssignmentSnapshotOptions,
  type AssignmentStatusOptions,
  type ExternalAssignmentExecutor,
} from '../../service/assignment/index.js';
import type { BunnyPluginExtensionNotifier } from './plugin-extension-bunny.js';
import { createBunnyBackgroundReplyChannel } from './bunny-background-reply-channel.js';
import { continuedFromTurnIdOf } from './effective-turn-source.js';
import {
  createBunnyTaskAskChannel,
  type BunnyTaskAskChannelPorts,
} from './bunny-task-ask-channel.js';
import {
  createBunnyPermissionAskOrigin,
  type BunnyPermissionAskOriginPorts,
} from './bunny-permission-ask-origin.js';
import { isBunnyMainConversation } from './assignment-snapshot-product.js';
import {
  clearWorkingStateLedger,
  exportWorkingStateLedger,
} from '../../service/working-state/index.js';

export function composeBunnyAssignmentFacts(
  options: Pick<
    Options,
    | 'compatibility'
    | 'backgroundTasks'
    | 'runtimeOwnerKind'
    | 'isBackgroundTaskDeliverySuppressed'
    | 'quotaAutoResume'
  >,
  sessionSystem: SessionSystemOwner,
  owners: Pick<Owners, 'externalHarness' | 'turnSystem' | 'cron'>,
  observedFailure: NonNullable<AssignmentStatusOptions['observedFailure']>,
): {
  readonly sharedFacts: AssignmentOptions['facts'];
  readonly executorFacts: AssignmentOptions['facts'];
} {
  const { permissions, questionnaires } = options.compatibility.peripherals;
  const wrappedQuestionnaires = assignmentQuestionnaires(questionnaires, owners.externalHarness);
  const createFacts = (allowPluginPreparation: boolean) =>
    createAssignmentFacts({
      externalCompleted: (id, turnId) =>
        owners.externalHarness?.ledger.forTurn(id, turnId)?.phase === 'completed',
      sessions: sessionSystem,
      inspection: owners.turnSystem.inspection,
      permissions,
      questionnaires: wrappedQuestionnaires,
      allowPluginPreparation,
      ...assignmentBackgroundFactsOptions(options, owners),
      observedFailure,
      notificationReceipts: owners.turnSystem.receipts,
    });
  const allowLocalPluginPreparation = options.runtimeOwnerKind !== 'app-server';
  const executorFacts = allowLocalPluginPreparation ? createFacts(false) : undefined;
  const sharedFacts = createFacts(allowLocalPluginPreparation);
  return { sharedFacts, executorFacts: executorFacts ?? sharedFacts };
}

/** @internal 本机审批也要算作等待，任务摘要只需要等待状态，不应带上审批内容。 */
export function assignmentQuestionnaires(
  questionnaires: Options['compatibility']['peripherals']['questionnaires'],
  externalHarness: Owners['externalHarness'],
): AssignmentStatusOptions['questionnaires'] {
  if (!externalHarness) return questionnaires;
  return {
    get: questionnaires.get?.bind(questionnaires),
    listUnanswered:
      questionnaires.listUnanswered &&
      (async (input) => {
        const pending = await questionnaires.listUnanswered!({ ...input, fromLocalDesktop: true });
        return pending.map((request) =>
          request.requester?.toolCallId?.startsWith(EXTERNAL_PERMISSION_PREFIX)
            ? { responseMode: request.responseMode }
            : request,
        );
      }),
    async getPending(input) {
      const request = await questionnaires.getPending({ ...input, fromLocalDesktop: true });
      if (
        request?.responseMode === 'sync' &&
        request.requester?.toolCallId?.startsWith(EXTERNAL_PERMISSION_PREFIX)
      )
        return { responseMode: request.responseMode };
      return request;
    },
  };
}

/**
 * Binds where a closed task's late background results go, plus the two reads that keep
 * a completion notice inside its own chat: the chat the work was started from, and the
 * source of the Turn Bunny's main conversation is currently running.
 */
export function bindClosedTaskBackground(
  options: Pick<Options, 'bindClosedTaskBackgroundRoute'>,
  route: {
    readonly assignments: Pick<ReturnType<typeof initializeAssignments>, 'closedTaskBackground'>;
    /** Runs the main conversation's own batches through its inbox (event-driven 2.1). */
    readonly handDelivery: ClosedTaskBackgroundRoute['handDelivery'];
    readonly assignmentExecutor?: ExternalAssignmentExecutor;
  },
  sessionSystem: SessionSystemOwner,
  turns: {
    readonly resolveTurnSource: (
      sessionId: string,
      turnId: string,
    ) => Promise<MessageSourceRecord | undefined>;
    readonly inspection: TurnSystemOwner['inspection'];
  },
): void {
  const { assignments, handDelivery } = route;
  const { resolveTurnSource, inspection } = turns;
  options.bindClosedTaskBackgroundRoute?.({
    deliver: async (ownerSessionId, tasks, onDelivered, readEligible) => {
      if (await route.assignmentExecutor?.recordClosedBackgroundTasks(ownerSessionId, tasks)) {
        return 'delivered';
      }
      return assignments.closedTaskBackground.deliver(
        ownerSessionId,
        tasks,
        onDelivered,
        readEligible,
      );
    },
    continuedFromTurnId: (sessionId, turnId) =>
      inspection?.activeTurnId(sessionId) === turnId
        ? continuedFromTurnIdOf(inspection.activeTurnProvenance?.(sessionId))
        : undefined,
    ownsUnreportedDelivery: (sessionId) =>
      assignments.closedTaskBackground.ownsUnreportedDelivery(sessionId),
    recordedWakePage: (afterSeq, limit) =>
      assignments.closedTaskBackground.recordedWakePage(afterSeq, limit),
    ...(handDelivery ? { handDelivery } : {}),
    replyChannel: createBunnyBackgroundReplyChannel({
      sessions: sessionSystem.repositories.sessions,
      root: sessionSystem.sessions.root,
      messages: { resolveTurnSource },
    }),
    turnSource: async (sessionId, turnId) =>
      (await isBunnyMainConversation(sessionSystem, sessionId))
        ? resolveTurnSource(sessionId, turnId)
        : undefined,
  });
}

/**
 * Binds the two IM surfaces a Bunny Turn reaches without an inbound message of its
 * own: where an ask_user goes, and where a tool-permission ask goes.
 */
export function bindBunnyReplyChannels(
  options: Pick<Options, 'compatibility'>,
  sessionSystem: SessionSystemOwner,
  turnSource: (sessionId: string, turnId: string) => Promise<MessageSourceRecord | undefined>,
  logger: BunnyTaskAskChannelPorts['logger'] & BunnyPermissionAskOriginPorts['logger'],
): void {
  const ports = {
    tasks: sessionSystem.repositories.assignmentTasks,
    sessions: sessionSystem.repositories.sessions,
    root: sessionSystem.sessions.root,
    messages: { resolveTurnSource: turnSource },
    logger,
  };
  options.compatibility.bindQuestionnaireTaskChannel?.(createBunnyTaskAskChannel(ports));
  options.compatibility.bindPermissionAskOrigin?.(createBunnyPermissionAskOrigin(ports));
  options.compatibility.bindRequestAttribution?.((sessionId) =>
    sessionSystem.repositories.assignmentTasks.resolveBunnySessionAttribution?.(sessionId),
  );
}

type BunnyChildFinishOwnership = {
  readonly sessions: Pick<SessionRepository, 'get'>;
  readonly coordinatorOwnership: Pick<CoordinatorOwnership, 'isAssignedTask' | 'standing'>;
};

function hasBunnyAssignmentPurpose(session: { readonly purpose?: string }): boolean {
  return (
    parseBunnyAssignmentPurpose(session.purpose) !== undefined ||
    isBunnyExternalAssignmentPurpose(session.purpose)
  );
}

async function isBunnyChildCandidate(
  sessionId: string,
  ownership: BunnyChildFinishOwnership,
): Promise<boolean> {
  if (ownership.coordinatorOwnership.isAssignedTask(sessionId)) return true;
  const session = await ownership.sessions.get(sessionId);
  if (!session) return false;
  if (hasBunnyAssignmentPurpose(session)) return true;
  if (!session.parentSessionId) return false;
  const ancestor = await findSessionAncestor(
    (id) => ownership.sessions.get(id),
    session.parentSessionId,
    (candidate) =>
      ownership.coordinatorOwnership.standing(candidate) !== undefined ||
      hasBunnyAssignmentPurpose(candidate),
  );
  return ancestor !== undefined;
}

/**
 * Reuses Bunny's request-attribution lookup to attach `bunnyMainSessionId` on
 * `session.finish` for Bunny-assigned tasks and derived child Sessions only.
 * Checks in-memory `coordinatorOwnership` and the Session's own assignment
 * `purpose` first (never scanning copied message history) so ordinary Sessions,
 * forked Sessions, their subagents, and Bunny's main Session never query `bunny.sqlite`.
 */
export function createBunnyChildFinishAttribution(
  assignments: Pick<AssignmentTaskRepository, 'resolveBunnySessionAttribution'>,
  ownership?: BunnyChildFinishOwnership,
): TurnTerminalExtension {
  return {
    async payload(turn) {
      if (turn.status !== 'completed') return undefined;
      if (ownership && !(await isBunnyChildCandidate(turn.context.sessionId, ownership))) {
        return undefined;
      }
      const bunnyMainSessionId = assignments
        .resolveBunnySessionAttribution?.(turn.context.sessionId)
        ?.bunnyMainSessionId?.trim();
      if (!bunnyMainSessionId || bunnyMainSessionId === turn.context.sessionId) return undefined;
      return { bunnyMainSessionId };
    },
    published() {
      // Stateless per-terminal attribution; nothing to release.
    },
  };
}

export function composeBunnyFeedback(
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

/** What Bunny initialization stops, backs up and clears (spec 2.3). */
export function composeBunnyResetData(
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
        {
          name: 'deliveryBaseline',
          snapshot: () => exportDeliveryBaselines(options.bunnyDb),
          clear: clearDeliveryBaselines,
        },
        bunnyMessageReactionResetOwner(options.bunnyDb),
        bunnyReadStateResetOwner(options.bunnyDb),
        bunnyProactiveResetOwner(options.bunnyDb, options.proactiveResetHooks),
      ],
    },
  );
}

/** Background task, self_reminder, and quota auto-resume status ports for `createAssignmentFacts`. */
function assignmentBackgroundFactsOptions(
  options: Pick<
    Options,
    'backgroundTasks' | 'isBackgroundTaskDeliverySuppressed' | 'quotaAutoResume'
  >,
  owners: Pick<Owners, 'cron'>,
): Pick<
  AssignmentStatusOptions,
  | 'backgroundTasks'
  | 'isBackgroundTaskDeliverySuppressed'
  | 'listPendingSelfReminders'
  | 'onSelfReminderCancelled'
  | 'quotaAutoResume'
> {
  const listPending = owners.cron?.service.selfReminders?.listPending;
  const onCancelled = owners.cron?.onSelfReminderCancelled;
  return {
    ...(options.backgroundTasks ? { backgroundTasks: options.backgroundTasks } : {}),
    ...(options.isBackgroundTaskDeliverySuppressed
      ? { isBackgroundTaskDeliverySuppressed: options.isBackgroundTaskDeliverySuppressed }
      : {}),
    ...(listPending
      ? {
          listPendingSelfReminders: async (sessionId: string) => {
            const rows = listPending(sessionId);
            return rows.map((row) => ({
              cronId: row.cronId,
              nextFireAtMs: row.nextFireAtMs,
              ...(row.summary ? { summary: row.summary } : {}),
            }));
          },
        }
      : {}),
    ...(onCancelled ? { onSelfReminderCancelled: onCancelled } : {}),
    ...(options.quotaAutoResume?.getPlan
      ? { quotaAutoResume: { getPlan: options.quotaAutoResume.getPlan } }
      : {}),
  };
}

export function optionalAssignmentHooks(
  options: Options,
  extensionNotifier: BunnyPluginExtensionNotifier | undefined,
): Pick<AssignmentOptions, 'quotaAutoResume' | 'onVerdictRecorded' | 'dispatchQuestions'> {
  const questionnaires = options.compatibility?.peripherals?.questionnaires;
  const dispatchQuestions =
    questionnaires?.getRecord && questionnaires?.syncForTurn
      ? {
          get: questionnaires.getRecord,
          syncForTurn: questionnaires.syncForTurn,
        }
      : undefined;
  return {
    ...(options.quotaAutoResume ? { quotaAutoResume: options.quotaAutoResume } : {}),
    ...(extensionNotifier ? { onVerdictRecorded: extensionNotifier.verdictRecorded } : {}),
    ...(dispatchQuestions ? { dispatchQuestions } : {}),
  };
}

export function recordFirstReportReview(
  options: Options,
  nowMs: () => number,
  coordinatorSessionId: string,
): void {
  try {
    markBunnyFirstUse(options.bunnyDb, 'report', nowMs());
  } catch (error) {
    options.telemetry?.failure({
      scope: 'first_use',
      error,
      sessionId: coordinatorSessionId,
    });
  }
}

/** Wakes Bunny and refreshes held reports when a task session's self_reminder fails or expires. */
export function subscribeSelfReminderFailureWake(
  cron: Owners['cron'],
  handlers: Pick<
    ReturnType<typeof initializeAssignments>,
    'notifyStalled' | 'mark' | 'recheckHeld'
  >,
  nowMs: () => number,
): (() => void) | undefined {
  return cron?.onSelfReminderFailed?.((event) => {
    handlers.mark(event.sessionId);
    handlers.recheckHeld(event.sessionId);
    if (
      event.errorCode === CRON_DEFINITION_DELETED ||
      event.errorCode === CRON_DEFINITION_PAUSED
    ) {
      return;
    }
    settleInBackground(
      handlers.notifyStalled({
        taskSessionId: event.sessionId,
        turnId: event.cronId,
        kind: 'self_reminder_failed',
        reason: `自提醒触发失败（${event.errorCode}）：${event.reason}`,
        stalledAtMs: nowMs(),
      }),
    );
  });
}

const isOpenLocalTaskSession = (s?: { archived?: boolean; status?: string }) =>
  Boolean(s && !s.archived && s.status !== 'aborted' && s.status !== 'interrupted');

async function hasCoordinatorPendingReviewWork(input: {
  readonly coordinatorSessionId: string;
  readonly questionnaires?: Pick<
    Options['compatibility']['peripherals']['questionnaires'],
    'getPending'
  >;
  readonly facts?: Pick<
    AssignmentOptions['facts'],
    'hasRunningBackgroundTask' | 'hasUndeliveredBackgroundTask'
  >;
  readonly backgroundTasks?: Options['backgroundTasks'];
}): Promise<boolean> {
  const pendingQ = await input.questionnaires?.getPending({
    sessionId: input.coordinatorSessionId,
    agentName: BUNNY_AGENT_NAME,
  });
  if (pendingQ?.responseMode === 'sync') return true;
  if (input.facts?.hasRunningBackgroundTask || input.facts?.hasUndeliveredBackgroundTask) {
    return (
      (await input.facts.hasRunningBackgroundTask?.(input.coordinatorSessionId)) === true ||
      (await input.facts.hasUndeliveredBackgroundTask?.(input.coordinatorSessionId)) === true
    );
  }
  const bg = await input.backgroundTasks?.list?.({
    ownerSessionId: input.coordinatorSessionId,
    statuses: ['queued', 'running', 'stopping'],
    limit: 20,
  });
  if (Array.isArray(bg)) return bg.some((item) => isTrackedActiveBackgroundTask(item));
  const items = bg && 'items' in bg && Array.isArray(bg.items) ? bg.items : [];
  return items.some((item) => isTrackedActiveBackgroundTask(item));
}

/**
 * Checks whether a coordinator session still has open Bunny-assigned tasks (local or remote).
 * A task currently under review by this exact turn is skipped only when the review is not
 * suspended on a sync questionnaire or active background work in the coordinator session.
 */
interface CoordinatorOpenTasksInput {
  readonly coordinatorSessionId: string;
  readonly turnId?: string;
  readonly isMain: boolean;
  readonly repositories: Pick<SessionSystemOwner['repositories'], 'assignmentTasks' | 'sessions'>;
  readonly remoteCoordinator?: {
    readonly facts: {
      cachedSlotState(sessionId: string, assignment: SessionAssignment): string;
    };
  };
  readonly questionnaires?: Pick<
    Options['compatibility']['peripherals']['questionnaires'],
    'getPending'
  >;
  readonly facts?: Pick<
    AssignmentOptions['facts'],
    'hasRunningBackgroundTask' | 'hasUndeliveredBackgroundTask'
  >;
  readonly backgroundTasks?: Options['backgroundTasks'];
}

function isOwnedOpenCandidate(
  a: {
    readonly completion?: unknown;
    readonly assignerSessionId: string;
    readonly assignerWasRoot?: boolean;
  },
  coordinatorSessionId: string,
  isMain: boolean,
): boolean {
  if (a.completion) return false;
  return a.assignerSessionId === coordinatorSessionId || (isMain && a.assignerWasRoot === true);
}

async function isTaskEntryOpen(
  sessionId: string,
  assignment: SessionAssignment,
  input: Pick<CoordinatorOpenTasksInput, 'repositories' | 'remoteCoordinator'>,
): Promise<boolean> {
  if (isRemoteAssignment(assignment)) {
    return input.remoteCoordinator?.facts.cachedSlotState(sessionId, assignment) !== 'stopped';
  }
  return isOpenLocalTaskSession(await input.repositories.sessions.get(sessionId));
}

export async function hasCoordinatorOpenTasks(input: CoordinatorOpenTasksInput): Promise<boolean> {
  const { coordinatorSessionId: id, turnId, isMain, repositories } = input;
  const tasks = await repositories.assignmentTasks.list({
    assignerAgentName: BUNNY_AGENT_NAME,
    archived: false,
    ...(isMain ? {} : { assignerSessionId: id }),
  });
  let coordinatorSuspended: boolean | undefined;
  for (const { sessionId, assignment: a } of tasks) {
    if (!isOwnedOpenCandidate(a, id, isMain)) continue;
    const isSameTurnReview = a.review?.sessionId === id && turnId !== undefined && a.review.turnId === turnId;
    if (isSameTurnReview) {
      coordinatorSuspended ??= await hasCoordinatorPendingReviewWork(input);
      if (!coordinatorSuspended) continue;
    }
    if (await isTaskEntryOpen(sessionId, a as never, input)) return true;
  }
  return false;
}

/** Screens a task's raw background_only summary text before rendering it into <mcode-state>. */
export function createBackgroundSummaryReviewer(
  writeReview: Options['writeReview'],
): AssignmentSnapshotOptions['reviewBackgroundSummary'] | undefined {
  const reportGate = writeReview?.report;
  if (!reportGate) return undefined;
  return async ({ sessionId, summary }) => {
    try {
      if ((await writeReview.isByokSession?.(sessionId)) === true) {
        return { text: summary, cacheable: false };
      }
      const verdict = await reportGate.check(summary);
      if (verdict.kind === 'block') return { text: undefined, cacheable: true };
      if (verdict.kind === 'allow') return { text: summary, cacheable: true };
      return { text: summary, cacheable: false };
    } catch {
      return { text: undefined, cacheable: false };
    }
  };
}
