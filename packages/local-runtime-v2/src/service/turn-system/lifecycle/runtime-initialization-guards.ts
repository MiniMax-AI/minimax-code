import type { HarnessHistory, HarnessRuntimeLifecycle } from '@mavis/harness';
import type { TurnSystemOwner } from '../contracts.js';

export function requireAgentRuntime(
  lifecycle: HarnessRuntimeLifecycle | undefined,
): HarnessRuntimeLifecycle {
  if (!lifecycle) throw new Error('AgentHost runtime lifecycle was not initialized.');
  return lifecycle;
}

export function requireHarnessHistory(history: HarnessHistory | undefined): HarnessHistory {
  if (!history) throw new Error('Harness history was not initialized.');
  return history;
}

export function requireTurnSystem(owner: TurnSystemOwner | undefined): TurnSystemOwner {
  if (!owner) throw new Error('TurnSystem is not initialized.');
  return owner;
}
