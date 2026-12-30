import { Buffer } from 'node:buffer';

import { projectAssistantMessageAssets } from '../asset-index.js';

import type { AppDb } from '../../../../infra/db/client.js';
import { logger } from '../../../../infra/logging/logger.js';
import { MessageDataCorruptionError, type DisplayMessageRecord } from '../repo/contract.js';
import {
  readInputNavigationAssistantHeadBatch,
  readInputNavigationSnapshotWatermark,
  readInputNavigationUserCandidateRows,
  readInputNavigationWindowAssets,
  readInputNavigationWindowCandidateDiffMessageIds,
  readInputNavigationWindowDiffRowIds,
  readInputNavigationWindowFallbackAssetCandidates,
  verifyInputNavigationSnapshotPreEndRows,
  type InputNavigationAssetRow,
  type InputNavigationRowWindow,
  type InputNavigationSnapshotWatermark,
  type InputNavigationUserCandidateRow,
} from '../repo/input-navigation/reader.js';
import type {
  SessionInputNavigationDiff,
  SessionInputSummary,
  SessionInputSummaryArtifact,
  SessionInputSummaryListInput,
  SessionInputSummaryMessageHead,
  SessionInputSummaryPage,
  SessionInputSummaryServiceOptions,
  SessionInputSummaryTurnEndAnchor,
} from './contracts.js';
import { SessionInputSummaryServiceError } from './errors.js';
import { isNavigableUserInput, projectNavigationText, takeUnicodeCodePoints } from './text.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 100;
const CONTENT_HEAD_CODE_POINTS = 200;
const ASSISTANT_HEAD_PROBE_BATCH = 8;
const MAX_SNAPSHOT_RETRIES = 3;

interface MessageHead extends SessionInputSummaryMessageHead {
  readonly messageRowId: number;
}

interface QueryInterval {
  readonly startRowId: number;
  endRowId?: number;
  readonly userInput: MessageHead;
  readonly steeredInputs: MessageHead[];
}

interface IntervalAnchor {
  readonly interval: QueryInterval;
  readonly userInput: MessageHead;
}

interface IntervalAssistantSummary {
  readonly assistantResponse?: SessionInputSummaryMessageHead;
  readonly turnEndAssistant?: SessionInputSummaryTurnEndAnchor;
}

interface PreHydratedInterval {
  readonly assistantResponse?: SessionInputSummaryMessageHead;
  readonly turnEndAssistant?: SessionInputSummaryTurnEndAnchor;
  readonly artifacts: readonly SessionInputSummaryArtifact[];
}

interface ReadTelemetry {
  scannedRows: number;
  dataJsonBytes: number;
}

interface CapturedNavigationSnapshot {
  readonly watermark: InputNavigationSnapshotWatermark;
  readonly total: number;
  readonly hasMore: boolean;
  readonly selected: readonly IntervalAnchor[];
  readonly selectedIntervals: readonly QueryInterval[];
  readonly window: InputNavigationRowWindow | undefined;
  readonly windowCandidateMessageIds: readonly string[];
  readonly preHydrated: ReadonlyMap<QueryInterval, PreHydratedInterval>;
  readonly telemetry: ReadTelemetry;
}

function assertSessionExists(sessionId: string, exists: boolean): void {
  if (!exists) {
    throw new SessionInputSummaryServiceError(
      'session-not-found',
      `Session not found: ${sessionId}`,
    );
  }
}

async function ensureAssetsReadyBestEffort(
  sessionId: string,
  ensureAssetsReady: (sessionId: string) => Promise<void>,
): Promise<boolean> {
  try {
    await ensureAssetsReady(sessionId);
    return false;
  } catch (error) {
    if (error instanceof MessageDataCorruptionError) {
      logger.warn(
        { sessionId, messageId: error.messageId, error: error.message },
        'Session asset index rebuild hit a corrupt message row; using fallback window asset scan',
      );
      return true;
    }
    throw error;
  }
}

/** Native v2 input-navigation policy over v2 display rows and asset projections. */
export class SessionInputSummaryService {
  constructor(private readonly options: SessionInputSummaryServiceOptions) {}

