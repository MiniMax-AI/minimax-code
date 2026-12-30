import { isHandle, jsonEqual } from '@mavis/shared/plugin-extension';
import type { RenderNode, RenderTree } from '@mavis/shared/plugin-extension';

import { callbackProps, handleKey, treeRoots } from './tree-guard.js';

/** A handle in a published tree and the control it is bound to. */
export interface HandleSite {
  readonly plugin: string;
  readonly handle: number;
  /**
   * The keyed control the handle is bound to: the element type, the callback prop and the key
   * chain from the root, where each ancestor and the element itself contribute their `key`, or
   * their child index when they have none. Unset, so no later drawing can be matched to it, when
   * neither the element nor any ancestor has a `key` (a position alone does not say which control
   * the user aimed at), or when the handle or the control occurs more than once in the tree.
   */
  readonly control: string | undefined;
  /**
   * The breaker key of the hook that issued the handle, when one plugin has several hooks in the
   * drawing (an `above-prompt` row and its `above-prompt-list` layer); absent, the plugin's layer.
   */
  readonly breakerKey?: string;
}

/** One root node of an `above-prompt` row that reached the `above-prompt-list` core. */
export interface RowAnchor {
  readonly plugin: string;
  readonly within: number;
  readonly node: RenderNode;
}

export interface HandleSiteOptions {
  /**
   * Ordered row roots of a stacked band, anchored by plugin and position within that plugin's row
   * rather than sibling index, whether the rows sit at the tree root or wrapped inside a list
   * layer's `<Box>`. Rows that appear, disappear or move around a row leave its controls' identity
   * alone.
   */
  readonly rowAnchors?: readonly RowAnchor[];
  /** `plugin\0handle` to the breaker key of the hook that issued it (`HandleSite.breakerKey`). */
  readonly breakerKeys?: ReadonlyMap<string, string>;
}

/**
 * Returns a stateful matcher that maps each node to the first unconsumed matching `RowAnchor`
 * (by reference or `jsonEqual`), consuming each anchor at most once.
 */
export function createRowAnchorMatcher(
  anchors: readonly RowAnchor[] | undefined,
): (node: RenderNode) => RowAnchor | undefined {
  if (!anchors || anchors.length === 0) return () => undefined;
  const consumed = new Set<number>();
  return (node: RenderNode): RowAnchor | undefined => {
    for (let index = 0; index < anchors.length; index += 1) {
      if (consumed.has(index)) continue;
      const candidate = anchors[index];
      if (candidate && (candidate.node === node || jsonEqual(candidate.node, node))) {
        consumed.add(index);
        return candidate;
      }
    }
    return undefined;
  };
}

/**
 * Every handle of a tree on a callback prop, keyed `plugin\0handle`, with the control it is bound
 * to: the drawing a gesture was aimed at, matched against a later one by control.
 */
export function handleSites(
  tree: RenderTree | undefined,
  options: HandleSiteOptions = {},
): Map<string, HandleSite> {
  const sites = new Map<string, HandleSite>();
  const controls = new Map<string, number>();
  const matchAnchor = createRowAnchorMatcher(options.rowAnchors);
  const visit = (node: RenderNode, chain: string, keyed: boolean, inRow: boolean): void => {
    if (typeof node === 'string' || node.type === 'host') return;
    for (const prop of callbackProps(node.type)) {
      const value = node.props[prop];
      if (!isHandle(value)) continue;
      const key = handleKey(value.plugin, value.handle);
      const control =
        keyed && !sites.has(key) ? `${node.type}\u0000${prop}\u0000${chain}` : undefined;
      if (control !== undefined) controls.set(control, (controls.get(control) ?? 0) + 1);
      const breakerKey = options.breakerKeys?.get(key);
      sites.set(key, {
        plugin: value.plugin,
        handle: value.handle,
        control,
        ...(breakerKey === undefined ? {} : { breakerKey }),
      });
    }
    node.children?.forEach((child, index) => {
      const own = keyOf(child);
      const anchor = inRow ? undefined : matchAnchor(child);
      const next = anchor ? anchorSegment(anchor, own) : segment(own, index);
      visit(child, `${chain}/${next}`, keyed || own !== undefined, inRow || anchor !== undefined);
    });
  };
  treeRoots(tree).forEach((root, index) => {
    const own = keyOf(root);
    const anchor = matchAnchor(root);
    if (anchor) {
      visit(root, anchorSegment(anchor, own), own !== undefined, true);
      return;
    }
    visit(root, segment(own, index), own !== undefined, false);
  });
  for (const [key, site] of sites) {
    if (site.control !== undefined && (controls.get(site.control) ?? 0) > 1) {
      sites.set(key, { ...site, control: undefined });
    }
  }
  return sites;
}

function anchorSegment(anchor: RowAnchor, own: string | undefined): string {
  const place = own === undefined ? `:${anchor.within}` : segment(own, anchor.within);
  return `@row:${JSON.stringify(anchor.plugin)}${place}`;
}

function keyOf(node: RenderNode): string | undefined {
  return typeof node === 'string' || node.type === 'host' ? undefined : node.key;
}

/** A keyed level is named by its key, an unkeyed one by its child index. */
function segment(key: string | undefined, index: number): string {
  return key === undefined ? String(index) : `#${JSON.stringify(key)}`;
}
