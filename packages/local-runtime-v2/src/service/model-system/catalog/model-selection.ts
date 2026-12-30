import { logger } from '@mavis/shared/local-runtime-logging';
import { readOptionalString } from '../../../infra/conversation/model-selection.js';
import { ThinkingLevel, type IModelRef } from '@mavis/protocol';
import {
  isThinkingEffortDisabled,
  modelRefForModel,
  normalizeModelThinkingEffort,
  normalizeModelThinkingEffortOptions,
  withMinimumModelThinking,
  type ManagedModelParameterSnapshot,
} from '../resolution/model-ref.js';
import type {
  ConversationModelThinkingSelection,
  ConversationModelSelection,
} from '@mavis/conversation-contract';
import {
  DEFAULT_MODEL_PRESETS,
  deliveredDefaultModelId,
  getRuntimePresetKey,
  isLegacyManagedMinimaxProvider,
  listRouteModelIds,
  readProviderDefaultFlashModel,
  resolveModelCallRoute,
  resolveModelReplacement,
} from '@mavis/config';
import {
  LocalModelProviderError,
  type LocalConversationRuntimeConfig,
  type LocalRuntimeConfig,
} from '../contracts.js';
import { MIN_MODEL_CONTEXT_WINDOW } from '../connectivity/context-window-floor.js';
import { parseProviderId, parseSourceQualifiedModelKey } from '../resolution/model-key.js';
import { modelConfigForRef } from './list-models.js';

export { isThinkingEffortDisabled };

export const LEGACY_MINIMAX_PROVIDER_ID = 'custom_provider:minimax-legacy';

export function isLegacyMinimaxProvider(config: LocalRuntimeConfig, providerId: string): boolean {
  const key = parseProviderId(providerId)?.providerKey;
  const provider = key ? config.custom_provider?.[key] : undefined;
  return isLegacyManagedMinimaxProvider(providerId, provider?.options?.baseURL);
}

/**
 * Resolves a retired managed alias without changing unrelated custom providers.
 * The first candidate `minimax` lists wins: the same model, the configured
 * default, then the delivered default and the first-run default. Never throws:
 * with nothing listed the alias maps to the same model on `minimax` for the
 * upstream to decide.
 */
export function resolveLegacyMinimaxModel(
  config: LocalRuntimeConfig,
  selection: { readonly providerId: string; readonly modelId: string },
): { readonly providerId: string; readonly modelId: string } | undefined {
  if (!isLegacyMinimaxProvider(config, selection.providerId)) return undefined;
  const preset = getRuntimePresetKey();
  const configured = parseSourceQualifiedModelKey(config.defaultModel);
  const firstRun = parseSourceQualifiedModelKey(DEFAULT_MODEL_PRESETS[preset].defaultModel);
  const listed = listRouteModelIds(config, 'minimax', preset);
  const modelId = [
    selection.modelId,
    configured &&
    (configured.providerId === 'minimax' || isLegacyMinimaxProvider(config, configured.providerId))
      ? configured.modelId
      : undefined,
    deliveredDefaultModelId(config.provider?.minimax),
    firstRun?.modelId,
  ].find((candidate): candidate is string => candidate !== undefined && listed.includes(candidate));
  return { providerId: 'minimax', modelId: modelId ?? selection.modelId };
}

/**
 * A saved Agent-level model (for example Bunny's task model) that its official
 * route no longer lists falls back to the same provider's delivered default,
 * never to the Runtime default of another provider. `undefined` means the
 * saved model is used as stored.
 */
export function resolveSavedAgentModelReplacement(
  config: LocalRuntimeConfig,
  selection: { readonly providerId: string; readonly modelId: string },
): { readonly providerId: string; readonly modelId: string } | undefined {
  const outcome = resolveModelReplacement({
    config,
    providerId: selection.providerId,
    modelId: selection.modelId,
    preset: getRuntimePresetKey(),
  });
  return outcome.kind === 'replaced' ? outcome.model : undefined;
}

