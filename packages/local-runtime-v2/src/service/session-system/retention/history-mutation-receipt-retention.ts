import type { Dirent } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  HOUR_MS,
  type AgeRetentionPolicy,
  type StorageRetentionOutcome,
  type StorageRetentionRunControls,
} from '../../../infra/storage-retention/index.js';
import { readSessionHistoryManifestIdentity } from '../messages/history/session-history-paths.js';
import type { SessionHistoryIoLane } from '../messages/history/mutation/session-history-coordination.js';
import {
  historyMutationStagingDirectoryName,
  readHistoryMutationReceiptState,
  isHistoryMutationStagingDirectoryName,
} from '../messages/history/mutation/session-history-staging.js';

/** `v2/sessions/YYYY/MM/DD/HH-mm-ss-SSS-session_<base64url id>`; newer names sort later. */
const SESSION_TREE_LEVELS: readonly RegExp[] = [
  /^\d{4}$/u,
  /^\d{2}$/u,
  /^\d{2}$/u,
  /^\d{2}-\d{2}-\d{2}-\d{3}-session_[\w-]+$/u,
];
/**
 * In use, protected, already gone, or refilled while it was removed (Windows reports ENOTEMPTY
 * when a file in it stays open): keep the entry and try again on the next Runtime start.
 */
const RETRY_LATER_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'EBUSY',
  'ENOENT',
  'ENOTDIR',
  'ENOTEMPTY',
  'EPERM',
]);
/** A receipt holds its bundle files and one `snapshots/` directory. */
const RECEIPT_DEPTH = 2;

interface ReceiptSweep {
  readonly ioLane: SessionHistoryIoLane;
  readonly controls: StorageRetentionRunControls & { readonly cutoffMs: number };
  deletedEntries: number;
  deletedBytes: number;
  truncated: boolean;
}

/** Reclaim completed or provably superseded receipts; retain resumable operations. */
export async function removeSupersededHistoryMutationReceipts(
  sessionDir: string,
  operationId: string,
): Promise<void> {
  const identity = await readSessionHistoryManifestIdentity(join(sessionDir, 'manifest.json'));
  if (!identity) return;
  const current = historyMutationStagingDirectoryName(operationId);
  let entries: Dirent[];
  try {
    entries = await readdir(sessionDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      entry.name === current ||
      !isHistoryMutationStagingDirectoryName(entry.name)
    )
      continue;
    try {
      const path = join(sessionDir, entry.name);
      const state = await readHistoryMutationReceiptState(path, identity.sessionId);
      if (state?.published || state?.superseded)
        await removeReceipt(path, Number.POSITIVE_INFINITY);
    } catch {
      /* A busy receipt stays for the next cleanup. */
    }
  }
}

/**
 * Rewind staging directories stay behind as idempotency receipts. Each Session keeps them only
 * while a retry of the same operation is plausible. Deletion runs in the Session's ioLane, so it
 * never races a rewind of this process that is staging or resuming a receipt; a rewind in another
 * process works on a receipt it just created, which is younger than the cutoff.
 */
export function createHistoryMutationReceiptRetentionPolicy(options: {
  readonly dataDir: string;
  /** The lane that serializes every history write of a Session. */
  readonly ioLane: SessionHistoryIoLane;
}): AgeRetentionPolicy {
  return {
    name: 'history_mutation_receipts',
    retention: {
      kind: 'age',
      setting: 'historyMutationReceiptsHours',
      defaultValue: 24,
      unitMs: HOUR_MS,
    },
    run: async (controls) => {
      const sweep: ReceiptSweep = {
        ioLane: options.ioLane,
        controls,
        deletedEntries: 0,
        deletedBytes: 0,
        truncated: false,
      };
      const v2 = join(options.dataDir, 'v2');
      const sessions = join(v2, 'sessions');
      if ((await isPlainDirectory(v2)) && (await isPlainDirectory(sessions))) {
        await sweepLevel(sweep, sessions, 0);
      }
      return sweepOutcome(sweep);
    },
  };
}

