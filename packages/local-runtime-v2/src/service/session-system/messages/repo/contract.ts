import type { AppDb } from '../../../../infra/db/client.js';
import type { MessageWriteObservers } from './write-observers.js';

export interface DisplayMessageRecord extends Record<string, unknown> {
  readonly msg_id?: string;
  /** Canonical user input preserved when display text hides plugin identities. */
  readonly editContent?: string;
  /** Stable canonical identity of this completed assistant message, when known. */
  readonly canonical_message_id?: string;
  readonly role?: string;
  readonly turnId?: string;
  readonly meta?: { readonly turnId?: string };
  readonly timestamp?: number;
  readonly created_at?: number;
  readonly source?: string;
  readonly sourceContext?: Record<string, unknown>;
  readonly kind?: string;
  readonly forkOrigin?: Readonly<Record<string, unknown>> & { readonly sourceSessionId?: string };
}

export interface NormalizedDisplayMessage {
  readonly msgId: string;
  readonly role: string | null;
  readonly turnId: string | null;
  readonly source: string | null;
  readonly sourceContextJson: string | null;
  readonly createdAtMs: number;
  readonly dataJson: string;
}

export interface MessageSourceRecord {
  readonly source?: string;
  readonly sourceContext?: Record<string, unknown>;
}

/** Sources a latest-user-message lookup accepts: exact values or prefixes. */
export interface LatestUserSourceFilter {
  readonly sources: readonly string[];
  readonly sourcePrefixes?: readonly string[];
}

/** The approved text of a message whose tools are still running. */
export interface PendingDisplayTextInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly msgId: string;
  readonly text: string;
  /** Ordering time of the message when the text was streamed, not when it was written. */
  readonly timestamp: number;
  readonly source?: string;
  readonly sourceContext?: Record<string, unknown>;
  readonly queryKey?: string;
}

export interface MessageUpsertInput {
  readonly sessionId: string;
  readonly message: DisplayMessageRecord;
  readonly turnId?: string;
  readonly source?: string;
  readonly sourceContext?: Record<string, unknown>;
}
/** Message persistence was cancelled before its write transaction began. */
export class MessageWriteWaitAbortedError extends Error {
  override readonly name = 'MessageWriteWaitAbortedError';

  constructor(readonly signal: AbortSignal) {
    super('Message write wait was cancelled', { cause: signal.reason });
  }
}

export interface MessageWriteOptions {
  /** Cancels lock contention waits; immediately available cleanup writes still commit. */
  readonly signal?: AbortSignal;
}
export interface UserMessageCommitInput extends MessageUpsertInput {
  readonly unconsumedFromTurnIds?: readonly string[];
  /** Trusted Queue startup lineage; the initial Host never read these rows. */
  readonly unstartedFromTurnIds?: readonly string[];
  readonly turnId: string;
}
export interface UserMessageCommitResult {
  readonly created: boolean;
  readonly firstUserMessageForSession: boolean;
  readonly message: DisplayMessageRecord;
}
/**
 * One rejected pre-queue channel input and its linked display-safe error.
 * Neither row has a Turn id, so this record never becomes canonical context.
 */
export interface QueueSubmissionRejectionCommitInput {
  readonly sessionId: string;
  readonly user: Omit<MessageUpsertInput, 'sessionId' | 'turnId'>;
  readonly error: Omit<MessageUpsertInput, 'sessionId' | 'turnId'>;
}
export interface QueueSubmissionRejectionCommitResult {
  /** True when this call inserted at least one missing stable display row. */
  readonly created: boolean;
  readonly messages: readonly DisplayMessageRecord[];
}
/**
 * Display kind of a user side message the runtime received but could neither
 * steer into a Turn nor queue while a Goal was active. It has no Turn id, so it
 * never becomes canonical context; it stays until it is retried or discarded.
 */
export const UNDELIVERED_USER_MESSAGE_KIND = 'undelivered_user';

export interface UndeliveredMessageCommitInput {
  readonly sessionId: string;
  /** Stable `msg_id`, kind {@link UNDELIVERED_USER_MESSAGE_KIND}, no Turn id. */
  readonly message: DisplayMessageRecord;
  readonly source?: string;
  readonly sourceContext?: Record<string, unknown>;
}
export interface UndeliveredMessageCommitResult {
  /** False when the stable row already existed; it is never rewritten. */
  readonly created: boolean;
  readonly message: DisplayMessageRecord;
}
/** What one atomic look at an undelivered row decided. */
export type UndeliveredMessageUpdate =
  | { readonly kind: 'replace'; readonly message: DisplayMessageRecord }
  | { readonly kind: 'delete' }
  | { readonly kind: 'keep' };
export type UndeliveredMessageUpdateResult =
  | { readonly status: 'replaced'; readonly message: DisplayMessageRecord }
  | { readonly status: 'deleted' }
  | { readonly status: 'kept'; readonly message: DisplayMessageRecord }
  /** The row exists but is no longer (or never was) undelivered. */
  | { readonly status: 'not-undelivered'; readonly message: DisplayMessageRecord }
  | { readonly status: 'missing' };
