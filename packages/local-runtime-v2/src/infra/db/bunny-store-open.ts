import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BUNNY_DATABASE_RELATIVE_PATH } from '@mavis/shared/local-runtime-paths';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { DatabaseClient, loadSqlite3Constructor, type AppDb } from './client.js';
import { runMigrations } from './migrate.js';
import { logger } from '../logging/logger.js';
import { incrementMetric, type MetricsClient } from '../logging/metrics.js';
import {
  BUNNY_INITIALIZED_AT_KEY,
  BUNNY_STORE_CREATED_AT_KEY,
  BUNNY_STORE_MIN_COMPATIBLE_VERSION_KEY,
  BUNNY_STORE_SCHEMA_VERSION_KEY,
  readBunnySetting,
  writeBunnySetting,
  type BunnyDb,
  type BunnyStore,
  type BunnyStoreUnavailableKind,
} from './bunny-store.js';
import {
  BUNNY_STORE_MIGRATION_HISTORY_TABLE,
  BUNNY_STORE_MIGRATIONS,
  BUNNY_STORE_MIN_COMPATIBLE_VERSION,
  BUNNY_STORE_SCHEMA_VERSION,
} from './bunny-store-migrations.js';
import {
  BUNNY_ASSIGNMENT_TASK_TABLE_NAME,
  BUNNY_SETTINGS_TABLE_NAME,
  BUNNY_STORE_TABLE_METADATA,
} from './schema/bunny-store.js';

export interface OpenBunnyStoreOptions {
  readonly dataDir: string;
  readonly sqlite3ModulePath?: string;
  readonly nowMs?: () => number;
}

/** Runtime 持有的 Bunny 库连接；关闭顺序由 runtime 负责（先 Bunny 库，后大库）。 */
export interface BunnyStoreClient extends BunnyStore {
  /** 本次启动是否把损坏或结构不符的旧文件改名后重建了空库。 */
  readonly rebuiltFrom?: string;
  /** 重建的低基数原因，只用于启动指标；与 `rebuiltFrom` 同时出现。 */
  readonly rebuildReason?: BunnyStoreRebuildReason;
  close(): void;
}

/** 第一次用到时才打开的 Bunny 库；runtime 启动时拿到的是它。 */
export interface LazyBunnyStoreClient extends BunnyStoreClient {
  /** 库打开后（含打不开、换成内存空库）调用一次 `listener`；已经打开就立即调用。 */
  whenOpened(listener: (store: BunnyStoreClient) => void): void;
}

type BunnyStoreIncompatibleReason = 'newer_schema' | 'ssh_unsupported';

class BunnyStoreIncompatibleVersionError extends Error {
  readonly reason: BunnyStoreIncompatibleReason;
  readonly supportedVersion: number;
  readonly storeSchemaVersion?: number;
  readonly storeMinCompatibleVersion?: number;

  constructor(options: {
    readonly reason: BunnyStoreIncompatibleReason;
    readonly supportedVersion: number;
    readonly storeSchemaVersion?: number;
    readonly storeMinCompatibleVersion?: number;
    readonly message: string;
  }) {
    super(options.message);
    this.name = 'BunnyStoreIncompatibleVersionError';
    this.reason = options.reason;
    this.supportedVersion = options.supportedVersion;
    this.storeSchemaVersion = options.storeSchemaVersion;
    this.storeMinCompatibleVersion = options.storeMinCompatibleVersion;
  }
}

class BunnyStoreSchemaMismatchError extends Error {
  readonly mismatch: string;

  constructor(mismatch: string) {
    super(`BunnyStoreSchemaMismatchError: Bunny store schema mismatch (${mismatch})`);
    this.name = 'BunnyStoreSchemaMismatchError';
    this.mismatch = mismatch;
  }
}

type BunnyStoreRebuildReason = 'integrity_check_failed' | 'schema_mismatch';

/** `bunny_store_open_total` 的标签；值域固定，不含路径或错误原文。 */
interface BunnyStoreOpenMetricLabels {
  readonly outcome: 'ok' | 'rebuilt' | 'unavailable';
  readonly reason: 'none' | BunnyStoreRebuildReason | 'open_error';
}

