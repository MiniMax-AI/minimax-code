import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open as openAsync, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';

import { hasOtherActiveRuntimeOwnerSync } from '../runtime-owner/rootless-v2-generation-fence.js';

interface StagedCompactionMetadata {
  readonly schemaVersion: 1;
  readonly sourceBytes: number;
  readonly sourceSha256: string;
  readonly stagedBytes?: number;
  readonly stagedSha256?: string;
}

const COMPACT_READY_SUFFIX = '.compact-ready';
const COMPACT_META_SUFFIX = '.compact-ready.json';
const COMPACT_TMP_SUFFIX = '.compact-staging';
const PRE_COMPACT_BACKUP_SUFFIX = '.pre-compact.bak';
const COMPACT_RECEIPT_PENDING_SUFFIX = '.compact-receipt-pending.json';
const COMPACT_BACKOFF_SUFFIX = '.compact-backoff.json';
const COMPACTION_DISK_HEADROOM = 1.2;
/** @internal Bounds legacy `auto_vacuum = NONE` staging + async startup SHA-256 verification inside bootstrap timeouts. */
export const MAX_STARTUP_COMPACTION_SOURCE_BYTES = 512 * 1024 * 1024;
/** @internal Synchronous `DatabaseClient.open()` fallback never hashes >64 MiB on the main thread. */
export const SYNC_STARTUP_COMPACTION_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const COMPACTION_WRITE_BACKOFF_MS = 12 * 60 * 60 * 1000;

/** @internal */
export interface StartupCompactionTestOverrides {
  readonly maxStartupSourceBytes?: number;
  readonly maxSyncStartupSourceBytes?: number;
  readonly onAfterSourceHashed?: () => Promise<void>;
}

interface CompactionHashReadObserver {
  readonly onSyncHashRead?: (filePath: string) => void;
  readonly onAsyncHashRead?: (filePath: string) => void;
}

let activeHashObserver: CompactionHashReadObserver | undefined;

/** @internal */
export function observeCompactionHashReadsForTest(
  observer: CompactionHashReadObserver | undefined,
): () => void {
  activeHashObserver = observer;
  return () => {
    if (activeHashObserver === observer) activeHashObserver = undefined;
  };
}

const LEGACY_COMPACTION_WORKER_SCRIPT = `
const { createHash } = require('node:crypto');
const { closeSync, existsSync, openSync, readSync, rmSync, statSync } = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.sqlite3ModulePath);

function hashFile(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.byteLength, total);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      total += n;
    }
    return { bytes: total, sha256: hash.digest('hex') };
  } finally {
    closeSync(fd);
  }
}

function walHasBytes(dbPath) {
  const walPath = dbPath + '-wal';
  if (!existsSync(walPath)) return false;
  try {
    return statSync(walPath).size > 0;
  } catch {
    return false;
  }
}

function run() {
  const { dbPath, tmpPath } = workerData;
  if (!existsSync(dbPath) || walHasBytes(dbPath)) {
    return { ok: false };
  }
  const before = hashFile(dbPath);
  rmSync(tmpPath, { force: true });
  const srcDb = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const escaped = tmpPath.split("'").join("''");
    srcDb.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM INTO '" + escaped + "'");
  } finally {
    srcDb.close();
  }
  const verifyDb = new Database(tmpPath, { readonly: true, fileMustExist: true });
  let integrityOk = false;
  try {
    verifyDb.exec('PRAGMA cache_size = -32768');
    const autoVac = verifyDb.prepare('PRAGMA auto_vacuum').get();
    const rows = verifyDb.prepare('PRAGMA integrity_check').all();
    integrityOk =
      Boolean(autoVac && autoVac.auto_vacuum === 2) &&
      rows.length === 1 &&
      Boolean(rows[0] && rows[0].integrity_check === 'ok');
  } finally {
    verifyDb.close();
  }
  if (!integrityOk || walHasBytes(dbPath)) {
    rmSync(tmpPath, { force: true });
    return { ok: false };
  }
  const after = hashFile(dbPath);
  if (after.bytes !== before.bytes || after.sha256 !== before.sha256) {
    rmSync(tmpPath, { force: true });
    return { ok: false };
  }
  const staged = hashFile(tmpPath);
  if (staged.bytes <= 0) {
    rmSync(tmpPath, { force: true });
    return { ok: false };
  }
  return {
    ok: true,
    sourceBytes: after.bytes,
    sourceSha256: after.sha256,
    stagedBytes: staged.bytes,
    stagedSha256: staged.sha256,
  };
}

try {
  parentPort.postMessage(run());
} catch {
  try { rmSync(workerData.tmpPath, { force: true }); } catch {}
  parentPort.postMessage({ ok: false });
}
`;

