import { formatPluginId, LOCAL_PLUGIN_MARKETPLACE } from '@mavis/shared';
import { isBrowserUseHostCapability } from '@mavis/shared/agent-coordination';
import {
  buildPluginId,
  CANVAS_PLUGIN_NAME,
  isCanvasHostCapability,
  isCanvasDocumentCapability,
  parsePluginMentions,
} from '@mavis/shared/plugin-mention';
import { incrementMetric } from '@mavis/shared/local-runtime-logging/metric-registry';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import {
  attachPluginCapabilityAttribution,
  normalizedPluginSkillAttributionKey,
  selectPreferredAppPluginOwners,
  type PluginCapabilityAttributionIndex,
} from '@mavis/agent-core/event-bridge';
import {
  authorizeMcpInvokeReference,
  buildToolLoadingCatalog,
  createMcpInvokeTool,
  getMcpInvokeRegistries,
  revokeMcpInvokeReferenceAuthorization,
  resolveMcpInvokeTarget,
  type McpDisclosureOptions,
  type McpDisclosurePlan,
  type ToolLoadingCatalogOptions,
  type McpModelIdentity,
  type McpToolEntry,
  type NamespaceSearchObservation,
  type McpInvokeReferenceTarget,
  type McpInvokeTargetResolution,
} from '@mavis/agent-tools/mcp-disclosure';
import {
  mavisHookMatcherAliases,
  namespaceMetricLabel,
  PTC_TOP_LEVEL_NAMESPACED_TOOL_NAMES,
} from '@mavis/agent-tools/namespaced-tools';
import {
  buildPluginReferenceReminder,
  detectPluginReferencesForMessages,
  type EffectivePluginCapabilityInventory,
} from '@mavis/system-reminder';
import {
  InstalledPluginSource,
  PluginCapabilityType,
  type IPluginCapabilityProvenance,
} from '@mavis/protocol';

import { PLUGIN_AGENTS_BASELINE_HEADING } from './host-capability/plugin-agent-turn-roster.js';
import type { AgentHostUserInput } from '../preparation/contracts.js';
import type { AgentHostMcpRuleSubject } from '../runner/contracts.js';
import {
  pluginMcpRuleSubject,
  type AgentHostPluginHostCapability,
  type AgentHostTurnCapabilityView,
  type AgentHostTurnRuntimeToolBinding,
  type AgentHostTurnPluginAgent,
} from './turn-capability-lifecycle.js';
import type {
  HostCapabilityReferenceTarget,
  HostCapabilityResolver,
  HostCapabilitySurface,
} from './host-capability/contracts.js';
import { getHostCapabilityTarget } from './host-capability/registry.js';
import { withHostSkillContracts } from './host-capability/skill-disclosure.js';

export type DelegatedToolTargetResolution = McpInvokeTargetResolution;

/**
 * Concrete mcp gateway adapter kept at the AgentHost assembly boundary.
 *
 * The gateway resolves a target and nothing else: a namespaced tool that stands
 * for a Desktop mavis command runs as itself, so the permission gate, the
 * Plugin hooks, history and the display all see that tool with its own
 * arguments on this route exactly as on every other one.
 */
/**
 * The legacy matcher values a Plugin Hook event offers for this tool, spreadable
 * into the event. A hook written against `mavis` keeps matching the tools that
 * command became, while the payload carries the tool's own name and input.
 * Every event kind uses it: PreToolUse, PostToolUse and PermissionRequest.
 */
export function matcherAliasesFor(toolName: string): {
  readonly matcherAliases?: readonly string[];
} {
  const aliases = mavisHookMatcherAliases(toolName);
  return aliases ? { matcherAliases: aliases } : {};
}

export function resolveDelegatedToolTarget(
  tool: RuntimeTool,
  input: unknown,
): DelegatedToolTargetResolution | undefined {
  return resolveMcpInvokeTarget(tool, input);
}

/** One-shot Host admission for a delegated Host Binding call. */
export function authorizeDelegatedToolReference(
  tool: RuntimeTool,
  input: unknown,
): DelegatedToolTargetResolution {
  return authorizeMcpInvokeReference(tool, input);
}

/** Removes a Host admission that cannot cross the final delivery seam. */
export function revokeDelegatedToolReferenceAuthorization(tool: RuntimeTool, input: unknown): void {
  revokeMcpInvokeReferenceAuthorization(tool, input);
}

