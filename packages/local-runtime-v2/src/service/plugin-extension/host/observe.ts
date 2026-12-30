import type { Json } from '@mavis/shared/plugin-extension';

import { matcherIdentity, matchesObserveHook } from '../sdk/contracts/events.js';
import type { ObserveEventName } from '../sdk/contracts/events.js';
import { breakerKeyOf, entryLabel } from './breaker.js';
import type { HealthLedger } from './breaker.js';
import { settleInBackground } from '../../../infra/async/settle.js';
import type {
  ActivationInput,
  ExpectedHook,
  HostClock,
  HostDiagnostic,
  HostGestureResponse,
  HostObserveMiss,
  HostObserveRequest,
  HostObserveResult,
  InvocationKind,
} from './contracts.js';
import type { ActivationRecord, InvokeRequest } from './invoker.js';
import { GestureQueues } from './render/render-registry.js';

/**
 * Hooks found by event and matcher (two.md §1.2): one action Invocation per matching hook. Observe
 * events are fire-and-forget; a `command.run` the user started is a gesture whose callback is found
 * by matcher instead of by handle, and its caller waits for the answer. The two never share a queue:
 * each `(session, plugin)` has a bounded one for events here, and a gesture runs on the host's press
 * queue, so neither agent activity nor a slow event hook holds up or fills what the user started.
 * Each queue runs in arrival order.
 */

/** One event for one activation; `payload` is read when the job's turn comes (`undefined` drops it). */
interface ObserveDelivery {
  readonly queues: GestureQueues;
  readonly event: ObserveEventName;
  readonly match: Readonly<Record<string, string>>;
  readonly payload: () => Json | undefined | Promise<Json | undefined>;
  readonly signal?: AbortSignal;
}

interface ObserveJob {
  readonly activation: ActivationRecord;
  readonly kind: InvocationKind;
  readonly breakerKey: string;
  readonly target: InvokeRequest['target'];
  readonly site: { readonly slot: string; readonly key: string };
  readonly event: Json;
}

export interface ObserveDispatchDeps {
  readonly capacity: number;
  /** The host's press queue, where the user's gestures run. */
  readonly gestures: GestureQueues;
  readonly ledger: HealthLedger;
  /** The session's live activations in chain order. */
  readonly records: (sessionId: string) => readonly ActivationRecord[];
  /** The host's action path: own-time budget, breaker, audit. */
  readonly run: (job: ObserveJob) => Promise<HostGestureResponse>;
  readonly diagnose: (entry: Omit<HostDiagnostic, 'at'>) => void;
}

export class ObserveDispatch {
  private readonly queues: GestureQueues;

  constructor(private readonly deps: ObserveDispatchDeps) {
    this.queues = new GestureQueues(deps.capacity);
  }

  /** Admits every matching hook at once; resolves when they all settled, never rejects. */
  dispatch(request: HostObserveRequest): Promise<void> {
    return settleAll(this.admitAll(request, this.queues).queued);
  }

  /**
   * Finds hooks exactly as `dispatch` does, runs them on the press queue and answers with the first
   * admitted one in chain order: its returned value when it ran, or why nothing answered. The other
   * hooks run fire-and-forget.
   */
  async runHook(request: HostObserveRequest): Promise<HostObserveResult> {
    const { queued, reason } = this.admitAll(request, this.deps.gestures);
    const [first] = queued;
    if (!first) return { answered: false, reason };
    const response = await first;
    if (response && 'ok' in response) {
      return response.value === undefined
        ? { answered: true }
        : { answered: true, value: response.value };
    }
    return { answered: false, reason: missOf(response) };
  }

  /** Admits the event to every live activation it may reach, and says why when none took it. */
  private admitAll(
    request: HostObserveRequest,
    queues: GestureQueues,
  ): {
    readonly queued: Promise<HostGestureResponse | undefined>[];
    readonly reason: HostObserveMiss;
  } {
    const queued: Promise<HostGestureResponse | undefined>[] = [];
    let claimed = false;
    let live = 0;
    for (const record of this.deps.records(request.sessionId)) {
      if (request.pluginId !== undefined && record.input.pluginId !== request.pluginId) continue;
      live += 1;
      const admitted = this.admit(record, { ...this.deliveryOf(request, record), queues });
      claimed ||= admitted.claimed;
      queued.push(...admitted.queued);
    }
    if (live === 0) return { queued, reason: 'retired' };
    // A claiming hook that was not admitted is one its breaker paused.
    return { queued, reason: claimed ? 'paused' : 'none' };
  }

