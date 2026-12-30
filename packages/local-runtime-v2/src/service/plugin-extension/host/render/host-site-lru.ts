import type { SiteSpec } from '@mavis/shared/plugin-extension';

import type { Evaluation, StateDep } from './render-registry.js';
import { siteOwnerKindOf } from './site-hooks.js';
import type { PausedLayer } from './site-hooks.js';

const DEFAULT_MAX_EVICTED_HOST_SITES = 4_096;

export interface HostSiteTarget {
  readonly sessionId: string;
  readonly slot: string;
  readonly key: string;
}

export interface EvictedEvaluationView {
  readonly sessionId: string;
  readonly siteKey: string;
  readonly slot: string;
  readonly key: string;
  readonly deps: readonly StateDep[];
  readonly realmKeys: ReadonlySet<string>;
}

export interface HostSiteLruCallbacks {
  readonly evictEvaluation: (siteKey: string) => Evaluation | undefined;
  readonly hasIslands?: (target: HostSiteTarget) => boolean;
  readonly retireSite?: (target: HostSiteTarget) => void;
}

export function emitPublicationInvalidation(
  resident: Evaluation | undefined,
  evicted: HostSiteTarget | undefined,
  emit: (event: {
    readonly type: 'invalidate';
    readonly sessionId: string;
    readonly slot: string;
    readonly key: string;
  }) => void,
): void {
  const target = resident ?? evicted;
  if (target) {
    emit({
      type: 'invalidate',
      sessionId: target.sessionId,
      slot: target.slot,
      key: target.key,
    });
  }
}

export function emitBatchedInvalidations(
  targets: readonly HostSiteTarget[],
  maxDirectPerSession: number,
  emit: (event: {
    readonly type: 'invalidate';
    readonly sessionId: string;
    readonly slot: string;
    readonly key?: string;
  }) => void,
): void {
  const bySession = new Map<string, { readonly slot: string; readonly key: string }[]>();
  for (const target of targets) {
    const list = bySession.get(target.sessionId) ?? [];
    list.push({ slot: target.slot, key: target.key });
    bySession.set(target.sessionId, list);
  }
  for (const [sessionId, items] of bySession) {
    const [first] = items;
    if (first && items.length > maxDirectPerSession) {
      emit({ type: 'invalidate', sessionId, slot: first.slot });
      continue;
    }
    for (const item of items) emit({ type: 'invalidate', sessionId, ...item });
  }
}

interface HostSiteEntry {
  readonly slot: string;
  readonly key: string;
}

interface EvictedHostSite {
  readonly slot: string;
  readonly key: string;
  paused?: readonly PausedLayer[] | undefined;
  depsSeq?: number | undefined;
  deps?: readonly StateDep[] | undefined;
  realmKeys?: ReadonlySet<string> | undefined;
  hasIslands: boolean;
}

/**
 * Tracks per-session MRU order of settled `ownerKind: 'host'` site instances
 * (`maxInstancesPerSession`, default 512) and bounded tombstones (`maxTombstonesPerSession`,
 * default 4,096) for evicted instances.
 *
 * Enrolling at settlement guarantees every concurrent first render delivers its frame before
 * evicting previously settled evaluations. Evicting past 512 frees heavy `Evaluation` JSON trees
 * and releases Worker handle closures immediately (capping live Worker handles at 512), while
 * keeping lightweight dependency metadata (`depsSeq`) and `LiveIsland` routing records until the
 * 4,096-entry tombstone ring overflows.
 */
export class HostSiteLru {
  private readonly pausedSites = new Map<string, readonly PausedLayer[]>();
  private readonly hostLru = new Map<string, Map<string, HostSiteEntry>>();
  private readonly evictedSites = new Map<string, Map<string, EvictedHostSite>>();

  constructor(
    private readonly maxInstancesPerSession: number,
    private readonly callbacks: HostSiteLruCallbacks,
    private readonly maxTombstonesPerSession: number = DEFAULT_MAX_EVICTED_HOST_SITES,
  ) {}

  touch(sessionId: string, site: SiteSpec, siteKey: string, key: string): void {
    if (siteOwnerKindOf(site) !== 'host') return;
    // Single-record invariant: a freshly settled siteKey supersedes any evicted tombstone;
    // any still-live Islands on `siteKey` reconcile in `IslandRegistry.publish` / `retireSite`.
    this.evictedSites.get(sessionId)?.delete(siteKey);
    let sessionLru = this.hostLru.get(sessionId);
    if (!sessionLru) {
      sessionLru = new Map();
      this.hostLru.set(sessionId, sessionLru);
    }
    sessionLru.delete(siteKey);
    sessionLru.set(siteKey, { slot: site.slot, key });
    while (sessionLru.size > this.maxInstancesPerSession) {
      const oldest = sessionLru.entries().next().value;
      if (!oldest) break;
      const [evictedSiteKey, meta] = oldest;
      sessionLru.delete(evictedSiteKey);
      this.evictSite(sessionId, evictedSiteKey, meta.slot, meta.key);
    }
  }

  setPaused(sessionId: string, siteKey: string, layers: readonly PausedLayer[]): void {
    this.evictedSites.get(sessionId)?.delete(siteKey);
    this.pausedSites.set(siteKey, layers);
  }

