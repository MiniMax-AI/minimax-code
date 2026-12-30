import { backgroundTaskNotificationReceiptId } from '@mavis/agent-tools/desktop';
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import {
  DELIVERY_REQUESTED_MARK,
  isDeliveryDeferred,
  isTrackedActiveBackgroundTask,
} from '../../background-task/index.js';
import type { AskQuestionnairePresentation } from '@mavis/shared/questionnaire';
import type { TurnSafetyWithdrawal } from '@mavis/harness';
import {
  formatSafetyWithdrawalDetail,
  resolveAbnormalTaskRoundFailureReason,
  resolveRoundInterruptedByRestart,
} from '../../coordinator-text/index.js';
import { readRecordedAbnormalRoundDetail } from '../remote/turn-history.js';
import { hasPendingTaskBackgroundWork } from '../state/conclusion-facts.js';
import { isUserStartedTaskTurn, resolveEffectiveUserTurnOrigin } from '../boundary/user-turn-initiator.js';
import {
  USER_TYPED_SOURCES,
  type AssignmentOptions,
  type AssignmentStallSignal,
  type AssignmentState,
  type AssignmentWrapUp,
  type PendingSelfReminderFact,
  type QuotaAutoResumePlanFact,
} from '../contracts.js';
import {
  computeBackgroundWorkSummary,
  deriveAssignmentPhase,
} from '../boundary/phase-derivation.js';
import {
  isBlockingWrapUp,
  isQuestionnaireRequestStillWaiting,
  isTurnSuperseded,
  readTurnWrapUp,
} from '../state/assignment-status-facts.js';
import {
  findSessionAncestor,
  stoppedByRestart,
  type SessionRecord,
  type SessionSystemOwner,
} from '../../session-system/index.js';
import type { TurnSystemOwner } from '../../turn-system/index.js';

export interface AssignmentStatusOptions {
  readonly sessions: SessionSystemOwner;
  readonly inspection: TurnSystemOwner['inspection'];
  /** 是否已保存同一轮的完整外部回复。 */
  readonly externalCompleted?: (sessionId: string, turnId: string) => boolean;
  /** False on SSH remote execution endpoints where Desktop UI hides plugin-preparation cards. */
  readonly allowPluginPreparation?: boolean;
  readonly permissions: {
    listPending(): Promise<
      readonly { requestId?: string; sessionId: string; toolName?: string; reason?: string }[]
    >;
  };
  readonly questionnaires: {
    getPending(input: {
      agentName: string;
      sessionId: string;
      excludeSkipped?: boolean;
      legacyOnly?: boolean;
    }): Promise<unknown>;
    /** Complete v2 snapshot; older adapters retain the single-session pending lookup. */
    listUnanswered?(input: {
      agentName: string;
      sessionId: string;
      excludeSkipped?: boolean;
    }): Promise<readonly PendingQuestion[]>;
    get?(input: { agentName: string; requestId: string }): Promise<unknown>;
  };
  /** The task's own background tasks; absent, none is ever counted as running. */
  readonly backgroundTasks?: {
    list(query: {
      ownerSessionId: string;
      statuses: (
        | 'queued'
        | 'running'
        | 'stopping'
        | 'succeeded'
        | 'failed'
        | 'canceled'
        | 'lost'
      )[];
      limit: number;
      cursor?: string;
      undeliveredOnly?: boolean;
      excludeDeliveryDeferred?: boolean;
    }): Promise<
      { items?: readonly BackgroundTaskItem[]; nextCursor?: string } | readonly BackgroundTaskItem[]
    >;
  };
  /** Process-local delivery suppression check shared with the background delivery scheduler. */
  readonly isBackgroundTaskDeliverySuppressed?: (taskId: string) => boolean;
  /**
   * The Turn each background task's completion notice was admitted to or steered into. Absent,
   * every undelivered terminal task still owes its notice and holds the task running.
   */
  readonly notificationReceipts?: Pick<TurnSystemOwner['receipts'], 'findClientRequestBindings'>;
  /** Pending self_reminder alarms owned by a task session. */
  readonly listPendingSelfReminders?: (
    sessionId: string,
  ) => Promise<readonly PendingSelfReminderFact[]>;
  /** Subscribes to cancelled/deleted self_reminder notifications. */
  readonly onSelfReminderCancelled?: AssignmentOptions['facts']['onSelfReminderCancelled'];
  /** Read-only quota auto-resume plan lookup for phase derivation. */
  readonly quotaAutoResume?: {
    getPlan(sessionId: string): QuotaAutoResumePlanFact | undefined;
  };
  /** In-memory observed terminal failure when SQLITE_FULL prevented marking the session failed. */
  readonly observedFailure?: (
    sessionId: string,
  ) => { readonly turnId: string; readonly detail?: string } | undefined;
  readonly nowMs?: () => number;
}

function isUnstartedIdle(session: SessionRecord, finishedTurn: boolean): boolean {
  return session.status === 'idle' && !finishedTurn;
}

function resolveBrowserHandoffMarker(question: PendingQuestion | undefined): string | undefined {
  if (!question) return undefined;
  return question.browserHandoffId ?? (question.hasBrowserHandoff ? 'bound' : undefined);
}

function toBlockingQuestionInput(
  blocking: { readonly question: PendingQuestion; readonly owner: SessionRecord } | undefined,
) {
  if (!blocking) return undefined;
  return {
    requestId: blocking.question.id,
    sourceSessionId: blocking.owner.sessionId,
    browserHandoffId: resolveBrowserHandoffMarker(blocking.question),
    summary: questionTitle(blocking.question),
  };
}

