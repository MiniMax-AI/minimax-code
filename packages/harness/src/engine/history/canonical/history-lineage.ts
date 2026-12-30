import type {
  HistoryMutationSource,
  HistoryRecord,
  HistoryRecordIdentity,
} from '../../contracts.js';
import { boundaryNotFound, HistoryMutationError } from '../history-mutation-error.js';
import {
  createIncrementalHistoryHasher,
  semanticHistoryRevision,
  withoutHistoryArtifact,
  type CanonicalHistoryRecord,
} from './canonical-record.js';

const EXTERNAL_USER_ID = /^msg-user-v1-.+$/u;
const EMPTY_RECORDS: readonly CanonicalHistoryRecord[] = Object.freeze([]);

export type HistoryLineageErrorCode =
  | 'external-user-lineage-conflict'
  | 'artifact-revision-mismatch'
  | 'parent-mismatch'
  | 'parent-snapshot-missing'
  | 'invalid-generation-marker'
  | 'malformed-jsonl'
  | 'sequence-corruption'
  | 'unsafe-artifact';

/** A lineage the rules cannot trust. Host readers raise the storage codes. */
export class HistoryLineageError extends Error {
  constructor(
    readonly code: HistoryLineageErrorCode,
    cause?: unknown,
  ) {
    super(`Canonical history scan failed: ${code}`, { cause });
    this.name = 'HistoryLineageError';
  }
}

const CHAIN_CORRUPTION_CODES: ReadonlySet<unknown> = new Set([
  'artifact-revision-mismatch',
  'parent-mismatch',
  'parent-snapshot-missing',
  'invalid-generation-marker',
  'malformed-jsonl',
  'sequence-corruption',
  'unsafe-artifact',
]);

/**
 * The History mutation error a lineage failure surfaces as, keyed by the error
 * `code` so Host readers may raise the storage codes with their own classes.
 * Other errors pass through.
 */
export function historyMutationErrorOf(error: unknown): unknown {
  if (error instanceof HistoryMutationError) return error;
  const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  if (code === 'duplicate-external-user-id' || code === 'external-user-lineage-conflict') {
    return new HistoryMutationError(
      'identity-conflict',
      'Canonical history contains a duplicate external user identity',
      { cause: error },
    );
  }
  if (CHAIN_CORRUPTION_CODES.has(code)) {
    return new HistoryMutationError('chain-corrupt', 'Canonical history chain is corrupt', {
      cause: error,
    });
  }
  return error;
}

/**
 * One immutable archive: the full history of `generation`, keyed by
 * `compactionId`. The Host decides its key, any catalog and the write order.
 */
export interface HistoryArchive {
  readonly generation: number;
  readonly compactionId: string;
  readonly records: readonly CanonicalHistoryRecord[];
  /** Semantic revision of `records`. */
  readonly revision: string;
  /** Message id of the compaction summary leading `records`, if any. */
  readonly summaryId?: string;
  /** Leading summary id of the history that replaced this archive, if any. */
  readonly successorSummaryId?: string;
}

/** A stored archive as the Host lists it. */
export interface HistoryArchiveEntry {
  /** The compaction or replacement id the archive was written under. */
  readonly compactionId: string;
  /** Present when the Host key carries the generation. */
  readonly generation?: number;
  /** `false` when the stored object is not a plain archive. */
  readonly regular?: boolean;
}

/** The parent a Host codec decodes from an artifact. */
export interface HistoryParentPointer {
  readonly compactionId: string;
  /** Present when the codec stores generations. */
  readonly generation?: number;
  /** Semantic revision of the parent, when the codec stores one. */
  readonly revision?: string;
}

/**
 * How a Host encodes lineage. The rules never assume where: a codec may read a
 * marker on the first record, or a catalog the listed archives carry. The
 * generation of a history is its chain length under the codec. Every compaction
 * advances the generation and archives its pre-image, as the harness rules
 * require; a codec only encodes and decodes the parent pointer.
 */
export interface HistoryLineageCodec<TEntry extends HistoryArchiveEntry = HistoryArchiveEntry> {
  /** Generation stored on the active records, when the codec stores generations. */
  storedGeneration?(records: readonly CanonicalHistoryRecord[]): number;
  /**
   * Parent of `records`, or undefined at the root. `generation` is what the
   * artifact claims when the codec stores generations; `archives` is the listing.
   */
  parentOf(
    records: readonly CanonicalHistoryRecord[],
    generation: number | undefined,
    archives: readonly TEntry[],
  ): HistoryParentPointer | undefined;
  /** The listing entry of `archive` once the Host has written it. */
  archiveEntry(archive: HistoryArchive): TEntry;
}

