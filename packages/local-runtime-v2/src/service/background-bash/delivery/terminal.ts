import { formatSavedPtcScripts, type LocalTaskRunResult } from '@mavis/agent-tools/desktop';

import type { LocalTaskRunnerHostWithSessionLookup } from '../task-host-contracts.js';
import { logger } from '../../../infra/logging/logger.js';
import { readPluginSpawnOrigin } from '@mavis/background-task/local';
import { DELIVERY_DEFERRED_MARK, DELIVERY_REQUESTED_MARK } from '../../background-task/index.js';
import { scheduleLocalBackgroundTaskDelivery } from './delivery.js';
import {
  isTerminalTaskStatus,
  normalizeTaskError,
  type BackgroundTask,
  type BackgroundTaskStatus,
  type TaskError,
  type TaskOutputRef,
} from '../../../infra/legacy-db/background-task-contracts.js';

/**
 * `already-delivered` means the caller already handed the result back to the
 * owner Turn synchronously, so the task only needs the delivery latch.
 * `schedule` hands the notification to the background delivery scheduler.
 * `undelivered` writes the terminal row and deliberately schedules nothing and
 * leaves the latch open, so the task stays an unread finished task that the next
 * turn's background reminder lists (`reminderSnapshot` reads `deliveredAt ===
 * undefined`). The user-stop cascade keeps its stopped targets undelivered for
 * exactly the same reason; this is the terminal-writer side of that mechanism.
 *
 * That open latch cannot also say "nobody is owed a notification", so `undelivered`
 * additionally marks the row `metadata.deliveryDeferred`. The notification projection
 * reads it as settled, which keeps the owner's Session activity off Running while the
 * unread result still reaches the next turn's background reminder.
 */
type LocalSubagentTaskDelivery = 'already-delivered' | 'schedule' | 'undelivered';

/** A completion rejection, normalized into a terminal outcome by this module. */
interface LocalSubagentTaskFailure {
  readonly failure: unknown;
}

type LocalSubagentTaskOutcome = LocalTaskRunResult | LocalSubagentTaskFailure;

export interface PersistLocalSubagentTaskTerminalInput {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly taskId: string;
  readonly result: LocalSubagentTaskOutcome;
  readonly delivery: LocalSubagentTaskDelivery;
}

const THROWN_OUTPUT_PREFIX = 'Background task failed: ';

interface TerminalProjection {
  readonly status: BackgroundTaskStatus;
  readonly outputText: string;
  readonly summary?: string;
  readonly lastError?: TaskError;
}

/**
 * Single terminal writer for local subagent tasks. Every producer of a subagent
 * completion — background runner, foreground runner and append — routes through
 * here so a task can never keep a non-terminal status after its Turn settled,
 * and so a task_stop that already finalized the row is never overwritten.
 */
export async function persistLocalSubagentTaskTerminal(
  input: PersistLocalSubagentTaskTerminalInput,
): Promise<BackgroundTask> {
  const { host, taskId } = input;
  const terminal = toTerminalProjection(input.result);
  const now = host.nowMs();
  const outputRef = await host.backgroundTaskService.appendOutput({
    taskId,
    stream: 'final_result',
    content: terminal.outputText,
    timestamp: now,
  });
  const existingBeforePatch = await host.backgroundTaskService.get(taskId);
  const isPluginSpawned = Boolean(
    existingBeforePatch && readPluginSpawnOrigin(existingBeforePatch),
  );
  const completion = await host.backgroundTaskService.patchIfNotTerminal(taskId, {
    status: terminal.status,
    endedAt: now,
    outputRef,
    ...(terminal.lastError ? { lastError: terminal.lastError } : {}),
    ...(input.delivery === 'already-delivered' ? { deliveredAt: now } : {}),
    metadata: terminalDeliveryMetadata(input, isPluginSpawned),
  });
  // task_stop (or any earlier terminal writer) wins the status race; the late
  // result may only backfill the output pointer.
  const task = completion.patched
    ? completion.task
    : ((await patchTerminalTaskOutput(input, outputRef, now, isPluginSpawned)) ?? completion.task);
  if (completion.patched) {
    logger.info(
      {
        taskId,
        ownerSessionId: task.ownerSessionId,
        status: terminal.status,
        delivery: input.delivery,
      },
      'Local subagent task reached a terminal status',
    );
  } else {
    // Losing this race is normal (task_stop got there first) but it changes
    // what the owner will read, so it is never silent.
    logger.warn(
      {
        taskId,
        ownerSessionId: task.ownerSessionId,
        keptStatus: task.status,
        discardedStatus: terminal.status,
        delivery: input.delivery,
      },
      'Local subagent task was already terminal; only backfilling its output',
    );
  }
  try {
    await host.backgroundTaskService.finalizeOutput(taskId, terminal.summary);
  } catch (error) {
    // Finalization only seals the sidecar output. The terminal status and its
    // owner delivery are still authoritative and must proceed independently.
    logger.warn(
      { taskId, error: failureMessage(error) },
      'Local subagent task final output could not be finalized',
    );
  }
  try {
    await deliverTerminal(host, task, input.delivery);
  } catch (error) {
    logger.warn(
      { taskId, error: failureMessage(error) },
      'Local subagent task terminal delivery could not be scheduled',
    );
  }
  return task;
}

