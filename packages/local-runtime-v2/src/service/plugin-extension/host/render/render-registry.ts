import { randomUUID } from 'node:crypto';

import { handleKey } from './tree-guard.js';
import type { HandleSite } from './handle-sites.js';
import type {
  ExtensionTier,
  HostClock,
  HostErrorResponse,
  HostRenderResponse,
} from '../contracts.js';

/**
 * Per-site bookkeeping on the main thread (two.md §5, §7): view leases, issued `renderSeq`s with
 * their handle sets, the `applied` / TTL hand-over of old handles, and `RenderEvaluation` reuse.
 */

export function siteKeyOf(sessionId: string, slot: string, key: string): string {
  return `${sessionId}\u0000${slot}\u0000${key}`;
}

export interface IssuedLayer {
  readonly realmKey: string;
  readonly pluginId: string;
  readonly tier: ExtensionTier;
  readonly breakerKey: string;
}

export interface IssuedRender {
  readonly sessionId: string;
  readonly slot: string;
  readonly key: string;
  readonly siteKey: string;
  /** Every handle in the final tree, keyed `plugin\0handle`, with the control it is bound to. */
  readonly handles: ReadonlyMap<string, HandleSite>;
  readonly layers: ReadonlyMap<string, IssuedLayer>;
}

export interface StateDep {
  readonly pluginId: string;
  readonly key: string;
  readonly version: number | undefined;
}

/** two.md §0 `RenderEvaluation`. */
export interface Evaluation {
  readonly sessionId: string;
  readonly siteKey: string;
  readonly slot: string;
  readonly key: string;
  readonly renderSeq: number;
  readonly propsVersion: number;
  /** Layer revisions joined, standing in for `artifactDigest` across a chain. */
  readonly composite: string;
  readonly deps: readonly StateDep[];
  readonly realmKeys: ReadonlySet<string>;
  readonly response: HostRenderResponse;
}

interface SiteSeqs {
  current?: number;
  readonly superseded: Map<number, unknown>;
  /** Replaced renders whose handles are released, oldest first, kept to place a late gesture. */
  readonly replaced: number[];
}

/**
 * Replaced renders remembered per site: a gesture aimed at one reaches the same control in the
 * current render. Only their handle maps are kept; the realm already let the callbacks go.
 */
const REPLACED_PER_SITE = 8;

/** A bound handle a gesture runs, and the render that issued it. */
export interface GestureTarget {
  readonly renderSeq: number;
  readonly handle: number;
  readonly record: IssuedRender;
}

/** Where a gesture's `renderSeq` points: a render whose handles are bound, or one replaced since. */
export interface IssuedLookup {
  readonly record: IssuedRender;
  readonly bound: boolean;
}

export type LeaseClaim = number | 'invalid' | 'held';

interface PendingLeaseClaim {
  readonly lease: string;
  readonly claimId: number;
}