/** One `msg-user-v1-` identity in record order; no fingerprint when it is not on a user message. */
export interface ExternalUserOccurrence {
  readonly messageId: string;
  readonly fingerprint?: string;
}

/**
 * Lightweight summary produced by streaming one archive record-by-record without
 * retaining multi-megabyte intermediate tool/assistant message payloads in memory.
 */
export interface ScannedHistoryArchive {
  readonly revision: string;
  /** First canonical record (0 or 1 element) so `codec.parentOf` can decode parent pointers. */
  readonly headRecords: readonly CanonicalHistoryRecord[];
  /** Envelope identities in canonical record order, without message payloads. */
  readonly records: readonly HistoryRecordIdentity[];
  /** External user identities in canonical record order, fingerprinted identically to `verifyHistoryLineage`. */
  readonly users: readonly ExternalUserOccurrence[];
}

export interface HistoryArchiveScanner {
  push(record: CanonicalHistoryRecord): void;
  finish(): ScannedHistoryArchive;
}

/**
 * Builds a single-pass archive summary scanner: feed each decoded canonical record
 * via `push(record)` and immediately drop its message body; `finish()` yields the
 * exact semantic revision, leading record, envelope identities, and external-user
 * fingerprints required by `verifyHistoryLineage` and `indexHistoryLineage`.
 */
export function createHistoryArchiveScanner(): HistoryArchiveScanner {
  const hasher = createIncrementalHistoryHasher();
  let first: CanonicalHistoryRecord | undefined;
  const records: HistoryRecordIdentity[] = [];
  const users: ExternalUserOccurrence[] = [];
  return {
    push(record) {
      if (first === undefined) first = record;
      hasher.push(record);
      records.push({ message_id: record.message_id, turn_id: record.turn_id });
      for (const occurrence of externalUsers([record])) {
        users.push(occurrence);
      }
    },
    finish() {
      return {
        revision: hasher.digest(),
        headRecords: first ? [first] : EMPTY_RECORDS,
        records,
        users,
      };
    },
  };
}

export interface HistoryLineageSource<TEntry extends HistoryArchiveEntry> {
  readonly active: readonly CanonicalHistoryRecord[];
  readonly codec: HistoryLineageCodec<TEntry>;
  /** Every stored archive, reachable or not. */
  listArchives(): Promise<readonly TEntry[]>;
  readArchive(entry: TEntry): Promise<readonly CanonicalHistoryRecord[]>;
  /**
   * Optional O(single-record) streaming scan used by `verifyHistoryLineage` and
   * `indexHistoryLineage` so large multi-image snapshots are never materialized as
   * full record arrays when only lineage verification or message indexing is needed.
   */
  scanArchive?(entry: TEntry): Promise<ScannedHistoryArchive>;
  /**
   * Semantic revision the Host already verified for the records `readArchive` just returned
   * for `entry` (for example while streaming the file), or undefined to hash them here. A Host
   * returns a revision only when it compared it to the pointer's own revision.
   */
  verifiedRevision?(entry: TEntry): string | undefined;
}

export interface HistoryLineageLink<TEntry> {
  readonly entry: TEntry;
  /** Position in the chain: the oldest archive is generation 0. */
  readonly generation: number;
  readonly records: readonly CanonicalHistoryRecord[];
  /** Semantic revision computed from `records`. */
  readonly revision: string;
}

export interface HistoryLineage<TEntry> {
  /** Chain length: an active history without a parent is generation 0. */
  readonly activeGeneration: number;
  /** Reachable archives, oldest first. */
  readonly chain: readonly HistoryLineageLink<TEntry>[];
  /** Listed archives the chain does not reach, in listing order. */
  readonly orphans: readonly TEntry[];
}

/** A lineage without archive records: what placing or verifying a write needs. */
export interface VerifiedHistoryLineage<TEntry> {
  readonly activeGeneration: number;
  /** Reachable archives, oldest first, each with the revision computed from its records. */
  readonly chain: readonly Omit<HistoryLineageLink<TEntry>, 'records'>[];
  readonly orphans: readonly TEntry[];
}