  /** The event as this one activation reads it: a spawned agent's fields reach only its spawner. */
  private deliveryOf(
    request: HostObserveRequest,
    record: ActivationRecord,
  ): Omit<ObserveDelivery, 'queues'> {
    const spawnerFields =
      request.spawner?.pluginId === record.input.pluginId ? request.spawner.fields : undefined;
    const readPayload = async (): Promise<Json | undefined> => {
      const base =
        typeof request.payload === 'function' ? await request.payload() : request.payload;
      if (base === undefined) return undefined;
      return spawnerFields ? { ...base, ...spawnerFields } : base;
    };
    return {
      event: request.event,
      match: request.match ?? {},
      payload: readPayload,
      ...(request.signal ? { signal: request.signal } : {}),
    };
  }

  /**
   * Admits `event` for this one activation, ahead of anything queued for it later, while it is
   * live. `payload` is read when the job's turn comes; a read that fails runs no hook.
   */
  dispatchTo(
    activation: ActivationRecord,
    event: ObserveEventName,
    payload: () => Promise<Json>,
  ): Promise<void> {
    if (!this.deps.records(activation.input.sessionId).includes(activation)) {
      return Promise.resolve();
    }
    const delivery = { queues: this.queues, event, match: {}, payload };
    return settleAll(this.admit(activation, delivery).queued);
  }

  dropSession(sessionId: string): void {
    this.queues.dropSession(sessionId);
  }

  /**
   * Identical registrations resolve to the same realm hook; each runs once per event. A hook its
   * breaker paused is not admitted, but `claimed` still says the activation wanted the event.
   */
  private admit(
    activation: ActivationRecord,
    delivery: ObserveDelivery,
  ): {
    readonly queued: Promise<HostGestureResponse | undefined>[];
    readonly claimed: boolean;
  } {
    const { event, match } = delivery;
    const queued: Promise<HostGestureResponse | undefined>[] = [];
    let claimed = false;
    const seen = new Set<string>();
    const { input } = activation;
    for (const hook of input.artifact.hooks) {
      if (hook.slot !== event) continue;
      const claims = matchesObserveHook(hook, event, match);
      if (claims) claimed = true;
      const entry = entryLabel(hook.matcher);
      const identity = entryLabel(matcherIdentity(event, hook.matcher));
      if (!claims || seen.has(identity)) continue;
      seen.add(identity);
      const breakerKey = breakerKeyOf({
        pluginId: input.pluginId,
        slot: event,
        entry,
        tier: input.tier,
        artifactDigest: input.artifact.digest,
        sessionId: input.sessionId,
      });
      if (this.deps.ledger.isHookDisabled(breakerKey)) continue;
      queued.push(
        this.queue({
          ...delivery,
          activation,
          hook,
          entry,
          breakerKey,
        }),
      );
    }
    return { queued, claimed };
  }

  /**
   * Admission into the delivery's queue happens before the first `await`, in arrival order. Answers
   * the hook's response, or `undefined` when it did not run.
   */
  private async queue(
    job: ObserveDelivery & {
      readonly activation: ActivationRecord;
      readonly hook: ExpectedHook;
      readonly entry: string;
      readonly breakerKey: string;
    },
  ): Promise<HostGestureResponse | undefined> {
    const { activation, event, hook, entry, breakerKey } = job;
    const { input } = activation;
    const where = { pluginId: input.pluginId, sessionId: input.sessionId, slot: event };
    try {
      const response = await job.queues.enqueue(input.sessionId, input.pluginId, async () => {
        // The caller stopped waiting while this was queued: its turn runs nothing.
        if (job.signal?.aborted) return undefined;
        let payload: Json | undefined;
        try {
          payload = await job.payload();
        } catch (error) {
          this.deps.diagnose({
            code: 'EXTENSION_OBSERVE_FAILED',
            message: `${event} not delivered: ${error instanceof Error ? error.message : String(error)}`,
            ...where,
          });
          return undefined;
        }
        if (payload === undefined || job.signal?.aborted) return undefined;
        return this.deps.run({
          activation,
          kind: 'event',
          breakerKey,
          target: { type: 'expected', hook },
          site: { slot: event, key: entry },
          event: payload,
        });
      });
      if (response && 'kind' in response && response.code === 'GESTURE_QUEUE_FULL') {
        this.deps.diagnose({
          code: 'GESTURE_QUEUE_FULL',
          message: `${event} dropped: the plugin's queue is full`,
          ...where,
        });
      }
      return response;
    } catch {
      // `run` answers every failure itself; nothing here may reach the turn.
      return undefined;
    }
  }
}

