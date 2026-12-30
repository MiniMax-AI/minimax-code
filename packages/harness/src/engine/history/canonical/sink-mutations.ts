import type {
  HistoryForkStageRequest,
  HistoryMutationPort,
  HistoryMutationSource,
  HistoryPublication,
  HistoryRewindStageRequest,
  HistorySnapshot,
  IndexedHistoryForkStageRequest,
  IndexedHistoryMutationSource,
  IndexedHistoryRewindStageRequest,
  StagedHistoryMutation,
  StagedHistoryRewind,
} from '../../contracts.js';
import { HistoryMutationError } from '../history-mutation-error.js';
import { bindIndexedPortMethod } from '../history-records.js';
import { leadingSummaryId, linkHistoryArchives } from './archive-plan.js';
import { semanticHistoryRevision, type CanonicalHistoryRecord } from './canonical-record.js';
import {
  assertIndexedStagedLineage,
  HistoryLineageError,
  historyMutationErrorOf,
  indexVerifiedHistoryLineage,
  resolveHistoryLineage,
  verifyHistoryLineage,
  type HistoryArchive,
  type HistoryArchiveEntry,
  type HistoryLineage,
  type HistoryLineageCodec,
  type HistoryLineageLink,
  type HistoryLineageSource,
  type VerifiedHistoryLineage,
  type VerifiedIndexedLineage,
  type VerifiedIndexedLineageLink,
} from './history-lineage.js';
import type {
  CanonicalHistoryRewindArchive,
  CanonicalHistoryRewindStage,
  CanonicalHistorySink,
} from './sink-contract.js';

const EMPTY_RECORDS: readonly CanonicalHistoryRecord[] = Object.freeze([]);

/** A reachable archive as the History mutations read it. */
export interface SinkHistorySnapshot extends HistorySnapshot {
  readonly records: readonly CanonicalHistoryRecord[];
  readonly compactionId: string;
  /** Semantic revision of `records`. */
  readonly revision: string;
}

export interface SinkHistorySource extends HistoryMutationSource {
  readonly active: readonly CanonicalHistoryRecord[];
  readonly snapshots: readonly SinkHistorySnapshot[];
}

export interface SinkStagedRewind extends StagedHistoryRewind {
  readonly active: readonly CanonicalHistoryRecord[];
  readonly snapshots: readonly SinkHistorySnapshot[];
}

/** The harness History mutation port over a sink; every stage resumes by operation id. */
export interface SinkHistoryMutations extends HistoryMutationPort {
  read(sessionId: string): Promise<SinkHistorySource>;
  readIndexed(sessionId: string): Promise<IndexedHistoryMutationSource>;
  stageRewind(request: HistoryRewindStageRequest): Promise<SinkStagedRewind>;
  stageIndexedRewind(request: IndexedHistoryRewindStageRequest): Promise<SinkStagedRewind>;
  resumeRewind(input: {
    readonly sessionId: string;
    readonly operationId: string;
  }): Promise<SinkStagedRewind | undefined>;
}

interface ExpectedPublication {
  readonly generation: number;
  readonly archives: readonly CanonicalHistoryRewindArchive[];
}

interface CachedIndexedLineage<TEntry extends HistoryArchiveEntry> {
  readonly sessionId: string;
  readonly revision: string;
  readonly lineage: VerifiedIndexedLineage<TEntry>;
}

export type IndexedLineageCache<TEntry extends HistoryArchiveEntry> = WeakMap<
  object,
  CachedIndexedLineage<TEntry>
>;

/**
 * Rewind and Fork publish a staged chain as one sink commit; the stage stays as
 * the operation receipt, so a repeated publication reaches the same history.
 */
export function createSinkHistoryMutations<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
): SinkHistoryMutations {
  const indexedCache: IndexedLineageCache<TEntry> = new WeakMap();
  const read = (sessionId: string) => readSinkHistory(sink, sessionId);
  const stageRewindFn = (request: HistoryRewindStageRequest) => stageRewind(sink, request);
  const stageForkFn = (request: HistoryForkStageRequest) => stageFork(sink, request);
  return {
    read,
    readIndexed: bindIndexedPortMethod(
      (sessionId: string) => readIndexedSinkHistory(sink, sessionId, indexedCache),
      read,
    ),
    stageRewind: stageRewindFn,
    stageIndexedRewind: bindIndexedPortMethod(
      (request: IndexedHistoryRewindStageRequest) =>
        stageIndexedRewind(sink, request, indexedCache),
      stageRewindFn,
    ),
    resumeRewind: async ({ sessionId, operationId }) => {
      const stage = await sink.loadRewindStage(sessionId, operationId);
      if (!stage) return undefined;
      assertStageIntegrity(stage);
      return rewindHandle(sink, sessionId, stage);
    },
    stageFork: stageForkFn,
    ...(sink.supportsArchiveStream === true
      ? {
          stageIndexedFork: bindIndexedPortMethod(
            (request: IndexedHistoryForkStageRequest) =>
              stageIndexedFork(sink, request, indexedCache),
            stageForkFn,
          ),
        }
      : {}),
  };
}

