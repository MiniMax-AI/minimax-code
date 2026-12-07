import { types } from 'node:util';
import { IncrementalSha256 } from './incremental-sha256.js';

export interface SemanticSnapshot<T> {
  readonly value: T;
  readonly fingerprint: string;
  /** Process-local replay identity; never used as a persisted history digest. */
  readonly replayFingerprint: string;
}

/**
 * Keyed by values this module froze: membership and the digest are pure
 * functions of an immutable value, so sharing them across harness instances
 * changes no result, and entries die with the snapshot.
 */
const ownedValues = new WeakSet<object>();
/** Digest of each owned value. */
const fingerprints = new WeakMap<object, string>();
const replayFingerprints = new WeakMap<object, string>();
const measuredSizes = new WeakMap<object, number>();

/**
 * Detach callback-owned History/event data before it becomes an in-run
 * identity or deferred delivery payload. Unsupported or cyclic values fail
 * closed. The digest is streamed so identity memory does not scale with the
 * encoded payload size. An optional previously owned snapshot lets fresh plain
 * data share unchanged immutable descendants while preserving input aliases.
 */
export function captureSemanticSnapshot<T>(value: T, previous?: T): SemanticSnapshot<T> {
  // Native cloning preserves external getters and aliases. Data-only wrappers
  // can instead share descendants already detached and frozen by this module.
  const snapshot =
    typeof value === 'object' && value !== null && adoptFrozenPlainData(value)
      ? value
      : freezeSemanticValue(
          cloneOwnedWrapper(value, previous) ?? structuredClone(value),
          new WeakSet<object>(),
        );
  let fingerprint: string | undefined;
  return {
    value: snapshot,
    get replayFingerprint() {
      if (typeof snapshot === 'object' && snapshot !== null) return replaySubtreeFingerprint(snapshot);
      return this.fingerprint;
    },
    // Value-only consumers still validate and detach eagerly, but never encode
    // or hash the history. Only values frozen by this module may be reused.
    get fingerprint() {
      if (fingerprint !== undefined) return fingerprint;
      const object = typeof snapshot === 'object' && snapshot !== null ? snapshot : undefined;
      fingerprint = object ? fingerprints.get(object) : undefined;
      if (fingerprint === undefined) {
        const encoder = new SemanticIdentityEncoder(new IncrementalSha256());
        encodeValue(snapshot, new WeakSet<object>(), encoder);
        fingerprint = encoder.digest();
        if (object) fingerprints.set(object, fingerprint);
      }
      return fingerprint;
    },
  };
}

/**
 * Freezes freshly detached plain data in place and adopts it as owned, so semantic snapshots
 * share it instead of cloning it again. Only for values no other code holds, such as freshly
 * parsed JSON. Unsupported or cyclic values fail closed like {@link captureSemanticSnapshot}.
 */
export function adoptDetachedSemanticValue<T>(value: T): T {
  return freezeSemanticValue(value, new WeakSet<object>());
}

/**
 * Detaches `value` as JSON data: the result equals `JSON.parse(JSON.stringify(value))`, adopted
 * as owned. An ordinary array is serialized one element at a time, so no single string holds the
 * whole value. Throws when the value has no JSON form.
 */
export function detachJsonValue<T>(value: T): T {
  return adoptDetachedSemanticValue(parseJsonForm(value) as T);
}

function parseJsonForm(value: unknown): unknown {
  // Proxies, array subclasses and custom `toJSON` serialize as a whole to keep their exact semantics.
  if (
    !Array.isArray(value) ||
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    'toJSON' in value
  ) {
    const text = JSON.stringify(value);
    if (text === undefined) throw new TypeError('Value has no JSON form.');
    return JSON.parse(text) as unknown;
  }
  const { length } = value;
  const result = new Array<unknown>(length);
  for (let index = 0; index < length; index += 1) {
    // Under its index key an element's `toJSON` receives the key array serialization passes.
    const key = String(index);
    const holder = JSON.parse(JSON.stringify({ [key]: value[index] })) as Record<string, unknown>;
    // An element without a JSON form serializes as null inside an array.
    result[index] = Object.hasOwn(holder, key) ? holder[key] : null;
  }
  return result;
}

