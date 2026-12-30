/**
 * Fixed caps of the Island runtime (`<Island>` props, the surface sandbox, its wire and the
 * renderer frame). One table for the compiler, the runtime host, the sandbox driver and the
 * Desktop frame pool, so a cap is never enforced on one side and relaxed on the other. The values
 * also enter the compiled surface bundle hash: changing one rotates every bundle.
 *
 * This module runs inside the surface sandbox too, so it reads intrinsics captured at module init,
 * before any plugin code can replace them.
 */

import {
  appendItem,
  defineData,
  getPrototypeOf,
  hasOwn,
  isArray,
  isFiniteNumber,
  jsonParse,
  jsonStringify,
  objectKeys,
} from './intrinsics.js';
import { TREE_LIMITS, type Json, type TreeLimits } from './tree.js';

export const ISLAND_LIMITS = Object.freeze({
  /** Island key (`element.key`) length. */
  maxKeyLength: 256,
  /** `<Island props>` and every element's props inside a surface tree. */
  maxPropsValues: 2_000,
  maxPropsDepth: 24,
  maxPropsChars: 100_000,
  /** One exported surface tree. */
  maxTreeNodes: 5_000,
  maxTreeDepth: 24,
  maxTreeChars: 100_000,
  maxTreeBytes: 200_000,
  maxTreeTextLength: 10_000,
  /** One `surface.post(data)` payload. */
  maxPostValues: 2_000,
  maxPostDepth: 32,
  maxPostChars: 100_000,
  /** Posts of one instance within this window overwrite each other. */
  postCoalesceMs: 16,
  /** Pending `ui.message` tasks per `(session, plugin)`. */
  messageQueueCapacity: 32,
  /** `surface.every(ms)` runs at most this often. */
  minTimerMs: 16,
  /** Active `surface.every` timers per instance. */
  maxActiveTimers: 32,
  /** Consecutive `setState` redraws without outside input before the instance faults. */
  maxUnpromptedRenders: 3,
  /** Fetching the bundle plus the frame handshake. */
  frameBootTimeoutMs: 10_000,
  /** One `mount` / `setProps` / `resize` / `render` request on a booted frame. */
  renderTimeoutMs: 2_000,
  /** Messages per second the renderer accepts from one frame port. */
  maxPortMessagesPerSecond: 400,
  /** A frame with no mounted instance is kept this long before it is destroyed. */
  frameIdleGraceMs: 5_000,
  /** The previous bundle of a `(session, plugin)` stays fetchable this long after a reload. */
  bundleGraceTtlMs: 30_000,
  /** One surface source file and one compiled bundle, in UTF-8 bytes. */
  maxSourceFileBytes: 1024 * 1024,
  maxBundleBytes: 8 * 1024 * 1024,
  /** Fault reason: cut in the sandbox, then cut to one clean line by the runtime. */
  innerFaultReasonMax: 500,
  outerFaultReasonMax: 200,
});

export type IslandLimits = typeof ISLAND_LIMITS;

export const ISLAND_INNER_TREE_LIMITS: TreeLimits = Object.freeze({
  ...TREE_LIMITS,
  maxNodes: ISLAND_LIMITS.maxTreeNodes,
  maxDepth: ISLAND_LIMITS.maxTreeDepth,
  maxBytes: ISLAND_LIMITS.maxTreeBytes,
  maxTextLength: ISLAND_LIMITS.maxTreeTextLength,
  maxHostNodes: 0,
});

export type IslandJsonBudgetViolation =
  | { readonly kind: 'not-json' }
  | { readonly kind: 'values'; readonly limit: number }
  | { readonly kind: 'depth'; readonly limit: number }
  | { readonly kind: 'chars'; readonly limit: number; readonly length: number };

export type IslandPlainJsonClone =
  | { readonly ok: true; readonly value: Json; readonly json: string }
  | { readonly ok: false; readonly violation: IslandJsonBudgetViolation };

/**
 * Copies `value` as plain JSON within a budget, reading every property of the input exactly once:
 * `maxValues` JSON values counted over every container and scalar, `maxDepth` nested containers
 * and `maxChars` characters of the serialized copy. Plain JSON is null, booleans, finite numbers,
 * strings, arrays without holes or `undefined`, and objects whose prototype is `Object.prototype`
 * of any realm or `null`. An object key holding `undefined` is left out, as `JSON.stringify` does.
 *
 * `json` serializes the copy with `stringifyPlainJson`, never the input, so a getter cannot answer
 * differently on a second read. Copied objects carry every key (`__proto__` included) as an own
 * data property.
 */
