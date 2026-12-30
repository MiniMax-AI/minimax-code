import type { TurnWakeReason } from '../../preparation/contracts.js';
import type { FrozenTurnPrefixes, PrefixRefreshReason } from './prefix-freeze.js';
import type { TurnStateLayers } from './turn-layers.js';

/*
 * The executor's port to Bunny's main-conversation Turn state (spec 8, 9).
 * Kept apart from the assembly in turn-state.ts so the executor contracts can
 * name it without depending on the Turn payload transforms.
 */

/** What a Bunny Turn's state assembly gets from the executor. */
export interface TurnStateLayerInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly agentName: string;
  readonly wakeReasons: readonly TurnWakeReason[];
  /** The text the user typed in this Turn's input; empty for system events and answers. */
  readonly userText: string;
  /** The starting input's origin; an event that describes a task already tells its change. */
  readonly origin?: unknown;
  /** The Turn's request provenance source (e.g. `api`, `channel:feishu`, `questionnaire`). */
  readonly source?: string;
  /** The Turn's request provenance sourceContext (carries external channel routing fields). */
  readonly sourceContext?: Readonly<Record<string, unknown>>;
  /** Present when re-entering an unfinished Turn without a new user message. */
  readonly executionMode?: 'continuation';
  /** Canonical message IDs already in the request (the front context). */
  readonly frontContextMessageIds: readonly string[];
  /** IDs of the user message(s) this Turn starts with; never an "earlier" recall match. */
  readonly currentMessageIds?: readonly string[];
  /** When the conversation last got a model answer, if it has one. */
  readonly lastModelRequestAtMs?: number;
  /** A handoff header opens the history: a compaction replaced what came before it. */
  readonly compacted?: boolean;
  readonly nowMs: number;
  readonly signal: AbortSignal;
}

/** The frozen prefix one Bunny Turn sends, for its trace (spec 17.1). */
export interface TurnStatePrefixFacts {
  readonly sessionId: string;
  readonly turnId: string;
  readonly refreshed: {
    readonly systemPrompt?: PrefixRefreshReason;
    readonly tools?: PrefixRefreshReason;
  };
  readonly systemPrompt: string;
  readonly toolDefinitions: readonly unknown[];
  readonly historyMessages: number;
  /** What the Turn resends, by layer (spec 17.1). */
  readonly layers: TurnStateLayers;
  /** The route's prompt-cache lifetime; undefined while unknown (spec 8.5). */
  readonly cacheTtlMs?: number;
  /** The system prompt this Turn sends left out memory that could not be read. */
  readonly memoryLeftOut?: true;
}

/** One Turn's delta block, as the state port assembled it. */
export interface TurnStateLayerPrepared {
  readonly content: string;
  /**
   * Memory could not be read for this Turn's system prompt, and unreadable
   * items are skipped on their own (emergency rebuild spec 7.1): the block to
   * send instead when the frozen prompt has no memory, saying so (7.2).
   */
  readonly withoutMemory?: string;
}

/**
 * Bunny's main-conversation Turn state (spec 8, 9), implemented by the
 * assignment owner. `prepare` returns undefined for any Session that is not
 * Bunny's main conversation; such a Turn gets no delta block and no frozen
 * prefix. The delivery baseline advances only after the returned delta block
 * and the user message are in canonical history.
 */
export interface TurnStateLayerPort {
  /** Whether the Session is currently the coordinator's active main conversation. */
  isMainConversation?(sessionId: string): Promise<boolean>;
  /** Whether memory was unreadable under skipUnreadable emergency handling for this Session. */
  isMemoryUnreadable?(sessionId: string): boolean;
  prepare(input: TurnStateLayerInput): Promise<TurnStateLayerPrepared | undefined>;
  /** The frozen system prompts and tool sets, refreshed at the points of spec 8.3 and 8.4. */
  readonly prefixes: FrozenTurnPrefixes;
  /** Called once the Turn's prefix is settled, for the trace. */
  prefixApplied?(facts: TurnStatePrefixFacts): void;
  /** Hidden pointers to earlier user words for a user message steered into the Turn. */
  steeredRecallPointers?(input: {
    readonly sessionId: string;
    /** The Turn the message is steered into, for the precheck's trace. */
    readonly turnId: string;
    readonly userText: string;
    readonly frontContextMessageIds: readonly string[];
    /** IDs of the steered message; never an "earlier" recall match. */
    readonly currentMessageIds?: readonly string[];
  }): string;
}
