import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import type { AppDb } from '../../../../infra/db/client.js';
import {
  legacyMessages,
  messageRowMigrations,
  messageRows,
} from '../../../../infra/db/schema/messages.js';
import { sessionTurnResources } from '../../../../infra/db/schema/session-resources.js';
import { decodeDisplayMessage, normalizedFromRow } from './codec.js';
import { MessageDataCorruptionError } from './contract.js';
import type { DisplayMessageRecord, NormalizedDisplayMessage } from './contract.js';

/** Lazy legacy display materialization seam consumed by display readers such as Peek. */
export interface MessageDisplayReadiness {
  ensureDisplayReady(sessionId: string): Promise<void>;
}

export interface LegacyDisplayRowBackfillCallbacks {
  normalizeLegacy(message: DisplayMessageRecord, index: number): NormalizedDisplayMessage;
  writeNormalized(db: AppDb, sessionId: string, message: NormalizedDisplayMessage): void;
  clearExistingRows(db: AppDb, sessionId: string): void;
}

interface LegacyBlobProbeRow {
  readonly isValid: number;
  readonly rootType: string | null;
  readonly arrayLength: number;
}

interface LegacyBlobElementRow {
  readonly elemType: string;
  readonly elemJson: string;
}

interface IterableSqliteStatement {
  iterate(...params: unknown[]): IterableIterator<unknown>;
}

const LEGACY_ELEMENTS_SQL = `
  SELECT j.type AS elemType, j.value AS elemJson
  FROM local_runtime_messages AS l, json_each(l.display_messages_json) AS j
  WHERE l.session_id = ?
  ORDER BY j.key ASC
`;

function probeLegacyDisplayBlob(db: AppDb, sessionId: string): 'none' | 'empty' | 'non-empty' {
  const probe = db.get<LegacyBlobProbeRow>(sql`
    SELECT
      json_valid(l.display_messages_json) AS isValid,
      CASE WHEN json_valid(l.display_messages_json) THEN json_type(l.display_messages_json) END AS rootType,
      CASE
        WHEN json_valid(l.display_messages_json) AND json_type(l.display_messages_json) = 'array'
          THEN json_array_length(l.display_messages_json)
        ELSE -1
      END AS arrayLength
    FROM ${legacyMessages} AS l
    WHERE l.session_id = ${sessionId}
  `);
  if (!probe) return 'none';
  if (!probe.isValid || probe.rootType !== 'array') {
    throw new MessageDataCorruptionError(sessionId, 'legacy-display-blob');
  }
  return probe.arrayLength === 0 ? 'empty' : 'non-empty';
}

function isIterableSqliteStatement(value: unknown): value is IterableSqliteStatement {
  return isPlainRecord(value) && typeof value.iterate === 'function';
}

function getSqliteElementIterator(db: AppDb, sessionId: string): Iterable<LegacyBlobElementRow> {
  const rawClient: unknown = Reflect.get(db, '$client');
  if (isPlainRecord(rawClient) && typeof rawClient.prepare === 'function') {
    const stmt: unknown = rawClient.prepare(LEGACY_ELEMENTS_SQL);
    if (isIterableSqliteStatement(stmt)) {
      return {
        *[Symbol.iterator]() {
          for (const row of stmt.iterate(sessionId)) {
            if (isLegacyElementRow(row)) yield row;
          }
        },
      };
    }
  }
  return db.all<LegacyBlobElementRow>(sql`
    SELECT j.type AS elemType, j.value AS elemJson
    FROM ${legacyMessages} AS l, json_each(l.display_messages_json) AS j
    WHERE l.session_id = ${sessionId}
    ORDER BY j.key ASC
  `);
}

function parseLegacyElement(sessionId: string, elem: LegacyBlobElementRow): DisplayMessageRecord {
  if (elem.elemType !== 'object') {
    throw new MessageDataCorruptionError(sessionId, 'legacy-display-blob');
  }
  const parsed: unknown = JSON.parse(elem.elemJson);
  if (!isObject(parsed)) {
    throw new MessageDataCorruptionError(sessionId, 'legacy-display-blob');
  }
  return parsed;
}

function markBackfilledAndClearDisplayBlob(db: AppDb, sessionId: string, nowMs: number): void {
  db.insert(messageRowMigrations)
    .values({ sessionId, displayRowsBackfilledAtMs: nowMs })
    .onConflictDoNothing()
    .run();
  db.update(legacyMessages)
    .set({ displayMessagesJson: '[]' })
    .where(eq(legacyMessages.sessionId, sessionId))
    .run();
}

function validateCurrentRows(
  currentRows: readonly (typeof messageRows.$inferSelect)[],
): NormalizedDisplayMessage[] {
  return currentRows.map((row) => {
    const decoded = decodeDisplayMessage(row);
    const rawNorm = normalizedFromRow(row);
    return !rawNorm.role && typeof decoded.role === 'string' && decoded.role.length > 0
      ? { ...rawNorm, role: decoded.role }
      : rawNorm;
  });
}

