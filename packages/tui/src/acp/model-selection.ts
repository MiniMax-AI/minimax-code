import { normalizeContextWindowOptions } from '../application/context-window.js';
import { normalizeTuiEffortOptions, resolveTuiDefaultEffort } from '../application/model-effort.js';
import type { TuiModel, TuiSession } from '../runtime/port.js';

export interface AcpModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
}

export interface AcpModelThinkingCapability {
  readonly mode?: NonNullable<TuiModel['thinkingConfig']>['mode'];
  readonly defaultEffort?: string;
  readonly effortOptions?: readonly string[];
}

export interface AcpModelCatalogMeta {
  readonly providerId: string;
  readonly modelId: string;
  readonly providerName?: string;
  readonly variant?: string;
  readonly contextLimit?: number;
  readonly contextWindowOptions?: readonly number[];
  readonly contextWindowOptionHints?: Readonly<Record<string, 'higher_usage'>>;
  readonly thinking?: AcpModelThinkingCapability;
}

export interface AcpModelCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly model: TuiModel;
  readonly selection: AcpModelSelection;
  readonly efforts: readonly string[];
  readonly defaultEffort?: string;
  readonly contextWindows: readonly number[];
  readonly meta: { readonly 'minimax-code/model': AcpModelCatalogMeta };
}

export type AcpResolvedCatalogSelection =
  | { readonly kind: 'empty' }
  | { readonly kind: 'unadvertised' }
  | { readonly kind: 'selected'; readonly entry: AcpModelCatalogEntry };

export function normalizeAcpVariantToken(variant: string | undefined): string | undefined {
  if (variant === 'none-thinking') return '';
  return variant;
}

export function selectableModelVariants(model: TuiModel): readonly (string | undefined)[] {
  const raw = model.supportedVariants?.length
    ? model.supportedVariants
    : model.variant !== undefined
      ? [model.variant]
      : [];
  const normalized = Array.from(new Set(raw.map((variant) => normalizeAcpVariantToken(variant))));
  const mode = model.thinkingConfig?.mode;
  if (mode === 'forced_on') {
    const allowed = normalized.filter((variant) => variant !== '');
    return allowed.length > 0 ? allowed : ['thinking'];
  }
  if (mode === 'forced_off') {
    const allowed = normalized.filter((variant) => variant !== 'thinking');
    return allowed.length > 0 ? allowed : [''];
  }
  if (mode === 'hidden') {
    const nonBinary = normalized.filter((variant) => variant !== '' && variant !== 'thinking');
    if (nonBinary.length > 0) return nonBinary;
    return [normalizeAcpVariantToken(model.variant)];
  }
  return normalized.length > 0 ? normalized : [undefined];
}

export function modelSupportsVariant(model: TuiModel, variant: string | undefined): boolean {
  const normalized = normalizeAcpVariantToken(variant);
  const selectable = selectableModelVariants(model);
  if (normalized === undefined) {
    return selectable.length === 1 || selectable.includes(undefined);
  }
  return selectable.includes(normalized);
}

export function formatAcpModelId(selection: AcpModelSelection, multiVariant: boolean): string {
  const base = `${selection.providerId}/${selection.modelId}`;
  if (!multiVariant || selection.variant === undefined) return base;
  const suffix = selection.variant === '' ? 'none-thinking' : selection.variant;
  return `${base}#${suffix}`;
}

export function parseLegacyModelConfigValue(value: string): AcpModelSelection | undefined {
  if (!value.startsWith('m:')) return undefined;
  const [prefix, provider, model, variantKind, variant, ...extra] = value.split(':');
  if (
    prefix !== 'm' ||
    !provider ||
    !model ||
    (variantKind !== 'u' && variantKind !== 'v') ||
    (variantKind === 'u' && variant !== undefined) ||
    (variantKind === 'v' && variant === undefined) ||
    extra.length > 0
  ) {
    throw new Error(`Invalid model config value: ${value}`);
  }
  return {
    providerId: decodeURIComponent(provider),
    modelId: decodeURIComponent(model),
    ...(variantKind === 'v' ? { variant: decodeURIComponent(variant ?? '') } : {}),
  };
}

