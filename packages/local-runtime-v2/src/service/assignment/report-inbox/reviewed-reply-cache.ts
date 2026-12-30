import type { OffChainReviews, ReviewedReport } from '../text-review/report-reply.js';

type CachedReviewedEntry = {
  readonly targetSessionId: string | undefined;
  readonly reply: ReviewedReport;
};

/**
 * Bounded LRU cache of off-chain reviewed report replies.
 * Entries whose review is currently running (`reviewingKeys`) or whose batch is actively entering
 * `deliverReports` (`pinnedCounts`) are protected from eviction so `deliveredReport` never falls
 * back to an on-chain write-review gateway call while `serialized` holds the lane.
 */
export class ReviewedReplyCache<T = ReviewedReport> {
  private readonly replies = new Map<string, T>();
  private readonly reviewingKeys = new Map<string, Set<string>>();
  private readonly pinnedCounts = new Map<string, number>();
  private readonly failures = new Map<string, unknown>();

  constructor(private readonly maxEntries: number) {}

  has(key: string): boolean {
    return this.replies.has(key);
  }

  get(key: string): T | undefined {
    const value = this.replies.get(key);
    if (value !== undefined) {
      this.replies.delete(key);
      this.replies.set(key, value);
    }
    return value;
  }

  remember(key: string, reviewed: T): void {
    this.replies.delete(key);
    this.replies.set(key, reviewed);
    if (this.replies.size <= this.maxEntries) return;
    for (const candidate of this.replies.keys()) {
      if (
        candidate === key ||
        this.reviewingKeys.has(candidate) ||
        (this.pinnedCounts.get(candidate) ?? 0) > 0
      ) {
        continue;
      }
      this.replies.delete(candidate);
      return;
    }
  }

  pinOne(key: string): () => void {
    if (!this.replies.has(key)) return () => undefined;
    // Touch LRU order and protect from concurrent off-chain eviction until delivery finishes.
    this.get(key);
    this.pinnedCounts.set(key, (this.pinnedCounts.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.pinnedCounts.get(key) ?? 1) - 1;
      if (next <= 0) this.pinnedCounts.delete(key);
      else this.pinnedCounts.set(key, next);
    };
  }

  pinIfCached(key: string): (() => void) | undefined {
    return this.replies.has(key) ? this.pinOne(key) : undefined;
  }

  beginReview(key: string, dedupeKey: string): Set<string> | undefined {
    const waiting = this.reviewingKeys.get(key);
    if (waiting) {
      waiting.add(dedupeKey);
      return undefined;
    }
    const dedupeKeys = new Set([dedupeKey]);
    this.reviewingKeys.set(key, dedupeKeys);
    return dedupeKeys;
  }

  finishReview(key: string): void {
    this.reviewingKeys.delete(key);
  }

  recordFailure(key: string, error: unknown): void {
    this.failures.set(key, error);
  }

  takeFailure(key: string): { readonly found: true; readonly error: unknown } | { readonly found: false } {
    if (!this.failures.has(key)) return { found: false };
    const error = this.failures.get(key);
    this.failures.delete(key);
    return { found: true, error };
  }
}

export function warmUncachedReplyReview(input: {
  readonly cache: ReviewedReplyCache<CachedReviewedEntry>;
  readonly offChain: OffChainReviews;
  readonly roundId: string;
  readonly cacheKey: string;
  readonly dedupeKey: string;
  readonly review: () => Promise<CachedReviewedEntry>;
  readonly onDueNow: (dedupeKeys: ReadonlySet<string>) => void;
}): void {
  const { cache, offChain, roundId, cacheKey, dedupeKey, review, onDueNow } = input;
  const dedupeKeys = cache.beginReview(cacheKey, dedupeKey);
  if (!dedupeKeys) return;
  offChain.inOrderOnce({
    key: roundId,
    task: roundId,
    review,
    apply: (reviewed) => cache.remember(cacheKey, reviewed),
    after: () => {
      cache.finishReview(cacheKey);
      onDueNow(dedupeKeys);
    },
  });
}
