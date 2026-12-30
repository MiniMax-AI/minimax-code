import type { SessionBackgroundTaskWait } from '@mavis/shared/global-events';
import type { AppDb } from '../../infra/db/client.js';
import type { InputSafetyDecision } from '../content-safety/index.js';
import type {
  PromptSuggestionReadResult,
  AgentHost,
  AgentHostExecutionRequest,
  AgentHostCompactionControl,
  AgentHostSteeringMessage,
  AgentHostTurnControl,
  AgentHostTurnOutcome,
  AgentHostTurnProvenance,
  AgentHostInputAttachment,
  AgentHostUserInput,
  CompactionOutcome,
  HarnessHistory,
  HarnessPluginHookLifecycle,
  TurnOutputContract,
  RequiredAgentEventProjector,
} from '@mavis/harness';
import type {
  AgentTurnTerminal,
  CanonicalHistoryEnvelope,
  CommittedQueueCapability,
  PtcCrashRecoveryTerminalFact,
  QueueClaimAcceptanceLookup,
  QueueCommittedFact,
  QueueDispatchCapability,
  QueueDispatchClaim,
  QueueItem,
  QueueServiceError,
  SessionHistoryMutationCapability,
  SessionHistorySnapshot,
  SessionHistorySnapshotReader,
  SessionMaintenanceGuard,
  SessionSystemCanonicalHistoryProvider,
  TurnAdmissionPriority,
  TurnAdmissionPriorityFence,
  UserMessageId,
} from '../session-system/index.js';
import type {
  FindTurnClientRequestBindingsInput,
  QueueIngressIdentity,
  TurnAdmissionPolicy,
  TurnAdmissionRejectionReason,
  TurnAdmissionUserInputResume,
  TurnClientRequestBinding,
  TurnIngressReceipt,
  TurnSessionAdmissionCapability,
  TurnSubmissionPreparation,
} from './admission-contracts.js';
import type { DesktopSubagentConcurrency } from './execution/subagent-concurrency-admission.js';
import type {
  SideMessageDeliveryCallOptions,
  SideMessageFallbackEvent,
  SideMessageRaceReason,
  SteerDeliveryFaultPort,
  UndeliveredSideMessage,
  UndeliveredSideMessageRecord,
  UndeliveredSideMessageRecorder,
} from './execution/steering/side-message/contracts.js';
import type {
  TurnProcessLifecycle,
  TurnSteeringObserver,
} from './execution/turn-controller/contracts.js';
import type { CoordinatorTurnExtension } from './lifecycle/coordinator-extension.js';

export type {
  AgentHostInputAttachment,
  AgentHostTurnOutcome,
  AgentHostTurnProvenance,
  AgentHostUserInput,
} from '@mavis/harness';
export type {
  TurnAdmissionPolicy,
  TurnAdmissionRejectionReason,
  TurnSubmissionPreparation,
  TurnSubmissionPreparationResult,
} from './admission-contracts.js';
export type { CoordinatorTurnExtension } from './lifecycle/coordinator-extension.js';
export type {
  SideMessageDeliveryCallOptions,
  SideMessageFallbackEvent,
  SideMessageRaceReason,
  SteerDeliveryFaultKind,
  SteerDeliveryFaultPort,
  UndeliveredSideMessage,
  UndeliveredSideMessageRecord,
  UndeliveredSideMessageRecorder,
} from './execution/steering/side-message/contracts.js';

export type QueueDispatchDisposition = 'ready' | 'defer' | 'cancel';
type TurnSubmissionQueueDisposition = Exclude<QueueDispatchDisposition, 'ready'>;

export type QueueSteerDispatchResult =
  | {
      readonly status: 'started';
      readonly mode: 'accepted' | 'duplicate';
      readonly queueItemId: string;
      readonly turnId: string;
    }
  | { readonly status: 'not-claimed' }
  | { readonly status: 'deferred' | 'cancelled'; readonly queueItemId: string }
  | {
      readonly status: 'rejected';
      readonly queueItemId: string;
      readonly reason: TurnAdmissionRejectionReason;
    };

export type QueueSteerConsumeOutcome =
  | { readonly mode: 'steered' | 'duplicate'; readonly turnId: string }
  | {
      readonly mode: 'activated';
      readonly turnId: string;
      readonly completion: Promise<AgentHostTurnOutcome>;
    };

/** Application-only control seam for claim-then-steer send-now. */
export interface QueueSteerControl {
  prepareDelivery(claim: QueueDispatchClaim, turnId: string): Promise<void>;
  observe(
    claim: QueueDispatchClaim,
    result: Extract<ActivateTurnResult, { readonly accepted: true }>,
  ): void;
  claim(input: {
    readonly sessionId: string;
    readonly itemId: string;
  }): Promise<QueueDispatchClaim | undefined>;
  /** Settles the claimed item after the steer admission durably succeeded. */
  consume(claim: QueueDispatchClaim, outcome: QueueSteerConsumeOutcome): Promise<void>;
  release(claim: QueueDispatchClaim): Promise<void>;
}

export type AbortTurnResult =
  | { readonly status: 'aborted' | 'released'; readonly turnId: string }
  | { readonly status: 'abort-timeout'; readonly turnId: string }
  | { readonly status: 'not-running' | 'turn-mismatch' };

export interface AbortTurnInput {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly reason: string;
  /**
   * Who asks for the abort, when `reason` alone does not say. Noted on the Turn's abort
   * signal for the eval terminal fact, and read only to tell a stop the user made from one
   * Bunny made under the same `user_stop` reason (the Session's stop source).
   */
  readonly initiator?: string;
  /** Runs after exact ownership accepts the abort, before waiting for release. */
  readonly onAccepted?: () => void | Promise<void>;
  /**
   * Called once, synchronously, at the moment the Turn this abort was accepted
   * for releases its Session: before the abort resolves, and before the next
   * Turn can be registered. The abort path holds no Session lock, so a caller
   * that must tell this Turn's work from the next Turn's needs this moment, not
   * the (later) moment the abort returns. Never called for `not-running` or
   * `turn-mismatch`; after `abort-timeout` it still fires if the Turn releases
   * later. Must not throw; a failure is logged and ignored.
   */
  readonly onReleased?: () => void;
}

