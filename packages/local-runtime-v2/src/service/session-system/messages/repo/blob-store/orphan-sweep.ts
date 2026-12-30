import { readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { and, asc, gt, lte, sql } from 'drizzle-orm';

import { resolveDatabasePathForAppDb } from '../../../../../infra/db/app-db-data-dir.js';
import type { AppDb } from '../../../../../infra/db/client.js';
import { messageRows } from '../../../../../infra/db/schema/messages.js';
import { ReadonlySqliteWorkerClient } from '../../../../../infra/query-worker/readonly-query-worker.js';
import { hasErrnoCode } from '../../../sessions/recovery/stale-empty-session-sweep.js';
import { EXTERNAL_TOOL_RESULT_MARKER_KEY, isSha256Hex } from './codec.js';
import { tryClaimExpiredBlobForDeletion } from './tool-result-blob-store.js';

/** 7-day grace window after losing the last DB/backup reference before sweeping orphaned blobs. */
const DEFAULT_ORPHAN_BLOB_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
/** 24-hour cooldown between completed sweep passes so restarts avoid rescanning multi-GB DBs. */
const DEFAULT_FULL_SWEEP_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MAX_SCANNED_FILES_PER_SWEEP = 4_096;
const CANDIDATE_BATCH_SIZE = MAX_SCANNED_FILES_PER_SWEEP;
const MAX_BATCHES_PER_SWEEP = 1;
const MESSAGE_SCAN_WINDOW_ROWS = 256;
const SWEEP_CURSOR_FILE = 'tool-result-blobs-sweep.cursor';
const SWEEP_STATE_FILE = 'tool-result-blobs-sweep.state.json';
const UNREFERENCED_LEDGER_FILE = 'tool-result-blobs-unreferenced.json';
const STALE_DELETING_CLAIM_INFIX = '.zst.deleting.';

interface ExpiredBlobCandidate {
  readonly key: string;
  readonly sha256: string;
  readonly fullPath: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

/** @internal */
export interface OrphanBlobSweepInput {
  readonly db: AppDb;
  readonly dataDir: string;
  readonly nowMs?: () => number;
  readonly graceMs?: number;
  readonly minIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly shouldStop?: () => boolean;
}

interface BlobDiskEntry {
  readonly key: string;
  readonly sha256: string;
  readonly fullPath: string;
}

interface PreparedSweepContext {
  readonly rootDir: string;
  readonly cursorPath: string;
  readonly statePath: string;
  readonly ledgerPath: string;
  readonly backupsDir: string;
  readonly nowMs: number;
  readonly readNowMs: () => number;
  readonly graceMs: number;
  readonly minIntervalMs: number;
  readonly cutoffMs: number;
  readonly windowStartAfterKey: string | undefined;
  readonly orderedFiles: readonly BlobDiskEntry[];
  readonly hasMoreAfterEntries: boolean;
}

interface MainDbMarkerScanner {
  readMaxMessageId(): Promise<{ readonly ok: boolean; readonly maxId: number }>;
  pruneReferencedAfterId(
    afterId: number,
    candidates: Map<string, ExpiredBlobCandidate>,
    shouldStop?: () => boolean,
  ): Promise<boolean>;
  closeAsync(): Promise<void>;
}

export function createOrphanBlobSweepMaintenance(input: {
  readonly db: AppDb;
  readonly dataDir: string;
  readonly nowMs?: () => number;
  readonly mainDatabaseSafeMode?: boolean;
  readonly recoverPersistedState?: boolean;
}): {
  readonly maintenance: ReadonlyArray<{
    readonly name: string;
    readonly run: (signal?: AbortSignal) => Promise<void>;
  }>;
  readonly close: () => Promise<void>;
} {
  const stopController = new AbortController();
  let inFlight: Promise<void> | undefined;

  const isDisabledOrStopped = (signal?: AbortSignal): boolean =>
    stopController.signal.aborted ||
    signal?.aborted === true ||
    input.mainDatabaseSafeMode === true ||
    input.recoverPersistedState === false;

  const run = async (signal?: AbortSignal): Promise<void> => {
    if (isDisabledOrStopped(signal)) return;
    if (inFlight) return inFlight;
    const mergedSignal = signal
      ? AbortSignal.any([stopController.signal, signal])
      : stopController.signal;
    const task = (async () => {
      await sweepOrphanedToolResultBlobsAsync({
        db: input.db,
        dataDir: input.dataDir,
        nowMs: input.nowMs,
        minIntervalMs: DEFAULT_FULL_SWEEP_COOLDOWN_MS,
        signal: mergedSignal,
        shouldStop: () => mergedSignal.aborted,
      });
    })();
    inFlight = task;
    try {
      await task;
    } finally {
      if (inFlight === task) inFlight = undefined;
    }
  };

  return {
    maintenance: [{ name: 'tool-result-blob-orphan-sweep', run }],
    close: async () => {
      stopController.abort();
      await inFlight;
    },
  };
}

/** @internal */
export async function sweepOrphanedToolResultBlobsAsync(input: OrphanBlobSweepInput): Promise<{
  readonly deletedFiles: number;
  readonly deletedBytes: number;
}> {
  try {
    return await runOrphanSweepPass(input);
  } catch {
    // Isolate filesystem or database errors so background maintenance never disrupts the Runtime.
    return { deletedFiles: 0, deletedBytes: 0 };
  }
}

async function isWithinCompletedSweepCooldownAsync(
  statePath: string,
  nowMs: number,
  minIntervalMs: number,
): Promise<boolean> {
  if (minIntervalMs <= 0) return false;
  try {
    const parsed: unknown = JSON.parse(await readFile(statePath, 'utf8'));
    const lastCompletedAtMs =
      parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'lastCompletedAtMs') : undefined;
    return (
      typeof lastCompletedAtMs === 'number' &&
      Number.isFinite(lastCompletedAtMs) &&
      nowMs >= lastCompletedAtMs &&
      nowMs - lastCompletedAtMs < minIntervalMs
    );
  } catch {
    return false;
  }
}

async function writeCompletedSweepStateAsync(
  statePath: string,
  completedAtMs: number,
): Promise<void> {
  try {
    await writeFile(statePath, JSON.stringify({ lastCompletedAtMs: completedAtMs }), 'utf8');
  } catch {
    // Best-effort cooldown persistence.
  }
}

async function prepareSweepContextAsync(
  input: OrphanBlobSweepInput,
): Promise<PreparedSweepContext | undefined> {
  const rootDir = join(input.dataDir, 'v2', 'tool-result-blobs');
  const cursorPath = join(input.dataDir, 'v2', SWEEP_CURSOR_FILE);
  const statePath = join(input.dataDir, 'v2', SWEEP_STATE_FILE);
  const ledgerPath = join(input.dataDir, 'v2', UNREFERENCED_LEDGER_FILE);
  const backupsDir = join(input.dataDir, 'v2', 'sqlite', 'backups');
  const readNowMs = input.nowMs ?? Date.now;
  const nowMs = readNowMs();
  const graceMs = input.graceMs ?? DEFAULT_ORPHAN_BLOB_GRACE_MS;
  const minIntervalMs = Math.max(0, input.minIntervalMs ?? 0);
  if (await isWithinCompletedSweepCooldownAsync(statePath, nowMs, minIntervalMs)) {
    return undefined;
  }
  const cutoffMs = nowMs - graceMs;
  const initialCursor = await readSweepCursorAsync(cursorPath);
  const listing = await listBlobWindowWithCursorResetAsync({
    rootDir,
    cursorPath,
    ledgerPath,
    initialCursor,
    cutoffMs,
  });
  if (!listing) return undefined;
  return {
    rootDir,
    cursorPath,
    statePath,
    ledgerPath,
    backupsDir,
    nowMs,
    readNowMs,
    graceMs,
    minIntervalMs,
    cutoffMs,
    windowStartAfterKey: listing.effectiveAfterKey,
    orderedFiles: listing.entries,
    hasMoreAfterEntries: listing.hasMoreAfterEntries,
  };
}

async function listBlobWindowWithCursorResetAsync(input: {
  readonly rootDir: string;
  readonly cursorPath: string;
  readonly ledgerPath: string;
  readonly initialCursor: string | undefined;
  readonly cutoffMs: number;
}): Promise<
  | {
      readonly effectiveAfterKey: string | undefined;
      readonly entries: readonly BlobDiskEntry[];
      readonly hasMoreAfterEntries: boolean;
    }
  | undefined
> {
  const first = await listBlobFilesFromCursorAsync({
    rootDir: input.rootDir,
    afterKey: input.initialCursor,
    maxFiles: MAX_SCANNED_FILES_PER_SWEEP,
    cutoffMs: input.cutoffMs,
  });
  if (!first.complete) return undefined;
  if (first.entries.length > 0) {
    return { ...first, effectiveAfterKey: input.initialCursor };
  }
  if (input.initialCursor === undefined) {
    await resetUnreferencedLedgerWhenStoreEmptyAsync(input.ledgerPath);
    return undefined;
  }

  await clearSweepCursorAsync(input.cursorPath);
  const restarted = await listBlobFilesFromCursorAsync({
    rootDir: input.rootDir,
    afterKey: undefined,
    maxFiles: MAX_SCANNED_FILES_PER_SWEEP,
    cutoffMs: input.cutoffMs,
  });
  if (!restarted.complete) return undefined;
  if (restarted.entries.length === 0) {
    await resetUnreferencedLedgerWhenStoreEmptyAsync(input.ledgerPath);
    return undefined;
  }
  return { ...restarted, effectiveAfterKey: undefined };
}

async function runOrphanSweepPass(input: OrphanBlobSweepInput): Promise<{
  readonly deletedFiles: number;
  readonly deletedBytes: number;
}> {
  const isStopping = (): boolean => input.signal?.aborted === true || input.shouldStop?.() === true;
  if (isStopping()) return { deletedFiles: 0, deletedBytes: 0 };

  const ctx = await prepareSweepContextAsync(input);
  if (!ctx || isStopping()) return { deletedFiles: 0, deletedBytes: 0 };

  const ledger = await readUnreferencedLedgerAsync(ctx.ledgerPath);
  let ledgerChanged = pruneMissingEntriesInListedWindow(ledger, ctx);
  const scanner = createMainDbMarkerScanner(input.db, input.signal);
  try {
    const batchSummary = await executeSweepBatchesAsync({
      db: input.db,
      scanner,
      ctx,
      ledger,
      signal: input.signal,
      shouldStop: isStopping,
    });
    if (batchSummary.ledgerChanged) ledgerChanged = true;
    if (ledgerChanged) await writeUnreferencedLedgerAsync(ctx.ledgerPath, ledger);
    await persistNextSweepCursorAsync(ctx, batchSummary);
    return {
      deletedFiles: batchSummary.deletedFiles,
      deletedBytes: batchSummary.deletedBytes,
    };
  } finally {
    await scanner.closeAsync();
  }
}

interface SweepBatchesSummary {
  readonly deletedFiles: number;
  readonly deletedBytes: number;
  readonly ledgerChanged: boolean;
  readonly completedOffset: number;
  readonly lastCompletedKey: string | undefined;
  readonly abortedBatch: boolean;
  readonly performedDbScan: boolean;
}

async function executeSweepBatchesAsync(input: {
  readonly db: AppDb;
  readonly scanner: MainDbMarkerScanner;
  readonly ctx: PreparedSweepContext;
  readonly ledger: Map<string, number>;
  readonly signal?: AbortSignal;
  readonly shouldStop: () => boolean;
}): Promise<SweepBatchesSummary> {
  let deletedFiles = 0;
  let deletedBytes = 0;
  let ledgerChanged = false;
  let offset = 0;
  let lastCompletedKey: string | undefined;
  let abortedBatch = false;
  let performedDbScan = false;

  for (
    let batch = 0;
    batch < MAX_BATCHES_PER_SWEEP && offset < input.ctx.orderedFiles.length;
    batch += 1
  ) {
    if (input.shouldStop()) {
      abortedBatch = true;
      break;
    }
    const step = await runSingleSweepBatchAsync({ ...input, offset });
    if (step.ledgerChanged) ledgerChanged = true;
    if (step.performedDbScan) performedDbScan = true;
    if (!step.completed) {
      abortedBatch = true;
      break;
    }
    offset = step.nextOffset;
    if (step.lastKey) lastCompletedKey = step.lastKey;
    deletedFiles += step.deletedFiles;
    deletedBytes += step.deletedBytes;
  }

  return {
    deletedFiles,
    deletedBytes,
    ledgerChanged,
    completedOffset: offset,
    lastCompletedKey,
    abortedBatch,
    performedDbScan,
  };
}

async function persistNextSweepCursorAsync(
  ctx: PreparedSweepContext,
  summary: SweepBatchesSummary,
): Promise<void> {
  const completedAtMs = ctx.readNowMs();
  const reachedEndOfDirectory =
    !summary.abortedBatch &&
    summary.completedOffset >= ctx.orderedFiles.length &&
    !ctx.hasMoreAfterEntries;
  if (reachedEndOfDirectory) {
    await clearSweepCursorAsync(ctx.cursorPath);
    if (ctx.minIntervalMs > 0) {
      await writeCompletedSweepStateAsync(ctx.statePath, completedAtMs);
    }
    return;
  }
  if (summary.lastCompletedKey) {
    await writeSweepCursorAsync(ctx.cursorPath, summary.lastCompletedKey);
    // Mid-directory windows enter 24h cooldown only when an actual SQLite scan ran; a pure-fresh
    // 4096-file window (0 DB queries) keeps advancing on the next boot so tail orphans aren't starved.
    if (!summary.abortedBatch && summary.performedDbScan && ctx.minIntervalMs > 0) {
      await writeCompletedSweepStateAsync(ctx.statePath, completedAtMs);
    }
  }
}

async function refreshStillReferencedCandidateMtimesAsync(
  batchCandidates: readonly ExpiredBlobCandidate[],
  stillUnreferenced: ReadonlyMap<string, ExpiredBlobCandidate>,
  nowMs: number,
  shouldStop: () => boolean,
): Promise<boolean> {
  const nowSec = nowMs / 1000;
  for (const item of batchCandidates) {
    if (shouldStop()) return false;
    if (stillUnreferenced.has(item.sha256) || nowMs <= item.mtimeMs) continue;
    try {
      await utimes(item.fullPath, nowSec, nowSec);
    } catch {
      // Best-effort mtime refresh on verified live shards.
    }
  }
  return !shouldStop();
}

async function runSingleSweepBatchAsync(input: {
  readonly db: AppDb;
  readonly scanner: MainDbMarkerScanner;
  readonly ctx: PreparedSweepContext;
  readonly ledger: Map<string, number>;
  readonly offset: number;
  readonly signal?: AbortSignal;
  readonly shouldStop: () => boolean;
}): Promise<{
  readonly completed: boolean;
  readonly performedDbScan: boolean;
  readonly nextOffset: number;
  readonly lastKey?: string;
  readonly deletedFiles: number;
  readonly deletedBytes: number;
  readonly ledgerChanged: boolean;
}> {
  const collected = await collectNextExpiredBatchAsync(
    input.ctx.orderedFiles,
    input.offset,
    input.ctx.cutoffMs,
    input.shouldStop,
  );
  if (!collected.completed) {
    return incompleteSweepBatchResult(collected.nextOffset, collected.lastKey);
  }
  if (collected.candidates.size === 0) {
    return {
      completed: true,
      performedDbScan: false,
      nextOffset: collected.nextOffset,
      lastKey: collected.lastKey,
      deletedFiles: 0,
      deletedBytes: 0,
      ledgerChanged: false,
    };
  }
  const batchSnapshot = [...collected.candidates.values()];
  const batchDigests = batchSnapshot.map((item) => item.sha256);
  const verified = await pruneAllLiveReferencesAsync({
    db: input.db,
    scanner: input.scanner,
    backupsDir: input.ctx.backupsDir,
    candidates: collected.candidates,
    signal: input.signal,
    shouldStop: input.shouldStop,
  });
  if (!verified) {
    return incompleteSweepBatchResult(collected.nextOffset, collected.lastKey);
  }
  const cleared = clearReferencedFromLedger(input.ledger, batchDigests, collected.candidates);
  const refreshed = await refreshStillReferencedCandidateMtimesAsync(
    batchSnapshot,
    collected.candidates,
    input.ctx.readNowMs(),
    input.shouldStop,
  );
  if (!refreshed) {
    return {
      ...incompleteSweepBatchResult(collected.nextOffset, collected.lastKey),
      performedDbScan: true,
      ledgerChanged: cleared,
    };
  }
  const settled = await deleteOrRecordUnreferencedCandidatesAsync({
    candidates: collected.candidates,
    ledger: input.ledger,
    ctx: input.ctx,
    shouldStop: input.shouldStop,
  });
  return {
    completed: settled.completed,
    performedDbScan: true,
    nextOffset: collected.nextOffset,
    lastKey: collected.lastKey,
    deletedFiles: settled.deletedFiles,
    deletedBytes: settled.deletedBytes,
    ledgerChanged: cleared || settled.ledgerChanged,
  };
}

function incompleteSweepBatchResult(nextOffset: number, lastKey: string | undefined) {
  return {
    completed: false,
    performedDbScan: false,
    nextOffset,
    lastKey,
    deletedFiles: 0,
    deletedBytes: 0,
    ledgerChanged: false,
  };
}

async function pruneAllLiveReferencesAsync(input: {
  readonly db: AppDb;
  readonly scanner: MainDbMarkerScanner;
  readonly backupsDir: string;
  readonly candidates: Map<string, ExpiredBlobCandidate>;
  readonly signal?: AbortSignal;
  readonly shouldStop: () => boolean;
}): Promise<boolean> {
  const maxBefore = await input.scanner.readMaxMessageId();
  if (!maxBefore.ok || input.shouldStop()) return false;

  const mainComplete = await input.scanner.pruneReferencedAfterId(
    0,
    input.candidates,
    input.shouldStop,
  );
  if (!mainComplete || input.shouldStop()) return false;

  const backupCheck = await pruneDigestsReferencedInRetainedBackupsAsync({
    db: input.db,
    backupsDir: input.backupsDir,
    candidates: input.candidates,
    signal: input.signal,
    shouldStop: input.shouldStop,
  });
  // Fail-safe: if any retained backup or main DB scan could not complete, skip
  // unreferenced grace tracking and deletion rather than treating unverified blobs as unreferenced.
  if (!backupCheck.complete || input.shouldStop()) return false;

  if (input.candidates.size === 0) return true;
  const tailComplete = await input.scanner.pruneReferencedAfterId(
    maxBefore.maxId,
    input.candidates,
    input.shouldStop,
  );
  return tailComplete && !input.shouldStop();
}

async function listBlobFilesFromCursorAsync(input: {
  readonly rootDir: string;
  readonly afterKey: string | undefined;
  readonly maxFiles: number;
  readonly cutoffMs: number;
}): Promise<{
  readonly complete: boolean;
  readonly entries: BlobDiskEntry[];
  readonly hasMoreAfterEntries: boolean;
}> {
  let buckets: string[];
  try {
    const dirEntries = await readdir(input.rootDir, { withFileTypes: true });
    buckets = dirEntries
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch (error) {
    return {
      complete: hasErrnoCode(error, 'ENOENT'),
      entries: [],
      hasMoreAfterEntries: false,
    };
  }

  const entries: BlobDiskEntry[] = [];
  for (const bucketName of buckets) {
    if (input.afterKey !== undefined && `${bucketName}/\uffff` <= input.afterKey) continue;
    const chunk = await readBucketEntriesAfterCursorAsync({
      rootDir: input.rootDir,
      bucketName,
      afterKey: input.afterKey,
      remaining: input.maxFiles - entries.length,
      cutoffMs: input.cutoffMs,
    });
    if (!chunk.ok) return { complete: false, entries: [], hasMoreAfterEntries: false };
    entries.push(...chunk.added);
    if (chunk.hasMore) {
      return { complete: true, entries, hasMoreAfterEntries: true };
    }
  }
  return { complete: true, entries, hasMoreAfterEntries: false };
}

async function readBucketEntriesAfterCursorAsync(input: {
  readonly rootDir: string;
  readonly bucketName: string;
  readonly afterKey: string | undefined;
  readonly remaining: number;
  readonly cutoffMs: number;
}): Promise<{
  readonly ok: boolean;
  readonly added: BlobDiskEntry[];
  readonly hasMore: boolean;
}> {
  const bucketPath = join(input.rootDir, input.bucketName);
  let files: string[];
  try {
    const raw = await readdir(bucketPath, { withFileTypes: true });
    await cleanupInterruptedDeletingClaimsAsync(bucketPath, raw, input.cutoffMs);
    files = raw
      .filter((f) => f.isFile() && f.name.endsWith('.zst'))
      .map((f) => f.name)
      .sort();
  } catch (error) {
    return { ok: hasErrnoCode(error, 'ENOENT'), added: [], hasMore: false };
  }

  const added: BlobDiskEntry[] = [];
  for (const fileName of files) {
    const sha256 = fileName.slice(0, -4);
    if (!isSha256Hex(sha256)) continue;
    const key = `${input.bucketName}/${fileName}`;
    if (input.afterKey !== undefined && key <= input.afterKey) continue;
    if (added.length >= input.remaining) {
      return { ok: true, added, hasMore: true };
    }
    added.push({ key, sha256, fullPath: join(bucketPath, fileName) });
  }
  return { ok: true, added, hasMore: false };
}

async function cleanupInterruptedDeletingClaimsAsync(
  bucketPath: string,
  entries: ReadonlyArray<{ readonly isFile: () => boolean; readonly name: string }>,
  cutoffMs: number,
): Promise<void> {
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.includes(STALE_DELETING_CLAIM_INFIX)) continue;
    const claimPath = join(bucketPath, entry.name);
    try {
      const info = await stat(claimPath);
      if (info.mtimeMs <= cutoffMs) await rm(claimPath, { force: true });
    } catch {
      // Ignore concurrent claim removal.
    }
  }
}