function bunnyStoreOpenMetricLabels(
  store: Pick<BunnyStoreClient, 'unavailable' | 'rebuiltFrom' | 'rebuildReason'>,
): BunnyStoreOpenMetricLabels {
  if (store.unavailable !== undefined) return { outcome: 'unavailable', reason: 'open_error' };
  if (store.rebuiltFrom !== undefined) {
    return { outcome: 'rebuilt', reason: store.rebuildReason ?? 'integrity_check_failed' };
  }
  return { outcome: 'ok', reason: 'none' };
}

/** 每次 runtime 启动报一次 Bunny 库打开结果；指标失败不影响启动。 */
export function recordBunnyStoreOpenMetric(
  metrics: Pick<MetricsClient, 'counter'> | undefined,
  store: Pick<BunnyStoreClient, 'unavailable' | 'rebuiltFrom' | 'rebuildReason'>,
): void {
  // Metrics are observational only: incrementMetric never throws.
  incrementMetric(metrics, 'bunny_store_open_total', 1, bunnyStoreOpenMetricLabels(store));
}

/**
 * `<dataDir>/bunny/data/bunny.sqlite`，第一次用到时才打开：读 `db` 的任一成员、备份或 `open()`。
 * 打开走 openBunnyStoreOrUnavailable，打不开时换成 `unavailable` 的内存空库。没打开之前库文件
 * 不会被创建，`unavailable` 等状态都是 undefined；关闭之后不再打开。
 */
export function openBunnyStoreLazily(options: OpenBunnyStoreOptions): LazyBunnyStoreClient {
  const path = join(options.dataDir, BUNNY_DATABASE_RELATIVE_PATH);
  const listeners: ((store: BunnyStoreClient) => void)[] = [];
  let store: BunnyStoreClient | undefined;
  let closed = false;
  let hasData = false;
  const open = (): BunnyStoreClient => {
    // Closed wins over open: the store's connection would otherwise reconnect on the next query.
    if (closed) throw new Error('Bunny store is closed');
    if (store) return store;
    const opened = openBunnyStoreOrUnavailable(options);
    store = opened;
    for (const listener of listeners.splice(0)) notify(listener, opened);
    return opened;
  };
  return {
    db: lazyConnection(() => open().db),
    get path() {
      return store?.path ?? path;
    },
    get unavailable() {
      return store?.unavailable;
    },
    get unavailableKind() {
      return store?.unavailableKind;
    },
    get rebuiltFrom() {
      return store?.rebuiltFrom;
    },
    get rebuildReason() {
      return store?.rebuildReason;
    },
    backup: (destinationPath) => open().backup(destinationPath),
    hasData: () => {
      // Nothing deletes the file while the runtime runs, so once seen it stays seen.
      if (!hasData) hasData = store !== undefined || existsSync(path);
      return hasData;
    },
    open: () => {
      open();
    },
    whenOpened: (listener) => {
      if (store) notify(listener, store);
      else listeners.push(listener);
    },
    close: () => {
      closed = true;
      store?.close();
    },
  };
}

function notify(listener: (store: BunnyStoreClient) => void, store: BunnyStoreClient): void {
  try {
    listener(store);
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'Bunny store open listener failed',
    );
  }
}

/**
 * 代替连接的代理：第一次读它的成员时打开库，之后把成员转给真连接（方法绑定到真连接）。
 * 原型也取真连接的，Drizzle 按类判断连接种类时看到的是真连接。每次读成员都先经 `connect`，
 * 库关闭后它抛错，缓存的绑定方法不会再被交出去。
 */
function lazyConnection(connect: () => BunnyDb): BunnyDb {
  const bound = new Map<PropertyKey, unknown>();
  return new Proxy({} as BunnyDb, {
    get(_target, property) {
      const db = connect();
      if (bound.has(property)) return bound.get(property);
      const value: unknown = Reflect.get(db, property, db);
      if (typeof value !== 'function') return value;
      const method = (value as (...args: unknown[]) => unknown).bind(db);
      bound.set(property, method);
      return method;
    },
    has: (_target, property) => Reflect.has(connect(), property),
    getPrototypeOf: () => Reflect.getPrototypeOf(connect()),
  });
}

function classifyUnavailableKind(error: unknown): BunnyStoreUnavailableKind {
  if (error instanceof BunnyStoreIncompatibleVersionError) return 'schema_incompatible';
  if (error instanceof BunnyStoreSchemaMismatchError) return 'schema_mismatch';
  return 'open_error';
}

