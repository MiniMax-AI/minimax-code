import {
  ADVISOR_MAX_DURATION_MS,
  isAdvisorCallTimeoutMs,
  isAdvisorMode,
  isAdvisorReviewEverySteps,
  isAdvisorReviewIntervalMs,
  isAdvisorReviewSchedule,
  isAskUserContextPolicy,
  isAskUserPolicy,
  isPluginRecommendationPluginName,
  isWorktreeKeepCount,
  PLUGIN_RECOMMENDATION_DISMISSED_MAX,
} from '@mavis/config';

import { LocalConfigValidationError } from './raw-config.js';

// BYOK trees ('minimax_api', 'custom_provider') are intentionally excluded
// from both whitelists below: they hold plaintext API keys and must only be
// written through the dedicated ModelProvider API. Allowing them here would
// reopen the masked-value read-modify-write hazard — GET /config returns
// masked keys, so writing that payload back would clobber the real keys.
const LOCAL_CONFIG_MUTABLE_FIELDS = new Set([
  'permissionMode',
  'defaultModel',
  'defaultModelVariant',
  'defaultLightModel',
  'provider',
  'asr',
  'sseErrorPush',
  'beta',
  'nexus',
  'thinking',
  'memory',
  'review',
  'worktreeRefreshBeforeCreate',
  'worktreeAutoCleanupEnabled',
  'worktreeKeepCount',
  'agents',
  'dataContribution',
  'askUser',
  'promptSuggestion',
  'quotaAutoResume',
  'nextStepBox',
  'genUi',
  'advisor',
  'bunny',
  'pluginRecommendation',
  'subagent',
  'smartCleanup',
  'productionParity',
]);

// Roots whose child keys are open-ended (model ids, agent names, beta flags…).
// A dotted write only has to name the root; the leaf key cannot be enumerated.
const LOCAL_CONFIG_DOTTED_MUTABLE_ROOTS = new Set([
  'provider',
  'asr',
  'sseErrorPush',
  'beta',
  'nexus',
  'thinking',
  'memory',
  'agents',
]);

// Roots whose children are a closed, known set. Whitelisting only the root
// would let any `<root>.<anything>` land in config.yaml, so dotted writes here
// must match the full field path.
const EXACT_DOTTED_MUTABLE_ROOTS = new Set([
  'review',
  'dataContribution',
  'askUser',
  'promptSuggestion',
  'quotaAutoResume',
  'nextStepBox',
  'genUi',
  'advisor',
  'bunny',
  'pluginRecommendation',
  'subagent',
  'smartCleanup',
]);
// `askUser.enabled` 刻意不在白名单里：它决定是否给模型 ask_user 工具，属于
// 运维开关，只能改 config.yaml；设置页只写三个提问策略。
export const ASK_USER_POLICY_FIELDS = new Set([
  'askUser.defaultPolicy',
  'askUser.goalPolicy',
  'askUser.planPolicy',
]);
const EXACT_DOTTED_MUTABLE_FIELDS = new Set([
  'review.mode',
  'review.turnDiffCard',
  'dataContribution.enabled',
  ...ASK_USER_POLICY_FIELDS,
  'promptSuggestion.enabled',
  'quotaAutoResume.enabled',
  'nextStepBox.enabled',
  'genUi.enabled',
  'advisor.enabled',
  'advisor.mode',
  'advisor.reviewSchedule',
  'advisor.reviewEverySteps',
  'advisor.reviewIntervalMs',
  'advisor.timeoutMs',
  'bunny.enabled',
  'bunny.externalHarness',
  'pluginRecommendation.enabled',
  'pluginRecommendation.dismissedPlugins',
  'subagent.maxConcurrentPerSession',
  'smartCleanup.enabled',
]);

const LOCAL_PERMISSION_MODES = new Set([
  'default',
  'acceptEdits',
  'bypassPermissions',
  'auto',
  'off',
]);

export const DANGEROUS_CONFIG_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// The merge request limits stay config.yaml-only; Settings writes these two preferences.
const EXACT_MUTABLE_LEAVES = new Set([
  'miniAppSuggestion.enabled',
  'permission.policyOwner',
  'permission.storageWriteVersion',
  'permission.nativeDelete',
  'mergeRequests.createAsDraft',
  'mergeRequests.githubMergeMethod',
]);

