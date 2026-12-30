import type {
  PiTurnTiming,
  PiBeforeLlmCallHook,
  PiOnLlmCallPreparedHook,
  PiTurnFailureHook,
  PiBeforeToolCallHook,
  PiHistoryChangedHookInput,
  PiTurnHooks,
  TurnEventReporter,
} from '@mavis/agent-core/pi-turn-runner';
import type { TurnToolCallContent } from '@mavis/agent-core/event-bridge';
import type { RuntimeEvent } from '@mavis/agent-core/protocol';
import type { AssemblyResult, TurnAssemblyCtx } from '@mavis/agent-runtime';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { SessionContext, UserMessageId } from '../../contracts/session.js';
import type {
  CanonicalContinuationState,
  CanonicalHistoryChange,
  CanonicalHistorySnapshot,
  HistoryReconcileIntent,
} from '../history/contracts.js';
import type {
  AgentExecutionSnapshot,
  AgentHostCanonicalUserInput,
  AgentHostExecutionRequest,
  AgentHostResumeFrom,
  AgentHostTurnProvenance,
  AgentHostUserInput,
  ContextUsagePromptRange,
  CredentialedTurnPreparation,
} from '../preparation/contracts.js';
import type { AgentHostPluginHookHandler } from '../plugin-hook-contracts.js';
import type {
  AgentHostTurnCapabilityView,
  PluginMcpRuleSubject,
} from '../assembly/turn-capability-lifecycle.js';
import type { PluginHookEventInput } from '@mavis/plugin-hooks';
import type { TurnSafetyWithdrawal } from './gateway/safety-withdrawal.js';
import { CHANNEL_STEER_PRODUCER_ID } from '@mavis/shared';
import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { QUESTIONNAIRE_ANSWER_STEERING_PRODUCER } from '@mavis/shared/questionnaire';

type BeforeToolCallContext = Parameters<PiBeforeToolCallHook>[0];

export type AgentHostMcpRuleSubject = PluginMcpRuleSubject;

export interface AcceptedLeaseBase {
  readonly sessionId: string;
  readonly turnId: string;
  readonly leaseId: string;
  /** Durable accepted order mapped to downstream `turnSequence` fences. */
  readonly acceptedSequence: number;
  /** Exact wall-clock committed with the durable admission receipt. */
  readonly acceptedAtMs: number;
  readonly signal: AbortSignal;
}

/**
 * Shared accepted ownership proof. Its shape intentionally preserves the v2
 * TurnController lease fence without a registry, cast, or object-identity side
 * channel.
 */
export interface AcceptedTurnLease extends AcceptedLeaseBase {
  readonly busyReason: 'turn';
}

export interface AcceptedCompactionLease extends AcceptedLeaseBase {
  readonly busyReason: 'compaction';
}

/** Facts observed by AgentHost while settling one accepted Turn. */
type AgentHostFileChangeObservationKind =
  | 'no_observed_change'
  | 'change_observed'
  | 'uncertain'
  | 'recording_failed';

/**
 * Host-owned observation shape. It records runtime evidence only; product
 * compatibility boundaries decide how to project it into their own contracts.
 */
export interface AgentHostFileChangeObservation {
  readonly fileChange: AgentHostFileChangeObservationKind;
  readonly changedFiles?: readonly string[];
  readonly observationNotes: readonly string[];
}

/**
 * One PTC script file the Turn wrote to disk. Recorded from the save tool
 * result, never from what the model says it saved.
 */
export interface AgentHostSavedPtcScript {
  readonly path: string;
  readonly scope: 'project' | 'user';
  readonly description?: string;
  readonly overwritten: boolean;
}

export interface AgentHostCommittedFacts {
  readonly fileChangeObservation?: AgentHostFileChangeObservation;
  /** Successful task_output reads observed in-process; confirmation is post-commit Host work. */
  readonly backgroundTaskReadCandidates?: readonly string[];
  /**
   * Rounds this Turn's resumed-task reminder block announced. Confirmation is
   * post-commit Host work, so a Turn that never carried the block has none.
   */
  readonly resumedTaskReminderIds?: readonly string[];
  /** Files already exist, so this is carried on failed and aborted turns too. */
  readonly savedPtcScripts?: readonly AgentHostSavedPtcScript[];
}