/**
 * Deduplicates legacy entries by `msgId`, keeping the latest occurrence's payload at the first
 * occurrence's slot so streaming drafts never shadow final replies (`F-63ba3b` / `F-97448d`).
 */
function dedupeLegacyLatestWins(
  items: readonly NormalizedDisplayMessage[],
): NormalizedDisplayMessage[] {
  const deduped: NormalizedDisplayMessage[] = [];
  const slotById = new Map<string, number>();
  for (const item of items) {
    const existingSlot = slotById.get(item.msgId);
    if (existingSlot === undefined) {
      slotById.set(item.msgId, deduped.length);
      deduped.push(item);
    } else {
      deduped[existingSlot] = item;
    }
  }
  return deduped;
}

function emitMessage(
  merged: NormalizedDisplayMessage[],
  emittedIds: Set<string>,
  emittedTurns: Set<string>,
  item: NormalizedDisplayMessage,
): void {
  if (emittedIds.has(item.msgId)) return;
  emittedIds.add(item.msgId);
  if (item.turnId) emittedTurns.add(item.turnId);
  merged.push(item);
}

function appendUnanchoredLegacy(
  merged: NormalizedDisplayMessage[],
  state: {
    readonly emittedIds: Set<string>;
    readonly emittedTurns: Set<string>;
    readonly inCurrent: ReadonlySet<string>;
  },
  slice: readonly NormalizedDisplayMessage[],
): void {
  for (const item of slice) {
    if (!state.inCurrent.has(item.msgId)) {
      emitMessage(merged, state.emittedIds, state.emittedTurns, item);
    }
  }
}

function shouldEmitCurrentBeforeLegacy(
  cur: NormalizedDisplayMessage,
  leg: NormalizedDisplayMessage,
  emittedTurns: ReadonlySet<string>,
): boolean {
  const curContinuesTurn = Boolean(cur.turnId && emittedTurns.has(cur.turnId));
  const legContinuesTurn = Boolean(leg.turnId && emittedTurns.has(leg.turnId));
  if (curContinuesTurn !== legContinuesTurn) return curContinuesTurn;
  return cur.createdAtMs <= leg.createdAtMs;
}

function mergeRemainingTails(
  merged: NormalizedDisplayMessage[],
  state: {
    readonly emittedIds: Set<string>;
    readonly emittedTurns: Set<string>;
    readonly inCurrent: ReadonlySet<string>;
  },
  legacyTail: readonly NormalizedDisplayMessage[],
  currentTail: readonly NormalizedDisplayMessage[],
): void {
  const unanchoredLegacy = legacyTail.filter(
    (item) => !state.inCurrent.has(item.msgId) && !state.emittedIds.has(item.msgId),
  );
  let legIdx = 0;
  let curIdx = 0;
  while (legIdx < unanchoredLegacy.length && curIdx < currentTail.length) {
    const leg = unanchoredLegacy[legIdx];
    const cur = currentTail[curIdx];
    if (!leg || !cur) break;
    if (shouldEmitCurrentBeforeLegacy(cur, leg, state.emittedTurns)) {
      emitMessage(merged, state.emittedIds, state.emittedTurns, cur);
      curIdx += 1;
    } else {
      emitMessage(merged, state.emittedIds, state.emittedTurns, leg);
      legIdx += 1;
    }
  }
  for (let i = curIdx; i < currentTail.length; i += 1) {
    const item = currentTail[i];
    if (item) emitMessage(merged, state.emittedIds, state.emittedTurns, item);
  }
  for (let i = legIdx; i < unanchoredLegacy.length; i += 1) {
    const item = unanchoredLegacy[i];
    if (item) emitMessage(merged, state.emittedIds, state.emittedTurns, item);
  }
}

/**
 * Merges `rawLegacy` with `currentRows` in O(n) (`F-1833ed`), preserving 100% of `currentRows`
 * relative order and turn/timestamp tail ordering (`F-28db21`) with latest-wins draft dedupe.
 */
