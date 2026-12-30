import type { RuntimeTool } from '@mavis/agent-core/tools';
import {
  isAdvisorCallTimeoutMs,
  isAdvisorReviewIntervalMs,
} from '@mavis/shared/advisor-call';
import type { ModelContextAssemblyCtx } from '@mavis/agent-runtime';
import type { IModelCapabilities } from '@mavis/protocol';
import type { ResolvedAgentCapabilities } from '@mavis/config';
import {
  AGENT_PROFILE_COORDINATION_KEY,
  readAgentCoordinationConfig,
  type AgentCoordinationConfig,
} from '@mavis/shared/agent-coordination';

import type { ResolvedAdvisorModel } from '../preparation/contracts.js';
import { readPromptOverrideTurnFacts } from '../preparation/prompt-override-turn-fields.js';
import {
  filterAdmittedThreadGoalToolNames,
  type LocalTurnAgentProfileFacts,
} from './local-turn-tool-catalog.js';
import type { AgentHostTurnCapabilityView } from './turn-capability-lifecycle.js';

export interface LocalTurnToolCatalogSource {
  build(
    input: LocalTurnToolCatalogBuildInput,
    /** The conversation's history as this Turn sees it; see `BuildLocalTurnToolCatalogInput`. */
    history?: readonly unknown[],
  ): Promise<{
    readonly tools: readonly RuntimeTool[];
    readonly gatedNativeTools: readonly RuntimeTool[];
    readonly userPromptPrefix: string;
  }>;
}

export interface LocalTurnToolCatalogBuildInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly agentName: string;
  readonly resourceAgentName: string;
  readonly builtinCapabilities?: ResolvedAgentCapabilities;
  readonly computerUseActive: boolean;
  /**
   * The Host requires a host-capability Plugin (Computer Use) to have its host tools in this Turn
   * before its Skill counts as usable. Set by the Host only for a coordinator's own Sessions and the
   * tasks it assigned; absent keeps the Skill-alone rule every other Session had.
   */
  readonly hostCapabilityNeedsTools?: boolean;
  /**
   * With `hostCapabilityNeedsTools`: this Turn's user message granted Computer Use to a task the
   * Session dispatches. Changes only the @Plugin reminder wording, never the tools.
   */
  readonly computerUseGrantable?: boolean;
  /**
   * A trusted coordinator profile that blocks operator tools (Bunny): its own Turns never own
   * Browser tools, so a Browser Use Plugin reference is answered with the delegation line.
   */
  readonly operatorToolsBlocked?: boolean;
  readonly workspaceDir: string;
  /** The Session runs in the default workspace; project hooks and PTC scripts skip it. */
  readonly isDefaultWorkspace?: boolean;
  readonly llmModel: {
    readonly provider: string;
    readonly id: string;
    readonly contextWindow: number;
  };
  readonly modelCapabilities?: IModelCapabilities;
  readonly effectivePluginSkills: readonly {
    readonly pluginName: string;
    readonly name: string;
  }[];
  readonly userText?: string;
  readonly agentProfile?: LocalTurnAgentProfileFacts;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly ptcEnabled?: boolean;
  /** The prepared Turn bound an advisor model; see `LocalTurnPreparation.advisor`. */
  readonly advisorBound?: boolean;
  /** The Session has no history yet: the Agent's `skills` are preloaded on this Turn. */
  readonly sessionFirstTurn?: boolean;
  /**
   * Reminder sources a development prompt override leaves out of this Turn; the
   * catalog reads `deferred-tool-catalog` and `plugin-agents`.
   */
  readonly remindersOff?: readonly string[];
  /**
   * This assembly's result is delivered as a user message, so a prefix it
   * renders reaches the model. False for the model-context assembly a manual
   * compaction runs, whose `userPromptPrefix` is discarded.
   */
  readonly sendsUserMessage: boolean;
  /** False: no notice of this catalog reaches the model (`BuildLocalTurnToolCatalogInput.commitWindow`). */
  readonly commitWindow?: boolean;
}

