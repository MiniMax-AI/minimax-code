import { RespDataType, Role } from '@mavis/agent-core/protocol/agent-message';

interface PendingDisplayDraftContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly provenance?: {
    readonly source: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
  };
}

/** The approved text of an assistant message whose tools are still running. */
interface PendingDisplayDraft {
  readonly msgId: string;
  readonly text: string;
  readonly timestamp: number | undefined;
  readonly source: string;
  readonly sourceContext: Readonly<Record<string, unknown>> | undefined;
}

export interface PendingDisplayDraftLookup {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
}

/**
 * What a lookup found. `unknown-call` means the projection never saw this tool call, which
 * the delivery order rules out for a live Turn and is worth reporting; `skipped` is every
 * expected no-op (no approved text, a row that already exists, a message still streaming).
 */
type PendingDisplayDraftRead =
  | { readonly kind: 'draft'; readonly draft: PendingDisplayDraft }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'unknown-call' };

/** What this tracker pre-wrote for a message, kept until that message's row is final. */
export interface PrewrittenDisplayText {
  /** What a PTC snapshot of the message must not drop; dropped once its row is final. */
  readonly text?: string;
  /** The ordering time the row actually carries, which an existing row keeps. */
  readonly timestamp: number;
}

interface DraftEntry {
  text: string;
  /** The message's stream ended, so every approved text chunk of it was observed. */
  finished: boolean;
  /** A complete message for this id was projected; no question may pre-write it any more. */
  finalized: boolean;
  /** Set once this tracker pre-wrote the row; a second question never writes it again. */
  prewritten: boolean;
  prewrittenText: PrewrittenDisplayText | undefined;
  timestamp: number | undefined;
  source: string;
  sourceContext: Readonly<Record<string, unknown>> | undefined;
  toolCallIds: Set<string>;
}

export interface PendingDisplayDraftTracker {
  /**
   * Feed one already-parsed `stream_resp` payload. Only display text the runtime released
   * to the stream is kept; `thinking_content` never reaches a row. A PTC snapshot is not a
   * terminal message: it keeps the entry alive so the text can still be added to its row.
   */
  observe(context: PendingDisplayDraftContext, response: unknown): void;
  /**
   * The draft of the message owning `toolCallId`. Every projector is awaited before the
   * tool runs and `tool_execution_start` precedes the call, so a live lookup never waits:
   * an unfinished, blank, already written or unknown message answers at once.
   */
  read(lookup: PendingDisplayDraftLookup): PendingDisplayDraftRead;
  /** Still true while a pre-write of this message is allowed. */
  isWritable(context: PendingDisplayDraftContext, msgId: string): boolean;
  markPrewritten(
    context: PendingDisplayDraftContext,
    msgId: string,
    prewritten: PrewrittenDisplayText,
  ): void;
  /** The text and ordering time this tracker pre-wrote, so later rows of the message keep them. */
  prewritten(context: PendingDisplayDraftContext, msgId: string): PrewrittenDisplayText | undefined;
  /** The Turn's rows were rewound or the Turn ended: nothing of it may be written again. */
  invalidateTurn(context: PendingDisplayDraftContext): void;
  /**
   * Only the named messages were retracted: nothing of them may be written again, including
   * the ordering time a pre-written row still carries. The rest of the Turn is untouched, and
   * an empty list retracts nothing.
   */
  invalidateMessages(context: PendingDisplayDraftContext, messageIds: readonly string[]): void;
  /** Serializes a pre-write with a rewind of the same Turn, so neither resurrects the other. */
  exclusive<T>(context: PendingDisplayDraftContext, operation: () => Promise<T>): Promise<T>;
}

/**
 * Tracks the display text of assistant messages that are still running their tools.
 *
 * Entries live exactly as long as their facts: a Turn when it is rewound or ends. A message
 * stops accepting a pre-write once its complete `agent_message` arrives, but what was
 * pre-written for it stays readable until then, because an abort delivers a second complete
 * frame for the same id. Nothing is evicted by age or count, so a long session can never lose
 * the message it is waiting on.
 */