function mergeLegacyAndValidatedCurrentRows(
  rawLegacy: readonly NormalizedDisplayMessage[],
  currentRows: readonly (typeof messageRows.$inferSelect)[],
): NormalizedDisplayMessage[] {
  const normalizedLegacy = dedupeLegacyLatestWins(rawLegacy);
  const currentNormalized = dedupeLegacyLatestWins(validateCurrentRows(currentRows));
  const inCurrent = new Set(currentNormalized.map((item) => item.msgId));
  const legacyIndexById = new Map<string, number>();
  let firstSharedLegIdx = -1;
  normalizedLegacy.forEach((item, idx) => {
    legacyIndexById.set(item.msgId, idx);
    if (inCurrent.has(item.msgId) && firstSharedLegIdx < 0) firstSharedLegIdx = idx;
  });

  const merged: NormalizedDisplayMessage[] = [];
  const state = {
    emittedIds: new Set<string>(),
    emittedTurns: new Set<string>(),
    inCurrent,
  };
  if (firstSharedLegIdx < 0) {
    appendUnanchoredLegacy(merged, state, normalizedLegacy);
    for (const cur of currentNormalized) {
      emitMessage(merged, state.emittedIds, state.emittedTurns, cur);
    }
    return merged;
  }

  appendUnanchoredLegacy(merged, state, normalizedLegacy.slice(0, firstSharedLegIdx));
  let legacyCursor = firstSharedLegIdx;
  let lastAnchorCurIdx = -1;
  currentNormalized.forEach((cur, idx) => {
    if (legacyIndexById.has(cur.msgId)) lastAnchorCurIdx = idx;
  });

  for (let curIdx = 0; curIdx <= lastAnchorCurIdx; curIdx += 1) {
    const cur = currentNormalized[curIdx];
    if (!cur) continue;
    const pos = legacyIndexById.get(cur.msgId) ?? -1;
    if (pos >= legacyCursor) {
      appendUnanchoredLegacy(merged, state, normalizedLegacy.slice(legacyCursor, pos));
      legacyCursor = pos + 1;
    }
    emitMessage(merged, state.emittedIds, state.emittedTurns, cur);
  }

  mergeRemainingTails(
    merged,
    state,
    normalizedLegacy.slice(legacyCursor),
    currentNormalized.slice(lastAnchorCurIdx + 1),
  );
  return merged;
}

function restoreSavedTurnResources(
  db: AppDb,
  sessionId: string,
  savedTurnResources: readonly (typeof sessionTurnResources.$inferSelect)[],
): void {
  if (savedTurnResources.length === 0) return;
  const savedMessageIds = [...new Set(savedTurnResources.map((row) => row.messageId))];
  db.delete(sessionTurnResources)
    .where(
      and(
        eq(sessionTurnResources.sessionId, sessionId),
        inArray(sessionTurnResources.messageId, savedMessageIds),
      ),
    )
    .run();
  for (const resourceRow of savedTurnResources) {
    db.insert(sessionTurnResources).values(resourceRow).onConflictDoNothing().run();
  }
}

export function ensureMessageRowsReadyInTransaction(
  db: AppDb,
  sessionId: string,
  nowMs: number,
  callbacks: LegacyDisplayRowBackfillCallbacks,
): boolean {
  const marker = db
    .select({ sessionId: messageRowMigrations.sessionId })
    .from(messageRowMigrations)
    .where(eq(messageRowMigrations.sessionId, sessionId))
    .get();
  if (marker) return false;

  const probe = probeLegacyDisplayBlob(db, sessionId);
  if (probe === 'none') {
    db.insert(messageRowMigrations)
      .values({ sessionId, displayRowsBackfilledAtMs: nowMs })
      .onConflictDoNothing()
      .run();
    return false;
  }
  if (probe === 'empty') {
    markBackfilledAndClearDisplayBlob(db, sessionId, nowMs);
    return false;
  }

  const currentRows = db
    .select()
    .from(messageRows)
    .where(eq(messageRows.sessionId, sessionId))
    .orderBy(asc(messageRows.id))
    .all();

  if (currentRows.length === 0) {
    let index = 0;
    for (const elem of getSqliteElementIterator(db, sessionId)) {
      const parsed = parseLegacyElement(sessionId, elem);
      callbacks.writeNormalized(db, sessionId, callbacks.normalizeLegacy(parsed, index));
      index += 1;
    }
    markBackfilledAndClearDisplayBlob(db, sessionId, nowMs);
    return index > 0;
  }

  const normalizedLegacy: NormalizedDisplayMessage[] = [];
  let index = 0;
  for (const elem of getSqliteElementIterator(db, sessionId)) {
    normalizedLegacy.push(callbacks.normalizeLegacy(parseLegacyElement(sessionId, elem), index));
    index += 1;
  }
  const merged = mergeLegacyAndValidatedCurrentRows(normalizedLegacy, currentRows);
  const savedTurnResources = db
    .select()
    .from(sessionTurnResources)
    .where(eq(sessionTurnResources.sessionId, sessionId))
    .all();
  callbacks.clearExistingRows(db, sessionId);
  for (const item of merged) callbacks.writeNormalized(db, sessionId, item);
  restoreSavedTurnResources(db, sessionId, savedTurnResources);
  markBackfilledAndClearDisplayBlob(db, sessionId, nowMs);
  return merged.length > 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObject(value: unknown): value is DisplayMessageRecord {
  return isPlainRecord(value);
}

function isLegacyElementRow(value: unknown): value is LegacyBlobElementRow {
  return (
    isPlainRecord(value) && typeof value.elemType === 'string' && typeof value.elemJson === 'string'
  );
}