/** Resolve Hook ownership from the selected implementation, including hidden named targets. */
export function exactPluginMcpToolOwners(
  bindings: readonly AgentHostTurnRuntimeToolBinding[],
  tools: readonly RuntimeTool[],
): ReadonlyMap<string, string> {
  const selected = new Map(tools.map((tool) => [tool.def.name, tool]));
  const gateway = selected.get('mcp_invoke');
  const deferred = gateway ? getMcpInvokeRegistries(gateway)?.registry : undefined;
  const owners = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const binding of bindings) {
    if (binding.kind !== 'mcp' || !binding.pluginName?.trim()) continue;
    const toolName = binding.tool.def.name;
    const target = selected.get(toolName) ?? deferred?.get(toolName);
    if (target?.impl !== binding.tool.impl) continue;
    const existing = owners.get(toolName);
    if (existing && existing !== binding.pluginName) {
      owners.delete(toolName);
      ambiguous.add(toolName);
      continue;
    }
    if (!ambiguous.has(toolName)) owners.set(toolName, binding.pluginName);
  }
  return owners;
}

/**
 * Rule subject of every exactly-owned Plugin MCP tool, from the activation that publishes it
 * (two.md §1.5). A session preview publishes under the names of the Plugin it replaces, so rules
 * match by runtime name and by identity alike; its tier decides whether it inherits allow.
 */
function pluginMcpRuleSubjects(
  bindings: readonly AgentHostTurnRuntimeToolBinding[],
  tools: readonly RuntimeTool[],
): ReadonlyMap<string, AgentHostMcpRuleSubject> {
  const owners = exactPluginMcpToolOwners(bindings, tools);
  const subjects = new Map<string, AgentHostMcpRuleSubject>();
  for (const binding of bindings) {
    const toolName = binding.tool.def.name;
    const { activation, mcpToolName } = binding;
    if (binding.kind !== 'mcp' || !activation || !mcpToolName) continue;
    if (owners.get(toolName) !== binding.pluginName) continue;
    subjects.set(toolName, pluginMcpRuleSubject(activation, binding.source, mcpToolName));
  }
  return subjects;
}

/** The execution-input field for `pluginMcpRuleSubjects`; absent when no tool has an identity. */
export function pluginMcpRuleSubjectsInput(
  bindings: readonly AgentHostTurnRuntimeToolBinding[],
  tools: readonly RuntimeTool[],
): { readonly pluginMcpRuleSubjects?: ReadonlyMap<string, AgentHostMcpRuleSubject> } {
  const subjects = pluginMcpRuleSubjects(bindings, tools);
  return subjects.size > 0 ? { pluginMcpRuleSubjects: subjects } : {};
}

export interface MergeAgentHostTurnCapabilitiesInput {
  readonly tools: readonly RuntimeTool[];
  readonly mcpEntries?: readonly McpToolEntry[];
  readonly capabilities?: AgentHostTurnCapabilityView;
  readonly model: McpModelIdentity;
  readonly options: McpDisclosureOptions;
  readonly effectivePluginSkills: readonly {
    readonly pluginName: string;
    readonly name: string;
  }[];
  readonly hostCapabilityRegistry?: HostCapabilityResolver;
  readonly surface?: HostCapabilitySurface;
  readonly userText?: string;
  /** See `LocalTurnToolCatalogBuildInput.hostCapabilityNeedsTools`; absent keeps the Skill-alone rule. */
  readonly hostCapabilityNeedsTools?: boolean;
  /**
   * With `hostCapabilityNeedsTools`: this Turn's own user message froze a Computer Use grant that
   * a task this Session dispatches may use (preflight `computerUseGrantSource`). The @Plugin
   * reminder then says to hand it on instead of calling it unavailable.
   */
  readonly computerUseGrantable?: boolean;
  /**
   * A trusted coordinator profile that blocks operator tools (Bunny): its own Turns never own
   * Browser tools, so a Browser Use Plugin reference is answered with the delegation line instead
   * of a capability list or the generic unavailable text. Its tasks have the Browser by default.
   */
  readonly operatorToolsBlocked?: boolean;
  /** PTC Turn: only the tool_search and @Plugin reminder wording change; disclosure is the same. */
  readonly ptc?: boolean;
  /** PTC Turn: `r.data` declarations for trusted native on-demand tools in `tool_search`. */
  readonly ptcDataTypes?: Readonly<Record<string, string>>;
  /** `false`: no `<plugin-agents>` roster this Turn (a development prompt override). */
  readonly pluginAgentRoster?: boolean;
  /** Host metrics sink; counts namespace searches issued through tool_search. */
  readonly metricsClient?: {
    counter(name: string, value: number, labels?: Record<string, string>): void;
  };
  /** Builtin Skill names disabled for this Turn, omitted from namespace catalogs and search. */
  readonly disabledSkillNames?: readonly string[];
  /** The Session's Tool Search prefix window (`ToolLoadingCatalogOptions.window`). */
  readonly window?: ToolLoadingCatalogOptions['window'];
  /** Observes each `tool_search` result. */
  readonly onToolSearch?: ToolLoadingCatalogOptions['onToolSearch'];
}

