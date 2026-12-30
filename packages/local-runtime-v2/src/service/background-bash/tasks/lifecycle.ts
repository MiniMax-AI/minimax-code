import type { LocalTaskRunnerHostWithSessionLookup } from '../task-host-contracts.js';

export type { BackgroundTaskAdmission } from '@mavis/agent-tools/desktop';
export function admitBackgroundTask(
  host: LocalTaskRunnerHostWithSessionLookup,
  abort?: (reason: string) => void,
) {
  return host.backgroundTasks.admit(abort);
}
