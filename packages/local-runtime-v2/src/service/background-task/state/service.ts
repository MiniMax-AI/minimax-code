import type { LocalBackgroundTaskServiceOptions } from '../contracts.js';
import { waitForChildBashTaskChange } from '../execution/child-bash-lifecycle.js';
import { performTaskStop } from './task-stop.js';
import { DELIVERY_DEFERRED_MARK } from './delivery-deferral.js';
import {
  BackgroundTaskError,
  InvalidTaskStatusTransitionError,
  TaskNotFoundError,
  isTerminalTaskStatus,
  type BackgroundTask,
  type BackgroundTaskCheckpointSnapshot,
  type BackgroundTaskReminderSnapshot,
  type BackgroundTaskPatch,
  type BackgroundTaskStatus,
  type TaskListResult,
  type TaskOutputChunk,
  type TaskOutputRef,
  type TaskOutputStore,
  type TaskQuery,
  type TaskStore,
} from '@mavis/background-task/local';
import { StartupTaskRecovery, type BackgroundTaskRuntimeOwner } from './startup-recovery.js';
import { captureBackgroundTaskCheckpointSnapshot } from './checkpoint-snapshot.js';
import type {
  LocalRuntimeToolContext,
  LocalTaskBatchWaitItem,
  LocalTaskBatchWaitResult,
  LocalTaskControlAdapter,
  LocalTaskOutputReadOptions,
  LocalTaskOutputReadResult,
  BackgroundTaskSession,
} from '@mavis/agent-tools/desktop';
import { logger } from '@mavis/shared/local-runtime-logging/logger';
import { isBackgroundTaskChildSession } from '@mavis/agent-tools/desktop';
import { KeyedOperationQueue } from './keyed-operation-queue.js';
import { TaskWaiterRegistry, taskWaitAbortError } from './task-waiter-registry.js';

export class LocalBackgroundTaskService implements LocalTaskControlAdapter {
  private runtimeOwner?: BackgroundTaskRuntimeOwner;
  private readonly startupRecovery: StartupTaskRecovery;

  bindRuntimeOwner(owner: BackgroundTaskRuntimeOwner): void {
    this.runtimeOwner = owner;
  }

  private readonly onChanged?: (task: BackgroundTask) => void;
  private readonly store: TaskStore;
  private readonly outputStore: TaskOutputStore;
  private readonly nowMs: () => number;
  private readonly stopRuntime?: (task: BackgroundTask, reason?: string) => Promise<void>;
  private readonly suppressDelivery?: (taskId: string, ownerSessionId: string) => void;
  private readonly onTerminal?: LocalBackgroundTaskServiceOptions['onTerminal'];
  private readonly onCreated?: LocalBackgroundTaskServiceOptions['onCreated'];
  private readonly taskWaiters = new TaskWaiterRegistry();
  private readonly stopRequests = new Map<string, Promise<BackgroundTask | undefined>>();
  // ponytail: runtime-local cursors replay from byte 0 after restart; persist only if replay costs justify it.
  private readonly taskOutputCursors = new Map<string, number>();
  private readonly taskOutputReads = new KeyedOperationQueue();

  constructor(options: LocalBackgroundTaskServiceOptions) {
    this.onChanged = options.onChanged;
    this.store = options.store;
    this.outputStore = options.outputStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.stopRuntime = options.stopRuntime;
    this.suppressDelivery = options.suppressDelivery;
    this.onTerminal = options.onTerminal;
    this.onCreated = options.onCreated;
    this.startupRecovery = new StartupTaskRecovery({
      nowMs: this.nowMs,
      patchLost: (task, patch) => this.patchStatusIfNotTerminal(task, 'lost', patch),
      onStatusChanged: (task) => this.notifyTaskStatusChanged(task),
    });
  }

  async create(task: BackgroundTask): Promise<BackgroundTask> {
    const created = await this.store.create(
      this.runtimeOwner
        ? {
            ...task,
            metadata: { ...task.metadata, runtimeOwnerId: this.runtimeOwner.ownerId },
          }
        : task,
    );
    this.notifyTaskChange(created);
    this.publishChange(created);
    if (this.onCreated) {
      try {
        await this.onCreated(created);
      } catch (error) {
        logger.warn(
          {
            taskId: created.taskId,
            kind: created.kind,
            error: error instanceof Error ? error.message : String(error),
          },
          'Background task creation hook failed',
        );
      }
    }
    return created;
  }

