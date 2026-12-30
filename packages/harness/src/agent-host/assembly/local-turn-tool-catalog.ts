import type { AgentCoordinationConfig } from '@mavis/shared/agent-coordination';
import {
  restoreManagedSkillReceiptsFromHistory,
  type ManagedSkillReceiptStore,
} from '@mavis/shared/local-runtime-managed-skills';
import type { RuntimeTool, RuntimeToolSource } from '@mavis/agent-core/tools';
import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import { MAVIS_CAPABILITY_TOOL_NAMES } from '@mavis/agent-tools/cron';
// The host-neutral entry, not the package root: the root carries Node IO and
// product runtimes, which the architecture gate keeps out of Turn assembly.
import { isNamespacedOnDemandToolDisabledBySkills } from '@mavis/agent-tools/namespaced-tools';
import {
  createMcpInvokeTool,
  readToolSearchTurnFacts,
  renderMcpToolSearchHintBlock,
  resolveMcpDisclosureOptions,
  toolSearchTurnWiring,
  type McpDisclosureOptions,
  type McpDisclosurePlan,
  type McpToolEntry,
  type McpToolSearchSettings,
} from '@mavis/agent-tools/mcp-disclosure';
import {
  filterCanonicalNativeToolCeiling,
  getSuppressedToolNamesForModelCapabilities,
  isCanonicalBuiltinTurn,
} from '@mavis/agent-tools/tool-policy';
import { AGENT_BUILTIN_MCP_TOOL_IDS, AGENT_BUILTIN_TOOL_IDS } from '@mavis/config';
import type { IModelCapabilities } from '@mavis/protocol';
import type { AgentHostTurnCapabilityView } from './turn-capability-lifecycle.js';
import {
  isManagedTool,
  managedSkillToolsDeps,
  withManagedSkillTools,
} from './local-turn-tool-managed-skills.js';
import type { HostCapabilityResolver } from './host-capability/contracts.js';
import type { UserQuestionHost } from '../tools/user-question-tools.js';
import {
  PLUGIN_AGENTS_REMINDER_ID,
  withTurnPluginAgentRoster,
} from './host-capability/plugin-agent-turn-roster.js';
import { mergeAgentHostTurnCapabilities } from './local-turn-plugin-capabilities.js';
import {
  createLocalAgentCapabilitySelector,
  DELEGATION_TOOL_NAMES,
  isAgentAuthorityToolAllowed,
  isAgentSelectorMcpToolName,
  isTrustedCoordinator,
  keepsCoordinatorCliTool,
  normalizedSelectorName,
  resolveToolsAllowlistScope,
  shapeCoordinatorTools,
  type LocalAgentCapabilitySelector,
  type LocalAgentToolsAllowlistScope,
} from './local-turn-tool-authority.js';
import type { PtcRunCodeToolOptions } from '../runner/ptc/run-code-tool.js';
import { ptcToolSearchDataTypes } from '../runner/ptc/tool-sdk.js';
import type { LocalTurnPtcScriptHost } from './local-turn-tool-ptc/local-turn-tool-ptc-scripts.js';
import { isPtcTurnEnabled, resolvedTurnCatalog } from './local-turn-tool-ptc/index.js';
import type { PtcReturnArtifactWriter } from '../execution/ptc/return-spill.js';
import type { PtcSessionStore } from '../execution/ptc/session-store/index.js';
import type {
  LocalAgentCapabilityCeiling,
  LocalAgentConfigurationSelection,
  LocalAgentExecutionProfile,
} from '../preparation/contracts.js';

export {
  createLocalAgentCapabilitySelector,
  isAgentSelectorMcpToolName,
  resolveToolsAllowlistScope,
  type LocalAgentCapabilitySelector,
} from './local-turn-tool-authority.js';

/** The zero-parameter tool that forwards the conversation to the Session's advisor model. */
export const ADVISOR_TOOL_NAME = 'advisor';

export interface LocalTurnRawToolSources {
  readonly nativeTools: readonly RuntimeTool[];
  readonly mcpEntries: readonly McpToolEntry[];
  readonly threadGoalTools: readonly RuntimeTool[];
  readonly cuRuntimeAvailable: boolean;
  /**
   * Present when this Turn may ask the user. `withUserQuestionTools` turns it
   * into ask_user and request_feature_enable before any catalog gate runs.
   */
  readonly questions?: UserQuestionHost;
  /** Host product rules the catalog applies to these sources; absent means none. */
  readonly catalog?: HostToolCatalogRules;
  /**
   * The `skill` tool's reader for this Turn, so preloading the Agent's
   * `skills` reads exactly what the tool can read. Absent without tool sources.
   */
  readonly readSkill?: LocalTurnSkillReader;
  /** Builtin Skill names disabled for this Turn, propagated from the Host Skill runtime. */
  readonly disabledBuiltinSkillNames?: readonly string[];
}

/**
 * Host product rules for one Turn's catalog. They travel with the raw sources,
 * so Turn assembly and Task capture (filterLocalTurnCapabilityInventory) apply
 * the same rules.
 */
export interface HostToolCatalogRules {
  /**
   * Extra name an Agent selector may use for a native tool. Called only when
   * the Host provides a capability registry.
   */
  readonly selectorAlias?: (
    tool: RuntimeTool,
    facts: {
      readonly surface: LocalTurnAgentProfileFacts['surface'];
      readonly desktopCapabilities?: AgentHostTurnCapabilityView;
    },
  ) => string | undefined;
  /** Tools listed only while `cuRuntimeAvailable` is true. */
  readonly requiresComputerUseRuntime?: (tool: RuntimeTool) => boolean;
  /**
   * run_code child variants. A variant replaces its original in both lists,
   * so it keeps the original's builtin evidence and data type.
   */
  readonly ptcChildVariants?: (
    childTools: readonly RuntimeTool[],
    trustedNativeTools: readonly RuntimeTool[],
  ) => {
    readonly childTools: readonly RuntimeTool[];
    readonly trustedNativeTools: readonly RuntimeTool[];
  };
  readonly runCodeParagraphs?: PtcRunCodeToolOptions['runCodeParagraphs'];
  /**
   * The Host's own mavis split for a PTC Turn: the trimmed top-level mavis plus
   * one run_code tool per command the Host flattens. Absent keeps the Desktop
   * split (createPtcMavisTools), so a Host that provides none is unchanged.
   */
  readonly ptcMavisTools?: (
    mavis: RuntimeTool,
    facts: { readonly coordinator: boolean },
  ) => PtcMavisToolSplit;
  /**
   * Task authority (task, task_append, non-builtin task_query / task_output /
   * task_stop) for a Host without a Desktop Agent profile (cloud). When set it
   * replaces the trusted main-profile check; absent keeps that check. Profile
   * ceilings and task-child gates still apply.
   */
  readonly delegationAuthority?: boolean;
}

