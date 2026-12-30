import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { getBucketDigit } from '@mavis/shared/rollout-bucket';

import { currentBetaResolutionContext, getRuntimeBuildEnv, type MavisBuildEnv } from './config.js';

export interface BunnyRemoteModelPreset {
  readonly id: string;
  readonly labels: Record<string, string>;
  readonly coordinator: BunnyRemoteModelDefault;
  readonly task: BunnyRemoteModelDefault;
}

/**
 * Bunny beta master switch. Apollo `force_disabled: true` is the emergency
 * kill switch and turns Bunny off for everyone, above every other source, except
 * the real user IDs in `force_disabled_exempt_user_ids`; `disabledUserIds` turns
 * the listed users off, exempt or not.
 * Otherwise the user's own choice stays local (`bunny.enabled` in
 * config.yaml) and wins. Otherwise a user in Apollo `userIds`, or whose rollout
 * bucket is in `userIdHashEndNumbers`, gets Bunny on. Otherwise a release
 * package's build variant fixes the default (internal on, inside and public prod
 * off) and Apollo `default_enabled` cannot change it; only test/dev/staging
 * packages still read `default_enabled`, and with no valid value fall back to on.
 * Turning Bunny off pauses its entry points and background work; it never
 * deletes Bunny data.
 */
export interface BunnyRemotePolicy {
  readonly externalAssistantIds?: readonly string[];
  readonly recommendedExternalAssistantIds?: readonly string[];
  readonly opening?: { greeting: string; prompts: string[] };
  readonly modelPresets?: BunnyRemoteModelPreset[];
  readonly defaultModelPresetId?: string;
  readonly defaultModelPresetPending?: boolean;
  /** Emergency kill switch: true turns Bunny off even over a local `bunny.enabled: true`. */
  readonly forceDisabled?: boolean;
  /**
   * Default for users who never chose and are not targeted, in test/dev/staging packages only;
   * internal, inside and prod packages ignore it. Absent means the build default.
   */
  readonly defaultEnabled?: boolean;
  /** Rollout buckets (0–9, `getBucketDigit`) that get Bunny on. Absent or empty targets no bucket. */
  readonly userIdHashEndNumbers?: readonly number[];
  /** Real user IDs that get Bunny on. */
  readonly userIds?: readonly string[];
  /** Real user IDs forced off, even over a local `bunny.enabled: true`. */
  readonly disabledUserIds?: readonly string[];
  /**
   * Apollo `force_disabled_exempt_user_ids`: real user IDs `forceDisabled` does not turn off.
   * They also count as rollout targets, so Bunny starts on for them unless they turned it off
   * themselves. `disabledUserIds` still wins over this list. Packages built before the field
   * existed do not read it, so under `force_disabled: true` they stay off for everyone.
   */
  readonly forceDisabledExemptUserIds?: readonly string[];
  /**
   * Default model of a Bunny main conversation that has no model of its own, with the thinking
   * effort and context window it should run at. Read only where the user never chose a model; a
   * value the Runtime cannot resolve leaves the built-in default in place.
   */
  readonly defaultModel?: BunnyRemoteModelDefault;
  /**
   * Default model of the tasks Bunny dispatches, with the thinking effort and context window they
   * should run at. Read only while the user has never saved a task model; a value the Runtime
   * cannot resolve leaves the built-in default in place.
   */
  readonly defaultTaskModel?: BunnyRemoteModelDefault;
}

/**
 * One Apollo model default. `model` is always present; `effort` and `contextWindow` are the
 * rollout's optional overrides of what Bunny would pick on its own.
 *
 * Apollo may send either the plain `"<providerId>/<modelId>"` string or this object;
 * `parseBunnyRemotePolicy` normalizes the string into `{ model }`, so every reader sees one shape.
 * Only the shape and the types are settled here. Whether the effort is a level the model really
 * offers, and whether the window is one it really offers, is decided where the model catalog can
 * be read; an unusable value there leaves Bunny's own rule in place rather than failing.
 */
export interface BunnyRemoteModelDefault {
  /** `<providerId>/<modelId>`. */
  readonly model: string;
  /** A thinking-effort level of that model; absent keeps Bunny's own rule (main lowest, task highest). */
  readonly effort?: string;
  /** A context window in tokens; absent keeps the model's own window. */
  readonly contextWindow?: number;
}