  async list(input: SessionInputSummaryListInput): Promise<SessionInputSummaryPage> {
    const pagination = normalizePagination(input);
    const beforeRowId = pagination.before
      ? decodeCursor(input.sessionId, pagination.before)
      : undefined;
    await this.options.readiness.ensureDisplayReady(input.sessionId);
    assertSessionExists(input.sessionId, Boolean(await this.options.sessions.get(input.sessionId)));
    const useAssetScanFallback = await ensureAssetsReadyBestEffort(input.sessionId, (sid) =>
      this.options.readiness.ensureAssetsReady(sid),
    );

    const cumulativeTelemetry: ReadTelemetry = { scannedRows: 0, dataJsonBytes: 0 };
    for (let attempt = 0; attempt < MAX_SNAPSHOT_RETRIES; attempt += 1) {
      const page = await this.tryReadConsistentPage({
        sessionId: input.sessionId,
        limit: pagination.limit,
        beforeRowId,
        useAssetScanFallback,
        cumulativeTelemetry,
      });
      if (page) {
        input.onTelemetry?.(cumulativeTelemetry);
        return page;
      }
    }
    input.onTelemetry?.(cumulativeTelemetry);
    throw new Error(
      `Concurrent session history rewinds prevented a consistent input summary read for ${input.sessionId}`,
    );
  }

  private async tryReadConsistentPage(input: {
    readonly sessionId: string;
    readonly limit: number;
    readonly beforeRowId: number | undefined;
    readonly useAssetScanFallback: boolean;
    readonly cumulativeTelemetry: ReadTelemetry;
  }): Promise<SessionInputSummaryPage | undefined> {
    const snapshot = this.options.db.transaction((tx) =>
      captureNavigationSnapshot(tx, {
        sessionId: input.sessionId,
        limit: input.limit,
        beforeRowId: input.beforeRowId,
        useAssetScanFallback: input.useAssetScanFallback,
      }),
    );
    input.cumulativeTelemetry.scannedRows += snapshot.telemetry.scannedRows;
    input.cumulativeTelemetry.dataJsonBytes += snapshot.telemetry.dataJsonBytes;
    assertSessionExists(input.sessionId, snapshot.watermark.sessionExists);
    if (snapshot.selected.length === 0 || !snapshot.window) {
      return {
        summaries: [],
        total: snapshot.total,
        hasMore: snapshot.hasMore,
      };
    }

    const diffs = await this.options.diffs.listSessionDiffs(
      input.sessionId,
      snapshot.windowCandidateMessageIds,
    );
    const diffMessageIds = [
      ...new Set(
        diffs.flatMap((diff) => (diff.assistantMessageId ? [diff.assistantMessageId] : [])),
      ),
    ];
    const check = this.options.db.transaction((tx) => {
      const status = verifyInputNavigationSnapshotPreEndRows(
        tx,
        input.sessionId,
        snapshot.watermark.maxRowId,
        snapshot.watermark.totalRows,
      );
      if (!status.sessionExists || !status.intact || !snapshot.window) {
        return { status, diffRowIds: new Map<string, number>() };
      }
      const diffRowIds = readInputNavigationWindowDiffRowIds(tx, {
        sessionId: input.sessionId,
        messageIds: diffMessageIds,
        window: snapshot.window,
        requireValidRow: input.useAssetScanFallback,
      });
      return { status, diffRowIds };
    });
    input.cumulativeTelemetry.scannedRows += check.diffRowIds.size;
    assertSessionExists(input.sessionId, check.status.sessionExists);
    if (!check.status.intact) return undefined;

    const fileChangesByInterval = accumulateIntervalDiffs(
      snapshot.selectedIntervals,
      diffs,
      check.diffRowIds,
    );
    return buildSummaryPage(input.sessionId, snapshot, fileChangesByInterval);
  }
}

function buildSummaryPage(
  sessionId: string,
  snapshot: CapturedNavigationSnapshot,
  fileChangesByInterval: ReadonlyMap<QueryInterval, ReadonlySet<string>>,
): SessionInputSummaryPage {
  return {
    summaries: snapshot.selected.map((anchor): SessionInputSummary => {
      const result = snapshot.preHydrated.get(anchor.interval);
      return {
        userInput: withoutRowId(anchor.userInput),
        ...(result?.assistantResponse ? { assistantResponse: result.assistantResponse } : {}),
        ...(result?.turnEndAssistant ? { turnEndAssistant: result.turnEndAssistant } : {}),
        artifacts: result?.artifacts ?? [],
        fileChangeCount: fileChangesByInterval.get(anchor.interval)?.size ?? 0,
      };
    }),
    total: snapshot.total,
    hasMore: snapshot.hasMore,
    ...(snapshot.hasMore && snapshot.selected[0]
      ? {
          nextCursor: encodeCursor(sessionId, snapshot.selected[0].userInput.messageRowId),
        }
      : {}),
  };
}

