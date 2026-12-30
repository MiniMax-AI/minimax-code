/**
 * Bunny state history contracts: the journal record shapes (read back by the bunny-shadow slice
 * exporter, scripts/bunny-shadow/slice/history) and the runtime wiring input.
 */
import type { GlobalEvent } from '@mavis/shared/global-events';

import type { AppDb } from '../../infra/db/client.js';
import type { BunnyStore } from '../../infra/db/bunny-store.js';
import type { bunnySettings } from '../../infra/db/schema/bunny-store.js';

export type FileSkipReason = 'too_large' | 'excluded' | 'capacity' | 'unreadable';
/** Bunny settings are recorded under their table's name, taken from the Bunny-store schema. */
export type SettingStoreName = (typeof bunnySettings)['_']['name'] | 'preferences' | 'config';

/** One observed version of a tracked file (path is relative to dataDir, POSIX separators). */
export interface FileRecord {
  readonly kind: 'file';
  readonly atMs: number;
  /** Last time a scan saw this path in its previous state; the change happened after it. */
  readonly afterMs: number;
  readonly path: string;
  readonly deleted?: true;
  readonly sha?: string;
  readonly size?: number;
  readonly mtimeMs?: number;
  /** Compressed bytes this record added to the blob store (0 when the content was already there). */
  readonly storedBytes?: number;
  readonly skipped?: FileSkipReason;
}

export interface SettingRecord {
  readonly kind: 'setting';
  readonly atMs: number;
  readonly afterMs: number;
  readonly store: SettingStoreName;
  readonly key: string;
  /** Absent means the key did not exist (deleted or never set). */
  readonly old?: unknown;
  readonly new?: unknown;
  readonly removed?: true;
  readonly trigger: string;
}

export interface BuildRecord {
  readonly kind: 'build';
  readonly atMs: number;
  readonly buildId: string;
  readonly commit?: string;
  readonly source: 'env' | 'test-build-info' | 'git' | 'unknown';
  readonly branch?: string;
  readonly dirty?: boolean;
  readonly moduleMtimeMs?: number;
  readonly pid: number;
}

interface TurnRecord {
  readonly kind: 'turn';
  readonly atMs: number;
  readonly buildId: string;
  readonly sessionId: string;
  readonly agentName: string;
  readonly turnId?: string;
  readonly turnSequence?: number;
}

interface ScanRecord {
  readonly kind: 'scan';
  readonly atMs: number;
  /** Path prefixes (relative to dataDir) this scan fully covered. */
  readonly paths: readonly string[];
  readonly full: boolean;
  readonly trigger: string;
  readonly changed: number;
}

interface CapacityRecord {
  readonly kind: 'capacity';
  readonly atMs: number;
  readonly blobBytes: number;
  readonly limitBytes: number;
}

export type HistoryRecord =
  | FileRecord
  | SettingRecord
  | BuildRecord
  | TurnRecord
  | ScanRecord
  | CapacityRecord;

export interface BunnyStateHistoryInput {
  readonly dataDir: string;
  readonly db: AppDb;
  readonly bunnyStore: Pick<BunnyStore, 'db' | 'unavailable'>;
  /** The resolved runtime config; only Bunny-relevant, non-secret leaves are recorded. */
  readonly config: () => unknown;
  readonly eventBus: {
    subscribe(subscriber: { next(value: GlobalEvent): void }): () => void;
  };
  readonly nowMs: () => number;
  readonly env?: NodeJS.ProcessEnv;
  /** Capture failures; they never reach the turn. */
  readonly warn: (error: unknown) => void;
}
