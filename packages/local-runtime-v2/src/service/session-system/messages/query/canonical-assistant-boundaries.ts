import { isAbandonedStreamClosingMessage } from '@mavis/agent-core/protocol';
import { Role, type AgentMessage } from '@mavis/agent-core/protocol/agent-message';
import { bunnyReplyPrimaryId } from '@mavis/shared/agent-coordination';

import type { DisplayMessageRecord, MessageRepository } from '../repo/contract.js';

export interface CanonicalAssistantBoundaryChange {
  readonly reason?: string;
  readonly messages?: readonly { readonly role?: string }[];
  readonly committedIdentityVector?: readonly string[];
}

type BoundaryMessages = Pick<MessageRepository, 'get' | 'listTurn' | 'upsert'>;
interface BoundaryTurn {
  readonly sessionId: string;
  readonly turnId: string;
}

/** Turns whose committed Assistant identities still wait for a Display row; oldest dropped past this. */
const MAX_WAITING_TURNS = 256;

/**
 * Links each committed canonical Assistant message to the Display row that
 * shows it (`canonical_message_id`), in order within a Turn. The two sides
 * arrive in either order: a text answer's Display row is written before its
 * message is committed, but an Assistant message with tool calls is committed
 * at its end while its Display row (send_to_user text included) is written
 * only after its tools finish. An identity committed before its row waits
 * here and is linked when the row arrives, never to an earlier row.
 */
export class CanonicalAssistantBoundaryLinker {
  private readonly waiting = new Map<string, string[]>();
  /** Turns verified to currently have zero unlinked canonical Assistant Display rows. */
  private readonly knownNoOpenRows = new Set<string>();

  constructor(private readonly options: { readonly messages: BoundaryMessages }) {}

  /** A canonical commit: its Assistant identities wait for, or take, their Display rows. */
  async committed(input: {
    readonly context: BoundaryTurn;
    readonly change: CanonicalAssistantBoundaryChange;
  }): Promise<void> {
    const ids = canonicalAssistantMessageIds(input.change);
    if (ids.length === 0) return;
    const key = turnKey(input.context);
    const queue = this.waiting.get(key) ?? [];
    this.waiting.delete(key);
    this.waiting.set(key, [...queue, ...ids]);
    if (this.waiting.size > MAX_WAITING_TURNS)
      this.waiting.delete(this.waiting.keys().next().value!);
    if (!this.knownNoOpenRows.has(key)) await this.link(input.context);
  }

  /** A Display row of the Turn was written; a waiting identity may now take it. */
  async displayWritten(context: BoundaryTurn): Promise<void> {
    const key = turnKey(context);
    if (this.waiting.get(key)?.length) {
      await this.link(context);
    } else {
      this.knownNoOpenRows.delete(key);
    }
  }

  /**
   * Resolves the canonical identity to attach directly during a Display upsert:
   * preserves an existing linked identity on rewrites, or claims the oldest
   * waiting identity in O(1) when inserting a brand-new Assistant Display row
   * into a Turn known to have no earlier unlinked rows.
   */
  async identityForWrite(
    context: BoundaryTurn,
    message: DisplayMessageRecord | AgentMessage,
  ): Promise<{ readonly canonical_message_id?: string; readonly settled?: boolean }> {
    if (!message.msg_id || !isCanonicalAssistantDisplayMessage(message)) return { settled: true };
    const key = turnKey(context);
    try {
      const existing = await this.options.messages.get(context.sessionId, message.msg_id);
      if (typeof existing?.canonical_message_id === 'string') {
        return { canonical_message_id: existing.canonical_message_id, settled: true };
      }
      if (existing === undefined && this.knownNoOpenRows.has(key)) {
        const queue = this.waiting.get(key);
        if (queue && queue.length > 0) {
          const id = queue.shift()!;
          if (queue.length === 0) this.waiting.delete(key);
          return { canonical_message_id: id, settled: true };
        }
        this.knownNoOpenRows.delete(key);
        return { settled: true };
      }
      this.knownNoOpenRows.delete(key);
      return {};
    } catch {
      this.knownNoOpenRows.delete(key);
      return {};
    }
  }

