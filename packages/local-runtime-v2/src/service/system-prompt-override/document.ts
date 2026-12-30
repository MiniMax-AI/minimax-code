import { createHash } from 'node:crypto';

import yaml from 'yaml';

import {
  ALL_LAYERS_ON,
  SYSTEM_PROMPT_LAYER_NAMES,
  SYSTEM_PROMPT_OVERRIDE_MODES,
  SYSTEM_PROMPT_REMINDER_SOURCES,
  type SystemPromptHarnessLayers,
  type SystemPromptOverrideDecision,
  type SystemPromptOverrideDocument,
  type SystemPromptOverrideLayers,
  type SystemPromptOverrideMode,
} from './contracts.js';

const FRONTMATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)([\s\S]*)$/u;
const KNOWN_REMINDERS = new Set(SYSTEM_PROMPT_REMINDER_SOURCES.map(({ id }) => id));
const MEMORY_REMINDERS = SYSTEM_PROMPT_REMINDER_SOURCES.filter(
  ({ group }) => group === 'memory',
).map(({ id }) => id);
const MODE_ERROR = '`mode` must be `modules` or `raw`.';

/**
 * A raw prompt composes no layer. Skills off keeps the Skill catalog window from
 * advancing for a catalog the prompt does not carry; memory stays on because
 * recall reaches the Turn through messages, not the system prompt.
 */
const RAW_LAYERS: SystemPromptHarnessLayers = Object.freeze({
  runtimeRules: true,
  instructions: true,
  environment: true,
  memory: true,
  skills: false,
});

export function fileRevision(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** Parses the override file; throws a message a person can act on. */
export function parseOverrideDocument(raw: string): SystemPromptOverrideDocument {
  const match = FRONTMATTER.exec(raw);
  if (!match) throw new Error('The file must start with a `---` frontmatter block.');
  let front: unknown;
  try {
    front = yaml.parse(match[1] ?? '');
  } catch (error) {
    throw new Error(`Frontmatter is not valid YAML: ${(error as Error).message}`);
  }
  const record = asRecord(front ?? {}, 'Frontmatter');
  rejectUnknown(record, ['enabled', 'mode', 'layers', 'reminders'], 'frontmatter');
  const enabled = record.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new Error('`enabled` must be true or false.');
  const mode = record.mode ?? 'modules';
  if (!isMode(mode)) throw new Error(MODE_ERROR);
  return {
    enabled,
    mode,
    // The file ends the body with exactly one newline (see serialize); the body is the rest.
    body: (match[2] ?? '').replace(/\r?\n$/u, ''),
    layers: parseLayers(record.layers),
    remindersOff: parseReminders(record.reminders),
  };
}

/**
 * Validates a document from the editor before it is previewed or written. A raw
 * draft without text previews as applying nothing; saving one is refused while
 * it is enabled. A disabled one applies nothing anyway, so it saves.
 */
export function validateOverrideDocument(
  document: SystemPromptOverrideDocument,
  scope: { readonly saving?: boolean } = {},
): void {
  if (!isMode(document.mode)) throw new Error(MODE_ERROR);
  if (scope.saving && document.enabled && document.mode === 'raw' && !document.body.trim()) {
    throw new Error('Raw mode needs the whole system prompt in the body.');
  }
  for (const id of document.remindersOff) {
    if (!KNOWN_REMINDERS.has(id)) throw new Error(`Unknown reminder source: ${id}`);
  }
}

export function serializeOverrideDocument(document: SystemPromptOverrideDocument): string {
  const front = {
    enabled: document.enabled,
    mode: document.mode,
    layers: { ...document.layers },
    reminders: { off: [...new Set(document.remindersOff)] },
  };
  const body = document.body.replace(/\r\n/gu, '\n');
  // Always one closing newline, which parse removes, so every body round-trips exactly.
  return `---\n${yaml.stringify(front, { indent: 2, lineWidth: -1 }).trimEnd()}\n---\n${body}\n`;
}

/**
 * The Turn-level effect of a document, or undefined when it applies nothing:
 * disabled, a raw document without text (only a hand-edited file), or a
 * modules document with every layer on, no text and no reminder off. Memory
 * off also switches every memory reminder source off.
 */
export function overrideDecision(
  document: SystemPromptOverrideDocument,
  revision: string,
): SystemPromptOverrideDecision | undefined {
  if (!document.enabled) return undefined;
  const body = document.body.trim();
  if (document.mode === 'raw') {
    if (!body) return undefined;
    return {
      rawSystemPrompt: body,
      layers: RAW_LAYERS,
      extensionPromptsOff: true,
      remindersOff: [...new Set(document.remindersOff)],
      digest: revision,
      mode: 'raw',
    };
  }
  const { extensionPrompts, ...layers } = document.layers;
  const remindersOff = [
    ...new Set([...document.remindersOff, ...(layers.memory ? [] : MEMORY_REMINDERS)]),
  ];
  const layersChanged = SYSTEM_PROMPT_LAYER_NAMES.some((name) => !document.layers[name]);
  if (!body && !layersChanged && remindersOff.length === 0) return undefined;
  return {
    ...(body ? { appendSystemPrompt: body } : {}),
    layers,
    extensionPromptsOff: !extensionPrompts,
    remindersOff,
    digest: revision,
    mode: 'modules',
  };
}

/**
 * Layer names and reminder ids another build may know are skipped on read, so a
 * file written by a newer or older build still applies everything else. Saving
 * from the editor validates strictly (`validateOverrideDocument`).
 */
function parseLayers(value: unknown): SystemPromptOverrideLayers {
  if (value === undefined || value === null) return ALL_LAYERS_ON;
  const record = asRecord(value, '`layers`');
  const layers: Record<string, boolean> = { ...ALL_LAYERS_ON };
  for (const name of SYSTEM_PROMPT_LAYER_NAMES) {
    const flag = record[name];
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') throw new Error(`\`layers.${name}\` must be true or false.`);
    layers[name] = flag;
  }
  return layers as SystemPromptOverrideLayers;
}

function parseReminders(value: unknown): readonly string[] {
  if (value === undefined || value === null) return [];
  const record = asRecord(value, '`reminders`');
  rejectUnknown(record, ['off'], '`reminders`');
  const off = record.off ?? [];
  if (!Array.isArray(off) || off.some((id) => typeof id !== 'string')) {
    throw new Error('`reminders.off` must be a list of reminder source ids.');
  }
  return [...new Set((off as string[]).filter((id) => KNOWN_REMINDERS.has(id)))];
}

function asRecord(value: unknown, label: string): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a mapping.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function rejectUnknown(
  record: Readonly<Record<string, unknown>>,
  known: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(record).find((key) => !known.includes(key));
  if (unknown !== undefined) throw new Error(`Unknown field in ${label}: ${unknown}`);
}

function isMode(value: unknown): value is SystemPromptOverrideMode {
  return (SYSTEM_PROMPT_OVERRIDE_MODES as readonly unknown[]).includes(value);
}
