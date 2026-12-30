import { and, eq, sql, type SQL } from 'drizzle-orm';

import type { AppDb } from '../../../../../infra/db/client.js';
import { messageRows } from '../../../../../infra/db/schema/messages.js';
import { isSpecialDisplayMessageRow, isUserMessageId } from '../../../shared/user-message-id.js';
import type { DisplayMessageRecord } from '../contract.js';

export interface SharedBoundaryRowColumns {
  readonly id: number;
  readonly msg_id: string;
  readonly role: string | null;
  readonly json_role: string | null;
  readonly turn_id: string | null;
  readonly json_turn_id_type: string | null;
  readonly json_turn_id: string | null;
  readonly meta_turn_id: string | null;
  readonly kind: string | null;
  readonly display_kind: string | null;
  readonly delivered_as_type: string | null;
  readonly source: string | null;
  readonly finish_reason: string | null;
  readonly finish_reason_camel: string | null;
  readonly has_preparation_error: number;
}

/**
 * Shared SQLite string-only display content selector (`msg_content ?? msgContent` with strict
 * `json_type = 'text'` checking so JSON objects/arrays never serialize into fake asset markup).
 */
export function displayContentTextSql(tableAlias?: string): SQL {
  const dataJson = tableAlias ? sql.raw(`${tableAlias}.data_json`) : sql.raw('data_json');
  return sql`CASE
    WHEN json_type(${dataJson}, '$.msg_content') = 'text'
      THEN json_extract(${dataJson}, '$.msg_content')
    WHEN json_type(${dataJson}, '$.msg_content') IS NULL
      OR json_type(${dataJson}, '$.msg_content') = 'null'
      THEN CASE
        WHEN json_type(${dataJson}, '$.msgContent') = 'text'
          THEN json_extract(${dataJson}, '$.msgContent')
        ELSE NULL
      END
    ELSE NULL
  END`;
}

/**
 * Shared SQLite effective turnId expression matching `decodeDisplayMessage` / `resolveTurnId`:
 * an explicit empty string `turnId: ""` on `data_json` stops fallback to `meta.turnId` (`??`).
 */
export function jsonEffectiveTurnIdSql(tableAlias?: string): SQL {
  const dataJson = tableAlias ? sql.raw(`${tableAlias}.data_json`) : sql.raw('data_json');
  return sql`CASE
    WHEN json_type(${dataJson}, '$.turnId') = 'text'
      THEN nullif(json_extract(${dataJson}, '$.turnId'), '')
    WHEN (json_type(${dataJson}, '$.turnId') IS NULL OR json_type(${dataJson}, '$.turnId') = 'null')
      AND json_type(${dataJson}, '$.meta.turnId') = 'text'
      THEN nullif(json_extract(${dataJson}, '$.meta.turnId'), '')
    ELSE NULL
  END`;
}

/**
 * Fail-closed row validity predicate matching `decodeDisplayMessage` in `codec.ts`:
 * `data_json` must be a JSON object whose `msg_id` matches the column `msg_id`, and any
 * non-empty `source_context_json` must be a JSON object.
 */
export function validDisplayRowSql(tableAlias?: string): SQL {
  const col = (name: string) => (tableAlias ? sql.raw(`${tableAlias}.${name}`) : sql.raw(name));
  const dataJson = col('data_json');
  const msgId = col('msg_id');
  const sourceCtx = col('source_context_json');
  return sql`CASE
    WHEN json_valid(${dataJson})
      AND json_type(${dataJson}) = 'object'
      AND json_type(${dataJson}, '$.msg_id') = 'text'
      AND json_extract(${dataJson}, '$.msg_id') = ${msgId}
      AND (
        ${sourceCtx} IS NULL
        OR ${sourceCtx} = ''
        OR (json_valid(${sourceCtx}) AND json_type(${sourceCtx}) = 'object')
      )
    THEN 1 ELSE 0 END`;
}

