import { and, asc, desc, eq, gt, gte, inArray, lt, lte, or, placeholder, sql } from 'drizzle-orm';

import { MsgType } from '@mavis/agent-core/protocol/agent-message';
import type { AppDb } from '../../../../infra/db/client.js';
import {
  runWithWriteLock,
  WriteLockWaitAbortedError,
} from '../../../../infra/db/write-transaction.js';
import {
  legacyMessages,
  messageRowMigrations,
  messageRows,
  sessionAssetIndexState,
  sessionAssets,
} from '../../../../infra/db/schema/messages.js';
import { SESSION_ASSET_INDEX_VERSION } from '../../files/index-policy.js';
import { replaceMessageAssets } from '../asset-index.js';
import { decodeDisplayMessage, decodeMessageSource, normalizeDisplayMessage } from './codec.js';
import { readFromTurnStart } from './turn-start.js';
import type {
  LatestUserSourceFilter,
  ListMessagesOptions,
  ListMessagesResult,
  MessageRepository,
  MessageRepositoryOptions,
  MessageReplayResult,
  MessageReplaceInput,
  MessageRowStats,
  MessageReplaceStreamInput,
  MessageRewindInput,
  MessageRewindInclusiveInput,
  MessageRewindInclusiveResult,
  MessageUpsertInput,
  MessageWriteOptions,
  DisplayMessageRecord,
  NormalizedDisplayMessage,
  QueueSubmissionRejectionCommitInput,
  QueueSubmissionRejectionCommitResult,
  UndeliveredMessageCommitInput,
  UndeliveredMessageCommitResult,
  UndeliveredMessageUpdate,
  UndeliveredMessageUpdateResult,
  UserMessageCommitInput,
  UserMessageCommitResult,
} from './contract.js';
import {
  MessageDataCorruptionError,
  MessageWriteWaitAbortedError,
  UNDELIVERED_USER_MESSAGE_KIND,
  UserMessageCommitAdmissionError,
  UserMessageCommitConflictError,
} from './contract.js';
import { ensureMessageRowsReadyInTransaction } from './readiness.js';
import { syncMessageSourceProjection } from './source-projection.js';
import { MessageWriteObservers } from './write-observers.js';

const INPUT_REJECTED_DISPLAY_KIND = 'input_rejected';

export function createMessageRepository(options: MessageRepositoryOptions): MessageRepository {
  return new DrizzleMessageRepository(options);
}

/**
 * Size of the rows this read returned, taken from the stored JSON the query
 * already materialized. Opening a long conversation is dominated by how many
 * bytes come back, so the history read logs these three numbers.
 */
function rowStats(rows: readonly { readonly dataJson: string }[]): MessageRowStats {
  let bytes = 0;
  let maxBytes = 0;
  for (const row of rows) {
    const size = Buffer.byteLength(row.dataJson, 'utf8');
    bytes += size;
    if (size > maxBytes) maxBytes = size;
  }
  return { rows: rows.length, bytes, maxBytes };
}

function prepareMessageRead(db: AppDb) {
  return db
    .select()
    .from(messageRows)
    .where(
      and(
        eq(messageRows.sessionId, placeholder('sessionId')),
        eq(messageRows.messageId, placeholder('msgId')),
      ),
    )
    .prepare();
}

function prepareTurnRead(db: AppDb) {
  return db
    .select()
    .from(messageRows)
    .where(
      and(
        eq(messageRows.sessionId, placeholder('sessionId')),
        eq(messageRows.turnId, placeholder('turnId')),
      ),
    )
    .orderBy(asc(messageRows.id))
    .prepare();
}

const messageReads = new WeakMap<AppDb, ReturnType<typeof prepareMessageRead>>();
const turnReads = new WeakMap<AppDb, ReturnType<typeof prepareTurnRead>>();

class DrizzleMessageRepository implements MessageRepository {
  private readonly nowMs: () => number;
  private readonly writes: MessageWriteObservers;
  constructor(private readonly options: MessageRepositoryOptions) {
    this.nowMs = options.nowMs ?? Date.now;
    this.writes = options.writeObservers ?? new MessageWriteObservers();
  }

  watchWrites(sessionId: string, listener: (messageId?: string) => void): () => void {
    return this.writes.watch(sessionId, listener);
  }

  async get(sessionId: string, msgId: string): Promise<DisplayMessageRecord | undefined> {
    this.ensureReady(sessionId);
    const db = this.options.db;
    let query = messageReads.get(db);
    if (!query) {
      query = prepareMessageRead(db);
      messageReads.set(db, query);
    }
    const row = query.get({ sessionId, msgId });
    return row ? decodeDisplayMessage(row) : undefined;
  }

