import { logger } from '../../../infra/logging/logger.js';
import { DAY_MS, type AgeRetentionPolicy } from '../../../infra/storage-retention/index.js';
import type { FsLocalTaskOutputStore } from './output-store.js';
import type { BackgroundTaskRepository } from './task.repository.js';

const BATCH_SIZE = 100;

interface SettledTaskStorage {
  readonly tasks: Pick<
    BackgroundTaskRepository,
    'listSettledTaskIds' | 'deleteSettled' | 'existingTaskIds'
  >;
  readonly outputs: Pick<FsLocalTaskOutputStore, 'remove' | 'listTaskIds'>;
}

interface SettledTaskFilter {
  readonly ownerSessionId?: string;
  readonly expiredBeforeMs?: number;
  readonly protectedSessionIds?: ReadonlySet<string>;
}

export interface DeletionTotals {
  /**
   * Tasks whose row was deleted after their output directory was gone, plus output directories
   * removed because no row was left for them.
   */
  deletedEntries: number;
  /** Sizes of the output files removed with those directories. */
  deletedBytes: number;
  /** Tasks kept because their output directory is still present. */
  keptEntries: number;
}

/**
 * Deletes terminal Bash tasks whose result was delivered before the cutoff, and hidden Bash
 * tasks that ended before it, with their output. Other task kinds stay while their Session exists
 * so continuation and history references still resolve. Terminal tasks of a deleted Session expire by end time.
 * An undelivered result of a live Session stays until its Session is deleted,
 * because the next Turn's background reminder still reports it. Queued, running and stopping
 * tasks are never touched while their writers append output. A runner whose stop timed out can
 * still write after its task turned terminal, even after the row was deleted, which recreates the
 * directory; such a directory without a row is removed once it is older than the cutoff.
 */
export function createBackgroundTaskRetentionPolicy(
  storage: SettledTaskStorage,
): AgeRetentionPolicy {
  return {
    name: 'background_tasks',
    retention: { kind: 'age', setting: 'backgroundTasksDays', defaultValue: 7, unitMs: DAY_MS },
    async run(controls) {
      const totals = emptyTotals();
      const consumeEntry = (): boolean => controls.consumeEntry();
      const truncated =
        (await deleteSettledTasks(
          storage,
          { expiredBeforeMs: controls.cutoffMs, protectedSessionIds: controls.protectedSessionIds },
          consumeEntry,
          totals,
        )) || (await deleteOrphanOutputs(storage, controls.cutoffMs, consumeEntry, totals));
      logKeptTasks(totals);
      return {
        deletedEntries: totals.deletedEntries,
        deletedBytes: totals.deletedBytes,
        ...(truncated ? { truncated } : {}),
      };
    },
  };
}

/**
 * Deletes every terminal task of a Session that is being deleted. Unfinished tasks stay for the
 * age policy. Never throws, so it cannot abort the Session deletion; a failure is logged and the
 * counts reached so far are returned.
 */
export async function purgeSettledTasksForSession(
  storage: SettledTaskStorage,
  sessionId: string,
): Promise<Readonly<DeletionTotals>> {
  const totals = emptyTotals();
  try {
    await deleteSettledTasks(storage, { ownerSessionId: sessionId }, () => true, totals);
  } catch (error) {
    logger.warn(
      { sessionId, ...totals, error: error instanceof Error ? error.message : String(error) },
      'Background tasks of a deleted Session could not be purged',
    );
  }
  logKeptTasks(totals, sessionId);
  return totals;
}

/** Walks matching tasks in id order, so a kept task is inspected once per call. */
async function deleteSettledTasks(
  storage: SettledTaskStorage,
  filter: SettledTaskFilter,
  consumeEntry: () => boolean,
  totals: DeletionTotals,
): Promise<boolean> {
  let afterTaskId: string | undefined;
  for (;;) {
    const taskIds = await storage.tasks.listSettledTaskIds({
      ...filter,
      ...(afterTaskId === undefined ? {} : { afterTaskId }),
      limit: BATCH_SIZE,
    });
    if (await deleteBatch(storage, taskIds, consumeEntry, totals)) return true;
    if (taskIds.length < BATCH_SIZE) return false;
    afterTaskId = taskIds.at(-1);
  }
}

/**
 * Removes each output directory first and deletes only the rows whose directory is gone, so a
 * failed removal leaves the row for the next start to retry. Returns true when the budget ran out.
 */
async function deleteBatch(
  storage: SettledTaskStorage,
  taskIds: readonly string[],
  consumeEntry: () => boolean,
  totals: DeletionTotals,
): Promise<boolean> {
  const gone: string[] = [];
  let stopped = false;
  for (const taskId of taskIds) {
    if (!consumeEntry()) {
      stopped = true;
      break;
    }
    const removal = await storage.outputs.remove(taskId);
    if (removal.removed) {
      gone.push(taskId);
      totals.deletedBytes += removal.bytes;
    } else {
      totals.keptEntries += 1;
    }
  }
  totals.deletedEntries += await storage.tasks.deleteSettled(gone);
  return stopped;
}

/**
 * Removes output directories that no row refers to and that did not change since the cutoff.
 * Returns true when the budget ran out.
 */
async function deleteOrphanOutputs(
  storage: SettledTaskStorage,
  cutoffMs: number,
  consumeEntry: () => boolean,
  totals: DeletionTotals,
): Promise<boolean> {
  const taskIds = await storage.outputs.listTaskIds();
  for (let start = 0; start < taskIds.length; start += BATCH_SIZE) {
    const batch = taskIds.slice(start, start + BATCH_SIZE);
    const known = await storage.tasks.existingTaskIds(batch);
    for (const taskId of batch) {
      if (known.has(taskId)) continue;
      if (!consumeEntry()) return true;
      const removal = await storage.outputs.remove(taskId, { unchangedSinceMs: cutoffMs });
      if (!removal.removed) continue;
      totals.deletedEntries += 1;
      totals.deletedBytes += removal.bytes;
    }
  }
  return false;
}

function emptyTotals(): DeletionTotals {
  return { deletedEntries: 0, deletedBytes: 0, keptEntries: 0 };
}

function logKeptTasks(totals: DeletionTotals, sessionId?: string): void {
  if (totals.keptEntries === 0) return;
  logger.warn(
    { keptTasks: totals.keptEntries, ...(sessionId === undefined ? {} : { sessionId }) },
    'Background task output directories could not be removed; their tasks are kept for a retry',
  );
}
