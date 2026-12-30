import { resolveCompactionTokenBudget } from '@mavis/context-manager';
import { GoalRequestAccounting } from './accounting/request-accounting.js';
import { GoalTokenCharging } from './accounting/token-charging.js';
import type {
  ThreadGoalContextWindowResolver,
  ThreadGoalSignalCollector,
  ThreadGoalState,
  ThreadGoalStore,
} from '@mavis/goal';

import { GoalAdmission } from './admission/admission.js';
import { GoalBreaker } from './breaker/breaker.js';
import { GoalContinuation, type GoalKickOutcome } from './continuation/continuation.js';
import { GoalDependencyGates } from './admission/dependency-gates.js';
import type { ThreadGoalChangedEvent, ThreadGoalRuntimeEvent } from './observability/events.js';
import { resolveThreadGoalBudgetLimits, type ThreadGoalGateConfig } from './lifecycle/gate.js';
import type { GoalOwnerDeps } from './contracts.js';
import { GoalLifecycle } from './lifecycle/lifecycle.js';
import { GoalResumeOutcomes } from './lifecycle/resume.js';
import { GoalUsageRecoveryRetention } from './lifecycle/usage-recovery-retention.js';
import { GoalSettlement } from './settlement/settlement.js';
import type { DrizzleGoalStore } from './persistence/store.js';
import { GoalTimeAccounting } from './settlement/time-accounting.js';
import { GoalTurnContextRegistry } from './admission/turn-context.js';
import { GoalTurnHistory } from './admission/goal-turn-history.js';
import type { GoalBackgroundWaits } from './admission/background-wait.js';
import { GoalUsageRecoveryScheduler } from './continuation/usage-recovery-scheduler.js';
import { publishThreadGoalEvent } from './observability/wiring.js';

export type HostGoalStore = ThreadGoalStore &
  Pick<
    DrizzleGoalStore,
    | 'bumpBoundUsage'
    | 'reserveRequest'
    | 'markRequestDispatching'
    | 'recordRequestAttempts'
    | 'settleRequest'
    | 'recoverInterruptedRequests'
    | 'chargeTokens'
    | 'countTurnGraceRequests'
    | 'dismissCompleted'
    | 'listRecoverableKickoffs'
    | 'listRecoverableActiveGoals'
    | 'listBudgetLimitedGoals'
    | 'listGoalsWaitingOnVerification'
    | 'listGoalsAwaitingUsageRecovery'
    | 'resumeAfterUsageRecoveryAtEpoch'
    | 'pauseActiveBySession'
    | 'pauseByUser'
    | 'patchByUser'
    | 'recordVerification'
    | 'resetBreakerAtEpoch'
    | 'settleBoundTurn'
    | 'setExecutionWaitAtEpoch'
    | 'clearExecutionWaitAtEpoch'
    | 'transitionActiveAtEpoch'
    | 'setOwnLimitsAtEpoch'
    | 'transitionKickoffState'
  > &
  // Optional so reduced test stores need not model the request ledger; without
  // it only this process's Turn history identifies the Goal's Turns.
  Partial<
    Pick<
      DrizzleGoalStore,
      | 'listGoalTurnIds'
      | 'readLatestPromptTokens'
      | 'resumeQuotaLimitedAtEpoch'
      | 'clearGoalsUsageRecovery'
    >
  >;

interface GoalCompositionInput {
  readonly deps: GoalOwnerDeps;
  readonly backgroundWaits: GoalBackgroundWaits;
  readonly getStore: () => HostGoalStore;
  readonly configGetter: () => ThreadGoalGateConfig;
  readonly isEnabled: () => boolean;
  readonly emitRuntimeEvent: (event: ThreadGoalRuntimeEvent) => void;
  readonly emitStateTransition: (from: ThreadGoalState['status'], goal: ThreadGoalState) => void;
  readonly handleChanged: (event: ThreadGoalChangedEvent) => void;
  readonly applyChange: (event: ThreadGoalChangedEvent) => Promise<GoalKickOutcome>;
  readonly handleTurnTimingFinished: GoalOwnerDeps['turnTimingReader']['onFinished'] extends (
    listener: infer Listener,
  ) => unknown
    ? Listener
    : never;
}

