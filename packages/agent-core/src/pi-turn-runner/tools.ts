import type {
  AfterToolCallContext,
  AfterToolCallResult,
  Agent,
  AgentTool,
  AgentToolResult,
  BeforeToolCallContext,
} from '@earendil-works/pi-agent-core';
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-coding-agent/tools';
import { createBashEnvSpawnHook, resolveBashEnvPolicy } from '../bash-subprocess-env.js';
import type { TSchema } from '@sinclair/typebox';
import {
  isTurnStoppingToolResultDetails,
  isTurnTerminatingToolResultDetails,
  isWaitingForUserToolResultDetails,
} from '../tools/turn-termination.js';
import {
  markToolErrorKind,
  readToolErrorKind,
  readToolRejectionReason,
  toolResultIsError,
  type ToolRejectionReason,
} from '../tools/result-error.js';
import { steerInterruptibleSignal } from '../tools/steer-interruption.js';
import type { RuntimeTool, ToolExecutionContext, ToolResult } from '../tools/index.js';
import type { RuntimeToolSource } from '../tools/types.js';
import type { turnState } from './turn.js';

type SourcedAgentTool = AgentTool & {
  source?: RuntimeToolSource;
  /** RuntimeTool.answersWithoutRunning: readable by Host hooks, inert to Pi. */
  answersWithoutRunning?: true;
};
type ToolCallContextWithSource<TContext extends { toolCall: { name: string } }> = TContext & {
  toolCall: TContext['toolCall'] & { source?: RuntimeToolSource };
};

export function newTools<TCtx extends ToolExecutionContext>(
  cwd: string,
  bound: readonly RuntimeTool<TSchema, TCtx>[],
  ctx: TCtx,
  options: {
    disableBuiltinFallback?: boolean;
    readAssistantMessageId?: () => string | undefined;
    onToolRejected?: (toolCallId: string, reason: ToolRejectionReason) => void;
  } = {},
): AgentTool[] {
  const seen = new Set<string>();
  const out: AgentTool[] = [];
  for (const b of bound) {
    if (seen.has(b.def.name)) {
      throw new Error(`PiTurnRunner: duplicate tool name '${b.def.name}'`);
    }
    seen.add(b.def.name);
    out.push(
      newRuntimeTool(b, ctx, options.readAssistantMessageId, undefined, options.onToolRejected),
    );
  }
  if (!options.disableBuiltinFallback) {
    if (!seen.has('read')) out.push(withFallbackExecutionMode(createReadTool(cwd), 'parallel'));
    if (!seen.has('write')) out.push(withFallbackExecutionMode(createWriteTool(cwd), 'sequential'));
    if (!seen.has('edit')) out.push(withFallbackExecutionMode(createEditTool(cwd), 'sequential'));
    if (!seen.has('bash')) {
      // Builtin fallback path must apply the same env sanitizer as
      // LocalBashTool and the background executor — no side door
      // (bash-tool-optimization.md §2.2).
      //
      // This is the ONE spawn site that keeps `resolveBashEnvPolicy()` as a
      // default instead of a caller-supplied policy: it is unreachable in
      // production (the local registry always binds LocalBashTool, and both
      // local-runtime-v2 and cloud-task set disableBuiltinFallback), and
      // agent-core cannot depend on the host's shim-aware policy without
      // breaking the src boundary (no node:fs here). If this fallback ever
      // becomes reachable with a dataDir, thread a policy in explicitly.
      out.push(
        withFallbackExecutionMode(
          createBashTool(cwd, { spawnHook: createBashEnvSpawnHook(resolveBashEnvPolicy()) }),
          'sequential',
        ),
      );
    }
  }
  return out;
}

