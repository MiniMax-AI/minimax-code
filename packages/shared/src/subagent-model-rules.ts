/**
 * Pure structural parser, model-key helpers, and option compatibility checks for
 * Apollo `common_config.agent_subagent_model_rules`, shared between Runtime and UI.
 */
export const SUBAGENT_MODEL_RULES_CONFIG_KEY = 'agent_subagent_model_rules';

const CUSTOM_PROVIDER_ID_PREFIX = 'custom_provider:';
/** Largest context window the managed resolver accepts. */
const MAX_CONTEXT_WINDOW = 2_147_483_647;

export type SubagentModelRuleDropReason =
  | 'missing_parent_model'
  | 'missing_target_model'
  | 'invalid_effort'
  | 'invalid_context_window'
  | 'duplicate_id';

export interface SubagentModelRuleDrop {
  readonly index: number;
  readonly reason: SubagentModelRuleDropReason;
}

export interface SubagentModelRule {
  readonly id: string;
  /** `provider/model_id`, matched case-sensitively against the parent Turn's model. */
  readonly parentModel: string;
  /** `provider/model_id` the subagent runs instead of inheriting. */
  readonly targetModel: string;
  /** Absent = the target model's own default effort. */
  readonly effort?: string;
  /** Absent = the target model's own default context window. */
  readonly contextWindow?: number;
}

export type SubagentModelRuleConfigState = 'present' | 'absent' | 'unknown' | 'invalid_json';

export interface ParsedSubagentModelRules {
  readonly state: SubagentModelRuleConfigState;
  readonly version: string;
  readonly ruleCount: number;
  readonly validRuleCount: number;
  readonly rules: readonly SubagentModelRule[];
  readonly dropped: readonly SubagentModelRuleDrop[];
  /** First 12 hex digits of the raw value's SHA-256; absent when not supplied. */
  readonly configSha256?: string;
}

/** The catalog facts one rule entry is validated against. */
export interface SubagentModelRuleModelOptions {
  /** Declared effort list; absent means the model declares none. */
  readonly effortOptions?: readonly string[];
  /** Declared context list; absent means only the physical limit applies. */
  readonly contextWindowOptions?: readonly number[];
  /** `limit.context`, the physical ceiling when no option list is declared. */
  readonly contextLimit?: number;
  /** `thinking_config.mode`; `forced_off` accepts a disabled effort and nothing else. */
  readonly thinkingMode?: string;
  /** Normalized `thinking.defaultEffort`: the one effort a list-less model accepts. */
  readonly defaultEffort?: string;
  /** The model switches thinking with `on` / `off` instead of effort levels. */
  readonly switchableThinking?: boolean;
}

export interface SubagentModelRuleOptionsLookup {
  /** `undefined` when the current catalog does not list the model at all. */
  readonly optionsFor: (model: string) => SubagentModelRuleModelOptions | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function hasValidProviderPrefix(providerId: string): boolean {
  if (!providerId) return false;
  if (!providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX)) return true;
  return providerId.slice(CUSTOM_PROVIDER_ID_PREFIX.length).length > 0;
}

/** Normalizes a `<providerId>/<modelId>` string, or returns `undefined` if invalid. */
export function sourceQualifiedModel(value: unknown): string | undefined {
  const model = nonEmptyString(value);
  if (!model) return undefined;
  const slash = model.indexOf('/');
  if (slash <= 0 || slash >= model.length - 1) return undefined;
  return hasValidProviderPrefix(model.slice(0, slash)) ? model : undefined;
}

/** Formats `{ providerId, modelId }` into canonical `<providerId>/<modelId>`. */
export function formatSourceQualifiedModel(
  providerId: string | undefined | null,
  modelId: string | undefined | null,
): string | undefined {
  const provider = nonEmptyString(providerId);
  const model = nonEmptyString(modelId);
  if (!provider || !model) return undefined;
  return sourceQualifiedModel(`${provider}/${model}`);
}

/** First rule whose `parentModel` matches `parentModel` exactly; array order decides. */
export function matchSubagentModelRule(
  rules: readonly SubagentModelRule[] | null | undefined,
  parentModel: string | null | undefined,
): SubagentModelRule | undefined {
  const normalizedParent = sourceQualifiedModel(parentModel);
  if (!rules || !normalizedParent) return undefined;
  return rules.find((rule) => rule.parentModel === normalizedParent);
}

/** Checks whether an already-parsed rule's effort/context fit a catalog entry's options. */
export function isSubagentModelRuleCompatibleWithOptions(
  rule: Pick<SubagentModelRule, 'effort' | 'contextWindow'>,
  options: SubagentModelRuleModelOptions | undefined,
): boolean {
  if (!options) return true;
  if (rule.effort !== undefined && !usableEffort(rule.effort, options)) return false;
  if (rule.contextWindow !== undefined && !contextWindowFits(rule.contextWindow, options)) {
    return false;
  }
  return true;
}

