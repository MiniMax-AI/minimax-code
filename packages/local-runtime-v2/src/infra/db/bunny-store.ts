import { eq } from 'drizzle-orm';

import type { AppDb } from './client.js';
import { bunnySettings } from './schema/bunny-store.js';

/**
 * Bunny 独立库连接。品牌字段只存在于类型上：仓库和服务只接这个类型，
 * 防止把大库连接误传进来，悄悄写进大库里已退役的同名旧表。
 */
export type BunnyDb = AppDb & { readonly __store: 'bunny' };

/** 服务层需要的 Bunny 库能力：查询连接，以及整库在线备份（reset 用）。 */
export interface BunnyStore {
  /** 查询连接；库还没打开时，第一次用到它就打开。 */
  readonly db: BunnyDb;
  /** 数据库主文件路径。 */
  readonly path: string;
  /** 用 SQLite 在线备份 API 另存一份到 `destinationPath`。 */
  backup(destinationPath: string): Promise<void>;
  /** 库里是否可能有数据：这次运行已经打开过，或库文件已经存在。 */
  hasData(): boolean;
  /** 还没打开就现在打开；打不开时库变成 `unavailable` 的内存空库。 */
  open(): void;
  /**
   * 本次运行打不开 Bunny 库的原因；没打开过或打开成功时是 undefined。打不开时连接是一个
   * 只在内存里的空库，只为让共用 Bunny 库的会话读写路径照常工作；Bunny 本身在这次运行里
   * 关闭（接口回 503），下次启动重试。
   */
  readonly unavailable?: string;
  /** 本次运行打不开 Bunny 库的分类原因，用于区分版本不兼容与其他打开失败。 */
  readonly unavailableKind?: BunnyStoreUnavailableKind;
}

export type BunnyStoreUnavailableKind = 'schema_incompatible' | 'schema_mismatch' | 'open_error';

/** 建库时间，记忆捕获的下限之一。 */
export const BUNNY_STORE_CREATED_AT_KEY = 'storeCreatedAtMs';
/** 磁盘 Bunny 库当前写入过的最高 schema 版本号（无 bunny. 前缀，reset/restore 不重置）。 */
export const BUNNY_STORE_SCHEMA_VERSION_KEY = 'schema_version';
/** 磁盘 Bunny 库要求的最低兼容 schema 版本号（无 bunny. 前缀，reset/restore 不重置）。 */
export const BUNNY_STORE_MIN_COMPATIBLE_VERSION_KEY = 'min_compatible_version';
export const BUNNY_INITIALIZED_AT_KEY = 'bunny.initializedAtMs';
/** @internal Exported only for focused tests. */
export const BUNNY_PERMISSION_MODE_KEY = 'bunny.permissionMode';
/** @internal Exported only for focused tests. Marks a stored `follow` as the user's own choice. */
export const BUNNY_PERMISSION_MODE_EXPLICIT_KEY = 'bunny.permissionModeExplicit';
/** @internal Exported only for focused tests. */
export const BUNNY_TASK_MODEL_KEY = 'bunny.taskModel';
/** 向用户介绍过的能力及其时间，Bunny 重置时一起清掉。 */
const BUNNY_INTRODUCED_KEY = 'bunny.introduced';
const BUNNY_ALERT_ACTIONS_KEY = 'bunny.alertActions';

export interface BunnyAlertActionRecord {
  readonly status: 'ignored' | 'retried' | 'resolved';
  readonly updatedAtMs: number;
}

export interface BunnyAlertActionStore {
  snapshot?(): ReadonlyMap<string, BunnyAlertActionRecord>;
  get(alertId: string): BunnyAlertActionRecord | undefined;
  set(alertId: string, record: BunnyAlertActionRecord): void;
}

/**
 * Persists Bunny alert action records (ignored / retried / resolved) in the
 * Bunny SQLite store settings. Falls back to an in-memory map
 * when the SQLite store is unavailable for the current run.
 */
export function createSqliteBunnyAlertActionStore(
  bunnyStore: Pick<BunnyStore, 'db' | 'unavailable'>,
): BunnyAlertActionStore {
  const fallback = new Map<string, BunnyAlertActionRecord>();
  const readAll = (): Record<string, BunnyAlertActionRecord> => {
    if (bunnyStore.unavailable) {
      return Object.fromEntries(fallback.entries());
    }
    return (
      readBunnySetting<Record<string, BunnyAlertActionRecord>>(
        bunnyStore.db,
        BUNNY_ALERT_ACTIONS_KEY,
      ) ?? {}
    );
  };
  return {
    snapshot: () => new Map(Object.entries(readAll())),
    get(alertId: string): BunnyAlertActionRecord | undefined {
      return readAll()[alertId];
    },
    set(alertId: string, record: BunnyAlertActionRecord): void {
      if (bunnyStore.unavailable) {
        fallback.set(alertId, record);
        return;
      }
      const next = { ...readAll(), [alertId]: record };
      writeBunnySetting(bunnyStore.db, BUNNY_ALERT_ACTIONS_KEY, next);
    },
  };
}
/** reset snapshot、反馈报告按这个前缀列出 Bunny 设置项。 */
export const BUNNY_SETTING_PREFIX = 'bunny.';