/** One archive reduced to its envelope identities while streaming the chain. */
export interface IndexedHistoryLineageLink<TEntry> {
  readonly entry: TEntry;
  /** Position in the chain: the oldest archive is generation 0. */
  readonly generation: number;
  /** Semantic revision computed from the archive records. */
  readonly revision: string;
  /** Message id of the compaction summary leading the archive, if any. */
  readonly summaryId?: string;
  /** Envelope identities in record order, without message payloads. */
  readonly records: readonly HistoryRecordIdentity[];
}

/**
 * A lineage whose archives carry only envelope identities: Rewind, Fork, Turn
 * retraction and share anchor lookups locate boundaries without holding more
 * than one archive in memory at a time.
 */
export interface IndexedHistoryLineage<TEntry> {
  readonly activeGeneration: number;
  readonly chain: readonly IndexedHistoryLineageLink<TEntry>[];
  readonly orphans: readonly TEntry[];
}

/** Internal indexed link retaining external user fingerprints for stage-time checks. */
export interface VerifiedIndexedLineageLink<TEntry> extends IndexedHistoryLineageLink<TEntry> {
  readonly users: readonly ExternalUserOccurrence[];
}

export interface VerifiedIndexedLineage<TEntry> {
  readonly activeGeneration: number;
  readonly chain: readonly VerifiedIndexedLineageLink<TEntry>[];
  readonly orphans: readonly TEntry[];
}

type ReadLink<TEntry> = Omit<HistoryLineageLink<TEntry>, 'generation'>;

interface ScannedLink<TEntry> {
  readonly entry: TEntry;
  readonly revision: string;
  readonly headRecords: readonly CanonicalHistoryRecord[];
  readonly records: readonly HistoryRecordIdentity[];
  readonly users: readonly ExternalUserOccurrence[];
}

interface LineageIdentities {
  readonly generation: number;
  readonly users: Iterable<ExternalUserOccurrence>;
}

/**
 * Walks parent pointers from the active history. Each parent must be listed,
 * plain, reached once and match the revision its pointer stores; external user
 * identities must keep their payload from one generation to the next.
 */
export async function resolveHistoryLineage<TEntry extends HistoryArchiveEntry>(
  source: HistoryLineageSource<TEntry>,
): Promise<HistoryLineage<TEntry>> {
  const walk = await walkHistoryLineage(source, (link) => link);
  const chain = walk.links.map((link, generation) => ({ ...link, generation }));
  validateExternalUserLineage(
    [...chain.map(({ records }) => records), source.active].map((records, generation) => ({
      generation,
      users: externalUsers(records),
    })),
  );
  return { activeGeneration: chain.length, chain, orphans: walk.orphans };
}

/**
 * Runs every check of `resolveHistoryLineage` with the same result and errors, but
 * drops each archive once its revision, parent pointer and external user identities
 * are read, so at most one archive is held at a time.
 */
export async function verifyHistoryLineage<TEntry extends HistoryArchiveEntry>(
  source: HistoryLineageSource<TEntry>,
): Promise<VerifiedHistoryLineage<TEntry>> {
  const verified = await scanVerifiedLineage(source, ({ entry, revision, users }) => ({
    entry,
    revision,
    users,
  }));
  return {
    activeGeneration: verified.links.length,
    chain: verified.links.map(({ entry, revision }, generation) => ({
      entry,
      generation,
      revision,
    })),
    orphans: verified.orphans,
  };
}

/**
 * Same streaming checks and O(1)-archive memory bound as `verifyHistoryLineage`,
 * additionally retaining each archive's envelope identities and leading summary id.
 */
export async function indexHistoryLineage<TEntry extends HistoryArchiveEntry>(
  source: HistoryLineageSource<TEntry>,
): Promise<IndexedHistoryLineage<TEntry>> {
  const indexed = await indexVerifiedHistoryLineage(source);
  return {
    activeGeneration: indexed.activeGeneration,
    chain: indexed.chain.map(({ users: _users, ...link }) => link),
    orphans: indexed.orphans,
  };
}