/** Who the switch is resolved for; no user ID (signed out) skips the rollout lists. */
export interface BunnyResolutionContext {
  readonly userId?: string;
  /** Defaults to `getRuntimeBuildEnv()`. */
  readonly buildEnv?: MavisBuildEnv;
  /** Internal package. Defaults to `currentBetaResolutionContext().internalBuild`. */
  readonly internalBuild?: boolean;
  /** Inside package. Defaults to `currentBetaResolutionContext().insideBuild`. */
  readonly insideBuild?: boolean;
}

export type BunnyPolicyWarn = (message: string) => void;

const defaultWarn: BunnyPolicyWarn = (message) => console.warn(`[bunny-policy] ${message}`);

function readBunnyOpening(raw: unknown): BunnyRemotePolicy['opening'] {
  if (!raw || typeof raw !== 'object' || !('document' in raw) || !('locale' in raw)) return;
  const { locale } = raw;
  if (locale !== 'zh' && locale !== 'en') return;
  let document = raw.document;
  if (typeof document === 'string') {
    try {
      document = JSON.parse(document);
    } catch {
      return;
    }
  }
  if (!document || typeof document !== 'object') return;
  const localized = (document as Record<string, unknown>)[locale];
  if (!localized || typeof localized !== 'object') return;
  const { messages, actions } = localized as Record<string, unknown>;
  const valid = (text: unknown): text is string =>
    typeof text === 'string' && text.trim().length > 0 && text.length <= 2000;
  const greeting =
    Array.isArray(messages) && messages.length <= 6 && messages.every(valid)
      ? messages.join('\n\n')
      : '';
  // RC only carries directly sendable strings. Leave structured lists to the mobile
  // config reader so a draft cannot become a send or lose its display label.
  const prompts: string[] = [];
  if (Array.isArray(actions) && actions.length <= 6) {
    for (const action of actions) {
      if (!action || action.action === 'connect') continue;
      if (
        action.action === 'fill' ||
        (action.action === 'send' && action.label && action.label !== action.prompt)
      ) {
        prompts.length = 0;
        break;
      }
      if (action.action === 'send' && valid(action.prompt)) prompts.push(action.prompt.trim());
    }
  }
  return greeting || prompts.length ? { greeting, prompts } : undefined;
}

/**
 * Bunny's fallback when Apollo sets no valid default: only the production
 * build starts with Bunny off. Reuses the runtime build environment (dev builds
 * map to test), the same signal the beta feature channels use. Release packages
 * are settled earlier by `getBunnyReleaseBuildDefault`.
 */
export function getBunnyBuildDefault(buildEnv: MavisBuildEnv = getRuntimeBuildEnv()): boolean {
  return buildEnv !== 'prod';
}

/**
 * The fixed default of a release package, checked before Apollo `default_enabled`:
 * internal on, inside off, public prod off. Undefined for test/dev/staging packages,
 * which keep following `default_enabled`. Like the hot-update channel, the variant
 * is read before the environment: internal runs on staging and inside on prod.
 */
export function getBunnyReleaseBuildDefault(
  context: Omit<BunnyResolutionContext, 'userId'> = {},
): boolean | undefined {
  const build =
    context.buildEnv === undefined ||
    context.internalBuild === undefined ||
    context.insideBuild === undefined
      ? currentBetaResolutionContext()
      : undefined;
  if (context.internalBuild ?? build?.internalBuild) return true;
  if (context.insideBuild ?? build?.insideBuild) return false;
  if ((context.buildEnv ?? build?.buildEnv) === 'prod') return false;
  return undefined;
}

/** The Apollo key of {@link BunnyRemotePolicy.forceDisabledExemptUserIds}. */
export const BUNNY_FORCE_DISABLED_EXEMPT_FIELD = 'force_disabled_exempt_user_ids';

/**
 * The policy a host holds before Apollo answered (signed out, starting up, or the fetch failed).
 * Packages that ship Bunny off — inside and public prod — fail closed: the kill switch is on, so a
 * local `bunny.enabled: true` cannot turn Bunny on until a real policy arrives. Internal and
 * test/dev/staging packages keep the empty policy and their old behaviour.
 */
export function getBunnyMissingPolicy(
  context: Omit<BunnyResolutionContext, 'userId'> = {},
): BunnyRemotePolicy {
  return getBunnyReleaseBuildDefault(context) === false ? { forceDisabled: true } : {};
}

