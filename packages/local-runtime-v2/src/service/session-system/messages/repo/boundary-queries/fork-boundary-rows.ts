import { bunnyReplyPrimaryId } from '@mavis/shared/agent-coordination';
import { inArray, sql } from 'drizzle-orm';

import type { AppDb } from '../../../../../infra/db/client.js';
import { messageRows } from '../../../../../infra/db/schema/messages.js';
import {
  resolveForkDisplayBoundary,
  type ForkDisplayBoundary,
} from '../../../fork/display-boundary.js';
import {
  isInvalidForkAssistantDisplayRow,
  isSpecialDisplayMessageRow,
} from '../../../shared/user-message-id.js';
import { isBunnyReplyCompanion } from '../../query/canonical-assistant-boundaries.js';
import { MessageDataCorruptionError, type DisplayMessageRecord } from '../contract.js';
import { readVerifiedPrefixWatermark, recordVerifiedPrefixWatermark } from './prefix-watermark.js';
import {
  applySharedBoundaryFields,
  boundaryRowTurnId,
  classifyBoundaryConversationRow,
  collectChronologicalUnresolvedTurns,
  setOptionalString,
  sharedBoundarySelectColumns,
  validDisplayRowSql,
  type SharedBoundaryRowColumns,
} from './shared-row-fields.js';
import { earlierTurnAssistantIdsQuery } from './turn-start.js';

const BACKWARD_SCAN_BATCH = 64;
const FORWARD_SCAN_BATCH = 32;
const ELIDED_NON_BOUNDARY_KIND = '__elided_non_boundary__';

interface HeaderRow {
  readonly id: number;
  readonly msg_id: string;
}

interface ProjectedForkRow extends SharedBoundaryRowColumns {
  readonly valid_row: number;
  readonly canonical_message_id: string | null;
  readonly msg_content_source: string | null;
  readonly compaction_json: string | null;
}

interface ForkHydrationContext {
  readonly db: AppDb;
  readonly sessionId: string;
  readonly headers: readonly HeaderRow[];
  readonly indexById: ReadonlyMap<number, number>;
  readonly indexByMsgId: ReadonlyMap<string, number>;
  readonly hydratedByIndex: Map<number, DisplayMessageRecord>;
  hydrateIndices(indices: readonly number[]): void;
  hydrateRange(startInclusive: number, endExclusive: number): void;
}

function assertValidForkRow(sessionId: string, row: ProjectedForkRow): void {
  if (!row.valid_row) {
    throw new MessageDataCorruptionError(sessionId, row.msg_id);
  }
}

function parseCompactionRecord(
  sessionId: string,
  row: ProjectedForkRow,
): DisplayMessageRecord | undefined {
  if (row.kind !== 'compaction' || !row.compaction_json) return undefined;
  assertValidForkRow(sessionId, row);
  const parsed = JSON.parse(row.compaction_json) as Record<string, unknown>;
  const copy: Record<string, unknown> = { ...parsed, msg_id: row.msg_id };
  delete copy.source;
  delete copy.sourceContext;
  if (row.source) copy.source = row.source;
  return copy as DisplayMessageRecord;
}

function toForkDisplayRecord(sessionId: string, row: ProjectedForkRow): DisplayMessageRecord {
  assertValidForkRow(sessionId, row);
  const compaction = parseCompactionRecord(sessionId, row);
  if (compaction) return compaction;
  const record: Record<string, unknown> = { msg_id: row.msg_id };
  applySharedBoundaryFields(record, row);
  setOptionalString(record, 'canonical_message_id', row.canonical_message_id);
  setOptionalString(record, 'msg_content_source', row.msg_content_source);
  return record as DisplayMessageRecord;
}