  async list(sessionId: string, options: ListMessagesOptions = {}): Promise<ListMessagesResult> {
    this.ensureReady(sessionId);
    const anchorId = options.before ? this.messageRowId(sessionId, options.before) : undefined;
    if (missingQueryAnchor(options, anchorId)) return { messages: [], hasMore: false };
    const afterId = this.visibleBoundaryId(sessionId, options.afterMessageId);
    const limit = normalizeLimit(options.limit, 0);
    const query = this.options.db
      .select()
      .from(messageRows)
      .where(messageListFilter(sessionId, options, anchorId, afterId))
      .orderBy(desc(messageRows.id));
    const rows = limit > 0 ? query.limit(limit + 1).all() : query.all();
    const hasMore = limit > 0 && rows.length > limit;
    const selected = (hasMore ? rows.slice(0, limit) : rows).reverse();
    return {
      messages: selected.map(decodeDisplayMessage),
      hasMore,
      ...(hasMore && selected[0] ? { nextCursor: selected[0].messageId } : {}),
      rowStats: rowStats(selected),
    };
  }

  async listAfter(
    sessionId: string,
    afterMsgId?: string,
    visibleAfterMessageId?: string,
  ): Promise<MessageReplayResult> {
    this.ensureReady(sessionId);
    const anchorId = afterMsgId ? this.messageRowId(sessionId, afterMsgId) : undefined;
    if (afterMsgId && anchorId === undefined) return { status: 'missing-anchor', messages: [] };
    const visibleAfterId = this.visibleBoundaryId(sessionId, visibleAfterMessageId);
    const rows = this.options.db
      .select()
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          anchorId === undefined ? undefined : gt(messageRows.id, anchorId),
          visibleAfterId === undefined ? undefined : gt(messageRows.id, visibleAfterId),
        ),
      )
      .orderBy(asc(messageRows.id))
      .all();
    return { status: 'ok', messages: rows.map(decodeDisplayMessage) };
  }

  async listTurn(sessionId: string, turnId: string): Promise<DisplayMessageRecord[]> {
    this.ensureReady(sessionId);
    const db = this.options.db;
    let query = turnReads.get(db);
    if (!query) {
      query = prepareTurnRead(db);
      turnReads.set(db, query);
    }
    return query.all({ sessionId, turnId }).map(decodeDisplayMessage);
  }

  async listFromTurnStart(
    sessionId: string,
    fromMessageId?: string,
    throughMessageId?: string,
  ): Promise<DisplayMessageRecord[]> {
    this.ensureReady(sessionId);
    const rowId = (messageId?: string) =>
      messageId ? this.messageRowId(sessionId, messageId) : undefined;
    return readFromTurnStart(
      this.options.db,
      sessionId,
      rowId(fromMessageId),
      rowId(throughMessageId),
    );
  }

  async listRecent(
    sessionId: string,
    options: {
      readonly limit: number;
      readonly role?: string;
      readonly excludePermissionResponses?: boolean;
    },
  ): Promise<DisplayMessageRecord[]> {
    if (!Number.isFinite(options.limit) || options.limit <= 0) return [];
    this.ensureReady(sessionId);
    const rows = this.options.db
      .select()
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          options.role ? eq(messageRows.role, options.role) : undefined,
          options.excludePermissionResponses
            ? sql`instr(${messageRows.dataJson}, '<permission-response>') = 0`
            : undefined,
        ),
      )
      .orderBy(desc(messageRows.id))
      .limit(normalizeLimit(options.limit, 0))
      .all()
      .reverse();
    return rows.map(decodeDisplayMessage);
  }

  async commitUserMessage(input: UserMessageCommitInput): Promise<UserMessageCommitResult> {
    const normalized = normalizeDisplayMessage(input.message, {
      turnId: input.turnId,
      source: input.source,
      sourceContext: input.sourceContext,
      generatedIdDiscriminator: `user:${input.turnId}`,
      nowMs: this.nowMs,
    });
    return this.options.db.transaction(
      (tx) => {
        const rejection = this.options.userMessageAdmission?.rejectionInTransaction(tx, {
          sessionId: input.sessionId,
        });
        if (rejection) throw new UserMessageCommitAdmissionError(input.sessionId, rejection);
        this.ensureReadyInTransaction(tx, input.sessionId);
        const existing = tx
          .select()
          .from(messageRows)
          .where(
            and(
              eq(messageRows.sessionId, input.sessionId),
              eq(messageRows.messageId, normalized.msgId),
            ),
          )
          .get();
        if (existing) {
          const stored = normalizedFromRow(existing);
          if (!sameUserMessageCommit(stored, normalized)) {
            const transferred = unconsumedSteeringTransfer(stored, normalized, input);
            if (!transferred)
              throw new UserMessageCommitConflictError(input.sessionId, normalized.msgId);
            this.write(tx, input.sessionId, transferred, hasMessageProvenance(input));
            return {
              created: false,
              firstUserMessageForSession: false,
              message: decodeDisplayMessage({ ...existing, ...transferred }),
            };
          }
          return {
            created: false,
            firstUserMessageForSession: false,
            message: decodeDisplayMessage(existing),
          };
        }
        this.write(tx, input.sessionId, normalized, hasMessageProvenance(input));
        const inserted = tx
          .select()
          .from(messageRows)
          .where(
            and(
              eq(messageRows.sessionId, input.sessionId),
              eq(messageRows.messageId, normalized.msgId),
            ),
          )
          .get();
        if (!inserted) throw new Error('Stable user Message insert did not produce a row');
        const userMessageCount =
          tx
            .select({ count: sql<number>`count(*)` })
            .from(messageRows)
            .where(
              and(
                eq(messageRows.sessionId, input.sessionId),
                eq(messageRows.role, 'user'),
                sql`coalesce(json_extract(${messageRows.dataJson}, '$.kind'), '') NOT IN (${INPUT_REJECTED_DISPLAY_KIND}, ${UNDELIVERED_USER_MESSAGE_KIND})`,
              ),
            )
            .get()?.count ?? 0;
        return {
          created: true,
          firstUserMessageForSession: userMessageCount === 1,
          message: decodeDisplayMessage(inserted),
        };
      },
      { behavior: 'immediate' },
    );
  }

  async commitQueueSubmissionRejection(
    input: QueueSubmissionRejectionCommitInput,
  ): Promise<QueueSubmissionRejectionCommitResult> {
    const entries = [input.user, input.error].map((entry, index) => ({
      message: normalizeDisplayMessage(entry.message, {
        ...(entry.source === undefined ? {} : { source: entry.source }),
        ...(entry.sourceContext === undefined ? {} : { sourceContext: entry.sourceContext }),
        generatedIdDiscriminator: `queue-rejection:${index}`,
        nowMs: this.nowMs,
      }),
      replaceProvenance: hasMessageProvenance(entry),
    }));
    return this.options.db.transaction(
      (tx) => {
        const rejection = this.options.userMessageAdmission?.rejectionInTransaction(tx, {
          sessionId: input.sessionId,
        });
        if (rejection) throw new UserMessageCommitAdmissionError(input.sessionId, rejection);
        this.ensureReadyInTransaction(tx, input.sessionId);
        let created = false;
        const messages = entries.map(({ message, replaceProvenance }) => {
          let row = tx
            .select()
            .from(messageRows)
            .where(
              and(
                eq(messageRows.sessionId, input.sessionId),
                eq(messageRows.messageId, message.msgId),
              ),
            )
            .get();
          if (!row) {
            this.write(tx, input.sessionId, message, replaceProvenance);
            row = tx
              .select()
              .from(messageRows)
              .where(
                and(
                  eq(messageRows.sessionId, input.sessionId),
                  eq(messageRows.messageId, message.msgId),
                ),
              )
              .get();
            if (!row) throw new Error('Rejected input Message insert did not produce a row');
            created = true;
          }
          return decodeDisplayMessage(row);
        });
        return { created, messages };
      },
      { behavior: 'immediate' },
    );
  }

  async commitUndeliveredMessage(
    input: UndeliveredMessageCommitInput,
  ): Promise<UndeliveredMessageCommitResult> {
    if (input.message.kind !== UNDELIVERED_USER_MESSAGE_KIND || input.message.role !== 'user') {
      throw new TypeError('Undelivered message commit requires an undelivered user row');
    }
    const normalized = normalizeDisplayMessage(input.message, {
      ...(input.source === undefined ? {} : { source: input.source }),
      ...(input.sourceContext === undefined ? {} : { sourceContext: input.sourceContext }),
      generatedIdDiscriminator: 'undelivered',
      nowMs: this.nowMs,
    });
    if (normalized.turnId) throw new TypeError('Undelivered message rows carry no Turn id');
    return this.options.db.transaction(
      (tx) => {
        const rejection = this.options.userMessageAdmission?.rejectionInTransaction(tx, {
          sessionId: input.sessionId,
        });
        if (rejection) throw new UserMessageCommitAdmissionError(input.sessionId, rejection);
        this.ensureReadyInTransaction(tx, input.sessionId);
        const existing = this.readRow(tx, input.sessionId, normalized.msgId);
        if (existing) return { created: false, message: decodeDisplayMessage(existing) };
        this.write(tx, input.sessionId, normalized, hasMessageProvenance(input));
        const inserted = this.readRow(tx, input.sessionId, normalized.msgId);
        if (!inserted) throw new Error('Undelivered message insert did not produce a row');
        return { created: true, message: decodeDisplayMessage(inserted) };
      },
      { behavior: 'immediate' },
    );
  }

  async listUndeliveredMessages(sessionId: string): Promise<readonly DisplayMessageRecord[]> {
    this.ensureReady(sessionId);
    return this.options.db
      .select()
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          eq(messageRows.role, 'user'),
          sql`json_extract(${messageRows.dataJson}, '$.kind') = ${UNDELIVERED_USER_MESSAGE_KIND}`,
        ),
      )
      .orderBy(asc(messageRows.id))
      .all()
      .map(decodeDisplayMessage);
  }

  async updateUndeliveredMessage(
    sessionId: string,
    messageId: string,
    decide: (current: DisplayMessageRecord) => UndeliveredMessageUpdate,
  ): Promise<UndeliveredMessageUpdateResult> {
    return this.mutationTransaction(sessionId, (tx) => {
      const row = this.readRow(tx, sessionId, messageId);
      if (!row) return { status: 'missing' };
      const current = decodeDisplayMessage(row);
      if (current.kind !== UNDELIVERED_USER_MESSAGE_KIND || current.role !== 'user') {
        return { status: 'not-undelivered', message: current };
      }
      const update = decide(current);
      if (update.kind === 'keep') return { status: 'kept', message: current };
      if (update.kind === 'delete') {
        tx.delete(messageRows)
          .where(and(eq(messageRows.sessionId, sessionId), eq(messageRows.messageId, messageId)))
          .run();
        tx.delete(sessionAssets)
          .where(
            and(eq(sessionAssets.sessionId, sessionId), eq(sessionAssets.messageId, messageId)),
          )
          .run();
        this.writes.deleted(tx, { sessionId, messageIds: [messageId] });
        return { status: 'deleted' };
      }
      // Same row, same position: only its display data changes. Provenance stays.
      const normalized = normalizeDisplayMessage(
        { ...update.message, msg_id: messageId, timestamp: current.timestamp },
        { generatedIdDiscriminator: 'undelivered', nowMs: this.nowMs },
      );
      if (normalized.turnId) throw new TypeError('Undelivered message rows carry no Turn id');
      this.write(tx, sessionId, normalized, false);
      const updated = this.readRow(tx, sessionId, messageId);
      if (!updated) throw new Error('Undelivered message update lost its row');
      return { status: 'replaced', message: decodeDisplayMessage(updated) };
    });
  }

  private readRow(db: AppDb, sessionId: string, messageId: string) {
    return db
      .select()
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, sessionId), eq(messageRows.messageId, messageId)))
      .get();
  }

  async upsert(
    input: MessageUpsertInput,
    options?: MessageWriteOptions,
  ): Promise<NormalizedDisplayMessage> {
    const [result] = await this.upsertMany([input], options);
    if (!result) throw new Error('Message upsert returned no row');
    return result;
  }

  async upsertMany(
    inputs: readonly MessageUpsertInput[],
    options?: MessageWriteOptions,
  ): Promise<readonly NormalizedDisplayMessage[]> {
    try {
      return await runWithWriteLock(
        this.options.db,
        (db) => this.upsertManyInTransaction(db, inputs),
        options,
      );
    } catch (error) {
      if (error instanceof WriteLockWaitAbortedError) {
        throw new MessageWriteWaitAbortedError(error.signal);
      }
      throw error;
    }
  }

  upsertManyInTransaction(
    db: AppDb,
    inputs: readonly MessageUpsertInput[],
  ): readonly NormalizedDisplayMessage[] {
    const sessionId = inputs[0]?.sessionId;
    if (!sessionId) return [];
    if (inputs.some((input) => input.sessionId !== sessionId)) {
      throw new TypeError('Atomic message upsert must target one Session');
    }
    const normalized = inputs.map((input, index) => ({
      message: normalizeDisplayMessage(input.message, {
        turnId: input.turnId,
        source: input.source,
        sourceContext: input.sourceContext,
        generatedIdDiscriminator: `upsert:${index}`,
        nowMs: this.nowMs,
      }),
      replaceProvenance: hasMessageProvenance(input),
    }));
    this.ensureReadyInTransaction(db, sessionId);
    normalized.forEach(({ message, replaceProvenance }) =>
      this.write(db, sessionId, message, replaceProvenance),
    );
    return normalized.map(({ message }) => message);
  }

  async replace(input: MessageReplaceInput): Promise<void> {
    const normalized = this.normalizeReplacementBatch(input.messages, 0);
    this.writeReplacementBatch(input.sessionId, normalized, true);
  }

  async replaceStream(input: MessageReplaceStreamInput): Promise<void> {
    let replaceExisting = true;
    let messageIndex = 0;
    for await (const batch of input.batches) {
      if (batch.length === 0) continue;
      const normalized = this.normalizeReplacementBatch(batch, messageIndex);
      this.writeReplacementBatch(input.sessionId, normalized, replaceExisting);
      messageIndex += normalized.length;
      replaceExisting = false;
    }
    if (replaceExisting) this.writeReplacementBatch(input.sessionId, [], true);
  }

  async rewindInclusive(input: MessageRewindInclusiveInput): Promise<MessageRewindInclusiveResult> {
    return this.options.db.transaction(
      (tx) => {
        this.ensureReadyInTransaction(tx, input.sessionId);
        if (!input.fromMessageId.startsWith('msg-user-v1-')) {
          throw new Error(`Rewind target must be a committed user message: ${input.fromMessageId}`);
        }
        const target = tx
          .select({ id: messageRows.id, messageId: messageRows.messageId, role: messageRows.role })
          .from(messageRows)
          .where(
            and(
              eq(messageRows.sessionId, input.sessionId),
              eq(messageRows.messageId, input.fromMessageId),
            ),
          )
          .get();
        if (!target || target.role !== 'user') {
          if (input.expectedDeletedMessageIds?.includes(input.fromMessageId)) {
            const remaining = tx
              .select({ messageId: messageRows.messageId })
              .from(messageRows)
              .where(
                and(
                  eq(messageRows.sessionId, input.sessionId),
                  inArray(messageRows.messageId, [...input.expectedDeletedMessageIds]),
                ),
              )
              .limit(1)
              .get();
            if (!remaining) return { deletedMessageIds: input.expectedDeletedMessageIds };
          }
          throw new Error(
            `Rewind target user message not found: ${input.sessionId}/${input.fromMessageId}`,
          );
        }
        const deletedRows = tx
          .select({ messageId: messageRows.messageId })
          .from(messageRows)
          .where(and(eq(messageRows.sessionId, input.sessionId), gte(messageRows.id, target.id)))
          .orderBy(asc(messageRows.id))
          .all();
        const deletedMessageIds = deletedRows.map(({ messageId }) => messageId);
        if (
          input.expectedDeletedMessageIds &&
          (deletedMessageIds.length !== input.expectedDeletedMessageIds.length ||
            deletedMessageIds.some(
              (messageId, index) => messageId !== input.expectedDeletedMessageIds?.[index],
            ))
        ) {
          throw new Error(
            `Display Rewind suffix changed: ${input.sessionId}/${input.fromMessageId}`,
          );
        }
        tx.delete(messageRows)
          .where(and(eq(messageRows.sessionId, input.sessionId), gte(messageRows.id, target.id)))
          .run();
        tx.delete(sessionAssets)
          .where(
            and(
              eq(sessionAssets.sessionId, input.sessionId),
              inArray(sessionAssets.messageId, deletedMessageIds),
            ),
          )
          .run();
        this.writes.deleted(tx, { sessionId: input.sessionId, messageIds: deletedMessageIds });
        this.markSessionAssetIndexCurrent(tx, input.sessionId);
        return { deletedMessageIds };
      },
      { behavior: 'immediate' },
    );
  }

  async rewind(input: MessageRewindInput): Promise<void> {
    this.mutationTransaction(input.sessionId, (tx) => {
      const ids = new Set(input.messageIds ?? []);
      const anchorId = input.afterMessageId
        ? this.messageRowId(input.sessionId, input.afterMessageId, tx)
        : undefined;
      if (anchorId !== undefined) {
        tx.select({ messageId: messageRows.messageId })
          .from(messageRows)
          .where(and(eq(messageRows.sessionId, input.sessionId), gt(messageRows.id, anchorId)))
          .all()
          .forEach(({ messageId }) => ids.add(messageId));
      }
      if (ids.size === 0) return;
      tx.delete(messageRows)
        .where(
          and(eq(messageRows.sessionId, input.sessionId), inArray(messageRows.messageId, [...ids])),
        )
        .run();
      tx.delete(sessionAssets)
        .where(
          and(
            eq(sessionAssets.sessionId, input.sessionId),
            inArray(sessionAssets.messageId, [...ids]),
          ),
        )
        .run();
      this.writes.deleted(tx, { sessionId: input.sessionId, messageIds: [...ids] });
    });
  }

  async resolveTurnSource(sessionId: string, turnId: string) {
    this.ensureReady(sessionId);
    const row = this.options.db
      .select()
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          eq(messageRows.turnId, turnId),
          eq(messageRows.role, 'user'),
        ),
      )
      .orderBy(asc(messageRows.id))
      .limit(1)
      .get();
    return row ? decodeMessageSource(row) : undefined;
  }

  async resolveLatestUserSource(sessionId: string, filter: LatestUserSourceFilter) {
    this.ensureReady(sessionId);
    const matches = [
      ...(filter.sources.length > 0 ? [inArray(messageRows.source, [...filter.sources])] : []),
      ...(filter.sourcePrefixes ?? []).map(
        (prefix) => sql`substr(${messageRows.source}, 1, ${prefix.length}) = ${prefix}`,
      ),
    ];
    if (matches.length === 0) return undefined;
    const row = this.options.db
      .select()
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          eq(messageRows.role, 'user'),
          sql`coalesce(json_extract(${messageRows.dataJson}, '$.kind'), '') NOT IN (${INPUT_REJECTED_DISPLAY_KIND}, ${UNDELIVERED_USER_MESSAGE_KIND})`,
          or(...matches),
        ),
      )
      .orderBy(desc(messageRows.id))
      .limit(1)
      .get();
    return row ? decodeMessageSource(row) : undefined;
  }

  async findFirstUserMessage(
    sessionId: string,
    options: { readonly afterMessageId?: string } = {},
  ): Promise<DisplayMessageRecord | undefined> {
    this.ensureReady(sessionId);
    const afterId = this.visibleBoundaryId(sessionId, options.afterMessageId);
    const row = this.options.db
      .select()
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          eq(messageRows.role, 'user'),
          sql`coalesce(json_extract(${messageRows.dataJson}, '$.kind'), '') NOT IN (${INPUT_REJECTED_DISPLAY_KIND}, ${UNDELIVERED_USER_MESSAGE_KIND})`,
          afterId === undefined ? undefined : gt(messageRows.id, afterId),
        ),
      )
      .orderBy(asc(messageRows.id))
      .limit(1)
      .get();
    return row ? decodeDisplayMessage(row) : undefined;
  }

  async latestDisplayRowId(sessionId: string): Promise<number> {
    this.ensureReady(sessionId);
    return (
      this.options.db
        .select({ id: messageRows.id })
        .from(messageRows)
        .where(eq(messageRows.sessionId, sessionId))
        .orderBy(desc(messageRows.id))
        .limit(1)
        .get()?.id ?? 0
    );
  }

  async copyPrefix(input: {
    sourceSessionId: string;
    targetSessionId: string;
    throughMessageId: string;
  }): Promise<void> {
    this.copyPrefixInTransaction(this.options.db, input);
  }

  async copyPrefixAndAppendForkOrigin(input: {
    sourceSessionId: string;
    targetSessionId: string;
    throughMessageId: string;
  }): Promise<void> {
    this.options.db.transaction(
      (tx) => {
        this.copyPrefixInTransaction(tx, input);
        this.appendForkOriginInTransaction(tx, input);
      },
      { behavior: 'immediate' },
    );
  }

  private copyPrefixInTransaction(
    db: AppDb,
    input: { sourceSessionId: string; targetSessionId: string; throughMessageId: string },
  ): void {
    this.ensureReadyInTransaction(db, input.sourceSessionId);
    const anchor = db
      .select({ id: messageRows.id })
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, input.sourceSessionId),
          eq(messageRows.messageId, input.throughMessageId),
        ),
      )
      .get();
    if (!anchor)
      throw new Error(
        `Prefix anchor not found: ${input.sourceSessionId}/${input.throughMessageId}`,
      );
    const rows = db
      .select()
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, input.sourceSessionId), lte(messageRows.id, anchor.id)))
      .orderBy(asc(messageRows.id))
      .all()
      .filter((row) => !isForkOriginMessage(decodeDisplayMessage(row)));
    for (const row of rows) {
      const message = normalizedFromRow(row);
      db.insert(messageRows)
        .values({
          sessionId: input.targetSessionId,
          messageId: message.msgId,
          role: message.role,
          turnId: message.turnId,
          source: message.source,
          sourceContextJson: message.sourceContextJson,
          createdAtMs: message.createdAtMs,
          dataJson: message.dataJson,
        })
        .onConflictDoUpdate({
          target: [messageRows.sessionId, messageRows.messageId],
          set: {
            role: message.role,
            turnId: message.turnId,
            source: message.source,
            sourceContextJson: message.sourceContextJson,
            createdAtMs: message.createdAtMs,
            dataJson: message.dataJson,
          },
        })
        .run();
      if (this.options.sourceProjectionEnabled !== false) {
        syncMessageSourceProjection(db, input.targetSessionId, message, this.nowMs());
      }
    }
  }

  async appendForkOrigin(input: {
    targetSessionId: string;
    sourceSessionId: string;
  }): Promise<void> {
    this.mutationTransaction(input.targetSessionId, (tx) => {
      this.appendForkOriginInTransaction(tx, input);
    });
  }

  private appendForkOriginInTransaction(
    db: AppDb,
    input: { readonly targetSessionId: string; readonly sourceSessionId: string },
  ): void {
    const message = {
      role: 'system',
      kind: 'fork-origin',
      forkOrigin: { sourceSessionId: input.sourceSessionId },
    };
    this.write(
      db,
      input.targetSessionId,
      normalizeDisplayMessage(message, {
        generatedIdDiscriminator: `fork-origin:${input.targetSessionId}`,
        nowMs: this.nowMs,
      }),
    );
  }

  async delete(sessionId: string): Promise<void> {
    await this.replace({ sessionId, messages: [] });
  }

  async deleteSessionData(sessionId: string): Promise<void> {
    this.options.db.transaction(
      (tx) => {
        tx.delete(sessionAssets).where(eq(sessionAssets.sessionId, sessionId)).run();
        tx.delete(sessionAssetIndexState)
          .where(eq(sessionAssetIndexState.sessionId, sessionId))
          .run();
        tx.delete(messageRows).where(eq(messageRows.sessionId, sessionId)).run();
        tx.delete(messageRowMigrations).where(eq(messageRowMigrations.sessionId, sessionId)).run();
        this.writes.deleted(tx, { sessionId, sessionDataDeleted: true });
        const legacy = tx
          .select({ piHistoryJson: legacyMessages.piHistoryJson })
          .from(legacyMessages)
          .where(eq(legacyMessages.sessionId, sessionId))
          .get();
        if (legacy?.piHistoryJson === '[]') {
          tx.delete(legacyMessages).where(eq(legacyMessages.sessionId, sessionId)).run();
        } else if (legacy) {
          tx.update(legacyMessages)
            .set({ displayMessagesJson: '[]' })
            .where(eq(legacyMessages.sessionId, sessionId))
            .run();
        }
      },
      { behavior: 'immediate' },
    );
  }

  private ensureReady(sessionId: string): void {
    const marker = this.options.db
      .select({ sessionId: messageRowMigrations.sessionId })
      .from(messageRowMigrations)
      .where(eq(messageRowMigrations.sessionId, sessionId))
      .get();
    if (marker) return;
    this.mutationTransaction(sessionId, () => undefined);
  }
  private mutationTransaction<T>(sessionId: string, mutation: (db: AppDb) => T): T {
    return this.options.db.transaction(
      (tx) => {
        this.ensureReadyInTransaction(tx, sessionId);
        return mutation(tx);
      },
      { behavior: 'immediate' },
    );
  }
  private ensureReadyInTransaction(db: AppDb, sessionId: string): void {
    ensureMessageRowsReadyInTransaction(db, sessionId, this.nowMs(), (message, index) => {
      const normalized = normalizeDisplayMessage(message, {
        generatedIdDiscriminator: `legacy:${index}`,
        nowMs: this.nowMs,
      });
      this.write(db, sessionId, normalized);
    });
  }
  private write(
    db: AppDb,
    sessionId: string,
    message: NormalizedDisplayMessage,
    replaceProvenance = true,
  ): void {
    const existing = replaceProvenance
      ? undefined
      : db
          .select({
            source: messageRows.source,
            sourceContextJson: messageRows.sourceContextJson,
          })
          .from(messageRows)
          .where(
            and(eq(messageRows.sessionId, sessionId), eq(messageRows.messageId, message.msgId)),
          )
          .get();
    const source = existing?.source ?? message.source;
    const sourceContextJson = existing?.sourceContextJson ?? message.sourceContextJson;
    db.insert(messageRows)
      .values({
        sessionId,
        messageId: message.msgId,
        role: message.role,
        turnId: message.turnId,
        source,
        sourceContextJson,
        createdAtMs: message.createdAtMs,
        dataJson: message.dataJson,
      })
      .onConflictDoUpdate({
        target: [messageRows.sessionId, messageRows.messageId],
        set: {
          role: message.role,
          turnId: message.turnId,
          source,
          sourceContextJson,
          createdAtMs: message.createdAtMs,
          dataJson: message.dataJson,
        },
      })
      .run();
    if (this.options.sourceProjectionEnabled !== false) {
      syncMessageSourceProjection(db, sessionId, message, this.nowMs());
    }
    replaceMessageAssets(db, sessionId, message, this.nowMs());
    this.writes.written(db, sessionId, message.msgId);
  }
  private normalizeReplacementBatch(
    messages: readonly DisplayMessageRecord[],
    startIndex: number,
  ): readonly NormalizedDisplayMessage[] {
    return messages.map((message, index) =>
      normalizeDisplayMessage(message, {
        generatedIdDiscriminator: `replace:${String(startIndex + index)}`,
        nowMs: this.nowMs,
      }),
    );
  }
  private writeReplacementBatch(
    sessionId: string,
    messages: readonly NormalizedDisplayMessage[],
    replaceExisting: boolean,
  ): void {
    this.mutationTransaction(sessionId, (tx) => {
      if (replaceExisting) {
        tx.delete(messageRows).where(eq(messageRows.sessionId, sessionId)).run();
        tx.delete(sessionAssets).where(eq(sessionAssets.sessionId, sessionId)).run();
        tx.delete(sessionAssetIndexState)
          .where(eq(sessionAssetIndexState.sessionId, sessionId))
          .run();
        this.writes.deleted(tx, { sessionId });
      }
      messages.forEach((message) => this.write(tx, sessionId, message));
      this.markSessionAssetIndexCurrent(tx, sessionId);
    });
  }
  private markSessionAssetIndexCurrent(db: AppDb, sessionId: string): void {
    const latestRowId =
      db
        .select({ id: messageRows.id })
        .from(messageRows)
        .where(eq(messageRows.sessionId, sessionId))
        .orderBy(desc(messageRows.id))
        .limit(1)
        .get()?.id ?? 0;
    const state = {
      sessionId,
      indexVersion: SESSION_ASSET_INDEX_VERSION,
      indexedThroughMessageRowId: latestRowId,
      indexedAtMs: this.nowMs(),
      status: 'ready',
      errorJson: null,
    };
    db.insert(sessionAssetIndexState)
      .values(state)
      .onConflictDoUpdate({ target: sessionAssetIndexState.sessionId, set: state })
      .run();
  }
  private visibleBoundaryId(sessionId: string, messageId?: string): number | undefined {
    if (!messageId) return undefined;
    const id = this.messageRowId(sessionId, messageId);
    if (id === undefined) throw new MessageDataCorruptionError(sessionId, messageId);
    return id;
  }

  private messageRowId(
    sessionId: string,
    messageId: string,
    db: AppDb = this.options.db,
  ): number | undefined {
    return db
      .select({ id: messageRows.id })
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, sessionId), eq(messageRows.messageId, messageId)))
      .get()?.id;
  }
}

