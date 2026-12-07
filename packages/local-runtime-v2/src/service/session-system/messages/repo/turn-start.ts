import { and, asc, eq, gte, inArray, sql, type SQL } from 'drizzle-orm';

import type { AppDb } from '../../../../infra/db/client.js';
import { messageRows } from '../../../../infra/db/schema/messages.js';
import { isUserMessageId } from '../../shared/user-message-id.js';
import { decodeDisplayMessage, type MessageStorageRow } from './codec.js';
import type { DisplayMessageRecord } from './contract.js';

/**
 * Rows Message action projection needs for the page `fromId`..`throughId`, oldest first.
 *
 * A row's actions depend on the rows after it and, for a committed user row, on whether a
 * non-special Assistant row of its own Turn came earlier: a user row that joins a running Turn is
 * no boundary. So the read is
 * - every row from the earliest of the page's first row and the first row of each Turn on the
 *   page, through the newest row;
 * - plus, only for a Turn that has a committed user row after the page with no earlier Assistant
 *   row inside that read, one earlier non-special Assistant row of that Turn if any exists.
 * Each lookup reaches only these rows by index; the rest of the earlier history is never visited.
 * An empty stored Turn id is no Turn, as projection reads it. Without `fromId` the whole Session
 * is read; without a `throughId` at or after `fromId` the page is taken to reach the newest row.
 */
export function readFromTurnStart(
  db: AppDb,
  sessionId: string,
  fromId?: number,
  throughId?: number,
): DisplayMessageRecord[] {
  if (fromId === undefined) return rowsFrom(db, sessionId).map(decodeDisplayMessage);
  const pageEnd = throughId !== undefined && throughId >= fromId ? throughId : undefined;
  const firstTurnRowId = db.get<{ id: number | null } | undefined>(
    turnStartRowIdQuery(sessionId, fromId, pageEnd),
  )?.id;
  const startId = firstTurnRowId == null ? fromId : Math.min(fromId, firstTurnRowId);
  const rawRows = rowsFrom(db, sessionId, startId);
  const decoded = rawRows.map(decodeDisplayMessage);
  if (pageEnd === undefined) return decoded;
  const neededTurns = laterUserTurnsWithoutAssistant(rawRows, decoded, pageEnd);
  if (neededTurns.length === 0) return decoded;
  const earlierIds = db
    .all<{ id: number | null }>(earlierTurnAssistantIdsQuery(sessionId, neededTurns, startId))
    .flatMap((row) => (row.id == null ? [] : [row.id]));
  if (earlierIds.length === 0) return decoded;
  const earlier = db
    .select()
    .from(messageRows)
    .where(and(eq(messageRows.sessionId, sessionId), inArray(messageRows.id, earlierIds)))
    .orderBy(asc(messageRows.id))
    .all()
    .map(decodeDisplayMessage);
  return [...earlier, ...decoded];
}

function rowsFrom(db: AppDb, sessionId: string, startId?: number): MessageStorageRow[] {
  return db
    .select()
    .from(messageRows)
    .where(
      and(
        eq(messageRows.sessionId, sessionId),
        startId === undefined ? undefined : gte(messageRows.id, startId),
      ),
    )
    .orderBy(asc(messageRows.id))
    .all();
}

/**
 * Turns that have a committed non-special user row after `pageEnd` and no non-special Assistant
 * row before it inside the already-read range. Only those Turns can need an earlier Assistant row.
 */
function laterUserTurnsWithoutAssistant(
  rawRows: readonly MessageStorageRow[],
  decoded: readonly DisplayMessageRecord[],
  pageEnd: number,
): string[] {
  const turnsWithAssistant = new Set<string>();
  const needed = new Set<string>();
  for (let index = 0; index < decoded.length; index += 1) {
    const raw = rawRows[index];
    const message = decoded[index];
    if (!raw || !message || isSpecialMessage(message)) continue;
    const turnId = turnIdOf(message);
    if (!turnId) continue;
    if (message.role === 'assistant') {
      turnsWithAssistant.add(turnId);
      continue;
    }
    if (raw.id > pageEnd && isCommittedUser(message) && !turnsWithAssistant.has(turnId)) {
      needed.add(turnId);
    }
  }
  return [...needed];
}

function isCommittedUser(message: DisplayMessageRecord): boolean {
  return message.role === 'user' && isUserMessageId(message.msg_id);
}

function isSpecialMessage(message: DisplayMessageRecord): boolean {
  return (
    (typeof message.kind === 'string' && message.kind.length > 0) ||
    (typeof message.displayKind === 'string' && message.displayKind.length > 0) ||
    message.delivered_as !== undefined
  );
}

function turnIdOf(message: DisplayMessageRecord): string | undefined {
  const turnId = message.turnId ?? message.meta?.turnId;
  return typeof turnId === 'string' && turnId.length > 0 ? turnId : undefined;
}

/**
 * The first row of the Turns of rows `fromId`..`throughId` (open-ended without `throughId`).
 * @internal Exported only for focused tests.
 */
export function turnStartRowIdQuery(sessionId: string, fromId: number, throughId?: number): SQL {
  const pageEnd = throughId === undefined ? sql`` : sql` AND t.id <= ${throughId}`;
  return sql`SELECT min(a.id) AS id
    FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_turn_source
    WHERE a.session_id = ${sessionId} AND a.turn_id IN (
      SELECT t.turn_id FROM ${messageRows} AS t INDEXED BY idx_local_runtime_message_rows_session_id
      WHERE t.session_id = ${sessionId} AND t.id >= ${fromId}${pageEnd}
        AND t.turn_id IS NOT NULL AND t.turn_id <> '')`;
}

/**
 * One non-special Assistant row before `startId` for each Turn in `turnIds`, or null when none.
 * @internal Exported only for focused tests.
 */
export function earlierTurnAssistantIdsQuery(
  sessionId: string,
  turnIds: readonly string[],
  startId: number,
): SQL {
  return sql`SELECT (
      SELECT a.id
      FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_turn_source
      WHERE a.session_id = ${sessionId}
        AND a.turn_id = t.value
        AND a.role = 'assistant'
        AND a.id < ${startId}
        AND NOT (coalesce(json_type(a.data_json, '$.kind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.kind'), '')) > 0)
        AND NOT (coalesce(json_type(a.data_json, '$.displayKind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.displayKind'), '')) > 0)
        AND json_type(a.data_json, '$.delivered_as') IS NULL
      ORDER BY a.id ASC
      LIMIT 1
    ) AS id
    FROM json_each(${JSON.stringify(turnIds)}) AS t`;
}