function queryForkRowsByIds(
  db: AppDb,
  sessionId: string,
  ids: readonly number[],
): ProjectedForkRow[] {
  if (ids.length === 0) return [];
  const validObj = sql`json_valid(data_json) AND json_type(data_json) = 'object'`;
  return db.all<ProjectedForkRow>(sql`
    SELECT
      ${sharedBoundarySelectColumns()},
      ${validDisplayRowSql()} AS valid_row,
      CASE WHEN ${validObj} THEN json_extract(data_json, '$.canonical_message_id') ELSE NULL END AS canonical_message_id,
      CASE WHEN instr(msg_id, '-msg-') > 0 AND (${validObj}) THEN json_extract(data_json, '$.msg_content_source') ELSE NULL END AS msg_content_source,
      CASE WHEN (${validObj}) AND json_extract(data_json, '$.kind') = 'compaction' THEN data_json ELSE NULL END AS compaction_json
    FROM ${messageRows}
    WHERE session_id = ${sessionId} AND ${inArray(messageRows.id, [...ids])}
    ORDER BY id ASC
  `);
}

function isValidAssistantAnchor(message: DisplayMessageRecord | undefined): boolean {
  return Boolean(
    message &&
    !isSpecialDisplayMessageRow(message) &&
    message.role === 'assistant' &&
    !isInvalidForkAssistantDisplayRow(message) &&
    !isBunnyReplyCompanion(message),
  );
}

function createHydrationContext(
  db: AppDb,
  sessionId: string,
  headers: readonly HeaderRow[],
): ForkHydrationContext {
  const indexById = new Map<number, number>();
  const indexByMsgId = new Map<string, number>();
  headers.forEach((header, index) => {
    indexById.set(header.id, index);
    indexByMsgId.set(header.msg_id, index);
  });
  const hydratedByIndex = new Map<number, DisplayMessageRecord>();

  const hydrateIndices = (indices: readonly number[]) => {
    const missingIds = indices.flatMap((idx) => {
      const header = headers[idx];
      return header && !hydratedByIndex.has(idx) ? [header.id] : [];
    });
    if (missingIds.length === 0) return;
    for (const row of queryForkRowsByIds(db, sessionId, missingIds)) {
      const idx = indexById.get(row.id);
      if (idx !== undefined) hydratedByIndex.set(idx, toForkDisplayRecord(sessionId, row));
    }
  };

  const hydrateRange = (startInclusive: number, endExclusive: number) => {
    const batch: number[] = [];
    for (let i = startInclusive; i < endExclusive; i += 1) batch.push(i);
    hydrateIndices(batch);
  };

  return {
    db,
    sessionId,
    headers,
    indexById,
    indexByMsgId,
    hydratedByIndex,
    hydrateIndices,
    hydrateRange,
  };
}

function rangeHasValidAnchor(
  ctx: ForkHydrationContext,
  startInclusive: number,
  endInclusive: number,
): boolean {
  for (let i = startInclusive; i <= endInclusive; i += 1) {
    if (isValidAssistantAnchor(ctx.hydratedByIndex.get(i))) return true;
  }
  return false;
}

function seekBackwardToValidAnchor(
  ctx: ForkHydrationContext,
  initialStart: number,
  targetIndex: number,
): number {
  let windowStart = initialStart;
  ctx.hydrateRange(windowStart, targetIndex + 1);
  if (rangeHasValidAnchor(ctx, windowStart, targetIndex)) return windowStart;
  while (windowStart > 0) {
    const nextStart = Math.max(0, windowStart - BACKWARD_SCAN_BATCH);
    ctx.hydrateRange(nextStart, windowStart);
    const foundInBatch = rangeHasValidAnchor(ctx, nextStart, windowStart - 1);
    windowStart = nextStart;
    if (foundInBatch) break;
  }
  return windowStart;
}

function collectAssistantTurnsInRange(
  ctx: ForkHydrationContext,
  startInclusive: number,
  endInclusive: number,
): Set<string> {
  const turns = new Set<string>();
  for (let i = startInclusive; i <= endInclusive; i += 1) {
    const msg = ctx.hydratedByIndex.get(i);
    const turnId = msg && !isSpecialDisplayMessageRow(msg) ? boundaryRowTurnId(msg) : undefined;
    if (msg?.role === 'assistant' && turnId) turns.add(turnId);
  }
  return turns;
}

interface ForwardScanTurnCache {
  readonly beforeRowId: number;
  readonly turnsWithAssistant: Set<string>;
  readonly checked: Map<string, number | null>;
}

