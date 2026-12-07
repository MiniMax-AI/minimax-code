import { and, count, eq, inArray } from 'drizzle-orm';

import type { BunnyDb, BunnyTx } from '../../../../infra/db/bunny-store.js';
import {
  bunnyAssignmentTaskEvents,
  bunnyAssignmentTasks,
} from '../../../../infra/db/schema/bunny-store.js';

/**
 * The task graph's part of resetting one assigner's work: the tasks that assigner recorded
 * and their events. Tasks other assigners recorded are never counted, deleted or cleared.
 * Deletes join the caller's Bunny-store transaction; events go with their task rows by
 * cascade. The caller reloads the repository's assigner index after the transaction commits.
 */
export interface AssignerTasks {
  /** Sessions with a task this assigner recorded, optionally limited to `among`. */
  sessionIds(among?: readonly string[]): string[];
  /** Events of this assigner's tasks. */
  eventCount(db?: BunnyDb | BunnyTx): number;
  /** Deletes every task this assigner recorded; returns how many went. */
  clear(tx: BunnyTx): number;
  /** Deletes this assigner's tasks of these Sessions; returns how many tasks and events went. */
  clearSessions(tx: BunnyTx, sessionIds: readonly string[]): { tasks: number; events: number };
}

export function createAssignerTasks(bunny: BunnyDb, assignerAgentName: string): AssignerTasks {
  const assigned = eq(bunnyAssignmentTasks.assignerAgentName, assignerAgentName);
  return {
    sessionIds: (among) =>
      bunny
        .select({ sessionId: bunnyAssignmentTasks.sessionId })
        .from(bunnyAssignmentTasks)
        .where(
          among ? and(assigned, inArray(bunnyAssignmentTasks.sessionId, [...among])) : assigned,
        )
        .all()
        .map((row) => row.sessionId),
    eventCount: (db = bunny) => {
      const tasks = db
        .select({ taskId: bunnyAssignmentTasks.taskId })
        .from(bunnyAssignmentTasks)
        .where(assigned);
      return (
        db
          .select({ value: count() })
          .from(bunnyAssignmentTaskEvents)
          .where(inArray(bunnyAssignmentTaskEvents.taskId, tasks))
          .get()?.value ?? 0
      );
    },
    clear: (tx) => tx.delete(bunnyAssignmentTasks).where(assigned).run().changes,
    clearSessions: (tx, sessionIds) => {
      const taskIds = sessionIds.length
        ? tx
            .select({ taskId: bunnyAssignmentTasks.taskId })
            .from(bunnyAssignmentTasks)
            .where(and(assigned, inArray(bunnyAssignmentTasks.sessionId, [...sessionIds])))
            .all()
            .map((row) => row.taskId)
        : [];
      if (!taskIds.length) return { tasks: 0, events: 0 };
      const events =
        tx
          .select({ value: count() })
          .from(bunnyAssignmentTaskEvents)
          .where(inArray(bunnyAssignmentTaskEvents.taskId, taskIds))
          .get()?.value ?? 0;
      const tasks = tx
        .delete(bunnyAssignmentTasks)
        .where(inArray(bunnyAssignmentTasks.taskId, taskIds))
        .run().changes;
      return { tasks, events };
    },
  };
}
