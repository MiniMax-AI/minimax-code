import {
  getRuntimePresetKey,
  resolveModelAvailability,
  resolveModelReplacement,
  type BunnyRemotePolicy,
} from '@mavis/config';
import type { ConversationModelSelection } from '@mavis/conversation-contract';
import {
  formatModelKey,
  modelConfigForRef,
  normalizeModelThinkingEffortOptions,
  parseSourceQualifiedModelKey,
  resolveDefaultThinkingEffort,
  resolveLegacyMinimaxModel,
  resolveRequestedSessionModel,
  type LocalRuntimeConfig,
} from '../../service/model-system/index.js';
import type { SessionRecord, SessionSystemOwner } from '../../service/session-system/index.js';
import type { BunnyTaskModel } from '../../service/bunny/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';

/**
 * The two Apollo `agent_config.bunny` model defaults, as the owning product parsed them. Each names
 * a model and may pin the thinking effort and the context window it should run at; whatever it
 * leaves out stays Bunny's own rule (main conversation lowest effort, task highest) and the model's
 * own window, so a rollout only has to spell out what it wants to change.
 */
export type BunnyRemoteModelDefaults = Pick<
  BunnyRemotePolicy,
  | 'defaultModel'
  | 'defaultTaskModel'
  | 'modelPresets'
  | 'defaultModelPresetId'
  | 'defaultModelPresetPending'
  | 'opening'
>;

/** Which of the two remote defaults a resolution reads. */
type BunnyRemoteModelTarget = 'main' | 'task';

/**
 * Requirement 5.1: Bunny's own conversation defaults to a lower reasoning effort and the tasks it
 * dispatches to a higher one. A model lists its effort options from lowest to highest; Bunny's
 * conversation takes the first level and a task the last. `default` hands the choice back to the
 * provider and is not a level. A model without effort levels gets none.
 */
type BunnyEffortEnd = 'lowest' | 'highest';

type ModelChoice = ConversationModelSelection & {
  readonly providerId: string;
  readonly modelId: string;
};

/** What applying one Apollo default needs: the catalog, which default is being read, and where to report. */
interface RemoteApplyContext {
  readonly config: LocalRuntimeConfig;
  readonly target: BunnyRemoteModelTarget;
  readonly logger: PluginServiceLogger;
}

/** A usable Apollo default: the model it named, plus the overrides that survived validation. */
interface RemoteModelChoice {
  readonly base: ModelChoice;
  readonly effort?: string;
  readonly contextWindow?: number;
}

function namesModel(selection: ConversationModelSelection): selection is ModelChoice {
  return Boolean(selection.providerId?.trim() && selection.modelId?.trim());
}

/** The same "thinking off" reading the model application applies to a selection. */
function turnsThinkingOff(selection: ConversationModelSelection): boolean {
  return (
    selection.reasoning === false ||
    selection.variant === '' ||
    selection.variant === 'none-thinking'
  );
}

/** The effort levels a model really offers, lowest to highest; `default` is not a level. */
function effortLevels(config: LocalRuntimeConfig, selection: ModelChoice): string[] | undefined {
  const model = modelConfigForRef(config, selection.providerId, selection.modelId);
  if (model?.parameterErrors?.effortOptions) return undefined;
  return normalizeModelThinkingEffortOptions(model?.thinking?.effortOptions)?.filter(
    (option) => option !== 'default',
  );
}

/** The single fixed window a model without `contextWindowOptions` offers, if it has one. */
function fixedContextWindow(model: NonNullable<ReturnType<typeof modelConfigForRef>>): number[] {
  return model.limit?.context === undefined ? [] : [model.limit.context];
}

/**
 * The context windows a model declares, or `undefined` when it declares none that can be pinned.
 * Mirrors what the managed model application accepts (`validateManagedContext`): it takes
 * `contextWindowOptions` when the model has the field at all and otherwise the single fixed
 * `limit.context`, and rejects any pinned window outside that set — and rejects every pinned
 * window at all when the model's context options are themselves broken. A model that declares
 * nothing therefore cannot take a pinned window, rather than taking any.
 */
function declaredContextWindows(model: ReturnType<typeof modelConfigForRef>): number[] | undefined {
  if (!model || model.parameterErrors?.contextOptions) return undefined;
  const declared = model.contextWindowOptions ?? fixedContextWindow(model);
  const usable = declared.filter((value) => Number.isSafeInteger(value) && Number(value) > 0);
  return usable.length > 0 ? usable : undefined;
}

