import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, lte, not, type SQL } from 'drizzle-orm';
import type { BunnyDb } from '../../infra/db/bunny-store.js';
import { logger } from '../../infra/logging/logger.js';
import {
  bunnyWorkingStateEntries as workingStateEntries,
  bunnyWorkingStateEvents as workingStateEvents,
} from '../../infra/db/schema/bunny-store.js';
import {
  WORKING_STATE_STATUSES,
  type WorkingStateActor,
  type WorkingStateAddInput,
  type WorkingStateAuthor,
  type WorkingStateDeltaInput,
  type WorkingStateDeltaLines,
  type WorkingStateDeltaResult,
  type WorkingStateEntry,
  type WorkingStateHeaderSection,
  type WorkingStateKind,
  type WorkingStateListFilter,
  type WorkingStateOptions,
  type WorkingStateSource,
  type WorkingStateUpdateInput,
  type WorkingStateDb,
} from './contracts.js';
import {
  appliedCompactorOperations,
  applyWorkingStateDelta,
  compactorOperationEntry,
  compactorStoredTexts,
} from './compactor-delta.js';
import {
  closeNoteText,
  expiry,
  invalid,
  notActive,
  notFound,
  readWorkingStateEntries,
  readWorkingStateRevision,
  readWithdrawnWorkingStateEntries,
  replacesText,
  requireKnownSpace,
  toWorkingStateEntry,
  visibleWorkingStateEntry,
  workingStateCloseReason,
  workingStateKind,
  workingStateScope,
  workingStateText,
  type WorkingStateRow as Row,
} from './entries.js';
import { renderWorkingStateDelta, renderWorkingStateHeader } from './render.js';

/** One recorded ledger change; `operationId` makes a replayed compactor write a no-op. */
interface LedgerChange {
  readonly action: 'add' | 'supersede' | 'close' | 'expire' | 'confirm';
  readonly actor: WorkingStateActor;
  readonly nowMs: number;
  readonly operationId?: string;
}

type ReviewedField = 'text' | 'replaces' | 'note';

/** A compactor delta's review: positions refused before the write, and the write's signal. */
interface CompactorReview {
  /** Refused positions; a refusal arriving late but before the write still lands here. */
  readonly blocked: ReadonlySet<number>;
  /** Call once the delta is written: a refusal arriving after this hides what it wrote. */
  readonly written: () => void;
}

/** Node timers overflow past this delay; a later expiry re-arms on the next pass. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * How long a compaction commit waits for its ledger review. The commit runs when the next turn
 * starts (and in an emergency rebuild), before that turn's model request, so a slow gateway
 * would otherwise hold the user's turn for the transport timeout per batch of reviews. Past
 * this an operation still without an answer is written unreviewed and logged, the same
 * fail-open as any outage; a refusal already in still drops its operation. The reviews left
 * behind run to their end, and one that comes back refusing hides the entry it let through.
 */
const COMPACTOR_REVIEW_DEADLINE_MS = 3_000;

/**
 * The single writer of Bunny's working-state ledger. Every change appends an event in the
 * same transaction; the events give the revision and the replay identity of compactor
 * writes. The ledger never writes MEMORY.md (13.7).
 */
export class WorkingStateService {
  private readonly db: BunnyDb;
  private readonly nowMs: () => number;
  private readonly newId: () => string;
  private cancelTimer: (() => void) | undefined;
  private closed = false;

  constructor(private readonly options: WorkingStateOptions) {
    this.db = options.db;
    this.nowMs = options.nowMs ?? Date.now;
    this.newId = options.newId ?? (() => `ws-${randomUUID().replaceAll('-', '').slice(0, 10)}`);
  }

  revision(): number {
    return readWorkingStateRevision(this.db);
  }

  get(id: string): WorkingStateEntry {
    return toWorkingStateEntry(this.row(this.db, id), this.nowMs());
  }