export const SELECTED_THINKING_EFFORT_CAPABILITY = 'selected_thinking_effort';

export function readSelectedThinkingEffort(
  capabilities: Record<string, unknown> | undefined,
): string | undefined {
  return readOptionalString(capabilities?.[SELECTED_THINKING_EFFORT_CAPABILITY]);
}

interface QueueSelection {
  readonly provider_id?: string;
  readonly model_id?: string;
  readonly variant?: string;
  readonly reasoning?: boolean;
  readonly context_limit?: number;
  readonly thinking?: { readonly effort?: string };
  readonly parameterSnapshot?: ManagedModelParameterSnapshot;
}

interface SessionSelection {
  readonly sessionKind?: string;
  readonly effectiveModel?: string | null;
  readonly effectiveModelVariant?: string | null;
  readonly effectiveModelContextWindow?: number | null;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly effectiveModelMaxOutputTokens?: number | null;
}

/** Freeze only managed execution choices; credentials and catalog metadata stay in Model System. */
type FrozenQueueSelection = {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly thinking?: ConversationModelThinkingSelection;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly parameterSnapshot?: ManagedModelParameterSnapshot;
};

function savedParameter<T>(value: T | null | undefined, historical: T | undefined): T | undefined {
  return value === undefined ? historical : (value ?? undefined);
}

/** Reads accepted Session columns; an existing historical model only fills missing values. */
export function savedSessionModel(
  session: SessionSelection,
  historical?: FrozenQueueSelection,
): FrozenQueueSelection | undefined {
  const identity = parseSourceQualifiedModelKey(session.effectiveModel ?? undefined);
  if (!identity) return undefined;
  const previous =
    historical?.providerId === identity.providerId && historical.modelId === identity.modelId
      ? historical
      : undefined;
  return {
    providerId: identity.providerId,
    modelId: identity.modelId,
    variant: savedParameter(session.effectiveModelVariant, previous?.variant),
    thinking: savedParameter(session.effectiveModelThinking, previous?.thinking),
    contextWindow: savedParameter(session.effectiveModelContextWindow, previous?.contextWindow),
    maxOutputTokens: savedParameter(
      session.effectiveModelMaxOutputTokens,
      previous?.maxOutputTokens,
    ),
    // No historical row means no legacy exemption. The whole stored selection is accepted.
    parameterSnapshot: previous
      ? previous.parameterSnapshot
      : { context: 'selection', effort: 'selection' },
  };
}

export interface StoredModelParametersInput {
  readonly variant?: string;
  readonly thinking?: ConversationModelThinkingSelection;
  readonly contextLimit?: number;
}

export interface RuntimeDefaultModelSelection extends StoredModelParametersInput {
  readonly providerId: string;
  readonly modelId: string;
  readonly replaced: boolean;
}

/**
 * Drops stored variant, thinking effort, or context window values that the
 * model's current catalog no longer accepts, falling back to catalog defaults.
 */
