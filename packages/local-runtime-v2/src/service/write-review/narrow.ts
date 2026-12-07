/**
 * Locating the substring a review objected to.
 *
 * The gateway answers with a verdict and nothing else: no label, no offset, no matched text.
 * A bare "blocked" is useless to the caller that has to rewrite the text, so the offending
 * span is narrowed here by re-reviewing windows of the same text.
 *
 * Both searches rely on one property of a substring match: if a window blocks, every window
 * that still contains it blocks too. That makes each side a binary search — the shortest
 * blocked prefix, then the longest suffix of it that still blocks — and the result is a
 * minimal-ish window in O(log n) probes instead of one probe per character.
 */

/** `true` blocked, `false` passed, `undefined` the service could not answer. */
export type SpanProbe = (slice: string) => Promise<boolean | undefined>;

export interface NarrowedSpan {
  readonly start: number;
  readonly end: number;
  /** False when the probe budget ran out: the span is a real blocked window, but not minimal. */
  readonly exact: boolean;
}

export interface NarrowOptions {
  /** Hard cap on review calls; each one is a network round trip. */
  readonly maxProbes?: number;
}

const DEFAULT_MAX_PROBES = 16;

export async function narrowBlockedSpan(
  text: string,
  probe: SpanProbe,
  options: NarrowOptions = {},
): Promise<NarrowedSpan | undefined> {
  if (!text) return undefined;
  const maxProbes = Math.max(0, options.maxProbes ?? DEFAULT_MAX_PROBES);
  let used = 0;
  // Out of budget reads as "cannot tell", which stops the search without inventing a span.
  const ask = async (slice: string): Promise<boolean | undefined> => {
    if (used >= maxProbes) return undefined;
    used += 1;
    return probe(slice);
  };

  // Widest window known to block; the caller's own full-text verdict establishes it.
  let best: NarrowedSpan = { start: 0, end: text.length, exact: false };

  // 1. The shortest blocked prefix: text.slice(0, end) blocks, text.slice(0, end - 1) does not.
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const blocked = await ask(text.slice(0, mid));
    if (blocked === undefined) return best;
    if (blocked) {
      hi = mid;
      best = { start: 0, end: mid, exact: false };
    } else lo = mid + 1;
  }
  const end = lo;
  best = { start: 0, end, exact: false };

  // 2. The longest suffix of that prefix that still blocks: push `start` as far right as it goes.
  lo = 0;
  hi = end - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const blocked = await ask(text.slice(mid, end));
    if (blocked === undefined) return best;
    if (blocked) {
      lo = mid;
      best = { start: mid, end, exact: false };
    } else hi = mid - 1;
  }
  return { start: lo, end, exact: true };
}

/**
 * Drops whitespace and enclosing punctuation from a narrowed span.
 *
 * A window is found by blocking behaviour, so it can carry the sentence punctuation around the
 * sensitive characters. Reporting that padding would point the writer at punctuation that has
 * nothing to do with the verdict.
 */
export function trimSpan(text: string, span: NarrowedSpan): { fragment: string; index: number } {
  let { start, end } = span;
  const isPadding = (char: string) =>
    /\s/u.test(char) || '，。、；：！？「」『』（）()[]【】"\'…—-·,.;:!?'.includes(char);
  while (start < end && isPadding(text.charAt(start))) start += 1;
  while (end > start && isPadding(text.charAt(end - 1))) end -= 1;
  // A window that is nothing but padding carries no information; keep the original.
  if (start >= end) return { fragment: text.slice(span.start, span.end), index: span.start };
  return { fragment: text.slice(start, end), index: start };
}