export interface TurnPreparationProjection {
  projectStarted(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly turnSequence: number;
    readonly eventId: string;
    /** The accepted Turn's origin; display projections use it to tell dispatches apart. */
    readonly provenance?: { readonly source: string };
  }): Promise<void>;
}

export interface TurnFailureProjection {
  project(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly turnSequence: number;
    readonly eventId: string;
    readonly error: unknown;
    /** Pre-Host cancellation shares terminal projection without reporting an execution failure. */
    readonly status?: 'aborted';
    /** Who asked for that cancellation, when the abort recorded it; tells a user stop apart. */
    readonly abortInitiator?: string;
    /** The failed Turn's origin, when the caller still has its request. */
    readonly provenance?: { readonly source: string };
    /** Suppresses global `session.abort` / `session.error` during pre-delivery rollback until revocation fails. */
    readonly skipGlobalTerminalEvent?: boolean;
  }): Promise<void>;
}

/** Opaque producer hook; TurnSystem does not know Task or task-store semantics. */
interface TurnSteerPreDelivery {
  accept(input: {
    readonly mode: 'activated' | 'steered';
    readonly turnId: string;
  }): void | Promise<void>;
}

interface TurnMessageDeliveryOptions {
  readonly propagateDeliveryFailure?: true;
  readonly unstartedFromTurnIds?: readonly string[];
  readonly beforeSubmit?: (turnId: string) => Promise<void>;
  readonly createdAt?: number;
  /** Internal stable display identity used when one producer may steer or activate. */
  readonly messageKey?: string;
  readonly userMessageId?: UserMessageId;
  readonly hideUserMessage?: boolean;
  readonly displayContent?: string;
  readonly displayAttachments?: readonly Readonly<Record<string, unknown>>[];
  readonly onAccepted?: (
    result: Extract<ActivateTurnResult, { readonly accepted: true }>,
  ) => void | Promise<void>;
  readonly beforeStart?: () => void | Promise<void>;
  readonly preDelivery?: TurnSteerPreDelivery;
}

export interface TurnMessageSubmission {
  readonly immediateSendBatch?: import('../session-system/index.js').QueueImmediateSendBatch;
  readonly sessionId: string;
  readonly input: AgentHostUserInput;
  readonly inputSafetyDecision?: InputSafetyDecision;
  readonly provenance: AgentHostTurnProvenance;
  readonly requestedTurnId?: string;
  readonly clientRequestId?: string;
  readonly clientIntent?: string;
  /** Explicit foreground recovery, independent of a one-shot Plan mode change. */
  readonly resumePausedQueue?: boolean;
  readonly userMessageId?: UserMessageId;
  readonly delivery?: TurnMessageDeliveryOptions;
}

type DirectTurnAdmissionPriority = Extract<
  TurnAdmissionPriority,
  {
    readonly kind:
      | 'retry-continuation'
      | 'user-input-resume'
      | 'selected-queue-item'
      | 'paused-queue-send';
  }
>;

type TurnContinuationAdmissionPriority = Extract<
  TurnAdmissionPriority,
  { readonly kind: 'turn-continuation' }
>;

/** Internal message-delivery activation shape with an explicit priority class. */
export interface TurnActivationSubmission extends TurnMessageSubmission {
  readonly outputContract?: TurnOutputContract;
  readonly executionDeadlineAtMs?: AgentHostExecutionRequest['executionDeadlineAtMs'];
  readonly admissionPriority?: DirectTurnAdmissionPriority;
  /** Queue item identity carried onto the persisted user message. */
  readonly sourceMessageId?: string;
  readonly resume?: TurnAdmissionUserInputResume;
  /**
   * Stable id of the Query this submission's producer already admitted durably.
   *
   * Set when a delivery re-routes the same user submission to a fresh Turn, so
   * that Turn binds the Query the user actually asked instead of admitting the
   * same text a second time under its own id.
   */
  readonly admittedQueryId?: string;
  /** Per-item receipt ids admitted with `clientRequestId` in the same ledger write. */
  readonly receiptAliases?: readonly string[];
}

export interface ResumeUserInputSubmission extends Omit<
  TurnMessageSubmission,
  'clientRequestId' | 'provenance'
> {
  readonly provenance: Omit<AgentHostTurnProvenance, 'source'> & {
    readonly source: 'questionnaire';
  };
  readonly resume: TurnAdmissionUserInputResume;
}

export interface SubmitTurnSubmission extends TurnMessageSubmission {
  readonly outputContract?: TurnOutputContract;
  /** Immediate process-local execution only; never persisted in Queue. */
  readonly executionDeadlineAtMs?: AgentHostExecutionRequest['executionDeadlineAtMs'];
  /**
   * false means immediate admission or rejection. true durably queues one
   * message and immediately wakes dispatch.
   */
  readonly allowQueue: boolean;
  readonly queuePlacement?: 'front';
  readonly dedupeKey?: string;
  readonly expiresAt?: number;
}

/** Durable, non-Turn display projection for a rejected channel queue submission. */
export interface QueueSubmissionRejectionDelivery {
  find(input: SubmitTurnSubmission): Promise<QueueServiceError | undefined>;
  record(input: {
    readonly submission: SubmitTurnSubmission;
    readonly userMessageId: UserMessageId;
    readonly error: QueueServiceError;
  }): Promise<void>;
}

/** Internal message-delivery-to-execution seam, never exposed by TurnService. */
export interface DirectTurnSubmission extends Omit<
  TurnActivationSubmission,
  'admissionPriority' | 'delivery' | 'requestedTurnId'