/** One Host's mavis split for a PTC Turn. */
export interface PtcMavisToolSplit {
  /** Top-level mavis: only the commands this Host keeps out of run_code. */
  readonly direct: RuntimeTool;
  /** run_code tools, one per command this Host flattens. */
  readonly children: readonly RuntimeTool[];
}

/** Host user-prompt blocks computed from this Turn's final catalog. */
export type HostPromptBlocks = (catalog: {
  readonly tools: readonly RuntimeTool[];
  /** run_code's listed children on a PTC Turn; empty otherwise. */
  readonly childTools: readonly RuntimeTool[];
}) => readonly string[];

export type LocalTurnSkillReader = (
  name: string,
) => Promise<{ readonly content: string; readonly location?: string } | undefined>;

export interface LocalTurnToolCatalog {
  readonly tools: readonly RuntimeTool[];
  /**
   * The native tools this Turn registered, after every gate and the managed
   * Skill wrappers. `tools` is the model-facing list, which a PTC Turn
   * replaces with `run_code` plus its top-level tools, so a caller that needs
   * the tools behind a namespace reads this instead.
   */
  readonly gatedNativeTools: readonly RuntimeTool[];
  readonly userPromptPrefix: string;
}

export interface LocalTurnAgentProfileFacts {
  readonly excludeAgentResources?: boolean;
  readonly skipAgentResolution?: boolean;
  readonly expectedAgentInstanceId?: string;
  readonly capabilityCeiling: LocalAgentCapabilityCeiling;
  readonly canonicalRole?: string;
  readonly trustedBuiltin: boolean;
  /**
   * Bundled coordinator capabilities. Honoured only together with
   * `trustedBuiltin`; absent means an ordinary Agent.
   */
  readonly coordination?: AgentCoordinationConfig;
  readonly surface: LocalAgentExecutionProfile['surface'];
  /** Explicitly false disables all agent-scoped Memory operations for this Turn. */
  readonly agentMemoryEnabled?: boolean;
  /** Canonical-first Runtime Memory aliases, valid only when agent Memory is enabled. */
  readonly agentMemoryReadNames?: readonly string[];
  /**
   * Raw Agent selectors; every tool selector is intersected with this Turn's
   * inventory. `skills` lists the Skills preloaded on the Session's first Turn
   * and does not limit Skills.
   */
  readonly configSelection?: Pick<
    LocalAgentConfigurationSelection,
    'tools' | 'disallowedTools' | 'mcpServers' | 'skills' | 'frozenSelectorVersion'
  >;
  /**
   * Whether `configSelection.tools` also limits MCP and Plugin tools
   * (`isAgentSelectorMcpToolName`). Omitted: decided from `tools`
   * (`resolveToolsAllowlistScope`). Only Task capture sets it, in memory, to
   * the scope of the list the author wrote, because Plugin alias rebinding can
   * drop the `mcp__*` names that decide it.
   */
  readonly toolsAllowlistScope?: LocalAgentToolsAllowlistScope;
}

export interface BuildLocalTurnToolCatalogInput {
  readonly sessionId: string;
  /** Log correlation only. */
  readonly turnId?: string;
  /** Log correlation only. */
  readonly agentName?: string;
  readonly sources: LocalTurnRawToolSources;
  readonly llmModel: {
    readonly provider: string;
    readonly id: string;
    readonly contextWindow: number;
  };
  readonly modelCapabilities?: IModelCapabilities;
  readonly agentProfile?: LocalTurnAgentProfileFacts;
  readonly config?: McpToolSearchSettings;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly emitDiagnostic?: (type: string, payload: Readonly<Record<string, unknown>>) => void;
  /** Structured log sink; PTC Turns record how Tool Search's long tail was made callable. */
  readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'>;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly hostCapabilityRegistry?: HostCapabilityResolver;
  readonly effectivePluginSkills?: readonly {
    readonly pluginName: string;
    readonly name: string;
  }[];
  readonly userText?: string;
  /** See `LocalTurnToolCatalogBuildInput.hostCapabilityNeedsTools`. */
  readonly hostCapabilityNeedsTools?: boolean;
  /** See `LocalTurnToolCatalogBuildInput.computerUseGrantable`. */
  readonly computerUseGrantable?: boolean;
  /** See `LocalTurnToolCatalogBuildInput.operatorToolsBlocked`. */
  readonly operatorToolsBlocked?: boolean;
  /** Trusted local top-level provenance and beta state, frozen before assembly. */
  readonly ptcEnabled?: boolean;
  /** Host PTC Worker entry and unavailable-call wording passed to run_code. */
  readonly ptc?: Pick<PtcRunCodeToolOptions, 'workerUrl' | 'unavailableMessage' | 'maxComputeMs'>;
  /** Host blocks appended to the user prompt prefix after the catalog reminders. */
  readonly promptBlocks?: HostPromptBlocks;
  /** Where run_code saves a return value over 64 KiB (Session tool-output artifacts). */
  readonly writePtcReturnArtifact?: PtcReturnArtifactWriter;
  /** Session values PTC programs `store` and `load`; see PtcSessionStore. */
  readonly ptcSessionStore?: PtcSessionStore;
  /** This Turn's workspace; the project-level PTC script directory hangs off it. */
  readonly workspaceDir?: string;
  /** The Session runs in the default workspace, which has no project-level scripts. */
  readonly isDefaultWorkspace?: boolean;
  /** Resolves the PTC script directories and owns the save tool; absent means no script support. */
  readonly ptcScripts?: LocalTurnPtcScriptHost;
  /** This Turn's preparation bound an advisor model (LocalTurnPreparation.advisor). */
  readonly advisorBound?: boolean;
  /**
   * Reminder sources a development prompt override leaves out: `deferred-tool-catalog`
   * drops the deferred-tool catalog and its per-turn hint, `plugin-agents` the roster.
   */
  readonly remindersOff?: readonly string[];
  /** Host metrics sink for the managed tool counters. Absent -> noop. */
  readonly metricsClient?: ManagedTurnMetricsClient;
  /**
   * Which managed Skills this conversation already read. The composition root
   * resolves the store once and passes the same instance to the gate, the
   * first-Turn preload and the compaction/context-reset clears, so no Turn
   * module resolves a store of its own.
   */
  readonly skillReceipts: ManagedSkillReceiptStore;
  /**
   * The conversation's history as this Turn sees it. A restarted process lost
   * the in-memory receipts while that history still holds every Skill body, so
   * the gate reads the store after the receipts are re-derived from it.
   */
  readonly history?: readonly unknown[];
  /**
   * False: reuse the Session's Tool Search prefix window without starting one or
   * recording a notice to announce; for catalogs that never reach a user message (a
   * standalone compaction's model context) or a model (a lightweight root Session).
   * See `ToolSearchWiringInput.commitWindow`.
   */
  readonly commitWindow?: boolean;
  /**
   * Top-level tools the caller adds after this catalog (product memory tools).
   * run_code names them as direct-only, like the catalog's own direct tools.
   */
  readonly appendedDirectToolNames?: readonly string[];
}

