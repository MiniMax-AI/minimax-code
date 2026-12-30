/**
 * Cap check for a render tree, zod-free so the Worker exit can enforce caps before the tree goes
 * over the wire. Iterative, so hostile depth cannot overflow the stack before it is rejected.
 */

import { TREE_LIMITS } from './tree.js';
import type { TreeLimits } from './tree.js';

export type TreeLimitViolation =
  | { readonly kind: 'nodes'; readonly limit: number }
  | { readonly kind: 'depth'; readonly limit: number }
  | { readonly kind: 'text'; readonly limit: number; readonly length: number }
  | { readonly kind: 'host'; readonly limit: number }
  | { readonly kind: 'bytes'; readonly limit: number; readonly bytes: number }
  | { readonly kind: 'unserializable' };

export function checkRenderTreeLimits(
  tree: unknown,
  limits: TreeLimits = TREE_LIMITS,
): TreeLimitViolation | undefined {
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: tree, depth: 1 },
  ];
  // Allows flattening legitimate nested `children` arrays without counting wrappers as catalog nodes,
  // while stopping cyclic child arrays before `JSON.stringify`. Prop JSON containers use a separate
  // byte-derived step budget (`maxPropSteps`) so valid `<Island props>` payloads never consume `maxNodes`.
  const maxTreeSteps = Math.max(limits.maxNodes * 16, 16);
  const maxPropSteps = Math.max(limits.maxBytes, 256);
  let treeSteps = 0;
  let propSteps = 0;
  let nodes = 0;
  let hosts = 0;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { value, depth } = item;
    if (Array.isArray(value)) {
      treeSteps += 1;
      if (treeSteps > maxTreeSteps) return { kind: 'nodes', limit: limits.maxNodes };
      for (let i = value.length - 1; i >= 0; i -= 1) stack.push({ value: value[i], depth });
      continue;
    }
    nodes += 1;
    treeSteps += 1;
    if (nodes > limits.maxNodes || treeSteps > maxTreeSteps) {
      return { kind: 'nodes', limit: limits.maxNodes };
    }
    if (typeof value === 'string') {
      if (value.length > limits.maxTextLength) {
        return { kind: 'text', limit: limits.maxTextLength, length: value.length };
      }
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    // Shared subtrees are fine; a cycle keeps growing depth until the depth cap rejects it.
    if (depth > limits.maxDepth) return { kind: 'depth', limit: limits.maxDepth };
    const element = value as { type?: unknown; props?: unknown; children?: unknown };
    if (element.type === 'host') {
      hosts += 1;
      if (hosts > limits.maxHostNodes) return { kind: 'host', limit: limits.maxHostNodes };
    }
    if (element.props && typeof element.props === 'object') {
      const result = checkPropValues(element.type, element.props, limits, propSteps, maxPropSteps);
      if (result.violation) return result.violation;
      propSteps = result.steps;
    }
    if (element.children !== undefined) stack.push({ value: element.children, depth: depth + 1 });
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(tree);
  } catch {
    return { kind: 'unserializable' };
  }
  if (serialized === undefined) return { kind: 'unserializable' };
  const bytes = new TextEncoder().encode(serialized).length;
  if (bytes > limits.maxBytes) return { kind: 'bytes', limit: limits.maxBytes, bytes };
  return undefined;
}

/**
 * Every string inside `props` against the text cap (except top-level `Svg.source`, whose own larger
 * cap is part of the prop contract, which the tree validator refuses whole as `invalid-svg` with
 * the reason the author reads; the byte cap still bounds it here), and nested container visits
 * against the iterative depth/step budget so shared or cyclic prop DAGs terminate before
 * `JSON.stringify`.
 */
function checkPropValues(
  type: unknown,
  props: object,
  limits: TreeLimits,
  initialSteps: number,
  maxSteps: number,
): { readonly violation?: TreeLimitViolation; readonly steps: number } {
  if (Array.isArray(props)) return { steps: initialSteps };
  let steps = initialSteps;
  const maxPropDepth = Math.max(limits.maxDepth, 24);
  const propStack: Array<{
    readonly value: unknown;
    readonly depth: number;
    readonly checkText: boolean;
  }> = [];
  for (const [name, prop] of Object.entries(props)) {
    if (type === 'Svg' && name === 'source') continue;
    // `<Island props>` has its own 100k-char JSON budget (`ISLAND_LIMITS.maxPropsChars`); still
    // walk its containers so cyclic or shared-DAG objects terminate before `JSON.stringify`.
    const checkText = !(type === 'Island' && name === 'props');
    propStack.push({ value: prop, depth: 1, checkText });
  }
  for (let item = propStack.pop(); item !== undefined; item = propStack.pop()) {
    steps += 1;
    if (steps > maxSteps) {
      return { violation: { kind: 'bytes', limit: limits.maxBytes, bytes: steps }, steps };
    }
    const { value, depth, checkText } = item;
    if (typeof value === 'string') {
      if (checkText && value.length > limits.maxTextLength) {
        return {
          violation: { kind: 'text', limit: limits.maxTextLength, length: value.length },
          steps,
        };
      }
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    if (depth > maxPropDepth) {
      return { violation: { kind: 'depth', limit: limits.maxDepth }, steps };
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        propStack.push({ value: value[i], depth: depth + 1, checkText });
      }
      continue;
    }
    for (const child of Object.values(value)) {
      propStack.push({ value: child, depth: depth + 1, checkText });
    }
  }
  return { steps };
}
