import type { RuntimeEvent } from '@mavis/agent-core/protocol';
import type {
  ConversationChannelContext,
  ConversationCommittedMessage,
} from '@mavis/conversation-contract';

import type { DisplayMessageRecord, MessageSourceRecord } from '../session-system/index.js';

interface ChannelFinalReplyDelivery {
  canAttachQQTaskFiles?(context: ConversationChannelContext): boolean;
  onStreamEvent?(input: {
    readonly channelContext: ConversationChannelContext;
    readonly event: RuntimeEvent;
    readonly sessionId?: string;
  }): Promise<void>;
  deliver(input: {
    readonly channelContext: ConversationChannelContext;
    readonly sessionId: string;
    readonly messages: readonly ConversationCommittedMessage[];
    readonly workspaceDir?: string;
    readonly error?: string;
    /**
     * `background` marks a wake-up reply (a finished background task reporting
     * into the chat that started it). It quotes the originating message but is
     * not that message's final reply, so it must not consume its placeholder
     * card or settle its ack reaction.
     */
    readonly replyScope?: 'turn' | 'background';
    /** Files and words the runtime adds to the reply's last bubble after it is collected. */
    readonly attachments?: ChannelReplyAttachments;
  }): Promise<void>;
}

/**
 * What the runtime adds to a collected reply: absolute file paths, and a note in place of
 * files that cannot go out. Added after collection, so the reply's own words are kept.
 */
export interface ChannelReplyAttachments {
  readonly files: readonly string[];
  readonly note?: string;
  readonly taskFileWorkspaces?: ReadonlyMap<string, string>;
}

export interface ChannelClosedTaskFile {
  readonly path: string;
  readonly workspaceDir: string;
}

/**
 * Files of the tasks a report Turn closed, sent to its chat with the reply, as absolute paths.
 * The product that owns task closure supplies it; without it a reply carries only the files its
 * own words attached.
 */
export type ChannelClosedTaskFiles = (input: {
  /** The tasks the Turn reports on and did not send back. */
  readonly taskIds: readonly string[];
  /** When the Turn started; a task closed before it is not this Turn's result. */
  readonly since?: number;
}) => Promise<readonly ChannelClosedTaskFile[]>;

interface ChannelTypingDelivery {
  start(input: {
    readonly channelContext: ConversationChannelContext;
    readonly sessionId: string;
  }): Promise<void>;
  streamUpdate?(input: {
    readonly channelContext: ConversationChannelContext;
    readonly sessionId: string;
    readonly text: string;
  }): Promise<void>;
  end(input: {
    readonly channelContext: ConversationChannelContext;
    readonly sessionId: string;
  }): Promise<void>;
}

interface ChannelStreamDelivery {
  observe(input: {
    readonly channelContext: ConversationChannelContext;
    readonly sessionId: string;
    readonly event: RuntimeEvent;
  }): Promise<void>;
}

interface ChannelSystemProductCapabilities {
  readonly finalReplies: ChannelFinalReplyDelivery;
  readonly typing: ChannelTypingDelivery;
  readonly stream?: ChannelStreamDelivery;
}

interface ChannelFinalReplyMessageSource {
  listTurn(sessionId: string, turnId: string): Promise<DisplayMessageRecord[]>;
  resolveTurnSource(sessionId: string, turnId: string): Promise<MessageSourceRecord | undefined>;
}

interface ChannelFinalReplySessionSource {
  get(sessionId: string): Promise<
    | {
        readonly workspaceDir: string;
        readonly agentName?: string;
        readonly sessionType?: string;
      }
    | undefined
  >;
}

export interface ChannelReplyEventContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly provenance?: {
    readonly source: string;
    readonly routingFingerprint?: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
  };
}

export interface ChannelTurnExecutionContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly provenance: {
    readonly source: string;
    readonly routingFingerprint?: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
  };
}