function buildPhaseInputs(input: {
  readonly session: SessionRecord;
  readonly state: AssignmentState;
  readonly now: number;
  readonly waitingDetail?: string;
  readonly permissions: readonly {
    readonly requestId?: string;
    readonly sessionId: string;
    readonly toolName?: string;
    readonly reason?: string;
  }[];
  readonly blocking?: { readonly question: PendingQuestion; readonly owner: SessionRecord };
  readonly wrapUp?: AssignmentWrapUp;
  readonly backgroundSummary?: ReturnType<typeof computeBackgroundWorkSummary>;
  readonly hasPendingBgDelivery: boolean;
  readonly pendingSelfReminders: readonly PendingSelfReminderFact[];
  readonly quotaPlan?: ReturnType<
    NonNullable<AssignmentStatusOptions['quotaAutoResume']>['getPlan']
  >;
  readonly turnStartedAt?: number;
}) {
  return {
    taskSessionId: input.session.sessionId,
    sessionStatus: input.session.status,
    state: input.state,
    nowMs: input.now,
    waitingDetail: input.waitingDetail,
    pendingPermissions: input.permissions,
    blockingQuestion: toBlockingQuestionInput(input.blocking),
    blockingWrapUp: input.wrapUp !== undefined,
    background: input.backgroundSummary,
    hasPendingBackgroundDelivery: input.hasPendingBgDelivery,
    pendingSelfReminders: input.pendingSelfReminders,
    quotaPlan: input.quotaPlan,
    turnStartedAt: input.turnStartedAt,
  };
}

interface ExecutionTurnSummary {
  readonly turnId: string;
  readonly acceptedAtMs: number;
  readonly completedAtMs?: number;
  readonly safetyWithdrawal?: TurnSafetyWithdrawal;
}

interface StatusFactDeps {
  readonly options: AssignmentStatusOptions;
  readonly session: SessionRecord;
  readonly latestExecution: (id: string) => Promise<ExecutionTurnSummary | undefined> | undefined;
  readonly executionOutcome: (
    session: SessionRecord,
    turn: ExecutionTurnSummary | undefined,
  ) => Promise<{
    safetyWithdrawal?: TurnSafetyWithdrawal;
    completed?: boolean;
    abnormalDetail?: string;
  }>;
  readonly undeliveredBackground: (
    work: NonNullable<AssignmentStatusOptions['backgroundTasks']>,
    sessionId: string,
  ) => Promise<boolean>;
  readonly nowMs: () => number;
  readonly closed: boolean;
}

async function loadAssignmentStatusInputs(deps: StatusFactDeps) {
  const { options, session, latestExecution, undeliveredBackground } = deps;
  const execution = latestExecution(session.sessionId);
  const observed = session.status === 'started' ? options.observedFailure?.(session.sessionId) : undefined;
  const isRoundOver = roundOver(session) || observed !== undefined;
  const background = options.backgroundTasks;
  const bgCache = new Map<string, Promise<readonly BackgroundTaskItem[]>>();
  const [
    pending,
    questions,
    queued,
    turn,
    executionTurn,
    activeBgTasks,
    hasPendingBgDelivery,
    pendingSelfReminders,
  ] = await Promise.all([
    options.permissions.listPending(),
    questionsOfTask(options, session, bgCache),
    options.sessions.queue.repository.listPendingSessionIds(),
    stoppedByRestart(session)
      ? execution
      : options.inspection?.latestTurnActivity?.(session.sessionId),
    execution,
    background && isRoundOver
      ? cachedActiveBackgroundTasks(background, session.sessionId, bgCache)
      : ([] as readonly BackgroundTaskItem[]),
    background && isRoundOver ? undeliveredBackground(background, session.sessionId) : false,
    options.listPendingSelfReminders && isRoundOver
      ? options.listPendingSelfReminders(session.sessionId)
      : ([] as readonly PendingSelfReminderFact[]),
  ]);
  const permissions = await requestsOfTask(options, session.sessionId, pending, bgCache);
  return {
    permissions,
    questions,
    queued,
    turn,
    executionTurn,
    activeBgTasks,
    hasPendingBgDelivery,
    pendingSelfReminders,
    observed,
  };
}

function assembleStatusFact(input: {
  readonly session: SessionRecord;
  readonly state: AssignmentState;
  readonly executionPhase: ReturnType<typeof deriveAssignmentPhase>['executionPhase'];
  readonly phaseDetail: ReturnType<typeof deriveAssignmentPhase>['phaseDetail'];
  readonly permissionCount: number;
  readonly questions: readonly { question: PendingQuestion }[];
  readonly waitingDetail?: string;
  readonly browserHandoffId?: string;
  readonly wrapUp?: AssignmentWrapUp;
  readonly hasPendingBgDelivery: boolean;
  readonly turn?: { readonly acceptedAtMs: number; readonly completedAtMs?: number };
  readonly isCompleted: boolean;
  readonly safetyWithdrawal?: TurnSafetyWithdrawal;
  readonly abnormalDetail?: string;
}) {
  return {
    state: input.state,
    executionPhase: input.executionPhase,
    phaseDetail: input.phaseDetail,
    pendingPermissionCount: input.permissionCount,
    pendingQuestionCount: input.questions.length,
    ...activityQuestions(input.questions),
    ...(input.waitingDetail ? { waitingDetail: input.waitingDetail } : {}),
    ...(input.browserHandoffId ? { browserHandoffId: input.browserHandoffId } : {}),
    ...(input.wrapUp ? { wrapUp: input.wrapUp } : {}),
    ...(input.hasPendingBgDelivery ? { hasPendingBackgroundTaskDelivery: true } : {}),
    ...(input.turn
      ? {
          turnStartedAt: input.turn.acceptedAtMs,
          ...(input.turn.completedAtMs !== undefined
            ? { turnEndedAt: input.turn.completedAtMs }
            : {}),
        }
      : {}),
    ...(input.isCompleted
      ? {}
      : errorOf(input.session, input.safetyWithdrawal, input.abnormalDetail)),
  };
}