  async get(
    ctxOrTaskId: LocalRuntimeToolContext | string,
    maybeTaskId?: string,
  ): Promise<BackgroundTask | undefined> {
    const ctx = typeof ctxOrTaskId === 'string' ? undefined : ctxOrTaskId;
    const taskId = typeof ctxOrTaskId === 'string' ? ctxOrTaskId : maybeTaskId;
    if (!taskId) return undefined;
    const task = await this.store.get(taskId);
    return isVisibleToContext(task, ctx) ? task : undefined;
  }

  async list(
    ctxOrQuery: LocalRuntimeToolContext | TaskQuery,
    maybeQuery?: TaskQuery,
  ): Promise<TaskListResult> {
    const ctx = isToolContext(ctxOrQuery) ? ctxOrQuery : undefined;
    const query = isToolContext(ctxOrQuery) ? (maybeQuery ?? {}) : ctxOrQuery;
    return this.store.list({
      ...query,
      ...(ctx ? { ownerSessionId: ctx.sessionId } : {}),
    });
  }

  async listForApp(sessionId: string): Promise<BackgroundTask[]> {
    return this.store.listForApp(sessionId);
  }

  async softDelete(taskId: string): Promise<BackgroundTask> {
    const task = await this.store.softDelete(taskId);
    this.publishChange(task);
    return task;
  }

  private publishChange(task: BackgroundTask): void {
    try {
      this.onChanged?.(task);
    } catch (error) {
      logger.warn({ error, taskId: task.taskId }, 'Background task event publication failed');
    }
  }

  async reminderSnapshot(
    session:
      | string
      | Pick<
          BackgroundTaskSession,
          'sessionId' | 'sessionType' | 'parentSessionId' | 'visibility' | 'sessionKind'
        >,
  ): Promise<BackgroundTaskReminderSnapshot> {
    return typeof session !== 'string' && isBackgroundTaskChildSession(session)
      ? { tasks: [], undeliveredTotal: 0, terminalTotal: 0 }
      : this.store.reminderSnapshot(typeof session === 'string' ? session : session.sessionId, 5);
  }

  async waitForTaskChange(
    ownerSessionId: string,
    taskIds: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    return waitForChildBashTaskChange(
      this.taskWaiters,
      { ownerSessionId, taskIds, signal },
      (taskId) => this.get(taskId),
    );
  }

  async captureCheckpointSnapshot(
    ownerSessionId: string,
  ): Promise<BackgroundTaskCheckpointSnapshot | undefined> {
    return captureBackgroundTaskCheckpointSnapshot({
      ownerSessionId,
      capturedAtMs: this.nowMs(),
      store: this.store,
      outputStore: this.outputStore,
    });
  }

  async markDelivered(ownerSessionId: string, taskIds: string[]): Promise<BackgroundTask[]> {
    const deliveredAt = this.nowMs();
    const delivered: BackgroundTask[] = [];
    for (const taskId of taskIds) {
      const task = await this.store.get(taskId);
      if (!isVisibleToOwnerSession(task, ownerSessionId) || !isTerminalTaskStatus(task.status)) {
        continue;
      }
      if (task.deliveredAt !== undefined) {
        delivered.push(task);
        continue;
      }
      const updated = await this.store.patch(taskId, { deliveredAt, updatedAt: deliveredAt });
      this.publishChange(updated);
      delivered.push(updated);
    }
    return delivered;
  }

  async reconcileStartupLostTasks(
    options: {
      reason?: string;
      createdBeforeMs?: number;
      recoveredTurnIds?: readonly string[];
    } = {},
  ): Promise<BackgroundTask[]> {
    const pending = await this.startupRecovery.collect(this.store, options, this.runtimeOwner);
    return this.startupRecovery.settle(pending, options);
  }

  hasPendingStartupRecovery(): boolean {
    return this.startupRecovery.hasPending();
  }

  async pollStartupLostTasks(): Promise<boolean> {
    if (!this.runtimeOwner || !this.startupRecovery.hasPending()) return false;
    const pending = await this.startupRecovery.poll(this.store, this.runtimeOwner);
    await this.startupRecovery.settle(pending);
    return this.startupRecovery.hasPending();
  }