/**
 * The selection with Bunny's default effort when it carries none. A chosen effort, a selection
 * that turns thinking off, or a model without (valid) effort options is returned unchanged.
 */
function withDefaultEffort(
  config: LocalRuntimeConfig,
  selection: ModelChoice,
  end: BunnyEffortEnd,
): ModelChoice {
  if (selection.thinking?.effort?.trim() || turnsThinkingOff(selection)) return selection;
  const levels = effortLevels(config, selection);
  if (!levels?.length) return selection;
  const effort = end === 'lowest' ? levels.at(0) : levels.at(-1);
  return effort ? { ...selection, thinking: { ...selection.thinking, effort } } : selection;
}

/**
 * The selection at the effort Apollo pinned, when the model really offers that level. An effort the
 * model does not offer — including `default`, which is not a level, and any effort at all on a
 * model whose effort options are themselves broken — is reported and leaves Bunny's own rule in
 * place; a selection that already carries an effort, or turns thinking off, is never touched.
 */
function withRemoteEffort(
  context: RemoteApplyContext,
  selection: ModelChoice,
  effort: string | undefined,
  end: BunnyEffortEnd,
): ModelChoice {
  const { config, target, logger } = context;
  if (effort === undefined) return withDefaultEffort(config, selection, end);
  if (selection.thinking?.effort?.trim() || turnsThinkingOff(selection)) return selection;
  const levels = effortLevels(config, selection);
  if (!levels?.includes(effort)) {
    logger.warn(
      {
        event: 'bunny_remote_default_effort_unsupported',
        target,
        providerId: selection.providerId,
        modelId: selection.modelId,
        effort,
        ...(levels ? { effortOptions: levels } : {}),
      },
      "Apollo's Bunny default effort is not a level this model offers; Bunny's own rule applies",
    );
    return withDefaultEffort(config, selection, end);
  }
  logger.info(
    {
      event: 'bunny_remote_default_effort_applied',
      target,
      providerId: selection.providerId,
      modelId: selection.modelId,
      effort,
    },
    "Bunny's default thinking effort comes from Apollo",
  );
  return { ...selection, thinking: { ...selection.thinking, effort } };
}

/**
 * The selection pinned to the context window Apollo named. Only a window the model itself declares
 * is pinned; anything else is reported and ignored, leaving the model's own window. A window the
 * model does not declare is rejected further down — the managed model application validates
 * `context_limit` against the declared set and throws for anything outside it, including on a
 * model that declares none — and that rejection would take the whole default, model and effort
 * included, down with it.
 */
function withRemoteContextWindow(
  context: RemoteApplyContext,
  selection: ModelChoice,
  contextWindow: number | undefined,
): ModelChoice {
  if (contextWindow === undefined || selection.contextLimit !== undefined) return selection;
  const { config, target, logger } = context;
  const model = modelConfigForRef(config, selection.providerId, selection.modelId);
  const declared = declaredContextWindows(model);
  if (!declared?.includes(contextWindow)) {
    logger.warn(
      {
        event: 'bunny_remote_default_context_window_unsupported',
        target,
        providerId: selection.providerId,
        modelId: selection.modelId,
        contextWindow,
        ...(declared ? { contextWindowOptions: declared } : { contextWindowOptions: null }),
      },
      "Apollo's Bunny default context window is not one this model offers; the model's own window applies",
    );
    return selection;
  }
  logger.info(
    {
      event: 'bunny_remote_default_context_window_applied',
      target,
      providerId: selection.providerId,
      modelId: selection.modelId,
      contextWindow,
    },
    "Bunny's default context window comes from Apollo",
  );
  return { ...selection, contextLimit: contextWindow };
}

/**
 * The model a session without a model of its own runs on, picked the way Turn preparation picks
 * it: a retired alias or model becomes its replacement, which keeps none of the old parameters.
 */
function runtimeDefaultModel(config: LocalRuntimeConfig): ModelChoice | undefined {
  const configured = parseSourceQualifiedModelKey(config.defaultModel);
  if (!configured) return undefined;
  const identity = { providerId: configured.providerId, modelId: configured.modelId };
  const legacy = resolveLegacyMinimaxModel(config, identity);
  const current = legacy ?? identity;
  const outcome = resolveModelReplacement({ config, ...current, preset: getRuntimePresetKey() });
  if (outcome.kind === 'replaced') return { ...outcome.model };
  if (legacy) return { ...legacy };
  return {
    ...identity,
    ...(config.defaultModelVariant !== undefined ? { variant: config.defaultModelVariant } : {}),
    ...(config.defaultModelContextWindow !== undefined
      ? { contextLimit: config.defaultModelContextWindow }
      : {}),
  };
}