async function computeAssignmentStatusFact(deps: StatusFactDeps) {
  const { options, session, executionOutcome, nowMs } = deps;
  const loaded = await loadAssignmentStatusInputs(deps);
  const backgroundRunning = loaded.activeBgTasks.length > 0 || loaded.hasPendingBgDelivery;
  const hasPendingSelfReminders = loaded.pendingSelfReminders.length > 0;
  // Async questions and plugin cards only block after their owner stops running.
  const blocking = loaded.questions.find(
    ({ question, owner }) =>
      owner.status !== 'started' ||
      (question.responseMode !== 'async' && question.mode !== 'plugin-preparation'),
  );
  const waitingDetail = waitingFor(loaded.permissions, (blocking ?? loaded.questions[0])?.question);
  const effectiveSession = applyObservedFailure(
    session,
    loaded.observed,
    loaded.executionTurn?.turnId,
    backgroundRunning,
  );
  const { safetyWithdrawal, completed, abnormalDetail } = await executionOutcome(
    effectiveSession,
    loaded.executionTurn,
  );
  const isCompleted = completed === true;
  const state = isCompleted
    ? 'completed'
    : stateFor(effectiveSession, {
        queued: loaded.queued.includes(session.sessionId),
        permissions: loaded.permissions.length,
        question: blocking !== undefined,
        finishedTurn: loaded.turn?.completedAtMs !== undefined,
        backgroundRunning,
        hasPendingSelfReminders,
        safetyWithdrawal,
        abnormalDetail,
      });
  // Reading the round decodes every message it wrote, and a closed task's card is never shown:
  // the wire drops it and the delta block reports the closure instead.
  const wrapUp = deps.closed
    ? undefined
    : await resolveBlockingWrapUp(options, {
        session: effectiveSession,
        turn: loaded.executionTurn ?? loaded.turn,
        completed: isCompleted,
        safetyWithdrawal,
        abnormalDetail,
        backgroundRunning: backgroundRunning || hasPendingSelfReminders,
        hasWaiters: loaded.permissions.length > 0 || blocking !== undefined,
      });
  const now = nowMs();
  const { executionPhase, phaseDetail } = deriveAssignmentPhase(
    buildPhaseInputs({
      session: effectiveSession,
      state,
      now,
      waitingDetail,
      permissions: loaded.permissions,
      blocking,
      wrapUp,
      backgroundSummary: computeBackgroundWorkSummary(loaded.activeBgTasks, now),
      hasPendingBgDelivery: loaded.hasPendingBgDelivery,
      pendingSelfReminders: loaded.pendingSelfReminders,
      quotaPlan: options.quotaAutoResume?.getPlan(session.sessionId),
      turnStartedAt: loaded.turn?.acceptedAtMs,
    }),
  );
  return assembleStatusFact({
    session: effectiveSession,
    state,
    executionPhase,
    phaseDetail,
    permissionCount: loaded.permissions.length,
    questions: loaded.questions,
    waitingDetail,
    browserHandoffId: resolveBrowserHandoffMarker(blocking?.question),
    wrapUp,
    hasPendingBgDelivery: loaded.hasPendingBgDelivery,
    turn: loaded.turn,
    isCompleted,
    safetyWithdrawal,
    abnormalDetail,
  });
}

