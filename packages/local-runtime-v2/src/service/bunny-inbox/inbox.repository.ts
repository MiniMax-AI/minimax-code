import { and, asc, desc, eq, gt, gte, inArray, lt, lte, max, min, or, sql } from 'drizzle-orm';

import type { BunnyDb } from '../../infra/db/bunny-store.js';
import { bunnyInbox } from '../../infra/db/schema/bunny-store.js';
import type {
  BunnyInboxEvent,
  BunnyInboxEventInput,
  BunnyInboxStatus,
  BunnyInboxTerminalStatus,
} from './contracts.js';

type Row = typeof bunnyInbox.$inferSelect;

const OPEN: readonly BunnyInboxStatus[] = ['pending', 'claimed'];
/** The ends of an event that was never handed over: a source writing it again renews it. */
const UNDELIVERED: readonly BunnyInboxStatus[] = ['abandoned', 'expired'];
/** What a key's later generations add to it: `<key>:renew-<n>`. */
const RENEWAL = ':renew-';
/** Longest error text a row keeps; the full one is in the warn log. */
const MAX_ERROR_LENGTH = 500;

/**
 * Inbox rows in the Bunny store. Only the inbox service uses it: it carries the claim and finish
 * conditions (a row ends once, only from an open state) the Worker relies on.
 */
export class BunnyInboxRepository {
  constructor(private readonly db: BunnyDb) {}

  /** The new row, or undefined when the dedupe key was already written. */
  insert(input: BunnyInboxEventInput, nowMs: number): BunnyInboxEvent | undefined {
    const row = this.db
      .insert(bunnyInbox)
      .values({
        type: input.type,
        producer: input.producer,
        targetSessionId: input.targetSessionId,
        ...(input.taskSessionId ? { taskSessionId: input.taskSessionId } : {}),
        payload: { ...input.payload },
        dedupeKey: input.dedupeKey,
        notBeforeMs: Math.max(0, input.notBeforeMs ?? nowMs),
        status: 'pending',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      })
      .onConflictDoNothing({ target: bunnyInbox.dedupeKey })
      .returning()
      .get();
    return row ? toEvent(row) : undefined;
  }

  /**
   * Rewrites an open row's payload under its dedupe key, keeping when it becomes due: a source
   * writing the same key again says what its event is now. Undefined once the row ended.
   */
  replaceOpenPayload(
    dedupeKey: string,
    payload: Readonly<Record<string, unknown>>,
    nowMs: number,
  ): BunnyInboxEvent | undefined {
    const row = this.db
      .update(bunnyInbox)
      .set({ payload: { ...payload }, updatedAtMs: updatedAt(nowMs) })
      .where(and(eq(bunnyInbox.dedupeKey, dedupeKey), inArray(bunnyInbox.status, OPEN)))
      .returning()
      .get();
    return row ? toEvent(row) : undefined;
  }

  /**
   * The new row under the key, or under its next generation (`<key>:renew-<n>`) when the newest
   * row written under the key ended undelivered (abandoned or expired); undefined when it is open
   * or ended otherwise. A generation is written only after the one before ended, so the newest
   * one speaks for all of them; there is no limit on generations. One commit, so two writers
   * never take the same generation.
   */
  insertOrRenew(input: BunnyInboxEventInput, nowMs: number): BunnyInboxEvent | undefined {
    const key = input.dedupeKey;
    const renewal = `${key}${RENEWAL}`;
    // One connection: the statements below run inside this transaction.
    return this.db.transaction(() => {
      // The key, or one starting with `<key>:renew-`: every such key sorts from that prefix up to
      // the same prefix with its last character's successor, read off the dedupe key's index.
      const newest = this.db
        .select()
        .from(bunnyInbox)
        .where(
          or(
            eq(bunnyInbox.dedupeKey, key),
            and(
              gte(bunnyInbox.dedupeKey, renewal),
              lt(bunnyInbox.dedupeKey, `${key}${RENEWAL.slice(0, -1)}.`),
            ),
          ),
        )
        .orderBy(desc(bunnyInbox.seq))
        .limit(1)
        .get();
      if (!newest) return this.insert(input, nowMs);
      if (!UNDELIVERED.includes(newest.status)) return undefined;
      const generation =
        newest.dedupeKey === key ? 0 : Number(newest.dedupeKey.slice(renewal.length));
      return this.insert({ ...input, dedupeKey: `${renewal}${String(generation + 1)}` }, nowMs);
    });
  }

