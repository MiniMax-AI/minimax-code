import { logger } from '../../infra/logging/logger.js';
import type { SafetyScene } from '../content-safety/index.js';
import type { WriteReviewDegradedReason, WriteReviewPort } from './contracts.js';
import { createWriteReviewGate, type WriteReviewGate } from './gate.js';

interface BunnyWriteReviewOptions {
  /**
   * The review transport; `ContentSafetyService` fits as-is. Absent means the host wired no
   * safety: every write fails open and says so, rather than silently skipping the gate.
   */
  readonly review?: WriteReviewPort;
  /** Which entry point this gate reviews for; each Bunny write source has its own scene. */
  readonly scene?: SafetyScene;
  /** Cap on the extra review calls spent locating a blocked substring. */
  readonly maxProbes?: number;
  readonly warn?: (error: unknown) => void;
  readonly onLateRefusal?: (info: { readonly scene: SafetyScene; readonly length: number }) => void;
  readonly onDegraded?: (info: {
    readonly reason: WriteReviewDegradedReason;
    readonly scene: SafetyScene;
    readonly length: number;
  }) => void;
}

/**
 * The gate for Bunny's durable write points: the working-state ledger and a space's
 * `context.md`. Each composition builds its own instance from here, under its own scene, so
 * all get the same defaults (degraded writes and review errors are logged).
 *
 * Both store text that is replayed into every later turn's prompt, so both are reviewed before
 * the write rather than at injection time — by injection time the caller that could reword the
 * text is long gone. Nothing about a refusal is kept: every write is judged by the review.
 */
export function initializeBunnyWriteReview(options: BunnyWriteReviewOptions): WriteReviewGate {
  return createWriteReviewGate({
    ...(options.review ? { review: options.review } : {}),
    ...(options.scene === undefined ? {} : { scene: options.scene }),
    ...(options.maxProbes === undefined ? {} : { maxProbes: options.maxProbes }),
    warn: options.warn ?? logReviewError,
    onDegraded: options.onDegraded ?? logDegradedWrite,
    onLateRefusal: options.onLateRefusal ?? logLateRefusal,
  });
}

/**
 * A review that missed its caller's deadline came back refusing, after its text was written.
 * The caller hides what it wrote; this line lets late refusals be counted against deadline
 * passes. Scene and length only.
 */
function logLateRefusal(info: { readonly scene: SafetyScene; readonly length: number }): void {
  logger.warn({ scene: info.scene, length: info.length }, 'bunny.write_review.late_refusal');
}

/**
 * A write that went ahead without a verdict. Without this line an outage, an expired token or
 * a scene the transport cannot map would all fail open silently, and the gate would look
 * healthy while judging nothing. Only the reason, scene and length are logged, never the text.
 */
function logDegradedWrite(info: {
  readonly reason: WriteReviewDegradedReason;
  readonly scene: SafetyScene;
  readonly length: number;
}): void {
  logger.warn(
    { reason: info.reason, scene: info.scene, length: info.length },
    'bunny.write_review.degraded',
  );
}

/**
 * A review port or the narrowing threw. The write still goes on (or stays refused) as the gate
 * decides, but the error itself must not vanish. Only its class name is logged: an error from
 * a transport could in principle quote the request, and the request is the reviewed text.
 */
function logReviewError(error: unknown): void {
  logger.warn(
    { errorName: error instanceof Error ? error.name : typeof error },
    'bunny.write_review.review_error',
  );
}