export function createPendingDisplayDraftTracker(): PendingDisplayDraftTracker {
  const turns = new Map<string, Map<string, DraftEntry>>();
  const lanes = new Map<string, Promise<unknown>>();

  const turnKey = (context: PendingDisplayDraftContext) =>
    `${context.sessionId}\0${context.turnId}`;

  const entriesFor = (context: PendingDisplayDraftContext): Map<string, DraftEntry> => {
    const key = turnKey(context);
    const existing = turns.get(key);
    if (existing) return existing;
    const entries = new Map<string, DraftEntry>();
    turns.set(key, entries);
    return entries;
  };

  return {
    observe(context, response) {
      if (!isRecord(response)) return;
      if (response.type === RespDataType.AgentMessageChunk) {
        const chunk = response.agent_message_chunk;
        if (isRecord(chunk)) observeChunk(entriesFor(context), context, chunk);
        return;
      }
      if (response.type === RespDataType.AgentMessage) {
        const message = response.agent_message;
        if (!isRecord(message) || typeof message.msg_id !== 'string') return;
        const entries = turns.get(turnKey(context));
        releaseMessage(entries, message.msg_id);
        if (entries?.size === 0) turns.delete(turnKey(context));
      }
    },
    read(lookup) {
      const entries = turns.get(turnKey(lookup));
      if (!entries) return { kind: 'unknown-call' };
      for (const [msgId, entry] of entries) {
        if (!entry.toolCallIds.has(lookup.toolCallId)) continue;
        if (
          !entry.finished ||
          entry.finalized ||
          entry.prewritten ||
          entry.text.trim().length === 0
        ) {
          return { kind: 'skipped' };
        }
        return {
          kind: 'draft',
          draft: {
            msgId,
            text: entry.text,
            timestamp: entry.timestamp,
            source: entry.source,
            sourceContext: entry.sourceContext,
          },
        };
      }
      return { kind: 'unknown-call' };
    },
    isWritable(context, msgId) {
      const entry = turns.get(turnKey(context))?.get(msgId);
      return entry !== undefined && !entry.finalized && !entry.prewritten;
    },
    markPrewritten(context, msgId, prewritten) {
      const entry = turns.get(turnKey(context))?.get(msgId);
      if (!entry) return;
      entry.prewritten = true;
      entry.prewrittenText = prewritten;
    },
    prewritten(context, msgId) {
      return turns.get(turnKey(context))?.get(msgId)?.prewrittenText;
    },
    invalidateTurn(context) {
      turns.delete(turnKey(context));
    },
    invalidateMessages(context, messageIds) {
      const entries = turns.get(turnKey(context));
      if (!entries) return;
      for (const messageId of messageIds) entries.delete(messageId);
      if (entries.size === 0) turns.delete(turnKey(context));
    },
    async exclusive(context, operation) {
      const key = turnKey(context);
      const previous = lanes.get(key);
      const current = (async () => {
        try {
          await previous;
        } catch {
          // A failed operation of this Turn must not block the next one.
        }
        return operation();
      })();
      lanes.set(key, current);
      try {
        return await current;
      } finally {
        // Released by identity: a Turn that queued another operation keeps its lane.
        if (lanes.get(key) === current) lanes.delete(key);
      }
    },
  };
}

/**
 * A complete message ends what this tracker knows of it. An ordinary message is dropped at
 * once; a pre-written one keeps only the ordering time its row was written with, until the
 * Turn ends, because an abort delivers a second complete frame for the same id and that
 * frame must keep the row where it is. Text, tool call ids and provenance are not kept.
 */
function releaseMessage(entries: Map<string, DraftEntry> | undefined, msgId: string): void {
  const entry = entries?.get(msgId);
  if (!entries || !entry) return;
  if (!entry.prewritten || !entry.prewrittenText) {
    entries.delete(msgId);
    return;
  }
  entry.finalized = true;
  entry.text = '';
  entry.toolCallIds.clear();
  entry.source = '';
  entry.sourceContext = undefined;
  entry.timestamp = undefined;
  entry.prewrittenText = { timestamp: entry.prewrittenText.timestamp };
}

function observeChunk(
  entries: Map<string, DraftEntry>,
  context: PendingDisplayDraftContext,
  chunk: Record<string, unknown>,
): void {
  if (typeof chunk.msg_id !== 'string' || chunk.msg_id.length === 0) return;
  if (chunk.role === Role.User) return;
  const entry = draftEntryFor(entries, context, chunk.msg_id);
  if (typeof chunk.timestamp === 'number' && entry.timestamp === undefined) {
    entry.timestamp = chunk.timestamp;
  }
  // Only display text is kept; `thinking_content` never reaches a row.
  if (typeof chunk.msg_content === 'string') entry.text += chunk.msg_content;
  addToolCallIds(entry, chunk.tool_calls);
  if (chunk.finish === true) entry.finished = true;
}

function draftEntryFor(
  entries: Map<string, DraftEntry>,
  context: PendingDisplayDraftContext,
  msgId: string,
): DraftEntry {
  const existing = entries.get(msgId);
  if (existing) return existing;
  const entry: DraftEntry = {
    text: '',
    finished: false,
    finalized: false,
    prewritten: false,
    prewrittenText: undefined,
    timestamp: undefined,
    source: context.provenance?.source ?? 'agent',
    sourceContext: context.provenance?.sourceContext,
    toolCallIds: new Set(),
  };
  entries.set(msgId, entry);
  return entry;
}

function addToolCallIds(entry: DraftEntry, toolCalls: unknown): void {
  if (!Array.isArray(toolCalls)) return;
  for (const call of toolCalls) {
    if (isRecord(call) && typeof call.tool_call_id === 'string' && call.tool_call_id) {
      entry.toolCallIds.add(call.tool_call_id);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
