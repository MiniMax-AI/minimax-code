import {
  AssignmentCursorError,
  type AssignmentOptions,
  type AssignmentStatus,
  type DispatchedTask,
} from './contracts.js';
import {
  isRemoteAssignment,
  type SessionAssignment,
  type SessionRecord,
} from '../session-system/index.js';
import { requireRemoteCoordinator } from './remote/remote-assignment-helpers.js';

/**
 * Reading back the work a coordinator Session dispatched.
 *
 * Split out of `assignment.service.ts` so that file stays inside the local runtime layout
 * budget. The reads are pure: they take the task and Session stores and return what the
 * terminal lists, so nothing here owns service state.
 */

/** The coordinator Session that dispatched this one, or `undefined` when it runs no task. */
export async function assignerSessionOf(
  tasks: { get(sessionId: string): Promise<SessionAssignment | undefined> },
  sessionId: string,
): Promise<string | undefined> {
  return (await tasks.get(sessionId))?.assignerSessionId;
}

/**
 * Every task these assigner Sessions dispatched, open first and newest assigned first, so a
 * bounded list never drops an open task for a newer closed one.
 *
 * Scoped by assigner Session rather than by Agent name: every Bunny conversation shares one
 * assigner Agent, so an Agent-scoped read would hand a reader the whole machine's work
 * instead of its own.
 */
export async function listDispatchedTasks(
  stores: {
    readonly tasks: {
      list(query: {
        assignerSessionId: readonly string[];
      }): Promise<readonly { sessionId: string; assignment: SessionAssignment }[]>;
    };
    readonly sessions: { get(sessionId: string): Promise<SessionRecord | undefined> };
    readonly remote?: {
      readonly facts: {
        getSessionView(
          sessionId: string,
          assignment?: SessionAssignment,
        ): Promise<SessionRecord | undefined>;
      };
    };
  },
  assignerSessionIds: readonly string[],
  limit = 200,
): Promise<DispatchedTask[]> {
  assertTaskLimit(limit);
  const ids = [...new Set(assignerSessionIds)];
  if (ids.length === 0 || limit === 0) return [];
  const assigned = sortTasksByDispatchOrder(
    await stores.tasks.list({ assignerSessionId: ids }),
  ).slice(0, limit);
  const sessions = await Promise.all(
    assigned.map(
      async ({ sessionId, assignment }) =>
        (await stores.sessions.get(sessionId)) ??
        (await stores.remote?.facts.getSessionView(sessionId, assignment)),
    ),
  );
  return assigned.flatMap(({ sessionId, assignment }, index) => {
    const session = sessions[index];
    const completionState = toCompletionState(assignment.completion);
    return session
      ? [
          {
            sessionId,
            assignerSessionId: assignment.assignerSessionId,
            session,
            ...(completionState ? { completionState } : {}),
          },
        ]
      : [];
  });
}

/** Where a task sits in the one order every reader shares; also what a page cursor carries. */
interface TaskOrder {
  readonly closed: boolean;
  readonly at: number;
  readonly id: string;
}

/** The order key of one task. */
function taskOrder(task: {
  readonly sessionId: string;
  readonly assignment: SessionAssignment;
}): TaskOrder {
  return {
    closed: Boolean(task.assignment.completion),
    at: task.assignment.assignedAt,
    id: task.sessionId,
  };
}

/**
 * The one task order: unfinished before finished, then newest dispatch first, then session id.
 *
 * The id tiebreak is what lets a page cursor resume exactly where the previous page stopped, so
 * every reader has to agree on it. The overview list, the CLI list and the paged read all sort
 * through this; a second copy of the rule is how they silently drift apart.
 */
function compareTaskOrder(a: TaskOrder, b: TaskOrder): number {
  const closed = Number(a.closed) - Number(b.closed);
  if (closed) return closed;
  const at = b.at - a.at;
  if (at) return at;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** Sorts tasks into the shared order, leaving the caller's array alone. */
export function sortTasksByDispatchOrder<
  T extends { readonly sessionId: string; readonly assignment: SessionAssignment },
>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => compareTaskOrder(taskOrder(a), taskOrder(b)));
}

