import { lstat, readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';

import {
  historyArtifactCodec,
  HistoryLineageError,
  pointerNames,
  resolveHistoryLineage,
  semanticHistoryRevision,
  storedHistoryGeneration,
  type HistoryArchive,
  type HistoryArchiveEntry,
  type HistoryLineage,
  type HistoryLineageCodec,
  type HistoryLineageErrorCode,
  type HistoryParentPointer,
} from '@mavis/harness';

import {
  canonicalActiveHistoryRevision,
  streamCanonicalHistoryFile,
  verifyCanonicalHistorySnapshotFile,
  type CanonicalHistoryEnvelope,
} from '../../../sessions/representation/canonical-history-contract.js';
import { createCanonicalHistoryFileAdapter } from '../../../sessions/representation/canonical-history.js';

const SNAPSHOT_NAME = /^g(\d{12})--([A-Za-z0-9][A-Za-z0-9._-]*)\.jsonl$/u;

type HistoryArtifactKind = 'snapshot' | 'active';

interface HistoryCatalogArtifactV1 {
  readonly generation: number;
  readonly kind: HistoryArtifactKind;
  readonly fileName: string;
  readonly revision: string;
  readonly byteLength: number;
  readonly messageCount: number;
}

interface HistoryCatalogV1 {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly activeGeneration: number;
  readonly activeRevision: string;
  readonly artifacts: readonly HistoryCatalogArtifactV1[];
}

export interface CanonicalHistoryScannerPaths {
  readonly activePath: string;
  readonly snapshotsPath: string;
  readonly sessionId: string;
}

export interface CanonicalHistoryScannerResult {
  readonly catalog: HistoryCatalogV1;
  readonly orphans: readonly string[];
  /** Record entries of each reachable snapshot by file name, when requested. */
  readonly snapshotEntries?: ReadonlyMap<string, readonly CanonicalHistoryRecordEntry[]>;
}

/**
 * The identity of one canonical record. A scan keeps these instead of the records, so a
 * mutation can locate a message in any generation without holding that generation.
 */
export interface CanonicalHistoryRecordEntry {
  readonly messageId: string;
  readonly turnId: string;
  readonly role: string;
  /** Tool call ids of an assistant record, in content order. */
  readonly toolCallIds?: readonly string[];
  /** The call a tool result answers. */
  readonly toolCallId?: string;
}

export function canonicalHistoryRecordEntry(
  envelope: CanonicalHistoryEnvelope,
): CanonicalHistoryRecordEntry {
  const message = envelope.message;
  const base = { messageId: envelope.message_id, turnId: envelope.turn_id, role: message.role };
  if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
    return { ...base, toolCallId: message.toolCallId };
  }
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return base;
  const toolCallIds = message.content.flatMap((block: unknown) =>
    isRecord(block) && block.type === 'toolCall' && typeof block.id === 'string' ? [block.id] : [],
  );
  return toolCallIds.length > 0 ? { ...base, toolCallIds } : base;
}

/** One `g<12-digit generation>--<compactionId>.jsonl` snapshot file. */
export interface CanonicalSnapshotEntry extends HistoryArchiveEntry {
  readonly generation: number;
  readonly compactionId: string;
  readonly fileName: string;
  readonly path: string;
  readonly regular: boolean;
}

export function canonicalSnapshotEntry(
  snapshotsPath: string,
  archive: Pick<HistoryArchive, 'generation' | 'compactionId'>,
): CanonicalSnapshotEntry {
  const fileName = `g${String(archive.generation).padStart(12, '0')}--${archive.compactionId}.jsonl`;
  return {
    generation: archive.generation,
    compactionId: archive.compactionId,
    fileName,
    path: join(snapshotsPath, fileName),
    regular: true,
  };
}