export function sanitizeStoredModelParameters(
  config: LocalRuntimeConfig,
  providerId: string,
  modelId: string,
  params: StoredModelParametersInput,
): StoredModelParametersInput {
  const modelConfig = modelConfigForRef(config, providerId, modelId);
  if (!modelConfig) {
    return {
      ...(params.variant === undefined ? {} : { variant: params.variant }),
      ...(params.thinking === undefined ? {} : { thinking: params.thinking }),
      ...(params.contextLimit === undefined ? {} : { contextLimit: params.contextLimit }),
    };
  }
  const managed = providerId === 'minimax' && config.minimaxModelSource !== 'minimax_api_key';
  const variant = sanitizeStoredVariant(modelConfig, managed, params.variant);
  const thinking = sanitizeStoredThinking(modelConfig, managed, params.thinking);
  const contextLimit = sanitizeStoredContextLimit(modelConfig, managed, params.contextLimit);
  return {
    ...(variant === undefined ? {} : { variant }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(contextLimit === undefined ? {} : { contextLimit }),
  };
}

type ResolvedCatalogModelConfig = NonNullable<ReturnType<typeof modelConfigForRef>>;

const ALLOWED_MANAGED_VARIANTS = new Set(['', 'none-thinking', 'thinking']);
const MAX_SAFE_CONTEXT_LIMIT = 2_147_483_647;

function sanitizeStoredVariant(
  modelConfig: ResolvedCatalogModelConfig,
  managed: boolean,
  variant: string | undefined,
): string | undefined {
  if (variant === undefined || !managed) return variant;
  if (!ALLOWED_MANAGED_VARIANTS.has(variant)) return undefined;
  const mode = modelConfig.thinking_config?.mode;
  const thinkingVariant = variant === 'thinking';
  if (mode === 'forced_on' && !thinkingVariant) return undefined;
  if (mode === 'forced_off' && thinkingVariant) return undefined;
  return variant;
}

function isValidStoredEffortString(effort: unknown): effort is string {
  return typeof effort === 'string' && effort.trim().length > 0 && effort === effort.trim();
}

function isAcceptedManagedStoredEffort(
  modelConfig: ResolvedCatalogModelConfig,
  effort: string,
): boolean {
  if (modelConfig.thinking_config?.mode === 'forced_off') return false;
  const isBinarySwitch = effort === 'on' || effort === 'off';
  if (!modelConfig.thinking?.effortOptions && modelConfig.variants && isBinarySwitch) return true;
  if (modelConfig.parameterErrors?.effortOptions) return false;
  const defaultEffort = normalizeModelThinkingEffort(modelConfig.thinking?.defaultEffort);
  const options =
    normalizeModelThinkingEffortOptions(modelConfig.thinking?.effortOptions) ??
    (defaultEffort ? [defaultEffort] : []);
  return options.includes(effort);
}

function isAcceptedUnmanagedStoredEffort(
  modelConfig: ResolvedCatalogModelConfig,
  effort: string,
): boolean {
  if (isThinkingEffortDisabled(effort)) {
    return modelConfig.thinking_config?.mode !== 'forced_on';
  }
  const options = normalizeModelThinkingEffortOptions(modelConfig.thinking?.effortOptions);
  return !options?.length || Boolean(matchEffortOption(options, effort));
}

function sanitizeStoredThinking(
  modelConfig: ResolvedCatalogModelConfig,
  managed: boolean,
  thinking: ConversationModelThinkingSelection | undefined,
): ConversationModelThinkingSelection | undefined {
  if (!thinking || thinking.effort === undefined) return thinking;
  if (!isValidStoredEffortString(thinking.effort)) return undefined;
  const accepted = managed
    ? isAcceptedManagedStoredEffort(modelConfig, thinking.effort)
    : isAcceptedUnmanagedStoredEffort(modelConfig, thinking.effort);
  return accepted ? thinking : undefined;
}

function isPositiveContextWindow(value: number | undefined): value is number {
  return (
    value !== undefined &&
    Number.isSafeInteger(value) &&
    value >= MIN_MODEL_CONTEXT_WINDOW &&
    value <= MAX_SAFE_CONTEXT_LIMIT
  );
}

function isAcceptedManagedContextLimit(
  modelConfig: ResolvedCatalogModelConfig,
  contextLimit: number,
): boolean {
  if (modelConfig.parameterErrors?.contextOptions) return false;
  const fallback =
    typeof modelConfig.limit?.context === 'number' ? [modelConfig.limit.context] : [];
  const allowed = modelConfig.contextWindowOptions ?? fallback;
  return allowed.includes(contextLimit);
}

function isAcceptedUnmanagedContextLimit(
  modelConfig: ResolvedCatalogModelConfig,
  contextLimit: number,
): boolean {
  const options = modelConfig.contextWindowOptions;
  const hasOptions = Array.isArray(options) && options.length > 0;
  if (hasOptions && options.includes(contextLimit)) return true;
  const maxContext = modelConfig.limit?.context;
  if (typeof maxContext === 'number' && Number.isFinite(maxContext) && maxContext > 0) {
    return contextLimit <= maxContext;
  }
  return !hasOptions;
}

function sanitizeStoredContextLimit(
  modelConfig: ResolvedCatalogModelConfig,
  managed: boolean,
  contextLimit: number | undefined,
): number | undefined {
  if (!isPositiveContextWindow(contextLimit)) return undefined;
  const accepted = managed
    ? isAcceptedManagedContextLimit(modelConfig, contextLimit)
    : isAcceptedUnmanagedContextLimit(modelConfig, contextLimit);
  return accepted ? contextLimit : undefined;
}

/**
 * Single read boundary for `config.defaultModel` and its companion parameters:
 * resolves legacy aliases and retired official models (dropping stale parameters
 * from the old model) and strips any parameter the active model's catalog rejects.
 */
export function readRuntimeDefaultModelSelection(
  config: LocalRuntimeConfig,
): RuntimeDefaultModelSelection | undefined {
  const configured = parseSourceQualifiedModelKey(config.defaultModel);
  if (!configured) return undefined;
  const legacy = resolveLegacyMinimaxModel(config, configured);
  const candidate = legacy ?? configured;
  const outcome = resolveModelReplacement({
    config,
    providerId: candidate.providerId,
    modelId: candidate.modelId,
    preset: getRuntimePresetKey(),
  });
  if (outcome.kind === 'replaced') {
    return { providerId: outcome.model.providerId, modelId: outcome.model.modelId, replaced: true };
  }
  if (legacy) {
    return { providerId: legacy.providerId, modelId: legacy.modelId, replaced: true };
  }
  return {
    providerId: configured.providerId,
    modelId: configured.modelId,
    replaced: false,
    ...sanitizeStoredModelParameters(config, configured.providerId, configured.modelId, {
      variant: config.defaultModelVariant,
      thinking: config.defaultModelThinking,
      contextLimit: config.defaultModelContextWindow,
    }),
  };
}

/** Preserve the selected global effort when ordinary create supplies only its model identity. */
function resolveCreateThinking(scope: {
  readonly runtimeDefault: RuntimeDefaultModelSelection | undefined;
  readonly config: LocalRuntimeConfig;
  readonly requested: ConversationModelSelection;
  readonly providerId: string;
  readonly modelId: string;
}): ConversationModelSelection['thinking'] {
  const { runtimeDefault, config, requested, providerId, modelId } = scope;
  const sameManagedDefault =
    !runtimeDefault?.replaced &&
    providerId === 'minimax' &&
    config.minimaxModelSource !== 'minimax_api_key' &&
    providerId === runtimeDefault?.providerId &&
    modelId === runtimeDefault?.modelId;
  const allowsEffort =
    requested.thinking === undefined &&
    requested.reasoning !== false &&
    requested.variant !== '' &&
    requested.variant !== 'none-thinking';
  return sameManagedDefault && allowsEffort ? runtimeDefault?.thinking : requested.thinking;
}

function hasExplicitCreateThinkingSwitch(input: ConversationModelSelection): boolean {
  const effort = input.thinking?.effort;
  return (
    input.reasoning !== undefined ||
    input.variant !== undefined ||
    effort === 'on' ||
    effort === 'off'
  );
}

function disablesCreateThinking(input: ConversationModelSelection): boolean {
  return (
    input.reasoning === false ||
    input.variant === '' ||
    input.variant === 'none-thinking' ||
    input.thinking?.effort === 'off'
  );
}

function conflictsWithDefaultThinking(
  input: ConversationModelSelection,
  defaultThinking: ConversationModelThinkingSelection | undefined,
): boolean {
  if (disablesCreateThinking(input)) return true;
  const enablesThinking =
    input.reasoning === true || input.variant === 'thinking' || input.thinking?.effort === 'on';
  return enablesThinking && isThinkingEffortDisabled(defaultThinking?.effort);
}

function applyRuntimeDefaultCreateParameters(
  input: ConversationModelSelection,
  runtimeDefault: RuntimeDefaultModelSelection | undefined,
): ConversationModelSelection {
  const variant = hasExplicitCreateThinkingSwitch(input)
    ? input.variant
    : (input.variant ?? runtimeDefault?.variant);
  const contextLimit = input.contextLimit ?? runtimeDefault?.contextLimit;
  const thinking = conflictsWithDefaultThinking(input, runtimeDefault?.thinking)
    ? input.thinking
    : (input.thinking ?? runtimeDefault?.thinking);
  return {
    ...input,
    ...(variant === undefined ? {} : { variant }),
    ...(contextLimit === undefined ? {} : { contextLimit }),
    ...(thinking === undefined ? {} : { thinking }),
  };
}

function resolveCreateModelIdentity(
  input: ConversationModelSelection,
  runtimeDefault: RuntimeDefaultModelSelection | undefined,
): {
  readonly providerId: string;
  readonly modelId: string;
  readonly usesRuntimeDefault: boolean;
} {
  const explicitProviderId = input.providerId?.trim();
  const explicitModelId = input.modelId?.trim();
  const providerId = explicitProviderId || runtimeDefault?.providerId;
  const modelId = explicitModelId || runtimeDefault?.modelId;
  if (!providerId || !modelId) {
    throw new LocalModelProviderError(400, 'Model selection is incomplete', 'VALIDATION_ERROR');
  }
  return { providerId, modelId, usesRuntimeDefault: !explicitProviderId && !explicitModelId };
}

/** Resolves explicit create input before any Session record is written. */
export function resolveRequestedSessionModel(
  config: LocalRuntimeConfig,
  input: ConversationModelSelection,
): ConversationModelSelection {
  const runtimeDefault = readRuntimeDefaultModelSelection(config);
  const initial = resolveCreateModelIdentity(input, runtimeDefault);
  // A retired official model is replaced (its parameters do not carry over);
  // anything else is created as requested and the upstream decides.
  const outcome = resolveModelReplacement({
    config,
    providerId: initial.providerId,
    modelId: initial.modelId,
    preset: getRuntimePresetKey(),
    fallbacks: [runtimeDefault],
  });
  const replaced = outcome.kind === 'replaced';
  const providerId = replaced ? outcome.model.providerId : initial.providerId;
  const modelId = replaced ? outcome.model.modelId : initial.modelId;
  let requested: ConversationModelSelection = input;
  if (replaced) requested = { providerId, modelId };
  else if (initial.usesRuntimeDefault) {
    requested = applyRuntimeDefaultCreateParameters(input, runtimeDefault);
  }
  const thinking = resolveCreateThinking({
    runtimeDefault,
    config,
    requested,
    providerId,
    modelId,
  });
  const resolved = freezeManagedQueueModel(
    config,
    {},
    {
      provider_id: providerId,
      model_id: modelId,
      variant: requested.variant,
      reasoning: requested.reasoning,
      context_limit: requested.contextLimit,
      thinking,
    },
  );
  let variant = requested.variant;
  if (resolved?.reasoning !== undefined) variant = resolved.reasoning ? 'thinking' : '';
  return {
    providerId,
    modelId,
    variant,
    contextLimit: resolved?.context_limit,
    thinking: resolved?.thinking,
  };
}

export function freezeManagedQueueModel(
  config: LocalRuntimeConfig,
  session: SessionSelection,
  requested?: QueueSelection,
  frozenModel?: FrozenQueueSelection,
): QueueSelection | undefined {
  const saved = queueSessionModel(session, frozenModel);
  const inherited = inheritedQueueSelection(config, session, saved);
  const selection = requested ?? inherited;
  const requestedProvider = selection.provider_id ?? inherited.provider_id;
  const modelId = selection.model_id ?? inherited.model_id ?? '';
  // Only a listed managed model is frozen at admission. Anything else (another
  // route, or a model the catalog no longer lists) is left to Turn preparation,
  // which applies the replacement rule and repairs the Session.
  const model = listedManagedQueueModel(config, requestedProvider, modelId);
  if (!model) return requested;
  const provider = MANAGED_QUEUE_PROVIDER_ID;
  if (!requested && saved && !saved.parameterSnapshot) {
    return freezeLegacyQueueSelection(provider, modelId, model, selection);
  }
  const resolved = modelRefForModel(provider, modelId, model, {
    managed: true,
    variant: selection.variant,
    reasoning: selection.reasoning,
    contextLimit: selection.context_limit,
    thinking: selection.thinking,
    parameterSnapshot: selection.parameterSnapshot,
  });
  return frozenQueueSelection(provider, modelId, selection, resolved);
}

function queueSessionModel(session: SessionSelection, frozenModel?: FrozenQueueSelection) {
  if (session.sessionKind === 'task' && frozenModel) return frozenModel;
  return savedSessionModel(session, frozenModel);
}

const MANAGED_QUEUE_PROVIDER_ID = 'minimax';

function listedManagedQueueModel(
  config: LocalRuntimeConfig,
  provider: string | undefined,
  modelId: string,
) {
  if (provider !== MANAGED_QUEUE_PROVIDER_ID || config.minimaxModelSource === 'minimax_api_key')
    return undefined;
  const model = config.provider?.minimax?.models?.[modelId];
  return modelId && model && model.enabled !== false ? model : undefined;
}

function freezeLegacyQueueSelection(
  provider: string,
  modelId: string,
  model: Parameters<typeof modelRefForModel>[2],
  selection: QueueSelection,
): QueueSelection {
  const resolved = modelRefForModel(provider, modelId, model, {
    variant: selection.variant,
    thinking: selection.thinking,
  });
  const effort =
    resolved.thinking_level === ThinkingLevel.OFF
      ? undefined
      : readSelectedThinkingEffort({ ...resolved.capabilities });
  const context =
    Number.isSafeInteger(selection.context_limit) && Number(selection.context_limit) > 0
      ? selection.context_limit
      : resolved.context_window;
  return {
    provider_id: provider,
    model_id: modelId,
    variant: resolved.thinking_level === ThinkingLevel.OFF ? '' : 'thinking',
    reasoning: resolved.thinking_level !== ThinkingLevel.OFF,
    ...(context === undefined ? {} : { context_limit: context }),
    ...(effort ? { thinking: { effort } } : {}),
    parameterSnapshot: { context: 'legacy', effort: 'legacy' },
  };
}

function frozenQueueSelection(
  provider: string,
  modelId: string,
  selection: QueueSelection,
  resolved: ReturnType<typeof modelRefForModel>,
): QueueSelection {
  return {
    provider_id: provider,
    model_id: modelId,
    reasoning: resolved.thinking_level !== ThinkingLevel.OFF,
    ...(resolved.context_window === undefined ? {} : { context_limit: resolved.context_window }),
    ...(resolved.thinking_effort ? { thinking: { effort: resolved.thinking_effort } } : {}),
    parameterSnapshot: selection.parameterSnapshot ?? {
      context: selection.context_limit === undefined ? 'default' : 'selection',
      effort: selection.thinking?.effort === undefined ? 'default' : 'selection',
    },
  };
}

function inheritedQueueSelection(
  config: LocalRuntimeConfig,
  session: SessionSelection,
  frozen?: FrozenQueueSelection,
): QueueSelection {
  if (frozen)
    return {
      provider_id: frozen.providerId,
      model_id: frozen.modelId,
      variant: frozen.variant,
      thinking: frozen.thinking,
      context_limit: frozen.contextWindow,
      parameterSnapshot: frozen.parameterSnapshot,
    };
  if (session.effectiveModel) {
    const separator = session.effectiveModel.indexOf('/');
    return {
      provider_id: session.effectiveModel.slice(0, separator),
      model_id: session.effectiveModel.slice(separator + 1),
      variant: session.effectiveModelVariant ?? undefined,
      context_limit: session.effectiveModelContextWindow ?? undefined,
      thinking: session.effectiveModelThinking ?? undefined,
    };
  }
  const runtimeDefault = readRuntimeDefaultModelSelection(config);
  return {
    provider_id: runtimeDefault?.providerId ?? '',
    model_id: runtimeDefault?.modelId ?? '',
    variant: runtimeDefault?.variant,
    context_limit: runtimeDefault?.contextLimit,
    thinking: runtimeDefault?.thinking,
  };
}

const DEFAULT_OFFICIAL_TITLE_EFFORT = 'low';

function matchListedModelId(
  listed: readonly string[],
  modelId: string | undefined,
): string | undefined {
  if (!modelId) return undefined;
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return undefined;
  return listed.find((id) => id.trim().toLowerCase() === normalized);
}

function parseOfficialModelOverride(raw: string, providerId: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!trimmed.includes('/')) return trimmed;
  const parsed = parseSourceQualifiedModelKey(trimmed);
  if (!parsed || parsed.providerId !== providerId) return undefined;
  return parsed.modelId;
}

