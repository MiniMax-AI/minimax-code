import {
  ELEMENT_CATALOG,
  isElementName,
  isHandle,
  ISLAND_LIMITS,
  jsonEqual,
} from '@mavis/shared/plugin-extension';
import type {
  Handle,
  RenderCatalogElement,
  RenderNode,
  RenderTree,
  SiteSpec,
} from '@mavis/shared/plugin-extension';

/**
 * Tree checks shared by the Worker exit and the main-thread fold (two.md §5). Handles only live on
 * catalog callback props; anything wrong with one subtree replaces only that subtree.
 */

export function errorPlaceholder(
  pluginId: string | undefined,
  reason: string,
): RenderCatalogElement {
  const owner = pluginId ? `${pluginId}: ` : '';
  return {
    type: 'Text',
    props: { tone: 'danger', size: 'sm' },
    children: [`${owner}${reason}`.slice(0, 500)],
  };
}

export function handleKey(plugin: string, handle: number): string {
  return `${plugin}\u0000${handle}`;
}

/** What makes an `<Island>` the one a plugin drew: an outer layer may restyle it, never re-aim it. */
export interface IslandIdentity {
  readonly plugin: string;
  readonly key: string;
  readonly module: string;
}

/** `module` of an Island the host refused; it never names a surface module. */
export const FORGED_ISLAND_MODULE = '__forged__';

function islandKeyOf(identity: IslandIdentity): string {
  return JSON.stringify([identity.plugin, identity.key, identity.module]);
}

/** The identity of an `<Island>` node, or `undefined` for any other node. */
export function islandIdentity(node: RenderNode): IslandIdentity | undefined {
  if (typeof node === 'string' || node.type !== 'Island') return undefined;
  const { plugin, module } = node.props;
  return {
    plugin: typeof plugin === 'string' ? plugin : '',
    key: node.key ?? '',
    module: typeof module === 'string' ? module : '',
  };
}

/**
 * A schema-valid Island standing where one was refused: it carries no `incarnation`, so it never
 * mounts and the renderer draws a placeholder in its place.
 */
export function forgedIsland(pluginId: string, key: string | undefined): RenderCatalogElement {
  const safeKey =
    key !== undefined && key.length >= 1 && key.length <= ISLAND_LIMITS.maxKeyLength
      ? key
      : 'invalid';
  return {
    type: 'Island',
    key: safeKey,
    props: { plugin: pluginId, module: FORGED_ISLAND_MODULE },
  };
}

