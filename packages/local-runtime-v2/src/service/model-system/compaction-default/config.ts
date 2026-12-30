/** Apollo `common_config` key that controls the one-shot first write of a compaction model. */
export const COMPACTION_DEFAULT_MODEL_CONFIG_KEY = 'agent_compaction_default_model';

/** The `config.yaml` `compaction` model group, exactly as the settings row writes it. */
export interface CompactionDefaultModelChoice {
  readonly model: string;
  readonly variant?: string;
  readonly thinking?: { readonly effort: string };
}

export type CompactionDefaultModelConfigState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'disabled'; readonly version: string }
  | {
      readonly kind: 'enabled';
      readonly version: string;
      readonly choice: CompactionDefaultModelChoice;
      readonly effortLabel: string;
    }
  | { readonly kind: 'invalid'; readonly reason: string };

/** One cached `common_config` read of the key. */
export type CompactionDefaultModelConfigValue =
  | { readonly state: 'unknown' }
  | { readonly state: 'absent' }
  | { readonly state: 'present'; readonly value: unknown };

/**
 * Parses one Apollo value. A key that is not configured, or configured with `enabled: false`,
 * ends the device's single chance; an unusable document never does, so a corrected config still
 * reaches a device that saw a broken one.
 */
export function parseCompactionDefaultModel(
  value: CompactionDefaultModelConfigValue,
): CompactionDefaultModelConfigState {
  if (value.state === 'absent') return { kind: 'absent' };
  if (value.state !== 'present') return { kind: 'invalid', reason: 'config_not_read' };
  return parseDocument(value.value);
}

function parseDocument(raw: unknown): CompactionDefaultModelConfigState {
  const document = decode(raw);
  if (document === undefined) return { kind: 'invalid', reason: 'invalid_json' };
  if (!isRecord(document)) return { kind: 'invalid', reason: 'not_an_object' };
  const enabled = document.enabled;
  if (typeof enabled !== 'boolean') return { kind: 'invalid', reason: 'enabled_not_boolean' };
  const version = typeof document.version === 'string' ? document.version : '';
  if (!enabled) return { kind: 'disabled', version };
  const model = modelKey(document.model);
  if (model === undefined) return { kind: 'invalid', reason: 'invalid_model' };
  const effort = effortChoice(model, document.effort);
  if (effort === undefined) return { kind: 'invalid', reason: 'invalid_effort' };
  return { kind: 'enabled', version, choice: effort.choice, effortLabel: effort.label };
}

/** Apollo hands the value back as an object or as a JSON string; both parse the same. */
function decode(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** `provider_id/model_id`: both sides of the first slash non-empty, and no whitespace. */
function modelKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const model = value.trim();
  if (!model || /\s/.test(model)) return undefined;
  const slash = model.indexOf('/');
  if (slash <= 0 || slash >= model.length - 1) return undefined;
  return model;
}

function effortChoice(
  model: string,
  raw: unknown,
): { readonly choice: CompactionDefaultModelChoice; readonly label: string } | undefined {
  if (raw === undefined) return { choice: { model }, label: 'default' };
  if (typeof raw !== 'string') return undefined;
  const effort = raw.trim();
  if (!effort) return undefined;
  const normalized = effort.toLowerCase();
  if (normalized === 'default') return { choice: { model }, label: 'default' };
  if (normalized === 'off') return { choice: { model, variant: '' }, label: 'off' };
  return {
    choice: { model, variant: 'thinking', thinking: { effort } },
    label: effort,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