function matchEffortOption(
  options: readonly string[] | undefined,
  requested: string,
): string | undefined {
  if (!options) return undefined;
  const normalized = requested.trim().toLowerCase();
  return options.find((opt) => opt.trim().toLowerCase() === normalized);
}

/**
 * 解析官方托管渠道（managed_token_plan）下统一的默认 Flash / 轻量模型（当前供标题链路使用，
 * 后续其他轻量辅助能力可直接复用）。
 * 优先级：本地 config.defaultLightModel（同官方渠道，覆盖云端）> 云端下发
 * provider.minimax.defaultFlashModel；未配置且云端未下发、非官方渠道或目标不在可用目录中时返回 undefined。
 */
export function resolveOfficialDefaultFlashModel(
  config: LocalConversationRuntimeConfig,
  providerId: string,
): { readonly providerId: string; readonly modelId: string } | undefined {
  if (resolveModelCallRoute(config, providerId) !== 'managed_token_plan') {
    return undefined;
  }
  const listed = listRouteModelIds(config, providerId, getRuntimePresetKey());
  const explicitLight = parseSourceQualifiedModelKey(config.defaultLightModel);
  const normalizedLight = explicitLight
    ? (resolveLegacyMinimaxModel(config, explicitLight) ?? explicitLight)
    : undefined;
  if (normalizedLight && normalizedLight.providerId === providerId) {
    const matched = matchListedModelId(listed, normalizedLight.modelId);
    if (matched) return { providerId, modelId: matched };
    logger.warn(
      {
        event: 'official_default_flash_model_skipped',
        source: 'local_default_light_model',
        reason: 'not_listed',
        provider: providerId,
        wantedModelId: normalizedLight.modelId,
      },
      'Configured local defaultLightModel is not in the official catalog; falling back to cloud defaultFlashModel',
    );
  }
  const cloudDefault = readProviderDefaultFlashModel(config.provider?.[providerId]);
  if (!cloudDefault) return undefined;
  const matchedCloud = matchListedModelId(listed, cloudDefault);
  if (!matchedCloud) {
    logger.warn(
      {
        event: 'official_default_flash_model_skipped',
        source: 'cloud_default_flash_model',
        reason: 'not_listed',
        provider: providerId,
        wantedModelId: cloudDefault,
      },
      'Cloud-delivered defaultFlashModel is not in the official catalog; keeping session model',
    );
    return undefined;
  }
  return { providerId, modelId: matchedCloud };
}