function collectForwardBatchCandidateTurns(
  ctx: ForkHydrationContext,
  range: { readonly start: number; readonly end: number },
  progress: { readonly sawAssistant: boolean; readonly sawUser: boolean },
  cache: ForwardScanTurnCache,
): string[] {
  const slice: Array<DisplayMessageRecord | undefined> = [];
  for (let i = range.start; i < range.end; i += 1) {
    slice.push(ctx.hydratedByIndex.get(i));
  }
  return collectChronologicalUnresolvedTurns(slice, {
    turnsWithAssistant: cache.turnsWithAssistant,
    alreadyChecked: cache.checked,
    stopMode: 'both-boundaries',
    initialSawAssistant: progress.sawAssistant,
    initialSawUser: progress.sawUser,
  });
}

function seedForwardBatchTurns(
  ctx: ForkHydrationContext,
  turnIds: readonly string[],
  cache: ForwardScanTurnCache,
): void {
  if (turnIds.length === 0) return;
  const rows = ctx.db.all<{ id: number | null }>(
    earlierTurnAssistantIdsQuery(ctx.sessionId, turnIds, cache.beforeRowId),
  );
  const toHydrate: number[] = [];
  turnIds.forEach((turnId, index) => {
    const id = rows[index]?.id ?? null;
    cache.checked.set(turnId, id);
    const idx = id === null ? undefined : ctx.indexById.get(id);
    if (idx !== undefined) toHydrate.push(idx);
  });
  if (toHydrate.length > 0) ctx.hydrateIndices(toHydrate);
}

function scanForwardForkBoundaries(
  ctx: ForkHydrationContext,
  startCursor: number,
  cache: ForwardScanTurnCache,
): void {
  let sawAssistant = false;
  let sawUser = false;
  let cursor = startCursor;
  const hasEarlierAssistant = (turnId: string): boolean => {
    if (cache.turnsWithAssistant.has(turnId)) return true;
    if (!cache.checked.has(turnId)) seedForwardBatchTurns(ctx, [turnId], cache);
    return (cache.checked.get(turnId) ?? null) !== null;
  };
  while (cursor < ctx.headers.length && !(sawAssistant && sawUser)) {
    const end = Math.min(ctx.headers.length, cursor + FORWARD_SCAN_BATCH);
    ctx.hydrateRange(cursor, end);
    const batchTurns = collectForwardBatchCandidateTurns(
      ctx,
      { start: cursor, end },
      { sawAssistant, sawUser },
      cache,
    );
    seedForwardBatchTurns(ctx, batchTurns, cache);
    for (let i = cursor; i < end; i += 1) {
      const msg = ctx.hydratedByIndex.get(i);
      const kind = msg
        ? classifyBoundaryConversationRow(msg, cache.turnsWithAssistant, hasEarlierAssistant)
        : 'none';
      if (kind === 'assistant') sawAssistant = true;
      if (kind === 'boundary-user') sawUser = true;
      if (sawAssistant && sawUser) return;
    }
    cursor = end;
  }
}

function hydrateExplicitForkWindow(ctx: ForkHydrationContext, requestedMsgId: string): void {
  const targetIndex = ctx.indexByMsgId.get(requestedMsgId);
  if (targetIndex === undefined) return;
  const primaryIndex = ctx.indexByMsgId.get(bunnyReplyPrimaryId(requestedMsgId));
  const initialStart =
    primaryIndex !== undefined ? Math.min(targetIndex, primaryIndex) : targetIndex;
  const windowStart = seekBackwardToValidAnchor(ctx, initialStart, targetIndex);
  const startHeader = ctx.headers[windowStart];
  if (!startHeader) return;

  const turnsWithAssistant = collectAssistantTurnsInRange(ctx, windowStart, targetIndex);
  scanForwardForkBoundaries(ctx, targetIndex + 1, {
    beforeRowId: startHeader.id,
    turnsWithAssistant,
    checked: new Map(),
  });
}

function hydrateCompanionPrimaryIfNeeded(
  ctx: ForkHydrationContext,
  msg: DisplayMessageRecord,
  windowStart: number,
): void {
  if (!isBunnyReplyCompanion(msg) || typeof msg.msg_id !== 'string') return;
  const primaryIdx = ctx.indexByMsgId.get(bunnyReplyPrimaryId(msg.msg_id));
  if (primaryIdx !== undefined && primaryIdx < windowStart) {
    ctx.hydrateIndices([primaryIdx]);
  }
}

