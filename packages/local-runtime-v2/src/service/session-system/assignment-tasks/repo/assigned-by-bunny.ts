import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';

import type { BunnyDb } from '../../../../infra/db/bunny-store.js';
import {
  bunnyAssignmentTasks,
  bunnySpaces,
  bunnySpaceSessions,
} from '../../../../infra/db/schema/bunny-store.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
import type { SessionAssignment } from './contract.js';

const ID_CHUNK = 500;

/**
 * The one definition of "Bunny assigned this task": the task graph records
 * Bunny as its assigner. Ownership of whole Session trees (Bunny's own
 * Sessions, its Cron runs and their descendants) is a different question.
 */
export function isAssignedByBunny<T extends Pick<SessionAssignment, 'assignerAgentName'>>(
  assignment: T | null | undefined,
): assignment is T {
  return assignment?.assignerAgentName === BUNNY_AGENT_NAME;
}

/**
 * Sessions whose task Bunny assigned, read from the Bunny store. Not filtered by
 * Session existence: shared-database queries match them against live rows.
 */
export function readBunnyAssignedSessionIds(db: BunnyDb): string[] {
  return db
    .select({ sessionId: bunnyAssignmentTasks.sessionId })
    .from(bunnyAssignmentTasks)
    .where(eq(bunnyAssignmentTasks.assignerAgentName, BUNNY_AGENT_NAME))
    .all()
    .map((row) => row.sessionId);
}

/** Assigner agent per Session that has a task; every task when `sessionIds` is omitted. */
export function readAssignerBySession(
  db: BunnyDb,
  sessionIds?: readonly string[],
): ReadonlyMap<string, string> {
  const select = (ids?: string[]) =>
    db
      .select({
        sessionId: bunnyAssignmentTasks.sessionId,
        assigner: bunnyAssignmentTasks.assignerAgentName,
      })
      .from(bunnyAssignmentTasks)
      .where(ids ? inArray(bunnyAssignmentTasks.sessionId, ids) : undefined)
      .all();
  const unique = sessionIds ? [...new Set(sessionIds)] : undefined;
  const rows = unique
    ? Array.from({ length: Math.ceil(unique.length / ID_CHUNK) }, (_, index) =>
        select(unique.slice(index * ID_CHUNK, (index + 1) * ID_CHUNK)),
      ).flat()
    : select();
  return new Map(rows.map((row) => [row.sessionId, row.assigner]));
}

/**
 * {@link isAssignedByBunny} for shared-database queries over `sessions`. Tasks
 * live in the Bunny store, a different SQLite file, so the caller reads the
 * assigned ids there ({@link readBunnyAssignedSessionIds}) and hands them over
 * as one JSON array parameter.
 */
export function readDeletedSpaceTaskSessionIds(db: BunnyDb): Set<string> {
  const deletedSpaces = new Set(
    db
      .select({ id: bunnySpaces.id })
      .from(bunnySpaces)
      .where(isNotNull(bunnySpaces.deletedAtMs))
      .all()
      .map((row) => row.id),
  );
  if (deletedSpaces.size === 0) return new Set();
  return new Set(
    db
      .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
      .from(bunnySpaceSessions)
      .all()
      .filter((row) => deletedSpaces.has(row.spaceId))
      .map((row) => row.sessionId),
  );
}

export function assignedByBunnyCondition(bunnyAssignedSessionIds: readonly string[]): SQL {
  return sql`${sessions.sessionId} in (select value from json_each(${JSON.stringify(bunnyAssignedSessionIds)}))`;
}
