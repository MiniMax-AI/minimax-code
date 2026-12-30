import type {
  LLMModelConfig,
  PiBeforeLlmCallHookInput,
  PiLlmCallPreparedHookInput,
  PiLlmCallPreparedObservation,
  PiTurnFailureHook,
} from '@mavis/agent-core/pi-turn-runner';

import type {
  CompactionModelRole,
  CompactionTokenUsage,
  CompletedContextCompaction,
  ContextCompactionMethod,
  ContextCompactionPhase,
  ContextFootprintSource,
  PostCompactionContextUsage,
} from '../../compaction/host-contracts.js';
import type { AgentEventContext } from '../events/contracts.js';
import type { AcceptedCompactionLease, AgentHostCloseResult } from '../runner/contracts.js';
import type { CredentialedTurnPreparation } from '../preparation/contracts.js';
import type { CompactionModelMode } from './model/compaction-model-selection.js';

/**
 * Everything one compaction needs to call a model other than the Turn's own. The
 * stream is already wrapped in the compaction-scoped transport retry and carries the
 * compaction request phase, so a caller uses it as it is.
 */
export interface CompactionModelBinding {
  readonly model: LLMModelConfig['model'];
  readonly streamFn: NonNullable<LLMModelConfig['streamFn']>;
  readonly thinkingLevel: NonNullable<LLMModelConfig['thinkingLevel']>;
  readonly maxTokens?: PiBeforeLlmCallHookInput['maxTokens'];
  /** Byte cap of this model's requests; the checkpoint takes the smaller of the two routes. */
  readonly maxRequestBodyBytes?: number;
  readonly apiKey?: LLMModelConfig['apiKey'];
  readonly headers?: LLMModelConfig['headers'];
  readonly cacheRetention?: PiBeforeLlmCallHookInput['cacheRetention'];
  readonly payloadTransform?: PiBeforeLlmCallHookInput['payloadTransform'];
  readonly managedProvider?: boolean;
}

export interface CompactionModelPrepareInput {
  readonly sessionId: string;
  readonly turnId: string;
  /** `compaction.model`, in `defaultModel` form. */
  readonly modelKey: string;
  readonly signal?: AbortSignal;
  /**
   * The Host's own request payload transform builder. The compaction model needs the same
   * File API and thinking rewriting the main request gets, and only the Host holds that
   * runtime, so it hands the builder over instead of the resolved transform.
   */
  readonly buildPayloadTransform?: (input: {
    readonly agentConfig: CredentialedTurnPreparation['agentConfig'];
    readonly llm: CredentialedTurnPreparation['llm'];
    readonly sessionId: string;
    readonly signal: AbortSignal;
  }) => CredentialedTurnPreparation['llm']['payloadTransform'];
}

/**
 * The Host's seam to a dedicated compaction model. `prepare` resolves the whole call
 * (credentials, payload transform, retry-wrapped stream) or returns `undefined` when the
 * configured model cannot be resolved at all; the caller then fails this compaction rather
 * than handing it to the Turn's model.
 */
export interface CompactionModelSource {
  settings(): {
    readonly mode: CompactionModelMode;
    readonly modelKey?: string;
    /**
     * The `provider/model` `modelKey` resolves to, when that differs from the configured key.
     * Only the runtime can work this out (an OAuth custom provider runs under its bare
     * provider key), and only it can tell whether the two forms name one route or two.
     * Absent when the configured key already is the runtime key, or when the two cannot be
     * told apart.
     */
    readonly runtimeModelKey?: string;
    /** Cache lifetime assumed for routes whose real one is unknown. */
    readonly defaultCacheTtlMs: number;
  };
  prepare(input: CompactionModelPrepareInput): Promise<CompactionModelBinding | undefined>;
}

// Compactor contracts are owned by the compaction module; AgentHost keeps the
// established names for its consumers and owns only lease, lifecycle, barrier
// and observer contracts below.
export type {
  CheckpointGenerationMetadata,
  CheckpointRequestShape,
  CheckpointResponseContentKind,
  CheckpointSharedPrefixFallbackReason,
  CheckpointStopReason,
  ContextCompactionHistoryRepair,
} from '../../compaction/contracts.js';
export type {
  AutomaticContextCompactionInput,
  AutomaticContextCompactor,
  CheckpointAttemptMetadata,
  CompactionModelRole,
  CheckpointCandidate,
  CompactionTokenUsage,
  CompletedContextCompaction,
  ContextCompactionHooks,
  ContextCompactionPhase,
  ContextCompactionResult,
  ContextCompactor,
  FilteredContextReplacement,
  ManualContextCompactionInput,
  PostCompactionContextUsage,
  SegmentCheckpointCommitPlan,
} from '../../compaction/host-contracts.js';
/**
 * Where a reported `tokensBefore` came from. The compaction module owns the
 * definition; AgentHost re-exports it so its consumers keep one name for it.
 *
 * `provider_anchor` is built from a Provider usage measurement plus a local estimate of only
 * the messages appended since; `local_estimate` came wholly from the local estimator. The
 * distinction matters when explaining a reported number against observed Provider billing.
 */