const NATIVE_CLONE_REQUIRED = Symbol('native-clone-required');
const PREVIOUS_SHARING_UNAVAILABLE = Symbol('previous-sharing-unavailable');

function plainDataDescriptors(value: object): PropertyDescriptorMap | undefined {
  // Inspecting a Proxy would invoke traps that native structuredClone rejects.
  if (types.isProxy(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (
    prototype !== Object.prototype &&
    prototype !== null &&
    !(Array.isArray(value) && prototype === Array.prototype)
  )
    return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some((d) => d.enumerable && !('value' in d))) return undefined;
  return descriptors;
}

function isOwnedObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && ownedValues.has(value);
}

function isShareableObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && adoptFrozenPlainData(value);
}

/**
 * Deeply frozen plain data can never change, so sharing it is as safe as a detached copy.
 * Such values, like the records the history reader decodes and freezes, are adopted as owned
 * instead of being cloned again on every snapshot.
 */
function adoptFrozenPlainData(value: object, ancestors = new WeakSet<object>()): boolean {
  if (ownedValues.has(value)) return true;
  if (types.isProxy(value) || !Object.isFrozen(value) || ancestors.has(value)) return false;
  const descriptors = plainDataDescriptors(value);
  if (!descriptors || Object.getOwnPropertySymbols(value).length > 0) return false;
  ancestors.add(value);
  const adoptable = Object.values(descriptors).every(
    (descriptor) => !descriptor.enumerable || isAdoptableField(descriptor.value, ancestors),
  );
  ancestors.delete(value);
  if (adoptable) ownedValues.add(value);
  return adoptable;
}

function isAdoptableField(value: unknown, ancestors: WeakSet<object>): boolean {
  if (typeof value === 'object' && value !== null) return adoptFrozenPlainData(value, ancestors);
  return value === null || ['undefined', 'string', 'boolean', 'number'].includes(typeof value);
}

function clonePrimitive(value: unknown): unknown {
  if (value !== null && !['undefined', 'string', 'boolean', 'number'].includes(typeof value)) {
    throw NATIVE_CLONE_REQUIRED;
  }
  return value;
}

function cloneOwnedWrapper<T>(value: T, previous?: T): T | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const descriptors = plainDataDescriptors(value);
  const reusePrevious = isOwnedObject(previous);
  if (!descriptors) return undefined;
  if (
    !reusePrevious &&
    !Object.values(descriptors).some((d) => d.enumerable && isShareableObject(d.value))
  ) {
    return undefined;
  }
  try {
    return new OwnedWrapperCloner(value, descriptors, reusePrevious).clone(value, previous) as T;
  } catch (error) {
    if (error === PREVIOUS_SHARING_UNAVAILABLE) return cloneOwnedWrapper(value);
    if (error === NATIVE_CLONE_REQUIRED) return undefined;
    throw error;
  }
}

class OwnedWrapperCloner {
  private readonly copies = new WeakMap<object, object>();
  private readonly previousOwners = new WeakMap<object, object>();

  constructor(
    private readonly root: object,
    private readonly descriptors: PropertyDescriptorMap,
    private readonly reusePrevious: boolean,
  ) {}

  clone(node: unknown, prior?: unknown): unknown {
    if (typeof node !== 'object' || node === null) return clonePrimitive(node);
    if (adoptFrozenPlainData(node)) {
      // Mixed owned and fresh inputs cannot merge distinct input aliases.
      if (this.reusePrevious) throw PREVIOUS_SHARING_UNAVAILABLE;
      return node;
    }
    const existing = this.copies.get(node);
    if (existing) return existing;
    const fields = node === this.root ? this.descriptors : plainDataDescriptors(node);
    if (!fields) throw NATIVE_CLONE_REQUIRED;
    const copy = Array.isArray(node) ? new Array(fields.length!.value as number) : {};
    this.copies.set(node, copy);
    return this.cloneFields(node, fields, prior, copy);
  }

