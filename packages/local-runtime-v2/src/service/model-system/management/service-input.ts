import type { LocalModelConfig, ModelProviderTestApi, UserModelInputView } from '../contracts.js';
import { LocalModelProviderError } from '../contracts.js';
import {
  MIN_MODEL_CONTEXT_WINDOW,
  formatModelContextWindowTooSmallMessage,
} from '../connectivity/context-window-floor.js';
import { isModelProviderApi } from '../identity.js';
import {
  isMiniMaxM3ModelId,
  normalizeModelThinkingEffortOptions,
} from '../resolution/model-ref.js';

const MASKED_KEY_MARKER = '****';

/** Absent and blank both fail: a new provider needs one usable credential source. */
export function assertValidRawApiKey(apiKey: string | undefined): string {
  const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmed) {
    throw new LocalModelProviderError(400, 'API key must not be empty', 'INVALID_API_KEY');
  }
  if (trimmed.includes(MASKED_KEY_MARKER)) {
    throw new LocalModelProviderError(
      400,
      'API key looks masked; provide the raw key',
      'INVALID_API_KEY',
    );
  }
  return trimmed;
}

/**
 * Credential source states a provider write can produce. `keep` on an existing
 * provider means "leave the stored key alone"; `clear` removes it.
 */
export type ProviderCredentialUpdate =
  | { readonly kind: 'keep' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'set'; readonly apiKey: string };

export function normalizeProviderCredentialUpdate(input: {
  readonly apiKey?: string;
}): ProviderCredentialUpdate {
  if (input.apiKey === undefined) return { kind: 'keep' };
  if (input.apiKey.trim() === '') return { kind: 'clear' };
  return { kind: 'set', apiKey: assertValidRawApiKey(input.apiKey) };
}

/** Writes the resolved credential source onto provider options. */
export function applyProviderCredentialUpdate(
  options: Record<string, unknown>,
  update: ProviderCredentialUpdate,
): void {
  if (update.kind === 'set') {
    options.apiKey = update.apiKey;
    return;
  }
  if (update.kind === 'clear') delete options.apiKey;
}

export function normalizeApiFormat(
  apiFormat: string | undefined,
): ModelProviderTestApi | undefined {
  const trimmed = apiFormat?.trim();
  if (!trimmed) return undefined;
  if (!isModelProviderApi(trimmed)) {
    throw new LocalModelProviderError(
      400,
      `Unsupported api_format "${trimmed}"`,
      'INVALID_API_FORMAT',
    );
  }
  return trimmed;
}

export function normalizeHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const normalized: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim();
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!name || !value) {
      throw new LocalModelProviderError(
        400,
        'Header name and value must not be empty',
        'INVALID_HEADERS',
      );
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new LocalModelProviderError(400, `Duplicate header "${name}"`, 'INVALID_HEADERS');
    }
    seen.add(key);
    normalized[name] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeHeaderNames(names: string[] | undefined): string[] {
  if (!names) return [];
  const normalized = names.map((name) => name.trim()).filter(Boolean);
  if (new Set(normalized.map((name) => name.toLowerCase())).size !== normalized.length) {
    throw new LocalModelProviderError(400, 'Duplicate header names', 'INVALID_HEADERS');
  }
  return normalized;
}

export function removeHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const normalized = name.toLowerCase();
  for (const currentName of Object.keys(headers)) {
    if (currentName.toLowerCase() === normalized) delete headers[currentName];
  }
}

export function modelsFromInputs(
  models: UserModelInputView[],
  existingModels?: Record<string, LocalModelConfig>,
  implicitCustomProviderThinking = false,
): Record<string, LocalModelConfig> {
  const out: Record<string, LocalModelConfig> = {};
  for (const model of models) {
    const modelId = model.modelId?.trim();
    if (!modelId) {
      throw new LocalModelProviderError(400, 'model_id must not be empty', 'VALIDATION_ERROR');
    }
    const existing = existingModels?.[modelId];
    out[modelId] = modelFromInput(model, existing, implicitCustomProviderThinking);
  }
  return out;
}