export async function indexVerifiedHistoryLineage<TEntry extends HistoryArchiveEntry>(
  source: HistoryLineageSource<TEntry>,
): Promise<VerifiedIndexedLineage<TEntry>> {
  const verified = await scanVerifiedLineage(
    source,
    ({ entry, revision, headRecords, records, users }) => {
      const first = headRecords[0];
      const summaryId = first?.message.role === 'compactionSummary' ? first.message_id : undefined;
      return {
        entry,
        revision,
        ...(summaryId === undefined ? {} : { summaryId }),
        records,
        users,
      };
    },
  );
  return {
    activeGeneration: verified.links.length,
    chain: verified.links.map((link, generation) => ({ ...link, generation })),
    orphans: verified.orphans,
  };
}

/**
 * Validates a staged active history and its already-verified ancestor chain
 * `0..generation - 1` with the exact lineage and external-user errors of
 * `resolveHistoryLineage`, without re-reading archive records.
 */
export function assertIndexedStagedLineage<TEntry extends HistoryArchiveEntry>(
  codec: HistoryLineageCodec<TEntry>,
  keptLinks: readonly VerifiedIndexedLineageLink<TEntry>[],
  archives: readonly Omit<HistoryArchive, 'records'>[],
  plan: { readonly generation: number; readonly active: readonly CanonicalHistoryRecord[] },
): void {
  assertSequentialArchives(keptLinks, archives, plan.generation);
  const entries = archives.map((archive) =>
    codec.archiveEntry({ ...archive, records: EMPTY_RECORDS }),
  );
  const claimed = codec.storedGeneration?.(plan.active);
  const pointer = codec.parentOf(plan.active, claimed, entries);
  verifyStagedParentLink(entries, archives, pointer, plan.generation);
  validateExternalUserLineage([
    ...keptLinks.map(({ users }, generation) => ({ generation, users })),
    { generation: plan.generation, users: externalUsers(plan.active) },
  ]);
}

function assertSequentialArchives<TEntry extends HistoryArchiveEntry>(
  keptLinks: readonly VerifiedIndexedLineageLink<TEntry>[],
  archives: readonly Omit<HistoryArchive, 'records'>[],
  generation: number,
): void {
  if (
    archives.length !== generation ||
    keptLinks.length !== generation ||
    archives.some((archive, index) => archive.generation !== index)
  ) {
    throw new Error('Staged canonical history generation is not reachable');
  }
}

function verifyStagedParentLink<TEntry extends HistoryArchiveEntry>(
  entries: readonly TEntry[],
  archives: readonly Omit<HistoryArchive, 'records'>[],
  pointer: HistoryParentPointer | undefined,
  generation: number,
): void {
  if (generation === 0) {
    if (pointer !== undefined) {
      throw new Error('Staged canonical history generation is not reachable');
    }
    return;
  }
  if (!pointer) throw new Error('Staged canonical history generation is not reachable');
  const entry = parentEntry(entries, pointer);
  if (entry.regular === false) throw new HistoryLineageError('unsafe-artifact');
  if (entry !== entries[generation - 1]) {
    throw new Error('Staged canonical history generation is not reachable');
  }
  const expectedArchive = archives[generation - 1];
  if (!expectedArchive) throw new Error('Staged canonical history generation is not reachable');
  assertPointerMatchesArchive(pointer, expectedArchive);
}

function assertPointerMatchesArchive(
  pointer: HistoryParentPointer,
  archive: Omit<HistoryArchive, 'records'>,
): void {
  if (pointer.generation !== undefined && pointer.generation !== archive.generation) {
    throw new HistoryLineageError('invalid-generation-marker');
  }
  if (pointer.revision !== undefined && pointer.revision !== archive.revision) {
    throw new HistoryLineageError('artifact-revision-mismatch');
  }
}

async function scanVerifiedLineage<
  TEntry extends HistoryArchiveEntry,
  TLink extends { readonly users: readonly ExternalUserOccurrence[] },
>(
  source: HistoryLineageSource<TEntry>,
  keep: (link: ScannedLink<TEntry>) => TLink,
): Promise<{ readonly links: readonly TLink[]; readonly orphans: readonly TEntry[] }> {
  const walk = source.scanArchive
    ? await walkScannedHistoryLineage(source, source.scanArchive, keep)
    : await walkHistoryLineage(source, ({ entry, revision, records }) =>
        keep({
          entry,
          revision,
          headRecords: records[0] ? [records[0]] : EMPTY_RECORDS,
          records: records.map(({ message_id, turn_id }) => ({ message_id, turn_id })),
          users: [...externalUsers(records)],
        }),
      );
  validateExternalUserLineage([
    ...walk.links.map(({ users }, generation) => ({ generation, users })),
    { generation: walk.links.length, users: externalUsers(source.active) },
  ]);
  return walk;
}