/**
 * 打开 Bunny 库；打不开时（目录不可写、文件被占用、迁移失败等，损坏和结构不符
 * 已在 openBunnyStore 里改名重建）记 error，返回一个标了 `unavailable` 的内存空库。
 * Bunny 库的失败只关掉 Bunny，不挡住 runtime 启动；瞬时错误不改名、不重建，下次
 * 启动原样重试。
 *
 * @internal 运行时经 openBunnyStoreLazily 打开；导出只给测试用。
 */
export function openBunnyStoreOrUnavailable(options: OpenBunnyStoreOptions): BunnyStoreClient {
  try {
    return openBunnyStore(options);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const unavailableKind = classifyUnavailableKind(error);
    logger.error(
      { dataDir: options.dataDir, reason, unavailableKind },
      'Bunny store could not be opened; Bunny is off for this run and the rest of the runtime starts',
    );
    return openUnavailableBunnyStore(options, reason, unavailableKind);
  }
}

function openUnavailableBunnyStore(
  options: OpenBunnyStoreOptions,
  reason: string,
  unavailableKind: BunnyStoreUnavailableKind,
): BunnyStoreClient {
  const Database = loadSqlite3Constructor(options.sqlite3ModulePath);
  const sqlite = new Database(':memory:');
  try {
    // Same connection rules as a file-backed Bunny store.
    sqlite.exec('PRAGMA foreign_keys = ON;');
    runMigrations(sqlite, BUNNY_STORE_MIGRATIONS, {
      historyTable: BUNNY_STORE_MIGRATION_HISTORY_TABLE,
      onMigrationApplied: (_database, migration) =>
        syncSchemaVersionSettings(sqlite, migration.version, migration.minCompatibleVersion ?? 0),
    });
    syncSchemaVersionSettings(sqlite);
    const appDb: AppDb = drizzle({ client: sqlite as never });
    const db = appDb as BunnyDb;
    seedSettings(db, (options.nowMs ?? Date.now)());
    return {
      db,
      path: ':memory:',
      unavailable: reason,
      unavailableKind,
      backup: () => Promise.reject(new Error(`Bunny store is unavailable: ${reason}`)),
      hasData: () => true,
      open: () => undefined,
      close: () => sqlite.close(),
    };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/**
 * 打开 `<dataDir>/bunny/data/bunny.sqlite` 并跑完 Bunny 库迁移。
 *
 * 仅在确认物理损坏或非 SQLite 文件时改名为 `bunny.sqlite.corrupt-<ms>` 并新建空库；
 * 迁移完成后仍缺表/缺列（`schema_mismatch`）或遇到权限、锁忙等非损坏错误时，严禁改名或覆写原库，
 * 直接抛出错误并由 `openBunnyStoreOrUnavailable` 无损降级为内存空库。
 *
 * @internal 运行时经 openBunnyStoreLazily 打开；导出只给需要真实 Bunny 库的测试用。
 */
export function openBunnyStore(options: OpenBunnyStoreOptions): BunnyStoreClient {
  const nowMs = options.nowMs ?? Date.now;
  const clientOptions = {
    dataDir: options.dataDir,
    relativePath: BUNNY_DATABASE_RELATIVE_PATH,
    ...(options.sqlite3ModulePath ? { sqlite3ModulePath: options.sqlite3ModulePath } : {}),
  };
  const path = join(options.dataDir, BUNNY_DATABASE_RELATIVE_PATH);
  let rebuild: { from: string; reason: BunnyStoreRebuildReason } | undefined;

  if (existsSync(path)) {
    const inspected = inspectExistingStore(options.sqlite3ModulePath, path);
    if (inspected.status === 'corrupt') {
      rebuild = quarantine(path, nowMs(), 'integrity_check_failed');
    } else if (inspected.status === 'schema_mismatch') {
      throw new BunnyStoreSchemaMismatchError(inspected.mismatch);
    }
  }

  const client = new DatabaseClient(clientOptions);
  try {
    migrate(client.rawDb);
    const mismatch = schemaMismatchRaw(client.rawDb);
    if (mismatch) {
      throw new BunnyStoreSchemaMismatchError(mismatch);
    }
    seedSettings(client.db as BunnyDb, nowMs());
  } catch (error) {
    try {
      client.close();
    } catch {
      // Keep the initialization error.
    }
    throw error;
  }

  const opened = client;
  return {
    get db() {
      return opened.db as BunnyDb;
    },
    path,
    ...(rebuild ? { rebuiltFrom: rebuild.from, rebuildReason: rebuild.reason } : {}),
    backup: (destinationPath) => opened.backup(destinationPath),
    hasData: () => true,
    open: () => undefined,
    close: () => opened.close(),
  };
}

function tableExistsRaw(db: SqliteProbeDb, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function readPositiveIntBunnySettingRaw(db: SqliteProbeDb, key: string): number | undefined {
  if (!tableExistsRaw(db, BUNNY_SETTINGS_TABLE_NAME)) return undefined;
  const row = db
    .prepare(`SELECT value_json AS valueJson FROM ${BUNNY_SETTINGS_TABLE_NAME} WHERE key = ?`)
    .get(key) as { valueJson?: unknown } | undefined;
  if (!row || typeof row.valueJson !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(row.valueJson);
    if (typeof parsed === 'number' && Number.isInteger(parsed) && parsed > 0) return parsed;
    return undefined;
  } catch {
    return undefined;
  }
}

function writeBunnySettingRaw(db: SqliteProbeDb, key: string, value: number): void {
  db.prepare(
    `INSERT INTO ${BUNNY_SETTINGS_TABLE_NAME} (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(key, JSON.stringify(value));
}

function readMaxMigrationVersionRaw(db: SqliteProbeDb): number | undefined {
  const history = BUNNY_STORE_MIGRATION_HISTORY_TABLE;
  if (!tableExistsRaw(db, history)) return undefined;
  const row = db.prepare(`SELECT MAX(version) AS maxVersion FROM ${history}`).get() as
    | { maxVersion?: unknown }
    | undefined;
  if (
    typeof row?.maxVersion === 'number' &&
    Number.isInteger(row.maxVersion) &&
    row.maxVersion > 0
  ) {
    return row.maxVersion;
  }
  return undefined;
}

/**
 * 写入或单调抬高 Bunny 独立库的双水位版本元数据（`schema_version` 与 `min_compatible_version`）。
 * 旧版兼容代码打开更高版本的纯增量库时不会降级或覆写已有水位。
 */
function syncSchemaVersionSettings(
  db: SqliteProbeDb,
  schemaVersion = BUNNY_STORE_SCHEMA_VERSION,
  minCompatibleVersion = BUNNY_STORE_MIN_COMPATIBLE_VERSION,
): void {
  if (!tableExistsRaw(db, BUNNY_SETTINGS_TABLE_NAME)) return;
  const existingSchema = readPositiveIntBunnySettingRaw(db, BUNNY_STORE_SCHEMA_VERSION_KEY);
  const existingMinCompat = readPositiveIntBunnySettingRaw(
    db,
    BUNNY_STORE_MIN_COMPATIBLE_VERSION_KEY,
  );
  const nextSchema = Math.max(existingSchema ?? 0, schemaVersion);
  const nextMinCompat = Math.max(existingMinCompat ?? 0, minCompatibleVersion);
  if (existingSchema !== nextSchema) {
    writeBunnySettingRaw(db, BUNNY_STORE_SCHEMA_VERSION_KEY, nextSchema);
  }
  if (existingMinCompat !== nextMinCompat) {
    writeBunnySettingRaw(db, BUNNY_STORE_MIN_COMPATIBLE_VERSION_KEY, nextMinCompat);
  }
}

function readEffectiveStoreWatermarks(db: SqliteProbeDb): {
  readonly storeSchemaVersion?: number;
  readonly storeMinCompatibleVersion?: number;
} {
  const storedSchemaVersion = readPositiveIntBunnySettingRaw(db, BUNNY_STORE_SCHEMA_VERSION_KEY);
  const storedMinCompatibleVersion = readPositiveIntBunnySettingRaw(
    db,
    BUNNY_STORE_MIN_COMPATIBLE_VERSION_KEY,
  );
  const maxHistoryVersion = readMaxMigrationVersionRaw(db);
  const storeSchemaVersion =
    storedSchemaVersion === undefined
      ? maxHistoryVersion
      : Math.max(storedSchemaVersion, maxHistoryVersion ?? 0);
  // 若已提交的迁移历史高于设置表记录的 schema_version，说明上次升级中断或由未同步水位的构建写入，按最大历史版本保守拒开。
  const historyAheadOfWatermark =
    maxHistoryVersion !== undefined &&
    (storedSchemaVersion === undefined || maxHistoryVersion > storedSchemaVersion);
  const storeMinCompatibleVersion = historyAheadOfWatermark
    ? Math.max(storedMinCompatibleVersion ?? 0, maxHistoryVersion)
    : (storedMinCompatibleVersion ?? storeSchemaVersion);
  return {
    ...(storeSchemaVersion !== undefined ? { storeSchemaVersion } : {}),
    ...(storeMinCompatibleVersion !== undefined ? { storeMinCompatibleVersion } : {}),
  };
}

function hasSshBunnyTablesRaw(db: SqliteProbeDb): boolean {
  return Boolean(
    db
      .prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?')
      .get(BUNNY_ASSIGNMENT_TASK_TABLE_NAME, 'executor_runtime_id') ||
    db
      .prepare(
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN (
            'assignment_peer_cursors', 'assignment_peer_seen', 'assignment_peer_meta',
            'assignment_executor_tasks', 'assignment_executor_outbox'
          ) LIMIT 1`,
      )
      .get(),
  );
}

/**
 * 双水位兼容校验：
 * - 优先读取 Bunny 设置表中的 `min_compatible_version`，仅当该水位大于当前代码支持的
 *   最高版本 `supported` 时拒开；纯增量高版本库（`schema_version > supported` 但
 *   `min_compatible_version <= supported`）安全放行。
 * - 若库中缺少 `min_compatible_version` 或迁移历史超前于 `schema_version`（存量老库、
 *   中断升级或无双水位元数据的未来库），回退使用 `storeSchemaVersion` / `MAX(bunny_schema_migrations.version)`
 *   作为有效最低兼容版本（默认 fail-closed）。
 * - 回移到不支持 SSH 的构建时传 `supportsSsh=false`；历史 SSH v19/22/23 与本机库版本重叠，
 *   在迁移和启动清扫前拒开，避免把没有本机会话的远端任务误删。
 * @internal
 */
export function assertBunnyStoreCompatibility(
  db: SqliteProbeDb,
  supported: number,
  supportsSsh: boolean,
): void {
  const watermarks = readEffectiveStoreWatermarks(db);
  const { storeSchemaVersion, storeMinCompatibleVersion } = watermarks;

  if (storeMinCompatibleVersion !== undefined && storeMinCompatibleVersion > supported) {
    const reportedSchema = storeSchemaVersion ?? storeMinCompatibleVersion;
    throw new BunnyStoreIncompatibleVersionError({
      reason: 'newer_schema',
      supportedVersion: supported,
      ...watermarks,
      message: `newer Bunny store (schema v${reportedSchema}, min compatible v${storeMinCompatibleVersion}), supported through v${supported}`,
    });
  }
  if (!supportsSsh && hasSshBunnyTablesRaw(db)) {
    throw new BunnyStoreIncompatibleVersionError({
      reason: 'ssh_unsupported',
      supportedVersion: supported,
      ...watermarks,
      message: 'SSH Bunny store is not supported by this build',
    });
  }
}

function syncSchemaVersionSettingsAtomic(db: SqliteProbeDb, supportsSsh: boolean): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    assertBunnyStoreCompatibility(db, BUNNY_STORE_SCHEMA_VERSION, supportsSsh);
    syncSchemaVersionSettings(db);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Keep original error if SQLite already aborted the transaction.
    }
    throw error;
  }
}

