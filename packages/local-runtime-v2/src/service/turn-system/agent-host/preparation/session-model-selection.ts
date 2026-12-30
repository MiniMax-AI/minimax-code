// Single route-aware model selection for one Turn.
//
// The priority stays `explicit request > Session effectiveModel >
// config.defaultModel`, resolved exactly once here and handed to the rest of
// preparation together with its source.
//
// A reference the official catalog no longer lists is replaced, never refused:
// the next callable tier wins, ending at the delivered default (see
// `resolveModelReplacement`). A replaced Session model is written back so the
// Session and UI converge. Retired managed minimax-legacy aliases resolve the
// same way. Frozen official selections are never replaced and never blocked
// locally: they are sent unchanged and the upstream decides.
//
// Non-official routes (custom providers, configured providers) keep their own
// contract, but a Session pin is no longer waved through unchecked: a pin this
// route can call runs as stored, a pin that only lacks the `custom_provider:`
// prefix the write side now writes is resolved under that prefix, and anything
// else is refused here — past this gate an unresolvable provider id is parsed as
// a builtin managed provider and fails with a credential error instead.
//
// Persistence is injected: this module (and the config builder) must not import
// a repository or write SQL. Composition supplies `repairSessionModel` once the
// SessionSystem is ready, backed by the existing record-service mutation.
//
// A real Turn also pins a model onto a Session that has none (see "Session
// model pin" below), through the same conditional write.

import {
  CUSTOM_PROVIDER_ID_PREFIX,
  MANAGED_MINIMAX_PROVIDER_ID,
  MINIMAX_API_PROVIDER_ID,
  getRuntimePresetKey,
  resolveModelAvailability,
  resolveModelReplacement,
  type ModelAvailabilityErrorCode,
  type ModelReference,
  type ModelReplacement,
  type ModelReplacementCause,
  type ModelSelectionSource,
} from '@mavis/config';

import type { SessionModelSnapshot } from '../../../session-system/index.js';
import type { LocalAgentExecutionProfile, SessionContext } from '@mavis/harness';
import {
  MIN_MODEL_CONTEXT_WINDOW,
  resolveEffectiveAgentModelSelection,
  resolveLegacyMinimaxModel,
  sanitizeStoredModelParameters,
  modelRefForModel,
  modelConfigForRef,
  withNativeAudioPdfCapabilities,
  type ManagedModelParameterSnapshot,
  type LocalConversationRuntimeConfig,
  type savedSessionModel,
} from '../../../model-system/index.js';
import type { IAgentConfig } from '@mavis/protocol';

/** The Session's accepted model (frozen at its first Turn), when it has one. */
type FrozenSessionModel = ReturnType<typeof savedSessionModel>;

export interface LocalAgentModelOverride {
  readonly parameterSnapshot?: ManagedModelParameterSnapshot;
  readonly provider_id?: string;
  readonly model_id?: string;
  readonly variant?: string;
  readonly reasoning?: boolean;
  readonly contextLimit?: number;
  readonly maxOutputTokens?: number;
  readonly frozen?: true;
  readonly modelSource?: 'agent' | 'runtime-default';
  readonly thinking?: NonNullable<SessionContext['effectiveModelThinking']>;
}

/**
 * The model a replacement write supersedes. `reason: 'unavailable'` marks a
 * withdrawn agent model access provider; absent means a retired official model.
 */
export type ReplacedSessionModel = ModelReference & { readonly reason?: 'unavailable' };

/** The model columns of one Session, written together as a user's own selection writes them. */
interface SessionModelFields {
  readonly effectiveModel: string;
  readonly effectiveModelVariant: string | null;
  readonly effectiveModelThinking: NonNullable<SessionContext['effectiveModelThinking']> | null;
  readonly effectiveModelContextWindow: number | null;
  readonly effectiveModelMaxOutputTokens: number | null;
}

/** Narrow persistence capability injected by composition after SessionSystem ready. */
export interface SessionModelRepairCapability {
  repairSessionModel(input: {
    readonly sessionId: string;
    readonly expectedModel?: SessionModelSnapshot;
    readonly effectiveModel: string;
    readonly effectiveModelVariant: null;
    readonly effectiveModelThinking: null;
    /**
     * The retired model this write replaces; surfaced to the UI as a notice.
     * Absent for a provider-id-only migration (same model id, e.g. legacy alias).
     */
    readonly replacedFrom?: ReplacedSessionModel;
  }): Promise<void>;
  /**
   * Writes the model a real Turn pins onto its Session (see `session-model-pin.ts`), only
   * while the Session's model still equals `expectedModel`. Throws on a conflict.
   */
  ownsModelDefaults?(session: SessionContext): boolean;
  pinSessionModel?(
    input: SessionModelFields & {
      readonly sessionId: string;
      readonly expectedModel: SessionModelSnapshot;
    },
  ): Promise<void>;
}

export interface SessionModelRepairLogger {
  info?(fields: Readonly<Record<string, unknown>>, message?: string): void;
  warn?(fields: Readonly<Record<string, unknown>>, message?: string): void;
}

/** Stable local failure; never produced after an upstream request was started. */
export class ModelRouteAvailabilityError extends Error {
  constructor(
    readonly code: ModelAvailabilityErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ModelRouteAvailabilityError';
  }
}

