import { count, inArray } from 'drizzle-orm';
import type { AppDb } from '../../../../infra/db/client.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';

/** Rows per main-database existence query, matching the assignment repository's chunk. */
const SESSION_ORPHAN_CHUNK = 500;

/**
 * When the main database may not hold every Session, a missing Session proves nothing, so the
 * Bunny store keeps its rows: a rebuilt or degraded main database must never empty it.
 */
export interface SessionOrphanGuard {
  /** Main database ran in safe-mode or with quarantined migrations this boot. */
  readonly mainDatabaseSafeMode: boolean;
  /** False for a quarantined clone, which skips startup recovery of persisted state. */
  readonly persistedStateRecovered: boolean;
}

export type SessionOrphanSweepOutcome =
  | {
      readonly status: 'swept';
      readonly checked: number;
      readonly orphans: number;
      readonly deleted: number;
    }
  | { readonly status: 'skipped'; readonly reason: 'safe-mode' | 'not-recovered' | 'no-sessions' };

/** Which Session ids the main database still holds, read without decoding records. */
export interface MainSessionIndex {
  count(): Promise<number>;
  existing(sessionIds: readonly string[]): Promise<ReadonlySet<string>>;
}

/** Rows in the Bunny store keyed by a main-database Session id. */
export interface SessionOwnedRows {
  listSessionIds(): Promise<readonly string[]>;
  deleteForSessions(sessionIds: readonly string[]): Promise<number>;
}

export function createMainSessionIndex(db: AppDb): MainSessionIndex {
  return {
    count: async () => db.select({ total: count() }).from(sessions).get()?.total ?? 0,
    existing: async (sessionIds) =>
      new Set(
        db
          .select({ sessionId: sessions.sessionId })
          .from(sessions)
          .where(inArray(sessions.sessionId, [...sessionIds]))
          .all()
          .map((row) => row.sessionId),
      ),
  };
}

/**
 * Deletes Bunny-store rows whose Session is gone from the main database. The two stores share
 * no foreign key, so this is the startup backstop for a deletion that stopped half-way. Reads
 * the Bunny store, then the main database, then writes the Bunny store; no transaction spans
 * both. Every guard is checked before anything is read.
 */
export async function sweepSessionOrphans(input: {
  readonly guard: SessionOrphanGuard;
  readonly sessions: MainSessionIndex;
  readonly rows: SessionOwnedRows;
  readonly chunkSize?: number;
}): Promise<SessionOrphanSweepOutcome> {
  if (!input.guard.persistedStateRecovered) return { status: 'skipped', reason: 'not-recovered' };
  if (input.guard.mainDatabaseSafeMode) return { status: 'skipped', reason: 'safe-mode' };
  if ((await input.sessions.count()) === 0) return { status: 'skipped', reason: 'no-sessions' };
  const ids = [...new Set(await input.rows.listSessionIds())];
  const chunkSize = Math.max(1, input.chunkSize ?? SESSION_ORPHAN_CHUNK);
  let orphans = 0;
  let deleted = 0;
  for (let index = 0; index < ids.length; index += chunkSize) {
    const chunk = ids.slice(index, index + chunkSize);
    const existing = await input.sessions.existing(chunk);
    const missing = chunk.filter((sessionId) => !existing.has(sessionId));
    if (missing.length === 0) continue;
    orphans += missing.length;
    deleted += await input.rows.deleteForSessions(missing);
  }
  return { status: 'swept', checked: ids.length, orphans, deleted };
}
