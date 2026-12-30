import type { Json } from '@mavis/shared/plugin-extension';

import { logger } from '../../../infra/logging/logger.js';
import { settleInBackground } from '../../../infra/async/settle.js';
import type { ExtensionInvocationTable, ExtensionOrigin, StoreLimits } from '../contracts.js';
import {
  ExtensionKvStore,
  type StoreChangeRecord,
  type StoreView,
} from '../storage/extension-store.js';
import type { CallBoundary } from './call-boundary.js';

interface StoreSubscription {
  readonly origin: ExtensionOrigin;
  readonly handle: number;
}

/**
 * The one place an activation's store is chosen: a preview reads and writes its session
 * overlay, any other tier the installed data.
 */
function storeViewOf(origin: ExtensionOrigin): StoreView {
  return origin.tier === 'preview'
    ? { pluginId: origin.pluginId, overlaySessionId: origin.sessionId }
    : { pluginId: origin.pluginId };
}

/** `ctx.store`: namespace and view come from the host-stamped origin, never from arguments. */
export class ExtensionStoreService {
  readonly kv: ExtensionKvStore;
  private readonly subscriptions = new Map<number, StoreSubscription>();
  private nextSubscriptionId = 0;

  constructor(
    private readonly boundary: CallBoundary,
    private readonly invocations: ExtensionInvocationTable,
    options: { readonly root: string; readonly limits?: StoreLimits },
  ) {
    this.kv = new ExtensionKvStore(options.root, {
      ...(options.limits ? { limits: options.limits } : {}),
      onChange: (change) => settleInBackground(this.fanOut(change)),
    });
  }

  async get(callId: string, key: string): Promise<Json | undefined> {
    return this.boundary.run({ callId, domain: 'store', method: 'get' }, async (invocation) =>
      this.kv.get(storeViewOf(invocation.origin), key),
    );
  }

  async set(callId: string, key: string, value: Json): Promise<void> {
    await this.boundary.run({ callId, domain: 'store', method: 'set' }, async (invocation) =>
      this.kv.set(storeViewOf(invocation.origin), key, value),
    );
  }

  async delete(callId: string, key: string): Promise<void> {
    await this.boundary.run({ callId, domain: 'store', method: 'delete' }, async (invocation) =>
      this.kv.delete(storeViewOf(invocation.origin), key),
    );
  }

  async keys(callId: string): Promise<string[]> {
    return this.boundary.run({ callId, domain: 'store', method: 'keys' }, async (invocation) =>
      this.kv.keys(storeViewOf(invocation.origin)),
    );
  }

  onDidChange(callId: string, handle: number): number {
    return this.boundary.runSync(
      { callId, domain: 'store', method: 'onDidChange' },
      (invocation) => {
        this.nextSubscriptionId += 1;
        this.subscriptions.set(this.nextSubscriptionId, { origin: invocation.origin, handle });
        return this.nextSubscriptionId;
      },
    );
  }

  unsubscribe(activationId: string, subscriptionId: number): void {
    if (this.subscriptions.get(subscriptionId)?.origin.activationId === activationId) {
      this.subscriptions.delete(subscriptionId);
    }
  }

  disposeActivation(activationId: string): void {
    for (const [id, subscription] of this.subscriptions) {
      if (subscription.origin.activationId === activationId) this.subscriptions.delete(id);
    }
  }

  /**
   * A write reaches listeners whose view sees it: an overlay write only its own session's
   * preview listeners; an installed write every installed listener plus preview listeners whose
   * overlay does not hide the key. Each listener gets the value of its own view.
   */
  private async fanOut(change: StoreChangeRecord): Promise<void> {
    for (const [id, subscription] of [...this.subscriptions.entries()]) {
      if (this.subscriptions.get(id) !== subscription) continue;
      try {
        if (!(await this.reaches(subscription.origin, change))) continue;
        if (this.subscriptions.get(id) !== subscription) continue;
        const value = await this.kv.get(storeViewOf(subscription.origin), change.key);
        if (this.subscriptions.get(id) !== subscription) continue;
        this.invocations.launch({
          origin: subscription.origin,
          handle: subscription.handle,
          change: { key: change.key, value },
        });
      } catch (error) {
        logger.warn(
          { plugin_id: change.pluginId, error: error instanceof Error ? error.name : 'unknown' },
          'plugin-extension.store.change_delivery_failed',
        );
      }
    }
  }

  private async reaches(origin: ExtensionOrigin, change: StoreChangeRecord): Promise<boolean> {
    if (origin.pluginId !== change.pluginId) return false;
    const { overlaySessionId } = storeViewOf(origin);
    if (change.overlaySessionId !== undefined) return overlaySessionId === change.overlaySessionId;
    return (
      overlaySessionId === undefined ||
      !(await this.kv.shadows(origin.pluginId, overlaySessionId, change.key))
    );
  }
}