/** The MetricsClient methods Turn assembly reports through. */
interface ManagedTurnMetricsClient {
  counter(name: string, value: number, labels?: Record<string, string>): void;
  histogram(name: string, value: number, labels?: Record<string, string>): void;
}

/** The already-gated inventory shared by Turn assembly and Task capture. */
export interface FilteredLocalTurnCapabilityInventory {
  readonly selector: LocalAgentCapabilitySelector;
  readonly nativeTools: readonly RuntimeTool[];
  readonly mcpEntries: readonly McpToolEntry[];
  readonly threadGoalTools: readonly RuntimeTool[];
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  /** Present only when the Agent declares a `tools` allowlist; counts only. */
  readonly selectorSummary?: LocalAgentToolSelectorSummary;
}

/**
 * How the Agent selectors treated MCP tools (`isAgentSelectorMcpToolName`) and
 * Plugin App tools (Plugin tools without an `mcp__` name) this Turn.
 */
interface LocalAgentToolSelectorSummary {
  readonly toolsAllowlistSize: number;
  readonly toolsAllowlistScope: LocalAgentToolsAllowlistScope;
  /** The Task snapshot's `selectorVersion` (`legacy` without one); absent off a snapshot. */
  readonly frozenSelectorVersion?: 2 | 'legacy';
  readonly mcpTotal: number;
  readonly mcpKept: number;
  readonly mcpBlockedByServerSelector: number;
  readonly mcpBlockedByDisallowed: number;
  readonly mcpBlockedByToolsAllowlist: number;
  readonly pluginAppTotal: number;
  readonly pluginAppKept: number;
}

type LocalAgentMcpOutcome =
  | 'mcpKept'
  | 'mcpBlockedByServerSelector'
  | 'mcpBlockedByDisallowed'
  | 'mcpBlockedByToolsAllowlist';

/**
 * Applies only present-turn gates and Agent selectors to ready capability
 * inventories. It intentionally does not create disclosure tools, so a Task
 * capture can freeze the same allowed IDs without owning a second catalog.
 */
export function filterLocalTurnCapabilityInventory(input: {
  readonly sources: LocalTurnRawToolSources;
  readonly modelCapabilities?: IModelCapabilities;
  readonly agentProfile?: LocalTurnAgentProfileFacts;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly hostCapabilityRegistry?: HostCapabilityResolver;
}): FilteredLocalTurnCapabilityInventory {
  const excludedNames = getSuppressedToolNamesForModelCapabilities(input.modelCapabilities);
  const profile = input.agentProfile;
  const selector = createLocalAgentCapabilitySelector(
    profile?.configSelection,
    profile?.toolsAllowlistScope,
  );
  const rules = input.sources.catalog;
  const selectorAlias = (tool: RuntimeTool) =>
    input.hostCapabilityRegistry
      ? rules?.selectorAlias?.(tool, {
          surface: profile?.surface ?? 'interactive',
          ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
        })
      : undefined;
  const keep = (
    tool: RuntimeTool,
    source: RuntimeToolSource,
    options: LocalTurnToolKeepOptions = {},
  ): boolean =>
    isReadyTurnToolAllowed({
      tool,
      source,
      options,
      excludedNames,
      cuRuntimeAvailable: input.sources.cuRuntimeAvailable,
      requiresComputerUseRuntime: rules?.requiresComputerUseRuntime,
      delegationAuthority: rules?.delegationAuthority,
      selector,
      profile,
    });
  const nativeTools = filterCanonicalNativeToolCeiling(
    input.sources.nativeTools.filter((tool) => {
      const alias = selectorAlias(tool);
      return keep(tool, 'builtin', alias ? { selectorAlias: alias } : {});
    }),
    profile?.canonicalRole,
    profile?.trustedBuiltin === true,
  );
  // Selected by name like every tool (`isAgentSelectorMcpToolName`), with no
  // role-specific MCP filter: explore / verifier get MCP tools on the same
  // terms as other Agents. Matrix tools (no `mcp__` prefix) are ordinary tools,
  // still limited by `tools` and the `builtinTools` / `features` ceiling.
  const mcpEntries = input.sources.mcpEntries.filter(({ tool, source, serverName }) =>
    keep(tool, source, serverName ? { serverName } : {}),
  );
  const threadGoalTools = input.sources.threadGoalTools.filter(
    (tool) =>
      !excludedNames.has(tool.def.name) &&
      isThreadGoalToolNameAdmitted(profile, selector, tool.def.name),
  );
  const desktopCapabilities = input.desktopCapabilities
    ? filterDesktopCapabilities(input.desktopCapabilities, keep)
    : undefined;
  return {
    selector,
    nativeTools,
    mcpEntries,
    threadGoalTools,
    ...(desktopCapabilities ? { desktopCapabilities } : {}),
    ...selectorSummaryFor({
      profile,
      selector,
      raw: [...input.sources.mcpEntries, ...desktopToolServers(input.desktopCapabilities)],
      kept: [...mcpEntries.map(({ tool }) => tool), ...(desktopCapabilities?.runtimeTools ?? [])],
      rawPluginTools: input.desktopCapabilities?.runtimeTools ?? [],
    }),
  };
}