  byDedupeKey(dedupeKey: string): BunnyInboxEvent | undefined {
    const row = this.db.select().from(bunnyInbox).where(eq(bunnyInbox.dedupeKey, dedupeKey)).get();
    return row ? toEvent(row) : undefined;
  }

  get(seq: number): BunnyInboxEvent | undefined {
    const row = this.db.select().from(bunnyInbox).where(eq(bunnyInbox.seq, seq)).get();
    return row ? toEvent(row) : undefined;
  }

  maxSeq(): number {
    return (
      this.db
        .select({ seq: max(bunnyInbox.seq) })
        .from(bunnyInbox)
        .get()?.seq ?? 0
    );
  }

  /** Newest done event of `type` about `taskSessionId`, using `dedupe_key` index when prefixed. */
  latestDoneForTask(
    type: string,
    taskSessionId: string,
    dedupeKeyPrefix?: string,
  ): BunnyInboxEvent | undefined {
    const keyFilter = dedupeKeyPrefix
      ? or(
          eq(bunnyInbox.dedupeKey, dedupeKeyPrefix),
          and(
            gte(bunnyInbox.dedupeKey, `${dedupeKeyPrefix}:`),
            lt(bunnyInbox.dedupeKey, `${dedupeKeyPrefix};`),
          ),
        )
      : undefined;
    const row = this.db
      .select()
      .from(bunnyInbox)
      .where(
        and(
          eq(bunnyInbox.type, type),
          eq(bunnyInbox.taskSessionId, taskSessionId),
          eq(bunnyInbox.status, 'done'),
          ...(keyFilter ? [keyFilter] : []),
        ),
      )
      .orderBy(desc(bunnyInbox.seq))
      .limit(1)
      .get();
    return row ? toEvent(row) : undefined;
  }

  /** The target's open events, oldest first. */
  open(targetSessionId: string): BunnyInboxEvent[] {
    return this.db
      .select()
      .from(bunnyInbox)
      .where(and(eq(bunnyInbox.targetSessionId, targetSessionId), inArray(bunnyInbox.status, OPEN)))
      .orderBy(asc(bunnyInbox.seq))
      .all()
      .map(toEvent);
  }

  /**
   * The earliest due time after `afterMs` among the target's pending events of `type` that do
   * not wait for idle; undefined when there is none.
   */
  collectingUntil(type: string, targetSessionId: string, afterMs: number): number | undefined {
    const at = this.db
      .select({ at: min(bunnyInbox.notBeforeMs) })
      .from(bunnyInbox)
      .where(
        and(
          eq(bunnyInbox.targetSessionId, targetSessionId),
          eq(bunnyInbox.type, type),
          eq(bunnyInbox.status, 'pending'),
          eq(bunnyInbox.awaitingIdle, false),
          gt(bunnyInbox.notBeforeMs, afterMs),
        ),
      )
      .get()?.at;
    return at ?? undefined;
  }

  /** Every Session with an open event, of `type` when given. */
  openTargets(type?: string): string[] {
    return this.db
      .selectDistinct({ target: bunnyInbox.targetSessionId })
      .from(bunnyInbox)
      .where(
        and(
          inArray(bunnyInbox.status, OPEN),
          type === undefined ? undefined : eq(bunnyInbox.type, type),
        ),
      )
      .all()
      .map((row) => row.target);
  }

  /** Open events of a type about a task Session, oldest first. */
  openForTask(type: string, taskSessionId: string): BunnyInboxEvent[] {
    return this.db
      .select()
      .from(bunnyInbox)
      .where(
        and(
          eq(bunnyInbox.taskSessionId, taskSessionId),
          eq(bunnyInbox.type, type),
          inArray(bunnyInbox.status, OPEN),
        ),
      )
      .orderBy(asc(bunnyInbox.seq))
      .all()
      .map(toEvent);
  }