> {
  readonly genuineUserQueryText: string;
  readonly requestedTurnId?: string;
  /** True only when Message delivery committed a visible user-query bubble. */
  readonly requiresInputReview?: boolean;
  readonly candidateCreatedAtMs?: number;
  readonly executionStart?: Promise<void>;
  readonly preDelivery?: TurnSteerPreDelivery;
  readonly admissionPriority?: DirectTurnAdmissionPriority | TurnContinuationAdmissionPriority;
  readonly executionMode?: 'continuation';
  /** Continuation admitted while the previous Turn was a runtime failure. */
  readonly continuationAfterFailedTurn?: true;
  readonly signal?: AbortSignal;
}

/** Internal Queue-to-Turn execution seam, never exposed by TurnService. */
export interface QueueTurnSubmission {
  readonly immediateSendBatch?: import('../session-system/index.js').QueueImmediateSendBatch;
  readonly sessionId: string;
  readonly input: AgentHostUserInput;
  readonly genuineUserQueryText: string;
  readonly inputSafetyDecision?: InputSafetyDecision;
  /** True only when Message delivery committed a visible user-query bubble. */
  readonly requiresInputReview?: boolean;
  readonly ingress: QueueIngressIdentity;
  readonly queueSelection?: 'fifo' | 'exact' | 'continued-fifo';
  /**
   * GOAL-05: queue rows that gave up their FIFO position for this claim, so the
   * admitting transaction fences against the same set that selection skipped.
   */
  readonly yieldedQueueItemIds?: readonly string[];
  readonly userMessageId?: UserMessageId;
  readonly requestedTurnId?: string;
  readonly candidateCreatedAtMs: number;
  readonly executionStart?: Promise<void>;
  readonly clientIntent?: string;
}

/** Queue delivery metadata consumed by the TurnSystem-owned message workflow. */
export interface QueueTurnDeliveryInput extends Omit<
  QueueTurnSubmission,
  'executionStart' | 'genuineUserQueryText'
> {
  readonly hideUserMessage?: boolean;
  readonly displayContent?: string;
  readonly displayAttachments?: readonly Readonly<Record<string, unknown>>[];
  readonly unstartedFromTurnIds?: readonly string[];
  readonly beforeSubmit?: (turnId: string) => Promise<void>;
  readonly beforeStart?: (turnId: string) => Promise<void>;
  readonly onAccepted?: (result: Extract<ActivateTurnResult, { readonly accepted: true }>) => void;
}

export type ActivateTurnResult =
  | {
      readonly accepted: true;
      readonly turnId: string;
      readonly acceptedAtMs: number;
      readonly completion: Promise<AgentHostTurnOutcome>;
    }
  | {
      readonly accepted: false;
      readonly reason: TurnAdmissionRejectionReason;
      readonly queueDisposition?: TurnSubmissionQueueDisposition;
    }
  | { readonly accepted: false; readonly reason: 'duplicate'; readonly turnId: string };

export type SubmitTurnResult =
  | {
      readonly accepted: true;
      readonly mode: 'started';
      readonly turnId: string;
      readonly completion: Promise<AgentHostTurnOutcome>;
    }
  | {
      readonly accepted: true;
      readonly mode: 'queued';
      readonly turnId: string;
      readonly completion: Promise<AgentHostTurnOutcome>;
      readonly queue: {
        readonly itemId: string;
        readonly position: number;
        /** Pending queued items plus an active Turn ahead of this submission. */
        readonly ahead: number;
        /**
         * The admission dispatch already claimed this item into a Turn of its
         * own: the Session was idle and the work is running now. False for an
         * item still waiting, including one at the head blocked by a cap.
         */
        readonly dispatched?: boolean;
        /** True when `clientRequestId` replayed an item already in the Queue. */
        readonly replayed?: boolean;
      };
    }
  | Exclude<ActivateTurnResult, { readonly accepted: true }>;

export type TurnContinuationState = 'unavailable' | 'available' | 'running' | 'waiting-for-user';

export interface InspectTurnContinuationResult {
  readonly state: TurnContinuationState;
}

export interface ContinueTurnInput {
  readonly sessionId: string;
  /** Server-owned Turn identity for a continuation bound to durable work (e.g. task child round). */
  readonly requestedTurnId?: string;
  readonly remoteControl?: boolean;
  readonly unattended?: boolean;
  readonly signal?: AbortSignal;
  readonly onAccepted?: (input: { readonly turnId: string }) => void | Promise<void>;
}

export type ContinueTurnResult =
  | ActivateTurnResult
  | { readonly accepted: false; readonly reason: 'unavailable' | 'waiting-for-user' };

export interface ConversationEditAdmissionInput {
  readonly sessionId: string;
  readonly operationId: string;
  readonly content: string;
  readonly attachments: readonly AgentHostInputAttachment[];
  readonly displayAttachments?: readonly Readonly<Record<string, unknown>>[];
  readonly remoteControl?: boolean;
}

export type ConversationEditAdmissionResult = SubmitTurnResult & {
  readonly userMessageId: UserMessageId;
};

export interface RequestCompactionInput {
  readonly sessionId: string;
  readonly requestedTurnId?: string;
  readonly candidateCreatedAtMs?: number;
  readonly reason?: string;
  readonly customInstructions?: string;
  readonly onStarted?: () => Promise<void>;
}

export type RequestCompactionResult =
  | {
      readonly accepted: true;
      readonly turnId: string;
      readonly outcome: CompactionOutcome;
    }
  | {
      readonly accepted: false;
      readonly reason: TurnAdmissionRejectionReason;
    }
  | { readonly accepted: false; readonly reason: 'duplicate'; readonly turnId: string };

