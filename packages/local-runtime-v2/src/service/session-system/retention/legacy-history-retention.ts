import { readSessionHistoryManifestIdentity } from '../messages/history/session-history-paths.js';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { and, asc, eq, exists, gt, isNotNull, lte, or, sql } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import {
  fileHistoryMigrations,
  legacyPiHistoryRows,
} from '../../../infra/db/schema/legacy-session.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import {
  DAY_MS,
  type AgeRetentionPolicy,
  type StorageRetentionOutcome,
  type StorageRetentionRunControls,
} from '../../../infra/storage-retention/index.js';
import {
  resolveSessionHistoryPathsFromRelativeDir,
  type SessionHistoryPaths,
} from '../messages/history/session-history-paths.js';

/** Files the released v1 writers kept in a Session directory before canonical history. */
const LEGACY_HISTORY_FILES = new Set(['ledger.jsonl', 'snapshot.json', 'display.jsonl']);
const PI_HISTORY_ROWS_TABLE = 'local_runtime_pi_history_rows';
const MAX_SESSIONS_PER_RUN = 10_000;
const CANDIDATE_PAGE_SIZE = 500;
/**
 * Canonical history writes a Session's checkpoint while it creates the Session, within seconds.
 * A checkpoint written later than this belongs to a Session that existed before canonical
 * history, the only kind that can hold legacy copies.
 */
const CANONICAL_CHECKPOINT_DELAY_MS = 60_000;

interface LegacyHistoryCandidate {
  readonly sessionId: string;
  readonly migratedAtMs: number;
  readonly messageCount: number;
  readonly createdAtMs: number | null;
  readonly historyRelativeDir: string | null;
}

interface Removed {
  readonly entries: number;
  readonly bytes: number;
}

const NOTHING: Removed = { entries: 0, bytes: 0 };

/**
 * Retires the pre-canonical copies of a Session's history once its migration checkpoint is old
 * enough. Every release since v3.0.61 reads a checkpointed Session only from messages.jsonl, so the
 * legacy files and Pi rows have no reader left. A Session is only touched when its directory is
 * bound, its manifest matches and messages.jsonl exists, and is not empty when the migration
 * wrote messages; the checkpoint, the row-migration marker, the message blob and v2/chats copies
 * are kept. Sessions created with canonical history are never inspected, so each start only
 * looks at the fixed set of older Sessions that were migrated.
 */
export function createLegacyHistoryRetentionPolicy(options: {
  readonly db: AppDb;
  readonly dataDir: string;
}): AgeRetentionPolicy {
  return {
    name: 'legacy_history',
    retention: { kind: 'age', setting: 'legacyHistoryDays', defaultValue: 30, unitMs: DAY_MS },
    maxEntries: MAX_SESSIONS_PER_RUN,
    run: (controls) => retireLegacyHistory(options, controls),
  };
}

async function retireLegacyHistory(
  options: { readonly db: AppDb; readonly dataDir: string },
  controls: StorageRetentionRunControls & { readonly cutoffMs: number },
): Promise<StorageRetentionOutcome> {
  const piRows = createPiHistoryRows(options.db);
  const withPiRows = piRows.tableExists();
  let deletedEntries = 0;
  let deletedBytes = 0;
  let after: LegacyHistoryCandidate | undefined;
  for (;;) {
    const page = selectCandidates(options.db, controls.cutoffMs, withPiRows, after);
    for (const candidate of page) {
      if (!controls.consumeEntry()) return { deletedEntries, deletedBytes, truncated: true };
      const removed = await retireSession(options.dataDir, candidate, piRows);
      deletedEntries += removed.entries;
      deletedBytes += removed.bytes;
    }
    if (page.length < CANDIDATE_PAGE_SIZE) return { deletedEntries, deletedBytes };
    after = page.at(-1);
  }
}

/**
 * One page of checkpoints migrated before the cutoff, oldest first, after `after`. Only Sessions
 * that can still hold legacy copies qualify: the checkpoint came after the Session existed, or Pi
 * rows of the Session remain.
 */
