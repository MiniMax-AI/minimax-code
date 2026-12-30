import {
  IM_FINAL_REPLY_OUTLET,
  mainTurnEndedKey,
  type BunnyOutbox,
  type BunnyOutboxRecord,
} from '../../service/bunny-outbox/index.js';
import { settleInBackground } from '../../service/plugin-system/index.js';
import type {
  ChannelFinalReplies,
  ChannelReplyEventContext,
  ChannelTurnEnd,
  ChannelTurnReplyFacts,
} from '../../service/channel-system/index.js';
import { replyFactsOf, replyNeedsToken, storedReplyFacts } from './bunny-im-reply-facts.js';

/** The IM final-reply outlet's cursor name (spec 6.3, 6.6), named with the outbox's outlets. */
/** @internal Exported only for focused tests. */
export { IM_FINAL_REPLY_OUTLET };
/** Turns handed to the IM outlet, remembered this many; the oldest are let go. */
const MAX_CLAIMS = 1_024;
/**
 * How long the outlet waits, at a Turn's end record, for the terminal observer to hand that
 * Turn's facts over; past it the Turn is sent by its rows, as a Turn whose record is incomplete.
 */
const HAND_OVER_WAIT_MS = 10_000;

interface Claim {
  readonly context: ChannelReplyEventContext;
  /** Settles once the terminal observer handed the Turn's facts over, recorded or not. */
  readonly handedOver: Promise<void>;
  readonly settle: () => void;
  /** A WeChat context token of the reply address: kept here, never in the store. */
  contextToken?: string;
}

/**
 * Dispatch's IM outlet (6.3, 6.6). A main-conversation Turn whose end record was written in this
 * process is claimed from the terminal observer; when the Turn ends the observer reads its facts
 * (where the reply goes, its committed rows, its workspace) and hands them over, and they go into
 * the Turn's end record. The outlet reads the records on from its cursor, which moves before a
 * record is handed over, and decides a claimed Turn's final reply from its end record alone, by
 * the observer's own rules, typing included. An end record that holds no facts (their write
 * failed) is sent by the Turn's rows, as before (6.9). A record past the cursor of a Turn this process did not see end (written
 * before a restart) was not sent yet: it is sent by the same record. Its WeChat context token
 * stayed in the process that ended, so the address is read again from the Turn's persisted source;
 * a reply whose address cannot be read again is not sent, and counted as the outlet's failure.
 * A record read before the channel subsystem restored its chat clients (the records left from
 * before a restart, read as Bunny becomes ready) waits for them before it is sent; neither startup
 * nor the cursor waits. When their restore failed it is sent all the same, and counted as the
 * outlet's failure.
 */
export class FinalReplyOutlet {
  private replies: ChannelFinalReplies | undefined;
  private restoreSettled = false;
  private readonly claims = new Map<string, Claim>();

  constructor(
    private readonly outbox: BunnyOutbox,
    private readonly handOverWaitMs = HAND_OVER_WAIT_MS,
  ) {}

  attach(replies: ChannelFinalReplies): void {
    if (this.replies) return;
    this.replies = replies;
    if (replies.clientsRestored) settleInBackground(this.watchRestore(replies.clientsRestored));
    else this.restoreSettled = true;
    replies.bindHandoff({
      takes: (context) => this.claims.has(turnKey(context)),
      handOver: (context, facts) => this.handOver(context, facts),
    });
    this.outbox.addOutlet({ name: IM_FINAL_REPLY_OUTLET, deliver: (record) => this.send(record) });
  }

  private async watchRestore(clientsRestored: Promise<void>): Promise<void> {
    try {
      await clientsRestored;
    } catch {
      // Restore failure is observed by sends that started before it settled.
    } finally {
      this.restoreSettled = true;
    }
  }

  claim(context: ChannelReplyEventContext): void {
    if (!this.replies) return;
    let settle = () => undefined as void;
    const handedOver = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.claims.set(turnKey(context), { context, handedOver, settle });
    if (this.claims.size > MAX_CLAIMS) {
      const oldest = this.claims.keys().next().value;
      if (oldest !== undefined) this.claims.get(oldest)?.settle();
      if (oldest !== undefined) this.claims.delete(oldest);
    }
  }

  /** The Turn's facts go into its end record; the token of its address stays in memory. */
  private handOver(context: ChannelReplyEventContext, facts: ChannelTurnReplyFacts | undefined) {
    const key = turnKey(context);
    const claim = this.claims.get(key);
    if (!claim) return;
    try {
      const record = facts ? this.outbox.find(mainTurnEndedKey(context)) : undefined;
      if (!facts || !record) return;
      const stored = storedReplyFacts(facts, `${context.sessionId}:${context.turnId}`);
      if (stored.contextToken) claim.contextToken = stored.contextToken;
      this.outbox.update(record.dedupeKey, { ...record.payload, replyFacts: stored.facts });
    } finally {
      claim.settle();
    }
  }