  /** Pending or open events of a type targeting one Session, oldest first. */
  openForTarget(
    type: string,
    targetSessionId: string,
    pendingOnly = false,
  ): BunnyInboxEvent[] {
    return this.db
      .select()
      .from(bunnyInbox)
      .where(
        and(
          eq(bunnyInbox.targetSessionId, targetSessionId),
          eq(bunnyInbox.type, type),
          pendingOnly ? eq(bunnyInbox.status, 'pending') : inArray(bunnyInbox.status, OPEN),
        ),
      )
      .orderBy(asc(bunnyInbox.seq))
      .all()
      .map(toEvent);
  }

  /** The targets of pending events of one of `types`, not waiting for idle, due by `nowMs`. */
  dueTargets(fromSeq: number, types: readonly string[], nowMs: number): string[] {
    if (!types.length) return [];
    return this.db
      .selectDistinct({ target: bunnyInbox.targetSessionId })
      .from(bunnyInbox)
      .where(
        and(
          eq(bunnyInbox.status, 'pending'),
          eq(bunnyInbox.awaitingIdle, false),
          gt(bunnyInbox.seq, fromSeq),
          lte(bunnyInbox.notBeforeMs, nowMs),
          inArray(bunnyInbox.type, [...types]),
        ),
      )
      .all()
      .map((row) => row.target);
  }

  /**
   * When the earliest pending event of one of `types` that does not wait for idle becomes due
   * after `afterMs`, and the targets due then, among events with `seq` above `fromSeq`.
   */
  nextDue(
    fromSeq: number,
    types: readonly string[],
    afterMs: number,
  ): { atMs: number; targets: string[] } | undefined {
    if (!types.length) return undefined;
    // Only the earliest time and its targets are read, however many events wait for later.
    const waiting = and(
      eq(bunnyInbox.status, 'pending'),
      eq(bunnyInbox.awaitingIdle, false),
      gt(bunnyInbox.seq, fromSeq),
      inArray(bunnyInbox.type, [...types]),
    );
    const atMs = this.db
      .select({ at: min(bunnyInbox.notBeforeMs) })
      .from(bunnyInbox)
      .where(and(waiting, gt(bunnyInbox.notBeforeMs, afterMs)))
      .get()?.at;
    if (atMs === null || atMs === undefined) return undefined;
    const targets = this.db
      .selectDistinct({ target: bunnyInbox.targetSessionId })
      .from(bunnyInbox)
      .where(and(waiting, eq(bunnyInbox.notBeforeMs, atMs)))
      .all()
      .map((row) => row.target);
    return { atMs, targets };
  }

  /**
   * The claims on events of one of `types`, with `seq` above `fromSeq`, that ran out before
   * `nowMs`: a pass over their target gives back the ones this process does not hold.
   */
  lapsedClaims(
    fromSeq: number,
    types: readonly string[],
    nowMs: number,
  ): { seq: number; target: string }[] {
    if (!types.length) return [];
    return this.db
      .select({ seq: bunnyInbox.seq, target: bunnyInbox.targetSessionId })
      .from(bunnyInbox)
      .where(
        and(
          eq(bunnyInbox.status, 'claimed'),
          gt(bunnyInbox.seq, fromSeq),
          lt(bunnyInbox.claimedUntilMs, nowMs),
          inArray(bunnyInbox.type, [...types]),
        ),
      )
      .all();
  }

  /**
   * When the earliest claim on an event of one of `types` still running at `nowMs` runs out (the
   * first moment `releaseClaims` gives it back), and the targets of the claims running out then.
   */
  nextClaimLapse(
    fromSeq: number,
    types: readonly string[],
    nowMs: number,
  ): { atMs: number; targets: string[] } | undefined {
    if (!types.length) return undefined;
    const running = and(
      eq(bunnyInbox.status, 'claimed'),
      gt(bunnyInbox.seq, fromSeq),
      inArray(bunnyInbox.type, [...types]),
    );
    const until = this.db
      .select({ at: min(bunnyInbox.claimedUntilMs) })
      .from(bunnyInbox)
      .where(and(running, gte(bunnyInbox.claimedUntilMs, nowMs)))
      .get()?.at;
    if (until === null || until === undefined) return undefined;
    const targets = this.db
      .selectDistinct({ target: bunnyInbox.targetSessionId })
      .from(bunnyInbox)
      .where(and(running, eq(bunnyInbox.claimedUntilMs, until)))
      .all()
      .map((row) => row.target);
    return { atMs: until + 1, targets };
  }

