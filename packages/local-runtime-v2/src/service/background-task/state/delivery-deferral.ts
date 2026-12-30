import { backgroundTaskNotificationReceiptId } from '@mavis/agent-tools/desktop';
import {
  readPluginSpawnOrigin,
  type BackgroundTask,
  type BackgroundTaskPatch,
} from '@mavis/background-task/local';
import { logger } from '@mavis/shared/local-runtime-logging/logger';

export const MAX_ACTIVATED_DELIVERY_RETRIES = 2;

export function backgroundTaskDeliveryRetrySuffix(deliveryAttempt = 0): string {
  return deliveryAttempt > 0 ? `:retry${deliveryAttempt}` : '';
}

export function backgroundTaskNotificationReceiptAlias(
  taskId: string,
  deliveryAttempt = 0,
): string {
  return `${backgroundTaskNotificationReceiptId(taskId)}${backgroundTaskDeliveryRetrySuffix(deliveryAttempt)}`;
}

export function backgroundTaskNotificationReceiptAliases(taskId: string): readonly string[] {
  const aliases = [backgroundTaskNotificationReceiptAlias(taskId, 0)];
  for (let attempt = 1; attempt <= MAX_ACTIVATED_DELIVERY_RETRIES; attempt += 1) {
    aliases.push(backgroundTaskNotificationReceiptAlias(taskId, attempt));
  }
  return aliases;
}

/**
 * Durable mark on a terminal row whose writer deliberately scheduled no delivery.
 *
 * `persistLocalSubagentTaskTerminal`'s `undelivered` mode writes the terminal row,
 * schedules nothing and leaves `deliveredAt` open, so the result reaches its owner as
 * an unread finished task in the next turn's background reminder. The open latch is
 * exactly what the reminder reads, so it cannot also answer "does this row still owe
 * a notification?" — without this mark a terminal-but-unread row reads as `pending`
 * forever and keeps its owner's Session activity Running until a Turn reads it with
 * `task_output`.
 *
 * The user-stop cascade suppresses delivery through process-local state
 * (`control/user-stop-suppression.ts`), which a restart drops. This mark is on the row
 * instead, because the notification projection is read from durable facts and a
 * resumed round the user drove must stay settled across restarts.
 *
 * Readers that ask "can this row still wake its owner?" skip marked rows through the
 * `excludeDeliveryDeferred` task query (`storage/task-query.ts`): the worktree cleanup's
 * pending-work check, which would otherwise keep the owner busy, and the session
 * activity read, whose full-page fallback would otherwise count them. Readers of the
 * unread state — the background reminder, `task_output`, `<background-task-resumed>`
 * and the stop cascade — keep reading `deliveredAt` alone.
 */
export const DELIVERY_DEFERRED_MARK = 'deliveryDeferred';

/** True for a terminal row whose terminal write deliberately scheduled no delivery. */
export function isDeliveryDeferred(task: {
  readonly metadata?: Record<string, unknown> | undefined;
}): boolean {
  return task.metadata?.[DELIVERY_DEFERRED_MARK] === true;
}

/** Durable intent to send a completion notification after the worker finishes. */
export const DELIVERY_REQUESTED_MARK = 'deliveryRequested';

/**
 * True for active background work that keeps an Assignment open (subagent tasks plus
 * explicit/auto-promoted background Bash), excluding plugin-spawned tasks and unpromoted
 * foreground Bash (`managed_foreground`).
 */
export function isTrackedActiveBackgroundTask(task: {
  readonly kind?: string;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}): boolean {
  if (readPluginSpawnOrigin({ metadata: task.metadata as Record<string, unknown> | undefined })) {
    return false;
  }
  if (task.kind === 'bash' && task.metadata?.executionMode === 'managed_foreground') {
    return false;
  }
  return true;
}

/** Shared startup-recovery predicate: deliver lost tasks only when requested, not deferred, and not plugin-owned. */
export function shouldScheduleLostTaskDelivery(
  task: BackgroundTask | undefined,
): task is BackgroundTask {
  return (
    task !== undefined &&
    !isDeliveryDeferred(task) &&
    !readPluginSpawnOrigin(task) &&
    task.metadata?.[DELIVERY_REQUESTED_MARK] === true
  );
}

/** Keep the stop effective even when persisting its notification decision fails. */
export async function persistStoppedTaskDelivery(
  task: BackgroundTask,
  tasks: { patch(taskId: string, patch: BackgroundTaskPatch): Promise<BackgroundTask> },
): Promise<BackgroundTask> {
  if (task.deliveredAt !== undefined || isDeliveryDeferred(task)) return task;
  try {
    return await tasks.patch(task.taskId, { metadata: { [DELIVERY_DEFERRED_MARK]: true } });
  } catch (error) {
    logger.warn(
      { taskId: task.taskId, sessionId: task.ownerSessionId, error },
      'Could not persist background delivery suppression after a user stop',
    );
    return task;
  }
}
