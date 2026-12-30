import { totalmem } from 'node:os';

import { detectPluginReferencesForMessages } from '@mavis/system-reminder';
import { pluginMcpNameKey } from '@mavis/mcp';

import { deviceMiniAppCapacity, miniAppBusyReason } from '../../../../miniapp/index.js';
import type { InitializedPluginService } from '../../../contracts.js';
import { PluginSystemError } from '../../../errors.js';
import type { PluginSnapshot } from '../snapshot-builder.js';
import type { PluginMcpInventorySeed } from '../../../mcp/runtime.js';
import type { MiniAppDefinition } from './candidate.js';
import type { PluginMiniAppPublicationController } from './controller.js';

type MiniAppTurnInput = Parameters<InitializedPluginService['prepareMiniAppTurn']>[0];
type RequiredMcpServers = readonly {
  readonly pluginName: string;
  readonly serverName: string;
}[];
type MiniAppCapabilityState = Pick<
  PluginMiniAppPublicationController,
  'isAcceptedMiniAppRunning' | 'isAcceptedMcpEndpointCurrent'
>;
type MiniAppTurnStartup = Pick<
  PluginMiniAppPublicationController,
  | 'listAvailableDefinitions'
  | 'listAcceptedMiniApps'
  | 'isAcceptedMiniAppRunning'
  | 'ensureStarted'
  | 'memory'
>;

/** Resolves only explicitly selected, enabled MiniApp managed MCP dependencies. */
export async function prepareMiniAppTurn(
  miniApps: MiniAppTurnStartup & MiniAppCapabilityState,
  input: MiniAppTurnInput,
  readCurrent: () => {
    readonly snapshot: PluginSnapshot;
    readonly inventory: readonly PluginMcpInventorySeed[] | undefined;
  },
): Promise<void | (() => void)> {
  const requiredMcpServers = await prepareReferencedMiniApps(miniApps, input);
  if (requiredMcpServers.length === 0) return;
  input.signal?.throwIfAborted();
  const assertReady = () => {
    const current = readCurrent();
    for (const required of requiredMcpServers) {
      if (!miniApps.isAcceptedMiniAppRunning(required.pluginName)) {
        throw dependencyError('miniapp_unavailable');
      }
      assertManagedEndpointReady({ ...current, miniApps }, required);
    }
  };
  assertReady();
  return assertReady;
}

/**
 * Starts every referenced Mini App the turn depends on. They stay in the memory manager's
 * foreground tier until the turn settles (the Turn system calls `releaseTurn`); a turn the local
 * user started also counts as attention and may put another Mini App to sleep for room.
 */
