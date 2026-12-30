import type { McpContent, McpResult } from '../../sdk/contracts/context.js';
import type { PluginMcpCallSource, PluginMcpCallTarget } from '../../../plugin-system/index.js';
import type { McpDispatchResult, McpServerTarget, McpTargetCatalog } from '../../contracts.js';

/** User-configured MCP servers as the Mini App tool port already serves them. */
export interface ConfiguredMcpToolSource {
  list(): Promise<{
    readonly tools: readonly {
      readonly name: string;
      readonly server: string;
      readonly tool: string;
    }[];
  }>;
  call(input: {
    readonly pluginId: string;
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }): Promise<
    | {
        readonly ok: true;
        readonly isError: boolean;
        readonly content: readonly unknown[];
      }
    | {
        readonly ok: false;
        readonly code: string;
        readonly disposition: 'not_dispatched' | 'unknown_after_dispatch';
      }
  >;
}

const CONFIGURED_GENERATION = 'configured';
const MAX_PLUGIN_TARGETS = 128;

/**
 * `mcp.call` targets over the two owners of MCP connections: the Plugin MCP pool (leased per
 * snapshot generation) and the user-configured MCP runtime. Each owner stamps the dispatch
 * outcome; this adapter only maps it.
 */
export function createMcpTargetCatalog(deps: {
  readonly plugin: PluginMcpCallSource;
  readonly configured: ConfiguredMcpToolSource;
}): McpTargetCatalog {
  const pluginTargets = new Map<string, PluginMcpCallTarget>();
  const ownedByTarget = new WeakMap<McpServerTarget, PluginMcpCallTarget>();
  const leases = new Map<string, number>();
  const inflightLists = new Set<ReadonlySet<string>>();
  const configuredTools = new Map<string, Map<string, string>>();
  const isProtected = (key: string, extra?: ReadonlySet<string>): boolean => {
    if ((leases.get(key) ?? 0) > 0 || extra?.has(key)) return true;
    for (const active of inflightLists) {
      if (active.has(key)) return true;
    }
    return false;
  };
  const prunePluginTargets = (protectedKeys?: ReadonlySet<string>): void => {
    if (pluginTargets.size <= MAX_PLUGIN_TARGETS) return;
    for (const key of pluginTargets.keys()) {
      if (pluginTargets.size <= MAX_PLUGIN_TARGETS) break;
      if (!isProtected(key, protectedKeys)) {
        pluginTargets.delete(key);
      }
    }
  };
  return {
    async list(sessionId) {
      const listed = deps.plugin.list(sessionId).filter((target) => target.runtimeServerName);
      const currentKeys = new Set<string>();
      for (const target of listed) {
        const key = pluginKey(target);
        currentKeys.add(key);
        pluginTargets.delete(key);
        pluginTargets.set(key, target);
      }
      inflightLists.add(currentKeys);
      prunePluginTargets(currentKeys);
      try {
        const configured = await deps.configured.list();
        configuredTools.clear();
        for (const tool of configured.tools) {
          const tools = configuredTools.get(tool.server) ?? new Map<string, string>();
          tools.set(tool.tool, tool.name);
          configuredTools.set(tool.server, tools);
        }
        return [
          ...listed.map((target) => {
            const mapped = toTarget(target);
            ownedByTarget.set(mapped, target);
            return mapped;
          }),
          ...[...configuredTools.keys()].map(
            (server): McpServerTarget => ({
              owner: { kind: 'configured' },
              server,
              assignedName: server,
              generation: CONFIGURED_GENERATION,
            }),
          ),
        ];
      } finally {
        inflightLists.delete(currentKeys);
        prunePluginTargets(currentKeys);
      }
    },
    describeTool(target, tool) {
      if (target.owner.kind === 'configured') {
        const runtimeName = configuredTools.get(target.server)?.get(tool);
        return runtimeName ? { runtimeName } : undefined;
      }
      const runtimeName = pluginTargets.get(targetKey(target))?.tools.get(tool)?.runtimeName;
      return runtimeName ? { runtimeName } : undefined;
    },
    retain(target) {
      if (target.owner.kind !== 'plugin') return;
      deps.plugin.retain(revisionOf(target));
      const key = targetKey(target);
      const owned = ownedByTarget.get(target);
      if (owned) {
        pluginTargets.delete(key);
        pluginTargets.set(key, owned);
      }
      leases.set(key, (leases.get(key) ?? 0) + 1);
    },
    release(target) {
      if (target.owner.kind !== 'plugin') return;
      const key = targetKey(target);
      try {
        deps.plugin.release(revisionOf(target));
      } finally {
        const next = (leases.get(key) ?? 0) - 1;
        if (next > 0) leases.set(key, next);
        else leases.delete(key);
        prunePluginTargets();
      }
    },
    async dispatch(request): Promise<McpDispatchResult> {
      const { target } = request;
      if (target.owner.kind === 'plugin') {
        const owned = pluginTargets.get(targetKey(target));
        if (!owned) return { status: 'not_dispatched', message: 'MCP server is not published' };
        const dispatched = await deps.plugin.call({
          target: owned,
          tool: request.tool,
          args: request.args,
          ...(request.signal ? { signal: request.signal } : {}),
        });
        return dispatched.status === 'returned'
          ? { status: 'returned', result: toMcpResult(dispatched.result) }
          : { status: dispatched.status, message: dispatched.message };
      }
      const runtimeName = configuredTools.get(target.server)?.get(request.tool);
      if (!runtimeName) return { status: 'not_dispatched', message: 'MCP tool is not listed' };
      const outcome = await deps.configured.call({
        pluginId: request.caller,
        name: runtimeName,
        arguments: request.args,
        signal: request.signal ?? new AbortController().signal,
      });
      if (!outcome.ok) return { status: outcome.disposition, message: outcome.code };
      return {
        status: 'returned',
        result: toMcpResult({ content: outcome.content, isError: outcome.isError }),
      };
    },
  };
}

function toTarget(target: PluginMcpCallTarget): McpServerTarget {
  return {
    owner: { kind: 'plugin', activation: target.activation },
    server: target.server,
    assignedName: target.runtimeServerName ?? target.server,
    generation: target.revision,
  };
}

function pluginKey(target: PluginMcpCallTarget): string {
  return JSON.stringify([target.revision, target.source, target.pluginName, target.server]);
}

function targetKey(target: McpServerTarget): string {
  if (target.owner.kind !== 'plugin') return '';
  return JSON.stringify([
    target.generation,
    target.owner.activation.source,
    target.owner.activation.pluginId,
    target.server,
  ]);
}

function revisionOf(target: McpServerTarget): string {
  return target.generation;
}

/**
 * MCP content crosses back to the Worker as JSON; anything else is dropped to its type. Phase 1
 * also drops `structuredContent`: the SDK `McpResult` carries `content` and `isError` only.
 */
function toMcpResult(result: {
  readonly content: readonly unknown[];
  readonly isError?: boolean;
}): McpResult {
  const content = result.content.map((item): McpContent => {
    try {
      const value = JSON.parse(JSON.stringify(item)) as unknown;
      if (value && typeof value === 'object' && typeof (value as McpContent).type === 'string') {
        return value as McpContent;
      }
    } catch {
      // Not serializable; fall through.
    }
    return { type: 'unknown' };
  });
  return { content, ...(result.isError === true ? { isError: true } : {}) };
}