/** The `history_artifact` marker codec over the snapshot files of one Session. */
export function canonicalSnapshotCodec(
  snapshotsPath: string,
): HistoryLineageCodec<CanonicalSnapshotEntry> {
  return {
    storedGeneration: storedHistoryGeneration,
    parentOf: (records, generation, archives) =>
      historyArtifactCodec.parentOf(records, generation, archives),
    archiveEntry: (archive) => canonicalSnapshotEntry(snapshotsPath, archive),
  };
}

export class HistoryScannerError extends Error {
  constructor(
    readonly code: HistoryScannerErrorCode,
    cause?: unknown,
  ) {
    super(`Canonical history scan failed: ${code}`, { cause });
    this.name = 'HistoryScannerError';
  }
}

export type HistoryScannerErrorCode = HistoryLineageErrorCode;

/**
 * Lists `g<generation>--<compactionId>.jsonl` snapshots and resolves the chain the active
 * marker reaches with the shared History lineage rules. Each reachable snapshot is read in
 * one streaming pass that verifies its revision and collects its record entries, so a
 * mutation can locate a message in any generation without a second read.
 */
export async function scanCanonicalHistoryArtifacts(
  paths: CanonicalHistoryScannerPaths,
  files = createCanonicalHistoryFileAdapter(),
  options: { readonly collectEntries?: boolean } = {},
): Promise<CanonicalHistoryScannerResult> {
  const activeBase = await readArtifact(files.readActiveStrict(paths.activePath), paths.activePath);
  const names = await listSnapshotNames(paths.snapshotsPath);
  const collectEntries = options.collectEntries === true;
  const snapshotEntries = collectEntries
    ? new Map<string, readonly CanonicalHistoryRecordEntry[]>()
    : undefined;
  const read = new Map<CanonicalSnapshotEntry, ReadArtifact>();
  // Revisions the streaming pass already checked against the parent pointer, so the lineage
  // rules do not hash the same records a second time.
  const verified = new Map<CanonicalSnapshotEntry, string>();
  const pointers = createParentPointerIndex(paths.snapshotsPath);
  const lineage = await resolveSnapshotLineage(activeBase.records, names, pointers.codec, {
    read: async (entry) => {
      const revision = pointers.revisionOf(entry);
      const scanned = await streamSnapshotArtifact({
        path: entry.path,
        revision,
        collectEntries,
      });
      read.set(entry, { records: scanned.records, byteLength: scanned.byteLength });
      if (revision !== undefined) verified.set(entry, revision);
      if (snapshotEntries && scanned.entries) snapshotEntries.set(entry.fileName, scanned.entries);
      return scanned.records;
    },
    verifiedRevision: (entry) => verified.get(entry),
  });
  const reachable: ScannedArtifact[] = lineage.chain.map(({ entry, revision }) => {
    const artifact = read.get(entry);
    if (!artifact) throw new HistoryScannerError('parent-snapshot-missing');
    return scannedArtifact(artifact, {
      generation: entry.generation,
      kind: 'snapshot',
      fileName: entry.fileName,
      revision,
    });
  });
  const activeRevision = canonicalActiveHistoryRevision(activeBase.records);
  reachable.push(
    scannedArtifact(activeBase, {
      generation: lineage.activeGeneration,
      kind: 'active',
      fileName: 'messages.jsonl',
      revision: activeRevision,
    }),
  );
  return {
    catalog: {
      schemaVersion: 1,
      sessionId: paths.sessionId,
      activeGeneration: lineage.activeGeneration,
      activeRevision,
      artifacts: reachable,
    },
    orphans: lineage.orphans.map((entry) => entry.fileName),
    ...(snapshotEntries ? { snapshotEntries } : {}),
  };
}

/**
 * Compaction only builds on the active generation, so it verifies the one snapshot the
 * active marker points to. Walking the whole lineage here would hold every generation
 * ever compacted in memory, which grows without bound in long sessions.
 */
