import type { Json } from '@mavis/shared/plugin-extension';

import type { HealthLedger } from './breaker.js';
import type {
  ExtensionHostPort,
  HostDiagnostic,
  HostGestureResponse,
  InvocationKind,
  StoreChangeEvent,
} from './contracts.js';
import type { ActivationRecord, ActiveInvocation, InvokeRequest } from './invoker.js';
import type { FireMessage, WorkerSlotRef } from './supervisor.js';

/**
 * Callbacks a plugin left behind: clock timers and store listeners. Each one runs in an action
 * Invocation of its own, and only while the activation that registered it is live.
 */

interface StoreSubscription {
  readonly realmKey: string;
  readonly sessionId: string;
  readonly unsubscribe: () => void;
}

interface CallbackJob {
  readonly activation: ActivationRecord;
  readonly kind: InvocationKind;
  readonly breakerKey: string;
  readonly target: InvokeRequest['target'];
  readonly args: readonly Json[];
}

export interface CallbackDispatchDeps {
  readonly ledger: HealthLedger;
  readonly subscribeStore: ExtensionHostPort['subscribeStore'];
  readonly activation: (sessionId: string, pluginId: string) => ActivationRecord | undefined;
  /** The host's action path: own-time budget, breaker, audit. */
  readonly run: (job: CallbackJob) => Promise<HostGestureResponse>;
  /** A callback arrived for a session its realm no longer serves. */
  readonly retired: (realmKey: string, sessionId: string) => void;
  readonly background: (task: Promise<unknown>) => void;
  readonly diagnose: (entry: Omit<HostDiagnostic, 'at'>) => void;
  readonly closed?: () => boolean;
}

export class CallbackDispatch {
  private readonly subscriptions = new Map<string, StoreSubscription>();

  constructor(private readonly deps: CallbackDispatchDeps) {}

  /** Under the calling Invocation as it is; each change runs in an Invocation of its own. */
  subscribe(invocation: ActiveInvocation, callbackId: number): void {
    const { activation, breakerKey, slot, identity } = invocation;
    const key = `${slot.key}#${slot.generation}:${callbackId}`;
    const unsubscribe = this.deps.subscribeStore(identity, (change: StoreChangeEvent) => {
      this.deps.background(
        this.run({
          realmKey: activation.realmKey,
          sessionId: activation.input.sessionId,
          callbackId,
          breakerKey,
          kind: 'store-change',
          args: [{ key: change.key, value: change.value ?? null }],
        }),
      );
    });
    this.subscriptions.set(key, {
      realmKey: activation.realmKey,
      sessionId: activation.input.sessionId,
      unsubscribe,
    });
  }

  drop(match: (subscription: StoreSubscription) => boolean): void {
    for (const [key, subscription] of [...this.subscriptions]) {
      if (!match(subscription)) continue;
      this.subscriptions.delete(key);
      subscription.unsubscribe();
    }
  }

  orphanNotify(slot: WorkerSlotRef, method: string, args: readonly Json[]): void {
    if (method !== 'store.unsubscribe' || typeof args[0] !== 'number') return;
    const key = `${slot.key}#${slot.generation}:${args[0]}`;
    const subscription = this.subscriptions.get(key);
    if (subscription) this.drop((candidate) => candidate === subscription);
  }

  fire(message: FireMessage): void {
    this.deps.background(this.run({ ...message, kind: 'clock' }));
  }

  private async run(job: {
    readonly realmKey: string;
    readonly sessionId: string;
    readonly callbackId: number;
    readonly breakerKey: string;
    readonly kind: InvocationKind;
    readonly args: readonly Json[];
  }): Promise<void> {
    if (this.deps.closed?.()) return;
    const pluginId = job.realmKey.slice(0, job.realmKey.lastIndexOf('@'));
    const activation = this.deps.activation(job.sessionId, pluginId);
    if (
      !activation ||
      activation.realmKey !== job.realmKey ||
      this.deps.ledger.isRealmDisabled(job.realmKey)
    ) {
      this.deps.diagnose({
        code: 'ACTIVATION_RETIRED',
        message: `${job.kind} callback of a retired activation`,
        pluginId,
        sessionId: job.sessionId,
      });
      this.deps.retired(job.realmKey, job.sessionId);
      return;
    }
    if (this.deps.ledger.isHookDisabled(job.breakerKey)) return;
    await this.deps.run({
      activation,
      kind: job.kind,
      breakerKey: job.breakerKey,
      target: { type: 'callback', id: job.callbackId },
      args: job.args,
    });
  }
}
