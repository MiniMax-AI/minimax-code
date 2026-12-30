import { createHash } from 'node:crypto';
import {
  getConfig,
  getRuntimePresetKey,
  isBackgroundTelemetryDisabled,
  resolveModelAvailability,
} from '@mavis/config';
import { logger as runtimeLogger } from '@mavis/shared/local-runtime-logging';
import {
  SUBAGENT_MODEL_RULES_CONFIG_KEY,
  matchSubagentModelRule,
  parseSubagentModelRulesDocument,
  type ParsedSubagentModelRules,
  type SubagentModelRule,
  type SubagentModelRuleConfigState,
  type SubagentModelRuleDrop,
  type SubagentModelRuleDropReason,
  type SubagentModelRuleModelOptions,
} from '@mavis/shared/subagent-model-rules';

import { createCommonConfigStore, type CommonConfigStore } from './common-config-store.js';
import { modelConfigForRef } from './catalog/list-models.js';
import { CUSTOM_PROVIDER_ID_PREFIX, MANAGED_MINIMAX_PROVIDER_ID } from './identity.js';
import {
  normalizeModelThinkingEffort,
  normalizeModelThinkingEffortOptions,
  resolveMiniMaxM3ThinkingMode,
} from './resolution/model-ref.js';
import { parseSourceQualifiedModelKey } from './resolution/model-key.js';
import type { LocalConversationRuntimeConfig, LocalModelConfig } from './contracts.js';

export {
  SUBAGENT_MODEL_RULES_CONFIG_KEY,
  matchSubagentModelRule,
  type ParsedSubagentModelRules,
  type SubagentModelRule,
  type SubagentModelRuleConfigState,
  type SubagentModelRuleDrop,
  type SubagentModelRuleDropReason,
  type SubagentModelRuleModelOptions,
};

export interface SubagentModelRuleCatalog {
  /** `undefined` when the current catalog does not list the model at all. */
  readonly optionsFor: (model: string) => SubagentModelRuleModelOptions | undefined;
  readonly isAvailable: (model: string) => boolean;
}

export type SubagentModelRuleReason =
  | 'substituted'
  | 'config_unavailable'
  | 'no_rule_match'
  | 'target_agent_has_model'
  | 'target_agent_follows_parent'
  | 'task_specified_model'
  | 'target_unavailable'
  | 'error';

export interface SubagentModelRuleDecision {
  readonly decision: 'substituted' | 'kept';
  readonly reason: SubagentModelRuleReason;
  readonly matchedRuleId?: string;
  readonly rule?: SubagentModelRule;
}

export interface SubagentModelRuleLogSink {
  info(fields: Readonly<Record<string, unknown>>, message?: string): void;
  warn(fields: Readonly<Record<string, unknown>>, message?: string): void;
}

export interface SubagentModelRuleRuntime {
  /** Reads the cached config value and parses it against the current catalog. */
  read(config: LocalConversationRuntimeConfig): ParsedSubagentModelRules;
  close(): void;
}

/** Reads a model's selectable effort / context options out of the live catalog. */
export function subagentModelRuleCatalog(
  config: LocalConversationRuntimeConfig,
): SubagentModelRuleCatalog {
  const optionsFor = (model: string): SubagentModelRuleModelOptions | undefined => {
    const parsed = parseSourceQualifiedModelKey(model);
    if (!parsed) return undefined;
    const modelConfig = modelConfigForRef(config, parsed.providerId, parsed.modelId);
    if (!modelConfig) return undefined;
    return {
      ...effortFacts(config, parsed.providerId, parsed.modelId, modelConfig),
      ...contextFacts(modelConfig),
    };
  };
  return {
    optionsFor,
    isAvailable: (model: string): boolean => {
      const parsed = parseSourceQualifiedModelKey(model);
      if (!parsed) return false;
      return resolveModelAvailability({
        config,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        preset: getRuntimePresetKey(),
        source: 'config_default',
      }).available;
    },
  };
}

/** The effort facts the resolver accepts for one catalog entry. */
function effortFacts(
  config: LocalConversationRuntimeConfig,
  providerId: string,
  modelId: string,
  modelConfig: LocalModelConfig,
): Pick<
  SubagentModelRuleModelOptions,
  'effortOptions' | 'thinkingMode' | 'defaultEffort' | 'switchableThinking'
