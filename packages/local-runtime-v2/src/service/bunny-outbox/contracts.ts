/**
 * Bunny's outbox (event-driven phase one, spec 6): the main conversation's output the user sees.
 * Writers record one row per `send_to_user` call and per main-conversation Turn end; dispatch is
 * the only reader. Synchronous outlets get a record where it is written; asynchronous outlets (IM)
 * read on from a cursor kept in the store.
 */
import type { BUNNY_OUTBOX_KINDS } from '../../infra/db/schema/bunny-store.js';

export type BunnyOutboxKind = (typeof BUNNY_OUTBOX_KINDS)[number];

/**
 * The outlets the outbox dispatches to (spec 6.3), named once: the outlets register under these,
 * and the telemetry labels them from the same names.
 */
export const IM_FINAL_REPLY_OUTLET = 'im.final_reply';
export const DESKTOP_STREAM_OUTLET = 'desktop.stream';

/** Dedupe key of a main-conversation `send_to_user` call record in the outbox (spec 6.1). */
export function outboxMessageKey(call: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly toolCallId: string;
}): string {
  return `message:${call.sessionId}:${call.turnId}:${call.messageId}:${call.toolCallId}`;
}

/** Dedupe key of a main-conversation Turn's end record in the outbox (spec 6.1, 6.6). */
export function mainTurnEndedKey(turn: {
  readonly sessionId: string;
  readonly turnId: string;
}): string {
  return `main_turn_ended:${turn.sessionId}:${turn.turnId}`;
}

export interface BunnyOutboxRecordInput {
  readonly kind: BunnyOutboxKind;
  /** The main conversation that spoke or ran the Turn. */
  readonly sessionId: string;
  readonly turnId?: string;
  /** The IM chat the work came from; absent when it started on the desktop. */
  readonly originChannel?: Readonly<Record<string, unknown>>;
  readonly payload: Readonly<Record<string, unknown>>;
  /** Unique: a second write of the same key is a no-op. */
  readonly dedupeKey: string;
}

export interface BunnyOutboxRecord {
  readonly seq: number;
  readonly kind: BunnyOutboxKind;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly originChannel?: Readonly<Record<string, unknown>>;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly dedupeKey: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/**
 * What a write did. A write the store refused was tried again in place and is `failed`: nothing
 * was recorded, and the caller hands its frame or event on as before (spec 6.9).
 */
export type BunnyOutboxWrite =
  | { readonly status: 'written'; readonly record: BunnyOutboxRecord }
  | { readonly status: 'duplicate' }
  | { readonly status: 'failed'; readonly error: unknown };

/** What a change did: `unchanged` when no record was written under the key. */
export type BunnyOutboxUpdate =
  | { readonly status: 'updated'; readonly record: BunnyOutboxRecord }
  | { readonly status: 'unchanged' }
  | { readonly status: 'failed'; readonly error: unknown };

/**
 * An asynchronous outlet (spec 6.3). It reads every record after its cursor in order; the cursor
 * moves past a record before it is handed over, so a record is never handed over twice, and a
 * failure is only logged. A record is handed over without waiting for the one before it to settle.
 */
export interface BunnyOutboxOutlet {
  readonly name: string;
  deliver(record: BunnyOutboxRecord): Promise<void>;
}

/** The outbox's observability; nothing it does may change what the outbox does. */
export interface BunnyOutboxTelemetry {
  /** A record was written. */
  recorded(record: BunnyOutboxRecord): void;
  /** A write gave up after its retries, a read failed, or an outlet failed a record. */
  failure(
    error: unknown,
    facts: {
      readonly op: 'append' | 'update' | 'read' | 'outlet';
      readonly kind?: BunnyOutboxKind;
      readonly outlet?: string;
    },
  ): void;
}

/** An outlet failed on a record; counted once, as a dispatch failure. */
export class BunnyOutboxDeliveryError extends Error {
  override readonly name = 'BunnyOutboxDeliveryError';
  readonly code = 'bunny_outbox_outlet_failed';
  constructor(
    readonly outlet: string,
    readonly record: { readonly seq: number; readonly kind: string },
    override readonly cause: unknown,
  ) {
    super(
      `Bunny outbox outlet ${outlet} failed record ${record.seq} (${record.kind}): ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

export interface BunnyOutbox {
  /** Writes one record; a written one wakes the asynchronous outlets. Never throws. */
  append(input: BunnyOutboxRecordInput): BunnyOutboxWrite;
  /**
   * Replaces the payload of the record written under this key: a Turn end takes the facts its IM
   * reply is decided from once they are read (spec 6.1, 6.6). Never throws.
   */
  update(dedupeKey: string, payload: Readonly<Record<string, unknown>>): BunnyOutboxUpdate;
  find(dedupeKey: string): BunnyOutboxRecord | undefined;
  /**
   * Adds an asynchronous outlet; it reads on from its cursor once the outbox started. An outlet
   * that never had a cursor reads only what is written after it was registered: what was written
   * before it is not sent. Registering touches no store.
   */
  addOutlet(outlet: BunnyOutboxOutlet): void;
  /** The last record an outlet took; 0 when it took none yet. */
  position(outlet: string): number;
  /**
   * Startup: every outlet reads on from its cursor and hands its records over; it settles without
   * waiting for their sends. Records are kept (spec 6.10).
   */
  start(): Promise<void>;
  /** Settles what the outlets are reading and sending now. */
  idle(): Promise<void>;
  /** Stops writes; records written before it are still handed over, their sends not waited for. */
  close(): Promise<void>;
}
