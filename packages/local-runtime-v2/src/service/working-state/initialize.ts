import type { WorkingStateOptions } from './contracts.js';
import { WorkingStateService } from './working-state.service.js';
import { createWorkingStateTool, type WorkingStateToolSource } from './working-state.tool.js';

/**
 * Bunny's working-state ledger and its front tool. The tool is offered only to the Bunny
 * Agent and checks on every call that it runs in Bunny's active main conversation.
 */
export function initializeWorkingState(
  options: WorkingStateOptions & { readonly agentName: string },
) {
  const { agentName, ...serviceOptions } = options;
  const service = new WorkingStateService(serviceOptions);
  return {
    service,
    tools: (
      source: WorkingStateToolSource,
      input: { sessionId: string; turnId: string; agentName: string },
    ) => (input.agentName === agentName ? [createWorkingStateTool(service, source, input)] : []),
  };
}
