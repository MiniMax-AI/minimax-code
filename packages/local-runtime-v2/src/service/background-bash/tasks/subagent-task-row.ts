import type { LocalRuntimeToolContext, LocalTaskToolInput } from '@mavis/agent-tools/desktop';

import type { LocalTaskTargetFacts } from '../../agent/index.js';
import type { PluginSpawnOrigin } from '@mavis/background-task/local';
import type { LocalTaskRunnerHostWithSessionLookup } from '../task-host-contracts.js';
import type { BackgroundTask } from '../../../infra/legacy-db/background-task-contracts.js';

/**
 * How the owner Turn drives this subagent task. It stays metadata: the task
 * state machine and its domain enums are identical for all three modes.
 */
export type LocalSubagentTaskExecutionMode = 'foreground' | 'background' | 'append';

/**
 * Creates the `queued` row shared by every local subagent task so a foreground
 * run is as observable and as recoverable as a background one: it has a taskId
 * handle, an output log, and a row that startup reconciliation can mark `lost`.
 */
export function createLocalSubagentTaskRow(input: {
  host: LocalTaskRunnerHostWithSessionLookup;
  taskId: string;
  turnId: string;
  executionMode: LocalSubagentTaskExecutionMode;
  ownerSessionId: string;
  toolCtx: LocalRuntimeToolContext;
  taskInput: LocalTaskToolInput;
  target: LocalTaskTargetFacts;
  spawnedBy?: PluginSpawnOrigin;
}): Promise<BackgroundTask> {
  const now = input.host.nowMs();
  const { spawnedBy } = input;
  return input.host.backgroundTaskService.create({
    taskId: input.taskId,
    kind: 'subagent',
    status: 'queued',
    ownerSessionId: input.ownerSessionId,
    description: input.taskInput.description,
    // A plugin-spawned row has no owner Turn or tool call. It is latched as delivered from the
    // start, so no terminal writer (task_stop, a restart marking it lost) leaves a result for the
    // main Agent's delivery, reminder or pending notification to pick up.
    ...(spawnedBy ? { deliveredAt: now } : { toolCallId: input.toolCtx.toolCallId }),
    createdAt: now,
    updatedAt: now,
    metadata: {
      parentSessionId: input.ownerSessionId,
      ...(spawnedBy ? { spawnedBy } : { parentTurnId: input.toolCtx.turnId }),
      agentName: input.target.resolvedAgentName,
      requestedAgentName: input.target.requestedName,
      exactOwnerName: input.target.exactOwnerName,
      resolvedAgentName: input.target.resolvedAgentName,
      trustedBuiltin: input.target.trustedBuiltin,
      subTurnId: input.turnId,
      executionMode: input.executionMode,
      ...(input.target.canonicalRole ? { canonicalRole: input.target.canonicalRole } : {}),
    },
  });
}
