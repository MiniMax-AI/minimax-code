/**
 * Dependency contracts for `GoalSettlement`.
 *
 * Kept beside the pipeline rather than inside it: these declare the *ports*
 * Turn settlement needs — durable store, host callbacks, sibling Goal
 * modules — while `settlement.ts` stays focused on the ten-stage terminal
 * decision itself.
 */

import type {
  ThreadGoalBoundStoreOperations,
  ThreadGoalFailureClass,
  ThreadGoalState,
  ThreadGoalStore,
} from '@mavis/goal';

import type { GlobalEventPublisher, GoalObjectiveImageLoader } from '../contracts.js';
import type { LocalActiveTurnTimingReader } from './turn-timing.js';
import type { GoalBreaker } from '../breaker/breaker.js';
import type { GoalContinuation } from '../continuation/continuation.js';
import type { GoalDependencyGates } from '../admission/dependency-gates.js';
import type { ThreadGoalRuntimeEventSink } from '../observability/events.js';
import type { ThreadGoalGateConfig } from '../lifecycle/gate.js';
import type { ThreadGoalExecutionWaitOperations } from '../persistence/store-execution.js';
import type { GoalTimeAccounting } from './time-accounting.js';
import type { GoalTurnContextRegistry } from '../admission/turn-context.js';

type GoalSettlementStore = ThreadGoalStore &
  ThreadGoalBoundStoreOperations &
  ThreadGoalExecutionWaitOperations;

interface GoalSettlementRuntime {
  readonly isEnabled: () => boolean;
  readonly nowMs: () => number;
  readonly configGetter: () => ThreadGoalGateConfig;
  readonly publishGlobalEvent: GlobalEventPublisher;
  readonly emitRuntimeEvent: ThreadGoalRuntimeEventSink;
  readonly emitStateTransition: (from: ThreadGoalState['status'], goal: ThreadGoalState) => void;
  readonly reportFailure: (sessionId: string, message: string) => void;
  readonly formatError: (error: unknown) => string;
  /**
   * Take the account-quota recovery time the provider reported for this Turn.
   *
   * Absent when the host wires no capture, which simply means no Goal is ever
   * scheduled for automatic recovery.
   */
  readonly readUsageRecoveryHint?: (
    turnId: string,
    context?: {
      readonly sessionId: string;
      readonly failureClass?: ThreadGoalFailureClass;
      readonly workerModelKey?: string;
      readonly verifierTurnId?: string;
    },
  ) => Promise<number | undefined> | number | undefined;
  /**
   * Reconcile the account-quota recovery timer with a freshly settled Goal.
   *
   * Turn settlement is the only writer that can *create* a quota stop, so it is
   * also the only one that has to arm a timer the Goal did not previously have.
   */
  readonly syncUsageRecovery: (goal: ThreadGoalState) => void;
  readonly loadObjectiveImages: GoalObjectiveImageLoader;
}

export interface GoalSettlementDeps {
  readonly store: () => GoalSettlementStore;
  readonly turnTimingReader: LocalActiveTurnTimingReader;
  readonly turnContext: GoalTurnContextRegistry;
  readonly timeAccounting: GoalTimeAccounting;
  readonly gates: GoalDependencyGates;
  readonly breaker: GoalBreaker;
  readonly continuation: GoalContinuation;
  readonly runtime: GoalSettlementRuntime;
}
