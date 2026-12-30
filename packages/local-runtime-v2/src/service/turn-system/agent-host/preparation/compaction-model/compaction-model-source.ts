import {
  COMPACTION_CONFIG_DEFAULTS,
  getRuntimePresetKey,
  probeProviderCredential,
  resolveModelAvailability,
} from '@mavis/config';
import type {
  CompactionModelBinding,
  CompactionModelPrepareInput,
  CompactionModelSource,
} from '@mavis/harness';
import type { IAgentConfig } from '@mavis/protocol';
import { logger as runtimeLogger } from '@mavis/shared/local-runtime-logging';

import {
  LocalModelProviderError,
  MANAGED_MINIMAX_PROVIDER_ID,
  MANAGED_PROVIDER_API_KEY_PLACEHOLDER,
  MINIMAX_API_PROVIDER_ID,
  resolveLocalProviderCredentials,
  resolveRuntimeModelKey,
  type LocalConversationRuntimeConfig,
  type LocalModelResolverLike,
  type LocalRuntimeAuthContext,
} from '../../../../model-system/index.js';
import { modelRefFromConfig } from '../local-agent-config-builder.js';
import { parseModelKey } from '../session-model-selection.js';
import { compactionBindingFacts } from './compaction-model-binding-facts.js';
import { compactionStreamFn, type CompactionMetricsClient } from './compaction-model-transport.js';

/** Why an official compaction model stepped aside for the Turn's own model. */
type OfficialCompactionSkipReason = 'no_api_key' | 'unauthenticated' | 'auth_getter_error';

export interface CompactionModelLogSink {
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
}

const SKIPPED_MESSAGE =
  'Official compaction model is unavailable; falling back to conversation model';
const LEVEL_FALLBACK_MESSAGE =
  'Configured compaction model thinking level is unsupported; falling back to model default';

/**
 * The dedicated context-compaction model, resolved the same way a new conversation with that
 * model and level would resolve it: same provider lookup, same credentials, and the level
 * `compaction.modelVariant` / `compaction.modelThinking` name, or the model's own configured
 * level when they name none. The binding is built per compaction, so a credential, provider or
 * level change applies to the next one without a restart.
 *
 * `prepare` throws when the configured model cannot be resolved at all (unknown provider, no
 * credential, a blocked platform model); the Host reads that as this compaction's own failure
 * and records it. It also refuses an official model before any upstream call when the synced
 * catalog no longer lists it or the account has no usable official credential.
 *
 * Only the model Apollo itself first wrote on a fresh install — and that the user has not
 * saved since — steps aside in `settings()`, and only for a missing official credential: an
 * account without one compacts on the Turn model instead of failing. An account that does
 * have a usable official credential never steps aside, so a model the synced catalog no
 * longer lists or disabled fails explicitly in `prepare()` and asks the user to pick another
 * one. A model the user chose keeps the explicit failure semantics in both cases. Every step
 * aside is logged once per model and reason.
 */
