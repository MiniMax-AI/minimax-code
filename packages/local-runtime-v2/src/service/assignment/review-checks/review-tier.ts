/**
 * How heavy a review a report gets (S2). The runtime decides from facts it can count, so a
 * one-paragraph result never pulls in the machinery a twenty-file delivery needs, and the model
 * is not the one choosing how much checking it owes.
 */

export type ReviewTier = 'light' | 'standard' | 'heavy';

/** What the tier is decided from: all of it counted by the runtime, none of it model-written. */
export interface ReviewTierSignals {
  readonly fileCount: number;
  readonly totalBytes: number;
  /** Criteria with no machine check: each one needs Bunny's judgement. */
  readonly judgmentCriteria: number;
}

/**
 * Heavy, the one tier whose review may read a sample instead of everything, starts at 200 KB of
 * delivered text: about 50–70k tokens of Chinese prose, more than one review turn reads whole
 * without crowding out the rest of its context.
 */
export const HEAVY_TIER_BYTES = 200_000;

/**
 * The tier is decided by how much there is to read, in bytes; the file count only adds to it.
 *
 * Heavy: {@link HEAVY_TIER_BYTES} in total, or 100 KB spread over 20 or more files (many files
 * cost reading time beyond their bytes). Anything smaller is read in full, however many files it
 * is split into: eight files of 30 KB in total are standard, while five large files that pass
 * 200 KB together are heavy. The number of criteria needing judgement only separates light from
 * standard; it never makes a review read less.
 *
 * Light only when every signal is small. These are a starting point reasoned from reading cost,
 * not a measured optimum.
 */
const REVIEW_TIER_LIMITS = {
  light: { files: 3, bytes: 1500, judgment: 2 },
  heavy: { bytes: HEAVY_TIER_BYTES, manyFiles: 20, manyFilesBytes: 100_000 },
} as const;

export function reviewTier(signals: ReviewTierSignals): ReviewTier {
  const { light, heavy } = REVIEW_TIER_LIMITS;
  if (
    signals.totalBytes >= heavy.bytes ||
    (signals.fileCount >= heavy.manyFiles && signals.totalBytes >= heavy.manyFilesBytes)
  )
    return 'heavy';
  if (
    signals.fileCount <= light.files &&
    signals.totalBytes <= light.bytes &&
    signals.judgmentCriteria <= light.judgment
  )
    return 'light';
  return 'standard';
}