export interface MergedAgentHostTurnCapabilities {
  readonly tools: readonly RuntimeTool[];
  readonly plan: McpDisclosurePlan;
  readonly reminder?: string;
  /**
   * This Turn's `<plugin-agents>` roster, the same string `reminder` carries
   * when there is one: a Turn without `userText` returns before `reminder` is
   * built, so `reminder` is `undefined` there while this field still names the
   * subagents this Turn can call. The executor reads it to move the roster out
   * of the per-Turn prefix and into the window's static first message; a Turn
   * without Plugin subagents carries none.
   */
  readonly pluginAgentRoster?: string;
  /**
   * Attribution wrapper of each tool it decorated, keyed by the undecorated
   * object. Catalog trust is by object identity, so a caller holding the
   * undecorated native tools follows this to the objects `tools` lists.
   */
  readonly attributed?: ReadonlyMap<RuntimeTool, RuntimeTool>;
}

/**
 * An official or builtin Plugin that declares the host capability. The Skill catalog
 * (local-runtime-v2 config builder), reference detection and the capability inventory all
 * read this one rule.
 */
export function isTrustedHostCapabilityPlugin(
  plugin: Pick<AgentHostTurnCapabilityView['plugins'][number], 'source' | 'hostCapabilities'>,
  capability: AgentHostPluginHostCapability,
): boolean {
  return (
    (plugin.source === 'official' || plugin.source === 'builtin') &&
    plugin.hostCapabilities?.includes(capability) === true
  );
}

/** Resolves explicit references to trusted official or builtin host capabilities. */
export function detectReferencedOfficialHostCapabilityPlugins(input: {
  readonly capabilities?: AgentHostTurnCapabilityView;
  readonly capability: AgentHostPluginHostCapability;
  readonly userInput: AgentHostUserInput;
}): readonly string[] {
  const candidates =
    input.capabilities?.plugins
      .filter((plugin) => isTrustedHostCapabilityPlugin(plugin, input.capability))
      .map((plugin) => ({
        name: plugin.name,
        pluginId: turnPluginId(plugin),
        appTools: [],
        mcpTools: [],
        skills: [],
      })) ?? [];
  if (candidates.length === 0) return [];

  const messages = [input.userInput, ...(input.userInput.queuedMessages ?? [])].map((message) => ({
    content: message.text,
  }));
  return detectPluginReferencesForMessages(messages, input.userInput.text, candidates).map(
    (plugin) => plugin.name,
  );
}

/** The trusted official Plugin the Host names for a host capability; no id admits none. */
export function findTrustedHostCapabilityPlugin(input: {
  readonly capabilities?: AgentHostTurnCapabilityView;
  readonly capability: AgentHostPluginHostCapability;
  readonly pluginId: string | undefined;
}): AgentHostTurnCapabilityView['plugins'][number] | undefined {
  if (input.pluginId === undefined) return undefined;
  return input.capabilities?.plugins.find(
    (plugin) =>
      plugin.source === 'official' &&
      turnPluginId(plugin) === input.pluginId &&
      plugin.hostCapabilities?.includes(input.capability) === true,
  );
}

/** Restrict execution on unsupported surfaces while preserving installed Skill discovery. */
export type CanvasTurnAccess = 'none' | 'read' | 'background-read' | 'document' | 'interactive';
export function filterCanvasHostBindings(
  capabilities: AgentHostTurnCapabilityView | undefined,
  access: CanvasTurnAccess,
): AgentHostTurnCapabilityView | undefined {
  const bindings = capabilities?.hostBindings;
  if (!capabilities || !bindings) return capabilities;
  const retained = bindings.filter(
    (binding) =>
      !isCanvasHostCapability(binding.hostCapability.id) ||
      (binding.pluginName === CANVAS_PLUGIN_NAME &&
        binding.hostCapability.version === 1 &&
        (access === 'interactive' ||
          ((access === 'read' || access === 'background-read') &&
            binding.hostCapability.id === 'canvas.read') ||
          (access === 'document' && isCanvasDocumentCapability(binding.hostCapability.id)))),
  );
  if (
    (access === 'document' || access === 'background-read') &&
    retained.some((binding) => isCanvasHostCapability(binding.hostCapability.id))
  ) {
    return { ...capabilities, hostBindings: retained, canvasDocumentOnly: true };
  }
  return retained.length === bindings.length
    ? capabilities
    : { ...capabilities, hostBindings: retained };
}

