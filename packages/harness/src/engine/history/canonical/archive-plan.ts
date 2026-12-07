import {
  semanticHistoryRevision,
  type CanonicalHistoryRecord,
  type HistoryArtifactProducer,
  type HistoryGenerationMarker,
} from './canonical-record.js';
import { planCompactionRecords, type CanonicalCompactionChange } from './compaction-records.js';
import {
  markHistoryArtifact,
  replacementArchiveId,
  safeCompactionId,
} from './generation-marker.js';
import {
  HistoryLineageError,
  pointerNames,
  type HistoryArchive,
  type HistoryArchiveEntry,
  type HistoryLineageCodec,
} from './history-lineage.js';
import {
  assertAppendIdentityBoundary,
  dropReplayedAppends,
  planAppendRecords,
  planReplacementRecords,
  type CanonicalRecordChange,
} from './record-identity.js';

export interface CanonicalCompactionPlan {
  /** The active history archived under its current generation. */
  readonly archive: HistoryArchive;
  /** The replacement; its first record carries the next generation marker. */
  readonly active: readonly CanonicalHistoryRecord[];
  /** Generation the marker records; `placeCompaction` reads where a codec places it. */
  readonly generation: number;
  readonly producedBy: HistoryArtifactProducer;
}

/** Where a compaction replacement sits: one generation past its pre-image. */
export interface CompactionPlacement {
  /** Chain length of the replacement under the codec. */
  readonly generation: number;
  /** The pre-image, written before the active switch. */
  readonly archives: readonly HistoryArchive[];
}

/** The archives stored with the current active history. */
export interface CurrentHistoryLineage<TEntry> {
  /** Every stored archive, reachable or not. */
  readonly entries: readonly TEntry[];
}

export interface CanonicalReplacementPlan {
  /** Present when the change carries `metadata.replacementId`; same generation, off the chain. */
  readonly archive?: HistoryArchive;
  readonly active: readonly CanonicalHistoryRecord[];
}

/** Message id of a compaction summary on the first record, if any. */
export function leadingSummaryId(records: readonly CanonicalHistoryRecord[]): string | undefined {
  const first = records[0];
  return first?.message.role === 'compactionSummary' ? first.message_id : undefined;
}

export function historyArchive(input: {
  readonly generation: number;
  readonly compactionId: string;
  readonly records: readonly CanonicalHistoryRecord[];
  readonly successor?: readonly CanonicalHistoryRecord[];
  /** Semantic revision of `records` when the caller already computed it. */
  readonly revision?: string;
}): HistoryArchive {
  const summaryId = leadingSummaryId(input.records);
  const successorSummaryId = input.successor ? leadingSummaryId(input.successor) : undefined;
  return {
    generation: input.generation,
    compactionId: input.compactionId,
    records: input.records,
    revision: input.revision ?? semanticHistoryRevision(input.records),
    ...(summaryId === undefined ? {} : { summaryId }),
    ...(successorSummaryId === undefined ? {} : { successorSummaryId }),
  };
}

/** Links each archive of a chain, oldest first, to the history that replaced it. */
export function linkHistoryArchives(
  chain: readonly Pick<HistoryArchive, 'generation' | 'compactionId' | 'records'>[],
  active: readonly CanonicalHistoryRecord[],
): HistoryArchive[] {
  return chain.map((archive, index) =>
    historyArchive({ ...archive, successor: chain[index + 1]?.records ?? active }),
  );
}

/**
 * Records to append after `existing`; identities must be new to the history.
 *
 * Records already stored unchanged are dropped first: a retried append replays
 * what its first attempt wrote, and keeping them would fail the Turn for a
 * change that is already durable (see {@link dropReplayedAppends}).
 */
export function planAppend(
  existing: readonly CanonicalHistoryRecord[],
  change: CanonicalRecordChange,
): CanonicalHistoryRecord[] {
  const appended = dropReplayedAppends(existing, planAppendRecords(change));
  assertAppendIdentityBoundary(existing, appended);
  return appended;
}

/**
 * Archives the active history of `generation` under the compaction id and marks
 * the replacement with generation+1 whose parent names that archive and revision.
 * A codec that does not read the marker may drop it when storing.
 */
export function planCompaction(
  active: readonly CanonicalHistoryRecord[],
  change: CanonicalCompactionChange,
  generation: number,
): CanonicalCompactionPlan {
  const compactionId = safeCompactionId(change.compactionId);
  const preRevision = semanticHistoryRevision(active);
  const replacement = planCompactionRecords(change, active);
  const marker: HistoryGenerationMarker = {
    schemaVersion: 1,
    generation: generation + 1,
    producedBy: change.method,
    parentSnapshot: { generation, compactionId, revision: preRevision },
  };
  const next = markHistoryArtifact(replacement, marker);
  return {
    archive: historyArchive({
      generation,
      compactionId,
      records: active,
      successor: next,
      revision: preRevision,
    }),
    active: next,
    generation: generation + 1,
    producedBy: change.method,
  };
}

/**
 * Every compaction advances the generation and archives its pre-image. Once the
 * pre-image is listed, the codec must decode it as the parent of the
 * replacement; no parent or any other parent fails as `parent-mismatch`.
 */
export function placeCompaction<TEntry extends HistoryArchiveEntry>(
  codec: HistoryLineageCodec<TEntry>,
  current: CurrentHistoryLineage<TEntry>,
  plan: Pick<CanonicalCompactionPlan, 'archive' | 'active'>,
): CompactionPlacement {
  // The pre-image is listed first, so a retry finds it ahead of its earlier write.
  const candidate = codec.archiveEntry(plan.archive);
  const listing = [candidate, ...current.entries];
  const pointer = codec.parentOf(plan.active, codec.storedGeneration?.(plan.active), listing);
  if (!pointer || !pointerNames(pointer, candidate)) {
    throw new HistoryLineageError('parent-mismatch');
  }
  if (pointer.revision !== undefined && pointer.revision !== plan.archive.revision) {
    throw new HistoryLineageError('artifact-revision-mismatch');
  }
  return { generation: plan.archive.generation + 1, archives: [plan.archive] };
}

/** The committed active history must sit where the codec placed the replacement. */
export function assertCompactionCommitted(
  committedGeneration: number,
  placement: Pick<CompactionPlacement, 'generation'>,
  sessionId: string,
): number {
  if (committedGeneration !== placement.generation) {
    throw new Error(`Canonical compaction generation verification failed: ${sessionId}`);
  }
  return committedGeneration;
}

/**
 * A replacement keeps the generation and its marker. With `metadata.replacementId`
 * the replaced history of `generation` is archived under that id first.
 */
export function planReplacement(
  existing: readonly CanonicalHistoryRecord[],
  change: CanonicalRecordChange,
  generation: number,
): CanonicalReplacementPlan {
  const archiveId = replacementArchiveId(change.metadata);
  const active = planReplacementRecords(change, existing);
  if (!archiveId) return { active };
  return {
    archive: historyArchive({
      generation,
      compactionId: safeCompactionId(archiveId),
      records: existing,
    }),
    active,
  };
}