/** One limit rule for every task reader; the HTTP entry maps this to 400. */
export function assertTaskLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new AssignmentCursorError('Invalid assignment limit');
}

function toCompletionState(
  completion: SessionAssignment['completion'],
): DispatchedTask['completionState'] {
  if (!completion) return undefined;
  if (completion.reason === 'stalled') return 'failed';
  if (completion.state === 'cancelled' || completion.state === 'taken_over') return 'stopped';
  return 'completed';
}

interface Task {
  sessionId: string;
  assignment: SessionAssignment;
}
interface Cursor {
  agent: string;
  item?: string;
  closed: boolean;
  at: number;
  id: string;
}

function decodeCursor(value: string, agent: string, item: string | undefined): Cursor {
  try {
    const cursor: Cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      !cursor ||
      cursor.agent !== agent ||
      cursor.item !== item ||
      typeof cursor.closed !== 'boolean' ||
      !Number.isFinite(cursor.at) ||
      typeof cursor.id !== 'string'
    )
      throw new Error();
    return cursor;
  } catch {
    throw new AssignmentCursorError('Invalid assignment cursor');
  }
}

function countWorklineTasks(tasks: Task[], links: ReadonlyMap<string, string>) {
  const counts: Record<string, number> = Object.create(null);
  for (const task of tasks) {
    const id = links.get(task.sessionId);
    if (id) counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

/** Select metadata first; only this page needs session status and artifact reads. */
function assignmentPage(
  tasks: Task[],
  links: ReadonlyMap<string, string>,
  agent: string,
  input: { limit?: number; worklineId?: string; cursor?: string },
) {
  const limit = input.limit ?? 50;
  assertTaskLimit(limit);
  const cursor = input.cursor ? decodeCursor(input.cursor, agent, input.worklineId) : undefined;
  const worklineCounts = countWorklineTasks(tasks, links);
  const scoped = sortTasksByDispatchOrder(
    tasks.filter(
      (task) => input.worklineId === undefined || links.get(task.sessionId) === input.worklineId,
    ),
  );
  const remaining = cursor
    ? scoped.filter((task) => compareTaskOrder(taskOrder(task), cursor) > 0)
    : scoped;
  const selected = remaining.slice(0, limit);
  const hasMore = limit > 0 && remaining.length > selected.length;
  const last = selected.at(-1);
  return {
    selected,
    worklineCounts,
    totalCount: scoped.length,
    hasMore,
    ...(hasMore && last
      ? {
          nextCursor: Buffer.from(
            JSON.stringify({ agent, item: input.worklineId, ...taskOrder(last) }),
          ).toString('base64url'),
        }
      : {}),
  };
}

export async function listAssignmentPage(
  options: AssignmentOptions,
  agent: string,
  input: { limit?: number; worklineId?: string; cursor?: string },
  status: (session: SessionRecord, assignment: SessionAssignment) => Promise<AssignmentStatus>,
) {
  const { selected, ...page } = assignmentPage(
    await options.tasks.list({ archived: false, assignerAgentName: agent }),
    options.worklines.sessionSpaces(),
    agent,
    input,
  );
  const statuses = await Promise.all(
    selected.map(async ({ sessionId, assignment }) => {
      const session =
        (await options.sessions.get(sessionId)) ??
        (await options.remote?.facts.getSessionView(sessionId, assignment));
      return session && !session.archived ? status(session, assignment) : undefined;
    }),
  );
  return {
    ...page,
    assignments: statuses.filter((item): item is AssignmentStatus => item !== undefined),
  };
}

async function stopTaskRoundWithTimeout(
  stopRound: (sessionId: string, initiator: string) => Promise<void>,
  sessionId: string,
  initiator: string,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const runStop = async () => {
    try {
      await stopRound(sessionId, initiator);
    } catch {
      /* round already stopped or absent */
    }
  };
  try {
    await Promise.race([
      runStop(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function tryDropQueued(dropQueued: (sessionId: string) => Promise<void>, sessionId: string) {
  try {
    await dropQueued(sessionId);
  } catch {
    /* queue already empty or session inactive */
  }
}

type SpaceCancellation = Parameters<typeof cancelSpaceTasksBeforeSoftDelete>[0];

function belongsToSpace({ options, spaceId }: SpaceCancellation, sessionId: string) {
  const { worklines } = options;
  return (worklines.rawSessionSpace?.(sessionId) ?? worklines.sessionSpace(sessionId)) === spaceId;
}

async function closeSpaceTask(input: SpaceCancellation, sessionId: string) {
  const closed = await input.options.tasks.close(sessionId, {
    state: 'cancelled',
    by: input.closedBy,
    at: input.options.nowMs(),
    reason: 'cancelled',
  });
  if (!closed) return false;
  input.onTaskClosed(sessionId);
  return true;
}

async function cancelSpaceTask(input: SpaceCancellation, sessionId: string): Promise<boolean> {
  // 排队转首派也使用这把锁。只在锁内判定是否无需远端确认，网络调用留在锁外。
  const target = await input.serialize(async () => {
    const current = await input.options.tasks.get(sessionId);
    if (!current || current.completion || !belongsToSpace(input, sessionId)) return false;
    if (
      isRemoteAssignment(current) &&
      (current.pendingStart || current.dispatchState === 'dispatch_failed')
    ) {
      return closeSpaceTask(input, sessionId);
    }
    return current;
  });
  if (typeof target === 'boolean') return target;
  if (isRemoteAssignment(target)) {
    await requireRemoteCoordinator(input.options.remote).closeRemoteBeforeLedger(
      sessionId,
      target,
      'cancelled',
    );
  } else {
    await tryDropQueued(input.dropQueued, sessionId);
    if (!target.pendingStart) {
      await stopTaskRoundWithTimeout(
        input.stopRound,
        sessionId,
        'space_soft_delete',
        input.abortTimeoutMs,
      );
      await tryDropQueued(input.dropQueued, sessionId);
    }
  }
  return input.serialize(async () => {
    const latest = await input.options.tasks.get(sessionId);
    if (!latest || latest.completion) return false;
    if (
      latest.assignedAt !== target.assignedAt ||
      latest.executorRuntimeId !== target.executorRuntimeId
    ) {
      throw new Error('Task changed while cancelling the space. Retry archiving.');
    }
    return closeSpaceTask(input, sessionId);
  });
}

async function cancelSpaceTaskBatch(input: SpaceCancellation, cancelledIds: string[]) {
  const attempted = new Set<string>();
  for (let pass = 0; pass < 8; pass += 1) {
    const all = await input.options.tasks.list({ includeDeletedSpaces: true });
    const targets = all.filter(
      ({ sessionId, assignment }) =>
        !assignment.completion && !attempted.has(sessionId) && belongsToSpace(input, sessionId),
    );
    if (targets.length === 0) break;
    for (const { sessionId } of targets) {
      attempted.add(sessionId);
      if (await cancelSpaceTask(input, sessionId)) cancelledIds.push(sessionId);
    }
  }
}

export async function cancelSpaceTasksBeforeSoftDelete(input: {
  readonly options: AssignmentOptions;
  readonly spaceId: string;
  readonly closedBy: 'assigner' | 'user';
  readonly abortTimeoutMs: number;
  readonly dropQueued: (sessionId: string) => Promise<void>;
  readonly stopRound: (sessionId: string, initiator: string) => Promise<void>;
  readonly serialize: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly onTaskClosed: (sessionId: string) => void;
  readonly startPendingQueue: () => Promise<void>;
}): Promise<readonly string[]> {
  const cancelledIds: string[] = [];
  try {
    await cancelSpaceTaskBatch(input, cancelledIds);
    return cancelledIds;
  } finally {
    // 后一台开发机离线时，前面已取消的任务仍需释放槽位。
    if (cancelledIds.length > 0) await input.serialize(() => input.startPendingQueue());
  }
}