export interface GoalHostModules {
  readonly accounting: GoalRequestAccounting;
  readonly tokenCharging: GoalTokenCharging;
  readonly admission: GoalAdmission;
  readonly continuation: GoalContinuation;
  readonly lifecycle: GoalLifecycle;
  readonly settlement: GoalSettlement;
  readonly turnContext: GoalTurnContextRegistry;
  readonly usageRecovery: GoalUsageRecoveryScheduler;
}

/** Compose cyclic host callbacks once while each domain module keeps a narrow dependency record. */
export function composeGoalHostModules(input: GoalCompositionInput): GoalHostModules {
  const { deps } = input;
  const timeAccounting = new GoalTimeAccounting(deps.nowMs);
  const turnContext = new GoalTurnContextRegistry();
  const turnHistory = new GoalTurnHistory();
  const usageRecoveryRetention = new GoalUsageRecoveryRetention(deps.nowMs);
  const gates = createGoalDependencyGates(deps, input, turnHistory);
  let lifecycle!: GoalLifecycle;
  let settlement!: GoalSettlement;
  let continuation!: GoalContinuation;
  // Automatic account-quota recovery ends by handing the resumed Goal to the
  // same `handleChanged` path a manual resume uses, so the "how does a Goal get
  // its next Turn" decision keeps exactly one owner.
  const usageRecovery = new GoalUsageRecoveryScheduler({
    store: input.getStore,
    nowMs: deps.nowMs,
    ...(deps.isUsageRecoveryEnabled ? { isAutoRecoveryEnabled: deps.isUsageRecoveryEnabled } : {}),
    onResumed: (goal) => lifecycle.landUsageRecoveryResume(goal),
    onScheduleCleared: (goal) =>
      publishThreadGoalEvent(deps.publishGlobalEvent, { type: 'updated', goal }),
    reportFailure: deps.reportFailure,
    formatError: deps.formatError,
  });
  const breaker = new GoalBreaker({
    store: input.getStore,
    configGetter: input.configGetter,
    nowMs: deps.nowMs,
    publishGlobalEvent: deps.publishGlobalEvent,
    emitRuntimeEvent: input.emitRuntimeEvent,
    emitStateTransition: input.emitStateTransition,
    reportFailure: deps.reportFailure,
    formatError: deps.formatError,
    carryUsageRecovery: (goalId, fromEpoch, toEpoch) =>
      usageRecoveryRetention.carry(goalId, fromEpoch, toEpoch),
    armContinuationRearm: (goal) => continuation.armExplicitResetRearm(goal),
    drainContinuationRearm: (drainInput) => continuation.drainContinuationRearm(drainInput),
  });

  const resolveContextWindow = createGoalContextWindowResolver(deps, input.getStore);

  continuation = new GoalContinuation({
    store: input.getStore,
    timeAccounting,
    turnContext,
    turnHistory,
    gates,
    turnTimingReader: deps.turnTimingReader,
    ...(resolveContextWindow ? { resolveContextWindow } : {}),
    runtime: {
      isEnabled: input.isEnabled,
      nowMs: deps.nowMs,
      publishGlobalEvent: deps.publishGlobalEvent,
      emitRuntimeEvent: input.emitRuntimeEvent,
      abortVerification: (sessionId, reason) => settlement.abortVerification(sessionId, reason),
    },
    external: {
      startContinuationTurn: deps.startContinuationTurn,
      ...(deps.steerContinuationTurn ? { steerContinuationTurn: deps.steerContinuationTurn } : {}),
      ...(deps.enqueuePostTurnContinuation
        ? { enqueuePostTurnContinuation: deps.enqueuePostTurnContinuation }
        : {}),
      enqueueInitialContinuationTurn: deps.enqueueInitialContinuationTurn,
      hasPendingInitialContinuation: deps.hasPendingInitialContinuation,
      cancelInitialContinuation: deps.cancelInitialContinuation,
      requestQueueDispatch: deps.requestQueueDispatch,
      retireGoalQuestionnaire: deps.retireGoalQuestionnaire,
      ...(deps.settleOverdueGoalQuestionnaire
        ? { settleOverdueGoalQuestionnaire: deps.settleOverdueGoalQuestionnaire }
        : {}),
      pauseActiveGoalForRetraction: (sessionId) =>
        lifecycle.pauseActiveGoalForRetraction(sessionId),
      reportFailure: deps.reportFailure,
      formatError: deps.formatError,
    },
  });
  settlement = new GoalSettlement({
    store: input.getStore,
    turnTimingReader: deps.turnTimingReader,
    turnContext,
    timeAccounting,
    gates,
    breaker,
    continuation,
    runtime: {
      isEnabled: input.isEnabled,
      nowMs: deps.nowMs,
      configGetter: input.configGetter,
      publishGlobalEvent: deps.publishGlobalEvent,
      emitRuntimeEvent: input.emitRuntimeEvent,
      emitStateTransition: input.emitStateTransition,
      reportFailure: deps.reportFailure,
      formatError: deps.formatError,
      syncUsageRecovery: (goal) => usageRecovery.sync(goal),
      loadObjectiveImages: deps.loadObjectiveImages,
      // A fresh trusted reset time from this Turn's own error wins; otherwise a
      // failed manual resume falls back to the schedule it interrupted.
      readUsageRecoveryHint: async (turnId, failureContext) =>
        (await deps.readUsageRecoveryHint?.(turnId, failureContext)) ??
        usageRecoveryRetention.read(turnContext.getBinding(turnId)?.binding),
    },
  });
  const signalCollector: ThreadGoalSignalCollector = {
    collect: (context, signal) => turnContext.collectSignal(context.turnId, signal),
  };
  lifecycle = new GoalLifecycle({
    objectiveAssets: deps.objectiveAssets,
    sessionExists: deps.sessionExists,
    store: input.getStore,
    gates,
    timeAccounting,
    turnContext,
    turnTimingReader: deps.turnTimingReader,
    continuation,
    usageRecoveryRetention,
    resumes: new GoalResumeOutcomes({
      store: input.getStore,
      turnHistory,
      turnContext,
      turnTimingReader: deps.turnTimingReader,
      emitStateTransition: input.emitStateTransition,
      handleChanged: input.handleChanged,
    }),
    ...(deps.abortThreadGoalTurn ? { abortThreadGoalTurn: deps.abortThreadGoalTurn } : {}),
    ...(deps.endStoppedQueuePause ? { endStoppedQueuePause: deps.endStoppedQueuePause } : {}),
    ...(deps.releaseFailedTurnPause ? { releaseFailedTurnPause: deps.releaseFailedTurnPause } : {}),
    signalCollector,
    runtime: {
      isEnabled: input.isEnabled,
      isUsageRecoveryEnabled: deps.isUsageRecoveryEnabled,
      nowMs: deps.nowMs,
      publishGlobalEvent: deps.publishGlobalEvent,
      emitRuntimeEvent: input.emitRuntimeEvent,
      emitStateTransition: input.emitStateTransition,
      abortVerification: (sessionId, reason) => settlement.abortVerification(sessionId, reason),
      handleChanged: input.handleChanged,
      applyChange: input.applyChange,
      reportFailure: deps.reportFailure,
      formatError: deps.formatError,
      effectiveLimits: (goal) => resolveThreadGoalBudgetLimits(goal, input.configGetter),
      ...(resolveContextWindow ? { contextWindowOf: resolveContextWindow } : {}),
    },
  });
  const admission = new GoalAdmission({
    store: input.getStore,
    turnContext,
    turnHistory,
    gates,
    backgroundWaits: input.backgroundWaits,
    turnTimingReader: deps.turnTimingReader,
    configGetter: input.configGetter,
    events: {
      nowMs: deps.nowMs,
      publishGlobalEvent: deps.publishGlobalEvent,
      emitRuntimeEvent: input.emitRuntimeEvent,
      emitStateTransition: input.emitStateTransition,
    },
    failures: { report: deps.reportFailure, format: deps.formatError },
    prepareExplicitUserBreakerReset: (resetInput) => breaker.prepareExplicitUserReset(resetInput),
  });
  const accounting = new GoalRequestAccounting({
    store: input.getStore,
    turnContext,
    configGetter: input.configGetter,
    publishGoal: (goal) =>
      publishThreadGoalEvent(deps.publishGlobalEvent, { type: 'updated', goal }),
    emitRuntimeEvent: input.emitRuntimeEvent,
    nowMs: deps.nowMs,
  });
  const tokenCharging = new GoalTokenCharging({
    store: input.getStore,
    turnContext,
    turnHistory,
    isEnabled: input.isEnabled,
    publishGoal: (goal) =>
      publishThreadGoalEvent(deps.publishGlobalEvent, { type: 'updated', goal }),
  });
  deps.turnTimingReader.onFinished(input.handleTurnTimingFinished);
  return {
    accounting,
    tokenCharging,
    admission,
    continuation,
    lifecycle,
    settlement,
    turnContext,
    usageRecovery,
  };
}