  private async send(record: BunnyOutboxRecord): Promise<void> {
    const replies = this.replies;
    const end = replyOf(record.payload['reply']);
    if (record.kind !== 'main_turn_ended' || !record.turnId || !replies || !end) return;
    await this.sendTurn(replies, record, end, {
      sessionId: record.sessionId,
      turnId: record.turnId,
    });
  }

  private async sendTurn(
    replies: ChannelFinalReplies,
    record: BunnyOutboxRecord,
    end: ChannelTurnEnd,
    turn: { readonly sessionId: string; readonly turnId: string },
  ): Promise<void> {
    const clientsRestored = this.restoreSettled ? undefined : replies.clientsRestored;
    // The claim stays: the terminal observer may ask about this Turn after the outlet read it.
    const claim = this.claims.get(turnKey(turn));
    if (claim) await within(claim.handedOver, this.handOverWaitMs);
    // The record as it is now: the facts were written after the outlet first read it. A read the
    // store refuses keeps the record already in hand: ending the typing of a Turn that did end
    // matters more than the freshest facts, and a throw here would skip that end.
    let current = record;
    try {
      current = this.outbox.find(record.dedupeKey) ?? record;
    } catch {
      current = record;
    }
    const context = claim?.context ?? turn;
    const stored = current.payload['replyFacts'];
    const facts =
      stored === undefined
        ? undefined
        : await this.factsOf(stored, end, context, claim?.contextToken);
    await deliver(replies, context, facts ? { facts } : { end }, clientsRestored);
  }

  /**
   * The facts the end record keeps, with the address's context token: kept in memory by this
   * process, else read again from the Turn's persisted source.
   */
  private async factsOf(
    stored: unknown,
    end: ChannelTurnEnd,
    context: ChannelReplyEventContext,
    contextToken: string | undefined,
  ): Promise<ChannelTurnReplyFacts | undefined> {
    if (contextToken || !replyNeedsToken(stored)) return replyFactsOf(stored, end, contextToken);
    const route = await this.replies?.resolveRoute(context);
    const token = route?.address.contextToken;
    if (!token) throw new BunnyImReplyAddressLost(context);
    return replyFactsOf(stored, end, token);
  }
}

/**
 * Sends a Turn's final reply once the chat clients are back. A reply due to a chat that it could
 * not reach, and one sent after the clients' restore failed, is the outlet's failure (8.2).
 */
async function deliver(
  replies: ChannelFinalReplies,
  context: ChannelReplyEventContext,
  reply: { readonly facts: ChannelTurnReplyFacts } | { readonly end: ChannelTurnEnd },
  clientsRestored: Promise<void> | undefined,
): Promise<void> {
  let restoreFailure: unknown;
  try {
    await clientsRestored;
  } catch (error) {
    restoreFailure = error ?? new Error('Channel clients were not restored');
  }
  const outcome =
    'facts' in reply
      ? await replies.deliverFacts(context, reply.facts)
      : await replies.deliverTurnEnd(context, reply.end);
  if (outcome === 'unsent') throw new BunnyImReplyUnsent(context);
  if (restoreFailure !== undefined) throw new BunnyImClientsNotRestored(context, restoreFailure);
}

/** A reply sent after the channel subsystem failed to restore its chat clients. */
class BunnyImClientsNotRestored extends Error {
  override readonly name = 'BunnyImClientsNotRestored';
  readonly code = 'bunny_im_clients_not_restored';
  constructor(turn: { readonly sessionId: string; readonly turnId: string }, cause: unknown) {
    super(
      `The IM reply of ${turn.sessionId}:${turn.turnId} was sent after the chat clients failed to restore`,
      { cause },
    );
  }
}

/** A reply due to a chat a Bunny Turn answers that did not reach it; logged where it failed. */
class BunnyImReplyUnsent extends Error {
  override readonly name = 'BunnyImReplyUnsent';
  readonly code = 'bunny_im_reply_unsent';
  constructor(turn: { readonly sessionId: string; readonly turnId: string }) {
    super(`The IM reply of ${turn.sessionId}:${turn.turnId} did not reach its chat`);
  }
}

/** A reply whose chat address could not be read again after a restart: it is not sent. */
class BunnyImReplyAddressLost extends Error {
  override readonly name = 'BunnyImReplyAddressLost';
  readonly code = 'bunny_im_reply_address_lost';
  constructor(turn: { readonly sessionId: string; readonly turnId: string }) {
    super(`The IM reply address of ${turn.sessionId}:${turn.turnId} could not be read again`);
  }
}

/** Waits for the promise, at most this long. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function replyOf(value: unknown): ChannelTurnEnd | undefined {
  const reply = recordOf(value);
  const status = reply['status'];
  if (status !== 'completed' && status !== 'failed' && status !== 'aborted') return undefined;
  const error = stringOf(reply['error']);
  return { status, ...(error ? { error } : {}) };
}

function turnKey(turn: { readonly sessionId: string; readonly turnId: string }): string {
  return `${turn.sessionId}\0${turn.turnId}`;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
