import type {
  LLMModelConfig,
  PiAgentMessage,
  PiBeforeLlmCallHookInput,
  LLMRequestSettledEvent,
} from '@mavis/agent-core/pi-turn-runner';
import type { ContextUsagePromptRange, ContextUsageSnapshot } from '@mavis/agent-core/protocol';

import type { CanonicalHistoryMessages } from '../contracts/history.js';
import type { ContextFootprintSource } from './algorithm/context-footprint.js';
import type {
  CheckpointGenerationMetadata,
  CheckpointRequestShape,
  CheckpointSharedPrefixFallbackReason,
  ContextCompactionHistoryRepair,
} from './contracts.js';

/**
 * Contracts between a Host and the context compactors. The Host owns leases,
 * lifecycle, barriers and observers; these types only describe compactor input,
 * results and hooks.
 */

export type CheckpointCandidate = 'h0' | 'hall' | 'hvideo' | 'hmid' | 'hmin';
type CheckpointAttemptOutcome =
  | 'generated'
  | 'input_too_large'
  | 'output_exhausted'
  | 'aborted'
  | 'failed';

export interface CompactionTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly incomplete: boolean;
  /**
   * Which model sent this invocation's requests. One invocation runs one model: a dedicated
   * compaction model that cannot finish fails the compaction instead of handing it to the
   * Turn's model.
   *
   * Never part of the persisted `compaction` message metadata; metrics and logs only.
   */
  readonly modelRole?: CompactionModelRole;
}

export interface CheckpointAttemptMetadata {
  readonly candidate: CheckpointCandidate;
  /** One-based logical Provider attempt number. */
  readonly attemptNumber: number;
  readonly outcome: CheckpointAttemptOutcome;
  /** Elapsed time inside the Provider generation request only. */
  readonly durationMs: number;
  /** Safe structural size; message bodies are never exposed. */
  readonly inputMessageCount?: number;
}

export type ContextCompactionPhase = PiBeforeLlmCallHookInput['phase'] | 'manual';

/** Which model ran a compaction: the Turn's own, or one dedicated to compaction. */
export type CompactionModelRole = 'turn' | 'dedicated';

/**
 * The checkpoint request's own model facts when a model other than the Turn's generates
 * the summary. The automatic trigger, the reported footprint and the final admission all
 * stay on the Turn's model: they describe the next main request, which the Turn's route
 * still sends. Only the checkpoint request itself follows these.
 */
export interface CompactionCheckpointModel {
  /** Model description of the checkpoint request; its context window is already the effective one. */
  readonly model: LLMModelConfig['model'];
  /** Output cap of the dedicated model; absent uses the model's own. */
  readonly maxTokens?: number;
  /** Byte cap of the checkpoint request; absent keeps the caller's own cap. */
  readonly maxSerializedInputBytes?: number;
}

export interface ManualContextCompactionInput {
  readonly sessionId: string;
  readonly messages: readonly PiAgentMessage[];
  readonly model: LLMModelConfig['model'];
  readonly thinkingLevel: PiBeforeLlmCallHookInput['thinkingLevel'];
  readonly maxSerializedInputBytes?: number;
  readonly apiKey?: LLMModelConfig['apiKey'];
  readonly headers?: LLMModelConfig['headers'];
  readonly streamFn?: LLMModelConfig['streamFn'];
  readonly maxTokens?: PiBeforeLlmCallHookInput['maxTokens'];
  readonly cacheRetention?: PiBeforeLlmCallHookInput['cacheRetention'];
  readonly payloadTransform?: PiBeforeLlmCallHookInput['payloadTransform'];
  readonly systemPrompt?: PiBeforeLlmCallHookInput['systemPrompt'];
  readonly tools?: PiBeforeLlmCallHookInput['tools'];
  /** Attribution ranges in the final system prompt, including its assembly prefix. */
  readonly contextUsagePromptRanges?: readonly ContextUsagePromptRange[];
  /** Host-selected checkpoint request shape; absent means `isolated`. */
  readonly checkpointRequestShape?: CheckpointRequestShape;
  /** A dedicated compaction model runs the checkpoint; absent uses `model`. */
  readonly checkpointModel?: CompactionCheckpointModel;
  readonly signal?: AbortSignal;
  readonly customInstructions?: string;
}

interface CompletedContextCompactionBase {
  readonly status: 'completed';
  readonly compactionId: string;
  readonly strategyVersion: string;
  readonly replacementMessages: CanonicalHistoryMessages;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly tokensBefore: number;
  /**
   * Where `tokensBefore` came from. Absent on results produced before this field existed.
   *
   * A completed LLM checkpoint always reports `local_estimate` here, because the number comes
   * from the paired measurement, which is measured fresh on both sides and never consults an
   * anchor. The possibly-anchored trigger value is recorded on the checkpoint summary message
   * instead, so the two can legitimately disagree within one compaction.
   */
  readonly tokensBeforeSource?: ContextFootprintSource;
  readonly tokensAfter: number;
  readonly serializedBytesBefore: number;
  readonly serializedBytesAfter: number;
  /** Hmin recovered from the single Hmid Provider overflow. */
  readonly hmidOverflowRecovered?: true;
  readonly tokenUsage?: CompactionTokenUsage;
  /**
   * Post-compaction Context Usage measured over the replacement messages.
   * Absent when the estimate could not be produced; a successful compaction is
   * never downgraded because observability failed.
   */
  readonly contextUsage?: PostCompactionContextUsage;
}

