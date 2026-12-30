import { and, asc, eq } from 'drizzle-orm';

import type { BunnyDb } from '../../../infra/db/bunny-store.js';
import { bunnyMessageReactions } from '../../../infra/db/schema/bunny-store.js';
import { isReactionEmoji, type BunnyMessageReaction } from './reaction-values.js';

export interface SetBunnyMessageReactionInput {
  readonly sessionId: string;
  readonly messageId: string;
  readonly partId: string;
  /** Absent or empty: take the bubble's emoji back. */
  readonly emoji?: string;
}

/** A request the reaction owner refuses; `status` is the HTTP status it answers with. */
export class BunnyMessageReactionError extends Error {
  constructor(
    readonly status: 400,
    readonly code: 'INVALID_ARGUMENTS',
    message: string,
  ) {
    super(message);
    this.name = 'BunnyMessageReactionError';
  }
}

const ID_LIMIT = 512;

/**
 * The user's emoji on Bunny's replies in its main conversation, at most one per bubble. Only the
 * current main conversation takes them. They are stored and shown back to the user; Bunny's Turns
 * do not read them yet.
 */
export function createBunnyMessageReactions(options: {
  readonly onChanged?: (change: {
    sessionId: string;
    messageId: string;
    partId: string;
    emoji: string | null;
    updatedAt: number;
  }) => void;
  readonly db: BunnyDb;
  readonly nowMs: () => number;
  readonly isMainConversation: (sessionId: string) => Promise<boolean>;
}) {
  const { db } = options;
  return {
    /** A session's reactions, oldest change first. */
    list: (sessionId: string): BunnyMessageReaction[] =>
      db
        .select()
        .from(bunnyMessageReactions)
        .where(eq(bunnyMessageReactions.sessionId, sessionId))
        .orderBy(asc(bunnyMessageReactions.updatedAtMs))
        .all(),

    async set(input: SetBunnyMessageReactionInput): Promise<BunnyMessageReaction | undefined> {
      const sessionId = requiredId(input.sessionId, 'session_id');
      const messageId = requiredId(input.messageId, 'message_id');
      const partId = requiredId(input.partId, 'part_id');
      const emoji = input.emoji ?? '';
      if (emoji && !isReactionEmoji(emoji)) throw invalid('emoji must be a single emoji');
      if (!(await options.isMainConversation(sessionId)))
        throw invalid('session_id is not the Bunny main conversation');
      const key = and(
        eq(bunnyMessageReactions.sessionId, sessionId),
        eq(bunnyMessageReactions.messageId, messageId),
        eq(bunnyMessageReactions.partId, partId),
      );
      const updatedAt = options.nowMs();
      const notify = () => {
        try {
          options.onChanged?.({ sessionId, messageId, partId, emoji: emoji || null, updatedAt });
        } catch {
          /* An observer cannot undo the committed reaction. */
        }
      };
      if (!emoji) {
        if (db.delete(bunnyMessageReactions).where(key).run().changes) notify();
        return undefined;
      }
      const changed = {
        emoji,
        updatedAtMs: updatedAt,
      };
      db.insert(bunnyMessageReactions)
        .values({ sessionId, messageId, partId, ...changed })
        .onConflictDoUpdate({
          target: [
            bunnyMessageReactions.sessionId,
            bunnyMessageReactions.messageId,
            bunnyMessageReactions.partId,
          ],
          set: changed,
        })
        .run();
      notify();
      return { sessionId, messageId, partId, ...changed };
    },
  };
}

export type BunnyMessageReactions = ReturnType<typeof createBunnyMessageReactions>;

function requiredId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > ID_LIMIT)
    throw invalid(`${field} is required`);
  return value;
}

function invalid(message: string): BunnyMessageReactionError {
  return new BunnyMessageReactionError(400, 'INVALID_ARGUMENTS', message);
}