function normalizedFromRow(row: typeof messageRows.$inferSelect): NormalizedDisplayMessage {
  return {
    msgId: row.messageId,
    role: row.role,
    turnId: row.turnId,
    source: row.source,
    sourceContextJson: row.sourceContextJson,
    createdAtMs: row.createdAtMs,
    dataJson: row.dataJson,
  };
}

function unconsumedSteeringTransfer(
  stored: NormalizedDisplayMessage,
  intended: NormalizedDisplayMessage,
  input: Pick<UserMessageCommitInput, 'unconsumedFromTurnIds' | 'unstartedFromTurnIds'>,
): NormalizedDisplayMessage | undefined {
  if (stored.role !== 'user') return undefined;
  if (!canTransferUnconsumedDisplay(stored, input)) return undefined;
  const oldData = parseJsonRecord(stored.dataJson);
  const newData = parseJsonRecord(intended.dataJson);
  const samePayload = { ...newData };
  for (const field of ['kind', 'query_key', 'turnId']) {
    if (Object.hasOwn(oldData, field)) samePayload[field] = oldData[field];
    else delete samePayload[field];
  }
  if (
    !sameUserMessageCommit(stored, {
      ...intended,
      turnId: stored.turnId,
      dataJson: JSON.stringify(samePayload),
    })
  )
    return undefined;
  return {
    ...intended,
    createdAtMs: stored.createdAtMs,
    dataJson: JSON.stringify({
      ...newData,
      timestamp: oldData.timestamp,
      ...(oldData.created_at !== undefined ? { created_at: oldData.created_at } : {}),
    }),
  };
}

