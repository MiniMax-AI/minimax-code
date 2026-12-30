/**
 * The AgentConfig a Turn preparation produces from its resolved facts. The
 * config builder resolves the facts; this file only shapes them.
 */
import {
  promptOverrideTurnFields,
  type AgentExecutionSnapshot,
  type AgentHostTurnCapabilityView,
  type ContextUsagePromptRange,
  type LocalAgentExecutionProfile,
  type LocalPromptSkillCatalogEntry,
  type LocalPromptSkillReader,
  type SessionContext,
  type SystemPromptMemoryFacts,
} from '@mavis/harness';
import type { ResolvedAgentCapabilities } from '@mavis/config';
import type { IAgentConfig } from '@mavis/protocol';
import { AGENT_PROFILE_COORDINATION_KEY } from '@mavis/shared/agent-coordination';
import type { LocalAgentModelOverride } from '../session-model-selection.js';
import { isCoordinatorProfile, trustedProfileCoordination } from './profile-coordination.js';
import type { SystemPromptOverrideFacts } from './prompt-override.js';
import { toPluginSkillRefs, toSkillRefs } from './skill-refs.js';

export interface AgentRuntimeFacts {
  readonly resourceAgentName: string;
  readonly builtinCapabilities: ResolvedAgentCapabilities;
  readonly builtinSkillNames?: readonly string[];
  readonly computerUseActive: boolean;
  readonly exposeComputerUseActive: boolean;
  /** The Session's tool call mode, read once while assembling this Turn. */
  readonly ptcEnabled: boolean;
  /**
   * A coordinator's own Session or a task it assigned: a Computer Use Plugin's Skill follows the
   * Turn's Computer Use state there. Every other Session keeps listing it as before.
   */
  readonly hostCapabilityNeedsTools?: boolean;
}

export interface LoadedPromptLayers {
  readonly basePrompt: string;
  readonly sessionPrompt: string;
  readonly projectInstructions: string;
  readonly globalInstructions: string;
  /** Absent when the Host has no memory reader. */
  readonly memory: SystemPromptMemoryFacts | undefined;
  /** Bundled coordinator memory; empty for every other Agent. */
  readonly coordinatorMemory: string;
  readonly skills: Awaited<ReturnType<LocalPromptSkillReader['listRuntimeSkills']>>;
  readonly desktopPluginSkills: readonly { readonly pluginName: string; readonly name: string }[];
  /** The live Skills the catalog lists; the skill catalog window renders or freezes them. */
  readonly catalogEntries: readonly LocalPromptSkillCatalogEntry[];
}

/** What the Turn's reminder owners read from the development override. */
function overrideTurnFields(promptOverride: SystemPromptOverrideFacts | undefined) {
  return promptOverrideTurnFields(
    promptOverride && {
      remindersOff: promptOverride.remindersOff,
      memoryOff: !promptOverride.layers.memory,
      extensionPromptsOff: promptOverride.extensionPromptsOff,
    },
  );
}

