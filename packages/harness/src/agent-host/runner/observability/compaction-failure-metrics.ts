import {
  incrementMetric,
  type CompactionFailureErrorCodeLabel,
} from '@mavis/shared/local-runtime-logging/metric-registry';

import type { CompactionFailureCode } from '../../compaction/contracts.js';
import type { AgentHostCompactionDependencies } from '../../contracts.js';

type CompactionMetricsClient = AgentHostCompactionDependencies['metricsClient'];

const FAILURE_ERROR_CODE_LABELS: Readonly<
  Record<CompactionFailureCode, CompactionFailureErrorCodeLabel>
> = {
  INVALID_HISTORY: 'invalid_history',
  INVALID_CHECKPOINT: 'invalid_checkpoint',
  CHECKPOINT_PROVIDER_FAILED: 'checkpoint_provider_failed',
  COMPACTION_INPUT_TOO_LARGE: 'compaction_input_too_large',
  COMPACTION_MODEL_UNAVAILABLE: 'compaction_model_unavailable',
  POST_ADMISSION_FAILED: 'post_admission_failed',
  COMPACTION_ABORTED: 'compaction_aborted',
  UNKNOWN_ERROR: 'unknown_error',
};

/**
 * `compact_failure_total{trigger,outcome,error_code}`: failed and aborted compactions by
 * stable failure code, counted beside `compact_outcome_total`. It lives in a concrete
 * adapter because the engine kernel and compaction orchestration core may not reach the
 * metric registry, which owns the definition.
 */
export function reportCompactionFailureBestEffort(
  metrics: CompactionMetricsClient,
  input: {
    readonly trigger: 'auto' | 'manual' | 'unknown';
    readonly outcome: 'failed' | 'aborted';
    readonly errorCode: CompactionFailureCode;
  },
): void {
  incrementMetric(metrics, 'compact_failure_total', 1, {
    trigger: input.trigger,
    outcome: input.outcome,
    error_code: FAILURE_ERROR_CODE_LABELS[input.errorCode],
  });
}
