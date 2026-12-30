import type { AppDb } from '../../../../../infra/db/client.js';

export interface VerifiedPrefixWatermark {
  readonly maxId: number;
  readonly rowCount: number;
}

/**
 * Keyed by Drizzle's underlying connection `session` object (shared identically between the root
 * `AppDb` handle and any `db.transaction((tx) => ...)` handle) so transactional repository writes
 * reliably invalidate read-only preflight watermarks recorded on the root `AppDb`.
 */
const verifiedPrefixWatermarks = new WeakMap<object, Map<string, VerifiedPrefixWatermark>>();

function watermarkStoreKey(db: AppDb): object {
  const internalSession: unknown = Reflect.get(db, 'session');
  return typeof internalSession === 'object' && internalSession !== null ? internalSession : db;
}

export function readVerifiedPrefixWatermark(
  db: AppDb,
  sessionId: string,
): VerifiedPrefixWatermark | undefined {
  return verifiedPrefixWatermarks.get(watermarkStoreKey(db))?.get(sessionId);
}

export function recordVerifiedPrefixWatermark(
  db: AppDb,
  sessionId: string,
  watermark: VerifiedPrefixWatermark,
): void {
  const key = watermarkStoreKey(db);
  let bySession = verifiedPrefixWatermarks.get(key);
  if (!bySession) {
    bySession = new Map();
    verifiedPrefixWatermarks.set(key, bySession);
  }
  bySession.set(sessionId, watermark);
}

/** Clears cached prefix-integrity watermark whenever a Session's message rows are mutated. */
export function invalidateVerifiedForkPrefix(db: AppDb, sessionId: string): void {
  verifiedPrefixWatermarks.get(watermarkStoreKey(db))?.delete(sessionId);
}
