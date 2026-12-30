/**
 * Recognizes recoverable storage-exhaustion / disk-full I/O errors across Node fs, SQLite,
 * and wrapped error causes so reporting and inbox pipelines can back off instead of giving up.
 */

const STORAGE_FULL_CODES = new Set([
  'ENOSPC',
  'EDQUOT',
  'SQLITE_FULL',
  'SQLITE_IOERR_WRITE',
  'SQLITE_IOERR_FSYNC',
  'SQLITE_IOERR_DIR_FSYNC',
  'SQLITE_IOERR_TRUNCATE',
  'SQLITE_IOERR_SHMSIZE',
]);

const STORAGE_FULL_PATTERNS = [
  'enospc',
  'edquot',
  'sqlite_full',
  'sqlite_ioerr_write',
  'sqlite_ioerr_fsync',
  'sqlite_ioerr_dir_fsync',
  'sqlite_ioerr_truncate',
  'sqlite_ioerr_shmsize',
  'no space left on device',
  'database or disk is full',
  'disk full',
] as const;

const MAX_INSPECTED_NODES = 16;

function matchesStorageFullCode(code: unknown): boolean {
  if (typeof code !== 'string' || code.length === 0) return false;
  return STORAGE_FULL_CODES.has(code.toUpperCase());
}

function matchesStorageFullText(text: string): boolean {
  const lower = text.toLowerCase();
  return STORAGE_FULL_PATTERNS.some((pattern) => lower.includes(pattern));
}

function matchesErrorRecord(record: Record<string, unknown>): boolean {
  if (matchesStorageFullCode(record['code'])) return true;
  return typeof record['message'] === 'string' && matchesStorageFullText(record['message']);
}

function enqueueNestedErrors(record: Record<string, unknown>, queue: unknown[]): void {
  if (record['cause'] !== undefined) queue.push(record['cause']);
  if (Array.isArray(record['errors'])) {
    for (const nested of record['errors']) queue.push(nested);
  }
}

function inspectErrorNode(node: unknown, seen: Set<object>, queue: unknown[]): boolean {
  if (typeof node === 'string') return matchesStorageFullText(node);
  if (typeof node !== 'object' || node === null || seen.has(node)) return false;
  seen.add(node);
  const record = node as Record<string, unknown>;
  if (matchesErrorRecord(record)) return true;
  enqueueNestedErrors(record, queue);
  return false;
}

export function isStorageFullError(error: unknown): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<object>();
  let inspected = 0;
  while (queue.length > 0 && inspected < MAX_INSPECTED_NODES) {
    const current = queue.shift();
    if (current === null || current === undefined) continue;
    inspected += 1;
    if (inspectErrorNode(current, seen, queue)) return true;
  }
  return false;
}