function terminalDeliveryMetadata(
  { host, taskId, delivery }: PersistLocalSubagentTaskTerminalInput,
  isPluginSpawned: boolean,
) {
  if (isPluginSpawned || delivery === 'undelivered') return { [DELIVERY_DEFERRED_MARK]: true };
  if (delivery === 'schedule') {
    return host.backgroundTasks.isDeliverySuppressed?.(taskId)
      ? { [DELIVERY_DEFERRED_MARK]: true }
      : { [DELIVERY_REQUESTED_MARK]: true };
  }
  return undefined;
}

async function deliverTerminal(
  host: LocalTaskRunnerHostWithSessionLookup,
  task: BackgroundTask,
  delivery: LocalSubagentTaskDelivery,
): Promise<void> {
  if (readPluginSpawnOrigin(task)) {
    logger.info(
      { taskId: task.taskId, delivery: 'skipped-plugin-owned' },
      'Plugin-spawned subagent task is not delivered to the main agent',
    );
    return;
  }
  // Only `schedule` wakes the owner. `already-delivered` and `undelivered` both
  // end the task without a delivery Turn; they differ in the latch, which the
  // terminal patch above already wrote.
  if (delivery === 'schedule') {
    scheduleLocalBackgroundTaskDelivery(host, task.taskId);
  }
}

async function patchTerminalTaskOutput(
  { host, taskId, delivery }: PersistLocalSubagentTaskTerminalInput,
  outputRef: TaskOutputRef,
  now: number,
  isPluginSpawned: boolean,
): Promise<BackgroundTask | undefined> {
  const existing = await host.backgroundTaskService.get(taskId);
  if (!existing || !isTerminalTaskStatus(existing.status)) return undefined;
  const deferDelivery = isPluginSpawned || delivery === 'undelivered';
  return host.backgroundTaskService.patch(taskId, {
    outputRef,
    endedAt: existing.endedAt ?? now,
    ...(delivery === 'already-delivered' && existing.deliveredAt === undefined
      ? { deliveredAt: now }
      : {}),
    // The mark is what the notification projection reads, so the row that lost the
    // status race still has to carry it.
    ...(deferDelivery && existing.metadata?.[DELIVERY_DEFERRED_MARK] !== true
      ? { metadata: { [DELIVERY_DEFERRED_MARK]: true } }
      : {}),
  });
}

/**
 * The final reply inside a subagent's output log: the inverse of the `outputText` written below,
 * which follows a run that did not succeed with a note, or replaces it when the run threw.
 */
export function subagentFinalText(
  task: Pick<BackgroundTask, 'status'>,
  outputText: string,
): string {
  if (task.status === 'succeeded') return outputText;
  if (outputText.startsWith(THROWN_OUTPUT_PREFIX)) return '';
  const notes = [...outputText.matchAll(/\n\n\[(?:failed|aborted)\] /gu)];
  const note = notes.at(-1)?.index;
  return note === undefined ? outputText : outputText.slice(0, note);
}

function toTerminalProjection(result: LocalSubagentTaskOutcome): TerminalProjection {
  if (isFailure(result)) {
    return {
      status: 'failed',
      outputText: `${THROWN_OUTPUT_PREFIX}${failureMessage(result.failure)}`,
      lastError: normalizeTaskError(result.failure, 'TASK_FAILED'),
    };
  }
  const status = terminalStatus(result.status);
  return {
    status,
    outputText: terminalOutputText(result),
    ...(result.finalText !== undefined ? { summary: result.finalText } : {}),
    ...(result.status === 'succeeded'
      ? {}
      : {
          lastError: {
            message: result.errorMessage ?? result.status,
            code: result.errorCode ?? (status === 'canceled' ? 'TASK_CANCELED' : 'TASK_FAILED'),
          },
        }),
  };
}

/** Final text, then the failure line, then any PTC scripts the child saved. */
function terminalOutputText(result: LocalTaskRunResult): string {
  const failureText =
    result.status === 'succeeded'
      ? ''
      : `\n\n[${result.status}] ${result.errorMessage ?? 'Local background task did not complete.'}`;
  // Absent when the child saved nothing, so today's output stays byte-identical.
  const savedScripts = formatSavedPtcScripts(result.savedPtcScripts);
  return `${result.finalText ?? ''}${failureText}${savedScripts ? `\n\n${savedScripts}` : ''}`;
}

function terminalStatus(status: LocalTaskRunResult['status']): BackgroundTaskStatus {
  if (status === 'succeeded') return 'succeeded';
  return status === 'aborted' ? 'canceled' : 'failed';
}

function isFailure(result: LocalSubagentTaskOutcome): result is LocalSubagentTaskFailure {
  return 'failure' in result;
}

function failureMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}