  async readOutput(
    ctxOrTaskId: LocalRuntimeToolContext | string,
    taskIdOrOptions?: string | LocalTaskOutputReadOptions,
    maybeOptions?: LocalTaskOutputReadOptions,
  ): Promise<LocalTaskOutputReadResult> {
    const ctx = typeof ctxOrTaskId === 'string' ? undefined : ctxOrTaskId;
    const taskId = typeof ctxOrTaskId === 'string' ? ctxOrTaskId : String(taskIdOrOptions ?? '');
    const options = typeof ctxOrTaskId === 'string' ? taskIdOrOptions : maybeOptions;
    const readOptions = optionsAsReadOptions(options);
    if (ctx && readOptions?.offset === undefined) {
      const cursorKey = JSON.stringify([ctx.sessionId, taskId]);
      return this.taskOutputReads.run(cursorKey, async () => {
        if (readOptions?.signal?.aborted) throw taskWaitAbortError(readOptions.signal);
        const offset = this.taskOutputCursors.get(cursorKey);
        const read = await this.readOutputAtOffset(ctx, taskId, {
          ...(readOptions ?? {}),
          ...(offset === undefined ? {} : { offset }),
        });
        if (readOptions?.signal?.aborted) throw taskWaitAbortError(readOptions.signal);
        if (read.nextOffset !== undefined) this.taskOutputCursors.set(cursorKey, read.nextOffset);
        return read;
      });
    }
    return this.readOutputAtOffset(ctx, taskId, readOptions);
  }

  private async readOutputAtOffset(
    ctx: LocalRuntimeToolContext | undefined,
    taskId: string,
    readOptions: LocalTaskOutputReadOptions = {},
  ): Promise<LocalTaskOutputReadResult> {
    const options = readOptions;
    throwIfOutputReadAborted(options.signal);
    const waitMs = clampTaskOutputWaitMs(options.waitMs);
    const deadline = Date.now() + waitMs;

    for (;;) {
      // Register before reading the durable snapshot so output arriving between
      // the read and the await cannot become a missed wake-up.
      const waiter = waitMs > 0 ? this.taskWaiters.create(taskId, options.signal) : undefined;
      try {
        const snapshot = await this.readOutputSnapshot(ctx, taskId, readOptions);
        if (!snapshot.task) return snapshot;
        const { task, ...read } = snapshot;
        const hasNewOutput = hasOutputAfterOffset(read, options.offset);
        if (waitMs === 0 || hasNewOutput || isTerminalTaskStatus(task.status)) {
          return {
            ...read,
            status: task.status,
            task,
            ...(waitMs > 0 ? { timedOut: false } : {}),
          };
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return { ...read, status: task.status, task, timedOut: true };
        }
        const outcome = await waiter!.wait(remainingMs);
        if (outcome === 'timeout') {
          return { ...(await this.readOutputSnapshot(ctx, taskId, readOptions)), timedOut: true };
        }
      } finally {
        waiter?.cancel();
      }
    }
  }

  private async readOutputSnapshot(
    ctx: LocalRuntimeToolContext | undefined,
    taskId: string,
    options: LocalTaskOutputReadOptions | undefined,
  ): Promise<LocalTaskOutputReadResult> {
    const visibleTask = await this.get(ctx ?? taskId, ctx ? taskId : undefined);
    if (!visibleTask) return { content: '', nextOffset: options?.offset ?? 0 };
    let output = await this.outputStore.read(taskId, options);
    const task = (await this.get(ctx ?? taskId, ctx ? taskId : undefined)) ?? visibleTask;
    // The task may write its last bytes and turn terminal between the two reads above. A terminal
    // status counts as the complete output (task_output delivery), so read again to include the tail.
    if (!isTerminalTaskStatus(visibleTask.status) && isTerminalTaskStatus(task.status)) {
      output = await this.outputStore.read(taskId, options);
    }
    return { ...output, status: task.status, task };
  }