interface LocalTurnToolKeepOptions {
  /** The MCP server an `mcp__*` tool belongs to, checked against `mcpServers`. */
  readonly serverName?: string;
  readonly selectorAlias?: string;
  /** A Plugin tool; see `LocalAgentCapabilitySelector.allowsTool`. */
  readonly pluginTool?: boolean;
}

interface LocalTurnToolWithServer {
  readonly tool: RuntimeTool;
  readonly serverName?: string;
}

function selectorSummaryFor(input: {
  readonly profile: LocalTurnAgentProfileFacts | undefined;
  readonly selector: LocalAgentCapabilitySelector;
  readonly raw: readonly LocalTurnToolWithServer[];
  readonly kept: readonly RuntimeTool[];
  readonly rawPluginTools: readonly RuntimeTool[];
}): { readonly selectorSummary?: LocalAgentToolSelectorSummary } {
  const allowlist = input.profile?.configSelection?.tools;
  if (allowlist === undefined) return {};
  const kept = new Set(input.kept);
  const mcpTools = input.raw.filter(({ tool }) => isAgentSelectorMcpToolName(tool.def.name));
  const counts: Record<LocalAgentMcpOutcome, number> = {
    mcpKept: 0,
    mcpBlockedByServerSelector: 0,
    mcpBlockedByDisallowed: 0,
    mcpBlockedByToolsAllowlist: 0,
  };
  for (const entry of mcpTools) {
    const outcome = kept.has(entry.tool) ? 'mcpKept' : mcpBlockReason(input.selector, entry);
    if (outcome) counts[outcome] += 1;
  }
  const pluginApps = input.rawPluginTools.filter(
    (tool) => !isAgentSelectorMcpToolName(tool.def.name),
  );
  return {
    selectorSummary: {
      toolsAllowlistSize: new Set(allowlist.map(normalizedSelectorName).filter(Boolean)).size,
      toolsAllowlistScope:
        input.profile?.toolsAllowlistScope ?? resolveToolsAllowlistScope(allowlist),
      ...(input.profile?.configSelection?.frozenSelectorVersion === undefined
        ? {}
        : { frozenSelectorVersion: input.profile.configSelection.frozenSelectorVersion }),
      mcpTotal: mcpTools.length,
      ...counts,
      pluginAppTotal: pluginApps.length,
      pluginAppKept: pluginApps.filter((tool) => kept.has(tool)).length,
    },
  };
}

/** The selector that removed an MCP tool; undefined when a model, ceiling or surface gate did. */
function mcpBlockReason(
  selector: LocalAgentCapabilitySelector,
  { tool, serverName }: LocalTurnToolWithServer,
): LocalAgentMcpOutcome | undefined {
  // `featureOwned` skips only the `tools` allowlist: this is `disallowedTools` alone.
  if (!selector.allowsTool(tool.def.name, undefined, { featureOwned: true }))
    return 'mcpBlockedByDisallowed';
  if (!selector.allowsTool(tool.def.name)) return 'mcpBlockedByToolsAllowlist';
  if (!selector.allowsMcpServer(serverName)) return 'mcpBlockedByServerSelector';
  return undefined;
}

/** Plugin tools with the MCP server only an MCP binding can prove. */
function desktopToolServers(
  capabilities: AgentHostTurnCapabilityView | undefined,
): readonly LocalTurnToolWithServer[] {
  if (!capabilities) return [];
  const bindings = new Map(
    capabilities.runtimeToolBindings.map((binding) => [binding.tool, binding]),
  );
  return capabilities.runtimeTools.map((tool) => {
    const binding = bindings.get(tool);
    return binding?.kind === 'mcp' ? { tool, serverName: binding.source } : { tool };
  });
}

/**
 * V2-owned final catalog policy used by the local AgentRuntime extension.
 * Product domains provide raw tools only; model gates, MCP disclosure and the
 * prompt hint are decided here from the frozen turn/model facts.
 */
/**
 * Re-derives the conversation's receipts from the Turn's own history, so a
 * restarted process opens the gate for the Skills the model still holds. A
 * Turn assembled without history carries nothing to restore.
 *
 * A Turn with no gated tool reads no receipt at all, so it writes none either:
 * a Host whose catalog holds no on-demand namespaced tool — the cloud harness
 * server — shares one process-wide store across every session, and restoring
 * unconditionally grew it for a gate that never runs.
 */
function restoreTurnSkillReceipts(
  input: BuildLocalTurnToolCatalogInput,
  nativeTools: readonly RuntimeTool[],
): void {
  if (input.history === undefined) return;
  if (!nativeTools.some(isManagedTool)) return;
  restoreManagedSkillReceiptsFromHistory(input.skillReceipts, {
    sessionId: input.sessionId,
    messages: input.history,
    ...(input.logger ? { logger: input.logger } : {}),
  });
}

export function buildLocalTurnToolCatalog(
  rawInput: BuildLocalTurnToolCatalogInput,
): LocalTurnToolCatalog {
  const inventory = filterLocalTurnCapabilityInventory(rawInput);
  logAgentToolSelectorSummary(rawInput, inventory.selectorSummary);
  const shaped = shapeCoordinatorTools(rawInput.agentProfile, inventory, {
    hostMavisSplit: typeof rawInput.sources.catalog?.ptcMavisTools === 'function',
  });
  const coordinator = isTrustedCoordinator(rawInput.agentProfile);
  const disabledSkillNames = rawInput.sources.disabledBuiltinSkillNames;
  const enabledNativeTools = withoutDisabledSkillTools(
    shaped.nativeTools,
    coordinator,
    disabledSkillNames,
  );
  // Before the gate reads the store, which a restart emptied while the
  // conversation still holds the Skill bodies that justify these receipts.
  restoreTurnSkillReceipts(rawInput, enabledNativeTools);
  return assembleTurnToolCatalog(
    rawInput.history ? { ...rawInput, history: [] } : rawInput,
    inventory,
    { mcpEntries: shaped.mcpEntries, coordinator, disabledSkillNames, enabledNativeTools },
  );
}