export type { ContextFootprintSource } from '../../compaction/host-contracts.js';

export interface AgentCompactionInput {
  readonly lease: AcceptedCompactionLease;
  readonly reason?: string;
  readonly customInstructions?: string;
  /**
   * The user's context reset of a Bunny main conversation instead of a
   * compaction (context reset spec 3, 4); what happened to a running Turn first.
   */
  readonly contextReset?: Pick<
    SegmentContextResetInput,
    'hadRunningTurn' | 'forcedStop' | 'requestedAtMs'
  >;
}

export type CompactionOutcome =
  | {
      readonly status: 'completed';
      readonly compactionId: string;
      readonly messagesBefore: number;
      readonly messagesAfter: number;
      readonly tokensBefore: number;
      readonly tokensAfter: number;
      readonly contextUsage?: PostCompactionContextUsage;
      /**
       * A Codex PostCompact Hook stopped further processing after the history
       * commit. The compaction remains successful and must not be rolled back.
       */
      readonly hookStopReason?: string;
    }
  | {
      readonly status: 'unchanged';
      readonly reason: 'nothing-to-compact';
    }
  | {
      readonly status: 'aborted';
      readonly reason?: string;
    }
  | {
      readonly status: 'failed';
      readonly error: unknown;
    };

export interface ContextCompactionLifecycleMetadata {
  /** Opaque Host-owned identity for this compactor invocation. */
  readonly attemptId: string;
  readonly compactionId: string;
  readonly method: ContextCompactionMethod;
  readonly strategyVersion: string;
  readonly phase: ContextCompactionPhase;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly serializedBytesBefore: number;
  readonly serializedBytesAfter: number;
  /** See `CompletedContextCompactionBase.tokensBeforeSource`; absent when unknown. */
  readonly tokensBeforeSource?: ContextFootprintSource;
  /** Counted only after this metadata reaches durable History completion. */
  readonly hmidOverflowRecovered?: true;
  readonly contextUsage?: PostCompactionContextUsage;
  readonly tokenUsage?: CompactionTokenUsage;
  /** A background segment rebuild committed at a turn start: no compaction card. */
  readonly background?: true;
  /** No display record for this attempt, committed or failed. */
  readonly hidden?: true;
}

/** Why a compaction failed in a way naming a model explains. */
export type CompactionFailureReason = 'model_unavailable' | 'model_error';

/**
 * Stable code of a failed or aborted compaction attempt: the same set the
 * `context_compaction_failed` log line reports as `error_code`. Metrics label it in lower
 * snake_case.
 */
export type CompactionFailureCode =
  | 'INVALID_HISTORY'
  | 'INVALID_CHECKPOINT'
  | 'CHECKPOINT_PROVIDER_FAILED'
  | 'COMPACTION_INPUT_TOO_LARGE'
  | 'COMPACTION_MODEL_UNAVAILABLE'
  | 'POST_ADMISSION_FAILED'
  | 'COMPACTION_ABORTED'
  | 'UNKNOWN_ERROR';

/**
 * Display-only failure facts for the compaction failure card: which model this compaction used
 * or wanted, and why it failed. Never model content and never persisted beyond the display
 * record — the upstream error text stays in the log.
 */
export interface CompactionFailureDisplay {
  readonly reason: CompactionFailureReason;
  /** `provider/model` of the model this compaction used, or would have. */
  readonly model: string;
}

export interface ContextCompactionLifecycle {
  completeCommittedHistory(input: {
    readonly context: AgentEventContext;
    readonly attemptId: string;
    readonly operationId: string;
    readonly committedRevision: string;
    readonly metadata: ContextCompactionLifecycleMetadata;
    /**
     * Which model billed this attempt, carried in process only: the persisted metadata keeps
     * the token totals alone, so the metric reads the role from here. Absent when the attempt
     * never reached a model.
     */
    readonly modelRole?: CompactionModelRole;
  }): Promise<void>;
  failCommittedHistory(input: {
    readonly context: AgentEventContext;
    /** Identifies the exact attempt being failed, even when metadata is invalid. */
    readonly attemptId: string;
    readonly error: unknown;
    readonly metadata?: ContextCompactionLifecycleMetadata;
    /** The attempt shows no display record. */
    readonly display?: false;
    /**
     * Present only when a model caused the failure, so the failure card can say which one.
     * Absent for every other failure, which keeps the card as it was.
     */
    readonly failure?: CompactionFailureDisplay;
  }): Promise<void>;
}

