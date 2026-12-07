import {
  AssignmentCursorError,
  type AssignmentOptions,
  type AssignmentStatus,
  type DispatchedTask,
} from './contracts.js';
import type { SessionAssignment, SessionRecord } from '../session-system/index.js';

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
    assigned.map(({ sessionId }) => stores.sessions.get(sessionId)),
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
      const session = await options.sessions.get(sessionId);
      return session && !session.archived ? status(session, assignment) : undefined;
    }),
  );
  return {
    ...page,
    assignments: statuses.filter((item): item is AssignmentStatus => item !== undefined),
  };
}