/**
 * One read's view of which Turns belong to a Goal: this process's Turn history,
 * then the durable request ledger, so a Turn from before a restart still counts
 * toward the Goal's finished background tasks. The ledger is read at most once
 * per membership view, and only when the history does not already answer.
 */
function goalTurnMembership(
  goalId: string,
  turnHistory: GoalTurnHistory,
  store: HostGoalStore,
): { readonly has: (turnId: string) => boolean } {
  let ledgerTurns: ReadonlySet<string> | undefined;
  return {
    has: (turnId) => {
      if (turnHistory.has(goalId, turnId)) return true;
      ledgerTurns ??= new Set(store.listGoalTurnIds?.(goalId) ?? []);
      return ledgerTurns.has(turnId);
    },
  };
}

function createGoalContextWindowResolver(
  deps: GoalOwnerDeps,
  getStore: () => HostGoalStore,
): ThreadGoalContextWindowResolver | undefined {
  const resolveLimits = deps.resolveContextWindowLimits;
  if (!resolveLimits) return undefined;
  return async (goal) => {
    try {
      const limits = await resolveLimits(goal.sessionId);
      if (!limits || !Number.isFinite(limits.contextWindow) || limits.contextWindow <= 0) {
        return undefined;
      }
      const maxOut = limits.configuredMaxOutputTokens;
      const compactionTriggerAt = deps.configGetter?.().contextManagement?.compactionTriggerAt;
      const budget = resolveCompactionTokenBudget({
        contextWindow: limits.contextWindow,
        configuredMaxOutputTokens: typeof maxOut === 'number' && maxOut > 0 ? maxOut : 0,
        ...(compactionTriggerAt !== undefined ? { compactionTriggerAt } : {}),
      });
      const usedPromptTokens = getStore().readLatestPromptTokens?.(goal.goalId);
      return {
        ...(typeof usedPromptTokens === 'number' ? { usedPromptTokens } : {}),
        limitTokens: limits.contextWindow,
        autoCompactionTriggerTokens: budget.automaticTriggerAt,
        autoCompactionEnabled: true,
      };
    } catch {
      return undefined;
    }
  };
}

