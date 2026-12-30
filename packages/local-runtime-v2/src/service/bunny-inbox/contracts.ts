/**
 * Bunny's inbox (event-driven phase one, spec 2–3). Every event that wakes the main conversation,
 * the user's own input included, is first written here as one row; the Worker is its only reader.
 * It decides only the order and the moment an event is handed over: it calls the delivery its
 * source registered, and never calls a model or decides whether a Session is busy.
 */
import type { BUNNY_INBOX_STATUSES } from '../../infra/db/schema/bunny-store.js';

/** The event types of phase one (spec 2.7). */
const BUNNY_INBOX_EVENT_TYPES = [
  /** The user sent the main conversation a message. */
  'user_message',
  /** The user answered a questionnaire of the main conversation. */
  'questionnaire_answer',
  /** The user settled an approval request of the main conversation. */
  'approval_result',
  /** A schedule fired into the main conversation. */
  'schedule_fired',
  /** A self-reminder of the main conversation fired. */
  'reminder_fired',
  /** Another Session sent the main conversation a message. */
  'peer_message',
  /** Background tasks for the main conversation ended. */
  'background_task_ended',
  /** A round of a task Session ended: its report to the main conversation. */
  'turn_ended',
  /** A review verdict of a task was recorded. */
  'verdict_recorded',
  /** A proactive briefing (daily or idle task return) queued for the main conversation. */
  'proactive_brief',
  /** A Turn of the main conversation ended; the Worker consumes it itself. */
  'main_turn_ended',
  /** A compaction or a context reset of the main conversation ended; the Worker consumes it. */
  'context_settled',
] as const;
export type BunnyInboxEventType = (typeof BUNNY_INBOX_EVENT_TYPES)[number];

/**
 * The idle signals (spec 3.7). The Worker consumes them itself: the events waiting for their
 * Session to go idle become due, then the signal ends done. No model Turn starts for them.
 */
export const BUNNY_IDLE_EVENT_TYPES = [
  'main_turn_ended',
  'context_settled',
] as const satisfies readonly BunnyInboxEventType[];

/** Who wrote an event (spec 2.3). */
type BunnyInboxProducer = 'user' | 'scheduler' | 'session' | 'worker' | 'runtime';

export type BunnyInboxStatus = (typeof BUNNY_INBOX_STATUSES)[number];
/** The five ways an event ends. */
export type BunnyInboxTerminalStatus = Exclude<BunnyInboxStatus, 'pending' | 'claimed'>;

export interface BunnyInboxEventInput {
  readonly type: BunnyInboxEventType;
  readonly producer: BunnyInboxProducer;
  /** The Session the event is handed to. */
  readonly targetSessionId: string;
  /** Unique: a second write of the same key is a no-op. */
  readonly dedupeKey: string;
  /**
   * Pointers for most events; the submitted request for a user input; the facts of the end for
   * `main_turn_ended` (spec 2.4).
   */
  readonly payload: Readonly<Record<string, unknown>>;
  /** The task Session a report or a verdict is about (spec 2.3). */
  readonly taskSessionId?: string;
  /** Not processed before then; absent is now. */
  readonly notBeforeMs?: number;
}

export interface BunnyInboxEvent {
  readonly seq: number;
  readonly type: string;
  readonly producer: string;
  readonly targetSessionId: string;
  readonly taskSessionId?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly dedupeKey: string;
  readonly notBeforeMs: number;
  readonly status: BunnyInboxStatus;
  readonly awaitingIdle: boolean;
  /** The tries that failed, and the one that ended the event; a deferral is none. */
  readonly attempts: number;
  readonly lastError?: string;
  readonly claimedUntilMs?: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs?: number;
}

/**
 * What became of one event in one delivery call:
 * - `done`: handed to a Turn of the target (the delivery returned with one); `result` goes to a
 *   waiting writer. An event only held in its source's own batch is not done yet (spec 3.5);
 * - `skipped`: its task was cancelled or taken over, or it was delivered already (spec 3.4);
 * - `expired`: too late to deliver;
 * - `wait`: the target is busy; the target's next idle signal takes it up again, or for a target
 *   that writes none, its next Turn end ({@link BunnyInbox.wakeIdle});
 * - `later`: not before `atMs` (a batch beat, a backoff, a cool-down, a busy Session's retry);
 *   like `wait`, it is not a failed try and does not count against the tries;
 * - `retarget`: it belongs to another Session now;
 * - `held`: handed to work that has not finished yet; it stays claimed for `forMs` and its source
 *   ends it with {@link BunnyInbox.endHold}, as for an event it held itself ({@link BunnyInbox.hold});
 * - `failed`: delivery threw; it is retried after a delay, then given up (spec 3.6). A user
 *   input, or a delivery a writer waits for, is given up at once.
 */
