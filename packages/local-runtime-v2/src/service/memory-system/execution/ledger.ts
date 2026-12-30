import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, lt, ne, notExists, or } from 'drizzle-orm';
import type { AppDb } from '../../../infra/db/client.js';
import {
  memoryExecutionCalls as calls,
  memoryExecutionTasks as tasks,
} from '../../../infra/db/schema/memory-executions.js';
import type { MemoryModelCallObserver } from '../model-call/observed-call.js';
import type { MemoryExecutionTaskInput } from './contracts.js';
import { createMemoryExecutionQuery } from './query.js';

const DEFAULT_MEMORY_LEDGER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MEMORY_LEDGER_MAX_TASKS = 5_000;
const PRUNE_BATCH_SIZE = 500;
const AUTO_PRUNE_WRITE_INTERVAL = 256;

interface TaskContext {
  readonly taskId: string;
  ordinal: number;
  writeFailed: boolean;
}
interface ExecutionContext {
  readonly task: TaskContext;
  readonly sourceRef: string;
}
/** 元数据写失败必须显式传出，领域层的模型错误分类不能掩盖账本故障。 */
class MemoryExecutionWriteError extends Error {
  constructor() {
    super('memory-execution-write-failed');
  }
}

function deleteSupersededUnchangedTasks(
  tx: AppDb,
  currentTaskId: string,
  input: MemoryExecutionTaskInput,
  reason: string | null,
): void {
  const inputPreviewId = (input as { readonly previewId?: string | null }).previewId ?? null;
  const candidates = tx
    .select({
      taskId: tasks.taskId,
      sourceRevision: tasks.sourceRevision,
      previewId: tasks.previewId,
      reason: tasks.reason,
    })
    .from(tasks)
    .where(
      and(
        ne(tasks.taskId, currentTaskId),
        eq(tasks.stage, input.stage),
        eq(tasks.operation, input.operation),
        eq(tasks.sourceRef, input.sourceRef),
        eq(tasks.status, 'unchanged'),
        isNotNull(tasks.finishedAtMs),
        notExists(tx.select().from(calls).where(eq(calls.taskId, tasks.taskId))),
      ),
    )
    .all();

  const expectedRevision = input.sourceRevision ?? null;
  const duplicateIds = candidates
    .filter((row) => matchesUnchangedTuple(row, expectedRevision, inputPreviewId, reason))
    .map((row) => row.taskId);
  for (let offset = 0; offset < duplicateIds.length; offset += PRUNE_BATCH_SIZE) {
    const chunk = duplicateIds.slice(offset, offset + PRUNE_BATCH_SIZE);
    tx.delete(tasks).where(inArray(tasks.taskId, chunk)).run();
  }
}

function matchesUnchangedTuple(
  row: {
    readonly sourceRevision: string | null;
    readonly previewId: string | null;
    readonly reason: string | null;
  },
  expectedRevision: string | null,
  expectedPreviewId: string | null,
  expectedReason: string | null,
): boolean {
  return (
    (row.sourceRevision ?? null) === expectedRevision &&
    (row.previewId ?? null) === expectedPreviewId &&
    (row.reason ?? null) === expectedReason
  );
}

export class MemoryExecutionLedger {
  private readonly context = new AsyncLocalStorage<ExecutionContext>();
  private writesSincePrune = 0;
  readonly query;
  constructor(
    private readonly db: AppDb,
    private readonly nowMs: () => number = Date.now,
  ) {
    this.query = createMemoryExecutionQuery(db);
  }
  private write<T>(action: () => T): T {
    const task = this.context.getStore()?.task;
    if (task?.writeFailed) throw new MemoryExecutionWriteError();
    try {
      return action();
    } catch {
      if (task) task.writeFailed = true;
      throw new MemoryExecutionWriteError();
    }
  }
  private maybePeriodicPrune(): void {
    this.writesSincePrune += 1;
    if (this.writesSincePrune < AUTO_PRUNE_WRITE_INTERVAL) return;
    this.writesSincePrune = 0;
    try {
      this.pruneExpiredTasks();
    } catch {
      // Best-effort periodic cleanup never masks committed task results.
    }
  }
  private settleTaskCompletion(
    taskId: string,
    task: TaskContext,
    input: MemoryExecutionTaskInput,
    result: { readonly status: string; readonly reason?: string },
  ): void {
    const finishedAtMs = this.nowMs();
    const reason = result.reason ?? null;
    this.write(() =>
      this.db.transaction((tx) => {
        tx.update(tasks)
          .set({ status: result.status, reason, finishedAtMs })
          .where(eq(tasks.taskId, taskId))
          .run();
        if (task.ordinal === 0 && result.status === 'unchanged') {
          deleteSupersededUnchangedTasks(tx, taskId, input, reason);
        }
      }),
    );
  }
  async run<T extends { readonly status: string; readonly reason?: string }>(
    input: MemoryExecutionTaskInput,
    action: () => Promise<T>,
  ): Promise<T> {
    const taskId = randomUUID();
    this.write(() =>
      this.db
        .insert(tasks)
        .values({ ...input, taskId, startedAtMs: this.nowMs(), status: 'started' })
        .run(),
    );
    const task: TaskContext = { taskId, ordinal: 0, writeFailed: false };
    return this.context.run({ task, sourceRef: input.sourceRef }, async () => {
      let result: T;
      try {
        result = await action();
      } catch (error) {
        this.write(() =>
          this.db
            .update(tasks)
            .set({ status: 'failed', reason: 'execution-threw', finishedAtMs: this.nowMs() })
            .where(eq(tasks.taskId, taskId))
            .run(),
        );
        throw error;
      }
      this.settleTaskCompletion(taskId, task, input, result);
      this.maybePeriodicPrune();
      return result;
    });
  }
  withSource<T>(sourceRef: string, action: () => Promise<T>): Promise<T> {
    const context = this.context.getStore();
    if (!context) throw new Error('memory-execution-context-missing');
    return this.context.run({ ...context, sourceRef }, action);
  }
  readonly modelCalls: MemoryModelCallObserver = {
    started: (input) => {
      const context = this.context.getStore();
      if (!context) throw new Error('memory-execution-context-missing');
      const callId = randomUUID();
      this.write(() =>
        this.db
          .insert(calls)
          .values({
            callId,
            taskId: context.task.taskId,
            ordinal: ++context.task.ordinal,
            sourceRef: context.sourceRef,
            ...input,
          })
          .run(),
      );
      return callId;
    },
    finished: (callId, result) => {
      this.write(() =>
        this.db
          .update(calls)
          .set({
            finishedAtMs: result.finishedAtMs,
            stopReason: result.stopReason,
            inputTokens: result.usage?.input ?? null,
            outputTokens: result.usage?.output ?? null,
            cacheReadTokens: result.usage?.cacheRead ?? null,
            cacheWriteTokens: result.usage?.cacheWrite ?? null,
            totalTokens: result.usage?.totalTokens ?? null,
          })
          .where(eq(calls.callId, callId))
          .run(),
      );
    },
  };