/** The active history and its reachable chain; a corrupt chain fails classified. */
async function readSinkHistory<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
): Promise<SinkHistorySource> {
  try {
    const head = await sink.readActive(sessionId);
    const lineage = await sinkLineage(sink, sessionId, head.records);
    return {
      activeGeneration: lineage.activeGeneration,
      active: head.records,
      snapshots: lineage.chain.map(linkSnapshot),
      revision: head.revision,
    };
  } catch (error) {
    throw historyMutationErrorOf(error);
  }
}

/**
 * Streams the Session lineage one archive at a time and attaches a one-shot
 * WeakMap token so the paired `stageIndexed*` call reuses the verified chain
 * without retaining unconsumed entries across preflight or failed calls.
 */
export async function readIndexedSinkHistory<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  cache?: IndexedLineageCache<TEntry>,
): Promise<IndexedHistoryMutationSource> {
  try {
    const head = await sink.readActive(sessionId);
    const lineage = await indexVerifiedHistoryLineage(lineageSource(sink, sessionId, head.records));
    const lineageToken = {};
    cache?.set(lineageToken, { sessionId, revision: head.revision, lineage });
    return {
      activeGeneration: lineage.activeGeneration,
      active: head.records,
      revision: head.revision,
      lineageToken,
      snapshots: lineage.chain.map((link) => ({
        generation: link.generation,
        records: link.records,
        readRecords: () => readVerifiedSinkArchive(sink, sessionId, link),
      })),
    };
  } catch (error) {
    throw historyMutationErrorOf(error);
  }
}

async function readVerifiedSinkArchive<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  link: Pick<VerifiedIndexedLineageLink<TEntry>, 'entry' | 'revision'>,
): Promise<readonly CanonicalHistoryRecord[]> {
  try {
    const records = await sink.readArchive(sessionId, link.entry);
    if (semanticHistoryRevision(records) !== link.revision) {
      throw new HistoryLineageError('artifact-revision-mismatch');
    }
    return records;
  } catch (error) {
    throw historyMutationErrorOf(error);
  }
}

async function resolveIndexedSourceLineage<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  lineageToken: object | undefined,
  cache?: IndexedLineageCache<TEntry>,
): Promise<VerifiedIndexedLineage<TEntry>> {
  const cached = lineageToken ? cache?.get(lineageToken) : undefined;
  if (lineageToken) cache?.delete(lineageToken);
  const current = await sink.readActive(sessionId);
  if (cached && cached.sessionId === sessionId && cached.revision === current.revision) {
    return cached.lineage;
  }
  return indexVerifiedHistoryLineage(lineageSource(sink, sessionId, current.records));
}

function sinkLineage<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  active: readonly CanonicalHistoryRecord[],
): Promise<HistoryLineage<TEntry>> {
  return resolveHistoryLineage(lineageSource(sink, sessionId, active));
}

/** `sinkLineage` without archive records: the same checks, one archive in memory at a time. */
export function verifySinkLineage<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  active: readonly CanonicalHistoryRecord[],
): Promise<VerifiedHistoryLineage<TEntry>> {
  return verifyHistoryLineage(lineageSource(sink, sessionId, active));
}

function lineageSource<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  active: readonly CanonicalHistoryRecord[],
): HistoryLineageSource<TEntry> {
  const scan = sink.scanArchive;
  return {
    active,
    codec: sink.codec,
    listArchives: () => sink.listArchives(sessionId),
    readArchive: (entry) => sink.readArchive(sessionId, entry),
    ...(scan ? { scanArchive: (entry: TEntry) => scan.call(sink, sessionId, entry) } : {}),
  };
}

/** Stores a Rewind whose snapshots are the source chain up to `generation`. */
async function stageRewind<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  request: HistoryRewindStageRequest,
): Promise<SinkStagedRewind> {
  const archives = await stagedChain(sink, request.sessionId, request);
  const stage: CanonicalHistoryRewindStage = {
    operationId: request.operationId,
    sourceRevision: request.expectedRevision,
    sourceGeneration: request.sourceGeneration,
    generation: request.generation,
    active: request.active,
    archives,
    ...(request.operationData === undefined ? {} : { operationData: request.operationData }),
  };
  await sink.saveRewindStage(request.sessionId, stage);
  return rewindHandle(sink, request.sessionId, stage);
}

