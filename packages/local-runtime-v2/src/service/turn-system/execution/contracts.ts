import type { SessionBackgroundTaskWait } from '@mavis/shared/global-events';
import type {
  AcceptedCompactionLease,
  AcceptedTurnLease,
  AgentCompactionInput,
  AgentHostCloseOptions,
  AgentHostCloseResult,
  AgentHostExecutionRequest,
  AgentHostScopedTurnControl,
  AgentHostSteeringMessage,
  AgentHostTurnOutcome,
  CompactionOutcome,
} from '@mavis/harness';
import type {
  AbortTurnInput,
  AbortTurnResult,
  ActivateTurnResult,
  ActiveTurnProvenance,
  DirectTurnSubmission,
  QueueTurnSubmission,
  RequestCompactionInput,
  RequestCompactionResult,
} from '../contracts.js';
import type { TurnBusyReason } from '../persistence/contracts.js';
import type { TurnProcessLifecycle } from './turn-controller/contracts.js';

export type AcceptedAgentTurn = AcceptedTurnLease & {
  foreground?: true;
  /** Timestamp when the first stop was accepted for this Turn, if any. */
  readonly abortedAtMs?: number;
};
export type AcceptedCompactionTurn = AcceptedCompactionLease;
export type AcceptedTurn = AcceptedAgentTurn | AcceptedCompactionTurn;

export interface RegisterAcceptedTurnInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly leaseId: string;
  readonly acceptedSequence: number;
  readonly acceptedAtMs: number;
  readonly busyReason: TurnBusyReason;
  readonly foreground?: true;
  /** Recorded for the Turn's lifetime; absent for a Turn admitted without one. */
  readonly provenance?: ActiveTurnProvenance;
}

export type SteerTurnResult =
  | { readonly status: 'accepted'; readonly turnId: string }
  | {
      readonly status:
        | 'not-running'
        | 'turn-mismatch'
        | 'unsupported-delivery'
        | 'computer-use-requires-new-turn'
        | 'delivery-closed'
        | 'closing';
    };

/**
 * Desktop Turn control answers in-process: each method is one synchronous
 * critical section. The harness binding lifts it to the Promise-shaped
 * `HarnessTurnControl`; the kernel awaits either shape.
 */
export interface LocalScopedTurnControl extends AgentHostScopedTurnControl {
  readonly drainSteering: () => readonly AgentHostSteeringMessage[];
  readonly ackSteering: (messages: readonly AgentHostSteeringMessage[]) => void;
  readonly restoreSteering: (messages: readonly AgentHostSteeringMessage[]) => void;
  readonly tryBeginClose: (options?: AgentHostCloseOptions) => AgentHostCloseResult;
  readonly cancelClose: () => boolean;
  readonly openToolResultTail: () => boolean;
  readonly closeAndClaimToolResultTail: (toolCallId: string) => readonly AgentHostSteeringMessage[];
  readonly ackToolResultTail: (toolCallId: string) => void;
}

/**
 * In-process accepted-Turn owner. Its shape satisfies the narrow AgentHost
 * controls at composition without inheriting AgentHost-owned interfaces.
 */
export interface TurnController extends TurnProcessLifecycle {
  backgroundTaskWait(sessionId: string): SessionBackgroundTaskWait | undefined;
  register(input: RegisterAcceptedTurnInput & { readonly busyReason: 'turn' }): AcceptedAgentTurn;
  register(
    input: RegisterAcceptedTurnInput & { readonly busyReason: 'compaction' },
  ): AcceptedCompactionTurn;
  scope(lease: AcceptedTurnLease): LocalScopedTurnControl;
  abort(input: AbortTurnInput): Promise<AbortTurnResult>;
  steerActiveTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
    readonly foreground?: true;
  }): Promise<SteerTurnResult>;
  steerToolResultTail(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
  }): Promise<SteerTurnResult>;
  /**
   * True while the session's active Turn holds admitted-but-unconsumed
   * steering from a user producer. Read by the ask_user suppression probe
   * (Decision v3): a question raised while the user has an instruction in
   * flight is superseded, not asked.
   */
  hasPendingUserSteering(sessionId: string): boolean;
  beginClose(lease: AcceptedCompactionLease): AgentHostCloseResult;
  complete(turn: AcceptedTurn): void;
  /**
   * Takes the Session away from a Turn that was stopped (aborted, or asked to
   * stop while closing) and did not release within the stop timeout (context
   * reset spec 3.1): the controller forgets it as `complete` does, and from
   * now on everything the Turn writes is dropped. Undefined when that Turn is
   * not the active one or no stop was accepted for it.
   */
  forceRelease?(sessionId: string, turnId: string): AcceptedTurn | undefined;
  /** Whether `forceRelease` took the Session away from this Turn. */
  isForceReleased?(sessionId: string, turnId: string): boolean;
  activeTurnId(sessionId: string): string | undefined;
  /** Runs `listener` once the Session's in-process Turn owner releases, or now when there is none. */
  whenReleased?(sessionId: string, listener: () => void): void;
  /**
   * The provenance the Session's active Turn was admitted with; undefined when the
   * Session is idle or the Turn carried none. Read-only, and gone as soon as the Turn
   * is released.
   */
  activeTurnProvenance(sessionId: string): ActiveTurnProvenance | undefined;
  /** Reserves one admission that began before process draining. */
  tryEnterAdmission(): { readonly release: () => void } | undefined;
  close(): Promise<void>;
}

export interface TurnSessionCapabilities {
  has(sessionId: string): Promise<boolean>;
}

export type TurnExecutionSubmission = DirectTurnSubmission | QueueTurnSubmission;

export interface TurnExecutionService {
  submit(input: TurnExecutionSubmission): Promise<ActivateTurnResult>;
  /** Requires the caller to hold the matching Session exclusive mutation lease. */
  submitTrusted(input: TurnExecutionSubmission): Promise<ActivateTurnResult>;
  requestCompaction(input: RequestCompactionInput): Promise<RequestCompactionResult>;
  steerActiveTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
    readonly foreground?: true;
  }): Promise<SteerTurnResult>;
  abort(input: AbortTurnInput): Promise<AbortTurnResult>;
  activeTurnId(sessionId: string): string | undefined;
}

export interface ExecutionCoordinator {
  startTurn(input: {
    readonly turn: AcceptedAgentTurn;
    readonly request: AgentHostExecutionRequest;
    readonly executionStart?: Promise<void>;
    readonly beforeHost?: (signal: AbortSignal) => Promise<void>;
    readonly compensate?: () => Promise<void>;
  }): Promise<{ readonly completion: Promise<AgentHostTurnOutcome> }>;
  failTurn(input: {
    readonly turn: AcceptedAgentTurn;
    readonly error: unknown;
    readonly provenance?: { readonly source: string };
  }): Promise<{ readonly completion: Promise<AgentHostTurnOutcome> }>;
  failAdmission(input: {
    readonly admission: RegisterAcceptedTurnInput;
    readonly error: unknown;
    readonly provenance?: { readonly source: string };
  }): Promise<{
    readonly completion: Promise<Extract<AgentHostTurnOutcome, { readonly status: 'failed' }>>;
  }>;
  compact(input: AgentCompactionInput): Promise<CompactionOutcome>;
}