export function setToolHooks(agent: Agent, turn: turnState): void {
  const sourceByToolName = new Map(
    turn.tools
      .map((tool) => [tool.name, readRuntimeToolSource(tool)] as const)
      .filter((entry): entry is readonly [string, RuntimeToolSource] => entry[1] !== undefined),
  );
  for (const tool of [
    ...(turn.input.toolConfig.ptcTools ?? []),
    ...(turn.input.toolConfig.deferredTools ?? []),
  ]) {
    if (tool.source === undefined) continue;
    const existing = sourceByToolName.get(tool.def.name);
    if (existing !== undefined && existing !== tool.source) {
      throw new Error(`PiTurnRunner: conflicting source for hidden tool '${tool.def.name}'`);
    }
    if (existing !== undefined) continue;
    sourceByToolName.set(tool.def.name, tool.source);
  }

  turn.metrics?.enableBeforeToolHookTracking();
  agent.beforeToolCall = async (toolContext, signal) => {
    turn.metrics?.observeToolReachedBeforeHook(toolContext.toolCall.id);
    if (turn.hooks.beforeTool.length === 0) return undefined;
    const sourcedContext = attachRuntimeToolSource(toolContext, sourceByToolName);
    for (const hook of turn.hooks.beforeTool) {
      const result = await hook(sourcedContext, signal ?? turn.input.signal);
      if (result?.block) {
        if (result.terminateAgent === true) {
          turn.metrics?.observeToolBatchTerminatedByHook();
        }
        const rejection = readToolRejectionReason(result);
        if (rejection) {
          turn.metrics?.markToolCallRejected(toolContext.toolCall.id, rejection);
        }
        if (turn.hooks.onStepEnd.length > 0 && result.blockedBy) {
          turn.blockedToolCalls.push({
            toolCallId: toolContext.toolCall.id,
            blockedBy: result.blockedBy,
          });
        }
        return result;
      }
    }
    return undefined;
  };

  if (turn.hooks.onToolExecutionStart.length > 0) {
    agent.onToolExecutionStart = (toolContext) => {
      const sourcedContext = attachRuntimeToolSource(toolContext, sourceByToolName);
      for (const hook of turn.hooks.onToolExecutionStart) hook(sourcedContext);
    };
  }

  agent.afterToolCall = async (toolContext, signal) => {
    let merged = toolResultErrorPatch(toolContext);
    const mustTerminatePtcOuter = isPtcOuterTermination(turn, toolContext);
    let currentContext = attachRuntimeToolSource(
      merged ? applyToolResult(toolContext, merged) : toolContext,
      sourceByToolName,
    );
    for (const hook of turn.hooks.afterTool) {
      const patch = await hook(currentContext, signal ?? turn.input.signal);
      if (!patch) continue;
      if (patch.terminateAgent === true) {
        turn.metrics?.observeToolBatchTerminatedByHook();
      }
      const rejection = readToolRejectionReason(patch);
      if (rejection) {
        turn.metrics?.markToolCallRejected(toolContext.toolCall.id, rejection);
      }
      merged = mergeToolResult(merged, patch);
      currentContext = applyToolResult(currentContext, patch);
    }
    if (mustTerminatePtcOuter) {
      merged = mergeToolResult(merged, { terminateAgent: true });
    }
    return merged;
  };
}

function withFallbackExecutionMode(
  tool: AgentTool,
  executionMode: NonNullable<AgentTool['executionMode']>,
): AgentTool {
  return { ...tool, executionMode: tool.executionMode ?? executionMode };
}

/**
 * Sees a tool's own return value or thrown error before Pi hooks run. Only the
 * PTC executor installs one: it needs the `programmatic` payload, which this
 * adapter deliberately never copies into Pi's content/details (so it can never
 * reach model history or persisted details), and the original content to tell
 * the tool's result apart from a hook rewrite.
 */
export interface RuntimeToolResultObserver {
  onResult(result: ToolResult): void;
  onError(error: unknown): void;
}

/** Build one Pi tool wrapper around a runtime tool and its per-call context. */
export function newRuntimeTool<TCtx extends ToolExecutionContext>(
  b: RuntimeTool<TSchema, TCtx>,
  ctx: TCtx,
  readAssistantMessageId?: () => string | undefined,
  observer?: RuntimeToolResultObserver,
  onToolRejected?: (toolCallId: string, reason: ToolRejectionReason) => void,
): AgentTool {
  const tool: SourcedAgentTool = {
    name: b.def.name,
    label: b.def.label ?? b.def.name,
    description: b.def.description,
    parameters: b.def.schema as AgentTool['parameters'],
    ...(b.def.prepareArguments
      ? { prepareArguments: b.def.prepareArguments as AgentTool['prepareArguments'] }
      : {}),
    executionMode: b.def.executionMode ?? 'sequential',
    ...(b.source !== undefined ? { source: b.source } : {}),
    ...(b.answersWithoutRunning === true ? { answersWithoutRunning: true as const } : {}),
    async execute(
      toolCallId,
      params,
      signal,
      onUpdate,
    ): Promise<AgentToolResult<Record<string, unknown>>> {
      const input = (
        typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
      ) as never;
      const assistantMessageId = readAssistantMessageId?.();
      const callCtx = {
        ...ctx,
        toolCallId,
        ...(assistantMessageId ? { assistantMessageId } : {}),
      } as TCtx;
      const steering = b.def.interruptOnSteer ? callCtx.userSteering : undefined;
      const settled = steering ? new AbortController() : undefined;
      const toolSignal =
        steering && settled ? steerInterruptibleSignal(signal, steering, settled.signal) : signal;
      let result: ToolResult;
      try {
        result = await b.impl.execute(callCtx, input, toolSignal, onUpdate);
      } catch (error) {
        const rejection = readToolRejectionReason(error);
        if (rejection) onToolRejected?.(toolCallId, rejection);
        // Pi keeps only the message of a thrown error; PTC may still need the
        // raw protocol error attached to it. The error propagates unchanged.
        observer?.onError(error);
        throw error;
      } finally {
        settled?.abort();
      }
      const rejection = readToolRejectionReason(result);
      if (rejection) onToolRejected?.(toolCallId, rejection);
      observer?.onResult(result);
      const explicitErrorKind = readToolErrorKind(result);
      // `programmatic` is intentionally dropped here: model calls never carry it.
      const adapted: AgentToolResult<Record<string, unknown>> = {
        content: result.content as AgentToolResult<Record<string, unknown>>['content'],
        details: toolResultDetails(result.details, result.isError),
        ...(result.terminate !== undefined ? { terminate: result.terminate } : {}),
      };
      return explicitErrorKind ? markToolErrorKind(adapted, explicitErrorKind) : adapted;
    },
  };
  return tool;
}