  /**
   * Read-only: filters by kind, scope and status; it never writes, not even expiries. An entry
   * hidden by a late review refusal is never listed.
   */
  list(filter: WorkingStateListFilter = {}): WorkingStateEntry[] {
    const conditions: SQL[] = [visibleWorkingStateEntry];
    if (filter.kind) conditions.push(eq(workingStateEntries.kind, workingStateKind(filter.kind)));
    if (filter.scope) conditions.push(eq(workingStateEntries.scope, filter.scope.trim()));
    if (filter.status && !(WORKING_STATE_STATUSES as readonly string[]).includes(filter.status))
      invalid(`status must be one of ${WORKING_STATE_STATUSES.join(', ')}`);
    const now = this.nowMs();
    return this.db
      .select()
      .from(workingStateEntries)
      .where(and(...conditions))
      .orderBy(asc(workingStateEntries.createdAtMs), asc(workingStateEntries.id))
      .all()
      .map((row) => toWorkingStateEntry(row, now))
      .filter((entry) => !filter.status || entry.status === filter.status);
  }

  /**
   * Bunny's tool and the settings page's "近期约定" both write through here. Bunny's writes are
   * reviewed first: `WriteReviewBlockedError`, and nothing written, when the review refuses the
   * text. The user's own writes (actor `user`) are not reviewed: the gate does not stop a
   * manual operation.
   */
  async add(
    input: WorkingStateAddInput,
    actor: 'front' | 'user',
    signal?: AbortSignal,
  ): Promise<WorkingStateEntry> {
    const kind = workingStateKind(input.kind);
    const text = workingStateText(input.text);
    const replaces = replacesText(kind, input.replaces);
    await this.reviewBeforeWrite('add', actor, { text, replaces }, signal);
    const entry = this.transaction((tx) => {
      const now = this.nowMs();
      return this.insert(tx, {
        kind,
        scope: requireKnownSpace(tx, workingStateScope(kind, input.scope)),
        text,
        replaces,
        expiresAtMs: expiry(input.expiresAtMs, now),
        supersedes: null,
        source: input.source,
        author: actor,
        inferred: false,
        nowMs: now,
      });
    });
    this.armExpiry();
    return entry;
  }

  /** The old entry becomes superseded; a new entry of the same kind and scope replaces it. */
  async update(
    input: WorkingStateUpdateInput,
    actor: 'front' | 'user',
    signal?: AbortSignal,
  ): Promise<WorkingStateEntry> {
    const text = workingStateText(input.text);
    // Normalized against the entry's kind before review, as `add` does: what is sent is what
    // would be stored, and a `replaces` the kind cannot hold fails here without going out.
    const replaces =
      input.replaces === undefined
        ? undefined
        : replacesText(this.activeRow(this.db, input.id).kind, input.replaces);
    await this.reviewBeforeWrite('update', actor, { text, replaces }, signal);
    const entry = this.transaction((tx) => {
      const current = this.activeRow(tx, input.id);
      const now = this.nowMs();
      const next = this.insert(tx, {
        kind: current.kind,
        scope: current.scope,
        text,
        replaces: replaces === undefined ? current.replaces : replaces,
        expiresAtMs:
          input.expiresAtMs === undefined ? current.expiresAtMs : expiry(input.expiresAtMs, now),
        supersedes: current.id,
        source:
          input.source ??
          (current.sourceMessageId
            ? {
                ...(current.sourceSessionId ? { sessionId: current.sourceSessionId } : {}),
                messageId: current.sourceMessageId,
                atMs: current.sourceAtMs ?? current.createdAtMs,
              }
            : undefined),
        author: actor,
        inferred: false,
        nowMs: now,
      });
      this.transition(
        tx,
        current,
        { status: 'superseded' },
        { action: 'supersede', actor, nowMs: now },
      );
      return next;
    });
    this.armExpiry();
    return entry;
  }

  /** `note` says in words why: the user's answer, or why a rule no longer applies. */
  async close(
    id: string,
    reason: string,
    actor: 'front' | 'user',
    options: { readonly note?: string; readonly signal?: AbortSignal } = {},
  ): Promise<WorkingStateEntry> {
    const closeReason = workingStateCloseReason(
      reason,
      actor === 'user' ? ['withdrawn', 'done'] : ['done', 'answered', 'withdrawn'],
    );
    const closeNote = closeNoteText(options.note);
    // A closed entry stays in the injected ledger, note included, for 7 more days.
    await this.reviewBeforeWrite('close', actor, { note: closeNote }, options.signal);
    const entry = this.transaction((tx) => {
      const current = this.activeRow(tx, id);
      const now = this.nowMs();
      return this.transition(
        tx,
        current,
        { status: 'done', closeReason, closeNote, closedAtMs: now },
        { action: 'close', actor, nowMs: now },
      );
    });
    return entry;
  }