function buildUserIntervals(
  rows: readonly InputNavigationUserCandidateRow[],
): readonly QueryInterval[] {
  const completed: QueryInterval[] = [];
  let current: QueryInterval | undefined;
  for (const row of rows) {
    const message = parseMessage(row);
    if (!message || !isNavigableUserInput(message)) continue;
    const head = userMessageHead(row, message);
    if (message.kind === 'steered_user' && current !== undefined) {
      current.steeredInputs.push(head);
      continue;
    }
    if (current) {
      current.endRowId = row.id;
      completed.push(current);
    }
    current = {
      startRowId: row.id,
      userInput: head,
      steeredInputs: [],
    };
  }
  if (current) completed.push(current);
  return completed;
}

function uniqueOrderedIntervals(selected: readonly IntervalAnchor[]): readonly QueryInterval[] {
  const result: QueryInterval[] = [];
  let previous: QueryInterval | undefined;
  for (const anchor of selected) {
    if (anchor.interval !== previous) {
      result.push(anchor.interval);
      previous = anchor.interval;
    }
  }
  return result;
}

function countUserCandidateTelemetry(
  rows: readonly InputNavigationUserCandidateRow[],
): ReadTelemetry {
  let bytes = 0;
  for (const row of rows) {
    if (row.dataJson) bytes += Buffer.byteLength(row.dataJson, 'utf8');
  }
  return { scannedRows: rows.length, dataJsonBytes: bytes };
}

function emptyCapturedSnapshot(
  watermark: InputNavigationSnapshotWatermark,
  total: number,
  hasMore: boolean,
  telemetry: ReadTelemetry,
): CapturedNavigationSnapshot {
  return {
    watermark,
    total,
    hasMore,
    selected: [],
    selectedIntervals: [],
    window: undefined,
    windowCandidateMessageIds: [],
    preHydrated: new Map(),
    telemetry,
  };
}

/**
 * Captures the entire SQLite navigation view (user intervals, assistant preview + turn-end
 * boundaries, window deliverables, and candidate diff message IDs) inside one atomic read
 * transaction so concurrent writes or in-place updates can never mix rows across snapshots.
 */
function captureNavigationSnapshot(
  db: AppDb,
  input: {
    readonly sessionId: string;
    readonly limit: number;
    readonly beforeRowId: number | undefined;
    readonly useAssetScanFallback: boolean;
  },
): CapturedNavigationSnapshot {
  const watermark = readInputNavigationSnapshotWatermark(db, input.sessionId);
  const snapshotEndRowId = watermark.maxRowId + 1;
  if (!watermark.sessionExists) {
    return emptyCapturedSnapshot(watermark, 0, false, { scannedRows: 0, dataJsonBytes: 0 });
  }
  const userCandidates = readInputNavigationUserCandidateRows(db, input.sessionId, {
    requireValidRow: input.useAssetScanFallback,
  });
  const telemetry = countUserCandidateTelemetry(userCandidates);
  const intervals = buildUserIntervals(userCandidates);
  const anchors = intervals.flatMap((interval) =>
    [interval.userInput, ...interval.steeredInputs].map(
      (userInput): IntervalAnchor => ({ interval, userInput }),
    ),
  );
  const total = anchors.length;
  const end = exclusiveEndIndex(anchors, input.beforeRowId);
  const start = Math.max(0, end - input.limit);
  const selected = anchors.slice(start, end);
  const hasMore = start > 0;
  const selectedIntervals = uniqueOrderedIntervals(selected);
  const firstInterval = selectedIntervals[0];
  const lastInterval = selectedIntervals.at(-1);
  if (!firstInterval || !lastInterval) {
    return emptyCapturedSnapshot(watermark, total, hasMore, telemetry);
  }
  const window: InputNavigationRowWindow = {
    startRowId: firstInterval.startRowId,
    endRowId: lastInterval.endRowId ?? snapshotEndRowId,
  };
  const windowCandidateMessageIds = readInputNavigationWindowCandidateDiffMessageIds(
    db,
    input.sessionId,
    window,
    { requireValidRow: input.useAssetScanFallback },
  );
  telemetry.scannedRows += windowCandidateMessageIds.length;

  const preHydrated = preHydrateIntervalsInSnapshot(db, {
    sessionId: input.sessionId,
    intervals: selectedIntervals,
    window,
    snapshotEndRowId,
    useAssetScanFallback: input.useAssetScanFallback,
    telemetry,
  });
  return {
    watermark,
    total,
    hasMore,
    selected,
    selectedIntervals,
    window,
    windowCandidateMessageIds,
    preHydrated,
    telemetry,
  };
}

