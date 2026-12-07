import type { SafetyCheckResult, SafetyScene } from '../content-safety/index.js';

/**
 * The only capability a caller must supply: submit one text for review.
 * `ContentSafetyService` already has this shape, so a host passes its safety service directly.
 */
export interface WriteReviewPort {
  review(content: string, scene: SafetyScene): Promise<SafetyCheckResult>;
}

/** A substring that must not be written, and where it sits in the text that was submitted. */
export interface WriteReviewHit {
  /** The exact characters that must not reach storage. */
  readonly fragment: string;
  /** 0-based character offset of `fragment` inside the reviewed text; the message counts from 1. */
  readonly index: number;
  readonly length: number;
  readonly scene: SafetyScene;
  /**
   * False when narrowing could not shrink the window to a minimal span (probe budget spent, the
   * service went quiet mid-way, or narrowing itself failed). Such a window is reported as a
   * range. Either way the location is only reported to the writer; nothing is stored.
   */
  readonly located: boolean;
}

/**
 * Why a review produced no verdict; none of these is a statement about the content.
 * `deadline`: the caller's `until` passed before the review answered.
 */
export type WriteReviewDegradedReason =
  | 'api_error'
  | 'local_error'
  | 'auth_error'
  | 'no-port'
  | 'deadline';

export type WriteReviewOutcome =
  | { readonly kind: 'allow' }
  /**
   * The review service could not answer (timeout, network, 5xx, auth, or no port at all).
   * The write goes on: an outage must not freeze the ledger, which Bunny needs in order to
   * keep working at all. The caller records it so a degraded write is never silent.
   */
  | { readonly kind: 'allow-degraded'; readonly reason: WriteReviewDegradedReason }
  | { readonly kind: 'block'; readonly hit: WriteReviewHit };

/** Thrown instead of writing, so a blocked text leaves no partial row behind. */
export class WriteReviewBlockedError extends Error {
  readonly code = 'WRITE_REVIEW_BLOCKED';
  /**
   * Where the refused text sits. Kept for the caller and for tests, but non-enumerable: an
   * error serializer or `JSON.stringify` must not carry `fragment` into a log line, an HTTP
   * body or a tool result that is replayed to the model.
   */
  declare readonly hit: WriteReviewHit;
  constructor(
    /** What was being written, in the caller's words: `working_state add`, `context.md`. */
    readonly label: string,
    hit: WriteReviewHit,
  ) {
    super(blockedMessage(label, hit));
    Object.defineProperty(this, 'hit', { value: hit, enumerable: false, writable: false });
    this.name = 'WriteReviewBlockedError';
  }
}

/**
 * What the caller reads. It never repeats the refused characters, nor any part of them: the
 * message goes back into the model's context (tool result) or onto the settings page, and
 * echoing the text would put it exactly where the review exists to keep it out. Position,
 * length are enough to find it in the caller's own input.
 */
function blockedMessage(label: string, hit: WriteReviewHit): string {
  const where = !hit.located
    ? `位置：未能精确定位，问题在第 ${hit.index + 1} 个字符起的 ${hit.length} 个字符内`
    : `位置：第 ${hit.index + 1} 个字符起，长度 ${hit.length}`;
  return [
    `${label} 未写入：写入前内容审核未通过。`,
    where,
    '这条记录没有写入，也没有部分写入。请改写这一处的表述（换用中性、概括的说法）后重试，',
    '不要原样重复被拒的内容。',
  ].join('\n');
}