function batchHasValidTailAssistant(
  ctx: ForkHydrationContext,
  batchStart: number,
  batchEndExclusive: number,
): boolean {
  for (let i = batchEndExclusive - 1; i >= batchStart; i -= 1) {
    const msg = ctx.hydratedByIndex.get(i);
    if (!msg || isSpecialDisplayMessageRow(msg) || msg.role !== 'assistant') continue;
    hydrateCompanionPrimaryIfNeeded(ctx, msg, batchStart);
    if (!isInvalidForkAssistantDisplayRow(msg)) return true;
  }
  return false;
}

function collectUnresolvedTailUserTurns(ctx: ForkHydrationContext, windowStart: number): string[] {
  const slice: Array<DisplayMessageRecord | undefined> = [];
  for (let i = windowStart; i < ctx.headers.length; i += 1) {
    slice.push(ctx.hydratedByIndex.get(i));
  }
  return collectChronologicalUnresolvedTurns(slice);
}

function hydrateLatestForkWindow(ctx: ForkHydrationContext): void {
  let windowStart = ctx.headers.length;
  while (windowStart > 0) {
    const prevStart = windowStart;
    const nextStart = Math.max(0, windowStart - BACKWARD_SCAN_BATCH);
    ctx.hydrateRange(nextStart, prevStart);
    windowStart = nextStart;
    if (batchHasValidTailAssistant(ctx, nextStart, prevStart)) break;
  }
  const startHeader = ctx.headers[windowStart];
  if (windowStart <= 0 || !startHeader) return;
  const neededTurns = collectUnresolvedTailUserTurns(ctx, windowStart);
  if (neededTurns.length === 0) return;

  const earlierIds = ctx.db
    .all<{
      id: number | null;
    }>(earlierTurnAssistantIdsQuery(ctx.sessionId, neededTurns, startHeader.id))
    .flatMap((row) => (row.id == null ? [] : [row.id]));
  ctx.hydrateIndices(
    earlierIds.flatMap((id) => {
      const idx = ctx.indexById.get(id);
      return idx === undefined ? [] : [idx];
    }),
  );
}

function buildProjectedRows(ctx: ForkHydrationContext): DisplayMessageRecord[] {
  return ctx.headers.map(
    (header, index) =>
      ctx.hydratedByIndex.get(index) ?? {
        msg_id: header.msg_id,
        kind: ELIDED_NON_BOUNDARY_KIND,
      },
  );
}

/**
 * When the chosen Fork boundary selects or adsorbs a `compaction` row, hydrates every production
 * `compaction-*` row by PK (zero JSON scan). Custom non-`compaction-*` rows are queried only when
 * `includeAllCompactions` is explicitly requested by positional generation fallback (`F-ad7115`).
 */
function hydrateCompactionRowsIfNeeded(
  ctx: ForkHydrationContext,
  initialBoundary: ForkDisplayBoundary,
  includeAllCompactions: boolean,
): boolean {
  if (!initialBoundary.compaction) return false;
  const beforeSize = ctx.hydratedByIndex.size;

  const headerCompactionIndices = ctx.headers.flatMap((header, index) =>
    header.msg_id.startsWith('compaction-') ? [index] : [],
  );
  ctx.hydrateIndices(headerCompactionIndices);
  if (!includeAllCompactions) return ctx.hydratedByIndex.size !== beforeSize;

  const customCompactionIds = ctx.db
    .all<{ id: number }>(
      sql`
      SELECT id FROM ${messageRows} INDEXED BY idx_local_runtime_message_rows_session_id
      WHERE session_id = ${ctx.sessionId}
        AND substr(msg_id, 1, 11) <> 'compaction-'
        AND json_valid(data_json)
        AND json_type(data_json) = 'object'
        AND json_extract(data_json, '$.kind') = 'compaction'
    `,
    )
    .map((row) => row.id);
  ctx.hydrateIndices(
    customCompactionIds.flatMap((id) => {
      const idx = ctx.indexById.get(id);
      return idx === undefined ? [] : [idx];
    }),
  );
  return ctx.hydratedByIndex.size !== beforeSize;
}