function removeFileBestEffort(targetPath: string): void {
  try {
    rmSync(targetPath, { force: true });
  } catch {
    // Best-effort sidecar cleanup must never block startup.
  }
}

export function discardStagedLegacyCompaction(dbPath: string): void {
  removeFileBestEffort(`${dbPath}${COMPACT_READY_SUFFIX}`);
  removeFileBestEffort(`${dbPath}${COMPACT_META_SUFFIX}`);
  removeFileBestEffort(`${dbPath}${COMPACT_TMP_SUFFIX}`);
}

export function hasMatchingStagedCompactionSize(dbPath: string): boolean {
  const stagedPath = `${dbPath}${COMPACT_READY_SUFFIX}`;
  const metaPath = `${dbPath}${COMPACT_META_SUFFIX}`;
  if (
    !existsSync(dbPath) ||
    !existsSync(stagedPath) ||
    !existsSync(metaPath) ||
    hasNonEmptyWal(dbPath)
  ) {
    return false;
  }
  const meta = readStagedMetadata(metaPath);
  if (!meta) return false;
  try {
    return statSync(dbPath).size === meta.sourceBytes && statSync(stagedPath).size > 0;
  } catch {
    return false;
  }
}

/**
 * Recovers an interrupted two-step compaction swap if a previous process exited
 * after renaming `dbPath` to `.pre-compact.bak` but before renaming
 * `.compact-ready` into `dbPath`, preventing startup from ever creating an empty DB.
 */
export function recoverInterruptedCompactionSwap(dbPath: string): boolean {
  if (!dbPath || dbPath === ':memory:') return false;
  const backupPath = `${dbPath}${PRE_COMPACT_BACKUP_SUFFIX}`;
  if (!existsSync(dbPath) && existsSync(backupPath)) {
    renameSync(backupPath, dbPath);
    return true;
  }
  return false;
}

export function isCompactionInWriteBackoff(dbPath: string, nowMs = Date.now()): boolean {
  const backoffPath = `${dbPath}${COMPACT_BACKOFF_SUFFIX}`;
  if (!existsSync(backoffPath)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(backoffPath, 'utf8'));
    const ts = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'invalidatedAtMs') : null;
    return (
      typeof ts === 'number' &&
      Number.isFinite(ts) &&
      nowMs >= ts &&
      nowMs - ts < COMPACTION_WRITE_BACKOFF_MS
    );
  } catch {
    return false;
  }
}

export function recordCompactionWriteInvalidation(dbPath: string, nowMs = Date.now()): void {
  if (!dbPath || dbPath === ':memory:') return;
  try {
    writeFileSync(
      `${dbPath}${COMPACT_BACKOFF_SUFFIX}`,
      JSON.stringify({ invalidatedAtMs: nowMs }),
      'utf8',
    );
  } catch {
    // Best-effort backoff persistence.
  }
}

function canBeginLegacyCompactionStaging(input: {
  readonly dbPath: string;
  readonly sqlite3ModulePath: string | undefined;
  readonly shouldStop: () => boolean;
  readonly maxSourceBytes?: number;
}): input is {
  readonly dbPath: string;
  readonly sqlite3ModulePath: string;
  readonly shouldStop: () => boolean;
  readonly maxSourceBytes?: number;
} {
  if (input.shouldStop() || !input.sqlite3ModulePath || input.dbPath === ':memory:') return false;
  if (!existsSync(input.dbPath) || hasNonEmptyWal(input.dbPath)) return false;
  const maxBytes = input.maxSourceBytes ?? MAX_STARTUP_COMPACTION_SOURCE_BYTES;
  return isWithinSourceCapAndDiskHeadroom(input.dbPath, maxBytes);
}

