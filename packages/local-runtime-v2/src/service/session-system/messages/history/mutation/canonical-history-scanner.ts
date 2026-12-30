import { lstat, readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';

import {
  externalUserOccurrence,
  historyArtifactCodec,
  HistoryLineageError,
  indexHistoryLineage,
  pointerNames,
  semanticHistoryRevision,
  storedHistoryGeneration,
  type ExternalUserOccurrence,
  type HistoryArchive,
  type HistoryArchiveEntry,
  type HistoryLineageCodec,
  type HistoryLineageErrorCode,
  type HistoryParentPointer,
  type IndexedHistoryLineage,
  type ScannedHistoryArchive,
} from '@mavis/harness';

import {
  canonicalActiveHistoryRevision,
  streamCanonicalHistoryFile,
  verifyCanonicalHistorySnapshotFile,
  type CanonicalHistoryEnvelope,
} from '../../../sessions/representation/canonical-history-contract.js';
import { createCanonicalHistoryFileAdapter } from '../../../sessions/representation/canonical-history.js';

const SNAPSHOT_NAME = /^g(\d{12})--([A-Za-z0-9][A-Za-z0-9._-]*)\.jsonl$/u;
const MAX_CACHED_SNAPSHOT_SCANS = 256;
const EMPTY_HEAD_RECORDS: readonly CanonicalHistoryEnvelope[] = Object.freeze([]);

interface CachedSnapshotScan {
  readonly scanned: ScannedHistoryArchive;
  readonly entries: readonly CanonicalHistoryRecordEntry[];
  readonly byteLength: number;
}

const snapshotScanCache = new Map<string, CachedSnapshotScan>();

/** @internal Exported only for focused cache lifecycle and memory retention tests. */
export function clearSnapshotScanCacheForTests(): void {
  snapshotScanCache.clear();
}

/** @internal Exported only for focused cache lifecycle and memory retention tests. */
export function inspectCachedSnapshotHeadRecordsForTests(): readonly (readonly CanonicalHistoryEnvelope[])[] {
  return [...snapshotScanCache.values()].map(
    (entry) => entry.scanned.headRecords as readonly CanonicalHistoryEnvelope[],
  );
}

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

export interface ScanCanonicalHistoryOptions {
  readonly collectEntries?: boolean;
  /** Already-validated active records read in the same serialized operation. */
  readonly verifiedActive?: readonly CanonicalHistoryEnvelope[];
}

export async function scanCanonicalHistoryArtifacts(
  paths: CanonicalHistoryScannerPaths,
  files = createCanonicalHistoryFileAdapter(),
  options: ScanCanonicalHistoryOptions = {},
): Promise<CanonicalHistoryScannerResult> {
  const activeBase = options.verifiedActive
    ? await statVerifiedArtifact(options.verifiedActive, paths.activePath)
    : await readArtifact(files.readActiveStrict(paths.activePath), paths.activePath);
  const names = await listSnapshotNames(paths.snapshotsPath);
  const collectEntries = options.collectEntries === true;
  const snapshotEntries = collectEntries
    ? new Map<string, readonly CanonicalHistoryRecordEntry[]>()
    : undefined;
  const byteLengths = new Map<CanonicalSnapshotEntry, number>();
  const pointers = createParentPointerIndex(paths.snapshotsPath);
  const lineage = await resolveIndexedSnapshotLineage(activeBase.records, names, pointers.codec, {
    scan: async (entry) => {
      const revision = pointers.revisionOf(entry);
      const scanned = await scanSnapshotArtifactCached({
        path: entry.path,
        revision,
      });
      byteLengths.set(entry, scanned.byteLength);
      if (snapshotEntries) snapshotEntries.set(entry.fileName, scanned.entries);
      return scanned.scanned;
    },
  });
  const reachable: ScannedArtifact[] = lineage.chain.map(({ entry, revision, records }) => {
    const byteLength = byteLengths.get(entry);
    if (byteLength === undefined) throw new HistoryScannerError('parent-snapshot-missing');
    return {
      generation: entry.generation,
      kind: 'snapshot',
      fileName: entry.fileName,
      revision,
      byteLength,
      messageCount: records.length,
    };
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

export async function verifyCompactionParent(
  input: {
    readonly activeRecords: readonly CanonicalHistoryEnvelope[];
    readonly snapshotsPath: string;
  },
  files?: ReturnType<typeof createCanonicalHistoryFileAdapter>,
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
    if (!files) {
      await scanSnapshotArtifactCached({ path: entry.path, revision: pointer.revision });
      return;
    }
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

async function resolveIndexedSnapshotLineage(
  active: readonly CanonicalHistoryEnvelope[],
  names: readonly CanonicalSnapshotEntry[],
  codec: HistoryLineageCodec<CanonicalSnapshotEntry>,
  archives: {
    readonly scan: (entry: CanonicalSnapshotEntry) => Promise<ScannedHistoryArchive>;
  },
): Promise<IndexedHistoryLineage<CanonicalSnapshotEntry>> {
  try {
    return await indexHistoryLineage({
      active,
      codec,
      listArchives: () => Promise.resolve(names),
      readArchive: () => Promise.reject(new Error('scanArchive owns snapshot reads')),
      scanArchive: archives.scan,
    });
  } catch (error) {
    if (error instanceof HistoryLineageError) throw new HistoryScannerError(error.code, error);
    throw error;
  }
}

function readCachedSnapshotScan(
  cacheKey: string,
  expectedRevision: string | undefined,
): CachedSnapshotScan | undefined {
  const cached = snapshotScanCache.get(cacheKey);
  if (!cached) return undefined;
  snapshotScanCache.delete(cacheKey);
  snapshotScanCache.set(cacheKey, cached);
  if (expectedRevision !== undefined && cached.scanned.revision !== expectedRevision) {
    throw new HistoryScannerError('artifact-revision-mismatch');
  }
  return cached;
}

function storeCachedSnapshotScan(cacheKey: string, result: CachedSnapshotScan): CachedSnapshotScan {
  snapshotScanCache.set(cacheKey, result);
  while (snapshotScanCache.size > MAX_CACHED_SNAPSHOT_SCANS) {
    const oldestKey = snapshotScanCache.keys().next().value;
    if (oldestKey === undefined) break;
    snapshotScanCache.delete(oldestKey);
  }
  return result;
}

function slimParentSnapshot(parent: unknown): unknown {
  if (!isRecord(parent)) return parent;
  const result: Record<string, unknown> = {};
  if (parent.generation !== undefined) result.generation = parent.generation;
  if (parent.compactionId !== undefined) result.compactionId = parent.compactionId;
  if (parent.revision !== undefined) result.revision = parent.revision;
  return result;
}

function slimInMessageCompactionMarker(marker: unknown): unknown {
  if (!isRecord(marker)) return marker;
  if (marker.schemaVersion === 1 && typeof marker.summary === 'string') {
    return { schemaVersion: 1, summary: '' };
  }
  if (marker.schemaVersion === 2) {
    const result: Record<string, unknown> = { schemaVersion: 2 };
    if (marker.generation !== undefined) result.generation = marker.generation;
    if (marker.parentSnapshot !== undefined) {
      result.parentSnapshot = slimParentSnapshot(marker.parentSnapshot);
    }
    return result;
  }
  if ('summary' in marker) {
    const copy: Record<string, unknown> = { ...marker };
    delete copy.summary;
    return copy;
  }
  return marker;
}

function slimSnapshotHeadRecord(envelope: CanonicalHistoryEnvelope): CanonicalHistoryEnvelope {
  const rawMarker = Reflect.get(envelope.message, 'archonCompaction');
  const slimMessage: CanonicalHistoryEnvelope['message'] = {
    role: envelope.message.role,
    content: [],
    timestamp: 0,
    ...(rawMarker !== undefined
      ? { archonCompaction: slimInMessageCompactionMarker(rawMarker) }
      : {}),
  } as CanonicalHistoryEnvelope['message'];
  return {
    message_id: envelope.message_id,
    turn_id: envelope.turn_id,
    ...(envelope.history_artifact !== undefined
      ? { history_artifact: envelope.history_artifact }
      : {}),
    message: slimMessage,
  };
}

/**
 * Streams a snapshot file once, reusing `streamCanonicalHistoryFile` /
 * `verifyCanonicalHistorySnapshotFile`'s single-pass semantic revision while computing
 * external-user occurrences across all non-empty `msg-user-v1-*` records via `@mavis/harness`'s
 * `withoutHistoryArtifact` + `semanticHistoryRevision` without running a second archive hasher.
 */
async function streamSnapshotToScanResult(
  path: string,
  revision: string | undefined,
  byteLength: number,
): Promise<CachedSnapshotScan> {
  let firstHead: CanonicalHistoryEnvelope | undefined;
  const recordIdentities: Array<{ readonly message_id: string; readonly turn_id: string }> = [];
  const users: ExternalUserOccurrence[] = [];
  const entries: CanonicalHistoryRecordEntry[] = [];
  const visit = (envelope: CanonicalHistoryEnvelope): void => {
    if (firstHead === undefined) firstHead = slimSnapshotHeadRecord(envelope);
    recordIdentities.push({ message_id: envelope.message_id, turn_id: envelope.turn_id });
    const occurrence = externalUserOccurrence(envelope);
    if (occurrence) users.push(occurrence);
    entries.push(canonicalHistoryRecordEntry(envelope));
  };
  let streamedRevision: string;
  try {
    const streamed =
      revision === undefined
        ? await streamCanonicalHistoryFile(path, { sequence: 'settled', visit })
        : await verifyCanonicalHistorySnapshotFile(path, revision, visit);
    streamedRevision = streamed.revision;
  } catch (error) {
    throw isRecord(error) && error.code === 'artifact-revision-mismatch'
      ? new HistoryScannerError('artifact-revision-mismatch', error)
      : classifyReadError(error);
  }
  return {
    scanned: {
      revision: streamedRevision,
      headRecords: firstHead ? Object.freeze([firstHead]) : EMPTY_HEAD_RECORDS,
      records: Object.freeze(recordIdentities),
      users: Object.freeze(users),
    },
    entries: Object.freeze(entries),
    byteLength,
  };
}

async function scanSnapshotArtifactCached(input: {
  readonly path: string;
  readonly revision: string | undefined;
}): Promise<CachedSnapshotScan> {
  const info = await lstat(input.path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new HistoryScannerError('unsafe-artifact');
  const cacheKey = `${input.path}\0${String(info.dev)}:${String(info.ino)}:${String(info.size)}:${String(info.mtimeNs)}:${String(info.ctimeNs)}`;
  return (
    readCachedSnapshotScan(cacheKey, input.revision) ??
    storeCachedSnapshotScan(
      cacheKey,
      await streamSnapshotToScanResult(input.path, input.revision, Number(info.size)),
    )
  );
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

async function statVerifiedArtifact(
  records: readonly CanonicalHistoryEnvelope[],
  path: string,
): Promise<ReadArtifact> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new HistoryScannerError('unsafe-artifact');
  return { records, byteLength: info.size };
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
  return statVerifiedArtifact(records, path);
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