/** Applies the v1 final-catalog precedence and explicit @Plugin reminder semantics in v2. */
export function mergeAgentHostTurnCapabilities(
  input: MergeAgentHostTurnCapabilitiesInput,
): MergedAgentHostTurnCapabilities {
  const merged = mergeTools(input);
  const capabilities = input.capabilities;
  if (!capabilities) {
    const reminder = buildPluginReferenceReminder(
      [],
      parsePluginMentions(input.userText ?? '').map((mention) => mention.pluginId),
    );
    return { ...merged, ...(reminder ? { reminder } : {}) };
  }
  const attributedTools = attachPluginCapabilityAttribution(
    merged.tools,
    buildAttributionIndex({
      capabilities,
      effectivePluginSkills: input.effectivePluginSkills,
      finalTools: merged.tools,
      plan: merged.plan,
    }),
  );
  // Attribution maps one to one; a wrapper is a different object at the same index.
  const wrappers = new Map(
    merged.tools.flatMap((tool, index) => {
      const wrapper = attributedTools[index];
      return wrapper && wrapper !== tool ? [[tool, wrapper] as const] : [];
    }),
  );
  const roster =
    input.pluginAgentRoster === false
      ? undefined
      : renderPluginAgentRoster(capabilities.agents, merged.tools);
  const attributed = {
    ...merged,
    tools: attributedTools,
    ...(wrappers.size > 0 ? { attributed: wrappers } : {}),
    ...(roster ? { pluginAgentRoster: roster } : {}),
  };
  if (input.userText === undefined) return attributed;
  const inventory = buildCapabilityInventory({
    capabilities,
    effectivePluginSkills: input.effectivePluginSkills,
    // Attribution decorates relevant tools with cloned wrapper objects.
    // Inventory filtering retains pre-decoration binding identities.
    finalTools: merged.tools,
    plan: merged.plan,
  });
  const delegable = delegablePluginIds(capabilities.agents, merged.tools);
  // Where the Host asks for it (a coordinator's Sessions and its tasks), a host-capability Plugin
  // (Computer Use) is its host tools: without them in this Turn's final catalog it is unavailable,
  // even though its Skill may still be listed or readable. Elsewhere its Skill alone still counts.
  const hostCapabilityUnavailable = new Set(
    input.hostCapabilityNeedsTools === true
      ? inventory.flatMap((plugin) =>
          plugin.pluginId && hostCapabilityWithoutTools(plugin) ? [plugin.pluginId] : [],
        )
      : [],
  );
  // A coordinator that blocks operator tools never owns Browser tools itself, while every task
  // it dispatches has them by default: the reference is answered with that, not with a refusal.
  const operatorDelegable = operatorDelegablePluginIds(
    capabilities,
    input.operatorToolsBlocked === true,
  );
  const unavailable = [
    ...new Set(parsePluginMentions(input.userText).map((mention) => mention.pluginId)),
  ].filter(
    (id) =>
      !delegable.has(id) &&
      (operatorDelegable.has(id) ||
        hostCapabilityUnavailable.has(id) ||
        !inventory.some(
          (plugin) =>
            plugin.pluginId === id &&
            (plugin.skills.length > 0 ||
              plugin.appCliProviders?.length ||
              plugin.appTools.length > 0 ||
              plugin.mcpTools.length > 0 ||
              plugin.hostTools?.some((group) => group.tools.length > 0)),
        )),
  );
  const unavailableHostCapabilities = unavailable.filter((id) => hostCapabilityUnavailable.has(id));
  const reminder = [
    buildPluginReferenceReminder(
      detectPluginReferencesForMessages(
        [{ content: input.userText }],
        input.userText,
        inventory.filter(
          (plugin) =>
            !plugin.pluginId ||
            (!hostCapabilityUnavailable.has(plugin.pluginId) &&
              !operatorDelegable.has(plugin.pluginId)),
        ),
      ),
      unavailable,
      pluginReminderOptions(input, unavailableHostCapabilities, [...operatorDelegable]),
    ),
    roster,
  ]
    .filter(Boolean)
    .join('\n\n');
  return { ...attributed, ...(reminder ? { reminder } : {}) };
}

/**
 * PTC Turn: Tool Search results are called inside run_code, not via mcp_invoke. A host capability
 * this Session cannot run is delegable when the Turn froze a grant for its tasks.
 */
function pluginReminderOptions(
  input: Pick<MergeAgentHostTurnCapabilitiesInput, 'ptc' | 'computerUseGrantable'>,
  unavailableHostCapabilities: readonly string[],
  operatorDelegable: readonly string[],
): NonNullable<Parameters<typeof buildPluginReferenceReminder>[2]> {
  const hostCapabilityIds = unavailableHostCapabilities.length > 0;
  return {
    ...(input.ptc ? { ptc: true } : {}),
    ...(hostCapabilityIds
      ? { hostCapabilityUnavailablePluginIds: unavailableHostCapabilities }
      : {}),
    ...(hostCapabilityIds && input.computerUseGrantable === true
      ? { hostCapabilityDelegablePluginIds: unavailableHostCapabilities }
      : {}),
    ...(operatorDelegable.length > 0 ? { operatorDelegablePluginIds: operatorDelegable } : {}),
  };
}