/**
 * Accepts the Apollo object (`force_disabled`, `force_disabled_exempt_user_ids`, `default_enabled`,
 * `userIdHashEndNumbers`, `userIds`, `disabledUserIds`, `external_assistants`, `default_model`, `default_task_model`; the
 * two model defaults take a `"<providerId>/<modelId>"` string or an object with `model`,
 * `effort` and `context_window`).
 * A field with the wrong type is dropped as if it were not
 * configured and reported through `warn`; a malformed remote value never
 * throws. Empty lists stay empty: unlike the update grayscale, they target no one.
 */
export function parseBunnyRemotePolicy(
  raw: unknown,
  warn: BunnyPolicyWarn = defaultWarn,
): BunnyRemotePolicy {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warn('agent_config.bunny is not an object; ignoring it');
    return {};
  }
  const record = raw as Record<string, unknown>;
  const policy: {
    opening?: BunnyRemotePolicy['opening'];
    forceDisabled?: boolean;
    defaultEnabled?: boolean;
    userIdHashEndNumbers?: readonly number[];
    userIds?: readonly string[];
    disabledUserIds?: readonly string[];
    forceDisabledExemptUserIds?: readonly string[];
    externalAssistantIds?: readonly string[];
    recommendedExternalAssistantIds?: readonly string[];
    modelPresets?: BunnyRemoteModelPreset[];
    defaultModelPresetId?: string;
    defaultModelPresetPending?: boolean;
    defaultModel?: BunnyRemoteModelDefault;
    defaultTaskModel?: BunnyRemoteModelDefault;
  } = {};

  const opening = readBunnyOpening(record.onboarding);
  if (opening) policy.opening = opening;
  if (record.defaultModelPresetPending === true) policy.defaultModelPresetPending = true;

  if (record.external_assistants !== undefined) {
    const ids = new Set<string>();
    let recommended: string[] | undefined;
    if (Array.isArray(record.external_assistants)) {
      for (const item of record.external_assistants) {
        const id = typeof item?.id === 'string' ? item.id.trim() : '';
        if (!id || item.enabled !== true || ids.has(id)) continue;
        ids.add(id);
        if (typeof item.recommended === 'boolean') {
          recommended ??= [];
          if (item.recommended) recommended.push(id);
        }
      }
    } else {
      warn('external_assistants must be an array; disabling external assistants');
    }
    policy.externalAssistantIds = [...ids];
    if (recommended) policy.recommendedExternalAssistantIds = recommended;
  }

  const forceDisabled = record.force_disabled ?? record.forceDisabled;
  if (typeof forceDisabled === 'boolean') policy.forceDisabled = forceDisabled;
  else if (forceDisabled !== undefined) warn('force_disabled is not a boolean; ignoring it');

  const defaultEnabled = record.default_enabled ?? record.defaultEnabled;
  if (typeof defaultEnabled === 'boolean') policy.defaultEnabled = defaultEnabled;
  else if (defaultEnabled !== undefined) warn('default_enabled is not a boolean; ignoring it');

  const buckets = record.userIdHashEndNumbers ?? record.user_id_hash_end_numbers;
  if (
    Array.isArray(buckets) &&
    buckets.every((item) => Number.isSafeInteger(item) && item >= 0 && item <= 9)
  ) {
    policy.userIdHashEndNumbers = [...new Set(buckets as number[])];
  } else if (buckets !== undefined) {
    warn('userIdHashEndNumbers must be an array of integers 0-9; ignoring it');
  }

  const userIds = parseUserIdList(record.userIds ?? record.user_ids, 'userIds', warn);
  if (userIds) policy.userIds = userIds;

  const disabledUserIds = parseUserIdList(
    record.disabledUserIds ?? record.disabled_user_ids,
    'disabledUserIds',
    warn,
  );
  if (disabledUserIds) policy.disabledUserIds = disabledUserIds;

  // snake_case only, like the `force_disabled` the renderer reads to hide the Settings row: a
  // camelCase spelling would exempt the user here while the renderer still hid their row.
  const exemptUserIds = parseUserIdList(
    record[BUNNY_FORCE_DISABLED_EXEMPT_FIELD],
    BUNNY_FORCE_DISABLED_EXEMPT_FIELD,
    warn,
  );
  if (exemptUserIds) policy.forceDisabledExemptUserIds = exemptUserIds;

  const defaultModel = parseModelDefault(
    record.default_model ?? record.defaultModel,
    'default_model',
    warn,
  );
  if (defaultModel) policy.defaultModel = defaultModel;

  const defaultTaskModel = parseModelDefault(
    record.default_task_model ?? record.defaultTaskModel,
    'default_task_model',
    warn,
  );
  if (defaultTaskModel) policy.defaultTaskModel = defaultTaskModel;

  const presets = record.model_presets ?? record.modelPresets;
  if (Array.isArray(presets)) {
    policy.modelPresets = [];
    for (const entry of presets) {
      if (
        !entry ||
        typeof entry.id !== 'string' ||
        !entry.id.trim() ||
        policy.modelPresets.some((p) => p.id === entry.id) ||
        typeof entry.labels?.en !== 'string' ||
        !entry.labels.en.trim() ||
        typeof entry.labels?.['zh-Hans'] !== 'string' ||
        !entry.labels['zh-Hans'].trim()
      ) {
        warn('Invalid or duplicate Bunny model preset; ignoring it');
        continue;
      }
      let valid = true;
      const onWarning = (message: string) => {
        valid = false;
        warn(message);
      };
      const coordinator = parseModelDefault(
        entry.coordinator,
        'model_presets.coordinator',
        onWarning,
      );
      const task = parseModelDefault(entry.task, 'model_presets.task', onWarning);
      if (valid && coordinator && task) {
        policy.modelPresets.push({
          id: entry.id,
          labels: { en: entry.labels.en, 'zh-Hans': entry.labels['zh-Hans'] },
          coordinator: resolvePresetModelId(coordinator, record.model_id_overrides, warn),
          task: resolvePresetModelId(task, record.model_id_overrides, warn),
        });
      }
    }
    const id = record.default_model_preset_id ?? record.defaultModelPresetId;
    if (typeof id === 'string' && policy.modelPresets.some((p) => p.id === id))
      policy.defaultModelPresetId = id;
  }
  return policy;
}