export interface ChannelTurnExecutionLifecycle {
  beforeExecution(input: ChannelTurnExecutionContext): Promise<void>;
  end(input: Pick<ChannelTurnExecutionContext, 'sessionId' | 'turnId'>): Promise<void>;
}

interface ChannelTerminalReplyObserver {
  observeRuntimeEvent(input: {
    readonly context: ChannelReplyEventContext;
    readonly event: RuntimeEvent;
  }): Promise<void>;
}

/** How a Turn ended, as its final reply reads it. */
export interface ChannelTurnEnd {
  readonly status: 'completed' | 'failed' | 'aborted';
  /** A failed Turn's error, carried by its reply. */
  readonly error?: string;
}

/** Where a Turn's final reply goes: the Turn's own chat, or the chat a Bunny Turn answers. */
export type ChannelReplyRoute =
  | { readonly kind: 'channel'; readonly address: ConversationChannelContext }
  | {
      readonly kind: 'outbound';
      readonly address: ConversationChannelContext;
      /** Only a Turn that concluded something, asked, or delivered files answers the chat. */
      readonly requiresConclusion: boolean;
      /** A task report or verdict: what Bunny told the user about the task is its outcome. */
      readonly reportsTask: boolean;
      /** The runtime runs this Turn's work again if it fails, so its failure is not final. */
      readonly retriedOnFailure: boolean;
      /** The tasks a report Turn reports on; absent for a verdict wake, where any send back counts. */
      readonly reportedTaskIds?: ReadonlySet<string>;
      readonly replyScope: 'turn' | 'background';
    };

/**
 * Everything a Turn's final reply is decided from, read when the Turn ended: how it ended, where
 * the reply goes, the Turn's committed rows in order (its words after the last tool call and the
 * files it delivered are read from them) and its workspace. Plain data: an owner may keep it and
 * send from it later with {@link ChannelFinalReplies.deliverFacts}.
 */
export interface ChannelTurnReplyFacts {
  readonly end: ChannelTurnEnd;
  /** Absent: the Turn answers no chat. */
  readonly route?: ChannelReplyRoute;
  /**
   * What the final reply rules read from the rows, as they read it when the Turn ended. An end
   * record keeps these, and a reply decided from that record reads no tool call (6.1); absent (a
   * record written before they were kept), the rules read the rows themselves, as before (6.9).
   */
  readonly rows?: ChannelTurnRowFacts;
  /** The fields of a reply address that was found but cannot be sent to. */
  readonly missing?: readonly string[];
  readonly messages?: readonly ConversationCommittedMessage[];
  /** When the Turn's first row was written; a task closed before it is not this Turn's result. */
  readonly startedAt?: number;
  readonly workspaceDir?: string;
  /** The rows of a Turn that answers a Bunny chat could not be read: logged, nothing sent. */
  readonly unreadable?: string;
}

/**
 * What the final reply rules read from a Turn's committed rows, read once when the Turn ended: an
 * end record keeps these instead of the rows' tool calls, so the outlet decides a Turn from its
 * record alone. A fact the rows decide is read here, not at the chat.
 */
export interface ChannelTurnRowFacts {
  /** An assistant row was written: the Turn's own chat hears it (a failure always does). */
  readonly answered: boolean;
  /** The reply delivered files of its own. */
  readonly files: boolean;
  /** Its final words are words for the user, not Bunny saying it has nothing to report. */
  readonly words: boolean;
  /** It recorded a conclusion or asked the user, and has words for them. */
  readonly concluded: boolean;
  /** A report Turn told the user where the task stands without concluding anything. */
  readonly outcome: boolean;
  /** The tasks it sent work back to; `all` when a send names no readable task. */
  readonly sentBack: 'all' | readonly string[];
}

/**
 * A capability owner that sends some Turns' final replies itself, after they ended: the terminal
 * observer leaves a Turn it takes alone, typing included, and the owner sends it with
 * {@link ChannelFinalReplies.deliverFacts} or {@link ChannelFinalReplies.deliverTurnEnd}. Asked
 * once per Turn end; it must answer at once.
 */
