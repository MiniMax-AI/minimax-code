import {
  ADVISOR_CALL_TIMEOUT_MS,
  ADVISOR_MAX_DURATION_MS,
  ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
  ADVISOR_REVIEW_DEFAULT_INTERVAL_MS,
  ADVISOR_REVIEW_DEFAULT_SCHEDULE,
  ADVISOR_REVIEW_MAX_EVERY_STEPS,
  isAdvisorCallTimeoutMs,
  isAdvisorReviewEverySteps,
  isAdvisorReviewIntervalMs,
  isAdvisorReviewSchedule,
  type AdvisorReviewSchedule,
} from '@mavis/shared/advisor-call';

import {
  CUSTOM_PROVIDER_ID_PREFIX,
  MANAGED_MINIMAX_PROVIDER_ID,
  MINIMAX_API_PROVIDER_ID,
  listRouteModelIds,
  type ModelAvailabilityConfigView,
  type ModelAvailabilityProviderView,
} from './model-availability.js';
import type { PresetKey } from './config.js';
import { isLegacyManagedMinimaxProvider } from './provider-auth-mode.js';

/**
 * The user's own choice for the global advisor switch, how the advisor joins the work, and its
 * per-call timeout, which the settings page and `/advisor on|off` write. Absent means the user
 * never chose; `resolveAdvisorEnabled` and `resolveAdvisorJoin` turn that into the effective value.
 */
export interface AdvisorConfig {
  enabled?: boolean;
  /**
   * How the advisor joins the work. `tool` (the default) offers the main model the `advisor` tool and
   * it decides when to consult. `proactive` offers no tool: on the chosen `reviewSchedule` (`steps`
   * or `time`), the runtime hands the conversation to the advisor itself and puts the advice into the
   * conversation.
   */
  mode?: AdvisorMode;
  /** Proactive schedule dimension (`steps` by default, or `time`); read only in `proactive` mode. */
  reviewSchedule?: AdvisorReviewSchedule;
  /** Assistant steps between two proactive reviews when `reviewSchedule` is `steps`. */
  reviewEverySteps?: number;
  /** Wall-clock milliseconds between two proactive reviews when `reviewSchedule` is `time`. */
  reviewIntervalMs?: number;
  /** Milliseconds allowed for one whole advisor consultation (tool or proactive). */
  timeoutMs?: number;
}

export type AdvisorMode = 'tool' | 'proactive';

// The interval and timeout rules live in `@mavis/shared/advisor-call`, which the settings page reads too.
export {
  ADVISOR_CALL_TIMEOUT_MS,
  ADVISOR_MAX_DURATION_MS,
  ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
  ADVISOR_REVIEW_DEFAULT_INTERVAL_MS,
  ADVISOR_REVIEW_DEFAULT_SCHEDULE,
  ADVISOR_REVIEW_MAX_EVERY_STEPS,
  ADVISOR_SETTINGS_MAX_SECONDS,
  isAdvisorCallTimeoutMs,
  isAdvisorReviewEverySteps,
  isAdvisorReviewIntervalMs,
  isAdvisorReviewSchedule,
  isAdvisorSettingsSeconds,
  type AdvisorReviewSchedule,
} from '@mavis/shared/advisor-call';

/** The `Config` fields this file owns, so `config.ts` does not grow for them. */
export interface AdvisorConfigFields {
  /** Advisor for new conversations (clients copy it in); set only through the advisor API. */
  defaultAdvisor?: DefaultAdvisorConfig;
  /** The global advisor switch; while it is off no Session uses or lists its advisor. */
  advisor?: AdvisorConfig;
}

export function parseAdvisorConfigFields(raw: Record<string, unknown>): AdvisorConfigFields {
  return {
    defaultAdvisor: parseDefaultAdvisorConfig(raw.defaultAdvisor),
    advisor: parseAdvisorConfig(raw.advisor),
  };
}

/**
 * Lenient: each field is kept only when it is valid, so an unset switch stays unset and a bad mode,
 * schedule, interval or timeout falls back on its own without dropping the switch.
 */
function parseAdvisorConfig(raw: unknown): AdvisorConfig {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  return {
    ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    ...(isAdvisorMode(record.mode) ? { mode: record.mode } : {}),
    ...(isAdvisorReviewSchedule(record.reviewSchedule)
      ? { reviewSchedule: record.reviewSchedule }
      : {}),
    ...(isAdvisorReviewEverySteps(record.reviewEverySteps)
      ? { reviewEverySteps: record.reviewEverySteps }
      : {}),
    ...(isAdvisorReviewIntervalMs(record.reviewIntervalMs)
      ? { reviewIntervalMs: record.reviewIntervalMs }
      : {}),
    ...(isAdvisorCallTimeoutMs(record.timeoutMs) ? { timeoutMs: record.timeoutMs } : {}),
  };
}

