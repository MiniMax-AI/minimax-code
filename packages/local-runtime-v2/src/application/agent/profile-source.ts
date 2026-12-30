import type {
  AgentExecutionProfile,
  FrozenAgentExecutionDefinition,
  LocalAgentService,
} from '../../service/agent/index.js';
import { describeAgentPromptSnapshot } from '../../service/agent/index.js';
import {
  bunnyPromptSwitchesInConfig,
  isLegacyMemoryRecallEnabled,
  isLocalSourceProvenanceEnabled,
  normalizePluginName,
} from '@mavis/config';
import {
  omitManagedSourceCitationInstructions,
  restoreLegacyFileReferenceInstructions,
} from '@mavis/shared/source-provenance';
import type { LocalConversationRuntimeConfig } from '../../service/model-system/index.js';
import type {
  LocalAgentExecutionProfile,
  LocalAgentProfileSource,
} from '../../service/turn-system/index.js';
import {
  resolveAgentPromptSurface,
  supportsInlineActions,
} from '../../service/turn-system/index.js';
import {
  isTaskSession,
  isCurrentSessionAgentDefinition,
  type SessionRecord,
  type SessionAgentDefinition,
} from '../../service/session-system/index.js';

export function createV2AgentProfileSource(
  agentService: LocalAgentService,
  configGetter: () => LocalConversationRuntimeConfig,
  runtimeOwnerKind: string | undefined,
  capabilityProfile: 'cli' | undefined,
): LocalAgentProfileSource {
  // Frozen plugin tasks retain their definition, but startup policy still gates new turns.
  const forbiddenPluginNames = new Set(
    (configGetter().plugins?.forbidden ?? []).map(normalizePluginName),
  );
  const onlyOfficialPlugins = configGetter().plugins?.onlyOfficial === true;
  return {
    render: async ({ session, agent, agentBinding, ptcRequested, ptcStoreRequested }) => {
      const definition = requireCurrentDefinition(
        session,
        agentBinding,
        forbiddenPluginNames,
        onlyOfficialPlugins,
      );
      const metadata = agent.metadata ?? {};
      // Freeze one config snapshot for the complete profile render so a live
      // preference update cannot mix capability, memory, and dataDir versions.
      const config = configGetter();
      const capabilities = resolveConfiguredCapabilities(config, capabilityProfile);
      const frozenOwner = definition?.exactOwnerName;
      const requestRef = frozenOwner
        ? `agent:${frozenOwner}`
        : readMetadataRequestRef(metadata.requestRef);
      const request = {
        // Execution behavior follows the frozen canonical owner, while the
        // persisted Session may retain a legacy primary-family storage owner.
        exactOwnerName: frozenOwner ?? agent.executionOwnerName ?? agent.agentName,
        ...(requestRef === undefined ? {} : { requestRef }),
        surface: resolveAgentPromptSurface(session, runtimeOwnerKind),
        promptProfile: runtimeOwnerKind === 'tui' ? 'tui' : 'desktop',
        appMode: session.appMode ?? 'coding',
        capabilities,
        memoryEnabled: isLegacyPromptMemoryEnabled(
          config,
          session,
          agent.agentName,
          runtimeOwnerKind,
        ),
        cronEnabled: !isCommandLineRuntimeOwner(runtimeOwnerKind),
        ...bunnyPromptSwitches(config),
        ...(supportsInlineActions(session, runtimeOwnerKind) ? { inlineActions: true } : {}),
        dataDirToken: config.dataDir,
        ...turnScopedRequest(ptcRequested, ptcStoreRequested),
      } as const;
      const profile = await renderProfile(agentService, request, definition);
      return toLocalAgentExecutionProfile(applySourcePromptPolicy(profile, runtimeOwnerKind));
    },
  };
}

/**
 * Bunny's local config.yaml switches; only Bunny's own profile reads them: the read-only helper
 * paragraphs (`bunny.helperAgents`), the memory paragraphs (`bunny.memory`) and the
 * review-dispatch paragraphs (`bunny.verdictGate`).
 *
 * The rule lives in {@link bunnyPromptSwitchesInConfig}, shared with the fork page's prompt swap.
 */
function bunnyPromptSwitches(config: LocalConversationRuntimeConfig): {
  readonly bunnyHelperAgents?: true;
  readonly bunnyMemory?: true;
  readonly bunnyVerdictGate?: true;
  readonly bunnyNonZhLocale?: true;
} {
  const switches = bunnyPromptSwitchesInConfig(config as any);
  return {
    ...(switches.bunnyHelperAgents ? { bunnyHelperAgents: true } : {}),
    ...(switches.bunnyMemory ? { bunnyMemory: true } : {}),
    ...(switches.bunnyVerdictGate ? { bunnyVerdictGate: true } : {}),
    ...(switches.bunnyNonZhLocale ? { bunnyNonZhLocale: true } : {}),
  };
}

/** Facts that belong to this one Turn, never to the Agent definition. */
function turnScopedRequest(
  ptcRequested: boolean | undefined,
  ptcStoreRequested: boolean | undefined,
): Pick<Parameters<LocalAgentService['renderProfile']>[0], 'ptcRequested' | 'ptcStoreRequested'> {
  return {
    ...(ptcRequested ? { ptcRequested: true } : {}),
    ...(ptcStoreRequested ? { ptcStoreRequested: true } : {}),
  };
}

function renderProfile(
  agentService: LocalAgentService,
  request: Parameters<LocalAgentService['renderProfile']>[0],
  definition: ReturnType<typeof requireCurrentDefinition>,
): Promise<AgentExecutionProfile> {
  return definition
    ? agentService.renderFrozenProfile(request, frozenDefinition(definition))
    : agentService.renderProfile(request);
}