/** Newest directory first at every level, so recent Sessions are covered when the budget ends. */
async function sweepLevel(sweep: ReceiptSweep, directory: string, level: number): Promise<void> {
  const pattern = SESSION_TREE_LEVELS[level];
  if (!pattern) return sweepSessionDirectory(sweep, directory);
  const names = (await listDirectories(sweep, directory))
    .filter((name) => pattern.test(name))
    .sort()
    .reverse();
  for (const name of names) {
    if (sweep.truncated) return;
    await sweepLevel(sweep, join(directory, name), level + 1);
  }
}

async function sweepSessionDirectory(sweep: ReceiptSweep, sessionDir: string): Promise<void> {
  const receipts = (await listDirectories(sweep, sessionDir)).filter((name) =>
    isHistoryMutationStagingDirectoryName(name),
  );
  if (receipts.length === 0) return;
  const sessionId = (await readSessionHistoryManifestIdentity(join(sessionDir, 'manifest.json')))
    ?.sessionId;
  if (sessionId === undefined || sweep.controls.protectedSessionIds?.has(sessionId)) return;
  await sweep.ioLane.run(sessionId, () =>
    removeExpiredReceipts(sweep, sessionDir, sessionId, receipts),
  );
}

async function removeExpiredReceipts(
  sweep: ReceiptSweep,
  sessionDir: string,
  sessionId: string,
  names: readonly string[],
): Promise<void> {
  for (const name of names) {
    if (sweep.controls.shouldStop()) {
      sweep.truncated = true;
      return;
    }
    const receiptPath = join(sessionDir, name);
    const cutoff = sweep.controls.manual ? Number.POSITIVE_INFINITY : sweep.controls.cutoffMs;
    if (!(await receiptIsExpired(receiptPath, cutoff))) continue;
    const state = await readHistoryMutationReceiptState(receiptPath, sessionId);
    if (!state?.published && !state?.superseded) continue;
    const bytes = await removeReceipt(receiptPath, cutoff);
    if (bytes === undefined) continue;
    sweep.deletedEntries += 1;
    sweep.deletedBytes += bytes;
  }
}

/** One unit of the inspection budget per listing; symlinked entries are never returned. */
async function listDirectories(sweep: ReceiptSweep, directory: string): Promise<string[]> {
  if (!sweep.controls.consumeEntry()) {
    sweep.truncated = true;
    return [];
  }
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isRetryLater(error)) return [];
    throw error;
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/**
 * Removes a plain directory last modified before `cutoffMs` and returns the bytes of the regular
 * files it held; returns undefined when the directory is kept.
 */
async function removeReceipt(path: string, cutoffMs: number): Promise<number | undefined> {
  try {
    if (!(await receiptIsExpired(path, cutoffMs))) return undefined;
    const bytes = await regularFileBytes(path, RECEIPT_DEPTH);
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
    return bytes;
  } catch (error) {
    if (isRetryLater(error)) return undefined;
    throw error;
  }
}

async function receiptIsExpired(path: string, cutoffMs: number): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && info.mtimeMs < cutoffMs;
  } catch (error) {
    if (isRetryLater(error)) return false;
    throw error;
  }
}

/** Best-effort size of the regular files under `directory`; links and deeper levels count 0. */
async function regularFileBytes(directory: string, depth: number): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isFile()) total += await fileBytes(path);
    else if (entry.isDirectory() && depth > 1) total += await regularFileBytes(path, depth - 1);
  }
  return total;
}

async function fileBytes(path: string): Promise<number> {
  try {
    return (await lstat(path)).size;
  } catch {
    return 0;
  }
}

async function isPlainDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

function sweepOutcome(sweep: ReceiptSweep): StorageRetentionOutcome {
  return {
    deletedEntries: sweep.deletedEntries,
    deletedBytes: sweep.deletedBytes,
    ...(sweep.truncated ? { truncated: true } : {}),
  };
}

function isRetryLater(error: unknown): boolean {
  const code: unknown = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' && RETRY_LATER_CODES.has(code);
}