  clearPaused(sessionId: string, siteKey: string): void {
    this.pausedSites.delete(siteKey);
    const tombstone = this.evictedSites.get(sessionId)?.get(siteKey);
    if (tombstone) {
      tombstone.paused = undefined;
      this.pruneTombstone(sessionId, siteKey, tombstone);
    }
  }

  takePausedForRetry(sessionId: string, siteKey: string): readonly PausedLayer[] {
    const rendered = this.pausedSites.get(siteKey);
    const tombstone = this.evictedSites.get(sessionId)?.get(siteKey);
    const targets = rendered && rendered.length > 0 ? rendered : (tombstone?.paused ?? []);
    this.pausedSites.delete(siteKey);
    if (tombstone) {
      tombstone.paused = undefined;
      this.pruneTombstone(sessionId, siteKey, tombstone);
    }
    return targets;
  }

  /** Publication `renderSeq` of an evicted site whose evaluation has not yet been invalidated. */
  evictedPublicationSeq(sessionId: string, siteKey: string): number | undefined {
    return this.evictedSites.get(sessionId)?.get(siteKey)?.depsSeq;
  }

  /** Consumes an evicted site's uninvalidated publication token (`renderSeq`) for one-shot redraw. */
  takeEvictedPublication(
    sessionId: string,
    siteKey: string,
    renderSeq: number,
  ): HostSiteTarget | undefined {
    const entry = this.evictedSites.get(sessionId)?.get(siteKey);
    if (!entry || entry.depsSeq !== renderSeq) return undefined;
    entry.depsSeq = undefined;
    entry.deps = undefined;
    entry.realmKeys = undefined;
    this.pruneTombstone(sessionId, siteKey, entry);
    return { sessionId, slot: entry.slot, key: entry.key };
  }

  /** Consumes matching dependency tombstones so genuine `ctx.state` / `ctx.ui.invalidate` reach evicted sites. */
  takeEvictedInvalidations(
    match: (entry: EvictedEvaluationView) => boolean,
  ): readonly HostSiteTarget[] {
    const matched: HostSiteTarget[] = [];
    for (const [sessionId, tombstones] of this.evictedSites) {
      for (const [siteKey, entry] of [...tombstones]) {
        if (entry.depsSeq === undefined) continue;
        const view: EvictedEvaluationView = {
          sessionId,
          siteKey,
          slot: entry.slot,
          key: entry.key,
          deps: entry.deps ?? [],
          realmKeys: entry.realmKeys ?? new Set(),
        };
        if (!match(view)) continue;
        entry.depsSeq = undefined;
        entry.deps = undefined;
        entry.realmKeys = undefined;
        this.pruneTombstone(sessionId, siteKey, entry);
        matched.push({ sessionId, slot: entry.slot, key: entry.key });
      }
    }
    return matched;
  }

  deleteSite(sessionId: string, siteKey: string): void {
    this.hostLru.get(sessionId)?.delete(siteKey);
    this.evictedSites.get(sessionId)?.delete(siteKey);
    this.pausedSites.delete(siteKey);
  }

  deleteSession(sessionId: string): void {
    this.hostLru.delete(sessionId);
    this.evictedSites.delete(sessionId);
    for (const siteKey of [...this.pausedSites.keys()]) {
      if (siteKey.startsWith(`${sessionId}\u0000`)) this.pausedSites.delete(siteKey);
    }
  }

  clear(): void {
    this.pausedSites.clear();
    this.hostLru.clear();
    this.evictedSites.clear();
  }

  private evictSite(sessionId: string, siteKey: string, slot: string, key: string): void {
    const evaluation = this.callbacks.evictEvaluation(siteKey);
    const paused = this.pausedSites.get(siteKey);
    const hadPaused = paused !== undefined && paused.length > 0;
    this.pausedSites.delete(siteKey);
    const hasIslands = Boolean(this.callbacks.hasIslands?.({ sessionId, slot, key }));
    if (!hadPaused && !evaluation && !hasIslands) return;
    this.putTombstone(sessionId, siteKey, {
      slot,
      key,
      ...(hadPaused ? { paused } : {}),
      ...(evaluation
        ? {
            depsSeq: evaluation.renderSeq,
            deps: evaluation.deps,
            realmKeys: evaluation.realmKeys,
          }
        : {}),
      hasIslands,
    });
  }

  private putTombstone(sessionId: string, siteKey: string, entry: EvictedHostSite): void {
    let tombstones = this.evictedSites.get(sessionId);
    if (!tombstones) {
      tombstones = new Map();
      this.evictedSites.set(sessionId, tombstones);
    }
    tombstones.delete(siteKey);
    tombstones.set(siteKey, entry);
    while (tombstones.size > this.maxTombstonesPerSession) {
      const oldest = tombstones.entries().next().value;
      if (!oldest) break;
      const [oldestSiteKey, oldestEntry] = oldest;
      tombstones.delete(oldestSiteKey);
      if (oldestEntry.hasIslands) {
        this.callbacks.retireSite?.({
          sessionId,
          slot: oldestEntry.slot,
          key: oldestEntry.key,
        });
      }
    }
  }

  private pruneTombstone(sessionId: string, siteKey: string, entry: EvictedHostSite): void {
    if (!entry.paused && entry.depsSeq === undefined && !entry.hasIslands) {
      this.evictedSites.get(sessionId)?.delete(siteKey);
    }
  }
}