function resolveConfiguredCapabilities(
  config: LocalConversationRuntimeConfig,
  capabilityProfile: 'cli' | undefined,
) {
  const configured = config.agents?.default;
  if (capabilityProfile !== 'cli') return configured;
  return {
    ...configured,
    features: { ...configured?.features, mavis: false },
  };
}

function requireCurrentDefinition(
  session: Pick<
    SessionRecord,
    'sessionId' | 'sessionKind' | 'sessionType' | 'parentSessionId' | 'visibility' | 'purpose'
  >,
  binding: SessionAgentDefinition | undefined,
  forbiddenPluginNames: ReadonlySet<string>,
  onlyOfficialPlugins = false,
): Extract<SessionAgentDefinition['definition'], { readonly definitionVersion: 2 }> | undefined {
  if (!isTaskSession(session)) return undefined;
  const { sessionId } = session;
  if (!binding) return undefined;
  if (binding.sessionId !== sessionId)
    throw new Error(`Session Agent definition owner mismatch: ${sessionId}`);
  if (!isCurrentSessionAgentDefinition(binding.definition)) {
    throw new Error(`Session Agent definition requires migration: ${sessionId}`);
  }
  const pluginName = binding.definition.pluginSource?.pluginName;
  if (pluginName && forbiddenPluginNames.has(normalizePluginName(pluginName))) {
    throw new Error(`Plugin forbidden by local config: ${pluginName}`);
  }
  // Definitions frozen without an origin predate official Plugin subagents: local.
  if (pluginName && onlyOfficialPlugins && binding.definition.pluginSource?.origin !== 'official') {
    throw new Error(
      `Plugin blocked until the plugins section of config.yaml is fixed: ${pluginName}`,
    );
  }
  return binding.definition;
}

function readMetadataRequestRef(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isLegacyPromptMemoryEnabled(
  config: LocalConversationRuntimeConfig,
  session: Parameters<LocalAgentProfileSource['render']>[0]['session'],
  agentName: string,
  runtimeOwnerKind: string | undefined,
): boolean {
  if (isCommandLineRuntimeOwner(runtimeOwnerKind) || isTaskSession(session)) return false;
  if (
    session.memoryPolicy?.recallEnabled === false &&
    session.memoryPolicy?.writeEnabled === false
  ) {
    return false;
  }
  return isLegacyMemoryRecallEnabled(config.memory, agentName);
}

export function isCommandLineRuntimeOwner(runtimeOwnerKind: string | undefined): boolean {
  return runtimeOwnerKind === 'cli' || runtimeOwnerKind === 'tui';
}

function applySourcePromptPolicy(
  profile: AgentExecutionProfile,
  runtimeOwnerKind: string | undefined,
): AgentExecutionProfile {
  // Apply after Apollo/frozen profile resolution, before prompt range assembly.
  if (isLocalSourceProvenanceEnabled(runtimeOwnerKind)) return profile;
  return {
    ...profile,
    corePrompt: restoreLegacyFileReferenceInstructions(
      omitManagedSourceCitationInstructions(profile.corePrompt),
    ),
    ...(profile.agentSystemPrompt !== undefined
      ? { agentSystemPrompt: omitManagedSourceCitationInstructions(profile.agentSystemPrompt) }
      : {}),
  };
}

function toLocalAgentExecutionProfile(profile: AgentExecutionProfile): LocalAgentExecutionProfile {
  return {
    ...(profile.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(profile.skipAgentResolution ? { skipAgentResolution: true } : {}),
    ...(profile.expectedAgentInstanceId
      ? { expectedAgentInstanceId: profile.expectedAgentInstanceId }
      : {}),
    requestRef: profile.requestRef,
    resourceReadRef: profile.resourceReadRef,
    exactOwnerName: profile.exactOwnerName,
    canonicalViewName: profile.canonicalViewName,
    resolvedAgentName: profile.resolvedAgentName,
    agentRole: profile.agentRole,
    creationSource: profile.creationSource,
    surface: profile.surface,
    memoryReadAgentNames: profile.memoryReadAgentNames,
    ...(profile.persona !== undefined ? { persona: profile.persona } : {}),
    ...(profile.agentSystemPrompt !== undefined
      ? { agentSystemPrompt: profile.agentSystemPrompt }
      : {}),
    ...(profile.promptSnapshot
      ? { promptMetadata: describeAgentPromptSnapshot(profile.promptSnapshot) }
      : {}),
    corePrompt: profile.corePrompt,
    surfacePrompt: profile.surfacePrompt,
    ...(profile.configSelection ? { configSelection: profile.configSelection } : {}),
    capabilityCeiling: profile.capabilityCeiling,
    ...(profile.coordination ? { coordination: profile.coordination } : {}),
    provenance: profile.provenance,
  };
}

function frozenDefinition(input: {
  readonly ownerInstanceId?: string;
  readonly systemPrompt: string;
  readonly promptSnapshot?: FrozenAgentExecutionDefinition['promptSnapshot'];
  readonly capabilities: FrozenAgentExecutionDefinition['capabilities'];
}): FrozenAgentExecutionDefinition {
  return {
    ...(input.ownerInstanceId ? { ownerInstanceId: input.ownerInstanceId } : {}),
    systemPrompt: input.systemPrompt,
    ...(input.promptSnapshot ? { promptSnapshot: input.promptSnapshot } : {}),
    capabilities: input.capabilities,
  };
}
