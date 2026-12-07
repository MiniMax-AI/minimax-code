import { ROUND_INTERRUPTED_BY_RESTART } from '../../coordinator-text/index.js';
import {
  type AssignmentOptions,
  type AssignmentStallSignal,
  type AssignmentState,
} from '../contracts.js';
import {
  stoppedByRestart,
  type SessionRecord,
  type SessionSystemOwner,
} from '../../session-system/index.js';
import type { TurnSystemOwner } from '../../turn-system/index.js';
import { findSessionAncestor } from './session-ancestry.js';

export interface AssignmentStatusOptions {
  readonly sessions: SessionSystemOwner;
  readonly inspection: TurnSystemOwner['inspection'];
  readonly permissions: {
    listPending(): Promise<readonly { sessionId: string; toolName?: string; reason?: string }[]>;
  };
  readonly questionnaires: {
    getPending(input: {
      agentName: string;
      sessionId: string;
      excludeSkipped?: boolean;
    }): Promise<unknown>;
  };
  /** The task's own background tasks; absent, none is ever counted as running. */
  readonly backgroundTasks?: {
    list(query: {
      ownerSessionId: string;
      statuses: 'running'[];
      limit: number;
    }): Promise<{ items: readonly BackgroundTaskItem[] }>;
  };
}

