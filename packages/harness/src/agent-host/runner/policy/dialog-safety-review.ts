import {
  dialogReviewUnavailable,
  SAFETY_SCENE,
  type ContentSafetyReviewPort,
  type SafetyCheckResult,
  type SafetyScene,
} from '@mavis/shared/local-runtime-safety';

import type {
  HarnessSafetyConfig,
  SafetyMetricSink,
  SafetyStage,
  SafetyVerdict,
} from '../../safety/contracts.js';
import { createSafetyMetrics } from '../../safety/observability.js';
import { resolveSafetyPolicy, withSafetyTimeout } from '../../safety/policy.js';

/** A review still running at the policy timeout is a local transport failure. */
const REVIEW_TIMED_OUT: SafetyCheckResult = { pass: false, errorKind: 'local_error' };
const STAGE_DISABLED: SafetyCheckResult = { pass: true };

/** Input, output and thinking review of one runner under the harness SafetyPolicy. */
export interface DialogSafetyReview {
  /** `reviewContent` bounded by the policy timeout; a disabled stage passes without a request. */
  readonly review: ContentSafetyReviewPort;
  /** Retries of an unavailable output or thinking review before the attempt soft-stops. */
  readonly maxRetries: number;
  /** The stage of `scene` failed closed because the review stayed unavailable. */
  readonly unavailable: (scene: SafetyScene) => void;
}

export function createDialogSafetyReview(options: {
  readonly reviewContent: ContentSafetyReviewPort;
  readonly contentSafety?: HarnessSafetyConfig;
  readonly metricsClient?: SafetyMetricSink;
}): DialogSafetyReview {
  const policy = resolveSafetyPolicy(options.contentSafety?.policy);
  const metrics = createSafetyMetrics(options.metricsClient, options.contentSafety?.host);
  return {
    review: async (content, scene) => {
      const stage = dialogStageOf(scene);
      if (!policy.enabledStages.includes(stage)) return STAGE_DISABLED;
      let result: SafetyCheckResult;
      try {
        result = await withSafetyTimeout(
          options.reviewContent(content, scene),
          policy.timeoutMs,
          REVIEW_TIMED_OUT,
        );
      } catch (error) {
        metrics.check(stage, 'unavailable');
        throw error;
      }
      metrics.check(stage, dialogVerdictKind(result));
      return result;
    },
    maxRetries: policy.maxRetries,
    unavailable: (scene) => metrics.unavailable(dialogStageOf(scene)),
  };
}

function dialogStageOf(scene: SafetyScene): SafetyStage {
  if (scene === SAFETY_SCENE.UserInput) return 'input';
  return scene === SAFETY_SCENE.ThinkingContent ? 'thinking' : 'output';
}

function dialogVerdictKind(result: SafetyCheckResult): SafetyVerdict['kind'] {
  if (result.pass) return 'pass';
  if (dialogReviewUnavailable(result)) return 'unavailable';
  if (result.action === 'guide') return 'regenerate';
  return result.action === 'replace' && result.suggestion?.trim() ? 'regenerate' : 'block';
}
