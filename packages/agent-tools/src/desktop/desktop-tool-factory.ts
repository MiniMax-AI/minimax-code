import { defineRuntimeTool, type ToolResult } from '@mavis/agent-core/tools';

import {
  desktopToolErrorCode,
  desktopToolErrorMessage,
  desktopToolFailure,
  desktopToolOk,
} from './desktop-tool-result.js';
import type {
  LocalRuntimeTool,
  LocalRuntimeToolContext,
  LocalUiRequestAdapter,
  LocalUiRequestInput,
} from './types.js';

/**
 * Shared construction for the namespaced desktop tools added after the first
 * `sidebar.*` slice. Tools use on-demand loading. A desktop namespace or an
 * admitted plugin Host Binding supplies discovery and Skill attribution.
 *
 * Results always come from `desktopToolOk` / `desktopToolFailure` so a PTC
 * program reads `r.data` and sees `r.status === 'complete'`.
 */

export type NamespacedToolData = Readonly<Record<string, unknown>>;

export interface NamespacedToolDef {
  readonly name: string;
  /**
   * Builtin namespace this tool belongs to. Omitted by a tool that is not
   * Skill-gated: without a namespace it stays out of `BUILTIN_TOOL_NAMESPACES`,
   * so no Skill receipt, host gate or coordinator allowlist applies to it.
   */
  readonly namespace?: string;
  /**
   * Disclosure mode; defaults to `on_demand`, which every namespaced tool uses.
   * A tool that belongs in the per-turn tool list passes `default`.
   */
  readonly loading?: 'default' | 'on_demand';
  readonly description: string;
  readonly schema: Parameters<typeof defineRuntimeTool>[0]['schema'];
}

/** A tool whose capability the Runtime owns; a throw becomes a coded failure. */
export function namespacedTool<S>(
  def: NamespacedToolDef,
  run: (
    input: S,
    ctx: LocalRuntimeToolContext,
    signal?: AbortSignal,
  ) => Promise<NamespacedToolData>,
): LocalRuntimeTool {
  return defineRuntimeTool({
    name: def.name,
    ...(def.namespace !== undefined ? { namespace: def.namespace } : {}),
    loading: def.loading ?? 'on_demand',
    description: def.description,
    schema: def.schema,
    execute: async (ctx: LocalRuntimeToolContext, input: S, signal): Promise<ToolResult> => {
      try {
        const data = await run(input, ctx, signal);
        return desktopToolOk(def.name, data, {
          ...(data.has_more === true ? { hasMore: true } : {}),
        });
      } catch (error) {
        return desktopToolFailure(
          def.name,
          desktopToolErrorCode(error),
          desktopToolErrorMessage(error),
        );
      }
    },
  }) as LocalRuntimeTool;
}

/**
 * A tool whose capability only the desktop UI has. The Runtime raises one
 * `ui.request`, the UI performs it and replies; a window that never answers
 * becomes `UI_UNAVAILABLE` and a UI-reported failure keeps its own code.
 */
export function uiRequestTool<S>(
  def: NamespacedToolDef,
  adapter: LocalUiRequestAdapter,
  toRequest: (input: S, ctx: LocalRuntimeToolContext) => LocalUiRequestInput,
): LocalRuntimeTool {
  return namespacedTool<S>(def, async (input, ctx, signal) => {
    const result = await adapter.request(toRequest(input, ctx), signal);
    if (!result.ok) {
      const failure = new Error(result.message) as Error & { code: string };
      failure.code = result.code;
      throw failure;
    }
    return result.data;
  });
}

/** The conversation whose Turn called the tool; every UI request carries it. */
export function callerSessionId(ctx: LocalRuntimeToolContext): string {
  const sessionId = ctx.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    const failure = new Error('This tool needs a conversation to act on.') as Error & {
      code: string;
    };
    failure.code = 'INVALID_ARGUMENT';
    throw failure;
  }
  return sessionId;
}

/** A stable `INVALID_ARGUMENT` failure, so bad model input is not `INTERNAL`. */
export function invalidArgument(message: string): Error & { code: string } {
  const failure = new Error(message) as Error & { code: string };
  failure.code = 'INVALID_ARGUMENT';
  return failure;
}