export async function stageLegacyDatabaseCompactionOffThread(input: {
  readonly dbPath: string;
  readonly sqlite3ModulePath: string | undefined;
  readonly shouldStop: () => boolean;
  readonly maxSourceBytes?: number;
}): Promise<boolean> {
  if (!canBeginLegacyCompactionStaging(input)) return false;
  const { dbPath, sqlite3ModulePath, shouldStop } = input;

  const tmpPath = `${dbPath}${COMPACT_TMP_SUFFIX}`;
  const stagedPath = `${dbPath}${COMPACT_READY_SUFFIX}`;
  const metaPath = `${dbPath}${COMPACT_META_SUFFIX}`;

  const outcome = await runCompactionWorker({ dbPath, tmpPath, sqlite3ModulePath, shouldStop });
  if (!outcome || shouldStop() || hasNonEmptyWal(dbPath)) {
    removeFileBestEffort(tmpPath);
    return false;
  }

  try {
    removeFileBestEffort(stagedPath);
    renameSync(tmpPath, stagedPath);
    const metadata: StagedCompactionMetadata = {
      schemaVersion: 1,
      sourceBytes: outcome.sourceBytes,
      sourceSha256: outcome.sourceSha256,
      stagedBytes: outcome.stagedBytes,
      stagedSha256: outcome.stagedSha256,
    };
    writeFileSync(metaPath, JSON.stringify(metadata), 'utf8');
    return true;
  } catch {
    discardStagedLegacyCompaction(dbPath);
    return false;
  }
}

function isWithinSourceCapAndDiskHeadroom(dbPath: string, maxSourceBytes: number): boolean {
  let dbBytes = 0;
  let walBytes = 0;
  try {
    dbBytes = statSync(dbPath).size;
    const walPath = `${dbPath}-wal`;
    walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
  } catch {
    return false;
  }
  if (dbBytes <= 0 || dbBytes > maxSourceBytes) return false;
  try {
    const stats = statfsSync(dirname(dbPath));
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(availableBytes) || availableBytes < 0) return true;
    return availableBytes >= Math.ceil((dbBytes + walBytes) * COMPACTION_DISK_HEADROOM);
  } catch {
    return true;
  }
}

interface CompactionWorkerOutcome {
  readonly sourceBytes: number;
  readonly sourceSha256: string;
  readonly stagedBytes: number;
  readonly stagedSha256: string;
}

function parseWorkerOutcome(msg: unknown): CompactionWorkerOutcome | undefined {
  if (!msg || typeof msg !== 'object' || Reflect.get(msg, 'ok') !== true) return undefined;
  const sourceBytes = Reflect.get(msg, 'sourceBytes');
  const sourceSha256 = Reflect.get(msg, 'sourceSha256');
  const stagedBytes = Reflect.get(msg, 'stagedBytes');
  const stagedSha256 = Reflect.get(msg, 'stagedSha256');
  if (
    typeof sourceBytes !== 'number' ||
    typeof sourceSha256 !== 'string' ||
    typeof stagedBytes !== 'number' ||
    typeof stagedSha256 !== 'string'
  ) {
    return undefined;
  }
  return { sourceBytes, sourceSha256, stagedBytes, stagedSha256 };
}