export function isAdvisorMode(value: unknown): value is AdvisorMode {
  return value === 'tool' || value === 'proactive';
}

/**
 * Remote default for how the advisor joins the work and its timeout, sourced from Apollo
 * `agent_config.advisor`. It only fills a field the user never chose in config.yaml, each field on
 * its own, and is never written back. A host without it (TUI, CLI, SSH) keeps the built-in default.
 */
export interface AdvisorRemotePolicy {
  /** Join mode for users who never chose one. */
  readonly defaultMode?: AdvisorMode;
  /** Proactive schedule dimension (`steps` or `time`) for users who never chose one. */
  readonly defaultReviewSchedule?: AdvisorReviewSchedule;
  /** Proactive step interval for users who never chose one. */
  readonly defaultReviewEverySteps?: number;
  /** Proactive time interval (ms) for users who never chose one. */
  readonly defaultReviewIntervalMs?: number;
  /** Per-consultation timeout (ms) for users who never chose one. */
  readonly defaultTimeoutMs?: number;
}

/**
 * Accepts the Apollo object (`default_mode`, `default_review_schedule`,
 * `default_review_every_steps`, `default_review_interval_ms`, `default_timeout_ms`, or their
 * camelCase spelling). Missing or invalid fields mean "no override", like the prompt-suggestion
 * policy: a malformed remote value never throws and never blocks the runtime from starting. `warn`
 * hears of each value it drops, so a misconfigured Apollo key can be told apart from an absent one.
 */
export function parseAdvisorRemotePolicy(
  raw: unknown,
  warn: (message: string) => void = () => undefined,
): AdvisorRemotePolicy {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warn('agent_config.advisor is not an object; ignoring it');
    return {};
  }
  const record = raw as Record<string, unknown>;
  const defaultMode = record.default_mode ?? record.defaultMode;
  const defaultReviewSchedule = record.default_review_schedule ?? record.defaultReviewSchedule;
  const defaultReviewEverySteps =
    record.default_review_every_steps ?? record.defaultReviewEverySteps;
  const defaultReviewIntervalMs =
    record.default_review_interval_ms ?? record.defaultReviewIntervalMs;
  const defaultTimeoutMs = record.default_timeout_ms ?? record.defaultTimeoutMs;
  if (defaultMode !== undefined && !isAdvisorMode(defaultMode)) {
    warn(`default_mode ${JSON.stringify(defaultMode)} is not "tool" or "proactive"; ignoring it`);
  }
  if (defaultReviewSchedule !== undefined && !isAdvisorReviewSchedule(defaultReviewSchedule)) {
    warn(
      `default_review_schedule ${JSON.stringify(defaultReviewSchedule)} is not "steps" or "time"; ignoring it`,
    );
  }
  if (
    defaultReviewEverySteps !== undefined &&
    !isAdvisorReviewEverySteps(defaultReviewEverySteps)
  ) {
    warn(
      `default_review_every_steps ${JSON.stringify(defaultReviewEverySteps)} is not an integer from 1 to ${ADVISOR_REVIEW_MAX_EVERY_STEPS}; ignoring it`,
    );
  }
  if (
    defaultReviewIntervalMs !== undefined &&
    !isAdvisorReviewIntervalMs(defaultReviewIntervalMs)
  ) {
    warn(
      `default_review_interval_ms ${JSON.stringify(defaultReviewIntervalMs)} is not an integer from 1 to ${ADVISOR_MAX_DURATION_MS}; ignoring it`,
    );
  }
  if (defaultTimeoutMs !== undefined && !isAdvisorCallTimeoutMs(defaultTimeoutMs)) {
    warn(
      `default_timeout_ms ${JSON.stringify(defaultTimeoutMs)} is not an integer from 1 to ${ADVISOR_MAX_DURATION_MS}; ignoring it`,
    );
  }
  return {
    ...(isAdvisorMode(defaultMode) ? { defaultMode } : {}),
    ...(isAdvisorReviewSchedule(defaultReviewSchedule) ? { defaultReviewSchedule } : {}),
    ...(isAdvisorReviewEverySteps(defaultReviewEverySteps) ? { defaultReviewEverySteps } : {}),
    ...(isAdvisorReviewIntervalMs(defaultReviewIntervalMs) ? { defaultReviewIntervalMs } : {}),
    ...(isAdvisorCallTimeoutMs(defaultTimeoutMs) ? { defaultTimeoutMs } : {}),
  };
}

