import type { ThreadGoalState } from '@mavis/goal';

/** The Goal owner reads the Turn reminder providers need; `GoalService` satisfies it. */
export interface GoalReminderSource {
  isEnabled(): boolean;
  /** Defined only for a Goal Turn bound at admission, until that Turn finishes. */
  getTurnBinding(turnId: string): unknown;
  readonly store: {
    getBySession(sessionId: string): Promise<ThreadGoalState | undefined>;
  };
}

/**
 * Shared preflight read for Goal reminder providers: returns `null` when Goal
 * support is disabled, the Turn is an internal Goal verifier, or the store read
 * throws (leaving the user's Turn unaffected).
 */
export async function readSessionGoalForReminder(
  goals: GoalReminderSource,
  input: {
    readonly sessionId: string;
    readonly turnIntentKind?: string;
  },
): Promise<ThreadGoalState | undefined | null> {
  if (!goals.isEnabled()) return null;
  if (input.turnIntentKind === 'goal-verifier') return null;
  try {
    return await goals.store.getBySession(input.sessionId);
  } catch {
    return null;
  }
}