export function createAssignmentFacts(
  options: AssignmentStatusOptions,
): AssignmentOptions['facts'] {
  const latest = (id: string) => options.inspection?.latestTurnActivity?.(id);
  const latestExecution = (id: string) =>
    options.inspection?.latestExecutionTurn
      ? options.inspection.latestExecutionTurn(id)
      : options.inspection?.latestTurnActivity?.(id);
  const background = options.backgroundTasks;
  const runningBackground = async (sessionId: string) =>
    background !== undefined && (await hasBackgroundWork(background, sessionId));
  return {
    async status(session) {
      const [pending, question, queued, turn, backgroundRunning] = await Promise.all([
        options.permissions.listPending(),
        options.questionnaires.getPending({
          agentName: session.agentName,
          sessionId: session.sessionId,
          // A skipped question stays answerable but no longer waits for the user.
          excludeSkipped: true,
        }),
        options.sessions.queue.repository.listPendingSessionIds(),
        latest(session.sessionId),
        // Only a round that stopped producing output asks: a running Turn reads as running anyway.
        roundOver(session) ? runningBackground(session.sessionId) : false,
      ]);
      const permissions = await requestsOfTask(options, session.sessionId, pending);
      const active = applicableQuestion(session, question as PendingQuestion | undefined);
      const waitingDetail = waitingFor(permissions, active);
      // An async question asked by a turn that is still executing is a to-do, not a stop:
      // the task keeps running and the question is counted separately.
      const askedWhileRunning =
        active !== undefined && session.status === 'started' && active.responseMode === 'async';
      const state = stateFor(session, {
        queued: queued.includes(session.sessionId),
        permissions: permissions.length,
        question: active !== undefined && !askedWhileRunning,
        finishedTurn: turn?.completedAtMs !== undefined,
        backgroundRunning,
      });
      return {
        state,
        pendingPermissionCount: permissions.length,
        pendingQuestionCount: active ? 1 : 0,
        ...(waitingDetail ? { waitingDetail } : {}),
        ...(turn
          ? {
              turnStartedAt: turn.acceptedAtMs,
              ...(turn.completedAtMs !== undefined ? { turnEndedAt: turn.completedAtMs } : {}),
            }
          : {}),
        ...errorOf(session),
      };
    },
    async lastTurn(id) {
      const [session, turn] = await Promise.all([
        options.sessions.repositories.sessions.get(id),
        latestExecution(id),
      ]);
      if (!session || !turn || turn.completedAtMs === undefined) return undefined;
      return { turnId: turn.turnId, state: terminalState(session) };
    },
    latestTurn: async (id) => await latestExecution(id),
    ...(background ? { hasRunningBackgroundTask: runningBackground } : {}),
    messages: (sessionId, turnId) =>
      options.sessions.repositories.messages.listTurn(sessionId, turnId),
    async startedByUser(sessionId, turnId) {
      const source = await options.sessions.repositories.messages.resolveTurnSource(
        sessionId,
        turnId,
      );
      return source?.source !== undefined && USER_TYPED_SOURCES.has(source.source);
    },
  };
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
): Promise<T[]> {
  const belongs = await Promise.all(
    pending.map(async (item) => {
      if (item.sessionId === taskSessionId) return true;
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

/** Input the user typed or edited in the session itself, not sent by Bunny or the runtime. */
const USER_TYPED_SOURCES = new Set(['api', 'conversation-mutation', 'miniapp']);

/**
 * A round the app's restart cut off reads as a failed round: nobody stopped it,
 * and Bunny gets it back as one (R6.5). Every other stop is someone's.
 */
function terminalState(session: SessionRecord): 'completed' | 'failed' | 'stopped' {
  if (session.status === 'error' || stoppedByRestart(session)) return 'failed';
  if (session.status === 'aborted' || session.status === 'interrupted') return 'stopped';
  return 'completed';
}

function errorOf(session: SessionRecord): { errorMessage?: string } {
  if (stoppedByRestart(session)) return { errorMessage: ROUND_INTERRUPTED_BY_RESTART };
  return session.errorMessage ? { errorMessage: session.errorMessage } : {};
}

interface BackgroundTaskItem {
  readonly kind?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** How many running tasks one read looks at; a task rarely has more than a few. */
const BACKGROUND_SCAN_LIMIT = 20;

/**
 * Whether the task still has background work of its own running: a background bash, a
 * subagent and the like. A bash run as a Turn's own foreground call is that Turn's work,
 * not background work, so it never keeps a finished round open.
 */
async function hasBackgroundWork(
  background: NonNullable<AssignmentStatusOptions['backgroundTasks']>,
  sessionId: string,
): Promise<boolean> {
  const { items } = await background.list({
    ownerSessionId: sessionId,
    statuses: ['running'],
    limit: BACKGROUND_SCAN_LIMIT,
  });
  return items.some(
    (task) => !(task.kind === 'bash' && task.metadata?.executionMode === 'managed_foreground'),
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
function stateFor(
  session: SessionRecord,
  pending: {
    queued: boolean;
    permissions: number;
    question: boolean;
    finishedTurn: boolean;
    backgroundRunning?: boolean;
  },
): AssignmentState {
  if (session.status === 'aborted' || session.status === 'interrupted')
    return terminalState(session);
  // A waiting or running turn outranks messages queued behind it.
  if (pending.permissions) return 'waiting_approval';
  if (pending.question) return 'waiting_answer';
  if (session.status === 'started' || pending.backgroundRunning) return 'running';
  if (pending.queued || (session.status === 'idle' && !pending.finishedTurn)) return 'queued';
  return terminalState(session);
}

interface PendingQuestion {
  readonly title?: string;
  readonly responseMode?: 'sync' | 'async';
  readonly presentation?: { readonly title?: string };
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
  return [question.title, question.presentation?.title, step?.header, step?.question]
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
  if (session.status === 'started') return false;
  return (await facts.status(session)).state === 'running';
}

/**
 * Stops a task held running by its background work. There is no Turn to abort:
 * the `user_stop` interrupt that found nothing running still cascades into the
 * Session's background work (by the user-stop switches in config.yaml). The round
 * is recorded as stopped, so the task reads as stopped and reports once as a
 * stop, never later as a finished round that would be reviewed or closed.
 */
export async function stopHeldRound(
  options: Pick<AssignmentOptions, 'facts' | 'sessions'>,
  sessionId: string,
  reports: OffTurnReports | undefined,
): Promise<void> {
  const last = await options.facts.lastTurn(sessionId);
  await options.sessions.update(sessionId, { status: 'aborted' });
  if (!last) return;
  const key = `${sessionId}:${last.turnId}:stopped`;
  reports?.ended({ sessionId, turnId: last.turnId, key, detail: '' }, 'stopped');
}
