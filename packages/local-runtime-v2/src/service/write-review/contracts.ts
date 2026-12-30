import type { SafetyCheckResult, SafetyScene } from '../content-safety/index.js';

/**
 * The only capability a caller must supply: submit one text for review.
 * `ContentSafetyService` already has this shape, so a host passes its safety service directly.
 */
export interface WriteReviewPort {
  review(content: string, scene: SafetyScene): Promise<SafetyCheckResult>;
}

/** A text that must not be written, as judged in one review request. */
export interface WriteReviewHit {
  /** The refused text; non-enumerable on `WriteReviewBlockedError` and never echoed. */
  readonly fragment: string;
  /** 0-based character offset inside the reviewed text (0 for a whole-field judgement). */
  readonly index: number;
  readonly length: number;
  readonly scene: SafetyScene;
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
   * What was refused. Kept for the caller and for tests, but non-enumerable: an error
   * serializer or `JSON.stringify` must not carry `fragment` into a log line, an HTTP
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
 * echoing the text would put it exactly where the review exists to keep it out. The field or
 * section label and its length are reported straight from the single review result.
 */
function blockedMessage(label: string, hit: WriteReviewHit): string {
  return [
    `${label} 未写入：写入前内容审核未通过（长度 ${hit.length}）。`,
    '这条记录没有写入，也没有部分写入。请改写这一处的表述（换用中性、概括的说法）后重试，',
    '不要原样重复被拒的内容。',
  ].join('\n');
}