/**
 * Plugin ids whose Host Binding is Browser Use, for a Session that blocks operator tools: the
 * browser tools are not in this Turn's catalog and never will be here, while the tasks this
 * Session dispatches have them by default and need no grant.
 */
function operatorDelegablePluginIds(
  capabilities: AgentHostTurnCapabilityView,
  operatorToolsBlocked: boolean,
): ReadonlySet<string> {
  if (!operatorToolsBlocked) return new Set();
  const names = new Set(
    (capabilities.hostBindings ?? [])
      .filter((binding) => isBrowserUseHostCapability(binding.hostCapability))
      .map((binding) => normalizedName(binding.pluginName)),
  );
  if (names.size === 0) return new Set();
  return new Set(
    capabilities.plugins
      .filter((plugin) => names.has(normalizedName(plugin.name)))
      .map((plugin) => turnPluginId(plugin)),
  );
}

/**
 * A trusted Plugin that declares a host capability gets a `hostTools` entry in the inventory
 * (see {@link buildCapabilityInventory}); it is usable only when that entry lists a tool.
 */
function hostCapabilityWithoutTools(plugin: EffectivePluginCapabilityInventory): boolean {
  return (
    plugin.hostTools !== undefined && !plugin.hostTools.some((group) => group.tools.length > 0)
  );
}

/** Plugin Agents are callable only through `task`; the id keeps each Agent's source. */
function delegablePluginIds(
  agents: readonly AgentHostTurnPluginAgent[] | undefined,
  tools: readonly RuntimeTool[],
): ReadonlySet<string> {
  if (!agents?.length || !tools.some((tool) => tool.def.name === 'task')) return new Set();
  return new Set(
    agents.map((agent) =>
      agent.origin === 'local'
        ? localPluginId(agent.pluginName, agent.pluginMarketplace)
        : buildPluginId(agent.pluginName, agent.origin),
    ),
  );
}

/** `@` mentions address Plugins by id; LOCAL ids carry their marketplace. */
function turnPluginId(plugin: AgentHostTurnCapabilityView['plugins'][number]): string {
  return plugin.source === 'local'
    ? localPluginId(plugin.name, plugin.marketplace)
    : buildPluginId(plugin.name, plugin.source);
}

function localPluginId(name: string, marketplace: string | undefined): string {
  return formatPluginId({
    name: name.trim(),
    marketplace: marketplace ?? LOCAL_PLUGIN_MARKETPLACE,
  });
}

const PLUGIN_AGENT_DESCRIPTION_LIMIT = 200;

/**
 * @internal Exported only for focused roster tests.
 * Stable Plugin Agent roster; emitted only when this Turn can call `task`.
 */
export function renderPluginAgentRoster(
  agents: readonly AgentHostTurnPluginAgent[] | undefined,
  tools: readonly RuntimeTool[],
): string | undefined {
  if (!agents?.length || !tools.some((tool) => tool.def.name === 'task')) return undefined;
  const lines = [...agents]
    .sort((left, right) => (left.scopedName < right.scopedName ? -1 : 1))
    .map((agent) => `- \`${agent.scopedName}\`: ${rosterDescription(agent.description)}`);
  return ['<plugin-agents>', PLUGIN_AGENTS_BASELINE_HEADING, ...lines, '</plugin-agents>'].join(
    '\n',
  );
}

function rosterDescription(description: string): string {
  const flat = description.replace(/\s+/gu, ' ').trim();
  const clipped =
    flat.length > PLUGIN_AGENT_DESCRIPTION_LIMIT
      ? `${flat.slice(0, PLUGIN_AGENT_DESCRIPTION_LIMIT - 1)}…`
      : flat;
  return clipped.replace(/[<>&]/gu, (char) => ROSTER_ESCAPES[char] ?? char);
}

const ROSTER_ESCAPES: Readonly<Record<string, string>> = { '<': '&lt;', '>': '&gt;', '&': '&amp;' };

