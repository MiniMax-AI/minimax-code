import { ToolCallStatus, type ToolCall } from '@mavis/agent-core/protocol/agent-message';

import {
  DESKTOP_STREAM_OUTLET,
  initializeBunnyOutbox,
  mainTurnEndedKey,
  outboxMessageKey,
  type BunnyOutbox,
  type BunnyOutboxInput,
  type BunnyOutboxRecordInput,
} from '../../service/bunny-outbox/index.js';
import type {
  ProjectedFrameContext,
  SessionFrameInput,
  SessionStreamProjectionWriter,
} from '../../service/session-system/index.js';
import { sendToUserCalls, type SendToUserCallFact } from '../../service/turn-system/index.js';
import {
  channelTurnEnd,
  turnOriginChannel,
  type ChannelFinalReplies,
} from '../../service/channel-system/index.js';
import type { MainConversations } from './bunny-main-conversations.js';
import { FinalReplyOutlet } from './bunny-im-outlet.js';

const CLOSE_TOOL = 'assignment_summary';
const ASK_TOOL = 'ask_user';
const SEND_BACK_TOOL = 'assignment_send';
/** The synchronous outlet (6.3): the main conversation's Session stream writer. */
const DESKTOP_OUTLET = DESKTOP_STREAM_OUTLET;
/** Turns whose end did not arrive are dropped oldest first past this many. */
const MAX_TRACKED_TURNS = 64;

type Logger = { warn(fields: Record<string, unknown>, message: string): void };

export interface BunnyOutboxCompositionInput {
  readonly bunnyDb: BunnyOutboxInput['bunnyDb'];
  readonly nowMs: () => number;
  readonly logger: Logger;
  readonly fault?: BunnyOutboxInput['fault'];
  /** Bunny's event-driven telemetry (spec 8.2); absent, nothing is reported. */
  readonly telemetry?: BunnyOutboxInput['telemetry'];
  /**
   * Hears what the stream shows as frames pass, written or not (the first-word wait, 8.2): a word
   * once the desktop's writer took its frame, and the end of its Turn.
   */
  readonly output?: {
    word(sessionId: string, turnId: string): void;
    turnEnded(sessionId: string, turnId: string): void;
  };
  /** Which Sessions are a coordinator's main conversation: the only ones it records. */
  readonly mainConversations: Pick<MainConversations, 'isMain'>;
  /** Optional semantic reply observer for plugin extensions (`bunny.reply`). */
  readonly onReply?: (reply: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly messageId: string;
    readonly toolCallId: string;
    readonly messages: readonly string[];
    readonly origin: 'desktop' | 'im';
  }) => void;
}

/**
 * Bunny's outbox and who writes it (event-driven spec 6). The main conversation's stream
 * projection writes through its `wrapStream`: a frame the user sees (Bunny's words, a Turn's end)
 * first writes its record, then goes on unchanged to the writer it wraps, in the same call. A
 * record that cannot be written leaves the frame as it was (6.9).
 */
export function composeBunnyOutbox(input: BunnyOutboxCompositionInput) {
  const outbox = initializeBunnyOutbox({
    bunnyDb: input.bunnyDb,
    nowMs: input.nowMs,
    logger: input.logger,
    ...(input.fault ? { fault: input.fault } : {}),
    ...(input.telemetry ? { telemetry: input.telemetry } : {}),
  });
  const isMain = (sessionId: string) => input.mainConversations.isMain(sessionId);
  const replies = new FinalReplyOutlet(outbox);
  const turns = new MainTurnOutput(outbox, replies, input.output, input.onReply);
  let starting: Promise<void> | undefined;
  /** The desktop outlet: a frame its writer refuses is counted, and the writer's error goes on. */
  const handToDesktop = (
    inner: SessionStreamProjectionWriter,
    ...[frame, context]: Parameters<SessionStreamProjectionWriter['write']>
  ) => {
    try {
      return inner.write(frame, context);
    } catch (error) {
      try {
        input.telemetry?.failure(error, { op: 'outlet', outlet: DESKTOP_OUTLET });
      } catch {
        // Telemetry never changes what the stream does.
      }
      throw error;
    }
  };
  return {
    outbox,
    /** The Sessions whose stream projection writes through {@link wrapStream}: main conversations. */
    isMain,
    /** Wraps the main conversation's stream projection writer: its record first, then the frame. */
    wrapStream: (inner: SessionStreamProjectionWriter): SessionStreamProjectionWriter => ({
      write(frame, context) {
        const showsWord = turns.frame(frame, context, input.logger);
        // The first record of a store that held none starts the outlets reading.
        starting ??= outbox.start();
        const result = handToDesktop(inner, frame, context);
        // A word is handed to the desktop once its writer took the frame (8.2).
        if (showsWord && frame.turnId) turns.heardWord(frame.sessionId, frame.turnId, input.logger);
        return result;
      },
    }),
    /**
     * The IM final replies of main conversations go out through the outbox (6.6): a Turn whose
     * end record was written is taken from the terminal observer and sent when the outlet reads
     * that record, by the same rules.
     */
    attachFinalReplies(finalReplies: ChannelFinalReplies): void {
      replies.attach(finalReplies);
    },
    /** Startup: the outlets read on from their cursors. */
    async start(): Promise<void> {
      starting ??= outbox.start();
      await starting;
    },
    async close(): Promise<void> {
      await outbox.close();
    },
  };
}

