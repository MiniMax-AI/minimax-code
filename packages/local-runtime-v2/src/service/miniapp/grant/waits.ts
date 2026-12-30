import type { MiniAppPermissionId } from '@mavis/shared/miniapp-surface';

import { MAX_PENDING } from '../process/host-connector/host-connector-wire.js';
import type {
  MiniAppGrantChange,
  MiniAppGrants,
  MiniAppGrantWaitContext,
  MiniAppGrantWaits,
} from './contracts.js';

/**
 * Calls one Mini App may have waiting for the user, page and backend together. The same bound as
 * a backend's ordinary request lane: a waiting backend request leaves that lane, so without this
 * bound a backend could pile up requests without limit.
 * @internal Exported only for focused tests.
 */
export const MINIAPP_GRANT_WAIT_LIMIT = MAX_PENDING;

const ENDED_GENERATION_MEMORY = 256;

const pendingGrants = new WeakMap<Error, readonly MiniAppPermissionId[]>();

/** Marks an error that refused a call only because the user has not chosen yet. */
export function markPendingGrants<E extends Error>(
  error: E,
  permissions: readonly MiniAppPermissionId[],
): E {
  pendingGrants.set(error, [...permissions]);
  return error;
}

export function pendingGrantsOf(error: unknown): readonly MiniAppPermissionId[] | undefined {
  const permissions = error instanceof Error ? pendingGrants.get(error) : undefined;
  return permissions?.length ? permissions : undefined;
}

/**
 * Whether a call that ended unanswered for want of a grant ended because its caller cancelled it,
 * while its generation could still serve it. Then the caller hears its cancel; any other
 * unanswered wait (nobody can be asked, the generation ended, the account changed, the bound)
 * reports `APPROVAL_REQUIRED`. Neither was dispatched.
 */
export function cancelledWhileWaiting(
  error: unknown,
  signal: AbortSignal | undefined,
  generationOpen: boolean,
): boolean {
  return pendingGrantsOf(error) !== undefined && signal?.aborted === true && generationOpen;
}

interface Waiter {
  readonly context: MiniAppGrantWaitContext;
  readonly permissions: ReadonlySet<MiniAppPermissionId>;
  readonly end: (result: 'changed' | 'unavailable') => void;
}

export function createMiniAppGrantWaits(options: {
  readonly grants: Pick<MiniAppGrants, 'judge' | 'subscribe'>;
}): MiniAppGrantWaits {
  const { grants } = options;
  /** Per Mini App, page and backend waits together. */
  const waiters = new Map<string, Set<Waiter>>();
  /** Mini Apps with a tab that is not sleeping, or a page being opened, in the latest snapshot. */
  let openPages = new Set<string>();
  /**
   * Generations recently ended: a call of one never starts waiting, even if it fails late.
   * Insertion-ordered; the oldest is forgotten past `ENDED_GENERATION_MEMORY` (a call of a
   * generation that old is refused as out of date before it can be told to wait).
   */
  const endedGenerations = new Set<string>();
  const generationKey = (pluginId: string, processGeneration: string) =>
    JSON.stringify([pluginId, processGeneration]);
  let closed = false;
  const requested = createRequestedPermissions(() => closed);

  const endWhere = (
    pluginId: string | undefined,
    matches: (waiter: Waiter) => boolean,
    result: 'changed' | 'unavailable',
  ) => {
    // One sweep may end many waits; each Mini App whose requested set changed is told once.
    requested.batch(() => {
      const groups = pluginId === undefined ? [...waiters.values()] : [waiters.get(pluginId)];
      for (const group of groups) {
        for (const waiter of [...(group ?? [])]) if (matches(waiter)) waiter.end(result);
      }
    });
  };

  const onChange = (change: MiniAppGrantChange) => {
    if (change.kind === 'reset') {
      // This-run grants of one Mini App ending cannot settle a wait: what it awaits is undecided.
      if (change.pluginId === undefined) endWhere(undefined, () => true, 'unavailable');
      return;
    }
    // A per-tool decision never settles the permission itself; `ask` is what the wait already met.
    if (change.resource !== undefined || change.state === 'ask') return;
    endWhere(change.pluginId, (waiter) => waiter.permissions.has(change.permission), 'changed');
  };
  const unsubscribe = grants.subscribe(onChange);

  const wait: MiniAppGrantWaits['wait'] = (context, permissions) => {
    const { pluginId } = context;
    if (
      closed ||
      context.signal?.aborted ||
      endedGenerations.has(generationKey(pluginId, context.processGeneration))
    ) {
      return Promise.resolve('unavailable');
    }
    // Every id was undecided when the attempt failed. A change since then was published before
    // this wait could hear it, so judge again rather than wait for a notification already gone.
    if (!permissions.every((permission) => grants.judge(pluginId, permission) === 'ask')) {
      return Promise.resolve('changed');
    }
    if (context.origin === 'process' && !openPages.has(pluginId)) {
      return Promise.resolve('unavailable');
    }
    const group = waiters.get(pluginId) ?? new Set<Waiter>();
    if (group.size >= MINIAPP_GRANT_WAIT_LIMIT) return Promise.resolve('unavailable');
    waiters.set(pluginId, group);
    return new Promise((resolve) => {
      const onAbort = () => waiter.end('unavailable');
      const waiter: Waiter = {
        context,
        permissions: new Set(permissions),
        // Every way a wait ends comes through here, so the requested set follows it exactly.
        end(result) {
          if (!group.delete(waiter)) return;
          if (group.size === 0 && waiters.get(pluginId) === group) waiters.delete(pluginId);
          context.signal?.removeEventListener('abort', onAbort);
          requested.remove(pluginId, waiter.permissions);
          context.onWaiting?.(false);
          resolve(result);
        },
      };
      group.add(waiter);
      context.signal?.addEventListener('abort', onAbort, { once: true });
      requested.add(pluginId, waiter.permissions);
      context.onWaiting?.(true);
    });
  };

  return {
    wait,
    requested: (pluginId) => requested.of(pluginId),
    subscribeRequested: (listener) => requested.subscribe(listener),
    async run(context, attempt) {
      for (;;) {
        try {
          return await attempt();
        } catch (error) {
          const pending = pendingGrantsOf(error);
          if (!pending || (await wait(context, pending)) === 'unavailable') throw error;
          // An abort that lands as the wait is released (from `onWaiting(false)` on) still wins.
          if (context.signal?.aborted) throw error;
        }
      }
    },
    endGeneration(pluginId, processGeneration) {
      const key = generationKey(pluginId, processGeneration);
      endedGenerations.delete(key);
      endedGenerations.add(key);
      if (endedGenerations.size > ENDED_GENERATION_MEMORY) {
        const oldest = endedGenerations.values().next();
        if (!oldest.done) endedGenerations.delete(oldest.value);
      }
      endWhere(
        pluginId,
        (waiter) => waiter.context.processGeneration === processGeneration,
        'unavailable',
      );
    },
    reportPages(snapshot) {
      openPages = new Set([
        ...snapshot.tabs.filter((tab) => tab.state !== 'sleeping').map((tab) => tab.pluginId),
        ...(snapshot.opening ?? []),
      ]);
      for (const pluginId of [...waiters.keys()]) {
        if (openPages.has(pluginId)) continue;
        endWhere(pluginId, (waiter) => waiter.context.origin === 'process', 'unavailable');
      }
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      endWhere(undefined, () => true, 'unavailable');
      requested.clearListeners();
    },
  };
}