/**
 * The requeue names the Turns that never consumed this message, so their row
 * may move to the Turn that finally runs it. How the row was displayed does not
 * matter: a teardown that could not finish leaves a peer message's row in its
 * own display kind, not `steered_user`, and refusing it would conflict forever.
 */
function canTransferUnconsumedDisplay(
  stored: NormalizedDisplayMessage,
  input: Pick<UserMessageCommitInput, 'unconsumedFromTurnIds' | 'unstartedFromTurnIds'>,
): boolean {
  const turnId = stored.turnId ?? '';
  return (
    input.unstartedFromTurnIds?.includes(turnId) === true ||
    input.unconsumedFromTurnIds?.includes(turnId) === true
  );
}

function sameUserMessageCommit(
  stored: NormalizedDisplayMessage,
  intended: NormalizedDisplayMessage,
): boolean {
  return JSON.stringify(commitIdentity(stored)) === JSON.stringify(commitIdentity(intended));
}

function commitIdentity(message: NormalizedDisplayMessage): unknown {
  const data = parseJsonRecord(message.dataJson);
  delete data.timestamp;
  delete data.created_at;
  return canonicalJsonValue({
    role: message.role,
    turnId: message.turnId,
    source: message.source,
    sourceContext: message.sourceContextJson ? parseJsonRecord(message.sourceContextJson) : null,
    data,
  });
}