function selectCandidates(
  db: AppDb,
  cutoffMs: number,
  withPiRows: boolean,
  after: LegacyHistoryCandidate | undefined,
): LegacyHistoryCandidate[] {
  const migratedAt = fileHistoryMigrations.migratedAtMs;
  const sessionId = fileHistoryMigrations.sessionId;
  return db
    .select({
      sessionId: sessions.sessionId,
      migratedAtMs: migratedAt,
      messageCount: fileHistoryMigrations.messageCount,
      createdAtMs: sessions.createdAtMs,
      historyRelativeDir: sessions.historyRelativeDir,
    })
    .from(fileHistoryMigrations)
    .innerJoin(sessions, eq(sessions.sessionId, sessionId))
    .where(
      and(
        lte(migratedAt, cutoffMs),
        isNotNull(sessions.historyRelativeDir),
        or(
          gt(migratedAt, sql`${sessions.createdAtMs} + ${CANONICAL_CHECKPOINT_DELAY_MS}`),
          withPiRows
            ? exists(
                db
                  .select({ id: legacyPiHistoryRows.id })
                  .from(legacyPiHistoryRows)
                  .where(eq(legacyPiHistoryRows.sessionId, sessionId)),
              )
            : undefined,
        ),
        after
          ? or(
              gt(migratedAt, after.migratedAtMs),
              and(eq(migratedAt, after.migratedAtMs), gt(sessionId, after.sessionId)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(migratedAt), asc(sessionId))
    .limit(CANDIDATE_PAGE_SIZE)
    .all();
}

async function retireSession(
  dataDir: string,
  candidate: LegacyHistoryCandidate,
  piRows: PiHistoryRows,
): Promise<Removed> {
  const paths = resolveCandidatePaths(dataDir, candidate);
  if (!paths || !(await isPlainDirectory(paths.sessionDir))) return NOTHING;
  const legacyFiles = await listLegacyFiles(paths.sessionDir);
  const hasRows = piRows.has(candidate.sessionId);
  if (legacyFiles.length === 0 && !hasRows) return NOTHING;
  if (!(await holdsCanonicalHistory(paths.messages, candidate.messageCount))) return NOTHING;
  if (!(await manifestMatches(paths.manifest, candidate))) return NOTHING;
  let entries = 0;
  let bytes = 0;
  for (const name of legacyFiles) {
    const removed = await removeRegularFile(join(paths.sessionDir, name));
    entries += removed.entries;
    bytes += removed.bytes;
  }
  if (hasRows) {
    const removed = piRows.delete(candidate.sessionId);
    entries += removed.entries;
    bytes += removed.bytes;
  }
  return { entries, bytes };
}

function resolveCandidatePaths(
  dataDir: string,
  candidate: LegacyHistoryCandidate,
): SessionHistoryPaths | undefined {
  if (candidate.historyRelativeDir === null || candidate.createdAtMs === null) return undefined;
  try {
    return resolveSessionHistoryPathsFromRelativeDir(dataDir, candidate.historyRelativeDir);
  } catch {
    return undefined;
  }
}

async function listLegacyFiles(sessionDir: string): Promise<string[]> {
  try {
    const entries = await readdir(sessionDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && LEGACY_HISTORY_FILES.has(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function manifestMatches(
  manifestPath: string,
  candidate: LegacyHistoryCandidate,
): Promise<boolean> {
  const identity = await readSessionHistoryManifestIdentity(manifestPath);
  return (
    identity?.sessionId === candidate.sessionId && identity.createdAtMs === candidate.createdAtMs
  );
}

async function removeRegularFile(path: string): Promise<Removed> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return NOTHING;
    await rm(path, { force: true, maxRetries: 3 });
    return { entries: 1, bytes: info.size };
  } catch {
    // Busy or unreadable files stay for the next start.
    return NOTHING;
  }
}

async function isPlainDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

/** The legacy copies are the last backup when messages.jsonl lost the messages it was given. */
async function holdsCanonicalHistory(path: string, migratedMessages: number): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isFile() && (migratedMessages === 0 || info.size > 0);
  } catch {
    return false;
  }
}

interface PiHistoryRows {
  tableExists(): boolean;
  has(sessionId: string): boolean;
  delete(sessionId: string): Removed;
}

/** `local_runtime_pi_history_rows` only exists in data directories that once had Pi rows. */
function createPiHistoryRows(db: AppDb): PiHistoryRows {
  return {
    tableExists() {
      try {
        db.select({ id: legacyPiHistoryRows.id }).from(legacyPiHistoryRows).limit(1).get();
        return true;
      } catch (error) {
        if (isMissingPiHistoryTable(error)) return false;
        throw error;
      }
    },
    has(sessionId) {
      try {
        return (
          db
            .select({ id: legacyPiHistoryRows.id })
            .from(legacyPiHistoryRows)
            .where(eq(legacyPiHistoryRows.sessionId, sessionId))
            .limit(1)
            .get() !== undefined
        );
      } catch (error) {
        if (isMissingPiHistoryTable(error)) return false;
        throw error;
      }
    },
    delete(sessionId) {
      return db.transaction((tx) => {
        const totals = tx
          .select({
            rows: sql<number>`count(*)`,
            bytes: sql<number>`coalesce(sum(length(cast(${legacyPiHistoryRows.dataJson} as blob))), 0)`,
          })
          .from(legacyPiHistoryRows)
          .where(eq(legacyPiHistoryRows.sessionId, sessionId))
          .get();
        tx.delete(legacyPiHistoryRows).where(eq(legacyPiHistoryRows.sessionId, sessionId)).run();
        return { entries: totals?.rows ?? 0, bytes: totals?.bytes ?? 0 };
      });
    },
  };
}

function isMissingPiHistoryTable(error: unknown): boolean {
  return error instanceof Error && error.message === `no such table: ${PI_HISTORY_ROWS_TABLE}`;
}