function catalogModel(config: LocalRuntimeConfig, providerId: string, modelId: string) {
  const availability = resolveModelAvailability({
    config,
    providerId,
    modelId,
    preset: getRuntimePresetKey(),
    source: 'explicit_request',
  });
  const entry = modelConfigForRef(config, providerId, modelId);
  if (!availability.available) return { entry, reason: availability.code };
  return { entry, reason: entry ? undefined : 'missing_model' };
}

/**
 * The Apollo-named default for this target, or `undefined` when Apollo sent nothing usable: absent,
 * not a `provider/model` reference, or naming a model this Runtime cannot run right now. Every
 * rejection is reported so a rollout that silently reaches nobody stays visible; the caller then
 * falls back to the built-in default, which is exactly how a build without this feature behaves.
 *
 * "Cannot run" is the answer the dispatch gate's own availability check gives, not merely "has no
 * catalog entry": a model the user disabled, and every model of a provider that is disabled or
 * withdrawn, still has an entry here and is refused on the same grounds task creation refuses it.
 * Choosing such a default would turn a rollout into a failing dispatch instead of a fallback, so
 * it is dropped like any other unusable one — with its effort and context window, which belong to
 * the model Apollo named.
 *
 * The gate is not reproduced in full, and deliberately so. It skips availability entirely for
 * `custom_provider` routes, and it applies a second resolver stage — BYOK entry, API key, base URL
 * — that only a live credential check can answer. A model Apollo names that has a catalog entry but
 * no working credential on this machine is therefore still pinned here, exactly as it was before
 * this check existed.
 *
 * A model that cannot be used takes its effort and context window down with it: both belong to the
 * model Apollo named, and the built-in default is a different one.
 */
function remoteBaseModel(
  config: LocalRuntimeConfig,
  remote: BunnyRemoteModelDefaults | undefined,
  target: BunnyRemoteModelTarget,
  logger: PluginServiceLogger,
): RemoteModelChoice | undefined {
  const raw = target === 'main' ? remote?.defaultModel : remote?.defaultTaskModel;
  if (raw === undefined) return undefined;
  const parsed = parseSourceQualifiedModelKey(raw.model.trim());
  if (!parsed) {
    logger.warn(
      { event: 'bunny_remote_default_model_invalid', target, value: raw.model },
      "Apollo's Bunny default model is not a provider/model reference; the built-in default applies",
    );
    return undefined;
  }
  const { providerId, modelId } = parsed;
  const { reason } = catalogModel(config, providerId, modelId);
  // The catalog entry is still required: the effort levels and context windows read below come
  // from it, and a model without one cannot be described even where the route would accept it.
  if (reason) {
    logger.warn(
      {
        event: 'bunny_remote_default_model_unavailable',
        target,
        providerId,
        modelId,
        reason,
      },
      "Apollo's Bunny default model is not available on this Runtime; the built-in default applies",
    );
    return undefined;
  }
  logger.info(
    { event: 'bunny_remote_default_model_applied', target, providerId, modelId },
    "Bunny's default model comes from Apollo",
  );
  return {
    base: { providerId, modelId },
    ...(raw.effort === undefined ? {} : { effort: raw.effort }),
    ...(raw.contextWindow === undefined ? {} : { contextWindow: raw.contextWindow }),
  };
}

/**
 * The model a task Bunny dispatches runs on: the given one (named by Bunny or saved in its
 * settings), else Apollo's default when it is usable, else the Runtime default — at the effort
 * Apollo pinned when it named a level the model offers, at the highest level otherwise, and at the
 * context window Apollo pinned when the model offers it. `undefined` keeps following the Runtime
 * default, as when there is no effort to add; a model Apollo named is always returned concretely.
 */