/**
 * Shared SELECT projection for `SharedBoundaryRowColumns`, reused by both action projection
 * (`turn-start.ts` / `action-projection.ts`) and Fork boundary projection (`fork-boundary-rows.ts`).
 * Preserves explicit JSON `null` on `delivered_as` (`json_type = 'null'`) so `delivered_as !== undefined`
 * matches full `JSON.parse` decoding in `isSpecialDisplayMessageRow`.
 */
export function sharedBoundarySelectColumns(): SQL {
  const validObj = sql`json_valid(data_json) AND json_type(data_json) = 'object'`;
  return sql`
    id,
    msg_id,
    role,
    CASE WHEN (role IS NULL OR role = '') AND (${validObj}) THEN json_extract(data_json, '$.role') ELSE NULL END AS json_role,
    turn_id,
    CASE WHEN (turn_id IS NULL OR turn_id = '') AND (${validObj}) THEN json_type(data_json, '$.turnId') ELSE NULL END AS json_turn_id_type,
    CASE WHEN (turn_id IS NULL OR turn_id = '') AND (${validObj}) AND json_type(data_json, '$.turnId') = 'text' THEN json_extract(data_json, '$.turnId') ELSE NULL END AS json_turn_id,
    CASE WHEN (turn_id IS NULL OR turn_id = '') AND (${validObj}) AND json_type(data_json, '$.meta.turnId') = 'text' THEN json_extract(data_json, '$.meta.turnId') ELSE NULL END AS meta_turn_id,
    CASE WHEN ${validObj} THEN json_extract(data_json, '$.kind') ELSE NULL END AS kind,
    CASE WHEN ${validObj} THEN json_extract(data_json, '$.displayKind') ELSE NULL END AS display_kind,
    CASE WHEN ${validObj} THEN json_type(data_json, '$.delivered_as') ELSE NULL END AS delivered_as_type,
    source,
    CASE WHEN ${validObj} THEN json_extract(data_json, '$.finish_reason') ELSE NULL END AS finish_reason,
    CASE WHEN ${validObj} THEN json_extract(data_json, '$.finishReason') ELSE NULL END AS finish_reason_camel,
    CASE WHEN (${validObj}) AND json_type(data_json, '$.preparation_error') = 'object' THEN 1 ELSE 0 END AS has_preparation_error`;
}

export function setOptionalString(
  target: Record<string, unknown>,
  key: string,
  value: string | null | undefined,
): void {
  if (value) target[key] = value;
}

function resolveBoundaryTurnId(row: SharedBoundaryRowColumns): string | null {
  if (row.turn_id && row.turn_id.length > 0) return row.turn_id;
  if (row.json_turn_id_type !== null && row.json_turn_id_type !== 'null') {
    return row.json_turn_id;
  }
  return row.meta_turn_id;
}

export function applySharedBoundaryFields(
  record: Record<string, unknown>,
  row: SharedBoundaryRowColumns,
): void {
  setOptionalString(record, 'role', row.role || row.json_role);
  setOptionalString(record, 'turnId', resolveBoundaryTurnId(row));
  setOptionalString(record, 'kind', row.kind);
  setOptionalString(record, 'displayKind', row.display_kind);
  if (row.delivered_as_type === 'null') {
    record.delivered_as = null;
  } else if (row.delivered_as_type !== null) {
    record.delivered_as = true;
  }
  setOptionalString(record, 'source', row.source);
  setOptionalString(record, 'finish_reason', row.finish_reason);
  setOptionalString(record, 'finishReason', row.finish_reason_camel);
  if (row.has_preparation_error) record.preparation_error = {};
}

export function boundaryRowTurnId(message: DisplayMessageRecord): string | undefined {
  const turnId = message.turnId ?? message.meta?.turnId;
  return typeof turnId === 'string' && turnId.length > 0 ? turnId : undefined;
}

export type BoundaryRowClassification = 'assistant' | 'boundary-user' | 'mid-turn-user' | 'none';

