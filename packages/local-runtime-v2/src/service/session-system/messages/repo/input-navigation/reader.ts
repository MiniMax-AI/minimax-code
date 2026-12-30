import { sql } from 'drizzle-orm';

import type { AppDb } from '../../../../../infra/db/client.js';
import { messageRows } from '../../../../../infra/db/schema/messages.js';
import { sessions } from '../../../../../infra/db/schema/sessions.js';
import {
  displayContentTextSql,
  validDisplayRowSql,
} from '../boundary-queries/shared-row-fields.js';
import {
  latestAssistantHeadQuery,
  userCandidateRoleQuery,
  type InputNavigationAssistantHeadRow,
  type InputNavigationUserCandidateRow,
} from './user-assistant-queries.js';
import {
  windowAssetsQuery,
  windowCandidateDiffMessageIdsQuery,
  windowDiffRowIdsQuery,
  type InputNavigationAssetRow,
  type InputNavigationRowWindow,
} from './window-queries.js';

const DIFF_LOOKUP_CHUNK_SIZE = 200;

export type {
  InputNavigationAssistantHeadRow,
  InputNavigationUserCandidateRow,
} from './user-assistant-queries.js';
export type { InputNavigationAssetRow, InputNavigationRowWindow } from './window-queries.js';

export interface InputNavigationSnapshotWatermark {
  readonly sessionExists: boolean;
  readonly maxRowId: number;
  readonly totalRows: number;
}

export function readInputNavigationSnapshotWatermark(
  db: AppDb,
  sessionId: string,
): InputNavigationSnapshotWatermark {
  const found = db.get<{ readonly found: number }>(
    sql`SELECT 1 AS found FROM ${sessions} WHERE session_id = ${sessionId} LIMIT 1`,
  );
  if (!found) {
    return { sessionExists: false, maxRowId: 0, totalRows: 0 };
  }
  const counts = db.get<{ readonly maxRowId: number; readonly totalRows: number }>(sql`
    SELECT coalesce(max(m.id), 0) AS maxRowId, count(*) AS totalRows
    FROM ${messageRows} AS m INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE m.session_id = ${sessionId}
  `);
  return {
    sessionExists: true,
    maxRowId: counts?.maxRowId ?? 0,
    totalRows: counts?.totalRows ?? 0,
  };
}

/**
 * Verifies after an out-of-transaction diff lookup that the Session still exists and no rows at or
 * before `maxRowId` were deleted by a concurrent Rewind. Pure appends (`id > maxRowId`) leave the
 * captured single-transaction snapshot valid.
 */
export function verifyInputNavigationSnapshotPreEndRows(
  db: AppDb,
  sessionId: string,
  maxRowId: number,
  expectedRowsAtOrBeforeMax: number,
): { readonly sessionExists: boolean; readonly intact: boolean } {
  const found = db.get<{ readonly found: number }>(
    sql`SELECT 1 AS found FROM ${sessions} WHERE session_id = ${sessionId} LIMIT 1`,
  );
  if (!found) return { sessionExists: false, intact: false };
  if (expectedRowsAtOrBeforeMax === 0) return { sessionExists: true, intact: true };
  const row = db.get<{ readonly countBeforeEnd: number }>(sql`
    SELECT count(*) AS countBeforeEnd
    FROM ${messageRows} AS m INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE m.session_id = ${sessionId} AND m.id <= ${maxRowId}
  `);
  return {
    sessionExists: true,
    intact: (row?.countBeforeEnd ?? 0) === expectedRowsAtOrBeforeMax,
  };
}

export function readInputNavigationUserCandidateRows(
  db: AppDb,
  sessionId: string,
  options?: { readonly requireValidRow?: boolean },
): readonly InputNavigationUserCandidateRow[] {
  // Separate equality probes on (session_id, role, id) guarantee SQLite never falls back to
  // scanning assistant table leaf pages when sqlite_stat1 is absent.
  const typedUsers = db.all<InputNavigationUserCandidateRow>(
    userCandidateRoleQuery(sessionId, sql`u.role = 'user'`, options),
  );
  const emptyRoleRows = db.all<InputNavigationUserCandidateRow>(
    userCandidateRoleQuery(sessionId, sql`u.role = ''`, options),
  );
  const nullRoleRows = db.all<InputNavigationUserCandidateRow>(
    userCandidateRoleQuery(sessionId, sql`u.role IS NULL`, options),
  );
  if (emptyRoleRows.length === 0 && nullRoleRows.length === 0) {
    return typedUsers;
  }
  return [...typedUsers, ...emptyRoleRows, ...nullRoleRows].sort(
    (left, right) => left.id - right.id,
  );
}