export function withBunnyTaskEffort(
  config: LocalRuntimeConfig,
  selection: ConversationModelSelection | undefined,
  remote: BunnyRemoteModelDefaults | undefined,
  logger: PluginServiceLogger,
): ConversationModelSelection | undefined {
  // A model Bunny named, or one the user saved, is never replaced by a remote default.
  if (selection)
    return namesModel(selection) ? withDefaultEffort(config, selection, 'highest') : selection;
  const remoteChoice = remoteBaseModel(config, remote, 'task', logger);
  const fallback = remoteChoice?.base ?? runtimeDefaultModel(config);
  if (!fallback) return undefined;
  if (!remoteChoice) {
    // Only the Runtime default may collapse into "follow the default".
    const chosen = withDefaultEffort(config, fallback, 'highest');
    return chosen === fallback ? undefined : chosen;
  }
  // Apollo's pick has to survive even when the model offers no effort levels and no window.
  const context: RemoteApplyContext = { config, target: 'task', logger };
  return withRemoteContextWindow(
    context,
    withRemoteEffort(context, fallback, remoteChoice.effort, 'highest'),
    remoteChoice.contextWindow,
  );
}

function unavailableReason(
  config: LocalRuntimeConfig,
  model: {
    providerId: string;
    modelId: string;
    effort?: string;
    contextLimit?: number;
  },
) {
  const { entry, reason } = catalogModel(config, model.providerId, model.modelId);
  if (reason || !entry) return reason ?? 'missing_model';
  if (model.effort && !effortLevels(config, model)?.includes(model.effort))
    return 'unsupported_effort';
  if (model.contextLimit && !declaredContextWindows(entry)?.includes(model.contextLimit))
    return 'unsupported_context_window';
  return undefined;
}

export function bunnyPresetViews(
  config: LocalRuntimeConfig | undefined,
  remote: BunnyRemoteModelDefaults | undefined,
  logger?: PluginServiceLogger,
) {
  return (remote?.modelPresets ?? []).map((preset) => {
    function resolve(raw: typeof preset.task, target: 'coordinator' | 'task') {
      const parsed = parseSourceQualifiedModelKey(raw.model);
      const model = {
        providerId: parsed?.providerId ?? '',
        modelId: parsed?.modelId ?? raw.model,
        effort: raw.effort,
        contextLimit: raw.contextWindow,
      };
      const reason = config && parsed ? unavailableReason(config, model) : 'missing_model';
      if (reason && preset.id === remote?.defaultModelPresetId)
        logger?.warn(
          {
            event: 'bunny_remote_model_preset_unavailable',
            presetId: preset.id,
            target,
            model: raw.model,
            reason,
          },
          'Bunny default model preset is unavailable',
        );
      return { model, available: !reason };
    }
    const coordinator = resolve(preset.coordinator, 'coordinator');
    const task = resolve(preset.task, 'task');
    return {
      id: preset.id,
      labels: preset.labels,
      coordinator: coordinator.model,
      task: task.model,
      available: coordinator.available && task.available,
    };
  });
}

export function bunnyPresetFields(
  config: LocalRuntimeConfig,
  preset: ReturnType<typeof bunnyPresetViews>[number],
) {
  const { effort, ...model } = preset.coordinator;
  const selected = resolveRequestedSessionModel(
    config,
    withDefaultEffort(config, { ...model, thinking: effort ? { effort } : undefined }, 'lowest'),
  );
  return {
    effectiveModel: formatModelKey(model.providerId, model.modelId),
    effectiveModelVariant: selected.variant ?? null,
    effectiveModelThinking: selected.thinking ?? null,
    effectiveModelContextWindow: selected.contextLimit ?? null,
    effectiveModelMaxOutputTokens: null,
    bunnyModelPlan: { id: preset.id, task: preset.task },
  };
}

/**
 * Read-only projection of the model Bunny's main conversation actually runs on right now:
 * an explicit model chosen on the root session wins, otherwise the usable remote main default,
 * otherwise the Runtime default — carrying only an effort applicable to that model.
 */
export function resolveBunnyMainAssistantModel(
  root: SessionRecord,
  config: LocalRuntimeConfig | undefined,
  remote?: BunnyRemoteModelDefaults,
): BunnyTaskModel | undefined {
  const explicit = root.effectiveModel
    ? parseSourceQualifiedModelKey(root.effectiveModel)
    : undefined;
  if (explicit) return resolveExplicitMainAssistantModel(root, explicit, config);
  return config ? resolveFallbackMainAssistantModel(config, remote) : undefined;
}

