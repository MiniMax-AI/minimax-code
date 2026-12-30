import type { SegmentCompactionCommit } from '@mavis/harness';
import type { SegmentRecord } from './algorithm/contracts.js';
import { segmentPrefixDigestOf } from './algorithm/segment-rebuild.js';
import type { CommitCandidate } from './rebuild-pipeline.js';

/**
 * 11.5: a ready background result and a hard-line rebuild at the same Turn
 * start are one decision with one history replacement. The rebuild runs over
 * the history as the ready result would leave it; its plan is then mapped
 * back onto the active history, so canonical history gains one generation.
 */
export interface MergedRebuildBase {
  /** Active history as the ready result would leave it. */
  readonly records: readonly SegmentRecord[];
  /** Active index of each record above; null for a record the ready result writes. */
  readonly activeIndexes: readonly (number | null)[];
}

export function mergedRebuildBase(
  candidate: CommitCandidate,
  active: readonly SegmentRecord[],
  hostRecordPrefix: string,
): MergedRebuildBase {
  const activeIndexes = candidate.messages.map((_message, index) => {
    const source = candidate.sourceIndexes[index];
    return source === null || source === undefined || !active[source] ? null : source;
  });
  const records = candidate.messages.map((message, index): SegmentRecord => {
    const source = activeIndexes[index];
    if (source !== null && source !== undefined) return active[source]!;
    return { messageId: `${hostRecordPrefix}:${String(index)}`, turnId: hostRecordPrefix, message };
  });
  return { records, activeIndexes };
}

/** Rewrites a rebuild planned over the merged base into a plan over the active history. */
export function mapMergedCommit(input: {
  readonly commit: SegmentCompactionCommit;
  readonly base: MergedRebuildBase;
  readonly active: readonly SegmentRecord[];
  /** First active record of the running Turn; everything before it is covered. */
  readonly activeTailStart: number;
  readonly segmentId: string | null;
  readonly before: { readonly inputTokens: number; readonly serializedBytes: number };
  readonly afterCommit: () => Promise<void>;
}): SegmentCompactionCommit {
  const { result } = input.commit;
  return {
    result: {
      ...result,
      messagesBefore: input.active.length,
      tokensBefore: input.before.inputTokens,
      tokensBeforeSource: 'local_estimate',
      serializedBytesBefore: input.before.serializedBytes,
      segment: {
        ...result.segment,
        sourceIndexes: result.segment.sourceIndexes.map((index) =>
          index === null ? null : (input.base.activeIndexes[index] ?? null),
        ),
        coveredCount: input.activeTailStart,
        prefixDigest: segmentPrefixDigestOf(input.active.slice(0, input.activeTailStart)),
        expectedSegmentId: input.segmentId,
      },
    },
    afterCommit: input.afterCommit,
  };
}
