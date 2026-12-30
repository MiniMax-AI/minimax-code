import { and, asc, eq, inArray } from 'drizzle-orm';

import type { BunnyDb, BunnyTx } from '../../../../../infra/db/bunny-store.js';
import {
  bunnyAssignmentTaskEvents as assignmentTaskEvents,
  bunnyAssignmentTasks as assignmentTasks,
} from '../../../../../infra/db/schema/bunny-store.js';
import {
  PROJECTED_EVENT_TYPES,
  decodeAssignmentTask,
  projectTaskFacts,
  type AssignmentTaskRow,
  type ProjectedTaskFacts,
} from '../codec.js';
import type { AssignedSessionTask, SessionAssignment } from '../contract.js';
import { chunks } from './chunks.js';

type BunnyDbOrTx = BunnyDb | BunnyTx;

export function selectTask(db: BunnyDbOrTx, sessionId: string): AssignmentTaskRow | undefined {
  return db.select().from(assignmentTasks).where(eq(assignmentTasks.sessionId, sessionId)).get();
}

export function readFacts(db: BunnyDbOrTx, taskId: string): ProjectedTaskFacts {
  return projectTaskFacts(projectedEvents(db, [taskId]));
}

export function readOne(db: BunnyDbOrTx, sessionId: string): SessionAssignment | undefined {
  const row = selectTask(db, sessionId);
  return row ? decodeAssignmentTask(row, readFacts(db, row.taskId)) : undefined;
}

function projectedEvents(db: BunnyDbOrTx, taskIds: readonly string[]) {
  const events: { taskId: string; type: string; payload: Record<string, unknown> }[] = [];
  for (const chunk of chunks(taskIds)) {
    events.push(
      ...db
        .select({
          taskId: assignmentTaskEvents.taskId,
          type: assignmentTaskEvents.type,
          payload: assignmentTaskEvents.payload,
          seq: assignmentTaskEvents.seq,
        })
        .from(assignmentTaskEvents)
        .where(
          and(
            inArray(assignmentTaskEvents.taskId, chunk),
            inArray(assignmentTaskEvents.type, [...PROJECTED_EVENT_TYPES]),
          ),
        )
        .orderBy(asc(assignmentTaskEvents.seq))
        .all(),
    );
  }
  return events;
}

export function decodeRows(
  db: BunnyDbOrTx,
  rows: readonly AssignmentTaskRow[],
): AssignedSessionTask[] {
  if (!rows.length) return [];
  const byTask = new Map<string, { type: string; payload: Record<string, unknown> }[]>();
  for (const event of projectedEvents(
    db,
    rows.map((row) => row.taskId),
  )) {
    const list = byTask.get(event.taskId) ?? [];
    list.push(event);
    byTask.set(event.taskId, list);
  }
  return rows.map((row) => ({
    sessionId: row.sessionId,
    assignment: decodeAssignmentTask(row, projectTaskFacts(byTask.get(row.taskId) ?? [])),
  }));
}