export interface TurnModelSelection {
  readonly parameterSnapshot?: ManagedModelParameterSnapshot;
  readonly providerId: string;
  readonly modelId: string;
  readonly source: ModelSelectionSource;
  readonly variant?: string;
  readonly reasoning?: boolean;
  readonly contextLimit?: number;
  readonly maxOutputTokens?: number;
  readonly frozen?: true;
  readonly modelSource?: 'agent' | 'runtime-default';
  readonly thinking?: NonNullable<SessionContext['effectiveModelThinking']>;
}

export interface ResolveTurnModelSelectionInput {
  readonly config: LocalConversationRuntimeConfig;
  readonly session: SessionContext;
  readonly requested?: LocalAgentModelOverride;
  readonly repair?: SessionModelRepairCapability;
  readonly logger?: SessionModelRepairLogger;
  readonly tuiProductPolicy?: boolean;
  /** Present only for a real Turn, which records the model it requested (see below). */
  readonly pin?: SessionModelPinRequest | undefined;
}

export async function resolveTurnModelSelection(
  input: ResolveTurnModelSelectionInput,
): Promise<TurnModelSelection> {
  const selection = await selectTurnModel(input);
  await pinRequestedTurnModel(input, selection);
  return selection;
}

async function selectTurnModel(input: ResolveTurnModelSelectionInput): Promise<TurnModelSelection> {
  const selection = await resolveLegacySelection(input, selectRequestedModel(input));
  const preset = getRuntimePresetKey();
  const outcome = resolveModelReplacement({
    config: input.config,
    providerId: selection.providerId,
    modelId: selection.modelId,
    preset,
    fallbacks: fallbackTiers(input, selection.source),
  });
  if (outcome.kind === 'available') return selection;
  const log = {
    session_id: input.session.sessionId,
    source: selection.source,
    preset,
    route: outcome.route,
  };
  const from = `${selection.providerId}/${selection.modelId}`;
  if (outcome.kind === 'passthrough' && outcome.reason === 'unmanaged_route') {
    return gateUnmanagedRoute(input, selection, log, from);
  }
  if (outcome.kind === 'replaced' && !isReplaceable(input, selection)) {
    return keepUnreplaceable(input, selection, outcome, { ...log, model: from });
  }
  if (outcome.kind === 'passthrough') {
    // Not ours to decide: an official route that lists nothing. Send it unchanged.
    logModelGateOutcome(input.logger, {
      outcome: 'passthrough',
      reason: outcome.reason,
      ...log,
      model: from,
    });
    return selection;
  }
  if (repairsSession(input, selection))
    await repairSession(input, selection, outcome.model, outcome.cause);
  const to = `${outcome.model.providerId}/${outcome.model.modelId}`;
  input.logger?.info?.(
    { ...log, tier: outcome.tier, cause: outcome.cause, from_model: from, to_model: to },
    'turn_model_replaced',
  );
  // The retired model's variant/effort/context do not carry over.
  return { ...outcome.model, source: selection.source };
}

/**
 * A frozen selection is never rewritten. A retired official model is sent unchanged for the
 * upstream to decide; a withdrawn agent model access provider cannot run at all, so this
 * Turn uses the replacement without touching the stored definition.
 */
function keepUnreplaceable(
  input: ResolveTurnModelSelectionInput,
  selection: TurnModelSelection,
  outcome: Extract<ModelReplacement, { kind: 'replaced' }>,
  log: Readonly<Record<string, unknown>>,
): TurnModelSelection {
  if (outcome.cause === 'unavailable') {
    logModelGateOutcome(input.logger, {
      outcome: 'replaced_unpersisted',
      reason: 'unavailable',
      ...log,
    });
    return { ...outcome.model, source: selection.source };
  }
  logModelGateOutcome(input.logger, { outcome: 'passthrough', reason: 'frozen', ...log });
  return selection;
}

/**
 * Retirement only concerns official catalogs, so a non-official route keeps
 * its pre-retirement contract. An unlisted Session pin is left to the BYOK
 * resolver (its config can change between writes). Any other unlisted
 * reference is refused: past this gate the resolver would silently swap an
 * unresolvable provider for a builtin model the user did not choose.
 */
function gateUnmanagedRoute(
  input: ResolveTurnModelSelectionInput,
  selection: TurnModelSelection,
  log: Readonly<Record<string, unknown>>,
  from: string,
): TurnModelSelection {
  // A Session pin on a route that owns its model list stays with the BYOK
  // resolver: that config can change between writes, so a miss here says
  // nothing. The exception is a pin whose provider id is not a configured
  // provider at all — it can only come from a write that dropped the
  // `custom_provider:` prefix, and past this gate it parses as a builtin
  // managed provider and fails on credentials instead of on the model.
  if (selection.source === 'session_override' && !isBareProviderPin(input.config, selection)) {
    logModelGateOutcome(input.logger, {
      outcome: 'passthrough',
      reason: 'unmanaged_route',
      ...log,
      model: from,
    });
    return selection;
  }
  const availability = resolveModelAvailability({
    config: input.config,
    providerId: selection.providerId,
    modelId: selection.modelId,
    preset: getRuntimePresetKey(),
    source: selection.source,
  });
  if (availability.available) return selection;
  if (selection.source === 'session_override') {
    const canonical = canonicalCustomProviderSelection(input.config, selection);
    if (canonical) {
      logModelGateOutcome(input.logger, {
        outcome: 'canonicalized',
        reason: 'custom_provider_prefix',
        ...log,
        model: from,
        to_model: `${canonical.providerId}/${canonical.modelId}`,
      });
      return canonical;
    }
  }
  logModelGateOutcome(input.logger, {
    outcome: 'rejected',
    ...log,
    model: from,
    code: availability.code,
  });
  throw new ModelRouteAvailabilityError(availability.code, availability.message);
}