export function assertMutableConfigField(field: string): void {
  if (EXACT_MUTABLE_LEAVES.has(field)) return;
  const parts = field.split('.');
  const [root, ...children] = parts;
  if (
    !root ||
    parts.some((part) => !part || DANGEROUS_CONFIG_PATH_SEGMENTS.has(part)) ||
    !LOCAL_CONFIG_MUTABLE_FIELDS.has(root) ||
    (children.length > 0 &&
      (EXACT_DOTTED_MUTABLE_ROOTS.has(root)
        ? !EXACT_DOTTED_MUTABLE_FIELDS.has(field)
        : !LOCAL_CONFIG_DOTTED_MUTABLE_ROOTS.has(root)))
  ) {
    throw new LocalConfigValidationError(`Local runtime cannot update config field "${field}"`);
  }
}

export function assertSafeConfigRecord(record: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(record)) {
    if (!key || DANGEROUS_CONFIG_PATH_SEGMENTS.has(key)) {
      throw new LocalConfigValidationError(
        `Local runtime cannot update config field segment "${key}"`,
      );
    }
    if (isPlainRecord(value)) assertSafeConfigRecord(value);
  }
}

const PERMISSION_CONFIG_VALUE_VALIDATORS = new Map<string, (value: unknown) => unknown>([
  [
    'permission.policyOwner',
    (value) => {
      if (value === 'engine' || value === 'core') return value;
      throw new LocalConfigValidationError(`Invalid permission.policyOwner "${String(value)}"`);
    },
  ],
  [
    'permission.storageWriteVersion',
    (value) => {
      if (value === 1 || value === 2) return value;
      throw new LocalConfigValidationError(
        `Invalid permission.storageWriteVersion "${String(value)}"`,
      );
    },
  ],
  [
    'permission.nativeDelete',
    (value) => {
      if (typeof value === 'boolean') return value;
      throw new LocalConfigValidationError('Invalid permission.nativeDelete: expected a boolean');
    },
  ],
  [
    'permissionMode',
    (value) => {
      if (typeof value === 'string' && LOCAL_PERMISSION_MODES.has(value)) return value;
      throw new LocalConfigValidationError(`Invalid permissionMode "${String(value)}"`);
    },
  ],
]);

function validatePermissionConfigValue(field: string, value: unknown): unknown {
  const validate = PERMISSION_CONFIG_VALUE_VALIDATORS.get(field);
  return validate ? validate(value) : value;
}