export type AgentHostTurnOutcome =
  | {
      readonly status: 'completed';
      /** Durable product wait; settlement must not wake ordinary Queue work. */
      readonly waitingForUser?: true;
      readonly historyReconcile?: HistoryReconcileIntent;
      readonly safetyWithdrawal?: TurnSafetyWithdrawal;
      readonly committedFacts?: AgentHostCommittedFacts;
    }
  | {
      readonly status: 'aborted';
      readonly reason?: string;
      readonly historyReconcile?: HistoryReconcileIntent;
      readonly committedFacts?: AgentHostCommittedFacts;
    }
  | {
      readonly status: 'failed';
      readonly error: unknown;
      readonly committedFacts?: AgentHostCommittedFacts;
    };

/** Why a run stopped at a resumable boundary instead of settling. */
export type AgentHostYieldReason =
  | 'drain'
  | 'memory-pressure'
  | 'approval-hold'
  | 'user-input-hold';

/**
 * A run that stopped at a resumable boundary. It settles no history, runs no
 * `turn_end` handler and delivers no terminal; a later run resumes it with
 * `continuation.resumeFrom`.
 */
export interface AgentHostYieldedOutcome {
  readonly status: 'yielded';
  readonly reason: AgentHostYieldReason;
  readonly resumeFrom: AgentHostResumeFrom;
  /** Decimal count of the non-terminal runtime events whose delivery this run confirmed. */
  readonly eventCursor: string;
}

/**
 * What a yieldable run returns. A settled outcome carries the continuation
 * state of its committed history, read with the `inspectContinuation` rules;
 * it is a live display fact and is not persisted.
 */
export type AgentHostRunOutcome =
  | (AgentHostTurnOutcome & { readonly continuationHint?: CanonicalContinuationState })
  | AgentHostYieldedOutcome;

/** One product message accepted into the exact active Turn's steering/control buffer. */
export interface AgentHostSteeringMessage {
  /** One Queue claim can carry multiple original user inputs atomically. */
  readonly batchMembers?: readonly AgentHostSteeringMessage[];
  readonly messageKey?: string;
  readonly unconsumedFromTurnIds?: readonly string[];
  readonly unstartedFromTurnIds?: readonly string[];
  readonly queueClaim?: { readonly itemId: string; readonly claimId: string };
  /** Original admission/enqueue wall-clock, retained through requeue and delivery. */
  readonly createdAt?: number;
  readonly producerId: string;
  readonly idempotencyKey: string;
  readonly userMessageId?: UserMessageId;
  /** Queue item identity for send-now steers; keys client-side row reconcile. */
  readonly sourceMessageId?: string;
  /**
   * Explicit model choice stripped by activation-only delivery. Only the
   * exit-boundary requeue reads it; active consumption never applies it.
   */
  readonly requeueModel?: AgentHostUserInput['model'];
  readonly message: AgentHostUserInput;
  readonly genuineUserQueryText: string;
  readonly provenance: AgentHostTurnProvenance;
  readonly delivery?: {
    readonly hideUserMessage?: boolean;
    readonly displayContent?: string;
    readonly displayAttachments?: readonly Readonly<Record<string, unknown>>[];
  };
}

/** Producers whose steering is user-visible work rather than machine delivery. */
const USER_STEERING_PRODUCERS: ReadonlySet<string> = new Set([
  'queue-immediate-send',
  'composer-steer',
  'paused-queue-composer',
  'miniapp-steer',
]);

/**
 * User steering from hosts that have no lane to requeue it as a fresh query:
 * what a user types into the MCode TUI or an ACP client while a Turn runs
 * (`mcode`, `mcode-acp`), and what the cloud harness server receives through
 * SteerRun (`cloud-steer`; archon-server completes the queued item when it
 * accepts the steer). The exit boundary injects it into the running Turn,
 * which keeps working on it. Only when a Turn's work is closed (a Goal Turn
 * whose request budget is spent) is it handed back to the session like other
 * user steering (Goal spec §5.5).
 */
const TERMINAL_USER_STEERING_PRODUCERS: ReadonlySet<string> = new Set([
  'mcode',
  'mcode-acp',
  'cloud-steer',
]);

/**
 * User steering never extends a finished answer and must survive Turn
 * teardown: the executor defers it at the exit boundary and discard paths
 * requeue it as a fresh query. Non-user producers keep inject/drop semantics.
 */
export function isUserSteeringProducer(producerId: string): boolean {
  return USER_STEERING_PRODUCERS.has(producerId);
}