/** Identity occurrence counts of every Island in a tree. */
export function collectIslands(tree: RenderTree | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  visitNodes(tree, (node) => {
    const identity = islandIdentity(node);
    if (!identity) return;
    const key = islandKeyOf(identity);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  return counts;
}

/** True when the tree has an `<Island>` anywhere. */
export function hasIsland(tree: RenderTree | undefined): boolean {
  let found = false;
  visitNodes(tree, (node) => {
    if (typeof node !== 'string' && node.type === 'Island') found = true;
  });
  return found;
}

function visitNodes(tree: RenderTree | undefined, visit: (node: RenderNode) => void): void {
  const stack = [...treeRoots(tree)];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    visit(node);
    if (typeof node !== 'string' && node.type !== 'host' && node.children) {
      stack.push(...node.children);
    }
  }
}

export function callbackProps(type: unknown): readonly string[] {
  return isElementName(type) ? ELEMENT_CATALOG[type].callbacks : [];
}

export function treeRoots(tree: RenderTree | undefined): readonly RenderNode[] {
  if (tree === undefined) return [];
  return Array.isArray(tree) ? (tree as readonly RenderNode[]) : [tree as RenderNode];
}

function elementHandles(node: RenderCatalogElement): Handle[] {
  const handles: Handle[] = [];
  for (const prop of callbackProps(node.type)) {
    const value = node.props[prop];
    if (isHandle(value)) handles.push(value);
  }
  return handles;
}

/** `plugin\0handle` occurrence counts of every handle on a callback prop. */
export function collectHandles(tree: RenderTree | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  const stack = [...treeRoots(tree)];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (typeof node === 'string' || node.type === 'host') continue;
    for (const handle of elementHandles(node)) {
      const key = handleKey(handle.plugin, handle.handle);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (node.children) stack.push(...node.children);
  }
  return counts;
}

export interface GuardedTree {
  readonly tree: RenderTree;
  /** Subtrees replaced because they carried a handle this layer could not have issued. */
  readonly forged: number;
  /** Islands replaced because this layer neither drew them nor got them from `next`. */
  readonly forgedIslands: number;
}

interface GuardForeignHandles {
  readonly allowed?: ReadonlyMap<string, number>;
  /** Island identity counts of the `next` result (`collectIslands`). */
  readonly allowedIslands?: ReadonlyMap<string, number>;
  /** The Islands this layer's realm built in this call. */
  readonly ownIslands?: readonly IslandIdentity[];
  /**
   * When true (`above-prompt-list`), each handle from `next` may appear at most as many times as
   * it appeared in `next`. When false (default, `pane` / `backdrop`), any handle present in
   * `allowed` may be referenced without a multiplicity cap.
   */
  readonly consumeOncePerCount?: boolean;
}

interface GuardScope {
  readonly plugin: string;
  readonly own: ReadonlySet<number>;
  readonly remainingForeign: Map<string, number>;
  readonly ownIslands: ReadonlySet<string>;
  readonly remainingIslands: Map<string, number>;
  readonly consumeForeignOncePerCount: boolean;
  forged: number;
  forgedIslands: number;
}

/**
 * An Island this layer built, or one of `next`'s with the same `(plugin, key, module)`: an outer
 * layer may change its `props`, `width`, `height` and `grow`. On `above-prompt-list` each one from
 * `next` is claimed at most as many times as `next` had it.
 */
function claimIsland(identity: IslandIdentity, scope: GuardScope): boolean {
  const key = islandKeyOf(identity);
  if (identity.plugin === scope.plugin && scope.ownIslands.has(key)) return true;
  const left = scope.remainingIslands.get(key) ?? 0;
  if (left <= 0) return false;
  if (!scope.consumeForeignOncePerCount) return true;
  if (left === 1) scope.remainingIslands.delete(key);
  else scope.remainingIslands.set(key, left - 1);
  return true;
}

function isOwnHandle(handle: Handle, scope: GuardScope): boolean {
  return handle.plugin === scope.plugin && scope.own.has(handle.handle);
}

/**
 * A handle this layer issued in this call (which it may reference more than once), or one that
 * came unchanged from its `next` result (which may be its own plugin's too, such as its
 * `above-prompt` row under its `above-prompt-list` layer). When `consumeForeignOncePerCount` is
 * enabled (`above-prompt-list`), each `next` handle may appear at most as many times as it
 * appeared in `next`.
 */
function claimHandles(handles: readonly Handle[], scope: GuardScope): boolean {
  if (!scope.consumeForeignOncePerCount) {
    return handles.every(
      (handle) =>
        isOwnHandle(handle, scope) ||
        (scope.remainingForeign.get(handleKey(handle.plugin, handle.handle)) ?? 0) > 0,
    );
  }
  return consumeForeignHandles(handles, scope);
}

function consumeForeignHandles(handles: readonly Handle[], scope: GuardScope): boolean {
  const claimedForeign = new Map<string, number>();
  for (const handle of handles) {
    if (isOwnHandle(handle, scope)) continue;
    const key = handleKey(handle.plugin, handle.handle);
    const needed = (claimedForeign.get(key) ?? 0) + 1;
    if ((scope.remainingForeign.get(key) ?? 0) < needed) return false;
    claimedForeign.set(key, needed);
  }
  for (const [key, count] of claimedForeign) {
    const left = (scope.remainingForeign.get(key) ?? 0) - count;
    if (left <= 0) scope.remainingForeign.delete(key);
    else scope.remainingForeign.set(key, left);
  }
  return true;
}

function guardNode(node: RenderNode, scope: GuardScope): RenderNode {
  if (typeof node === 'string' || node.type === 'host') return node;
  const island = islandIdentity(node);
  if (island) {
    if (claimIsland(island, scope)) return node;
    scope.forgedIslands += 1;
    return forgedIsland(scope.plugin, node.key);
  }
  if (!claimHandles(elementHandles(node), scope)) {
    scope.forged += 1;
    return errorPlaceholder(scope.plugin, 'forged handle');
  }
  if (!node.children) return node;
  return { ...node, children: node.children.map((child) => guardNode(child, scope)) };
}

/**
 * Stamps a layer's output: a handle must be one the realm registered in this call (`own`), or come
 * unchanged from this layer's `next` result (`foreign.allowed`). Violations fall back per subtree.
 */
export function guardLayerTree(
  tree: RenderTree,
  plugin: string,
  own: ReadonlySet<number>,
  foreign: GuardForeignHandles = {},
): GuardedTree {
  const scope: GuardScope = {
    plugin,
    own,
    remainingForeign: new Map(foreign.allowed),
    ownIslands: new Set((foreign.ownIslands ?? []).map(islandKeyOf)),
    remainingIslands: new Map(foreign.allowedIslands),
    consumeForeignOncePerCount: foreign.consumeOncePerCount ?? false,
    forged: 0,
    forgedIslands: 0,
  };
  const guarded = Array.isArray(tree)
    ? (tree as readonly RenderNode[]).map((node) => guardNode(node, scope))
    : guardNode(tree as RenderNode, scope);
  return { tree: guarded, forged: scope.forged, forgedIslands: scope.forgedIslands };
}

const HOST_CORE: RenderTree = Object.freeze({ type: 'host' });
const NO_CORE: RenderTree = Object.freeze([]);

/**
 * What the chain end (the last layer's `next()`) yields on a site: the host view node where the
 * host has a default view (`coreKind: 'hostDefault'`), nothing (an empty fragment) where it has
 * none, so a drawing that keeps `await next()` never carries a host node the site cannot show.
 */
export function siteCore(site: Pick<SiteSpec, 'coreKind'>): RenderTree {
  return site.coreKind === 'hostDefault' ? HOST_CORE : NO_CORE;
}

/** True when every layer passed through to the chain end: the tree is exactly the site's core. */
export function isCoreOnly(tree: RenderTree, core: RenderTree): boolean {
  return jsonEqual(treeRoots(tree), treeRoots(core));
}

/** True when `tree` contains at least one `{ type: 'host' }` node. */
export function hasHostNode(tree: RenderTree): boolean {
  const stack = [...treeRoots(tree)];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (typeof node === 'string') continue;
    if (node.type === 'host') return true;
    if (node.children) stack.push(...node.children);
  }
  return false;
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