function resolvePresetModelId(
  choice: BunnyRemoteModelDefault,
  overrides: unknown,
  warn: BunnyPolicyWarn,
): BunnyRemoteModelDefault {
  if (!overrides || typeof overrides !== 'object' || !Object.hasOwn(overrides, choice.model))
    return choice;
  const target = (overrides as Record<string, unknown>)[choice.model];
  if (typeof target === 'string' && /^[^/\s]+\/[^\s]+$/u.test(target))
    return { ...choice, model: target };
  warn('Invalid Bunny model ID override; keeping the configured model');
  return choice;
}

/**
 * The largest context window Apollo may name, the same bound the managed model application puts on
 * a requested `context_limit` (`validateManagedContext`), so the two never disagree.
 */
const MAX_REMOTE_CONTEXT_WINDOW = 2_147_483_647;

/**
 * One model default, from either Apollo spelling: the plain `"<providerId>/<modelId>"` string, or
 * an object carrying that string as `model` plus the optional `effort` and `context_window`
 * overrides. A default without a usable model is dropped whole — the overrides are meaningless
 * without the model they belong to — while an unusable override is dropped on its own and leaves
 * the model in place, because Bunny's own effort rule and the model's own window still apply.
 */
function parseModelDefault(
  value: unknown,
  name: string,
  warn: BunnyPolicyWarn,
): BunnyRemoteModelDefault | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const model = parseModelRef(value, name, warn);
    return model ? { model } : undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    warn(
      `${name} must be a "<providerId>/<modelId>" string or an object with a "model" field; ignoring it`,
    );
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const model = parseModelRef(record.model, name, warn);
  if (!model) {
    // `parseModelRef` stays quiet about an absent value; inside an object that is a malformed
    // default rather than an unconfigured one, and a silent drop is what the warnings exist to stop.
    if (record.model === undefined) warn(`${name} has no "model" field; ignoring it`);
    return undefined;
  }

  const parsed: { model: string; effort?: string; contextWindow?: number } = { model };
  const effort = record.effort ?? undefined;
  if (effort !== undefined) {
    if (typeof effort === 'string' && effort.trim()) parsed.effort = effort.trim();
    else warn(`${name}.effort must be a non-empty string; ignoring it`);
  }
  const contextWindow = record.context_window ?? record.contextWindow ?? undefined;
  if (contextWindow !== undefined) {
    if (
      Number.isSafeInteger(contextWindow) &&
      Number(contextWindow) > 0 &&
      Number(contextWindow) <= MAX_REMOTE_CONTEXT_WINDOW
    ) {
      parsed.contextWindow = Number(contextWindow);
    } else {
      warn(
        `${name}.context_window must be a positive integer no greater than ${MAX_REMOTE_CONTEXT_WINDOW}; ignoring it`,
      );
    }
  }
  return parsed;
}