/** Human input admitted to the active turn. Queue teardown uses a separate producer policy. */
export function isPreemptingUserSteering(message: {
  readonly producerId: string;
  readonly provenance?: { readonly source: string };
}): boolean {
  const { producerId, provenance } = message;
  if (producerId === CHANNEL_STEER_PRODUCER_ID) {
    return provenance?.source.startsWith('channel:') === true;
  }
  return (
    isUserSteeringProducer(producerId) ||
    (TERMINAL_USER_STEERING_PRODUCERS.has(producerId) && provenance?.source === 'api')
  );
}

/**
 * Machine producers whose steering carries input the user already gave and
 * was already acknowledged for: an AskUser v2 answer, and an IM follow-up
 * merged into the running IM Turn (`channel-steer`, receipted to IM as
 * received). They keep machine semantics while the Turn runs (still injected
 * at a normal exit boundary while work remains open), but teardown must
 * persist them like user steering instead of dropping them, or the input would
 * be lost after Stop / shutdown / lease loss.
 */
const TEARDOWN_DURABLE_MACHINE_PRODUCERS: ReadonlySet<string> = new Set([
  QUESTIONNAIRE_ANSWER_STEERING_PRODUCER,
  CHANNEL_STEER_PRODUCER_ID,
]);

/**
 * Every session send carries this prefix, one producer per sending Session. The
 * sender was told its message arrived and that it may end its Turn, so nothing
 * would ever send it again: teardown has to keep it like any acknowledged input.
 */
const SESSION_SEND_STEERING_PRODUCER_PREFIX = 'session-send:';