> {
  const managed =
    providerId === MANAGED_MINIMAX_PROVIDER_ID && config.minimaxModelSource !== 'minimax_api_key';
  const effortOptions = normalizeModelThinkingEffortOptions(modelConfig.thinking?.effortOptions);
  const thinkingMode = modelConfig.thinking_config?.mode;
  const defaultEffort = managed
    ? normalizeModelThinkingEffort(modelConfig.thinking?.defaultEffort)
    : undefined;
  return {
    ...(effortOptions ? { effortOptions } : {}),
    ...(thinkingMode ? { thinkingMode } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(supportsThinkingSwitch(providerId, modelId, modelConfig, managed)
      ? { switchableThinking: true }
      : {}),
  };
}

/** The context facts the resolver accepts for one catalog entry. */
function contextFacts(
  modelConfig: LocalModelConfig,
): Pick<SubagentModelRuleModelOptions, 'contextWindowOptions' | 'contextLimit'> {
  const contextWindowOptions = modelConfig.contextWindowOptions?.filter(
    (value) => Number.isInteger(value) && value > 0,
  );
  const contextLimit = modelConfig.limit?.context;
  return {
    ...(contextWindowOptions && contextWindowOptions.length > 0 ? { contextWindowOptions } : {}),
    ...(typeof contextLimit === 'number' && Number.isInteger(contextLimit) && contextLimit > 0
      ? { contextLimit }
      : {}),
  };
}

/**
 * Whether the resolver takes `on` / `off` for this model instead of effort levels: MiniMax
 * M3's native switch (never under a `custom_provider:` id) or, on the managed path only,
 * `thinking_config.mode === 'switchable'` / the legacy `thinking` + `none-thinking` variant pair.
 */
function supportsThinkingSwitch(
  providerId: string,
  modelId: string,
  modelConfig: LocalModelConfig,
  managed: boolean,
): boolean {
  const nativeModelId = providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX) ? undefined : modelId;
  if (resolveMiniMaxM3ThinkingMode(nativeModelId, modelConfig)) return true;
  const mode = modelConfig.thinking_config?.mode;
  if (!managed || mode === 'forced_on') return false;
  if (mode === 'switchable') return true;
  const usable = (name: string) => {
    const variant = modelConfig.variants?.[name];
    return variant !== undefined && variant.disabled !== true;
  };
  return usable('thinking') && usable('none-thinking');
}

/** The parse result for a config the runtime has not read yet. */
export function unknownSubagentModelRules(): ParsedSubagentModelRules {
  return {
    state: 'unknown',
    version: '',
    ruleCount: 0,
    validRuleCount: 0,
    rules: [],
    dropped: [],
  };
}

/**
 * Parses one `agent_subagent_model_rules` value. Invalid entries are dropped
 * with a reason; an unusable document degrades to `invalid_json`, which the
 * decision treats exactly like a missing key.
 */
export function parseSubagentModelRules(
  raw: unknown,
  /** Omit to validate structure only; catalog-dependent checks then defer to the decision. */
  catalog?: SubagentModelRuleCatalog,
): ParsedSubagentModelRules {
  const configSha256 = sha256Prefix(raw);
  return parseSubagentModelRulesDocument(raw, {
    ...(catalog ? { catalog } : {}),
    ...(configSha256 ? { configSha256 } : {}),
  });
}

/** Maps one cached store value onto a parse result. */
export function readSubagentModelRules(
  value: { readonly state: 'unknown' | 'absent' | 'present'; readonly value?: unknown },
  catalog?: SubagentModelRuleCatalog,
): ParsedSubagentModelRules {
  if (value.state === 'unknown') return unknownSubagentModelRules();
  if (value.state === 'absent') {
    return {
      state: 'absent',
      version: '',
      ruleCount: 0,
      validRuleCount: 0,
      rules: [],
      dropped: [],
    };
  }
  return parseSubagentModelRules(value.value, catalog);
}

/**
 * Applies the trigger conditions in order: an explicit task model, then the
 * target Agent's own tier, then the configuration, then the rules. Every
 * non-substituting outcome keeps today's inheritance, and names why.
 */
