import { jsonEqual, TOAST_TEXT_MAX } from '@mavis/shared/plugin-extension';
import type { Json } from '@mavis/shared/plugin-extension';

import {
  isPlainObject,
  type ExtensionOrigin,
  type HostDiagnose,
  type PromptFillMode,
  type StateSnapshot,
} from '../contracts.js';
import { ExtensionServiceError } from '../errors.js';
import { isPlainRecord } from './http-request.js';
import type { StateSpec, ToastOptions } from './contracts/context.js';

/** The composer's suggestion slot takes one line of at most this many characters. */
const MAX_SUGGESTION_LENGTH = 120;

const TOAST_TONES: ReadonlySet<unknown> = new Set<NonNullable<ToastOptions['tone']>>([
  'secondary',
  'success',
  'warning',
  'danger',
]);
/** A pane id is the plugin's own key; a title is one tab label. */
const MAX_PANE_ID_LENGTH = 200;
const MAX_PANE_TITLE_LENGTH = 200;
const MAX_PROMPT_LENGTH = 100_000;
const PROMPT_FILL_MODES: ReadonlySet<unknown> = new Set<PromptFillMode>(['replace', 'append']);

type ToastTone = NonNullable<ToastOptions['tone']>;

export interface ValidatedToastInput {
  readonly text: string;
  readonly tone?: ToastTone;
}

export interface ValidatedPaneOpenOptions {
  readonly id: string;
  readonly title: string;
  readonly focus?: boolean;
}

export interface ValidatedPromptFillInput {
  readonly text: string;
  readonly mode: PromptFillMode;
}

/** `ctx.prompt.suggest` argument → its text; production and `/testing` share this check. */
export function validateSuggestionText(args: unknown): string {
  const text = (args as { readonly text?: unknown } | null | undefined)?.text;
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > MAX_SUGGESTION_LENGTH ||
    /[\r\n]/u.test(text)
  ) {
    throw new ExtensionServiceError(
      'ARGUMENT_INVALID',
      `prompt.suggest takes { text }: non-blank, one line, at most ${MAX_SUGGESTION_LENGTH} characters`,
    );
  }
  return text;
}

function isPaneId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_PANE_ID_LENGTH;
}

/** `ctx.ui.toast` arguments → validated text (clamped to `TOAST_TEXT_MAX`) and optional tone. */
export function validateToastInput(text: unknown, opts?: unknown): ValidatedToastInput {
  if (opts !== undefined && opts !== null && !isPlainObject(opts)) {
    throw new ExtensionServiceError('ARGUMENT_INVALID', 'toast takes text and an optional tone');
  }
  const tone = isPlainObject(opts) ? opts.tone : undefined;
  if (typeof text !== 'string' || (tone !== undefined && !TOAST_TONES.has(tone))) {
    throw new ExtensionServiceError('ARGUMENT_INVALID', 'toast takes text and an optional tone');
  }
  return {
    text: text.slice(0, TOAST_TEXT_MAX),
    ...(tone !== undefined ? { tone: tone as ToastTone } : {}),
  };
}

/** `ctx.ui.open` options → validated id, clamped title, and optional focus flag. */
export function validatePaneOpenOptions(options: unknown): ValidatedPaneOpenOptions {
  const { id, title, focus } = (isPlainObject(options) ? options : {}) as {
    readonly id?: unknown;
    readonly title?: unknown;
    readonly focus?: unknown;
  };
  if (
    !isPaneId(id) ||
    typeof title !== 'string' ||
    title.trim().length === 0 ||
    (focus !== undefined && typeof focus !== 'boolean')
  ) {
    throw new ExtensionServiceError(
      'ARGUMENT_INVALID',
      `ui.open takes { id, title, focus?: boolean }: a non-empty id of at most ${MAX_PANE_ID_LENGTH} characters and a non-empty title`,
    );
  }
  return {
    id,
    title: title.slice(0, MAX_PANE_TITLE_LENGTH),
    ...(focus === undefined ? {} : { focus }),
  };
}

/** `ctx.ui.close` argument → validated pane id. */
export function validatePaneCloseId(id: unknown): string {
  if (!isPaneId(id)) {
    throw new ExtensionServiceError(
      'ARGUMENT_INVALID',
      `ui.close takes the pane id: a non-empty string of at most ${MAX_PANE_ID_LENGTH} characters`,
    );
  }
  return id;
}

/** `ctx.prompt.fill` argument → validated text and normalized mode (`replace` by default). */
export function validatePromptFillInput(args: unknown): ValidatedPromptFillInput {
  const { text, mode } = (isPlainObject(args) ? args : {}) as {
    readonly text?: unknown;
    readonly mode?: unknown;
  };
  const resolvedMode = mode === undefined || mode === null ? 'replace' : mode;
  if (
    typeof text !== 'string' ||
    text.length > MAX_PROMPT_LENGTH ||
    !PROMPT_FILL_MODES.has(resolvedMode)
  ) {
    throw new ExtensionServiceError(
      'ARGUMENT_INVALID',
      "prompt.fill takes { text, mode?: 'replace' | 'append' }",
    );
  }
  return { text, mode: resolvedMode as PromptFillMode };
}