export function isPreemptingAssignmentSteering(
  item: AgentHostSteeringMessage,
  assignerId: string,
): boolean {
  if (
    item.provenance.source !== 'communication' ||
    item.producerId !== `${SESSION_SEND_STEERING_PRODUCER_PREFIX}${assignerId}`
  ) {
    return false;
  }
  const origin = item.provenance.sourceContext?.['origin'];
  if (!isRecord(origin)) return false;
  const assignment = origin['assignment'];
  return (
    isRecord(assignment) &&
    assignment['via'] === 'send' &&
    assignment['assignerAgentName'] === BUNNY_AGENT_NAME &&
    assignment['assignerSessionId'] === assignerId
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTeardownDurableMachineProducer(producerId: string): boolean {
  return (
    TEARDOWN_DURABLE_MACHINE_PRODUCERS.has(producerId) ||
    producerId.startsWith(SESSION_SEND_STEERING_PRODUCER_PREFIX)
  );
}

export function isTeardownDurableSteeringProducer(producerId: string, workClosed = false): boolean {
  return (
    isHandedBackOnClose(producerId, workClosed) || isTeardownDurableMachineProducer(producerId)
  );
}

/**
 * A normal exit defers user input; closed work also defers terminal input,
 * pending answers and merged IM follow-ups (requeued with their IM origin).
 */
export function isHandedBackOnClose(producerId: string, workClosed: boolean): boolean {
  return (
    isUserSteeringProducer(producerId) ||
    (workClosed &&
      (TERMINAL_USER_STEERING_PRODUCERS.has(producerId) ||
        isTeardownDurableMachineProducer(producerId)))
  );
}

export interface AgentHostCloseOptions {
  /** The Turn's work is closed: terminal user steering goes back to the session too. */
  readonly workClosed?: boolean;
  /**
   * The runner can send no further request: close even with steering pending.
   * User steering is handed back as on any close; other steering is dropped,
   * since no request is left to consume it.
   */
  readonly final?: boolean;
}

export type AgentHostCloseResult =
  | { readonly closed: true }
  | {
      readonly closed: false;
      readonly reason: 'stale-lease' | 'steer-pending';
    }
  | {
      readonly closed: false;
      readonly reason: 'aborted';
      readonly abortReason?: string;
    };

/**
 * Turn-owned live control. AgentHost only scopes these callbacks to the
 * accepted Turn; it does not implement ownership, admission, release, or wake.
 */
export interface AgentHostTurnControl {
  /**
   * Binds every execution callback to the exact accepted Session / Turn /
   * lease identity. The returned capability must fail closed after replacement.
   */
  scope(lease: AcceptedTurnLease): AgentHostScopedTurnControl;
  /**
   * The Turn's ownership was taken away by force after it did not stop in
   * time (context reset spec 3.1, 3.2); everything it writes later is dropped.
   */
  isForceReleased?(sessionId: string, turnId: string): boolean;
}

/** Hosts may answer synchronously; the kernel awaits every call either way. */
type MaybePromise<T> = T | Promise<T>;

export interface AgentHostScopedTurnControl {
  readonly setBackgroundTaskWaiting?: (waiting: boolean) => void;
  /** Publishes the fixed tool-catalog fact before the runner starts; never hot-updates tools. */
  readonly setComputerUseAvailable?: (available: boolean) => void;
  /** Drains ordinary product steering accepted before the close fence. */
  readonly drainSteering: () => MaybePromise<readonly AgentHostSteeringMessage[]>;
  /** Snapshot before draining; aborts when new ordinary steering is admitted. */
  readonly steeringSignal?: () => AbortSignal | undefined;
  /** Read synchronously on a steering wake, before claiming any pending messages. */
  readonly peekLatestSteering?: () => AgentHostSteeringMessage | undefined;
  /** Whether undrained ordinary steering holds a user producer's message. */
  readonly hasPendingUserSteering?: () => boolean;
  /** Releases an ordinary claim only after required consumption projection succeeds. */
  readonly ackSteering: (messages: readonly AgentHostSteeringMessage[]) => MaybePromise<void>;
  /** Restores a failed ordinary claim ahead of newer FIFO input. */
  readonly restoreSteering: (messages: readonly AgentHostSteeringMessage[]) => MaybePromise<void>;
  readonly tryBeginClose: (options?: AgentHostCloseOptions) => MaybePromise<AgentHostCloseResult>;
  /**
   * Reverts a won close so the same Turn can keep running (a Stop hook asked
   * the Agent to continue). Returns `false` when the Turn must still end: it
   * was aborted, or a stop request arrived while it was closing.
   */
  readonly cancelClose: () => MaybePromise<boolean>;
  readonly sealAbnormalTerminal: () => Promise<void>;
  readonly openToolResultTail: () => MaybePromise<boolean>;
  /**
   * Atomically closes the tool-tail ingress seam and claims every message
   * admitted before that fence for one tool call.
   */
  readonly closeAndClaimToolResultTail: (
    toolCallId: string,
  ) => MaybePromise<readonly AgentHostSteeringMessage[]>;
  readonly ackToolResultTail: (toolCallId: string) => MaybePromise<void>;
}

export interface LocalTurnExecutionInput<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly lease: AcceptedTurnLease;
  readonly request: AgentHostExecutionRequest;
  readonly session: SessionContext;
  /** True when a Task child Turn starts while its parent Session is in Plan Mode. */
  readonly planReadOnlyChild?: true;
  readonly agent: TAgent;
  readonly preparation: CredentialedTurnPreparation;
  /** Recheck the session choice only when desktop input would join this running Turn. */
  readonly steeringModelChanged?: (selection: AgentHostUserInput['model']) => Promise<boolean>;
  /** Preparation marks so far (acceptance, host start, assembly); the executor adds its own. */
  readonly turnTiming?: PiTurnTiming;
  readonly assemblyContext: TurnAssemblyCtx;
  readonly assembly: AssemblyResult;
  readonly history: CanonicalHistorySnapshot;
  /** Provider-facing history; defaults to canonical history for legacy test callers. */
  readonly runnerHistory?: CanonicalHistorySnapshot;
  readonly canonicalUserInput: AgentHostCanonicalUserInput;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  /** Immutable Plugin Hook projection captured with this turn's capability generation. */
  readonly pluginHooks?: readonly AgentHostPluginHookHandler[];
  /** Non-secret protocol metadata frozen once for this Turn's Plugin Hook invocations. */
  readonly pluginHookRuntimeContext?: {
    readonly transcriptPath?: string | null;
    readonly codexTranscriptPath?: string | null;
    readonly model?: string;
    readonly permissionMode?: string;
    readonly effort?: PluginHookEventInput['effort'];
    readonly promptId?: string;
  };
  readonly pluginHookTranscriptWriter?: {
    apply(change: PiHistoryChangedHookInput): Promise<void>;
  };
  /** Turn-owned identity + durable surface for user-visible Hook warnings. */
  readonly pluginHookEventReporter?: TurnEventReporter & {
    /** Present only for the real TUI terminal host. */
    readonly terminalSequenceSurface?: 'tui';
  };
  readonly pluginApprovalRequests?: Map<
    string,
    {
      /** Compatible-compatible PreToolUse permission request. */
      readonly behavior: 'allow' | 'ask';
      readonly reason?: string;
    }
  >;
  /** Exact Plugin MCP ownership captured from this turn's immutable capability generation. */
  readonly pluginMcpToolOwners?: ReadonlyMap<string, string>;
  /** Permission rule identity of each exactly-owned Plugin MCP tool, by runtime tool name. */
  readonly pluginMcpRuleSubjects?: ReadonlyMap<string, AgentHostMcpRuleSubject>;
  /** Exact targets keyed by call id for Plugin permission rewrite validation. */
  readonly pluginToolApprovalTargets?: Map<
    string,
    {
      readonly tool: RuntimeTool;
      readonly inputSchema: RuntimeTool['def']['schema'];
      /** Present only for a trusted Host Binding. Named tools retain their MCP ownership. */
      readonly pluginName?: string;
    }
  >;
  readonly pluginHookContext?: string;
  /** Turn registry the event bridge fills with each tool call's raw arguments and result. */
  readonly toolCallContent?: TurnToolCallContent;
  /** Per-turn bridge from durable automatic compaction to the next LLM boundary. */
  /**
   * Non-terminal events resolve after durable delivery. A terminal event is
   * claimed before validation, then copied and staged exactly once.
   */
  readonly onRuntimeEvent: (event: RuntimeEvent) => Promise<void>;
  readonly onHistoryChanged: (change: CanonicalHistoryChange) => Promise<void>;
  /** Registers exact Display identities before Pi appends consumed steering. */
  readonly registerCanonicalUserMessageIds: (
    messageIds: readonly UserMessageId[],
    batchId?: string,
  ) => void;
  /** Retracts the rejected attempt from current canonical artifacts before retrying. */
  readonly recallOutputAttemptHistory?: (attempt: number) => Promise<void>;
  /** Rearms only the logical Turn primary identity after durable attempt recall. */
  readonly rearmPrimaryUserMessageIdAfterOutputRecall: () => void;
  /**
   * Resolves the authoritative Host outcome from the terminal state owned by
   * TurnCommitPipeline. The executor must not keep a second terminal buffer.
   */
  readonly resolveTerminalOutcome: (
    reconcile?: HistoryReconcileIntent,
    safetyWithdrawal?: TurnSafetyWithdrawal,
  ) => AgentHostTurnOutcome;
  /**
   * True once a yield stopped the run at waiting tool calls: the kernel writes
   * no aborted output or terminal of its own, the `resume-tool-calls`
   * continuation finishes it under the same Display id. Present only when the
   * run can yield and Display ids are aligned; a `tail` stop stays false and
   * settles as a cancelled run.
   */
  readonly isYieldStopped?: () => boolean;
  /** Display id a `pending-tool-calls` continuation keeps for the assistant it resumes. */
  readonly resumeAssistantMessageId?: string;
  /** Host-installed automatic context compaction; absent only in non-production test bags. */
  readonly contextCompactionHook?: PiBeforeLlmCallHook;
  /**
   * Observes each final main request, after every before-LLM decision and
   * right before the logical provider call: segment compaction keeps its
   * system prompt and tools, and Turn timing marks the first one.
   */
  readonly mainRequestObserver?: PiOnLlmCallPreparedHook;
  /** Best-effort result of each user-steering preemption request. */
  readonly steeringPreemptionObserver?: (
    turn: { readonly sessionId: string; readonly turnId: string },
    result: 'preempted' | 'not-streaming' | 'failed',
  ) => void;
  /** Segment (Bunny) profile: recovers a Turn that is about to fail. */
  readonly turnFailureHook?: PiTurnFailureHook;
  /**
   * Publishes the system-prompt attribution ranges once calibrated against the
   * final system prompt, so compaction can attribute its post-compaction
   * Context Usage estimate to the same components.
   */
  readonly onContextUsagePromptRangesResolved?: (
    ranges: readonly ContextUsagePromptRange[] | undefined,
  ) => void;
  readonly control: AgentHostScopedTurnControl;
}

export interface LocalTurnToolPolicyGuard {
  beforeToolCall(input: {
    readonly plan?: TurnAssemblyCtx['plan'];
    readonly planReadOnlyChild?: boolean;
    /** Exact visible user-authored query; empty for autonomous and hidden turns. */
    readonly genuineUserQueryText: string;
    readonly turn: { readonly sessionId: string; readonly turnId: string };
    readonly toolContext: BeforeToolCallContext;
    readonly signal?: AbortSignal;
  }): ReturnType<PiBeforeToolCallHook>;
}

/**
 * Host-owned output ceiling for turns whose budget the host already settled.
 *
 * Only the fixed Goal verifier child has one today: its parent Goal has
 * already clamped how many tokens this verification attempt may spend, and a
 * cumulative check can at best notice an overrun after the provider produced
 * it. Returning a cap binds it to every provider request of that turn.
 * `undefined` means no host budget applies and the turn keeps the resolved
 * model's own cap unchanged.
 */
export interface LocalTurnOutputTokenCapResolver {
  resolveOutputTokenCap(input: {
    readonly turnIntent?: TurnAssemblyCtx['turnIntent'];
  }): number | undefined;
}

/**
 * Host-owned execution seam. It merges AgentRuntime contributions with host
 * policy, then delegates to the neutral runtime port.
 */
export interface LocalTurnExecutor<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  execute(input: LocalTurnExecutionInput<TAgent>): Promise<AgentHostTurnOutcome>;
  /**
   * Optional. Called by the Host once the Turn's terminal state is durably
   * committed, for work that must not run before that commit succeeded. Must be
   * synchronous, best-effort and must never block the committed Turn.
   */
  afterSuccessfulCommit?(outcome: AgentHostTurnOutcome): void;
}

