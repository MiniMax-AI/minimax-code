import type {
  AgentExecutionSnapshot,
  AgentHostUserInput,
  LocalAgentExecutionProfile,
  SessionContext,
} from '@mavis/harness';
import type { QueueModelOverride, TaskSessionBinding } from '../../../session-system/index.js';
import { isCoordinatorProfile } from './agent-config/profile-coordination.js';

/** The per-Turn facts the host needs beyond its own capability state. */
export interface NamespacedSkillGateInput {
  readonly session: Pick<
    SessionContext,
    'sessionKind' | 'sessionType' | 'parentSessionId' | 'visibility' | 'purpose' | 'memoryPolicy'
  >;
  readonly resourceAgentName: string;
  readonly excludeAgentResources?: boolean;
  readonly agentMemoryEnabled?: boolean;
}

/** The `RuntimeSkillGates` fields the namespace and desktop Skills are decided by. */
export interface NamespacedSkillGates {
  readonly desktopManageAvailable: boolean;
  readonly inlineActionsAvailable?: boolean;
  readonly cronToolsAvailable: boolean;
  readonly memoryToolsAvailable: boolean;
  readonly websiteToolsAvailable: boolean;
  readonly genUiToolsAvailable: boolean;
}

/** Host-owned availability facts the Skill catalog scope is assembled from. */
export interface PromptHostFeatures {
  readonly miniappAvailable: boolean;
  readonly pptPreviewAvailable: boolean;
  readonly pluginRecommendationAvailable: boolean;
  /**
   * Host-owned namespace Skill gates; see `LocalAgentConfigBuilderOptions`.
   * Kept out of `runtimeFeatureScope` because they are per-Turn facts the host
   * answers, not static surface flags.
   */
  readonly namespacedSkillGates?: (
    input: NamespacedSkillGateInput,
  ) => NamespacedSkillGates | undefined;
}

/**
 * The namespace Skill gates for this exact Turn, asked of the host that owns
 * the adapters. Absent on hosts that never register namespaced tools, which is
 * the same answer as "no group has tools here".
 */
export function namespacedSkillScope(
  session: SessionContext,
  runtimeFacts: { readonly resourceAgentName: string },
  profile: LocalAgentExecutionProfile | undefined,
  hostFeatures: PromptHostFeatures,
) {
  const gates = hostFeatures.namespacedSkillGates?.({
    session,
    resourceAgentName: runtimeFacts.resourceAgentName,
    ...(profile?.excludeAgentResources ? { excludeAgentResources: true } : {}),
    agentMemoryEnabled: (profile?.memoryReadAgentNames.length ?? 0) > 0,
  });
  if (!gates) return {};
  // 子任务的回复不作为对话显示，协调者（Bunny）主对话走 send_to_user 也不出 GenUI 卡片：
  // show_widget 被屏蔽，visualize 技能也就不能给。
  const hideGenUi = profile?.surface === 'task-child' || isCoordinatorProfile(profile);
  return hideGenUi ? { ...gates, genUiToolsAvailable: false } : gates;
}

/** Neutral profile renderer supplied by the Agent owner at composition time. */
export interface LocalAgentProfileSource {
  render(input: {
    readonly session: SessionContext;
    readonly agent: AgentExecutionSnapshot;
    readonly isSessionFirstTurn: boolean;
    readonly agentBinding?: TaskSessionBinding;
    /**
     * The Session's `toolCallMode` is `ptc`, the same fact the tool catalog
     * reads as agentConfig.ptc_enabled; the profile then renders the PTC
     * prompt section.
     */
    readonly ptcRequested?: boolean;
    /**
     * `beta.ptcStore` as the runtime decided it once at assembly, the same value
     * the Agent Host's store was created from; the PTC section names `store`
     * only when it is true.
     */
    readonly ptcStoreRequested?: boolean;
  }): Promise<LocalAgentExecutionProfile>;
}

/**
 * Moves one resolved model group between the durable Queue representation and
 * the AgentHost input. The fields are deliberately kept together with model
 * selection so Queue dispatch cannot drop an Agent-selected parameter.
 */
export function queueModelFromAgentHost(
  model: AgentHostUserInput['model'],
): QueueModelOverride | undefined {
  if (!model) return undefined;
  return { ...queueModelIdentity(model), ...queueModelParameters(model) };
}

export function agentHostModelFromQueue(
  model: QueueModelOverride | undefined,
): AgentHostUserInput['model'] | undefined {
  if (!model) return undefined;
  return { ...agentHostModelIdentity(model), ...agentHostModelParameters(model) };
}

type AgentHostModel = NonNullable<AgentHostUserInput['model']>;

function queueModelIdentity(model: AgentHostModel): QueueModelOverride {
  return {
    ...(model.providerId ? { provider_id: model.providerId } : {}),
    ...(model.modelId ? { model_id: model.modelId } : {}),
  };
}

function queueModelParameters(model: AgentHostModel): QueueModelOverride {
  return {
    ...(model.parameterSnapshot ? { parameterSnapshot: model.parameterSnapshot } : {}),
    ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
    ...(model.contextLimit === undefined ? {} : { context_limit: model.contextLimit }),
    ...(model.maxOutputTokens === undefined ? {} : { max_output_tokens: model.maxOutputTokens }),
    ...(model.variant === undefined ? {} : { variant: model.variant }),
    ...(model.frozen === true ? { frozen: true as const } : {}),
    ...(model.modelSource ? { modelSource: model.modelSource } : {}),
    ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
  };
}

function agentHostModelIdentity(model: QueueModelOverride): AgentHostUserInput['model'] {
  return {
    ...(model.provider_id ? { providerId: model.provider_id } : {}),
    ...(model.model_id ? { modelId: model.model_id } : {}),
  };
}

function agentHostModelParameters(model: QueueModelOverride): AgentHostUserInput['model'] {
  return {
    ...(model.parameterSnapshot ? { parameterSnapshot: model.parameterSnapshot } : {}),
    ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
    ...(model.context_limit === undefined ? {} : { contextLimit: model.context_limit }),
    ...(model.max_output_tokens === undefined ? {} : { maxOutputTokens: model.max_output_tokens }),
    ...(model.variant === undefined ? {} : { variant: model.variant }),
    ...(model.frozen === true ? { frozen: true as const } : {}),
    ...(model.modelSource ? { modelSource: model.modelSource } : {}),
    ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
  };
}
