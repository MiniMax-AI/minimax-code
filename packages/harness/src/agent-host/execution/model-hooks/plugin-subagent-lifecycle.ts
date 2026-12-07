import type { ToolExecutionContext } from '@mavis/agent-core/tools';
import type { AgentExecutionSnapshot } from '../../preparation/contracts.js';
import type { LocalTurnExecutionInput } from '../../runner/contracts.js';
import type { LocalRuntimeTurnExecutorOptions } from '../contracts.js';
import type { PluginHookCoordinator } from '@mavis/plugin-hooks';

import { createPluginAgentRoster } from '../../assembly/turn-capability-lifecycle.js';
import { emitLocalPluginHookWarnings } from '../../assembly/local-turn-plugin-hooks.js';
import type { AgentHostPluginHookTranscript } from '../../tools/index.js';
import { LIGHTWEIGHT_TOOL_CALL_FALLBACK } from '../prompt.js';

/** The child Session a Plugin Hook SubagentStart decision is raised for. */
interface LocalPluginSubagentInput {
  readonly childSessionId: string;
  readonly childTurnId: string;
  readonly agentId?: string;
  readonly agentType: string;
  readonly agentTranscriptPath?: string;
  readonly agentCodexTranscriptPath?: string;
}

/**
 * Plugin Hook subagent lifecycle wiring for one Turn: the tool context the runtime
 * receives, the SubagentStart registration it builds, and the best-effort transcript
 * cleanup that must never fail the Turn.
 */
export function pluginToolContext<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  coordinator: PluginHookCoordinator,
) {
  return {
    ...(input.pluginHooks?.length
      ? { pluginSubagentLifecycle: createPluginSubagentLifecycle(input, coordinator) }
      : {}),
    ...(input.desktopCapabilities?.agents?.length
      ? { pluginAgents: createPluginAgentRoster(input.desktopCapabilities.agents) }
      : {}),
  };
}

function createPluginSubagentLifecycle<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  coordinator: PluginHookCoordinator,
) {
  return {
    start: (child: LocalPluginSubagentInput, signal?: AbortSignal) =>
      startPluginSubagent(input, child, coordinator, signal),
    cancel: (childSessionId: string) => coordinator.cancelSubagent(childSessionId),
  };
}

async function startPluginSubagent<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  child: LocalPluginSubagentInput,
  coordinator: PluginHookCoordinator,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const decision = await coordinator.startSubagent(
    buildPluginSubagentRegistration(input, child),
    signal,
  );
  await emitLocalPluginHookWarnings({
    reporter: input.pluginHookEventReporter,
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    event: 'SubagentStart',
    decision,
  });
  if (decision.continue === false) {
    throw new Error(decision.stopReason ?? 'Subagent stopped by Plugin Hook.');
  }
  return decision.additionalContext;
}

function buildPluginSubagentRegistration<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  child: LocalPluginSubagentInput,
) {
  const runtimeContext = input.pluginHookRuntimeContext;
  return {
    handlers: input.pluginHooks ?? [],
    parentSessionId: input.lease.sessionId,
    parentTurnId: input.lease.turnId,
    parentPromptId: runtimeContext?.promptId ?? input.lease.turnId,
    childSessionId: child.childSessionId,
    childTurnId: child.childTurnId,
    cwd: input.session.workspaceDir,
    ...(runtimeContext?.transcriptPath !== undefined
      ? { parentTranscriptPath: runtimeContext.transcriptPath }
      : {}),
    ...(runtimeContext?.codexTranscriptPath !== undefined
      ? { parentCodexTranscriptPath: runtimeContext.codexTranscriptPath }
      : {}),
    ...(runtimeContext?.model ? { model: runtimeContext.model } : {}),
    ...(runtimeContext?.permissionMode ? { permissionMode: runtimeContext.permissionMode } : {}),
    ...(runtimeContext?.effort ? { effort: runtimeContext.effort } : {}),
    agentId: resolvePluginSubagentAgentId(child),
    agentType: child.agentType,
    ...(child.agentTranscriptPath ? { agentTranscriptPath: child.agentTranscriptPath } : {}),
    ...(child.agentCodexTranscriptPath
      ? { agentCodexTranscriptPath: child.agentCodexTranscriptPath }
      : {}),
  };
}

export function resolvePluginHookSessionOwnershipClaim(
  prepareOwnership: LocalRuntimeTurnExecutorOptions<
    AgentExecutionSnapshot,
    ToolExecutionContext
  >['preparePluginHookSessionOwnership'],
  leaseId: string,
): string | undefined {
  return prepareOwnership ? leaseId : undefined;
}

function resolvePluginSubagentAgentId(child: LocalPluginSubagentInput): string {
  return child.agentId ?? child.childSessionId;
}

export async function cleanupPluginHookTranscriptBestEffort(
  cleanup: (() => Promise<void>) | undefined,
): Promise<void> {
  if (!cleanup) return;
  try {
    await cleanup();
  } catch {
    // Ownership preparation failed before the transcript could be attached.
  }
}

export function pluginHookTranscriptCleanup(
  writer: AgentHostPluginHookTranscript | undefined,
): (() => Promise<void>) | undefined {
  return writer ? () => writer.cleanup() : undefined;
}

export const lightweightToolCallFallback = (lightweightMode: boolean) =>
  lightweightMode ? { unexpectedToolCallFallback: LIGHTWEIGHT_TOOL_CALL_FALLBACK } : {};
