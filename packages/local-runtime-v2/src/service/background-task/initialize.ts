import type { AppDb } from '../../infra/db/client.js';
import { LocalBackgroundTaskService } from './state/service.js';
import type { LocalBackgroundTaskServiceOptions } from './contracts.js';
import { BackgroundTaskRepository } from './storage/task.repository.js';
import { FsLocalTaskOutputStore } from './storage/output-store.js';
import {
  createBackgroundTaskRetentionPolicy,
  purgeSettledTasksForSession,
} from './storage/task-retention.js';

export function initializeBackgroundTaskService(input: {
  db: AppDb;
  dataDir: string;
  nowMs?: () => number;
  stopRuntime: NonNullable<LocalBackgroundTaskServiceOptions['stopRuntime']>;
  onTerminal: NonNullable<LocalBackgroundTaskServiceOptions['onTerminal']>;
  onChanged: NonNullable<LocalBackgroundTaskServiceOptions['onChanged']>;
  onCreated?: LocalBackgroundTaskServiceOptions['onCreated'];
  suppressDelivery?: LocalBackgroundTaskServiceOptions['suppressDelivery'];
}) {
  const outputStore = new FsLocalTaskOutputStore(input.dataDir);
  const store = new BackgroundTaskRepository(input.db, input.nowMs);
  const service = new LocalBackgroundTaskService({
    store,
    outputStore,
    stopRuntime: input.stopRuntime,
    onTerminal: input.onTerminal,
    onChanged: input.onChanged,
    ...(input.onCreated ? { onCreated: input.onCreated } : {}),
    ...(input.suppressDelivery ? { suppressDelivery: input.suppressDelivery } : {}),
    ...(input.nowMs ? { nowMs: input.nowMs } : {}),
  });
  const settled = { tasks: store, outputs: outputStore };
  return {
    service,
    listRequestedDeliveries: store.listRequestedDeliveries.bind(store),
    outputStore,
    retention: {
      /** Age policy for the storage retention runner (`storageRetention.backgroundTasksDays`). */
      policy: createBackgroundTaskRetentionPolicy(settled),
      /** Session deletion step for the Session's terminal tasks; never throws. */
      purgeSettledTasksForSession: (sessionId: string) =>
        purgeSettledTasksForSession(settled, sessionId),
    },
  };
}