async function runCompactionWorker(input: {
  readonly dbPath: string;
  readonly tmpPath: string;
  readonly sqlite3ModulePath: string;
  readonly shouldStop: () => boolean;
}): Promise<CompactionWorkerOutcome | undefined> {
  const worker = new Worker(LEGACY_COMPACTION_WORKER_SCRIPT, {
    eval: true,
    workerData: {
      dbPath: input.dbPath,
      tmpPath: input.tmpPath,
      sqlite3ModulePath: input.sqlite3ModulePath,
    },
  });
  worker.unref();

  let cancelled = false;
  const result = await new Promise<CompactionWorkerOutcome | undefined>((resolve) => {
    let settled = false;
    const finish = (val: CompactionWorkerOutcome | undefined) => {
      if (settled) return;
      settled = true;
      clearInterval(cancelPoll);
      resolve(val);
    };

    const cancelPoll = setInterval(() => {
      if (!input.shouldStop()) return;
      cancelled = true;
      finish(undefined);
    }, 40);
    cancelPoll.unref?.();

    worker.once('message', (msg: unknown) => {
      finish(parseWorkerOutcome(msg));
    });
    worker.once('error', () => finish(undefined));
    worker.once('exit', () => finish(undefined));
  });

  if (cancelled) {
    await terminateAndClean(worker, input.tmpPath);
  }
  return result;
}

async function terminateAndClean(worker: Worker, tmpPath: string): Promise<void> {
  try {
    await worker.terminate();
  } catch {
    // Ignore worker termination race.
  }
  removeFileBestEffort(tmpPath);
}

function readPendingReceiptSources(pendingReceiptPath: string): {
  readonly valid: boolean;
  readonly sources?: unknown;
} {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pendingReceiptPath, 'utf8'));
    const sources =
      parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'sources') : undefined;
    return { valid: true, sources };
  } catch {
    return { valid: false };
  }
}

function flushPendingReceiptCommitIfPresent(input: {
  readonly dbPath: string;
  readonly commitLayoutReceiptForSources?: (sources: unknown) => void;
}): void {
  const pendingReceiptPath = `${input.dbPath}${COMPACT_RECEIPT_PENDING_SUFFIX}`;
  if (!existsSync(pendingReceiptPath)) return;
  if (!existsSync(input.dbPath)) {
    removeFileBestEffort(pendingReceiptPath);
    return;
  }
  const pending = readPendingReceiptSources(pendingReceiptPath);
  if (!pending.valid) {
    removeFileBestEffort(pendingReceiptPath);
    return;
  }
  if (!input.commitLayoutReceiptForSources) return;
  input.commitLayoutReceiptForSources(pending.sources);
  removeFileBestEffort(pendingReceiptPath);
}

function cleanStaleSwapArtifactsWhenUnstaged(dbPath: string): void {
  const metaPath = `${dbPath}${COMPACT_META_SUFFIX}`;
  const backupPath = `${dbPath}${PRE_COMPACT_BACKUP_SUFFIX}`;
  if (existsSync(metaPath)) removeFileBestEffort(metaPath);
  if (existsSync(dbPath) && existsSync(backupPath)) removeFileBestEffort(backupPath);
}

export interface ApplyStagedCompactionInput {
  readonly dbPath: string;
  readonly dataDir?: string;
  readonly openExclusiveFence?: () => (() => void) | null;
  readonly verifyIntegrity?: (candidatePath: string) => boolean;
  readonly currentLayoutReceiptSources?: unknown;
  readonly commitLayoutReceiptForSources?: (sources: unknown) => void;
  /** @internal */
  readonly testOverrides?: StartupCompactionTestOverrides;
}

function prepareSwapCandidate(input: ApplyStagedCompactionInput):
  | {
      readonly stagedPath: string;
      readonly metaPath: string;
      readonly pendingReceiptPath: string;
      readonly releaseExclusiveFence: () => void;
    }
  | undefined {
  const { dbPath } = input;
  if (dbPath === ':memory:') return undefined;
  recoverInterruptedCompactionSwap(dbPath);
  flushPendingReceiptCommitIfPresent(input);

  const stagedPath = `${dbPath}${COMPACT_READY_SUFFIX}`;
  const metaPath = `${dbPath}${COMPACT_META_SUFFIX}`;
  if (!existsSync(stagedPath)) {
    cleanStaleSwapArtifactsWhenUnstaged(dbPath);
    return undefined;
  }
  if (hasOtherActiveRuntimeOwnerSync(input.dataDir)) {
    return undefined;
  }
  const releaseExclusiveFence = input.openExclusiveFence ? input.openExclusiveFence() : () => {};
  if (releaseExclusiveFence === null) {
    return undefined;
  }
  return {
    stagedPath,
    metaPath,
    pendingReceiptPath: `${dbPath}${COMPACT_RECEIPT_PENDING_SUFFIX}`,
    releaseExclusiveFence,
  };
}

