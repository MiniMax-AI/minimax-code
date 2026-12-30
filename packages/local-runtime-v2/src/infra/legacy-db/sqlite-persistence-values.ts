import { type DatabaseLike } from './database-contracts.js';

export interface JsonRow {
  record_json?: string;
  value_json?: string;
  display_messages_json?: string;
  pi_history_json?: string;
  items_json?: string;
}

export function runInTransaction(db: DatabaseLike, fn: () => void): void {
  if (db.transaction) {
    db.transaction(fn as () => unknown)();
    return;
  }
  fn();
}

export function normalizePositiveInteger(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(1, Math.floor(value));
}

export function numericOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function normalizeTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export function stableMessageSuffix(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url').slice(0, 12);
}

export function parseJson<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
