import { incrementMetric } from '@mavis/shared/local-runtime-logging/metric-registry';

import type { AgentHostCompactionDependencies } from '../../contracts.js';
import type {
  CompactionModelRole,
  CompactionModelSelectionReason,
} from '../../compaction/model/compaction-model-selection.js';

type CompactionMetricsClient = AgentHostCompactionDependencies['metricsClient'];

/**
 * The dedicated compaction model's counter.
 *
 * It lives here rather than beside the decision because `agent-host/compaction/**` is not a
 * concrete adapter: the AgentHost boundary only lets `assembly/`, `preparation/`, `runner/`
 * and `tools/` reach `@mavis/shared`, and a registry name may only be reported through
 * `incrementMetric`. Reporting is observational: a missing or throwing sink changes nothing.
 */

/**
 * One compaction's model decision, counted when the decision is made. A dedicated model that
 * cannot be resolved or whose request fails is this compaction's own failure, recorded by the
 * compaction failure log and its outcome counter.
 */
export function reportCompactionModelSelection(
  metrics: CompactionMetricsClient,
  selection: {
    readonly use: CompactionModelRole;
    readonly reason: CompactionModelSelectionReason;
  },
): void {
  incrementMetric(metrics, 'compact_model_selection_total', 1, {
    use: selection.use,
    reason: selection.reason,
  });
}
