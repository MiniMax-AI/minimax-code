import fs from 'node:fs';
import path from 'node:path';

import { resolveV2DirectoryContract } from './v2-paths.js';

/**
 * Layout migration receipt: records the file identities of both legacy sqlite
 * sources and the v2 target after a cleanly completed copy/reconcile pass.
 * While all three identities still match, the sqlite copy/reconcile block is
 * skipped — the standing INSERT OR IGNORE reconcile must not resurrect rows
 * the user has since deleted from v2. The receipt only fingerprints the
 * sqlite files; ledgers/snapshots directories are outside its coverage and
 * are therefore never gated by it (they are re-copied on every run).
 *
 * The legacy sources are frozen after a completed pass, so their identity is
 * sampled aggressively: (ino, birthtimeMs, sizeBytes, mtimeMs) plus the
 * existence/size/mtime of the sibling `-wal` file. A downgraded v1-era build
 * writes into those databases in place (same inode and birthtime), and a
 * downgrade crash can leave committed rows only in the WAL — both must
 * invalidate the receipt. WAL size alone is not enough: checkpoint cycles
 * rewrite WAL frames in place at an identical length, so the sample also
 * carries mtime. The v2 target keeps the plain (ino, birthtimeMs) pair: it
 * is written on every normal run, so size/mtime there would void the receipt
 * permanently. `dev` is recorded but never compared: macOS may assign a
 * different st_dev to the same APFS volume after a reboot, and treating that
 * as a new file would re-run the full migration on every reboot. Any
 * mismatch, corruption, or missing/outdated receipt falls back to the full
 * migration pass. See
 * `.harness/docs/adr/local-runtime-migration-fault-tolerance.md`.
 */

const LAYOUT_MIGRATION_RECEIPT_FILE = 'layout-receipt.json';
export const LAYOUT_RECEIPT_CURRENT_SKIP = 'layout:receipt-current';
export const LAYOUT_RECEIPT_WRITE_FAILED_NOTE = 'layout:receipt-write-failed';

const LAYOUT_RECEIPT_SCHEMA_VERSION = 3;

type LayoutReceiptFileIdentity =
  | { readonly dev: number; readonly ino: number; readonly birthtimeMs: number }
  | 'missing';

/**
 * Existence, size, and mtime (Unix ms) sample of a legacy source's sibling
 * `-wal` file. Size alone misses same-length in-place rewrites (common in
 * SQLite checkpoint cycles), so a WAL sample matches only when size and
 * mtime both match.
 */
type LayoutReceiptWalSample = { readonly sizeBytes: number; readonly mtimeMs: number } | 'missing';

type LayoutReceiptSourceIdentity =
  | {
      readonly dev: number;
      readonly ino: number;
      readonly birthtimeMs: number;
      readonly sizeBytes: number;
      readonly mtimeMs: number;
      readonly wal: LayoutReceiptWalSample;
    }
  | 'missing';

export interface LayoutMigrationReceipt {
  readonly schemaVersion: typeof LAYOUT_RECEIPT_SCHEMA_VERSION;
  readonly completedAtMs: number;
  readonly sources: {
    readonly legacyDraftDb: LayoutReceiptSourceIdentity;
    readonly legacyCurrentDb: LayoutReceiptSourceIdentity;
  };
  readonly target: LayoutReceiptFileIdentity;
}

function resolveLayoutMigrationReceiptPath(dataDir: string): string {
  return path.join(resolveV2DirectoryContract(dataDir).migration, LAYOUT_MIGRATION_RECEIPT_FILE);
}

interface LayoutMigrationIdentities {
  readonly sources: LayoutMigrationReceipt['sources'];
  readonly target: LayoutReceiptFileIdentity;
}

function captureLayoutMigrationIdentities(dataDir: string): LayoutMigrationIdentities {
  const v2 = resolveV2DirectoryContract(dataDir);
  return {
    sources: {
      legacyDraftDb: readSourceIdentityOrMissing(v2.legacyDraftDb),
      legacyCurrentDb: readSourceIdentityOrMissing(
        path.join(dataDir, 'local-runtime', 'local-runtime.sqlite'),
      ),
    },
    target: readFileIdentityOrMissing(v2.db),
  };
}

function readFileIdentityOrMissing(filePath: string): LayoutReceiptFileIdentity {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return 'missing';
    return { dev: stats.dev, ino: stats.ino, birthtimeMs: Math.floor(stats.birthtimeMs) };
  } catch {
    return 'missing';
  }
}