export function createLocalTurnToolCatalogInput(
  context: ModelContextAssemblyCtx,
  desktopCapabilities?: AgentHostTurnCapabilityView,
  /** See `LocalTurnToolCatalogBuildInput.sendsUserMessage`; a Turn states it on its context. */
  sendsUserMessage = true,
): LocalTurnToolCatalogBuildInput {
  const modelCapabilities = readModelCapabilities(context.model);
  const builtinCapabilities = readBuiltinCapabilities(context.agentConfig);
  const agentProfile = readAgentProfile(context.agentConfig);
  return {
    sessionId: context.sessionId,
    turnId: context.turnId,
    agentName: context.agentName,
    resourceAgentName: readString(context.agentConfig, 'resourceAgentName') ?? context.agentName,
    ...(builtinCapabilities ? { builtinCapabilities } : {}),
    ...readComputerUseCatalogFlags(context.agentConfig),
    workspaceDir: context.workspaceDir,
    llmModel: readResolvedModel(context.model),
    effectivePluginSkills: readEffectivePluginSkills(context.agentConfig),
    ...(context.userInput ? { userText: context.userInput.text } : {}),
    ...readTurnBindings(context.agentConfig),
    ...(modelCapabilities ? { modelCapabilities } : {}),
    ...(agentProfile ? { agentProfile } : {}),
    ...(desktopCapabilities ? { desktopCapabilities } : {}),
    ...(context.history.length === 0 ? { sessionFirstTurn: true } : {}),
    sendsUserMessage,
  };
}

function readComputerUseCatalogFlags(
  agentConfig: Readonly<Record<string, unknown>>,
): Pick<
  LocalTurnToolCatalogBuildInput,
  'computerUseActive' | 'hostCapabilityNeedsTools' | 'computerUseGrantable' | 'operatorToolsBlocked'
> {
  return {
    computerUseActive: agentConfig.computerUseActive === true,
    ...(agentConfig.hostCapabilityNeedsTools === true ? { hostCapabilityNeedsTools: true } : {}),
    ...(agentConfig.computerUseGrantable === true ? { computerUseGrantable: true } : {}),
    ...(agentConfig.operatorToolsBlocked === true ? { operatorToolsBlocked: true } : {}),
  };
}

/** Frozen per-Turn facts of the built AgentConfig that decide what this catalog offers. */
function readTurnBindings(
  agentConfig: Readonly<Record<string, unknown>>,
): Pick<
  LocalTurnToolCatalogBuildInput,
  'ptcEnabled' | 'advisorBound' | 'commitWindow' | 'remindersOff'
> {
  const remindersOff = [...readPromptOverrideTurnFacts(agentConfig).remindersOff];
  return {
    // The Session mode alone: the prompt prefix must not change with what started the Turn.
    ...(agentConfig.ptc_enabled === true ? { ptcEnabled: true } : {}),
    ...(readAdvisorToolBinding(agentConfig.advisor) ? { advisorBound: true } : {}),
    // A lightweight root sends no tools, so no Tool Search notice has anything to explain.
    ...(agentConfig.lightweightRoot === true ? { commitWindow: false } : {}),
    ...(agentConfig.isDefaultWorkspace === true ? { isDefaultWorkspace: true } : {}),
    ...(remindersOff.length > 0 ? { remindersOff } : {}),
  };
}

function readEffectivePluginSkills(
  agentConfig: Readonly<Record<string, unknown>>,
): readonly { readonly pluginName: string; readonly name: string }[] {
  const value = agentConfig.desktopPluginSkills;
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const pluginName = Reflect.get(entry, 'pluginName');
    const name = Reflect.get(entry, 'name');
    return typeof pluginName === 'string' && typeof name === 'string' ? [{ pluginName, name }] : [];
  });
}

function readBuiltinCapabilities(
  agentConfig: Readonly<Record<string, unknown>>,
): ResolvedAgentCapabilities | undefined {
  const value = agentConfig.builtinCapabilities;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as ResolvedAgentCapabilities)
    : undefined;
}

/** True when a built AgentConfig enables PTC for the Turn (the catalog's one PTC switch). */
export function isPtcEnabledInAgentConfig(agentConfig: unknown): boolean {
  return (
    typeof agentConfig === 'object' &&
    agentConfig !== null &&
    !Array.isArray(agentConfig) &&
    (agentConfig as Readonly<Record<string, unknown>>).ptc_enabled === true
  );
}

/**
 * Resolves which Thread Goal tool names (`get_goal`, `update_goal`) this Turn's
 * AgentConfig admits, sharing the exact profile and selector gates of the catalog.
 */
export function resolveAdmittedThreadGoalToolNames(
  agentConfig: unknown,
  candidateNames: readonly string[],
): string[] {
  const record =
    typeof agentConfig === 'object' && agentConfig !== null && !Array.isArray(agentConfig)
      ? (agentConfig as Readonly<Record<string, unknown>>)
      : {};
  if (record.lightweightRoot === true) return [];
  return filterAdmittedThreadGoalToolNames(readAgentProfile(record), candidateNames);
}