/**
 * Holds `dbPath`'s hash reader fd/FileHandle open until AFTER `swapCompactedDatabaseFiles`
 * on POSIX: closing ANY file descriptor referencing `dbPath`'s inode inside the same process
 * would prematurely drop `openExclusiveFence`'s POSIX `fcntl` EXCLUSIVE record lock (F-6f4513).
 * On Windows NTFS, open handles block `renameSync` (and locks are per-handle), so Windows
 * releases both the reader and the SQLite fence immediately prior to `renameSync`.
 */
interface DeferredSourceCloser {
  closeSync(): void;
  closeAsync(): Promise<void>;
}

function createDeferredSourceCloser(): {
  retainFd(fd: number): void;
  retainHandle(handle: FileHandle): void;
  readonly closer: DeferredSourceCloser;
} {
  let retainedFd: number | undefined;
  let retainedHandle: FileHandle | undefined;
  return {
    retainFd: (fd) => {
      retainedFd = fd;
    },
    retainHandle: (handle) => {
      retainedHandle = handle;
    },
    closer: {
      closeSync: () => {
        if (retainedFd === undefined) return;
        const fd = retainedFd;
        retainedFd = undefined;
        try {
          closeSync(fd);
        } catch {
          // Ignore close error on cleanup.
        }
      },
      closeAsync: async () => {
        if (!retainedHandle) return;
        const handle = retainedHandle;
        retainedHandle = undefined;
        try {
          await handle.close();
        } catch {
          // Ignore close error on cleanup.
        }
      },
    },
  };
}

export function applyStagedLegacyCompactionOnStartup(input: ApplyStagedCompactionInput): boolean {
  const prepared = prepareSwapCandidate(input);
  if (!prepared) return false;

  const sourceHolder = createDeferredSourceCloser();
  let swapped = false;
  try {
    const fresh = isStagedCompactionProvenFreshSync({
      dbPath: input.dbPath,
      stagedPath: prepared.stagedPath,
      metaPath: prepared.metaPath,
      maxSourceBytes:
        input.testOverrides?.maxSyncStartupSourceBytes ?? SYNC_STARTUP_COMPACTION_MAX_SOURCE_BYTES,
      retainSourceFd: sourceHolder.retainFd,
      verifyIntegrity: input.verifyIntegrity,
    });
    if (!fresh) {
      sourceHolder.closer.closeSync();
      prepared.releaseExclusiveFence();
      discardStagedLegacyCompaction(input.dbPath);
      return false;
    }
    writePendingReceiptBeforeSwap(prepared.pendingReceiptPath, input);
    if (process.platform === 'win32') {
      sourceHolder.closer.closeSync();
      prepared.releaseExclusiveFence();
    }
    swapCompactedDatabaseFiles(input.dbPath, prepared.stagedPath, prepared.metaPath);
    swapped = true;
  } catch {
    if (!swapped) {
      sourceHolder.closer.closeSync();
      return abortFailedCompactionSwap(input.dbPath, prepared);
    }
  } finally {
    sourceHolder.closer.closeSync();
    prepared.releaseExclusiveFence();
  }

  flushPendingReceiptCommitIfPresent(input);
  return true;
}