  async waitTasks(
    ctx: LocalRuntimeToolContext,
    taskIds: readonly string[],
    options: { readonly waitMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<LocalTaskBatchWaitResult> {
    throwIfOutputReadAborted(options.signal);
    const waitMs = clampTaskOutputWaitMs(options.waitMs);
    const deadline = Date.now() + waitMs;

    for (;;) {
      const waiter =
        waitMs > 0
          ? this.taskWaiters.create(`session:${ctx.sessionId}`, options.signal)
          : undefined;
      try {
        const snapshots = await Promise.all(taskIds.map((taskId) => this.get(ctx, taskId)));
        const allTerminal = snapshots.every((task) => !task || isTerminalTaskStatus(task.status));
        if (allTerminal || waitMs === 0) {
          const tasks = await this.buildBatchWaitItems(taskIds, snapshots);
          return { tasks, allTerminal, timedOut: !allTerminal && waitMs > 0 };
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0 || !waiter) {
          const tasks = await this.buildBatchWaitItems(taskIds, snapshots);
          return { tasks, allTerminal: false, timedOut: true };
        }
        const outcome = await waiter.wait(remainingMs);
        if (outcome === 'timeout') {
          const finalSnapshots = await Promise.all(taskIds.map((taskId) => this.get(ctx, taskId)));
          const finalAllTerminal = finalSnapshots.every(
            (task) => !task || isTerminalTaskStatus(task.status),
          );
          const tasks = await this.buildBatchWaitItems(taskIds, finalSnapshots);
          return { tasks, allTerminal: finalAllTerminal, timedOut: !finalAllTerminal };
        }
      } finally {
        waiter?.cancel();
      }
    }
  }

  private async buildBatchWaitItems(
    taskIds: readonly string[],
    snapshots: readonly (BackgroundTask | undefined)[],
  ): Promise<LocalTaskBatchWaitItem[]> {
    return Promise.all(
      taskIds.map(async (taskId, index): Promise<LocalTaskBatchWaitItem> => {
        const task = snapshots[index];
        if (!task) return { task_id: taskId, status: 'not_found', output_bytes: 0 };
        const tail = await this.outputStore.tail(taskId, 0);
        const storeBytes = tail.nextOffset ?? Buffer.byteLength(tail.content, 'utf8');
        const outputBytes = Math.max(storeBytes, task.outputRef?.offset ?? 0);
        return {
          task_id: task.taskId,
          kind: task.kind,
          status: task.status,
          ...(task.description ? { description: task.description } : {}),
          output_bytes: outputBytes,
          ...(task.endedAt === undefined ? {} : { ended_at_ms: task.endedAt }),
        };
      }),
    );
  }

  async stop(
    ctxOrTaskId: LocalRuntimeToolContext | string,
    taskIdOrReason?: string,
    maybeReason?: string,
  ): Promise<BackgroundTask | undefined> {
    const ctx = typeof ctxOrTaskId === 'string' ? undefined : ctxOrTaskId;
    const taskId = typeof ctxOrTaskId === 'string' ? ctxOrTaskId : taskIdOrReason;
    const reason = typeof ctxOrTaskId === 'string' ? taskIdOrReason : maybeReason;
    if (!taskId) return undefined;
    const task = await this.get(ctx ?? taskId, ctx ? taskId : undefined);
    if (!task) return undefined;
    const pendingStop = this.stopRequests.get(taskId);
    if (pendingStop) return pendingStop;
    if (isTerminalTaskStatus(task.status)) return task;

    return this.stopOwnedTask(task, reason);
  }

  assertStopOwnership(task: BackgroundTask): void {
    if (this.runtimeOwner && task.metadata?.runtimeOwnerId !== this.runtimeOwner.ownerId)
      throw new BackgroundTaskError(
        'Task is owned by another runtime',
        'TASK_RUNTIME_OWNER_MISMATCH',
      );
  }

  private async stopOwnedTask(
    task: BackgroundTask,
    reason?: string,
  ): Promise<BackgroundTask | undefined> {
    const taskId = task.taskId;
    this.assertStopOwnership(task);
    // Two callers can both observe `running`. Install one shared stop promise
    // after the visibility check but before the first state mutation, then
    // make every concurrent caller reuse the attempt and its observed status.
    const pendingAfterRead = this.stopRequests.get(taskId);
    if (pendingAfterRead) return pendingAfterRead;
    const stopping = performTaskStop(
      {
        store: this.store,
        nowMs: this.nowMs,
        stopRuntime: this.stopRuntime,
        suppressDelivery: this.suppressDelivery,
        patchStatusIfNotTerminal: (current, status, patch) =>
          this.patchStatusIfNotTerminal(current, status, patch),
        onStatusChanged: (current) => this.notifyTaskStatusChanged(current),
        onMetadataChanged: (current) => this.publishChange(current),
      },
      task,
      reason,
    );
    this.stopRequests.set(taskId, stopping);
    try {
      return await stopping;
    } finally {
      if (this.stopRequests.get(taskId) === stopping) this.stopRequests.delete(taskId);
    }
  }

  async patch(taskId: string, patch: BackgroundTaskPatch): Promise<BackgroundTask> {
    const task = await this.store.patch(taskId, patch);
    if (patch.status) {
      this.notifyTaskStatusChanged(task);
    } else if (
      patch.metadata?.executionMode ||
      'stopError' in (patch.metadata ?? {}) ||
      DELIVERY_DEFERRED_MARK in (patch.metadata ?? {}) ||
      patch.lastError
    )
      this.publishChange(task);
    return task;
  }

  async patchIfNotTerminal(
    taskId: string,
    patch: BackgroundTaskPatch,
  ): Promise<{ task: BackgroundTask; patched: boolean }> {
    try {
      return { task: await this.patch(taskId, patch), patched: true };
    } catch (error) {
      const terminal = await this.getTerminalAfterInvalidTransition(taskId, error);
      if (terminal) return { task: terminal, patched: false };
      throw error;
    }
  }

  async appendOutput(
    chunk: TaskOutputChunk,
    options: { persistProgress?: boolean } = {},
  ): Promise<TaskOutputRef> {
    const deferredTask =
      options.persistProgress === false ? await this.store.get(chunk.taskId) : undefined;
    if (options.persistProgress === false && !deferredTask) {
      throw new TaskNotFoundError(chunk.taskId);
    }
    const outputRef = await this.outputStore.append(chunk);
    const task =
      deferredTask ??
      (await this.store.patch(chunk.taskId, {
        outputRef,
        updatedAt: chunk.timestamp ?? this.nowMs(),
      }));
    this.notifyTaskChange(task);
    return outputRef;
  }

  async finalizeOutput(taskId: string, summary?: string): Promise<void> {
    await this.outputStore.finalize(taskId, summary);
  }

  private patchStatus(
    task: BackgroundTask,
    status: BackgroundTaskStatus,
    patch: Omit<BackgroundTaskPatch, 'status'>,
  ): Promise<BackgroundTask> {
    return this.store.patch(task.taskId, { ...patch, status });
  }

  private async patchStatusIfNotTerminal(
    task: BackgroundTask,
    status: BackgroundTaskStatus,
    patch: Omit<BackgroundTaskPatch, 'status'>,
  ): Promise<{ task: BackgroundTask; patched: boolean }> {
    try {
      return { task: await this.patchStatus(task, status, patch), patched: true };
    } catch (error) {
      const terminal = await this.getTerminalAfterInvalidTransition(task.taskId, error);
      if (terminal) return { task: terminal, patched: false };
      throw error;
    }
  }

  private async getTerminalAfterInvalidTransition(
    taskId: string,
    error: unknown,
  ): Promise<BackgroundTask | undefined> {
    if (!(error instanceof InvalidTaskStatusTransitionError)) return undefined;
    const current = await this.store.get(taskId);
    return current && isTerminalTaskStatus(current.status) ? current : undefined;
  }

  private notifyTaskChange(task: BackgroundTask): void {
    this.taskWaiters.notify(task.taskId);
    this.taskWaiters.notify(`session:${task.ownerSessionId}`);
  }

  private notifyTaskStatusChanged(task: BackgroundTask): void {
    this.publishChange(task);
    this.notifyTaskChange(task);
    if (isTerminalTaskStatus(task.status)) this.notifyTerminal(task);
  }

  private notifyTerminal(task: BackgroundTask): void {
    if (!this.onTerminal) return;
    try {
      this.onTerminal({
        taskId: task.taskId,
        ownerSessionId: task.ownerSessionId,
        status: task.status,
      });
    } catch (error) {
      logger.warn(
        {
          taskId: task.taskId,
          ownerSessionId: task.ownerSessionId,
          error: error instanceof Error ? error.message : String(error),
        },
        'Local background task terminal wake hook failed',
      );
    }
  }
}

function isVisibleToContext(
  task: BackgroundTask | undefined,
  ctx: LocalRuntimeToolContext | undefined,
): task is BackgroundTask {
  if (!task) return false;
  return !ctx || task.ownerSessionId === ctx.sessionId;
}

function isVisibleToOwnerSession(
  task: BackgroundTask | undefined,
  ownerSessionId: string,
): task is BackgroundTask {
  return !!task && task.ownerSessionId === ownerSessionId;
}

function isToolContext(
  value: LocalRuntimeToolContext | TaskQuery,
): value is LocalRuntimeToolContext {
  return typeof (value as LocalRuntimeToolContext).sessionId === 'string';
}

function optionsAsReadOptions(
  value: string | LocalTaskOutputReadOptions | undefined,
): LocalTaskOutputReadOptions | undefined {
  return typeof value === 'string' ? undefined : value;
}
function clampTaskOutputWaitMs(value: number | undefined): number {
  if (!Number.isFinite(value) || value === undefined || value <= 0) return 0;
  return Math.min(30_000, Math.floor(value));
}

function hasOutputAfterOffset(read: LocalTaskOutputReadResult, offset = 0): boolean {
  return read.content.length > 0 || (read.nextOffset !== undefined && read.nextOffset > offset);
}

function throwIfOutputReadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw taskWaitAbortError(signal);
}