export function createAssignmentFacts(
  options: AssignmentStatusOptions,
): AssignmentOptions['facts'] {
  const latestExecution = (id: string) =>
    options.inspection?.latestExecutionTurn
      ? options.inspection.latestExecutionTurn(id)
      : options.inspection?.latestTurnActivity?.(id);
  // 进程可能在外部回复落盘后、Turn 结束前退出。任务状态、回报与结案都读同一结果。
  const restored = (session: SessionRecord, turn?: { turnId: string; completedAtMs?: number }) =>
    stoppedByRestart(session) &&
    turn?.completedAtMs !== undefined &&
    options.externalCompleted?.(session.sessionId, turn.turnId);
  const executionOutcome = async (
    session: SessionRecord,
    turn: Awaited<ReturnType<typeof latestExecution>>,
  ) => {
    if (turn?.completedAtMs === undefined) return {};
    const safetyWithdrawal = (turn as { readonly safetyWithdrawal?: TurnSafetyWithdrawal })
      .safetyWithdrawal;
    if (safetyWithdrawal) return { safetyWithdrawal };
    if (restored(session, turn)) return { completed: true };
    if (!roundOver(session)) return {};
    return {
      abnormalDetail: await readLocalAbnormalRoundDetail(options, session.sessionId, turn.turnId),
    };
  };
  const background = options.backgroundTasks;
  const { listPendingSelfReminders } = options;
  const nowMs = options.nowMs ?? (() => Date.now());
  const runningBackground = async (sessionId: string) =>
    background !== undefined && (await hasBackgroundWork(background, sessionId));
  const noticeOwed = owedNotices(options);
  const undeliveredBackground = (
    work: NonNullable<AssignmentStatusOptions['backgroundTasks']>,
    sessionId: string,
  ) =>
    hasUndeliveredBackgroundWork(
      work,
      sessionId,
      noticeOwed,
      options.isBackgroundTaskDeliverySuppressed,
    );
  return {
    status: (session, read) =>
      computeAssignmentStatusFact({
        options,
        session,
        closed: read?.closed === true,
        latestExecution,
        executionOutcome,
        undeliveredBackground,
        nowMs,
      }),
    async isOwnedByOtherRuntime(sessionId) {
      try {
        return (await options.inspection?.activeTurn?.(sessionId))?.ownedByOtherRuntime === true;
      } catch {
        // Fail closed when ownership cannot be read so local stops never drop another runtime's work.
        return true;
      }
    },
    ...(options.listPendingSelfReminders
      ? { listPendingSelfReminders: options.listPendingSelfReminders }
      : {}),
    ...(options.onSelfReminderCancelled
      ? { onSelfReminderCancelled: options.onSelfReminderCancelled }
      : {}),
    async hasPendingQuestion(session) {
      const pending = await options.questionnaires.getPending({
        agentName: session.agentName,
        sessionId: session.sessionId,
        excludeSkipped: true,
      });
      return pending !== undefined;
    },
    async listBlockingQuestions(session) {
      if (session.status === 'aborted' || session.status === 'interrupted') return [];
      const collected: { question: PendingQuestion; owner: SessionRecord }[] = [];
      await collectSessionQuestions(options, session as SessionRecord, false, {
        requestIds: new Set(),
        result: collected,
      });
      return collected
        .filter(
          ({ question, owner }) =>
            question.mode !== 'plugin-preparation' &&
            (owner.status !== 'started' || question.responseMode !== 'async'),
        )
        .flatMap(({ question }) => {
          if (!question.id) return [];
          const detail = questionTitle(question);
          const handoff = resolveBrowserHandoffMarker(question);
          return [
            {
              requestId: question.id,
              ...(detail ? { detail } : {}),
              ...(handoff ? { browserHandoffId: handoff } : {}),
            },
          ];
        });
    },
    async isAttentionRequestPending(query) {
      if (query.waitKind === 'approval') {
        const pending = await options.permissions.listPending();
        return pending.some(
          (item) => item.requestId === query.requestId && item.sessionId === query.sessionId,
        );
      }
      return isQuestionnaireRequestStillWaiting(options.questionnaires, query);
    },
    async lastTurn(id) {
      const [session, turn] = await Promise.all([
        options.sessions.repositories.sessions.get(id),
        latestExecution(id),
      ]);
      if (!session || !turn || turn.completedAtMs === undefined) return undefined;
      const safetyWithdrawal = (turn as { readonly safetyWithdrawal?: TurnSafetyWithdrawal })
        .safetyWithdrawal;
      if (safetyWithdrawal && roundOver(session)) {
        return {
          turnId: turn.turnId,
          state: 'failed',
          detail: formatSafetyWithdrawalDetail(safetyWithdrawal),
        };
      }
      if (restored(session, turn)) return { turnId: turn.turnId, state: 'completed' };
      if (roundOver(session)) {
        const abnormalDetail = await readLocalAbnormalRoundDetail(options, id, turn.turnId);
        if (abnormalDetail) {
          return { turnId: turn.turnId, state: 'failed', detail: abnormalDetail };
        }
        if (await isRewoundIdleUserTurn(options, session, turn.turnId)) return undefined;
      }
      return { turnId: turn.turnId, state: terminalState(session) };
    },
    turnSafetyWithdrawal: async (sessionId, turnId) =>
      await options.inspection?.turnSafetyWithdrawal?.(sessionId, turnId),
    latestTurn: async (id) => await latestExecution(id),
    ...(background
      ? {
          hasRunningBackgroundTask: runningBackground,
          hasUndeliveredBackgroundTask: (sessionId: string) =>
            undeliveredBackground(background, sessionId),
        }
      : {}),
    async hasPendingSelfReminder(session) {
      if (session.status !== 'idle' || !listPendingSelfReminders) return false;
      if (!(await listPendingSelfReminders(session.sessionId)).length) return false;
      // A plugin card can mask the timer in the display state. A failed or restored round wins.
      const outcome = await executionOutcome(session, await latestExecution(session.sessionId));
      return !outcome.completed && !isFailedPendingState(session, outcome);
    },
    messages: (sessionId, turnId) =>
      options.sessions.repositories.messages.listTurn(sessionId, turnId),
    startedByUser: (sessionId, turnId) =>
      isUserStartedTaskTurn(
        {
          messages: options.sessions.repositories.messages,
          inspection: options.inspection,
        },
        sessionId,
        turnId,
      ),
  };
}

async function isRewoundIdleUserTurn(
  options: AssignmentStatusOptions,
  session: SessionRecord,
  turnId: string,
): Promise<boolean> {
  const messageRepo = options.sessions?.repositories?.messages;
  if (session.status !== 'idle' || (!messageRepo?.hasTurnMessages && !messageRepo?.listTurn)) {
    return false;
  }
  const origin = await resolveEffectiveUserTurnOrigin(
    { messages: messageRepo, inspection: options.inspection },
    session.sessionId,
    turnId,
  );
  if (!origin?.source?.source || !USER_TYPED_SOURCES.has(origin.source.source)) return false;
  if (origin.foundInMessages) return false;
  const hasTurnRows = async (candidateTurnId: string): Promise<boolean> =>
    messageRepo.hasTurnMessages
      ? messageRepo.hasTurnMessages(session.sessionId, candidateTurnId)
      : (await messageRepo.listTurn(session.sessionId, candidateTurnId)).length > 0;
  if (await hasTurnRows(origin.originTurnId)) return false;
  return origin.originTurnId === turnId ? true : !(await hasTurnRows(turnId));
}