export function createAgentConfig(scope: {
  readonly input: {
    readonly session: SessionContext;
    readonly agent: AgentExecutionSnapshot;
    readonly model?: LocalAgentModelOverride;
    readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  };
  readonly model: IAgentConfig['model'];
  readonly layers: LoadedPromptLayers;
  readonly displayName: string;
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges: readonly ContextUsagePromptRange[];
  readonly runtimeFacts: AgentRuntimeFacts;
  readonly profile?: LocalAgentExecutionProfile;
  /** Recorded in prompt metadata and read by the Turn's reminder owners. */
  readonly promptOverride?: SystemPromptOverrideFacts;
}): IAgentConfig {
  const {
    input,
    model,
    layers,
    displayName,
    systemPrompt,
    contextUsagePromptRanges,
    runtimeFacts,
    profile,
    promptOverride,
  } = scope;
  const agentConfig: IAgentConfig & {
    contextUsagePromptRanges: readonly ContextUsagePromptRange[];
    resourceAgentName: string;
    builtinCapabilities: ResolvedAgentCapabilities;
    computerUseActive: boolean;
    /** Read by the tool catalog; see `AgentRuntimeFacts.hostCapabilityNeedsTools`. */
    hostCapabilityNeedsTools?: boolean;
    /** Coordinator scope with a grant frozen for this Turn: only the @Plugin reminder wording. */
    computerUseGrantable?: boolean;
    /** Trusted profile that blocks operator tools: only the @Plugin reminder wording. */
    operatorToolsBlocked?: boolean;
    desktopPluginSkills: readonly { readonly pluginName: string; readonly name: string }[];
    ptc_enabled?: boolean;
    /** Read by the tool catalog: the default workspace has no project-level PTC scripts. */
    isDefaultWorkspace?: boolean;
    capability_ceiling?: LocalAgentExecutionProfile['capabilityCeiling'];
    prompt_metadata?: Readonly<Record<string, unknown>>;
    /** Reminder sources the development override leaves out of this Turn. */
    promptOverrideRemindersOff?: readonly string[];
    /** The development override turned memory off: recall behaves as off for this Turn. */
    promptOverrideMemoryOff?: boolean;
    /** The development override leaves the extension prompts out of this Turn's requests. */
    promptOverrideExtensionPromptsOff?: boolean;
    agent_profile?: {
      readonly exclude_agent_resources?: boolean;
      readonly skip_agent_resolution?: boolean;
      readonly expected_agent_instance_id?: string;
      readonly exact_owner_name: string;
      readonly canonical_view_name: string;
      readonly agent_role: string;
      readonly creation_source: LocalAgentExecutionProfile['creationSource'];
      readonly surface: LocalAgentExecutionProfile['surface'];
      readonly task_execution_mode?: LocalAgentExecutionProfile['taskExecutionMode'];
      readonly provenance_source: LocalAgentExecutionProfile['provenance']['source'];
      readonly app_mode?: LocalAgentExecutionProfile['provenance']['appMode'];
      readonly trusted_builtin: boolean;
      readonly memory_agent_scope_enabled: boolean;
      readonly memory_read_agent_names: readonly string[];
      readonly config_selection?: LocalAgentExecutionProfile['configSelection'];
      readonly coordination?: LocalAgentExecutionProfile['coordination'];
    };
  } = {
    system_prompt: systemPrompt,
    ...profilePromptMetadata(profile, promptOverride),
    ...overrideTurnFields(promptOverride),
    contextUsagePromptRanges,
    model,
    tools: [],
    skills: [
      ...toSkillRefs(layers.skills.skills),
      ...toPluginSkillRefs(input.desktopCapabilities?.skills ?? [], layers.desktopPluginSkills),
    ],
    title: input.agent.agentName,
    display_name: displayName,
    resourceAgentName: runtimeFacts.resourceAgentName,
    builtinCapabilities: runtimeFacts.builtinCapabilities,
    computerUseActive: runtimeFacts.computerUseActive,
    desktopPluginSkills: layers.desktopPluginSkills,
    ...(typeof input.agent.metadata?.id === 'string' ? { agent_id: input.agent.metadata.id } : {}),
    ...profileAgentConfig(profile),
  };
  if (runtimeFacts.ptcEnabled) agentConfig.ptc_enabled = true;
  if (runtimeFacts.hostCapabilityNeedsTools) agentConfig.hostCapabilityNeedsTools = true;
  // Only the coordinator itself holds the assignment tools a grant is for; its task Sessions
  // share the coordinator scope but not the tools.
  if (
    runtimeFacts.hostCapabilityNeedsTools &&
    input.agent.computerUseGrantSource &&
    isCoordinatorProfile(profile)
  ) {
    agentConfig.computerUseGrantable = true;
  }
  // The profile's own declaration, the same one the tool catalog filters on.
  if (trustedProfileCoordination(profile)?.blockOperatorTools === true) {
    agentConfig.operatorToolsBlocked = true;
  }
  if (input.session.isDefaultWorkspace) agentConfig.isDefaultWorkspace = true;
  return agentConfig;
}

function profilePromptMetadata(
  profile: LocalAgentExecutionProfile | undefined,
  promptOverride: SystemPromptOverrideFacts | undefined,
) {
  const override = promptOverride
    ? {
        system_prompt_override: {
          digest: promptOverride.digest,
          mode: promptOverride.mode,
          layers_off: layersOff(promptOverride),
          reminders_off: [...promptOverride.remindersOff],
        },
      }
    : {};
  if (!profile?.promptMetadata) {
    return promptOverride ? { prompt_metadata: override } : {};
  }
  return {
    prompt_metadata: {
      ...profile.promptMetadata,
      agent_name: profile.canonicalViewName,
      surface: profile.surface,
      capability_ceiling: profile.capabilityCeiling,
      ...override,
    },
  };
}

/** Layer switches only mean something to a modules prompt; a raw prompt replaces them all. */
function layersOff(promptOverride: SystemPromptOverrideFacts): readonly string[] {
  if (promptOverride.rawSystemPrompt) return [];
  return [
    ...Object.entries(promptOverride.layers)
      .filter(([, kept]) => !kept)
      .map(([name]) => name),
    ...(promptOverride.extensionPromptsOff ? ['extensionPrompts'] : []),
  ];
}

function profileAgentConfig(profile: LocalAgentExecutionProfile | undefined) {
  if (!profile) return {};
  return {
    capability_ceiling: profile.capabilityCeiling,
    agent_profile: {
      ...(profile.excludeAgentResources ? { exclude_agent_resources: true } : {}),
      ...(profile.skipAgentResolution ? { skip_agent_resolution: true } : {}),
      ...(profile.expectedAgentInstanceId
        ? { expected_agent_instance_id: profile.expectedAgentInstanceId }
        : {}),
      exact_owner_name: profile.exactOwnerName,
      canonical_view_name: profile.canonicalViewName,
      agent_role: profile.agentRole,
      creation_source: profile.creationSource,
      surface: profile.surface,
      ...(profile.taskExecutionMode ? { task_execution_mode: profile.taskExecutionMode } : {}),
      provenance_source: profile.provenance.source,
      ...(profile.provenance.appMode ? { app_mode: profile.provenance.appMode } : {}),
      trusted_builtin: profile.creationSource === 'builtin',
      memory_agent_scope_enabled: profile.memoryReadAgentNames.length > 0,
      memory_read_agent_names: profile.memoryReadAgentNames,
      ...(profile.configSelection ? { config_selection: profile.configSelection } : {}),
      ...coordinationAgentConfig(profile),
    },
  };
}

/** Frozen into the Turn only for a trusted built-in owner; readers re-check trust. */
function coordinationAgentConfig(profile: LocalAgentExecutionProfile) {
  const coordination = trustedProfileCoordination(profile);
  return coordination ? { [AGENT_PROFILE_COORDINATION_KEY]: coordination } : {};
}
