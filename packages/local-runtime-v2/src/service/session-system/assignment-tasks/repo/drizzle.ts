import type { AppDb } from '../../../../infra/db/client.js';
import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { and, asc, eq, gt, inArray, like, isNull, or, sql } from 'drizzle-orm';

import type { BunnyDb, BunnyTx } from '../../../../infra/db/bunny-store.js';
// Short local names for the task graph tables.
import {
  bunnyAssignmentTaskEvents as assignmentTaskEvents,
  bunnyAssignmentTasks as assignmentTasks,
  bunnySpaces,
  bunnySpaceSessions,
} from '../../../../infra/db/schema/bunny-store.js';
import {
  externalDispatches,
  externalHarnessBindings,
  canWait,
  submittedDispatch,
} from '../../../../infra/db/schema/external-harness.js';
import { messageRows } from '../../../../infra/db/schema/messages.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
import { attachmentDisplayName } from '../../../../infra/file/assets-store.js';
import { logger as defaultLogger } from '../../../../infra/logging/logger.js';
import {
  readAssignerBySession,
  readBunnyAssignedSessionIds,
  readDeletedSpaceTaskSessionIds,
} from './assigned-by-bunny.js';
import {
  REVIEW_REDELIVERED,
  REVIEW_RETRIES_SET,
  TASK_DETAILS_SET,
  assignmentTaskId,
  decodeAssignmentTask,
  encodeAssignmentTask,
  sameReviewRetries,
  sameTaskDetails,
  taskDetails,
  type AssignmentTaskRow,
} from './codec.js';
import { isRemoteAssignment } from './contract.js';
import type {
  AssignedSessionTask,
  AssignmentClosure,
  AssignmentFinishReviewInput,
  AssignmentIdentity,
  AssignmentRecordReportInput,
  AssignmentReviewError,
  AssignmentReviewTask,
  AssignmentReviewRetries,
  AssignmentTaskEventAppend,
  AssignmentTaskEventNote,
  AssignmentTaskEventQuery,
  AssignmentTaskEventRecord,
  AssignmentTaskHistoryWrite,
  AssignmentTaskListOptions,
  AssignmentTaskRepository,
  AssignmentTaskRepositoryOptions,
  BunnySessionRequestAttribution,
  RemoteAssignmentStatePatch,
  SessionAssignment,
} from './contract.js';
import {
  closeStats,
  hasAssignmentOrigin,
  taskTokenSnapshot,
  userMessageCount,
  type TaskTokenSnapshot,
} from './drizzle/close-stats.js';
import { chunks } from './drizzle/chunks.js';
import { decodeRows, readFacts, readOne, selectTask } from './drizzle/fact-projection.js';
import { listPredicates } from './drizzle/list-predicates.js';
import { REVIEW_FINISHED, diffTaskEvents, type TaskTransitionKind } from './events.js';
import type { AssignmentTaskIndex } from './ownership.js';
import { SKIP, assignmentTransitions as T, type AssignmentTransition } from './transitions.js';
import type { AssignmentVerdict } from './verdict.js';

/** How often an index the store never gave may be read again. */
const INDEX_RETRY_INTERVAL_MS = 30_000;

type BunnyDbOrTx = BunnyDb | BunnyTx;

/** What a transition records besides the task itself: its event note and, for `openInSpace`, the space link. */
interface TransitionExtra {
  readonly note?: AssignmentTaskEventNote;
  readonly link?: { readonly spaceId: string };
  /** True when the task executes on an SSH host and has no local Session row. */
  readonly remote?: boolean;
  readonly inTransaction?: (tx: BunnyTx) => void;
  readonly prepareRemoteDispatchInTx?: (tx: BunnyTx) => string;
}

export function createAssignmentTaskRepository(
  options: AssignmentTaskRepositoryOptions,
): AssignmentTaskRepository & AssignmentTaskIndex {
  return new DrizzleAssignmentTaskRepository(options);
}

class DrizzleAssignmentTaskRepository implements AssignmentTaskRepository, AssignmentTaskIndex {
  private readonly nowMs: () => number;
  private readonly logger: NonNullable<AssignmentTaskRepositoryOptions['logger']>;
  /** Assigner Agent by task Session; every write below keeps it (see {@link AssignmentTaskIndex}). */
  private assigners = new Map<string, string>();
  /** Whether the index has been read from the store at least once. */
  private loaded = false;
  /** When the store was last read for the index. */
  private loadAttemptAtMs = 0;

  constructor(private readonly options: AssignmentTaskRepositoryOptions) {
    this.nowMs = options.nowMs ?? Date.now;
    this.logger = options.logger ?? defaultLogger;
    this.reloadAssigners();
  }

  assignerOf(sessionId: string): string | undefined {
    return this.assigners.get(sessionId);
  }

  storedAssignerOf(sessionId: string): string | undefined {
    const known = this.assigners.get(sessionId);
    if (known !== undefined || this.storeEmpty()) return known;
    try {
      const stored = readAssignerBySession(this.options.db, [sessionId]).get(sessionId);
      if (stored !== undefined) this.assigners.set(sessionId, stored);
      return stored;
    } catch (error) {
      this.logger.warn(
        { sessionId, error: error instanceof Error ? error.message : String(error) },
        'Assignment task could not be read from the store; the Session reads as having no task',
      );
      return undefined;
    }
  }