export type BunnyInboxOutcome =
  | { readonly kind: 'done'; readonly result?: unknown }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'expired'; readonly reason: string }
  | { readonly kind: 'wait' }
  | { readonly kind: 'later'; readonly atMs: number }
  | { readonly kind: 'retarget'; readonly sessionId: string }
  | { readonly kind: 'held'; readonly forMs: number }
  | { readonly kind: 'failed'; readonly error: unknown };

/** The delivery a source registers for its event type (spec 3.5). */
export interface BunnyInboxProcessor {
  /**
   * When an event of this type for a target is due, the due events of that type that follow it
   * in the target's order, up to the next due event of another type, go to one call: the delivery
   * decides which go together. Without it, events go one at a time.
   */
  readonly batch?: boolean;
  /** One outcome per event, in the same order. A throw fails them all. */
  process(events: readonly BunnyInboxEvent[]): Promise<readonly BunnyInboxOutcome[]>;
  /**
   * The inbox gave an event of this type up (spec 3.6): the source may write it again, as it
   * delivered it again before. What it throws is only logged and counted.
   */
  gaveUp?(event: BunnyInboxEvent): void | Promise<void>;
}

/** What a writer waiting on its event hears once the event ended. */
export interface BunnyInboxSettlement {
  readonly status: BunnyInboxTerminalStatus;
  readonly result?: unknown;
  readonly error?: unknown;
}

/** The inbox's observability; nothing it does may change what the inbox does. */
export interface BunnyInboxTelemetry {
  /** An event reached one of the five terminal states. */
  settled(event: BunnyInboxEvent, facts: { readonly waitedMs: number }): void;
  /** Delivery failed and the event will be tried again. */
  retried(event: BunnyInboxEvent): void;
  /** A write, a store read, a delivery or giving up failed; `event` when it is about one. */
  failure(error: unknown, event?: BunnyInboxEvent): void;
}

