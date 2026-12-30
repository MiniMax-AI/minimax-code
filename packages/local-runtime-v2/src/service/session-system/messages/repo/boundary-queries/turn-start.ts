import { inArray, sql, type SQL } from 'drizzle-orm';

import type { AppDb } from '../../../../../infra/db/client.js';
import { messageRows } from '../../../../../infra/db/schema/messages.js';
import {
  isInvalidForkAssistantDisplayRow,
  isSettledCompactionDisplayRow,
  isSpecialDisplayMessageRow,
} from '../../../shared/user-message-id.js';
import type { DisplayMessageRecord } from '../contract.js';
import {
  applySharedBoundaryFields,
  collectChronologicalUnresolvedTurns,
  displayContentTextSql,
  jsonEffectiveTurnIdSql,
  sharedBoundarySelectColumns,
  type SharedBoundaryRowColumns,
} from './shared-row-fields.js';

export interface ProjectedActionRow extends SharedBoundaryRowColumns {
  readonly msg_head: string | null;
  readonly source_context_json: string | null;
}

function parseOptionalSourceContext(
  raw: string | null,
): DisplayMessageRecord['sourceContext'] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as DisplayMessageRecord['sourceContext'])
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Canonical column projection shared across range, post-page probe, and open-ended turn-start
 * action reads so every entry point hands identical fields to `toActionDisplayRecord`.
 */
export function projectedActionSelectColumns(): SQL {
  const validObj = sql`json_valid(data_json) AND json_type(data_json) = 'object'`;
  const userText = displayContentTextSql();
  return sql`
    ${sharedBoundarySelectColumns()},
    CASE
      WHEN (${validObj}) AND coalesce(nullif(role, ''), json_extract(data_json, '$.role')) = 'user' AND instr(
        coalesce(${userText}, ''),
        '<questionnaire-response'
      ) > 0 THEN ${userText}
      ELSE NULL
    END AS msg_head,
    CASE WHEN (${validObj}) AND coalesce(nullif(role, ''), json_extract(data_json, '$.role')) = 'user' THEN source_context_json ELSE NULL END AS source_context_json`;
}

/**
 * Action projection stays tolerant of malformed `source_context_json` on out-of-page boundary
 * rows (`getMessages` validates the requested page's own rows via `decodeDisplayMessage`).
 */
export function toActionDisplayRecord(row: ProjectedActionRow): DisplayMessageRecord {
  const record: Record<string, unknown> = { msg_id: row.msg_id };
  applySharedBoundaryFields(record, row);
  if (row.msg_head) record.msg_content = row.msg_head;
  const sourceContext = parseOptionalSourceContext(row.source_context_json);
  if (sourceContext) record.sourceContext = sourceContext;
  return record as DisplayMessageRecord;
}

export function readFromTurnStart(
  db: AppDb,
  sessionId: string,
  fromId?: number,
  throughId?: number,
): DisplayMessageRecord[] {
  if (fromId === undefined) return lightweightRowsFrom(db, sessionId).map(toActionDisplayRecord);
  const pageEnd = throughId !== undefined && throughId >= fromId ? throughId : undefined;
  const firstTurnRowId = db.get<{ id: number | null } | undefined>(
    turnStartRowIdQuery(sessionId, fromId, pageEnd),
  )?.id;
  const startId = firstTurnRowId == null ? fromId : Math.min(fromId, firstTurnRowId);
  const rawRows = lightweightRowsFrom(db, sessionId, startId);
  const decoded = rawRows.map(toActionDisplayRecord);
  const priorAssistantId = needsEarlierCompactionAnchor(decoded)
    ? db.get<{ id: number | null } | undefined>(earlierSettledAssistantIdQuery(sessionId, startId))
        ?.id
    : undefined;
  const neededTurns = collectChronologicalUnresolvedTurns(decoded);
  const turnAssistantIds =
    neededTurns.length === 0
      ? []
      : db
          .all<{ id: number | null }>(earlierTurnAssistantIdsQuery(sessionId, neededTurns, startId))
          .flatMap((row) => (row.id == null ? [] : [row.id]));
  const earlierIds = [
    ...new Set([...(priorAssistantId == null ? [] : [priorAssistantId]), ...turnAssistantIds]),
  ];
  if (earlierIds.length === 0) return decoded;
  const earlier = lightweightRowsByIds(db, sessionId, earlierIds).map(toActionDisplayRecord);
  return [...earlier, ...decoded];
}

function lightweightRowsFrom(db: AppDb, sessionId: string, startId?: number): ProjectedActionRow[] {
  const startClause = startId === undefined ? sql`` : sql` AND id >= ${startId}`;
  return db.all<ProjectedActionRow>(sql`
    SELECT ${projectedActionSelectColumns()}
    FROM ${messageRows}
    WHERE session_id = ${sessionId}${startClause}
    ORDER BY id ASC
  `);
}

export function lightweightRowsByIds(
  db: AppDb,
  sessionId: string,
  ids: readonly number[],
): ProjectedActionRow[] {
  return db.all<ProjectedActionRow>(sql`
    SELECT ${projectedActionSelectColumns()}
    FROM ${messageRows}
    WHERE session_id = ${sessionId} AND ${inArray(messageRows.id, [...ids])}
    ORDER BY id ASC
  `);
}