/** The Agent profile facts the tool catalog gates on, read from a built AgentConfig. */
export function readAgentProfile(
  config: Readonly<Record<string, unknown>>,
): LocalTurnAgentProfileFacts | undefined {
  const ceiling = readRecord(config.capability_ceiling);
  const features = readRecord(ceiling.features);
  if (!hasValidCapabilityCeiling(ceiling, features)) return undefined;
  const profile = readRecord(config.agent_profile);
  const { trustedBuiltin, canonicalViewName, coordination } =
    readTrustedBuiltinAgentProfileIdentity(profile);
  const configSelection = readConfigSelection(profile);
  return {
    capabilityCeiling: toCapabilityCeiling(ceiling, features),
    ...agentProfileResourceFacts(profile),
    ...agentProfileIdentityFacts(profile, canonicalViewName, trustedBuiltin),
    trustedBuiltin,
    ...(coordination ? { coordination } : {}),
    ...agentProfileMemoryFacts(profile),
    ...(configSelection ? { configSelection } : {}),
  };
}

function agentProfileResourceFacts(
  profile: Readonly<Record<string, unknown>>,
): Pick<
  LocalTurnAgentProfileFacts,
  'excludeAgentResources' | 'skipAgentResolution' | 'expectedAgentInstanceId'
> {
  const expectedAgentInstanceId = readString(profile, 'expected_agent_instance_id');
  return {
    ...(profile.exclude_agent_resources === true ? { excludeAgentResources: true } : {}),
    ...(profile.skip_agent_resolution === true ? { skipAgentResolution: true } : {}),
    ...(expectedAgentInstanceId ? { expectedAgentInstanceId } : {}),
  };
}

function agentProfileIdentityFacts(
  profile: Readonly<Record<string, unknown>>,
  canonicalViewName: string | undefined,
  trustedBuiltin: boolean,
): Pick<LocalTurnAgentProfileFacts, 'canonicalRole' | 'surface'> {
  let surface: LocalTurnAgentProfileFacts['surface'] = 'interactive';
  if (profile.surface === 'task-child') surface = 'task-child';
  else if (profile.surface === 'cli') surface = 'cli';
  return {
    ...(canonicalViewName && trustedBuiltin ? { canonicalRole: canonicalViewName } : {}),
    surface,
  };
}

function agentProfileMemoryFacts(
  profile: Readonly<Record<string, unknown>>,
): Pick<LocalTurnAgentProfileFacts, 'agentMemoryEnabled' | 'agentMemoryReadNames'> {
  const agentMemoryReadNames = readStringArray(profile, 'memory_read_agent_names');
  return {
    ...(typeof profile.memory_agent_scope_enabled === 'boolean'
      ? { agentMemoryEnabled: profile.memory_agent_scope_enabled }
      : {}),
    ...(agentMemoryReadNames ? { agentMemoryReadNames } : {}),
  };
}

function readConfigSelection(
  profile: Readonly<Record<string, unknown>>,
): NonNullable<LocalTurnAgentProfileFacts['configSelection']> | undefined {
  const source = readRecord(profile.config_selection);
  const selection = {
    ...optionalStringArray(source, 'tools'),
    ...optionalStringArray(source, 'disallowedTools'),
    ...optionalStringArray(source, 'mcpServers'),
    ...optionalStringArray(source, 'skills'),
    ...frozenSelectorVersion(source.frozenSelectorVersion),
  };
  return Object.keys(selection).length > 0 ? selection : undefined;
}

/** Diagnostics only: present when the profile was rendered from a Task snapshot. */
function frozenSelectorVersion(
  value: unknown,
): Pick<NonNullable<LocalTurnAgentProfileFacts['configSelection']>, 'frozenSelectorVersion'> {
  return value === 2 || value === 'legacy' ? { frozenSelectorVersion: value } : {};
}

function optionalStringArray(
  record: Readonly<Record<string, unknown>>,
  key: 'tools' | 'disallowedTools' | 'mcpServers' | 'skills',
): Partial<NonNullable<LocalTurnAgentProfileFacts['configSelection']>> {
  const value = record[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) return {};
  return { [key]: value.map((entry) => entry.trim()).filter(Boolean) };
}

function readStringArray(
  record: Readonly<Record<string, unknown>>,
  key: string,
): readonly string[] | undefined {
  const value = record[key];
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? value.map((entry) => entry.trim()).filter(Boolean)
    : undefined;
}

function hasValidCapabilityCeiling(
  ceiling: Readonly<Record<string, unknown>>,
  features: Readonly<Record<string, unknown>>,
): boolean {
  return (
    typeof ceiling.personaEnabled === 'boolean' &&
    typeof features.mavis === 'boolean' &&
    typeof features.delegation === 'boolean' &&
    typeof features.webSearch === 'boolean'
  );
}