/** How the advisor joins the work in effect: mode, proactive schedule/intervals, and call timeout. */
export interface AdvisorJoin {
  readonly mode: AdvisorMode;
  readonly reviewSchedule: AdvisorReviewSchedule;
  readonly reviewEverySteps: number;
  readonly reviewIntervalMs: number;
  readonly timeoutMs: number;
}

export interface RawAdvisorJoinView {
  readonly mode?: unknown;
  readonly reviewSchedule?: unknown;
  readonly reviewEverySteps?: unknown;
  readonly reviewIntervalMs?: unknown;
  readonly timeoutMs?: unknown;
}

/**
 * Per field: the user's own valid choice in config.yaml, else the remote default, else the
 * built-in one (`tool`, `steps`, every `ADVISOR_REVIEW_DEFAULT_EVERY_STEPS` steps,
 * `ADVISOR_REVIEW_DEFAULT_INTERVAL_MS`, `ADVISOR_CALL_TIMEOUT_MS`). An explicit `advisor.enabled`
 * is not a choice of mode. Reads any shape, since a runtime config or a policy may reach it unparsed.
 */
export function resolveAdvisorJoin(
  advisor: RawAdvisorJoinView | undefined,
  remote: AdvisorRemotePolicy | undefined,
): AdvisorJoin {
  const mode = advisor?.mode;
  const schedule = advisor?.reviewSchedule;
  const every = advisor?.reviewEverySteps;
  const intervalMs = advisor?.reviewIntervalMs;
  const timeoutMs = advisor?.timeoutMs;
  const remoteMode = remote?.defaultMode;
  const remoteSchedule = remote?.defaultReviewSchedule;
  const remoteEvery = remote?.defaultReviewEverySteps;
  const remoteIntervalMs = remote?.defaultReviewIntervalMs;
  const remoteTimeoutMs = remote?.defaultTimeoutMs;
  return {
    mode: isAdvisorMode(mode) ? mode : isAdvisorMode(remoteMode) ? remoteMode : 'tool',
    reviewSchedule: isAdvisorReviewSchedule(schedule)
      ? schedule
      : isAdvisorReviewSchedule(remoteSchedule)
        ? remoteSchedule
        : ADVISOR_REVIEW_DEFAULT_SCHEDULE,
    reviewEverySteps: isAdvisorReviewEverySteps(every)
      ? every
      : isAdvisorReviewEverySteps(remoteEvery)
        ? remoteEvery
        : ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
    reviewIntervalMs: isAdvisorReviewIntervalMs(intervalMs)
      ? intervalMs
      : isAdvisorReviewIntervalMs(remoteIntervalMs)
        ? remoteIntervalMs
        : ADVISOR_REVIEW_DEFAULT_INTERVAL_MS,
    timeoutMs: isAdvisorCallTimeoutMs(timeoutMs)
      ? timeoutMs
      : isAdvisorCallTimeoutMs(remoteTimeoutMs)
        ? remoteTimeoutMs
        : ADVISOR_CALL_TIMEOUT_MS,
  };
}

/**
 * The step interval of proactive reviews, or undefined in tool mode or time-scheduled proactive
 * mode. A config read through the host boundary already carries the effective fields
 * (`withEffectiveAdvisor`); any other config resolves with the built-in default.
 */
export function resolveAdvisorReviewEverySteps(config: {
  readonly advisor?: RawAdvisorJoinView;
}): number | undefined {
  const join = resolveAdvisorJoin(config.advisor, undefined);
  return join.mode === 'proactive' && join.reviewSchedule === 'steps'
    ? join.reviewEverySteps
    : undefined;
}

/**
 * The wall-clock interval (ms) of proactive reviews, or undefined in tool mode or step-scheduled
 * proactive mode.
 */
export function resolveAdvisorReviewIntervalMs(config: {
  readonly advisor?: RawAdvisorJoinView;
}): number | undefined {
  const join = resolveAdvisorJoin(config.advisor, undefined);
  return join.mode === 'proactive' && join.reviewSchedule === 'time'
    ? join.reviewIntervalMs
    : undefined;
}

