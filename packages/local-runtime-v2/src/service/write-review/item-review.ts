import { SAFETY_SCENE } from '../content-safety/index.js';
import type { WriteReviewGate } from './gate.js';
import { initializeBunnyWriteReview } from './initialize.js';

type BunnySpaceReviewOptions = Omit<Parameters<typeof initializeBunnyWriteReview>[0], 'scene'>;

/** The gates a Bunny item's own text passes before its row is stored. */
export interface BunnyItemReview {
  readonly name: WriteReviewGate;
  readonly goal: WriteReviewGate;
}

/**
 * Every gate the space library needs, built with the same defaults: `writeReview` for
 * context.md and `itemReview` for an item's name and goal. Each is reviewed under its own
 * Bunny scene, so the safety backend can give each write source its own policy.
 *
 * A write that goes ahead without a verdict (outage, expired login, a scene the transport or the
 * gateway does not know) is logged as `bunny.write_review.degraded` with its scene.
 */
export function initializeBunnySpaceReview(options: BunnySpaceReviewOptions): {
  readonly writeReview: WriteReviewGate;
  readonly itemReview: BunnyItemReview;
} {
  return {
    writeReview: initializeBunnyWriteReview({ ...options, scene: SAFETY_SCENE.BunnySpaceContext }),
    itemReview: {
      name: initializeBunnyWriteReview({ ...options, scene: SAFETY_SCENE.BunnyItemName }),
      goal: initializeBunnyWriteReview({ ...options, scene: SAFETY_SCENE.BunnyItemGoal }),
    },
  };
}