  /** Claims the pending ones among `seqs`; answers the seqs it claimed. */
  claim(seqs: readonly number[], claimedUntilMs: number, nowMs: number): number[] {
    if (!seqs.length) return [];
    return this.db
      .update(bunnyInbox)
      .set({ status: 'claimed', claimedUntilMs, updatedAtMs: updatedAt(nowMs) })
      .where(and(inArray(bunnyInbox.seq, [...seqs]), eq(bunnyInbox.status, 'pending')))
      .returning({ seq: bunnyInbox.seq })
      .all()
      .map((row) => row.seq);
  }

  /** A claimed event stays claimed until `claimedUntilMs`; nothing changes once it ended. */
  extendClaim(seq: number, claimedUntilMs: number, nowMs: number): void {
    this.db
      .update(bunnyInbox)
      .set({ claimedUntilMs, updatedAtMs: updatedAt(nowMs) })
      .where(and(eq(bunnyInbox.seq, seq), eq(bunnyInbox.status, 'claimed')))
      .run();
  }

  /** Back to pending; an attempt counts only when delivery failed. */
  release(
    seq: number,
    patch: {
      readonly notBeforeMs?: number;
      readonly awaitingIdle?: boolean;
      readonly targetSessionId?: string;
      readonly error?: string;
      readonly attempted?: boolean;
    },
    nowMs: number,
  ): void {
    this.db
      .update(bunnyInbox)
      .set({
        status: 'pending',
        claimedUntilMs: null,
        awaitingIdle: patch.awaitingIdle === true,
        updatedAtMs: updatedAt(nowMs),
        ...(patch.notBeforeMs === undefined ? {} : { notBeforeMs: patch.notBeforeMs }),
        ...(patch.targetSessionId ? { targetSessionId: patch.targetSessionId } : {}),
        ...(patch.error === undefined ? {} : { lastError: clip(patch.error) }),
        ...(patch.attempted ? { attempts: sql`${bunnyInbox.attempts} + 1` } : {}),
      })
      .where(and(eq(bunnyInbox.seq, seq), inArray(bunnyInbox.status, OPEN)))
      .run();
  }

  /**
   * Ends an event, only from one of `from` (default: either open state). Undefined when it was
   * not in one: someone else ended it first.
   */
  finish(
    seq: number,
    status: BunnyInboxTerminalStatus,
    patch: {
      readonly error?: string;
      readonly attempted: boolean;
      readonly from?: readonly BunnyInboxStatus[];
    },
    nowMs: number,
  ): BunnyInboxEvent | undefined {
    const row = this.db
      .update(bunnyInbox)
      .set({
        status,
        claimedUntilMs: null,
        awaitingIdle: false,
        updatedAtMs: updatedAt(nowMs),
        finishedAtMs: nowMs,
        ...(patch.error === undefined ? {} : { lastError: clip(patch.error) }),
        ...(patch.attempted ? { attempts: sql`${bunnyInbox.attempts} + 1` } : {}),
      })
      .where(and(eq(bunnyInbox.seq, seq), inArray(bunnyInbox.status, [...(patch.from ?? OPEN)])))
      .returning()
      .get();
    return row ? toEvent(row) : undefined;
  }

  /** Claims nobody in this process holds: from a process that ended, or whose lease ran out. */
  releaseClaims(options: {
    readonly heldHere: ReadonlySet<number>;
    readonly targetSessionId?: string;
    readonly expiredBeforeMs?: number;
    readonly nowMs: number;
  }): number[] {
    const released: number[] = [];
    for (const row of this.db
      .select({ seq: bunnyInbox.seq, until: bunnyInbox.claimedUntilMs })
      .from(bunnyInbox)
      .where(
        and(
          eq(bunnyInbox.status, 'claimed'),
          options.targetSessionId === undefined
            ? undefined
            : eq(bunnyInbox.targetSessionId, options.targetSessionId),
        ),
      )
      .all()) {
      if (options.heldHere.has(row.seq)) continue;
      if (options.expiredBeforeMs !== undefined && (row.until ?? 0) >= options.expiredBeforeMs)
        continue;
      this.release(row.seq, {}, options.nowMs);
      released.push(row.seq);
    }
    return released;
  }

