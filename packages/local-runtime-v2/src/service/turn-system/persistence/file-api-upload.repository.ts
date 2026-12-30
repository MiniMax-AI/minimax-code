import { and, desc, eq, lte } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import { fileApiUploads } from '../../../infra/db/schema/file-api.js';
import type {
  FileApiUploadKey,
  FileApiUploadStore,
  FileApiUploadStoreSource,
  MessagesFileApiPatcherLogger,
} from '@mavis/harness';

/**
 * The Files API wiring of a product's model requests: the upload cache in the runtime database
 * (reused across Sessions that share the exact media digest, gateway endpoint, caller identity,
 * and TTL, while keeping per-Session cascade references), plus the product's fetch and logger.
 * The Turn executor and the advisor both use it, so their requests upload media the same way and
 * share uploads.
 */
export function createFileApiRuntime(options: {
  readonly db: AppDb;
  readonly nowMs?: (() => number) | undefined;
  readonly product?:
    | { readonly fetchImpl?: typeof fetch; readonly logger?: MessagesFileApiPatcherLogger }
    | undefined;
}): {
  readonly uploadStores: FileApiUploadStoreSource;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: MessagesFileApiPatcherLogger;
} {
  return {
    uploadStores: createFileApiUploadStoreSource({
      db: options.db,
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    }),
    ...(options.product?.fetchImpl ? { fetchImpl: options.product.fetchImpl } : {}),
    ...(options.product?.logger ? { logger: options.product.logger } : {}),
  };
}

/** @internal Exported only for focused tests; production wiring uses {@link createFileApiRuntime}. */
export function createFileApiUploadStoreSource(options: {
  readonly db: AppDb;
  readonly nowMs?: () => number;
}): FileApiUploadStoreSource {
  const nowMs = options.nowMs ?? Date.now;
  return {
    forSession: (sessionId) => createSessionStore(options.db, sessionId, nowMs),
  };
}

type PersistedUploadFields = {
  readonly contentHash: string;
  readonly endpointHash: string;
  readonly callerIdentityHash: string;
  readonly ttlSec: number;
  readonly fileId: string;
  readonly expiresAtMs: number;
};

function createSessionStore(db: AppDb, sessionId: string, nowMs: () => number): FileApiUploadStore {
  return {
    get: (cacheKey, key) => {
      const now = nowMs();
      const rows = db
        .select()
        .from(fileApiUploads)
        .where(eq(fileApiUploads.cacheKey, cacheKey))
        .orderBy(desc(fileApiUploads.expiresAtMs))
        .all();
      if (rows.some((candidate) => candidate.expiresAtMs <= now)) {
        deleteExpiredForKeyBestEffort(db, cacheKey, now);
      }
      const best = rows.find(
        (candidate) => candidate.expiresAtMs > now && matchesKey(candidate, key),
      );
      if (!best) return undefined;

      const ownRow = rows.find(
        (candidate) =>
          candidate.sessionId === sessionId &&
          candidate.expiresAtMs > now &&
          matchesKey(candidate, key),
      );
      if (!ownRow || ownRow.fileId !== best.fileId || ownRow.expiresAtMs < best.expiresAtMs) {
        bindSessionReferenceBestEffort({ db, sessionId, cacheKey, record: best, now });
      }
      return { fileId: best.fileId, expiresAtMs: best.expiresAtMs };
    },
    set: (cacheKey, _entry, record) => {
      const now = nowMs();
      deleteAllExpiredBestEffort(db, now);
      upsertUploadRow({ db, sessionId, cacheKey, record, now });
    },
  };
}

interface UploadRowWriteInput {
  readonly db: AppDb;
  readonly sessionId: string;
  readonly cacheKey: string;
  readonly record: PersistedUploadFields;
  readonly now: number;
}

function upsertUploadRow(input: UploadRowWriteInput): void {
  const { db, sessionId, cacheKey, record, now } = input;
  db.insert(fileApiUploads)
    .values({
      sessionId,
      cacheKey,
      contentHash: record.contentHash,
      endpointHash: record.endpointHash,
      callerIdentityHash: record.callerIdentityHash,
      ttlSec: record.ttlSec,
      fileId: record.fileId,
      expiresAtMs: record.expiresAtMs,
      createdAtMs: now,
      updatedAtMs: now,
    })
    .onConflictDoUpdate({
      target: [fileApiUploads.sessionId, fileApiUploads.cacheKey],
      set: {
        contentHash: record.contentHash,
        endpointHash: record.endpointHash,
        callerIdentityHash: record.callerIdentityHash,
        ttlSec: record.ttlSec,
        fileId: record.fileId,
        expiresAtMs: record.expiresAtMs,
        updatedAtMs: now,
      },
    })
    .run();
}

function bindSessionReferenceBestEffort(input: UploadRowWriteInput): void {
  try {
    upsertUploadRow(input);
  } catch {
    // A read-time reference bind must never degrade a valid cache hit into a media re-upload.
  }
}

function deleteExpiredForKeyBestEffort(db: AppDb, cacheKey: string, now: number): void {
  try {
    db.delete(fileApiUploads)
      .where(and(eq(fileApiUploads.cacheKey, cacheKey), lte(fileApiUploads.expiresAtMs, now)))
      .run();
  } catch {
    // Expiry filtering is already enforced on the returned rows; cleanup retries on the next write.
  }
}

function deleteAllExpiredBestEffort(db: AppDb, now: number): void {
  try {
    db.delete(fileApiUploads).where(lte(fileApiUploads.expiresAtMs, now)).run();
  } catch {
    // Opportunistic expired-row sweep must not block recording the fresh upload.
  }
}

function matchesKey(row: typeof fileApiUploads.$inferSelect, key: FileApiUploadKey): boolean {
  return (
    row.contentHash === key.contentHash &&
    row.endpointHash === key.endpointHash &&
    row.callerIdentityHash === key.callerIdentityHash &&
    row.ttlSec === key.ttlSec
  );
}