async function prepareReferencedMiniApps(
  miniApps: MiniAppTurnStartup,
  input: MiniAppTurnInput,
): Promise<RequiredMcpServers> {
  const messages = input.messages.map(({ content }) => ({
    content: miniAppDependencyText(content),
  }));
  if (!messages.some(({ content }) => /(?:^|\s)@/u.test(content.normalize('NFKC')))) return [];
  input.signal?.throwIfAborted();
  const selected = await resolveReferencedMiniApps(miniApps, messages);
  input.signal?.throwIfAborted();
  const memory = miniApps.memory;
  const limit = memory ? memory.view().capacity.limit : deviceMiniAppCapacity(totalmem());
  if (selected.length > limit) throw dependencyError('miniapp_dependency_limit');
  if (selected.length === 0) return [];
  const pluginIds = selected.map(({ candidate }) => candidate.pluginId);
  memory?.holdForTurn({ sessionId: input.sessionId, turnId: input.turnId, pluginIds });
  if (input.initiator === 'user') {
    for (const pluginId of pluginIds) memory?.recordAttention(pluginId);
  }
  try {
    await Promise.all(
      pluginIds.map(async (pluginId) => {
        input.signal?.throwIfAborted();
        await miniApps.ensureStarted({
          pluginId,
          initiator: input.initiator,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      }),
    );
    input.signal?.throwIfAborted();
    return Object.freeze(
      selected.flatMap(({ candidate }) =>
        candidate.mcpEndpoints.map(({ id }) =>
          Object.freeze({ pluginName: candidate.pluginId, serverName: id }),
        ),
      ),
    );
  } catch (error) {
    input.signal?.throwIfAborted();
    throw normalizeStartupFailure(error);
  }
}

/**
 * Drop canonical evidence wrappers, including truncated tails. Match case exactly:
 * the UI only escapes canonical closing sentinels inside quoted text.
 */
function miniAppDependencyText(content: string): string {
  return content.replace(
    /<(user-provided-context|mavis-chat-context|html-selection-context|deployed-website-context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gu,
    ' ',
  );
}

async function resolveReferencedMiniApps(
  miniApps: MiniAppTurnStartup,
  messages: readonly { readonly content: string }[],
): Promise<readonly MiniAppDefinition[]> {
  const accepted = miniApps.listAcceptedMiniApps();
  let available: readonly MiniAppDefinition[];
  try {
    available = await miniApps.listAvailableDefinitions();
  } catch {
    // Catalog availability must not turn an ordinary Plugin reference into a Node dependency.
    available = accepted;
  }
  const definitions = available.map((definition) => {
    if (!miniApps.isAcceptedMiniAppRunning(definition.candidate.pluginId)) return definition;
    return (
      accepted.find(({ candidate }) => candidate.pluginId === definition.candidate.pluginId) ??
      definition
    );
  });
  const referenced = detectPluginReferencesForMessages(
    messages,
    '',
    definitions.map((definition) => ({
      ...definition,
      name: definition.candidate.pluginId,
      appTools: [],
      mcpTools: [],
      skills: [],
    })),
  );
  return referenced.filter(({ candidate }) => candidate.mcpEndpoints.length > 0);
}

function assertManagedEndpointReady(
  input: {
    readonly snapshot: PluginSnapshot;
    readonly miniApps: MiniAppCapabilityState;
    readonly inventory: readonly PluginMcpInventorySeed[] | undefined;
  },
  required: RequiredMcpServers[number],
): void {
  const { snapshot } = input;
  const endpoint = snapshot.mcpServers.find(
    ({ pluginName, server }) =>
      pluginName === required.pluginName && server.name === required.serverName,
  );
  const failed = snapshot.diagnostics.some(
    (diagnostic) =>
      diagnostic.pluginName === required.pluginName &&
      diagnostic.capabilityName === required.serverName &&
      (diagnostic.code === 'MCP_SERVER_LIST_FAILED' || diagnostic.code === 'MCP_SERVER_WARMING'),
  );
  if (!endpoint?.managedIdentity || failed) {
    throw dependencyError('miniapp_mcp_unavailable');
  }
  const tools = snapshot.turnCapabilities.runtimeToolBindings.filter(
    (binding) =>
      binding.kind === 'mcp' &&
      binding.pluginName === required.pluginName &&
      binding.source === required.serverName,
  );
  const serverKey = pluginMcpNameKey(endpoint.source, required.pluginName, required.serverName);
  const inventory = input.inventory?.find(({ serverName }) => serverName === serverKey);
  // Match each remote identity once; public aliases are allocated by the MCP runtime.
  const names = new Set(inventory?.tools.map(({ name }) => name));
  const complete =
    inventory &&
    tools.length === inventory.tools.length &&
    tools.every(({ mcpToolName }) => mcpToolName !== undefined && names.delete(mcpToolName));
  if (!complete) {
    throw dependencyError('miniapp_mcp_unavailable');
  }
  if (!input.miniApps.isAcceptedMcpEndpointCurrent(required.pluginName, endpoint.managedIdentity)) {
    throw dependencyError('miniapp_unavailable');
  }
}

function normalizeStartupFailure(error: unknown): Error {
  if (miniAppBusyReason(error) === 'capacity_busy') {
    return dependencyError('miniapp_capacity_busy', error);
  }
  if (
    error instanceof PluginSystemError &&
    ['MINIAPP_NOT_AVAILABLE', 'MINIAPP_NOT_ACCEPTED', 'PLUGIN_NOT_ENABLED'].includes(error.code)
  ) {
    return dependencyError('miniapp_unavailable', error);
  }
  return dependencyError('miniapp_start_failed', error);
}

function dependencyError(
  marker:
    | 'miniapp_dependency_limit'
    | 'miniapp_capacity_busy'
    | 'miniapp_unavailable'
    | 'miniapp_start_failed'
    | 'miniapp_mcp_unavailable',
  cause?: unknown,
): Error {
  return new Error(marker, cause === undefined ? undefined : { cause });
}
