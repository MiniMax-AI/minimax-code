import type { AgentMessage as PiAgentMessage } from '@earendil-works/pi-agent-core';

import type { AgentMessage } from '@mavis/agent-core/protocol/agent-message';

import type { LocalRuntimeMessageStore } from './contracts.js';

import { withLocalRuntimeDb } from './db.js';

import { type DataDirInput, type DatabaseLike } from './database-contracts.js';

import {
  advanceSessionAssetIndexStateInTransaction,
  clearSessionAssetRowsInTransaction,
  deleteSessionAssetDataInTransaction,
  deleteSessionAssetRowsForMessagesInTransaction,
  extractLegacyMessageText,
  indexDisplayMessageAssetsInTransaction,
  initSessionAssetIndexStateInTransaction,
  markSessionAssetIndexReadyInTransaction,
  rebuildSessionAssetsInTransaction,
} from './session-assets-session-asset-index.js';

import {
  runInTransaction,
  cloneJson,
  parseJson,
  normalizeTimestamp,
  stableMessageSuffix,
} from './sqlite-persistence-values.js';

interface MessageRow {
  id?: number;
  data_json?: string;
}

interface PiHistoryRow {
  data_json?: string;
}

export class SqliteLocalMessageStore implements LocalRuntimeMessageStore {
  constructor(private readonly dataDir: DataDirInput) {}

