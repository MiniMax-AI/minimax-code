/**
 * Prefix replacement of a Bunny segment rebuild. Each replacement message
 * either keeps one active record verbatim (its id, turn and payload) or is a
 * new host record. Every record after the covered prefix must be kept.
 */
export interface SegmentCheckpointPlan {
  /** Active source index kept verbatim, or null for a new host record; one per message. */
  readonly segmentSourceIndexes: readonly (number | null)[];
  /** Number of leading active records the result was built from. */
  readonly segmentCoveredCount: number;
  /** `segmentPrefixDigest` of those records when the result was built. */
  readonly segmentPrefixDigest: string;
  /** Segment id when the result was built; null before the first checkpoint. */
  readonly segmentExpectedId: string | null;
}

export type SegmentCheckpointConflict = 'segment-changed' | 'prefix-changed' | 'invalid-plan';

/** The active history no longer matches the snapshot a segment rebuild was built from. */
export class SegmentCheckpointConflictError extends Error {
  override readonly name = 'SegmentCheckpointConflictError';

  constructor(readonly code: SegmentCheckpointConflict) {
    super(`Segment checkpoint cannot replace the active history: ${code}`);
  }
}

/** Active-history view used to build and validate a segment rebuild. */
export interface SessionCanonicalSegmentSnapshot {
  readonly segmentId: string | null;
  readonly generation: number;
  readonly records: readonly {
    readonly message_id: string;
    readonly turn_id: string;
    readonly message: unknown;
  }[];
}
