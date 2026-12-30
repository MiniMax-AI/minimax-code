import type { ActivationIdentity } from '../../turn-system/index.js';

import type {
  ActivationInput,
  CallbackLaunch,
  ExtensionInvocation,
  ExtensionInvocationTable,
  ExtensionOrigin,
  InvocationLookup,
} from '../contracts.js';
import type { InvocationIdentity, StoreChangeEvent } from './contracts.js';

/**
 * The host stamps a numeric call id and full identity on each `ctx` call; the `ctx` services
 * resolve string call ids through this table. Entries live until the Invocation's signal aborts,
 * and store listeners registered here receive the `store-change` launches.
 */
export class HostInvocationTable implements ExtensionInvocationTable {
  private readonly active = new Map<string, ExtensionInvocation>();
  private readonly storeListeners = new Map<number, (change: StoreChangeEvent) => void>();
  private listenerSeq = 0;

  track(identity: InvocationIdentity): string {
    const callId = String(identity.callId);
    if (this.active.has(callId) || identity.signal.aborted) return callId;
    this.active.set(callId, {
      callId,
      kind: identity.kind,
      origin: originOf(identity, identity),
      ...(identity.acceptedAtMs !== undefined ? { acceptedAtMs: identity.acceptedAtMs } : {}),
      ...(identity.visibleToken !== undefined ? { visibleToken: identity.visibleToken } : {}),
      signal: identity.signal,
    });
    identity.signal.addEventListener('abort', () => this.active.delete(callId), { once: true });
    return callId;
  }

  addStoreListener(listener: (change: StoreChangeEvent) => void): number {
    this.listenerSeq += 1;
    this.storeListeners.set(this.listenerSeq, listener);
    return this.listenerSeq;
  }

  removeStoreListener(handle: number): void {
    this.storeListeners.delete(handle);
  }

  lookup(callId: string): InvocationLookup {
    const invocation = this.active.get(callId);
    return invocation ? { status: 'active', invocation } : { status: 'unknown' };
  }

  launch(request: CallbackLaunch): void {
    this.storeListeners.get(request.handle)?.({
      key: request.change.key,
      value: request.change.value,
    });
  }
}

function originOf(
  activation: Pick<ActivationInput, 'pluginId' | 'source' | 'tier' | 'sessionId'>,
  site: { readonly artifactDigest: string; readonly slot?: string; readonly key?: string },
): ExtensionOrigin {
  return {
    pluginId: activation.pluginId,
    source: activation.source,
    tier: activation.tier,
    artifactDigest: site.artifactDigest,
    activationId: activationIdOf(activation.sessionId, {
      pluginId: activation.pluginId,
      tier: activation.tier,
      source: activation.source,
      artifactDigest: site.artifactDigest,
    }),
    sessionId: activation.sessionId,
    slot: site.slot ?? '',
    key: site.key ?? '',
  };
}

/** One activation of a session: the same content under another tier or source is another. */
export function activationIdOf(sessionId: string, identity: ActivationIdentity): string {
  const { pluginId, tier, source, artifactDigest } = identity;
  return JSON.stringify([sessionId, pluginId, tier, source, artifactDigest]);
}