  /** Waiting events of one key or type stop waiting for idle; answers their targets. */
  retryWaiting(
    query: { readonly dedupeKey: string } | { readonly type: string },
    nowMs: number,
  ): string[] {
    const rows = this.db
      .update(bunnyInbox)
      .set({
        awaitingIdle: false,
        notBeforeMs: sql`min(${bunnyInbox.notBeforeMs}, ${nowMs})`,
        updatedAtMs: updatedAt(nowMs),
      })
      .where(
        and(
          'dedupeKey' in query
            ? eq(bunnyInbox.dedupeKey, query.dedupeKey)
            : eq(bunnyInbox.type, query.type),
          eq(bunnyInbox.status, 'pending'),
          eq(bunnyInbox.awaitingIdle, true),
        ),
      )
      .returning({ target: bunnyInbox.targetSessionId })
      .all();
    return [...new Set(rows.map((row) => row.target))];
  }

  /** A pending event held for later is due now; the event, or undefined when none is pending. */
  dueNow(dedupeKey: string, nowMs: number): BunnyInboxEvent | undefined {
    const row = this.db
      .update(bunnyInbox)
      .set({
        notBeforeMs: sql`min(${bunnyInbox.notBeforeMs}, ${nowMs})`,
        updatedAtMs: updatedAt(nowMs),
      })
      .where(and(eq(bunnyInbox.dedupeKey, dedupeKey), eq(bunnyInbox.status, 'pending')))
      .returning()
      .get();
    return row ? toEvent(row) : undefined;
  }

  /**
   * An idle signal taken up (spec 3.7): its target's waiting events are due again and the signal
   * ends done, in one commit, so no reader sees a waiting event freed while the signal that freed
   * it is still pending (verify S03). Undefined when the signal had already left `pending`; then
   * nothing changes.
   */
  consumeIdle(
    signal: { readonly seq: number; readonly targetSessionId: string },
    nowMs: number,
  ): BunnyInboxEvent | undefined {
    // One connection: the statements below run inside this transaction.
    return this.db.transaction(() => {
      const ended = this.finish(signal.seq, 'done', { attempted: true, from: ['pending'] }, nowMs);
      if (ended) this.wakeIdle(signal.targetSessionId, nowMs);
      return ended;
    });
  }

  /** The events waiting for their target to go idle (one target, or all) are due again now. */
  wakeIdle(targetSessionId: string | undefined, nowMs: number): void {
    this.db
      .update(bunnyInbox)
      .set({
        awaitingIdle: false,
        notBeforeMs: sql`min(${bunnyInbox.notBeforeMs}, ${nowMs})`,
        updatedAtMs: updatedAt(nowMs),
      })
      .where(
        and(
          targetSessionId === undefined
            ? undefined
            : eq(bunnyInbox.targetSessionId, targetSessionId),
          eq(bunnyInbox.status, 'pending'),
          eq(bunnyInbox.awaitingIdle, true),
        ),
      )
      .run();
  }
}

/**
 * When a row changed: now, but never before it was written, so a wall clock set back cannot fail
 * the update against the table's timestamp check.
 */
function updatedAt(nowMs: number) {
  return sql<number>`max(${bunnyInbox.createdAtMs}, ${nowMs})`;
}

function clip(text: string): string {
  return text.length > MAX_ERROR_LENGTH ? text.slice(0, MAX_ERROR_LENGTH) : text;
}

function toEvent(row: Row): BunnyInboxEvent {
  return {
    seq: row.seq,
    type: row.type,
    producer: row.producer,
    targetSessionId: row.targetSessionId,
    ...(row.taskSessionId ? { taskSessionId: row.taskSessionId } : {}),
    payload: row.payload,
    dedupeKey: row.dedupeKey,
    notBeforeMs: row.notBeforeMs,
    status: row.status,
    awaitingIdle: row.awaitingIdle,
    attempts: row.attempts,
    ...(row.lastError === null ? {} : { lastError: row.lastError }),
    ...(row.claimedUntilMs === null ? {} : { claimedUntilMs: row.claimedUntilMs }),
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
    ...(row.finishedAtMs === null ? {} : { finishedAtMs: row.finishedAtMs }),
  };
}