export interface SteerSessionInput extends TurnMessageSubmission {
  readonly createdAt?: number;
  readonly producerId: string;
  readonly idempotencyKey: string;
  readonly outputContract?: TurnOutputContract;
  /** Optional chat summary for a newly activated Turn; never part of active steering. */
  readonly activationDisplayContent?: string;
  /** Composer model selection applies only if delivery activates a fresh Turn. */
  readonly modelSelectionScope?: 'activation-only';
  /**
   * Model stripped by activation-only scope before a steered join. Only the
   * exit-boundary requeue reads it, so the follow-up query keeps the user's
   * explicit choice; active consumption never applies it mid-turn.
   */
  readonly requeueModel?: AgentHostUserInput['model'];
  /** Admission priority applied only if delivery activates a fresh Turn. */
  readonly admissionPriority?: DirectTurnAdmissionPriority;
  /** Queue item identity carried onto the persisted user message. */
  readonly sourceMessageId?: string;
  readonly preDelivery?: TurnSteerPreDelivery;
  /**
   * Per-item receipt ids bound to the Turn that admits or joins this steer. Setting them
   * makes the producer receipt durable, like `preDelivery`.
   */
  readonly receiptAliases?: readonly string[];
}

export type SteerSessionResult =
  | {
      readonly delivered: true;
      readonly mode: 'steered' | 'duplicate';
      readonly turnId: string;
    }
  | {
      readonly delivered: true;
      readonly mode: 'activated';
      readonly turnId: string;
      readonly completion: Promise<AgentHostTurnOutcome>;
    }
  | {
      readonly delivered: false;
      readonly reason:
        | TurnAdmissionRejectionReason
        | 'active-model-override-unsupported'
        | 'computer-use-requires-new-turn'
        | 'plan-mode-requires-new-turn'
        | 'delivery-closed';
    };

/**
 * Outcome of one user side message. `delivered` includes a duplicate of an
 * already accepted steer. `rejected` keeps a non-race rejection unchanged.
 * `undelivered` carries the message when even the Queue fallback failed.
 */
export type SideMessageDeliveryResult =
  | {
      readonly status: 'delivered';
      readonly result: Extract<SteerSessionResult, { readonly delivered: true }>;
    }
  | {
      readonly status: 'queued';
      readonly race: SideMessageRaceReason | 'already-queued';
      readonly turnId: string;
      readonly completion: Promise<AgentHostTurnOutcome>;
      readonly queue: {
        readonly itemId: string;
        readonly position: number;
        readonly ahead: number;
      };
    }
  | {
      readonly status: 'rejected';
      readonly reason: Extract<SteerSessionResult, { readonly delivered: false }>['reason'];
    }
  | {
      readonly status: 'undelivered';
      readonly race: SideMessageRaceReason;
      readonly message: UndeliveredSideMessage;
      /** Present when the message was kept as an undelivered row and its Goal paused. */
      readonly record?: UndeliveredSideMessageRecord;
    };

export interface HistoryForkInput {
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly targetWorkspaceDir: string;
  /** Frozen inclusive complete-prefix boundary used by side conversations. */
  readonly throughMessageId?: string;
  /** Target compacted generation when forking at a committed compaction boundary. */
  readonly targetGeneration?: number;
  /** Preferred inclusive canonical Assistant boundary, plus the results of its own tool calls. */
  readonly throughAssistantMessageId?: string;
  /** Compatibility boundary for legacy Display rows without an Assistant identity. */
  readonly beforeUserMessageId?: UserMessageId;
  /** Best-effort rewind of dropped Turn diffs in an isolated target workspace. */
  readonly rewindTargetWorkspace?: boolean;
  readonly operationId: string;
  readonly continuation?: {
    readonly previousWorkspaceDir: string;
    readonly currentWorkspaceDir: string;
    readonly currentBranch: string;
  };
  /** A durable, hidden message that separates inherited context from a side conversation. */
  readonly hiddenContextBoundary?: {
    readonly kind: string;
    readonly content: string;
  };
}

/** Boundary fields that decide which canonical prefix a Fork would copy. */
export type HistoryForkBoundaryInput = Pick<
  HistoryForkInput,
  | 'sourceSessionId'
  | 'targetGeneration'
  | 'throughMessageId'
  | 'throughAssistantMessageId'
  | 'beforeUserMessageId'
>;

export interface HistoryForkBoundaryInspection {
  /** False when the selected prefix would end inside an unfinished tool call. */
  readonly settled: boolean;
}

export interface HistoryRewindInput {
  readonly sessionId: string;
  readonly fromUserMessageIdInclusive: UserMessageId;
  readonly operationId: string;
  readonly rewindTurnDiff?: boolean;
  /**
   * Display can commit a user row before its Turn reaches Canonical History.
   * Accepted when the Turn is absent canonically, or its only records are hidden
   * background cadence reminders in the active generation before user persistence.
   */
  readonly displayOnlyBoundary?: {
    readonly turnId: string;
    readonly subsequentUserMessageIds: readonly UserMessageId[];
    readonly affectedTurnIds: readonly string[];
  };
}

export interface FrozenSideChatHistory {
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly snapshots: readonly SessionHistorySnapshot[];
  readonly historyRevision: string;
  readonly sourceMessageId?: string;
  /** Streams one archived generation (records stay on disk); valid only while captureDisplay runs. */
  readonly forEachSnapshotRecord: SessionHistorySnapshotReader['forEach'];
}

export interface SideChatHistoryPreparationInput<T> {
  readonly sourceSessionId: string;
  readonly target: Parameters<SessionHistoryMutationCapability['stageUnpersisted']>[0]['target'];
  readonly signal?: AbortSignal;
  readonly captureDisplay: (history: FrozenSideChatHistory) => Promise<{
    readonly display: T;
  }>;
}

export interface PreparedSideChatHistory<T> {
  readonly historyRelativeDir: string;
  readonly targetRevision: string;
  readonly messageCount: number;
  readonly historyRevision: string;
  readonly sourceMessageId?: string;
  readonly display: T;
  rollback(): Promise<void>;
}

export interface HistoryForkResult {
  readonly generation: number;
  readonly historyRevision: string;
}