function assembleTurnToolCatalog(
  input: BuildLocalTurnToolCatalogInput,
  inventory: ReturnType<typeof filterLocalTurnCapabilityInventory>,
  shaped: {
    readonly mcpEntries: ReturnType<typeof shapeCoordinatorTools>['mcpEntries'];
    readonly coordinator: boolean;
    readonly disabledSkillNames: BuildLocalTurnToolCatalogInput['sources']['disabledBuiltinSkillNames'];
    readonly enabledNativeTools: readonly RuntimeTool[];
  },
): LocalTurnToolCatalog {
  const options = withoutOverriddenCatalog(
    resolveMcpDisclosureOptions(input.config, input.env),
    input.remindersOff,
  );
  // Decided before disclosure: it picks the call wording and the deferral threshold
  // (PTC Turns keep `thresholdPct`; non-PTC Turns use `deferBudgetTokens`).
  const ptc = isPtcTurnEnabled(input.ptcEnabled === true);
  const excludedNames = getSuppressedToolNamesForModelCapabilities(input.modelCapabilities);
  const { mcpEntries, coordinator, disabledSkillNames, enabledNativeTools } = shaped;
  // Gated before disclosure, so run_code's trusted set and the mcp_invoke
  // registry both hold the wrapped objects and no path reaches the raw impl.
  const nativeTools = withManagedSkillTools(
    withoutUnboundAdvisor(enabledNativeTools, input.advisorBound === true),
    managedSkillToolsDeps({ ...input, coordinator, disabledSkillNames }, ptc),
  );
  const { threadGoalTools } = inventory;
  const model = input.llmModel;
  const tools = [
    ...nativeTools,
    ...mcpEntries.map(({ tool }) => tool),
    ...createInlineHostGateway(input),
    ...threadGoalTools,
  ];

  if (excludedNames.size > 0) {
    input.emitDiagnostic?.('mcp.tools_suppressed_by_model_capability', {
      sessionId: input.sessionId,
      suppressedToolNames: [...excludedNames],
      supportImage: input.modelCapabilities?.support_image === true,
      supportVideo: input.modelCapabilities?.support_video === true,
    });
  }
  const desktopCapabilities = inventory.desktopCapabilities;
  const toolSearch = toolSearchTurnWiring(input, options, ptc);
  const merged = mergeAgentHostTurnCapabilities({
    tools,
    mcpEntries,
    model,
    options,
    effectivePluginSkills: input.effectivePluginSkills ?? [],
    surface: input.agentProfile?.surface ?? 'interactive',
    ...(input.hostCapabilityRegistry
      ? { hostCapabilityRegistry: input.hostCapabilityRegistry }
      : {}),
    ...(input.userText !== undefined ? { userText: input.userText } : {}),
    hostCapabilityNeedsTools: input.hostCapabilityNeedsTools === true,
    computerUseGrantable: input.computerUseGrantable === true,
    operatorToolsBlocked: input.operatorToolsBlocked === true,
    ...(desktopCapabilities ? { capabilities: desktopCapabilities } : {}),
    ...(ptc ? { ptc: true, ptcDataTypes: ptcToolSearchDataTypes(nativeTools) } : {}),
    ...pluginAgentRosterField(input.remindersOff),
    disabledSkillNames,
    metricsClient: input.metricsClient,
    ...toolSearch.mergeInput,
  });
  toolSearch.settle(merged, model);
  // When a Plugin declares an App, Attribution wraps bash (App calls go through
  // it); the wrapper runs the same native implementation, so it is the native
  // tool run_code lists and must keep its builtin evidence and data type.
  const trustedNativeTools = merged.attributed
    ? nativeTools.map((tool) => merged.attributed?.get(tool) ?? tool)
    : nativeTools;
  const rules = input.sources.catalog;
  const catalog = resolvedTurnCatalog(merged.tools, ptc, {
    trustedNativeTools,
    input,
    coordinator,
    rules,
    gates: {
      isSaveScriptAllowedByTurn: (candidate) =>
        isReadyTurnToolAllowed({
          tool: candidate,
          source: 'builtin',
          options: {},
          excludedNames,
          cuRuntimeAvailable: input.sources.cuRuntimeAvailable,
          requiresComputerUseRuntime: rules?.requiresComputerUseRuntime,
          delegationAuthority: rules?.delegationAuthority,
          selector: inventory.selector,
          profile: input.agentProfile,
        }),
    },
  });
  const finalTools = withTurnPluginAgentRoster(catalog.tools, merged.pluginAgentRoster);
  return {
    tools: finalTools,
    gatedNativeTools: nativeTools,
    userPromptPrefix: renderUserPromptPrefix(
      [
        merged.reminder,
        catalog.reminder,
        ...hostPromptBlocks(input.promptBlocks, {
          tools: finalTools,
          childTools: catalog.childTools,
        }),
        // Tool changes within the prefix window: announced here, appended to history.
        input.commitWindow === false
          ? undefined
          : readToolSearchTurnFacts(merged.tools)?.windowUpdate,
      ]
        .filter(Boolean)
        .join('\n\n'),
      merged.plan,
      options,
      { ptc, builtinToolNames: deferredBuiltinToolNames(merged.plan) },
    ),
  };
}

function hostPromptBlocks(
  promptBlocks: HostPromptBlocks | undefined,
  catalog: Parameters<HostPromptBlocks>[0],
): readonly string[] {
  return promptBlocks?.({ tools: catalog.tools, childTools: catalog.childTools }) ?? [];
}

/**
 * A development prompt override that leaves `deferred-tool-catalog` out sends
 * neither the catalog nor the per-turn hint that replaces it; deferral itself
 * and `tool_search` stay as configured.
 */
function withoutOverriddenCatalog(
  options: McpDisclosureOptions,
  remindersOff: readonly string[] | undefined,
): McpDisclosureOptions {
  if (!remindersOff?.includes('deferred-tool-catalog')) return options;
  return { ...options, catalog: false, systemHint: false };
}