const LOCAL_CONFIG_VALUE_VALIDATORS = new Map<string, (value: unknown, field: string) => unknown>([
  [
    'miniAppSuggestion.enabled',
    (value) => validateBoolean(value, 'miniAppSuggestion.enabled must be a boolean'),
  ],
  [
    'worktreeRefreshBeforeCreate',
    (value) => validateBoolean(value, 'Invalid worktreeRefreshBeforeCreate'),
  ],
  [
    'worktreeAutoCleanupEnabled',
    (value) => validateBoolean(value, 'Invalid worktreeAutoCleanupEnabled'),
  ],
  ['worktreeKeepCount', (value) => validateWorktreeKeepCount(value)],
  ['review.mode', (value) => validateReviewMode(value)],
  ['review.turnDiffCard', (value) => validateTurnDiffCardMode(value)],
  ['review', (value, field) => validateReviewConfigRecord(requireConfigRecord(field, value))],
  [
    'dataContribution.enabled',
    (value) => validateBoolean(value, `Invalid dataContribution.enabled "${String(value)}"`),
  ],
  [
    'dataContribution',
    (value, field) => validateDataContributionConfigRecord(requireConfigRecord(field, value)),
  ],
  ['defaultModelVariant', (value) => validateModelVariant(value)],
  [
    'promptSuggestion.enabled',
    (value) => validateBoolean(value, 'promptSuggestion.enabled must be a boolean'),
  ],
  [
    'quotaAutoResume.enabled',
    (value) => validateBoolean(value, 'quotaAutoResume.enabled must be a boolean'),
  ],
  ['bunny.enabled', (value) => validateBoolean(value, 'bunny.enabled must be a boolean')],
  [
    'bunny.externalHarness',
    (value) => validateBoolean(value, 'bunny.externalHarness must be a boolean'),
  ],
  ['bunny', (value, field) => validateBunnyConfigRecord(requireConfigRecord(field, value))],
  [
    'nextStepBox.enabled',
    (value) => validateBoolean(value, 'nextStepBox.enabled must be a boolean'),
  ],
  [
    'genUi.enabled',
    (value) => validateBoolean(value, 'genUi.enabled must be a boolean'),
  ],
  ['advisor.enabled', (value) => validateBoolean(value, 'advisor.enabled must be a boolean')],
  ['advisor.mode', (value) => validateAdvisorMode(value)],
  ['advisor.reviewSchedule', (value) => validateAdvisorReviewSchedule(value)],
  ['advisor.reviewEverySteps', (value) => validateAdvisorReviewEverySteps(value)],
  ['advisor.reviewIntervalMs', (value) => validateAdvisorReviewIntervalMs(value)],
  ['advisor.timeoutMs', (value) => validateAdvisorTimeoutMs(value)],
  [
    'pluginRecommendation.enabled',
    (value) => validateBoolean(value, 'pluginRecommendation.enabled must be a boolean'),
  ],
  ['pluginRecommendation.dismissedPlugins', (value) => validateDismissedPlugins(value)],
  [
    'pluginRecommendation',
    (value, field) => validatePluginRecommendationConfigRecord(requireConfigRecord(field, value)),
  ],
  ['askUser', (value, field) => validateAskUserConfigRecord(requireConfigRecord(field, value))],
  [
    'promptSuggestion',
    (value, field) => validateEnabledOnlyConfigRecord(field, requireConfigRecord(field, value)),
  ],
  [
    'quotaAutoResume',
    (value, field) => validateEnabledOnlyConfigRecord(field, requireConfigRecord(field, value)),
  ],
  [
    'nextStepBox',
    (value, field) => validateEnabledOnlyConfigRecord(field, requireConfigRecord(field, value)),
  ],
  [
    'genUi',
    (value, field) => validateEnabledOnlyConfigRecord(field, requireConfigRecord(field, value)),
  ],
  [
    'smartCleanup.enabled',
    (value) => validateBoolean(value, 'smartCleanup.enabled must be a boolean'),
  ],
  [
    'smartCleanup',
    (value, field) => validateEnabledOnlyConfigRecord(field, requireConfigRecord(field, value)),
  ],
  ['advisor', (value, field) => validateAdvisorConfigRecord(requireConfigRecord(field, value))],
  ['subagent.maxConcurrentPerSession', (value) => validateSubagentMaxConcurrentPerSession(value)],
  ['subagent', (value, field) => validateSubagentConfigRecord(requireConfigRecord(field, value))],
  [
    'mergeRequests.createAsDraft',
    (value) => validateBoolean(value, 'mergeRequests.createAsDraft must be a boolean'),
  ],
  ['mergeRequests.githubMergeMethod', (value) => validateGithubMergeMethod(value)],
  ['productionParity', (value) => validateBoolean(value, 'productionParity must be a boolean')],
]);

export function validateLocalConfigValue(field: string, value: unknown): unknown {
  if (field.startsWith('permission')) return validatePermissionConfigValue(field, value);
  if (ASK_USER_POLICY_FIELDS.has(field)) return validateAskUserPolicyValue(field, value);
  const validate = LOCAL_CONFIG_VALUE_VALIDATORS.get(field);
  return validate ? validate(value, field) : value;
}

function validateBoolean(value: unknown, message: string): boolean {
  if (typeof value === 'boolean') return value;
  throw new LocalConfigValidationError(message);
}

function requireConfigRecord(field: string, value: unknown): Record<string, unknown> {
  if (isPlainRecord(value)) return value;
  throw new LocalConfigValidationError(`Invalid ${field} config`);
}

function validateModelVariant(value: unknown): string {
  if (typeof value === 'string') return value;
  throw new LocalConfigValidationError(`Invalid defaultModelVariant "${String(value)}"`);
}

function validateDataContributionConfigRecord(
  value: Record<string, unknown>,
): Record<string, unknown> {
  return validateEnabledOnlyConfigRecord('dataContribution', value);
}