/**
 * A Session pin whose provider id is neither reserved, nor already a
 * `custom_provider:` id, nor a provider this config declares. Only such a pin
 * is judged here; every other unmanaged pin keeps its own route's contract.
 */
function isBareProviderPin(
  config: LocalConversationRuntimeConfig,
  selection: TurnModelSelection,
): boolean {
  const { providerId } = selection;
  return !(
    providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX) ||
    providerId === MANAGED_MINIMAX_PROVIDER_ID ||
    providerId === MINIMAX_API_PROVIDER_ID ||
    Object.hasOwn(config.provider, providerId)
  );
}

/**
 * The same model under the `custom_provider:` prefix the picker writes.
 *
 * A Session pinned before the write side canonicalized its key stores the bare
 * provider key. That id parses as a builtin managed provider, so the Turn fails
 * with `api_key not configured` / `managed-login requires a known managed
 * base_url` even though the very same model is configured and callable. Only
 * the provider id changes; the stored key is left for the user to re-save.
 */
function canonicalCustomProviderSelection(
  config: LocalConversationRuntimeConfig,
  selection: TurnModelSelection,
): TurnModelSelection | undefined {
  if (
    selection.providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX) ||
    selection.providerId === MANAGED_MINIMAX_PROVIDER_ID ||
    selection.providerId === MINIMAX_API_PROVIDER_ID
  ) {
    return undefined;
  }
  const providerId = `${CUSTOM_PROVIDER_ID_PREFIX}${selection.providerId}`;
  const availability = resolveModelAvailability({
    config,
    providerId,
    modelId: selection.modelId,
    preset: getRuntimePresetKey(),
    source: selection.source,
  });
  return availability.available ? { ...selection, providerId } : undefined;
}

/** Maps a retired managed alias to its official model; only a Session pin is repaired. */
async function resolveLegacySelection(
  input: ResolveTurnModelSelectionInput,
  selection: TurnModelSelection,
): Promise<TurnModelSelection> {
  const legacy = selection.frozen ? undefined : resolveLegacyMinimaxModel(input.config, selection);
  if (!legacy) return selection;
  // An explicit queued override must not overwrite a newer Session model.
  if (selection.source === 'session_override') await repairSession(input, selection, legacy);
  return { ...legacy, source: selection.source };
}

/**
 * Frozen selections are never replaced. A Session pin without a repair
 * capability is a frozen Task definition, so it is left alone too.
 */
function isReplaceable(input: ResolveTurnModelSelectionInput, selection: TurnModelSelection) {
  return !selection.frozen && (selection.source !== 'session_override' || !!input.repair);
}

/**
 * The Session pin is rewritten when it is the stale model: either it was the
 * selected tier, or an explicit request repeated it (the UI re-sends its
 * pending choice). A different explicit model never overwrites the Session.
 */
function repairsSession(input: ResolveTurnModelSelectionInput, stale: TurnModelSelection): boolean {
  if (stale.source === 'session_override') return true;
  return (
    stale.source === 'explicit_request' &&
    input.session.effectiveModel?.trim() === `${stale.providerId}/${stale.modelId}`
  );
}

/** Lower-priority tiers tried before the delivered default. */
function fallbackTiers(
  input: ResolveTurnModelSelectionInput,
  source: ModelSelectionSource,
): readonly (ModelReference | undefined)[] {
  const configDefault = parseModelReference(input.config.defaultModel);
  if (source === 'explicit_request') {
    return [parseModelReference(input.session.effectiveModel), configDefault];
  }
  return source === 'session_override' ? [configDefault] : [];
}

async function repairSession(
  input: ResolveTurnModelSelectionInput,
  stale: TurnModelSelection,
  replacement: ModelReference,
  cause: ModelReplacementCause = 'retired',
): Promise<void> {
  if (!input.repair) return;
  await input.repair.repairSessionModel({
    sessionId: input.session.sessionId,
    expectedModel: {
      effectiveModel: input.session.effectiveModel,
      effectiveModelVariant: input.session.effectiveModelVariant,
      effectiveModelThinking: input.session.effectiveModelThinking,
      effectiveModelContextWindow: input.session.effectiveModelContextWindow,
      effectiveModelMaxOutputTokens: input.session.effectiveModelMaxOutputTokens,
    },
    effectiveModel: `${replacement.providerId}/${replacement.modelId}`,
    effectiveModelVariant: null,
    effectiveModelThinking: null,
    ...(stale.modelId === replacement.modelId && cause === 'retired'
      ? {}
      : {
          replacedFrom: {
            providerId: stale.providerId,
            modelId: stale.modelId,
            ...(cause === 'unavailable' ? { reason: 'unavailable' as const } : {}),
          },
        }),
  });
}

/**
 * One bounded event for every non-happy model gate decision. Model ids and
 * route names only — never an apiKey, token or user message.
 */
function logModelGateOutcome(
  logger: SessionModelRepairLogger | undefined,
  fields: Readonly<Record<string, unknown>>,
): void {
  logger?.warn?.(fields, 'turn_model_gate');
}

