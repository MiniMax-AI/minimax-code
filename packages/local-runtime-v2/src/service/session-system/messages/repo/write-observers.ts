import { eq } from 'drizzle-orm';

import type { AppDb } from '../../../../infra/db/client.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
import { invalidateVerifiedForkPrefix } from './boundary-queries/prefix-watermark.js';

/** What decides which observers see a Session's message writes; fixed when the Session is created. */
export interface MessageWriteSession {
  readonly agentName: string | null;
  readonly sessionKind: string;
}

/** Message rows of a Session that were deleted. */
export interface MessageRowsDeletion {
  readonly sessionId: string;
  /** The deleted rows; absent when every row of the Session was deleted. */
  readonly messageIds?: readonly string[];
  /** The Session's message data is gone for good rather than replaced. */
  readonly sessionDataDeleted?: boolean;
}

/**
 * Keeps data derived from a Session's message rows in step with them. It is
 * called inside the write transaction right after the rows changed, so what it
 * writes commits or rolls back with them. Its own failures must never fail the
 * message write: the observer contains them.
 */
export interface MessageWriteObserver {
  /**
   * Whether the Session's writes concern this observer. Judged once per Session
   * from facts that never change, so it must not read anything.
   */
  observes(session: MessageWriteSession): boolean;
  /** One message row was inserted or rewritten. */
  written(tx: AppDb, write: { readonly sessionId: string; readonly messageId: string }): void;
  deleted(tx: AppDb, deletion: MessageRowsDeletion): void;
}

const NONE: readonly MessageWriteObserver[] = [];

/**
 * The observers of one database's message writes, shared by every writer of its
 * message rows. Which observers a Session has is read once from its row and
 * kept: a Session that no observer sees then writes with no extra statement and
 * no observer call. Without observers nothing is read at all.
 */
export class MessageWriteObservers {
  private readonly listeners = new Map<string, Set<(messageId?: string) => void>>();
  private readonly bySession = new Map<string, readonly MessageWriteObserver[]>();

  constructor(private readonly observers: readonly MessageWriteObserver[] = NONE) {}

  watch(sessionId: string, listener: (messageId?: string) => void): () => void {
    const listeners = this.listeners.get(sessionId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(sessionId);
    };
  }

  written(tx: AppDb, sessionId: string, messageId: string): void {
    invalidateVerifiedForkPrefix(tx, sessionId);
    for (const listener of this.listeners.get(sessionId) ?? []) listener(messageId);
    for (const observer of this.of(tx, sessionId)) observer.written(tx, { sessionId, messageId });
  }

  deleted(tx: AppDb, deletion: MessageRowsDeletion): void {
    if (deletion.messageIds?.length === 0) return;
    invalidateVerifiedForkPrefix(tx, deletion.sessionId);
    for (const listener of this.listeners.get(deletion.sessionId) ?? []) {
      if (deletion.messageIds) {
        for (const messageId of deletion.messageIds) listener(messageId);
      } else listener();
    }
    for (const observer of this.of(tx, deletion.sessionId)) observer.deleted(tx, deletion);
    if (deletion.sessionDataDeleted) this.bySession.delete(deletion.sessionId);
  }

  private of(tx: AppDb, sessionId: string): readonly MessageWriteObserver[] {
    if (this.observers.length === 0) return NONE;
    const known = this.bySession.get(sessionId);
    if (known) return known;
    let row: MessageWriteSession | undefined;
    try {
      row = tx
        .select({ agentName: sessions.agentName, sessionKind: sessions.sessionKind })
        .from(sessions)
        .where(eq(sessions.sessionId, sessionId))
        .get();
    } catch {
      // Undecided: every observer runs and contains its own failures.
      return this.observers;
    }
    // Without its row (deleted before its messages) the Session stays undecided.
    if (!row) return this.observers;
    const session = row;
    const observing = this.observers.filter((observer) => observer.observes(session));
    const kept = observing.length === 0 ? NONE : observing;
    this.bySession.set(sessionId, kept);
    return kept;
  }
}