function modelFromInput(
  model: UserModelInputView,
  existing: LocalModelConfig | undefined,
  implicitCustomProviderThinking: boolean,
): LocalModelConfig {
  const effortOptions = normalizeModelThinkingEffortOptions(model.effortOptions);
  const defaultThinkingConfig = defaultThinkingConfigForInput(
    model,
    existing,
    effortOptions,
    implicitCustomProviderThinking,
  );
  const nextModel: LocalModelConfig = {
    ...existing,
    ...modelMetadataFields(model, existing?.limit?.context),
    ...(model.capabilities
      ? { capabilities: { ...existing?.capabilities, ...model.capabilities } }
      : {}),
    ...modelReasoningFields(model, effortOptions, defaultThinkingConfig),
    ...modelThinkingConfigFields(model, defaultThinkingConfig),
    ...modelEffortFields(effortOptions),
  };
  if (model.reasoning === false && !model.thinkingConfig?.mode) {
    delete nextModel.thinking_config;
  }
  clearAnsweredThinkingTiers(nextModel, model, effortOptions);
  return nextModel;
}

/**
 * Whether the input answers for the thinking tiers at all. A partial patch
 * (`limit`, `displayName`) never mentions them and keeps the stored tiers.
 */
function answersThinkingTiers(model: UserModelInputView): boolean {
  return model.effortOptions !== undefined || model.reasoning === false;
}

/**
 * An answering input owns the stored tiers: tiers that normalize to nothing, or
 * an explicit `reasoning: false` without tiers, must not survive the
 * `...existing` spread as stale thinking metadata. Otherwise a refresh that
 * reports "this model cannot think" would keep reporting the saved tiers.
 */
function clearAnsweredThinkingTiers(
  target: LocalModelConfig,
  model: UserModelInputView,
  effortOptions: string[] | undefined,
): void {
  if (effortOptions || !answersThinkingTiers(model)) return;
  const thinking = { ...(target.thinking ?? {}) };
  delete (thinking as Record<string, unknown>).effort;
  delete (thinking as Record<string, unknown>).defaultEffort;
  delete thinking.effortOptions;
  if (Object.keys(thinking).length > 0) target.thinking = thinking;
  else delete target.thinking;
}

function defaultThinkingConfigForInput(
  model: UserModelInputView,
  existing: LocalModelConfig | undefined,
  effortOptions: string[] | undefined,
  implicitCustomProviderThinking: boolean,
): LocalModelConfig['thinking_config'] | undefined {
  if (!implicitCustomProviderThinking) return undefined;
  if (model.reasoning === false || effortOptions || model.thinkingConfig?.mode) return undefined;
  if (existing !== undefined) return undefined;
  return { mode: 'switchable', default_value: 'true' };
}

function modelMetadataFields(
  model: UserModelInputView,
  existingContextLimit?: number,
): Partial<LocalModelConfig> {
  const fields: Partial<LocalModelConfig> = {};
  const configurationSource = normalizeModelConfigurationSource(model.configurationSource);
  const limit = normalizeModelLimit(model.limit, existingContextLimit);
  if (model.displayName) fields.name = model.displayName;
  if (configurationSource) fields.configuration_source = configurationSource;
  if (model.enabled !== undefined) fields.enabled = model.enabled;
  if (model.attachment !== undefined) fields.attachment = model.attachment;
  if (model.toolCall !== undefined) fields.tool_call = model.toolCall;
  if (model.temperature !== undefined) fields.temperature = model.temperature;
  if (model.modalities) fields.modalities = model.modalities as LocalModelConfig['modalities'];
  if (limit) fields.limit = limit;
  return fields;
}

function modelReasoningFields(
  model: UserModelInputView,
  effortOptions: string[] | undefined,
  defaultThinkingConfig: LocalModelConfig['thinking_config'] | undefined,
): Partial<LocalModelConfig> {
  if (model.reasoning !== undefined) return { reasoning: model.reasoning };
  return effortOptions || defaultThinkingConfig ? { reasoning: true } : {};
}

function modelThinkingConfigFields(
  model: UserModelInputView,
  defaultThinkingConfig: LocalModelConfig['thinking_config'] | undefined,
): Partial<LocalModelConfig> {
  if (!model.thinkingConfig?.mode) {
    return defaultThinkingConfig ? { thinking_config: defaultThinkingConfig } : {};
  }
  return {
    thinking_config: {
      mode: model.thinkingConfig.mode,
      ...(model.thinkingConfig.defaultValue
        ? { default_value: model.thinkingConfig.defaultValue }
        : {}),
    } as LocalModelConfig['thinking_config'],
  };
}

