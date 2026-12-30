import type { Json } from '@mavis/shared/plugin-extension';

import type { HostDiagnose, StateSnapshot } from '../contracts.js';
import {
  InMemoryStateStore,
  type StateLimits,
  type StateOrigin,
} from '../sdk/prompt-suggestion.js';
import type { CallBoundary } from './call-boundary.js';

export interface StateServiceDeps {
  readonly boundary: Pick<CallBoundary, 'run'>;
  /** Records author-visible findings in the host ring `inspect` reads. */
  readonly diagnose: HostDiagnose;
  /** @internal Test seam; production uses `STATE_LIMITS`. */
  readonly limits?: Partial<StateLimits>;
}

/**
 * `ctx.state` on the main thread, bucketed by `(pluginId, sessionId)` and never persisted.
 * Buckets survive reloads and Worker rebuilds; each read re-aligns them to the declaration of
 * the reading artifact.
 */
export class ExtensionStateService {
  private readonly store: InMemoryStateStore;

  constructor(private readonly deps: StateServiceDeps) {
    this.store = new InMemoryStateStore(deps.diagnose, deps.limits);
  }

  declare(pluginId: string, artifactDigest: string, spec: unknown): void {
    this.store.declare(pluginId, artifactDigest, spec);
  }

  /** The bucket as the activation's artifact declares it; read between Invocations too. */
  snapshot(origin: StateOrigin): StateSnapshot {
    return this.store.snapshot(origin);
  }

  async set(callId: string, key: string, value: Json): Promise<void> {
    await this.deps.boundary.run({ callId, domain: 'state', method: 'set' }, async (invocation) => {
      this.store.set(invocation.origin, invocation.kind, key, value);
    });
  }

  deleteSession(sessionId: string): void {
    this.store.deleteSession(sessionId);
  }
}