export function readTrustedBuiltinAgentProfileIdentity(value: unknown): {
  readonly trustedBuiltin: boolean;
  readonly canonicalViewName?: string;
  /** Present only for a trusted built-in; any other owner reads as ordinary. */
  readonly coordination?: AgentCoordinationConfig;
} {
  const profile = readRecord(value);
  const canonicalViewName = readString(profile, 'canonical_view_name');
  const trustedBuiltin =
    typeof profile.trusted_builtin === 'boolean'
      ? profile.trusted_builtin
      : profile.creation_source === 'builtin' &&
        (profile.provenance_source === 'builtin' ||
          profile.provenance_source === 'legacy-read-through');
  const coordination = trustedBuiltin
    ? readAgentCoordinationConfig(profile[AGENT_PROFILE_COORDINATION_KEY])
    : undefined;
  return {
    trustedBuiltin,
    ...(canonicalViewName ? { canonicalViewName } : {}),
    ...(coordination ? { coordination } : {}),
  };
}

/** Coordinator capabilities frozen into this Turn's trusted Agent profile. */
export function readTrustedAgentCoordination(
  agentConfig: Readonly<Record<string, unknown>>,
): AgentCoordinationConfig | undefined {
  return readTrustedBuiltinAgentProfileIdentity(agentConfig.agent_profile).coordination;
}

function toCapabilityCeiling(
  ceiling: Readonly<Record<string, unknown>>,
  features: Readonly<Record<string, unknown>>,
): LocalTurnAgentProfileFacts['capabilityCeiling'] {
  return {
    personaEnabled: ceiling.personaEnabled as boolean,
    ...(Array.isArray(ceiling.tools) ? { tools: ceiling.tools as never } : {}),
    ...(Array.isArray(ceiling.builtinTools) ? { builtinTools: ceiling.builtinTools as never } : {}),
    ...(Array.isArray(ceiling.skills) ? { skills: ceiling.skills as never } : {}),
    features: {
      mavis: features.mavis as boolean,
      delegation: features.delegation as boolean,
      webSearch: features.webSearch as boolean,
    },
  };
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The secret-free advisor binding preparation put on the AgentConfig (see assembly-context.ts).
 * The one reader for it: the catalog offers the advisor tool, and the advisor extension adds its
 * guidance and captures the conversation, exactly when this returns a binding.
 */
export function readAdvisorBinding(value: unknown): ResolvedAdvisorModel | undefined {
  if (!isRecord(value)) return undefined;
  const {
    providerId,
    modelId,
    effort,
    contextWindow,
    maxOutputTokens,
    reviewEverySteps,
    reviewIntervalMs,
    timeoutMs,
  } = value;
  if (!isNonEmptyString(providerId) || !isNonEmptyString(modelId)) return undefined;
  if (!isPositiveNumber(contextWindow) || !isPositiveNumber(maxOutputTokens)) return undefined;
  return {
    providerId,
    modelId,
    ...(isNonEmptyString(effort) ? { effort } : {}),
    contextWindow,
    maxOutputTokens,
    ...(isPositiveSafeInteger(reviewEverySteps) ? { reviewEverySteps } : {}),
    ...(isAdvisorReviewIntervalMs(reviewIntervalMs) ? { reviewIntervalMs } : {}),
    ...(isAdvisorCallTimeoutMs(timeoutMs) ? { timeoutMs } : {}),
  };
}

/**
 * The binding of a Turn that offers the `advisor` tool: an advisor in tool mode. In proactive mode
 * (`reviewEverySteps` or `reviewIntervalMs`) the runtime consults the advisor itself and the main
 * model gets no tool and no guidance on calling it.
 */
export function readAdvisorToolBinding(value: unknown): ResolvedAdvisorModel | undefined {
  const binding = readAdvisorBinding(value);
  return binding && binding.reviewEverySteps === undefined && binding.reviewIntervalMs === undefined
    ? binding
    : undefined;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function readResolvedModel(model: Readonly<Record<string, unknown>>): {
  readonly provider: string;
  readonly id: string;
  readonly contextWindow: number;
} {
  const provider = readString(model, 'provider');
  const id = readString(model, 'model_id', 'modelId', 'id');
  const contextWindow = readPositiveNumber(model, 'context_window', 'contextWindow');
  if (!provider || !id || !contextWindow) {
    throw new Error(
      'Local tool assembly requires a resolved provider, model id, and context window.',
    );
  }
  return { provider, id, contextWindow };
}

function readModelCapabilities(
  model: Readonly<Record<string, unknown>>,
): IModelCapabilities | undefined {
  const value = model.capabilities;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as IModelCapabilities)
    : undefined;
}

function readString(
  record: Readonly<Record<string, unknown>>,
  ...keys: readonly string[]
): string | undefined {
  return keys
    .map((key) => record[key])
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
    ?.trim();
}

function readPositiveNumber(
  record: Readonly<Record<string, unknown>>,
  ...keys: readonly string[]
): number | undefined {
  return keys
    .map((key) => record[key])
    .find((value): value is number => typeof value === 'number' && value > 0);
}
