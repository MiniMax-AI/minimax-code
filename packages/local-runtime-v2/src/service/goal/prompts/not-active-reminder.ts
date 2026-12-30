import type { AgentExtension } from '@mavis/agent-runtime';
import type { ThreadGoalStatus } from '@mavis/goal';
import { readSessionGoalForReminder, type GoalReminderSource } from './reminder-source.js';

/**
 * Goal statuses in which the Goal is stopped but not finished. A message sent
 * in one of them runs as an ordinary Turn (spec §10): it does not resume the
 * Goal and does not change its state.
 */
const GOAL_NOT_ACTIVE_STATUSES = [
  'paused',
  'blocked',
  'usage_limited',
  'budget_limited',
] as const satisfies readonly ThreadGoalStatus[];

type GoalNotActiveStatus = (typeof GOAL_NOT_ACTIVE_STATUSES)[number];

/**
 * Reminder for an ordinary Turn while the session's Goal is stopped. The
 * history can still hold Goal instructions, for example the kickoff of a Goal
 * Turn the user paused before it replied; without this reminder the model
 * reads them as a live order and keeps working on the Goal.
 *
 * @internal Exported only for focused tests.
 */
export const GOAL_NOT_ACTIVE_TURN_REMINDER_TEMPLATE =
  '<system-reminder>\n' +
  "This session's goal is not running: its status is {{status}}. This is an ordinary turn, so respond only to the user's latest message.\n" +
  'Goal instructions earlier in the conversation, including requests to continue working toward the goal, do not authorize goal work in this turn.\n' +
  "If the user's latest message asks for a task, handle it as usual and use tools when it needs them.\n" +
  'Do not try to advance or complete the goal, and do not call update_goal for it. {{resume}}\n' +
  '</system-reminder>';

const RESUME_WITH_CONTINUE = 'The user resumes the goal with the continue action in the interface.';
// A budget-limited Goal has no continue action: editing its objective resets
// its limits from the new text and puts it back to work.
const RESUME_BY_EDIT =
  'The goal reached its limits; the user continues it by editing the goal in the interface, which sets its limits again from the edited objective.';

/** @internal Exported only for focused tests. */
export function renderGoalNotActiveTurnReminder(status: GoalNotActiveStatus): string {
  return GOAL_NOT_ACTIVE_TURN_REMINDER_TEMPLATE.replace('{{status}}', status).replace(
    '{{resume}}',
    status === 'budget_limited' ? RESUME_BY_EDIT : RESUME_WITH_CONTINUE,
  );
}

function isGoalNotActiveStatus(status: ThreadGoalStatus): status is GoalNotActiveStatus {
  return (GOAL_NOT_ACTIVE_STATUSES as readonly ThreadGoalStatus[]).includes(status);
}

export type GoalNotActiveReminderSource = GoalReminderSource;

/**
 * Adds the not-active Goal reminder to ordinary Turns. Goal Turns and Goal
 * verifier Turns never get it, and neither do sessions without a Goal or with
 * an active or complete Goal. A failed Goal read adds nothing rather than
 * failing the user's Turn.
 */
export function createGoalNotActiveReminderExtension(
  goals: GoalNotActiveReminderSource,
): AgentExtension {
  return {
    id: 'local-goal-not-active-reminder',
    description: 'Tell ordinary Turns that the session Goal is stopped and must not be continued.',
    init(pi) {
      pi.registerReminderProvider({
        name: 'goal-not-active',
        compute: async (ctx) => {
          if (goals.getTurnBinding(ctx.turnId) !== undefined) return null;
          const goal = await readSessionGoalForReminder(goals, {
            sessionId: ctx.sessionId,
            ...(ctx.turnIntent?.kind ? { turnIntentKind: ctx.turnIntent.kind } : {}),
          });
          if (!goal || !isGoalNotActiveStatus(goal.status)) return null;
          return { content: renderGoalNotActiveTurnReminder(goal.status) };
        },
      });
    },
  };
}
