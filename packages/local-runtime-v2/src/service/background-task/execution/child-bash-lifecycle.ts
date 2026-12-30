import { isTerminalTaskStatus, type BackgroundTask } from '@mavis/background-task/local';
import type { LocalBackgroundTaskService } from '@mavis/agent-tools/desktop';
import { taskWaitAbortError, type TaskWaiterRegistry } from '../state/task-waiter-registry.js';
import { buildBackgroundTaskDeliveryPrompt } from './delivery-prompt.js';

type ChildBashService = Pick<LocalBackgroundTaskService, 'list' | 'stop' | 'waitForTaskChange'>;

const DEFAULT_CHILD_BASH_MAX_WAIT_MS = 30 * 60 * 1000;

/** A child Turn owns its Bash continuations; terminal events must never start a new child Turn. */
export function createChildBashLifecycle(
  service: ChildBashService,
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly signal: AbortSignal;
    readonly maxWaitMs?: number;
    readonly nowMs?: () => number;
  },
) {
  const notified = new Set<string>();
  const maxWaitMs = input.maxWaitMs ?? DEFAULT_CHILD_BASH_MAX_WAIT_MS;
  const nowMs = input.nowMs ?? Date.now;
  const listOwned = async (): Promise<BackgroundTask[]> => {
    const tasks: BackgroundTask[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.list({
        ownerSessionId: input.sessionId,
        kinds: ['bash'],
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      tasks.push(...page.items.filter((task) => task.metadata?.parentTurnId === input.turnId));
      cursor = page.nextCursor;
    } while (cursor);
    return tasks;
  };
  return {
    async hasPending() {
      return (await listOwned()).some((task) => !isTerminalTaskStatus(task.status));
    },
    async poll(options: {
      readonly wait: boolean;
      readonly readTaskIds: ReadonlySet<string>;
      readonly steeringSignal?: AbortSignal;
      readonly onWaitingChanged?: (waiting: boolean) => void;
    }) {
      const signal = options.steeringSignal
        ? AbortSignal.any([input.signal, options.steeringSignal])
        : input.signal;
      let waiting = false;
      let waitStartedAtMs: number | undefined;
      const waitNextChange = async (
        pendingIds: readonly string[],
        remainingMs: number,
      ): Promise<boolean> => {
        const capController = remainingMs < 30_000 ? new AbortController() : undefined;
        const capTimer = capController
          ? setTimeout(() => capController.abort(new Error('child-bash-wait-cap')), remainingMs)
          : undefined;
        const waitSignal = capController ? AbortSignal.any([signal, capController.signal]) : signal;
        try {
          await service.waitForTaskChange(input.sessionId, pendingIds, waitSignal);
          return true;
        } catch (error) {
          if (
            capController?.signal.aborted &&
            !input.signal.aborted &&
            !options.steeringSignal?.aborted
          ) {
            return false;
          }
          if (steeringInterrupted(input.signal, options.steeringSignal)) return false;
          throw error;
        } finally {
          if (capTimer !== undefined) clearTimeout(capTimer);
        }
      };
      const markWaiting = () => {
        if (waiting) return;
        waiting = true;
        options.onWaitingChanged?.(true);
      };
      const pollUntilReady = async () => {
        for (;;) {
          if (steeringInterrupted(input.signal, options.steeringSignal)) return undefined;
          const tasks = await listOwned();
          const unread = tasks.filter(
            (task) =>
              isTerminalTaskStatus(task.status) &&
              task.deliveredAt === undefined &&
              !notified.has(task.taskId) &&
              !options.readTaskIds.has(task.taskId),
          );
          if (unread.length > 0) {
            for (const task of unread) notified.add(task.taskId);
            return buildBackgroundTaskDeliveryPrompt(unread);
          }
          const pendingIds = tasks
            .filter((task) => !isTerminalTaskStatus(task.status))
            .map((task) => task.taskId);
          if (!options.wait || pendingIds.length === 0) return undefined;
          waitStartedAtMs ??= nowMs();
          const remainingMs = maxWaitMs - (nowMs() - waitStartedAtMs);
          if (remainingMs <= 0) return undefined;
          markWaiting();
          // Keep the accepted child lease until blocking Bash settles, bounded by maxWaitMs.
          if (!(await waitNextChange(pendingIds, remainingMs))) return undefined;
        }
      };
      try {
        return await pollUntilReady();
      } finally {
        if (waiting) options.onWaitingChanged?.(false);
      }
    },
    async close() {
      const pending = (await listOwned()).filter((task) => !isTerminalTaskStatus(task.status));
      const results = await Promise.allSettled(
        pending.map((task) => service.stop(task.taskId, 'Owning child Turn ended')),
      );
      const failures = results.flatMap((result) => {
        if (result.status === 'rejected') return [result.reason];
        const task = result.value;
        if (!task || !isTerminalTaskStatus(task.status) || task.metadata?.stopError)
          return [new Error('Child Bash shutdown is not confirmed')];
        return [];
      });
      if (failures.length > 0)
        throw new AggregateError(failures, 'Failed to stop child Bash tasks');
    },
  };
}

/** Register first, then read durable state: a completion racing admission cannot be missed. */
export async function waitForChildBashTaskChange(
  waiters: TaskWaiterRegistry,
  input: { ownerSessionId: string; taskIds: readonly string[]; signal: AbortSignal },
  getTask: (taskId: string) => Promise<BackgroundTask | undefined>,
): Promise<void> {
  if (input.signal.aborted) throw taskWaitAbortError(input.signal);
  const waiter = waiters.create(`session:${input.ownerSessionId}`, input.signal);
  try {
    const tasks = await Promise.all(input.taskIds.map(getTask));
    if (
      tasks.some(
        (task) =>
          !task ||
          task.ownerSessionId !== input.ownerSessionId ||
          isTerminalTaskStatus(task.status),
      )
    )
      return;
    await waiter.wait(30_000);
  } finally {
    waiter.cancel();
  }
}

function steeringInterrupted(signal: AbortSignal, steeringSignal?: AbortSignal): boolean {
  if (signal.aborted) throw taskWaitAbortError(signal);
  return steeringSignal?.aborted ?? false;
}
