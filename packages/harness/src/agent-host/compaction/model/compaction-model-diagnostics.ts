import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';

import type { AgentEventContext } from '../../events/contracts.js';
import type {
  CompactionModelMode,
  CompactionModelRole,
  CompactionModelSelectionReason,
} from './compaction-model-selection.js';
import type { CheckpointRequestShape, ContextCompactionPhase } from '../contracts.js';

/**
 * The decision record of one compaction. Log-only: the counter lives in
 * `runner/observability/compaction-model-metrics.ts`, because a registry name may only be
 * reported through `incrementMetric` and only a concrete adapter may reach `@mavis/shared`.
 */

/** One compaction's model decision; content-free apart from the two model keys. */
export function logCompactionModelSelectedBestEffort(
  logger: Pick<PiTurnRunnerLogger, 'info'> | undefined,
  input: {
    readonly context: AgentEventContext;
    readonly attemptId: string;
    readonly phase: ContextCompactionPhase;
    readonly mode: CompactionModelMode;
    readonly use: CompactionModelRole;
    readonly reason: CompactionModelSelectionReason;
    readonly turnModel: string;
    readonly compactionModel?: string;
    readonly idleMs?: number;
    readonly ttlMs: number;
    readonly ttlSource: 'route' | 'default';
    readonly requestShape: CheckpointRequestShape;
  },
): void {
  try {
    logger?.info?.(
      {
        event: 'context_compaction_model_selected',
        session_id: input.context.sessionId,
        turn_id: input.context.turnId,
        turn_sequence: input.context.turnSequence,
        attempt_id: input.attemptId,
        phase: input.phase,
        mode: input.mode,
        use: input.use,
        reason: input.reason,
        turn_model: input.turnModel,
        ...(input.compactionModel === undefined ? {} : { compaction_model: input.compactionModel }),
        ...(input.idleMs === undefined ? {} : { idle_ms: input.idleMs }),
        ttl_ms: input.ttlMs,
        ttl_source: input.ttlSource,
        request_shape: input.requestShape,
      },
      '[local-runtime-v2] context compaction model selected',
    );
  } catch {
    // Engineering diagnostics must never change the compaction outcome.
  }
}