  /** The user accepts an inferred entry as theirs: the "推断" mark goes, the content stays. */
  confirm(id: string): WorkingStateEntry {
    return this.transaction((tx) => {
      const current = this.row(tx, id);
      if (!current.inferred) return toWorkingStateEntry(current, this.nowMs());
      const now = this.nowMs();
      const row = tx
        .update(workingStateEntries)
        .set({ inferred: false, updatedAtMs: Math.max(now, current.updatedAtMs) })
        .where(eq(workingStateEntries.id, id))
        .returning()
        .get();
      this.event(tx, id, { action: 'confirm', actor: 'user', nowMs: now });
      return toWorkingStateEntry(row, now);
    });
  }

  /**
   * Closes every active entry whose expiry has passed as done/expired (13.3), so the next
   * delta block reports it. Returns how many entries it closed.
   */
  sweepExpired(): number {
    const now = this.nowMs();
    const closed = this.transaction((tx) => {
      const due = tx
        .select()
        .from(workingStateEntries)
        .where(
          and(
            eq(workingStateEntries.status, 'active'),
            isNotNull(workingStateEntries.expiresAtMs),
            lte(workingStateEntries.expiresAtMs, now),
          ),
        )
        .all();
      for (const row of due)
        this.transition(
          tx,
          row,
          { status: 'done', closeReason: 'expired', closedAtMs: row.expiresAtMs ?? now },
          { action: 'expire', actor: 'system', nowMs: now },
        );
      return due.length;
    });
    this.armExpiry();
    return closed;
  }

  /** The ledger section of a handoff header, after closing what has expired. */
  renderHeader(budgetTokens: number): WorkingStateHeaderSection {
    this.sweepExpired();
    return renderWorkingStateHeader(readWorkingStateEntries(this.db, this.nowMs()), {
      nowMs: this.nowMs(),
      budgetTokens,
    });
  }

  /** The injected ledger in full, without a budget: the memory recorder's evidence (13.7). */
  renderEvidence(): string {
    return renderWorkingStateHeader(readWorkingStateEntries(this.db, this.nowMs()), {
      nowMs: this.nowMs(),
      budgetTokens: Number.POSITIVE_INFINITY,
    }).text;
  }

  /**
   * The delta block's ledger lines against the caller's delivery baseline (`undefined`
   * means no baseline: full state). The caller records `delivered` only after the block
   * is in history (9.4).
   */
  renderDelta(delivered?: ReadonlyMap<string, string>): WorkingStateDeltaLines {
    this.sweepExpired();
    return renderWorkingStateDelta(readWorkingStateEntries(this.db, this.nowMs()), {
      nowMs: this.nowMs(),
      delivered,
      withdrawn: readWithdrawnWorkingStateEntries(this.db),
    });
  }

  /**
   * Validates and writes one compaction's ledger delta in one transaction (12.3, 11.7). The
   * compactor writes from an LLM summary of the conversation, so its text can carry the user's
   * own words; it is reviewed here, before the transaction, like every other ledger write. A
   * refused operation is dropped in place with `content-review` and logged without its text.
   */
  async applyCompactorDelta(input: WorkingStateDeltaInput): Promise<WorkingStateDeltaResult> {
    const review = await this.reviewCompactorDelta(input);
    const { blocked } = review;
    if (blocked.size)
      logger.warn(
        { batchId: input.batchId, refused: blocked.size, total: input.operations.length },
        'bunny.working_state.compactor_review_refused',
      );
    const result = this.transaction((tx) =>
      applyWorkingStateDelta(
        tx,
        input,
        {
          messages: this.options.messages,
          nowMs: this.nowMs(),
          newId: this.newId,
          revision: () => readWorkingStateRevision(tx),
          insert: (row) => this.insert(tx, row),
          close: (row, { reason, note }, now, operationId) =>
            this.transition(
              tx,
              row,
              { status: 'done', closeReason: reason, closeNote: note, closedAtMs: now },
              { action: 'close', actor: 'compactor', nowMs: now, operationId },
            ),
          supersede: (row, now, operationId) =>
            this.transition(
              tx,
              row,
              { status: 'superseded' },
              { action: 'supersede', actor: 'compactor', nowMs: now, operationId },
            ),
        },
        blocked,
      ),
    );
    review.written();
    this.armExpiry();
    return result;
  }