function preHydrateIntervalsInSnapshot(
  db: AppDb,
  input: {
    readonly sessionId: string;
    readonly intervals: readonly QueryInterval[];
    readonly window: InputNavigationRowWindow;
    readonly snapshotEndRowId: number;
    readonly useAssetScanFallback: boolean;
    readonly telemetry: ReadTelemetry;
  },
): ReadonlyMap<QueryInterval, PreHydratedInterval> {
  const artifactsByInterval = input.useAssetScanFallback
    ? groupFallbackWindowAssets(db, input)
    : groupIndexedWindowAssets(db, input);

  const hydrated = new Map<QueryInterval, PreHydratedInterval>();
  for (const interval of input.intervals) {
    const heads = findIntervalAssistantSummary(db, {
      sessionId: input.sessionId,
      startRowId: interval.startRowId,
      endRowId: interval.endRowId ?? input.snapshotEndRowId,
      requireValidRow: input.useAssetScanFallback,
      telemetry: input.telemetry,
    });
    const artifacts = [...(artifactsByInterval.get(interval)?.values() ?? [])]
      .sort(
        (left, right) =>
          left.messageRowId - right.messageRowId || left.assetIndex - right.assetIndex,
      )
      .map(withoutAssetRowId);
    hydrated.set(interval, {
      ...(heads.assistantResponse ? { assistantResponse: heads.assistantResponse } : {}),
      ...(heads.turnEndAssistant ? { turnEndAssistant: heads.turnEndAssistant } : {}),
      artifacts,
    });
  }
  return hydrated;
}

function groupIndexedWindowAssets(
  db: AppDb,
  input: {
    readonly sessionId: string;
    readonly intervals: readonly QueryInterval[];
    readonly window: InputNavigationRowWindow;
    readonly telemetry: ReadTelemetry;
  },
): ReadonlyMap<QueryInterval, ReadonlyMap<string, InputNavigationAssetRow>> {
  const grouped = new Map<QueryInterval, Map<string, InputNavigationAssetRow>>();
  const assets = readInputNavigationWindowAssets(db, input.sessionId, input.window);
  input.telemetry.scannedRows += assets.length;
  for (const asset of assets) {
    input.telemetry.dataJsonBytes += Buffer.byteLength(asset.dataJson, 'utf8');
    const interval = findIntervalForRowId(input.intervals, asset.messageRowId);
    if (!interval) continue;
    const existing = grouped.get(interval);
    if (existing) existing.set(asset.assetKey, asset);
    else grouped.set(interval, new Map([[asset.assetKey, asset]]));
  }
  return grouped;
}

function groupFallbackWindowAssets(
  db: AppDb,
  input: {
    readonly sessionId: string;
    readonly intervals: readonly QueryInterval[];
    readonly window: InputNavigationRowWindow;
    readonly telemetry: ReadTelemetry;
  },
): ReadonlyMap<QueryInterval, ReadonlyMap<string, InputNavigationAssetRow>> {
  const grouped = new Map<QueryInterval, Map<string, InputNavigationAssetRow>>();
  const candidates = readInputNavigationWindowFallbackAssetCandidates(
    db,
    input.sessionId,
    input.window,
  );
  input.telemetry.scannedRows += candidates.length;
  let syntheticAssetRowId = 1;
  for (const row of candidates) {
    input.telemetry.dataJsonBytes += Buffer.byteLength(row.msgContent, 'utf8');
    const interval = findIntervalForRowId(input.intervals, row.id);
    if (!interval) continue;
    for (const projected of projectAssistantMessageAssets(row.msgContent)) {
      const record: InputNavigationAssetRow = {
        assetRowId: syntheticAssetRowId,
        messageRowId: row.id,
        messageId: row.messageId,
        messageCreatedAtMs: row.createdAtMs,
        assetIndex: projected.assetIndex,
        assetKey: projected.assetKey,
        sourceTag: projected.sourceTag,
        path: projected.path,
        name: projected.name,
        assetType: projected.assetType,
        dataJson: projected.dataJson,
      };
      syntheticAssetRowId += 1;
      const existing = grouped.get(interval);
      if (existing) existing.set(projected.assetKey, record);
      else grouped.set(interval, new Map([[projected.assetKey, record]]));
    }
  }
  return grouped;
}