export interface ContextCompactionBarrier {
  begin(sessionId: string, attemptId: string, turnId?: string): Promise<void>;
  end(sessionId: string, attemptId: string): void;
  endTurn(sessionId: string, turnId: string): void;
}

interface ContextCompactionObservationBase {
  readonly context: AgentEventContext;
  readonly attemptId: string;
}

export type ContextCompactionObservation = ContextCompactionObservationBase &
  (
    | {
        readonly status: 'started';
        readonly reason?: string;
        /** The attempt runs without any display record (start, card or failure). */
        readonly display?: false;
      }
    | {
        readonly status: 'completed';
        readonly compactionId: string;
        readonly messagesBefore: number;
        readonly messagesAfter: number;
        readonly tokensBefore: number;
        /** Where `tokensBefore` came from; absent when the attempt predates the field. */
        readonly tokensBeforeSource?: ContextFootprintSource;
        readonly tokensAfter: number;
        readonly contextUsage?: PostCompactionContextUsage;
        readonly tokenUsage?: CompactionTokenUsage;
      }
    | {
        readonly status: 'unchanged';
        readonly reason?: string;
      }
    | {
        readonly status: 'aborted' | 'failed';
        readonly compactionId?: string;
        readonly reason?: string;
        /** The token totals alone; which model billed them never reaches a published fact. */
        readonly tokenUsage?: CompactionTokenUsage;
        /**
         * Which model billed this attempt, carried in process only: the metric reads it from
         * here rather than from the token totals a subscriber may see.
         */
        readonly modelRole?: CompactionModelRole;
        /** Stable failure code of this attempt; absent only on an observer call without one. */
        readonly errorCode?: CompactionFailureCode;
      }
  );

export interface ContextCompactionObserver {
  /**
   * Non-authoritative live fact. AgentHost supplies a detached, recursively
   * frozen snapshot and never awaits this callback when deciding the
   * compaction outcome.
   */
  observe(input: ContextCompactionObservation): void | Promise<void>;
}

export interface AgentHostCompactionControl {
  beginClose(lease: AcceptedCompactionLease): AgentHostCloseResult;
}

/**
 * Model route of one finished Turn, reused by the background compaction it
 * may start: same model resolution, auth refresh and transport retry.
 */
export interface SegmentCompactionRoute {
  readonly model: LLMModelConfig['model'];
  /** `withLLMRetry(composeStreamFn(llm))` with the `compaction` scope. */
  readonly streamFn: NonNullable<LLMModelConfig['streamFn']>;
  readonly thinkingLevel: NonNullable<LLMModelConfig['thinkingLevel']>;
  readonly maxTokens?: number;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly payloadTransform?: PiBeforeLlmCallHookInput['payloadTransform'];
  /** False on managed-login routes and when the remote shared-prefix switch is off. */
  readonly sharedPrefixAllowed: boolean;
}

/** One rebuilt segment ready to replace the active history. */
export interface SegmentCompactionCommit {
  readonly result: Extract<
    CompletedContextCompaction,
    { readonly method: 'llm_segment_checkpoint' }
  >;
  /** Runs once the history replacement is durable (media, delivery baseline, traces). */
  readonly afterCommit: () => Promise<void>;
}

export type SegmentBeforeLlmOutcome =
  | { readonly kind: 'continue' }
  | { readonly kind: 'replace'; readonly commit: SegmentCompactionCommit }
  /**
   * Run the default compaction ladder instead: the segment rebuild failed, or
   * the request repeats one the provider rejected and needs its recovery.
   * `quiet`: that compaction leaves no display record. With `timeLimitMs` the
   * request cannot be sent as it is: the ladder gets that long, then the Turn
   * fails with {@link SEGMENT_COMPACTION_TIMEOUT}.
   */
  | {
      readonly kind: 'default';
      readonly reason: string;
      readonly quiet?: true;
      readonly timeLimitMs?: number;
    }
  /** Stop the request: a rebuild the Turn depends on could not be made. */
  | { readonly kind: 'fail'; readonly reason: string };

/** Turn failure reason when compaction did not get the request under the input limit in time. */
export const SEGMENT_COMPACTION_TIMEOUT = 'bunny_compaction_timeout';

/** How a Turn of the segment profile ended. */
export interface SegmentTurnSettlement {
  readonly status: 'completed' | 'aborted' | 'failed';
  /** A completed Turn that waits for the user's answer. */
  readonly waitingForUser?: boolean;
}

