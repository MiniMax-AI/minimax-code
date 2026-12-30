import type {
  AfterToolCallContext,
  AfterToolCallResult,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from '@earendil-works/pi-agent-core';
import {
  HookRegistry,
  configureHookRegistryHost,
  type PostToolUseInput,
  type PostToolUseOutput,
  type PreToolUseInput,
  type PreToolUseOutput,
} from './hook-engine.js';

import {
  changesSetupLogin,
  createMergeRequestRecorderRegistration,
  type AgentCommandRecorder,
} from './merge-request-recorder.js';
import type { ModuleMetricsReporter } from '../../infra/observability/host-wiring.js';
/** Product-internal tool lifecycle handlers. User files are never discovered or executed. */
export interface LocalHookServiceOptions {
  /** Links merge requests that agent commands create; absent where no merge request owner exists. */
  mergeRequests?: AgentCommandRecorder;
  metricsReporter?: ModuleMetricsReporter;
}

export class LocalHookService {
  readonly registry: HookRegistry;
  private readonly hasMergeRequests: boolean;

  constructor(options: LocalHookServiceOptions = {}) {
    if (options.metricsReporter) {
      configureHookRegistryHost({ metricsReporter: options.metricsReporter });
    }
    this.registry = new HookRegistry();
    this.hasMergeRequests = Boolean(options.mergeRequests);
    registerLocalBuiltinHooks(this.registry, options.mergeRequests);
  }

  async beforeToolCall(input: {
    agentName: string;
    sessionId: string;
    turnId: string;
    model?: string;
    toolContext: BeforeToolCallContext;
  }): Promise<BeforeToolCallResult | undefined> {
    if (this.hasMergeRequests && changesSetupLogin(input.toolContext)) {
      return {
        block: true,
        reason:
          'Use the inherited MCode login for this connection. Run the requested auth status command unchanged. If signed out, guide the user through login in the MCode terminal.',
      };
    }
    const toolName = input.toolContext.toolCall.name;
    const toolCallId = readToolCallId(input.toolContext.toolCall);
    const toolSource = readToolSource(input.toolContext.toolCall);
    const toolArgs = { ...(readRecord(input.toolContext.args) ?? {}) };
    const preInput: PreToolUseInput = {
      agentName: input.agentName,
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolName,
      ...(toolSource ? { toolSource } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      toolArgs,
      ...(input.model ? { model: input.model } : {}),
    };
    const preOutput: PreToolUseOutput = {
      toolArgs: { ...toolArgs },
      metadata: {},
    };
    const result = await this.registry.execute<PreToolUseInput, PreToolUseOutput>(
      'PreToolUse',
      preInput,
      preOutput,
      { matchValue: toolName, agentName: input.agentName },
    );
    if (!result.aborted) {
      replaceToolArgs(input.toolContext, preOutput.toolArgs);
      return undefined;
    }
    return {
      block: true,
      reason: result.abortReason ?? 'PreToolUse hook aborted local tool call.',
    };
  }

  async afterToolCall(input: {
    agentName: string;
    sessionId: string;
    turnId: string;
    toolContext: AfterToolCallContext;
  }): Promise<AfterToolCallResult | undefined> {
    const toolName = input.toolContext.toolCall.name;
    const toolCallId = readToolCallId(input.toolContext.toolCall);
    const toolSource = readToolSource(input.toolContext.toolCall);
    const postInput: PostToolUseInput = {
      agentName: input.agentName,
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolName,
      ...(toolSource ? { toolSource } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      toolArgs: readRecord(input.toolContext.args) ?? {},
      toolResult: input.toolContext.result,
    };
    const postOutput: PostToolUseOutput = { metadata: {} };
    const result = await this.registry.execute<PostToolUseInput, PostToolUseOutput>(
      'PostToolUse',
      postInput,
      postOutput,
      { matchValue: toolName, agentName: input.agentName },
    );
    if (result.aborted) {
      return {
        isError: true,
        content: [{ type: 'text', text: result.abortReason ?? 'PostToolUse hook aborted.' }],
      };
    }
    return readRewrittenToolResult(postOutput);
  }
}

function readRewrittenToolResult(postOutput: PostToolUseOutput): AfterToolCallResult | undefined {
  if (postOutput.toolResult === undefined) return undefined;
  if (typeof postOutput.toolResult === 'string') {
    return { content: [{ type: 'text', text: postOutput.toolResult }] };
  }
  if (!postOutput.toolResult || typeof postOutput.toolResult !== 'object') return undefined;
  const rewritten = postOutput.toolResult as {
    content?: AfterToolCallResult['content'];
    details?: AfterToolCallResult['details'];
    isError?: boolean;
    terminate?: boolean;
  };
  const out: AfterToolCallResult = {};
  if (Array.isArray(rewritten.content)) out.content = rewritten.content;
  if (rewritten.details !== undefined) out.details = rewritten.details;
  if (typeof rewritten.isError === 'boolean') out.isError = rewritten.isError;
  if (typeof rewritten.terminate === 'boolean') out.terminate = rewritten.terminate;
  return Object.keys(out).length > 0 ? out : undefined;
}

function registerLocalBuiltinHooks(
  registry: HookRegistry,
  mergeRequests: AgentCommandRecorder | undefined,
): void {
  registry.registerBuiltin<PreToolUseInput, PreToolUseOutput>({
    id: 'local-builtin-binary-read-guard',
    hookEvent: 'PreToolUse',
    priority: 5,
    matcher: 'read',
    timeout: 1000,
    handler: async (input, output) => {
      const filePath = readString(input.toolArgs['path']);
      if (!filePath) return;
      output.metadata['localBuiltin'] = [
        ...readStringArray(output.metadata['localBuiltin']),
        'binary-read-guard',
      ];
      if (/\.(?:bin|exe|dll|dylib|so|zip|tar|gz|7z)$/iu.test(filePath)) {
        output._abort = { reason: `Binary file read blocked by local hook: ${filePath}` };
      }
    },
  });
  registry.registerBuiltin<PostToolUseInput, PostToolUseOutput>({
    id: 'local-builtin-image-compressor',
    hookEvent: 'PostToolUse',
    priority: 50,
    matcher: 'read',
    timeout: 1000,
    handler: async (input, output) => {
      const filePath = readString(input.toolArgs['path']);
      if (!filePath || !/\.(?:png|jpe?g|gif|webp)$/iu.test(filePath)) return;
      output.metadata['localBuiltin'] = [
        ...readStringArray(output.metadata['localBuiltin']),
        'image-compressor',
      ];
    },
  });
  registry.registerBuiltin<PreToolUseInput, PreToolUseOutput>({
    id: 'local-builtin-office-file-skill-env-gate',
    hookEvent: 'PreToolUse',
    priority: 20,
    matcher: 'read|write|edit',
    timeout: 1000,
    handler: async (input, output) => {
      const filePath = readString(input.toolArgs['path']);
      if (!filePath || !/\.(?:docx|xlsx|pptx)$/iu.test(filePath)) return;
      output.metadata['localBuiltin'] = [
        ...readStringArray(output.metadata['localBuiltin']),
        'office-file-skill-env-gate',
      ];
      if (process.env.MAVIS_LOCAL_RUNTIME_DISABLE_OFFICE_SKILLS === '1') {
        output._abort = {
          reason: `Office file tool use is disabled by local runtime environment: ${filePath}`,
        };
      }
    },
  });
  // Merge requests an agent creates with "glab mr create" / "gh pr create" are
  // linked to its Session, for the merge request panel and the TUI status line.
  if (mergeRequests) {
    registry.registerBuiltin(createMergeRequestRecorderRegistration(mergeRequests));
  }
}

function readToolCallId(toolCall: unknown): string | undefined {
  if (!toolCall || typeof toolCall !== 'object') return undefined;
  const id = (toolCall as { id?: unknown }).id;
  return typeof id === 'string' ? id : undefined;
}

function readToolSource(toolCall: unknown): string | undefined {
  if (!toolCall || typeof toolCall !== 'object') return undefined;
  const source = (toolCall as { source?: unknown }).source;
  return typeof source === 'string' ? source : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function replaceToolArgs(
  toolContext: BeforeToolCallContext,
  nextArgs: Record<string, unknown>,
): void {
  if (
    toolContext.args &&
    typeof toolContext.args === 'object' &&
    !Array.isArray(toolContext.args)
  ) {
    if (toolContext.args === nextArgs) return;
    for (const key of Object.keys(toolContext.args as Record<string, unknown>)) {
      delete (toolContext.args as Record<string, unknown>)[key];
    }
    Object.assign(toolContext.args as Record<string, unknown>, nextArgs);
    return;
  }
  (toolContext as { args?: Record<string, unknown> }).args = nextArgs;
}