export interface MessageReplaceInput {
  readonly sessionId: string;
  readonly messages: readonly DisplayMessageRecord[];
}
export interface MessageReplaceStreamInput {
  readonly sessionId: string;
  readonly batches: AsyncIterable<readonly DisplayMessageRecord[]>;
}
export interface MessageRewindInclusiveInput {
  readonly sessionId: string;
  readonly fromMessageId: string;
  /** Exact suffix captured before canonical publication, used for idempotent recovery. */
  readonly expectedDeletedMessageIds?: readonly string[];
}
export interface MessageRewindInclusiveResult {
  readonly deletedMessageIds: readonly string[];
}
export interface MessageRewindInput {
  readonly sessionId: string;
  readonly messageIds?: readonly string[];
  readonly afterMessageId?: string;
}
export interface ListMessagesOptions {
  readonly role?: 'user' | 'assistant';
  /** One logical user query, including steering across continuation Turns. */
  readonly queryRootKey?: string;
  readonly systemEventsOnly?: boolean;
  readonly limit?: number;
  readonly before?: string;
  /** Display range only; omission keeps internal full-history reads unchanged. */
  readonly afterMessageId?: string;
  /**
   * When the caller will apply wire inline truncation at or below the externalized
   * preview budget, skip decompressing external `.zst` tool result blobs on disk.
   */
  readonly toolResultInlineBytes?: number;
}
/**
 * Byte size of the rows one history read returned, measured on the stored
 * JSON so a slow session switch can be explained without serializing it
 * again. Counts and sizes only; never content.
 */
export interface MessageRowStats {
  readonly rows: number;
  readonly bytes: number;
  readonly maxBytes: number;
}