function activityQuestions(questions: readonly { question: PendingQuestion }[]) {
  const count = questions.filter(({ question }) => question.mode !== 'plugin-preparation').length;
  return count === questions.length ? {} : { activityQuestionCount: count };
}

async function readSessionQuestions(
  questionnaires: AssignmentStatusOptions['questionnaires'],
  owner: SessionRecord,
  allowPluginPreparation = true,
): Promise<readonly (PendingQuestion | undefined)[]> {
  const input = { agentName: owner.agentName, sessionId: owner.sessionId, excludeSkipped: true };
  const [pending, unanswered] = await Promise.all([
    questionnaires.getPending({
      ...input,
      ...(questionnaires.listUnanswered ? { legacyOnly: true } : {}),
    }),
    questionnaires.listUnanswered?.(input) ?? [],
  ]);
  const coordinatorSession = isBunnyAgentName(owner.agentName);
  return [...unanswered, pending as PendingQuestion | undefined].filter((item) => {
    if (item?.mode !== 'plugin-preparation') return true;
    if (!allowPluginPreparation || coordinatorSession) return false;
    const target = item.modePayload?.pluginPreparation?.targetRuntimeId?.trim();
    return !target || target === 'local';
  });
}

type ActiveBgCache = Map<string, Promise<readonly BackgroundTaskItem[]>>;

function cachedActiveBackgroundTasks(
  background: NonNullable<AssignmentStatusOptions['backgroundTasks']>,
  ownerSessionId: string,
  cache?: ActiveBgCache,
): Promise<readonly BackgroundTaskItem[]> {
  const existing = cache?.get(ownerSessionId);
  if (existing) return existing;
  const promise = collectActiveBackgroundTasks(background, ownerSessionId);
  cache?.set(ownerSessionId, promise);
  return promise;
}

function applyObservedFailure(
  session: SessionRecord,
  observed: { readonly turnId: string; readonly detail?: string } | undefined,
  executionTurnId: string | undefined,
  backgroundRunning: boolean,
): SessionRecord {
  if (session.status !== 'started' || !observed || backgroundRunning) return session;
  if (executionTurnId && observed.turnId && executionTurnId !== observed.turnId) return session;
  return {
    ...session,
    status: 'error',
    ...(observed.detail ? { errorMessage: observed.detail } : {}),
  };
}

async function activeBackgroundChildSessionIds(
  options: AssignmentStatusOptions,
  ownerSessionId: string,
  bgCache?: ActiveBgCache,
): Promise<string[]> {
  if (!options.backgroundTasks) return [];
  const items = await cachedActiveBackgroundTasks(options.backgroundTasks, ownerSessionId, bgCache);
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const childId = item.metadata?.['childSessionId'];
    if (typeof childId === 'string' && childId && !seen.has(childId)) {
      seen.add(childId);
      ids.push(childId);
    }
  }
  return ids;
}

async function appendActiveBackgroundChildren(
  options: AssignmentStatusOptions,
  ownerSessionId: string,
  state: { visited: ReadonlySet<string>; sessions: SessionRecord[]; bgCache?: ActiveBgCache },
): Promise<void> {
  for (const childId of await activeBackgroundChildSessionIds(options, ownerSessionId, state.bgCache)) {
    if (state.visited.has(childId)) continue;
    const child = await options.sessions.repositories.sessions.get(childId);
    if (child) state.sessions.push(child);
  }
}

async function collectSessionQuestions(
  options: AssignmentStatusOptions,
  owner: SessionRecord,
  allowPluginPreparation: boolean,
  collector: {
    requestIds: Set<string | PendingQuestion>;
    result: { question: PendingQuestion; owner: SessionRecord }[];
  },
): Promise<void> {
  for (const candidate of await readSessionQuestions(
    options.questionnaires,
    owner,
    allowPluginPreparation,
  )) {
    const question = applicableQuestion(owner, candidate);
    if (!question) continue;
    const key = question.id ?? question;
    if (collector.requestIds.has(key)) continue;
    collector.requestIds.add(key);
    collector.result.push({ question, owner });
  }
}

async function questionsOfTask(
  options: AssignmentStatusOptions,
  task: SessionRecord,
  bgCache?: ActiveBgCache,
): Promise<{ question: PendingQuestion; owner: SessionRecord }[]> {
  const result: { question: PendingQuestion; owner: SessionRecord }[] = [];
  if (task.status === 'aborted' || task.status === 'interrupted') return result;
  const visited = new Set<string>();
  const requestIds = new Set<string | PendingQuestion>();
  const sessions = [task];
  for (const owner of sessions) {
    if (visited.has(owner.sessionId)) continue;
    visited.add(owner.sessionId);
    await collectSessionQuestions(
      options,
      owner,
      options.allowPluginPreparation !== false && owner.sessionId === task.sessionId,
      { requestIds, result },
    );
    // Production has the complete reader and the durable child-session repository. Any read
    // failure rejects the snapshot: zero must mean no pending question, not an unread subtree.
    if (options.questionnaires.listUnanswered) {
      sessions.push(
        ...(await options.sessions.repositories.sessions.listChildren(owner.sessionId)),
      );
    }
    if (roundOver(owner)) await appendActiveBackgroundChildren(options, owner.sessionId, { visited, sessions, bgCache });
  }
  return result;
}

/**
 * Approval requests the task waits on: its own and those of the subagent Sessions
 * under it at any depth, whose turns block the task's turn. A request whose
 * Session can no longer be read is not counted.
 */