function createGoalDependencyGates(
  deps: GoalOwnerDeps,
  input: GoalCompositionInput,
  turnHistory: GoalTurnHistory,
): GoalDependencyGates {
  return new GoalDependencyGates(
    {
      isSessionBusy: (sessionId) =>
        deps.isSessionBusy?.(sessionId) ??
        deps.turnTimingReader.getBySession(sessionId) !== undefined,
      hasPendingQuestionnaire: deps.hasPendingQuestionnaire,
      hasPendingPermission: deps.hasPendingPermission,
      hasAutomationOwnerConflict: deps.hasAutomationOwnerConflict,
      listUnfinishedBackgroundTasks: deps.listUnfinishedBackgroundTasks,
      ...(deps.listFinishedBackgroundTasks
        ? { listFinishedBackgroundTasks: deps.listFinishedBackgroundTasks }
        : {}),
      ...(deps.hasPendingBackgroundTaskDelivery
        ? { hasPendingBackgroundTaskDelivery: deps.hasPendingBackgroundTaskDelivery }
        : {}),
      goalTurns: (goalId) => goalTurnMembership(goalId, turnHistory, input.getStore()),
      isGoalVerifierChildSession: deps.isGoalVerifierChildSession,
    },
    { report: deps.reportFailure, format: deps.formatError },
    input.backgroundWaits,
  );
}