  pruneExpiredTasks(options?: {
    readonly retentionMs?: number;
    readonly maxTasks?: number;
  }): number {
    return pruneMemoryExecutionLedger(this.db, {
      nowMs: this.nowMs,
      ...options,
    });
  }
}

function deleteTaskBatchWithCalls(db: AppDb, ids: readonly string[]): void {
  db.transaction((tx) => {
    tx.delete(calls)
      .where(inArray(calls.taskId, [...ids]))
      .run();
    tx.delete(tasks)
      .where(inArray(tasks.taskId, [...ids]))
      .run();
  });
}

function pruneExpiredTasksBeforeCutoff(db: AppDb, cutoffMs: number): number {
  let deleted = 0;
  for (;;) {
    const expired = db
      .select({ taskId: tasks.taskId })
      .from(tasks)
      .where(and(isNotNull(tasks.finishedAtMs), lt(tasks.startedAtMs, cutoffMs)))
      .orderBy(tasks.startedAtMs)
      .limit(PRUNE_BATCH_SIZE)
      .all();
    if (expired.length === 0) break;
    deleteTaskBatchWithCalls(
      db,
      expired.map((row) => row.taskId),
    );
    deleted += expired.length;
    if (expired.length < PRUNE_BATCH_SIZE) break;
  }
  return deleted;
}

function pruneTasksBeyondSlidingWindow(db: AppDb, maxTasks: number): number {
  const boundary = db
    .select({ startedAtMs: tasks.startedAtMs, taskId: tasks.taskId })
    .from(tasks)
    .orderBy(desc(tasks.startedAtMs), desc(tasks.taskId))
    .offset(maxTasks)
    .limit(1)
    .get();
  if (!boundary) return 0;

  let deleted = 0;
  for (;;) {
    const excess = db
      .select({ taskId: tasks.taskId })
      .from(tasks)
      .where(
        and(
          isNotNull(tasks.finishedAtMs),
          or(
            lt(tasks.startedAtMs, boundary.startedAtMs),
            and(
              eq(tasks.startedAtMs, boundary.startedAtMs),
              inArray(tasks.taskId, [boundary.taskId]),
            ),
            and(eq(tasks.startedAtMs, boundary.startedAtMs), lt(tasks.taskId, boundary.taskId)),
          ),
        ),
      )
      .limit(PRUNE_BATCH_SIZE)
      .all();
    if (excess.length === 0) break;
    deleteTaskBatchWithCalls(
      db,
      excess.map((row) => row.taskId),
    );
    deleted += excess.length;
    if (excess.length < PRUNE_BATCH_SIZE) break;
  }
  return deleted;
}

function pruneMemoryExecutionLedger(
  db: AppDb,
  options: {
    readonly nowMs?: () => number;
    readonly retentionMs?: number;
    readonly maxTasks?: number;
  } = {},
): number {
  if (typeof (db as { select?: unknown })?.select !== 'function') return 0;
  const now = (options.nowMs ?? Date.now)();
  const retentionMs = options.retentionMs ?? DEFAULT_MEMORY_LEDGER_RETENTION_MS;
  const maxTasks = Math.max(1, Math.floor(options.maxTasks ?? DEFAULT_MEMORY_LEDGER_MAX_TASKS));
  return (
    pruneExpiredTasksBeforeCutoff(db, now - retentionMs) +
    pruneTasksBeyondSlidingWindow(db, maxTasks)
  );
}