/** What a Turn's frames told so far, for the record of its end. */
interface TurnFacts {
  readonly tools: Set<string>;
  /** The `send_to_user` calls recorded already: a call is shown by more than one frame. */
  readonly shown: Set<string>;
  wakeReasons?: readonly string[];
  provenance?: ProjectedFrameContext['provenance'];
}

/** The main conversation's words and Turn ends, from its frames (6.1, 6.4). */
class MainTurnOutput {
  private readonly turns = new Map<string, TurnFacts>();

  constructor(
    private readonly outbox: BunnyOutbox,
    private readonly replies: FinalReplyOutlet,
    private readonly output: BunnyOutboxCompositionInput['output'],
    private readonly onReply?: BunnyOutboxCompositionInput['onReply'],
  ) {}

  /**
   * Records what one frame shows; a failure only logs, the frame goes on. True when the frame
   * shows a word of Bunny's for the first time, written or not.
   */
  frame(frame: SessionFrameInput, context: ProjectedFrameContext, logger: Logger): boolean {
    if (!frame.turnId) return false;
    const turn = { sessionId: frame.sessionId, turnId: frame.turnId };
    try {
      const facts = this.factsOf(turn, context);
      if (frame.kind === 'turn-terminal') this.ended(turn, facts, frame.data, context);
      return frame.kind === 'runtime-event' && this.event(turn, facts, frame.data, context);
    } catch (error) {
      logger.warn({ error: errorText(error) }, 'Bunny outbox record skipped; the output goes on');
      return false;
    }
  }

  /** A runtime event: the words it shows and the tools it called. True when it shows a word. */
  private event(turn: Turn, facts: TurnFacts, data: unknown, context: ProjectedFrameContext) {
    let showsWord = false;
    if (context.eventId)
      for (const call of sendToUserCalls.take(turn.sessionId, context.eventId))
        showsWord = this.call(turn, facts, call) || showsWord;
    for (const call of streamMessage(data)?.tool_calls ?? [])
      if (call.tool_call_status === ToolCallStatus.Finished) facts.tools.add(call.tool_name);
    return showsWord;
  }

  /** A word the desktop took; what hears it never changes the stream. */
  heardWord(sessionId: string, turnId: string, logger: Logger): void {
    try {
      this.output?.word(sessionId, turnId);
    } catch (error) {
      logger.warn({ error: errorText(error) }, 'Bunny first-word wait not reported');
    }
  }

  /**
   * One `send_to_user` call the user sees: one record, its messages in order, with the message the
   * notification points at; written when the call is first shown, and never changed (6.1). True
   * when this frame shows it first.
   */
  private call(turn: Turn, facts: TurnFacts, call: SendToUserCallFact): boolean {
    const shownKey = `${call.messageId}:${call.toolCallId}`;
    if (facts.shown.has(shownKey)) return false;
    facts.shown.add(shownKey);
    const origin = originOf(facts);
    this.outbox.append({
      kind: 'message',
      ...turn,
      ...origin,
      payload: {
        toolCallId: call.toolCallId,
        messageId: call.messageId,
        messages: [...call.messages],
      },
      dedupeKey: outboxMessageKey({
        ...turn,
        messageId: call.messageId,
        toolCallId: call.toolCallId,
      }),
    });
    try {
      this.onReply?.({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        messageId: call.messageId,
        toolCallId: call.toolCallId,
        messages: [...call.messages],
        origin: 'originChannel' in origin && origin.originChannel ? 'im' : 'desktop',
      });
    } catch {
      // Extension observation never interferes with reply projection.
    }
    return true;
  }