export type TurnDiffRewindOutcome =
  | { readonly status: 'not-requested' }
  | { readonly status: 'no-diff' }
  | { readonly status: 'rewound'; readonly revertedTurnIds: readonly string[] }
  | {
      readonly status: 'failed-after-rewind';
      readonly revertedTurnIds: readonly string[];
      readonly errorCode: 'conflict' | 'io-failed';
    };

export interface TurnDiffRewindSkipEvent {
  readonly sessionId: string;
  readonly operationId: string;
  readonly phase: 'preflight' | 'apply';
  readonly reason: 'conflict' | 'io-failed' | 'projection-error';
  readonly error?: unknown;
}

export interface HistoryRewindResult {
  readonly generation: number;
  readonly historyRevision: string;
  readonly deletedMessageIds: readonly string[];
  readonly affectedTurnIds: readonly string[];
  readonly partiallyRetainedTurnIds: readonly string[];
  readonly turnDiffRewind: TurnDiffRewindOutcome;
}

export interface TurnForkProjectionCapability {
  forkPrefix(input: {
    readonly operationId: string;
    readonly sourceSessionId: string;
    readonly targetSessionId: string;
    readonly targetWorkspaceDir: string;
    readonly retainedTurnIds: readonly string[];
    readonly rewindTargetWorkspace?: boolean;
  }): Promise<void>;
}

export interface TurnRewindProjectionCapability {
  preflight(input: {
    readonly operationId: string;
    readonly sessionId: string;
    readonly fullyDeletedTurnIds: readonly string[];
    readonly partiallyRetainedTurnIds: readonly string[];
  }): Promise<void>;
  apply(input: {
    readonly operationId: string;
    readonly sessionId: string;
  }): Promise<Exclude<TurnDiffRewindOutcome, { readonly status: 'not-requested' }>>;
  deleteTurns(input: {
    readonly sessionId: string;
    readonly turnIds: readonly string[];
  }): Promise<void>;
}
/** Stable consumer-facing TurnSystem capability. */
export interface TurnService {
  prepareSideChat<T>(
    input: SideChatHistoryPreparationInput<T>,
  ): Promise<PreparedSideChatHistory<T>>;
  fork(input: HistoryForkInput): Promise<HistoryForkResult>;
  /** Read-only Fork preflight with the exact prefix rule of `fork()`; creates nothing. */
  inspectForkBoundary?(input: HistoryForkBoundaryInput): Promise<HistoryForkBoundaryInspection>;
  rewind(input: HistoryRewindInput): Promise<HistoryRewindResult>;
  submit(input: SubmitTurnSubmission): Promise<SubmitTurnResult>;
  resumeUserInput(input: ResumeUserInputSubmission): Promise<ActivateTurnResult>;
  inspectContinuation(sessionId: string): Promise<InspectTurnContinuationResult>;
  continueTurn(input: ContinueTurnInput): Promise<ContinueTurnResult>;
  steer(input: SteerSessionInput): Promise<SteerSessionResult>;
  /**
   * User side message (a person typing into a running conversation): steers
   * like `steer`, and on a turn-switch race enqueues the same message instead.
   */
  deliverSideMessage(
    input: SteerSessionInput,
    options?: SideMessageDeliveryCallOptions,
  ): Promise<SideMessageDeliveryResult>;
  abort(input: AbortTurnInput): Promise<AbortTurnResult>;
  requestCompaction(input: RequestCompactionInput): Promise<RequestCompactionResult>;
  /** Explicit user command: wake FIFO Queue draining without resuming a persisted Turn. */
  dispatchSessionQueue(sessionId: string): Promise<QueueSteerDispatchResult>;
  /** Internal Queue mutation/release wake used by compatibility composition. */
  dispatchQueue(sessionId: string): Promise<void>;
  sessionDeletion(sessionId: string, cleanup: () => Promise<void>): Promise<void>;
  /**
   * Optional next-message suggestion control. Scoped to one exact settled Turn
   * of one Session so a stale cancel can never affect a newer Turn.
   */
  readonly miniAppQuality?: import('@mavis/harness').MiniAppQualityReviewPort;
  readonly promptSuggestion?: {
    /** True only when it actually cancelled that Turn's in-flight request. */
    cancel(sessionId: string, turnId: string): boolean;
    /**
     * Restores an already generated suggestion. Issues no model request and
     * spends no quota. Returns a status instead of text whenever the result must
     * not be resurrected.
     */
    read(sessionId: string, turnId: string): PromptSuggestionReadResult;
  };
}

/** Queue execution seam implemented by the TurnSystem-owned message-delivery workflow. */
export interface QueueTurnExecutor {
  execute(input: QueueTurnDeliveryInput): Promise<ActivateTurnResult>;
}

/** Narrow controls injected into AgentHost after TurnSystem creates its owners. */
export interface TurnSystemHostCapabilities {
  /** The coordinator extension once bound; undefined before. */
  readonly coordinatorExtension?: () => CoordinatorTurnExtension | undefined;
  readonly turnControl: AgentHostTurnControl & AgentHostCompactionControl;
  readonly turnFacts: RequiredAgentEventProjector;
  readonly pluginHookSessionOwnership: {
    prepare(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly ownershipClaimId: string;
    }): Promise<void>;
    activate(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly ownershipClaimId: string;
    }): Promise<void>;
  };
}