export function decideSubagentModelRule(input: {
  readonly rules: ParsedSubagentModelRules;
  readonly catalog: SubagentModelRuleCatalog;
  /** `undefined` = the target Agent is Auto. */
  readonly targetAgentModel?: string;
  /** The target Agent is the Follow tier: no rule ever applies to it. */
  readonly targetAgentFollowsParent?: boolean;
  /** `undefined` = the task call wrote no model. */
  readonly taskModel?: string;
  readonly parentModel?: string;
}): SubagentModelRuleDecision {
  if (input.taskModel !== undefined) {
    return { decision: 'kept', reason: 'task_specified_model' };
  }
  if (input.targetAgentModel !== undefined) {
    return { decision: 'kept', reason: 'target_agent_has_model' };
  }
  if (input.targetAgentFollowsParent === true) {
    return { decision: 'kept', reason: 'target_agent_follows_parent' };
  }
  if (input.rules.state !== 'present') return { decision: 'kept', reason: 'config_unavailable' };
  const rule = matchSubagentModelRule(input.rules.rules, input.parentModel);
  if (!rule) return { decision: 'kept', reason: 'no_rule_match' };
  if (!input.catalog.isAvailable(rule.targetModel)) {
    return { decision: 'kept', reason: 'target_unavailable', matchedRuleId: rule.id };
  }
  return { decision: 'substituted', reason: 'substituted', matchedRuleId: rule.id, rule };
}

/**
 * Owns the `common_config` cache for the rules key and logs the load event as
 * soon as the fetched value changes — first read, a changed document and
 * present → absent included — so an Apollo edit is visible in the logs without
 * waiting for the next Task. An unchanged value never logs twice.
 */
export function createSubagentModelRuleRuntime(
  options: {
    readonly store?: CommonConfigStore;
    readonly log?: SubagentModelRuleLogSink;
    /** Current model catalog for refresh-time validation; absent defers it to decisions. */
    readonly config?: () => LocalConversationRuntimeConfig;
    /** Transport override for the store this runtime creates. */
    readonly fetchValues?: (keys: readonly string[]) => Promise<Readonly<Record<string, unknown>>>;
  } = {},
): SubagentModelRuleRuntime {
  const log = options.log ?? runtimeLogger;
  let lastKey: string | undefined;

  const logIfChanged = (parsed: ParsedSubagentModelRules): void => {
    const key = `${parsed.state}:${parsed.configSha256 ?? ''}`;
    if (key === lastKey) return;
    lastKey = key;
    logRefreshed(log, parsed);
  };
  const parseFetched = (values: Readonly<Record<string, unknown>>): ParsedSubagentModelRules =>
    readSubagentModelRules(
      Object.hasOwn(values, SUBAGENT_MODEL_RULES_CONFIG_KEY)
        ? { state: 'present', value: values[SUBAGENT_MODEL_RULES_CONFIG_KEY] }
        : { state: 'absent' },
      refreshCatalog(options.config),
    );

  const ownsStore = options.store === undefined;
  const store =
    options.store ??
    createCommonConfigStore({
      keys: [SUBAGENT_MODEL_RULES_CONFIG_KEY],
      ...(options.fetchValues
        ? { fetchValues: options.fetchValues }
        : {
            remoteRefreshEnabled: () =>
              !isBackgroundTelemetryDisabled(options.config ? options.config() : getConfig()),
          }),
      onRefresh: (values) => logIfChanged(parseFetched(values)),
    });
  store.start();

  return {
    read(config) {
      const parsed = readSubagentModelRules(
        store.get(SUBAGENT_MODEL_RULES_CONFIG_KEY),
        subagentModelRuleCatalog(config),
      );
      if (!ownsStore) logIfChanged(parsed);
      return parsed;
    },
    close() {
      store.close();
    },
  };
}

function refreshCatalog(
  config: (() => LocalConversationRuntimeConfig) | undefined,
): SubagentModelRuleCatalog | undefined {
  if (!config) return undefined;
  try {
    return subagentModelRuleCatalog(config());
  } catch {
    return undefined;
  }
}

function logRefreshed(log: SubagentModelRuleLogSink, parsed: ParsedSubagentModelRules): void {
  const degraded = parsed.state === 'invalid_json' || parsed.dropped.length > 0;
  const fields = {
    event: 'subagent_model_rules_refreshed',
    state: parsed.state,
    version: parsed.version,
    rule_count: parsed.ruleCount,
    valid_rule_count: parsed.validRuleCount,
    dropped: parsed.dropped.map(({ index, reason }) => ({ index, reason })),
    ...(parsed.configSha256 ? { config_sha256: parsed.configSha256 } : {}),
  };
  if (degraded) log.warn(fields, 'Subagent model rules reloaded with unusable entries');
  else log.info(fields, 'Subagent model rules reloaded');
}

function sha256Prefix(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const text = typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? String(raw));
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}
