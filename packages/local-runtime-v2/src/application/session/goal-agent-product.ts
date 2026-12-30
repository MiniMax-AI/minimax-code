import {
  createGoalActiveToolsReminder,
  createGoalNotActiveReminderExtension,
  type GoalCapability,
} from '../../service/goal/index.js';
import type { ProductionAgentProductCapabilities } from '../../service/turn-system/index.js';

/**
 * Connects the single Goal owner to Turn execution: Goal tools in the tool
 * catalog, the request barrier and step stop of Goal Turns, per-Turn
 * observation and settlement, the before-tool budget guard, the reminders that
 * disclose on-demand Goal tools while active (including mid-turn compaction
 * recovery) or keep ordinary Turns off a stopped Goal, and the raw LLM failure
 * feed that schedules account-quota recovery.
 */
export function withGoalAgentProduct(
  product: ProductionAgentProductCapabilities,
  goal: GoalCapability,
): ProductionAgentProductCapabilities {
  const baseFailureHook = product.runner.onLLMRequestFailure;
  const baseRequestHooks = product.executor?.productRequestHooks;
  const toolsDisabledTurns = new Set<string>();
  const turnKey = (sessionId: string, turnId: string) => `${sessionId}\u0000${turnId}`;
  const activeToolsReminder = createGoalActiveToolsReminder(goal.service, {
    isToolsDisabledTurn: (sessionId, turnId) => toolsDisabledTurns.has(turnKey(sessionId, turnId)),
    onTurnEnd: (sessionId, turnId) => toolsDisabledTurns.delete(turnKey(sessionId, turnId)),
  });
  return {
    ...product,
    executor: {
      ...product.executor,
      productRequestHooks: (turn) => {
        const prior = baseRequestHooks?.(turn);
        return {
          ...prior,
          beforeLlmCall: [...(prior?.beforeLlmCall ?? []), activeToolsReminder.afterCompactionHook],
        };
      },
    },
    toolSources: {
      resolve: async (input) => {
        const key = turnKey(input.session.sessionId, input.turnId);
        if (input.toolsDisabled) toolsDisabledTurns.add(key);
        else toolsDisabledTurns.delete(key);
        const base = await product.toolSources.resolve(input);
        return {
          ...base,
          threadGoalTools: input.toolsDisabled
            ? []
            : await goal.service.runtimeToolsFor(false, input.session.sessionId),
        };
      },
    },
    turnRequestControl: (turn) => {
      const requestLifecycle = goal.service.requestLifecycleFor(turn);
      return requestLifecycle
        ? {
            requestLifecycle,
            shouldStopAfterStep: () => goal.service.shouldStopAfterStep(turn),
            isWorkClosed: () => goal.service.isWorkClosed(turn),
          }
        : undefined;
    },
    turnUsageRecorder: (turn) => goal.service.usageRecorderFor(turn),
    eventObserver: goal.turnLifecycle.observer,
    turnSettlement: goal.turnLifecycle.settlement,
    normalExtensions: [
      goal.turnLifecycle.budgetGuard,
      activeToolsReminder.extension,
      createGoalNotActiveReminderExtension(goal.service),
      ...(product.normalExtensions ?? []),
    ],
    runner: {
      ...product.runner,
      onLLMRequestFailure: (info) => {
        goal.observeLLMRequestFailure(info);
        baseFailureHook?.(info);
      },
    },
  };
}