export interface TurnSystemSessionCapabilities {
  readonly canonicalHistory: Pick<
    SessionSystemCanonicalHistoryProvider,
    'inspectActive' | 'append'
  >;
  readonly sessions: {
    readonly repository: {
      has(sessionId: string): Promise<boolean>;
      /** Turn and terminal outcome the AgentHost last reported for the Session. */
      readAgentTurnTerminal(sessionId: string): Promise<AgentTurnTerminal | undefined>;
    };
    readonly historyMutation: SessionHistoryMutationCapability;
    readonly recovery: {
      recoverPreviousProcess(input: {
        readonly processStartedAtMs: number;
        readonly protectedSessionIds?: readonly string[];
        readonly terminalFacts?: readonly PtcCrashRecoveryTerminalFact[];
      }): Promise<{
        readonly interruptedSessionIds: readonly string[];
        readonly recoveredPtcTurnIds?: readonly string[];
      }>;
    };
    readonly deletion: {
      begin(
        sessionId: string,
      ): Promise<{ readonly status: 'started' | 'already-deleting' | 'not-found' }>;
      complete(sessionId: string): void;
      readonly turnAdmission: TurnSessionAdmissionCapability;
    };
  };
  readonly queue: {
    readonly priorityFence: TurnAdmissionPriorityFence;
    readonly createDispatch: (acceptance: QueueClaimAcceptanceLookup) => QueueDispatchCapability;
    readonly submission: Pick<
      CommittedQueueCapability,
      | 'requireMutableSession'
      | 'enqueue'
      /** All-or-nothing split admission used by the steering requeue lane. */
      | 'enqueueBatch'
      | 'list'
      | 'get'
      | 'pauseIfPending'
      | 'findByClientRequestId'
    >;
    readonly facts: {
      subscribe(subscriber: (facts: readonly QueueCommittedFact[]) => void): () => void;
    };
  };
  readonly agentProjection: {
    readonly preparation: TurnPreparationProjection;
    readonly failures: TurnFailureProjection;
  };
}

/**
 * Narrow seam for the user-stop cascade, implemented by the local Runtime
 * composition. TurnSystem deliberately holds no background-task knowledge.
 */
export interface UserStopCascadePort {
  /** Runs synchronously before abort; delivery window opens immediately. */
  begin(sessionId: string): UserStopCascadeRun | undefined;
  /** True when a finished turn still owns active background work eligible for stop cascade. */
  hasActiveBackgroundWork?(sessionId: string, turnId: string): Promise<boolean>;
}

/**
 * How a stop came to be accepted: the controller's identity check passed (it ran
 * `onAccepted`), or nothing was running at all. A rejected stop is neither.
 */
export type UserStopAcceptance = 'controller_accepted' | 'not_running';

/**
 * Where a stop fixed its target boundary: the stopped Turn released the Session,
 * or the controller reported that nothing was running.
 */
export type UserStopBoundarySource = 'released' | 'not_running';

export interface UserStopCascadeRun {
  /**
   * Side effects a stop may only have once it is accepted (pausing the Goal).
   * Idempotent; must never throw; resolves after Session scope resolution and
   * the pause attempt.
   */
  accept(how: UserStopAcceptance): Promise<void>;
  /**
   * Fixes the target boundary now. Both sources are the last moment before the
   * next Turn can be admitted — the stop itself holds no Session lock and is
   * still pausing the Goal — so that Turn's work stays out of this stop.
   * Synchronous (it runs inside the controller's release); the first boundary
   * wins; must never throw.
   */
  markBoundary(source: UserStopBoundarySource): void;
  /** Detached follow-up; must never throw and never block the stop response. */
  complete(result: AbortTurnResult): void;
  /**
   * The abort itself failed, so there is nothing to cascade from. Releases the
   * delivery window `begin` opened; must never throw.
   */
  cancel(reason: string): void;
}