export function cloneIslandPlainJson(
  value: unknown,
  maxValues: number,
  maxDepth: number,
  maxChars: number,
): IslandPlainJsonClone {
  let values = 0;
  // Sum of string lengths: a lower bound of the serialized length, to stop early on huge input.
  let chars = 0;
  let violation: IslandJsonBudgetViolation | undefined;
  const stop = (found: IslandJsonBudgetViolation): undefined => {
    violation = found;
    return undefined;
  };
  // Depth is checked before descending, so the recursion is at most `maxDepth` deep.
  const copy = (current: unknown, depth: number): Json | undefined => {
    values += 1;
    if (values > maxValues) return stop({ kind: 'values', limit: maxValues });
    if (current === null || typeof current === 'boolean') return current;
    if (typeof current === 'string') {
      chars += current.length;
      if (chars > maxChars) return stop({ kind: 'chars', limit: maxChars, length: chars });
      return current;
    }
    if (typeof current === 'number') {
      return isFiniteNumber(current) ? current : stop(NOT_JSON);
    }
    if (typeof current !== 'object') return stop(NOT_JSON);
    if (depth + 1 > maxDepth) return stop({ kind: 'depth', limit: maxDepth });
    if (isArray(current)) {
      const out: Json[] = [];
      const length = current.length;
      for (let index = 0; index < length; index += 1) {
        if (!hasOwn(current, index)) return stop(NOT_JSON);
        const item: unknown = current[index];
        if (item === undefined) return stop(NOT_JSON);
        const copied = copy(item, depth + 1);
        if (violation) return undefined;
        appendItem(out, copied as Json);
      }
      return out;
    }
    if (!isPlainObject(current)) return stop(NOT_JSON);
    const out: Record<string, Json> = {};
    const keys = objectKeys(current);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index] as string;
      const item: unknown = (current as Record<string, unknown>)[key];
      if (item === undefined) continue;
      chars += key.length;
      const copied = copy(item, depth + 1);
      if (violation) return undefined;
      defineData(out, key, copied);
    }
    return out;
  };
  const copied = copy(value, 0);
  if (violation) return { ok: false, violation };
  const json = stringifyPlainJson(copied as Json);
  return json.length > maxChars
    ? { ok: false, violation: { kind: 'chars', limit: maxChars, length: json.length } }
    : { ok: true, value: copied as Json, json };
}

/** `cloneIslandPlainJson` without keeping the copy: the first broken limit, if any. */
export function checkIslandJsonBudget(
  value: unknown,
  maxValues: number,
  maxDepth: number,
  maxChars: number,
): IslandJsonBudgetViolation | undefined {
  const result = cloneIslandPlainJson(value, maxValues, maxDepth, maxChars);
  return result.ok ? undefined : result.violation;
}

/**
 * Parses JSON text (a `data_json` / `props_json` wire field) into a plain copy within a budget:
 * text over `maxChars` is refused before it is parsed.
 */
export function parseIslandPlainJson(
  text: string,
  maxValues: number,
  maxDepth: number,
  maxChars: number,
): IslandPlainJsonClone {
  if (text.length > maxChars) {
    return { ok: false, violation: { kind: 'chars', limit: maxChars, length: text.length } };
  }
  let parsed: unknown;
  try {
    parsed = jsonParse(text);
  } catch {
    return { ok: false, violation: NOT_JSON };
  }
  return cloneIslandPlainJson(parsed, maxValues, maxDepth, maxChars);
}

/**
 * Serializes a plain JSON value the runtime built itself (a `cloneIslandPlainJson` copy or a tree
 * of such copies): the captured `JSON.stringify` only sees primitives and keys, which never consult
 * `toJSON`, so `Object.prototype.toJSON` or `Array.prototype.toJSON` cannot change the output.
 * Iterative; objects are written in `Object.keys` order, like `JSON.stringify`.
 */
export function stringifyPlainJson(value: Json): string {
  // Work items: a value to write, or literal text (brackets, commas, `"key":`).
  const work: Array<{ readonly text: string } | { readonly value: Json }> = [{ value }];
  let out = '';
  while (work.length > 0) {
    const item = work[work.length - 1] as { readonly text: string } | { readonly value: Json };
    work.length -= 1;
    // An own-key check: `in` would also see a `text` key added to `Object.prototype`.
    if (hasOwn(item, 'text')) {
      out += (item as { readonly text: string }).text;
      continue;
    }
    const current = (item as { readonly value: Json }).value;
    if (current === null || typeof current !== 'object') {
      out += jsonStringify(current);
      continue;
    }
    if (isArray(current)) {
      appendItem(work, { text: ']' });
      for (let index = current.length - 1; index >= 0; index -= 1) {
        appendItem(work, { value: current[index] as Json });
        if (index > 0) appendItem(work, { text: ',' });
      }
      appendItem(work, { text: '[' });
      continue;
    }
    const keys = objectKeys(current);
    appendItem(work, { text: '}' });
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index] as string;
      appendItem(work, { value: (current as Record<string, Json>)[key] as Json });
      appendItem(work, { text: `${index > 0 ? ',' : ''}${jsonStringify(key)}:` });
    }
    appendItem(work, { text: '{' });
  }
  return out;
}

const NOT_JSON: IslandJsonBudgetViolation = Object.freeze({ kind: 'not-json' });

/** An object literal of any realm: its prototype is null or a prototype that itself has none. */
function isPlainObject(value: object): boolean {
  const proto: unknown = getPrototypeOf(value);
  return proto === null || getPrototypeOf(proto) === null;
}