function migrate(db: SqliteProbeDb): void {
  const supportsSsh = BUNNY_STORE_TABLE_METADATA.some(
    (table) =>
      table.name === BUNNY_ASSIGNMENT_TASK_TABLE_NAME &&
      table.columns.some((column) => column === 'executor_runtime_id'),
  );
  assertBunnyStoreCompatibility(db, BUNNY_STORE_SCHEMA_VERSION, supportsSsh);
  runMigrations(db, BUNNY_STORE_MIGRATIONS, {
    historyTable: BUNNY_STORE_MIGRATION_HISTORY_TABLE,
    onMigrationApplied: (_database, migration) =>
      syncSchemaVersionSettings(db, migration.version, migration.minCompatibleVersion ?? 0),
  });
  syncSchemaVersionSettingsAtomic(db, supportsSsh);
}

function isPhysicalCorruptionError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  if (code.startsWith('SQLITE_CORRUPT') || code.startsWith('SQLITE_NOTADB')) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /file is not a database|database disk image is malformed/iu.test(message);
}

type ExistingStoreInspection =
  | { readonly status: 'ok' }
  | { readonly status: 'corrupt' }
  | { readonly status: 'schema_mismatch'; readonly mismatch: string };

type SqliteProbeDb = DatabaseClient['rawDb'];

