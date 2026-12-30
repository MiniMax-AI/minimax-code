import type { AppDb } from '../db/client.js';

export interface ReadonlySqliteQueryStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly mode: 'all' | 'get';
}

export interface ReadonlySqliteWorkerOptions {
  readonly databasePath: string;
  readonly db?: AppDb;
  readonly sqlite3ModulePath?: string;
  readonly idleTimeoutMs?: number;
}