function accumulateIntervalDiffs(
  intervals: readonly QueryInterval[],
  diffs: readonly SessionInputNavigationDiff[],
  rowIdByMessageId: ReadonlyMap<string, number>,
): ReadonlyMap<QueryInterval, ReadonlySet<string>> {
  const grouped = new Map<QueryInterval, Set<string>>();
  for (const diff of diffs) {
    const rowId = diff.assistantMessageId
      ? rowIdByMessageId.get(diff.assistantMessageId)
      : undefined;
    const interval = rowId === undefined ? undefined : findIntervalForRowId(intervals, rowId);
    const paths = interval ? diff.filePaths.map((file) => file.trim()).filter(Boolean) : [];
    if (!interval || paths.length === 0) continue;
    const set = grouped.get(interval) ?? new Set<string>();
    for (const path of paths) set.add(path);
    grouped.set(interval, set);
  }
  return grouped;
}

function recordAssistantBatchTelemetry(
  batch: readonly { readonly contentJson: string }[],
  telemetry: ReadTelemetry,
): void {
  telemetry.scannedRows += batch.length;
  for (const fetched of batch) {
    telemetry.dataJsonBytes += Buffer.byteLength(fetched.contentJson, 'utf8');
  }
}

function firstNavigableHeadInBatch(
  batch: readonly {
    readonly id: number;
    readonly messageId: string;
    readonly createdAtMs: number;
    readonly contentJson: string;
  }[],
): { readonly head?: SessionInputSummaryMessageHead; readonly nextEndRowId?: number } {
  let nextEndRowId: number | undefined;
  for (const row of batch) {
    const [snakeContent, camelContent]: unknown[] = JSON.parse(row.contentJson);
    const selectedContent =
      snakeContent !== null && snakeContent !== undefined ? snakeContent : camelContent;
    const contentHead = toContentHead(selectedContent);
    if (contentHead) {
      return {
        head: { msgId: row.messageId, timestamp: row.createdAtMs, contentHead },
      };
    }
    nextEndRowId = row.id;
  }
  return { nextEndRowId };
}

/**
 * Walks backward through assistant rows in `(startRowId, endRowId)` to capture both:
 * - `turnEndAssistant`: the very latest non-special assistant row (CLI/TUI Fork boundary), and
 * - `assistantResponse`: the latest non-special assistant row with non-empty navigation text.
 * Every row materialized in each SQLite batch is counted in `telemetry.dataJsonBytes`.
 */
function findIntervalAssistantSummary(
  db: AppDb,
  input: {
    readonly sessionId: string;
    readonly startRowId: number;
    readonly endRowId: number | undefined;
    readonly requireValidRow?: boolean;
    readonly telemetry: ReadTelemetry;
  },
): IntervalAssistantSummary {
  let cursorEndRowId = input.endRowId;
  let turnEndAssistant: SessionInputSummaryTurnEndAnchor | undefined;
  for (;;) {
    const batch = readInputNavigationAssistantHeadBatch(db, {
      sessionId: input.sessionId,
      startRowId: input.startRowId,
      endRowId: cursorEndRowId,
      limit: ASSISTANT_HEAD_PROBE_BATCH,
      requireValidRow: input.requireValidRow,
    });
    if (batch.length === 0) return turnEndAssistant ? { turnEndAssistant } : {};
    recordAssistantBatchTelemetry(batch, input.telemetry);
    if (!turnEndAssistant && batch[0]) {
      turnEndAssistant = { msgId: batch[0].messageId, timestamp: batch[0].createdAtMs };
    }
    const { head, nextEndRowId } = firstNavigableHeadInBatch(batch);
    if (head) {
      return {
        assistantResponse: head,
        ...(turnEndAssistant ? { turnEndAssistant } : {}),
      };
    }
    cursorEndRowId = nextEndRowId;
    if (batch.length < ASSISTANT_HEAD_PROBE_BATCH) {
      return turnEndAssistant ? { turnEndAssistant } : {};
    }
  }
}