/** Bunny 库上的事务句柄。事务开在 Bunny 库连接上，所以句柄写的也是 Bunny 库。 */
export type BunnyTx = Parameters<Parameters<BunnyDb['transaction']>[0]>[0];

type BunnyDbOrTx = BunnyDb | BunnyTx;

export function readBunnySetting<T = unknown>(db: BunnyDbOrTx, key: string): T | undefined {
  const row = db
    .select({ valueJson: bunnySettings.valueJson })
    .from(bunnySettings)
    .where(eq(bunnySettings.key, key))
    .get();
  if (!row) return undefined;
  try {
    return JSON.parse(row.valueJson) as T;
  } catch {
    return undefined;
  }
}

export function writeBunnySetting(db: BunnyDbOrTx, key: string, value: unknown): void {
  const valueJson = JSON.stringify(value);
  if (valueJson === undefined) throw new TypeError('Bunny setting must be JSON-serializable');
  db.insert(bunnySettings)
    .values({ key, valueJson })
    .onConflictDoUpdate({ target: bunnySettings.key, set: { valueJson } })
    .run();
}

/** 删除一个设置项；行不存在时什么也不做。回到“从未设置过”，与写成 null 不同。 */
export function deleteBunnySetting(db: BunnyDbOrTx, key: string): void {
  db.delete(bunnySettings).where(eq(bunnySettings.key, key)).run();
}

/** Bunny 在第一次发生时向用户介绍一次的能力。 */
const BUNNY_FIRST_USES = ['dispatch', 'space', 'report'] as const;
export type BunnyFirstUse = (typeof BUNNY_FIRST_USES)[number];

/** 还没有向用户介绍过的能力。 */
export function readPendingBunnyFirstUses(db: BunnyDbOrTx): readonly BunnyFirstUse[] {
  const introduced = readBunnySetting<Record<string, number>>(db, BUNNY_INTRODUCED_KEY) ?? {};
  return BUNNY_FIRST_USES.filter((item) => introduced[item] === undefined);
}

/** 重置 Bunny 时清掉已介绍记录，让每项能力重新介绍一次。 */
export function clearBunnyFirstUses(db: BunnyDbOrTx): void {
  db.delete(bunnySettings).where(eq(bunnySettings.key, BUNNY_INTRODUCED_KEY)).run();
}

/** 记下这项能力已经发生过。只记第一次的时间。 */
export function markBunnyFirstUse(db: BunnyDbOrTx, item: BunnyFirstUse, atMs: number): void {
  const introduced = readBunnySetting<Record<string, number>>(db, BUNNY_INTRODUCED_KEY) ?? {};
  if (introduced[item] !== undefined) return;
  writeBunnySetting(db, BUNNY_INTRODUCED_KEY, { ...introduced, [item]: atMs });
}

/**
 * 按 key 前缀列出设置项；值解析失败时保留原文。
 * @internal Exported only for focused tests.
 */
export function listBunnySettings(
  db: BunnyDb,
  prefix = BUNNY_SETTING_PREFIX,
): { key: string; value: unknown }[] {
  return db
    .select()
    .from(bunnySettings)
    .all()
    .filter((row) => row.key.startsWith(prefix))
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((row) => {
      try {
        return { key: row.key, value: JSON.parse(row.valueJson) as unknown };
      } catch {
        return { key: row.key, value: row.valueJson };
      }
    });
}

