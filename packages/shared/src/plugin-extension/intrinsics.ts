/**
 * Intrinsics captured when the module is evaluated, before any plugin code runs in the same realm.
 * The Island surface runtime and the JSON helpers it relies on call only these, never a method
 * looked up on a prototype at call time, so a plugin that later replaces `Map.prototype.get`,
 * `Array.prototype[Symbol.iterator]`, `Promise.prototype.then` or adds `Object.prototype.toJSON`
 * cannot change what the runtime checks or sends.
 *
 * Rules for code built on this module: index loops instead of `for..of` / spread / array
 * destructuring (they read `Symbol.iterator`), `appendItem` instead of `push` or index assignment
 * (an index setter on `Array.prototype` would intercept it), `defineData` instead of `obj[k] = v`
 * on a fresh object (a setter on `Object.prototype` would intercept it).
 */

const FunctionPrototype = Function.prototype;
/** `uncurryThis(Map.prototype.get)(map, key)` calls the original method with `map` as `this`. */
const uncurryThis: <T, A extends readonly unknown[], R>(
  fn: (this: T, ...args: A) => R,
) => (self: T, ...args: A) => R = FunctionPrototype.bind.bind(FunctionPrototype.call) as never;

export const freeze = Object.freeze;
export const defineProperty = Object.defineProperty;
export const getPrototypeOf = Object.getPrototypeOf;
export const objectKeys = Object.keys;
export const hasOwn = Object.hasOwn;
export const sameValue = Object.is;
export const isArray = Array.isArray;
export const isFiniteNumber = Number.isFinite;
export const isSafeInteger = Number.isSafeInteger;
export const mathMax = Math.max;
export const jsonStringify = JSON.stringify;
export const jsonParse = JSON.parse;
export const SafeMap = Map;
export const SafeSet = Set;
export const SafeWeakSet = WeakSet;
export const SafePromise = Promise;
export const SafeError = Error;
export const SafeTypeError = TypeError;
export const SafeRangeError = RangeError;
export const SafeString = String;

export const mapGet = uncurryThis(Map.prototype.get) as <K, V>(
  map: Map<K, V>,
  key: K,
) => V | undefined;
export const mapSet = uncurryThis(Map.prototype.set) as <K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
) => Map<K, V>;
export const mapDelete = uncurryThis(Map.prototype.delete) as <K, V>(
  map: Map<K, V>,
  key: K,
) => boolean;
export const mapClear = uncurryThis(Map.prototype.clear) as <K, V>(map: Map<K, V>) => void;
export const mapSize = uncurryThis(
  (Object.getOwnPropertyDescriptor(Map.prototype, 'size') as { get: () => number }).get,
) as <K, V>(map: Map<K, V>) => number;
export const setHas = uncurryThis(Set.prototype.has) as <T>(set: Set<T>, value: T) => boolean;
export const weakSetAdd = uncurryThis(WeakSet.prototype.add) as <T extends object>(
  set: WeakSet<T>,
  value: T,
) => WeakSet<T>;
export const weakSetHas = uncurryThis(WeakSet.prototype.has) as <T extends object>(
  set: WeakSet<T>,
  value: T,
) => boolean;
export const promiseResolve = Promise.resolve.bind(Promise) as (value: unknown) => Promise<unknown>;
export const promiseThen = uncurryThis(Promise.prototype.then) as (
  promise: Promise<unknown>,
  onFulfilled: (value: unknown) => unknown,
  onRejected: (reason: unknown) => unknown,
) => Promise<unknown>;
export const stringSlice = uncurryThis(String.prototype.slice) as (
  text: string,
  start: number,
  end?: number,
) => string;
export const charCodeAt = uncurryThis(String.prototype.charCodeAt) as (
  text: string,
  index: number,
) => number;

/**
 * A property descriptor without a prototype: `defineProperty` reads `get`, `set`, `writable` and
 * friends through the descriptor's prototype chain, so an ordinary literal would pick up an
 * accessor a plugin added to `Object.prototype`.
 */
export function dataDescriptor(value: unknown): PropertyDescriptor {
  return {
    __proto__: null,
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  } as PropertyDescriptor;
}

export function getterDescriptor(get: () => unknown): PropertyDescriptor {
  return { __proto__: null, get, enumerable: true, configurable: true } as PropertyDescriptor;
}

/** Appends to an array the runtime owns, as an own data property. */
export function appendItem<T>(list: T[], item: T): void {
  defineProperty(list, list.length, dataDescriptor(item));
}

/** Sets an own data property, whatever `Object.prototype` holds for that key. */
export function defineData(target: object, key: string, value: unknown): void {
  defineProperty(target, key, dataDescriptor(value));
}

/** `list.includes(value)` for a list of strings, without reading `Array.prototype`. */
export function includesString(list: readonly string[], value: string): boolean {
  for (let index = 0; index < list.length; index += 1) if (list[index] === value) return true;
  return false;
}