/** Shared reporter contract for the existing eval adapter and authorized local CU evidence. */
export interface LocalEvalReporterPort {
  beginTurn(input: {
    readonly turnId: string;
    readonly userMessage: string;
    readonly model?: unknown;
    readonly apiKey?: string;
  }): void;
  reportSnapshot(input: {
    readonly turnId: string;
    readonly phase: string;
    readonly messages: Parameters<
      NonNullable<PiTurnHooks['onLlmCallPreparedHook']>[number]
    >[0]['messages'];
    readonly systemPrompt?: string;
    readonly promptMetadata?: Readonly<Record<string, unknown>>;
    readonly model?: unknown;
    readonly thinkingLevel?: string;
    readonly tools?: readonly {
      readonly name: string;
      readonly description?: string;
      readonly schema?: unknown;
    }[];
  }): void;
  /**
   * Reserves the seq a snapshot of this call would have taken (the counter
   * steps and snapshots share), for a call biz-gateway records instead of a
   * snapshot. `undefined` without an active Turn. Only the network reporter
   * implements it; local Computer Use evidence keeps recording snapshots.
   */
  reserveCallSeq?(): number | undefined;
  reportToolCall(input: {
    readonly toolName: string;
    readonly toolCallId: string;
    readonly args: unknown;
  }): void;
  reportToolResult(input: {
    readonly toolName: string;
    readonly toolCallId: string;
    readonly result: unknown;
    readonly isError: boolean;
    readonly durationMs?: number;
  }): void;
  reportAssistantMessage(input: {
    readonly content: string;
    readonly model?: unknown;
    readonly stopReason?: string;
  }): void;
  reportUsage(input: { readonly usage: unknown; readonly model?: unknown }): void;
  finishTurn(input: {
    readonly status: 'completed' | 'failed' | 'aborted';
    readonly error?: string;
    /**
     * Only with `aborted`: what ended the Turn. The reason its abort signal carries
     * (`user_stop`, `session_leave`, ...), or a cause read from the Turn's output when no
     * signal fired (`retracted`, `network_stopped`, `reply_withdrawn`); `unknown` otherwise.
     */
    readonly abortSource?: string;
    /** Only with `aborted`: who asked for the stop, when the caller named itself. */
    readonly abortInitiator?: string;
  }): void;
}

/**
 * One Turn's local Computer Use evidence capture, started by the Host only
 * after it authorized storage (`HarnessObservability.beginComputerUseCapture`).
 * It receives every reporter callback; the harness never sends this evidence
 * to the network eval reporter.
 */
export interface ComputerUseCaptureSession extends LocalEvalReporterPort {
  /** Admission hooks that run after the reporter callbacks, outside their fail-open wrapper. */
  withCheckpointHooks(hooks: PiTurnHooks): PiTurnHooks;
  /** Writes the closing record once the Turn settles; throws when strict and incomplete. */
  seal(): Promise<void>;
}
