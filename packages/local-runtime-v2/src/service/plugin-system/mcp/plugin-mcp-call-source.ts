import {
  McpToolCallNotDispatchedError,
  McpToolCallTimeoutError,
  type McpToolCallResult,
} from '@mavis/mcp';

import type { ActivationIdentity, AgentHostTurnCapabilityView } from '../../turn-system/index.js';
import type { PluginPackageSource } from '../plugin/package/types.js';
import { pluginMcpActivationOf, type PluginSnapshot } from '../plugin/runtime/snapshot-builder.js';

type RuntimeToolBinding = AgentHostTurnCapabilityView['runtimeToolBindings'][number];

const LISTED_VIEW_LIMIT = 32;

/** One MCP tool of a target, as an Agent turn sees it. */
interface PluginMcpCallTool {
  readonly runtimeName: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** One published Plugin MCP server of one snapshot generation. */
export interface PluginMcpCallTarget {
  readonly pluginName: string;
  readonly source: PluginPackageSource;
  /** The activation that publishes the server; its tier decides the permission subject. */
  readonly activation: ActivationIdentity;
  /** Declared server name (`*.mcp.json` key). */
  readonly server: string;
  /** Allocated server segment; a session preview keeps the installed Plugin's. */
  readonly runtimeServerName?: string;
  /** Snapshot revision; leasing it keeps that generation's connections open. */
  readonly revision: string;
  /** Raw MCP tool name to the tool it is published as. */
  readonly tools: ReadonlyMap<string, PluginMcpCallTool>;
}

/** Stamped at the pool boundary, never inferred from `isError`. */
export type PluginMcpCallDispatch =
  | { readonly status: 'returned'; readonly result: McpToolCallResult }
  | {
      readonly status: 'not_dispatched';
      readonly reason: 'not_published' | 'cancelled';
      readonly message: string;
    }
  | {
      readonly status: 'unknown_after_dispatch';
      /** `timeout`: the server outlived its own timeout after dispatch; it may have run. */
      readonly reason: 'timeout' | 'unknown';
      readonly message: string;
    };

/** The synthetic turn identity a call runs its runtime tool under. */
interface PluginMcpCallInvocation {
  readonly sessionId: string;
  readonly turnId: string;
}

/**
 * Turn-free calls into the Plugin MCP pool, decided and dispatched in one leased generation.
 * Plugin extensions (`mcp.call`, with a session overlay) and Mini App `context.tool` share it.
 */
export interface PluginMcpCallSource {
  /** With a session: the targets that session sees, its preview overlay applied. */
  list(sessionId?: string): readonly PluginMcpCallTarget[];
  /** Throws when the generation is gone. */
  retain(revision: string): void;
  release(revision: string): void;
  /** Runs in the generation `retain` leased; outside a lease the tool is not published. */
  call(input: {
    readonly target: PluginMcpCallTarget;
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
    /** Defaults to the target owner's extension identity. */
    readonly invocation?: PluginMcpCallInvocation;
  }): Promise<PluginMcpCallDispatch>;
}

export interface PluginMcpCallSnapshotHost {
  readonly currentSnapshot: PluginSnapshot;
  sessionSnapshot?(sessionId: string): PluginSnapshot;
  retainTurnCapabilities(capabilities: AgentHostTurnCapabilityView): void;
  releaseTurnCapabilities(capabilities: AgentHostTurnCapabilityView): void;
}

/**
 * The listed snapshot is remembered while any call leases it, so a call runs the runtime tool of
 * the generation it was resolved and authorized in even after a newer snapshot publishes.
 */
export function createPluginMcpCallSource(host: PluginMcpCallSnapshotHost): PluginMcpCallSource {
  const leased = new Map<string, { readonly view: AgentHostTurnCapabilityView; count: number }>();
  // Session views are composed on demand; the latest listed ones stay resolvable for `retain`.
  const listed = new Map<string, AgentHostTurnCapabilityView>();
  const viewOf = (revision: string): AgentHostTurnCapabilityView | undefined => {
    const current = host.currentSnapshot.turnCapabilities;
    if (current.revision === revision) return current;
    return leased.get(revision)?.view ?? listed.get(revision);
  };
  return {
    list(sessionId) {
      const snapshot =
        sessionId && host.sessionSnapshot ? host.sessionSnapshot(sessionId) : host.currentSnapshot;
      if (snapshot !== host.currentSnapshot) {
        listed.delete(snapshot.revision);
        listed.set(snapshot.revision, snapshot.turnCapabilities);
        while (listed.size > LISTED_VIEW_LIMIT) listed.delete(listed.keys().next().value ?? '');
      }
      const bindings = snapshot.turnCapabilities.runtimeToolBindings;
      return snapshot.mcpServers.map((entry) => {
        const tools = new Map<string, PluginMcpCallTool>();
        for (const binding of bindings) {
          if (ownsBinding(binding, entry.pluginName, entry.server.name)) {
            tools.set(binding.mcpToolName ?? '', listedTool(binding));
          }
        }
        return {
          pluginName: entry.pluginName,
          source: entry.source,
          activation: pluginMcpActivationOf(entry),
          server: entry.server.name,
          ...(entry.runtimeServerName ? { runtimeServerName: entry.runtimeServerName } : {}),
          revision: snapshot.revision,
          tools,
        };
      });
    },
    retain(revision) {
      const view = viewOf(revision);
      if (!view) throw new Error(`Plugin MCP generation ${revision} is unavailable`);
      host.retainTurnCapabilities(view);
      const held = leased.get(revision);
      if (held) held.count += 1;
      else leased.set(revision, { view, count: 1 });
    },
    release(revision) {
      const held = leased.get(revision);
      if (!held) return;
      host.releaseTurnCapabilities(held.view);
      held.count -= 1;
      if (held.count <= 0) leased.delete(revision);
    },
    async call({ target, tool, args, signal, invocation }) {
      const view = leased.get(target.revision)?.view;
      const binding = view?.runtimeToolBindings.find(
        (candidate) =>
          ownsBinding(candidate, target.pluginName, target.server) &&
          candidate.mcpToolName === tool,
      );
      if (!binding) {
        return {
          status: 'not_dispatched',
          reason: 'not_published',
          message: `MCP tool "${tool}" is not published`,
        };
      }
      if (signal?.aborted) {
        return {
          status: 'not_dispatched',
          reason: 'cancelled',
          message: 'aborted before dispatch',
        };
      }
      try {
        const result = await binding.tool.impl.execute(
          invocation ?? {
            sessionId: `plugin-extension:${target.pluginName}`,
            turnId: 'plugin-extension-call',
          },
          { ...args } as never,
          signal,
        );
        const mcp = (result.details as { readonly mcp?: McpToolCallResult } | undefined)?.mcp;
        if (!mcp || !Array.isArray(mcp.content)) {
          return {
            status: 'unknown_after_dispatch',
            reason: 'unknown',
            message: 'MCP result is unreadable',
          };
        }
        return { status: 'returned', result: mcp };
      } catch (error) {
        // The pool's only error that proves nothing reached the server.
        if (error instanceof McpToolCallNotDispatchedError) {
          return {
            status: 'not_dispatched',
            reason: 'cancelled',
            message: 'the MCP call was not sent',
          };
        }
        return error instanceof McpToolCallTimeoutError
          ? {
              status: 'unknown_after_dispatch',
              reason: 'timeout',
              message: 'the MCP call timed out after dispatch',
            }
          : {
              status: 'unknown_after_dispatch',
              reason: 'unknown',
              message: 'the MCP call failed after dispatch',
            };
      }
    },
  };
}

function ownsBinding(binding: RuntimeToolBinding, pluginName: string, server: string): boolean {
  return (
    binding.kind === 'mcp' &&
    binding.pluginName === pluginName &&
    binding.source === server &&
    typeof binding.mcpToolName === 'string'
  );
}

function listedTool(binding: RuntimeToolBinding): PluginMcpCallTool {
  const { def } = binding.tool;
  return {
    runtimeName: def.name,
    ...(def.description ? { description: def.description } : {}),
    inputSchema: { ...(def.schema as Record<string, unknown>) },
  };
}