function buildAttributionIndex(input: {
  readonly capabilities: AgentHostTurnCapabilityView;
  readonly effectivePluginSkills: readonly { readonly pluginName: string; readonly name: string }[];
  readonly finalTools: readonly RuntimeTool[];
  readonly plan: McpDisclosurePlan;
}): PluginCapabilityAttributionIndex {
  const plugins = new Map(
    input.capabilities.plugins.map((plugin) => [normalizedName(plugin.name), plugin]),
  );
  const finalTools = new Set(input.finalTools);
  const deferredRegistry = input.plan.deferred ? input.plan.deferredRegistry : undefined;
  const directTools = new Map<string, IPluginCapabilityProvenance[]>();
  const deferredTools = new Map<string, IPluginCapabilityProvenance[]>();
  function addToolOwners(
    tool: RuntimeTool,
    owners: readonly AgentHostTurnCapabilityView['plugins'][number][],
    type: PluginCapabilityType,
  ): void {
    if (owners.length === 0) return;
    const name = tool.def.name;
    const values = owners.map((plugin) => provenance(plugin, type, name));
    if (finalTools.has(tool)) appendProvenances(directTools, name, values);
    if (deferredRegistry?.get(name) === tool) appendProvenances(deferredTools, name, values);
  }

  for (const binding of input.capabilities.runtimeToolBindings) {
    addToolOwners(
      binding.tool,
      bindingOwners(binding, plugins, input.capabilities.plugins),
      binding.kind === 'mcp' ? PluginCapabilityType.MCP : PluginCapabilityType.APP,
    );
  }
  const computerOwners = input.capabilities.plugins.filter(
    (plugin) =>
      (plugin.source === 'official' || plugin.source === 'builtin') &&
      plugin.hostCapabilities?.includes('computer-use'),
  );
  // The protocol represents host tools as MCP capabilities.
  new Set([...finalTools, ...(deferredRegistry?.values() ?? [])]).forEach((tool) => {
    const target = getHostCapabilityTarget(tool);
    if (target) {
      const owner = plugins.get(normalizedName(target.pluginName));
      if (owner) addToolOwners(tool, [owner], PluginCapabilityType.MCP);
    } else if (tool.def.name.startsWith('computer_')) {
      addToolOwners(tool, computerOwners, PluginCapabilityType.MCP);
    }
  });
  const skills = new Map<string, IPluginCapabilityProvenance[]>();
  for (const skill of input.effectivePluginSkills) {
    const plugin = plugins.get(normalizedName(skill.pluginName));
    if (!plugin) continue;
    appendProvenances(skills, normalizedPluginSkillAttributionKey(skill.name), [
      provenance(plugin, PluginCapabilityType.SKILL, skill.name),
    ]);
  }
  const appProviders = new Map<string, IPluginCapabilityProvenance[]>();
  for (const provider of new Set(
    input.capabilities.plugins.flatMap((plugin) => plugin.appProviders),
  )) {
    const owners = appProviderOwners(provider, input.capabilities.plugins);
    appProviders.set(
      provider,
      owners.map((plugin) => provenance(plugin, PluginCapabilityType.APP, provider)),
    );
  }
  return {
    directTools,
    deferredTools,
    skills,
    appProviders,
    hostReferences: buildHostReferenceProvenances(input.finalTools, plugins),
  };
}

function buildHostReferenceProvenances(
  tools: readonly RuntimeTool[],
  plugins: ReadonlyMap<string, AgentHostTurnCapabilityView['plugins'][number]>,
): ReadonlyMap<string, readonly IPluginCapabilityProvenance[]> {
  const owners = new Map<string, IPluginCapabilityProvenance[]>();
  const gateway = tools.find((tool) => tool.def.name === 'mcp_invoke');
  const references = gateway && getMcpInvokeRegistries(gateway)?.referenceRegistry;
  for (const [toolRef, target] of references ?? []) {
    const plugin = plugins.get(normalizedName(target.pluginName));
    if (plugin) {
      owners.set(toolRef, [provenance(plugin, PluginCapabilityType.MCP, target.tool.def.name)]);
    }
  }
  return owners;
}

function bindingOwners(
  binding: AgentHostTurnCapabilityView['runtimeToolBindings'][number],
  plugins: ReadonlyMap<string, AgentHostTurnCapabilityView['plugins'][number]>,
  allPlugins: AgentHostTurnCapabilityView['plugins'],
): readonly AgentHostTurnCapabilityView['plugins'][number][] {
  if (binding.kind === 'mcp') {
    if (!binding.pluginName) return [];
    const plugin = plugins.get(normalizedName(binding.pluginName));
    return plugin ? [plugin] : [];
  }
  return appProviderOwners(binding.source, allPlugins);
}

/**
 * Official declarations own an App before local ones, so a user-authored Plugin cannot take an
 * official App's attribution by naming itself after the provider.
 */
function appProviderOwners(
  provider: string,
  plugins: AgentHostTurnCapabilityView['plugins'],
): readonly AgentHostTurnCapabilityView['plugins'][number][] {
  const declaring = plugins.filter((plugin) => plugin.appProviders.includes(provider));
  const official = declaring.filter((plugin) => plugin.source === 'official');
  return selectPreferredAppPluginOwners(provider, official.length > 0 ? official : declaring);
}