/**
 * A `<providerId>/<modelId>` reference. Only the shape is checked here: whether the Runtime can
 * actually resolve the model is decided where it is applied, because the model catalog is not this
 * package's to read. Anything else is dropped as if it were not configured.
 */
function parseModelRef(value: unknown, name: string, warn: BunnyPolicyWarn): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const slash = trimmed.indexOf('/');
    if (slash > 0 && slash < trimmed.length - 1 && !/\s/.test(trimmed.slice(0, slash)))
      return trimmed;
  }
  warn(`${name} must be a "<providerId>/<modelId>" string; ignoring it`);
  return undefined;
}

function parseUserIdList(
  value: unknown,
  name: string,
  warn: BunnyPolicyWarn,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'string' && item.trim().length > 0)
  ) {
    return [...new Set((value as string[]).map((item) => item.trim()))];
  }
  warn(`${name} must be an array of non-empty strings; ignoring it`);
  return undefined;
}

/** Whether this signed-in user is in `force_disabled_exempt_user_ids`; never without a user ID. */
export function isBunnyForceDisabledExempt(
  remote: BunnyRemotePolicy | undefined,
  userId: string | undefined,
): boolean {
  const id = userId?.trim();
  if (!id || !remote) return false;
  return remote.forceDisabledExemptUserIds?.includes(id) === true;
}

/**
 * Whether Apollo targets this user through the UID allowlist, the `force_disabled` exemption
 * list, or the rollout buckets.
 */
export function isBunnyRolloutTarget(
  remote: BunnyRemotePolicy | undefined,
  userId: string | undefined,
): boolean {
  const id = userId?.trim();
  if (!id || !remote) return false;
  return (
    remote.userIds?.includes(id) === true ||
    isBunnyForceDisabledExempt(remote, id) ||
    remote.userIdHashEndNumbers?.includes(getBucketDigit(id)) === true
  );
}

/**
 * Apollo `force_disabled: true` turns Bunny off above everything for every user
 * outside `force_disabled_exempt_user_ids` (a signed-out user is never exempt),
 * and `disabledUserIds` does the same for the listed users, exempt or not; then
 * an explicit local choice wins; then the Apollo allowlist, exemption list or
 * bucket turns Bunny on; then a release package's build variant (internal on,
 * inside/prod off); then the Apollo default; then the build environment default.
 * A missing remote policy never forces Bunny off here; hosts of inside/prod
 * packages hold {@link getBunnyMissingPolicy} until Apollo answers instead.
 */
export function resolveBunnyEnabled(
  explicit: boolean | undefined,
  remote: BunnyRemotePolicy | undefined,
  context: BunnyResolutionContext = {},
): boolean {
  return resolveBunnyEnabledState(explicit, remote, context).enabled;
}

/** Which rule of `resolveBunnyEnabled` decided the switch; a fixed, low-cardinality set. */
export type BunnyEnabledSource = 'force_disabled' | 'local' | 'rollout' | 'default' | 'build';

export interface BunnyEnabledState {
  readonly enabled: boolean;
  readonly source: BunnyEnabledSource;
}

/** Same precedence as `resolveBunnyEnabled`, also naming the rule that decided it. */
export function resolveBunnyEnabledState(
  explicit: boolean | undefined,
  remote: BunnyRemotePolicy | undefined,
  context: BunnyResolutionContext = {},
): BunnyEnabledState {
  const userId = context.userId?.trim();
  if (remote?.forceDisabled === true && !isBunnyForceDisabledExempt(remote, userId)) {
    return { enabled: false, source: 'force_disabled' };
  }
  if (userId && remote?.disabledUserIds?.includes(userId) === true) {
    return { enabled: false, source: 'force_disabled' };
  }
  if (typeof explicit === 'boolean') return { enabled: explicit, source: 'local' };
  if (isBunnyRolloutTarget(remote, context.userId)) return { enabled: true, source: 'rollout' };
  const releaseDefault = getBunnyReleaseBuildDefault(context);
  if (releaseDefault !== undefined) return { enabled: releaseDefault, source: 'build' };
  if (typeof remote?.defaultEnabled === 'boolean') {
    return { enabled: remote.defaultEnabled, source: 'default' };
  }
  return { enabled: getBunnyBuildDefault(context.buildEnv), source: 'build' };
}

/**
 * Fills the effective switch and assistant list into a config snapshot, so the runtime and the
 * config the UI reads see one value instead of each re-deriving it.
 */
