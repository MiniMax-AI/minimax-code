import {
  renderContinuationPrompt,
  renderKickoffPrompt,
  renderNudgePrompt,
  renderObjectiveUpdatedPrompt,
  renderRecoveryPrompt,
  renderRecoveryTerminalAuditPrompt,
  renderTerminalAuditPrompt,
  type GoalNudgeRuntimeFacts,
  type ThreadGoalState,
} from '@mavis/goal';

import { goalTurnCount } from './reminder-policy.js';

export type GoalPromptKind =
  | 'kickoff'
  | 'continuation'
  | 'nudge'
  | 'recovery'
  | 'terminal-audit'
  | 'recovery-terminal-audit'
  | 'objective-updated';

export interface PreparedGoalPrompt {
  readonly content: string;
}

export async function prepareGoalPrompt(
  goal: ThreadGoalState,
  kind: GoalPromptKind,
  options: {
    readonly nudgeFacts?: GoalNudgeRuntimeFacts;
  } = {},
): Promise<PreparedGoalPrompt> {
  return {
    content: withUndeliveredKickoffContext(
      goal,
      kind,
      renderBuiltinGoalPrompt(goal, kind, options.nudgeFacts),
    ),
  };
}

/**
 * A paused, never-started kickoff has no contract in conversation history.
 * Restore its full instructions alongside (not instead of) the resumed prompt.
 *
 * "Never started" is inferred from `kickoffState === 'consumed'` with zero
 * counted Goal turns. Known boundary: a kickoff turn that did start but was
 * aborted before its first request, or whose requests were all voided, also
 * leaves zero counted turns, so the resume injects the kickoff contract (and
 * the continuation re-attaches the first-turn attachments) a second time.
 * That costs tokens and duplicates context but loses nothing; fixing it needs
 * a durable "kickoff delivered" fact and is tracked as a follow-up.
 */
function withUndeliveredKickoffContext(
  goal: ThreadGoalState,
  kind: GoalPromptKind,
  content: string,
): string {
  if (goal.kickoffState !== 'consumed' || goalTurnCount(goal) !== 0 || kind === 'kickoff') {
    return content;
  }
  return `${renderKickoffPrompt(goal)}\n\n${content}`;
}

function renderBuiltinGoalPrompt(
  goal: ThreadGoalState,
  kind: GoalPromptKind,
  nudgeFacts?: GoalNudgeRuntimeFacts,
): string {
  if (kind === 'kickoff') return renderKickoffPrompt(goal);
  if (kind === 'continuation') return renderContinuationPrompt(goal);
  if (kind === 'nudge') return renderNudgePrompt(goal, undefined, nudgeFacts);
  if (kind === 'recovery') return renderRecoveryPrompt(goal);
  if (kind === 'terminal-audit') return renderTerminalAuditPrompt(goal);
  if (kind === 'recovery-terminal-audit') return renderRecoveryTerminalAuditPrompt(goal);
  return renderObjectiveUpdatedPrompt(goal);
}