export interface ValidatedMcpCallArgs {
  readonly server: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, Json>>;
}

/** `ctx.mcp.call` positional arguments → validated server, tool, and plain-object args. */
export function validateMcpCallArgs(
  server: unknown,
  tool: unknown,
  rawArgs?: unknown,
): ValidatedMcpCallArgs {
  const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (
    typeof server !== 'string' ||
    typeof tool !== 'string' ||
    !server ||
    !tool ||
    !isCrossRealmJsonObject(args)
  ) {
    throw new ExtensionServiceError(
      'ARGUMENT_INVALID',
      'mcp.call takes (server, tool, args?: object)',
      'not_dispatched',
    );
  }
  return { server, tool, args };
}

export const STATE_KEY_PATTERN = /^[A-Za-z0-9_$.-]{1,128}$/u;

export interface StateLimits {
  readonly maxKeys: number;
  readonly maxValueBytes: number;
  readonly maxBucketBytes: number;
}

/** two.md §4 leaves the sizes as parameters; these are the phase-one values. */
export const STATE_LIMITS: StateLimits = {
  maxKeys: 256,
  maxValueBytes: 64 * 1024,
  maxBucketBytes: 1024 * 1024,
};

const MAX_JSON_DEPTH = 64;

/** Accepts a plain JSON object literal from either the host realm or a `vm.Context` realm. */
function isCrossRealmJsonObject(value: unknown): value is { readonly [key: string]: Json } {
  return isPlainRecord(value);
}

function isDenseJsonArray(value: readonly unknown[], depth: number): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (
      !Object.prototype.hasOwnProperty.call(value, index) ||
      !isPlainJson(value[index], depth + 1)
    ) {
      return false;
    }
  }
  return true;
}

function isPlainJson(value: unknown, depth: number): value is Json {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return isDenseJsonArray(value, depth);
  if (!isCrossRealmJsonObject(value)) return false;
  return Object.values(value).every((item) => isPlainJson(item, depth + 1));
}

export function serializePlainJson(value: unknown, what: string): string {
  if (!isPlainJson(value, 0)) {
    throw new ExtensionServiceError('ARGUMENT_INVALID', `${what} must be plain JSON`);
  }
  return JSON.stringify(value);
}

function invalidSpec(detail: string): ExtensionServiceError {
  return new ExtensionServiceError('EXTENSION_STATE_SHAPE_INVALID', `defineState: ${detail}`);
}

function validateStateField(
  key: string,
  field: unknown,
  limits: StateLimits,
): { readonly fallback: Json; readonly bytes: number } {
  if (!STATE_KEY_PATTERN.test(key)) throw invalidSpec(`invalid key "${key}"`);
  if (!isCrossRealmJsonObject(field) || Object.keys(field).join() !== 'default') {
    throw invalidSpec(`field "${key}" must be { default }`);
  }
  const fallback = field.default;
  let jsonText: string;
  try {
    jsonText = serializePlainJson(fallback, 'state default');
  } catch {
    throw invalidSpec(`default of "${key}" must be plain JSON`);
  }
  const bytes = Buffer.byteLength(jsonText, 'utf8');
  if (bytes > limits.maxValueBytes) {
    throw invalidSpec(`default of "${key}" exceeds the ${limits.maxValueBytes}-byte value limit`);
  }
  return { fallback: JSON.parse(jsonText) as Json, bytes };
}

/** Accepts the `defineState` spec (`{ key: { default } }`) with literal JSON defaults. */
export function validateStateSpec(
  spec: unknown,
  limits: Partial<StateLimits> = STATE_LIMITS,
): StateSpec {
  const effective: StateLimits = { ...STATE_LIMITS, ...limits };
  const entries = isCrossRealmJsonObject(spec) ? Object.entries(spec) : undefined;
  if (!entries || entries.length > effective.maxKeys)
    throw invalidSpec('expected an object of fields');
  const result: Record<string, { readonly default: Json }> = {};
  let totalBytes = 0;
  for (const [key, field] of entries) {
    const validated = validateStateField(key, field, effective);
    totalBytes += validated.bytes;
    if (totalBytes > effective.maxBucketBytes) {
      throw invalidSpec(`state defaults exceed the ${effective.maxBucketBytes}-byte bucket limit`);
    }
    result[key] = Object.freeze({ default: validated.fallback });
  }
  return Object.freeze(result);
}