export function withEffectiveBunny<T extends { readonly bunny?: { readonly enabled?: boolean } }>(
  config: T,
  remote: BunnyRemotePolicy | undefined,
  context: BunnyResolutionContext = {},
): T {
  const enabled = resolveBunnyEnabled(config.bunny?.enabled, remote, context);
  const assistants = remote
    ? {
        externalAssistantIds: remote.externalAssistantIds ?? [],
        recommendedExternalAssistantIds: remote.recommendedExternalAssistantIds,
      }
    : {};
  return { ...config, bunny: { ...config.bunny, enabled, ...assistants } };
}

/**
 * Reads the effective switch from a config snapshot. Hosts fill the value
 * through `withEffectiveBunny`; a snapshot without it predates the switch.
 */
export function isBunnyEnabledInConfig(
  config: { readonly bunny?: { readonly enabled?: boolean } } | undefined,
): boolean {
  return config?.bunny?.enabled !== false;
}

/**
 * Bunny's standalone file memory pipeline (`bunny/memory`, `remember`, `<bunny-memory>`, idle/daily
 * memory timers) is retired in favor of global Memory V2 (`memories/scopes/global/`). Always returns
 * `false` even when legacy `config.yaml` still contains `bunny.memory.enabled: true`; existing files
 * and `local_runtime_bunny_memory_cursors` rows stay untouched on disk.
 */
export function isBunnyMemoryEnabledInConfig(
  _config:
    | { readonly bunny?: { readonly enabled?: boolean; readonly memory?: { enabled?: boolean } } }
    | undefined,
): boolean {
  return false;
}

/**
 * Whether Bunny's main conversation gets the read-only verification helper sub-agent (`verifier`
 * via foreground `task`).
 *
 * On unless config.yaml sets `bunny.helperAgents: false`, so Bunny verifies through `verifier` by
 * default instead of dispatching a separate review assignment.
 */
export function isBunnyHelperAgentsEnabledInConfig(
  config: { readonly bunny?: { readonly helperAgents?: boolean } } | undefined,
): boolean {
  return config?.bunny?.helperAgents !== false;
}

/**
 * Whether Bunny's async review-assignment gate is on for this config.
 *
 * The one reader of `bunny.verdictGate`, for the same reason
 * {@link isBunnyMemoryEnabledInConfig} is the one reader of `bunny.memory`: the switch is read
 * from three places that hold three different views of the config (the model-system view does
 * not declare `bunny` at all), and a gate that reads as off in one of them while the prompt and
 * the tool surface still read as on is worse than no gate.
 *
 * Off unless config.yaml explicitly sets `bunny.verdictGate: true`, so dispatching a separate
 * `review_of` assignment for verification stays disabled by default while the underlying verdict
 * implementation remains available behind the switch.
 */
export function isBunnyVerdictGateEnabledInConfig(
  config: { readonly bunny?: { readonly verdictGate?: boolean } } | undefined,
): boolean {
  return config?.bunny?.verdictGate === true;
}

/** The switches Bunny's own prompt is rendered under (config.yaml + non-Chinese locale). */
export interface BunnyPromptSwitches {
  readonly bunnyHelperAgents: boolean;
  readonly bunnyMemory: boolean;
  readonly bunnyVerdictGate: boolean;
  readonly bunnyNonZhLocale: boolean;
}

/**
 * The switches config.yaml sets for Bunny's prompt: the read-only helper paragraphs
 * ({@link isBunnyHelperAgentsEnabledInConfig}), the memory paragraphs
 * ({@link isBunnyMemoryEnabledInConfig}) and the review-dispatch paragraphs
 * ({@link isBunnyVerdictGateEnabledInConfig}). The one rule both Bunny's profile and the fork
 * page's prompt swap read, so a rendering the fork page makes is what Bunny would send now.
 */
export function bunnyPromptSwitchesInConfig(
  config:
    | {
        readonly bunny?: {
          readonly enabled?: boolean;
          readonly helperAgents?: boolean;
          readonly memory?: { enabled?: boolean };
          readonly verdictGate?: boolean;
        };
      }
    | undefined,
): BunnyPromptSwitches {
  return {
    bunnyHelperAgents: isBunnyHelperAgentsEnabledInConfig(config),
    bunnyMemory: isBunnyMemoryEnabledInConfig(config),
    bunnyVerdictGate: isBunnyVerdictGateEnabledInConfig(config),
    bunnyNonZhLocale: isBunnyEnglishLocale(),
  };
}