export async function verifyCompactionParent(
  input: {
    readonly activeRecords: readonly CanonicalHistoryEnvelope[];
    readonly snapshotsPath: string;
  },
  files = createCanonicalHistoryFileAdapter(),
): Promise<void> {
  const codec = canonicalSnapshotCodec(input.snapshotsPath);
  try {
    const names = await listSnapshotNames(input.snapshotsPath);
    const pointer = codec.parentOf(
      input.activeRecords,
      codec.storedGeneration?.(input.activeRecords),
      names,
    );
    if (!pointer) return;
    const entry = names.find((candidate) => pointerNames(pointer, candidate));
    if (!entry) throw new HistoryLineageError('parent-snapshot-missing');
    if (!entry.regular) throw new HistoryLineageError('unsafe-artifact');
    const parent = await readArtifact(files.readStrict(entry.path), entry.path);
    if (
      pointer.revision !== undefined &&
      semanticHistoryRevision(parent.records) !== pointer.revision
    ) {
      throw new HistoryLineageError('artifact-revision-mismatch');
    }
  } catch (error) {
    if (error instanceof HistoryLineageError) throw new HistoryScannerError(error.code, error);
    throw error;
  }
}

/**
 * A planned active history must name the newest kept snapshot as its parent, and the kept
 * snapshots must be generations 0..generation-1. The kept snapshots' own links were verified by
 * the scan that produced the plan; publication scans the whole lineage again.
 */
export function assertPlannedLineage(
  generation: number,
  active: readonly CanonicalHistoryEnvelope[],
  snapshots: readonly {
    readonly generation: number;
    readonly fileName: string;
    readonly revision: string;
  }[],
): void {
  let pointer: HistoryParentPointer | undefined;
  try {
    if (storedHistoryGeneration(active) !== generation) throw unreachablePlan();
    // The marker codec decodes the parent from the records, so no archive listing is needed.
    pointer = historyArtifactCodec.parentOf(active, generation, []);
  } catch (error) {
    throw unreachablePlan(error);
  }
  const generations = snapshots.map((snapshot) => snapshot.generation).sort((a, b) => a - b);
  if (generations.length !== generation || generations.some((value, index) => value !== index)) {
    throw unreachablePlan();
  }
  if (generation === 0) return;
  const parent = snapshots.find((snapshot) => snapshot.generation === generation - 1);
  if (
    !parent ||
    pointer?.generation !== parent.generation ||
    pointer.compactionId !== SNAPSHOT_NAME.exec(parent.fileName)?.[2] ||
    pointer.revision !== parent.revision
  ) {
    throw unreachablePlan();
  }
}

function unreachablePlan(cause?: unknown): Error {
  return new Error(
    'Staged canonical history generation is not reachable',
    cause === undefined ? undefined : { cause },
  );
}

/**
 * `resolveHistoryLineage` hands `readArchive` only the listing entry, while a snapshot reader
 * must check the file against the revision its parent pointer stores. The codec records every
 * pointer it decodes against the entry that pointer names, so the reader can look it up.
 */
function createParentPointerIndex(snapshotsPath: string): {
  readonly codec: HistoryLineageCodec<CanonicalSnapshotEntry>;
  readonly revisionOf: (entry: CanonicalSnapshotEntry) => string | undefined;
} {
  const pointers = new Map<CanonicalSnapshotEntry, HistoryParentPointer>();
  const base = canonicalSnapshotCodec(snapshotsPath);
  return {
    codec: {
      ...base,
      parentOf: (records, generation, archives) => {
        const pointer = base.parentOf(records, generation, archives);
        if (!pointer) return undefined;
        const entry = archives.find((candidate) => pointerNames(pointer, candidate));
        if (entry) pointers.set(entry, pointer);
        return pointer;
      },
    },
    revisionOf: (entry) => pointers.get(entry)?.revision,
  };
}

