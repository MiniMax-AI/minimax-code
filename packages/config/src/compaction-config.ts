/** When a context compaction may use a model other than the Turn's own. */
export type CompactionModelMode = 'off' | 'cache_expired' | 'always';

/** Shape of the checkpoint request: the main request's prefix, or a standalone one. */
export type CompactionRequestShape = 'shared_prefix' | 'isolated';

export interface CompactionConfig {
  /** Compaction model key, in `defaultModel` form. Absent: compaction follows the Turn's model. */
  readonly model?: string;
  /**
   * The compaction model's variant, in `defaultModelVariant` form (`''` is meaningful). Read
   * only with `model`; absent: the model's own configured level.
   */
  readonly modelVariant?: string;
  /**
   * The compaction model's thinking effort, in `defaultModelThinking` form. Read only with
   * `model`; absent: the model's own configured level.
   */
  readonly modelThinking?: { readonly effort: string };
  readonly modelMode: CompactionModelMode;
  /** Cache lifetime assumed for routes whose real one is unknown, in seconds. */
  readonly defaultCacheTtlSeconds: number;
  readonly requestShape: CompactionRequestShape;
}

export const COMPACTION_CONFIG_DEFAULTS = {
  defaultCacheTtlSeconds: 3600,
  requestShape: 'shared_prefix',
} as const satisfies Omit<
  CompactionConfig,
  'model' | 'modelVariant' | 'modelThinking' | 'modelMode'
>;

const MODEL_MODES = new Set<string>(['off', 'cache_expired', 'always']);
const REQUEST_SHAPES = new Set<string>(['shared_prefix', 'isolated']);

/**
 * config.yaml `compaction`; every invalid value falls back field by field. `modelMode` has no
 * fixed default: the caller passes the one the `beta.compactionModel` rollout resolved, so an
 * explicit `modelMode` still wins over the build default.
 */
export function parseCompactionConfig(
  raw: unknown,
  options: { readonly defaultModelMode: CompactionModelMode },
): CompactionConfig {
  const value = isRecord(raw) ? raw : {};
  const model = nonEmptyString(value.model);
  return {
    ...(model === undefined ? {} : { model, ...compactionModelLevel(value) }),
    modelMode: MODEL_MODES.has(value.modelMode as string)
      ? (value.modelMode as CompactionModelMode)
      : options.defaultModelMode,
    defaultCacheTtlSeconds:
      positiveSafeInteger(value.defaultCacheTtlSeconds) ??
      COMPACTION_CONFIG_DEFAULTS.defaultCacheTtlSeconds,
    requestShape: REQUEST_SHAPES.has(value.requestShape as string)
      ? (value.requestShape as CompactionRequestShape)
      : COMPACTION_CONFIG_DEFAULTS.requestShape,
  };
}

/** `modelVariant` / `modelThinking`, parsed the way `defaultModelVariant` / `defaultModelThinking` are. */
function compactionModelLevel(
  value: Readonly<Record<string, unknown>>,
): Pick<CompactionConfig, 'modelVariant' | 'modelThinking'> {
  const effort = isRecord(value.modelThinking)
    ? nonEmptyString(value.modelThinking.effort)
    : undefined;
  return {
    ...(typeof value.modelVariant === 'string' ? { modelVariant: value.modelVariant } : {}),
    ...(effort === undefined ? {} : { modelThinking: { effort } }),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