/**
 * Stages a Rewind without materializing archive payloads: ancestor archives
 * `0..generation - 1` are already stored in `sessionId`, so only their verified
 * metadata is recorded on the stage.
 */
export async function stageIndexedRewind<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  request: IndexedHistoryRewindStageRequest,
  cache?: IndexedLineageCache<TEntry>,
): Promise<SinkStagedRewind> {
  const { archives } = await stagedIndexedChain(sink, request.sessionId, request, cache);
  const stage: CanonicalHistoryRewindStage = {
    operationId: request.operationId,
    sourceRevision: request.expectedRevision,
    sourceGeneration: request.sourceGeneration,
    generation: request.generation,
    active: request.active,
    archives,
    ...(request.operationData === undefined ? {} : { operationData: request.operationData }),
  };
  await sink.saveRewindStage(request.sessionId, stage);
  return rewindHandle(sink, request.sessionId, stage);
}

async function stageFork<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  request: HistoryForkStageRequest,
): Promise<StagedHistoryMutation> {
  const archives = await stagedChain(sink, request.sourceSessionId, request);
  let publication: HistoryPublication | undefined;
  return {
    publish: async () => {
      publication ??= await publishFork(sink, request, archives);
      return publication;
    },
  };
}

async function stageIndexedFork<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  request: IndexedHistoryForkStageRequest,
  cache?: IndexedLineageCache<TEntry>,
): Promise<StagedHistoryMutation> {
  const { keptLinks, archives } = await stagedIndexedChain(
    sink,
    request.sourceSessionId,
    request,
    cache,
  );
  let publication: HistoryPublication | undefined;
  return {
    publish: async () => {
      publication ??= await publishIndexedFork(sink, request, keptLinks, archives);
      return publication;
    },
  };
}

/**
 * Validates a staged plan against the source chain: each snapshot must be the
 * source archive of its generation, and the staged active history must reach
 * exactly those archives once they are listed, at the planned generation.
 */
async function stagedChain<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sourceSessionId: string,
  plan: {
    readonly generation: number;
    readonly active: readonly CanonicalHistoryRecord[];
    readonly snapshots: readonly HistorySnapshot[];
  },
): Promise<readonly HistoryArchive[]> {
  validateStagePlan(plan.generation, plan.snapshots);
  const source = await sink.readActive(sourceSessionId);
  const lineage = await sinkLineage(sink, sourceSessionId, source.records);
  const links = [...plan.snapshots]
    .sort((left, right) => left.generation - right.generation)
    .map((snapshot) => sourceLink(lineage, snapshot));
  const archives = linkHistoryArchives(
    links.map((link) => ({
      generation: link.generation,
      compactionId: link.entry.compactionId,
      records: link.records,
      revision: link.revision,
    })),
    plan.active,
  );
  await assertStagedReachable(sink.codec, archives, plan);
  return archives;
}

async function stagedIndexedChain<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sourceSessionId: string,
  plan: {
    readonly generation: number;
    readonly active: readonly CanonicalHistoryRecord[];
    readonly snapshots: readonly Pick<HistorySnapshot, 'generation'>[];
    readonly lineageToken?: object;
  },
  cache?: IndexedLineageCache<TEntry>,
): Promise<{
  readonly keptLinks: readonly VerifiedIndexedLineageLink<TEntry>[];
  readonly archives: readonly CanonicalHistoryRewindArchive[];
}> {
  validateStagePlan(plan.generation, plan.snapshots);
  const lineage = await resolveIndexedSourceLineage(
    sink,
    sourceSessionId,
    plan.lineageToken,
    cache,
  );
  const keptLinks = [...plan.snapshots]
    .sort((left, right) => left.generation - right.generation)
    .map((snapshot) => indexedSourceLink(lineage, snapshot.generation));
  const archives = indexedArchiveDescriptors(keptLinks, plan.active);
  assertIndexedStagedLineage(sink.codec, keptLinks, archives, plan);
  return { keptLinks, archives };
}

function indexedSourceLink<TEntry extends HistoryArchiveEntry>(
  lineage: VerifiedIndexedLineage<TEntry>,
  generation: number,
): VerifiedIndexedLineageLink<TEntry> {
  const link = lineage.chain.find((candidate) => candidate.generation === generation);
  if (!link) {
    throw new Error(`Invalid canonical snapshot identity: g${String(generation)}`);
  }
  return link;
}