  /**
   * A read that fails keeps the index it had: after a failed reload the
   * Sessions known to have a task keep it. Only a store never read leaves the
   * index empty, and every Session then reads as having no task.
   */
  reloadAssigners(): void {
    this.loadAttemptAtMs = this.nowMs();
    if (this.storeEmpty()) {
      this.assigners = new Map();
      this.loaded = true;
      return;
    }
    try {
      this.assigners = new Map(readAssignerBySession(this.options.db));
      this.loaded = true;
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        this.loaded
          ? 'Assignment task index could not be reloaded; the last loaded index is kept'
          : 'Assignment task index could not be loaded; Sessions read as having no task',
      );
    }
  }

  available(): boolean {
    return this.loaded;
  }

  retryLoad(): boolean {
    if (!this.loaded && this.nowMs() - this.loadAttemptAtMs >= INDEX_RETRY_INTERVAL_MS)
      this.reloadAssigners();
    return this.loaded;
  }

  hasAssignmentMessage(sessionId: string): boolean {
    return this.options.sessions
      .select({ context: messageRows.sourceContextJson })
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          eq(messageRows.role, 'user'),
          like(messageRows.sourceContextJson, '%"assignment"%'),
        ),
      )
      .all()
      .some(({ context }) => hasAssignmentOrigin(context));
  }

  async get(sessionId: string): Promise<SessionAssignment | undefined> {
    if (this.storeEmpty()) return undefined;
    const assignment = readOne(this.options.db, sessionId);
    if (!assignment?.external) return assignment;
    return withExternalState(this.options.sessions, [{ sessionId, assignment }])[0]?.assignment;
  }

  resolveBunnySessionAttribution(sessionId: string): BunnySessionRequestAttribution {
    const trimmed = sessionId.trim();
    if (!trimmed) return {};
    const visited = new Set<string>();
    let current: string | undefined = trimmed;
    const canReadTasks = !this.storeEmpty();
    while (current && !visited.has(current) && visited.size < 32) {
      visited.add(current);
      const step = this.inspectAttributionStep(current, canReadTasks);
      if (step.attribution) return step.attribution;
      current = step.nextSessionId;
    }
    return {};
  }

  private inspectAttributionStep(
    sessionId: string,
    canReadTasks: boolean,
  ): { attribution?: BunnySessionRequestAttribution; nextSessionId?: string } {
    const assigned = canReadTasks ? this.readAssignedBunnyTask(sessionId) : undefined;
    if (assigned) return { attribution: assigned };
    const session = this.readSessionLineage(sessionId);
    if (!session) return {};
    if (session.agentName === BUNNY_AGENT_NAME && session.sessionType === 'root') {
      return { attribution: { bunnyMainSessionId: session.sessionId } };
    }
    return { nextSessionId: session.parentSessionId ?? undefined };
  }

  private readAssignedBunnyTask(taskSessionId: string): BunnySessionRequestAttribution | undefined {
    try {
      const row = this.options.db
        .select({
          assignerAgentName: assignmentTasks.assignerAgentName,
          assignerSessionId: assignmentTasks.assignerSessionId,
        })
        .from(assignmentTasks)
        .where(eq(assignmentTasks.sessionId, taskSessionId))
        .get();
      if (row?.assignerAgentName !== BUNNY_AGENT_NAME) return undefined;
      const original = row.assignerSessionId.trim();
      const owner = original ? this.readSessionLineage(original) : undefined;
      // New chat archives the Bunny root, not its unfinished assignment sessions.
      const bunnyMainSessionId =
        original && !owner?.archived ? original : (this.readActiveBunnyRootId() ?? original);
      return {
        taskSessionId,
        ...(bunnyMainSessionId ? { bunnyMainSessionId } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private readSessionLineage(sessionId: string) {
    try {
      return this.options.sessions
        .select({
          sessionId: sessions.sessionId,
          parentSessionId: sessions.parentSessionId,
          archived: sessions.archived,
          agentName: sessions.agentName,
          sessionType: sessions.sessionType,
        })
        .from(sessions)
        .where(eq(sessions.sessionId, sessionId))
        .get();
    } catch {
      return undefined;
    }
  }

  private readActiveBunnyRootId(): string | undefined {
    try {
      return this.options.sessions
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(
          and(
            eq(sessions.agentName, BUNNY_AGENT_NAME),
            eq(sessions.sessionType, 'root'),
            eq(sessions.archived, 0),
          ),
        )
        .get()?.sessionId;
    } catch {
      return undefined;
    }
  }

  async getMany(sessionIds: readonly string[]): Promise<ReadonlyMap<string, SessionAssignment>> {
    if (this.storeEmpty()) return new Map();
    const rows: AssignmentTaskRow[] = chunks([...new Set(sessionIds)]).flatMap((chunk) =>
      this.options.db
        .select()
        .from(assignmentTasks)
        .where(inArray(assignmentTasks.sessionId, chunk))
        .all(),
    );
    return new Map(
      withExternalState(this.options.sessions, decodeRows(this.options.db, rows)).map((task) => [
        task.sessionId,
        task.assignment,
      ]),
    );
  }

  /**
   * Tasks joined with their Sessions in application code: the tasks come from
   * the Bunny store, then their Sessions from the shared database. A task whose
   * Session is gone (or not a v3 Session) is dropped here.
   */
  async list(options: AssignmentTaskListOptions = {}): Promise<AssignedSessionTask[]> {
    if (this.storeEmpty()) return [];
    const deletedSessions =
      options.includeDeletedSpaces === true
        ? undefined
        : readDeletedSpaceTaskSessionIds(this.options.db);
    const rows = this.options.db
      .select()
      .from(assignmentTasks)
      .where(and(...listPredicates(options)))
      .all()
      .filter((row) => !deletedSessions?.has(row.sessionId));
    const order = this.sessionOrder(
      rows.map((row) => row.sessionId),
      options.archived,
    );
    const kept = rows
      .filter((row) => {
        if (isRemoteAssignment(row)) {
          return matchesRemoteArchivedFilter(row.executorViewJson, options.archived);
        }
        return order.has(row.sessionId);
      })
      // The order Session listing uses, so recovery and report batches keep their sequence.
      .sort((a, b) => {
        const orderA = order.get(a.sessionId);
        const orderB = order.get(b.sessionId);
        if (orderA && orderB) return compareSessions(orderA, orderB);
        return b.updatedAtMs - a.updatedAtMs;
      });
    return withExternalState(this.options.sessions, decodeRows(this.options.db, kept));
  }

  externalBindings(ids: readonly string[]) {
    const b = externalHarnessBindings;
    const bindings = chunks([...ids]).flatMap((batch) =>
      this.options.sessions
        .select({ sessionId: b.sessionId, pluginId: b.pluginId, label: b.label })
        .from(b)
        .where(inArray(b.sessionId, batch))
        .all(),
    );
    const state = externalState(
      this.options.sessions,
      bindings.map((row) => row.sessionId),
    );
    return new Map(
      bindings.map(({ sessionId, pluginId, label }) => [
        sessionId,
        { pluginId, label: label ?? pluginId, ...state.get(sessionId) },
      ]),
    );
  }

  async open(
    sessionId: string,
    assignment: SessionAssignment,
    note?: AssignmentTaskEventNote,
  ): Promise<SessionAssignment> {
    const opened = this.transition(sessionId, 'open', T.open(sessionId, assignment), {
      note,
      remote: isRemoteAssignment(assignment),
    });
    if (!opened) throw new Error(`Assignment target was deleted: ${sessionId}`);
    return opened;
  }

  async openInSpace(
    sessionId: string,
    assignment: SessionAssignment,
    spaceId: string,
    note?: Parameters<AssignmentTaskRepository['openInSpace']>[3],
  ): Promise<SessionAssignment> {
    const { inTransaction, prepareRemoteDispatchInTx, ...eventNote } = note ?? {};
    const opened = this.transition(sessionId, 'open', T.open(sessionId, assignment), {
      ...(note ? { note: eventNote } : {}),
      link: { spaceId },
      remote: isRemoteAssignment(assignment),
      ...(inTransaction ? { inTransaction } : {}),
      ...(prepareRemoteDispatchInTx ? { prepareRemoteDispatchInTx } : {}),
    });
    if (!opened) throw new Error(`Assignment target was deleted: ${sessionId}`);
    return opened;
  }

  async reassign(
    sessionId: string,
    assignment: SessionAssignment,
    note?: AssignmentTaskEventNote,
  ): Promise<SessionAssignment | undefined> {
    return this.transition(sessionId, 'reassign', T.reassign(assignment), { note });
  }

  async restore(
    sessionId: string,
    applied: AssignmentIdentity,
    previous: SessionAssignment | undefined,
  ): Promise<boolean> {
    return this.applied(sessionId, 'restore', T.restore(applied, previous));
  }

  async close(
    sessionId: string,
    completion: AssignmentClosure,
  ): Promise<SessionAssignment | undefined> {
    return this.transition(sessionId, 'close', T.close(completion));
  }

  async updateRemoteState(
    sessionId: string,
    patch: RemoteAssignmentStatePatch,
  ): Promise<SessionAssignment | undefined> {
    if (this.storeEmpty()) return undefined;
    const row = selectTask(this.options.db, sessionId);
    if (!row) return undefined;
    const now = this.nowMs();
    const nextUpdated = Math.max(row.updatedAtMs, now);
    this.options.db
      .update(assignmentTasks)
      .set({
        ...(patch.executorId !== undefined ? { executorId: patch.executorId } : {}),
        ...(patch.dispatchState !== undefined ? { dispatchState: patch.dispatchState } : {}),
        ...(patch.executorViewJson !== undefined
          ? { executorViewJson: patch.executorViewJson }
          : {}),
        ...(patch.pendingRemoteDispatchJson !== undefined
          ? { pendingRemoteDispatchJson: patch.pendingRemoteDispatchJson }
          : {}),
        revision: row.revision + 1,
        updatedAtMs: nextUpdated,
      })
      .where(eq(assignmentTasks.sessionId, sessionId))
      .run();
    return readOne(this.options.db, sessionId);
  }

  async reopen(sessionId: string, startedAt: number, turnId?: string): Promise<boolean> {
    return this.applied(sessionId, 'reopen', T.reopen(startedAt, turnId), turnId ? { turnId } : {});
  }

  async clearPendingStart(
    sessionId: string,
    note?: AssignmentTaskEventNote,
  ): Promise<SessionAssignment | undefined> {
    return this.transition(sessionId, 'clearPendingStart', T.clearPendingStart(), { note });
  }

  async recordRestartRetry(
    sessionId: string,
    expected: AssignmentIdentity,
    input: {
      readonly restartRetries: NonNullable<SessionAssignment['restartRetries']>;
      readonly pendingStart?: SessionAssignment['pendingStart'];
    },
  ): Promise<boolean> {
    return (
      this.transition(sessionId, 'recordRestartRetry', T.recordRestartRetry(expected, input)) !==
      undefined
    );
  }

  async recordReport(
    sessionId: string,
    expected: AssignmentIdentity,
    input: AssignmentRecordReportInput,
  ): Promise<boolean> {
    const { round, ...report } = input;
    return this.applied(
      sessionId,
      'recordReport',
      T.recordReport(expected, report),
      round ? { round } : {},
    );
  }

  async resumeReview(sessionId: string, turnId: string): Promise<boolean> {
    return this.applied(sessionId, 'resumeReview', T.resumeReview(turnId));
  }

  async startVerdictReview(sessionId: string, reviewTask: AssignmentReviewTask): Promise<boolean> {
    return this.applied(sessionId, 'startVerdictReview', T.startVerdictReview(reviewTask));
  }

  async recordVerdict(sessionId: string, verdict: AssignmentVerdict): Promise<boolean> {
    return this.applied(sessionId, 'recordVerdict', T.recordVerdict(verdict));
  }

  async claimVerdict(
    sessionId: string,
    claim: { readonly by: string; readonly at: number },
  ): Promise<boolean> {
    return this.applied(sessionId, 'claimVerdict', T.claimVerdict(claim));
  }

  async abandonVerdictReview(sessionId: string, input: AssignmentReviewError): Promise<boolean> {
    return this.applied(sessionId, 'abandonVerdictReview', T.abandonVerdictReview(input));
  }

  async finishReview(
    sessionId: string,
    input: AssignmentFinishReviewInput,
  ): Promise<SessionAssignment | undefined> {
    const { result, ...review } = input;
    return this.transition(sessionId, 'finishReview', T.finishReview(review), {
      note: result ? { reviewResult: result } : {},
    });
  }

  async appendEvent(sessionId: string, event: AssignmentTaskEventAppend): Promise<boolean> {
    const row = selectTask(this.options.db, sessionId);
    if (!row) return false;
    const append = (db: BunnyDbOrTx) => {
      const createdAtMs = this.nowMs();
      const inserted = db
        .insert(assignmentTaskEvents)
        .values({
          taskId: row.taskId,
          type: event.type,
          payload: event.payload,
          dedupeKey: event.dedupeKey,
          createdAtMs,
        })
        .onConflictDoNothing()
        .returning({ seq: assignmentTaskEvents.seq })
        .get();
      if (!inserted) return false;
      const { taskId, sessionId: task, assignerSessionId, assignerAgentName } = row;
      return [
        {
          seq: inserted.seq,
          taskId,
          sessionId: task,
          assignerSessionId,
          assignerAgentName,
          type: event.type,
          payload: event.payload,
          createdAtMs,
        },
      ];
    };
    if (!this.options.historyWritten) return append(this.options.db) !== false;
    return this.options.db.transaction(
      (tx) => {
        const written = append(tx);
        if (written) this.historyWritten(tx, written);
        return written !== false;
      },
      { behavior: 'immediate' },
    );
  }

  /** The history observer, inside the writing transaction; it never fails the write. */
  private historyWritten(tx: BunnyTx, events: readonly AssignmentTaskHistoryWrite[]): void {
    if (!events.length || !this.options.historyWritten) return;
    try {
      this.options.historyWritten(tx, events);
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Assignment task history observer failed; the transition is kept',
      );
    }
  }

  async listEvents(query: AssignmentTaskEventQuery): Promise<AssignmentTaskEventRecord[]> {
    if (this.storeEmpty()) return [];
    const rows = this.options.db
      .select({
        seq: assignmentTaskEvents.seq,
        sessionId: assignmentTasks.sessionId,
        type: assignmentTaskEvents.type,
        payload: assignmentTaskEvents.payload,
        createdAtMs: assignmentTaskEvents.createdAtMs,
      })
      .from(assignmentTaskEvents)
      .innerJoin(assignmentTasks, eq(assignmentTasks.taskId, assignmentTaskEvents.taskId))
      .where(
        and(
          query.sessionId === undefined
            ? undefined
            : eq(assignmentTasks.sessionId, query.sessionId),
          query.types ? inArray(assignmentTaskEvents.type, [...query.types]) : undefined,
          query.afterSeq === undefined ? undefined : gt(assignmentTaskEvents.seq, query.afterSeq),
        ),
      )
      .orderBy(asc(assignmentTaskEvents.seq));
    return query.limit === undefined ? rows.all() : rows.limit(query.limit).all();
  }

  /**
   * @see AssignmentTaskRepository.reviewedTaskIds
   *
   * The review Turn is matched and the Sessions de-duplicated in SQL, against the partial
   * expression index `idx_assignment_task_events_review_turn`. Only the ids come back: no
   * payload is decoded and no row of another Turn is materialised.
   */
  async reviewedTaskIds(reviewTurnId: string): Promise<readonly string[]> {
    if (this.storeEmpty()) return [];
    return this.options.db
      .select({ sessionId: assignmentTasks.sessionId })
      .from(assignmentTaskEvents)
      .innerJoin(assignmentTasks, eq(assignmentTaskEvents.taskId, assignmentTasks.taskId))
      .where(
        and(
          eq(assignmentTaskEvents.type, REVIEW_FINISHED),
          sql`json_extract(${assignmentTaskEvents.payload}, '$.reviewTurnId') = ${reviewTurnId}`,
        ),
      )
      .groupBy(assignmentTasks.sessionId)
      .all()
      .map((row) => row.sessionId);
  }

  bunnyCreatedSessionIds(): string[] {
    if (this.storeEmpty()) return [];
    // A follow-up rewrites the assignment's via to 'send'. Its opening event retains the creator;
    // joining solely on `e.seq = (SELECT MIN(e2.seq) ...)` forces SQLite to scan the compact tasks
    // table, resolve the first event seq from covering index `idx_assignment_task_events_task`,
    // and fetch that single row by INTEGER PRIMARY KEY instead of full-scanning the event log.
    return this.options.db
      .select({ id: assignmentTasks.sessionId })
      .from(assignmentTasks)
      .innerJoin(
        assignmentTaskEvents,
        eq(
          assignmentTaskEvents.seq,
          sql`(SELECT MIN(e2.seq) FROM ${assignmentTaskEvents} AS e2 WHERE e2.task_id = ${assignmentTasks.taskId})`,
        ),
      )
      .where(
        and(
          eq(assignmentTaskEvents.type, 'task.opened'),
          sql`json_extract(${assignmentTaskEvents.payload}, '$.via') = 'create'`,
          sql`json_extract(${assignmentTaskEvents.payload}, '$.assigner') = ${BUNNY_AGENT_NAME}`,
        ),
      )
      .all()
      .map((row) => row.id);
  }

  async bunnyAssignedSessionIds(): Promise<string[]> {
    if (this.storeEmpty()) return [];
    return readBunnyAssignedSessionIds(this.options.db);
  }

  async assignerBySession(sessionIds?: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (this.storeEmpty()) return new Map();
    return readAssignerBySession(this.options.db, sessionIds);
  }

  async deleteForSession(sessionId: string): Promise<number> {
    if (this.storeEmpty()) return 0;
    const deleted = this.options.db
      .delete(assignmentTasks)
      .where(eq(assignmentTasks.sessionId, sessionId))
      .run().changes;
    this.assigners.delete(sessionId);
    return deleted;
  }

  async listSessionIds(): Promise<string[]> {
    if (this.storeEmpty()) return [];
    return this.options.db
      .select({ sessionId: assignmentTasks.sessionId })
      .from(assignmentTasks)
      .where(eq(assignmentTasks.executorRuntimeId, 'local'))
      .all()
      .map((row) => row.sessionId);
  }

  async deleteForSessions(sessionIds: readonly string[]): Promise<number> {
    if (this.storeEmpty()) return 0;
    let deleted = 0;
    for (const chunk of chunks([...new Set(sessionIds)])) {
      deleted += this.options.db
        .delete(assignmentTasks)
        .where(inArray(assignmentTasks.sessionId, chunk))
        .run().changes;
      for (const sessionId of chunk) this.assigners.delete(sessionId);
    }
    return deleted;
  }

  /** The store holds nothing yet, so it has no task row to read or delete. */
  private storeEmpty(): boolean {
    return this.options.storeHasData?.() === false;
  }

  /** Whether the transition ran (it may have removed the task). */
  private applied(
    sessionId: string,
    kind: TaskTransitionKind,
    apply: AssignmentTransition,
    note?: AssignmentTaskEventNote,
  ): boolean {
    return this.run(sessionId, kind, apply, { note }).ran;
  }

  /**
   * Runs one named transition. Returns the new projection, or undefined when
   * the Session is gone, the task was removed, or the transition skipped.
   */
  private transition(
    sessionId: string,
    kind: TaskTransitionKind,
    apply: AssignmentTransition,
    extra?: TransitionExtra,
  ): SessionAssignment | undefined {
    return this.run(sessionId, kind, apply, extra).next;
  }

  /**
   * The three steps of a transition. Neither database's transaction is opened
   * inside the other's: ① the Session must exist in the shared database; ② the
   * task (and, for `openInSpace`, its space link) is written in one immediate
   * Bunny store transaction; ③ the Session's `updatedAtMs` is refreshed. When
   * ③ finds no Session it was deleted after ①, so the task just written is
   * removed again. A failing ③ only warns: the task is the fact this call
   * records, and `updatedAtMs` only orders listings.
   */
  private run(
    sessionId: string,
    kind: TaskTransitionKind,
    apply: AssignmentTransition,
    { note = {}, link, remote, inTransaction, prepareRemoteDispatchInTx }: TransitionExtra = {},
  ): { ran: boolean; next: SessionAssignment | undefined } {
    const skipped = { ran: false, next: undefined };
    const existingRemote = isRemoteTransitionTarget(this.options, sessionId, remote);
    if (!existingRemote && !this.sessionExists(sessionId)) return skipped;
    const nowMs = this.nowMs();
    const written = this.options.db.transaction(
      (tx) => {
        const row = selectTask(tx, sessionId);
        const current = row ? decodeAssignmentTask(row, readFacts(tx, row.taskId)) : undefined;
        let next = apply(current);
        if (next === SKIP) return undefined;
        if (next) {
          next = captureRemoteCompletion(current, next);
          if (prepareRemoteDispatchInTx) {
            next = { ...next, pendingRemoteDispatchJson: prepareRemoteDispatchInTx(tx) };
          }
          const history = writeTask(tx, {
            sessionId,
            row,
            current,
            next,
            nowMs,
            kind,
            note,
            userMessages: (openedAtMs) =>
              userMessageCount(this.options.sessions, { sessionId, openedAtMs }),
            tokens: (openedAtMs, afterCursor) =>
              taskTokenSnapshot(this.options.sessions, {
                sessionId,
                openedAtMs,
                ...(afterCursor === undefined ? {} : { afterCursor }),
              }),
          });
          if (link) {
            linkSpace(tx, {
              sessionId,
              spaceId: link.spaceId,
              nowMs,
              isSpaceAcceptingTasks: this.options.isSpaceAcceptingTasks,
            });
          }
          inTransaction?.(tx);
          this.historyWritten(tx, history);
        } else if (row)
          tx.delete(assignmentTasks).where(eq(assignmentTasks.taskId, row.taskId)).run();
        else return undefined;
        return { next };
      },
      { behavior: 'immediate' },
    );
    if (!written) return skipped;
    if (written.next) this.assigners.set(sessionId, written.next.assignerAgentName);
    else this.assigners.delete(sessionId);
    const nextIsRemote = existingRemote || isRemoteAssignment(written.next);
    if (!nextIsRemote && this.touchSession(sessionId, nowMs) === 0) {
      if (written.next) this.compensate(sessionId, link !== undefined);
      return skipped;
    }
    return { ran: true, next: written.next };
  }

  private sessionExists(sessionId: string): boolean {
    return Boolean(
      this.options.sessions
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(and(eq(sessions.sessionId, sessionId), eq(sessions.columnarVersion, 3)))
        .get(),
    );
  }

  /** Rows refreshed; undefined when the refresh failed and the result is unknown. */
  private touchSession(sessionId: string, nowMs: number): number | undefined {
    try {
      return this.options.sessions
        .update(sessions)
        .set({ updatedAtMs: nowMs })
        .where(and(eq(sessions.sessionId, sessionId), eq(sessions.columnarVersion, 3)))
        .run().changes;
    } catch (error) {
      this.logger.warn(
        { sessionId, error: error instanceof Error ? error.message : String(error) },
        'Assignment task written but the Session updatedAtMs refresh failed',
      );
      return undefined;
    }
  }

  /** The Session was deleted mid-transition: drop the orphan task (idempotent). */
  private compensate(sessionId: string, linked: boolean): void {
    this.options.db.transaction(
      (tx) => {
        tx.delete(assignmentTasks).where(eq(assignmentTasks.sessionId, sessionId)).run();
        if (linked)
          tx.delete(bunnySpaceSessions).where(eq(bunnySpaceSessions.sessionId, sessionId)).run();
      },
      { behavior: 'immediate' },
    );
    this.assigners.delete(sessionId);
  }

  /** Shared-database order facts of the Sessions that still exist, by id. */
  private sessionOrder(
    sessionIds: readonly string[],
    archived: boolean | undefined,
  ): Map<string, SessionOrder> {
    const order = new Map<string, SessionOrder>();
    for (const chunk of chunks([...new Set(sessionIds)]))
      for (const row of this.options.sessions
        .select({
          sessionId: sessions.sessionId,
          updatedAtMs: sessions.updatedAtMs,
          createdAtMs: sessions.createdAtMs,
        })
        .from(sessions)
        .where(
          and(
            inArray(sessions.sessionId, chunk),
            eq(sessions.columnarVersion, 3),
            archived === undefined ? undefined : eq(sessions.archived, archived ? 1 : 0),
          ),
        )
        .all())
        order.set(row.sessionId, row);
    return order;
  }
}

// 在结案事务中取当时的轮次，避免派单端重启或后续轮询覆盖比较基准。
function captureRemoteCompletion(
  current: SessionAssignment | undefined,
  next: SessionAssignment,
): SessionAssignment {
  const completion = next.completion;
  if (!isRemoteAssignment(next) || completion?.state !== 'completed' || current?.completion)
    return next;
  const executorTurn = current?.executorViewJson
    ? readExecutorBoundary(current.executorViewJson)
    : undefined;
  // The process may exit after this transaction but before notifying the executor.
  return {
    ...next,
    ...(next.dispatchState === 'dispatched' || next.dispatchState === 'dispatching'
      ? { dispatchState: 'close_pending' as const }
      : {}),
    completion: executorTurn ? { ...completion, executorTurn } : completion,
  };
}

function readExecutorBoundary(json: string) {
  try {
    const view = JSON.parse(json) as {
      turnEndedAt?: number;
      turnStartedAt?: number;
      turnAcceptedAtFloor?: number;
      activeTurnId?: string;
      lastCompletedTurn?: { turnId: string };
    };
    const at = view.turnEndedAt ?? view.turnAcceptedAtFloor ?? view.turnStartedAt;
    if (!at || at < 0 || !Number.isSafeInteger(at)) return undefined;
    const id = view.lastCompletedTurn?.turnId ?? view.activeTurnId;
    return { at, ...(typeof id === 'string' && id ? { id } : {}) };
  } catch {
    return undefined;
  }
}

interface SessionOrder {
  readonly sessionId: string;
  readonly updatedAtMs: number;
  readonly createdAtMs: number | null;
}

/** `updated_at_ms DESC, created_at_ms DESC, session_id ASC`, with SQLite's NULL-last DESC. */
function matchesRemoteArchivedFilter(
  executorViewJson: string | null,
  archivedFilter: boolean | undefined,
): boolean {
  if (archivedFilter === undefined) return true;
  let archived = false;
  if (executorViewJson) {
    try {
      const parsed = JSON.parse(executorViewJson) as { archived?: unknown };
      if (parsed.archived === true) archived = true;
    } catch {
      // Unparseable view snapshot keeps non-archived default.
    }
  }
  return archived === archivedFilter;
}

function compareSessions(a: SessionOrder, b: SessionOrder): number {
  return (
    b.updatedAtMs - a.updatedAtMs ||
    (b.createdAtMs ?? -Infinity) - (a.createdAtMs ?? -Infinity) ||
    compareIds(a.sessionId, b.sessionId)
  );
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** 批量读取主库最新请求，仅有外部任务时查。历史名称留在 Bunny 库。 */
function withExternalState(db: AppDb, tasks: AssignedSessionTask[]): AssignedSessionTask[] {
  const ids = tasks.filter((t) => t.assignment.external).map((t) => t.sessionId);
  if (!ids.length) return tasks;
  const state = externalState(db, ids);
  return tasks.map((task) => {
    const { assignment } = task;
    const value = state.get(task.sessionId);
    if (!assignment.external || !value) return task;
    return {
      ...task,
      assignment: { ...assignment, external: { ...assignment.external, ...value } },
    };
  });
}

function externalState(db: AppDb, ids: string[]) {
  const state = new Map<
    string,
    { phase: string; attachmentNames: string[]; canWait: boolean; perRequest: boolean }
  >();
  const d = externalDispatches;
  for (const chunk of chunks(ids)) {
    const latest = db
      .select({
        sessionId: d.sessionId,
        phase: d.phase,
        turnId: d.turnId,
        attachments: d.attachments,
        capabilities: externalHarnessBindings.capabilities,
        rank: sql<number>`row_number() over (partition by ${d.sessionId} order by ${d.updatedAtMs} desc, ${d}.rowid desc)`.as(
          'rank',
        ),
      })
      .from(d)
      .innerJoin(externalHarnessBindings, eq(d.sessionId, externalHarnessBindings.sessionId))
      // 按次确认目标的任务，发送前取消后仍能继续等上一次的结果。
      .where(
        and(
          inArray(d.sessionId, chunk),
          or(
            isNull(externalHarnessBindings.targetRef),
            submittedDispatch(),
            eq(d.phase, 'pre_submit'),
          ),
        ),
      )
      .as('dispatches');
    const rows = db
      .select({
        sessionId: latest.sessionId,
        phase: latest.phase,
        turnId: latest.turnId,
        attachments: latest.attachments,
        capabilities: latest.capabilities,
      })
      .from(latest)
      .where(eq(latest.rank, 1))
      .all();
    for (const { sessionId, phase, turnId, attachments, capabilities } of rows) {
      // 发送前就已拒绝的附件不能出现在外发清单里。派发记录仍保留原始请求。
      const refused = phase === 'failed' && !turnId;
      state.set(sessionId, {
        phase,
        canWait: canWait({ capabilities }, { phase, turnId }),
        perRequest: capabilities.includes('per_request'),
        attachmentNames: refused ? [] : attachments.map(attachmentDisplayName),
      });
    }
  }
  return state;
}

function linkSpace(
  tx: BunnyTx,
  input: {
    readonly sessionId: string;
    readonly spaceId: string;
    readonly nowMs: number;
    readonly isSpaceAcceptingTasks?: (spaceId: string) => boolean;
  },
): void {
  const { sessionId, spaceId, nowMs, isSpaceAcceptingTasks } = input;
  const spaceRow = tx
    .select({ id: bunnySpaces.id, deletedAtMs: bunnySpaces.deletedAtMs })
    .from(bunnySpaces)
    .where(eq(bunnySpaces.id, spaceId))
    .get();
  if (
    (spaceRow && spaceRow.deletedAtMs !== null) ||
    (spaceRow && isSpaceAcceptingTasks && !isSpaceAcceptingTasks(spaceId))
  ) {
    throw Object.assign(new Error(`Space not found: ${spaceId}`), {
      code: 'ASSIGNMENT_INVALID_SPACE',
    });
  }
  tx.insert(bunnySpaceSessions)
    .values({ sessionId, spaceId, createdAtMs: nowMs })
    .onConflictDoUpdate({ target: bunnySpaceSessions.sessionId, set: { spaceId } })
    .run();
}

interface TaskWrite {
  readonly sessionId: string;
  /** The stored row before this transition, if any. */
  readonly row: AssignmentTaskRow | undefined;
  readonly current: SessionAssignment | undefined;
  readonly next: SessionAssignment;
  readonly nowMs: number;
  readonly kind: TaskTransitionKind;
  readonly note: AssignmentTaskEventNote;
  /**
   * Counts the person's messages since `openedAtMs`. Messages live in the shared
   * database, so this is one read-only query there, made only when the task closes;
   * it opens no shared-database transaction inside the Bunny store's.
   */
  readonly userMessages: (openedAtMs: number) => number;
  /** The task session's four-category token snapshot and post-cursor delta from the shared database. */
  readonly tokens: (openedAtMs: number, afterCursor?: number) => TaskTokenSnapshot;
}

/** Writes the task row and its history; returns the history events it wrote. */
function writeTask(db: BunnyDbOrTx, write: TaskWrite): AssignmentTaskHistoryWrite[] {
  const { sessionId, row, current, next, nowMs } = write;
  const columns = encodeAssignmentTask(next);
  const taskId = row?.taskId ?? assignmentTaskId(sessionId);
  if (row)
    db.update(assignmentTasks)
      .set({
        ...columns,
        revision: row.revision + 1,
        updatedAtMs: Math.max(nowMs, row.createdAtMs),
      })
      .where(eq(assignmentTasks.taskId, taskId))
      .run();
  else
    db.insert(assignmentTasks)
      .values({
        ...columns,
        taskId,
        sessionId,
        revision: 0,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      })
      .run();
  const written: AssignmentTaskHistoryWrite[] = [];
  const insert = (event: { readonly type: string; readonly payload: Record<string, unknown> }) => {
    const { seq } = db
      .insert(assignmentTaskEvents)
      .values({ taskId, createdAtMs: nowMs, ...event })
      .returning({ seq: assignmentTaskEvents.seq })
      .get();
    written.push({
      seq,
      taskId,
      sessionId,
      type: event.type,
      payload: event.payload,
      createdAtMs: nowMs,
      assignerSessionId: next.assignerSessionId,
      assignerAgentName: next.assignerAgentName,
    });
  };
  if (!sameReviewRetries(current?.reviewRetries, next.reviewRetries))
    insert(retryEvent(next.reviewRetries));
  const details = taskDetails(next);
  if (!sameTaskDetails(taskDetails(current), details))
    insert({ type: TASK_DETAILS_SET, payload: { details } });
  const events = diffTaskEvents({
    kind: write.kind,
    current,
    next,
    note: write.note,
    nowMs,
    closeStats: () => {
      const openedAtMs = row?.createdAtMs ?? nowMs;
      return closeStats(db, {
        taskId,
        openedAtMs,
        ...(isRemoteAssignment(next)
          ? {}
          : {
              readLocal: (afterCursor) => ({
                userMessages: write.userMessages(openedAtMs),
                tokens: write.tokens(openedAtMs, afterCursor),
              }),
            }),
      });
    },
  });
  for (const event of events) insert(event);
  return written;
}

function retryEvent(retries: AssignmentReviewRetries | undefined): {
  type: string;
  payload: Record<string, unknown>;
} {
  return retries
    ? {
        type: REVIEW_REDELIVERED,
        payload: { reportKey: retries.reportKey, attempt: retries.count },
      }
    : { type: REVIEW_RETRIES_SET, payload: { reviewRetries: null } };
}

export function remapTaskCompletionPathsInTx(
  tx: BunnyTx,
  sessionId: string,
  remap: (value: string) => string,
  nowMs: number,
): void {
  const row = selectTask(tx, sessionId);
  if (!row || row.completionState === null || isRemoteAssignment(row)) return;
  const details = readFacts(tx, row.taskId).details;
  if (!details) return;
  const next = { ...details };
  let changed = false;
  for (const key of [
    'completionArtifacts',
    'completionDeliverables',
    'completionEvidence',
  ] as const) {
    const paths = details[key];
    if (!paths) continue;
    const mapped = paths.map(remap);
    next[key] = mapped;
    changed ||= mapped.some((value, index) => value !== paths[index]);
  }
  if (!changed) return;
  tx.update(assignmentTasks)
    .set({ revision: row.revision + 1, updatedAtMs: Math.max(nowMs, row.createdAtMs) })
    .where(eq(assignmentTasks.taskId, row.taskId))
    .run();
  tx.insert(assignmentTaskEvents)
    .values({
      taskId: row.taskId,
      type: TASK_DETAILS_SET,
      payload: { details: next },
      createdAtMs: nowMs,
    })
    .run();
}

function isRemoteTransitionTarget(
  options: AssignmentTaskRepositoryOptions,
  sessionId: string,
  explicit?: boolean,
): boolean {
  if (explicit === true) return true;
  return (
    options.storeHasData?.() !== false && isRemoteAssignment(selectTask(options.db, sessionId))
  );
}