export function createCompactionModelSource(input: {
  readonly resolveModel: LocalModelResolverLike['resolveModel'];
  readonly readConfig: () => LocalConversationRuntimeConfig;
  readonly authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** The model Apollo's one-shot first write put in `config.yaml`; absent for a user's own. */
  readonly readApolloWrittenModel?: () => string | undefined;
  readonly metricsClient?: CompactionMetricsClient;
  readonly logger?: CompactionModelLogSink;
}): CompactionModelSource {
  const log = input.logger ?? runtimeLogger;
  let lastSkipLogKey: string | undefined;

  const readRuntimeConfig = () => {
    try {
      return input.readConfig();
    } catch {
      // An unreadable config leaves every compaction on the conversation model.
      return undefined;
    }
  };
  /** One line per model and reason, so a repeated read never floods the log. */
  const logSkip = (modelKey: string, reason: OfficialCompactionSkipReason): void => {
    const key = `${modelKey}:${reason}`;
    if (key === lastSkipLogKey) return;
    lastSkipLogKey = key;
    log.warn(
      { event: 'compaction_official_model_skipped', model: modelKey, reason },
      SKIPPED_MESSAGE,
    );
  };
  const logLevelFallback = (modelKey: string): void => {
    log.warn({ event: 'compaction_model_level_fallback', model: modelKey }, LEVEL_FALLBACK_MESSAGE);
  };

  return {
    settings: () => {
      const config = readRuntimeConfig();
      const compaction = config?.compaction;
      const configured = config?.compaction?.model;
      const skipReason = apolloWrittenSkipReason({
        config,
        configured,
        readApolloWrittenModel: input.readApolloWrittenModel,
        authContextGetter: input.authContextGetter,
      });
      if (skipReason === undefined) lastSkipLogKey = undefined;
      else logSkip(configured as string, skipReason);
      const modelKey = skipReason === undefined ? configured : undefined;
      // Some providers run under a key that differs from the configured one (an OAuth custom
      // provider drops its `custom_provider:` prefix), so the Host needs the runtime form to
      // tell "the same model as this Turn" from "a second model".
      const runtimeModelKey =
        modelKey === undefined
          ? undefined
          : resolveRuntimeModelKey({
              modelKey,
              customProviders: config?.custom_provider,
              providers: config?.provider,
            });
      return {
        mode: compaction?.modelMode ?? 'off',
        ...(modelKey === undefined ? {} : { modelKey }),
        ...(runtimeModelKey === undefined ? {} : { runtimeModelKey }),
        defaultCacheTtlMs:
          (compaction?.defaultCacheTtlSeconds ??
            COMPACTION_CONFIG_DEFAULTS.defaultCacheTtlSeconds) * 1_000,
      };
    },
    prepare: async (request: CompactionModelPrepareInput): Promise<CompactionModelBinding> => {
      const config = input.readConfig();
      // An official model the catalog no longer lists, or one whose credentials the account no
      // longer has, fails here — before any upstream call — so the Host records this compaction
      // as its own failure instead of quietly running it on the conversation model.
      assertOfficialCompactionModelCallable(config, request.modelKey, input.authContextGetter);
      const { provider, modelId } = parseModelKey(request.modelKey);
      const agentConfig = {
        system_prompt: '',
        model: compactionModelRef({
          config,
          provider,
          modelId,
          modelKey: request.modelKey,
          logLevelFallback,
        }),
        tools: [],
        skills: [],
      } satisfies IAgentConfig;
      const resolved = await input.resolveModel({
        sessionId: request.sessionId,
        turnId: request.turnId,
        agentConfig,
      });
      const signal = request.signal ?? new AbortController().signal;
      const payloadTransform = request.buildPayloadTransform?.({
        agentConfig,
        llm: resolved,
        sessionId: request.sessionId,
        signal,
      });
      return {
        ...compactionBindingFacts(resolved),
        streamFn: compactionStreamFn(input.metricsClient, request, resolved),
        ...(payloadTransform === undefined ? {} : { payloadTransform }),
      };
    },
  };
}

/**
 * Only Apollo's own first write may step aside silently: an official model it seeded on a fresh
 * install, still the one `config.yaml` carries. A model the user chose — in the settings row or
 * by editing `config.yaml` — keeps the explicit failure semantics, so a compaction that cannot
 * run on it fails instead of quietly using the conversation model.
 */
function apolloWrittenSkipReason(input: {
  readonly config: LocalConversationRuntimeConfig | undefined;
  readonly configured: string | undefined;
  readonly readApolloWrittenModel: (() => string | undefined) | undefined;
  readonly authContextGetter: (() => LocalRuntimeAuthContext | undefined) | undefined;
}): OfficialCompactionSkipReason | undefined {
  const { config, configured } = input;
  if (config === undefined || configured === undefined) return undefined;
  const written = readApolloWrittenModel(input.readApolloWrittenModel);
  if (written === undefined || configured.trim() !== written) return undefined;
  return officialSkipReason(config, configured, input.authContextGetter);
}