function provenance(
  plugin: AgentHostTurnCapabilityView['plugins'][number],
  capabilityType: PluginCapabilityType,
  capabilityName: string,
): IPluginCapabilityProvenance {
  return {
    plugin_name: plugin.name,
    ...(plugin.version ? { plugin_version: plugin.version } : {}),
    source:
      plugin.source === 'local' ? InstalledPluginSource.LOCAL : InstalledPluginSource.OFFICIAL,
    capability_type: capabilityType,
    capability_name: capabilityName,
    ...(plugin.iconUrl ? { icon_url: plugin.iconUrl } : {}),
    ...(plugin.darkIconUrl ? { dark_icon_url: plugin.darkIconUrl } : {}),
  };
}

function appendProvenances(
  target: Map<string, IPluginCapabilityProvenance[]>,
  key: string,
  values: readonly IPluginCapabilityProvenance[],
): void {
  target.set(key, [...(target.get(key) ?? []), ...values]);
}

function mergeTools(
  input: MergeAgentHostTurnCapabilitiesInput,
): Pick<MergedAgentHostTurnCapabilities, 'tools' | 'plan'> {
  const capabilities = input.capabilities;
  const baseNames = new Set<string>();
  const baseTools = input.tools.filter((tool) => {
    const name = toolNameKey(tool.def.name);
    if (!name || baseNames.has(name)) return false;
    baseNames.add(name);
    return true;
  });
  const ptcFacts = ptcCapabilityFacts(input);
  const preparedHost = input.hostCapabilityRegistry?.prepare({
    tools: baseTools,
    bindings: capabilities?.hostBindings ?? [],
    surface: input.surface ?? 'interactive',
    availableSkillRuntimeNames: new Set(input.effectivePluginSkills.map((skill) => skill.name)),
    ...ptcFacts,
  });
  const hostReferences =
    preparedHost?.referenceRegistry ?? new Map<string, HostCapabilityReferenceTarget>();
  // A PTC Turn publishes an undeclared capability under its own name; the gateway
  // routes nothing, but loading its Skill still discloses how to call it.
  const disclosedReferences = preparedHost?.disclosedReferences ?? hostReferences;
  const hostTools = preparedHost?.publicTools ?? baseTools;
  const tools = withHostSkillContracts(
    replaceMcpInvoke(hostTools, hostReferences),
    disclosedReferences,
    ptcFacts,
  );
  const bindingByTool = new Map(
    capabilities?.runtimeToolBindings.map((binding) => [binding.tool, binding]),
  );
  const usedNames = new Set(tools.map((tool) => toolNameKey(tool.def.name)));
  const selected =
    capabilities?.runtimeTools.filter((tool) => {
      // Use source identity, not a name prefix: a Plugin MCP may use the same name.
      if (bindingByTool.get(tool)?.kind === 'app') return false;
      const name = toolNameKey(tool.def.name);
      if (!name || usedNames.has(name)) return false;
      usedNames.add(name);
      return true;
    }) ?? [];
  return buildToolLoadingCatalog({
    tools: [...tools, ...selected],
    entries: [
      ...(input.mcpEntries ?? []),
      ...selected.map((tool) => ({ tool, source: 'configured' as const })),
    ],
    model: input.model,
    options: input.options,
    alwaysExpose: true,
    // A PTC Turn lists the promoted namespaced tools at the top level, so the
    // loading plan keeps them inline instead of deferring them behind
    // mcp_invoke. Their definitions stay `loading: 'on_demand'`, so the Skill
    // gate and the appended unlock block are unchanged.
    ...(input.ptc
      ? {
          ptc: true,
          inlineOnDemandToolNames: PTC_TOP_LEVEL_NAMESPACED_TOOL_NAMES,
          ...(input.ptcDataTypes ? { ptcDataTypes: input.ptcDataTypes } : {}),
        }
      : {}),
    ...toolSearchObservations(input),
  });
}

/**
 * The PTC facts the Host capability prepare and its Skill disclosure share. Kept
 * out of mergeTools so the switch does not add to its complexity budget.
 */
function ptcCapabilityFacts(input: MergeAgentHostTurnCapabilitiesInput): { readonly ptc?: true } {
  return input.ptc ? { ptc: true } : {};
}

/**
 * The optional Tool Search wiring one Turn contributes: the namespace counter
 * this branch added, plus the window and observer preview_train introduced.
 * Kept in one place so mergeTools stays within the complexity budget as the
 * three independent switches grow.
 */
function toolSearchObservations(input: MergeAgentHostTurnCapabilitiesInput) {
  return {
    ...(input.disabledSkillNames?.length ? { disabledSkillNames: input.disabledSkillNames } : {}),
    ...(input.metricsClient
      ? { onNamespaceSearch: namespaceSearchCounter(input.metricsClient) }
      : {}),
    ...(input.window ? { window: input.window } : {}),
    ...(input.onToolSearch ? { onToolSearch: input.onToolSearch } : {}),
  };
}