function isIntegrityCheckOk(rows: readonly unknown[]): boolean {
  if (rows.length !== 1 || typeof rows[0] !== 'object' || rows[0] === null) return false;
  return Object.values(rows[0] as Record<string, unknown>)[0] === 'ok';
}

function inspectCopiedProbeDb(probeDb: SqliteProbeDb): ExistingStoreInspection {
  probeDb.exec('PRAGMA cache_size = -32768');
  if (!isIntegrityCheckOk(probeDb.prepare('PRAGMA integrity_check').all())) {
    return { status: 'corrupt' };
  }
  migrate(probeDb);
  const mismatch = schemaMismatchRaw(probeDb);
  return mismatch ? { status: 'schema_mismatch', mismatch } : { status: 'ok' };
}

/**
 * Dry-runs physical integrity, pending idempotent migrations, and post-migration schema verification
 * on an isolated temporary copy of `bunny.sqlite` (and `-wal` when present) before opening any
 * SQLite handle on the live path. When a store has a schema mismatch (even on an older migration
 * version or with live `-wal`/`-shm` sidecars), the live `bunny.sqlite`, `-wal`, and `-shm` files
 * are never opened or touched by SQLite and keep their exact bytes.
 */
function inspectExistingStore(
  sqlite3ModulePath: string | undefined,
  databasePath: string,
): ExistingStoreInspection {
  const probeDir = mkdtempSync(join(tmpdir(), 'bunny-store-probe-'));
  const probePath = join(probeDir, 'bunny.sqlite');
  let probeDb: SqliteProbeDb | undefined;
  try {
    copyFileSync(databasePath, probePath);
    if (existsSync(`${databasePath}-wal`)) {
      copyFileSync(`${databasePath}-wal`, `${probePath}-wal`);
    }
    const Database = loadSqlite3Constructor(sqlite3ModulePath);
    try {
      probeDb = new Database(probePath, { fileMustExist: true });
    } catch (error) {
      if (isPhysicalCorruptionError(error)) return { status: 'corrupt' };
      throw error;
    }
    try {
      return inspectCopiedProbeDb(probeDb);
    } catch (error) {
      if (isPhysicalCorruptionError(error)) return { status: 'corrupt' };
      throw error;
    }
  } finally {
    try {
      probeDb?.close();
    } catch {
      // Ignore probe cleanup close error.
    }
    rmSync(probeDir, { recursive: true, force: true });
  }
}