function readSourceIdentityOrMissing(filePath: string): LayoutReceiptSourceIdentity {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return 'missing';
    return {
      dev: stats.dev,
      ino: stats.ino,
      birthtimeMs: Math.floor(stats.birthtimeMs),
      sizeBytes: stats.size,
      mtimeMs: Math.floor(stats.mtimeMs),
      wal: readWalSampleOrMissing(`${filePath}-wal`),
    };
  } catch {
    return 'missing';
  }
}

function readWalSampleOrMissing(walPath: string): LayoutReceiptWalSample {
  try {
    const stats = fs.statSync(walPath);
    if (!stats.isFile()) return 'missing';
    return { sizeBytes: stats.size, mtimeMs: Math.floor(stats.mtimeMs) };
  } catch {
    return 'missing';
  }
}

/**
 * True only when a valid receipt exists and every recorded identity (both
 * legacy sources and the v2 target, including 'missing' markers) matches the
 * current filesystem state. Never throws: any read/parse failure means "not
 * current" and the caller runs the full copy/reconcile pass.
 */
export function isLayoutMigrationReceiptCurrent(dataDir: string): boolean {
  return readCurrentLayoutReceiptSources(dataDir) !== undefined;
}

/**
 * Returns the verified `sources` fingerprint tuple when the layout receipt is
 * currently valid against both legacy sources and the v2 target, or `undefined`
 * otherwise. Used before an atomic compaction swap so crash recovery can refresh
 * the swapped v2 target identity without blindly trusting mutated legacy sources.
 */
export function readCurrentLayoutReceiptSources(
  dataDir: string,
): LayoutMigrationReceipt['sources'] | undefined {
  const receipt = readLayoutMigrationReceipt(dataDir);
  if (!receipt) return undefined;
  const current = captureLayoutMigrationIdentities(dataDir);
  const currentOk =
    isSameSourceIdentity(receipt.sources.legacyDraftDb, current.sources.legacyDraftDb) &&
    isSameSourceIdentity(receipt.sources.legacyCurrentDb, current.sources.legacyCurrentDb) &&
    isSameFileIdentity(receipt.target, current.target);
  return currentOk ? receipt.sources : undefined;
}

/**
 * Refreshes the v2 `target` file identity after a compaction swap *only* when the
 * current legacy sources on disk still match `expectedSources` recorded before the
 * swap. If a downgraded v1 client wrote new rows into the legacy DB or its WAL
 * between an interrupted receipt commit and the next v2 startup, this leaves the
 * receipt unrefreshed so `ensureCurrentLocalRuntimeDataMigratedToV2OrThrow` runs
 * its normal reconcile pass and imports the downgraded writes.
 */
export function refreshLayoutMigrationReceiptTargetIfSourcesUnchanged(
  dataDir: string,
  completedAtMs: number,
  expectedSources?: unknown,
): boolean {
  const baselineSources =
    expectedSources !== undefined ? expectedSources : readLayoutMigrationReceipt(dataDir)?.sources;
  if (!baselineSources || typeof baselineSources !== 'object') return false;
  const candidate = baselineSources as Partial<LayoutMigrationReceipt['sources']>;
  if (
    !isLayoutReceiptSourceIdentity(candidate.legacyDraftDb) ||
    !isLayoutReceiptSourceIdentity(candidate.legacyCurrentDb)
  ) {
    return false;
  }
  const current = captureLayoutMigrationIdentities(dataDir);
  if (
    !isSameSourceIdentity(candidate.legacyDraftDb, current.sources.legacyDraftDb) ||
    !isSameSourceIdentity(candidate.legacyCurrentDb, current.sources.legacyCurrentDb)
  ) {
    return false;
  }
  const contract = resolveV2DirectoryContract(dataDir);
  ensureManagedDirectory(contract.root);
  ensureManagedDirectory(contract.migration);
  const receiptPath = resolveLayoutMigrationReceiptPath(dataDir);
  ensureWriteTargetSafe(receiptPath);
  const receipt: LayoutMigrationReceipt = {
    schemaVersion: LAYOUT_RECEIPT_SCHEMA_VERSION,
    completedAtMs,
    sources: {
      legacyDraftDb: candidate.legacyDraftDb,
      legacyCurrentDb: candidate.legacyCurrentDb,
    },
    target: current.target,
  };
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt)}\n`, 'utf8');
  return true;
}

function readLayoutMigrationReceipt(dataDir: string): LayoutMigrationReceipt | undefined {
  try {
    const receiptPath = resolveLayoutMigrationReceiptPath(dataDir);
    const stats = fs.lstatSync(receiptPath);
    if (stats.isSymbolicLink() || !stats.isFile()) return undefined;
    const parsed = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as unknown;
    return isLayoutMigrationReceipt(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records the current three-way identities. Only called after a cleanly
 * completed migration pass; throws on write failure so the caller can decide
 * that the failure is non-fatal (the migration result itself stands).
 */
export function writeLayoutMigrationReceipt(
  dataDir: string,
  completedAtMs: number,
): LayoutMigrationReceipt {
  const contract = resolveV2DirectoryContract(dataDir);
  ensureManagedDirectory(contract.root);
  ensureManagedDirectory(contract.migration);
  const receiptPath = resolveLayoutMigrationReceiptPath(dataDir);
  ensureWriteTargetSafe(receiptPath);
  const identities = captureLayoutMigrationIdentities(dataDir);
  const receipt: LayoutMigrationReceipt = {
    schemaVersion: LAYOUT_RECEIPT_SCHEMA_VERSION,
    completedAtMs,
    sources: identities.sources,
    target: identities.target,
  };
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt)}\n`, 'utf8');
  return receipt;
}

