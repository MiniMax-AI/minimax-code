import type { Json } from '@mavis/shared/plugin-extension';

import { isPlainObject } from './contracts.js';
import { ExtensionServiceError } from './errors.js';

const MAX_DEPTH = 64;

/** Serializes a value that must already be plain JSON; anything else is `ARGUMENT_INVALID`. */
export function toJsonText(value: unknown, what: string): string {
  if (!isJson(value, 0)) {
    throw new ExtensionServiceError('ARGUMENT_INVALID', `${what} must be plain JSON`);
  }
  return JSON.stringify(value);
}

/** `isPlainObject` plus the prototype check: a JSON object the main thread itself built. */
function isJsonObject(value: unknown): value is { readonly [key: string]: Json } {
  if (!isPlainObject(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `value` itself when it is plain JSON, else its JSON round trip; `undefined` when it has none. */
export function asJson(value: unknown): Json | undefined {
  if (isJson(value, 0)) return value as Json;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : (JSON.parse(text) as Json);
  } catch {
    return undefined;
  }
}

function isDenseArray(value: readonly unknown[], depth: number): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index) || !isJson(value[index], depth + 1)) {
      return false;
    }
  }
  return true;
}

function isJson(value: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return isDenseArray(value, depth);
  if (!isJsonObject(value)) return false;
  return Object.values(value).every((item) => isJson(item, depth + 1));
}