/**
 * Whether Pi will treat this tool result as failed. Mirrors
 * `toolResultErrorPatch` on the details this adapter produces, so the PTC
 * executor can tell the tool's own error state from one a hook changed.
 */
export function runtimeToolResultIsError(result: ToolResult): boolean {
  return toolResultIsError(result);
}

function readRuntimeToolSource(tool: AgentTool): RuntimeToolSource | undefined {
  const source = (tool as { source?: unknown }).source;
  return source === 'builtin' || source === 'builtin-matrix' || source === 'configured'
    ? source
    : undefined;
}

function attachRuntimeToolSource<TContext extends BeforeToolCallContext | AfterToolCallContext>(
  toolContext: TContext,
  sourceByToolName: ReadonlyMap<string, RuntimeToolSource>,
): TContext {
  const source = sourceByToolName.get(toolContext.toolCall.name);
  if (!source) return toolContext;
  const sourced: ToolCallContextWithSource<TContext> = {
    ...toolContext,
    toolCall: {
      ...toolContext.toolCall,
      source,
    },
  };
  return sourced;
}

function mergeToolResult(
  base: AfterToolCallResult | undefined,
  patch: AfterToolCallResult,
): AfterToolCallResult {
  return {
    ...(base ?? {}),
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.details !== undefined ? { details: patch.details } : {}),
    ...(patch.isError !== undefined ? { isError: patch.isError } : {}),
    ...(patch.isError !== undefined
      ? {
          isErrorOrigin: patch.isError ? (patch.isErrorOrigin ?? 'hook') : undefined,
        }
      : {}),
    ...(patch.terminate !== undefined ? { terminate: patch.terminate } : {}),
    ...(patch.terminateAgent !== undefined ? { terminateAgent: patch.terminateAgent } : {}),
  };
}

function applyToolResult(
  context: AfterToolCallContext,
  patch: AfterToolCallResult,
): AfterToolCallContext {
  const nextResult: AgentToolResult<unknown> = {
    ...context.result,
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.details !== undefined ? { details: patch.details } : {}),
    ...(patch.terminate !== undefined ? { terminate: patch.terminate } : {}),
  };
  return {
    ...context,
    result: nextResult,
    isError: patch.isError ?? context.isError,
  };
}

function toolResultErrorPatch(context: AfterToolCallContext): AfterToolCallResult | undefined {
  if (context.isError || !isRecord(context.result?.details)) {
    return undefined;
  }
  // Pi reported no error: the details decide, by the rule every host shares.
  return toolResultIsError({ details: context.result.details })
    ? { isError: true, isErrorOrigin: 'tool' }
    : undefined;
}

function isPtcOuterTermination(turn: turnState, context: AfterToolCallContext): boolean {
  const details = context.result.details;
  const stopsForUser =
    isTurnStoppingToolResultDetails(details) && isWaitingForUserToolResultDetails(details);
  if (
    context.toolCall.name !== 'run_code' ||
    turn.input.toolConfig.ptcTools === undefined ||
    (!isTurnTerminatingToolResultDetails(details) && !stopsForUser)
  ) {
    return false;
  }
  return (
    turn.input.toolConfig.tools?.some(
      (tool) => tool.def.name === 'run_code' && tool.source === 'builtin',
    ) === true
  );
}

function toolResultDetails(
  details: Record<string, unknown> | undefined,
  isError: boolean | undefined,
): Record<string, unknown> {
  if (isError === undefined) {
    return details ?? {};
  }
  return {
    ...(details ?? {}),
    is_error: isError,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