  /**
   * Compactor entries already written that no handoff header has carried yet (11.7): the
   * next compaction is told not to add them again, and the delta block reports them.
   */
  pendingHandoffEntries(): WorkingStateEntry[] {
    const now = this.nowMs();
    return this.db
      .select()
      .from(workingStateEntries)
      .where(
        and(
          eq(workingStateEntries.author, 'compactor'),
          isNull(workingStateEntries.handoffAtMs),
          visibleWorkingStateEntry,
        ),
      )
      .orderBy(asc(workingStateEntries.createdAtMs), asc(workingStateEntries.id))
      .all()
      .map((row) => toWorkingStateEntry(row, now));
  }

  /**
   * Records that a committed handoff header carried these entries. Not a ledger change. A
   * header of Bunny's main conversation replaces the previous one there, so a hidden entry that
   * header carried is no longer in the model's history: with `clearWithdrawn` its mark goes,
   * and the state block stops naming it as withdrawn. The ledger is shared, so a header of
   * another conversation leaves those marks alone: the main conversation still holds the text.
   */
  markInHandoff(entryIds: readonly string[], options: { readonly clearWithdrawn: boolean }): void {
    this.transaction((tx) => {
      if (options.clearWithdrawn) clearWithdrawnHandoffMarks(tx, entryIds);
      if (!entryIds.length) return;
      tx.update(workingStateEntries)
        .set({ handoffAtMs: this.nowMs() })
        .where(
          and(
            inArray(workingStateEntries.id, [...entryIds]),
            isNull(workingStateEntries.handoffAtMs),
          ),
        )
        .run();
    });
  }

  /** Starts the expiry timer for entries already in the ledger. */
  start(): void {
    this.sweepExpired();
  }