/** Parses one `agent_subagent_model_rules` document with optional catalog option checks. */
export function parseSubagentModelRulesDocument(
  raw: unknown,
  options?: {
    readonly catalog?: SubagentModelRuleOptionsLookup;
    readonly configSha256?: string;
  },
): ParsedSubagentModelRules {
  const document = readRulesDocument(raw);
  const rules: SubagentModelRule[] = [];
  const dropped: SubagentModelRuleDrop[] = [];
  const seenIds = new Set<string>();

  for (const [index, entry] of (document?.entries ?? []).entries()) {
    const parsed = parseRuleEntry(entry, options?.catalog, seenIds);
    if (parsed.rule) rules.push(parsed.rule);
    else dropped.push({ index, reason: parsed.drop });
  }

  return {
    state: document ? 'present' : 'invalid_json',
    version: document?.version ?? '',
    ruleCount: document?.entries.length ?? 0,
    validRuleCount: rules.length,
    rules,
    dropped,
    ...(options?.configSha256 ? { configSha256: options.configSha256 } : {}),
  };
}

function readRulesDocument(
  raw: unknown,
): { readonly version: string; readonly entries: readonly unknown[] } | undefined {
  let document: unknown = raw;
  if (typeof raw === 'string') {
    try {
      document = JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!isRecord(document)) return undefined;
  const rawRules = document.rules;
  if (rawRules !== undefined && !Array.isArray(rawRules)) return undefined;
  return {
    version: typeof document.version === 'string' ? document.version : '',
    entries: Array.isArray(rawRules) ? rawRules : [],
  };
}

function parseRuleEntry(
  entry: unknown,
  catalog: SubagentModelRuleOptionsLookup | undefined,
  seenIds: Set<string>,
): { readonly rule?: SubagentModelRule; readonly drop: SubagentModelRuleDropReason } {
  if (!isRecord(entry)) return { drop: 'missing_parent_model' };
  const parentModel = sourceQualifiedModel(entry.parent_model);
  if (!parentModel) return { drop: 'missing_parent_model' };
  const target = isRecord(entry.target) ? entry.target : undefined;
  const targetModel = sourceQualifiedModel(target?.model);
  if (!targetModel) return { drop: 'missing_target_model' };
  const claimed = claimRuleId(entry, seenIds);
  if ('drop' in claimed) return { drop: claimed.drop };

  const modelOptions = catalog?.optionsFor(targetModel);
  const effort = optionalEffort(target?.effort, modelOptions);
  if (effort === null) return { drop: 'invalid_effort' };
  const contextWindow = optionalContextWindow(target?.context_window, modelOptions);
  if (contextWindow === null) return { drop: 'invalid_context_window' };

  return {
    rule: buildRule({ id: claimed.id, parentModel, targetModel, effort, contextWindow }),
    drop: 'missing_parent_model',
  };
}

function claimRuleId(
  entry: Record<string, unknown>,
  seenIds: Set<string>,
): { readonly id: string } | { readonly drop: 'duplicate_id' } {
  const id = nonEmptyString(entry.id) ?? '';
  if (!id) return { id };
  if (seenIds.has(id)) return { drop: 'duplicate_id' };
  seenIds.add(id);
  return { id };
}

function buildRule(input: {
  readonly id: string;
  readonly parentModel: string;
  readonly targetModel: string;
  readonly effort: string | undefined;
  readonly contextWindow: number | undefined;
}): SubagentModelRule {
  return {
    id: input.id,
    parentModel: input.parentModel,
    targetModel: input.targetModel,
    ...(input.effort === undefined ? {} : { effort: input.effort }),
    ...(input.contextWindow === undefined ? {} : { contextWindow: input.contextWindow }),
  };
}

function isDisabledEffortKeyword(requested: string): boolean {
  const normalized = requested.trim().toLowerCase();
  return normalized === 'none' || normalized === 'off';
}

function optionalEffort(
  value: unknown,
  options: SubagentModelRuleModelOptions | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  const requested = nonEmptyString(value);
  if (!requested) return null;
  if (options === undefined) return requested;
  return usableEffort(requested, options) ? requested : null;
}

function usableEffort(requested: string, options: SubagentModelRuleModelOptions): boolean {
  if (options.thinkingMode === 'forced_off') return isDisabledEffortKeyword(requested);
  if (requested === 'default') return true;
  if (options.effortOptions) return listedEffortUsable(options.effortOptions, requested);
  if (options.switchableThinking) return requested === 'on' || requested === 'off';
  if (options.defaultEffort !== undefined) return requested === options.defaultEffort;
  return false;
}

function listedEffortUsable(declared: readonly string[], requested: string): boolean {
  if (declared.includes(requested)) return true;
  return requested === 'off' && !declared.includes('on') && !declared.includes('off');
}

function optionalContextWindow(
  value: unknown,
  options: SubagentModelRuleModelOptions | undefined,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (!usableContextWindow(value)) return null;
  if (options === undefined) return value;
  return contextWindowFits(value, options) ? value : null;
}

function usableContextWindow(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_CONTEXT_WINDOW
  );
}

function contextWindowFits(value: number, options: SubagentModelRuleModelOptions): boolean {
  if (options.contextWindowOptions) return options.contextWindowOptions.includes(value);
  if (options.contextLimit === undefined) return false;
  return value <= options.contextLimit;
}