/** Applies the selection priority once and records which tier actually won. */
function selectRequestedModel(input: ResolveTurnModelSelectionInput): TurnModelSelection {
  const explicitOrSession = input.requested ?? modelOverrideFromSession(input.session);
  const overrideProvider = explicitOrSession?.provider_id?.trim();
  const overrideModelId = explicitOrSession?.model_id?.trim();
  const base =
    overrideProvider && overrideModelId ? undefined : parseModelKey(input.config.defaultModel);
  const providerId = overrideProvider || base?.provider;
  const modelId = overrideModelId || base?.modelId;
  if (!providerId || !modelId) throw new Error('Model selection is incomplete.');
  const override: LocalAgentModelOverride =
    explicitOrSession ??
    sanitizeStoredModelParameters(input.config, providerId, modelId, {
      variant: input.config.defaultModelVariant,
      thinking: input.config.defaultModelThinking,
      contextLimit: input.config.defaultModelContextWindow,
    });
  return {
    providerId,
    modelId,
    source: selectionSource(input, overrideProvider, overrideModelId),
    ...turnModelParameters(override),
  };
}

function turnModelParameters(override: LocalAgentModelOverride) {
  return {
    ...(override.parameterSnapshot ? { parameterSnapshot: override.parameterSnapshot } : {}),
    ...(override.variant !== undefined ? { variant: override.variant } : {}),
    ...(override.reasoning !== undefined ? { reasoning: override.reasoning } : {}),
    ...(override.contextLimit !== undefined ? { contextLimit: override.contextLimit } : {}),
    ...(override.maxOutputTokens !== undefined
      ? { maxOutputTokens: override.maxOutputTokens }
      : {}),
    ...(override.frozen === true ? { frozen: true as const } : {}),
    ...(override.modelSource ? { modelSource: override.modelSource } : {}),
    ...(override.thinking ? { thinking: override.thinking } : {}),
  };
}

function selectionSource(
  input: ResolveTurnModelSelectionInput,
  overrideProvider: string | undefined,
  overrideModelId: string | undefined,
): ModelSelectionSource {
  if (!overrideProvider && !overrideModelId) return 'config_default';
  return input.requested ? 'explicit_request' : 'session_override';
}

/** Narrow record-service surface used to persist a repaired Session model. */
export interface SessionModelRecordMutator<TSession = unknown> {
  mutateSession(
    sessionId: string,
    fields: Pick<
      SessionModelFields,
      'effectiveModel' | 'effectiveModelVariant' | 'effectiveModelThinking'
    > &
      Partial<
        Pick<SessionModelFields, 'effectiveModelContextWindow' | 'effectiveModelMaxOutputTokens'>
      >,
    expectedModel?: SessionModelSnapshot,
  ): Promise<TSession>;
}

/**
 * Wires the repair to the existing Session record service. A failed mutation
 * fails the Turn before the stale Session model can reach the upstream.
 * `onRepaired` publishes the committed change so the UI can show a notice;
 * the low-level record mutation emits no model fact by itself. A pin publishes
 * through the same callback without `replacedFrom`, so the UI only refreshes.
 */
export function createSessionModelRepair<TSession>(
  records: SessionModelRecordMutator<TSession>,
  logger?: SessionModelRepairLogger,
  onRepaired?: (session: TSession, replacedFrom: ReplacedSessionModel | undefined) => void,
): SessionModelRepairCapability {
  return {
    repairSessionModel: async (input) => {
      let session: TSession;
      try {
        session = await records.mutateSession(
          input.sessionId,
          {
            effectiveModel: input.effectiveModel,
            effectiveModelVariant: input.effectiveModelVariant,
            effectiveModelThinking: input.effectiveModelThinking,
            effectiveModelContextWindow: null,
            effectiveModelMaxOutputTokens: null,
          },
          ...(input.expectedModel ? [input.expectedModel] : []),
        );
      } catch (error) {
        logger?.warn?.(
          {
            session_id: input.sessionId,
            to_model: input.effectiveModel,
            error: error instanceof Error ? error.message : String(error),
          },
          'session_model_repair_persist_failed',
        );
        throw error;
      }
      logger?.info?.(
        {
          session_id: input.sessionId,
          ...(input.replacedFrom
            ? { from_model: `${input.replacedFrom.providerId}/${input.replacedFrom.modelId}` }
            : {}),
          to_model: input.effectiveModel,
        },
        'session_model_repaired',
      );
      onRepaired?.(session, input.replacedFrom);
    },
    pinSessionModel: async ({ sessionId, expectedModel, ...fields }) => {
      const session = await records.mutateSession(sessionId, fields, expectedModel);
      onRepaired?.(session, undefined);
    },
  };
}

/** `provider/model` from config; the model id may itself contain `/`. */
export function parseModelKey(value: string | undefined): {
  readonly provider: string;
  readonly modelId: string;
} {
  const parsed = parseModelReference(value);
  if (!parsed) {
    const raw = value?.trim();
    throw new Error(
      raw
        ? `Invalid model key "${raw}". Expected provider/model.`
        : 'defaultModel is not configured',
    );
  }
  return { provider: parsed.providerId, modelId: parsed.modelId };
}

