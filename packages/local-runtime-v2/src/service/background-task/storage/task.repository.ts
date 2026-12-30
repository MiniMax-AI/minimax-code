import {
  and,
  asc,
  eq,
  gt,
  inArray,
  gte,
  lt,
  lte,
  isNull,
  isNotNull,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { AppDb } from '../../../infra/db/client.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import { backgroundTasks as table } from '../../../infra/db/schema/background-tasks.js';
import {
  TaskAlreadyExistsError,
  TaskNotFoundError,
  InvalidTaskStatusTransitionError,
  canTransitionTaskStatus,
  readPluginSpawnOrigin,
  isTerminalTaskStatus,
  TERMINAL_TASK_STATUSES,
  type BackgroundTask,
  type BackgroundTaskPatch,
  type BackgroundTaskStatus,
  type TaskQuery,
  type TaskStore,
} from '@mavis/background-task/local';
import { matchesQuery, getOrderValue } from './task-query.js';
import {
  DELIVERY_DEFERRED_MARK,
  DELIVERY_REQUESTED_MARK,
  isDeliveryDeferred,
} from '../state/delivery-deferral.js';

function isStoppingDeliverySuppression(
  current: BackgroundTask,
  patch: BackgroundTaskPatch,
): boolean {
  return (
    patch.status === 'stopping' ||
    (current.status === 'stopping' && (patch.status === 'canceled' || patch.status === 'lost'))
  );
}

function mergePatchedTaskMetadata(
  current: BackgroundTask,
  patch: BackgroundTaskPatch,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = { ...current.metadata, ...patch.metadata };
  const stopping = isStoppingDeliverySuppression(current, patch);
  if (stopping && metadata[DELIVERY_DEFERRED_MARK] === undefined) {
    metadata[DELIVERY_DEFERRED_MARK] = true;
  }
  if (
    stopping ||
    current.status === 'stopping' ||
    current.status === 'canceled' ||
    patch.status === 'canceled' ||
    metadata[DELIVERY_DEFERRED_MARK] === true
  ) {
    delete metadata[DELIVERY_REQUESTED_MARK];
  }
  return metadata;
}

/** State transitions and visibility are committed against the same row. */
export class BackgroundTaskRepository implements TaskStore {
  constructor(
    private readonly db: AppDb,
    private readonly nowMs: () => number = Date.now,
  ) {}
  async create(task: BackgroundTask): Promise<BackgroundTask> {
    return this.db.transaction(
      (tx) => {
        if (tx.select().from(table).where(eq(table.taskId, task.taskId)).get())
          throw new TaskAlreadyExistsError(task.taskId);
        const created = { ...task, isDeleted: false };
        tx.insert(table).values(values(created)).run();
        return created;
      },
      { behavior: 'immediate' },
    );
  }
  async get(taskId: string): Promise<BackgroundTask | undefined> {
    return this.getRow(taskId);
  }
  private getRow(taskId: string): BackgroundTask | undefined {
    const row = this.db.select().from(table).where(eq(table.taskId, taskId)).get();
    return row ? decode(row) : undefined;
  }
  private matching(query: TaskQuery): BackgroundTask[] {
    return this.db
      .select()
      .from(table)
      .where(
        and(
          query.ownerSessionId ? eq(table.ownerSessionId, query.ownerSessionId) : undefined,
          query.taskIds ? inArray(table.taskId, query.taskIds) : undefined,
          query.statuses ? inArray(table.status, query.statuses) : undefined,
          query.kinds ? inArray(table.kind, query.kinds) : undefined,
          query.createdAfter !== undefined ? gte(table.createdAtMs, query.createdAfter) : undefined,
          query.createdBefore !== undefined
            ? lte(table.createdAtMs, query.createdBefore)
            : undefined,
          query.updatedAfter !== undefined ? gte(table.updatedAtMs, query.updatedAfter) : undefined,
          query.updatedBefore !== undefined
            ? lte(table.updatedAtMs, query.updatedBefore)
            : undefined,
          query.undeliveredOnly ? isNull(table.deliveredAtMs) : undefined,
        ),
      )
      .all()
      .map(decode)
      .filter((task) => matchesQuery(task, query));
  }
  async list(query: TaskQuery) {
    const orderBy = query.orderBy ?? 'created_at';
    const tasks = this.matching(query).sort(
      (a, b) =>
        (getOrderValue(a, orderBy) - getOrderValue(b, orderBy)) * (query.order === 'asc' ? 1 : -1),
    );
    const offset = Math.max(0, Number.parseInt(query.cursor ?? '0', 10) || 0);
    const limit = query.limit && query.limit > 0 ? Math.min(Math.floor(query.limit), 500) : 100;
    const items = tasks.slice(offset, offset + limit);
    return {
      items,
      ...(offset + items.length < tasks.length
        ? { nextCursor: String(offset + items.length) }
        : {}),
    };
  }
  listRequestedDeliveries(afterTaskId: string, limit: number) {
    const rows = this.db
      .select()
      .from(table)
      .where(
        and(
          gt(table.taskId, afterTaskId),
          inArray(table.status, ['succeeded', 'failed', 'lost']),
          isNull(table.deliveredAtMs),
          eq(table.isDeleted, false),
          sql`json_extract(${table.recordJson}, ${`$.metadata.${DELIVERY_REQUESTED_MARK}`}) = 1`,
        ),
      )
      .orderBy(asc(table.taskId))
      .limit(limit)
      .all();
    return {
      tasks: rows
        .map(decode)
        .filter((task) => !isDeliveryDeferred(task) && !readPluginSpawnOrigin(task)),
      nextTaskId: rows.length === limit ? rows.at(-1)?.taskId : undefined,
    };
  }

  async listForApp(ownerSessionId: string): Promise<BackgroundTask[]> {
    return this.db
      .select()
      .from(table)
      .where(
        and(
          eq(table.ownerSessionId, ownerSessionId),
          eq(table.kind, 'bash'),
          eq(table.isDeleted, false),
        ),
      )
      .all()
      .map(decode)
      .filter((task) => task.metadata?.executionMode !== 'managed_foreground')
      .sort((a, b) => b.createdAt - a.createdAt || a.taskId.localeCompare(b.taskId));
  }
  async snapshotPending() {
    return this.matching({ statuses: ['queued', 'running', 'stopping'] });
  }
  async reminderSnapshot(ownerSessionId: string, limit = 5) {
    const terminal = this.matching({
      ownerSessionId,
      statuses: ['succeeded', 'failed', 'canceled', 'lost'],
    });
    const unread = terminal
      .filter((task) => task.deliveredAt === undefined)
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0) || a.taskId.localeCompare(b.taskId));
    return {
      tasks: unread.slice(0, Math.max(0, Math.floor(limit))),
      undeliveredTotal: unread.length,
      terminalTotal: terminal.length,
    };
  }
  async patch(taskId: string, patch: BackgroundTaskPatch): Promise<BackgroundTask> {
    return this.db.transaction(
      () => {
        const current = this.getRow(taskId);
        if (!current) throw new TaskNotFoundError(taskId);
        if (patch.status && !canTransitionTaskStatus(current.status, patch.status))
          throw new InvalidTaskStatusTransitionError(taskId, current.status, patch.status);
        const metadata = mergePatchedTaskMetadata(current, patch);
        const updated = {
          ...current,
          ...patch,
          isDeleted: current.isDeleted,
          metadata,
          updatedAt: patch.updatedAt ?? this.nowMs(),
        };
        this.db.update(table).set(values(updated)).where(eq(table.taskId, taskId)).run();
        return updated;
      },
      { behavior: 'immediate' },
    );
  }
  async softDelete(taskId: string): Promise<BackgroundTask> {
    return this.db.transaction(
      () => {
        const current = this.getRow(taskId);
        if (!current) throw new TaskNotFoundError(taskId);
        if (!isTerminalTaskStatus(current.status))
          throw new Error('A running background task cannot be deleted');
        if (current.isDeleted) return current;
        const updatedAt = this.nowMs();
        this.db
          .update(table)
          .set({ isDeleted: true, updatedAtMs: updatedAt })
          .where(eq(table.taskId, taskId))
          .run();
        return { ...current, isDeleted: true, updatedAt };
      },
      { behavior: 'immediate' },
    );
  }
  /**
   * Ids of terminal tasks, soft-deleted ones included, in id order after `afterTaskId`. With
   * `expiredBeforeMs`, only disposable Bash tasks delivered before it, hidden Bash tasks that ended
   * before it, or terminal tasks whose owner was deleted. An undelivered result stays for the
   * next Turn's background reminder until its Session is deleted.
   */
  async listSettledTaskIds(query: {
    readonly protectedSessionIds?: ReadonlySet<string>;
    readonly ownerSessionId?: string;
    readonly expiredBeforeMs?: number;
    readonly afterTaskId?: string;
    readonly limit: number;
  }): Promise<string[]> {
    return this.db
      .select({ taskId: table.taskId })
      .from(table)
      .where(
        and(
          inArray(table.status, [...TERMINAL_TASK_STATUSES]),
          query.protectedSessionIds?.size
            ? notInArray(table.ownerSessionId, [...query.protectedSessionIds])
            : undefined,
          query.ownerSessionId === undefined
            ? undefined
            : eq(table.ownerSessionId, query.ownerSessionId),
          query.expiredBeforeMs === undefined
            ? undefined
            : expiredBefore(this.db, query.expiredBeforeMs),
          query.afterTaskId === undefined ? undefined : gt(table.taskId, query.afterTaskId),
        ),
      )
      .orderBy(asc(table.taskId))
      .limit(query.limit)
      .all()
      .map((row) => row.taskId);
  }
  /** The subset of `taskIds` that still has a row, whatever its status. */
  async existingTaskIds(taskIds: readonly string[]): Promise<Set<string>> {
    if (taskIds.length === 0) return new Set();
    const rows = this.db
      .select({ taskId: table.taskId })
      .from(table)
      .where(inArray(table.taskId, [...taskIds]))
      .all();
    return new Set(rows.map((row) => row.taskId));
  }
  /** Deletes the given rows that are terminal and returns how many it deleted. */
  async deleteSettled(taskIds: readonly string[]): Promise<number> {
    if (taskIds.length === 0) return 0;
    return this.db
      .delete(table)
      .where(
        and(
          inArray(table.taskId, [...taskIds]),
          inArray(table.status, [...TERMINAL_TASK_STATUSES]),
        ),
      )
      .run().changes;
  }
  async updateStatus(taskId: string, status: BackgroundTaskStatus, reason?: string) {
    return this.patch(taskId, {
      status,
      ...(reason && ['failed', 'canceled', 'lost'].includes(status)
        ? { lastError: { message: reason, code: status.toUpperCase() } }
        : {}),
    });
  }
}
function expiredBefore(db: AppDb, cutoffMs: number) {
  return or(
    // Only Bash tasks are disposable while their Session still exists. Subagent and other
    // task rows remain the handles for continuation, history badges and Goal accounting.
    and(
      eq(table.kind, 'bash'),
      or(
        lt(table.deliveredAtMs, cutoffMs),
        and(isNotNull(table.deliveredAtMs), eq(table.isDeleted, true), endedBefore(cutoffMs)),
      ),
    ),
    and(
      notExists(
        // A deleted owner cannot receive an undelivered terminal result.
        // This is a correlated existence check; the task's end time still controls retention.
        db
          .select({ sessionId: sessions.sessionId })
          .from(sessions)
          .where(eq(sessions.sessionId, table.ownerSessionId)),
      ),
      endedBefore(cutoffMs),
    ),
  );
}
/**
 * Terminal writers record `ended_at_ms`, but older rows and status-only patches lack it. Those fall
 * back to their last update: the terminal write and every write after it stamp the time they ran,
 * so it is never earlier than the real end and can only delay deletion. `created_at_ms` could
 * precede the end.
 */
function endedBefore(cutoffMs: number) {
  return or(
    lt(table.endedAtMs, cutoffMs),
    and(isNull(table.endedAtMs), lt(table.updatedAtMs, cutoffMs)),
  );
}
function values(task: BackgroundTask) {
  return {
    taskId: task.taskId,
    ownerSessionId: task.ownerSessionId,
    kind: task.kind,
    status: task.status,
    createdAtMs: task.createdAt,
    updatedAtMs: task.updatedAt,
    endedAtMs: task.endedAt ?? null,
    deliveredAtMs: task.deliveredAt ?? null,
    recordJson: JSON.stringify(task),
    isDeleted: task.isDeleted ?? false,
  };
}
function decode(row: typeof table.$inferSelect): BackgroundTask {
  return {
    ...(JSON.parse(row.recordJson) as BackgroundTask),
    isDeleted: row.isDeleted,
    updatedAt: row.updatedAtMs,
  };
}