/** 返回第一处结构不符的描述；结构正确时返回 undefined。 */
function schemaMismatchRaw(rawDb: {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}): string | undefined {
  for (const table of BUNNY_STORE_TABLE_METADATA) {
    const columns = new Set(
      rawDb
        .prepare(`PRAGMA table_info(${table.name})`)
        .all()
        .map((row) => (row as { name: string }).name),
    );
    for (const column of table.columns) if (!columns.has(column)) return `${table.name}.${column}`;
  }
  return undefined;
}

/** 首次建库写入建库时间和初始化时间；已有值保持不变。 */
function seedSettings(db: BunnyDb, now: number): void {
  db.transaction((tx) => {
    if (readBunnySetting(tx, BUNNY_STORE_CREATED_AT_KEY) === undefined)
      writeBunnySetting(tx, BUNNY_STORE_CREATED_AT_KEY, now);
    if (readBunnySetting(tx, BUNNY_INITIALIZED_AT_KEY) === undefined)
      writeBunnySetting(tx, BUNNY_INITIALIZED_AT_KEY, now);
  });
}

function quarantine(
  path: string,
  now: number,
  reason: BunnyStoreRebuildReason,
  detail?: string,
): { from: string; reason: BunnyStoreRebuildReason } {
  const target = `${path}.corrupt-${now}`;
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${path}${suffix}`)) renameSync(`${path}${suffix}`, `${target}${suffix}`);
  }
  logger.error(
    { path, quarantinedTo: target, reason: detail ? `${reason}:${detail}` : reason },
    'Bunny store was unreadable; moved it aside and created an empty one',
  );
  return { from: target, reason };
}