function buildBunnyAssistantModelView(
  choice: { readonly providerId: string; readonly modelId: string },
  effort: string | undefined,
  contextLimit: number | null | undefined,
): BunnyTaskModel {
  return {
    providerId: choice.providerId,
    modelId: choice.modelId,
    ...(effort ? { effort } : {}),
    ...(typeof contextLimit === 'number' && contextLimit > 0 ? { contextLimit } : {}),
  };
}

function resolveExplicitMainEffort(
  root: SessionRecord,
  choice: ModelChoice,
  config: LocalRuntimeConfig | undefined,
): string | undefined {
  const variant = root.effectiveModelVariant;
  if (variant === '' || variant === 'none-thinking') return undefined;
  const storedEffort = root.effectiveModelThinking?.effort?.trim();
  const levels = config ? effortLevels(config, choice) : undefined;
  const entry = config ? modelConfigForRef(config, choice.providerId, choice.modelId) : undefined;
  if (!entry || (storedEffort && levels?.includes(storedEffort))) return storedEffort;
  return resolveDefaultThinkingEffort(levels, entry.thinking?.defaultEffort);
}

function resolveExplicitMainAssistantModel(
  root: SessionRecord,
  choice: ModelChoice,
  config: LocalRuntimeConfig | undefined,
): BunnyTaskModel {
  const effort = resolveExplicitMainEffort(root, choice, config);
  return buildBunnyAssistantModelView(choice, effort, root.effectiveModelContextWindow);
}

function usableRemoteMainModel(
  config: LocalRuntimeConfig,
  remote: BunnyRemoteModelDefaults | undefined,
): ModelChoice | undefined {
  const parsed = remote?.defaultModel
    ? parseSourceQualifiedModelKey(remote.defaultModel.model.trim())
    : undefined;
  if (!parsed) return undefined;
  return catalogModel(config, parsed.providerId, parsed.modelId).reason
    ? undefined
    : { providerId: parsed.providerId, modelId: parsed.modelId };
}

function pickFallbackMainEffort(
  config: LocalRuntimeConfig,
  fallback: ModelChoice,
  preferredEffort: string | undefined,
): string | undefined {
  if (turnsThinkingOff(fallback)) return undefined;
  const levels = effortLevels(config, fallback);
  if (!levels?.length) return undefined;
  return preferredEffort && levels.includes(preferredEffort) ? preferredEffort : levels.at(0);
}

function resolveFallbackMainAssistantModel(
  config: LocalRuntimeConfig,
  remote: BunnyRemoteModelDefaults | undefined,
): BunnyTaskModel | undefined {
  const remoteUsable = usableRemoteMainModel(config, remote);
  const fallback = remoteUsable ?? runtimeDefaultModel(config);
  if (!fallback) return undefined;
  const preferredEffort = remoteUsable
    ? remote?.defaultModel?.effort?.trim()
    : fallback.thinking?.effort?.trim();
  const effort = pickFallbackMainEffort(config, fallback, preferredEffort);
  const windows = declaredContextWindows(
    modelConfigForRef(config, fallback.providerId, fallback.modelId),
  );
  const remoteWindow = remoteUsable ? remote?.defaultModel?.contextWindow : undefined;
  const contextLimit =
    remoteWindow && windows?.includes(remoteWindow) ? remoteWindow : fallback.contextLimit;
  return buildBunnyAssistantModelView(fallback, effort, contextLimit);
}

export function sessionMatchesBunnyPreset(
  root: SessionRecord,
  fields: ReturnType<typeof bunnyPresetFields>,
) {
  return (
    root.effectiveModel === fields.effectiveModel &&
    root.effectiveModelThinking?.effort === fields.effectiveModelThinking?.effort &&
    (root.effectiveModelContextWindow ?? null) === fields.effectiveModelContextWindow &&
    root.bunnyModelPlan?.id === fields.bunnyModelPlan.id &&
    sameTaskModel(fields.bunnyModelPlan.task, root.bunnyModelPlan.task)
  );
}

function sameTaskModel(left: BunnyTaskModel, right: BunnyTaskModel | null | undefined) {
  if (!right) return false;
  const keys = Object.keys({ ...left, ...right }) as (keyof BunnyTaskModel)[];
  return keys.every((key) => left[key] === right[key]);
}

/** Model fields checked before updating a previously read session. */
export function modelSnapshot(session: SessionRecord) {
  return {
    bunnyModelPlan: session.bunnyModelPlan ?? null,
    effectiveModel: session.effectiveModel ?? null,
    effectiveModelVariant: session.effectiveModelVariant ?? null,
    effectiveModelThinking: session.effectiveModelThinking ?? null,
    effectiveModelContextWindow: session.effectiveModelContextWindow ?? null,
    effectiveModelMaxOutputTokens: session.effectiveModelMaxOutputTokens ?? null,
  };
}