export class RenderRegistry {
  private readonly leases = new Map<string, string>();
  /** Settled mount owners (`commitClaim`), retained until `releaseLease`, `evictSite`, or `dropSession`. */
  private readonly holders = new Map<string, string>();
  /** Active in-flight render owners (`claim`), keyed by monotonic per-request `claimId`. */
  private readonly pendingClaims = new Map<string, PendingLeaseClaim>();
  private readonly issued = new Map<number, IssuedRender>();
  private readonly replaced = new Map<number, IssuedRender>();
  private readonly sites = new Map<string, SiteSeqs>();
  private readonly evaluations = new Map<string, Evaluation>();
  private seq = 0;
  private claimSeq = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly clock: HostClock,
    private readonly release: (record: IssuedRender, renderSeq: number) => void,
  ) {}

  /**
   * Next `renderSeq`: a realm binds handles per `renderSeq` across sessions, so the numbers never
   * repeat.
   */
  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  issueLease(sessionId: string): string {
    const lease = `lease_${randomUUID()}`;
    this.leases.set(lease, sessionId);
    return lease;
  }

  releaseLease(lease: string): void {
    this.leases.delete(lease);
    for (const [siteKey, holder] of this.holders) {
      if (holder === lease) this.holders.delete(siteKey);
    }
    for (const [siteKey, pending] of this.pendingClaims) {
      if (pending.lease === lease) this.pendingClaims.delete(siteKey);
    }
  }

  /** Reserves a per-request `claimId` for an incoming render without mutating settled `holders` yet. */
  claim(siteKey: string, sessionId: string, lease: string): LeaseClaim {
    if (this.leases.get(lease) !== sessionId) return 'invalid';
    const holder = this.holders.get(siteKey);
    if (holder !== undefined && holder !== lease) return 'held';
    const pending = this.pendingClaims.get(siteKey);
    if (pending !== undefined && pending.lease !== lease) return 'held';
    const claimId = ++this.claimSeq;
    this.pendingClaims.set(siteKey, { lease, claimId });
    return claimId;
  }

  /** Promotes the pending render's lease to settled mount owner iff `claimId` is still live. */
  commitClaim(siteKey: string, claimId: number): boolean {
    const pending = this.pendingClaims.get(siteKey);
    if (!pending || pending.claimId !== claimId || !this.leases.has(pending.lease)) return false;
    const holder = this.holders.get(siteKey);
    if (holder !== undefined && holder !== pending.lease) return false;
    this.holders.set(siteKey, pending.lease);
    this.pendingClaims.delete(siteKey);
    return true;
  }

  clearPendingClaim(siteKey: string, claimId: number): void {
    if (this.pendingClaims.get(siteKey)?.claimId === claimId) this.pendingClaims.delete(siteKey);
  }

  holdsPending(siteKey: string, claimId: number): boolean {
    const pending = this.pendingClaims.get(siteKey);
    return pending !== undefined && pending.claimId === claimId && this.leases.has(pending.lease);
  }

  lookup(renderSeq: number): IssuedLookup | undefined {
    const record = this.issued.get(renderSeq);
    if (record) return { record, bound: true };
    const replaced = this.replaced.get(renderSeq);
    return replaced ? { record: replaced, bound: false } : undefined;
  }

  /**
   * The handle of `plugin`'s control in the site's current render that `handle` of a replaced
   * render was bound to: the same keyed control (element type, callback prop and key chain), found
   * exactly once, drawn by the same plugin revision and issued by the same hook.
   */
  sameControl(replaced: IssuedRender, plugin: string, handle: number): GestureTarget | undefined {
    const aimed = replaced.handles.get(handleKey(plugin, handle));
    const control = aimed?.control;
    const renderSeq = this.sites.get(replaced.siteKey)?.current;
    const record = renderSeq === undefined ? undefined : this.issued.get(renderSeq);
    if (control === undefined || renderSeq === undefined || !record) return undefined;
    if (record.layers.get(plugin)?.realmKey !== replaced.layers.get(plugin)?.realmKey) {
      return undefined;
    }
    const matches = [...record.handles.values()].filter(
      (site) =>
        site.plugin === plugin && site.control === control && site.breakerKey === aimed?.breakerKey,
    );
    const [match] = matches;
    return matches.length === 1 && match ? { renderSeq, handle: match.handle, record } : undefined;
  }

  /** New handles go live; the previous render's stay valid until `applied` or the TTL. */
  publish(renderSeq: number, record: IssuedRender): void {
    this.issued.set(renderSeq, record);
    const site = this.siteSeqs(record.siteKey);
    if (site.current !== undefined) {
      const previous = site.current;
      site.superseded.set(
        previous,
        this.clock.setTimeout(() => this.expire(previous, true), this.ttlMs),
      );
    }
    site.current = renderSeq;
  }

  applied(siteKey: string, renderSeq: number): void {
    const record = this.issued.get(renderSeq);
    if (!record || record.siteKey !== siteKey) return;
    const site = this.sites.get(siteKey);
    for (const older of [...(site?.superseded.keys() ?? [])]) {
      if (older < renderSeq) this.expire(older, true);
    }
  }

  /**
   * Releases a render's handles. One a newer render replaced (`applied` or the TTL) stays known
   * as `replaced`; one dropped for any other reason (retired revision, lost Worker, deleted
   * session) is forgotten, so nothing finds a control for it.
   */
  private expire(renderSeq: number, replaced = false): void {
    const record = this.issued.get(renderSeq);
    if (!record) return;
    this.issued.delete(renderSeq);
    const site = this.sites.get(record.siteKey);
    if (site) {
      this.clock.clearTimeout(site.superseded.get(renderSeq));
      site.superseded.delete(renderSeq);
      if (site.current === renderSeq) site.current = undefined;
      if (replaced) this.rememberReplaced(site, renderSeq, record);
      if (site.current === undefined && site.superseded.size === 0) {
        for (const seq of site.replaced) this.replaced.delete(seq);
        this.sites.delete(record.siteKey);
      }
    }
    this.release(record, renderSeq);
  }

  private rememberReplaced(site: SiteSeqs, renderSeq: number, record: IssuedRender): void {
    this.replaced.set(renderSeq, record);
    site.replaced.push(renderSeq);
    while (site.replaced.length > REPLACED_PER_SITE) {
      const oldest = site.replaced.shift();
      if (oldest !== undefined) this.replaced.delete(oldest);
    }
  }

  expireWhere(match: (record: IssuedRender) => boolean): void {
    for (const [renderSeq, record] of [...this.issued]) if (match(record)) this.expire(renderSeq);
    for (const [renderSeq, record] of [...this.replaced]) {
      if (!match(record)) continue;
      this.replaced.delete(renderSeq);
      const site = this.sites.get(record.siteKey);
      const index = site?.replaced.indexOf(renderSeq) ?? -1;
      if (index >= 0) site?.replaced.splice(index, 1);
    }
  }

  evaluation(siteKey: string): Evaluation | undefined {
    return this.evaluations.get(siteKey);
  }

  remember(evaluation: Evaluation): void {
    this.evaluations.set(evaluation.siteKey, evaluation);
  }

  /** Drops matching evaluations and returns them so callers can emit `invalidate`. */
  forget(match: (evaluation: Evaluation) => boolean): Evaluation[] {
    const dropped = [...this.evaluations.values()].filter(match);
    for (const evaluation of dropped) this.evaluations.delete(evaluation.siteKey);
    return dropped;
  }

  /** Drops cached evaluation and live handles for `siteKey`, keeping any settled `holders` entry. */
  dropSiteFrame(siteKey: string): Evaluation | undefined {
    const evaluation = this.evaluations.get(siteKey);
    this.evaluations.delete(siteKey);
    this.expireWhere((record) => record.siteKey === siteKey);
    return evaluation;
  }

  /** Evicts settled state and mount ownership for `siteKey`; optionally revokes `pendingClaims` on retirement. */
  evictSite(siteKey: string, clearPending = false): Evaluation | undefined {
    this.holders.delete(siteKey);
    if (clearPending) this.pendingClaims.delete(siteKey);
    return this.dropSiteFrame(siteKey);
  }

  dropSession(sessionId: string): void {
    this.expireWhere((record) => record.sessionId === sessionId);
    this.forget((evaluation) => evaluation.sessionId === sessionId);
    for (const [lease, owner] of [...this.leases])
      if (owner === sessionId) this.releaseLease(lease);
  }

  close(): void {
    this.expireWhere(() => true);
    this.evaluations.clear();
    this.holders.clear();
    this.pendingClaims.clear();
    this.leases.clear();
  }

  private siteSeqs(siteKey: string): SiteSeqs {
    let site = this.sites.get(siteKey);
    if (!site) {
      site = { superseded: new Map(), replaced: [] };
      this.sites.set(siteKey, site);
    }
    return site;
  }
}