export function classifyBoundaryConversationRow(
  message: DisplayMessageRecord,
  turnsWithAssistant: Set<string>,
  hasEarlierTurnAssistant: (turnId: string) => boolean,
): BoundaryRowClassification {
  if (isSpecialDisplayMessageRow(message)) return 'none';
  const turnId = boundaryRowTurnId(message);
  if (message.role === 'assistant') {
    if (turnId) turnsWithAssistant.add(turnId);
    return 'assistant';
  }
  if (message.role !== 'user' || !isUserMessageId(message.msg_id)) return 'none';
  if (!turnId) return 'boundary-user';
  if (turnsWithAssistant.has(turnId)) return 'mid-turn-user';
  if (hasEarlierTurnAssistant(turnId)) {
    turnsWithAssistant.add(turnId);
    return 'mid-turn-user';
  }
  return 'boundary-user';
}

export interface UnresolvedTurnScanOptions {
  readonly turnsWithAssistant?: ReadonlySet<string>;
  readonly alreadyChecked?: ReadonlyMap<string, number | null>;
  readonly stopMode?: 'none' | 'first-boundary' | 'both-boundaries';
  readonly initialSawAssistant?: boolean;
  readonly initialSawUser?: boolean;
}

interface UnresolvedTurnSimState {
  readonly simTurns: Set<string>;
  readonly alreadyChecked: ReadonlyMap<string, number | null> | undefined;
  readonly unresolved: Set<string>;
  sawAssistant: boolean;
  sawUser: boolean;
}

function stepUnresolvedTurnRow(
  message: DisplayMessageRecord | undefined,
  state: UnresolvedTurnSimState,
): boolean {
  if (!message || isSpecialDisplayMessageRow(message)) return false;
  const turnId = boundaryRowTurnId(message);
  if (message.role === 'assistant') {
    if (turnId) state.simTurns.add(turnId);
    state.sawAssistant = true;
    return true;
  }
  if (message.role !== 'user' || !isUserMessageId(message.msg_id)) return false;
  if (!turnId) {
    state.sawUser = true;
    return true;
  }
  if (!state.simTurns.has(turnId) && !state.alreadyChecked?.has(turnId)) {
    state.unresolved.add(turnId);
  }
  return false;
}

/**
 * Shared chronological collector for committed user Turns that have not yet seen an earlier
 * non-special Assistant row, parameterized only by the caller's window stopping rule (`F-e790fb`).
 */
export function collectChronologicalUnresolvedTurns(
  messages: readonly (DisplayMessageRecord | undefined)[],
  options: UnresolvedTurnScanOptions = {},
): string[] {
  const stopMode = options.stopMode ?? 'none';
  const state: UnresolvedTurnSimState = {
    simTurns: new Set(options.turnsWithAssistant),
    alreadyChecked: options.alreadyChecked,
    unresolved: new Set(),
    sawAssistant: options.initialSawAssistant ?? false,
    sawUser: options.initialSawUser ?? false,
  };
  for (const message of messages) {
    if (stopMode === 'both-boundaries' && state.sawAssistant && state.sawUser) break;
    const hitImmediateBoundary = stepUnresolvedTurnRow(message, state);
    if (stopMode === 'first-boundary' && hitImmediateBoundary) break;
  }
  return [...state.unresolved];
}

/**
 * Shared rewind-target lookup resolving effective role across both populated `role` columns and
 * legacy empty-role rows whose role lives in `data_json.role` (`F-0fb707`).
 */
export function findRewindTargetRow(
  db: AppDb,
  sessionId: string,
  fromMessageId: string,
): { readonly id: number; readonly effectiveRole: string | null } | undefined {
  return db
    .select({
      id: messageRows.id,
      effectiveRole: sql<
        string | null
      >`coalesce(nullif(${messageRows.role}, ''), CASE WHEN json_valid(${messageRows.dataJson}) AND json_type(${messageRows.dataJson}) = 'object' THEN json_extract(${messageRows.dataJson}, '$.role') END)`,
    })
    .from(messageRows)
    .where(and(eq(messageRows.sessionId, sessionId), eq(messageRows.messageId, fromMessageId)))
    .get();
}