function indexedArchiveDescriptors<TEntry extends HistoryArchiveEntry>(
  links: readonly VerifiedIndexedLineageLink<TEntry>[],
  active: readonly CanonicalHistoryRecord[],
): CanonicalHistoryRewindArchive[] {
  const activeSummaryId = leadingSummaryId(active);
  return links.map((link, index) => {
    const successorSummaryId =
      index + 1 < links.length ? links[index + 1]?.summaryId : activeSummaryId;
    return {
      generation: link.generation,
      compactionId: link.entry.compactionId,
      revision: link.revision,
      ...(link.summaryId === undefined ? {} : { summaryId: link.summaryId }),
      ...(successorSummaryId === undefined ? {} : { successorSummaryId }),
    };
  });
}

function sourceLink<TEntry>(
  lineage: HistoryLineage<TEntry>,
  snapshot: HistorySnapshot,
): HistoryLineageLink<TEntry> {
  const link = lineage.chain.find(({ generation }) => generation === snapshot.generation);
  if (!link) {
    throw new Error(`Invalid canonical snapshot identity: g${String(snapshot.generation)}`);
  }
  if (semanticHistoryRevision(snapshot.records) !== link.revision) {
    throw new Error(`Canonical snapshot revision mismatch: g${String(snapshot.generation)}`);
  }
  return link;
}

async function assertStagedReachable<TEntry extends HistoryArchiveEntry>(
  codec: HistoryLineageCodec<TEntry>,
  archives: readonly HistoryArchive[],
  plan: { readonly generation: number; readonly active: readonly CanonicalHistoryRecord[] },
): Promise<void> {
  const entries = archives.map((archive) => codec.archiveEntry(archive));
  const records = new Map(entries.map((entry, index) => [entry, archives[index]?.records ?? []]));
  const verified = new Map(entries.map((entry, index) => [entry, archives[index]?.revision]));
  const staged = await resolveHistoryLineage({
    active: plan.active,
    codec,
    listArchives: async () => entries,
    readArchive: async (entry) => records.get(entry) ?? [],
    verifiedRevision: (entry) => verified.get(entry),
  });
  if (staged.orphans.length > 0 || staged.activeGeneration !== plan.generation) {
    throw new Error('Staged canonical history generation is not reachable');
  }
}

function validateStagePlan(
  generation: number,
  snapshots: readonly Pick<HistorySnapshot, 'generation'>[],
): void {
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new Error('Invalid history generation');
  }
  if (new Set(snapshots.map((snapshot) => snapshot.generation)).size !== snapshots.length) {
    throw new Error('Duplicate snapshot generation');
  }
}

/** A loaded stage must still hold the chain it was validated with. */
function assertStageIntegrity(stage: CanonicalHistoryRewindStage): void {
  validateStagePlan(stage.generation, stage.archives);
  stage.archives.forEach((archive, index) => {
    if (
      archive.records !== undefined &&
      semanticHistoryRevision(archive.records) !== archive.revision
    ) {
      throw new Error(`Canonical snapshot revision mismatch: g${String(archive.generation)}`);
    }
    if (archive.generation !== index) {
      throw new Error('Staged canonical history generation is not reachable');
    }
  });
  if (stage.archives.length !== stage.generation) {
    throw new Error('Staged canonical history generation is not reachable');
  }
}

function rewindHandle<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  stage: CanonicalHistoryRewindStage,
): SinkStagedRewind {
  let publication: HistoryPublication | undefined;
  return {
    ...(stage.sourceGeneration === undefined ? {} : { sourceGeneration: stage.sourceGeneration }),
    generation: stage.generation,
    active: stage.active,
    snapshots: stage.archives.map(archiveSnapshot),
    sourceRevision: stage.sourceRevision,
    ...(stage.operationData === undefined ? {} : { operationData: stage.operationData }),
    publish: async (options) => {
      publication ??= await publishRewind(sink, sessionId, stage, options?.allowRevisionChange);
      return publication;
    },
  };
}

async function publishRewind<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  stage: CanonicalHistoryRewindStage,
  allowRevisionChange: true | undefined,
): Promise<HistoryPublication> {
  const current = await sink.readActive(sessionId);
  const changed = !sameRecords(current.records, stage.active);
  if (allowRevisionChange !== true && current.revision !== stage.sourceRevision && changed) {
    throw new HistoryMutationError(
      'revision-conflict',
      'Canonical history revision changed before Rewind publication',
    );
  }
  if (changed) {
    await sink.commit(sessionId, {
      expectedRevision: current.revision,
      active: stage.active,
      archives: materializeCommitArchives(stage.archives),
    });
  }
  return verifyPublished(sink, sessionId, stage);
}