interface GestureQueue {
  running: boolean;
  readonly waiting: Array<() => Promise<void>>;
}

/**
 * Gestures per `(sessionId, pluginId)` run in order and never drop silently: past the capacity the
 * caller gets `GESTURE_QUEUE_FULL` (two.md §7 配额与队列).
 */
export class GestureQueues {
  private readonly queues = new Map<string, GestureQueue>();
  private readonly jobs = new WeakSet<Promise<void>>();

  constructor(private readonly capacity: number) {}

  enqueue<T>(
    sessionId: string,
    pluginId: string,
    task: () => Promise<T>,
  ): Promise<T | HostErrorResponse> {
    const key = `${sessionId}\u0000${pluginId}`;
    let queue = this.queues.get(key);
    if (!queue) {
      queue = { running: false, waiting: [] };
      this.queues.set(key, queue);
    }
    if (queue.waiting.length + (queue.running ? 1 : 0) >= this.capacity) {
      return Promise.resolve({
        kind: 'error',
        code: 'GESTURE_QUEUE_FULL',
        message: 'Too many pending gestures for this plugin; try again shortly',
      });
    }
    const target = queue;
    return new Promise<T | HostErrorResponse>((resolve, reject) => {
      target.waiting.push(async () => {
        try {
          resolve(await task());
        } catch (error) {
          reject(error);
        }
      });
      this.pump(key, target);
    });
  }

  dropSession(sessionId: string): void {
    for (const key of [...this.queues.keys()]) {
      if (key.startsWith(`${sessionId}\u0000`)) this.queues.delete(key);
    }
  }

  private pump(key: string, queue: GestureQueue): void {
    if (queue.running) return;
    const job = queue.waiting.shift();
    if (!job) {
      if (this.queues.get(key) === queue) this.queues.delete(key);
      return;
    }
    queue.running = true;
    this.jobs.add(this.run(key, queue, job));
  }

  private async run(key: string, queue: GestureQueue, job: () => Promise<void>): Promise<void> {
    try {
      await job();
    } finally {
      queue.running = false;
      this.pump(key, queue);
    }
  }
}