  stop(): void {
    this.closed = true;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  /**
   * Runs before the transaction opens: the caller is still alive and can reword, and a refused
   * text leaves no partial row. A stored entry is replayed into every later turn's prompt, where
   * a refusal would stall every turn with nobody left able to rewrite it. A call aborted while
   * the review was pending writes nothing: the turn that asked is gone and reads no result.
   */
  private async reviewBeforeWrite(
    action: 'add' | 'update' | 'close',
    actor: 'front' | 'user',
    fields: Readonly<Partial<Record<ReviewedField, string | null>>>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const gate = this.options.writeReview;
    // The user's own write from the settings page is a manual operation the gate does not stop.
    if (!gate || actor === 'user') return;
    await gate.assertAllWritable(
      (Object.entries(fields) as [ReviewedField, string | null][]).flatMap(([field, text]) =>
        text?.trim() ? [{ text, label: `working_state ${action} 的 ${field}` }] : [],
      ),
    );
    signal?.throwIfAborted();
  }

  /**
   * The positions of a compactor delta whose stored text the review refuses. What is sent is
   * what the write would store (`compactorStoredTexts`): a correction's rejected wording, a
   * replacement's included; a non-correction's `replaces`, which is stored as none, is not.
   *
   * An operation an earlier call of the same batch already wrote is not sent again: it stays
   * written whatever the review says now. The review judges only, without narrowing: a dropped
   * operation has no caller to show a location to, and the compaction should not wait on probes
   * for it. Nor on a slow gateway: see `COMPACTOR_REVIEW_DEADLINE_MS`. A review the deadline
   * left behind that comes back refusing drops its operation if the write has not happened yet,
   * and hides what the operation wrote if it has.
   */
  private async reviewCompactorDelta(input: WorkingStateDeltaInput): Promise<CompactorReview> {
    const blocked = new Set<number>();
    let written = false;
    const review: CompactorReview = {
      blocked,
      written: () => {
        written = true;
      },
    };
    const gate = this.options.writeReview;
    if (!gate) return review;
    const applied = appliedCompactorOperations(this.db, input);
    const reviewed = input.operations.flatMap((operation, index) =>
      applied.has(index) ? [] : compactorStoredTexts(operation).map((text) => ({ index, text })),
    );
    if (!reviewed.length) return review;
    const lateRefusal = (k: number) => {
      const index = reviewed[k]?.index;
      if (index === undefined) return;
      if (written) this.hideCompactorOperation(input.batchId, index, input.operations[index]?.op);
      else blocked.add(index);
    };
    const outcomes = await this.checkBeforeDeadline(
      gate,
      reviewed.map((item) => item.text),
      lateRefusal,
    );
    const late = outcomes.filter(
      (outcome) => outcome.kind === 'allow-degraded' && outcome.reason === 'deadline',
    ).length;
    if (late)
      logger.warn(
        {
          batchId: input.batchId,
          reviewed: reviewed.length,
          late,
          deadlineMs: COMPACTOR_REVIEW_DEADLINE_MS,
        },
        'bunny.working_state.compactor_review_timeout',
      );
    reviewed.forEach((item, k) => {
      if (outcomes[k]?.kind === 'block') blocked.add(item.index);
    });
    return review;
  }

  /** Judges only, each text bounded by `COMPACTOR_REVIEW_DEADLINE_MS` from now. */
  private async checkBeforeDeadline(
    gate: NonNullable<WorkingStateOptions['writeReview']>,
    texts: readonly string[],
    onLateRefusal: (index: number) => void,
  ) {
    let cancel = (): void => undefined;
    const until = new Promise<void>((resolve) => {
      cancel = this.timer(COMPACTOR_REVIEW_DEADLINE_MS, resolve);
    });
    try {
      return await gate.checkAll(texts, { locate: false, until, onLateRefusal });
    } finally {
      cancel();
    }
  }

  /**
   * A late refusal for an operation already written. Not a ledger change: no event, no new
   * revision. Logged with ids only. An operation that wrote nothing (dropped) has nothing to undo.
   *
   * - A close: only its note was reviewed, so only the note goes. The entry it closed may be the
   *   user's own and stays visible as done, listed and injected for 7 days after closing.
   * - An add: the entry it wrote is marked hidden. It stays in the table, for the local backup,
   *   but is no longer injected, listed or readable. A hidden replacement that is still the
   *   current one hands its place back: the entry it superseded becomes active again, so the
   *   rule it restated is not lost with it. Its handoff mark is cleared: the header that carried
   *   it carried it as replaced, so the restoration is reported in the next delta block instead
   *   of passing as a compactor change the model already saw. The hidden entry itself is said
   *   to be withdrawn in that block when the model may have read it (`renderWorkingStateDelta`).
   *
   * A header the commit already built keeps what it carried until the next compaction: hiding
   * only changes what is rendered from now on.
   */
  private hideCompactorOperation(batchId: string, index: number, op: string | undefined): void {
    try {
      const entryId = compactorOperationEntry(this.db, batchId, index);
      if (!entryId) return;
      if (op === 'close') {
        this.db
          .update(workingStateEntries)
          .set({ closeNote: null })
          .where(and(eq(workingStateEntries.id, entryId), eq(workingStateEntries.status, 'done')))
          .run();
        logger.warn({ batchId, index, entryId }, 'bunny.working_state.late_refusal_note_cleared');
        return;
      }
      const restored = this.transaction((tx) => {
        const hidden = tx
          .update(workingStateEntries)
          .set({ reviewHiddenAtMs: this.nowMs() })
          .where(and(eq(workingStateEntries.id, entryId), visibleWorkingStateEntry))
          .returning({
            status: workingStateEntries.status,
            supersedes: workingStateEntries.supersedes,
          })
          .get();
        if (hidden?.status !== 'active' || !hidden.supersedes) return undefined;
        return tx
          .update(workingStateEntries)
          .set({ status: 'active', handoffAtMs: null })
          .where(
            and(
              eq(workingStateEntries.id, hidden.supersedes),
              eq(workingStateEntries.status, 'superseded'),
              visibleWorkingStateEntry,
            ),
          )
          .returning({ id: workingStateEntries.id })
          .get()?.id;
      });
      logger.warn(
        { batchId, index, entryId, restored: restored ?? null },
        'bunny.working_state.late_refusal_hidden',
      );
    } catch (error) {
      this.options.warn?.(error);
    }
  }

  private timer(ms: number, run: () => void): () => void {
    if (this.options.setTimer) return this.options.setTimer(ms, run);
    const handle = setTimeout(run, ms);
    handle.unref?.();
    return () => clearTimeout(handle);
  }

  private transaction<T>(run: (tx: WorkingStateDb) => T): T {
    return this.db.transaction((tx) => run(tx), { behavior: 'immediate' });
  }

  private row(db: WorkingStateDb, id: string): Row {
    if (typeof id !== 'string' || !id.trim()) invalid('entry id is required');
    // A hidden entry reads as absent: it cannot be shown, confirmed, updated or closed.
    return (
      db
        .select()
        .from(workingStateEntries)
        .where(and(eq(workingStateEntries.id, id), visibleWorkingStateEntry))
        .get() ?? notFound()
    );
  }

  private activeRow(db: WorkingStateDb, id: string): Row {
    const row = this.row(db, id);
    if (toWorkingStateEntry(row, this.nowMs()).status !== 'active') notActive(id);
    return row;
  }

  private insert(
    tx: WorkingStateDb,
    input: {
      kind: WorkingStateKind;
      scope: string;
      text: string;
      replaces: string | null;
      expiresAtMs: number | null;
      supersedes: string | null;
      source: WorkingStateSource | undefined;
      author: WorkingStateAuthor;
      inferred: boolean;
      nowMs: number;
      operationId?: string;
    },
  ): WorkingStateEntry {
    const row = tx
      .insert(workingStateEntries)
      .values({
        id: this.newId(),
        kind: input.kind,
        scope: input.scope,
        text: input.text,
        replaces: input.replaces,
        expiresAtMs: input.expiresAtMs,
        supersedes: input.supersedes,
        status: 'active',
        sourceSessionId: input.source?.sessionId ?? null,
        sourceMessageId: input.source?.messageId ?? null,
        sourceAtMs: input.source?.atMs ?? null,
        author: input.author,
        inferred: input.inferred,
        updatedBy: input.author,
        createdAtMs: input.nowMs,
        updatedAtMs: input.nowMs,
      })
      .returning()
      .get();
    this.event(tx, row.id, {
      action: 'add',
      actor: input.author,
      nowMs: input.nowMs,
      operationId: input.operationId,
    });
    return toWorkingStateEntry(row, input.nowMs);
  }

  private transition(
    tx: WorkingStateDb,
    current: Row,
    patch: Partial<Pick<Row, 'status' | 'closeReason' | 'closeNote' | 'closedAtMs'>>,
    change: LedgerChange,
  ): WorkingStateEntry {
    const row = tx
      .update(workingStateEntries)
      .set({
        ...patch,
        updatedBy: change.actor,
        updatedAtMs: Math.max(change.nowMs, current.updatedAtMs),
      })
      .where(eq(workingStateEntries.id, current.id))
      .returning()
      .get();
    this.event(tx, current.id, change);
    return toWorkingStateEntry(row, change.nowMs);
  }

  private event(tx: WorkingStateDb, entryId: string, change: LedgerChange): void {
    tx.insert(workingStateEvents)
      .values({
        entryId,
        action: change.action,
        actor: change.actor,
        operationId: change.operationId ?? null,
        createdAtMs: change.nowMs,
      })
      .run();
  }

  /** One timer for the nearest future expiry; the sweep re-arms it. */
  private armExpiry(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (this.closed) return;
    const next = this.db
      .select({ at: workingStateEntries.expiresAtMs })
      .from(workingStateEntries)
      .where(
        and(eq(workingStateEntries.status, 'active'), isNotNull(workingStateEntries.expiresAtMs)),
      )
      .orderBy(asc(workingStateEntries.expiresAtMs))
      .limit(1)
      .get()?.at;
    if (next === undefined || next === null) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, next - this.nowMs()));
    this.cancelTimer = this.timer(delay, () => {
      this.cancelTimer = undefined;
      if (this.closed) return;
      try {
        this.sweepExpired();
      } catch (error) {
        this.options.warn?.(error);
      }
    });
  }
}

/** Drops the handoff mark of every hidden entry the new header does not carry. */
function clearWithdrawnHandoffMarks(tx: WorkingStateDb, carried: readonly string[]): void {
  tx.update(workingStateEntries)
    .set({ handoffAtMs: null })
    .where(
      and(
        isNotNull(workingStateEntries.reviewHiddenAtMs),
        isNotNull(workingStateEntries.handoffAtMs),
        carried.length ? not(inArray(workingStateEntries.id, [...carried])) : undefined,
      ),
    )
    .run();
}