function parseModelReference(value: string | null | undefined): ModelReference | undefined {
  const raw = value?.trim();
  const slash = raw?.indexOf('/') ?? -1;
  if (!raw || slash <= 0 || slash === raw.length - 1) return undefined;
  return { providerId: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

function modelOverrideFromSession(session: SessionContext): LocalAgentModelOverride | undefined {
  const effective = session.effectiveModel?.trim();
  const slash = effective?.indexOf('/') ?? -1;
  if (!effective || slash <= 0 || slash === effective.length - 1) {
    return undefined;
  }
  return {
    provider_id: effective.slice(0, slash),
    model_id: effective.slice(slash + 1),
    ...(typeof session.effectiveModelVariant === 'string'
      ? { variant: session.effectiveModelVariant }
      : {}),
    ...(typeof session.effectiveModelContextWindow === 'number' &&
    session.effectiveModelContextWindow >= MIN_MODEL_CONTEXT_WINDOW
      ? { contextLimit: session.effectiveModelContextWindow }
      : {}),
    ...(session.effectiveModelThinking ? { thinking: session.effectiveModelThinking } : {}),
  };
}

/** Whether this Turn applies the Session's saved context and output limits. */
export function usesSavedModelLimits(
  input: { readonly model?: unknown; readonly session: Pick<SessionContext, 'sessionKind'> },
  config: LocalConversationRuntimeConfig,
  providerId: string,
): boolean {
  if (!input.model) return true;
  return (
    input.session.sessionKind === 'task' &&
    (providerId !== 'minimax' || config.minimaxModelSource === 'minimax_api_key')
  );
}

export function usesLegacyFrozenSelection(
  requested: LocalAgentModelOverride | undefined,
  frozen: FrozenSessionModel,
): boolean {
  return !requested && frozen !== undefined && !frozen.parameterSnapshot;
}

export function withFrozenParameters(
  selection: TurnModelSelection,
  requested: LocalAgentModelOverride | undefined,
  frozen: FrozenSessionModel,
): TurnModelSelection {
  if (!requested && frozen?.parameterSnapshot)
    return { ...selection, parameterSnapshot: frozen.parameterSnapshot };
  return selection;
}

export function withFrozenSessionModelLimits(
  model: IAgentConfig['model'],
  session: SessionContext,
  selection: Pick<TurnModelSelection, 'providerId' | 'modelId'>,
  isTask: boolean,
): IAgentConfig['model'] {
  if (!isTask || session.effectiveModel !== `${selection.providerId}/${selection.modelId}`) {
    return model;
  }
  const contextWindow = validSessionContextWindow(session.effectiveModelContextWindow);
  const maxTokens = positiveSessionLimit(session.effectiveModelMaxOutputTokens);
  if (contextWindow === undefined && maxTokens === undefined) return model;
  return {
    ...model,
    ...(contextWindow === undefined ? {} : { context_window: contextWindow }),
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
  };
}

export function sessionWithFrozenModel(
  session: SessionContext,
  model: FrozenSessionModel,
): SessionContext {
  if (!model) return session;
  return {
    ...session,
    effectiveModel: `${model.providerId}/${model.modelId}`,
    ...(model.variant === undefined
      ? { effectiveModelVariant: null }
      : { effectiveModelVariant: model.variant }),
    ...(model.thinking === undefined
      ? { effectiveModelThinking: null }
      : {
          effectiveModelThinking: {
            ...model.thinking,
            ...(model.thinking.budgets ? { budgets: { ...model.thinking.budgets } } : {}),
          },
        }),
    ...(model.contextWindow === undefined
      ? { effectiveModelContextWindow: null }
      : { effectiveModelContextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined
      ? { effectiveModelMaxOutputTokens: null }
      : { effectiveModelMaxOutputTokens: model.maxOutputTokens }),
  };
}

function validSessionContextWindow(value: number | null | undefined): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_MODEL_CONTEXT_WINDOW
    ? value
    : undefined;
}

function positiveSessionLimit(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function modelRefFromConfig(
  config: LocalConversationRuntimeConfig,
  override?: LocalAgentModelOverride,
  options: { implicitCustomProviderThinking?: boolean } = {},
): IAgentConfig['model'] {
  const overrideProvider = override?.provider_id?.trim();
  const overrideModelId = override?.model_id?.trim();
  const base = overrideProvider && overrideModelId ? undefined : parseModelKey(config.defaultModel);
  const provider = overrideProvider || base?.provider;
  const modelId = overrideModelId || base?.modelId;
  if (!provider || !modelId) throw new Error('Model selection is incomplete.');
  const selection: LocalAgentModelOverride =
    override ??
    sanitizeStoredModelParameters(config, provider, modelId, {
      variant: config.defaultModelVariant,
      thinking: config.defaultModelThinking,
      contextLimit: config.defaultModelContextWindow,
    });
  return modelRefForSelection(
    config,
    {
      providerId: provider,
      modelId,
      ...turnModelParameters(selection),
    },
    options.implicitCustomProviderThinking === true,
  );
}

/** Builds the ModelRef for an already gated selection; performs no re-selection. */
export function modelRefForSelection(
  config: LocalConversationRuntimeConfig,
  selection: Pick<
    TurnModelSelection,
    | 'providerId'
    | 'modelId'
    | 'variant'
    | 'thinking'
    | 'reasoning'
    | 'contextLimit'
    | 'maxOutputTokens'
    | 'parameterSnapshot'
  >,
  implicitCustomProviderThinking = false,
  legacyFrozenSelection = false,
): IAgentConfig['model'] {
  const model = modelRefForModel(
    selection.providerId,
    selection.modelId,
    modelConfigForRef(config, selection.providerId, selection.modelId),
    modelRefOptions(config, selection, implicitCustomProviderThinking, legacyFrozenSelection),
  );
  return {
    ...withNativeAudioPdfCapabilities(model, config, selection.providerId, selection.modelId),
    ...(selection.contextLimit !== undefined ? { context_window: selection.contextLimit } : {}),
    ...(selection.maxOutputTokens !== undefined ? { max_tokens: selection.maxOutputTokens } : {}),
  };
}

function modelRefOptions(
  config: LocalConversationRuntimeConfig,
  selection: Parameters<typeof modelRefForSelection>[1],
  implicitCustomProviderThinking: boolean,
  legacyFrozenSelection: boolean,
) {
  return {
    managed:
      !legacyFrozenSelection &&
      selection.providerId === 'minimax' &&
      config.minimaxModelSource !== 'minimax_api_key',
    ...(selection.variant === undefined ? {} : { variant: selection.variant }),
    ...(selection.parameterSnapshot ? { parameterSnapshot: selection.parameterSnapshot } : {}),
    ...(selection.reasoning === undefined ? {} : { reasoning: selection.reasoning }),
    ...(selection.contextLimit === undefined ? {} : { contextLimit: selection.contextLimit }),
    ...(implicitCustomProviderThinking ? { implicitCustomProviderThinking: true } : {}),
    ...(selection.thinking ? { thinking: selection.thinking } : {}),
  };
}

// ── Session model pin ───────────────────────────────────────────
//
// A conversation Session without a model of its own ran every Turn on
// `config.defaultModel`, so changing the new-conversation default moved the
// automatic Turns (Task delivery, background notices) of every such Session.
// Its first real Turn now stores one, after which only the user changes it:
//   1. the model this Turn requested;
//   2. else the model of the Session's last assistant message, when callable;
//   3. else the Agent's configured model, else the runtime default.
// When step 2 names a model that is no longer callable nothing is written and
// the Turn keeps today's selection.
//
// An IM channel Session keeps choosing each inbound message's model from its
// bound Agent. That choice is recorded on the Session whenever it differs, so
// automatic Turns run on the model of the last message; an automatic Turn of a
// channel Session without a model fills it as steps 2 and 3 do.
//
// A queued message that names no model does not freeze the global default for
// such a Session either; its Turn decides here (`queuedTurnPinsSessionModel`).
//
// Task Sessions keep their frozen definition, and side builds (title, manual
// compaction, advisor, Context Debug) carry no pin request. Every write is a
// compare-and-set against the model read at Turn start, so a concurrent user
// choice wins; a failed write leaves the Turn on today's selection.

/** What a real Turn hands to model pinning; side builds pass nothing. */
export interface SessionModelPinRequest {
  /** Provider/model of the Session's last assistant message in this Turn's history. */
  readonly lastUsedModel?: ModelReference;
}

interface SessionModelPinScope {
  readonly config: LocalConversationRuntimeConfig;
  readonly session: SessionContext;
  readonly repair?: SessionModelRepairCapability | undefined;
  readonly logger?: SessionModelRepairLogger | undefined;
}

type SessionModelPinSource =
  | 'requested'
  | 'channel_agent'
  | 'last_used'
  | 'agent'
  | 'runtime_default';

interface SessionModelPinTarget {
  readonly source: SessionModelPinSource;
  readonly fields: SessionModelFields;
  /** The last model differs from the runtime default, so its own defaults apply. */
  readonly modelDefaults?: true;
}

/**
 * Whether queue admission leaves a message's model to its Turn's pin: a conversation Session
 * without a saved model, enqueued without a model. Freezing the global default here would
 * store it at Turn start instead of the model the Session last ran.
 */
export function queuedTurnPinsSessionModel(
  session: { readonly sessionKind?: string; readonly effectiveModel?: string | null },
  model: unknown,
  frozenModel: unknown,
): boolean {
  return (
    session.sessionKind === 'conversation' &&
    model === undefined &&
    frozenModel === undefined &&
    !session.effectiveModel?.trim()
  );
}

/** The pin request of a real Turn, read from the history it runs on. */
export function sessionModelPinRequest(messages: readonly unknown[]): SessionModelPinRequest {
  const lastUsedModel = lastAssistantModel(messages);
  return lastUsedModel ? { lastUsedModel } : {};
}

/**
 * Before selection: an automatic Turn (no requested model) of a Session without a model
 * pins one and runs on it. Returns the input this Turn selects its model from.
 */
export async function pinAutomaticTurnModel<
  T extends {
    readonly session: SessionContext;
    readonly model?: unknown;
    readonly sessionModelPin?: SessionModelPinRequest;
  },
>(scope: {
  readonly input: T;
  readonly config: LocalConversationRuntimeConfig;
  readonly agentSelection: LocalAgentExecutionProfile['configSelection'];
  readonly repair: SessionModelRepairCapability | undefined;
  readonly logger: SessionModelRepairLogger | undefined;
}): Promise<T> {
  const { input } = scope;
  const pin = { ...scope, session: input.session };
  const request = input.sessionModelPin;
  if (!request || input.model !== undefined || !pinsSessionModel(pin)) return input;
  if (input.session.effectiveModel?.trim()) return input;
  const target = automaticTurnTarget(pin, request, scope.agentSelection);
  if (!target || !(await writePin(pin, target))) return input;
  return { ...input, session: { ...input.session, ...target.fields } };
}

/**
 * After selection: a real Turn that requested its model records the model it runs on. A
 * conversation Session takes it only while it has none; a channel Session follows the
 * Agent-selected model of every inbound message.
 */
async function pinRequestedTurnModel(
  input: ResolveTurnModelSelectionInput,
  selection: TurnModelSelection,
): Promise<void> {
  if (!input.pin || !pinsSessionModel(input) || selection.source !== 'explicit_request') return;
  const fields = fieldsFromSelection(selection);
  if (input.session.sessionKind === 'channel') {
    if (!hasSessionModel(input.session, fields)) {
      await writePin(input, { source: 'channel_agent', fields });
    }
    return;
  }
  if (!input.session.effectiveModel?.trim()) {
    await writePin(input, { source: 'requested', fields });
  }
}

function pinsSessionModel(scope: SessionModelPinScope): boolean {
  const kind = scope.session.sessionKind;
  if (scope.repair?.ownsModelDefaults?.(scope.session)) return false;
  return !!scope.repair?.pinSessionModel && (kind === 'conversation' || kind === 'channel');
}

/** The newest assistant message naming its model; older ones never override it. */
function lastAssistantModel(messages: readonly unknown[]): ModelReference | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as
      | { readonly role?: unknown; readonly provider?: unknown; readonly model?: unknown }
      | undefined;
    if (message?.role !== 'assistant') continue;
    const providerId = typeof message.provider === 'string' ? message.provider.trim() : '';
    const modelId = typeof message.model === 'string' ? message.model.trim() : '';
    if (providerId && modelId) return { providerId, modelId };
  }
  return undefined;
}

function automaticTurnTarget(
  scope: SessionModelPinScope,
  request: SessionModelPinRequest,
  agentSelection: LocalAgentExecutionProfile['configSelection'],
): SessionModelPinTarget | undefined {
  const lastUsed = request.lastUsedModel;
  if (!lastUsed) return configuredTarget(scope, agentSelection);
  const callable = callableModel(scope.config, lastUsed);
  if (callable) return lastUsedTarget(scope.config, callable);
  logPinSkipped(scope, lastUsed, 'unavailable');
  return undefined;
}

/** The Agent's configured model group, else the runtime default; unusable ones are skipped. */
function configuredTarget(
  scope: SessionModelPinScope,
  selection: LocalAgentExecutionProfile['configSelection'],
): SessionModelPinTarget | undefined {
  if (!selection?.model) return runtimeDefaultTarget(scope);
  try {
    const resolved = resolveEffectiveAgentModelSelection({
      config: scope.config,
      replaceRetired: true,
      sources: [
        {
          source: 'agent',
          selection: agentModelGroup(selection),
          requireCatalog: true,
          allowCustomProviderPrefixFallback: true,
          defaultMissingEffortOff: true,
        },
      ],
    });
    if (resolved) {
      return {
        source: 'agent',
        fields: {
          effectiveModel: `${resolved.providerId}/${resolved.modelId}`,
          effectiveModelVariant: reasoningVariant(resolved.reasoning),
          effectiveModelThinking: resolved.effort ? { effort: resolved.effort } : null,
          effectiveModelContextWindow: resolved.contextWindow ?? null,
          effectiveModelMaxOutputTokens: resolved.maxOutputTokens ?? null,
        },
      };
    }
  } catch {
    // An unusable Agent model is reported by the Turn itself; pinning just steps aside.
  }
  logPinSkipped(scope, selection.model, 'agent_model_unavailable');
  return undefined;
}

function agentModelGroup(selection: NonNullable<LocalAgentExecutionProfile['configSelection']>) {
  return {
    ...(selection.model === undefined ? {} : { model: selection.model }),
    ...(selection.effort === undefined ? {} : { effort: selection.effort }),
    ...(selection.contextWindow === undefined ? {} : { contextWindow: selection.contextWindow }),
    ...(selection.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: selection.maxOutputTokens }),
  };
}

