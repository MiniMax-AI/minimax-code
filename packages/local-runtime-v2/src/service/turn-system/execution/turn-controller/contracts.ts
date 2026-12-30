import type { SessionBackgroundTaskWait } from '@mavis/shared/global-events';
import type { AgentHostSteeringMessage } from '@mavis/harness';

/** Why a Turn hands its unconsumed steering over (Decision v5 discriminator). */
export type SteeringDiscardCause = 'abort' | 'abnormal-seal' | 'exit-close';

/** Best-effort observation of steering joining and leaving a running Turn. */
export interface TurnSteeringObserver {
  readonly admitted?: TurnControllerOptions['onSteeringAdmitted'];
  readonly discarded?: TurnControllerOptions['onSteeringDiscarded'];
}

export interface TurnControllerOptions {
  readonly onBackgroundTaskWaitChanged?: (
    state: SessionBackgroundTaskWait & { sessionId: string },
  ) => void;
  /** Observes the number of in-process Turns; must not change Turn behavior. */
  readonly onActiveTurnCountChanged?: (count: number) => void;
  readonly renew: (input: {
    readonly sessionId: string;
    readonly leaseId: string;
  }) => Promise<boolean>;
  /**
   * Best-effort: an ordinary steering message joined the running Turn. Called
   * before the steering wake fires, so a wake listener acts on a known message.
   */
  readonly onSteeringAdmitted?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
  }) => void;
  /**
   * Receives admitted-but-unconsumed steering when a Turn stops running it.
   * Fired on abort, abnormal seal, and exit-boundary close; never after
   * consumption.
   */
  readonly onSteeringDiscarded?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly messages: readonly AgentHostSteeringMessage[];
    /**
     * Teardown discriminator (Decision v5): `exit-close` keeps the requeue
     * lane; `abort` and `abnormal-seal` fall into the conversation.
     */
    readonly cause: SteeringDiscardCause;
    /** Raw abort reason when the discard came from an abort; others carry none. */
    readonly abortReason?: string;
    /** The closing Turn's work was closed: terminal user steering is requeued too. */
    readonly workClosed?: boolean;
    /** Resolves when the Turn's in-process Session ownership is released. */
    readonly turnReleased: Promise<void>;
  }) => void;
  readonly logger?: {
    info(fields: Record<string, unknown>, message: string): void;
  };
  /** Transfers pending Queue cancellation to the registered in-process owner. */
  readonly onRegister?: (sessionId: string, turnId: string) => string | undefined;
  readonly nowMs?: () => number;
  readonly abortTimeoutMs?: number;
  readonly renewalIntervalMs?: number;
}

interface RuntimeProcessDrain {
  readonly activeTurnCount: number;
  readonly pendingAdmissionCount: number;
  readonly idle: Promise<void>;
}

type RuntimeIdleDrainAttempt =
  | { readonly acquired: true; readonly drain: RuntimeProcessDrain }
  | {
      readonly acquired: false;
      readonly activeTurnCount: number;
      readonly pendingAdmissionCount: number;
    };

/** Process shutdown admission gate owned by TurnController. */
export interface TurnProcessLifecycle {
  /** Read-only snapshot of active and pending Turn counts without closing admission. */
  counts(): {
    readonly activeTurnCount: number;
    readonly pendingAdmissionCount: number;
  };
  /** Prevents new admissions and resolves after admitted/running work becomes idle. */
  beginDrain(): RuntimeProcessDrain;
  /** Atomically begins draining only when no admission or Turn is active. */
  tryBeginDrainIfIdle(): RuntimeIdleDrainAttempt;
}
