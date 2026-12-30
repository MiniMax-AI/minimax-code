import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { replaceFileAtomically } from '../../../../../infra/file/jsonl.js';
import {
  canonicalActiveHistoryRevision,
  type CanonicalHistoryEnvelope,
  type CanonicalHistoryFileAdapter,
} from '../../../sessions/representation/canonical-history-contract.js';
import type { SessionHistoryPaths } from '../session-history-paths.js';
import {
  publishVerifiedBackup,
  readableCanonicalPrefix,
  readRegularFileBytes,
  readRegularFileBytesOrMissing,
} from './canonical-history-repair.js';
import { listSnapshotNames } from './canonical-history-scanner.js';

/** The raw-bytes backup a context reset leaves next to the history (Bunny context reset spec 5.1). */
const RESET_BACKUP_FILE = /^messages\.reset\.[a-f0-9]{64}\.raw$/u;

/** What a context reset did to the active history (Bunny context reset spec 4.1, 5). */
export interface SessionCanonicalHistoryReset {
  /** File name of the raw-bytes backup in the Session directory: `messages.reset.<sha256>.raw`. */
  readonly backupFile: string;
  /** Records the history held before, as far as they could be read. */
  readonly messagesBefore: number;
  /** The new active generation. */
  readonly generation: number;
}

export interface CanonicalHistoryResetDependencies {
  readonly files: CanonicalHistoryFileAdapter;
  /** Resolves the Session's history files; its errors are rethrown unchanged. */
  readonly paths: () => Promise<SessionHistoryPaths>;
  /** Called once the new history is written. */
  readonly notify: () => void;
  /** Optional post-commit hook to synchronize migration checkpoints after a reset. */
  readonly onCommitted?: (committed: readonly CanonicalHistoryEnvelope[]) => Promise<void>;
}

/**
 * Replaces the active history with one handoff header (Bunny context reset
 * spec 4.1, 5). Existing raw bytes are backed up first without parsing, so a
 * corrupt history resets as well (5.1, 5.3); when the active file is missing
 * (ENOENT), backup is skipped and an empty parent snapshot is published above
 * any existing snapshot generation so the lineage stays monotonic and closed.
 * Runs in the Session's history I/O lane.
 */
export async function resetCanonicalHistory(
  dependencies: CanonicalHistoryResetDependencies,
  input: { readonly resetId: string; readonly header: CanonicalHistoryEnvelope },
): Promise<SessionCanonicalHistoryReset> {
  const { files } = dependencies;
  const paths = await dependencies.paths();
  files.forget?.(paths.messages);
  const raw = await readRegularFileBytesOrMissing(paths.messages);
  const backupFile =
    raw === undefined ? '' : `messages.reset.${createHash('sha256').update(raw).digest('hex')}.raw`;
  if (raw !== undefined) {
    await publishVerifiedBackup(join(dirname(paths.messages), backupFile), raw);
  }
  const previous = raw === undefined ? [] : readablePrevious(raw);
  const parentGeneration = activeGeneration(previous);
  const nextGeneration = parentGeneration + 1;
  const marker: NonNullable<CanonicalHistoryEnvelope['history_artifact']> = {
    schemaVersion: 1,
    generation: nextGeneration,
    // The producer releases before segments read (Bunny infinite conversation spec 11.5).
    producedBy: 'llm_checkpoint',
    parentSnapshot: {
      generation: parentGeneration,
      compactionId: input.resetId,
      revision: canonicalActiveHistoryRevision(previous),
    },
  };
  const parentSnapshotPath = join(
    paths.snapshots,
    `g${String(parentGeneration).padStart(12, '0')}--${input.resetId}.jsonl`,
  );
  const archivedSnapshots =
    raw === undefined
      ? await archiveStaleSnapshots(paths.snapshots, dirname(paths.messages), input.resetId)
      : undefined;
  const committed = await publishResetArtifacts({
    files,
    messagesPath: paths.messages,
    parentSnapshotPath,
    previous,
    previousRaw: raw,
    nextGeneration,
    nextActive: [{ ...input.header, history_artifact: marker }],
    archivedSnapshots,
  });
  await commitResetCheckpoint(dependencies, {
    committed,
    messagesPath: paths.messages,
    parentSnapshotPath,
    previousRaw: raw,
    archivedSnapshots,
  });
  dependencies.notify();
  return { backupFile, messagesBefore: previous.length, generation: nextGeneration };
}

interface ArchivedSnapshots {
  readonly snapshotsPath: string;
  readonly archiveDir: string;
  readonly fileNames: readonly string[];
}

/**
 * When resetting a missing active file to a fresh generation-0 root, move any
 * pre-reset snapshots out of `snapshots/` into `snapshots.reset.<resetId>/` so
 * lineage stays closed with zero orphans and future repairs cannot roll back
 * across the reset boundary into stale higher-generation snapshots.
 */
async function archiveStaleSnapshots(
  snapshotsPath: string,
  sessionDir: string,
  resetId: string,
): Promise<ArchivedSnapshots | undefined> {
  const existing = await listSnapshotNames(snapshotsPath);
  if (existing.length === 0) return undefined;
  const archiveDir = join(sessionDir, `snapshots.reset.${resetId}`);
  await mkdir(archiveDir, { recursive: true, mode: 0o700 });
  const moved: string[] = [];
  try {
    for (const entry of existing) {
      await rename(entry.path, join(archiveDir, entry.fileName));
      moved.push(entry.fileName);
    }
  } catch (error) {
    await restoreArchivedSnapshots({ snapshotsPath, archiveDir, fileNames: moved });
    throw error;
  }
  return { snapshotsPath, archiveDir, fileNames: moved };
}

