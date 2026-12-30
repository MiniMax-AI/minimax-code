import { desc, eq } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import { messageRows, sessionAssetIndexState } from '../../../infra/db/schema/messages.js';
import { isSessionAssetIndexCurrent, SESSION_ASSET_INDEX_VERSION } from '../files/index-policy.js';
import {
  projectAssistantMessageAssets,
  replaceMessageAssets as replaceMessageAssetsInRepository,
} from '../files/repo/assets.js';

import type { NormalizedDisplayMessage } from './repo/contract.js';

export { projectAssistantMessageAssets };

/** Message-owned transaction helper backed by the target Files asset DAO/schema. */
export function replaceMessageAssets(
  db: AppDb,
  sessionId: string,
  message: NormalizedDisplayMessage,
  nowMs: number,
): void {
  replaceMessageAssetsInRepository(db, sessionId, message, nowMs);
}

/**
 * True when incremental message writes can safely advance the asset index watermark without
 * masking pre-existing unindexed v1 rows.
 */
export function canAdvanceSessionAssetIndex(db: AppDb, sessionId: string): boolean {
  const previousLatestRowId =
    db
      .select({ id: messageRows.id })
      .from(messageRows)
      .where(eq(messageRows.sessionId, sessionId))
      .orderBy(desc(messageRows.id))
      .limit(1)
      .get()?.id ?? 0;
  if (previousLatestRowId === 0) return true;
  const state = db
    .select()
    .from(sessionAssetIndexState)
    .where(eq(sessionAssetIndexState.sessionId, sessionId))
    .get();
  return isSessionAssetIndexCurrent(state, previousLatestRowId);
}

export function markSessionAssetIndexCurrent(db: AppDb, sessionId: string, nowMs: number): void {
  const latestRowId =
    db
      .select({ id: messageRows.id })
      .from(messageRows)
      .where(eq(messageRows.sessionId, sessionId))
      .orderBy(desc(messageRows.id))
      .limit(1)
      .get()?.id ?? 0;
  const state = {
    sessionId,
    indexVersion: SESSION_ASSET_INDEX_VERSION,
    indexedThroughMessageRowId: latestRowId,
    indexedAtMs: nowMs,
    status: 'ready',
    errorJson: null,
  };
  db.insert(sessionAssetIndexState)
    .values(state)
    .onConflictDoUpdate({ target: sessionAssetIndexState.sessionId, set: state })
    .run();
}