  /**
   * The Turn's end (6.1): how it ended, what woke it, and what the IM outlet reads instead of the
   * Turn's tool calls. Where the reply goes is read from the Turn's source, as before.
   */
  private ended(turn: Turn, facts: TurnFacts, data: unknown, context: ProjectedFrameContext): void {
    this.turns.delete(turnKey(turn));
    this.output?.turnEnded(turn.sessionId, turn.turnId);
    const end = recordOf(data);
    const sourceContext = facts.provenance?.sourceContext;
    // Only a runtime event's end reaches the terminal observer, and so the IM outlet.
    const reply = context.event ? channelTurnEnd(context.event) : undefined;
    const written = this.outbox.append({
      kind: 'main_turn_ended',
      ...turn,
      ...originOf(facts),
      payload: {
        status: stringOf(end['status']) ?? 'completed',
        ...(stringOf(end['error']) ? { error: stringOf(end['error']) } : {}),
        wakeReasons: [...(facts.wakeReasons ?? [])],
        ...(facts.provenance ? { source: facts.provenance.source } : {}),
        ...sourceFacts(sourceContext),
        closed: facts.tools.has(CLOSE_TOOL),
        asked: facts.tools.has(ASK_TOOL),
        sentBack: facts.tools.has(SEND_BACK_TOOL),
        retriedOnFailure: reportRetriedOnFailure(sourceContext),
        ...(reply ? { reply: { ...reply } } : {}),
      },
      dedupeKey: mainTurnEndedKey(turn),
    });
    if (written.status === 'written' && reply)
      this.replies.claim({
        ...turn,
        ...(context.provenance ? { provenance: context.provenance } : {}),
      });
  }

  private factsOf(turn: Turn, context: ProjectedFrameContext): TurnFacts {
    const key = turnKey(turn);
    let facts = this.turns.get(key);
    if (!facts) {
      facts = { tools: new Set(), shown: new Set() };
      this.turns.set(key, facts);
      if (this.turns.size > MAX_TRACKED_TURNS) this.turns.delete(this.turns.keys().next().value!);
    }
    facts.wakeReasons ??= context.wakeReasons;
    facts.provenance ??= context.provenance;
    return facts;
  }
}

/**
 * The IM chat a Turn's work came from, from the source its frames carried; none for a Turn the
 * desktop started. Address fields only: the chat's transport token stays in memory (6.2).
 */
function originOf(facts: TurnFacts): Pick<BunnyOutboxRecordInput, 'originChannel'> {
  const channel = turnOriginChannel(facts.provenance);
  return channel ? { originChannel: { ...channel } } : {};
}

type Turn = { readonly sessionId: string; readonly turnId: string };

interface StreamMessage {
  readonly tool_calls?: readonly ToolCall[];
}

/** The assistant message or chunk a runtime-event frame carries. */
function streamMessage(data: unknown): StreamMessage | undefined {
  const raw =
    typeof data === 'string' ? data : stringOf(recordOf(recordOf(data)['payload'])['stream_resp']);
  if (!raw) return undefined;
  let response: unknown;
  try {
    response = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const value = recordOf(response);
  const message = value['agent_message'] ?? value['agent_message_chunk'];
  return isRecord(message) ? (message as StreamMessage) : undefined;
}

/** The source facts the IM outlet reads: which schedule ran, which Turn this one continues. */
function sourceFacts(sourceContext: Readonly<Record<string, unknown>> | undefined) {
  const cronId = stringOf(sourceContext?.['cronId']);
  const continuedFromTurnId = stringOf(sourceContext?.['continuedFromTurnId']);
  return {
    ...(cronId ? { cronId } : {}),
    ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
  };
}

/** The report service marks a report Turn whose failed review it will deliver again. */
function reportRetriedOnFailure(sourceContext: Readonly<Record<string, unknown>> | undefined) {
  const report = recordOf(recordOf(sourceContext?.['origin'])['assignmentReport']);
  return report['retriedOnFailure'] === true;
}

function turnKey(turn: Turn): string {
  return `${turn.sessionId}\0${turn.turnId}`;
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