/** The segment profile of one accepted Turn. */
export interface SegmentCompactionTurn {
  beforeLlm(
    input: PiBeforeLlmCallHookInput,
    hooks: {
      /** Called right before a synchronous rebuild starts; it begins the compaction attempt. */
      readonly onRebuildStarted: () => Promise<void>;
      /** Called before an emergency rebuild: it holds the history, nothing is shown or asked. */
      readonly onEmergencyRebuildStarted: () => Promise<void>;
      readonly sharedPrefixAllowed: boolean;
      /** The Turn's model route for a rebuild that outlives it, as the Turn end hands over. */
      readonly backgroundRoute?: () => SegmentCompactionRoute;
    },
  ): Promise<SegmentBeforeLlmOutcome>;
  /** The Turn is about to fail; absent when the profile does not recover failures. */
  readonly onTurnFailing?: PiTurnFailureHook;
  /**
   * The Turn's preparation failed with `error`. `repaired`: what the failure
   * points at was repaired, so the Turn prepares once more; `not_handled`: it
   * fails as it does today. Absent when the profile repairs nothing; never throws.
   */
  readonly repairPreparation?: (error: unknown) => Promise<'repaired' | 'not_handled'>;
  /**
   * The session identifier the Turn's model requests carry, read as each is
   * sent; absent when they carry the Session ID.
   */
  readonly providerSessionId?: () => string;
  /** The Turn settled, whatever its outcome; it never throws. */
  finish(settlement: SegmentTurnSettlement): void;
}

/**
 * Turn-boundary seam of the segment (Bunny) compaction profile. AgentHost
 * asks it at every Turn start whether the Session uses the profile; a ready
 * background result is committed there, through `commit`, before the Turn
 * reads its history. Background compaction itself runs outside any Turn.
 */
export interface SegmentCompactionTurnPort {
  beginTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly commit: (commit: SegmentCompactionCommit) => Promise<void>;
    /** Text this Turn adds to the history; a commit that leaves no room for it is deferred. */
    readonly pendingInputText?: string;
  }): Promise<SegmentCompactionTurn | undefined>;
  /** The Turn settled; a background compaction may start outside it. */
  endTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly route: SegmentCompactionRoute;
  }): void;
  /**
   * The final main request view, observed just before it is sent; the
   * observation it returns sees the body the request sends.
   */
  observeMainRequest(input: PiLlmCallPreparedHookInput): PiLlmCallPreparedObservation | undefined;
  /**
   * Whether this Session uses the segment profile. A Bunny Session never picks a dedicated
   * compaction model, not even when a manual `/compact` hands over to the default ladder
   * after a failed rebuild. Absent: the Host cannot tell, and asks nothing.
   */
  usesSegmentProfile?(sessionId: string): boolean;
  /**
   * Manual `/compact`: drops any pending background result and rebuilds the
   * segment synchronously. Undefined: the Session uses the default profile,
   * or the rebuild failed and the default manual compaction runs instead.
   */
  compactManual(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly route: SegmentCompactionRoute;
    readonly expectedMessageCount: number;
    readonly systemPrompt?: string;
    readonly tools?: PiBeforeLlmCallHookInput['tools'];
    readonly signal?: AbortSignal;
    /** Called once the Bunny rebuild actually starts; it begins the compaction attempt. */
    readonly onStarted?: () => void | Promise<void>;
  }): Promise<SegmentCompactionCommit | undefined>;
  /**
   * The session identifier the Session's model requests carry outside a
   * Turn, read as each is sent; undefined when they carry the Session ID.
   */
  providerSessionId?(sessionId: string): Promise<(() => string) | undefined>;
  /**
   * The user's context reset of a Bunny main conversation (context reset
   * spec 4 to 7): a new segment of the handoff header alone, without a model
   * request. Undefined: the Session is not one the reset applies to.
   */
  resetContext?(input: SegmentContextResetInput): Promise<SegmentContextResetOutcome | undefined>;
}

/** One context reset, run under the compaction lease that holds the Session. */
export interface SegmentContextResetInput {
  readonly sessionId: string;
  /** The reset's own compaction Turn. */
  readonly turnId: string;
  /** A Turn was running when the reset was asked for, and was stopped first (3.1). */
  readonly hadRunningTurn: boolean;
  /** That Turn did not stop within the stop timeout and was ended by force (3.1). */
  readonly forcedStop: boolean;
  /** When the reset was asked for, Unix ms; the trace's duration starts here. */
  readonly requestedAtMs: number;
}

export type SegmentContextResetOutcome =
  | {
      readonly status: 'completed';
      readonly resetId: string;
      readonly messagesBefore: number;
      readonly tokensBefore: number;
      readonly tokensAfter: number;
    }
  | {
      readonly status: 'failed';
      readonly category: 'write_failed' | 'database' | 'other';
      readonly error: unknown;
    };
