import {
  ASSISTANT_MESSAGE_SITE,
  BUNNY_ISLAND_SITE,
  BUNNY_MATTER_DETAIL_SITE,
  SPINNER_SITE,
  TOOL_GROUP_SITE,
  TOOL_RESULT_SITE,
  TOOL_USE_SITE,
  USER_MESSAGE_SITE,
} from './sites.js';
import type { Json } from './tree.js';

const SHORT_TEXT_MAX = 256;
const LONG_TEXT_MAX = 100_000;
// Reject C0 (0x00-0x1f), DEL (0x7f), C1 (0x80-0x9f), and Unicode line/paragraph separators
// (\u2028, \u2029) so single-line spinner labels and tool titles cannot inject line breaks.
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export type CanonicalPlainJsonResult =
  | { readonly ok: true; readonly value: Json }
  | { readonly ok: false };

export type SanitizeSitePropsRewriteResult =
  | { readonly ok: true; readonly props: Readonly<Record<string, Json>> }
  | { readonly ok: false };

function isJsonRecord(value: Json): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FROZEN_INTRINSIC_OVERRIDE_KEYS = new Set([
  '__proto__',
  'constructor',
  'name',
  'message',
  'toString',
  'toLocaleString',
  'valueOf',
]);

function isFrozenSameRealmOverrideAccessor(
  isFrozenSameRealm: boolean,
  name: string,
  desc: PropertyDescriptor,
): boolean {
  return (
    isFrozenSameRealm &&
    FROZEN_INTRINSIC_OVERRIDE_KEYS.has(name) &&
    typeof desc.get === 'function' &&
    typeof desc.set === 'function' &&
    !desc.configurable
  );
}

function readDescriptorValue(
  target: object,
  name: string,
  allowFrozenSameRealmOverride: boolean,
): unknown {
  const desc = Object.getOwnPropertyDescriptor(target, name);
  if (!desc) return undefined;
  if ('value' in desc) return desc.value;
  if (isFrozenSameRealmOverrideAccessor(allowFrozenSameRealmOverride, name, desc) && desc.get) {
    return desc.get.call(target);
  }
  return undefined;
}

// Descriptor-only verification of an untouched realm `Object.prototype`. Never invokes
// `Object.prototype.toString` or getters (except non-configurable override accessors on a
// frozen same-realm `Object.prototype` produced by `hardenWorkerIntrinsics`), and rejects
// prototypes carrying `toJSON`, enumerable properties, symbol keys, or unexpected accessors.
function isRealmObjectPrototype(proto: unknown): boolean {
  if (proto === null || typeof proto !== 'object' || Array.isArray(proto)) return false;
  if (Object.getPrototypeOf(proto) !== null) return false;
  if (Object.getOwnPropertySymbols(proto).length !== 0) return false;

  const isFrozenSameRealm = proto === Object.prototype && Object.isFrozen(proto);

  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'toJSON') return false;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || desc.enumerable) return false;
    if (
      name !== '__proto__' &&
      !('value' in desc) &&
      !isFrozenSameRealmOverrideAccessor(isFrozenSameRealm, name, desc)
    ) {
      return false;
    }
  }

  const ctor = readDescriptorValue(proto, 'constructor', isFrozenSameRealm);
  if (typeof ctor !== 'function') return false;
  const isFrozenSameRealmCtor = isFrozenSameRealm && ctor === Object && Object.isFrozen(ctor);
  if (readDescriptorValue(ctor, 'name', isFrozenSameRealmCtor) !== 'Object') return false;
  const ctorProtoDesc = Object.getOwnPropertyDescriptor(ctor, 'prototype');
  if (!ctorProtoDesc || !('value' in ctorProtoDesc) || ctorProtoDesc.value !== proto) return false;

  const hop = readDescriptorValue(proto, 'hasOwnProperty', isFrozenSameRealm);
  return typeof hop === 'function';
}

// Descriptor-only verification of an untouched realm `Array.prototype` sitting directly
// above that realm's `Object.prototype`. Rejects custom prototypes and monkey-patched `toJSON`.
function isRealmArrayPrototype(proto: unknown): boolean {
  if (proto === null || typeof proto !== 'object' || !Array.isArray(proto)) return false;
  if (proto.length !== 0) return false;
  if (!isRealmObjectPrototype(Object.getPrototypeOf(proto))) return false;

  const isFrozenSameRealm = proto === Array.prototype && Object.isFrozen(proto);

  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'toJSON') return false;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || desc.enumerable) return false;
    if (!('value' in desc) && !isFrozenSameRealmOverrideAccessor(isFrozenSameRealm, name, desc)) {
      return false;
    }
  }

  const ctor = readDescriptorValue(proto, 'constructor', isFrozenSameRealm);
  if (typeof ctor !== 'function') return false;
  const isFrozenSameRealmCtor = isFrozenSameRealm && ctor === Array && Object.isFrozen(ctor);
  if (readDescriptorValue(ctor, 'name', isFrozenSameRealmCtor) !== 'Array') return false;
  const ctorProtoDesc = Object.getOwnPropertyDescriptor(ctor, 'prototype');
  return Boolean(ctorProtoDesc && 'value' in ctorProtoDesc && ctorProtoDesc.value === proto);
}