/** An event the Worker gave up on after its tries ran out; counted once, as an inbox failure. */
export class BunnyInboxGaveUpError extends Error {
  override readonly name = 'BunnyInboxGaveUpError';
  readonly code = 'bunny_inbox_gave_up';
  constructor(
    readonly event: { readonly seq: number; readonly type: string },
    override readonly cause: unknown,
  ) {
    super(
      `Bunny inbox gave up event ${event.seq} (${event.type}): ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/** How a source writes an event. */
export interface BunnyInboxAppendOptions {
  /**
   * A source writing again what it wrote before (spec 3.6), at startup, at a backstop or once the
   * inbox gave it up: when the newest event under the key ended without being handed over
   * (abandoned or expired), it is written again under the next generation of the key
   * (`<key>:renew-<n>`, with no limit on generations), as the source delivers it again today. A
   * newest event still open, done, skipped or bypassed is left as it is.
   */
  readonly renew?: boolean;
}

/** The inbox the sources and the Bunny composition use. */
export interface BunnyInbox {
  /**
   * Writes one event and wakes the Worker. Returns the event, or undefined when its dedupe key
   * was already written (nothing changes then, unless `renew` writes a new generation). Throws
   * when the Bunny store cannot write it.
   */
  append(
    input: BunnyInboxEventInput,
    options?: BunnyInboxAppendOptions,
  ): BunnyInboxEvent | undefined;
  /**
   * Writes one event and resolves once it ended in this process. A key already written resolves
   * when that event ends, or at once with its terminal state. While a writer waits, a delivery of
   * the event that throws is not tried again: the event is given up with that error (spec 3.6).
   */
  appendAndWait(input: BunnyInboxEventInput): Promise<BunnyInboxSettlement>;
  /** Adds the delivery of one event type; a second one for a type replaces the first. */
  register(type: BunnyInboxEventType, processor: BunnyInboxProcessor): void;
  /** Whether events of this type are taken up: a registered delivery, or one the Worker owns. */
  handled(type: BunnyInboxEventType): boolean;
  /** A startup step that writes the events the last process left unwritten (spec 4.2). */
  addReconciliation(name: string, run: () => Promise<void>): void;
  /**
   * The target's events are read again now. What waits for the target to go idle keeps waiting:
   * only an idle signal (`main_turn_ended`, `context_settled`) the Worker takes up frees it, or
   * {@link wakeIdle} for a target that writes none.
   */
  recheck(sessionId: string): void;
  /**
   * A Session that is not a main conversation ended or settled a Turn: it writes no idle signal,
   * so what waits for it to go idle is due now and read again (spec 3.5). A main conversation's
   * waits end only with its own idle signals. Never throws.
   */
  wakeIdle(sessionId: string): void;
  /** Every target with open events of this type is read again, as {@link recheck} reads one. */
  recheckAll(type: BunnyInboxEventType): void;
  /** The pending event written under this key, held for later, is due now. */
  dueNow(dedupeKey: string): void;
  /**
   * A source's own backstop (spec 4.2) tries its waiting events again: the event under this key,
   * or every open event of this type, no longer waits for its target to go idle. Only a source's
   * periodic, retry-limited backstop calls it; every other wait ends with an idle signal.
   */
  retryWaiting(
    query: { readonly dedupeKey: string } | { readonly type: BunnyInboxEventType },
  ): void;
  /** The event written under this dedupe key, if any. */
  find(dedupeKey: string): BunnyInboxEvent | undefined;
  /**
   * Rewrites the payload of the event still open under this dedupe key, keeping when it becomes
   * due: a source reporting the same key again says what its entry is now, so the delivery that
   * goes out is its newest state, not the one written first. Undefined once the event ended.
   */
  replaceOpenPayload(
    dedupeKey: string,
    payload: Readonly<Record<string, unknown>>,
  ): BunnyInboxEvent | undefined;
  /** The event with this sequence number, if any. */
  get(seq: number): BunnyInboxEvent | undefined;
  /** Open events of a type about a task Session, oldest first. */
  open(query: {
    readonly type: BunnyInboxEventType;
    readonly taskSessionId: string;
  }): readonly BunnyInboxEvent[];
  /** Pending or open events of a type targeting one main Session, oldest first. */
  openForTarget?(query: {
    readonly type: BunnyInboxEventType;
    readonly targetSessionId: string;
    readonly pendingOnly?: boolean;
  }): readonly BunnyInboxEvent[];
  /** Newest done event of a type about a task Session matching a dedupe-key prefix, if any. */
  latestDoneForTask?(query: {
    readonly type: BunnyInboxEventType;
    readonly taskSessionId: string;
    readonly dedupeKeyPrefix?: string;
  }): BunnyInboxEvent | undefined;
  /**
   * When the batch of this type now collecting for the target becomes due: the earliest time
   * still to come among its pending events that do not wait for idle; undefined when none
   * collects. A source that batches joins a new event to that batch by writing it with this
   * time, so the batch's window runs from its first event (spec 4.2). Never throws: an unreadable
   * store reads as none collecting.
   */
  collectingUntil(query: {
    readonly type: BunnyInboxEventType;
    readonly targetSessionId: string;
  }): number | undefined;
  /**
   * Ends a pending event as bypassed: its entry ran it itself, so the Worker never hands it out
   * (spec 5.3). False once the event left `pending`: the Worker started it first.
   */
  bypass(seq: number): boolean;
  /**
   * An entry runs a pending event inside work that has not finished yet: the event is claimed for
   * `forMs`, so the Worker does not hand it out meanwhile. The entry ends it with {@link endHold}
   * or gives it back with {@link releaseHold}. A hold never ended goes back to pending once `forMs`
   * passes, or at the next start ({@link recover}), so work that died with its process loses no
   * event. False once the event left `pending`.
   */
  hold(seq: number, forMs: number): boolean;
  /**
   * Ends a held event (by {@link hold} or a `held` outcome) once its work finished: `done` when a
   * delivery handed it over, `bypassed` when its entry ran it. A hold that ran out may be pending
   * again; it ends too. False once it ended.
   */
  endHold(seq: number, status: 'done' | 'bypassed'): boolean;
  /** Gives a held event back: pending again and taken up as before. False when it is not held. */
  releaseHold(seq: number): boolean;
  /**
   * Readiness: events written from now on are taken up; older ones wait for {@link recover}.
   * `storeEmpty`: the store holds nothing yet, so there is nothing older and it is not read.
   */
  ready(options?: { readonly storeEmpty?: boolean }): void;
  /**
   * Startup recovery: claims the previous process held go back to pending, the events waiting for
   * idle are due again, user inputs the previous process left open are given up, the
   * reconciliations run, and every open event is taken up. Ended events are kept (spec 3.8).
   */
  recover(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