export async function applyStagedLegacyCompactionOnStartupAsync(
  input: ApplyStagedCompactionInput,
): Promise<boolean> {
  const prepared = prepareSwapCandidate(input);
  if (!prepared) return false;

  const sourceHolder = createDeferredSourceCloser();
  let swapped = false;
  try {
    const fresh = await isStagedCompactionProvenFreshAsync({
      dbPath: input.dbPath,
      stagedPath: prepared.stagedPath,
      metaPath: prepared.metaPath,
      maxSourceBytes:
        input.testOverrides?.maxStartupSourceBytes ?? MAX_STARTUP_COMPACTION_SOURCE_BYTES,
      retainSourceHandle: sourceHolder.retainHandle,
      onAfterSourceHashed: input.testOverrides?.onAfterSourceHashed,
      verifyIntegrity: input.verifyIntegrity,
    });
    if (!fresh) {
      await sourceHolder.closer.closeAsync();
      prepared.releaseExclusiveFence();
      discardStagedLegacyCompaction(input.dbPath);
      return false;
    }
    writePendingReceiptBeforeSwap(prepared.pendingReceiptPath, input);
    if (process.platform === 'win32') {
      await sourceHolder.closer.closeAsync();
      prepared.releaseExclusiveFence();
    }
    swapCompactedDatabaseFiles(input.dbPath, prepared.stagedPath, prepared.metaPath);
    swapped = true;
  } catch {
    if (!swapped) {
      await sourceHolder.closer.closeAsync();
      return abortFailedCompactionSwap(input.dbPath, prepared);
    }
  } finally {
    await sourceHolder.closer.closeAsync();
    prepared.releaseExclusiveFence();
  }

  flushPendingReceiptCommitIfPresent(input);
  return true;
}

function abortFailedCompactionSwap(
  dbPath: string,
  prepared: NonNullable<ReturnType<typeof prepareSwapCandidate>>,
): false {
  prepared.releaseExclusiveFence();
  removeFileBestEffort(prepared.pendingReceiptPath);
  recoverInterruptedCompactionSwap(dbPath);
  discardStagedLegacyCompaction(dbPath);
  return false;
}

function writePendingReceiptBeforeSwap(
  pendingReceiptPath: string,
  input: ApplyStagedCompactionInput,
): void {
  if (
    input.currentLayoutReceiptSources !== undefined &&
    input.commitLayoutReceiptForSources !== undefined
  ) {
    writeFileSync(
      pendingReceiptPath,
      JSON.stringify({ pending: true, sources: input.currentLayoutReceiptSources }),
      'utf8',
    );
  }
}

function readValidMetaWithinSizeCap(
  dbPath: string,
  stagedPath: string,
  metaPath: string,
  maxSourceBytes: number,
): StagedCompactionMetadata | undefined {
  if (!existsSync(dbPath) || !existsSync(metaPath) || hasNonEmptyWal(dbPath)) return undefined;
  const meta = readStagedMetadata(metaPath);
  if (!meta || meta.sourceBytes > maxSourceBytes) return undefined;
  if (statSync(dbPath).size !== meta.sourceBytes) return undefined;
  const stagedSize = statSync(stagedPath).size;
  if (stagedSize <= 0) return undefined;
  if (meta.stagedBytes !== undefined && stagedSize !== meta.stagedBytes) return undefined;
  return meta;
}

function isStagedCompactionProvenFreshSync(input: {
  readonly dbPath: string;
  readonly stagedPath: string;
  readonly metaPath: string;
  readonly maxSourceBytes: number;
  readonly retainSourceFd: (fd: number) => void;
  readonly verifyIntegrity?: (candidatePath: string) => boolean;
}): boolean {
  const meta = readValidMetaWithinSizeCap(
    input.dbPath,
    input.stagedPath,
    input.metaPath,
    input.maxSourceBytes,
  );
  if (!meta) return false;
  if (computeFileSha256Sync(input.dbPath, input.retainSourceFd) !== meta.sourceSha256) return false;
  if (meta.stagedSha256 !== undefined) {
    return computeFileSha256Sync(input.stagedPath) === meta.stagedSha256;
  }
  return input.verifyIntegrity ? input.verifyIntegrity(input.stagedPath) : false;
}

