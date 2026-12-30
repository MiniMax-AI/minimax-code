import { unwrapMcpInvokeCall } from '@mavis/agent-tools';
import { resolveUpdateGoalMode } from '@mavis/goal';

import type { LocalTurnToolPolicyGuard } from '../../service/turn-system/index.js';

/** Restricts only update_goal's budget mode; all other tool paths pass through. */
export function createGoalBudgetToolPolicyGuard(): LocalTurnToolPolicyGuard {
  return {
    async beforeToolCall(input) {
      const unwrapped = unwrapMcpInvokeCall(
        input.toolContext.toolCall.name,
        input.toolContext.args,
      );
      if (unwrapped.toolName !== 'update_goal') return undefined;
      const args = readRecord(unwrapped.args);
      if (resolveUpdateGoalMode(args) !== 'token_budget') return undefined;
      if (input.genuineUserQueryText.length > 0) return undefined;
      return {
        block: true,
        reason:
          'Goal token-budget updates require an explicit user request in the current turn; autonomous continuations, scheduled work, subagents, and background work cannot change the budget.',
      };
    },
  };
}

export function combineLocalTurnToolPolicyGuards(
  ...guards: readonly LocalTurnToolPolicyGuard[]
): LocalTurnToolPolicyGuard {
  return {
    async beforeToolCall(input) {
      for (const guard of guards) {
        const decision = await guard.beforeToolCall(input);
        if (decision !== undefined) return decision;
      }
      return undefined;
    },
  };
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}