/** A development prompt override that leaves the roster out drops it. */
function pluginAgentRosterField(remindersOff: readonly string[] | undefined): {
  readonly pluginAgentRoster?: false;
} {
  return remindersOff?.includes(PLUGIN_AGENTS_REMINDER_ID) ? { pluginAgentRoster: false } : {};
}

/** Native tools that load on demand and survived this Turn's capability filters. */
function deferredBuiltinToolNames(
  plan: ReturnType<typeof mergeAgentHostTurnCapabilities>['plan'],
): string[] {
  if (!plan.deferred) return [];
  return [...plan.deferredRegistry.values()]
    .filter((tool) => tool.def.loading === 'on_demand' && tool.source === undefined)
    .map((tool) => tool.def.name);
}

/**
 * Joins the plugin reminder with the MCP tool-search hint when it applies. On
 * a PTC Turn the hint names the run_code call form, because there the hidden
 * tools are run_code children and mcp_invoke does not route them. The hint
 * names this Turn's on-demand built-ins so the model knows they exist.
 *
 * `tool_search` stays registered for a stable tool list, but with an empty
 * index every search misses, so the hint would only invite those wasted calls;
 * the catalog, inserted into every request, announces deferred tools instead of the per-turn hint.
 */
function renderUserPromptPrefix(
  reminder: string | undefined,
  plan: McpDisclosurePlan,
  options: McpDisclosureOptions,
  hintOptions: Parameters<typeof renderMcpToolSearchHintBlock>[0],
): string {
  const hint =
    options.systemHint && plan.deferred && plan.deferredRegistry.size > 0 && !options.catalog;
  return [reminder, hint ? renderMcpToolSearchHintBlock(hintOptions) : '']
    .filter(Boolean)
    .join('\n\n');
}

/**
 * One line per catalog build for an Agent with a `tools` allowlist, so a
 * Session can show whether its MCP tools (`isAgentSelectorMcpToolName`)
 * reached the model and which selector removed the rest. Counts only: no tool
 * names or arguments.
 */
function logAgentToolSelectorSummary(
  input: Pick<
    BuildLocalTurnToolCatalogInput,
    'sessionId' | 'turnId' | 'agentName' | 'agentProfile' | 'logger'
  >,
  summary: LocalAgentToolSelectorSummary | undefined,
): void {
  if (!summary) return;
  const profile = input.agentProfile;
  try {
    input.logger?.info?.(
      {
        event: 'agent_tool_selector_summary',
        session_id: input.sessionId,
        ...(input.turnId ? { turn_id: input.turnId } : {}),
        ...(input.agentName ? { agent_name: input.agentName } : {}),
        ...(profile?.canonicalRole ? { canonical_role: profile.canonicalRole } : {}),
        trusted_builtin: profile?.trustedBuiltin === true,
        surface: profile?.surface ?? 'interactive',
        tools_allowlist_size: summary.toolsAllowlistSize,
        tools_allowlist_scope: summary.toolsAllowlistScope,
        ...(summary.frozenSelectorVersion === undefined
          ? {}
          : { frozen_selector_version: summary.frozenSelectorVersion }),
        mcp_total: summary.mcpTotal,
        mcp_kept: summary.mcpKept,
        mcp_blocked_by_server_selector: summary.mcpBlockedByServerSelector,
        mcp_blocked_by_disallowed: summary.mcpBlockedByDisallowed,
        mcp_blocked_by_tools_allowlist: summary.mcpBlockedByToolsAllowlist,
        plugin_app_total: summary.pluginAppTotal,
        plugin_app_kept: summary.pluginAppKept,
      },
      '[local-runtime-v2] agent tool selector summary',
    );
  } catch {
    // Diagnostics must not affect the Turn.
  }
}

function createInlineHostGateway(input: BuildLocalTurnToolCatalogInput): readonly RuntimeTool[] {
  return reservesInlineGateway(input) ? [createMcpInvokeTool(new Map())] : [];
}

/** Preserve Desktop's gateway; CLI and its children add it only for real refs/deferred tools. */
function reservesInlineGateway(
  input: Pick<BuildLocalTurnToolCatalogInput, 'hostCapabilityRegistry' | 'agentProfile'>,
): boolean {
  if (input.hostCapabilityRegistry === undefined) return false;
  // A coordinator lists one tool catalog on Desktop and TUI (Bunny P0 section 6): the
  // CLI keeps its gateway, and an unroutable call answers with mcp_invoke's own error.
  if (isTrustedCoordinator(input.agentProfile)) return true;
  return input.hostCapabilityRegistry.reserveInlineGateway !== false;
}

function isReadyTurnToolAllowed(input: {
  readonly tool: RuntimeTool;
  readonly source: RuntimeToolSource;
  readonly options: LocalTurnToolKeepOptions;
  readonly excludedNames: ReadonlySet<string>;
  readonly cuRuntimeAvailable: boolean;
  readonly requiresComputerUseRuntime: HostToolCatalogRules['requiresComputerUseRuntime'];
  readonly delegationAuthority: HostToolCatalogRules['delegationAuthority'];
  readonly selector: LocalAgentCapabilitySelector;
  readonly profile: LocalTurnAgentProfileFacts | undefined;
}): boolean {
  if (
    !isAgentAuthorityToolAllowed(
      input.profile,
      input.tool.def.name,
      input.source,
      input.delegationAuthority,
    )
  )
    return false;
  if (input.excludedNames.has(input.tool.def.name)) return false;
  if (!isComputerToolAvailable(input)) return false;
  if (
    !input.selector.allowsTool(input.tool.def.name, input.options.selectorAlias, {
      featureOwned: isAllowlistExempt(input.profile, input.tool.def.name, input.source),
      pluginTool: input.options.pluginTool === true,
    })
  )
    return false;
  if (!isMcpServerAllowed(input.selector, input.tool.def.name, input.options.serverName))
    return false;
  if (!input.profile) return !INTERACTIVE_HOST_AUTHORING_TOOL_NAMES.has(input.tool.def.name);
  return isProfileToolAllowed(input.profile, input.tool, input.source);
}

