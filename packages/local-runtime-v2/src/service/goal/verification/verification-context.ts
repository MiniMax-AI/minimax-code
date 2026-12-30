import type {
  GoalTurnBinding,
  GoalTurnSignal,
  ThreadGoalSettleBoundTurnInput,
  ThreadGoalState,
  VerificationAttempt,
  VerificationDispatchError,
  VerificationResult,
} from '@mavis/goal';

import type { ThreadGoalToolCallObservation } from '../breaker/tool-call-observation.js';

export interface ThreadGoalSettlementInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly tokens: number;
  readonly retracted: boolean;
  readonly usageIncomplete?: boolean;
  readonly failureClass?: import('@mavis/goal').ThreadGoalFailureClass;
  readonly finalAssistantText?: string;
  /** The latest committed `ask_user` result failed without a later successful retry. */
  readonly questionnaireFailed?: boolean;
  readonly workerModelKey?: string;
  /**
   * Work observed on this Turn's committed history. Absent means the host could
   * not observe it — callers must never synthesize a zero here, because the
   * no-tool breaker treats a missing signal as an observation gap rather than a
   * tool-less Turn.
   *
   * `toolCallObservations` holds one observation per committed tool call;
   * absent means the host did not report them, and every call then counts as
   * new tool progress.
   */
  readonly workSignals?: {
    readonly toolCalls: number;
    readonly toolCallObservations?: readonly ThreadGoalToolCallObservation[];
  };
}

export interface ThreadGoalVerificationSettlementContext {
  readonly input: ThreadGoalSettlementInput;
  readonly accounting: {
    readonly boundTurn: {
      readonly binding: GoalTurnBinding;
      readonly kind: 'main';
    };
  };
  readonly signal?: GoalTurnSignal;
  goal: ThreadGoalState;
  proposedTransition?: ThreadGoalSettleBoundTurnInput['next'];
  verificationAttempt?: VerificationAttempt;
  verificationOutcome?:
    | { readonly type: 'result'; readonly result: VerificationResult }
    | { readonly type: 'failure'; readonly error: VerificationDispatchError };
  verificationAlreadyRecorded?: boolean;
  verificationPreDispatchStale?: ThreadGoalVerificationDecision;
  /**
   * Observed verification cost. Subagent-backend spend is charged against the
   * Goal budget by `ThreadGoalVerificationSettlement.chargeVerifierUsage` after the
   * verdict records; evaluator-backend spend stays report-only.
   */
  verificationUsageAccounting?: {
    readonly reportedTokens: number | null;
    readonly activeSeconds: number;
    readonly incomplete: boolean;
    readonly childTurns?: number;
  };
}

export interface ThreadGoalVerificationDecision {
  readonly stage: 6 | 7;
  readonly action: 'stale' | 'settled' | 'budget_limited';
  readonly reason: string;
  readonly goalId?: string;
  readonly decisionEpoch?: number;
}