/**
 * Counts one `tool_search` namespace query. `match` separates a group lookup
 * from a prefix sweep, and `with_query` says whether the model also ranked by
 * keyword; without both, a rising count cannot tell discovery from guessing.
 */
function namespaceSearchCounter(
  metrics: NonNullable<MergeAgentHostTurnCapabilitiesInput['metricsClient']>,
): (input: NamespaceSearchObservation) => void {
  return (input) => {
    // Metrics are diagnostic and never change the search result: incrementMetric
    // is a no-op without a client and contains a throwing one.
    incrementMetric(metrics, 'tool_search_namespace_total', 1, {
      namespace: namespaceMetricLabel(input.namespace),
      match: input.match,
      with_query: input.withQuery ? 'true' : 'false',
    });
  };
}

function replaceMcpInvoke(
  tools: readonly RuntimeTool[],
  hostReferences: ReadonlyMap<string, McpInvokeReferenceTarget>,
): readonly RuntimeTool[] {
  const invoke = createMcpInvokeTool(new Map(), hostReferences);
  const hasInvoke = tools.some((tool) => tool.def.name === 'mcp_invoke');
  if (!hasInvoke && hostReferences.size === 0) return tools;
  let replaced = false;
  const result = tools.map((tool) => {
    if (tool.def.name !== 'mcp_invoke') return tool;
    replaced = true;
    return invoke;
  });
  return replaced ? result : [...result, invoke];
}

function buildCapabilityInventory(input: {
  readonly capabilities: AgentHostTurnCapabilityView;
  readonly effectivePluginSkills: readonly { readonly pluginName: string; readonly name: string }[];
  readonly finalTools: readonly RuntimeTool[];
  readonly plan: McpDisclosurePlan;
}): EffectivePluginCapabilityInventory[] {
  const finalTools = new Set(input.finalTools);
  const searchableToolsAvailable =
    input.finalTools.some((tool) => tool.def.name === 'tool_search') &&
    input.finalTools.some((tool) => tool.def.name === 'mcp_invoke');
  const access = (tool: RuntimeTool): 'direct' | 'tool_search' | undefined => {
    if (finalTools.has(tool)) return 'direct';
    if (
      searchableToolsAvailable &&
      input.plan.deferred &&
      input.plan.deferredRegistry.get(tool.def.name) === tool
    ) {
      return 'tool_search';
    }
    return undefined;
  };
  return input.capabilities.plugins.map((plugin) => ({
    name: plugin.name,
    ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
    pluginId: turnPluginId(plugin),
    ...(isTrustedHostCapabilityPlugin(plugin, 'computer-use')
      ? {
          hostTools: [
            {
              source: 'computer-use',
              tools: computerUseInventoryToolNames(
                input.finalTools,
                searchableToolsAvailable && input.plan.deferred
                  ? input.plan.deferredRegistry
                  : undefined,
              ),
            },
          ],
        }
      : {}),
    appTools: [],
    appCliProviders: plugin.appProviders,
    mcpTools: groupTools(
      input.capabilities.runtimeToolBindings.filter(
        (binding) => binding.kind === 'mcp' && binding.pluginName === plugin.name,
      ),
      access,
    ),
    skills: input.effectivePluginSkills.flatMap((skill) =>
      skill.pluginName === plugin.name ? [skill.name] : [],
    ),
  }));
}

function computerUseInventoryToolNames(
  finalTools: readonly RuntimeTool[],
  deferredRegistry: ReadonlyMap<string, RuntimeTool> | undefined,
): string[] {
  const names = new Set<string>();
  for (const tool of finalTools) {
    if (tool.def.name.startsWith('computer_')) names.add(tool.def.name);
  }
  for (const tool of deferredRegistry?.values() ?? []) {
    if (tool.def.name.startsWith('computer_')) names.add(tool.def.name);
  }
  return [...names];
}

function groupTools(
  bindings: readonly AgentHostTurnCapabilityView['runtimeToolBindings'][number][],
  access: (tool: RuntimeTool) => 'direct' | 'tool_search' | undefined,
): EffectivePluginCapabilityInventory['mcpTools'] {
  const groups = new Map<
    string,
    { source: string; tools: string[]; access: 'direct' | 'tool_search' }
  >();
  for (const binding of bindings) {
    const mode = access(binding.tool);
    if (!mode) continue;
    const key = `${binding.source}\0${mode}`;
    const group = groups.get(key) ?? { source: binding.source, tools: [], access: mode };
    group.tools.push(binding.tool.def.name);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** MCP names are case-sensitive; retain existing precedence for other tools. */
function toolNameKey(name: string): string {
  return name.startsWith('mcp__') ? name : normalizedName(name);
}

function normalizedName(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