function isThreadGoalToolNameAdmitted(
  profile: LocalTurnAgentProfileFacts | undefined,
  selector: LocalAgentCapabilitySelector,
  name: string,
): boolean {
  if (
    profile?.surface === 'task-child' ||
    isCanonicalBuiltinTurn(profile?.canonicalRole, profile?.trustedBuiltin)
  ) {
    return false;
  }
  if (!isAgentAuthorityToolAllowed(profile, name, 'builtin')) return false;
  if (
    !selector.allowsTool(name, undefined, {
      featureOwned: isAllowlistExempt(profile, name, 'builtin'),
      pluginTool: false,
    })
  ) {
    return false;
  }
  if (!profile) return !INTERACTIVE_HOST_AUTHORING_TOOL_NAMES.has(name);
  return isProfileCapabilityEnabled(profile.capabilityCeiling, name, 'builtin');
}

/**
 * Evaluates which Thread Goal tool names are admitted under the same profile,
 * authority, capability-ceiling and `tools`/`disallowedTools` selector rules
 * that `filterLocalTurnCapabilityInventory` applies to `threadGoalTools`.
 */
export function filterAdmittedThreadGoalToolNames(
  profile: LocalTurnAgentProfileFacts | undefined,
  candidateNames: readonly string[],
): string[] {
  const selector = createLocalAgentCapabilitySelector(
    profile?.configSelection,
    profile?.toolsAllowlistScope,
  );
  return candidateNames.filter((name) => isThreadGoalToolNameAdmitted(profile, selector, name));
}

/**
 * Builtin `web_search` (native or Matrix) is owned by `features.webSearch` on a
 * trusted builtin role, whose `agent.md` `tools` can only name native tools.
 * Custom and Plugin Agents may name `web_search` in `tools`, so their
 * allowlist still decides it.
 */
function isFeatureOwnedBuiltinTool(
  profile: LocalTurnAgentProfileFacts | undefined,
  name: string,
  source: RuntimeToolSource,
): boolean {
  return (
    profile?.trustedBuiltin === true &&
    name === 'web_search' &&
    (source === 'builtin' || source === 'builtin-matrix')
  );
}

/**
 * The advisor is the user's choice for the conversation: on any surface but a task child, an
 * Agent's `tools` allowlist and its capability tools do not drop it (`disallowedTools` still
 * does). A task child gets it only when its own definition names it.
 */
function isUserSelectedBuiltinTool(
  profile: LocalTurnAgentProfileFacts | undefined,
  name: string,
  source: RuntimeToolSource,
): boolean {
  return name === ADVISOR_TOOL_NAME && source === 'builtin' && profile?.surface !== 'task-child';
}

const INTERACTIVE_HOST_AUTHORING_TOOL_NAMES = new Set(['miniapp', 'extension']);

function isInteractiveHostAuthoringTool(
  profile: LocalTurnAgentProfileFacts | undefined,
  name: string,
): boolean {
  return INTERACTIVE_HOST_AUTHORING_TOOL_NAMES.has(name) && profile?.surface === 'interactive';
}

/** Tools an Agent's `tools` allowlist cannot name away; only `disallowedTools` applies to them. */
function isAllowlistExempt(
  profile: LocalTurnAgentProfileFacts | undefined,
  name: string,
  source: RuntimeToolSource,
): boolean {
  return (
    isFeatureOwnedBuiltinTool(profile, name, source) ||
    isUserSelectedBuiltinTool(profile, name, source)
  );
}

function isComputerToolAvailable(input: {
  readonly tool: RuntimeTool;
  readonly cuRuntimeAvailable: boolean;
  readonly requiresComputerUseRuntime: HostToolCatalogRules['requiresComputerUseRuntime'];
}): boolean {
  return input.cuRuntimeAvailable || input.requiresComputerUseRuntime?.(input.tool) !== true;
}

/** `mcpServers` applies to MCP tools only; without a server it fails closed. */
function isMcpServerAllowed(
  selector: LocalAgentCapabilitySelector,
  name: string,
  serverName: string | undefined,
): boolean {
  return !isAgentSelectorMcpToolName(name) || selector.allowsMcpServer(serverName);
}

function isDisallowedOnTaskChild(profile: LocalTurnAgentProfileFacts, toolName: string): boolean {
  if (profile.surface !== 'task-child') return false;
  if (TASK_CHILD_BLOCKED_TOOL_NAMES.has(toolName)) return true;
  if (
    TASK_CHILD_EXPLICIT_TOOL_NAMES.has(toolName) &&
    !selectsToolExplicitly(profile.configSelection, toolName)
  ) {
    return true;
  }
  return isBuiltinSubagentTaskChild(profile) && MAVIS_CAPABILITY_TOOL_NAMES.includes(toolName);
}

function isBlockedHostAuthoringSurface(
  profile: LocalTurnAgentProfileFacts,
  tool: RuntimeTool,
): boolean {
  const toolName = tool.def.name;
  if (!INTERACTIVE_HOST_AUTHORING_TOOL_NAMES.has(toolName) || profile.surface === 'interactive') {
    return false;
  }
  // Only the inline CLI-refusal stub (`loading: 'default'`) is kept for a CLI coordinator;
  // real on-demand Desktop authoring tools never cross onto CLI or task-child surfaces.
  return !(keepsCoordinatorCliTool(profile, toolName) && tool.def.loading !== 'on_demand');
}

function isProfileToolAllowed(
  profile: LocalTurnAgentProfileFacts,
  tool: RuntimeTool,
  source: RuntimeToolSource,
): boolean {
  const name = tool.def.name;
  if (isBlockedHostAuthoringSurface(profile, tool) || isDisallowedOnTaskChild(profile, name)) {
    return false;
  }
  if (
    keepsCoordinatorCliTool(profile, name) ||
    isUserSelectedBuiltinTool(profile, name, source) ||
    isInteractiveHostAuthoringTool(profile, name)
  ) {
    return true;
  }
  return isProfileCapabilityEnabled(profile.capabilityCeiling, name, source);
}

