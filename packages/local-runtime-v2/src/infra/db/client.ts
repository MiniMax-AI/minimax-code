import { existsSync, mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { hasCachedLocalRuntimeDbAtPath } from '../legacy-db/db.js';
import {
  readCurrentLayoutReceiptSources,
  refreshLayoutMigrationReceiptTargetIfSourcesUnchanged,
} from '../legacy-db/layout-receipt.js';
import { registerDatabasePathForAppDb, registerDataDirForAppDb } from './app-db-data-dir.js';
import {
  applyStagedLegacyCompactionOnStartup,
  applyStagedLegacyCompactionOnStartupAsync,
  discardStagedLegacyCompaction,
  hasMatchingStagedCompactionSize,
  isCompactionInWriteBackoff,
  recordCompactionWriteInvalidation,
  recoverInterruptedCompactionSwap,
  stageLegacyDatabaseCompactionOffThread,
  type StartupCompactionTestOverrides,
} from './legacy-compaction.js';

export type AppDb = BetterSQLite3Database;

const sqlite3ModulePathByDb = new WeakMap<AppDb, string>();

interface BetterSqlite3Statement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): BetterSqlite3RunResult;
}

interface BetterSqlite3RunResult {
  readonly changes: number;
}

interface BetterSqlite3BackupProgress {
  readonly totalPages: number;
  readonly remainingPages: number;
}

interface BetterSqlite3OpenOptions {
  readonly readonly?: boolean;
  readonly fileMustExist?: boolean;
  readonly timeout?: number;
}

export interface BetterSqlite3Instance {
  exec(sql: string): void;
  prepare(sql: string): BetterSqlite3Statement;
  backup(filename: string): Promise<BetterSqlite3BackupProgress>;
  transaction<T>(fn: () => T): BetterSqlite3Transaction<T>;
  close(): void;
}

interface BetterSqlite3Transaction<T> {
  (): T;
  immediate(): T;
}

export type BetterSqlite3Constructor = new (
  filename: string,
  options?: BetterSqlite3OpenOptions,
) => BetterSqlite3Instance;

const DB_FILE = 'runtime-state.sqlite';
const DB_RELATIVE_PATH = join('v2', 'sqlite', DB_FILE);
const INCREMENTAL_AUTO_VACUUM = 2;
/** Keep each synchronous incremental_vacuum step small so the main event loop stays responsive. */
const RECLAIM_STEP_BYTES = 4 * 1024 * 1024;
/** Minimum reclaimable space before staging a full off-thread legacy compaction copy. */
const LEGACY_COMPACTION_MIN_FREE_BYTES = 16 * 1024 * 1024;

const NEW_DATABASE_PRAGMAS = 'PRAGMA auto_vacuum = INCREMENTAL;';

const CONNECTION_PRAGMAS = `
  PRAGMA busy_timeout = 5000;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -32768;
`;