/** Sections that hold only the user's `enabled` choice (dataContribution, promptSuggestion, nextStepBox, smartCleanup). */
export function validateEnabledOnlyConfigRecord(
  field: string,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const invalidKey = Object.keys(value).find((key) => key !== 'enabled');
  if (invalidKey) {
    throw new LocalConfigValidationError(
      `Local runtime cannot update config field "${field}.${invalidKey}"`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(value, 'enabled')) {
    return {
      enabled: validateBoolean(
        value.enabled,
        `Invalid ${field}.enabled "${String(value.enabled)}"`,
      ),
    };
  }
  return {};
}

const ADVISOR_CONFIG_KEYS = new Set([
  'enabled',
  'mode',
  'reviewSchedule',
  'reviewEverySteps',
  'reviewIntervalMs',
  'timeoutMs',
]);

/** The advisor section: the switch, how the advisor joins the work, and its call timeout. */
export function validateAdvisorConfigRecord(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const invalidKey = Object.keys(value).find((key) => !ADVISOR_CONFIG_KEYS.has(key));
  if (invalidKey) {
    throw new LocalConfigValidationError(
      `Local runtime cannot update config field "advisor.${invalidKey}"`,
    );
  }
  const has = (key: string) => Object.prototype.hasOwnProperty.call(value, key);
  return {
    ...(has('enabled')
      ? {
          enabled: validateBoolean(
            value.enabled,
            `Invalid advisor.enabled "${String(value.enabled)}"`,
          ),
        }
      : {}),
    ...(has('mode') ? { mode: validateAdvisorMode(value.mode) } : {}),
    ...(has('reviewSchedule')
      ? { reviewSchedule: validateAdvisorReviewSchedule(value.reviewSchedule) }
      : {}),
    ...(has('reviewEverySteps')
      ? { reviewEverySteps: validateAdvisorReviewEverySteps(value.reviewEverySteps) }
      : {}),
    ...(has('reviewIntervalMs')
      ? { reviewIntervalMs: validateAdvisorReviewIntervalMs(value.reviewIntervalMs) }
      : {}),
    ...(has('timeoutMs') ? { timeoutMs: validateAdvisorTimeoutMs(value.timeoutMs) } : {}),
  };
}

function validateAdvisorMode(value: unknown): string {
  if (isAdvisorMode(value)) return value;
  throw new LocalConfigValidationError(
    `Invalid advisor.mode "${String(value)}": expected "tool" or "proactive"`,
  );
}

function validateAdvisorReviewSchedule(value: unknown): string {
  if (isAdvisorReviewSchedule(value)) return value;
  throw new LocalConfigValidationError(
    `Invalid advisor.reviewSchedule "${String(value)}": expected "steps" or "time"`,
  );
}

function validateAdvisorReviewEverySteps(value: unknown): number {
  if (isAdvisorReviewEverySteps(value)) return value;
  throw new LocalConfigValidationError(
    `Invalid advisor.reviewEverySteps "${String(value)}": expected an integer from 1 to 1000`,
  );
}

function validateAdvisorReviewIntervalMs(value: unknown): number {
  if (isAdvisorReviewIntervalMs(value)) return value;
  throw new LocalConfigValidationError(
    `Invalid advisor.reviewIntervalMs "${String(value)}": expected an integer from 1 to ${ADVISOR_MAX_DURATION_MS}`,
  );
}

function validateAdvisorTimeoutMs(value: unknown): number {
  if (isAdvisorCallTimeoutMs(value)) return value;
  throw new LocalConfigValidationError(
    `Invalid advisor.timeoutMs "${String(value)}": expected an integer from 1 to ${ADVISOR_MAX_DURATION_MS}`,
  );
}

export function validateBunnyConfigRecord(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, boolean> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key !== 'enabled' && key !== 'externalHarness')
      throw new LocalConfigValidationError(
        `Local runtime cannot update config field "bunny.${key}"`,
      );
    result[key] = validateBoolean(item, `bunny.${key} must be a boolean`);
  }
  return result;
}

export function validatePluginRecommendationConfigRecord(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const invalidKey = Object.keys(value).find(
    (key) => key !== 'enabled' && key !== 'dismissedPlugins',
  );
  if (invalidKey) {
    throw new LocalConfigValidationError(
      `Local runtime cannot update config field "pluginRecommendation.${invalidKey}"`,
    );
  }
  const next: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(value, 'enabled')) {
    next.enabled = validateBoolean(value.enabled, 'pluginRecommendation.enabled must be a boolean');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'dismissedPlugins')) {
    next.dismissedPlugins = validateDismissedPlugins(value.dismissedPlugins);
  }
  return next;
}

