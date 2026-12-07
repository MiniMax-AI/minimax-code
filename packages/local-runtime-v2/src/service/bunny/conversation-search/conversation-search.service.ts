import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import type { AppDb } from '../../../infra/db/client.js';
import { SEARCH_ERROR, searchDateInvalid } from '../../coordinator-text/index.js';
import {
  backfillMessageSearchBatch,
  clearMessageSearchIndex,
  currentMainSessionId,
  defaultSearchTokenizer,
  isSearchIndexedSession,
  purgeMessageSearchOutside,
  readMessageContext,
  syncMessageSearchIndex,
  searchMessages,
  type MediaDescriptionSource,
  type MessageReadResult,
  type MessageSearchFilters,
  type MessageSearchResult,
  type SearchSpaceLinks,
  type SearchTokenizer,
} from '../../session-system/index.js';
import { precheckConversation, type PrecheckInput, type PrecheckResult } from './precheck.js';

export interface BunnyConversationSearchOptions {
  readonly db: AppDb;
  readonly nowMs: () => number;
  readonly tokenizer?: SearchTokenizer;
  readonly descriptions?: MediaDescriptionSource;
  /** Session → space links from the Bunny store, for the space filter and task documents. */
  readonly spaces?: SearchSpaceLinks;
  readonly warn?: (error: unknown) => void;
  /** Message rows per backfill transaction. */
  readonly backfillBatchSize?: number;
  /** Runs between backfill batches; defaults to yielding one event-loop turn. */
  readonly betweenBatches?: () => Promise<void>;
}

export interface ConversationSearchArgs extends Omit<MessageSearchFilters, 'since' | 'until'> {
  readonly query: string;
  readonly since?: string;
  readonly until?: string;
  readonly cursor?: string;
}

export interface ConversationReadArgs {
  readonly messageId: string;
  readonly around?: number;
  readonly offset?: number;
}

/** @internal Exported only for focused tests. */
export class ConversationSearchScopeError extends Error {
  override readonly name = 'ConversationSearchScopeError';
  constructor() {
    super(SEARCH_ERROR.scope);
  }
}

/**
 * Original-text retrieval over Bunny's current main conversation (spec 15): the tools'
 * search and read, the runtime pre-check, the background backfill and the reset clear.
 */
export class BunnyConversationSearch {
  private readonly tokenizer: SearchTokenizer;
  private backfill?: Promise<void>;
  /**
   * Per session, the display message IDs of the user message the runtime pre-checked
   * last: the one a search in this Turn is answering, which is already indexed and
   * would otherwise come back as its own newest, best-matching hit (15.5).
   */
  private readonly askedMessageIds = new Map<string, readonly string[]>();
  private closed = false;

  constructor(private readonly options: BunnyConversationSearchOptions) {
    this.tokenizer = options.tokenizer ?? defaultSearchTokenizer();
  }

  isMainSession(sessionId: string): boolean {
    return isSearchIndexedSession(this.options.db, sessionId);
  }

  /**
   * `inTurn: false` is a search outside any Turn (the memory consolidator): no message is
   * being answered, so the last pre-checked one is not left out.
   */
  search(
    sessionId: string,
    args: ConversationSearchArgs,
    options: { readonly inTurn?: boolean } = {},
  ): MessageSearchResult {
    this.requireMain(sessionId);
    const asked = options.inTurn === false ? [] : (this.askedMessageIds.get(sessionId) ?? []);
    return searchMessages(this.options.db, {
      sessionId,
      query: args.query,
      ...(asked.length > 0 ? { excludeMessageIds: asked } : {}),
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...optionalTime('since', args.since, false),
      ...optionalTime('until', args.until, true),
      ...(args.role ? { role: args.role } : {}),
      ...(args.taskId ? { taskId: args.taskId } : {}),
      ...(args.spaceId ? { spaceId: args.spaceId } : {}),
      nowMs: this.options.nowMs(),
      tokenizer: this.tokenizer,
      ...(this.options.spaces ? { spaces: this.options.spaces } : {}),
    });
  }

