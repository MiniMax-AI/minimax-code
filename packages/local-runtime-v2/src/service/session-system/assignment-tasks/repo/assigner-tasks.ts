import { and, count, eq, inArray, like, sql } from 'drizzle-orm';

import type { BunnyDb, BunnyTx } from '../../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../../infra/db/client.js';
import {
  bunnyAssignmentTaskEvents,
  bunnyAssignmentTasks,
  bunnySpaceSessions,
} from '../../../../infra/db/schema/bunny-store.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
import type {
  AssignmentTaskDevFixtures,
  AssignmentTaskDevPatch,
  AssignmentTaskDevSeed,
} from './contract.js';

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

function toDevTaskInsertValues(
  item: AssignmentTaskDevSeed,
  createdAtMs: number,
  updatedAtMs: number,
) {
  return {
    taskId: item.taskId,
    sessionId: item.sessionId,
    assignerSessionId: item.assignerSessionId,
    assignerAgentName: item.assignerAgentName ?? 'bunny',
    via: item.via ?? 'create',
    depth: item.depth ?? 1,
    reportBack: item.reportBack !== false,
    assignedAtMs: item.assignedAtMs,
    goal: item.goal ?? null,
    userWords: item.userWords ?? null,
    completionState: item.completionState ?? null,
    completionBy: item.completionBy ?? null,
    completionSummary: item.completionSummary ?? null,
    completionAtMs: item.completionAtMs ?? null,
    createdAtMs,
    updatedAtMs,
  };
}

function seedDevSessionRow(
  sessionsDb: AppDb,
  item: AssignmentTaskDevSeed,
  createdAtMs: number,
  updatedAtMs: number,
): void {
  const row = item.createSessionRow;
  if (!row) return;
  sessionsDb
    .insert(sessions)
    .values({
      sessionId: item.sessionId,
      recordJson: '{}',
      updatedAtMs,
      agentName: 'mavis',
      status: row.status ?? 'idle',
      visibility: 'visible',
      title: row.title,
      ...(row.workspaceDir ? { workspaceDir: row.workspaceDir } : {}),
      createdAtMs,
    })
    .onConflictDoNothing()
    .run();
}

export function createAssignmentTaskDevFixtures(deps: {
  readonly getDb: () => BunnyDb;
  readonly getSessionsDb: () => AppDb;
  readonly reloadAssigners: () => void;
}): AssignmentTaskDevFixtures {
  return {
    rewindTimestamps(deltaMs: number): void {
      const db = deps.getDb();
      db.update(bunnyAssignmentTasks)
        .set({
          createdAtMs: sql`MAX(1, ${bunnyAssignmentTasks.createdAtMs} - ${deltaMs})`,
          assignedAtMs: sql`MAX(1, ${bunnyAssignmentTasks.assignedAtMs} - ${deltaMs})`,
          updatedAtMs: sql`MAX(1, ${bunnyAssignmentTasks.updatedAtMs} - ${deltaMs})`,
          completionAtMs: sql`CASE WHEN ${bunnyAssignmentTasks.completionAtMs} IS NOT NULL THEN MAX(1, ${bunnyAssignmentTasks.completionAtMs} - ${deltaMs}) ELSE NULL END`,
        })
        .run();
      db.update(bunnyAssignmentTaskEvents)
        .set({
          createdAtMs: sql`MAX(1, ${bunnyAssignmentTaskEvents.createdAtMs} - ${deltaMs})`,
        })
        .run();
    },

    upsertTask(item: AssignmentTaskDevSeed): void {
      const db = deps.getDb();
      const createdAtMs = item.createdAtMs ?? item.assignedAtMs;
      const updatedAtMs = Math.max(
        createdAtMs,
        item.updatedAtMs ?? item.completionAtMs ?? item.assignedAtMs,
      );
      seedDevSessionRow(deps.getSessionsDb(), item, createdAtMs, updatedAtMs);
      const values = toDevTaskInsertValues(item, createdAtMs, updatedAtMs);
      db.insert(bunnyAssignmentTasks)
        .values(values)
        .onConflictDoUpdate({
          target: bunnyAssignmentTasks.taskId,
          set: {
            completionState: values.completionState,
            completionBy: values.completionBy,
            completionSummary: values.completionSummary,
            completionAtMs: values.completionAtMs,
            updatedAtMs,
          },
        })
        .run();
      if (item.spaceId) {
        db.insert(bunnySpaceSessions)
          .values({
            sessionId: item.sessionId,
            spaceId: item.spaceId,
            createdAtMs,
          })
          .onConflictDoUpdate({
            target: bunnySpaceSessions.sessionId,
            set: { spaceId: item.spaceId, createdAtMs },
          })
          .run();
      }
      deps.reloadAssigners();
    },

    patchTask(patch: AssignmentTaskDevPatch): void {
      const updateSet: Record<string, unknown> = {};
      if (patch.completionState !== undefined) updateSet['completionState'] = patch.completionState;
      if (patch.completionBy !== undefined) updateSet['completionBy'] = patch.completionBy;
      if (patch.completionSummary !== undefined)
        updateSet['completionSummary'] = patch.completionSummary;
      if (patch.completionAtMs !== undefined) updateSet['completionAtMs'] = patch.completionAtMs;
      if (patch.updatedAtMs !== undefined) updateSet['updatedAtMs'] = patch.updatedAtMs;
      if (Object.keys(updateSet).length === 0) return;
      const db = deps.getDb();
      if (patch.sessionId) {
        db.update(bunnyAssignmentTasks)
          .set(updateSet)
          .where(eq(bunnyAssignmentTasks.sessionId, patch.sessionId))
          .run();
      } else if (patch.sessionIdPrefix) {
        db.update(bunnyAssignmentTasks)
          .set(updateSet)
          .where(like(bunnyAssignmentTasks.sessionId, `${patch.sessionIdPrefix}%`))
          .run();
      }
    },
  };
}
