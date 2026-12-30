import { settleInBackground } from '../../infra/async/settle.js';
import { isStorageFullError } from '../../infra/util/storage-full-error.js';
import { USER_INPUT_KINDS } from '../../infra/conversation/user-input-inbox.js';
import { BUNNY_IDLE_EVENT_TYPES, BunnyInboxGaveUpError } from './contracts.js';
import type {
  BunnyInbox,
  BunnyInboxAppendOptions,
  BunnyInboxEvent,
  BunnyInboxEventInput,
  BunnyInboxEventType,
  BunnyInboxOutcome,
  BunnyInboxProcessor,
  BunnyInboxSettlement,
  BunnyInboxStatus,
  BunnyInboxTelemetry,
  BunnyInboxTerminalStatus,
} from './contracts.js';
import type { BunnyInboxFaultHooks } from './faults.js';
import type { BunnyInboxRepository } from './inbox.repository.js';

/** Delivery tries per event before it is given up (spec 3.6). */
const MAX_ATTEMPTS = 5;
/** The delay before each retry; the last one repeats. */
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000] as const;
/** How long a claim holds; a delivery still running then is given up for this try (spec 3.3). */
const CLAIM_LEASE_MS = 5 * 60_000;
/** The shortest `later`: a delivery can never make the Worker spin. */
const MIN_LATER_MS = 50;
/** The longest delay one timer takes; a later event re-arms it. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The wait after a pass over a target that the store failed; it doubles up to the maximum. */
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * The user's own inputs (spec 5), the kinds the entries write: their delivery runs the rest of the
 * entry that wrote them, and one that fails is never tried again (spec 3.6). Typed as inbox event
 * types, so a kind that is not one does not compile.
 */
const USER_INPUT_TYPES: readonly BunnyInboxEventType[] = USER_INPUT_KINDS;
const USER_INPUT: ReadonlySet<string> = new Set(USER_INPUT_TYPES);
const IDLE_SIGNALS: ReadonlySet<string> = new Set(BUNNY_IDLE_EVENT_TYPES);
/** The types the Worker takes up without a registered delivery. */
const OWN_TYPES: readonly string[] = [...BUNNY_IDLE_EVENT_TYPES];

export interface BunnyInboxServiceOptions {
  readonly repository: BunnyInboxRepository;
  readonly nowMs: () => number;
  readonly logger: { warn(fields: Record<string, unknown>, message: string): void };
  readonly telemetry?: BunnyInboxTelemetry;
  /** Test faults (verify-archon G3); absent in production builds. */
  readonly fault?: BunnyInboxFaultHooks;
  /** @internal Test seam: retry budget and delays. */
  readonly retry?: { readonly maxAttempts: number; readonly delaysMs: readonly number[] };
  /** @internal Test seam: claim lease. */
  readonly leaseMs?: number;
}

type Waiter = {
  resolve(settlement: BunnyInboxSettlement): void;
  reject(error: unknown): void;
};

/**
 * The Worker (spec 3). Events are taken up per target Session: within a Session, the events
 * that can be processed now (due, not waiting for idle) go one at a time in sequence order, and
 * one that waits or is not due yet holds nothing behind it; Sessions run in parallel. It is woken,
 * never polled: by a write, by an idle signal, by the earliest due time (one timer) and by
 * startup. Every wake reads the table again, so a missed signal loses no event.
 */
export class BunnyInboxService implements BunnyInbox {
  private readonly repo: BunnyInboxRepository;
  private readonly processors = new Map<string, BunnyInboxProcessor>();
  private readonly reconciliations: { readonly name: string; readonly run: () => Promise<void> }[] =
    [];
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  /** Events this process claimed and is delivering now, or whose answer it has yet to record. */
  private readonly held = new Set<number>();
  /** Answers the store refused to record; their target's next pass records them first. */
  private readonly unrecorded = new Map<
    number,
    { readonly event: BunnyInboxEvent; readonly outcome: BunnyInboxOutcome }
  >();
  /** Events whose delivery the inbox closed under; that delivery's answer still ends them. */
  private readonly late = new Set<number>();
  /** Those deliveries, each settling its events once it answers. */
  private readonly settling = new Map<number, Promise<void>>();
  private lateRuns = 0;
  private readonly waiters = new Map<number, Waiter[]>();
  /** Targets whose last pass the store failed: the wait before their next pass. */
  private readonly backoffMs = new Map<string, number>();
  /** Their timers; until one fires, nothing else wakes its target. */
  private readonly backoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Recoverable storage-full retries per seq; does not spend the persistent attempts budget. */
  private readonly storageFullRetries = new Map<number, number>();
  private timer:
    | { readonly handle: ReturnType<typeof setTimeout>; readonly atMs: number }
    | undefined;
  /** Events up to this seq were written before this process got ready; recovery takes them up. */
  private bootSeq = Number.POSITIVE_INFINITY;
  private started = false;
  private recovered = false;
  private closed = false;
  private stopClosing: () => void = () => undefined;
  /** Settles on close, so a delivery that never returns does not hold close up. */
  private readonly closing = new Promise<'closed'>((resolve) => {
    this.stopClosing = () => resolve('closed');
  });

