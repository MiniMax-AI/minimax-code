import type {
  PiBeforeLlmCallHookInput,
  PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';

import type { AgentEventContext } from '../../events/contracts.js';
import type {
  CheckpointGenerationMetadata,
  CompactionFailureCode,
  CompactionFailureDisplay,
  CompactionFailureReason,
  ContextCompactionPhase,
} from '../contracts.js';

const STABLE_COMPACTION_FAILURES = [
  ['INVALID_HISTORY', 'history'],
  ['INVALID_CHECKPOINT', 'llm_checkpoint'],
  ['CHECKPOINT_PROVIDER_FAILED', 'llm_checkpoint'],
  ['COMPACTION_INPUT_TOO_LARGE', 'llm_checkpoint'],
  ['COMPACTION_MODEL_UNAVAILABLE', 'llm_checkpoint'],
  ['POST_ADMISSION_FAILED', 'post_admission'],
] as const;

/**
 * The failures a model caused, and how the failure card explains each one. Every other code —
 * an unusable history, an input that fits no candidate, a post-admission rejection — is not
 * something naming a model explains, so the card keeps showing its title alone.
 */
const MODEL_CAUSED_FAILURES: Readonly<
  Partial<Record<(typeof STABLE_COMPACTION_FAILURES)[number][0], CompactionFailureReason>>
> = {
  COMPACTION_MODEL_UNAVAILABLE: 'model_unavailable',
  CHECKPOINT_PROVIDER_FAILED: 'model_error',
  INVALID_CHECKPOINT: 'model_error',
};

/**
 * The stable code this failed or aborted attempt is logged and counted under. An aborted
 * attempt without a stable error code is `COMPACTION_ABORTED`; anything else without a
 * stable code is `UNKNOWN_ERROR`.
 */
export function compactionFailureCode(
  error: unknown,
  checkpoint?: Pick<CheckpointGenerationMetadata, 'stopReason'>,
  aborted = false,
): CompactionFailureCode {
  return (
    classifyCompactionFailure(error, aborted || checkpoint?.stopReason === 'aborted')?.[0] ??
    'UNKNOWN_ERROR'
  );
}

/**
 * What the Desktop's failure card shows under its title, or `undefined` when this failure is
 * not one a model caused. The model is the one this compaction used or would have used; the
 * upstream error text stays in the log rather than reaching the conversation.
 */
export function compactionFailureDisplay(
  error: unknown,
  model: string | undefined,
): CompactionFailureDisplay | undefined {
  const key = model?.trim();
  if (!key) return undefined;
  const failure = captureStableCompactionFailure(error);
  if (!failure) return undefined;
  const reason = MODEL_CAUSED_FAILURES[failure[0]];
  return reason === undefined ? undefined : { reason, model: key };
}

export function logCompactionFailureBestEffort(
  logger: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined,
  input: {
    readonly context: AgentEventContext;
    readonly attemptId: string;
    readonly phase: ContextCompactionPhase;
    readonly thinkingLevel: PiBeforeLlmCallHookInput['thinkingLevel'];
    readonly checkpoint?: CheckpointGenerationMetadata;
    /** The model the failed attempt's requests would have gone to. */
    readonly model?: string;
    readonly error: unknown;
    /** The attempt ended as aborted even when no checkpoint stopped it. */
    readonly aborted?: boolean;
  },
): void {
  try {
    const failure = classifyCompactionFailure(
      input.error,
      input.aborted === true || input.checkpoint?.stopReason === 'aborted',
    );
    logger?.error?.(
      {
        event: 'context_compaction_failed',
        session_id: input.context.sessionId,
        turn_id: input.context.turnId,
        turn_sequence: input.context.turnSequence,
        attempt_id: input.attemptId,
        phase: input.phase,
        thinking_level: input.thinkingLevel,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.checkpoint === undefined
          ? {}
          : {
              response_content_kinds: [...input.checkpoint.responseContentKinds],
              stop_reason: input.checkpoint.stopReason,
              output_tokens: input.checkpoint.outputTokens,
            }),
        error_code: failure?.[0] ?? 'UNKNOWN_ERROR',
        error_stage: failure?.[1] ?? 'unknown',
        ...captureCompactionSizeDiagnosticsFields(input.error),
      },
      '[local-runtime-v2] context compaction failed',
    );
  } catch {
    // Engineering diagnostics must never change the compaction outcome.
  }
}

const COMPACTION_SIZE_DIAGNOSTIC_FIELDS = [
  ['historyMessageCount', 'history_message_count'],
  ['protectedMessageCount', 'protected_message_count'],
  ['protectedInputTokens', 'protected_input_tokens'],
  ['protectedSerializedBytes', 'protected_serialized_bytes'],
  ['providerInputLimit', 'provider_input_limit'],
  ['maxSerializedInputBytes', 'max_serialized_input_bytes'],
  ['beforeInputTokens', 'before_input_tokens'],
  ['beforeSerializedBytes', 'before_serialized_bytes'],
  ['afterInputTokens', 'after_input_tokens'],
  ['afterSerializedBytes', 'after_serialized_bytes'],
] as const;

/** Content-free sizing facts attached by the compaction algorithm, when present. */
function captureCompactionSizeDiagnosticsFields(
  error: unknown,
): Readonly<Record<string, number | boolean>> {
  try {
    if (error === null || typeof error !== 'object') return {};
    const diagnostics = Reflect.get(error, 'diagnostics');
    if (!isRecord(diagnostics)) return {};
    const fields: Record<string, number | boolean> = {};
    for (const [source, target] of COMPACTION_SIZE_DIAGNOSTIC_FIELDS) {
      const value = diagnostics[source];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        fields[target] = value;
      }
    }
    const hminAvailable = diagnostics['hminAvailable'];
    if (typeof hminAvailable === 'boolean') fields['hmin_available'] = hminAvailable;
    return fields;
  } catch {
    return {};
  }
}

function classifyCompactionFailure(
  error: unknown,
  aborted: boolean,
): readonly [CompactionFailureCode, string] | undefined {
  return (
    captureStableCompactionFailure(error) ??
    (aborted ? (['COMPACTION_ABORTED', 'llm_checkpoint'] as const) : undefined)
  );
}

function captureStableCompactionFailure(
  error: unknown,
): (typeof STABLE_COMPACTION_FAILURES)[number] | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  try {
    const code = Reflect.get(error, 'code');
    const stage = Reflect.get(error, 'stage');
    return STABLE_COMPACTION_FAILURES.find(
      ([stableCode, stableStage]) => code === stableCode && stage === stableStage,
    );
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Readonly<Record<PropertyKey, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