/** An unreadable cohort record is no proof that Apollo wrote this model. */
function readApolloWrittenModel(read: (() => string | undefined) | undefined): string | undefined {
  try {
    return read?.();
  } catch {
    return undefined;
  }
}

/**
 * The gate `prepare` runs before it resolves anything: an official compaction model
 * (`minimax/*` or `minimax_api_key/*`) has to be callable right now. A model the synced catalog
 * disabled or dropped, an official login that is signed out or still pending, and a MiniMax API
 * key route without a key all throw, so no request carries a stale token and the Host turns the
 * failure into `COMPACTION_MODEL_UNAVAILABLE`. Every other provider keeps the resolver's own
 * semantics.
 */
function assertOfficialCompactionModelCallable(
  config: LocalConversationRuntimeConfig,
  modelKey: string,
  authContextGetter: (() => LocalRuntimeAuthContext | undefined) | undefined,
): void {
  const parsed = tryParseOfficialModelKey(modelKey);
  if (!parsed) return;
  const availability = resolveModelAvailability({
    config,
    providerId: parsed.provider,
    modelId: parsed.modelId,
    preset: getRuntimePresetKey(),
    source: 'explicit_request',
  });
  if (!availability.available) {
    throw new LocalModelProviderError(400, availability.message, availability.code);
  }
  if (availability.route === 'managed_token_plan') {
    if (activeAuthState(authContextGetter).state !== 'authenticated') {
      throw new LocalModelProviderError(401, 'Official login is required', 'UNAUTHENTICATED');
    }
    return;
  }
  if (availability.route === 'minimax_api_key' && !hasUsableMinimaxApiKey(config)) {
    throw new LocalModelProviderError(401, 'MiniMax API key is not configured', 'NO_API_KEY');
  }
}

/**
 * Whether this account can actually call the MiniMax API key route. A `${NAME}` reference whose
 * environment variable is unset or blank is configured but resolves to no secret, so the
 * display-layer `configured` flag alone would send an unusable key into `prepare`.
 */
function hasUsableMinimaxApiKey(config: LocalConversationRuntimeConfig): boolean {
  const { secret } = probeProviderCredential({
    field: 'minimax_api.apiKey',
    provider: 'minimax_api',
    value: config.minimax_api?.apiKey,
  });
  return typeof secret === 'string' && secret.trim().length > 0;
}

/**
 * An official compaction model (`minimax/*` or `minimax_api_key/*`) that Apollo wrote itself
 * steps aside when the user has no usable official credentials, so a pure third-party BYOK
 * install compacts on the Turn's own model instead of failing. An account that does have a
 * usable official credential never steps aside: a model the synced catalog no longer lists or
 * disabled is not a missing-credential problem, so that compaction fails in `prepare()` and
 * asks the user to choose another model in settings. Non-official providers keep the explicit
 * failure semantics.
 */
function officialSkipReason(
  config: LocalConversationRuntimeConfig,
  modelKey: string,
  authContextGetter: (() => LocalRuntimeAuthContext | undefined) | undefined,
): OfficialCompactionSkipReason | undefined {
  const parsed = tryParseOfficialModelKey(modelKey);
  if (!parsed) return undefined;
  // The route decides which credential this model needs, whether or not the catalog still
  // lists it: an unavailable model with usable credentials fails in `prepare` instead.
  const { route } = resolveModelAvailability({
    config,
    providerId: parsed.provider,
    modelId: parsed.modelId,
    preset: getRuntimePresetKey(),
    source: 'config_default',
  });
  if (route === 'minimax_api_key') {
    return hasUsableMinimaxApiKey(config) ? undefined : 'no_api_key';
  }
  return managedRouteSkipReason(config, parsed, route, authContextGetter);
}