export interface InitializeTurnSystemOptions {
  readonly onBackgroundTaskWaitChanged?: (
    state: SessionBackgroundTaskWait & { sessionId: string },
  ) => void;
  /** Observes the number of in-process Turns; must not change Turn behavior. */
  readonly onActiveTurnCountChanged?: (count: number) => void;
  readonly db: AppDb;
  readonly steeringObserver?: TurnSteeringObserver;
  /** 不消费插话的执行方在当前轮结束后再从队列读取消息。 */
  readonly supportsSteering?: (sessionId: string) => boolean;
  /**
   * Host-injected user-stop cascade. Absent in embeddings/tests, which then keep
   * exactly today's behaviour: a stop aborts the Turn and nothing else.
   */
  readonly userStop?: UserStopCascadePort;
  /**
   * Sessions the context reset reason resets (context reset spec 1.1); absent: it compacts.
   * `ended` hears each reset that held a Session end and release it, completed or failed.
   */
  readonly contextReset?: {
    eligible(sessionId: string): Promise<boolean>;
    ended?(reset: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly compactionId?: string;
    }): void;
  };
  readonly logger?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
    error?(fields: Record<string, unknown>, message: string): void;
    debug?(fields: Record<string, unknown>, message: string): void;
  };
  readonly sessions: TurnSystemSessionCapabilities;
  readonly processStartedAtMs: number;
  readonly createHost: (capabilities: TurnSystemHostCapabilities) => AgentHost | Promise<AgentHost>;
  /**
   * Harness history behind continuation inspection. Production composition binds
   * the same Harness whose bound host `createHost` returns.
   */
  readonly harnessHistory: HarnessHistory;
  /** Runs after message delivery settles and before Host capability capture. */
  readonly beforeStart?: (input: {
    readonly input: AgentHostUserInput;
    readonly sessionId: string;
    readonly turnId: string;
    readonly turnSequence?: number;
    /** `provenance.source` of the request (`api` for the local user's own message). */
    readonly source: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
    /**
     * The messages a merged batch turn runs, each with its own provenance; `input` joins their
     * texts, so only this tells who wrote which.
     */
    readonly immediateSendBatch?: AgentHostExecutionRequest['immediateSendBatch'];
    readonly signal: AbortSignal;
  }) => Promise<void | (() => void)>;
  /**
   * The Turn began settling on any path (completed, failed, aborted, pre-Host or failed
   * admission); runs once per Turn, after admission cancellation closed. Must not throw.
   */
  readonly onTurnSettling?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
  }) => void;
  readonly createMessageDelivery: (input: {
    readonly execution: {
      execute(input: DirectTurnSubmission | QueueTurnSubmission): Promise<ActivateTurnResult>;
    };
  }) => {
    readonly activation: {
      execute(input: TurnActivationSubmission): Promise<ActivateTurnResult>;
    };
    readonly queue: QueueTurnExecutor;
  };
  /**
   * Decision v5 fall-to-session display projection: commits one
   * admitted-but-unconsumed user steer as its visible `steered_user` row
   * (delivery-service `consumeSteering` semantics without `session.start`).
   * When missing, teardown batches degrade to the requeue lane.
   */
  readonly commitSteeringTeardownProjection?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
  }) => Promise<void>;
  /**
   * Fires after a fall-to-session commit made one steer durable in both the
   * display and the canonical history (what the next model request reads).
   * Used to record delivery of product-owned steering such as AskUser answers.
   */
  readonly onSteeringTeardownCommitted?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
  }) => void | Promise<void>;
  /**
   * Whether the Session's Agent is a trusted built-in coordinator, read the way
   * the tool authority decides it. The steering teardown commit has no Agent
   * config, so without this a coordinator's fall-to-session peer message keeps
   * the ordinary `session_send` reply note, which its catalog hides. Absent:
   * every Session reads as ordinary.
   */
  readonly receiverIsCoordinator?: (sessionId: string) => boolean | Promise<boolean>;
  readonly turnSettlement?: {
    settle(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: 'completed' | 'failed' | 'aborted';
    }): Promise<void>;
    /** Called once TurnSystem has exhausted its settle retries for this Turn. */
    abandon?(input: { readonly sessionId: string; readonly turnId: string }): Promise<void>;
  };
  /**
   * A queued item is about to run as `turnId` after it was asked for, or tried,
   * under other Turn ids (a redelivery mints a fresh id). Called before the
   * Turn is submitted, so owners keyed by the requested id can follow it.
   */
  readonly onQueuedTurnIdentity?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly previousTurnIds: readonly string[];
  }) => void;
  /**
   * Durable QA capture for submission-time Query admission.
   *
   * Queued and steered Queries are admitted where they are accepted, not where
   * they are consumed, so a Query that never reaches a Turn is still recorded.
   */
  readonly sessionClio?: {
    admitQuery(input: {
      readonly sessionId: string;
      readonly queryId: string;
      readonly genuineUserQueryText: string;
      readonly originalInstructionText: string;
      readonly source: string;
      readonly occurredAtMs: number;
    }): Promise<void>;
  };
  readonly nowMs?: () => number;
  readonly makeTurnId?: () => string;
  readonly makeLeaseId?: () => string;
  readonly makeDeletionOwnerId?: () => string;
  readonly isLeaseOwnerAlive?: (ownerId: string) => boolean | undefined;
  readonly isLeaseOwnerCurrent?: (ownerId: string) => boolean;
  readonly runtimeRecoveryRetryMs?: number;
  readonly resumeSessionDeletion?: (sessionId: string) => Promise<void>;
  /** Reconciles producer-owned tasks only after durable Turn recovery has committed. */
  /** 启动或 Turn 恢复进展后扫描 Task；true 表示仍需观察外部 owner。 */
  readonly onRuntimeRecovery?: (recoveredTurnIds: readonly string[]) => Promise<boolean | void>;
  /** 无变化时只检查已观察的 owner/task，全部收敛后返回 false。 */
  readonly pollRuntimeRecovery?: () => Promise<boolean>;
  readonly onRuntimeRecoveryFailure?: (input: {
    readonly sessionId: string;
    readonly error: unknown;
  }) => void;
  readonly disposeRuntimeSession: (sessionId: string) => Promise<void>;
  readonly admissionPolicy?: TurnAdmissionPolicy;
  /** Desktop composition only: wakes and recovers queued Task children after durable release. */
  readonly subagentConcurrency?: Pick<
    DesktopSubagentConcurrency,
    'wakeQueuedSiblings' | 'recoverQueuedTaskChildren' | 'occupancy'
  >;
  readonly submissionPreparation?: TurnSubmissionPreparation;
  readonly forkProjections: TurnForkProjectionCapability;
  readonly rewindProjections: TurnRewindProjectionCapability;
  readonly onTurnDiffRewindSkipped?: (event: TurnDiffRewindSkipEvent) => void;
  readonly classifyQueuedItem?: (
    item: QueueItem,
  ) => QueueDispatchDisposition | Promise<QueueDispatchDisposition>;
  /**
   * GOAL-05: a deferred autonomous item yields the FIFO head for the rest of
   * one drain pass when queued user work is waiting behind it. The item keeps
   * its queue position and identity and is re-examined on the next pass.
   */
  readonly shouldYieldFifoPosition?: (item: QueueItem) => boolean | Promise<boolean>;
  readonly wakesQueueWhileWaitingForUser?: (sessionId: string) => boolean | Promise<boolean>;
  readonly onQueueWakeFailure?: (input: {
    readonly sessionId: string;
    readonly error: unknown;
  }) => void;
  /**
   * Runtime-owned channel admission replaces any caller/session model with
   * the bound Agent's current resolved group before an immediate Turn starts.
   */
  readonly resolveChannelInputModel?: (input: {
    readonly sessionId: string;
    readonly input: AgentHostUserInput;
    readonly provenance: AgentHostTurnProvenance;
  }) => Promise<AgentHostUserInput['model'] | undefined>;
  readonly queueSubmissionRejections?: QueueSubmissionRejectionDelivery;
  /** Side message fallback diagnostics: verification fault port and the fallback log. */
  readonly sideMessages?: {
    readonly faults?: SteerDeliveryFaultPort;
    readonly observe?: (event: SideMessageFallbackEvent) => void;
    readonly undelivered?: UndeliveredSideMessageRecorder;
    readonly nowMs?: () => number;
  };
}

/**
 * The provenance a running Turn was admitted with, readable in-process.
 *
 * A `turn-continuation` Turn resumes an earlier Turn's input and writes NO user
 * message row of its own, so its `continuedFromTurnId` exists only here — the durable
 * message source can never answer for it. Held by the active-Turn entry, so it
 * disappears with the Turn: terminal, abort, force-release and rollback all release
 * that entry, which is what keeps this from accumulating.
 */
