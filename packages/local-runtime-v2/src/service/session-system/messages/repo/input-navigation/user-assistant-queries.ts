import { sql, type SQL } from 'drizzle-orm';

import { messageRows } from '../../../../../infra/db/schema/messages.js';
import { validDisplayRowSql } from '../boundary-queries/shared-row-fields.js';

export interface InputNavigationUserCandidateRow {
  readonly id: number;
  readonly messageId: string;
  readonly role: string | null;
  readonly source: string | null;
  readonly createdAtMs: number;
  readonly dataJson: string | null;
}

export interface InputNavigationAssistantHeadRow {
  readonly id: number;
  readonly messageId: string;
  readonly createdAtMs: number;
  readonly contentJson: string;
}

/**
 * Explicit INDEXED BY queries pinned for deterministic query plans regardless of whether
 * `sqlite_stat1` (ANALYZE) is populated.
 * @internal Exported for query-plan verification tests.
 */
export function userCandidateRoleQuery(
  sessionId: string,
  rolePredicate: SQL,
  options?: { readonly requireValidRow?: boolean },
): SQL {
  const extraValid = options?.requireValidRow ? sql` AND (${validDisplayRowSql('u')}) = 1` : sql``;
  return sql`SELECT
      u.id AS id,
      u.msg_id AS messageId,
      u.role AS role,
      u.source AS source,
      u.created_at_ms AS createdAtMs,
      CASE WHEN json_valid(u.data_json) THEN
        CASE WHEN json_type(u.data_json) = 'object' THEN json_object(
          'role', json_extract(u.data_json, '$.role'),
          'source', json_extract(u.data_json, '$.source'),
          'kind', json_extract(u.data_json, '$.kind'),
          'displayKind', json_extract(u.data_json, '$.displayKind'),
          'msg_content', json_extract(u.data_json, '$.msg_content'),
          'msgContent', json_extract(u.data_json, '$.msgContent')
        ) END END AS dataJson
    FROM ${messageRows} AS u INDEXED BY idx_local_runtime_message_rows_session_role_id
    WHERE u.session_id = ${sessionId} AND ${rolePredicate}${extraValid}
    ORDER BY u.id ASC`;
}

export interface AssistantHeadQueryOptions {
  readonly endRowId?: number;
  readonly limit?: number;
  readonly requireValidRow?: boolean;
}

/** @internal Exported for query-plan verification tests. */
export function latestAssistantHeadQuery(
  sessionId: string,
  startRowId: number,
  endRowIdOrOptions?: number | AssistantHeadQueryOptions,
  limit = 1,
): SQL {
  const opts: AssistantHeadQueryOptions =
    typeof endRowIdOrOptions === 'object'
      ? endRowIdOrOptions
      : { endRowId: endRowIdOrOptions, limit };
  const upperBound = opts.endRowId === undefined ? sql`` : sql` AND a.id < ${opts.endRowId}`;
  const rowLimit = opts.limit ?? 1;
  const validPredicate = opts.requireValidRow
    ? sql`(${validDisplayRowSql('a')}) = 1`
    : sql`json_valid(a.data_json) AND json_type(a.data_json) = 'object'`;
  return sql`SELECT
      a.id AS id,
      a.msg_id AS messageId,
      a.created_at_ms AS createdAtMs,
      json_extract(a.data_json, '$.msg_content', '$.msgContent') AS contentJson
    FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE a.session_id = ${sessionId}
      AND a.id > ${startRowId}${upperBound}
      AND coalesce(+a.role, '') IN ('assistant', '')
      AND ${validPredicate}
      AND coalesce(nullif(a.role, ''), json_extract(a.data_json, '$.role')) = 'assistant'
      AND json_extract(a.data_json, '$.kind') IS NULL
      AND json_extract(a.data_json, '$.displayKind') IS NULL
    ORDER BY a.id DESC
    LIMIT ${rowLimit}`;
}
