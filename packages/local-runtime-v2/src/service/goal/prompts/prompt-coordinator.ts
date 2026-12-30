import {
  renderVerificationInterruptedNotice,
  type ThreadGoalState,
  type ThreadGoalVerificationInterruptedReason,
} from '@mavis/goal';

import type { ThreadGoalRuntimeEventSink } from '../observability/events.js';
import type { GoalPromptKind } from './prompt.js';
import {
  goalReminderReasons,
  goalTurnCount,
  selectGoalReminderPromptKind,
  type GoalReminderPromptKind,
} from './reminder-policy.js';

interface GoalPromptCoordinatorDeps {
  readonly nowMs: () => number;
  readonly emitRuntimeEvent: ThreadGoalRuntimeEventSink;
}

/** Owns transient prompt markers and their reminder observation lifecycle. */
export class GoalPromptCoordinator {
  private readonly pendingObjectiveUpdates = new Set<string>();
  private readonly pendingRecoveryGoals = new Set<string>();
  private readonly interruptedVerifications = new Map<
    string,
    ThreadGoalVerificationInterruptedReason
  >();
  private readonly deliveredAuditTurns = new Map<string, number>();

  constructor(private readonly deps: GoalPromptCoordinatorDeps) {}

  armObjectiveUpdate(goalId: string): void {
    this.pendingObjectiveUpdates.add(goalId);
  }

  clearObjectiveUpdate(goalId: string): void {
    this.pendingObjectiveUpdates.delete(goalId);
  }

  armRecovery(goalId: string): void {
    this.pendingRecoveryGoals.add(goalId);
  }

  clearRecovery(goalId: string): void {
    this.pendingRecoveryGoals.delete(goalId);
  }

  /**
   * The Goal was resumed after its verification ended without a verdict; its
   * next working Goal Turn carries the notice once (spec §14).
   */
  armVerificationInterrupted(
    goalId: string,
    reason: ThreadGoalVerificationInterruptedReason,
  ): void {
    this.interruptedVerifications.set(goalId, reason);
  }

  /** The one-shot notice for the Goal's next working Turn, if one is armed. */
  verificationInterruptedNotice(goalId: string): string | undefined {
    const reason = this.interruptedVerifications.get(goalId);
    return reason ? renderVerificationInterruptedNotice(reason) : undefined;
  }

  clear(goalId: string): void {
    this.pendingObjectiveUpdates.delete(goalId);
    this.pendingRecoveryGoals.delete(goalId);
    this.interruptedVerifications.delete(goalId);
    this.deliveredAuditTurns.delete(goalId);
  }

  selectOverride(goal: ThreadGoalState): GoalPromptKind | undefined {
    if (this.pendingObjectiveUpdates.has(goal.goalId)) return 'objective-updated';
    return selectGoalReminderPromptKind({
      goal,
      recoveryPending: this.pendingRecoveryGoals.has(goal.goalId),
      auditAlreadyDelivered: this.deliveredAuditTurns.get(goal.goalId) === goalTurnCount(goal),
    });
  }

  recordSubmitted(goal: ThreadGoalState, kind: GoalPromptKind): void {
    this.interruptedVerifications.delete(goal.goalId);
    if (kind === 'objective-updated') this.clearObjectiveUpdate(goal.goalId);
    if (kind === 'recovery' || kind === 'recovery-terminal-audit') {
      this.clearRecovery(goal.goalId);
    }
    if (!isGoalReminderPromptKind(kind)) return;

    const reasons = goalReminderReasons(kind);
    if (reasons.includes('terminal-audit')) {
      this.deliveredAuditTurns.set(goal.goalId, goalTurnCount(goal));
    }
    this.deps.emitRuntimeEvent({
      type: 'goal.reminder_injected',
      at: this.deps.nowMs(),
      payload: {
        goalId: goal.goalId,
        sessionId: goal.sessionId,
        turnsUsed: goalTurnCount(goal),
        reasons: [...reasons],
      },
    });
  }
}

function isGoalReminderPromptKind(kind: GoalPromptKind): kind is GoalReminderPromptKind {
  return kind === 'recovery' || kind === 'terminal-audit' || kind === 'recovery-terminal-audit';
}
