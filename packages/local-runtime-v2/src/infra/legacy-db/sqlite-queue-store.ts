import type { LocalQueuedMessage } from '../conversation/queue-contracts.js';

import type { LocalRuntimeQueueStore } from './contracts.js';

import { withLocalRuntimeDb } from './db.js';

import { type DataDirInput, type DatabaseLike } from './database-contracts.js';

import {
  runInTransaction,
  cloneJson,
  type JsonRow,
  parseJson,
  normalizeTimestamp,
  stableMessageSuffix,
} from './sqlite-persistence-values.js';

interface QueueItemRow {
  data_json?: string;
}

export class SqliteLocalQueueStore implements LocalRuntimeQueueStore {
  constructor(private readonly dataDir: DataDirInput) {}

  async list(sessionId: string): Promise<LocalQueuedMessage[]> {
    return this.withDb((db) => {
      backfillQueueRowsIfNeeded(db, sessionId);
      return listQueueRows(db, sessionId);
    });
  }

  async replaceSession(sessionId: string, items: LocalQueuedMessage[]): Promise<void> {
    this.withDb((db) => {
      runInTransaction(db, () => {
        backfillQueueRowsIfNeededInTransaction(db, sessionId);
        replaceQueueRowsInTransaction(db, sessionId, cloneJson(items));
        markQueueRowsBackfilled(db, sessionId);
      });
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.withDb((db) => {
      db.prepare('DELETE FROM local_runtime_queues WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM local_runtime_queue_items WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM local_runtime_queue_row_migrations WHERE session_id = ?').run(
        sessionId,
      );
    });
  }

  private withDb<T>(fn: (db: DatabaseLike) => T): T {
    return withLocalRuntimeDb(this.dataDir, fn);
  }
}

function backfillQueueRowsIfNeeded(db: DatabaseLike, sessionId: string): void {
  runInTransaction(db, () => backfillQueueRowsIfNeededInTransaction(db, sessionId));
}

function backfillQueueRowsIfNeededInTransaction(db: DatabaseLike, sessionId: string): void {
  const row = db
    .prepare('SELECT 1 FROM local_runtime_queue_row_migrations WHERE session_id = ? LIMIT 1')
    .get(sessionId);
  if (row) return;
  const legacyQueue = readQueueBlob(db, sessionId);
  const currentQueue = listQueueRows(db, sessionId);
  replaceQueueRowsInTransaction(db, sessionId, [...legacyQueue, ...currentQueue]);
  markQueueRowsBackfilled(db, sessionId);
  clearLegacyQueueBlob(db, sessionId);
}

function readQueueBlob(db: DatabaseLike, sessionId: string): LocalQueuedMessage[] {
  const row = db
    .prepare('SELECT items_json FROM local_runtime_queues WHERE session_id = ?')
    .get(sessionId) as JsonRow | undefined;
  return parseJson<LocalQueuedMessage[]>(row?.items_json) ?? [];
}

function listQueueRows(db: DatabaseLike, sessionId: string): LocalQueuedMessage[] {
  const rows = db
    .prepare(
      `
      SELECT data_json
      FROM local_runtime_queue_items
      WHERE session_id = ?
      ORDER BY id ASC
    `,
    )
    .all(sessionId) as QueueItemRow[];
  return rows.flatMap(readQueueItemRow);
}

function replaceQueueRowsInTransaction(
  db: DatabaseLike,
  sessionId: string,
  items: LocalQueuedMessage[],
): void {
  db.prepare('DELETE FROM local_runtime_queue_items WHERE session_id = ?').run(sessionId);
  for (const item of items) {
    insertQueueRow(db, sessionId, item);
  }
}

function insertQueueRow(db: DatabaseLike, sessionId: string, item: LocalQueuedMessage): void {
  const normalized = normalizeQueueItem(item);
  db.prepare(
    `
    INSERT INTO local_runtime_queue_items (
      session_id,
      item_id,
      status,
      created_at_ms,
      data_json
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_id, item_id) DO UPDATE SET
      status = excluded.status,
      created_at_ms = excluded.created_at_ms,
      data_json = excluded.data_json
  `,
  ).run(
    sessionId,
    normalized.itemId,
    normalized.status,
    normalized.createdAtMs,
    normalized.dataJson,
  );
}

function markQueueRowsBackfilled(db: DatabaseLike, sessionId: string): void {
  db.prepare(
    `
    INSERT INTO local_runtime_queue_row_migrations (session_id, queue_rows_backfilled_at_ms)
    VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      queue_rows_backfilled_at_ms = excluded.queue_rows_backfilled_at_ms
  `,
  ).run(sessionId, Date.now());
}

function clearLegacyQueueBlob(db: DatabaseLike, sessionId: string): void {
  db.prepare('DELETE FROM local_runtime_queues WHERE session_id = ?').run(sessionId);
}

function normalizeQueueItem(item: LocalQueuedMessage): {
  itemId: string;
  status: string | null;
  createdAtMs: number;
  dataJson: string;
} {
  const record = item as LocalQueuedMessage & {
    itemId?: unknown;
    status?: unknown;
    createdAt?: unknown;
  };
  const itemId =
    typeof record.itemId === 'string' && record.itemId
      ? record.itemId
      : `queue-${normalizeTimestamp(record.createdAt)}-${stableMessageSuffix(record)}`;
  const createdAtMs = normalizeTimestamp(record.createdAt);
  const normalized = { ...record, itemId, createdAt: createdAtMs };
  return {
    itemId,
    status: typeof record.status === 'string' ? record.status : null,
    createdAtMs,
    dataJson: JSON.stringify(normalized),
  };
}

function readQueueItemRow(row: QueueItemRow): LocalQueuedMessage[] {
  const parsed = parseJson<LocalQueuedMessage>(row.data_json);
  return parsed ? [parsed] : [];
}
