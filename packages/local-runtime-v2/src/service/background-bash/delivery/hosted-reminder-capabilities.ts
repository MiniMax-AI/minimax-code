import type { BackgroundTask, BackgroundTaskKind } from '@mavis/background-task/local';

import type { LocalBackgroundTaskService } from '../tasks/service.js';

type HostedBackgroundTaskService = Pick<
  LocalBackgroundTaskService,
  'reminderSnapshot' | 'markDelivered' | 'list' | 'get' | 'patch'
>;

export interface HostedBackgroundReminderSession {
  readonly sessionId: string;
  readonly sessionType: 'root' | 'branch';
  readonly parentSessionId?: string | null;
  readonly visibility?: 'visible' | 'hidden';
}

/** Marks a user-resumed round as announced, once its reminder is durable in the owner's history. */
const RESUMED_REMINDER_MARK = 'resumedReminderAtMs';

/** Newest user-resumed rounds read for one reminder; the list is a small suffix. */
const RESUMED_REMINDER_SCAN_LIMIT = 50;

const ACTIVE_RESUMED_STATUSES = ['queued', 'running', 'stopping'] as const;

/**
 * A round the user resumed from a task child Session that has not been announced
 * yet: it carries a source task, a child Session, the user as the append
 * initiator, and no announcement mark. It may already have ended — a finished
 * round the owner has not read is exactly the one it must not start over — so the
 * status is not part of this rule, only the read latch and the admission-rejected
 * mark that says the round never ran.
 */
function isAnnounceableResumedRound(task: BackgroundTask): boolean {
  const metadata = task.metadata ?? {};
  return (
    metadata.appendInitiator === 'user' &&
    metadata[RESUMED_REMINDER_MARK] === undefined &&
    metadata.admissionRejected !== true &&
    task.deliveredAt === undefined &&
    typeof task.parentTaskId === 'string' &&
    typeof metadata.childSessionId === 'string'
  );
}

export function createHostedBackgroundReminderCapabilities(
  service: HostedBackgroundTaskService,
  options: { readonly nowMs?: () => number } = {},
) {
  const nowMs = options.nowMs ?? Date.now;
  return {
    buildBackground: async (input: { readonly session: HostedBackgroundReminderSession }) => {
      const snapshot = await service.reminderSnapshot(input.session);
      return {
        tasks: snapshot.tasks.map((task) => ({
          taskId: task.taskId,
          status: task.status as 'succeeded' | 'failed' | 'canceled' | 'lost',
          ...(task.endedAt === undefined ? {} : { endedAtMs: task.endedAt }),
        })),
        undeliveredTotal: snapshot.undeliveredTotal,
        terminalTotal: snapshot.terminalTotal,
      };
    },
    /**
     * Rounds the user resumed from their task child Sessions, running or already
     * finished unread. Reading marks nothing: the owner confirms the ids whose
     * reminder actually reached a committed Turn, so a Turn that never gets the
     * prefix announces the round again instead of losing it.
     *
     * A finished round is announced too, once. It never reaches the owner through
     * `<background-task-finished>` (its terminal write schedules no delivery), and
     * the background reminder lists only the few oldest unread rows, so a round
     * that ended before the owner's next Turn would otherwise look like work the
     * owner should start again. One read that also announces it is what closes
     * that gap; a row the owner has already read is not announced.
     */
    buildResumedTasks: async (input: { readonly session: HostedBackgroundReminderSession }) => {
      const query = {
        ownerSessionId: input.session.sessionId,
        kinds: ['subagent'] as BackgroundTaskKind[],
        orderBy: 'created_at' as const,
        order: 'desc' as const,
        limit: RESUMED_REMINDER_SCAN_LIMIT,
      };
      // Two reads, because the repository cannot express "running, or terminal and
      // unread" in one query: `undeliveredOnly` keeps settled-but-undelivered rows
      // and excludes everything still running.
      const [active, settled] = await Promise.all([
        service.list({ ...query, statuses: [...ACTIVE_RESUMED_STATUSES] }),
        service.list({ ...query, undeliveredOnly: true }),
      ]);
      const rows = new Map<string, BackgroundTask>();
      for (const task of [...active.items, ...settled.items]) rows.set(task.taskId, task);
      return [...rows.values()]
        .sort((left, right) => right.createdAt - left.createdAt)
        .filter(isAnnounceableResumedRound)
        .map((task) => ({
          taskId: task.taskId,
          resumedFromTaskId: task.parentTaskId as string,
          childSessionId: task.metadata?.childSessionId as string,
          status: task.status,
          ...(task.description ? { description: task.description } : {}),
        }));
    },
    /**
     * Marks the rounds whose reminder is durable in the owner's history. Every
     * row is re-read first, so only this owner's own unmarked user-resumed
     * rounds are marked; one row that cannot be read or written is skipped and
     * stays announceable on the next Turn.
     */
    confirmResumedTaskReminders: async (input: {
      readonly sessionId: string;
      readonly taskIds: readonly string[];
    }) => {
      const announcedAtMs = nowMs();
      const confirmed: string[] = [];
      for (const taskId of input.taskIds) {
        try {
          const task = await service.get(taskId);
          if (!task || task.ownerSessionId !== input.sessionId) continue;
          if (!isAnnounceableResumedRound(task)) continue;
          await service.patch(taskId, { metadata: { [RESUMED_REMINDER_MARK]: announcedAtMs } });
          confirmed.push(taskId);
        } catch {
          // One unwritable row must not drop the rest of this confirmation.
        }
      }
      return confirmed;
    },
    confirmBackgroundTaskReads: async (input: {
      readonly sessionId: string;
      readonly taskIds: readonly string[];
    }) =>
      (await service.markDelivered(input.sessionId, [...input.taskIds])).map((task) => task.taskId),
  };
}