/**
 * How many waiting calls of each Mini App wait on each permission, and who hears when a Mini
 * App's set of awaited permissions changes. Changes made inside `batch` are told once per Mini
 * App when the batch ends; outside it, at once. A listener that throws disturbs nothing.
 */
function createRequestedPermissions(silenced: () => boolean) {
  const counts = new Map<string, Map<MiniAppPermissionId, number>>();
  const listeners = new Set<(pluginId: string) => void>();
  let pending: Set<string> | undefined;

  const tell = (pluginId: string) => {
    if (silenced()) return;
    for (const listener of [...listeners]) {
      try {
        listener(pluginId);
      } catch {
        // A listener reports its own failure; the wait that changed the set goes on regardless.
      }
    }
  };
  const changed = (pluginId: string) => {
    if (pending) pending.add(pluginId);
    else tell(pluginId);
  };

  return {
    add(pluginId: string, permissions: ReadonlySet<MiniAppPermissionId>): void {
      const perPlugin = counts.get(pluginId) ?? new Map<MiniAppPermissionId, number>();
      counts.set(pluginId, perPlugin);
      let grew = false;
      for (const permission of permissions) {
        const count = perPlugin.get(permission) ?? 0;
        perPlugin.set(permission, count + 1);
        if (count === 0) grew = true;
      }
      if (grew) changed(pluginId);
    },
    remove(pluginId: string, permissions: ReadonlySet<MiniAppPermissionId>): void {
      const perPlugin = counts.get(pluginId);
      if (!perPlugin) return;
      let shrank = false;
      for (const permission of permissions) {
        const count = perPlugin.get(permission) ?? 0;
        if (count <= 1) {
          if (perPlugin.delete(permission)) shrank = true;
        } else {
          perPlugin.set(permission, count - 1);
        }
      }
      if (perPlugin.size === 0) counts.delete(pluginId);
      if (shrank) changed(pluginId);
    },
    of(pluginId: string): ReadonlySet<MiniAppPermissionId> {
      return new Set(counts.get(pluginId)?.keys() ?? []);
    },
    subscribe(listener: (pluginId: string) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    batch(run: () => void): void {
      if (pending) {
        run();
        return;
      }
      const outer = new Set<string>();
      pending = outer;
      try {
        run();
      } finally {
        pending = undefined;
        for (const pluginId of outer) tell(pluginId);
      }
    },
    clearListeners(): void {
      listeners.clear();
    },
  };
}
