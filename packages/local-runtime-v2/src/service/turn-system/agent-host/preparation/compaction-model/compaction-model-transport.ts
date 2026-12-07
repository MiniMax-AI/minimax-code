import {
  composeStreamFn,
  recordPiLLMCallMetrics,
  withLLMRetry,
  withTurnRequestPhase,
} from '@mavis/agent-core/pi-turn-runner';
import type { CompactionModelBinding, CompactionModelPrepareInput } from '@mavis/harness';

import type { LocalModelResolverLike } from '../../../../model-system/index.js';

/** The metrics sink one compaction's Provider calls report to. */
export interface CompactionMetricsClient {
  counter(name: string, value: number, labels?: Record<string, string>): void;
  histogram(name: string, value: number, labels?: Record<string, string>): void;
}

/** The compaction-scoped transport for the dedicated model's requests. */
export function compactionStreamFn(
  metricsClient: CompactionMetricsClient | undefined,
  request: CompactionModelPrepareInput,
  resolved: Awaited<ReturnType<LocalModelResolverLike['resolveModel']>>,
): CompactionModelBinding['streamFn'] {
  return withTurnRequestPhase(
    withLLMRetry(composeStreamFn(resolved), {
      sessionId: request.sessionId,
      turnId: request.turnId,
      scope: 'compaction',
      ...(resolved.callLifecycle ? { lifecycle: resolved.callLifecycle } : {}),
      onCallSettled: (event) =>
        recordPiLLMCallMetrics(metricsClient, 'compact', event, resolved.route),
    }),
    () => 'compaction',
    resolved.turnPhaseHeader,
  );
}