/** The same model and parameters a Turn without any Session model runs on today. */
function runtimeDefaultTarget(scope: SessionModelPinScope): SessionModelPinTarget | undefined {
  const { config } = scope;
  const model = parseModelReference(config.defaultModel);
  if (!model) return undefined;
  if (!isCallable(config, model)) {
    logPinSkipped(scope, model, 'runtime_default_unavailable');
    return undefined;
  }
  return { source: 'runtime_default', fields: runtimeDefaultFields(config, model) };
}

/**
 * A message records only provider and model, and no Turn record keeps the context or effort
 * it ran with. When that model is the runtime default, a Session without a model ran on the
 * default's parameters, so they are kept; any other model takes its own defaults.
 */
function lastUsedTarget(
  config: LocalConversationRuntimeConfig,
  model: ModelReference,
): SessionModelPinTarget {
  const runtimeDefault = parseModelReference(config.defaultModel);
  if (runtimeDefault?.providerId === model.providerId && runtimeDefault.modelId === model.modelId) {
    return { source: 'last_used', fields: runtimeDefaultFields(config, model) };
  }
  return { source: 'last_used', fields: modelDefaults(model), modelDefaults: true };
}

function runtimeDefaultFields(
  config: LocalConversationRuntimeConfig,
  model: ModelReference,
): SessionModelFields {
  const sanitized = sanitizeStoredModelParameters(config, model.providerId, model.modelId, {
    variant: config.defaultModelVariant,
    thinking: config.defaultModelThinking,
    contextLimit: config.defaultModelContextWindow,
  });
  return {
    effectiveModel: `${model.providerId}/${model.modelId}`,
    effectiveModelVariant: sanitized.variant ?? null,
    effectiveModelThinking: sanitized.thinking ?? null,
    effectiveModelContextWindow: sanitized.contextLimit ?? null,
    effectiveModelMaxOutputTokens: null,
  };
}

