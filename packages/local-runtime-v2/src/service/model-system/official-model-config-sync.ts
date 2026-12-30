import { isDeepStrictEqual } from 'node:util';
import { readProviderDefaultFlashModel, type ModelContextWindowOptionBadge } from '@mavis/config';
import type { LocalModelConfig, LocalProviderConfig } from '../../infra/config/types.js';

type RefreshReason = 'network' | 'http' | 'invalid' | 'write';
/** Callers wait for the refresh, so an unreachable gateway is retried at most once a minute. */
const FETCH_FAILURE_RETRY_MS = 60_000;
type OfficialModelProviderConfig = Omit<LocalProviderConfig, 'models'> & {
  models: Record<string, LocalModelConfig>;
};

export class OfficialModelConfigFetchError extends Error {
  constructor(
    readonly reason: Exclude<RefreshReason, 'invalid' | 'write'>,
    readonly status?: number,
  ) {
    super(
      reason === 'http'
        ? 'Official model config request failed'
        : 'Official model config unavailable',
    );
  }
}

export function resolveOfficialModelConfigUrl(
  managedBaseUrl: string,
  region: string,
  buildEnv: string,
): string {
  const url = new URL('/mavis/api/v1/models', managedBaseUrl);
  url.searchParams.set('region', region);
  url.searchParams.set('buildEnv', buildEnv);
  return url.toString();
}

