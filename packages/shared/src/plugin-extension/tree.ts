/**
 * Data tree protocol (two.md §5). The tree only contains catalog elements, text and at most one
 * `{ type: 'host' }` node. Callback props travel as `Handle`s; closures never leave the realm.
 *
 * Granularity note: a `RenderTree` is one site instance's output, unlike the block-level
 * `MiniAppContribution`.
 */

import type { ElementName } from './catalog.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Callback reference. `plugin` is stamped by the host; plugins cannot choose it. */
export interface Handle {
  readonly plugin: string;
  readonly handle: number;
}

/** A callback reference exactly as the render tree validator accepts it: no other fields. */
export function isHandle(value: unknown): value is Handle {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof Map || value instanceof Set) return false;
  if (
    'then' in value &&
    typeof value.then === 'function' &&
    'catch' in value &&
    typeof value.catch === 'function'
  )
    return false;
  const { plugin, handle } = value as Partial<Record<string, unknown>>;
  for (const key in value) if (key !== 'plugin' && key !== 'handle') return false;
  return (
    Object.keys(value).every((key) => key === 'plugin' || key === 'handle') &&
    typeof plugin === 'string' &&
    plugin.length > 0 &&
    typeof handle === 'number' &&
    Number.isInteger(handle) &&
    handle >= 0
  );
}

export interface RenderCatalogElement {
  readonly type: ElementName;
  readonly key?: string;
  readonly props: Readonly<Record<string, Json | Handle>>;
  readonly children?: readonly RenderNode[];
}

/** Result of `next(e)`: opaque host default view, replayed from the response's `coreProps`. */
export interface RenderHostNode {
  readonly type: 'host';
}

export type RenderElement = RenderCatalogElement | RenderHostNode;

export type RenderNode = string | RenderElement;

/** What a render hook returns; a top-level Fragment yields a node array. */
export type RenderTree = RenderNode | readonly RenderNode[];

/**
 * Caps can only be relaxed later, never tightened. Text applies to string children,
 * `Markdown.text`, `Code.source` and every other string prop.
 */
export interface TreeLimits {
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly maxBytes: number;
  readonly maxTextLength: number;
  readonly maxHostNodes: number;
}

export const TREE_LIMITS: TreeLimits = Object.freeze({
  maxNodes: 5_000,
  maxDepth: 24,
  maxBytes: 200 * 1024,
  maxTextLength: 10_000,
  maxHostNodes: 1,
});

/**
 * Equality of two values as JSON: object key order is irrelevant and a key holding `undefined`
 * counts as absent. No prototype checks, so values from another realm compare too.
 */
export function jsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right) || (left === 0 && right === 0)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      const leftHas = Object.prototype.hasOwnProperty.call(left, index);
      const rightHas = Object.prototype.hasOwnProperty.call(right, index);
      if (leftHas !== rightHas) return false;
      if (leftHas && !jsonEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = definedKeys(left);
  if (leftKeys.length !== definedKeys(right).length) return false;
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(right, key) &&
      jsonEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
  );
}

function definedKeys(value: object): string[] {
  return Object.keys(value).filter((key) => (value as Record<string, unknown>)[key] !== undefined);
}