/**
 * The model as this route can call it now. An OAuth provider writes its bare provider key
 * into the message, so that key is also matched under the `custom_provider:` prefix.
 */
function callableModel(
  config: LocalConversationRuntimeConfig,
  model: ModelReference,
): ModelReference | undefined {
  if (isCallable(config, model)) return model;
  const canonical = canonicalCustomProviderSelection(config, {
    ...model,
    source: 'session_override',
  });
  return canonical ? { providerId: canonical.providerId, modelId: canonical.modelId } : undefined;
}

function isCallable(config: LocalConversationRuntimeConfig, model: ModelReference): boolean {
  return resolveModelAvailability({
    config,
    providerId: model.providerId,
    modelId: model.modelId,
    preset: getRuntimePresetKey(),
    source: 'session_override',
  }).available;
}

function modelDefaults(model: ModelReference): SessionModelFields {
  return {
    effectiveModel: `${model.providerId}/${model.modelId}`,
    effectiveModelVariant: null,
    effectiveModelThinking: null,
    effectiveModelContextWindow: null,
    effectiveModelMaxOutputTokens: null,
  };
}

function fieldsFromSelection(selection: TurnModelSelection): SessionModelFields {
  return {
    effectiveModel: `${selection.providerId}/${selection.modelId}`,
    effectiveModelVariant: selection.variant ?? reasoningVariant(selection.reasoning),
    effectiveModelThinking: selection.thinking ?? null,
    effectiveModelContextWindow: selection.contextLimit ?? null,
    effectiveModelMaxOutputTokens: selection.maxOutputTokens ?? null,
  };
}