function materializeCommitArchives(
  archives: readonly CanonicalHistoryRewindArchive[],
): readonly HistoryArchive[] {
  if (archives.length === 0 || archives.some((archive) => archive.records === undefined)) {
    return [];
  }
  return archives.flatMap((archive) =>
    archive.records === undefined ? [] : [{ ...archive, records: archive.records }],
  );
}

async function publishFork<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  request: HistoryForkStageRequest,
  archives: readonly HistoryArchive[],
): Promise<HistoryPublication> {
  const target = await assertEmptyOrMatchingForkTarget(sink, request);
  if (target.changed) {
    await sink.commit(request.targetSessionId, {
      expectedRevision: target.revision,
      active: request.active,
      archives,
    });
  }
  return verifyPublished(sink, request.targetSessionId, {
    generation: request.generation,
    archives,
  });
}

async function publishIndexedFork<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  request: IndexedHistoryForkStageRequest,
  keptLinks: readonly VerifiedIndexedLineageLink<TEntry>[],
  archives: readonly CanonicalHistoryRewindArchive[],
): Promise<HistoryPublication> {
  const target = await assertEmptyOrMatchingForkTarget(sink, request);
  if (target.changed) {
    await sink.commit(request.targetSessionId, {
      expectedRevision: target.revision,
      active: request.active,
      archives: [],
      ...(keptLinks.length > 0
        ? {
            archiveStream: () =>
              streamSourceArchives(sink, request.sourceSessionId, keptLinks, archives),
          }
        : {}),
    });
  }
  return verifyPublished(sink, request.targetSessionId, {
    generation: request.generation,
    archives,
  });
}

async function assertEmptyOrMatchingForkTarget<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  request: Pick<IndexedHistoryForkStageRequest, 'targetSessionId' | 'active'>,
): Promise<{ readonly revision: string; readonly changed: boolean }> {
  const target = await sink.readActive(request.targetSessionId);
  const changed = !sameRecords(target.records, request.active);
  if (changed && target.records.length > 0) {
    throw new Error('Fork target canonical history already contains a different revision');
  }
  return { revision: target.revision, changed };
}

async function* streamSourceArchives<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sourceSessionId: string,
  links: readonly VerifiedIndexedLineageLink<TEntry>[],
  descriptors: readonly CanonicalHistoryRewindArchive[],
): AsyncGenerator<HistoryArchive, void, undefined> {
  for (let index = 0; index < links.length; index += 1) {
    const link = links[index];
    const descriptor = descriptors[index];
    if (!link || !descriptor) continue;
    let archive: HistoryArchive | undefined = {
      ...descriptor,
      records: await readVerifiedSinkArchive(sink, sourceSessionId, link),
    };
    yield archive;
    archive = undefined;
  }
}

/**
 * The published active history must reach the expected chain. Archives it no
 * longer reaches go to the Host for best-effort removal.
 */
async function verifyPublished<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  expected: ExpectedPublication,
): Promise<HistoryPublication> {
  const head = await sink.readActive(sessionId);
  const lineage = await verifySinkLineage(sink, sessionId, head.records);
  if (
    lineage.activeGeneration !== expected.generation ||
    lineage.chain.some((link, index) => link.revision !== expected.archives[index]?.revision)
  ) {
    throw new Error('Published canonical history generation is not reachable');
  }
  await deleteArchivesBestEffort(sink, sessionId, lineage.orphans);
  return { revision: head.revision };
}

async function deleteArchivesBestEffort<TEntry extends HistoryArchiveEntry>(
  sink: CanonicalHistorySink<TEntry>,
  sessionId: string,
  entries: readonly TEntry[],
): Promise<void> {
  if (entries.length === 0 || !sink.deleteArchives) return;
  try {
    await sink.deleteArchives(sessionId, entries);
  } catch {
    // An unreachable archive is never read; removal failure cannot affect the history.
  }
}

export function sameRecords(
  left: readonly CanonicalHistoryRecord[],
  right: readonly CanonicalHistoryRecord[],
): boolean {
  return semanticHistoryRevision(left) === semanticHistoryRevision(right);
}

function linkSnapshot<TEntry extends HistoryArchiveEntry>(
  link: HistoryLineageLink<TEntry>,
): SinkHistorySnapshot {
  return {
    generation: link.generation,
    records: link.records,
    compactionId: link.entry.compactionId,
    revision: link.revision,
  };
}

function archiveSnapshot(archive: CanonicalHistoryRewindArchive): SinkHistorySnapshot {
  return {
    generation: archive.generation,
    records: archive.records ?? EMPTY_RECORDS,
    compactionId: archive.compactionId,
    revision: archive.revision,
  };
}