async function restoreArchivedSnapshots(archived: ArchivedSnapshots | undefined): Promise<void> {
  if (!archived) return;
  for (const fileName of archived.fileNames) {
    await rename(join(archived.archiveDir, fileName), join(archived.snapshotsPath, fileName));
  }
  await rm(archived.archiveDir, { recursive: true, force: true });
}

async function publishResetArtifacts(input: {
  readonly files: CanonicalHistoryFileAdapter;
  readonly messagesPath: string;
  readonly parentSnapshotPath: string;
  readonly previous: readonly CanonicalHistoryEnvelope[];
  readonly previousRaw: Buffer | undefined;
  readonly nextGeneration: number;
  readonly nextActive: readonly CanonicalHistoryEnvelope[];
  readonly archivedSnapshots: ArchivedSnapshots | undefined;
}): Promise<readonly CanonicalHistoryEnvelope[]> {
  try {
    await input.files.publishSnapshot(input.parentSnapshotPath, input.previous);
    await assertUnchangedSinceRead(input.messagesPath, input.previousRaw);
    await input.files.replaceActive(input.messagesPath, input.nextActive);
    input.files.forget?.(input.messagesPath);
    const committed = await input.files.readActiveStrict(input.messagesPath);
    if (
      committed[0]?.history_artifact?.generation !== input.nextGeneration ||
      committed.length !== 1
    ) {
      throw new Error('Canonical history reset verification failed.');
    }
    return committed;
  } catch (error) {
    if (input.previousRaw === undefined) {
      try {
        await rm(input.parentSnapshotPath, { force: true });
        await restoreArchivedSnapshots(input.archivedSnapshots);
      } catch {
        // Preserve original error if rollback also fails.
      }
    }
    throw error;
  }
}

async function assertUnchangedSinceRead(
  messagesPath: string,
  raw: Buffer | undefined,
): Promise<void> {
  const unchanged =
    raw === undefined
      ? (await readRegularFileBytesOrMissing(messagesPath)) === undefined
      : (await readRegularFileBytes(messagesPath)).equals(raw);
  if (!unchanged) {
    throw new Error('Canonical history changed while it was being reset.');
  }
}

async function commitResetCheckpoint(
  dependencies: CanonicalHistoryResetDependencies,
  input: {
    readonly committed: readonly CanonicalHistoryEnvelope[];
    readonly messagesPath: string;
    readonly parentSnapshotPath: string;
    readonly previousRaw: Buffer | undefined;
    readonly archivedSnapshots: ArchivedSnapshots | undefined;
  },
): Promise<void> {
  if (!dependencies.onCommitted) return;
  try {
    await dependencies.onCommitted(input.committed);
  } catch (error) {
    try {
      if (input.previousRaw !== undefined) {
        await replaceFileAtomically(input.messagesPath, input.previousRaw);
      } else {
        await rm(input.messagesPath, { force: true });
        await rm(input.parentSnapshotPath, { force: true });
        await restoreArchivedSnapshots(input.archivedSnapshots);
      }
      dependencies.files.forget?.(input.messagesPath);
    } catch {
      // Preserve the original checkpoint failure when rollback also fails.
    }
    throw error;
  }
}

/**
 * Puts a context reset's raw-bytes backup back as the active history, after a
 * later step of that reset failed (Bunny context reset spec 5.4); one atomic write.
 */
export async function restoreCanonicalHistoryResetBackup(
  dependencies: CanonicalHistoryResetDependencies,
  backupFile: string,
): Promise<void> {
  if (!RESET_BACKUP_FILE.test(backupFile) || basename(backupFile) !== backupFile) {
    throw new TypeError('Not a context reset backup.');
  }
  const paths = await dependencies.paths();
  const backupPath = join(dirname(paths.messages), backupFile);
  const info = await lstat(backupPath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('Canonical history backup is not the expected regular file.');
  }
  const raw = await readFile(backupPath);
  if (`messages.reset.${createHash('sha256').update(raw).digest('hex')}.raw` !== backupFile) {
    throw new Error('Canonical history backup does not match its name.');
  }
  await replaceFileAtomically(paths.messages, raw);
  dependencies.files.forget?.(paths.messages);
  dependencies.notify();
}

/** The old history as far as it reads; one that does not read at all leaves an empty parent. */
function readablePrevious(raw: Buffer): readonly CanonicalHistoryEnvelope[] {
  try {
    return readableCanonicalPrefix(raw);
  } catch {
    return [];
  }
}

/** The generation the first record's marker names; 0 without one. */
function activeGeneration(records: readonly CanonicalHistoryEnvelope[]): number {
  const artifactGeneration = records[0]?.history_artifact?.generation;
  if (artifactGeneration !== undefined) return artifactGeneration;
  const first = records[0]?.message;
  if (!first || first.role !== 'user') return 0;
  const marker = Reflect.get(first, 'archonCompaction');
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return 0;
  const generation = Reflect.get(marker, 'generation');
  return typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0
    ? generation
    : 0;
}