export async function fetchOfficialModelConfig(
  url: string,
  fetchImpl: typeof fetch = fetch,
  accessToken?: string,
  routingHeaders: Record<string, string> = {},
): Promise<unknown> {
  let response: Response;
  const token = accessToken?.trim();
  try {
    response = await fetchImpl(url, {
      headers: {
        Accept: 'application/json',
        ...routingHeaders,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new OfficialModelConfigFetchError('network');
  }
  if (!response.ok) throw new OfficialModelConfigFetchError('http', response.status);
  return response.json();
}

export interface OfficialModelConfigSyncDeps {
  fetchSnapshot(): Promise<unknown>;
  writeProvider(provider: OfficialModelProviderConfig): Promise<void>;
  nowMs?: () => number;
  metrics?: {
    counter(name: string, value: number, labels?: Record<string, string>): void;
    histogram(name: string, value: number, labels?: Record<string, string>): void;
  };
  logger?: {
    warn(fields: Record<string, unknown>, message: string): void;
  };
}

interface ValidSnapshot {
  version: string;
  ttlMs: number;
  provider: OfficialModelProviderConfig;
  diagnostics: Array<{ model_id: string; field: string }>;
}

/** On-demand, last-known-good refresh for the managed MiniMax model catalog. */
export class OfficialModelConfigSync {
  private expiresAt = 0;
  private inFlight?: Promise<void>;
  private readonly nowMs: () => number;

  constructor(private readonly deps: OfficialModelConfigSyncDeps) {
    this.nowMs = deps.nowMs ?? Date.now;
  }

  refreshIfStale(): Promise<void> {
    if (this.nowMs() < this.expiresAt) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.refreshAndClear();
    return this.inFlight;
  }

  private async refreshAndClear(): Promise<void> {
    try {
      await this.refresh();
    } finally {
      this.inFlight = undefined;
    }
  }

  private async refresh(): Promise<void> {
    const startedAt = this.nowMs();
    let version: string | undefined;
    try {
      const rawSnapshot = await this.deps.fetchSnapshot();
      version = safeSnapshotVersion(rawSnapshot);
      const snapshot = parseSnapshot(rawSnapshot);
      version = snapshot.version;
      for (const diagnostic of snapshot.diagnostics) {
        this.deps.logger?.warn(
          { event: 'official_model_parameter_invalid', ...diagnostic },
          'Ignoring invalid optional model configuration',
        );
      }
      try {
        await this.deps.writeProvider(snapshot.provider);
      } catch {
        throw new Error('write');
      }
      this.expiresAt = this.nowMs() + snapshot.ttlMs;
      this.observe('success');
    } catch (error) {
      if (error instanceof OfficialModelConfigFetchError) {
        this.expiresAt = this.nowMs() + FETCH_FAILURE_RETRY_MS;
      }
      const reason = refreshReason(error);
      this.observe('failure', reason);
      this.deps.logger?.warn(
        {
          event: 'official_model_config_refresh_failed',
          reason,
          ...(error instanceof OfficialModelConfigFetchError && error.status !== undefined
            ? { status: error.status }
            : {}),
          ...(version ? { version } : {}),
        },
        'Official model config refresh failed; retaining last-known-good config',
      );
    } finally {
      this.deps.metrics?.histogram(
        'official_model_config_refresh_duration_ms',
        Math.max(0, this.nowMs() - startedAt),
      );
    }
  }

  private observe(status: 'success' | 'failure', reason?: RefreshReason): void {
    this.deps.metrics?.counter('official_model_config_refresh_total', 1, {
      status,
      ...(reason ? { reason } : {}),
    });
  }
}

function safeSnapshotVersion(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.version !== 'string') return undefined;
  const version = value.version.trim();
  return version || undefined;
}

function parseSnapshot(value: unknown): ValidSnapshot {
  const root = requireRecord(value, 'response');
  const version = requireNonEmptyString(root.version, 'version');
  const ttlSeconds = requirePositiveInteger(root.ttlSeconds, 'ttlSeconds');
  if (!Array.isArray(root.providers)) throw new Error('providers');
  const minimax = root.providers.find(
    (provider) => isRecord(provider) && provider.providerId === 'minimax',
  );
  if (!minimax) throw new Error('minimax_provider');
  const config = requireRecord(minimax.config, 'minimax_config');
  const models = requireRecord(config.models, 'minimax_models');
  if (Object.keys(models).length === 0) throw new Error('minimax_models');

  const canonicalModels: Record<string, LocalModelConfig> = {};
  const diagnostics: ValidSnapshot['diagnostics'] = [];
  for (const [modelId, rawModel] of Object.entries(models)) {
    if (!modelId.trim()) throw new Error('model_id');
    canonicalModels[modelId] = parseModel(rawModel, (field) =>
      diagnostics.push({ model_id: modelId, field }),
    );
  }

  const provider = structuredClone(config) as OfficialModelProviderConfig & Record<string, unknown>;
  provider.models = canonicalModels;
  if (
    config.model_order !== undefined &&
    (!Array.isArray(config.model_order) ||
      !config.model_order.every((modelId) => typeof modelId === 'string'))
  ) {
    delete provider.model_order;
  }
  applyDefaultFlashModel(provider, config);
  return { version, ttlMs: ttlSeconds * 1_000, provider, diagnostics };
}

function applyDefaultFlashModel(
  provider: OfficialModelProviderConfig & Record<string, unknown>,
  config: Record<string, unknown>,
): void {
  const value = readProviderDefaultFlashModel({
    defaultFlashModel: config.default_flash_model ?? config.defaultFlashModel,
  });
  delete provider.default_flash_model;
  if (value) provider.defaultFlashModel = value;
  else delete provider.defaultFlashModel;
}

function validateModelLimits(value: unknown): void {
  if (value === undefined) return;
  const limit = requireRecord(value, 'limit');
  if (limit.context !== undefined) requirePositiveInteger(limit.context, 'limit.context');
  if (limit.output !== undefined) requirePositiveInteger(limit.output, 'limit.output');
}

function parseModel(rawValue: unknown, diagnose: (field: string) => void): LocalModelConfig {
  const raw = requireRecord(rawValue, 'model');
  validateModelLimits(raw.limit);
  const errors: NonNullable<LocalModelConfig['parameterErrors']> = {};
  const optional = <T>(
    field: string,
    parse: () => T,
    errorKey?: keyof typeof errors,
  ): T | undefined => {
    try {
      return parse();
    } catch {
      diagnose(field);
      if (errorKey) errors[errorKey] = true;
      return undefined;
    }
  };
  const contextOptions = optional(
    'context_window_options',
    () =>
      parsePositiveIntegerOptions(
        aliasValue(raw.context_window_options, raw.contextWindowOptions, 'context_options'),
      ),
    'contextOptions',
  );
  const contextOptionHints = optional('context_window_option_hints', () =>
    parseContextWindowOptionHints(
      aliasValue(
        raw.context_window_option_hints,
        raw.contextWindowOptionHints,
        'context_option_hints',
      ),
      contextOptions,
    ),
  );
  const contextOptionBadges = optional('context_window_option_badges', () =>
    parseContextWindowOptionBadges(
      aliasValue(
        raw.context_window_option_badges,
        raw.contextWindowOptionBadges,
        'context_option_badges',
      ),
      contextOptions,
    ),
  );
  const hint = optional('hint', () => {
    if (raw.hint === undefined) return undefined;
    return requireNonEmptyString(raw.hint, 'hint');
  });
  const advisorRecommended = optional('advisor_recommended', () =>
    parseOptionalBoolean(
      aliasValue(raw.advisor_recommended, raw.advisorRecommended, 'advisor_recommended'),
      'advisor_recommended',
    ),
  );
  const thinkingConfig = readThinkingConfig(raw, diagnose, optional);
  const thinking = raw.thinking === undefined ? {} : { ...requireRecord(raw.thinking, 'thinking') };
  const effortOptions = optional(
    'effort_options',
    () => {
      const value = aliasValue(raw.effort_options, thinking.effortOptions, 'effort_options');
      if (value === undefined || (Array.isArray(value) && value.length === 0)) return undefined;
      if (!Array.isArray(value)) throw new Error('effort_options');
      const options = value.map((item) => requireNonEmptyString(item, 'effort_options'));
      if (new Set(options).size !== options.length) throw new Error('effort_options');
      return options;
    },
    'effortOptions',
  );
  const defaultEffort = errors.effortOptions
    ? undefined
    : optional('default_effort', () => {
        const value = aliasValue(raw.default_effort, thinking.defaultEffort, 'default_effort');
        if (value === undefined) return undefined;
        const effort = requireNonEmptyString(value, 'default_effort');
        if (effortOptions && !effortOptions.includes(effort)) throw new Error('default_effort');
        return effort;
      });
  delete thinking.effortOptions;
  delete thinking.defaultEffort;
  if (effortOptions) thinking.effortOptions = effortOptions;
  if (defaultEffort) thinking.defaultEffort = defaultEffort;
  const model = cloneModelWithoutParsedFields(raw);
  if (thinkingConfig) model.thinking_config = thinkingConfig as LocalModelConfig['thinking_config'];
  if (contextOptions) model.contextWindowOptions = contextOptions;
  if (contextOptionHints) model.contextWindowOptionHints = contextOptionHints;
  applyContextWindowOptionBadges(model, contextOptionBadges);
  applyModelHint(model, hint);
  applyAdvisorRecommended(model, advisorRecommended);
  if (Object.keys(thinking).length) model.thinking = thinking;
  else delete model.thinking;
  if (Object.keys(errors).length) model.parameterErrors = errors;
  return model;
}

/**
 * Applies the usage hint delivered with the model. `cloneModelWithoutParsedFields` already
 * dropped the raw field, so an absent or rejected hint leaves the model without one.
 */
function applyModelHint(
  model: LocalModelConfig & Record<string, unknown>,
  hint: string | undefined,
): void {
  if (hint) model.hint = hint;
}

/** 官方下发的上下文窗口标签；没下发或校验不过时模型上不留这个字段。 */
function applyContextWindowOptionBadges(
  model: LocalModelConfig & Record<string, unknown>,
  badges: Record<string, ModelContextWindowOptionBadge> | undefined,
): void {
  if (badges) model.contextWindowOptionBadges = badges;
}

/** The official advisor recommendation; an absent or rejected one leaves the model without it. */
function applyAdvisorRecommended(
  model: LocalModelConfig & Record<string, unknown>,
  advisorRecommended: boolean | undefined,
): void {
  if (advisorRecommended !== undefined) model.advisorRecommended = advisorRecommended;
}

/** Clones the raw model minus the fields `parseModel` re-derives in normalized form. */
function cloneModelWithoutParsedFields(
  raw: Record<string, unknown>,
): LocalModelConfig & Record<string, unknown> {
  const model = structuredClone(raw) as LocalModelConfig & Record<string, unknown>;
  for (const field of [
    'context_window_options',
    'contextWindowOptions',
    'context_window_option_hints',
    'contextWindowOptionHints',
    'context_window_option_badges',
    'contextWindowOptionBadges',
    'effort_options',
    'default_effort',
    'hint',
    'advisor_recommended',
    'advisorRecommended',
    'parameterErrors',
  ])
    delete model[field];
  return model;
}

function readThinkingConfig(
  raw: Record<string, unknown>,
  diagnose: (field: string) => void,
  optional: <T>(
    field: string,
    parse: () => T,
    errorKey?: 'effortOptions' | 'contextOptions',
  ) => T | undefined,
) {
  const thinkingConfig =
    raw.thinking_config === undefined
      ? undefined
      : { ...requireRecord(raw.thinking_config, 'thinking_config') };
  if (thinkingConfig) {
    const mode = thinkingConfig.mode;
    if (!['switchable', 'forced_on', 'forced_off', 'hidden'].includes(String(mode))) {
      diagnose('thinking_config.mode');
      delete thinkingConfig.mode;
    }
    const defaultValue = optional('thinking_config.default_value', () => {
      const value = aliasValue(
        thinkingConfig.default_value,
        thinkingConfig.defaultValue,
        'thinking_default',
      );
      if (value !== undefined && value !== 'true' && value !== 'false')
        throw new Error('thinking_default');
      return value;
    });
    delete thinkingConfig.defaultValue;
    delete thinkingConfig.default_value;
    if (defaultValue !== undefined) thinkingConfig.default_value = defaultValue;
  }
  return thinkingConfig;
}

function aliasValue(primary: unknown, legacy: unknown, reason: string): unknown {
  if (primary !== undefined && legacy !== undefined && !isDeepStrictEqual(primary, legacy))
    throw new Error(reason);
  return primary !== undefined ? primary : legacy;
}

function parseContextWindowOptionHints(
  value: unknown,
  options: number[] | undefined,
): Record<string, 'higher_usage'> | undefined {
  if (value === undefined) return undefined;
  const entries = Object.entries(requireRecord(value, 'context_option_hints'));
  if (!options || entries.length === 0) throw new Error('context_option_hints');
  for (const [key, hint] of entries) {
    const option = Number(key);
    if (
      !Number.isSafeInteger(option) ||
      option <= 0 ||
      String(option) !== key ||
      !options.includes(option) ||
      hint !== 'higher_usage'
    ) {
      throw new Error('context_option_hints');
    }
  }
  return Object.fromEntries(entries) as Record<string, 'higher_usage'>;
}

/**
 * 解析官方目录下发的上下文窗口选项标签。key 必须是该模型已有的窗口档位，label 至少有一条非空文案；
 * 结构不对时整个字段作废（由调用方记诊断）。style 不认识的条目只跳过该条，留给以后新增样式。
 */
function parseContextWindowOptionBadges(
  value: unknown,
  options: number[] | undefined,
): Record<string, ModelContextWindowOptionBadge> | undefined {
  if (value === undefined) return undefined;
  const entries = Object.entries(requireRecord(value, 'context_option_badges'));
  if (!options || entries.length === 0) throw new Error('context_option_badges');
  const badges: Record<string, ModelContextWindowOptionBadge> = {};
  for (const [key, rawBadge] of entries) {
    requireOfferedContextOption(key, options);
    const badge = parseContextWindowOptionBadge(rawBadge);
    if (badge) badges[key] = badge;
  }
  // 全部条目都因样式不认识被跳过时，记一条字段诊断并返回 undefined，方便排查服务端格式错配。
  if (Object.keys(badges).length === 0) throw new Error('context_option_badges');
  return badges;
}

function requireHttpUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('context_option_badges');
  }
  return raw;
}