const WRITABLE_CONNECTION_PRAGMAS = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA journal_size_limit = 67108864;
`;

export interface DatabaseSpaceReclaimResult {
  readonly outcome: 'reclaimed' | 'nothing_to_reclaim' | 'not_incremental' | 'partial';
  readonly freedBytes: number;
}

export interface DatabaseClientOptions {
  readonly dataDir: string;
  /** 数据库文件相对 dataDir 的路径；默认是桌面端大库 `v2/sqlite/runtime-state.sqlite`。 */
  readonly relativePath?: string;
  readonly readonly?: boolean;
  readonly sqlite3ModulePath?: string;
  /** @internal Test-only seam for startup compaction thresholds and lock/async gates. */
  readonly startupCompactionTestOverrides?: StartupCompactionTestOverrides;
}

export class DatabaseClient {
  private rawDb_: BetterSqlite3Instance | null = null;
  private drizzleDb: AppDb | null = null;
  private readonly dbPath: string;
  private stagedAtTotalChanges: number | undefined;
  private stagedAtDataVersion: number | undefined;
  private startupCompactionChecked = false;
  private compactionAbort: AbortController | null = null;
  private compactionInFlight: Promise<void> | null = null;

  constructor(private readonly options: DatabaseClientOptions) {
    this.dbPath = join(options.dataDir, options.relativePath ?? DB_RELATIVE_PATH);
  }

  get databasePath(): string {
    return this.dbPath;
  }

  /** 获取 Drizzle 实例（懒初始化 SQLite 连接） */
  get db(): AppDb {
    if (!this.drizzleDb) this.open();
    const db = this.drizzleDb;
    if (!db) throw new Error('Database client was not initialized');
    return db;
  }

  /** 获取底层 better-sqlite3 句柄（用于 raw SQL / migration） */
  get rawDb(): BetterSqlite3Instance {
    if (!this.rawDb_) this.open();
    const rawDb = this.rawDb_;
    if (!rawDb) throw new Error('Database connection was not initialized');
    return rawDb;
  }

  /** 使用 SQLite 在线备份 API 将当前连接保存到指定文件。 */
  async backup(destinationPath: string): Promise<void> {
    await this.rawDb.backup(destinationPath);
  }

  /** 使用独立只读连接检查备份；只有单行 `ok` 视为通过。 */
  hasValidIntegrity(databasePath: string): boolean {
    const Database = loadSqlite3Constructor(this.options.sqlite3ModulePath);
    const verificationDb = new Database(databasePath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      verificationDb.exec('PRAGMA cache_size = -32768');
      const rows = verificationDb.prepare('PRAGMA integrity_check').all();
      return rows.length === 1 && isIntegrityOkRow(rows[0]);
    } finally {
      verificationDb.close();
    }
  }

  /**
   * Recovers any interrupted compaction swap and, when no connection (including
   * the legacy compatibility DB cache or any external process holding a SQLite
   * lock or runtime-owner lease) is using `dbPath`, atomically swaps a verified
   * `.compact-ready` file into place. Called by `initializeRuntimeStorage` before
   * `ensureCurrentLocalRuntimeDataMigratedToV2OrThrow` opens any compatibility
   * connection so all layers share the exact same inode.
   */
  private prepareStartupCompactionInput(options?: {
    readonly nowMs?: () => number;
    readonly currentLayoutReceiptSources?: unknown;
    readonly commitLayoutReceiptForSources?: (sources: unknown) => void;
  }) {
    if (this.options.readonly || this.rawDb_ || this.startupCompactionChecked) {
      return undefined;
    }
    this.startupCompactionChecked = true;
    mkdirSync(dirname(this.dbPath), { recursive: true });
    recoverInterruptedCompactionSwap(this.dbPath);
    if (hasCachedLocalRuntimeDbAtPath(this.dbPath)) {
      return undefined;
    }
    const nowMs = options?.nowMs ?? Date.now;
    const currentLayoutReceiptSources =
      options?.currentLayoutReceiptSources !== undefined
        ? options.currentLayoutReceiptSources
        : readCurrentLayoutReceiptSources(this.options.dataDir);
    const commitLayoutReceiptForSources =
      options?.commitLayoutReceiptForSources ??
      ((sources: unknown) => {
        refreshLayoutMigrationReceiptTargetIfSourcesUnchanged(
          this.options.dataDir,
          nowMs(),
          sources,
        );
      });
    return {
      dbPath: this.dbPath,
      dataDir: this.options.dataDir,
      openExclusiveFence: () => this.tryAcquireExclusiveDatabaseFence(),
      currentLayoutReceiptSources,
      commitLayoutReceiptForSources,
      ...(this.options.startupCompactionTestOverrides
        ? { testOverrides: this.options.startupCompactionTestOverrides }
        : {}),
    };
  }

  applyPendingStartupCompaction(options?: {
    readonly nowMs?: () => number;
    readonly currentLayoutReceiptSources?: unknown;
    readonly commitLayoutReceiptForSources?: (sources: unknown) => void;
  }): boolean {
    const input = this.prepareStartupCompactionInput(options);
    return input ? applyStagedLegacyCompactionOnStartup(input) : false;
  }

  async applyPendingStartupCompactionAsync(options?: {
    readonly nowMs?: () => number;
    readonly currentLayoutReceiptSources?: unknown;
    readonly commitLayoutReceiptForSources?: (sources: unknown) => void;
  }): Promise<boolean> {
    const input = this.prepareStartupCompactionInput(options);
    return input ? applyStagedLegacyCompactionOnStartupAsync(input) : false;
  }

  private tryAcquireExclusiveDatabaseFence(): (() => void) | null {
    if (!existsSync(this.dbPath)) return null;
    const Database = loadSqlite3Constructor(this.options.sqlite3ModulePath);
    let fenceDb: BetterSqlite3Instance | undefined;
    try {
      fenceDb = new Database(this.dbPath, { fileMustExist: true });
      fenceDb.exec(
        'PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;',
      );
      const activeFence = fenceDb;
      fenceDb = undefined;
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        activeFence.close();
      };
    } catch {
      return null;
    } finally {
      if (fenceDb) {
        try {
          fenceDb.close();
        } catch {
          // Ignore close error on failed exclusive lock probe.
        }
      }
    }
  }

  /**
   * Returns free pages to the file system in 4 MiB steps until none are left or `shouldStop`
   * turns true. For legacy `auto_vacuum = 0` files with at least 16 MiB of free pages, stages a
   * SHA-256-fingerprinted compacted copy off the main thread for atomic swap on the next open.
   */
  async reclaimFreePages(limits: {
    readonly shouldStop: () => boolean;
    readonly isAborted?: () => boolean;
    readonly registerBackgroundWork?: (work: Promise<unknown>) => void;
    readonly yieldToOtherWriters: () => Promise<void>;
    readonly stepBytes?: number;
    readonly maxCompactionSourceBytes?: number;
    readonly nowMs?: () => number;
  }): Promise<DatabaseSpaceReclaimResult> {
    if (this.options.readonly) return { outcome: 'not_incremental', freedBytes: 0 };
    const db = this.rawDb;
    if (readPragmaNumber(db, 'auto_vacuum') !== INCREMENTAL_AUTO_VACUUM) {
      return this.stageLegacyCompaction(db, limits);
    }
    const pageSize = readPragmaNumber(db, 'page_size');
    const stepPages = Math.max(1, Math.floor((limits.stepBytes ?? RECLAIM_STEP_BYTES) / pageSize));
    let freedPages = 0;
    for (let free = freePages(db); free > 0; free = freePages(db)) {
      if (limits.shouldStop()) return { outcome: 'partial', freedBytes: freedPages * pageSize };
      db.exec(`PRAGMA incremental_vacuum(${Math.min(stepPages, free)})`);
      const left = freePages(db);
      if (left >= free) return { outcome: 'partial', freedBytes: freedPages * pageSize };
      freedPages += free - left;
      if (left > 0) await limits.yieldToOtherWriters();
    }
    return {
      outcome: freedPages > 0 ? 'reclaimed' : 'nothing_to_reclaim',
      freedBytes: freedPages * pageSize,
    };
  }

  private hasFreshStagedCompaction(db: BetterSqlite3Instance): boolean {
    if (this.stagedAtTotalChanges === undefined) return false;
    return (
      this.stagedAtTotalChanges === readTotalChanges(db) &&
      this.stagedAtDataVersion === readPragmaNumber(db, 'data_version') &&
      hasMatchingStagedCompactionSize(this.dbPath)
    );
  }

  private launchDetachedCompactionTask(
    db: BetterSqlite3Instance,
    changesBefore: number,
    dataVersionBefore: number,
    limits: {
      readonly shouldStop: () => boolean;
      readonly isAborted?: () => boolean;
      readonly maxCompactionSourceBytes?: number;
      readonly nowMs?: () => number;
    },
  ): Promise<void> {
    const clientCloseAbort = new AbortController();
    this.compactionAbort = clientCloseAbort;
    const nowMs = limits.nowMs ?? Date.now;
    const hasConcurrentDbWrite = () =>
      this.rawDb_ === db &&
      (readTotalChanges(db) !== changesBefore ||
        readPragmaNumber(db, 'data_version') !== dataVersionBefore);
    const stopOffThread = () =>
      clientCloseAbort.signal.aborted ||
      hasConcurrentDbWrite() ||
      (limits.isAborted ? limits.isAborted() : limits.shouldStop());

    let runDetachable: Promise<void> | undefined;
    const task = (async () => {
      try {
        const staged = await stageLegacyDatabaseCompactionOffThread({
          dbPath: this.dbPath,
          sqlite3ModulePath: resolveSqlite3ModuleFile(this.options.sqlite3ModulePath),
          shouldStop: stopOffThread,
          ...(limits.maxCompactionSourceBytes !== undefined
            ? { maxSourceBytes: limits.maxCompactionSourceBytes }
            : {}),
        });
        if (!staged) {
          if (hasConcurrentDbWrite()) {
            recordCompactionWriteInvalidation(this.dbPath, nowMs());
          }
          return;
        }
        const stayedUntouched = !clientCloseAbort.signal.aborted && !hasConcurrentDbWrite();
        if (!stayedUntouched) {
          discardStagedLegacyCompaction(this.dbPath);
          if (hasConcurrentDbWrite()) {
            recordCompactionWriteInvalidation(this.dbPath, nowMs());
          }
          return;
        }
        this.stagedAtTotalChanges = changesBefore;
        this.stagedAtDataVersion = dataVersionBefore;
      } finally {
        if (this.compactionAbort === clientCloseAbort) this.compactionAbort = null;
        if (this.compactionInFlight === runDetachable) this.compactionInFlight = null;
      }
    })();
    runDetachable = task;
    return task;
  }

  private async stageLegacyCompaction(
    db: BetterSqlite3Instance,
    limits: {
      readonly shouldStop: () => boolean;
      readonly isAborted?: () => boolean;
      readonly registerBackgroundWork?: (work: Promise<unknown>) => void;
      readonly stepBytes?: number;
      readonly maxCompactionSourceBytes?: number;
      readonly nowMs?: () => number;
    },
  ): Promise<DatabaseSpaceReclaimResult> {
    const minFreeBytes = limits.stepBytes ?? LEGACY_COMPACTION_MIN_FREE_BYTES;
    const freeBytes = freePages(db) * readPragmaNumber(db, 'page_size');
    const nowMs = limits.nowMs ?? Date.now;
    if (
      freeBytes < minFreeBytes ||
      limits.shouldStop() ||
      isCompactionInWriteBackoff(this.dbPath, nowMs())
    ) {
      return { outcome: 'not_incremental', freedBytes: 0 };
    }
    if (this.compactionInFlight) {
      limits.registerBackgroundWork?.(this.compactionInFlight);
      return { outcome: 'not_incremental', freedBytes: 0 };
    }
    if (this.hasFreshStagedCompaction(db)) {
      return { outcome: 'not_incremental', freedBytes: 0 };
    }
    discardStagedLegacyCompaction(this.dbPath);
    this.stagedAtTotalChanges = undefined;
    this.stagedAtDataVersion = undefined;
    if (!drainWalForCompaction(db)) {
      return { outcome: 'not_incremental', freedBytes: 0 };
    }
    const task = this.launchDetachedCompactionTask(
      db,
      readTotalChanges(db),
      readPragmaNumber(db, 'data_version'),
      limits,
    );
    this.compactionInFlight = task;
    if (limits.registerBackgroundWork) {
      // Detach off-thread read-only VACUUM INTO from the serial `storage` retention lane once the
      // 15s step budget elapses so user-triggered "Clean up now" passes never block behind a 3 GiB
      // background VACUUM, while `runner.drain()` still awaits completion on shutdown.
      limits.registerBackgroundWork(task);
      await waitUntilSettledOrStopped(task, limits.shouldStop);
    } else {
      await task;
    }
    return { outcome: 'not_incremental', freedBytes: 0 };
  }

  close(): void {
    this.compactionAbort?.abort();
    this.compactionAbort = null;
    this.compactionInFlight = null;
    if (this.rawDb_) {
      if (
        this.stagedAtTotalChanges !== undefined &&
        (readTotalChanges(this.rawDb_) !== this.stagedAtTotalChanges ||
          readPragmaNumber(this.rawDb_, 'data_version') !== this.stagedAtDataVersion)
      ) {
        discardStagedLegacyCompaction(this.dbPath);
        recordCompactionWriteInvalidation(this.dbPath);
      }
      this.stagedAtTotalChanges = undefined;
      this.stagedAtDataVersion = undefined;
      this.rawDb_.close();
      this.rawDb_ = null;
      this.drizzleDb = null;
    }
    this.startupCompactionChecked = false;
  }

  private open(): BetterSqlite3Instance {
    if (!this.options.readonly) {
      this.applyPendingStartupCompaction();
    }
    const isNewDatabaseFile = !this.options.readonly && isMissingOrEmptyFile(this.dbPath);
    const Database = loadSqlite3Constructor(this.options.sqlite3ModulePath);
    const sqlite = new Database(
      this.dbPath,
      this.options.readonly ? { readonly: true, fileMustExist: true } : undefined,
    );
    try {
      sqlite.exec(CONNECTION_PRAGMAS);
      if (!this.options.readonly) {
        if (isNewDatabaseFile) sqlite.exec(NEW_DATABASE_PRAGMAS);
        sqlite.exec(WRITABLE_CONNECTION_PRAGMAS);
      }
      const drizzleDb = drizzle({ client: sqlite as never });
      registerDatabasePathForAppDb(drizzleDb, this.dbPath);
      if (this.options.relativePath === undefined) {
        registerDataDirForAppDb(drizzleDb, this.options.dataDir);
      }
      if (this.options.sqlite3ModulePath?.trim()) {
        sqlite3ModulePathByDb.set(drizzleDb, this.options.sqlite3ModulePath.trim());
      }
      this.rawDb_ = sqlite;
      this.drizzleDb = drizzleDb;
      return sqlite;
    } catch (error) {
      try {
        sqlite.close();
      } catch {
        // Preserve the connection initialization error.
      }
      throw error;
    }
  }
}

function isExistingRegularFile(candidatePath: string): boolean {
  try {
    return existsSync(candidatePath) && statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves the exact `better-sqlite3` JS entry file honoring explicit override
 * directories/files, per-`AppDb` client overrides, and Electron's
 * `MAVIS_SQLITE3_MODULE_PATH` environment variable.
 */
export function resolveSqlite3ModuleFile(
  overrideModulePath?: string,
  db?: AppDb,
): string | undefined {
  try {
    const dbBound = db ? sqlite3ModulePathByDb.get(db) : undefined;
    const overridePath =
      overrideModulePath?.trim() ||
      dbBound?.trim() ||
      process.env.MAVIS_SQLITE3_MODULE_PATH?.trim();
    if (!overridePath) {
      return createRequire(import.meta.url).resolve('better-sqlite3');
    }
    if (isExistingRegularFile(overridePath)) return overridePath;
    return createRequire(join(overridePath, 'package.json')).resolve('better-sqlite3');
  } catch {
    return undefined;
  }
}

/** Resolve the native SQLite constructor for target and read-only source connections. */
export function loadSqlite3Constructor(overrideModulePath?: string): BetterSqlite3Constructor {
  const resolvedFile = resolveSqlite3ModuleFile(overrideModulePath);
  const req = createRequire(import.meta.url);
  const loaded: unknown = resolvedFile ? req(resolvedFile) : req('better-sqlite3');
  return resolveSqliteConstructor(loaded);
}

function resolveSqliteConstructor(loaded: unknown): BetterSqlite3Constructor {
  if (typeof loaded === 'function') return loaded as BetterSqlite3Constructor;
  if (isObject(loaded) && typeof loaded.default === 'function') {
    return loaded.default as BetterSqlite3Constructor;
  }
  throw new TypeError('better-sqlite3 module does not export a database constructor');
}

function isMissingOrEmptyFile(path: string): boolean {
  try {
    return statSync(path).size === 0;
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return true;
    throw error;
  }
}

function freePages(db: BetterSqlite3Instance): number {
  return readPragmaNumber(db, 'freelist_count');
}

function readTotalChanges(db: BetterSqlite3Instance): number {
  try {
    const row = db.prepare('SELECT total_changes() AS totalChanges').get();
    if (isObject(row) && typeof row.totalChanges === 'number') return row.totalChanges;
  } catch {
    // Fall back to 0.
  }
  return 0;
}

async function waitUntilSettledOrStopped(
  work: Promise<void>,
  shouldStop: () => boolean,
): Promise<void> {
  if (shouldStop()) return;
  let clearPoll: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      if (!shouldStop()) return;
      clearInterval(poll);
      resolve();
    }, 40);
    poll.unref?.();
    clearPoll = () => clearInterval(poll);
  });
  try {
    await Promise.race([work, stopped]);
  } finally {
    clearPoll();
  }
}

interface WalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

/**
 * Drains the WAL without blocking the event loop on active readers: PASSIVE first, then
 * zero-wait TRUNCATE once all frames are already checkpointed. Returns false if readers still
 * pin the WAL (including readers holding the latest WAL snapshot after PASSIVE finishes).
 */
function drainWalForCompaction(db: BetterSqlite3Instance): boolean {
  const passive = runWalCheckpoint(db, 'PASSIVE');
  if (!passive || passive.busy > 0 || passive.checkpointed < passive.log) return false;
  if (passive.log === 0) return true;
  const previousBusyTimeout = readBusyTimeoutMs(db);
  try {
    db.exec('PRAGMA busy_timeout = 0;');
    const truncated = runWalCheckpoint(db, 'TRUNCATE');
    return truncated !== null && truncated.busy === 0 && truncated.checkpointed >= truncated.log;
  } catch {
    return false;
  } finally {
    try {
      db.exec(`PRAGMA busy_timeout = ${previousBusyTimeout};`);
    } catch {
      // Best-effort restore when the connection is already closing.
    }
  }
}

function readBusyTimeoutMs(db: BetterSqlite3Instance): number {
  try {
    const row = db.prepare('PRAGMA busy_timeout').get();
    if (isObject(row)) {
      const value = row.timeout ?? row.busy_timeout;
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return Math.trunc(value);
      }
    }
  } catch {
    // Fall back to the connection default configured in CONNECTION_PRAGMAS.
  }
  return DEFAULT_BUSY_TIMEOUT_MS;
}

function runWalCheckpoint(
  db: BetterSqlite3Instance,
  mode: 'PASSIVE' | 'TRUNCATE',
): WalCheckpointResult | null {
  try {
    const row = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get();
    if (
      !isObject(row) ||
      typeof row.busy !== 'number' ||
      typeof row.log !== 'number' ||
      typeof row.checkpointed !== 'number'
    ) {
      return null;
    }
    return { busy: row.busy, log: row.log, checkpointed: row.checkpointed };
  } catch {
    return null;
  }
}

function readPragmaNumber(
  db: BetterSqlite3Instance,
  pragma: 'auto_vacuum' | 'data_version' | 'freelist_count' | 'page_size',
): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  if (!isObject(row)) return 0;
  const value = row[pragma];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isIntegrityOkRow(row: unknown): boolean {
  return isObject(row) && row.integrity_check === 'ok';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error;
}