export function buildAcpModelCatalogEntries(
  models: readonly TuiModel[],
): readonly AcpModelCatalogEntry[] {
  const seen = new Set<string>();
  const entries: AcpModelCatalogEntry[] = [];
  for (const model of models) {
    const variants = selectableModelVariants(model);
    const multiVariant = variants.length > 1;
    for (const variant of variants) {
      const selection: AcpModelSelection = {
        providerId: model.providerId,
        modelId: model.modelId,
        ...(variant !== undefined ? { variant } : {}),
      };
      const id = formatAcpModelId(selection, multiVariant);
      if (seen.has(id)) continue;
      seen.add(id);
      const thinkingDisabled =
        model.thinkingConfig?.mode === 'forced_off' ||
        (model.thinkingConfig?.mode === 'switchable' && variant === '') ||
        (multiVariant && variant === '');
      const efforts = thinkingDisabled ? [] : normalizeTuiEffortOptions(model.effortOptions);
      const defaultEffort = efforts.length > 0 ? resolveTuiDefaultEffort(model) : undefined;
      const thinkingMeta: AcpModelThinkingCapability | undefined =
        model.thinkingConfig?.mode || efforts.length > 0
          ? {
              ...(model.thinkingConfig?.mode ? { mode: model.thinkingConfig.mode } : {}),
              ...(defaultEffort ? { defaultEffort } : {}),
              ...(efforts.length > 0 ? { effortOptions: efforts } : {}),
            }
          : undefined;
      const contextWindows = normalizeContextWindowOptions(model.contextWindowOptions);
      const baseName = model.displayName ?? model.modelId;
      const name = multiVariant && variant ? `${baseName} · ${variant}` : baseName;
      const description = formatAcpModelDescription(model, efforts);
      entries.push({
        id,
        name,
        ...(description ? { description } : {}),
        model,
        selection,
        efforts,
        ...(defaultEffort ? { defaultEffort } : {}),
        contextWindows,
        meta: {
          'minimax-code/model': {
            providerId: model.providerId,
            modelId: model.modelId,
            ...(model.providerName ? { providerName: model.providerName } : {}),
            ...(variant !== undefined ? { variant } : {}),
            ...(model.contextLimit !== undefined ? { contextLimit: model.contextLimit } : {}),
            ...(contextWindows.length > 0 ? { contextWindowOptions: contextWindows } : {}),
            ...(model.contextWindowOptionHints
              ? { contextWindowOptionHints: model.contextWindowOptionHints }
              : {}),
            ...(thinkingMeta ? { thinking: thinkingMeta } : {}),
          },
        },
      });
    }
  }
  return entries;
}

/**
 * Resolves only a known Session or Runtime-selected model (or a single-entry catalog), without
 * guessing `entries[0]` when multiple unselected models exist. Used for `thinkingEffort` so
 * changing effort never silently pins an unselected catalog entry over Runtime's default model.
 */
export function resolveExplicitlySelectedCatalogEntry(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[] = buildAcpModelCatalogEntries(models),
): AcpResolvedCatalogSelection {
  if (entries.length === 0) return { kind: 'empty' };
  if (session.model?.providerId && session.model.modelId) {
    const matched = findEntryForModel(
      entries,
      session.model.providerId,
      session.model.modelId,
      session.model.variant,
      session.model.variant !== undefined,
    );
    return matched ? { kind: 'selected', entry: matched } : { kind: 'unadvertised' };
  }
  const rosterSelected = models.find((candidate) => candidate.selected);
  if (rosterSelected) {
    const matched = findEntryForModel(
      entries,
      rosterSelected.providerId,
      rosterSelected.modelId,
      rosterSelected.variant,
      false,
    );
    if (matched) return { kind: 'selected', entry: matched };
  }
  if (entries.length === 1 && entries[0]) {
    return { kind: 'selected', entry: entries[0] };
  }
  return { kind: 'empty' };
}

export function resolveSelectedCatalogEntry(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[] = buildAcpModelCatalogEntries(models),
): AcpResolvedCatalogSelection {
  const explicit = resolveExplicitlySelectedCatalogEntry(session, models, entries);
  if (explicit.kind !== 'empty' || entries.length === 0) return explicit;
  const fallback = entries[0];
  return fallback ? { kind: 'selected', entry: fallback } : { kind: 'empty' };
}