function resolveExplicitTitleModelId(
  config: LocalConversationRuntimeConfig,
  providerId: string,
  configuredTitleModel: string,
): string | undefined {
  const wanted = parseOfficialModelOverride(configuredTitleModel, providerId);
  if (!wanted) {
    logger.warn(
      {
        event: 'session_title_model_override_skipped',
        reason: 'provider_mismatch',
        provider: providerId,
        configuredModel: configuredTitleModel,
      },
      'Ignoring sessionTitle.model that does not match the official managed provider',
    );
    return undefined;
  }
  const listed = listRouteModelIds(config, providerId, getRuntimePresetKey());
  const matched = matchListedModelId(listed, wanted);
  if (!matched) {
    logger.warn(
      {
        event: 'session_title_model_override_skipped',
        reason: 'not_listed',
        provider: providerId,
        wantedModelId: wanted,
      },
      'Configured sessionTitle.model is not listed in the official catalog; keeping session model',
    );
  }
  return matched;
}

/**
 * 标题辅助请求专用：仅在官方托管渠道（managed_token_plan）下生效。
 * 模型优先级：本地 sessionTitle.model（设为 null/空串可关闭）> 本地 defaultLightModel（同官方渠道）>
 * 云端下发 provider.minimax.defaultFlashModel；均未设置或不在当前目录中时返回 undefined，调用方保持原模型。
 * 思考档位取 sessionTitle.effort（默认 low，大小写不敏感匹配；不支持时告警并退回最低档）。
 */
