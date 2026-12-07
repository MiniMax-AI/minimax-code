import type {
  LLMModelConfig,
  PiBeforeLlmCallHook,
  UserMessageInput,
} from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';
import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';
import { assertAgentHostCapabilityAvailable } from '../empty-dependencies.js';
import { AgentEventAssociationError } from '../local-agent-host.js';
import type {
  LocalRuntimeTurnExecutorOptions,
  LocalTurnPermissionResolution,
} from './contracts.js';

export function validateRoutedTurnTools(tools: readonly RuntimeTool[]): readonly RuntimeTool[] {
  return tools.reduce<RuntimeTool[]>((catalog, tool) => {
    if (catalog.some((candidate) => candidate.def.name === tool.def.name)) {
      throw new Error(`Duplicate tool name '${tool.def.name}' after v2 tool routing.`);
    }
    return [...catalog, tool];
  }, []);
}

export function validateOptions<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(options: LocalRuntimeTurnExecutorOptions<TAgent, TContext>): void {
  assertAgentHostCapabilityAvailable(
    'local-runtime-turn-runner',
    typeof options.runtime?.runTurn === 'function',
  );
  assertAgentHostCapabilityAvailable(
    'turn-execution-preparation',
    typeof options.executionPreparation?.prepare === 'function',
  );
  assertAgentHostCapabilityAvailable(
    'turn-file-change-lifecycle',
    [
      options.fileChanges?.begin,
      options.fileChanges?.finalize,
      options.fileChanges?.markFailed,
    ].every((operation) => typeof operation === 'function'),
  );
  if (
    Boolean(options.preparePluginHookSessionOwnership) !==
    Boolean(options.activatePluginHookSessionOwnership)
  ) {
    throw new TypeError('Plugin Hook Session ownership preparation and activation must be paired.');
  }
}

export interface ResolvedInputValidation<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
> {
  readonly input: LocalTurnExecutionInput<TAgent>;
  readonly llm: LLMModelConfig;
  readonly systemPrompt: string;
  readonly userMessage: UserMessageInput;
  readonly tools: LocalTurnPermissionResolution<TContext>;
  readonly toolContext: TContext;
  readonly beforeLlmCallHooks: readonly PiBeforeLlmCallHook[];
}

export function validateResolvedInput<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(resolved: ResolvedInputValidation<TAgent, TContext>): void {
  validateResolvedPrompt(resolved);
  validateResolvedTools(resolved);
  validateResolvedBeforeLlmCallHooks(resolved);
}

function validateResolvedBeforeLlmCallHooks<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(resolved: ResolvedInputValidation<TAgent, TContext>): void {
  if (
    !Array.isArray(resolved.beforeLlmCallHooks) ||
    resolved.beforeLlmCallHooks.some((hook) => typeof hook !== 'function')
  ) {
    throw new TypeError('Resolved host beforeLlmCall hooks are invalid.');
  }
}

function validateResolvedPrompt<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(resolved: ResolvedInputValidation<TAgent, TContext>): void {
  if (!resolved.llm?.model) throw new TypeError('Resolved LLMModelConfig.model is required.');
  if (typeof resolved.systemPrompt !== 'string') {
    throw new TypeError('Resolved system prompt is invalid.');
  }
  if (typeof resolved.userMessage?.text !== 'string') {
    throw new TypeError('Prepared user message is invalid.');
  }
  if (
    resolved.userMessage.attachments !== undefined &&
    !Array.isArray(resolved.userMessage.attachments)
  ) {
    throw new TypeError('Prepared user message attachments are invalid.');
  }
}

function validateResolvedTools<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(resolved: ResolvedInputValidation<TAgent, TContext>): void {
  if (!resolved.tools?.context || typeof resolved.tools.permissionGuard !== 'function') {
    throw new TypeError('Resolved host tool and permission context is invalid.');
  }
  if (resolved.toolContext.sessionId !== resolved.input.lease.sessionId) {
    throw new AgentEventAssociationError(
      'sessionId',
      resolved.input.lease.sessionId,
      resolved.toolContext.sessionId,
    );
  }
  if (resolved.toolContext.turnId !== resolved.input.lease.turnId) {
    throw new AgentEventAssociationError(
      'turnId',
      resolved.input.lease.turnId,
      resolved.toolContext.turnId,
    );
  }
}