export interface ChannelFinalReplyHandoff {
  takes(context: ChannelReplyEventContext): boolean;
  /**
   * The facts of a Turn it took, read when the Turn ended (undefined when they could not be
   * read). Called once, after {@link takes} answered true.
   */
  handOver?(context: ChannelReplyEventContext, facts: ChannelTurnReplyFacts | undefined): void;
}

/**
 * What became of a Turn's final reply: sent, none was due, or one was due to a chat a Bunny Turn
 * answers and could not reach it (logged; a reply to the Turn's own chat that fails throws).
 */
export type ChannelFinalReplyOutcome = 'sent' | 'none' | 'unsent';

/** The final reply rules, for an owner that sends replies it took over. */
export interface ChannelFinalReplies {
  bindHandoff(handoff: ChannelFinalReplyHandoff): void;
  /** Sends the Turn's final reply as the terminal observer would have, then ends its typing. */
  deliverTurnEnd(
    context: ChannelReplyEventContext,
    end: ChannelTurnEnd,
  ): Promise<ChannelFinalReplyOutcome>;
  /**
   * Sends the final reply the facts decide, by the same rules, without reading the Turn again;
   * then ends its typing. The transport still checks whether it may send to the chat now.
   */
  deliverFacts(
    context: ChannelReplyEventContext,
    facts: ChannelTurnReplyFacts,
  ): Promise<ChannelFinalReplyOutcome>;
  /**
   * Where the Turn's final reply goes, read as {@link deliverTurnEnd} reads it: from the context's
   * provenance, else the Turn's persisted source. Undefined when it answers no chat.
   */
  resolveRoute(context: ChannelReplyEventContext): Promise<ChannelReplyRoute | undefined>;
  /**
   * Settles once this process's startup pass registered the chat clients replies go out through,
   * and rejects when that pass failed; a reply sent before may find its chat's client missing. It
   * settles at once when the channel capability is off, and on a shutdown before startup. Waiting
   * for it never starts anything. Absent: nothing to wait for.
   */
  readonly clientsRestored?: Promise<void>;
}

export interface ChannelFinalReplyObserverOptions {
  readonly messages: ChannelFinalReplyMessageSource;
  readonly sessions: ChannelFinalReplySessionSource;
  readonly delivery: ChannelFinalReplyDelivery;
  readonly turnLifecycle: Pick<ChannelTurnExecutionLifecycle, 'end'>;
  readonly streamUpdate?: ChannelTypingDelivery['streamUpdate'];
  readonly stream?: ChannelStreamDelivery;
  readonly closedTaskFiles?: ChannelClosedTaskFiles;
  /** Where a best-effort assignment reply that failed is reported; the IM logger when absent. */
  readonly logger?: { warn(details: Record<string, unknown>, message: string): void };
}

export interface ChannelTurnLifecycleOptions {
  readonly typing: ChannelTypingDelivery;
}

export interface InitializeChannelSystemOptions {
  readonly messages: ChannelFinalReplyMessageSource;
  readonly sessions: ChannelFinalReplySessionSource;
  readonly product: ChannelSystemProductCapabilities;
  readonly closedTaskFiles?: ChannelClosedTaskFiles;
}

export interface ChannelSystemOwner {
  readonly terminalReplies: ChannelTerminalReplyObserver;
  /** Where an owner that takes final replies over binds and sends them. */
  readonly finalReplies: ChannelFinalReplies;
  readonly turnLifecycle: ChannelTurnExecutionLifecycle;
  /**
   * IM chat a Turn's terminal reply is routed to, from the Turn's persisted
   * source (the terminal reply observer's own fallback). `undefined` means the
   * Turn did not start from IM, so its reply never reaches an IM chat.
   */
  resolveTurnReplyChannel(
    sessionId: string,
    turnId: string,
  ): Promise<ConversationChannelContext | undefined>;
}