/** Canonical plugin names, at most 200; duplicates collapse keeping first order. */
function validateDismissedPlugins(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > PLUGIN_RECOMMENDATION_DISMISSED_MAX) {
    throw new LocalConfigValidationError(
      `pluginRecommendation.dismissedPlugins must be an array of at most ${PLUGIN_RECOMMENDATION_DISMISSED_MAX} plugin names`,
    );
  }
  const invalid = value.find((name) => !isPluginRecommendationPluginName(name));
  if (invalid !== undefined) {
    throw new LocalConfigValidationError(
      `Invalid pluginRecommendation.dismissedPlugins entry "${String(invalid)}"`,
    );
  }
  return [...new Set(value as string[])];
}

/**
 * 只接受三个策略字段，并逐项校验取值。非法值直接报错而不是回落默认值：
 * 写入方（设置页）拿到明确错误，config.yaml 里不会落下读取时才被静默丢弃的值。
 */
export function validateAskUserConfigRecord(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const invalidKey = Object.keys(value).find(
    (key) => !ASK_USER_POLICY_FIELDS.has(`askUser.${key}`),
  );
  if (invalidKey) {
    throw new LocalConfigValidationError(
      `Local runtime cannot update config field "askUser.${invalidKey}"`,
    );
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, policy]) => [
      key,
      validateAskUserPolicyValue(`askUser.${key}`, policy),
    ]),
  );
}

// `follow` 只对 Goal / Plan 有意义；默认策略本身不能“跟随”自己。
function validateAskUserPolicyValue(field: string, value: unknown): string {
  if (field === 'askUser.defaultPolicy' ? isAskUserPolicy(value) : isAskUserContextPolicy(value)) {
    return value as string;
  }
  throw new LocalConfigValidationError(`Invalid ${field} "${String(value)}"`);
}

// Runtime reads fall back to the default for invalid values; writes reject them
// so config.yaml never stores a limit that would silently be ignored.
export function validateSubagentConfigRecord(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const invalidKey = Object.keys(value).find((key) => key !== 'maxConcurrentPerSession');
  if (invalidKey) {
    throw new LocalConfigValidationError(
      `Local runtime cannot update config field "subagent.${invalidKey}"`,
    );
  }
  return Object.prototype.hasOwnProperty.call(value, 'maxConcurrentPerSession')
    ? {
        maxConcurrentPerSession: validateSubagentMaxConcurrentPerSession(
          value.maxConcurrentPerSession,
        ),
      }
    : {};
}

function validateWorktreeKeepCount(value: unknown): number {
  if (isWorktreeKeepCount(value)) return value;
  throw new LocalConfigValidationError(
    `Invalid worktreeKeepCount "${String(value)}": expected a positive integer`,
  );
}

function validateSubagentMaxConcurrentPerSession(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  throw new LocalConfigValidationError(
    `Invalid subagent.maxConcurrentPerSession "${String(value)}": expected a positive integer`,
  );
}

export function validateReviewConfigRecord(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const keys = Object.keys(value);
  const invalidKey = keys.find((key) => key !== 'mode' && key !== 'turnDiffCard');
  if (invalidKey) {
    throw new LocalConfigValidationError(
      `Local runtime cannot update config field "review.${invalidKey}"`,
    );
  }
  return {
    ...(Object.prototype.hasOwnProperty.call(value, 'mode')
      ? { mode: validateReviewMode(value.mode) }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(value, 'turnDiffCard')
      ? { turnDiffCard: validateTurnDiffCardMode(value.turnDiffCard) }
      : {}),
  };
}

// GitLab follows each merge request's own settings, so only GitHub has a preferred method.
function validateGithubMergeMethod(value: unknown): 'squash' | 'merge' | 'rebase' {
  if (value === 'squash' || value === 'merge' || value === 'rebase') return value;
  throw new LocalConfigValidationError(
    `Invalid mergeRequests.githubMergeMethod "${String(value)}"`,
  );
}

function validateReviewMode(value: unknown): 'inline' | 'subagent' {
  if (value === 'inline' || value === 'subagent') return value;
  throw new LocalConfigValidationError(`Invalid review.mode "${String(value)}"`);
}

function validateTurnDiffCardMode(value: unknown): 'concise' | 'standard' {
  if (value === 'concise' || value === 'standard') return value;
  throw new LocalConfigValidationError(`Invalid review.turnDiffCard "${String(value)}"`);
}