  read(sessionId: string, args: ConversationReadArgs): MessageReadResult {
    this.requireMain(sessionId);
    return readMessageContext(this.options.db, {
      sessionId,
      messageId: args.messageId,
      ...(args.around !== undefined ? { around: args.around } : {}),
      ...(args.offset !== undefined ? { offset: args.offset } : {}),
      ...(this.options.descriptions ? { descriptions: this.options.descriptions } : {}),
    });
  }

  /**
   * Pre-check of one arriving user message; never throws. Outside the main
   * conversation (forks, task sessions) it finds nothing.
   */
  precheck(input: PrecheckInput): PrecheckResult {
    try {
      if (!this.isMainSession(input.sessionId)) return noPointers();
    } catch {
      return { ...noPointers(), trace: { ...noPointers().trace, failed: true } };
    }
    if (input.currentMessageIds?.length) {
      this.askedMessageIds.set(input.sessionId, [...input.currentMessageIds]);
    }
    return precheckConversation(this.options.db, input, this.tokenizer);
  }

  /** Whether Bunny has a current main conversation, i.e. the user has entered Bunny. */
  hasMainConversation(): boolean {
    return this.currentMainSessionId() !== undefined;
  }

  /** Bunny's current main conversation, the one search and read cover. */
  currentMainSessionId(): string | undefined {
    return currentMainSessionId(this.options.db);
  }

  /** Starts the background backfill once; it never blocks startup or turn assembly. */
  startBackfill(): void {
    this.backfill ??= this.runBackfill();
  }

  /** Settles when the started backfill has finished or stopped; for tests and shutdown. */
  async backfillSettled(): Promise<void> {
    await this.backfill;
  }

  /**
   * Re-indexes messages whose attachment descriptions were just written, so the
   * attachment lines carry the description instead of the file name (12.6).
   */
  indexMessages(sessionId: string, messageIds: readonly string[]): void {
    for (const messageId of new Set(messageIds)) {
      syncMessageSearchIndex(this.options.db, sessionId, messageId, {
        tokenizer: this.tokenizer,
        nowMs: this.options.nowMs,
        ...this.indexSources(),
      });
    }
  }

  /** Bunny initialization empties the index (spec 2.3). */
  clear(): void {
    clearMessageSearchIndex(this.options.db);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.backfill;
  }

  private indexSources() {
    return {
      ...(this.options.descriptions ? { descriptions: this.options.descriptions } : {}),
      ...(this.options.spaces ? { spaces: this.options.spaces } : {}),
    };
  }

  private requireMain(sessionId: string): void {
    if (!this.isMainSession(sessionId)) throw new ConversationSearchScopeError();
  }

  private async runBackfill(): Promise<void> {
    const pause = this.options.betweenBatches ?? (() => yieldToEventLoop());
    try {
      await pause();
      const db = this.options.db;
      const main = currentMainSessionId(db);
      while (!this.closed && purgeMessageSearchOutside(db, main) > 0) await pause();
      while (main && !this.closed) {
        const result = backfillMessageSearchBatch(db, main, {
          tokenizer: this.tokenizer,
          nowMs: this.options.nowMs,
          ...this.indexSources(),
          ...(this.options.backfillBatchSize ? { batchSize: this.options.backfillBatchSize } : {}),
        });
        if (result.done) return;
        await pause();
      }
    } catch (error) {
      this.options.warn?.(error);
    }
  }
}

function noPointers(): PrecheckResult {
  return {
    pointers: [],
    trace: { extractedTerms: 0, rareTerms: 0, trusted: false, pointers: 0 },
  };
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** `YYYY-MM-DD` is a local day (its start, or its end for `until`); anything else is ISO. */
function optionalTime(
  key: 'since' | 'until',
  value: string | undefined,
  endOfDay: boolean,
): Partial<Record<'since' | 'until', number>> {
  if (!value?.trim()) return {};
  const date = DATE_ONLY.exec(value.trim());
  const ms = date
    ? new Date(
        Number(date[1]),
        Number(date[2]) - 1,
        Number(date[3]) + (endOfDay ? 1 : 0),
      ).getTime() - (endOfDay ? 1 : 0)
    : Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(searchDateInvalid(key));
  return { [key]: ms };
}
