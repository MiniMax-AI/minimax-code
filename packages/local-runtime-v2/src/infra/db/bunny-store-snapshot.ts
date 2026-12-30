/**
 * Reads the Bunny-store rows a Bunny step snapshot keeps (service/bunny-step-snapshot). Raw SQL
 * by table name lives here, next to the other Bunny-store files, so the snapshot service never
 * names the store's tables or runs complete statements itself; it only reads, never writes.
 */
import { sql } from 'drizzle-orm';

import type { AppDb } from './client.js';
import {
  BUNNY_STEP_HIGH_WATER_TABLE_NAMES,
  BUNNY_STEP_SNAPSHOT_TABLE_NAMES,
} from './schema/bunny-store.js';

export interface BunnyStoreSnapshot {
  readonly dumps: [string, Record<string, unknown>[]][];
  readonly highWater: Record<string, number>;
}

function rowsOf(db: AppDb, table: string): Record<string, unknown>[] | undefined {
  try {
    return db.all<Record<string, unknown>>(sql.raw(`SELECT * FROM "${table}" ORDER BY rowid`));
  } catch {
    // An older store without this table: nothing to restore for it.
    return undefined;
  }
}

function maxSeq(db: AppDb, table: string): number | undefined {
  try {
    const [row] = db.all<{ seq: number | null }>(sql.raw(`SELECT max(seq) AS seq FROM "${table}"`));
    return row?.seq ?? 0;
  } catch {
    return undefined;
  }
}

/** The snapshot tables' rows and the event tables' high-water seq; empty without a store. */
export function readBunnyStoreSnapshot(db: AppDb | undefined): BunnyStoreSnapshot {
  const dumps: [string, Record<string, unknown>[]][] = [];
  const highWater: Record<string, number> = {};
  if (!db) return { dumps, highWater };
  for (const table of BUNNY_STEP_SNAPSHOT_TABLE_NAMES) {
    const rows = rowsOf(db, table);
    if (rows) dumps.push([table, rows]);
  }
  for (const table of BUNNY_STEP_HIGH_WATER_TABLE_NAMES) {
    const seq = maxSeq(db, table);
    if (seq !== undefined) highWater[table] = seq;
  }
  return { dumps, highWater };
}
