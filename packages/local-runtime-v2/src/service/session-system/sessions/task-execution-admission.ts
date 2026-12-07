import { and, eq, inArray } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import { decodeSessionRow } from './repo/drizzle/codec.js';
import { isTaskSession } from './repo/drizzle/normalization.js';

/**
 * Narrow Session ownership facts used by execution-admission policies.
 *
 * Classification deliberately goes through the persisted Session decoder so
 * pre-session-kind Task rows retain the same legacy-purpose behavior as the
 * rest of SessionSystem.
 */
export interface TaskExecutionAdmissionCapability {
  taskParentIdInTransaction(db: AppDb, sessionId: string): string | undefined;
  taskChildrenForCandidatesInTransaction(
    db: AppDb,
    candidateSessionIds: readonly string[],
  ): readonly TaskExecutionChild[];
  taskChildrenForCandidates(
    candidateSessionIds: readonly string[],
  ): Promise<readonly TaskExecutionChild[]>;
  taskChildIdsForCandidatesInTransaction(
    db: AppDb,
    input: {
      readonly parentSessionId: string;
      readonly candidateSessionIds: readonly string[];
    },
  ): readonly string[];
  taskSiblingIdsForCandidates(
    sessionId: string,
    candidateSessionIds: readonly string[],
  ): Promise<readonly string[]>;
}

export interface CreateTaskExecutionAdmissionCapabilityOptions {
  readonly db: AppDb;
}

export interface TaskExecutionChild {
  readonly sessionId: string;
  readonly parentSessionId: string;
}

export function createTaskExecutionAdmissionCapability(
  options: CreateTaskExecutionAdmissionCapabilityOptions,
): TaskExecutionAdmissionCapability {
  const taskParentIdInTransaction = (db: AppDb, sessionId: string): string | undefined => {
    const row = db
      .select()
      .from(sessions)
      .where(and(eq(sessions.sessionId, sessionId), eq(sessions.columnarVersion, 3)))
      .get();
    if (!row) return undefined;
    const session = decodeSessionRow(row);
    return isTaskSession(session) ? (session.parentSessionId ?? undefined) : undefined;
  };

  const taskChildrenForCandidatesInTransaction = (
    db: AppDb,
    candidateSessionIds: readonly string[],
  ): readonly TaskExecutionChild[] => {
    const candidateIds = [...new Set(candidateSessionIds)];
    const matching: TaskExecutionChild[] = [];
    for (const ids of chunks(candidateIds, SQLITE_BINDING_BATCH_SIZE)) {
      const rows = db
        .select()
        .from(sessions)
        .where(and(eq(sessions.columnarVersion, 3), inArray(sessions.sessionId, ids)))
        .all()
        .map(decodeSessionRow);
      for (const session of rows) {
        if (!isTaskSession(session) || !session.parentSessionId) continue;
        matching.push({ sessionId: session.sessionId, parentSessionId: session.parentSessionId });
      }
    }
    return matching;
  };

  const taskChildIdsForCandidatesInTransaction = (
    db: AppDb,
    input: {
      readonly parentSessionId: string;
      readonly candidateSessionIds: readonly string[];
    },
  ): readonly string[] => {
    return taskChildrenForCandidatesInTransaction(db, input.candidateSessionIds)
      .filter((child) => child.parentSessionId === input.parentSessionId)
      .map((child) => child.sessionId);
  };

  return {
    taskParentIdInTransaction,
    taskChildrenForCandidatesInTransaction,
    taskChildrenForCandidates: async (candidateSessionIds) =>
      taskChildrenForCandidatesInTransaction(options.db, candidateSessionIds),
    taskChildIdsForCandidatesInTransaction,
    taskSiblingIdsForCandidates: async (sessionId, candidateSessionIds) => {
      const parentSessionId = taskParentIdInTransaction(options.db, sessionId);
      if (!parentSessionId) return [];
      return taskChildIdsForCandidatesInTransaction(options.db, {
        parentSessionId,
        candidateSessionIds,
      }).filter((candidateSessionId) => candidateSessionId !== sessionId);
    },
  };
}

const SQLITE_BINDING_BATCH_SIZE = 500;

function* chunks<T>(values: readonly T[], size: number): Iterable<readonly T[]> {
  for (let start = 0; start < values.length; start += size) {
    yield values.slice(start, start + size);
  }
}