async function walkScannedHistoryLineage<TEntry extends HistoryArchiveEntry, TLink>(
  source: HistoryLineageSource<TEntry>,
  scanArchive: NonNullable<HistoryLineageSource<TEntry>['scanArchive']>,
  keep: (link: ScannedLink<TEntry>) => TLink,
): Promise<{ readonly links: readonly TLink[]; readonly orphans: readonly TEntry[] }> {
  const entries = await source.listArchives();
  const claimed = source.codec.storedGeneration?.(source.active);
  let pointer = source.codec.parentOf(source.active, claimed, entries);
  const reached = new Set<TEntry>();
  const links: TLink[] = [];
  while (pointer) {
    const entry = parentEntry(entries, pointer);
    if (entry.regular === false) throw new HistoryLineageError('unsafe-artifact');
    if (reached.has(entry)) throw new HistoryLineageError('invalid-generation-marker');
    reached.add(entry);
    let scanned: ScannedHistoryArchive | undefined = await scanArchive(entry);
    if (pointer.revision !== undefined && scanned.revision !== pointer.revision) {
      throw new HistoryLineageError('artifact-revision-mismatch');
    }
    links.unshift(keep({ entry, ...scanned }));
    pointer = source.codec.parentOf(scanned.headRecords, pointer.generation, entries);
    scanned = undefined;
  }
  return { links, orphans: entries.filter((entry) => !reached.has(entry)) };
}

/** Reachable parents oldest first, each reduced by `keep` before the next one is read. */
async function walkHistoryLineage<TEntry extends HistoryArchiveEntry, TLink>(
  source: HistoryLineageSource<TEntry>,
  keep: (link: ReadLink<TEntry>) => TLink,
): Promise<{ readonly links: readonly TLink[]; readonly orphans: readonly TEntry[] }> {
  const entries = await source.listArchives();
  const claimed = source.codec.storedGeneration?.(source.active);
  let pointer = source.codec.parentOf(source.active, claimed, entries);
  const reached = new Set<TEntry>();
  const links: TLink[] = [];
  while (pointer) {
    let link: ReadLink<TEntry> | undefined = await readReachableParent(
      source,
      entries,
      pointer,
      reached,
    );
    links.unshift(keep(link));
    pointer = source.codec.parentOf(link.records, pointer.generation, entries);
    link = undefined;
  }
  return { links, orphans: entries.filter((entry) => !reached.has(entry)) };
}

async function readReachableParent<TEntry extends HistoryArchiveEntry>(
  source: HistoryLineageSource<TEntry>,
  entries: readonly TEntry[],
  pointer: HistoryParentPointer,
  reached: Set<TEntry>,
): Promise<Omit<HistoryLineageLink<TEntry>, 'generation'>> {
  const entry = parentEntry(entries, pointer);
  if (entry.regular === false) throw new HistoryLineageError('unsafe-artifact');
  if (reached.has(entry)) throw new HistoryLineageError('invalid-generation-marker');
  reached.add(entry);
  const records = await source.readArchive(entry);
  const revision = source.verifiedRevision?.(entry) ?? semanticHistoryRevision(records);
  if (pointer.revision !== undefined && revision !== pointer.revision) {
    throw new HistoryLineageError('artifact-revision-mismatch');
  }
  return { entry, records, revision };
}

/** The first listed archive a parent pointer names; a missing parent fails closed. */
function parentEntry<TEntry extends HistoryArchiveEntry>(
  entries: readonly TEntry[],
  pointer: HistoryParentPointer,
): TEntry {
  const entry = entries.find((candidate) => pointerNames(pointer, candidate));
  if (!entry) throw new HistoryLineageError('parent-snapshot-missing');
  return entry;
}

/** True when `pointer` names `entry`: the same id, and the same generation where both store one. */
export function pointerNames(pointer: HistoryParentPointer, entry: HistoryArchiveEntry): boolean {
  return (
    entry.compactionId === pointer.compactionId &&
    (pointer.generation === undefined ||
      entry.generation === undefined ||
      entry.generation === pointer.generation)
  );
}

/**
 * A user message keeps its `msg-user-v1-` identity across compaction generations.
 * Every occurrence must be a user message, and a repeated occurrence must carry the
 * same payload in the next generation; otherwise the reachable chain is corrupt.
 */