export type ContextCompactionMethod = 'llm_checkpoint' | 'llm_segment_checkpoint';

/**
 * Prefix replacement plan of a Bunny segment rebuild: which replacement
 * messages keep an active record verbatim, and the covered prefix the result
 * was built from. The history lane rejects the commit when the prefix or the
 * segment changed in the meantime.
 */
export interface SegmentCheckpointCommitPlan {
  /** Source index in the history the result replaces, or null for a new host message. */
  readonly sourceIndexes: readonly (number | null)[];
  readonly coveredCount: number;
  readonly prefixDigest: string;
  readonly expectedSegmentId: string | null;
  /** Committed from a background result: no compaction card is shown. */
  readonly background: boolean;
  /** No display record at all, not even when the commit fails (an emergency rebuild). */
  readonly hidden?: true;
}

export type CompletedContextCompaction = CompletedContextCompactionBase &
  (
    | {
        readonly method: 'llm_checkpoint';
        readonly summary: string;
        readonly segment?: never;
      }
    | {
        readonly method: 'llm_segment_checkpoint';
        readonly summary: string;
        readonly segment: SegmentCheckpointCommitPlan;
      }
  );

/**
 * Immediate local estimate published so Context Usage surfaces (CLI status
 * line, Desktop donut) drop right after compaction instead of waiting for the
 * next provider-anchored turn.
 */
export interface PostCompactionContextUsage extends ContextUsageSnapshot {
  readonly totalCountSource: 'LOCAL_ESTIMATE';
}

export interface FilteredContextReplacement {
  readonly status: 'replaced';
  readonly reason: 'internal-context-filter';
  readonly replacementId: string;
  readonly strategyVersion: string;
  readonly replacementMessages: CanonicalHistoryMessages;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
}

export type ContextCompactionResult =
  | CompletedContextCompaction
  | FilteredContextReplacement
  | {
      readonly status: 'unchanged';
      readonly reason: 'nothing-to-compact';
    };

export interface ContextCompactionHooks {
  /** Called when the trigger matches and the required one-shot policy starts. */
  readonly onStarted: () => void | Promise<void>;
  /** One bounded observation for each Provider checkpoint request that actually runs. */
  readonly onCheckpointAttemptSettled?: (metadata: CheckpointAttemptMetadata) => void;
  /** Safe terminal generation metadata; checkpoint prose and thinking are never exposed. */
  readonly onCheckpointGenerated?: (metadata: CheckpointGenerationMetadata) => void;
  /** A shared-prefix checkpoint attempt was re-sent in the isolated shape. */
  readonly onCheckpointSharedPrefixFallback?: (
    reason: CheckpointSharedPrefixFallbackReason,
  ) => void;
  /** Unpaired tool calls and results were left out of the checkpoint input. */
  readonly onHistoryRepaired?: (repair: ContextCompactionHistoryRepair) => void;
  /** Every physical Provider request in this compact invocation. */
  readonly onProviderRequestSettled?: (event: LLMRequestSettledEvent) => void;
  /** Returns the invocation-wide Provider usage snapshot, if a request ran. */
  readonly getProviderTokenUsage?: () => CompactionTokenUsage | undefined;
}

export type AutomaticContextCompactionInput = Readonly<
  Pick<
    PiBeforeLlmCallHookInput,
    | 'sessionId'
    | 'phase'
    | 'messages'
    | 'model'
    | 'streamFn'
    | 'apiKey'
    | 'headers'
    | 'maxTokens'
    | 'cacheRetention'
    | 'payloadTransform'
    | 'systemPrompt'
    | 'tools'
    | 'thinkingLevel'
    | 'signal'
    | 'recovery'
  > & {
    readonly maxSerializedInputBytes?: number;
    /** Host-selected checkpoint request shape; absent means `isolated`. */
    readonly checkpointRequestShape?: CheckpointRequestShape;
    /** A dedicated compaction model runs the checkpoint; absent uses `model`. */
    readonly checkpointModel?: CompactionCheckpointModel;
  }
>;

export interface AutomaticContextCompactionProbe {
  readonly shouldStart: boolean;
}

export interface AutomaticContextCompactor {
  /**
   * Synchronous trigger probe. A false result lets the Host
   * avoid detaching a history that will be returned to the Provider unchanged.
   * Implementations must use the same trigger semantics as compactBeforeLlm.
   */
  probeBeforeLlm?(input: AutomaticContextCompactionInput): AutomaticContextCompactionProbe;
  compactBeforeLlm(
    input: AutomaticContextCompactionInput,
    hooks?: ContextCompactionHooks,
  ): Promise<ContextCompactionResult>;
}

export interface ContextCompactor {
  compactManual(
    input: ManualContextCompactionInput,
    hooks?: ContextCompactionHooks,
  ): Promise<ContextCompactionResult>;
}

/**
 * Re-exported so AgentHost's compaction contracts reach it through this Host
 * contract module instead of the compaction algorithm internals.
 */
export type { ContextFootprintSource } from './algorithm/context-footprint.js';