export interface ListMessagesResult {
  readonly messages: readonly DisplayMessageRecord[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
  readonly rowStats?: MessageRowStats;
}
export type MessageReplayResult =
  | { readonly status: 'ok'; readonly messages: readonly DisplayMessageRecord[] }
  | { readonly status: 'missing-anchor'; readonly messages: readonly [] };

export interface MessageRepository {
  watchWrites?(sessionId: string, listener: (messageId?: string) => void): () => void;
  upsertManyInTransaction(
    db: AppDb,
    inputs: readonly MessageUpsertInput[],
  ): readonly NormalizedDisplayMessage[];
  get(sessionId: string, msgId: string): Promise<DisplayMessageRecord | undefined>;
  /** Exact, case-sensitive match in a committed local user message. */
  hasCommittedUserText?(sessionId: string, text: string): Promise<boolean>;
  list(sessionId: string, options?: ListMessagesOptions): Promise<ListMessagesResult>;
  listAfter(
    sessionId: string,
    afterMsgId?: string,
    visibleAfterMessageId?: string,
  ): Promise<MessageReplayResult>;
  listTurn(sessionId: string, turnId: string): Promise<DisplayMessageRecord[]>;
  /**
   * What Message action projection reads for the page `fromMessageId`..`throughMessageId`,
   * oldest first: every row from the earliest of the page's first row and the first row of each
   * Turn on the page, through the newest row; before those, at most one earlier non-special
   * Assistant row for each Turn that has a committed user row after the page with no Assistant
   * row before it in that range. A missing `fromMessageId` reads the whole Session; a missing
   * `throughMessageId` takes the page to reach the newest row.
   */
  listFromTurnStart(
    sessionId: string,
    fromMessageId?: string,
    throughMessageId?: string,
  ): Promise<DisplayMessageRecord[]>;
  /**
   * Bounded variant of `listFromTurnStart` for `ConversationActionProjectionService`: stops scanning
   * after `throughMessageId` once the first conversation boundary row that deterministically fixes
   * `nextBoundary` (and supersedes any older page rows in Plan mode) is reached.
   */
  listForActionProjection?(
    sessionId: string,
    fromMessageId?: string,
    throughMessageId?: string,
  ): Promise<DisplayMessageRecord[]>;
  /**
   * Lightweight Display boundary projection for `resolveForkDisplayBoundary`: hydrates boundary
   * metadata around the requested (or latest) Fork anchor without decoding multi-MB `tool_calls`
   * across uninvolved historical rows, while preserving exact row order and `msg_id` prefix slices.
   */
  listForkBoundaryRows?(
    sessionId: string,
    assistantDisplayMessageId?: string,
    options?: { readonly includeAllCompactions?: boolean },
  ): Promise<readonly DisplayMessageRecord[]>;
  listRecent(
    sessionId: string,
    options: {
      readonly limit: number;
      readonly role?: string;
      readonly excludePermissionResponses?: boolean;
    },
  ): Promise<DisplayMessageRecord[]>;
  commitUserMessage(input: UserMessageCommitInput): Promise<UserMessageCommitResult>;
  commitQueueSubmissionRejection(
    input: QueueSubmissionRejectionCommitInput,
  ): Promise<QueueSubmissionRejectionCommitResult>;
  /** Insert-if-absent of one undelivered user side message row. */
  commitUndeliveredMessage(
    input: UndeliveredMessageCommitInput,
  ): Promise<UndeliveredMessageCommitResult>;
  /** Every row of the Session that is still undelivered, oldest first. */
  listUndeliveredMessages(sessionId: string): Promise<readonly DisplayMessageRecord[]>;
  /**
   * Decide over one undelivered row inside a single write transaction: the
   * decision sees the committed row, so concurrent callers serialize on it. A
   * row that is not undelivered is never handed to `decide`.
   */
  updateUndeliveredMessage(
    sessionId: string,
    messageId: string,
    decide: (current: DisplayMessageRecord) => UndeliveredMessageUpdate,
  ): Promise<UndeliveredMessageUpdateResult>;
  upsert(
    input: MessageUpsertInput,
    options?: MessageWriteOptions,
  ): Promise<NormalizedDisplayMessage>;
  upsertMany(
    inputs: readonly MessageUpsertInput[],
    options?: MessageWriteOptions,
  ): Promise<readonly NormalizedDisplayMessage[]>;
  /**
   * Create the display row of `msgId` with `text`, or add `text` to an existing row that
   * carries none. A row that already has text — a terminal message, an earlier draft — is
   * left exactly as it is, and an existing row keeps its tool calls, provenance and
   * ordering time, so a PTC snapshot of the same message only gains its text.
   */
  addPendingDisplayText(input: PendingDisplayTextInput): Promise<{
    readonly written: boolean;
    /** The ordering time the row carries now: its own when the row already existed. */
    readonly timestamp: number;
  }>;
  replace(input: MessageReplaceInput): Promise<void>;
  replaceStream(input: MessageReplaceStreamInput): Promise<void>;
  rewindInclusive(input: MessageRewindInclusiveInput): Promise<MessageRewindInclusiveResult>;
  rewind(input: MessageRewindInput): Promise<void>;
  resolveTurnSource(sessionId: string, turnId: string): Promise<MessageSourceRecord | undefined>;
  hasTurnMessages?(sessionId: string, turnId: string): Promise<boolean>;
  /**
   * Source of the Session's newest delivered user row whose source matches the
   * filter; rejected and undelivered input never counts.
   */
  resolveLatestUserSource(
    sessionId: string,
    filter: LatestUserSourceFilter,
  ): Promise<MessageSourceRecord | undefined>;
  /**
   * The Session's own oldest delivered user row, after the inherited SideChat prefix when
   * `afterMessageId` names its boundary; rejected and undelivered input never counts.
   */
  findFirstUserMessage(
    sessionId: string,
    options?: { readonly afterMessageId?: string },
  ): Promise<DisplayMessageRecord | undefined>;
  latestDisplayRowId(sessionId: string): Promise<number>;
  delete(sessionId: string): Promise<void>;
  deleteSessionData(sessionId: string): Promise<void>;
  copyPrefix(input: {
    readonly sourceSessionId: string;
    readonly targetSessionId: string;
    readonly throughMessageId: string;
  }): Promise<void>;
  copyPrefixAndAppendForkOrigin(input: {
    readonly sourceSessionId: string;
    readonly targetSessionId: string;
    readonly throughMessageId: string;
  }): Promise<void>;
  appendForkOrigin(input: {
    readonly targetSessionId: string;
    readonly sourceSessionId: string;
  }): Promise<void>;
}

export interface MessageRepositoryOptions {
  readonly db: AppDb;
  /** Enables content-addressed `.zst` offloading for oversized display tool results. */
  readonly dataDir?: string;
  /** Called in each write's transaction; shared with the database's other message writers. */
  readonly writeObservers?: MessageWriteObservers;
  /** Defaults to true; false skips source extraction and projection writes, including forks. */
  readonly sourceProjectionEnabled?: boolean;
  readonly nowMs?: () => number;
  readonly userMessageAdmission?: {
    rejectionInTransaction(
      db: AppDb,
      input: { readonly sessionId: string },
    ): 'invalid-session' | 'session-deleting' | undefined;
  };
}

export class MessageDataCorruptionError extends Error {
  constructor(
    readonly sessionId: string,
    readonly messageId: string,
  ) {
    super(`Display message row is corrupt: ${sessionId}/${messageId}`);
    this.name = 'MessageDataCorruptionError';
  }
}

export class UserMessageCommitConflictError extends Error {
  override readonly name = 'UserMessageCommitConflictError';
  readonly code = 'USER_MESSAGE_COMMIT_CONFLICT' as const;

  constructor(
    readonly sessionId: string,
    readonly messageId: string,
  ) {
    super(`Committed user message payload changed: ${sessionId}/${messageId}`);
  }
}

export class UserMessageCommitAdmissionError extends Error {
  override readonly name = 'UserMessageCommitAdmissionError';

  constructor(
    readonly sessionId: string,
    readonly reason: 'invalid-session' | 'session-deleting',
  ) {
    super(`User message commit rejected: ${sessionId}/${reason}`);
  }
}