function validateExternalUserLineage(artifacts: readonly LineageIdentities[]): void {
  const lineage = new Map<
    string,
    { readonly fingerprint: string; readonly lastGeneration: number }
  >();
  for (const artifact of artifacts) {
    for (const { messageId, fingerprint } of artifact.users) {
      if (fingerprint === undefined) {
        throw new HistoryLineageError('external-user-lineage-conflict');
      }
      const previous = lineage.get(messageId);
      if (
        previous &&
        (previous.fingerprint !== fingerprint ||
          previous.lastGeneration + 1 !== artifact.generation)
      ) {
        throw new HistoryLineageError('external-user-lineage-conflict');
      }
      lineage.set(messageId, { fingerprint, lastGeneration: artifact.generation });
    }
  }
}

/** Extracts the external-user lineage occurrence for a single canonical record, if applicable. */
export function externalUserOccurrence(
  record: CanonicalHistoryRecord,
): ExternalUserOccurrence | undefined {
  if (!EXTERNAL_USER_ID.test(record.message_id)) return undefined;
  return record.message.role === 'user'
    ? {
        messageId: record.message_id,
        fingerprint: semanticHistoryRevision([withoutHistoryArtifact(record)]),
      }
    : { messageId: record.message_id };
}

/** External user identities of `records` in order, fingerprinted lazily as the check reaches them. */
function* externalUsers(
  records: readonly CanonicalHistoryRecord[],
): Generator<ExternalUserOccurrence, void, undefined> {
  for (const record of records) {
    const occurrence = externalUserOccurrence(record);
    if (occurrence) yield occurrence;
  }
}

export interface HistoryMessageLocation {
  readonly generation: number;
  readonly index: number;
  readonly record: HistoryRecord;
  /** True when the message lives in an archive rather than the active history. */
  readonly archived: boolean;
}

export interface IndexedHistoryMessageLocation {
  readonly generation: number;
  readonly index: number;
  /** True when the message lives in an archive rather than the active history. */
  readonly archived: boolean;
}

/**
 * Locates an anchor for share continuation: the active history first, then the
 * archives oldest first. A duplicate identity in a searched artifact fails closed.
 */
export function locateHistoryMessage(
  source: HistoryMutationSource,
  messageId: string,
): HistoryMessageLocation {
  const artifacts = [
    { generation: source.activeGeneration, records: source.active, archived: false },
    ...[...source.snapshots]
      .sort((left, right) => left.generation - right.generation)
      .map(({ generation, records }) => ({ generation, records, archived: true })),
  ];
  for (const artifact of artifacts) {
    const index = uniqueIndex(artifact.records, messageId);
    const record = artifact.records[index];
    if (record) {
      return { generation: artifact.generation, index, record, archived: artifact.archived };
    }
  }
  return boundaryNotFound(messageId);
}

/** Same lookup and duplicate-id check as `locateHistoryMessage` over indexed archives. */
export function locateIndexedHistoryMessage(
  source: {
    readonly activeGeneration: number;
    readonly active: readonly Pick<HistoryRecord, 'message_id'>[];
    readonly snapshots: readonly {
      readonly generation: number;
      readonly records: readonly Pick<HistoryRecord, 'message_id'>[];
    }[];
  },
  messageId: string,
): IndexedHistoryMessageLocation {
  const artifacts = [
    { generation: source.activeGeneration, records: source.active, archived: false },
    ...[...source.snapshots]
      .sort((left, right) => left.generation - right.generation)
      .map(({ generation, records }) => ({ generation, records, archived: true })),
  ];
  for (const artifact of artifacts) {
    const index = uniqueIndex(artifact.records, messageId);
    if (index >= 0) {
      return { generation: artifact.generation, index, archived: artifact.archived };
    }
  }
  return boundaryNotFound(messageId);
}

function uniqueIndex(
  records: readonly Pick<HistoryRecord, 'message_id'>[],
  messageId: string,
): number {
  const identities = new Set<string>();
  let found = -1;
  records.forEach((record, index) => {
    if (identities.has(record.message_id)) {
      throw new HistoryMutationError(
        'identity-conflict',
        `duplicate message id ${record.message_id}`,
      );
    }
    identities.add(record.message_id);
    if (record.message_id === messageId) found = index;
  });
  return found;
}
