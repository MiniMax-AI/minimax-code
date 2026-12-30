import {
  BackgroundTaskError,
  isTerminalTaskStatus,
  normalizeTaskError,
  type BackgroundTask,
  type BackgroundTaskPatch,
  type BackgroundTaskStatus,
  type TaskStore,
} from '@mavis/background-task/local';
import { DELIVERY_DEFERRED_MARK, persistStoppedTaskDelivery } from './delivery-deferral.js';

const STOP_CONFIRMATION_TIMEOUT_MS = 15_000;

interface TaskStopContext {
  store: Pick<TaskStore, 'get' | 'patch'>;
  nowMs(): number;
  stopRuntime?: (task: BackgroundTask, reason?: string) => Promise<void>;
  suppressDelivery?: (taskId: string, ownerSessionId: string) => void;
  patchStatusIfNotTerminal(
    task: BackgroundTask,
    status: BackgroundTaskStatus,
    patch: Omit<BackgroundTaskPatch, 'status'>,
  ): Promise<{ task: BackgroundTask; patched: boolean }>;
  onStatusChanged(task: BackgroundTask): void;
  onMetadataChanged?(task: BackgroundTask): void;
}

export async function performTaskStop(
  context: TaskStopContext,
  task: BackgroundTask,
  reason?: string,
): Promise<BackgroundTask> {
  const taskId = task.taskId;
  const stoppingResult = await context.patchStatusIfNotTerminal(task, 'stopping', {
    updatedAt: context.nowMs(),
    lastError: reason ? { message: reason, code: 'TASK_STOP_REQUESTED' } : undefined,
    metadata: { stopError: undefined },
  });
  if (!stoppingResult.patched) return stoppingResult.task;
  const stopping = stoppingResult.task;
  context.suppressDelivery?.(stopping.taskId, stopping.ownerSessionId);
  context.onStatusChanged(stopping);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      context.stopRuntime?.(stopping, reason),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new BackgroundTaskError(
                'Timed out waiting for task shutdown confirmation',
                'TASK_STOP_TIMEOUT',
              ),
            ),
          STOP_CONFIRMATION_TIMEOUT_MS,
        );
        timeout.unref?.();
      }),
    ]);
    const settled = await context.store.get(taskId);
    if (settled && isTerminalTaskStatus(settled.status)) {
      return settleStoppedTerminalTask(settled, context);
    }
    // Bash runners publish the observed exit and final output before settling.
    if (task.kind === 'bash') {
      throw new BackgroundTaskError(
        'Bash process exit could not be confirmed by its owning runtime',
        'TASK_STOP_UNCONFIRMED',
      );
    }
    const canceledResult = await context.patchStatusIfNotTerminal(stopping, 'canceled', {
      endedAt: context.nowMs(),
      metadata: { [DELIVERY_DEFERRED_MARK]: true },
      ...(reason ? { lastError: { message: reason, code: 'TASK_CANCELED' } } : {}),
    });
    if (!canceledResult.patched) {
      return settleStoppedTerminalTask(canceledResult.task, context);
    }
    const canceled = canceledResult.task;
    context.suppressDelivery?.(canceled.taskId, canceled.ownerSessionId);
    context.onStatusChanged(canceled);
    return canceled;
  } catch (error) {
    return recordStopFailure(context, stopping, error);
  } finally {
    clearTimeout(timeout);
  }
}

async function settleStoppedTerminalTask(
  task: BackgroundTask,
  context: Pick<TaskStopContext, 'store' | 'onMetadataChanged' | 'suppressDelivery'>,
  notify = true,
): Promise<BackgroundTask> {
  if (task.status !== 'canceled') return task;
  context.suppressDelivery?.(task.taskId, task.ownerSessionId);
  const updated = await persistStoppedTaskDelivery(task, context.store);
  if (notify && updated !== task) context.onMetadataChanged?.(updated);
  return updated;
}

async function recordStopFailure(
  context: TaskStopContext,
  stopping: BackgroundTask,
  error: unknown,
): Promise<BackgroundTask> {
  const taskId = stopping.taskId;
  const stopError = normalizeTaskError(error, 'TASK_STOP_FAILED');
  const settled = await context.store.patch(taskId, {
    metadata: { stopError },
  });
  if (isTerminalTaskStatus(settled.status)) {
    const finalized = await settleStoppedTerminalTask(settled, context, false);
    context.onStatusChanged(finalized);
    return finalized;
  }
  const failedResult = await context.patchStatusIfNotTerminal(stopping, 'stopping', {
    lastError: stopError,
  });
  if (failedResult.patched) {
    context.onStatusChanged(failedResult.task);
    return failedResult.task;
  }
  if (isTerminalTaskStatus(failedResult.task.status)) {
    return settleStoppedTerminalTask(failedResult.task, context);
  }
  return failedResult.task;
}