type AssignTarget =
  | { readonly kind: 'root' }
  | { readonly kind: 'array'; readonly container: Json[]; readonly index: number }
  | { readonly kind: 'object'; readonly container: Record<string, Json>; readonly key: string };

type NormalizeFrame =
  | { readonly kind: 'enter'; readonly value: unknown; readonly target: AssignTarget }
  | { readonly kind: 'exit'; readonly source: object };

// Iteratively validates and clones `root` into fresh main-realm plain JSON values using
// own enumerable data descriptors only. Never invokes getters, `Symbol.toStringTag`, or
// inherited `toJSON`; any hostile Proxy trap or unexpected descriptor fails cleanly.
function toCanonicalPlainJsonInternal(
  root: unknown,
  stripUndefinedObjectProps: boolean,
): CanonicalPlainJsonResult {
  try {
    let rootResult: Json = null;
    const assign = (target: AssignTarget, value: Json): void => {
      if (target.kind === 'root') {
        rootResult = value;
      } else if (target.kind === 'array') {
        target.container[target.index] = value;
      } else {
        Object.defineProperty(target.container, target.key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    };

    const stack: NormalizeFrame[] = [{ kind: 'enter', value: root, target: { kind: 'root' } }];
    const active = new Set<object>();

    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (frame.kind === 'exit') {
        active.delete(frame.source);
        continue;
      }

      const { value, target } = frame;
      if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        assign(target, value);
        continue;
      }
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) return { ok: false };
        assign(target, value);
        continue;
      }
      if (typeof value !== 'object') return { ok: false };
      if (active.has(value)) return { ok: false };

      if (Array.isArray(value)) {
        if (!isRealmArrayPrototype(Object.getPrototypeOf(value))) return { ok: false };
        if (Object.getOwnPropertySymbols(value).length !== 0) return { ok: false };
        if (Object.keys(value).length !== value.length) return { ok: false };
        if (Object.getOwnPropertyNames(value).length !== value.length + 1) return { ok: false };

        const out = new Array<Json>(value.length);
        assign(target, out);
        active.add(value);
        stack.push({ kind: 'exit', source: value });

        for (let i = value.length - 1; i >= 0; i -= 1) {
          const desc = Object.getOwnPropertyDescriptor(value, i);
          if (!desc || desc.get || desc.set || !('value' in desc) || !desc.enumerable) {
            return { ok: false };
          }
          stack.push({
            kind: 'enter',
            value: desc.value,
            target: { kind: 'array', container: out, index: i },
          });
        }
        continue;
      }

      const proto = Object.getPrototypeOf(value);
      if (proto !== null && !isRealmObjectPrototype(proto)) return { ok: false };
      if (Object.getOwnPropertySymbols(value).length !== 0) return { ok: false };

      const names = Object.getOwnPropertyNames(value);
      const out: Record<string, Json> = {};
      assign(target, out);
      active.add(value);
      stack.push({ kind: 'exit', source: value });

      for (let i = names.length - 1; i >= 0; i -= 1) {
        const key = names[i]!;
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc || desc.get || desc.set || !('value' in desc) || !desc.enumerable) {
          return { ok: false };
        }
        if (stripUndefinedObjectProps && desc.value === undefined) continue;
        stack.push({
          kind: 'enter',
          value: desc.value,
          target: { kind: 'object', container: out, key },
        });
      }
    }

    return { ok: true, value: rootResult };
  } catch {
    return { ok: false };
  }
}

export function toCanonicalPlainJson(root: unknown): CanonicalPlainJsonResult {
  return toCanonicalPlainJsonInternal(root, false);
}