/** The managed routes need credentials only a signed-in official account supplies. */
function managedRouteSkipReason(
  config: LocalConversationRuntimeConfig,
  parsed: { readonly provider: string; readonly modelId: string },
  route: string,
  authContextGetter: (() => LocalRuntimeAuthContext | undefined) | undefined,
): OfficialCompactionSkipReason | undefined {
  const auth = activeAuthState(authContextGetter);
  if (auth.state === 'error') return 'auth_getter_error';
  const credentials = resolveLocalProviderCredentials(
    parsed.provider,
    { provider: parsed.provider, model_id: parsed.modelId },
    config.provider,
    auth.state === 'authenticated' ? auth.auth : undefined,
  );
  if (!credentials.apiKey || !credentials.baseUrl) return 'unauthenticated';
  if (route !== 'managed_token_plan') return undefined;
  if (!credentials.managedBaseURL) return 'unauthenticated';
  const placeholderOnly =
    credentials.apiKey === MANAGED_PROVIDER_API_KEY_PLACEHOLDER &&
    !credentials.headers?.Authorization;
  return placeholderOnly ? 'unauthenticated' : undefined;
}

function tryParseOfficialModelKey(
  modelKey: string,
): { readonly provider: string; readonly modelId: string } | undefined {
  try {
    const parsed = parseModelKey(modelKey);
    return parsed.provider === MANAGED_MINIMAX_PROVIDER_ID ||
      parsed.provider === MINIMAX_API_PROVIDER_ID
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

type ActiveAuthState =
  | { readonly state: 'authenticated'; readonly auth: LocalRuntimeAuthContext }
  | { readonly state: 'unauthenticated' }
  | { readonly state: 'error' };

/** A getter that throws is not the same as a signed-out user: both step aside, for different reasons. */
function activeAuthState(
  authContextGetter: (() => LocalRuntimeAuthContext | undefined) | undefined,
): ActiveAuthState {
  try {
    const auth = authContextGetter?.();
    if (!auth || auth.authState === 'logged_out' || auth.authState === 'pending') {
      return { state: 'unauthenticated' };
    }
    return { state: 'authenticated', auth };
  } catch {
    return { state: 'error' };
  }
}

function compactionModelRef(input: {
  readonly config: LocalConversationRuntimeConfig;
  readonly provider: string;
  readonly modelId: string;
  readonly modelKey: string;
  readonly logLevelFallback: (modelKey: string) => void;
}): IAgentConfig['model'] {
  const { config, provider, modelId, modelKey, logLevelFallback } = input;
  const level = configuredCompactionLevel(config.compaction, modelKey);
  try {
    return modelRefFromConfig(config, {
      provider_id: provider,
      model_id: modelId,
      ...level,
    });
  } catch (error) {
    if (
      provider === MANAGED_MINIMAX_PROVIDER_ID &&
      error instanceof LocalModelProviderError &&
      (level.variant !== undefined || level.thinking !== undefined)
    ) {
      logLevelFallback(modelKey);
      return modelRefFromConfig(config, { provider_id: provider, model_id: modelId });
    }
    throw error;
  }
}

/**
 * The configured level, as the selection a new conversation on this model would carry. Only the
 * fields the config names are passed, so a model without one keeps the level its own
 * configuration selects, exactly as before the level could be set. The level belongs to the
 * configured model only: a key read before the model changed does not take the new one's level.
 */
function configuredCompactionLevel(
  compaction: LocalConversationRuntimeConfig['compaction'],
  modelKey: string,
): { readonly variant?: string; readonly thinking?: { readonly effort: string } } {
  if (compaction?.model !== modelKey) return {};
  return {
    ...(compaction.modelVariant === undefined ? {} : { variant: compaction.modelVariant }),
    ...(compaction.modelThinking === undefined
      ? {}
      : { thinking: { effort: compaction.modelThinking.effort } }),
  };
}