function modelEffortFields(effortOptions: string[] | undefined): Partial<LocalModelConfig> {
  return effortOptions ? { thinking: { effortOptions } } : {};
}

function normalizeModelConfigurationSource(
  value: string | undefined,
): NonNullable<LocalModelConfig['configuration_source']> | undefined {
  if (value === undefined) return undefined;
  if (value === 'manual' || value === 'discovered') return value;
  throw new LocalModelProviderError(
    400,
    'configuration_source must be manual or discovered',
    'VALIDATION_ERROR',
  );
}

export function mergeModelsFromInputs(
  existing: Record<string, LocalModelConfig> | undefined,
  models: UserModelInputView[],
  implicitCustomProviderThinking = false,
): Record<string, LocalModelConfig> {
  const normalized = modelsFromInputs(models, existing, implicitCustomProviderThinking);
  return Object.fromEntries(models.map((input) => mergeModelInput(input, existing, normalized)));
}

function mergeModelInput(
  input: UserModelInputView,
  existing: Record<string, LocalModelConfig> | undefined,
  normalized: Record<string, LocalModelConfig>,
): [string, LocalModelConfig] {
  const modelId = input.modelId.trim();
  const current = existing?.[modelId];
  const patch = normalized[modelId];
  if (!current || !patch) return [modelId, patch ?? {}];
  const merged = mergeModelConfig(current, patch);
  applyEffortOptions(merged, current, patch, input);
  applyThinkingCleanup(merged, modelId, input);
  return [modelId, merged];
}

function mergeModelConfig(current: LocalModelConfig, patch: LocalModelConfig): LocalModelConfig {
  return {
    ...current,
    ...patch,
    ...(patch.limit ? { limit: { ...current.limit, ...patch.limit } } : {}),
    ...(patch.modalities ? { modalities: { ...current.modalities, ...patch.modalities } } : {}),
    ...(patch.thinking_config
      ? { thinking_config: { ...current.thinking_config, ...patch.thinking_config } }
      : {}),
  };
}

function applyEffortOptions(
  merged: LocalModelConfig,
  current: LocalModelConfig,
  patch: LocalModelConfig,
  input: UserModelInputView,
): void {
  if (!answersThinkingTiers(input)) return;
  // Read the answer from the input itself: `patch` spreads `existing`, so a
  // stale `patch.thinking.effortOptions` must never decide the outcome.
  const effortOptions = normalizeModelThinkingEffortOptions(input.effortOptions);
  const thinking = { ...(current.thinking ?? {}), ...(patch.thinking ?? {}) };
  delete (thinking as Record<string, unknown>).effort;
  delete (thinking as Record<string, unknown>).defaultEffort;
  if (effortOptions) thinking.effortOptions = effortOptions;
  else delete thinking.effortOptions;
  if (Object.keys(thinking).length > 0) merged.thinking = thinking;
  else delete merged.thinking;
}

function applyThinkingCleanup(
  merged: LocalModelConfig,
  modelId: string,
  input: UserModelInputView,
): void {
  if (input.reasoning === false && !input.thinkingConfig?.mode) delete merged.thinking_config;
  if (!isMiniMaxM3ModelId(modelId)) return;
  delete merged.thinking_config;
  delete merged.variants;
}

function normalizeModelLimit(
  limit: UserModelInputView['limit'],
  existingContextLimit?: number,
): LocalModelConfig['limit'] | undefined {
  if (!limit) return undefined;
  for (const [name, value] of Object.entries(limit)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new LocalModelProviderError(
        400,
        `Model ${name} limit must be a positive integer`,
        'VALIDATION_ERROR',
      );
    }
  }
  assertModelContextWindowFloor(limit.context, existingContextLimit);
  return {
    ...(limit.context !== undefined ? { context: limit.context } : {}),
    ...(limit.output !== undefined ? { output: limit.output } : {}),
  };
}

function assertModelContextWindowFloor(
  contextLimit: number | undefined,
  existingContextLimit: number | undefined,
): void {
  if (
    contextLimit !== undefined &&
    contextLimit < MIN_MODEL_CONTEXT_WINDOW &&
    contextLimit !== existingContextLimit
  ) {
    throw new LocalModelProviderError(
      400,
      formatModelContextWindowTooSmallMessage(contextLimit),
      'VALIDATION_ERROR',
    );
  }
}