/**
 * Receipts from retired schema versions are treated as missing: the next
 * start runs one full copy/reconcile pass and rewrites the receipt in the
 * current schema. v1 lacked size/mtime/WAL sampling on the legacy sources;
 * v2 sampled the WAL by size only, which missed same-length in-place WAL
 * rewrites. Field-level validation below is the second safety net: a receipt
 * carrying the current schemaVersion but missing a sampled field is also
 * treated as missing (never a hit, never a throw).
 */
function isLayoutMigrationReceipt(value: unknown): value is LayoutMigrationReceipt {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as Partial<LayoutMigrationReceipt>;
  if (receipt.schemaVersion !== LAYOUT_RECEIPT_SCHEMA_VERSION) return false;
  if (typeof receipt.completedAtMs !== 'number' || !Number.isSafeInteger(receipt.completedAtMs)) {
    return false;
  }
  const sources = receipt.sources;
  if (!sources || typeof sources !== 'object') return false;
  return (
    isLayoutReceiptSourceIdentity(sources.legacyDraftDb) &&
    isLayoutReceiptSourceIdentity(sources.legacyCurrentDb) &&
    isLayoutReceiptFileIdentity(receipt.target)
  );
}

function isLayoutReceiptFileIdentity(value: unknown): value is LayoutReceiptFileIdentity {
  if (value === 'missing') return true;
  if (!value || typeof value !== 'object') return false;
  const identity = value as { dev?: unknown; ino?: unknown; birthtimeMs?: unknown };
  return (
    typeof identity.dev === 'number' &&
    typeof identity.ino === 'number' &&
    typeof identity.birthtimeMs === 'number'
  );
}

function isLayoutReceiptSourceIdentity(value: unknown): value is LayoutReceiptSourceIdentity {
  if (!isLayoutReceiptFileIdentity(value)) return false;
  if (value === 'missing') return true;
  const identity = value as { sizeBytes?: unknown; mtimeMs?: unknown; wal?: unknown };
  return (
    typeof identity.sizeBytes === 'number' &&
    typeof identity.mtimeMs === 'number' &&
    isLayoutReceiptWalSample(identity.wal)
  );
}

function isLayoutReceiptWalSample(value: unknown): value is LayoutReceiptWalSample {
  if (value === 'missing') return true;
  if (!value || typeof value !== 'object') return false;
  const sample = value as { sizeBytes?: unknown; mtimeMs?: unknown };
  return typeof sample.sizeBytes === 'number' && typeof sample.mtimeMs === 'number';
}

function isSameFileIdentity(
  left: LayoutReceiptFileIdentity,
  right: LayoutReceiptFileIdentity,
): boolean {
  if (left === 'missing' || right === 'missing') return left === right;
  return left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

function isSameSourceIdentity(
  left: LayoutReceiptSourceIdentity,
  right: LayoutReceiptSourceIdentity,
): boolean {
  if (left === 'missing' || right === 'missing') return left === right;
  return (
    isSameFileIdentity(left, right) &&
    left.sizeBytes === right.sizeBytes &&
    left.mtimeMs === right.mtimeMs &&
    isSameWalSample(left.wal, right.wal)
  );
}

function isSameWalSample(left: LayoutReceiptWalSample, right: LayoutReceiptWalSample): boolean {
  if (left === 'missing' || right === 'missing') return left === right;
  return left.sizeBytes === right.sizeBytes && left.mtimeMs === right.mtimeMs;
}

function ensureManagedDirectory(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
  if (fs.lstatSync(dirPath).isSymbolicLink()) {
    throw new Error(`Unsafe layout receipt directory: ${dirPath}`);
  }
}

function ensureWriteTargetSafe(filePath: string): void {
  try {
    const stats = fs.lstatSync(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Unsafe layout receipt target: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}