  private candidate(node: object, prior: unknown): Record<string, unknown> | undefined {
    if (!this.reusePrevious || !isOwnedObject(prior)) return undefined;
    if (Array.isArray(prior) !== Array.isArray(node)) return undefined;
    if (this.previousOwners.has(prior) && this.previousOwners.get(prior) !== node) return undefined;
    return prior as Record<string, unknown>;
  }

  private cloneFields(
    node: object,
    fields: PropertyDescriptorMap,
    prior: unknown,
    copy: object,
  ): object {
    const candidate = this.candidate(node, prior);
    let unchanged = sameOwnedShape(node, fields, candidate);
    for (const [key, field] of Object.entries(fields)) {
      if (!field.enumerable) continue;
      const priorChild = candidate && Object.hasOwn(candidate, key) ? candidate[key] : undefined;
      const child = this.clone(field.value, priorChild);
      if (unchanged && !Object.is(child, candidate![key])) unchanged = false;
      Object.defineProperty(copy, key, {
        value: child,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    if (unchanged && candidate) {
      this.previousOwners.set(candidate, node);
      this.copies.set(node, candidate);
      return candidate;
    }
    return copy;
  }
}

function sameOwnedShape(
  node: object,
  fields: PropertyDescriptorMap,
  candidate?: Record<string, unknown>,
): boolean {
  if (!candidate) return false;
  const keys = Object.keys(fields).filter((key) => fields[key]!.enumerable);
  const priorKeys = Object.keys(candidate);
  return (
    keys.length === priorKeys.length &&
    keys.every((key, index) => key === priorKeys[index]) &&
    (!Array.isArray(node) || node.length === candidate['length'])
  );
}

/**
 * Measures the streamed semantic representation without cloning or building
 * a canonical string. Used only for already-detached replay results.
 */
export function estimateSemanticValueSize(value: unknown): number {
  const encoder = new SemanticIdentityEncoder();
  encodeValue(value, new WeakSet<object>(), encoder);
  return encoder.byteSize;
}

const SEMANTIC_TAGS = [
  'null',
  'undefined',
  'string',
  'boolean',
  'number',
  'begin',
  'length',
  'end',
  'key',
  'subtree',
] as const;
type SemanticTag = (typeof SEMANTIC_TAGS)[number];
const FRAME_PREFIXES = Object.fromEntries(
  SEMANTIC_TAGS.map((tag) => [tag, `${tag.length}:${tag}`]),
) as Record<SemanticTag, string>;

function replaySubtreeFingerprint(value: object): string {
  const cached = replayFingerprints.get(value);
  if (cached !== undefined) return cached;
  if (!adoptFrozenPlainData(value)) throw new TypeError('Replay identity requires an owned snapshot.');
  const encoder = new SemanticIdentityEncoder(new IncrementalSha256(), true);
  encodeObject(value, new WeakSet<object>(), encoder);
  const digest = encoder.digest();
  replayFingerprints.set(value, digest);
  return digest;
}

class SemanticIdentityEncoder {
  byteSize = 0;

  get measuresOnly(): boolean {
    return this.hash === undefined;
  }

  constructor(
    private readonly hash?: IncrementalSha256,
    readonly replayTree = false,
  ) {}

  frame(tag: SemanticTag, payload: string): void {
    // Only string values and object/array keys can contain non-ASCII text.
    const payloadBytes =
      tag === 'string' || tag === 'key' ? Buffer.byteLength(payload) : payload.length;
    const prefix = FRAME_PREFIXES[tag];
    const payloadLength = `${payloadBytes}:`;
    this.byteSize += prefix.length + payloadLength.length + payloadBytes;
    // Tags and length fields are ASCII. Keep the payload in its own update so
    // UTF-8 surrogate handling remains identical at each frame boundary.
    this.hash?.update(`${prefix}${payloadLength}`);
    this.hash?.update(payload);
  }

  digest(): string {
    if (!this.hash) throw new Error('Semantic identity digest was not requested.');
    return this.hash.digestHex();
  }
}

function freezeSemanticValue<T>(value: T, ancestors: WeakSet<object>): T {
  if (typeof value !== 'object' || value === null) {
    if (!['undefined', 'string', 'boolean', 'number'].includes(typeof value) && value !== null) {
      throw new TypeError(`Unsupported semantic identity value: ${typeof value}.`);
    }
    return value;
  }
  if (ownedValues.has(value)) return value;
  if (ancestors.has(value)) throw new TypeError('Cyclic semantic identity values are unsupported.');
  assertSemanticObject(value);
  ancestors.add(value);
  for (const key of Object.keys(value)) freezeSemanticValue(Reflect.get(value, key), ancestors);
  ancestors.delete(value);
  Object.freeze(value);
  ownedValues.add(value);
  return value;
}

function assertSemanticObject(value: object): void {
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('Semantic identity values must contain only plain objects and arrays.');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError('Symbol-keyed semantic identity values are unsupported.');
  }
}

function encodeValue(
  value: unknown,
  ancestors: WeakSet<object>,
  encoder: SemanticIdentityEncoder,
): void {
  if (encodePrimitive(value, encoder)) return;
  if (typeof value !== 'object' || value === null) {
    throw new TypeError(`Unsupported semantic identity value: ${typeof value}.`);
  }
  if (encoder.replayTree) {
    encoder.frame('subtree', replaySubtreeFingerprint(value));
    return;
  }
  const reusable = encoder.measuresOnly && adoptFrozenPlainData(value);
  const measured = reusable ? measuredSizes.get(value) : undefined;
  if (measured !== undefined) {
    encoder.byteSize += measured;
    return;
  }
  const before = encoder.byteSize;
  encodeObject(value, ancestors, encoder);
  if (reusable) measuredSizes.set(value, encoder.byteSize - before);
}

function encodePrimitive(value: unknown, encoder: SemanticIdentityEncoder): boolean {
  if (value === null) {
    encoder.frame('null', '');
    return true;
  }
  switch (typeof value) {
    case 'undefined':
      encoder.frame('undefined', '');
      return true;
    case 'string':
      encoder.frame('string', value);
      return true;
    case 'boolean':
      encoder.frame('boolean', value ? 'true' : 'false');
      return true;
    case 'number':
      encoder.frame('number', encodeNumber(value));
      return true;
    case 'object':
      return false;
    default:
      throw new TypeError(`Unsupported semantic identity value: ${typeof value}.`);
  }
}

function encodeNumber(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return 'Infinity';
  if (value === Number.NEGATIVE_INFINITY) return '-Infinity';
  return Object.is(value, -0) ? '-0' : String(value);
}

function encodeObject(
  value: object,
  ancestors: WeakSet<object>,
  encoder: SemanticIdentityEncoder,
): void {
  if (ancestors.has(value)) {
    throw new TypeError('Cyclic semantic identity values are unsupported.');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) encodeArray(value, ancestors, encoder);
    else encodePlainObject(value, ancestors, encoder);
  } finally {
    ancestors.delete(value);
  }
}

function encodeArray(
  values: readonly unknown[],
  ancestors: WeakSet<object>,
  encoder: SemanticIdentityEncoder,
): void {
  if (Object.getOwnPropertySymbols(values).length > 0) {
    throw new TypeError('Symbol-keyed semantic identity values are unsupported.');
  }
  encoder.frame('begin', 'array');
  encoder.frame('length', String(values.length));
  Object.keys(values)
    .sort()
    .forEach((key) => {
      encoder.frame('key', key);
      encodeValue(Reflect.get(values, key), ancestors, encoder);
    });
  encoder.frame('end', 'array');
}

function encodePlainObject(
  value: object,
  ancestors: WeakSet<object>,
  encoder: SemanticIdentityEncoder,
): void {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('Semantic identity values must contain only plain objects and arrays.');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError('Symbol-keyed semantic identity values are unsupported.');
  }
  encoder.frame('begin', 'object');
  Object.keys(value)
    .sort()
    .forEach((key) => {
      encoder.frame('key', key);
      encodeValue(Reflect.get(value, key), ancestors, encoder);
    });
  encoder.frame('end', 'object');
}