function parseJsonRecord(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Committed user Message JSON must be an object');
  }
  return { ...(parsed as Record<string, unknown>) };
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Readonly<Record<string, unknown>>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
  );
}

function hasMessageProvenance(
  input: Pick<MessageUpsertInput, 'message' | 'source' | 'sourceContext'>,
): boolean {
  return (
    input.message.source !== undefined ||
    input.message.sourceContext !== undefined ||
    input.source !== undefined ||
    input.sourceContext !== undefined
  );
}

function isForkOriginMessage(message: DisplayMessageRecord): boolean {
  return message.kind === 'fork-origin' || message.displayKind === 'fork-origin';
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value ?? 0) > 0 ? Math.floor(value as number) : fallback;
}

function messageListFilter(
  sessionId: string,
  options: ListMessagesOptions,
  anchorId: number | undefined,
  afterId: number | undefined,
) {
  return and(
    eq(messageRows.sessionId, sessionId),
    options.role ? eq(messageRows.role, options.role) : undefined,
    queryRootFilter(options.queryRootKey),
    anchorId === undefined ? undefined : lt(messageRows.id, anchorId),
    systemEventFilter(options.systemEventsOnly),
    afterId === undefined ? undefined : gt(messageRows.id, afterId),
  );
}

function missingQueryAnchor(options: ListMessagesOptions, anchorId: number | undefined) {
  return (
    options.queryRootKey !== undefined && options.before !== undefined && anchorId === undefined
  );
}

function queryRootFilter(queryRootKey: string | undefined) {
  if (queryRootKey === undefined) return undefined;
  const queryKey = sql<string>`json_extract(${messageRows.dataJson}, '$.query_key')`;
  const steeringPrefix = `${queryRootKey}:s:`;
  return or(
    eq(queryKey, queryRootKey),
    eq(sql<string>`substr(${queryKey}, 1, ${steeringPrefix.length})`, steeringPrefix),
  );
}

function systemEventFilter(systemEventsOnly: boolean | undefined) {
  // Some older sessions stored the event JSON as ordinary message content.
  const content = sql`coalesce(json_extract(${messageRows.dataJson}, '$.msgContent'),
    json_extract(${messageRows.dataJson}, '$.msg_content'))`;
  return systemEventsOnly
    ? sql`(coalesce(json_extract(${messageRows.dataJson}, '$.msgType'),
                json_extract(${messageRows.dataJson}, '$.msg_type'),
                json_extract(${messageRows.dataJson}, '$.messageType'),
                json_extract(${messageRows.dataJson}, '$.message_type')) = ${MsgType.SystemEvent}
                or (case when json_valid(${content}) then json_type(${content}, '$.eventType') end) = 'text')`
    : undefined;
}