/** Effective per-consultation timeout in milliseconds (`ADVISOR_CALL_TIMEOUT_MS` by default). */
export function resolveAdvisorTimeoutMs(config: { readonly advisor?: RawAdvisorJoinView }): number {
  return resolveAdvisorJoin(config.advisor, undefined).timeoutMs;
}

/** The catalog facts the switch's default reads, plus the user's own choice. */
export interface AdvisorSwitchConfigView extends ModelAvailabilityConfigView {
  readonly provider?: Readonly<
    Record<
      string,
      ModelAvailabilityProviderView & {
        readonly models?: Readonly<
          Record<string, { readonly enabled?: unknown; readonly advisorRecommended?: unknown }>
        >;
      }
    >
  >;
  readonly advisor?: { readonly enabled?: boolean };
}

/**
 * The switch's value while the user has not chosen, read from the models this config offers, so
 * it follows the catalog without any stored state. On when a provider of the user's own offers an
 * enabled model (a custom provider with the user's key, or a hand-configured provider), or when the official MiniMax catalog marks one of its
 * models `advisorRecommended`. The official MiniMax routes (sign-in, a MiniMax API key, a
 * generated legacy alias) offer the official catalog, which counts only through that mark. That
 * includes `provider.minimax` configured by hand with an API key, which the call routing
 * (`resolveModelCallRoute`) treats as a configured provider: its models are still MiniMax's own.
 */
export function resolveAdvisorDefaultEnabled(
  config: AdvisorSwitchConfigView,
  preset: PresetKey,
): boolean {
  const ownProviders = [
    ...Object.keys(config.provider ?? {}).filter(
      (id) => id !== MANAGED_MINIMAX_PROVIDER_ID && id !== MINIMAX_API_PROVIDER_ID,
    ),
    ...Object.entries(config.custom_provider ?? {})
      .map(([key, provider]) => ({ id: `${CUSTOM_PROVIDER_ID_PREFIX}${key}`, provider }))
      .filter(({ id, provider }) => !isLegacyManagedMinimaxProvider(id, baseUrlOf(provider)))
      .map(({ id }) => id),
  ];
  if (ownProviders.some((id) => listRouteModelIds(config, id, preset).length > 0)) return true;
  const official = config.provider?.[MANAGED_MINIMAX_PROVIDER_ID]?.models ?? {};
  return listRouteModelIds(config, MANAGED_MINIMAX_PROVIDER_ID, preset).some(
    (modelId) => official[modelId]?.advisorRecommended === true,
  );
}

function baseUrlOf(provider: ModelAvailabilityProviderView): string | undefined {
  const baseURL = provider.options?.baseURL;
  return typeof baseURL === 'string' ? baseURL : undefined;
}

/** The user's choice when there is one, else the catalog default; the build gate is the caller's. */
export function resolveAdvisorEnabled(config: AdvisorSwitchConfigView, preset: PresetKey): boolean {
  const explicit = config.advisor?.enabled;
  return typeof explicit === 'boolean' ? explicit : resolveAdvisorDefaultEnabled(config, preset);
}

/** Same shape as a Session's advisor selection; `enabled: false` may keep the stored model. */
export interface DefaultAdvisorConfig {
  readonly enabled: boolean;
  /** `providerId/modelId`. */
  readonly model?: string;
  readonly thinking?: { readonly effort: string };
  readonly contextWindow?: number;
}

/** Lenient like the other default-model fields: a malformed field is dropped on its own. */
export function parseDefaultAdvisorConfig(raw: unknown): DefaultAdvisorConfig | undefined {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== 'boolean') return undefined;
  const model = typeof obj.model === 'string' && isModelKey(obj.model) ? obj.model : undefined;
  const effort =
    obj.thinking !== null && typeof obj.thinking === 'object'
      ? Reflect.get(obj.thinking, 'effort')
      : undefined;
  const contextWindow = obj.contextWindow;
  return {
    enabled: obj.enabled,
    ...(model ? { model } : {}),
    ...(typeof effort === 'string' && effort.trim() ? { thinking: { effort } } : {}),
    ...(isAdvisorContextWindow(contextWindow) ? { contextWindow } : {}),
  };
}

/** `providerId/modelId`; the model id may itself contain `/`. */
export function isModelKey(value: string): boolean {
  const slash = value.indexOf('/');
  return slash > 0 && slash < value.length - 1;
}

/** A positive window that fits the i32 the other default-model windows are held to. */
export function isAdvisorContextWindow(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 2_147_483_647;
}
