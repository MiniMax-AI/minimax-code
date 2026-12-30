import type { ThreadGoalBudgetLimits, ThreadGoalState } from '@mavis/goal';

import { resolveThreadGoalBudgetLimits, type ThreadGoalGateConfig } from '../lifecycle/gate.js';

/** Budget limits for this Goal, falling back to config defaults when it is gone. */
export function effectiveGoalBudgetLimits(
  goal: ThreadGoalState | undefined,
  configGetter: () => ThreadGoalGateConfig,
): ThreadGoalBudgetLimits {
  return resolveThreadGoalBudgetLimits(goal ?? { tokenBudget: null }, configGetter);
}