  /**
   * The identity already linked to a Display row that is written again under
   * its msg_id, to spread into the rewrite. A PTC row is rewritten by each
   * tool-call chunk and then by its full message; its identity has left the
   * queue, so the rewrite must keep it.
   */
  async keptIdentity(
    sessionId: string,
    message: DisplayMessageRecord | AgentMessage,
  ): Promise<{ readonly canonical_message_id?: string }> {
    if (!message.msg_id || !isCanonicalAssistantDisplayMessage(message)) return {};
    try {
      const linked = (await this.options.messages.get(sessionId, message.msg_id))
        ?.canonical_message_id;
      return typeof linked === 'string' ? { canonical_message_id: linked } : {};
    } catch {
      return {};
    }
  }

  /**
   * Output review recalled the Turn's attempt and rewound its Display rows: an
   * identity still waiting belongs to the recalled output and will never get a
   * row, so it must not take a row of the regenerated reply.
   */
  recalled(context: BoundaryTurn): void {
    const key = turnKey(context);
    this.waiting.delete(key);
    this.knownNoOpenRows.delete(key);
  }

  private markNoOpenRows(key: string): void {
    this.knownNoOpenRows.delete(key);
    this.knownNoOpenRows.add(key);
    if (this.knownNoOpenRows.size > MAX_WAITING_TURNS) {
      this.knownNoOpenRows.delete(this.knownNoOpenRows.values().next().value!);
    }
  }

  private async link(context: BoundaryTurn): Promise<void> {
    const key = turnKey(context);
    try {
      const rows = (await this.options.messages.listTurn(context.sessionId, context.turnId)).filter(
        isCanonicalAssistantDisplayMessage,
      );
      const open = rows.slice(afterLastLinked(rows));
      const queue = this.waiting.get(key) ?? [];
      // At most one side is ahead: pair the waiting identities with the newest open rows.
      const count = Math.min(queue.length, open.length);
      if (open.length - count === 0) this.markNoOpenRows(key);
      else this.knownNoOpenRows.delete(key);
      if (count === 0) return;
      const ids = queue.splice(0, count);
      if (queue.length === 0) this.waiting.delete(key);
      const targets = open.slice(-count);
      await Promise.all(
        targets.map((message, index) =>
          this.options.messages.upsert({
            sessionId: context.sessionId,
            turnId: context.turnId,
            message: { ...message, canonical_message_id: ids[index]! },
          }),
        ),
      );
    } catch {
      this.knownNoOpenRows.delete(key);
      // The canonical commit is authoritative. This Display-side Fork anchor is
      // best-effort and old rows retain the next-User compatibility boundary.
    }
  }
}

/** Index after the last row that already shows a committed identity. */
function afterLastLinked(rows: readonly { readonly canonical_message_id?: string }[]): number {
  for (let index = rows.length - 1; index >= 0; index -= 1)
    if (typeof rows[index]!.canonical_message_id === 'string') return index + 1;
  return 0;
}

function turnKey(context: BoundaryTurn): string {
  return `${context.sessionId}\0${context.turnId}`;
}

function canonicalAssistantMessageIds(change: CanonicalAssistantBoundaryChange): readonly string[] {
  const messages = change.messages;
  const identities = change.committedIdentityVector;
  if (
    change.reason !== 'messageDelta' ||
    !messages ||
    !identities ||
    identities.length < messages.length
  ) {
    return [];
  }
  const offset = identities.length - messages.length;
  return messages.flatMap((message, index) => {
    const identity = identities[offset + index];
    return message.role === Role.Assistant && typeof identity === 'string' && identity.length > 0
      ? [identity]
      : [];
  });
}

function isCanonicalAssistantDisplayMessage(message: {
  readonly msg_id?: string;
  readonly role?: string;
  readonly kind?: string;
  readonly displayKind?: unknown;
  readonly msg_content_source?: unknown;
}): boolean {
  return (
    message.role === Role.Assistant &&
    !(typeof message.kind === 'string' && message.kind.length > 0) &&
    !(typeof message.displayKind === 'string' && message.displayKind.length > 0) &&
    !isAbandonedStreamClosingMessage(message) &&
    !isBunnyReplyCompanion(message)
  );
}

/**
 * An extra bubble of a multi-part send_to_user reply (`<primary>-msg-N`). It
 * shows part of the primary row's message and has no canonical message of its
 * own, so it never takes an identity: the primary row keeps it, and the next
 * message's identity is not paired with a companion row instead of its own.
 */
export function isBunnyReplyCompanion(message: {
  readonly msg_id?: string;
  readonly msg_content_source?: unknown;
}): boolean {
  return (
    message.msg_content_source === 'send_to_user' &&
    typeof message.msg_id === 'string' &&
    bunnyReplyPrimaryId(message.msg_id) !== message.msg_id
  );
}