function filterDesktopCapabilities(
  capabilities: AgentHostTurnCapabilityView | undefined,
  keep: (
    tool: RuntimeTool,
    source: RuntimeToolSource,
    options?: LocalTurnToolKeepOptions,
  ) => boolean,
): AgentHostTurnCapabilityView | undefined {
  if (!capabilities) return undefined;
  // Plugin tools are outside a native `tools` list (`isAgentSelectorMcpToolName`):
  // App tools follow `disallowedTools` only, and `mcp__*` tools follow
  // `mcpServers` like every MCP tool, whose server only an MCP binding can prove.
  const bindings = capabilities.runtimeToolBindings.filter((binding) =>
    keep(binding.tool, 'configured', {
      pluginTool: true,
      ...(binding.kind === 'mcp' ? { serverName: binding.source } : {}),
    }),
  );
  const allowedBindingTools = new Set(bindings.map((binding) => binding.tool));
  const allBindingTools = new Set(capabilities.runtimeToolBindings.map((binding) => binding.tool));
  return {
    ...capabilities,
    runtimeToolBindings: bindings,
    runtimeTools: capabilities.runtimeTools.filter((tool) => {
      if (allBindingTools.has(tool)) return allowedBindingTools.has(tool);
      // Older/third-party capability providers can expose a direct RuntimeTool
      // without an owner binding. Keep that existing inventory under normal
      // gates. Without server provenance, an `mcp__*` tool cannot be proven to
      // belong to an allowed server, so a declared `mcpServers` fails it closed
      // (`isMcpServerAllowed`).
      return keep(tool, 'configured', { pluginTool: true });
    }),
  };
}

/**
 * SessionSend is a sub-command of the composite `mavis` Tool, so it cannot be
 * removed from the catalog on its own. A builtin SubAgent running as a task
 * child therefore loses the whole `mavis` Tool. The Agent profile resolver
 * already forces `features.mavis` off for this surface; repeating the rule on
 * the final catalog keeps it fail closed if raw sources or assembly order ever
 * change. Custom Agents and direct/root builtin Sessions are untouched.
 */
function isBuiltinSubagentTaskChild(profile: LocalTurnAgentProfileFacts): boolean {
  return (
    profile.surface === 'task-child' &&
    isCanonicalBuiltinTurn(profile.canonicalRole, profile.trustedBuiltin)
  );
}

// A task child's reply is not shown as a conversation, so it gets no GenUI cards either.
const TASK_CHILD_BLOCKED_TOOL_NAMES = new Set([
  ...DELEGATION_TOOL_NAMES,
  'todowrite',
  'ask_user',
  'show_widget',
]);
/**
 * A task child gets these only when its own Agent definition names them in `tools`; an Agent
 * without a `tools` list does not. The other capability gates still apply on top.
 */
const TASK_CHILD_EXPLICIT_TOOL_NAMES = new Set<string>([ADVISOR_TOOL_NAME]);
const BUILTIN_NATIVE_TOOL_NAMES = new Set<string>(AGENT_BUILTIN_TOOL_IDS);
const BUILTIN_MCP_TOOL_NAMES = new Set<string>(AGENT_BUILTIN_MCP_TOOL_IDS);

function selectsToolExplicitly(
  selection: LocalTurnAgentProfileFacts['configSelection'],
  name: string,
): boolean {
  const target = normalizedSelectorName(name);
  return selection?.tools?.some((entry) => normalizedSelectorName(entry) === target) === true;
}

function withoutDisabledSkillTools(
  tools: readonly RuntimeTool[],
  coordinator: boolean,
  disabledSkillNames: readonly string[] | undefined,
): readonly RuntimeTool[] {
  if (!disabledSkillNames?.length) return tools;
  return tools.filter(
    (tool) =>
      !isNamespacedOnDemandToolDisabledBySkills(tool.def, {
        coordinator,
        disabledSkillNames,
      }),
  );
}

/**
 * The advisor tool is in the raw inventory of every Turn so Task capture can freeze it, but a
 * Turn offers it only when its preparation bound an advisor model.
 */
function withoutUnboundAdvisor(
  tools: readonly RuntimeTool[],
  advisorBound: boolean,
): readonly RuntimeTool[] {
  if (advisorBound) return tools;
  return tools.filter((tool) => tool.def.name !== ADVISOR_TOOL_NAME);
}

/**
 * Whether a builtin native tool with this name passes the same Agent and surface gates
 * `filterLocalTurnCapabilityInventory` applies to the Turn's inventory. Preparation uses it to
 * decide, before assembly, whether this Turn will offer the tool.
 */
export function isLocalTurnBuiltinToolAllowed(
  name: string,
  agentProfile: LocalTurnAgentProfileFacts | undefined,
): boolean {
  const probe: RuntimeTool = {
    // Only the name and source are gated; the probe never reaches a model or runs.
    def: { name, description: '', schema: {} as RuntimeTool['def']['schema'] },
    impl: {
      execute: () => Promise.reject(new Error('Capability probe tools are never executed.')),
    },
    source: 'builtin',
  };
  return (
    filterLocalTurnCapabilityInventory({
      sources: {
        nativeTools: [probe],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      ...(agentProfile ? { agentProfile } : {}),
    }).nativeTools.length > 0
  );
}

function isProfileCapabilityEnabled(
  ceiling: LocalAgentCapabilityCeiling,
  toolName: string,
  source: RuntimeToolSource,
): boolean {
  if (!isFeatureEnabled(ceiling, toolName)) return false;
  if (source === 'builtin' && ceiling.tools && BUILTIN_NATIVE_TOOL_NAMES.has(toolName)) {
    return ceiling.tools.includes(toolName as (typeof ceiling.tools)[number]);
  }
  if (source === 'builtin-matrix' && ceiling.builtinTools && BUILTIN_MCP_TOOL_NAMES.has(toolName)) {
    return ceiling.builtinTools.includes(toolName as (typeof ceiling.builtinTools)[number]);
  }
  return true;
}

function isFeatureEnabled(ceiling: LocalAgentCapabilityCeiling, toolName: string): boolean {
  if (MAVIS_CAPABILITY_TOOL_NAMES.includes(toolName)) return ceiling.features.mavis;
  if (DELEGATION_TOOL_NAMES.has(toolName)) return ceiling.features.delegation;
  if (toolName === 'web_search') return ceiling.features.webSearch;
  return true;
}
