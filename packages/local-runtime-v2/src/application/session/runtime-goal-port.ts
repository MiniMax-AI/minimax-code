import type { ThreadGoalStatus, ThreadGoalStatusReason } from '@mavis/goal';

import type {
  GoalCapability,
  GoalService,
  ThreadGoalQueueItemIdentity,
  ThreadGoalTurnAdmissionInput,
  ThreadGoalTurnAdmissionPreparation,
} from '../../service/goal/index.js';

/**
 * The Goal operations other runtime owners call: Session deletion, queue
 * selection, Turn admission, Turn identity (including a queued round's fresh
 * Turn id) and user abort. Every one goes to
 * the single Goal owner.
 */
export interface RuntimeGoalPort {
  deleteSession(sessionId: string): Promise<void>;
  getBySession(sessionId: string): Promise<
    | {
        readonly goalId: string;
        readonly status: ThreadGoalStatus;
      }
    | undefined
  >;
  inspectQuotaState?(sessionId: string): Promise<
    | {
        readonly goalId: string;
        readonly status: ThreadGoalStatus;
        readonly statusReason: ThreadGoalStatusReason | null;
        readonly updatedAt: number;
        readonly usageRecoveryAtMs: number | null;
      }
    | undefined
  >;
  consumeQuotaStopTurn?(sessionId: string, turnId: string): boolean;
  resumeFromQuotaAutoResume?(input: {
    readonly sessionId: string;
    readonly expectedGoalId: string;
    readonly expectedUpdatedAt: number;
    readonly signal?: AbortSignal;
    readonly onTurnAccepted?: (turnId: string) => void;
  }): Promise<{ readonly accepted: true; readonly turnId?: string } | { readonly accepted: false }>;
  bindExternalQuotaAutoResume?(port: {
    hasPlan(sessionId: string): boolean;
    forgetSession(sessionId: string): void;
  }): void;
  notifyExternalQuotaPlansChanged?(plannedSessionIds: ReadonlySet<string>): Promise<void>;
  applyDesktopQuotaAutoResumeSetting?(enabled: boolean): Promise<void>;
  classifyQueuedItem(
    item: ThreadGoalQueueItemIdentity,
    hasPendingPlan?: (sessionId: string) => Promise<boolean>,
  ): Promise<'ready' | 'defer' | 'cancel'>;
  prepareTurnAdmission(
    input: ThreadGoalTurnAdmissionInput,
  ): Promise<ThreadGoalTurnAdmissionPreparation>;
  pauseActiveForAbort(sessionId: string): Promise<void>;
  /** Pause an `active` Goal for an undelivered side message; its running Turn finishes. */
  pauseForUndeliveredMessage(sessionId: string, goalId: string): Promise<unknown>;
  resumeFromUndeliveredMessagePause(sessionId: string, goalId: string): Promise<boolean>;
  observeObjectiveReplaced(
    observer: (goal: { readonly sessionId: string; readonly goalId: string }) => Promise<void>,
  ): () => void;
  /** The Goal a Turn is bound to from admission until it settles; undefined for any other Turn. */
  goalIdForTurn(sessionId: string, turnId: string): string | undefined;
  /**
   * The user deleted the Goal of this running Turn, which went on as an
   * ordinary Turn. Answered once, by the Turn's terminal event.
   */
  takeDetachedTurn(sessionId: string, turnId: string): boolean;
  /** A queued item runs under a Turn id other than the ones it was asked for or tried under. */
  followQueuedTurn(input: {
    readonly turnId: string;
    readonly previousTurnIds: readonly string[];
  }): void;
}

export function createRuntimeGoalPort(goal: Pick<GoalCapability, 'service'>): RuntimeGoalPort {
  const goals: GoalService = goal.service;
  return {
    deleteSession: async (sessionId) => {
      const current = await goals.store.getBySession(sessionId);
      if (!current) return;
      await goals.store.delete(current.goalId);
      goals.handleChanged({ type: 'deleted', goalId: current.goalId, sessionId });
    },
    getBySession: async (sessionId) => {
      const current = await goals.store.getBySession(sessionId);
      return current ? { goalId: current.goalId, status: current.status } : undefined;
    },
    inspectQuotaState: async (sessionId) => {
      const current = await goals.store.getBySession(sessionId);
      return current
        ? {
            goalId: current.goalId,
            status: current.status,
            statusReason: current.statusReason,
            updatedAt: current.updatedAt,
            usageRecoveryAtMs: current.usageRecoveryAtMs,
          }
        : undefined;
    },
    consumeQuotaStopTurn: (sessionId, turnId) => goals.consumeQuotaStopTurn(sessionId, turnId),
    resumeFromQuotaAutoResume: (input) => goals.resumeFromQuotaAutoResume(input),
    bindExternalQuotaAutoResume: (port) => goals.bindExternalQuotaAutoResume(port),
    notifyExternalQuotaPlansChanged: (plannedSessionIds) =>
      goals.notifyExternalQuotaPlansChanged(plannedSessionIds),
    applyDesktopQuotaAutoResumeSetting: (enabled) =>
      goals.applyDesktopQuotaAutoResumeSetting(enabled),
    classifyQueuedItem: (item, hasPendingPlan) => goals.classifyQueuedItem(item, hasPendingPlan),
    prepareTurnAdmission: (input) => goals.prepareTurnAdmission(input),
    pauseActiveForAbort: (sessionId) => goals.pauseActiveGoalForAbort(sessionId),
    pauseForUndeliveredMessage: (sessionId, goalId) =>
      goals.pauseForUndeliveredMessage(sessionId, goalId),
    resumeFromUndeliveredMessagePause: (sessionId, goalId) =>
      goals.resumeFromUndeliveredMessagePause(sessionId, goalId),
    observeObjectiveReplaced: (observer) => goals.observeObjectiveReplaced(observer),
    goalIdForTurn: (sessionId, turnId) => goals.goalIdForTurn(sessionId, turnId),
    takeDetachedTurn: (sessionId, turnId) => goals.takeDetachedTurn(sessionId, turnId),
    followQueuedTurn: (input) => goals.transferSubSessionRound(input),
  };
}