function findIntervalForRowId(
  intervals: readonly QueryInterval[],
  rowId: number,
): QueryInterval | undefined {
  let low = 0;
  let high = intervals.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const interval = intervals[mid];
    if (!interval) return undefined;
    if (rowId < interval.startRowId) {
      high = mid - 1;
    } else if (interval.endRowId !== undefined && rowId >= interval.endRowId) {
      low = mid + 1;
    } else {
      return interval;
    }
  }
  return undefined;
}

function parseMessage(row: InputNavigationUserCandidateRow): DisplayMessageRecord | undefined {
  try {
    const parsed: unknown = row.dataJson === null ? undefined : JSON.parse(row.dataJson);
    if (!isRecord(parsed)) return undefined;
    return {
      ...parsed,
      msg_id: row.messageId,
      ...(typeof row.role === 'string' && row.role.length > 0 ? { role: row.role } : {}),
      ...(typeof row.source === 'string' && row.source.length > 0 ? { source: row.source } : {}),
    } as DisplayMessageRecord;
  } catch {
    return undefined;
  }
}

function userMessageHead(
  row: InputNavigationUserCandidateRow,
  message: DisplayMessageRecord,
): MessageHead {
  const contentHead = toContentHead(message.msg_content ?? message.msgContent);
  return {
    messageRowId: row.id,
    msgId: row.messageId,
    timestamp: row.createdAtMs,
    ...(contentHead ? { contentHead } : {}),
  };
}

function toContentHead(content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined;
  const projected = projectNavigationText({ msg_content: content });
  if (!projected) return undefined;
  return takeUnicodeCodePoints(projected, CONTENT_HEAD_CODE_POINTS);
}

function withoutRowId(head: MessageHead): SessionInputSummaryMessageHead {
  return {
    msgId: head.msgId,
    timestamp: head.timestamp,
    ...(head.contentHead ? { contentHead: head.contentHead } : {}),
  };
}

function withoutAssetRowId(asset: InputNavigationAssetRow): SessionInputSummaryArtifact {
  return {
    messageId: asset.messageId,
    messageCreatedAtMs: asset.messageCreatedAtMs,
    assetIndex: asset.assetIndex,
    assetKey: asset.assetKey,
    sourceTag: asset.sourceTag,
    path: asset.path,
    name: asset.name,
    assetType: asset.assetType,
    dataJson: asset.dataJson,
  };
}

function normalizePagination(input: SessionInputSummaryListInput): {
  readonly limit: number;
  readonly before?: string;
} {
  let limit = DEFAULT_LIMIT;
  if (input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || input.limit <= 0) {
      throw new SessionInputSummaryServiceError(
        'invalid-request',
        'limit must be a positive integer',
      );
    }
    limit = Math.min(input.limit, MAX_LIMIT);
  }
  if (input.before === undefined) return { limit };
  const before = input.before.trim();
  if (!before) {
    throw new SessionInputSummaryServiceError('invalid-request', 'before must not be empty');
  }
  return { limit, before };
}

function encodeCursor(sessionId: string, beforeRowId: number): string {
  return Buffer.from(JSON.stringify({ version: 1, sessionId, beforeRowId }), 'utf8').toString(
    'base64url',
  );
}

function decodeCursor(sessionId: string, cursor: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new SessionInputSummaryServiceError('invalid-request', 'Invalid pagination cursor');
  }
  if (
    !isRecord(parsed) ||
    (parsed.version !== 1 && parsed.v !== 1) ||
    parsed.sessionId !== sessionId ||
    typeof parsed.beforeRowId !== 'number' ||
    !Number.isSafeInteger(parsed.beforeRowId) ||
    parsed.beforeRowId <= 0
  ) {
    throw new SessionInputSummaryServiceError('invalid-request', 'Invalid pagination cursor');
  }
  return parsed.beforeRowId;
}

function exclusiveEndIndex(
  anchors: readonly IntervalAnchor[],
  beforeRowId: number | undefined,
): number {
  if (beforeRowId === undefined) return anchors.length;
  let low = 0;
  let high = anchors.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const rowId = anchors[mid]?.userInput.messageRowId;
    if (rowId !== undefined && rowId < beforeRowId) low = mid + 1;
    else high = mid;
  }
  return low;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
