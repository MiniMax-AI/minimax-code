import type {
  PiBeforeLlmCallHookInput,
  PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';

import type { AgentEventContext } from '../../events/contracts.js';
import type {
  CheckpointGenerationMetadata,
  CheckpointResponseContentKind,
  CheckpointStopReason,
  ContextCompactionPhase,
} from '../contracts.js';

const CHECKPOINT_CONTENT_KINDS = new Set<CheckpointResponseContentKind>([
  'text',
  'thinking',
  'toolCall',
  'unknown',
]);
const CHECKPOINT_STOP_REASONS = new Set<CheckpointStopReason>([
  'stop',
  'length',
  'toolUse',
  'error',
  'aborted',
]);

function captureCheckpointGenerationMetadata(
  value: CheckpointGenerationMetadata,
): CheckpointGenerationMetadata | undefined {
  if (
    !Array.isArray(value.responseContentKinds) ||
    !CHECKPOINT_STOP_REASONS.has(value.stopReason) ||
    !Number.isSafeInteger(value.outputTokens) ||
    value.outputTokens < 0
  ) {
    return undefined;
  }
  const responseContentKinds = [
    ...new Set(value.responseContentKinds.filter((kind) => CHECKPOINT_CONTENT_KINDS.has(kind))),
  ];
  return Object.freeze({
    responseContentKinds: Object.freeze(responseContentKinds),
    stopReason: value.stopReason,
    outputTokens: value.outputTokens,
    ...(value.requestShape === 'shared_prefix' || value.requestShape === 'isolated'
      ? { requestShape: value.requestShape }
      : {}),
  });
}

export function logCheckpointGeneratedBestEffort(
  logger: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined,
  input: {
    readonly context: AgentEventContext;
    readonly attemptId: string;
    readonly phase: ContextCompactionPhase;
    readonly thinkingLevel: PiBeforeLlmCallHookInput['thinkingLevel'];
    readonly checkpoint: CheckpointGenerationMetadata;
    /** `provider/model` that actually generated this checkpoint. */
    readonly model?: string;
  },
): CheckpointGenerationMetadata | undefined {
  let checkpoint: CheckpointGenerationMetadata | undefined;
  try {
    checkpoint = captureCheckpointGenerationMetadata(input.checkpoint);
    if (!checkpoint) return undefined;
    logger?.info?.(
      {
        event: 'context_compaction_checkpoint_generated',
        session_id: input.context.sessionId,
        turn_id: input.context.turnId,
        turn_sequence: input.context.turnSequence,
        attempt_id: input.attemptId,
        phase: input.phase,
        thinking_level: input.thinkingLevel,
        response_content_kinds: [...checkpoint.responseContentKinds],
        stop_reason: checkpoint.stopReason,
        output_tokens: checkpoint.outputTokens,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(checkpoint.requestShape ? { request_shape: checkpoint.requestShape } : {}),
      },
      '[local-runtime-v2] context compaction checkpoint generated',
    );
  } catch {
    // Engineering diagnostics must never change the compaction outcome.
  }
  return checkpoint;
}