async function collectNextExpiredBatchAsync(
  entries: readonly BlobDiskEntry[],
  startOffset: number,
  cutoffMs: number,
  shouldStop: () => boolean,
): Promise<{
  readonly completed: boolean;
  readonly candidates: Map<string, ExpiredBlobCandidate>;
  readonly nextOffset: number;
  readonly lastKey: string | undefined;
}> {
  const candidates = new Map<string, ExpiredBlobCandidate>();
  let idx = startOffset;
  let lastKey: string | undefined;
  while (idx < entries.length && candidates.size < CANDIDATE_BATCH_SIZE) {
    if (shouldStop()) {
      return { completed: false, candidates, nextOffset: idx, lastKey };
    }
    const entry = entries[idx];
    idx += 1;
    if (!entry) continue;
    lastKey = entry.key;
    try {
      const info = await stat(entry.fullPath);
      if (info.mtimeMs <= cutoffMs) {
        candidates.set(entry.sha256, {
          key: entry.key,
          sha256: entry.sha256,
          fullPath: entry.fullPath,
          bytes: info.size,
          mtimeMs: info.mtimeMs,
        });
      }
    } catch {
      // Ignore concurrent file removal.
    }
  }
  return { completed: true, candidates, nextOffset: idx, lastKey };
}

async function readSweepCursorAsync(cursorPath: string): Promise<string | undefined> {
  try {
    const raw = (await readFile(cursorPath, 'utf8')).trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

async function writeSweepCursorAsync(cursorPath: string, cursorKey: string): Promise<void> {
  try {
    await writeFile(cursorPath, cursorKey, 'utf8');
  } catch {
    // Best-effort cursor persistence.
  }
}

async function clearSweepCursorAsync(cursorPath: string): Promise<void> {
  try {
    await rm(cursorPath, { force: true });
  } catch {
    // Best-effort cursor cleanup.
  }
}

/**
 * Only called after enumerating from directory start (`afterKey: undefined`) confirms zero `.zst`
 * shards exist in the entire blob store, so any leftover unreferenced grace entries are obsolete.
 */
async function resetUnreferencedLedgerWhenStoreEmptyAsync(ledgerPath: string): Promise<void> {
  try {
    await rm(ledgerPath, { force: true });
  } catch {
    // Best-effort empty-store ledger reset.
  }
}

async function readUnreferencedLedgerAsync(ledgerPath: string): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  try {
    const parsed: unknown = JSON.parse(await readFile(ledgerPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return map;
    for (const [sha, ts] of Object.entries(parsed as Record<string, unknown>)) {
      if (isSha256Hex(sha) && typeof ts === 'number' && Number.isFinite(ts) && ts >= 0) {
        map.set(sha, ts);
      }
    }
  } catch {
    // Missing or corrupted ledger resets safely to fresh grace tracking.
  }
  return map;
}

async function writeUnreferencedLedgerAsync(
  ledgerPath: string,
  ledger: ReadonlyMap<string, number>,
): Promise<void> {
  try {
    await writeFile(ledgerPath, JSON.stringify(Object.fromEntries(ledger)), 'utf8');
  } catch {
    // Best-effort ledger persistence.
  }
}

/**
 * Prunes missing disk shards from `ledger` purely in memory against the already-enumerated
 * directory window `(windowStartAfterKey .. windowEndKey]` without extra `stat` syscalls.
 */
function pruneMissingEntriesInListedWindow(
  ledger: Map<string, number>,
  ctx: PreparedSweepContext,
): boolean {
  if (ledger.size === 0 || ctx.orderedFiles.length === 0) return false;
  const presentInWindow = new Set(ctx.orderedFiles.map((entry) => entry.sha256));
  const windowEndKey = ctx.hasMoreAfterEntries
    ? ctx.orderedFiles[ctx.orderedFiles.length - 1]?.key
    : undefined;
  let changed = false;

  for (const sha of [...ledger.keys()]) {
    const key = `${sha.slice(0, 2)}/${sha}.zst`;
    if (ctx.windowStartAfterKey !== undefined && key <= ctx.windowStartAfterKey) continue;
    if (windowEndKey !== undefined && key > windowEndKey) continue;
    if (!presentInWindow.has(sha)) {
      ledger.delete(sha);
      changed = true;
    }
  }
  return changed;
}

function clearReferencedFromLedger(
  ledger: Map<string, number>,
  batchDigests: readonly string[],
  stillUnreferenced: ReadonlyMap<string, ExpiredBlobCandidate>,
): boolean {
  let changed = false;
  for (const sha of batchDigests) {
    if (!stillUnreferenced.has(sha) && ledger.delete(sha)) {
      changed = true;
    }
  }
  return changed;
}

function buildMaxMessageIdQuery(db: AppDb) {
  return db
    .select({ maxId: sql<number>`coalesce(max(${messageRows.id}), 0)`.as('maxId') })
    .from(messageRows);
}

function buildMessageIdWindowQuery(db: AppDb, afterId: number) {
  const windowRows = db
    .select({ id: messageRows.id })
    .from(messageRows)
    .where(gt(messageRows.id, afterId))
    .orderBy(asc(messageRows.id))
    .limit(MESSAGE_SCAN_WINDOW_ROWS)
    .as('window_rows');
  return db
    .select({
      boundId: sql<number | null>`max(${windowRows.id})`.as('boundId'),
      rowCount: sql<number>`count(*)`.as('rowCount'),
    })
    .from(windowRows);
}

function buildMessageMarkerRangeQuery(db: AppDb, afterId: number, throughId: number) {
  return db
    .select({ id: messageRows.id, dataJson: messageRows.dataJson })
    .from(messageRows)
    .where(
      and(
        gt(messageRows.id, afterId),
        lte(messageRows.id, throughId),
        sql`instr(${messageRows.dataJson}, ${EXTERNAL_TOOL_RESULT_MARKER_KEY}) > 0`,
      ),
    )
    .orderBy(asc(messageRows.id));
}

function bindWorkerAbortSignal(
  worker: ReadonlySqliteWorkerClient,
  signal: AbortSignal | undefined,
): () => void {
  if (!signal) return () => undefined;
  const onAbort = () => {
    worker.close();
  };
  if (signal.aborted) {
    onAbort();
    return () => undefined;
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => {
    signal.removeEventListener('abort', onAbort);
  };
}

function createMainDbMarkerScanner(db: AppDb, signal?: AbortSignal): MainDbMarkerScanner {
  const databasePath = resolveDatabasePathForAppDb(db);
  let worker: ReadonlySqliteWorkerClient | undefined;
  let unbindAbort: (() => void) | undefined;

  const getWorker = (): ReadonlySqliteWorkerClient | undefined => {
    if (!databasePath) return undefined;
    if (!worker) {
      worker = new ReadonlySqliteWorkerClient({
        databasePath,
        db,
        idleTimeoutMs: 5_000,
      });
      unbindAbort = bindWorkerAbortSignal(worker, signal);
    }
    return worker;
  };

  return {
    readMaxMessageId: () => readMaxMessageIdSafeAsync(db, databasePath, getWorker),
    pruneReferencedAfterId: (afterId, candidates, shouldStop) =>
      pruneMainDbAfterIdAsync({ db, databasePath, getWorker, afterId, candidates, shouldStop }),
    closeAsync: async () => {
      unbindAbort?.();
      unbindAbort = undefined;
      await worker?.closeAsync();
    },
  };
}

function parseNonNegativeFiniteId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function readMaxMessageIdSafeAsync(
  db: AppDb,
  databasePath: string | undefined,
  getWorker: () => ReadonlySqliteWorkerClient | undefined,
): Promise<{ readonly ok: boolean; readonly maxId: number }> {
  if (typeof Reflect.get(db, 'select') !== 'function') return { ok: true, maxId: 0 };
  if (databasePath) {
    const worker = getWorker();
    if (!worker?.isAvailable()) return { ok: false, maxId: 0 };
    try {
      const compiled = buildMaxMessageIdQuery(db).toSQL();
      const row = await worker.queryGet<{ maxId?: unknown }>(compiled.sql, compiled.params);
      const parsed = parseNonNegativeFiniteId(row?.maxId);
      return parsed !== undefined ? { ok: true, maxId: parsed } : { ok: false, maxId: 0 };
    } catch {
      return { ok: false, maxId: 0 };
    }
  }
  try {
    const row = buildMaxMessageIdQuery(db).get();
    const parsed = parseNonNegativeFiniteId(row?.maxId);
    return parsed !== undefined ? { ok: true, maxId: parsed } : { ok: false, maxId: 0 };
  } catch {
    return { ok: false, maxId: 0 };
  }
}

async function pruneMainDbAfterIdAsync(input: {
  readonly db: AppDb;
  readonly databasePath: string | undefined;
  readonly getWorker: () => ReadonlySqliteWorkerClient | undefined;
  readonly afterId: number;
  readonly candidates: Map<string, ExpiredBlobCandidate>;
  readonly shouldStop?: () => boolean;
}): Promise<boolean> {
  if (input.candidates.size === 0) return true;
  if (typeof Reflect.get(input.db, 'select') !== 'function') return true;
  if (input.databasePath) {
    const worker = input.getWorker();
    if (!worker?.isAvailable()) return false;
    return paginateMarkerRowsWithWorkerAsync({
      db: input.db,
      worker,
      startAfterId: input.afterId,
      candidates: input.candidates,
      allowMissingTable: false,
      shouldStop: input.shouldStop,
    });
  }
  return paginateMarkerRowsInlineFallbackAsync(
    input.db,
    input.afterId,
    input.candidates,
    input.shouldStop,
  );
}

interface ParsedIdWindow {
  readonly state: 'done' | 'invalid' | 'window';
  readonly boundId: number;
  readonly fullWindow: boolean;
}

function parseIdWindowRow(
  row: { readonly boundId?: unknown; readonly rowCount?: unknown } | undefined,
  afterId: number,
): ParsedIdWindow {
  const count = parseNonNegativeFiniteId(row?.rowCount);
  if (count === undefined) return { state: 'invalid', boundId: 0, fullWindow: false };
  if (count === 0 || row?.boundId === null) return { state: 'done', boundId: 0, fullWindow: false };
  const boundId = parseNonNegativeFiniteId(row?.boundId);
  if (boundId === undefined || boundId <= afterId) {
    return { state: 'invalid', boundId: 0, fullWindow: false };
  }
  return { state: 'window', boundId, fullWindow: count >= MESSAGE_SCAN_WINDOW_ROWS };
}

async function paginateMarkerRowsWithWorkerAsync(input: {
  readonly db: AppDb;
  readonly worker: ReadonlySqliteWorkerClient;
  readonly startAfterId: number;
  readonly candidates: Map<string, ExpiredBlobCandidate>;
  readonly allowMissingTable: boolean;
  readonly shouldStop?: () => boolean;
}): Promise<boolean> {
  try {
    let lastId = input.startAfterId;
    while (input.candidates.size > 0 && !input.shouldStop?.()) {
      const winCompiled = buildMessageIdWindowQuery(input.db, lastId).toSQL();
      const winRow = await input.worker.queryGet<{ boundId?: unknown; rowCount?: unknown }>(
        winCompiled.sql,
        winCompiled.params,
      );
      const parsedWin = parseIdWindowRow(winRow, lastId);
      if (parsedWin.state === 'invalid') return false;
      if (parsedWin.state === 'done') return true;
      if (input.shouldStop?.()) return false;

      const rangeCompiled = buildMessageMarkerRangeQuery(
        input.db,
        lastId,
        parsedWin.boundId,
      ).toSQL();
      const rawRows = await input.worker.queryAll<{ dataJson?: string; data_json?: string }>(
        rangeCompiled.sql,
        rangeCompiled.params,
      );
      consumeMarkerRows(rawRows, input.candidates);
      if (!parsedWin.fullWindow || input.candidates.size === 0) return true;
      lastId = parsedWin.boundId;
    }
    return !input.shouldStop?.();
  } catch (error) {
    return input.allowMissingTable && isMissingMessageRowsTableError(error);
  }
}

async function paginateMarkerRowsInlineFallbackAsync(
  db: AppDb,
  startAfterId: number,
  candidates: Map<string, ExpiredBlobCandidate>,
  shouldStop?: () => boolean,
): Promise<boolean> {
  try {
    let lastId = startAfterId;
    while (candidates.size > 0 && !shouldStop?.()) {
      const winRow = buildMessageIdWindowQuery(db, lastId).get();
      const parsedWin = parseIdWindowRow(winRow, lastId);
      if (parsedWin.state === 'invalid') return false;
      if (parsedWin.state === 'done') return true;

      const rows = buildMessageMarkerRangeQuery(db, lastId, parsedWin.boundId).all();
      consumeMarkerRows(rows, candidates);
      if (!parsedWin.fullWindow || candidates.size === 0) return true;
      lastId = parsedWin.boundId;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return !shouldStop?.();
  } catch {
    return false;
  }
}

/**
 * Reads retained SQLite backup databases (`v2/sqlite/backups/*.sqlite`) through
 * `ReadonlySqliteWorkerClient` in bounded primary-key windows off the main thread.
 * Returns `{ complete: false }` if directory enumeration or any backup read fails.
 */
async function pruneDigestsReferencedInRetainedBackupsAsync(input: {
  readonly db: AppDb;
  readonly backupsDir: string;
  readonly candidates: Map<string, ExpiredBlobCandidate>;
  readonly signal?: AbortSignal;
  readonly shouldStop: () => boolean;
}): Promise<{ readonly complete: boolean }> {
  if (input.candidates.size === 0) return { complete: true };
  if (typeof Reflect.get(input.db, 'select') !== 'function') return { complete: true };

  const listing = await listRetainedBackupFilesAsync(input.backupsDir);
  if (!listing.complete) return { complete: false };

  for (const backupPath of listing.files) {
    if (input.candidates.size === 0) break;
    if (input.shouldStop()) return { complete: false };
    const ok = await scanSingleBackupSqliteOffThread({
      db: input.db,
      backupPath,
      candidates: input.candidates,
      signal: input.signal,
      shouldStop: input.shouldStop,
    });
    if (!ok) return { complete: false };
  }
  return { complete: !input.shouldStop() };
}

async function listRetainedBackupFilesAsync(
  backupsDir: string,
): Promise<{ readonly complete: boolean; readonly files: readonly string[] }> {
  try {
    const entries = await readdir(backupsDir, { withFileTypes: true });
    if (entries.some((entry) => entry.isDirectory() && entry.name.endsWith('.sqlite'))) {
      return { complete: false, files: [] };
    }
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.sqlite'))
      .map((entry) => join(backupsDir, entry.name));
    return { complete: true, files };
  } catch (error) {
    return { complete: hasErrnoCode(error, 'ENOENT'), files: [] };
  }
}

function consumeMarkerRows(
  rawRows: ReadonlyArray<{
    readonly dataJson?: string;
    readonly data_json?: string;
  }>,
  candidates: Map<string, ExpiredBlobCandidate>,
): void {
  for (const row of rawRows) {
    removeMatchedDigestsFromText(row.dataJson ?? row.data_json ?? '', candidates);
    if (candidates.size === 0) return;
  }
}

function isMissingMessageRowsTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*local_runtime_message_rows/iu.test(message);
}

async function scanSingleBackupSqliteOffThread(input: {
  readonly db: AppDb;
  readonly backupPath: string;
  readonly candidates: Map<string, ExpiredBlobCandidate>;
  readonly signal?: AbortSignal;
  readonly shouldStop: () => boolean;
}): Promise<boolean> {
  const worker = new ReadonlySqliteWorkerClient({
    databasePath: input.backupPath,
    db: input.db,
    idleTimeoutMs: 5_000,
  });
  if (!worker.isAvailable()) return false;
  const unbindAbort = bindWorkerAbortSignal(worker, input.signal);
  try {
    return await paginateMarkerRowsWithWorkerAsync({
      db: input.db,
      worker,
      startAfterId: 0,
      candidates: input.candidates,
      // Pre-migration v0 backups taken before `local_runtime_message_rows` existed contain zero blob refs.
      allowMissingTable: true,
      shouldStop: input.shouldStop,
    });
  } finally {
    unbindAbort();
    await worker.closeAsync();
  }
}

function removeMatchedDigestsFromText(
  windowText: string,
  candidates: Map<string, ExpiredBlobCandidate>,
): void {
  const pattern = /"sha256":"([0-9a-f]{64})"/gu;
  for (const match of windowText.matchAll(pattern)) {
    if (match[1]) candidates.delete(match[1]);
  }
}

async function evaluateSingleCandidateAsync(
  candidate: ExpiredBlobCandidate,
  input: {
    readonly ledger: Map<string, number>;
    readonly ctx: PreparedSweepContext;
  },
): Promise<{ readonly deletedBytes: number; readonly ledgerChanged: boolean }> {
  const recordedUnreferencedAt = input.ledger.get(candidate.sha256);
  // A ledger entry older than `candidate.mtimeMs` predates a subsequent reuse or verified-live
  // mtime refresh (e.g. if a previous sweep aborted mid-refresh before flushing the ledger) and
  // must restart a fresh 7-day grace window rather than deleting prematurely (F-2324ac).
  const hasStalePreReuseEntry =
    recordedUnreferencedAt !== undefined && recordedUnreferencedAt < candidate.mtimeMs;
  const firstUnreferencedAt = hasStalePreReuseEntry ? undefined : recordedUnreferencedAt;
  const stillWithinGrace =
    input.ctx.graceMs > 0 &&
    (firstUnreferencedAt === undefined ||
      input.ctx.nowMs - firstUnreferencedAt < input.ctx.graceMs);

  if (stillWithinGrace) {
    const freshStat = await stat(candidate.fullPath);
    if (freshStat.mtimeMs > input.ctx.cutoffMs) {
      return { deletedBytes: 0, ledgerChanged: input.ledger.delete(candidate.sha256) };
    }
    if (firstUnreferencedAt === undefined) {
      input.ledger.set(candidate.sha256, input.ctx.nowMs);
      return { deletedBytes: 0, ledgerChanged: true };
    }
    return { deletedBytes: 0, ledgerChanged: false };
  }

  const claimed = tryClaimExpiredBlobForDeletion(candidate.fullPath, input.ctx.cutoffMs);
  if (claimed.status !== 'claimed') {
    return { deletedBytes: 0, ledgerChanged: input.ledger.delete(candidate.sha256) };
  }
  await rm(claimed.claimPath, { force: true });
  input.ledger.delete(candidate.sha256);
  return { deletedBytes: claimed.bytes, ledgerChanged: true };
}

async function deleteOrRecordUnreferencedCandidatesAsync(input: {
  readonly candidates: ReadonlyMap<string, ExpiredBlobCandidate>;
  readonly ledger: Map<string, number>;
  readonly ctx: PreparedSweepContext;
  readonly shouldStop: () => boolean;
}): Promise<{
  readonly completed: boolean;
  readonly deletedFiles: number;
  readonly deletedBytes: number;
  readonly ledgerChanged: boolean;
}> {
  let deletedFiles = 0;
  let deletedBytes = 0;
  let ledgerChanged = false;

  for (const candidate of input.candidates.values()) {
    if (input.shouldStop()) {
      return { completed: false, deletedFiles, deletedBytes, ledgerChanged };
    }
    try {
      const outcome = await evaluateSingleCandidateAsync(candidate, input);
      if (outcome.ledgerChanged) ledgerChanged = true;
      if (outcome.deletedBytes > 0) {
        deletedFiles += 1;
        deletedBytes += outcome.deletedBytes;
      }
    } catch {
      // Best-effort file removal.
    }
  }
  return { completed: true, deletedFiles, deletedBytes, ledgerChanged };
}