function isSpecialMessage(message: DisplayMessageRecord): boolean {
  return isSpecialDisplayMessageRow(message);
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
 * Performs direct index seeks on `turn_id` first, and materializes untyped (`turn_id = '' | NULL`)
 * historical rows AT MOST ONCE across the entire `turnIds` batch when any turn misses (`F-f9e1a1`),
 * respecting exact `??` precedence on explicit empty `turnId: ""` (`F-9529b9`).
 * @internal Exported only for focused tests.
 */
export function earlierTurnAssistantIdsQuery(
  sessionId: string,
  turnIds: readonly string[],
  startId: number,
): SQL {
  const nonSpecialPred = sql`NOT (coalesce(json_type(a.data_json, '$.kind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.kind'), '')) > 0)
    AND NOT (coalesce(json_type(a.data_json, '$.displayKind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.displayKind'), '')) > 0)
    AND json_type(a.data_json, '$.delivered_as') IS NULL`;
  const untypedAssistantPred = sql`json_valid(a.data_json)
    AND json_type(a.data_json) = 'object'
    AND coalesce(nullif(a.role, ''), json_extract(a.data_json, '$.role')) = 'assistant'
    AND (${jsonEffectiveTurnIdSql('a')}) IS NOT NULL
    AND ${nonSpecialPred}`;
  return sql`WITH
    direct_matches AS (
      SELECT
        t.key AS ord,
        t.value AS turn_id,
        coalesce(
          (
            SELECT a.id
            FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_turn_source
            WHERE a.session_id = ${sessionId}
              AND a.turn_id = t.value
              AND a.role = 'assistant'
              AND a.id < ${startId}
              AND ${nonSpecialPred}
            ORDER BY a.id ASC
            LIMIT 1
          ),
          (
            SELECT a.id
            FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_turn_source
            WHERE a.session_id = ${sessionId}
              AND a.turn_id = t.value
              AND (a.role = '' OR a.role IS NULL)
              AND a.id < ${startId}
              AND json_valid(a.data_json)
              AND json_type(a.data_json) = 'object'
              AND json_extract(a.data_json, '$.role') = 'assistant'
              AND ${nonSpecialPred}
            ORDER BY a.id ASC
            LIMIT 1
          )
        ) AS direct_id
      FROM json_each(${JSON.stringify(turnIds)}) AS t
    ),
    untyped_turn_min AS (
      SELECT u.json_turn AS turn_id, min(u.id) AS min_id
      FROM (
        SELECT a.id AS id, ${jsonEffectiveTurnIdSql('a')} AS json_turn
        FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_turn_source
        WHERE EXISTS (SELECT 1 FROM direct_matches WHERE direct_id IS NULL)
          AND a.session_id = ${sessionId}
          AND a.turn_id = ''
          AND a.id < ${startId}
          AND ${untypedAssistantPred}
        UNION ALL
        SELECT a.id AS id, ${jsonEffectiveTurnIdSql('a')} AS json_turn
        FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_turn_source
        WHERE EXISTS (SELECT 1 FROM direct_matches WHERE direct_id IS NULL)
          AND a.session_id = ${sessionId}
          AND a.turn_id IS NULL
          AND a.id < ${startId}
          AND ${untypedAssistantPred}
      ) AS u
      GROUP BY u.json_turn
    )
    SELECT coalesce(d.direct_id, u.min_id) AS id
    FROM direct_matches AS d
    LEFT JOIN untyped_turn_min AS u ON d.direct_id IS NULL AND u.turn_id = d.turn_id
    ORDER BY d.ord ASC`;
}

export function needsEarlierCompactionAnchor(decoded: readonly DisplayMessageRecord[]): boolean {
  for (const message of decoded) {
    if (isSettledCompactionDisplayRow(message)) {
      return true;
    }
    if (
      !isSpecialMessage(message) &&
      message.role === 'assistant' &&
      !isInvalidForkAssistantDisplayRow(message)
    ) {
      return false;
    }
  }
  return false;
}

export function earlierSettledAssistantIdQuery(sessionId: string, startId: number): SQL {
  return sql`SELECT a.id AS id
    FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE a.session_id = ${sessionId}
      AND coalesce(+a.role, '') IN ('assistant', '')
      AND a.id < ${startId}
      AND json_valid(a.data_json)
      AND json_type(a.data_json) = 'object'
      AND coalesce(nullif(a.role, ''), json_extract(a.data_json, '$.role')) = 'assistant'
      AND (a.source IS NULL OR a.source NOT IN ('optimistic', 'error', 'turn-preparation'))
      AND coalesce(json_extract(a.data_json, '$.finish_reason'), '') <> 'error'
      AND coalesce(json_extract(a.data_json, '$.finishReason'), '') <> 'error'
      AND json_type(a.data_json, '$.preparation_error') IS NULL
      AND NOT (coalesce(json_type(a.data_json, '$.kind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.kind'), '')) > 0)
      AND NOT (coalesce(json_type(a.data_json, '$.displayKind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.displayKind'), '')) > 0)
      AND json_type(a.data_json, '$.delivered_as') IS NULL
    ORDER BY a.id DESC
    LIMIT 1`;
}
