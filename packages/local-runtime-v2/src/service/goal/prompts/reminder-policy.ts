import type { ThreadGoalState } from '@mavis/goal';

/** @internal Exported only so focused tests can pin the audit cadence. */
export const GOAL_TERMINAL_AUDIT_INTERVAL = 5;

export type GoalReminderReason = 'recovery' | 'terminal-audit';
export type GoalReminderPromptKind = 'recovery' | 'terminal-audit' | 'recovery-terminal-audit';

/**
 * Goal Turns so far. Local Goals count them from the request ledger, because
 * `turnsUsed` is frozen at the pre-upgrade value; other states keep it.
 */
export function goalTurnCount(goal: Pick<ThreadGoalState, 'turnsUsed' | 'accounting'>): number {
  return goal.accounting?.goalTurns ?? goal.turnsUsed;
}

export function selectGoalReminderPromptKind(input: {
  readonly goal: Pick<ThreadGoalState, 'status' | 'turnsUsed' | 'accounting'>;
  readonly recoveryPending: boolean;
  readonly auditAlreadyDelivered?: boolean;
}): GoalReminderPromptKind | undefined {
  if (input.goal.status !== 'active') return undefined;
  const turns = goalTurnCount(input.goal);
  const auditDue =
    input.auditAlreadyDelivered !== true && turns > 0 && turns % GOAL_TERMINAL_AUDIT_INTERVAL === 0;
  if (input.recoveryPending && auditDue) return 'recovery-terminal-audit';
  if (input.recoveryPending) return 'recovery';
  if (auditDue) return 'terminal-audit';
  return undefined;
}

export function goalReminderReasons(kind: GoalReminderPromptKind): readonly GoalReminderReason[] {
  if (kind === 'recovery-terminal-audit') return ['recovery', 'terminal-audit'];
  return [kind];
}