async function resolveSnapshotLineage(
  active: readonly CanonicalHistoryEnvelope[],
  names: readonly CanonicalSnapshotEntry[],
  codec: HistoryLineageCodec<CanonicalSnapshotEntry>,
  archives: {
    readonly read: (entry: CanonicalSnapshotEntry) => Promise<readonly CanonicalHistoryEnvelope[]>;
    readonly verifiedRevision: (entry: CanonicalSnapshotEntry) => string | undefined;
  },
): Promise<HistoryLineage<CanonicalSnapshotEntry>> {
  try {
    return await resolveHistoryLineage({
      active,
      codec,
      listArchives: () => Promise.resolve(names),
      readArchive: archives.read,
      verifiedRevision: archives.verifiedRevision,
    });
  } catch (error) {
    if (error instanceof HistoryLineageError) throw new HistoryScannerError(error.code, error);
    throw error;
  }
}

/** One streaming pass over a snapshot file: its records and, if asked, their entries. */
async function streamSnapshotArtifact(input: {
  readonly path: string;
  readonly revision: string | undefined;
  readonly collectEntries: boolean;
}): Promise<{
  readonly records: readonly CanonicalHistoryEnvelope[];
  readonly entries?: readonly CanonicalHistoryRecordEntry[];
  readonly byteLength: number;
}> {
  const info = await lstat(input.path);
  if (!info.isFile() || info.isSymbolicLink()) throw new HistoryScannerError('unsafe-artifact');
  const records: CanonicalHistoryEnvelope[] = [];
  const entries: CanonicalHistoryRecordEntry[] | undefined = input.collectEntries ? [] : undefined;
  const visit = (envelope: CanonicalHistoryEnvelope): void => {
    records.push(envelope);
    entries?.push(canonicalHistoryRecordEntry(envelope));
  };
  try {
    if (input.revision === undefined) {
      await streamCanonicalHistoryFile(input.path, { sequence: 'settled', visit });
    } else {
      await verifyCanonicalHistorySnapshotFile(input.path, input.revision, visit);
    }
  } catch (error) {
    throw isRecord(error) && error.code === 'artifact-revision-mismatch'
      ? new HistoryScannerError('artifact-revision-mismatch', error)
      : classifyReadError(error);
  }
  return { records, byteLength: info.size, ...(entries ? { entries } : {}) };
}

type ScannedArtifact = HistoryCatalogArtifactV1;

interface ReadArtifact {
  readonly records: readonly CanonicalHistoryEnvelope[];
  readonly byteLength: number;
}

function scannedArtifact(
  artifact: ReadArtifact,
  identity: Pick<ScannedArtifact, 'generation' | 'kind' | 'fileName' | 'revision'>,
): ScannedArtifact {
  return {
    generation: identity.generation,
    kind: identity.kind,
    fileName: identity.fileName,
    revision: identity.revision,
    byteLength: artifact.byteLength,
    messageCount: artifact.records.length,
  };
}

async function readArtifact(
  promise: Promise<readonly CanonicalHistoryEnvelope[]>,
  path: string,
): Promise<ReadArtifact> {
  let records: readonly CanonicalHistoryEnvelope[];
  try {
    records = await promise;
  } catch (error) {
    throw classifyReadError(error);
  }
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new HistoryScannerError('unsafe-artifact');
  return { records, byteLength: info.size };
}

function classifyReadError(error: unknown): HistoryScannerError {
  return new HistoryScannerError(
    error instanceof Error && /sequence|tool|history ends/iu.test(error.message)
      ? 'sequence-corruption'
      : 'malformed-jsonl',
    error,
  );
}

/** Snapshot files named `g<generation>--<compactionId>.jsonl`, in file name order. */
export async function listSnapshotNames(path: string): Promise<CanonicalSnapshotEntry[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true, encoding: 'utf8' });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const result: CanonicalSnapshotEntry[] = [];
  for (const entry of entries) {
    const fileName = entry.name;
    const match = SNAPSHOT_NAME.exec(fileName);
    if (!match) continue;
    const generationText = match[1];
    const compactionId = match[2];
    if (generationText === undefined || compactionId === undefined) continue;
    result.push({
      generation: Number(generationText),
      compactionId,
      fileName,
      path: join(path, fileName),
      regular: entry.isFile() && !entry.isSymbolicLink(),
    });
  }
  return result.sort((left, right) => left.fileName.localeCompare(right.fileName));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}