  async initSession(sessionId: string): Promise<void> {
    // Seed a ready/empty asset index state so subsequent hooked writes keep
    // the session asset index current without a lazy full scan.
    this.withDb((db) => {
      initSessionAssetIndexStateInTransaction(db, sessionId);
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.withDb((db) => {
      db.prepare('DELETE FROM local_runtime_messages WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM local_runtime_message_rows WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM local_runtime_message_row_migrations WHERE session_id = ?').run(
        sessionId,
      );
      db.prepare('DELETE FROM local_runtime_pi_history_rows WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM local_runtime_pi_history_row_migrations WHERE session_id = ?').run(
        sessionId,
      );
      deleteSessionAssetDataInTransaction(db, sessionId);
    });
  }

  async getDisplayMessages(sessionId: string): Promise<AgentMessage[]> {
    return (await this.listDisplayMessages(sessionId)).messages;
  }

  async listDisplayMessages(
    sessionId: string,
    opts?: { limit?: number; before?: string },
  ): Promise<{ messages: AgentMessage[]; nextCursor?: string; hasMore?: boolean }> {
    return this.withDb((db) => {
      backfillDisplayMessageRowsIfNeeded(db, sessionId);
      return listDisplayMessageRows(db, sessionId, opts);
    });
  }

  async listRecentDisplayMessages(
    sessionId: string,
    opts: { limit: number; role?: string; excludePermissionResponses?: boolean },
  ): Promise<AgentMessage[]> {
    return this.withDb((db) => {
      backfillDisplayMessageRowsIfNeeded(db, sessionId);
      return listRecentDisplayMessageRows(db, sessionId, opts);
    });
  }

  async setDisplayMessages(sessionId: string, messages: AgentMessage[]): Promise<void> {
    this.withDb((db) => {
      runInTransaction(db, () => {
        replaceDisplayMessageRowsInTransaction(db, sessionId, cloneJson(messages));
        markDisplayMessageRowsBackfilled(db, sessionId);
        clearLegacyDisplayMessagesBlob(db, sessionId);
        rebuildSessionAssetsInTransaction(db, sessionId);
      });
    });
  }

  async upsertDisplayMessage(sessionId: string, message: AgentMessage): Promise<void> {
    this.withDb((db) => {
      runInTransaction(db, () => {
        backfillDisplayMessageRowsIfNeededInTransaction(db, sessionId);
        const normalized = upsertDisplayMessageRow(db, sessionId, cloneJson(message));
        indexDisplayMessageAssetsInTransaction(db, sessionId, {
          msgId: normalized.msgId,
          role: normalized.role,
          createdAtMs: normalized.createdAtMs,
          msgContent: extractLegacyMessageText(message),
        });
        advanceSessionAssetIndexStateInTransaction(db, sessionId);
      });
    });
  }

  async appendDisplayMessages(
    sessionId: string,
    messages: AgentMessage[],
    opts?: { replaceExisting?: boolean },
  ): Promise<void> {
    if (messages.length === 0) {
      // A `replaceExisting` first batch that happens to be empty must still
      // clear the session so the streamed import can produce an empty result
      // without leaking stale rows.
      if (opts?.replaceExisting) {
        this.withDb((db) => {
          runInTransaction(db, () => {
            replaceDisplayMessageRowsInTransaction(db, sessionId, []);
            markDisplayMessageRowsBackfilled(db, sessionId);
            clearLegacyDisplayMessagesBlob(db, sessionId);
            rebuildSessionAssetsInTransaction(db, sessionId);
          });
        });
      }
      return;
    }
    this.withDb((db) => {
      runInTransaction(db, () => {
        const replaceExisting = opts?.replaceExisting === true;
        if (replaceExisting) {
          db.prepare('DELETE FROM local_runtime_message_rows WHERE session_id = ?').run(sessionId);
          clearSessionAssetRowsInTransaction(db, sessionId);
        } else {
          backfillDisplayMessageRowsIfNeededInTransaction(db, sessionId);
        }
        for (const message of messages) {
          const normalized = upsertDisplayMessageRow(db, sessionId, message);
          indexDisplayMessageAssetsInTransaction(db, sessionId, {
            msgId: normalized.msgId,
            role: normalized.role,
            createdAtMs: normalized.createdAtMs,
            msgContent: extractLegacyMessageText(message),
          });
        }
        // Match `setDisplayMessages` bookkeeping so a streamed import ends in the
        // exact same persisted state as a single full write: the rows are
        // authoritative (backfilled), the legacy display blob is dropped, and
        // the derived session-asset index is advanced. These are idempotent, so
        // running them on every batch keeps each committed batch self-consistent
        // (a crash between batches leaves a valid prefix, not a half-written
        // transaction).
        markDisplayMessageRowsBackfilled(db, sessionId);
        clearLegacyDisplayMessagesBlob(db, sessionId);
        if (replaceExisting) {
          markSessionAssetIndexReadyInTransaction(db, sessionId);
        } else {
          advanceSessionAssetIndexStateInTransaction(db, sessionId);
        }
      });
    });
  }

  async deleteDisplayMessagesByIds(sessionId: string, msgIds: string[]): Promise<void> {
    if (msgIds.length === 0) return;
    this.withDb((db) => {
      runInTransaction(db, () => {
        backfillDisplayMessageRowsIfNeededInTransaction(db, sessionId);
        const stmt = db.prepare(
          'DELETE FROM local_runtime_message_rows WHERE session_id = ? AND msg_id = ?',
        );
        for (const msgId of msgIds) {
          stmt.run(sessionId, msgId);
        }
        deleteSessionAssetRowsForMessagesInTransaction(db, sessionId, msgIds);
      });
    });
  }

  async getPiHistory(sessionId: string): Promise<PiAgentMessage[]> {
    return this.withDb((db) => {
      backfillPiHistoryRowsIfNeeded(db, sessionId);
      return listPiHistoryRows(db, sessionId);
    });
  }

  async setPiHistory(sessionId: string, messages: PiAgentMessage[]): Promise<void> {
    this.withDb((db) => {
      runInTransaction(db, () => {
        backfillPiHistoryRowsIfNeededInTransaction(db, sessionId);
        replacePiHistoryRowsInTransaction(db, sessionId, cloneJson(messages));
        markPiHistoryRowsBackfilled(db, sessionId);
        clearLegacyPiHistoryBlob(db, sessionId);
      });
    });
  }

  async appendPiHistory(sessionId: string, messages: PiAgentMessage[]): Promise<void> {
    if (messages.length === 0) return;
    this.withDb((db) => {
      runInTransaction(db, () => {
        backfillPiHistoryRowsIfNeededInTransaction(db, sessionId);
        appendPiHistoryRows(db, sessionId, cloneJson(messages));
      });
    });
  }

  private withDb<T>(fn: (db: DatabaseLike) => T): T {
    return withLocalRuntimeDb(this.dataDir, fn);
  }
}

// A single JS string cannot exceed V8's `String::kMaxLength` (0x1fffffe8,
// ~512MB). A legacy `local_runtime_messages` blob for a very heavy session
// (many tool outputs / image processing / PPT intermediate dumps) can grow
// past that ceiling. When better-sqlite3 materializes such a column value it
// throws `RangeError: Cannot create a string longer than 0x1fffffe8`. That
// RangeError previously propagated out of `listDisplayMessages` / `getPiHistory`
// (both re-run the legacy blob → rows backfill on every read until the
// migration marker exists), turning one oversized session into a permanent
// history-load 500. We now read each legacy blob column in isolation and treat
// an oversized/unreadable blob as unrecoverable: the caller drops the legacy
// merge, keeps whatever row-based data exists, and still marks the backfill
// done + clears the blob so subsequent reads never re-trip the ceiling.
function isStringLengthOverflowError(err: unknown): boolean {
  return err instanceof RangeError && /string longer than/i.test(err.message);
}

interface LegacyBlobReadResult<T> {
  messages: T[];
  /**
   * True when the legacy blob exists but could not be materialized (oversized
   * past the V8 string limit, or otherwise unreadable). The blob must still be
   * cleared so the session degrades to its row-based history instead of
   * throwing on every read.
   */
  unrecoverable: boolean;
}

function readLegacyBlobColumn<T>(
  db: DatabaseLike,
  sessionId: string,
  column: 'display_messages_json' | 'pi_history_json',
): LegacyBlobReadResult<T> {
  try {
    const row = db
      .prepare(
        `
      SELECT ${column} AS blob
      FROM local_runtime_messages
      WHERE session_id = ?
    `,
      )
      .get(sessionId) as { blob?: string } | undefined;
    return { messages: parseJson<T[]>(row?.blob) ?? [], unrecoverable: false };
  } catch (err) {
    if (isStringLengthOverflowError(err)) {
      return { messages: [], unrecoverable: true };
    }
    throw err;
  }
}

function readLegacyDisplayMessagesBlob(
  db: DatabaseLike,
  sessionId: string,
): LegacyBlobReadResult<AgentMessage> {
  return readLegacyBlobColumn<AgentMessage>(db, sessionId, 'display_messages_json');
}

function readLegacyPiHistoryBlob(
  db: DatabaseLike,
  sessionId: string,
): LegacyBlobReadResult<PiAgentMessage> {
  return readLegacyBlobColumn<PiAgentMessage>(db, sessionId, 'pi_history_json');
}

function backfillDisplayMessageRowsIfNeeded(db: DatabaseLike, sessionId: string): void {
  runInTransaction(db, () => backfillDisplayMessageRowsIfNeededInTransaction(db, sessionId));
}

// Exported for the session asset store: lazy indexing must scan real message
// rows, so the legacy blob → rows backfill has to run inside its transaction.
export function backfillDisplayMessageRowsIfNeededInTransaction(
  db: DatabaseLike,
  sessionId: string,
): void {
  const row = db
    .prepare('SELECT 1 FROM local_runtime_message_row_migrations WHERE session_id = ? LIMIT 1')
    .get(sessionId);
  if (row) return;
  const legacy = readLegacyDisplayMessagesBlob(db, sessionId);
  const currentRows = listAllDisplayMessageRows(db, sessionId);
  // Oversized/unreadable legacy blob: keep only the row-based history so the
  // session stays loadable instead of throwing a RangeError on every read.
  replaceDisplayMessageRowsInTransaction(
    db,
    sessionId,
    legacy.unrecoverable
      ? currentRows.flatMap(readDisplayMessageRow)
      : mergeBackfilledDisplayMessages(legacy.messages, currentRows),
  );
  markDisplayMessageRowsBackfilled(db, sessionId);
  clearLegacyDisplayMessagesBlob(db, sessionId);
}

function listDisplayMessageRows(
  db: DatabaseLike,
  sessionId: string,
  opts?: { limit?: number; before?: string },
): { messages: AgentMessage[]; nextCursor?: string; hasMore?: boolean } {
  const limit = normalizeMessageLimit(opts?.limit);
  if (limit <= 0) {
    const rows = opts?.before
      ? selectDisplayMessageRowsBefore(db, sessionId, opts.before)
      : listAllDisplayMessageRows(db, sessionId);
    return { messages: rows.flatMap(readDisplayMessageRow), hasMore: false };
  }

  const before = opts?.before;
  let rows: MessageRow[];
  if (before) {
    const cursorRow = db
      .prepare('SELECT id FROM local_runtime_message_rows WHERE session_id = ? AND msg_id = ?')
      .get(sessionId, before) as MessageRow | undefined;
    rows = cursorRow?.id
      ? (db
          .prepare(
            `
            SELECT data_json
            FROM local_runtime_message_rows
            WHERE session_id = ? AND id < ?
            ORDER BY id DESC
            LIMIT ?
          `,
          )
          .all(sessionId, cursorRow.id, limit + 1) as MessageRow[])
      : selectLatestDisplayMessageRows(db, sessionId, limit + 1);
  } else {
    rows = selectLatestDisplayMessageRows(db, sessionId, limit + 1);
  }

  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  rows.reverse();
  const messages = rows.flatMap(readDisplayMessageRow);
  return {
    messages,
    hasMore,
    ...(hasMore && messages[0]?.msg_id ? { nextCursor: messages[0].msg_id } : {}),
  };
}

// Mirrors the daemon SqliteMessageStore.getRecent statements: the role filter
// and the synthetic `<permission-response>` exclusion live in the SQL WHERE
// clause so `limit` counts matching rows, then rows come back chronological.
function listRecentDisplayMessageRows(
  db: DatabaseLike,
  sessionId: string,
  opts: { limit: number; role?: string; excludePermissionResponses?: boolean },
): AgentMessage[] {
  if (!Number.isFinite(opts.limit) || opts.limit <= 0) return [];
  const limit = Math.floor(opts.limit);
  const where = ['session_id = ?'];
  const params: Array<string | number> = [sessionId];
  if (opts.role) {
    where.push('role = ?');
    params.push(opts.role);
  }
  if (opts.excludePermissionResponses) {
    where.push('data_json NOT LIKE ?');
    params.push('%<permission-response>%');
  }
  const rows = db
    .prepare(
      `
      SELECT data_json
      FROM local_runtime_message_rows
      WHERE ${where.join(' AND ')}
      ORDER BY id DESC
      LIMIT ?
    `,
    )
    .all(...params, limit) as MessageRow[];
  rows.reverse();
  return rows.flatMap(readDisplayMessageRow);
}

function listAllDisplayMessageRows(db: DatabaseLike, sessionId: string): MessageRow[] {
  return db
    .prepare(
      `
      SELECT data_json
      FROM local_runtime_message_rows
      WHERE session_id = ?
      ORDER BY id ASC
    `,
    )
    .all(sessionId) as MessageRow[];
}

function selectDisplayMessageRowsBefore(
  db: DatabaseLike,
  sessionId: string,
  before: string,
): MessageRow[] {
  const cursorRow = db
    .prepare('SELECT id FROM local_runtime_message_rows WHERE session_id = ? AND msg_id = ?')
    .get(sessionId, before) as MessageRow | undefined;
  if (!cursorRow?.id) return listAllDisplayMessageRows(db, sessionId);
  return db
    .prepare(
      `
      SELECT data_json
      FROM local_runtime_message_rows
      WHERE session_id = ? AND id < ?
      ORDER BY id ASC
    `,
    )
    .all(sessionId, cursorRow.id) as MessageRow[];
}

function selectLatestDisplayMessageRows(
  db: DatabaseLike,
  sessionId: string,
  limit: number,
): MessageRow[] {
  return db
    .prepare(
      `
      SELECT data_json
      FROM local_runtime_message_rows
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT ?
    `,
    )
    .all(sessionId, limit) as MessageRow[];
}

function replaceDisplayMessageRowsInTransaction(
  db: DatabaseLike,
  sessionId: string,
  messages: AgentMessage[],
): void {
  db.prepare('DELETE FROM local_runtime_message_rows WHERE session_id = ?').run(sessionId);
  for (const message of messages) {
    upsertDisplayMessageRow(db, sessionId, message);
  }
}

function mergeBackfilledDisplayMessages(
  legacyMessages: AgentMessage[],
  currentRows: MessageRow[],
): AgentMessage[] {
  const currentMessages = currentRows.flatMap(readDisplayMessageRow);
  if (legacyMessages.length === 0) return currentMessages;
  const currentById = indexDisplayMessages(currentMessages);

  const merged: AgentMessage[] = [];
  for (const legacyMessage of legacyMessages) {
    const msgId = (legacyMessage as { msg_id?: unknown }).msg_id;
    merged.push(takeCurrentDisplayMessage(currentById, msgId) ?? legacyMessage);
  }
  for (const currentMessage of currentMessages) {
    const msgId = (currentMessage as { msg_id?: unknown }).msg_id;
    if (typeof msgId === 'string' && msgId && !currentById.has(msgId)) continue;
    merged.push(currentMessage);
    if (typeof msgId === 'string' && msgId) currentById.delete(msgId);
  }
  return merged;
}

function takeCurrentDisplayMessage(
  indexed: Map<string, AgentMessage>,
  msgId: unknown,
): AgentMessage | undefined {
  if (typeof msgId !== 'string') return undefined;
  const message = indexed.get(msgId);
  if (message) indexed.delete(msgId);
  return message;
}

function indexDisplayMessages(messages: AgentMessage[]): Map<string, AgentMessage> {
  const indexed = new Map<string, AgentMessage>();
  for (const message of messages) {
    const msgId = (message as { msg_id?: unknown }).msg_id;
    if (typeof msgId === 'string' && msgId) indexed.set(msgId, message);
  }
  return indexed;
}

function markDisplayMessageRowsBackfilled(db: DatabaseLike, sessionId: string): void {
  db.prepare(
    `
    INSERT INTO local_runtime_message_row_migrations (session_id, display_rows_backfilled_at_ms)
    VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      display_rows_backfilled_at_ms = excluded.display_rows_backfilled_at_ms
  `,
  ).run(sessionId, Date.now());
}

function backfillPiHistoryRowsIfNeeded(db: DatabaseLike, sessionId: string): void {
  runInTransaction(db, () => backfillPiHistoryRowsIfNeededInTransaction(db, sessionId));
}

// Exported (mirrors `backfillDisplayMessageRowsIfNeededInTransaction`) so the
// oversized-legacy-blob degradation path can be unit-tested with an injected
// database that reproduces the V8 string-length RangeError.
/** @internal Exported only for focused tests. */
export function backfillPiHistoryRowsIfNeededInTransaction(
  db: DatabaseLike,
  sessionId: string,
): void {
  const row = db
    .prepare('SELECT 1 FROM local_runtime_pi_history_row_migrations WHERE session_id = ? LIMIT 1')
    .get(sessionId);
  if (row) return;
  const legacy = readLegacyPiHistoryBlob(db, sessionId);
  const currentHistory = listPiHistoryRows(db, sessionId);
  // Oversized/unreadable legacy pi-history blob: keep only the row-based
  // history so pi-history loads (resume, POST /message) stay non-fatal.
  replacePiHistoryRowsInTransaction(
    db,
    sessionId,
    legacy.unrecoverable ? currentHistory : [...legacy.messages, ...currentHistory],
  );
  markPiHistoryRowsBackfilled(db, sessionId);
  clearLegacyPiHistoryBlob(db, sessionId);
}

function listPiHistoryRows(db: DatabaseLike, sessionId: string): PiAgentMessage[] {
  const rows = db
    .prepare(
      `
      SELECT data_json
      FROM local_runtime_pi_history_rows
      WHERE session_id = ?
      ORDER BY id ASC
    `,
    )
    .all(sessionId) as PiHistoryRow[];
  return rows.flatMap(readPiHistoryRow);
}

function replacePiHistoryRowsInTransaction(
  db: DatabaseLike,
  sessionId: string,
  messages: PiAgentMessage[],
): void {
  db.prepare('DELETE FROM local_runtime_pi_history_rows WHERE session_id = ?').run(sessionId);
  appendPiHistoryRows(db, sessionId, messages);
}

function appendPiHistoryRows(
  db: DatabaseLike,
  sessionId: string,
  messages: PiAgentMessage[],
): void {
  for (const message of messages) {
    appendPiHistoryRow(db, sessionId, message);
  }
}

function appendPiHistoryRow(db: DatabaseLike, sessionId: string, message: PiAgentMessage): void {
  const normalized = normalizePiHistoryMessage(message);
  db.prepare(
    `
    INSERT INTO local_runtime_pi_history_rows (
      session_id,
      role,
      created_at_ms,
      data_json
    ) VALUES (?, ?, ?, ?)
  `,
  ).run(sessionId, normalized.role, normalized.createdAtMs, normalized.dataJson);
}

function markPiHistoryRowsBackfilled(db: DatabaseLike, sessionId: string): void {
  db.prepare(
    `
    INSERT INTO local_runtime_pi_history_row_migrations (session_id, history_rows_backfilled_at_ms)
    VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      history_rows_backfilled_at_ms = excluded.history_rows_backfilled_at_ms
  `,
  ).run(sessionId, Date.now());
}

function clearLegacyDisplayMessagesBlob(db: DatabaseLike, sessionId: string): void {
  db.prepare(
    `
    UPDATE local_runtime_messages
    SET display_messages_json = '[]'
    WHERE session_id = ?
  `,
  ).run(sessionId);
  deleteEmptyLegacyMessageBlobRow(db, sessionId);
}

function clearLegacyPiHistoryBlob(db: DatabaseLike, sessionId: string): void {
  db.prepare(
    `
    UPDATE local_runtime_messages
    SET pi_history_json = '[]'
    WHERE session_id = ?
  `,
  ).run(sessionId);
  deleteEmptyLegacyMessageBlobRow(db, sessionId);
}

function deleteEmptyLegacyMessageBlobRow(db: DatabaseLike, sessionId: string): void {
  db.prepare(
    `
    DELETE FROM local_runtime_messages
    WHERE session_id = ?
      AND display_messages_json = '[]'
      AND pi_history_json = '[]'
  `,
  ).run(sessionId);
}

function upsertDisplayMessageRow(
  db: DatabaseLike,
  sessionId: string,
  message: AgentMessage,
): ReturnType<typeof normalizeDisplayMessage> {
  const normalized = normalizeDisplayMessage(message);
  db.prepare(
    `
    INSERT INTO local_runtime_message_rows (
      session_id,
      msg_id,
      role,
      turn_id,
      created_at_ms,
      data_json
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, msg_id) DO UPDATE SET
      role = excluded.role,
      turn_id = excluded.turn_id,
      created_at_ms = excluded.created_at_ms,
      data_json = excluded.data_json
  `,
  ).run(
    sessionId,
    normalized.msgId,
    normalized.role,
    normalized.turnId,
    normalized.createdAtMs,
    normalized.dataJson,
  );
  return normalized;
}

function normalizeDisplayMessage(message: AgentMessage): {
  msgId: string;
  role: string | null;
  turnId: string | null;
  createdAtMs: number;
  dataJson: string;
} {
  const record = message as AgentMessage & {
    created_at?: number;
    meta?: { turnId?: string };
    turnId?: string;
  };
  const createdAtMs = normalizeTimestamp(record.timestamp ?? record.created_at);
  const msgId = String(record.msg_id || `msg-${createdAtMs}-${stableMessageSuffix(record)}`);
  const dataJson = JSON.stringify({ ...record, msg_id: msgId });
  return {
    msgId,
    role: typeof record.role === 'string' ? record.role : null,
    turnId: displayMessageTurnId(record),
    createdAtMs,
    dataJson,
  };
}

function displayMessageTurnId(record: {
  turnId?: unknown;
  meta?: { turnId?: unknown };
}): string | null {
  if (typeof record.turnId === 'string') return record.turnId;
  return typeof record.meta?.turnId === 'string' ? record.meta.turnId : null;
}

function readDisplayMessageRow(row: MessageRow): AgentMessage[] {
  const parsed = parseJson<AgentMessage>(row.data_json);
  return parsed ? [parsed] : [];
}

function normalizePiHistoryMessage(message: PiAgentMessage): {
  role: string | null;
  createdAtMs: number;
  dataJson: string;
} {
  const record = message as PiAgentMessage & {
    created_at?: unknown;
    timestamp?: unknown;
    role?: unknown;
  };
  return {
    role: typeof record.role === 'string' ? record.role : null,
    createdAtMs: normalizeTimestamp(record.timestamp ?? record.created_at),
    dataJson: JSON.stringify(record),
  };
}

function readPiHistoryRow(row: PiHistoryRow): PiAgentMessage[] {
  const parsed = parseJson<PiAgentMessage>(row.data_json);
  return parsed ? [parsed] : [];
}

function normalizeMessageLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit ?? 0)) return 0;
  return Math.max(0, Math.floor(limit ?? 0));
}
