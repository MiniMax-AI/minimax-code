import type { LocalTaskRunnerHostWithSessionLookup } from '../task-host-contracts.js';

export function scheduleLocalBackgroundTaskDelivery(
  host: LocalTaskRunnerHostWithSessionLookup,
  taskId: string,
): void {
  host.backgroundTasks.scheduleDelivery(taskId);
}