async function requestsOfTask<T extends { sessionId: string }>(
  options: AssignmentStatusOptions,
  taskSessionId: string,
  pending: readonly T[],
  bgCache?: ActiveBgCache,
): Promise<T[]> {
  if (pending.length === 0) return [];
  const hasForeign = pending.some((item) => item.sessionId !== taskSessionId);
  const bgChildIds = hasForeign
    ? new Set(await activeBackgroundChildSessionIds(options, taskSessionId, bgCache))
    : new Set<string>();
  const belongs = await Promise.all(
    pending.map(async (item) => {
      if (item.sessionId === taskSessionId || bgChildIds.has(item.sessionId)) return true;
      try {
        const owner = await findSessionAncestor(
          (id) => options.sessions.repositories.sessions.get(id),
          item.sessionId,
          (candidate) => candidate.parentSessionId === taskSessionId,
        );
        return owner !== undefined;
      } catch {
        return false;
      }
    }),
  );
  return pending.filter((_, index) => belongs[index]);
}

function readLocalAbnormalRoundDetail(
  options: AssignmentStatusOptions,
  sessionId: string,
  turnId: string,
): Promise<string | undefined> {
  const taskRepo = options.sessions?.repositories?.assignmentTasks;
  if (!taskRepo || (taskRepo.assignerOf && taskRepo.assignerOf(sessionId) === undefined)) {
    return Promise.resolve(undefined);
  }
  return readRecordedAbnormalRoundDetail(taskRepo, sessionId, turnId);
}

/**
 * A round the app's restart cut off reads as a failed round: nobody stopped it,
 * and Bunny gets it back as one (R6.5). Every other stop is someone's.
 */
function terminalState(
  session: SessionRecord,
  safetyWithdrawal?: TurnSafetyWithdrawal,
  abnormalDetail?: string,
): 'completed' | 'failed' | 'stopped' {
  if (session.status === 'error' || stoppedByRestart(session)) return 'failed';
  if (session.status === 'aborted' || session.status === 'interrupted') return 'stopped';
  if (safetyWithdrawal || abnormalDetail) return 'failed';
  return 'completed';
}

function errorOf(
  session: SessionRecord,
  safetyWithdrawal?: TurnSafetyWithdrawal,
  abnormalDetail?: string,
): { errorMessage?: string } {
  if (stoppedByRestart(session)) return { errorMessage: resolveRoundInterruptedByRestart() };
  if (session.errorMessage) return { errorMessage: session.errorMessage };
  if (safetyWithdrawal && roundOver(session)) {
    const reason = resolveAbnormalTaskRoundFailureReason(
      formatSafetyWithdrawalDetail(safetyWithdrawal),
    );
    return reason ? { errorMessage: reason } : {};
  }
  if (abnormalDetail && roundOver(session)) {
    const reason = resolveAbnormalTaskRoundFailureReason(abnormalDetail);
    return reason ? { errorMessage: reason } : {};
  }
  return {};
}

