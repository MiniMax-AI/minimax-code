import type { CompactionSubagentState } from './compat.js';

export type ContextCompactionErrorCode =
  | 'INVALID_HISTORY'
  | 'INVALID_CHECKPOINT'
  | 'CHECKPOINT_PROVIDER_FAILED'
  | 'COMPACTION_INPUT_TOO_LARGE'
  | 'COMPACTION_MODEL_UNAVAILABLE'
  | 'POST_ADMISSION_FAILED';

export type ContextCompactionStage = 'history' | 'llm_checkpoint' | 'post_admission';

export type CheckpointResponseContentKind = 'text' | 'thinking' | 'toolCall' | 'unknown';
export type CheckpointStopReason = 'stop' | 'length' | 'toolUse' | 'error' | 'aborted';

/**
 * `shared_prefix` repeats the main request's system prompt, tools and history
 * so the Provider prompt cache is read; `isolated` sends the checkpoint
 * protocol as its own system prompt without tools.
 */
export type CheckpointRequestShape = 'shared_prefix' | 'isolated';

/** Why a shared-prefix attempt was re-sent in the isolated shape. */
export type CheckpointSharedPrefixFallbackReason = 'tool_call' | 'input_overflow';

/**
 * Tool calls and results the checkpoint left out because they did not pair (legacy v1 histories,
 * interrupted turns). Counts plus the fixed text of the first pairing violation; no history content.
 */
export interface ContextCompactionHistoryRepair {
  readonly violation: string;
  readonly droppedToolCalls: number;
  readonly droppedToolResults: number;
  readonly droppedAssistantMessages: number;
}

export interface SubagentCheckpointStateSource {
  captureSubagents(input: {
    readonly sessionId: string;
  }): Promise<CompactionSubagentState | undefined>;
}

/** Session directories that keep what a checkpoint summary leaves out. */
export interface CheckpointEarlierFiles {
  /**
   * One JSONL of the full history per compaction, written as it commits.
   * Omitted when the agent cannot read them; the summary then names only
   * `toolOutputs`.
   */
  readonly snapshots?: string;
  /** Tool images and oversized tool output. */
  readonly toolOutputs: string;
}

export type EarlierFilesResolver = (sessionId: string) => Promise<CheckpointEarlierFiles>;

/** Runtime-owned ingress fuses and the checkpoint request shape switch. */
export interface ToolResultCompactionConfig {
  /** Per-result pre-History safety fuse. */
  readonly maxInlineBytes?: number;
  /** Raw MCP detail fuse applied after Plugin hooks and before History. */
  readonly mcpDetailsMaxInlineBytes?: number;
  /**
   * Rides the same remote compaction document: whether non-managed Providers
   * send the cache-sharing checkpoint request. Only `false` turns it off.
   */
  readonly checkpointSharedPrefix?: boolean;
}

export interface CheckpointGenerationMetadata {
  readonly responseContentKinds: readonly CheckpointResponseContentKind[];
  readonly stopReason: CheckpointStopReason;
  readonly outputTokens: number;
  /** Present only when the invocation offered a shared prefix. */
  readonly requestShape?: CheckpointRequestShape;
}

/**
 * Content-free sizing facts captured when compaction cannot admit a candidate
 * or a generated checkpoint. Counts, token estimates, and limits only; never
 * message text.
 */
export interface ContextCompactionSizeDiagnostics {
  readonly historyMessageCount: number;
  readonly protectedMessageCount?: number;
  readonly protectedInputTokens?: number;
  readonly protectedSerializedBytes?: number;
  readonly providerInputLimit: number;
  readonly maxSerializedInputBytes?: number;
  readonly hminAvailable?: boolean;
  /** Post-admission sizing: the measured next request before/after replacement. */
  readonly beforeInputTokens?: number;
  readonly beforeSerializedBytes?: number;
  readonly afterInputTokens?: number;
  readonly afterSerializedBytes?: number;
}

export class ContextCompactionError extends Error {
  override readonly name = 'ContextCompactionError';
  readonly diagnostics?: ContextCompactionSizeDiagnostics;

  constructor(
    readonly code: ContextCompactionErrorCode,
    readonly stage: ContextCompactionStage,
    message: string,
    options?: ErrorOptions & { readonly diagnostics?: ContextCompactionSizeDiagnostics },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.diagnostics !== undefined) this.diagnostics = options.diagnostics;
  }
}

/**
 * Why the Provider could not turn a candidate into a checkpoint within one request:
 * the input overflowed the context window, or the shared output budget ran out
 * (for example on reasoning) before any checkpoint text. Diagnostics only; the
 * candidate ladder treats both reasons identically.
 */
export type CheckpointCandidateTooLargeReason = 'input_overflow' | 'output_exhausted';

/**
 * The candidate is too large to checkpoint in one Provider request, normalized
 * at the request boundary. The candidate ladder advances to the next, smaller
 * candidate regardless of `reason`.
 */
export class CheckpointCandidateTooLargeError extends Error {
  override readonly name = 'CheckpointCandidateTooLargeError';

  constructor(
    cause: unknown,
    readonly reason: CheckpointCandidateTooLargeReason = 'input_overflow',
  ) {
    super(
      reason === 'output_exhausted'
        ? 'Checkpoint output budget was exhausted before any checkpoint text.'
        : 'Provider rejected checkpoint input because it exceeded the context limit.',
      { cause },
    );
  }
}

/**
 * Why the Provider rejected the media a checkpoint request carries:
 * `image_limit` for an image count over its limit in any Provider's wording,
 * `media_count` for MiniMax's image or video count limit, `media_content`
 * for an image or video MiniMax cannot decode or that breaks one of its rules.
 */
export type CheckpointCandidateMediaRejectionReason =
  | 'image_limit'
  | 'media_count'
  | 'media_content';

const MEDIA_REJECTION_MESSAGES: Readonly<Record<CheckpointCandidateMediaRejectionReason, string>> =
  {
    image_limit: 'Provider rejected checkpoint input because it carried too many images.',
    media_count:
      'Provider rejected checkpoint input because it carried more images or videos than one request may carry.',
    media_content:
      'Provider rejected checkpoint input because it could not take an image or video it carried.',
  };

/**
 * The Provider rejected the checkpoint request for the media it carries (for
 * example `Too many images in request: 31 > 30`, or MiniMax's
 * `invalid params, 400 (2013)` for a video it cannot decode). Re-sending the
 * same candidate fails identically, so the candidate ladder retries the same
 * history with attachments replaced by text instead of failing (#425).
 */
export class CheckpointCandidateMediaRejectedError extends Error {
  override readonly name = 'CheckpointCandidateMediaRejectedError';

  constructor(
    cause: unknown,
    readonly reason: CheckpointCandidateMediaRejectionReason = 'image_limit',
  ) {
    super(MEDIA_REJECTION_MESSAGES[reason], { cause });
  }
}