export function resolveEffectiveModelSelection(
  session: TuiSession,
  models: readonly TuiModel[],
): AcpModelSelection | undefined {
  if (session.model?.providerId && session.model.modelId) {
    return {
      providerId: session.model.providerId,
      modelId: session.model.modelId,
      ...(session.model.variant !== undefined ? { variant: session.model.variant } : {}),
    };
  }
  const resolved = resolveExplicitlySelectedCatalogEntry(session, models);
  return resolved.kind === 'selected' ? resolved.entry.selection : undefined;
}

export function resolveRequestedModelSelection(
  models: readonly TuiModel[],
  rawValue: string,
): AcpModelCatalogEntry | undefined {
  const value = rawValue.trim();
  if (!value) throw new Error('Model selection cannot be empty.');
  const entries = buildAcpModelCatalogEntries(models);

  const legacy = parseLegacyModelConfigValue(value);
  if (legacy) {
    return findEntryForModel(
      entries,
      legacy.providerId,
      legacy.modelId,
      legacy.variant,
      legacy.variant !== undefined,
    );
  }

  const direct = entries.find((entry) => entry.id === value);
  if (direct) return direct;

  const slash = value.indexOf('/');
  if (slash > 0 && slash < value.length - 1) {
    const providerId = value.slice(0, slash);
    const modelAndVariant = value.slice(slash + 1);
    const { modelId, variant, hasVariant } = splitModelAndVariant(modelAndVariant);
    if (!providerId || !modelId) throw new Error(`Invalid model config value: ${rawValue}`);
    return findEntryForModel(entries, providerId, modelId, variant, hasVariant);
  }
  if (slash === 0 || slash === value.length - 1) {
    throw new Error(`Invalid model config value: ${rawValue}`);
  }

  // Allow unambiguous bare modelId[#variant] (for example `MiniMax-M4` in `session/set_model`).
  const { modelId, variant, hasVariant } = splitModelAndVariant(value);
  if (!modelId) throw new Error(`Invalid model config value: ${rawValue}`);
  const matchingProviders = Array.from(
    new Set(
      entries
        .filter((entry) => entry.selection.modelId === modelId)
        .map((entry) => entry.selection.providerId),
    ),
  );
  const [soleProvider] = matchingProviders;
  if (matchingProviders.length !== 1 || !soleProvider) return undefined;
  return findEntryForModel(entries, soleProvider, modelId, variant, hasVariant);
}

function splitModelAndVariant(value: string): {
  readonly modelId: string;
  readonly variant?: string;
  readonly hasVariant: boolean;
} {
  const hash = value.lastIndexOf('#');
  if (hash === -1) return { modelId: value, hasVariant: false };
  const modelId = value.slice(0, hash);
  const rawVariant = value.slice(hash + 1);
  if (!modelId || !rawVariant) throw new Error(`Invalid model config value: ${value}`);
  return {
    modelId,
    variant: normalizeAcpVariantToken(rawVariant),
    hasVariant: true,
  };
}

function findEntryForModel(
  entries: readonly AcpModelCatalogEntry[],
  providerId: string,
  modelId: string,
  requestedVariant: string | undefined,
  strictVariant: boolean,
): AcpModelCatalogEntry | undefined {
  const candidates = entries.filter(
    (entry) => entry.selection.providerId === providerId && entry.selection.modelId === modelId,
  );
  if (candidates.length === 0) return undefined;
  const normalizedVariant = normalizeAcpVariantToken(requestedVariant);
  if (strictVariant) {
    return candidates.find((entry) => entry.selection.variant === normalizedVariant);
  }
  if (normalizedVariant !== undefined) {
    const exact = candidates.find((entry) => entry.selection.variant === normalizedVariant);
    if (exact) return exact;
  }
  const preferredModelVariant = normalizeAcpVariantToken(candidates[0]?.model.variant);
  if (preferredModelVariant !== undefined) {
    const preferred = candidates.find((entry) => entry.selection.variant === preferredModelVariant);
    if (preferred) return preferred;
  }
  return candidates[0];
}

function formatAcpModelDescription(
  model: TuiModel,
  efforts: readonly string[],
): string | undefined {
  const parts: string[] = [];
  if (model.providerName?.trim()) parts.push(model.providerName.trim());
  if (efforts.length > 0) parts.push(`efforts: ${efforts.join('/')}`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