interface BackgroundTaskItem {
  readonly taskId?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly description?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** How many running tasks one read looks at; a task rarely has more than a few. */
const BACKGROUND_SCAN_LIMIT = 20;

const ACTIVE_BACKGROUND_STATUSES: ('queued' | 'running' | 'stopping')[] = [
  'queued',
  'running',
  'stopping',
];
const TERMINAL_BACKGROUND_STATUSES: ('succeeded' | 'failed' | 'lost')[] = [
  'succeeded',
  'failed',
  'lost',
];

function backgroundItemsOf(
  result: { items?: readonly BackgroundTaskItem[] } | readonly BackgroundTaskItem[],
): readonly BackgroundTaskItem[] {
  return Array.isArray(result)
    ? result
    : ((result as { items?: readonly BackgroundTaskItem[] } | undefined)?.items ?? []);
}

function nextBackgroundScanCursor(
  result:
    | { items?: readonly BackgroundTaskItem[]; nextCursor?: string }
    | readonly BackgroundTaskItem[],
  items: readonly BackgroundTaskItem[],
  nextPageOffset: number,
): string | undefined {
  if (!Array.isArray(result) && result && typeof result === 'object') {
    const explicit = (result as { nextCursor?: string }).nextCursor;
    if (typeof explicit === 'string' && explicit.length > 0) return explicit;
    if ('nextCursor' in result) return undefined;
  }
  return items.length >= BACKGROUND_SCAN_LIMIT ? String(nextPageOffset) : undefined;
}

/** Whether some of these terminal tasks still owe their owner a completion notice. */
type NoticeOwed = (sessionId: string, tasks: readonly BackgroundTaskItem[]) => Promise<boolean>;

/**
 * Settles a terminal task the way the notification projection does
 * (`http/host/background-task-notifications.ts`): once its notice was admitted to or steered
 * into a Turn, the owner has it, and that Turn's own end reports. Its result may stay unread;
 * the next round's background reminder carries it, and no further wake comes to end a round.
 * An unreadable ledger keeps every task owed.
 */
function owedNotices(options: AssignmentStatusOptions): NoticeOwed | undefined {
  const receipts = options.notificationReceipts;
  if (!receipts) return undefined;
  return async (sessionId, tasks) => {
    const receiptIds = tasks.flatMap((task) =>
      task.taskId ? [backgroundTaskNotificationReceiptId(task.taskId)] : [],
    );
    if (receiptIds.length < tasks.length) return true;
    try {
      const bindings = await receipts.findClientRequestBindings({
        sessionId,
        clientRequestIds: receiptIds,
      });
      const landed = new Set(bindings.map((binding) => binding.clientRequestId));
      return receiptIds.some((receiptId) => !landed.has(receiptId));
    } catch {
      return true;
    }
  };
}

async function scanBackgroundTaskPages(
  background: NonNullable<AssignmentStatusOptions['backgroundTasks']>,
  query: Omit<
    Parameters<NonNullable<AssignmentStatusOptions['backgroundTasks']>['list']>[0],
    'limit' | 'cursor'
  >,
  onPage: (items: readonly BackgroundTaskItem[]) => Promise<boolean>,
): Promise<boolean> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  let previousFirstTaskId: string | undefined;
  for (let page = 0; ; page += 1) {
    const result = await background.list({
      ...query,
      limit: BACKGROUND_SCAN_LIMIT,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const items = backgroundItemsOf(result);
    if (await onPage(items)) return true;
    if (items.length === 0) return false;
    const firstId = (items[0] as { readonly taskId?: string } | undefined)?.taskId;
    if (page > 0 && firstId !== undefined && firstId === previousFirstTaskId) return false;
    previousFirstTaskId = firstId;
    const nextCursor = nextBackgroundScanCursor(result, items, (page + 1) * BACKGROUND_SCAN_LIMIT);
    if (!nextCursor || seenCursors.has(nextCursor)) return false;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

async function collectActiveBackgroundTasks(
  background: NonNullable<AssignmentStatusOptions['backgroundTasks']>,
  sessionId: string,
): Promise<BackgroundTaskItem[]> {
  const collected: BackgroundTaskItem[] = [];
  await scanBackgroundTaskPages(
    background,
    { ownerSessionId: sessionId, statuses: ACTIVE_BACKGROUND_STATUSES },
    async (items) => {
      for (const item of items) {
        if (isTrackedActiveBackgroundTask(item)) collected.push(item);
      }
      return false;
    },
  );
  return collected;
}

async function hasBackgroundWork(
  background: NonNullable<AssignmentStatusOptions['backgroundTasks']>,
  sessionId: string,
): Promise<boolean> {
  return scanBackgroundTaskPages(
    background,
    { ownerSessionId: sessionId, statuses: ACTIVE_BACKGROUND_STATUSES },
    async (items) => items.some((task) => isTrackedActiveBackgroundTask(task)),
  );
}

async function hasUndeliveredBackgroundWork(
  background: NonNullable<AssignmentStatusOptions['backgroundTasks']>,
  sessionId: string,
  noticeOwed: NoticeOwed | undefined,
  isSuppressed?: (taskId: string) => boolean,
): Promise<boolean> {
  return scanBackgroundTaskPages(
    background,
    {
      ownerSessionId: sessionId,
      statuses: TERMINAL_BACKGROUND_STATUSES,
      undeliveredOnly: true,
      excludeDeliveryDeferred: true,
    },
    async (items) => {
      const candidates = items.filter((task) => {
        if (!isTrackedActiveBackgroundTask(task)) return false;
        if (task.status === 'canceled') return false;
        if (task.status === 'lost' && task.metadata?.[DELIVERY_REQUESTED_MARK] !== true) return false;
        if (isDeliveryDeferred({ metadata: task.metadata as Record<string, unknown> | undefined }))
          return false;
        if (task.taskId && isSuppressed?.(task.taskId)) return false;
        return true;
      });
      if (candidates.length === 0) return false;
      return noticeOwed ? noticeOwed(sessionId, candidates) : true;
    },
  );
}

/** The round stopped producing output by itself; a stop or a running Turn is not that. */
function roundOver(session: SessionRecord): boolean {
  return (
    session.status !== 'started' && session.status !== 'aborted' && session.status !== 'interrupted'
  );
}

/**
 * A stop always wins: the user or Bunny ended the task. A wait for the user comes next, then a
 * running Turn. A round whose output stopped while background work it started still runs is in
 * progress too, not done: the work's result wakes the task, and it reports once that round ends.
 */
function activeStateFor(
  session: SessionRecord,
  pending: { permissions: number; question: boolean; backgroundRunning?: boolean },
): AssignmentState | undefined {
  if (pending.permissions) return 'waiting_approval';
  if (pending.question) return 'waiting_answer';
  if (session.status === 'started' || pending.backgroundRunning) return 'running';
  return undefined;
}

const isFailedPendingState = (
  session: SessionRecord,
  pending: { safetyWithdrawal?: TurnSafetyWithdrawal; abnormalDetail?: string },
): boolean => Boolean(session.status === 'error' || stoppedByRestart(session) || pending.safetyWithdrawal || pending.abnormalDetail);

function stateFor(
  session: SessionRecord,
  pending: {
    queued: boolean;
    permissions: number;
    question: boolean;
    finishedTurn: boolean;
    backgroundRunning?: boolean;
    hasPendingSelfReminders?: boolean;
    safetyWithdrawal?: TurnSafetyWithdrawal;
    abnormalDetail?: string;
  },
): AssignmentState {
  if (session.status === 'aborted' || session.status === 'interrupted')
    return terminalState(session);
  const active = activeStateFor(session, pending);
  if (active) return active;
  if (isFailedPendingState(session, pending)) return 'failed';
  if (pending.hasPendingSelfReminders) return 'running';
  if (pending.queued || isUnstartedIdle(session, pending.finishedTurn)) return 'queued';
  return terminalState(session, pending.safetyWithdrawal, pending.abnormalDetail);
}

interface PendingQuestion {
  readonly id?: string;
  readonly mode?: string;
  readonly modePayload?: { readonly pluginPreparation?: { readonly targetRuntimeId?: string } };
  readonly title?: string;
  readonly responseMode?: 'sync' | 'async';
  readonly browserHandoffId?: string;
  readonly hasBrowserHandoff?: boolean;
  readonly presentation?: AskQuestionnairePresentation | { readonly title?: string };
  readonly steps?: readonly { readonly header?: string; readonly question?: string }[];
}

/**
 * getPending owns resolution and expiry (and leaves out skipped questions);
 * later turns do not invalidate unanswered questions.
 */
function applicableQuestion(
  session: SessionRecord,
  question: PendingQuestion | undefined,
): PendingQuestion | undefined {
  if (!question) return undefined;
  if (session.status === 'aborted' || session.status === 'interrupted') return undefined;
  return question;
}

function questionTitle(question: PendingQuestion): string | undefined {
  const step = question.steps?.[0];
  const legacyTitle =
    question.presentation && 'title' in question.presentation
      ? question.presentation.title
      : undefined;
  return [question.title, legacyTitle, step?.header, step?.question]
    .map((value) => value?.trim())
    .find((value): value is string => Boolean(value));
}

function waitingFor(
  permissions: readonly { toolName?: string; reason?: string }[],
  question: PendingQuestion | undefined,
): string | undefined {
  if (permissions.length)
    return permissions
      .map((item) => [item.toolName, item.reason].filter(Boolean).join(': '))
      .join('; ');
  return question ? questionTitle(question) : undefined;
}

/** Where a round that ended outside a Turn's terminal event reports. */
export interface OffTurnReports {
  ended(signal: AssignmentStallSignal, state: 'failed' | 'stopped'): void;
}

/**
 * Whether only background work it started keeps this task running: its round
 * stopped producing output, yet the task reads as running (see `createAssignmentFacts`).
 * Read before the stop, since the stop's cascade may end that work at once.
 */
export async function heldByBackground(
  facts: AssignmentOptions['facts'],
  session: SessionRecord,
): Promise<boolean> {
  if (!roundOver(session)) return false;
  if (await hasPendingTaskBackgroundWork(facts, session.sessionId)) return true;
  const reminder = await facts.hasPendingSelfReminder?.(session);
  if (reminder) return true;
  // Older adapters expose reminders only through status.
  if (facts.hasRunningBackgroundTask && facts.hasUndeliveredBackgroundTask && reminder === false) {
    return false;
  }
  return (await facts.status(session)).state === 'running';
}

export interface StopHeldRoundOptions {
  /** Last known turn before `interruptTurn`; if a newer turn took over, skip converging. */
  readonly expectedTurnId?: string;
  /**
   * Allows converging a stale `started` record when `interruptTurn` returned `not-running`
   * (e.g. `markTerminal` failed under ENOSPC) and no newer turn has taken over.
   */
  readonly allowStaleStarted?: boolean;
  /** When true, only converge if the re-read session is still `started` (prevents clobbering a turn that just finished). */
  readonly requireStarted?: boolean;
}

/**
 * Stops a task held running by its background work (or a stale `started` session with no live
 * foreground turn). Returns `true` when the session was converged to `aborted`, or `false` when
 * a newer turn took over during `interruptTurn` so the caller must not claim stopped.
 */
export async function stopHeldRound(
  options: Pick<AssignmentOptions, 'facts' | 'sessions'>,
  sessionId: string,
  reports: OffTurnReports | undefined,
  opts?: StopHeldRoundOptions,
): Promise<boolean> {
  const [last, latest, current, ownedByOther] = await Promise.all([
    options.facts.lastTurn(sessionId),
    options.facts.latestTurn?.(sessionId),
    options.sessions.get(sessionId),
    options.facts.isOwnedByOtherRuntime?.(sessionId),
  ]);
  if (ownedByOther) return false;
  const observedTurnId = latest?.turnId ?? last?.turnId;
  if (isTurnSuperseded(opts?.expectedTurnId, observedTurnId)) return false;
  if (opts?.requireStarted && current?.status !== 'started') return false;
  if (current?.status === 'started' && opts?.allowStaleStarted !== true) return false;
  await options.sessions.update(sessionId, { status: 'aborted' });
  const reportTurnId = last?.turnId ?? latest?.turnId;
  if (reportTurnId) {
    const key = `${sessionId}:${reportTurnId}:stopped`;
    reports?.ended({ sessionId, turnId: reportTurnId, key, detail: '' }, 'stopped');
  }
  return true;
}

async function resolveBlockingWrapUp(
  options: AssignmentStatusOptions,
  input: {
    readonly session: SessionRecord;
    readonly turn: { readonly turnId: string; readonly completedAtMs?: number } | undefined;
    readonly completed: boolean;
    readonly safetyWithdrawal: TurnSafetyWithdrawal | undefined;
    readonly abnormalDetail: string | undefined;
    readonly backgroundRunning: boolean;
    readonly hasWaiters: boolean;
  },
): Promise<AssignmentWrapUp | undefined> {
  if (
    input.completed ||
    input.safetyWithdrawal ||
    input.abnormalDetail ||
    !roundOver(input.session) ||
    input.backgroundRunning ||
    input.hasWaiters ||
    input.turn?.completedAtMs === undefined
  ) {
    return undefined;
  }
  try {
    const messages = await options.sessions.repositories.messages.listTurn(
      input.session.sessionId,
      input.turn.turnId,
    );
    const wrapUp = readTurnWrapUp(messages);
    return isBlockingWrapUp(wrapUp) ? wrapUp : undefined;
  } catch {
    return undefined;
  }
}