export interface AssistantHeadBatchInput {
  readonly sessionId: string;
  readonly startRowId: number;
  readonly endRowId?: number;
  readonly limit: number;
  readonly requireValidRow?: boolean;
}

export function readInputNavigationAssistantHeadBatch(
  db: AppDb,
  input: AssistantHeadBatchInput,
): readonly InputNavigationAssistantHeadRow[] {
  return db.all<InputNavigationAssistantHeadRow>(
    latestAssistantHeadQuery(input.sessionId, input.startRowId, {
      endRowId: input.endRowId,
      limit: input.limit,
      requireValidRow: input.requireValidRow,
    }),
  );
}

export function readInputNavigationWindowAssets(
  db: AppDb,
  sessionId: string,
  window: InputNavigationRowWindow,
): readonly InputNavigationAssetRow[] {
  return db
    .all<InputNavigationAssetRow>(windowAssetsQuery(sessionId, window))
    .sort(
      (left, right) =>
        left.messageRowId - right.messageRowId ||
        left.assetIndex - right.assetIndex ||
        left.assetRowId - right.assetRowId,
    );
}

export interface FallbackAssistantAssetCandidateRow {
  readonly id: number;
  readonly messageId: string;
  readonly createdAtMs: number;
  readonly msgContent: string;
}

/**
 * Fallback window scan used only when `ensureAssetsReady` encounters a corrupt historical message
 * row and cannot rebuild the durable asset index. Skips malformed rows while extracting explicit
 * `<deliver-assets>` / `<media>` items from valid assistant messages in `window`.
 */
export function readInputNavigationWindowFallbackAssetCandidates(
  db: AppDb,
  sessionId: string,
  window: InputNavigationRowWindow,
): readonly FallbackAssistantAssetCandidateRow[] {
  const upperBound = window.endRowId === undefined ? sql`` : sql` AND a.id < ${window.endRowId}`;
  const selectedContentExpr = displayContentTextSql('a');
  return db.all<FallbackAssistantAssetCandidateRow>(sql`
    SELECT
      a.id AS id,
      a.msg_id AS messageId,
      a.created_at_ms AS createdAtMs,
      ${selectedContentExpr} AS msgContent
    FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE a.session_id = ${sessionId}
      AND a.id >= ${window.startRowId}${upperBound}
      AND coalesce(+a.role, '') IN ('assistant', '')
      AND (${validDisplayRowSql('a')}) = 1
      AND coalesce(nullif(a.role, ''), json_extract(a.data_json, '$.role')) = 'assistant'
      AND (${selectedContentExpr}) IS NOT NULL
    ORDER BY a.id ASC
  `);
}

export function readInputNavigationWindowCandidateDiffMessageIds(
  db: AppDb,
  sessionId: string,
  window: InputNavigationRowWindow,
  options?: { readonly requireValidRow?: boolean },
): readonly string[] {
  return db
    .all<{
      readonly messageId: string;
    }>(windowCandidateDiffMessageIdsQuery(sessionId, window, options))
    .map((row) => row.messageId);
}

export interface WindowDiffRowIdsInput {
  readonly sessionId: string;
  readonly messageIds: readonly string[];
  readonly window: InputNavigationRowWindow;
  readonly requireValidRow?: boolean;
}

export function readInputNavigationWindowDiffRowIds(
  db: AppDb,
  input: WindowDiffRowIdsInput,
): ReadonlyMap<string, number> {
  if (input.messageIds.length === 0) return new Map();
  const rowIdByMessageId = new Map<string, number>();
  for (let index = 0; index < input.messageIds.length; index += DIFF_LOOKUP_CHUNK_SIZE) {
    const chunk = input.messageIds.slice(index, index + DIFF_LOOKUP_CHUNK_SIZE);
    const rows = db.all<{ readonly id: number; readonly messageId: string }>(
      windowDiffRowIdsQuery(input.sessionId, chunk, input.window, {
        requireValidRow: input.requireValidRow,
      }),
    );
    for (const row of rows) {
      rowIdByMessageId.set(row.messageId, row.id);
    }
  }
  return rowIdByMessageId;
}