/** Why an admitted hook gave no answer. */
function missOf(response: HostGestureResponse | undefined): HostObserveMiss {
  if (!response) return 'failed';
  if ('stale' in response) return 'retired';
  if (!('kind' in response)) return 'failed';
  switch (response.code) {
    case 'GESTURE_QUEUE_FULL':
      return 'dropped';
    case 'ACTIVATION_RETIRED':
      return 'retired';
    case 'EXTENSION_DISABLED':
      return 'paused';
    default:
      return 'failed';
  }
}

/** `queue` answers every failure itself, so this never rejects. */
async function settleAll(queued: readonly Promise<unknown>[]): Promise<void> {
  await Promise.allSettled(queued);
}

/** Whether an activation's `session.start` may decide the session's theme. */
export function canStartTheme(input: ActivationInput): boolean {
  return (
    input.artifact.calls.some((call) => call.domain === 'theme') &&
    input.artifact.hooks.some((hook) => hook.slot === 'session.start')
  );
}

interface StartRound {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly timers: Set<unknown>;
  /** What ends each plugin's tracked deliveries early, once the plugin has decided the theme. */
  readonly settles: Map<string, Set<() => void>>;
  pending: number;
}

/**
 * Per-session rounds of `session.start` deliveries that may still decide the session's theme. A
 * delivery queued while a round is open joins it; the round resolves when its last delivery stops
 * counting: it settles, its plugin calls `theme.set` / `theme.clear` (`decided`), or `holdMs`
 * passes.
 */
export class SessionStartRounds {
  private readonly rounds = new Map<string, StartRound>();

  constructor(
    private readonly clock: HostClock,
    private readonly holdMs: number,
  ) {}

  /** The open round of the session, or `undefined` when none is pending. */
  pending(sessionId: string): Promise<void> | undefined {
    return this.rounds.get(sessionId)?.promise;
  }

  track(sessionId: string, pluginId: string, delivery: Promise<void>): void {
    let round = this.rounds.get(sessionId);
    if (!round) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      round = { promise, resolve, timers: new Set(), settles: new Map(), pending: 0 };
      this.rounds.set(sessionId, round);
    }
    round.pending += 1;
    const active = round;
    let settles = active.settles.get(pluginId);
    if (!settles) {
      settles = new Set();
      active.settles.set(pluginId, settles);
    }
    const own = settles;
    let done = false;
    let timer: unknown;
    const settle = () => {
      if (done) return;
      done = true;
      own.delete(settle);
      active.timers.delete(timer);
      this.clock.clearTimeout(timer);
      if (this.rounds.get(sessionId) !== active) return;
      active.pending -= 1;
      if (active.pending === 0) {
        this.rounds.delete(sessionId);
        active.resolve();
      }
    };
    own.add(settle);
    timer = this.clock.setTimeout(settle, this.holdMs);
    active.timers.add(timer);
    settleInBackground(
      (async () => {
        try {
          await delivery;
        } finally {
          settle();
        }
      })(),
    );
  }

  /** The plugin set or cleared the theme: its deliveries in the open round stop counting. */
  decided(sessionId: string, pluginId: string): void {
    const settles = this.rounds.get(sessionId)?.settles.get(pluginId);
    for (const settle of [...(settles ?? [])]) settle();
  }

  /** Resolves and drops the session's open round, clearing its hold timers. */
  finish(sessionId: string): void {
    const round = this.rounds.get(sessionId);
    if (!round) return;
    this.rounds.delete(sessionId);
    for (const timer of round.timers) this.clock.clearTimeout(timer);
    round.timers.clear();
    round.resolve();
  }

  finishAll(): void {
    for (const sessionId of [...this.rounds.keys()]) this.finish(sessionId);
  }
}