  constructor(private readonly options: BunnyInboxServiceOptions) {
    this.repo = options.repository;
  }

  append(
    input: BunnyInboxEventInput,
    options: BunnyInboxAppendOptions = {},
  ): BunnyInboxEvent | undefined {
    if (this.closed) throw new Error('Bunny inbox is closed');
    let event: BunnyInboxEvent | undefined;
    try {
      this.options.fault?.beforeWrite(input.type);
      const nowMs = this.options.nowMs();
      event = options.renew
        ? this.repo.insertOrRenew(input, nowMs)
        : this.repo.insert(input, nowMs);
    } catch (error) {
      this.report((telemetry) => telemetry.failure(error));
      throw error;
    }
    if (event) this.wake(event.targetSessionId);
    return event;
  }

  appendAndWait(input: BunnyInboxEventInput): Promise<BunnyInboxSettlement> {
    let event: BunnyInboxEvent | undefined;
    try {
      event = this.append(input) ?? this.repo.byDedupeKey(input.dedupeKey);
    } catch (error) {
      return Promise.reject(error);
    }
    if (!event) return Promise.reject(new Error('Bunny inbox event was not written'));
    const ended = terminal(event.status);
    if (ended) return Promise.resolve({ status: ended });
    const seq = event.seq;
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(seq) ?? [];
      list.push({ resolve, reject });
      this.waiters.set(seq, list);
    });
  }

  handled(type: BunnyInboxEventType): boolean {
    return this.processors.has(type) || OWN_TYPES.includes(type);
  }

  register(type: BunnyInboxEventType, processor: BunnyInboxProcessor): void {
    if (OWN_TYPES.includes(type)) throw new Error(`Bunny inbox takes ${type} up itself`);
    this.processors.set(type, processor);
    for (const target of this.started ? this.guard(() => this.repo.openTargets(type), []) : [])
      this.wake(target);
  }

  addReconciliation(name: string, run: () => Promise<void>): void {
    this.reconciliations.push({ name, run });
  }

  recheck(sessionId: string): void {
    this.wake(sessionId);
  }

  wakeIdle(sessionId: string): void {
    if (this.closed) return;
    this.guard(() => this.repo.wakeIdle(sessionId, this.options.nowMs()), undefined);
    this.wake(sessionId);
  }

  recheckAll(type: BunnyInboxEventType): void {
    if (this.closed) return;
    for (const target of this.guard(() => this.repo.openTargets(type), [])) this.wake(target);
  }

  retryWaiting(
    query: { readonly dedupeKey: string } | { readonly type: BunnyInboxEventType },
  ): void {
    if (this.closed) return;
    const nowMs = this.options.nowMs();
    for (const target of this.guard(() => this.repo.retryWaiting(query, nowMs), []))
      this.wake(target);
  }

  dueNow(dedupeKey: string): void {
    if (this.closed) return;
    const event = this.guard(() => this.repo.dueNow(dedupeKey, this.options.nowMs()), undefined);
    if (event) this.wake(event.targetSessionId);
  }

  find(dedupeKey: string): BunnyInboxEvent | undefined {
    return this.repo.byDedupeKey(dedupeKey);
  }

  replaceOpenPayload(
    dedupeKey: string,
    payload: Readonly<Record<string, unknown>>,
  ): BunnyInboxEvent | undefined {
    if (this.closed) return undefined;
    return this.guard(
      () => this.repo.replaceOpenPayload(dedupeKey, payload, this.options.nowMs()),
      undefined,
    );
  }

  get(seq: number): BunnyInboxEvent | undefined {
    return this.repo.get(seq);
  }

  open(query: { readonly type: BunnyInboxEventType; readonly taskSessionId: string }) {
    return this.repo.openForTask(query.type, query.taskSessionId);
  }

  openForTarget(query: {
    readonly type: BunnyInboxEventType;
    readonly targetSessionId: string;
    readonly pendingOnly?: boolean;
  }): readonly BunnyInboxEvent[] {
    return this.guard(
      () => this.repo.openForTarget(query.type, query.targetSessionId, query.pendingOnly === true),
      [],
    );
  }

  latestDoneForTask(query: {
    readonly type: BunnyInboxEventType;
    readonly taskSessionId: string;
    readonly dedupeKeyPrefix?: string;
  }): BunnyInboxEvent | undefined {
    return this.guard(
      () => this.repo.latestDoneForTask(query.type, query.taskSessionId, query.dedupeKeyPrefix),
      undefined,
    );
  }

  collectingUntil(query: {
    readonly type: BunnyInboxEventType;
    readonly targetSessionId: string;
  }): number | undefined {
    const nowMs = this.options.nowMs();
    return this.guard(
      () => this.repo.collectingUntil(query.type, query.targetSessionId, nowMs),
      undefined,
    );
  }

  bypass(seq: number): boolean {
    if (this.closed) return false;
    const event = this.repo.get(seq);
    if (!event) return false;
    return this.settle(event, 'bypassed', { attempted: false, from: ['pending'] }, {});
  }

  endHold(seq: number, status: 'done' | 'bypassed'): boolean {
    if (this.closed) return false;
    const event = this.repo.get(seq);
    if (!event) return false;
    const from: BunnyInboxStatus[] = ['pending', 'claimed'];
    return this.settle(event, status, { attempted: status === 'done', from }, {});
  }

  hold(seq: number, forMs: number): boolean {
    if (this.closed) return false;
    const nowMs = this.options.nowMs();
    const held = this.repo.claim([seq], nowMs + Math.max(0, forMs), nowMs).length > 0;
    // The hold runs out on the inbox's one timer, so a hold never ended is given back unprompted.
    if (held) this.armTimer();
    return held;
  }

  releaseHold(seq: number): boolean {
    if (this.closed || this.held.has(seq)) return false;
    const event = this.repo.get(seq);
    if (event?.status !== 'claimed') return false;
    this.repo.release(seq, {}, this.options.nowMs());
    this.wake(event.targetSessionId);
    return true;
  }

  ready(options: { readonly storeEmpty?: boolean } = {}): void {
    if (this.started || this.closed) return;
    // An unreadable store has no older events to hold back from.
    this.bootSeq = options.storeEmpty ? 0 : this.guard(() => this.repo.maxSeq(), 0);
    this.started = true;
  }

  async recover(signal?: AbortSignal): Promise<void> {
    if (this.closed || signal?.aborted) return;
    this.ready();
    const nowMs = this.options.nowMs();
    this.guard(() => this.repo.releaseClaims({ heldHere: this.held, nowMs }), []);
    // Nothing runs in the Sessions after a restart: what waited for idle is due again.
    this.guard(() => this.repo.wakeIdle(undefined, nowMs), undefined);
    this.guard(() => this.abandonUserInput(), undefined);
    for (const { name, run } of this.reconciliations) {
      if (signal?.aborted || this.closed) return;
      try {
        await run();
      } catch (error) {
        this.options.logger.warn(
          { reconciliation: name, error: errorText(error) },
          'Bunny inbox startup reconciliation failed',
        );
        this.report((telemetry) => telemetry.failure(error));
      }
    }
    this.recovered = true;
    for (const target of this.guard(() => this.repo.openTargets(), [])) this.wake(target);
    this.armTimer();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopClosing();
    if (this.timer) clearTimeout(this.timer.handle);
    this.timer = undefined;
    for (const handle of this.backoffTimers.values()) clearTimeout(handle);
    this.backoffTimers.clear();
    this.storageFullRetries.clear();
    await Promise.allSettled([...this.lanes.values()]);
    for (const seq of [...this.waiters.keys()]) {
      // A delivery already running answers its writer when it ends (settleLate).
      if (this.late.has(seq)) continue;
      // Never taken up: its writer goes on by itself, so the Worker never hands it out (spec 3.3).
      const event = this.guard(() => this.repo.get(seq), undefined);
      if (!event || !this.settle(event, 'bypassed', { attempted: false, from: ['pending'] }, {}))
        this.rejectWaiters(seq);
    }
  }

  /**
   * A user input the previous process left open is not handed out (spec 5.6): the entry that
   * wrote it is gone with that process, so the event only ends.
   */
  private abandonUserInput(): void {
    const open = USER_INPUT_TYPES.flatMap((type) =>
      this.repo
        .openTargets(type)
        .flatMap((target) => this.repo.open(target).filter((event) => event.type === type)),
    );
    for (const event of open)
      if (event.seq <= this.bootSeq) this.settle(event, 'abandoned', { attempted: false }, {});
  }

  private eligible(event: BunnyInboxEvent): boolean {
    return this.recovered || event.seq > this.bootSeq;
  }

  /**
   * Takes up a target's events in its own lane; a wake during a pass runs one more pass. A pass
   * the store failed backs the target off: until its backoff timer fires nothing else wakes it,
   * so a store that keeps failing never spins the Worker.
   */
  private wake(target: string): void {
    if (this.closed || !this.started) return;
    this.dirty.add(target);
    if (this.lanes.has(target) || this.backoffTimers.has(target)) return;
    const lane = (async () => {
      let failed = false;
      try {
        while (!failed && !this.closed && this.dirty.delete(target)) {
          try {
            await this.drain(target);
            // An answer left unrecorded fails the pass too: the backoff records it again.
            failed = this.unrecordedFor(target);
          } catch (error) {
            failed = true;
            this.options.logger.warn(
              { sessionId: target, error: errorText(error) },
              'Bunny inbox pass failed',
            );
            this.report((telemetry) => telemetry.failure(error));
          }
        }
      } finally {
        this.lanes.delete(target);
        this.afterPass(target, failed);
      }
    })();
    this.lanes.set(target, lane);
  }

  /** A failed pass backs its target off; a passing one ends the backoff and wakes what came in. */
  private afterPass(target: string, failed: boolean): void {
    if (failed) this.backOff(target);
    else this.backoffMs.delete(target);
    if (!failed && !this.closed && this.dirty.has(target)) this.wake(target);
    else this.armTimer();
  }

  /** The target's next pass waits 1 s, doubling after each failed pass in a row up to 30 s. */
  private backOff(target: string): void {
    if (this.closed) return;
    const delayMs = Math.min(
      MAX_BACKOFF_MS,
      (this.backoffMs.get(target) ?? MIN_BACKOFF_MS / 2) * 2,
    );
    this.backoffMs.set(target, delayMs);
    const handle = setTimeout(() => {
      this.backoffTimers.delete(target);
      this.wake(target);
    }, delayMs);
    handle.unref?.();
    this.backoffTimers.set(target, handle);
  }

  /** One pass over a target: its processable events in sequence order (spec 3.2). */
  private async drain(target: string): Promise<void> {
    for (const { event, outcome } of [...this.unrecorded.values()])
      if (event.targetSessionId === target) this.record(event, outcome);
    if (this.unrecordedFor(target)) return;
    const nowMs = this.options.nowMs();
    this.repo.releaseClaims({
      heldHere: this.held,
      targetSessionId: target,
      expiredBeforeMs: nowMs,
      nowMs,
    });
    const pending = this.repo
      .open(target)
      .filter(
        (event) =>
          event.status === 'pending' &&
          !event.awaitingIdle &&
          this.eligible(event) &&
          !this.options.fault?.holds(event.type),
      );
    const seen = new Set<number>();
    for (const event of pending) {
      if (this.closed || this.unrecordedFor(target)) return;
      if (seen.has(event.seq) || event.notBeforeMs > this.options.nowMs()) continue;
      await this.take(event, pending, seen);
    }
  }

  /** Takes one due event up, with the rest of its batch when its delivery batches. */
  private async take(
    event: BunnyInboxEvent,
    pending: readonly BunnyInboxEvent[],
    seen: Set<number>,
  ): Promise<void> {
    seen.add(event.seq);
    if (IDLE_SIGNALS.has(event.type)) {
      this.consumeIdle(event);
      return;
    }
    const processor = this.processors.get(event.type);
    if (!processor) return;
    const group = processor.batch ? batchFrom(event, pending, seen, this.options.nowMs()) : [event];
    for (const member of group) seen.add(member.seq);
    await this.process(event.type, processor, group);
  }

  /**
   * An idle signal: what waited for its Session is due again, and it ends done (spec 3.7). A store
   * that cannot take it up fails the pass, which backs the target off.
   */
  private consumeIdle(event: BunnyInboxEvent): void {
    const nowMs = this.options.nowMs();
    const ended = this.repo.consumeIdle(event, nowMs);
    this.dirty.add(event.targetSessionId);
    if (ended) this.settled(ended, 'done', {}, nowMs);
  }

  private async process(
    type: string,
    processor: BunnyInboxProcessor,
    events: readonly BunnyInboxEvent[],
  ): Promise<void> {
    const nowMs = this.options.nowMs();
    const lease = this.options.leaseMs ?? CLAIM_LEASE_MS;
    const claimed = new Set(
      this.repo.claim(
        events.map((event) => event.seq),
        nowMs + lease,
        nowMs,
      ),
    );
    const mine = events.filter((event) => claimed.has(event.seq));
    if (!mine.length) return;
    for (const event of mine) this.held.add(event.seq);
    const running = this.run(type, processor, mine);
    let answered: Answer;
    try {
      // A user input runs its entry for a submitter still waiting: while this process lives it
      // ends when the entry does, never by the lease, and the Session's next row waits for it
      // (spec 3.2, 5.2). Only a restart ends it unrun (5.6).
      answered = await this.deliver(running, USER_INPUT.has(type) ? undefined : lease);
    } finally {
      for (const event of mine) this.held.delete(event.seq);
    }
    if (answered === 'closed') return this.settleLate(type, mine, running);
    this.applyAll(type, mine, answered);
  }

  private applyAll(
    type: string,
    events: readonly BunnyInboxEvent[],
    answered: Exclude<Answer, 'closed'>,
  ): void {
    const outcomes = outcomesOf(type, answered, events.length);
    for (const [index, event] of events.entries())
      this.record(event, outcomes[index] ?? { kind: 'failed', error: new Error('no outcome') });
  }

  /**
   * Records a delivery's answer. One the store refuses stays with this process: it keeps holding
   * the event, so no claim takes it up and delivers it again, a writer waiting for it hears the
   * answer now, and the target's next pass, after its backoff, records it (spec 3.3, 3.6).
   */
  private record(event: BunnyInboxEvent, outcome: BunnyInboxOutcome): void {
    try {
      this.apply(event, outcome);
    } catch (error) {
      if (!this.unrecorded.has(event.seq)) this.answerEarly(event, outcome);
      this.held.add(event.seq);
      this.unrecorded.set(event.seq, { event, outcome });
      this.options.logger.warn(
        {
          seq: event.seq,
          type: event.type,
          sessionId: event.targetSessionId,
          error: errorText(error),
        },
        'Bunny inbox could not record an answer; it is recorded again',
      );
      this.report((telemetry) => telemetry.failure(error, event));
      return;
    }
    if (this.unrecorded.delete(event.seq)) this.held.delete(event.seq);
  }

  private unrecordedFor(target: string): boolean {
    for (const { event } of this.unrecorded.values())
      if (event.targetSessionId === target) return true;
    return false;
  }

  /**
   * A writer waiting for an event its answer ends hears that answer though the store has not
   * recorded it yet. It stays listed until the event ends, so recording the answer again decides
   * as the first time did.
   */
  private answerEarly(event: BunnyInboxEvent, outcome: BunnyInboxOutcome): void {
    const settlement = this.endOf(event, outcome);
    if (!settlement) return;
    for (const waiter of this.waiters.get(event.seq) ?? []) waiter.resolve(settlement);
  }

  /** What a writer hears of an answer that ends its event; undefined when it stays open. */
  private endOf(
    event: BunnyInboxEvent,
    outcome: BunnyInboxOutcome,
  ): BunnyInboxSettlement | undefined {
    switch (outcome.kind) {
      case 'done':
        return outcome.result === undefined
          ? { status: 'done' }
          : { status: 'done', result: outcome.result };
      case 'skipped':
      case 'expired':
        return { status: outcome.kind };
      case 'failed': {
        const limit = this.maxAttempts(event, outcome.error);
        if (limit > 1 && isStorageFullError(outcome.error)) return undefined;
        return event.attempts + 1 < limit
          ? undefined
          : { status: 'abandoned', error: outcome.error };
      }
      default:
        return undefined;
    }
  }

  /**
   * The inbox closed while a delivery ran. Close does not wait for it, but it is not dropped:
   * what it answers still ends its events, so a writer waiting for one gets the answer of the one
   * delivery made and never delivers it again (spec 3.3, 3.5). An event it leaves open stays for
   * the next start; its writer then hears the inbox closed.
   */
  private settleLate(type: string, events: readonly BunnyInboxEvent[], running: Running): void {
    for (const event of events) this.late.add(event.seq);
    this.lateRuns += 1;
    this.settling.set(this.lateRuns, this.answerLate(this.lateRuns, type, events, running));
  }

  private async answerLate(
    id: number,
    type: string,
    events: readonly BunnyInboxEvent[],
    running: Running,
  ): Promise<void> {
    try {
      this.applyAll(type, events, await running);
    } finally {
      for (const event of events) {
        this.late.delete(event.seq);
        this.rejectWaiters(event.seq);
      }
      this.settling.delete(id);
    }
  }

  private rejectWaiters(seq: number): void {
    const waiters = this.waiters.get(seq);
    this.waiters.delete(seq);
    for (const waiter of waiters ?? []) waiter.reject(new Error('Bunny inbox closed'));
  }

  /** The delivery's answer, unless its claim ran out (with a lease) or the inbox closed first. */
  private async deliver(running: Running, leaseMs: number | undefined): Promise<Answer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lapse = new Promise<'lapsed'>((resolve) => {
      if (leaseMs !== undefined)
        timer = setTimeout(() => resolve('lapsed'), Math.min(leaseMs, MAX_TIMER_MS));
    });
    try {
      return await Promise.race([running, lapse, this.closing]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs the delivery; it never rejects, so an answer that comes too late is simply dropped. */
  private async run(
    type: string,
    processor: BunnyInboxProcessor,
    events: readonly BunnyInboxEvent[],
  ): Running {
    try {
      if (this.options.fault?.stalls(type)) await new Promise<never>(() => undefined);
      this.options.fault?.beforeDeliver(type);
      return await processor.process(events);
    } catch (error) {
      return { thrown: error };
    }
  }

  private apply(event: BunnyInboxEvent, outcome: BunnyInboxOutcome): void {
    const nowMs = this.options.nowMs();
    switch (outcome.kind) {
      case 'done':
        this.settle(
          event,
          'done',
          { attempted: true },
          outcome.result === undefined ? {} : { result: outcome.result },
        );
        return;
      case 'skipped':
      case 'expired':
        this.settle(event, outcome.kind, { attempted: true }, {});
        return;
      case 'wait':
        this.repo.release(event.seq, { awaitingIdle: true }, nowMs);
        return;
      case 'later':
        this.repo.release(
          event.seq,
          { notBeforeMs: Math.max(outcome.atMs, nowMs + MIN_LATER_MS) },
          nowMs,
        );
        return;
      case 'retarget':
        this.repo.release(event.seq, { targetSessionId: outcome.sessionId }, nowMs);
        this.wake(outcome.sessionId);
        return;
      case 'held':
        this.repo.extendClaim(event.seq, nowMs + Math.max(0, outcome.forMs), nowMs);
        return;
      case 'failed':
        this.failed(event, outcome.error, nowMs);
    }
  }

  /**
   * Tried again after a delay; once the tries ran out, given up and logged (spec 3.6). A user
   * input is never tried again: its entry already has its answer, or is gone (spec 5.2, 5.6). Nor
   * is a delivery a writer waits for: it runs once, as when the writer called it itself, and the
   * writer gets its error. A lapsed claim is no error of the delivery (spec 3.3): the row of a
   * delivery a writer still waits for goes back to pending without a try, and the next claim
   * takes up that same delivery and its answer.
   */
  private failed(event: BunnyInboxEvent, error: unknown, nowMs: number): void {
    if (error instanceof BunnyInboxClaimLapsedError && this.waiters.has(event.seq)) {
      this.rewait(event, nowMs);
      return;
    }
    const limit = this.maxAttempts(event, error);
    const message = errorText(error);
    if (limit > 1 && isStorageFullError(error)) {
      const retryIndex = this.storageFullRetries.get(event.seq) ?? 0;
      this.storageFullRetries.set(event.seq, retryIndex + 1);
      this.repo.release(
        event.seq,
        { notBeforeMs: nowMs + this.retryDelay(retryIndex), error: message },
        nowMs,
      );
      this.options.logger.warn(
        {
          seq: event.seq,
          type: event.type,
          sessionId: event.targetSessionId,
          attempts: event.attempts,
          storageFullRetries: retryIndex + 1,
          error: message,
        },
        'Bunny inbox event failed with storage full; backing off without spending attempts',
      );
      this.report((telemetry) => telemetry.retried(event));
      return;
    }
    const attempts = event.attempts + 1;
    const fields = {
      seq: event.seq,
      type: event.type,
      sessionId: event.targetSessionId,
      attempts,
      error: message,
    };
    if (attempts < limit) {
      this.repo.release(
        event.seq,
        { notBeforeMs: nowMs + this.retryDelay(attempts - 1), error: message, attempted: true },
        nowMs,
      );
      this.options.logger.warn(fields, 'Bunny inbox event failed; it is tried again');
      this.report((telemetry) => telemetry.retried({ ...event, attempts }));
      return;
    }
    const ended = this.settle(event, 'abandoned', { error: message, attempted: true }, { error });
    this.options.logger.warn(fields, 'Bunny inbox gave up an event');
    this.report((telemetry) => telemetry.failure(new BunnyInboxGaveUpError(event, error), event));
    if (ended) {
      this.tellGaveUp({
        ...event,
        status: 'abandoned',
        attempts,
        lastError: message,
        updatedAtMs: nowMs,
      });
    }
  }

  /**
   * A claim that ran out while its delivery still runs goes back to pending without spending a
   * try: the delay before its next claim is the one its tries so far have earned (spec 3.3).
   */
  private rewait(event: BunnyInboxEvent, nowMs: number): void {
    this.repo.release(event.seq, { notBeforeMs: nowMs + this.retryDelay(event.attempts) }, nowMs);
  }

  /** The delay before the next try of an event that spent `spent` tries. */
  private retryDelay(spent: number): number {
    const delays = this.options.retry?.delaysMs ?? RETRY_DELAYS_MS;
    return delays[Math.min(spent, delays.length - 1)] ?? 1_000;
  }

  /** Tells an event's source the event was given up; what it does then never stops the Worker. */
  private tellGaveUp(event: BunnyInboxEvent): void {
    const processor = this.processors.get(event.type);
    if (processor?.gaveUp) settleInBackground(this.gaveUp(processor.gaveUp.bind(processor), event));
  }

  private async gaveUp(
    tell: (event: BunnyInboxEvent) => void | Promise<void>,
    event: BunnyInboxEvent,
  ): Promise<void> {
    try {
      await tell(event);
    } catch (error) {
      this.options.logger.warn(
        {
          seq: event.seq,
          type: event.type,
          sessionId: event.targetSessionId,
          error: errorText(error),
        },
        'Bunny inbox source could not take up an event it gave up',
      );
      this.report((telemetry) => telemetry.failure(error, event));
    }
  }

  /** One try for a user input, or for a delivery a writer waits for that did not just run out. */
  private maxAttempts(event: BunnyInboxEvent, error: unknown): number {
    const once =
      USER_INPUT.has(event.type) ||
      (this.waiters.has(event.seq) && !(error instanceof BunnyInboxClaimLapsedError));
    return once ? 1 : (this.options.retry?.maxAttempts ?? MAX_ATTEMPTS);
  }

  /** Ends an event once; false when it had left the states `from` names already. */
  private settle(
    event: BunnyInboxEvent,
    status: BunnyInboxTerminalStatus,
    patch: Parameters<BunnyInboxRepository['finish']>[2],
    settlement: { readonly result?: unknown; readonly error?: unknown },
  ): boolean {
    const nowMs = this.options.nowMs();
    const ended = this.repo.finish(event.seq, status, patch, nowMs);
    if (!ended) return false;
    this.settled(ended, status, settlement, nowMs);
    return true;
  }

  /** What follows an event ending: its telemetry, and the writers waiting for it hear. */
  private settled(
    ended: BunnyInboxEvent,
    status: BunnyInboxTerminalStatus,
    settlement: { readonly result?: unknown; readonly error?: unknown },
    nowMs: number,
  ): void {
    this.report((telemetry) =>
      telemetry.settled(ended, { waitedMs: Math.max(0, nowMs - ended.createdAtMs) }),
    );
    const waiters = this.waiters.get(ended.seq);
    this.waiters.delete(ended.seq);
    this.storageFullRetries.delete(ended.seq);
    for (const waiter of waiters ?? [])
      waiter.resolve({
        status,
        ...(settlement.result === undefined ? {} : { result: settlement.result }),
        ...(settlement.error === undefined ? {} : { error: settlement.error }),
      });
  }

  /**
   * One timer, for the earliest pending event that waits for a time still to come (not for its
   * target to go idle) or the earliest claim still to run out, so a hold whose entry never ended it
   * goes back to pending by itself. An event already due, or a claim that ran out and no delivery
   * here holds, wakes its target at once, unless that target's lane runs: the lane reads its table
   * again when it ends, so a lane busy with a long delivery is never woken over and over (spec 3.1).
   */
  private armTimer(): void {
    if (this.closed || !this.started) return;
    const types = [...this.processors.keys(), ...OWN_TYPES].filter(
      (type) => !this.options.fault?.holds(type),
    );
    const read = this.guard(() => this.readDue(types), undefined);
    if (!read) return;
    for (const target of read.due) if (!this.lanes.has(target)) this.wake(target);
    this.setTimer(read.next);
  }

  /** The one timer, at `next`, or none. */
  private setTimer(next: { readonly atMs: number; readonly targets: string[] } | undefined): void {
    if (!next) {
      if (this.timer) clearTimeout(this.timer.handle);
      this.timer = undefined;
      return;
    }
    if (this.timer && this.timer.atMs <= next.atMs) return;
    if (this.timer) clearTimeout(this.timer.handle);
    const { atMs, targets } = next;
    const handle = setTimeout(
      () => {
        this.timer = undefined;
        for (const target of targets) this.wake(target);
        this.armTimer();
      },
      Math.min(MAX_TIMER_MS, Math.max(0, atMs - this.options.nowMs())),
    );
    handle.unref?.();
    this.timer = { handle, atMs };
  }

  /** The targets due now, and the next time an event comes due or a claim runs out. */
  private readDue(types: readonly string[]) {
    const fromSeq = this.recovered ? 0 : this.bootSeq;
    const nowMs = this.options.nowMs();
    const lapsed = this.repo
      .lapsedClaims(fromSeq, types, nowMs)
      .filter((claim) => !this.held.has(claim.seq))
      .map((claim) => claim.target);
    return {
      due: [...new Set([...this.repo.dueTargets(fromSeq, types, nowMs), ...lapsed])],
      next: earliest(
        this.repo.nextDue(fromSeq, types, nowMs),
        this.repo.nextClaimLapse(fromSeq, types, nowMs),
      ),
    };
  }

  /** Runs a store step whose failure is counted and must not stop the Worker. */
  private guard<T>(run: () => T, fallback: T): T {
    try {
      return run();
    } catch (error) {
      this.report((telemetry) => telemetry.failure(error));
      return fallback;
    }
  }

  private report(run: (telemetry: BunnyInboxTelemetry) => void): void {
    const telemetry = this.options.telemetry;
    if (!telemetry) return;
    try {
      run(telemetry);
    } catch {
      // Telemetry never changes what the inbox does.
    }
  }
}

/** A delivery running: it never rejects, a throw is its answer. */
type Running = Promise<readonly BunnyInboxOutcome[] | { readonly thrown: unknown }>;
type Answer = Awaited<Running> | 'lapsed' | 'closed';

/**
 * A batch in the target's own order (spec 3.2): `event` and the events of its type that follow
 * it without a processable event of another type in between. Only what is due goes: an event not
 * due yet waits for its own time and, like one waiting for idle, holds nothing back; a due event
 * of another type ends the batch, so it is never passed over.
 */
function batchFrom(
  event: BunnyInboxEvent,
  pending: readonly BunnyInboxEvent[],
  seen: ReadonlySet<number>,
  nowMs: number,
): BunnyInboxEvent[] {
  const group = [event];
  for (const other of pending) {
    if (other.seq <= event.seq || seen.has(other.seq) || other.notBeforeMs > nowMs) continue;
    if (other.type !== event.type) break;
    group.push(other);
  }
  return group;
}

/** One outcome per event: a throw, a lapsed claim or a wrong count fails them all. */
function outcomesOf(
  type: string,
  answered: Exclude<Answer, 'closed'>,
  count: number,
): readonly BunnyInboxOutcome[] {
  let error: unknown;
  if (answered === 'lapsed') error = new BunnyInboxClaimLapsedError(type);
  else if ('thrown' in answered) error = answered.thrown;
  else if (answered.length === count) return answered;
  else
    error = new Error(`Bunny inbox delivery for ${type} answered ${answered.length} of ${count}`);
  return Array.from({ length: count }, () => ({ kind: 'failed', error }) as const);
}

/** A claim that ran out while its delivery still ran; the delivery itself did not fail. */
class BunnyInboxClaimLapsedError extends Error {
  override readonly name = 'BunnyInboxClaimLapsedError';
  constructor(type: string) {
    super(`Bunny inbox claim on ${type} ran out before its delivery returned`);
  }
}

type Wake = { readonly atMs: number; readonly targets: string[] };

/** The earlier of two wakes; both targets when they fall at the same moment. */
function earliest(a: Wake | undefined, b: Wake | undefined): Wake | undefined {
  if (!a || !b) return a ?? b;
  if (a.atMs !== b.atMs) return a.atMs < b.atMs ? a : b;
  return { atMs: a.atMs, targets: [...new Set([...a.targets, ...b.targets])] };
}

function terminal(status: BunnyInboxEvent['status']): BunnyInboxTerminalStatus | undefined {
  return status === 'pending' || status === 'claimed' ? undefined : status;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
