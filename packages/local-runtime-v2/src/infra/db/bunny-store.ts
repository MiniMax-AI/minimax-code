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
}

/** 建库时间，记忆捕获的下限之一。 */
export const BUNNY_STORE_CREATED_AT_KEY = 'storeCreatedAtMs';
export const BUNNY_INITIALIZED_AT_KEY = 'bunny.initializedAtMs';
/** @internal Exported only for focused tests. */
export const BUNNY_PERMISSION_MODE_KEY = 'bunny.permissionMode';
/** @internal Exported only for focused tests. */
export const BUNNY_TASK_MODEL_KEY = 'bunny.taskModel';
/** 向用户介绍过的能力及其时间，Bunny 重置时一起清掉。 */
const BUNNY_INTRODUCED_KEY = 'bunny.introduced';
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