// Stack-safe structural equality over already-canonicalized main-realm Json trees.
function canonicalJsonEqual(rootLeft: Json, rootRight: Json): boolean {
  const stack: Array<{ readonly left: Json; readonly right: Json }> = [
    { left: rootLeft, right: rootRight },
  ];

  while (stack.length > 0) {
    const { left, right } = stack.pop()!;
    if (Object.is(left, right)) continue;
    if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
      return false;
    }
    const leftIsArray = Array.isArray(left);
    if (leftIsArray !== Array.isArray(right)) return false;

    if (leftIsArray) {
      const rightArr = right as readonly Json[];
      if (left.length !== rightArr.length) return false;
      for (let i = left.length - 1; i >= 0; i -= 1) {
        stack.push({ left: left[i]!, right: rightArr[i]! });
      }
      continue;
    }

    const leftObj = left as Readonly<Record<string, Json>>;
    const rightObj = right as Readonly<Record<string, Json>>;
    const leftKeys = Object.keys(leftObj);
    if (leftKeys.length !== Object.keys(rightObj).length) return false;
    for (let i = leftKeys.length - 1; i >= 0; i -= 1) {
      const key = leftKeys[i]!;
      if (!Object.prototype.hasOwnProperty.call(rightObj, key)) return false;
      stack.push({ left: leftObj[key]!, right: rightObj[key]! });
    }
  }

  return true;
}

function isCleanShortText(value: unknown): boolean {
  return (
    typeof value === 'string' && value.length <= SHORT_TEXT_MAX && !CONTROL_CHAR_PATTERN.test(value)
  );
}

function isNonEmptyCleanShortText(value: unknown): boolean {
  return isCleanShortText(value) && (value as string).trim().length > 0;
}

function isBoundedText(value: unknown): boolean {
  return typeof value === 'string' && value.length <= LONG_TEXT_MAX;
}

function isBoundedPlainJsonObject(value: unknown): boolean {
  const canonical = toCanonicalPlainJson(value);
  if (!canonical.ok || !isJsonRecord(canonical.value)) return false;
  try {
    return JSON.stringify(canonical.value).length <= LONG_TEXT_MAX;
  } catch {
    return false;
  }
}

export const SITE_CORE_REWRITABLE: Readonly<
  Record<string, Readonly<Record<string, (value: unknown) => boolean>>>
> = Object.freeze({
  [SPINNER_SITE]: Object.freeze({
    word: isCleanShortText,
    message: (value: unknown) => value === null || isCleanShortText(value),
    suffix: isCleanShortText,
  }),
  [USER_MESSAGE_SITE]: Object.freeze({
    text: isBoundedText,
  }),
  [ASSISTANT_MESSAGE_SITE]: Object.freeze({
    text: isBoundedText,
  }),
  [TOOL_USE_SITE]: Object.freeze({
    tool: isNonEmptyCleanShortText,
    input: isBoundedPlainJsonObject,
    output: isBoundedText,
  }),
  [TOOL_RESULT_SITE]: Object.freeze({
    output: isBoundedText,
  }),
  [TOOL_GROUP_SITE]: Object.freeze({}),
  [BUNNY_MATTER_DETAIL_SITE]: Object.freeze({}),
  [BUNNY_ISLAND_SITE]: Object.freeze({}),
});

export function sanitizeSitePropsRewrite(
  slot: string,
  original: Readonly<Record<string, Json>>,
  candidate: Readonly<Record<string, Json>>,
): SanitizeSitePropsRewriteResult {
  if (!Object.prototype.hasOwnProperty.call(SITE_CORE_REWRITABLE, slot)) return { ok: false };

  const canonicalCandidate = toCanonicalPlainJson(candidate);
  if (!canonicalCandidate.ok || !isJsonRecord(canonicalCandidate.value)) return { ok: false };

  const canonicalOriginal = toCanonicalPlainJsonInternal(original, true);
  if (!canonicalOriginal.ok || !isJsonRecord(canonicalOriginal.value)) return { ok: false };

  const rewritable = SITE_CORE_REWRITABLE[slot]!;
  const candRecord = canonicalCandidate.value;
  const origRecord = canonicalOriginal.value;

  for (const key of Object.keys(candRecord)) {
    const hasOriginal = Object.prototype.hasOwnProperty.call(origRecord, key);
    const hasRule = Object.prototype.hasOwnProperty.call(rewritable, key);
    if (!hasOriginal && !hasRule) return { ok: false };
    const nextValue = candRecord[key]!;
    if (hasOriginal && canonicalJsonEqual(nextValue, origRecord[key]!)) continue;
    if (!hasRule) return { ok: false };
    if (!rewritable[key]!(nextValue)) return { ok: false };
  }

  for (const key of Object.keys(origRecord)) {
    if (!Object.prototype.hasOwnProperty.call(candRecord, key)) return { ok: false };
  }

  return { ok: true, props: Object.freeze(candRecord) };
}

export function validateSitePropsRewrite(
  slot: string,
  original: Readonly<Record<string, Json>>,
  candidate: Readonly<Record<string, Json>>,
): boolean {
  return sanitizeSitePropsRewrite(slot, original, candidate).ok;
}
