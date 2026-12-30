/**
 * Edits on a recorded request body. Text is replaced inside the parsed JSON strings, never in
 * the raw text, so a prompt with quotes or newlines matches exactly as the model read it.
 */
import type { TextPatch, ThinkingOverride } from './contracts.js';

type Json = unknown;

/** Every string of `value` with its JSON Pointer, depth first in document order. */
export function forEachString(
  value: Json,
  visit: (text: string, pointer: string) => void,
  pointer = '',
): void {
  if (typeof value === 'string') {
    visit(value, pointer);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => forEachString(item, visit, `${pointer}/${index}`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value))
      forEachString(item, visit, `${pointer}/${escapePointer(key)}`);
  }
}

function escapePointer(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1');
}

function mapStrings(value: Json, map: (text: string) => string): Json {
  if (typeof value === 'string') return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)]),
    );
  }
  return value;
}

/** How many times `find` occurs across the strings of `value`. */
export function countOccurrences(value: Json, find: string): number {
  if (!find) return 0;
  let count = 0;
  forEachString(value, (text) => {
    count += text.split(find).length - 1;
  });
  return count;
}

/** Every occurrence of `find` replaced, in every string; a copy, the input is left as is. */
export function replaceEverywhere<T>(value: T, find: string, replace: string): T {
  return mapStrings(value, (text) => text.replaceAll(find, () => replace)) as T;
}

/**
 * The patches applied in order. A patch whose `find` is not in the body at that point is
 * reported rather than skipped, so a run never measures a version that did not take effect.
 */
export function applyPatches<T>(
  body: T,
  patches: readonly TextPatch[],
): { readonly body: T; readonly missing: readonly string[] } {
  let next = body;
  const missing: string[] = [];
  for (const patch of patches) {
    if (countOccurrences(next, patch.find) === 0) {
      missing.push(patch.find);
      continue;
    }
    next = replaceEverywhere(next, patch.find, patch.replace);
  }
  return { body: next, missing };
}

/** The request fields that carry the thinking setting, per protocol. */
const THINKING_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'anthropic-messages': ['thinking', 'output_config', 'max_tokens', 'temperature'],
  'openai-completions': [
    'reasoning_effort',
    'thinking',
    'enable_thinking',
    'chat_template_kwargs',
    'reasoning',
  ],
  'openai-responses': ['reasoning', 'include'],
  'openai-codex-responses': ['reasoning', 'include'],
};

/** The protocols whose built payload is the HTTP body itself, so a recorded body can replace it. */
export function isReplayableApi(api: string): boolean {
  return api in THINKING_FIELDS;
}

/**
 * The recorded body with the thinking fields of `built` (the payload pi-ai made for the target
 * level) and, when the model changes, its `model`. Without an override the recording is sent
 * exactly as it was.
 */
export function mergeBuiltPayload(
  api: string,
  recorded: Record<string, unknown>,
  built: unknown,
  override: { readonly thinking?: ThinkingOverride; readonly model?: string },
): Record<string, unknown> {
  const source = built && typeof built === 'object' ? (built as Record<string, unknown>) : {};
  const next: Record<string, unknown> = { ...recorded };
  if (override.thinking !== undefined) {
    for (const field of THINKING_FIELDS[api] ?? []) {
      delete next[field];
      if (field in source) next[field] = source[field];
    }
  }
  if (override.model !== undefined && typeof source.model === 'string') next.model = source.model;
  return next;
}