/** Bunny 的“初始化时间”，UI 和记忆都用它过滤更早的会话；没有记录时为 0。 */
export function readBunnyInitializedAt(db: BunnyDb): number {
  const value = readBunnySetting(db, BUNNY_INITIALIZED_AT_KEY);
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 新库的建库时间；没有记录时为 0。 */
export function readBunnyStoreCreatedAt(db: BunnyDb): number {
  const value = readBunnySetting(db, BUNNY_STORE_CREATED_AT_KEY);
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** @internal */
export const BUNNY_PROACTIVE_BRIEF_STATE_KEY = 'bunny.proactive.briefState';

export interface BunnyProactiveBriefState {
  readonly lastUserActiveAtMs: number;
  readonly leftAtMs?: number;
  /** The latest return to the Bunny viewport any client reported; a leave before it is stale. */
  readonly lastViewportReturnAtMs?: number;
  readonly lastBriefAtMs: number;
  readonly lastDailyBriefAtMs?: number;
  /** A daily brief Turn that ended undelivered is not retried by any trigger before this. */
  readonly dailyBriefRetryNotBeforeMs?: number;
  readonly lastIdleScanAtMs?: number;
  readonly lastSuggestionShownAtMs?: number;
}

export interface BunnyProactiveBriefStatePatch {
  readonly lastUserActiveAtMs?: number;
  readonly leftAtMs?: number | null;
  readonly lastViewportReturnAtMs?: number | null;
  readonly lastBriefAtMs?: number;
  readonly lastDailyBriefAtMs?: number | null;
  readonly dailyBriefRetryNotBeforeMs?: number | null;
  readonly lastIdleScanAtMs?: number | null;
  readonly lastSuggestionShownAtMs?: number | null;
}

function finiteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

const OPTIONAL_BRIEF_STATE_KEYS = [
  'leftAtMs',
  'lastViewportReturnAtMs',
  'lastDailyBriefAtMs',
  'dailyBriefRetryNotBeforeMs',
  'lastIdleScanAtMs',
  'lastSuggestionShownAtMs',
] as const;

function normalizeProactiveBriefState(raw: unknown): BunnyProactiveBriefState {
  const record =
    typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : undefined;
  const optional: Partial<Record<(typeof OPTIONAL_BRIEF_STATE_KEYS)[number], number>> = {};
  for (const key of OPTIONAL_BRIEF_STATE_KEYS) {
    const value = finiteNonNegativeInt(record?.[key]);
    if (value !== undefined) optional[key] = value;
  }
  return {
    lastUserActiveAtMs: finiteNonNegativeInt(record?.lastUserActiveAtMs) ?? 0,
    lastBriefAtMs: finiteNonNegativeInt(record?.lastBriefAtMs) ?? 0,
    ...optional,
  };
}

export function readBunnyProactiveBriefState(db: BunnyDbOrTx): BunnyProactiveBriefState {
  return normalizeProactiveBriefState(readBunnySetting(db, BUNNY_PROACTIVE_BRIEF_STATE_KEY));
}

export function updateBunnyProactiveBriefState(
  db: BunnyDbOrTx,
  patch: BunnyProactiveBriefStatePatch,
): BunnyProactiveBriefState {
  const apply = (tx: BunnyDbOrTx): BunnyProactiveBriefState => {
    const prev = readBunnyProactiveBriefState(tx);
    const resolveOptional = (
      patched: number | null | undefined,
      existing: number | undefined,
    ): number | undefined => {
      if (patched === null) return undefined;
      if (patched === undefined) return existing;
      return finiteNonNegativeInt(patched);
    };
    const next = normalizeProactiveBriefState({
      lastUserActiveAtMs:
        patch.lastUserActiveAtMs !== undefined
          ? (finiteNonNegativeInt(patch.lastUserActiveAtMs) ?? prev.lastUserActiveAtMs)
          : prev.lastUserActiveAtMs,
      leftAtMs: resolveOptional(patch.leftAtMs, prev.leftAtMs),
      lastViewportReturnAtMs: resolveOptional(
        patch.lastViewportReturnAtMs,
        prev.lastViewportReturnAtMs,
      ),
      lastBriefAtMs:
        patch.lastBriefAtMs !== undefined
          ? (finiteNonNegativeInt(patch.lastBriefAtMs) ?? prev.lastBriefAtMs)
          : prev.lastBriefAtMs,
      lastDailyBriefAtMs: resolveOptional(patch.lastDailyBriefAtMs, prev.lastDailyBriefAtMs),
      dailyBriefRetryNotBeforeMs: resolveOptional(
        patch.dailyBriefRetryNotBeforeMs,
        prev.dailyBriefRetryNotBeforeMs,
      ),
      lastIdleScanAtMs: resolveOptional(patch.lastIdleScanAtMs, prev.lastIdleScanAtMs),
      lastSuggestionShownAtMs: resolveOptional(
        patch.lastSuggestionShownAtMs,
        prev.lastSuggestionShownAtMs,
      ),
    });
    writeBunnySetting(tx, BUNNY_PROACTIVE_BRIEF_STATE_KEY, next);
    return next;
  };
  if ('transaction' in db && typeof db.transaction === 'function') {
    return db.transaction((tx) => apply(tx));
  }
  return apply(db);
}