/** key 必须是十进制的正整数档位，并且是该模型提供的窗口选项。 */
function requireOfferedContextOption(key: string, options: number[]): void {
  const option = Number(key);
  if (!Number.isSafeInteger(option) || option <= 0 || String(option) !== key) {
    throw new Error('context_option_badges');
  }
  if (!options.includes(option)) throw new Error('context_option_badges');
}

function parseLocalizedTextMap(raw: unknown): Record<string, string> {
  const map = Object.fromEntries(
    Object.entries(requireRecord(raw, 'context_option_badges')).map(([locale, text]) => [
      locale,
      requireNonEmptyString(text, 'context_option_badges').trim(),
    ]),
  );
  if (Object.keys(map).length === 0) throw new Error('context_option_badges');
  return map;
}

/** 解析一条标签；结构不对时抛错，style 不认识时返回 undefined 让调用方跳过。 */
function parseContextWindowOptionBadge(value: unknown): ModelContextWindowOptionBadge | undefined {
  const badge = requireRecord(value, 'context_option_badges');
  const label = parseLocalizedTextMap(badge.label);
  const tooltip = badge.tooltip === undefined ? undefined : parseLocalizedTextMap(badge.tooltip);
  const link =
    badge.link === undefined
      ? undefined
      : requireHttpUrl(requireNonEmptyString(badge.link, 'context_option_badges').trim());
  if (badge.style !== 'outline' && badge.style !== 'filled') return undefined;
  return {
    label,
    style: badge.style,
    ...(link ? { link } : {}),
    ...(tooltip ? { tooltip } : {}),
  };
}

function parsePositiveIntegerOptions(value: unknown): number[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.length === 0) return undefined;
  if (!Array.isArray(value)) throw new Error('context_options');
  const options = value.map((item) => requirePositiveInteger(item, 'context_options'));
  if (new Set(options).size !== options.length) throw new Error('context_options');
  return options;
}

function refreshReason(error: unknown): RefreshReason {
  if (error instanceof OfficialModelConfigFetchError) return error.reason;
  return error instanceof Error && error.message === 'write' ? 'write' : 'invalid';
}

function requirePositiveInteger(value: unknown, reason: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0 || Number(value) > 2_147_483_647)
    throw new Error(reason);
  return Number(value);
}

function parseOptionalBoolean(value: unknown, reason: string): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') throw new Error(reason);
  return value;
}

function requireNonEmptyString(value: unknown, reason: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(reason);
  return value.trim();
}

function requireRecord(value: unknown, reason: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(reason);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