async function isStagedCompactionProvenFreshAsync(input: {
  readonly dbPath: string;
  readonly stagedPath: string;
  readonly metaPath: string;
  readonly maxSourceBytes: number;
  readonly retainSourceHandle: (handle: FileHandle) => void;
  readonly onAfterSourceHashed?: () => Promise<void>;
  readonly verifyIntegrity?: (candidatePath: string) => boolean;
}): Promise<boolean> {
  const meta = readValidMetaWithinSizeCap(
    input.dbPath,
    input.stagedPath,
    input.metaPath,
    input.maxSourceBytes,
  );
  if (!meta) return false;
  const sourceDigest = await computeFileSha256Async(input.dbPath, input.retainSourceHandle);
  if (sourceDigest !== meta.sourceSha256) return false;
  await input.onAfterSourceHashed?.();
  if (meta.stagedSha256 !== undefined) {
    return (await computeFileSha256Async(input.stagedPath)) === meta.stagedSha256;
  }
  return input.verifyIntegrity ? input.verifyIntegrity(input.stagedPath) : false;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isSha256HexString(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
}

function parseOptionalCompleteStagedDigest(
  parsed: object,
): { readonly stagedBytes?: number; readonly stagedSha256?: string } | undefined {
  const stagedBytes = Reflect.get(parsed, 'stagedBytes');
  const stagedSha256 = Reflect.get(parsed, 'stagedSha256');
  if (stagedBytes === undefined && stagedSha256 === undefined) return {};
  if (!isPositiveSafeInt(stagedBytes) || !isSha256HexString(stagedSha256)) return undefined;
  return { stagedBytes, stagedSha256 };
}

function readStagedMetadata(metaPath: string): StagedCompactionMetadata | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return undefined;
    const sourceBytes = Reflect.get(parsed, 'sourceBytes');
    const sourceSha256 = Reflect.get(parsed, 'sourceSha256');
    const stagedDigest = parseOptionalCompleteStagedDigest(parsed);
    if (
      Reflect.get(parsed, 'schemaVersion') !== 1 ||
      !isPositiveSafeInt(sourceBytes) ||
      !isSha256HexString(sourceSha256) ||
      !stagedDigest
    ) {
      return undefined;
    }
    return {
      schemaVersion: 1,
      sourceBytes,
      sourceSha256,
      ...stagedDigest,
    };
  } catch {
    return undefined;
  }
}

function computeFileSha256Sync(filePath: string, retainOpenFd?: (fd: number) => void): string {
  activeHashObserver?.onSyncHashRead?.(filePath);
  const fd = openSync(filePath, 'r');
  let handedOff = false;
  try {
    if (retainOpenFd) {
      retainOpenFd(fd);
      handedOff = true;
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.byteLength, offset);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      offset += read;
    }
    return hash.digest('hex');
  } finally {
    if (!handedOff) closeSync(fd);
  }
}

async function computeFileSha256Async(
  filePath: string,
  retainOpenHandle?: (handle: FileHandle) => void,
): Promise<string> {
  activeHashObserver?.onAsyncHashRead?.(filePath);
  const handle = await openAsync(filePath, 'r');
  let handedOff = false;
  try {
    if (retainOpenHandle) {
      retainOpenHandle(handle);
      handedOff = true;
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, offset);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    if (!handedOff) await handle.close();
  }
}

function hasNonEmptyWal(dbPath: string): boolean {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) return false;
  try {
    return statSync(walPath).size > 0;
  } catch {
    return true;
  }
}

function swapCompactedDatabaseFiles(dbPath: string, stagedPath: string, metaPath: string): void {
  const backupPath = `${dbPath}${PRE_COMPACT_BACKUP_SUFFIX}`;
  removeFileBestEffort(backupPath);
  renameSync(dbPath, backupPath);
  try {
    renameSync(stagedPath, dbPath);
  } catch (error) {
    recoverInterruptedCompactionSwap(dbPath);
    throw error;
  }
  removeFileBestEffort(metaPath);
  removeFileBestEffort(backupPath);
}