function resolveIncrementalVerifiedWatermark(
  ctx: ForkHydrationContext,
  throughHeader: HeaderRow,
  expectedCountThrough: number,
): { readonly lowerExclusiveId: number; readonly shouldAdvance: boolean } {
  const verified = readVerifiedPrefixWatermark(ctx.db, ctx.sessionId);
  const watermarkIntact =
    verified !== undefined &&
    verified.rowCount > 0 &&
    verified.rowCount <= ctx.headers.length &&
    ctx.headers[verified.rowCount - 1]?.id === verified.maxId;
  if (!watermarkIntact) {
    return { lowerExclusiveId: 0, shouldAdvance: true };
  }
  if (verified.maxId >= throughHeader.id) {
    return { lowerExclusiveId: throughHeader.id, shouldAdvance: false };
  }
  return {
    lowerExclusiveId: verified.maxId,
    shouldAdvance: expectedCountThrough > verified.rowCount,
  };
}

/**
 * Validates every unverified row `(verifiedThroughId .. throughHeader.id]` in the prefix that
 * `copyPrefixInTransaction` will copy if the user executes Fork, advancing the per-(db, sessionId)
 * verified watermark so repeated read-only Fork preflights only inspect newly appended rows. Any
 * repository write/delete invalidates the Session's watermark, and `copyPrefixInTransaction` always
 * re-validates every copied row via `decodeDisplayMessage`.
 */
function assertForkPrefixIntegrity(ctx: ForkHydrationContext, boundary: ForkDisplayBoundary): void {
  if (!boundary.assistant || boundary.throughDisplayIndex < 0) return;
  const throughHeader = ctx.headers[boundary.throughDisplayIndex];
  if (!throughHeader) return;
  const expectedCountThrough = boundary.throughDisplayIndex + 1;
  const { lowerExclusiveId, shouldAdvance } = resolveIncrementalVerifiedWatermark(
    ctx,
    throughHeader,
    expectedCountThrough,
  );
  if (lowerExclusiveId < throughHeader.id) {
    const corrupt = ctx.db.get<{ readonly msg_id: string }>(sql`
      SELECT msg_id
      FROM ${messageRows} INDEXED BY idx_local_runtime_message_rows_session_id
      WHERE session_id = ${ctx.sessionId}
        AND id > ${lowerExclusiveId}
        AND id <= ${throughHeader.id}
        AND NOT (${validDisplayRowSql()})
      LIMIT 1
    `);
    if (corrupt) throw new MessageDataCorruptionError(ctx.sessionId, corrupt.msg_id);
  }
  if (shouldAdvance) {
    recordVerifiedPrefixWatermark(ctx.db, ctx.sessionId, {
      maxId: throughHeader.id,
      rowCount: expectedCountThrough,
    });
  }
}

/**
 * Projects a Session's Display rows for `resolveForkDisplayBoundary` without decoding multi-MB
 * `data_json` payloads on uninvolved historical rows.
 */
export function readForkBoundaryRows(
  db: AppDb,
  sessionId: string,
  assistantDisplayMessageId?: string,
  options?: { readonly includeAllCompactions?: boolean },
): DisplayMessageRecord[] {
  const headers = db.all<HeaderRow>(sql`
    SELECT id, msg_id
    FROM ${messageRows} INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE session_id = ${sessionId}
    ORDER BY id ASC
  `);
  if (headers.length === 0) return [];

  const ctx = createHydrationContext(db, sessionId, headers);
  if (assistantDisplayMessageId !== undefined) {
    hydrateExplicitForkWindow(ctx, assistantDisplayMessageId);
  } else {
    hydrateLatestForkWindow(ctx);
  }
  let projected = buildProjectedRows(ctx);
  let boundary = resolveForkDisplayBoundary(projected, assistantDisplayMessageId);
  if (hydrateCompactionRowsIfNeeded(ctx, boundary, Boolean(options?.includeAllCompactions))) {
    projected = buildProjectedRows(ctx);
    boundary = resolveForkDisplayBoundary(projected, assistantDisplayMessageId);
  }
  assertForkPrefixIntegrity(ctx, boundary);
  return projected;
}