/** Shape derived from the default: `null` accepts any JSON. */
function isCompatibleStateShape(value: Json, fallback: Json): boolean {
  if (fallback === null) return true;
  if (Array.isArray(fallback)) return Array.isArray(value);
  if (isCrossRealmJsonObject(fallback)) return isCrossRealmJsonObject(value);
  return typeof value === typeof fallback;
}

export type StateOrigin = Pick<ExtensionOrigin, 'pluginId' | 'sessionId' | 'artifactDigest'>;

interface StateBucket {
  readonly values: Map<string, Json>;
  readonly bytes: Map<string, number>;
  version: number;
}

function pair(first: string, second: string): string {
  return JSON.stringify([first, second]);
}

/**
 * Pure in-memory `ctx.state` state machine shared by `ExtensionStateService` (production) and
 * `/testing` (`FakeServices`), unpacked inside `sdk/` so Worker tests and the host run identical
 * declaration, alignment, shape, and byte-quota logic.
 */
export class InMemoryStateStore {
  private readonly declarations = new Map<string, StateSpec>();
  private readonly buckets = new Map<string, StateBucket>();
  private readonly limits: StateLimits;

  constructor(
    private readonly diagnose: HostDiagnose,
    limits?: Partial<StateLimits>,
  ) {
    this.limits = { ...STATE_LIMITS, ...limits };
  }

  declare(pluginId: string, artifactDigest: string, spec: unknown): void {
    this.declarations.set(pair(pluginId, artifactDigest), validateStateSpec(spec, this.limits));
  }

  snapshot(origin: StateOrigin): StateSnapshot {
    const spec = this.specOf(origin);
    const bucket = this.align(origin, spec);
    const values: Record<string, Json> = {};
    for (const [key, field] of Object.entries(spec)) {
      values[key] = structuredClone(bucket.values.get(key) ?? field.default);
    }
    return { values, version: bucket.version };
  }

  set(origin: StateOrigin, kind: string, key: string, value: Json): void {
    if (kind === 'render') {
      throw new ExtensionServiceError('STATE_WRITE_IN_RENDER', 'state is read-only in render');
    }
    const spec = this.specOf(origin);
    const field = Object.hasOwn(spec, key) ? spec[key] : undefined;
    if (!field) {
      throw new ExtensionServiceError('STATE_KEY_UNDECLARED', `state key "${key}" is not declared`);
    }
    const jsonText = serializePlainJson(value, 'state value');
    const nextValue = JSON.parse(jsonText) as Json;
    if (!isCompatibleStateShape(nextValue, field.default)) {
      throw new ExtensionServiceError(
        'ARGUMENT_INVALID',
        `state "${key}" does not match its default`,
      );
    }
    const bucket = this.align(origin, spec);
    if (jsonEqual(bucket.values.get(key) ?? field.default, nextValue)) return;
    const bytes = Buffer.byteLength(jsonText, 'utf8');
    const total = [...bucket.bytes.values()].reduce((sum, size) => sum + size, 0);
    if (
      bytes > this.limits.maxValueBytes ||
      total - (bucket.bytes.get(key) ?? 0) + bytes > this.limits.maxBucketBytes
    ) {
      throw new ExtensionServiceError('ARGUMENT_INVALID', 'state value exceeds the size limit');
    }
    bucket.values.set(key, nextValue);
    bucket.bytes.set(key, bytes);
    bucket.version += 1;
  }

  deleteSession(sessionId: string): void {
    for (const id of [...this.buckets.keys()]) {
      if ((JSON.parse(id) as string[])[1] === sessionId) this.buckets.delete(id);
    }
  }

  private align(origin: StateOrigin, spec: StateSpec): StateBucket {
    const bucket = this.bucket(origin);
    let changed = false;
    for (const [key, value] of [...bucket.values]) {
      const field = Object.hasOwn(spec, key) ? spec[key] : undefined;
      if (field && isCompatibleStateShape(value, field.default)) continue;
      bucket.values.delete(key);
      bucket.bytes.delete(key);
      changed = true;
      if (field) {
        this.diagnose({
          code: 'EXTENSION_STATE_SHAPE_INVALID',
          message: `state "${key}" no longer matches its declaration; reset to the default`,
          pluginId: origin.pluginId,
          sessionId: origin.sessionId,
        });
      }
    }
    if (changed) bucket.version += 1;
    return bucket;
  }

  private specOf(origin: StateOrigin): StateSpec {
    return this.declarations.get(pair(origin.pluginId, origin.artifactDigest)) ?? {};
  }

  private bucket(origin: StateOrigin): StateBucket {
    const id = pair(origin.pluginId, origin.sessionId);
    let bucket = this.buckets.get(id);
    if (!bucket) {
      bucket = { values: new Map(), bytes: new Map(), version: 0 };
      this.buckets.set(id, bucket);
    }
    return bucket;
  }
}