export function resolveOfficialTitleModelRef(
  config: LocalConversationRuntimeConfig,
  selectedModel: IModelRef,
): IModelRef | undefined {
  if (resolveModelCallRoute(config, selectedModel.provider) !== 'managed_token_plan') {
    return undefined;
  }
  const configuredTitleModel = config.sessionTitle?.model;
  if (configuredTitleModel === null) return undefined;
  const targetModelId =
    typeof configuredTitleModel === 'string'
      ? resolveExplicitTitleModelId(config, selectedModel.provider, configuredTitleModel)
      : resolveOfficialDefaultFlashModel(config, selectedModel.provider)?.modelId;
  if (!targetModelId) return undefined;
  const targetModelConfig = modelConfigForRef(config, selectedModel.provider, targetModelId);
  const baseRef = modelRefForModel(selectedModel.provider, targetModelId, targetModelConfig, {
    managed: true,
  });
  const explicitEffort = normalizeModelThinkingEffort(config.sessionTitle?.effort);
  const desiredEffort = explicitEffort ?? DEFAULT_OFFICIAL_TITLE_EFFORT;
  const effortOptions = normalizeModelThinkingEffortOptions(
    targetModelConfig?.thinking?.effortOptions,
  );
  const matchedEffort = matchEffortOption(effortOptions, desiredEffort);
  if (matchedEffort) {
    const capabilities = { ...baseRef.capabilities };
    Reflect.set(capabilities, SELECTED_THINKING_EFFORT_CAPABILITY, matchedEffort);
    const result: IModelRef = {
      ...baseRef,
      capabilities,
      thinking_level: isThinkingEffortDisabled(matchedEffort)
        ? ThinkingLevel.OFF
        : ThinkingLevel.MINIMAL,
      thinking_effort: matchedEffort,
    };
    delete result.thinking_budgets;
    return result;
  }
  if (explicitEffort) {
    logger.warn(
      {
        event: 'session_title_effort_fallback',
        provider: selectedModel.provider,
        modelId: targetModelId,
        configuredEffort: explicitEffort,
      },
      'Configured sessionTitle.effort is not supported by the title model; using minimum thinking',
    );
  }
  return withMinimumModelThinking(baseRef, targetModelConfig);
}

export type { LocalModelThinkingBudgets } from '../../../infra/conversation/model-selection.js';
export type { LocalModelThinkingSelection } from '../../../infra/conversation/model-selection.js';
export type { LocalModelOverride } from '../../../infra/conversation/model-selection.js';
export { readLocalModelThinkingSelection } from '../../../infra/conversation/model-selection.js';
export { readPersistedLocalModelThinkingSelection } from '../../../infra/conversation/model-selection.js';
export { readLocalModelOverride } from '../../../infra/conversation/model-selection.js';
