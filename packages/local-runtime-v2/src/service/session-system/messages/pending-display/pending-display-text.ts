import type { AppDb } from '../../../../infra/db/client.js';
import { runWithWriteLock } from '../../../../infra/db/write-transaction.js';
import { canAdvanceSessionAssetIndex, markSessionAssetIndexCurrent } from '../asset-index.js';
import { normalizeDisplayMessage, type MessageStorageRow } from '../repo/codec.js';
import type {
  DisplayMessageRecord,
  NormalizedDisplayMessage,
  PendingDisplayTextInput,
} from '../repo/contract.js';

/** The repository's own row helpers, which stay private to it. */
export interface PendingDisplayTextWriter {
  ensureReady(db: AppDb, sessionId: string): void;
  readRow(db: AppDb, sessionId: string, messageId: string): MessageStorageRow | undefined;
  decodeRow(row: MessageStorageRow): DisplayMessageRecord;
  write(
    db: AppDb,
    sessionId: string,
    message: NormalizedDisplayMessage,
    replaceProvenance: boolean,
  ): void;
}

/**
 * Create the display row of `msgId` with `text`, or add `text` to an existing row that
 * carries none. A row that already has text — a terminal message, an earlier draft — is left
 * exactly as it is, and an existing row keeps its tool calls, provenance and ordering time,
 * so a PTC snapshot of the same message only gains its text.
 */
export async function addPendingDisplayText(
  db: AppDb,
  nowMs: () => number,
  input: PendingDisplayTextInput,
  writer: PendingDisplayTextWriter,
): Promise<{ readonly written: boolean; readonly timestamp: number }> {
  return runWithWriteLock(db, (tx) => {
    writer.ensureReady(tx, input.sessionId);
    const existing = writer.readRow(tx, input.sessionId, input.msgId);
    const canAdvance = canAdvanceSessionAssetIndex(tx, input.sessionId);
    if (existing) {
      const decoded = writer.decodeRow(existing);
      if (typeof decoded.msg_content === 'string' && decoded.msg_content.length > 0) {
        return { written: false, timestamp: existing.createdAtMs };
      }
      writer.write(
        tx,
        input.sessionId,
        {
          ...normalizeDisplayMessage(
            { ...decoded, msg_content: input.text },
            {
              nowMs,
            },
          ),
          createdAtMs: existing.createdAtMs,
        },
        false,
      );
      if (canAdvance) markSessionAssetIndexCurrent(tx, input.sessionId, nowMs());
      return { written: true, timestamp: existing.createdAtMs };
    }
    const message = normalizeDisplayMessage(
      {
        msg_id: input.msgId,
        role: 'assistant',
        msg_content: input.text,
        timestamp: input.timestamp,
        turn_id: input.turnId,
        ...(input.queryKey ? { query_key: input.queryKey } : {}),
      },
      {
        turnId: input.turnId,
        ...(input.source === undefined ? {} : { source: input.source }),
        ...(input.sourceContext === undefined ? {} : { sourceContext: input.sourceContext }),
        generatedIdDiscriminator: 'pending-display',
        nowMs,
      },
    );
    writer.write(
      tx,
      input.sessionId,
      message,
      input.source !== undefined || input.sourceContext !== undefined,
    );
    if (canAdvance) markSessionAssetIndexCurrent(tx, input.sessionId, nowMs());
    return { written: true, timestamp: message.createdAtMs };
  });
}