/** The selection Bunny's main conversation gets when it has no model of its own, if any. */
function mainConversationDefault(
  config: LocalRuntimeConfig,
  remote: BunnyRemoteModelDefaults | undefined,
  logger: PluginServiceLogger,
) {
  const remoteChoice = remoteBaseModel(config, remote, 'main', logger);
  const fallback = remoteChoice?.base ?? runtimeDefaultModel(config);
  if (!fallback) return undefined;
  const context: RemoteApplyContext = { config, target: 'main', logger };
  const chosen = remoteChoice
    ? withRemoteContextWindow(
        context,
        withRemoteEffort(context, fallback, remoteChoice.effort, 'lowest'),
        remoteChoice.contextWindow,
      )
    : withDefaultEffort(config, fallback, 'lowest');
  // Without a remote default the only reason to write anything is the effort; with one, the model
  // itself has to be pinned even when it offers no effort levels.
  if (chosen === fallback && !remoteChoice) return undefined;
  // The same normalization a session created with a requested model gets.
  const resolved = resolveRequestedSessionModel(config, chosen);
  if (!resolved.providerId || !resolved.modelId) return undefined;
  if (!remoteChoice && !resolved.thinking?.effort) return undefined;
  return { ...resolved, providerId: resolved.providerId, modelId: resolved.modelId };
}

function defaultPreset(
  config: LocalRuntimeConfig,
  remote: BunnyRemoteModelDefaults | undefined,
  logger: PluginServiceLogger,
) {
  if (!remote?.defaultModelPresetId) return undefined;
  return bunnyPresetViews(config, remote, logger).find(
    (p) => p.id === remote.defaultModelPresetId && p.available,
  );
}

function applyRecommendedPreset(
  records: Pick<SessionSystemOwner['sessions']['records'], 'mutateSession'>,
  session: SessionRecord,
  fields: ReturnType<typeof bunnyPresetFields>,
) {
  if (sessionMatchesBunnyPreset(session, fields)) return session;
  return records.mutateSession(
    session.sessionId,
    {
      ...fields,
      bunnyModelPlan: { ...fields.bunnyModelPlan, automatic: true },
    },
    modelSnapshot(session),
  );
}

/** Only new roots and roots explicitly marked as following the recommendation take a new default. */
function followsRecommendation(session: SessionRecord): boolean {
  if (session.bunnyModelPlan) return session.bunnyModelPlan.automatic === true;
  return !session.effectiveModel;
}

function mainModelFields(selection: NonNullable<ReturnType<typeof mainConversationDefault>>) {
  return {
    effectiveModel: formatModelKey(selection.providerId, selection.modelId),
    effectiveModelVariant: selection.variant ?? null,
    effectiveModelThinking: selection.thinking ?? null,
    effectiveModelContextWindow: selection.contextLimit ?? null,
  };
}

export async function withBunnyMainEffort(
  records: Pick<SessionSystemOwner['sessions']['records'], 'mutateSession'>,
  config: LocalRuntimeConfig | undefined,
  session: SessionRecord,
  context: {
    readonly logger: PluginServiceLogger;
    /** The live Apollo default, absent when the owning product injects none. */
    readonly remote?: BunnyRemoteModelDefaults;
  },
): Promise<SessionRecord> {
  if (!config || !followsRecommendation(session)) return session;
  const { logger, remote } = context;
  try {
    const preset = remote?.defaultModelPresetPending
      ? undefined
      : defaultPreset(config, remote, logger);
    if (preset)
      return await applyRecommendedPreset(records, session, bunnyPresetFields(config, preset));
    const selection = session.effectiveModel
      ? undefined
      : mainConversationDefault(config, remote, logger);
    if (!selection) return session;
    return await records.mutateSession(
      session.sessionId,
      {
        ...mainModelFields(selection),
        ...(remote?.defaultModelPresetPending ? { bunnyModelPlan: { automatic: true } } : {}),
      },
      modelSnapshot(session),
    );
  } catch (error) {
    logger.warn(
      {
        event: 'bunny_main_effort_skipped',
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      },
      "Bunny's main conversation keeps its current model; the default effort applies next time",
    );
    return session;
  }
}