export interface ActiveTurnProvenance {
  readonly source: string;
  readonly routingFingerprint?: string;
  readonly sourceContext?: Readonly<Record<string, unknown>>;
}

export interface TurnSystemOwner {
  /** Binds the coordinator extension, once the coordination owners exist. */
  bindCoordinatorExtension(extension: CoordinatorTurnExtension): void;
  readonly turns: TurnService;
  /**
   * Plugin Hook Session lifecycle of the harness behind this TurnSystem; the
   * runtime composition adds it, a bare TurnSystem has none.
   */
  readonly pluginHooks?: HarnessPluginHookLifecycle;
  /**
   * Closes the harness behind this TurnSystem (`HarnessRuntimeLifecycle.close`)
   * after its Turns have drained; the runtime composition adds it.
   */
  readonly closeHarness?: () => Promise<void>;
  /** Desktop composition only: point-in-time Task-child occupancy of one parent Session. */
  readonly subagentOccupancy?: DesktopSubagentConcurrency['occupancy'];
  /** Prevents new Turn admission while one Session lifecycle mutation is committed. */
  readonly sessionLifecycle: {
    runExclusive<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
    tryRunExclusive?<T>(
      sessionId: string,
      operation: (signal?: AbortSignal) => Promise<T>,
    ): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }>;
  };
  readonly pluginHookSessionOwnership: {
    latest(sessionId: string): Promise<
      | {
          readonly ownershipClaimId: string;
          readonly turnId: string;
          readonly claimedAtMs: number;
        }
      | undefined
    >;
    tryClaimSessionEnd(input: {
      readonly sessionId: string;
      readonly ownershipClaimId: string;
      readonly sessionEndClaimId: string;
      readonly reason: 'archive' | 'clear' | 'logout' | 'resume_other' | 'idle_timeout';
    }): Promise<{ readonly status: 'claimed' | 'superseded' | 'already-claimed' }>;
    completeSessionEnd(input: {
      readonly sessionId: string;
      readonly ownershipClaimId: string;
      readonly sessionEndClaimId: string;
    }): Promise<boolean>;
  };
  readonly queueSteer: QueueSteerControl;
  readonly inspection?: {
    backgroundTaskWait?(sessionId: string): SessionBackgroundTaskWait | undefined;
    activeTurnId(sessionId: string): string | undefined;
    /**
     * The provenance the Session's active Turn was admitted with; undefined when the
     * Session is idle or the Turn carried none.
     *
     * The ONLY readable record of a `turn-continuation` Turn's `continuedFromTurnId`:
     * such a Turn resumes an earlier Turn's input and writes no user message row of its
     * own, so the durable message source can never answer for it. Gone as soon as the
     * Turn is released.
     */
    activeTurnProvenance?(sessionId: string): ActiveTurnProvenance | undefined;
    /**
     * Decision v3 ask_user suppression probe: true while the session's active
     * Turn holds admitted-but-unconsumed user-producer steering.
     */
    hasPendingUserSteering?(sessionId: string): boolean;
    /**
     * AskUser v2 sync-wait probe: true when user-authored input was queued
     * for the session at or after `sinceMs` (see hasUserQueueInputSince).
     */
    hasQueuedUserInputSince?(sessionId: string, sinceMs: number): Promise<boolean>;
    activeTurn(sessionId: string): Promise<
      | {
          readonly turnId: string;
          readonly busyReason: 'turn' | 'compaction';
          readonly locallyOwned: boolean;
          /** Present only when another live Runtime sharing this dataDir owns the Turn. */
          readonly ownedByOtherRuntime?: true;
        }
      | undefined
    >;
    /** Durable previous-turn boundary for transient assignment snapshots. */
    previousTurnStartedAt?(sessionId: string, turnId: string): Promise<number | undefined>;
    latestTurnActivity?(sessionId: string): Promise<
      | {
          readonly turnId: string;
          readonly acceptedAtMs: number;
          readonly completedAtMs?: number;
          readonly activityAtMs: number;
        }
      | undefined
    >;
    /** Latest admitted execution Turn (`busyReason = 'turn'`), excluding standalone compactions. */
    latestExecutionTurn?(sessionId: string): Promise<
      | {
          readonly turnId: string;
          readonly acceptedAtMs: number;
          readonly completedAtMs?: number;
          readonly safetyWithdrawal?: import('@mavis/harness').TurnSafetyWithdrawal;
        }
      | undefined
    >;
    /** Durable safety withdrawal classification recorded for a settled Turn, if any. */
    turnSafetyWithdrawal?(
      sessionId: string,
      turnId: string,
    ): Promise<import('@mavis/harness').TurnSafetyWithdrawal | undefined>;
    /** Durable admission `source` recorded in `turn_ingress` (survives message row retraction). */
    turnIngressSource?(
      sessionId: string,
      turnId: string,
    ): Promise<{ readonly source?: string } | undefined>;
    /** Durable `continuedFromTurnId` persisted when a `turn-continuation` Turn was admitted. */
    continuedFromTurnId?(sessionId: string, turnId: string): Promise<string | undefined>;
  };
  /** Process shutdown admission gate; transport owners may request a safe drain. */
  readonly processLifecycle: TurnProcessLifecycle;
  readonly maintenance: SessionMaintenanceGuard;
  readonly receipts: {
    findReceipt(turnId: string): Promise<TurnIngressReceipt | undefined>;
    findClientRequestBindings(
      input: FindTurnClientRequestBindingsInput,
    ): Promise<readonly TurnClientRequestBinding[]>;
  };
  readonly trustedEditSubmission: {
    submit(input: ConversationEditAdmissionInput): Promise<ConversationEditAdmissionResult>;
  };
  ready(): Promise<void>;
  recoverQueuedSubagents(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