/** The Session stores a thinking switch as its variant, as a user's selection does. */
function reasoningVariant(reasoning: boolean | undefined): string | null {
  if (reasoning === undefined) return null;
  return reasoning ? 'thinking' : '';
}

const SCALAR_MODEL_FIELDS = [
  'effectiveModel',
  'effectiveModelVariant',
  'effectiveModelContextWindow',
  'effectiveModelMaxOutputTokens',
] as const;

/** Compares by meaning: absent and null agree, and key order inside thinking does not matter. */
function hasSessionModel(session: SessionContext, fields: SessionModelFields): boolean {
  return (
    SCALAR_MODEL_FIELDS.every((key) => (session[key] ?? null) === fields[key]) &&
    sameThinking(session.effectiveModelThinking, fields.effectiveModelThinking)
  );
}

type SessionModelThinking = NonNullable<SessionContext['effectiveModelThinking']>;

function sameThinking(
  left: SessionModelThinking | null | undefined,
  right: SessionModelThinking | null | undefined,
): boolean {
  return (
    (left?.effort ?? null) === (right?.effort ?? null) &&
    (left?.off_behavior ?? null) === (right?.off_behavior ?? null) &&
    sameBudgets(left?.budgets, right?.budgets)
  );
}

function sameBudgets(
  left: SessionModelThinking['budgets'],
  right: SessionModelThinking['budgets'],
): boolean {
  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
  return [...keys].every((key) => {
    const budget = key as keyof NonNullable<SessionModelThinking['budgets']>;
    return String(left?.[budget] ?? '') === String(right?.[budget] ?? '');
  });
}

async function writePin(
  scope: SessionModelPinScope,
  target: SessionModelPinTarget,
): Promise<boolean> {
  const { session, logger } = scope;
  const pin = scope.repair?.pinSessionModel;
  if (!pin) return false;
  // Not `source`: the structured logger prints that key as the line's location tag.
  const log = {
    session_id: session.sessionId,
    session_kind: session.sessionKind,
    pin_source: target.source,
    model: target.fields.effectiveModel,
  };
  try {
    await pin({
      sessionId: session.sessionId,
      // The model read at Turn start: a user's concurrent choice makes this write fail.
      expectedModel: {
        effectiveModel: session.effectiveModel,
        effectiveModelVariant: session.effectiveModelVariant,
        effectiveModelThinking: session.effectiveModelThinking,
        effectiveModelContextWindow: session.effectiveModelContextWindow,
        effectiveModelMaxOutputTokens: session.effectiveModelMaxOutputTokens,
      },
      ...target.fields,
    });
  } catch (error) {
    logger?.warn?.(
      { ...log, error: error instanceof Error ? error.message : String(error) },
      'session_model_pin_failed',
    );
    return false;
  }
  logger?.info?.(
    { ...log, ...(target.modelDefaults ? { parameters: 'model_default' } : {}) },
    'session_model_pinned',
  );
  return true;
}

function logPinSkipped(
  scope: SessionModelPinScope,
  model: ModelReference | string,
  reason: 'unavailable' | 'agent_model_unavailable' | 'runtime_default_unavailable',
): void {
  scope.logger?.warn?.(
    {
      session_id: scope.session.sessionId,
      model: typeof model === 'string' ? model : `${model.providerId}/${model.modelId}`,
      reason,
    },
    'session_model_pin_skipped',
  );
}
