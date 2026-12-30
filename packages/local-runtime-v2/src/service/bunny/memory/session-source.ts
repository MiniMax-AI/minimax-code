import { and, asc, desc, eq, gt, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { AppDb } from '../../../infra/db/client.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import { messageRows } from '../../../infra/db/schema/messages.js';
import {
  readBunnyInitializedAt,
  readBunnyStoreCreatedAt,
  type BunnyDb,
} from '../../../infra/db/bunny-store.js';
import { bunnyMemoryCursors } from '../../../infra/db/schema/bunny-store.js';
import { BUNNY_AGENT_NAME } from '../contracts.js';
import {
  assignedByBunnyCondition,
  readAssignerBySession,
  readBunnyAssignedSessionIds,
  readDeletedSpaceTaskSessionIds,
} from '../../session-system/index.js';
import { redactMemorySecrets } from '../../memory-system/secret-redactor.js';
import { conversationToolEvent } from '../../coordinator-text/index.js';
import type { CaptureBatch, MemoryMessage } from './contracts.js';
import { sourcesIn } from './format.js';

type SessionRow = typeof sessions.$inferSelect;
type MessageRow = typeof messageRows.$inferSelect;
/** A Session row with the assigner of its task-graph entry, when it has one. */
interface SourceRow {
  readonly session: SessionRow;
  readonly assigner: string | null;
}
function bunnyMemorySourceKind({ session: row, assigner }: SourceRow): 'main' | 'task' | undefined {
  if (assigner === BUNNY_AGENT_NAME) return 'task';
  if (
    row.agentName === BUNNY_AGENT_NAME &&
    assigner === null &&
    !row.originCronId &&
    row.sessionKind === 'conversation' &&
    (row.sessionType === 'root' || Boolean(row.archived))
  )
    return 'main';
  return undefined;
}

export class BunnyMemorySessionSource {
  constructor(
    private readonly db: AppDb,
    /**
     * Bunny database: capture cursors, the initialization / store-created floors, and the
     * assignment tasks that make a Session a Bunny task.
     */
    private readonly bunnyDb: BunnyDb,
    private readonly nowMs = Date.now,
  ) {}
  candidates(): SessionRow[] {
    const deleted = readDeletedSpaceTaskSessionIds(this.bunnyDb);
    const assigned = readBunnyAssignedSessionIds(this.bunnyDb).filter((id) => !deleted.has(id));
    return this.sourceRows(
      or(eq(sessions.agentName, BUNNY_AGENT_NAME), assignedByBunnyCondition(assigned)),
    )
      .filter(
        (row) =>
          !deleted.has(row.session.sessionId) &&
          this.afterInitialization(row.session) &&
          bunnyMemorySourceKind(row),
      )
      .map((row) => row.session);
  }
  /**
   * Session rows from the shared database, each with the assigner of its task. Tasks live in the
   * Bunny store, so the assigner is filled in from there instead of a join.
   */
  private sourceRows(where: SQL | undefined): SourceRow[] {
    const rows = this.db
      .select()
      .from(sessions)
      .where(where)
      .orderBy(asc(sessions.createdAtMs))
      .all();
    const assigners = rows.length
      ? readAssignerBySession(
          this.bunnyDb,
          rows.map((row) => row.sessionId),
        )
      : new Map<string, string>();
    return rows.map((session) => ({
      session,
      assigner: assigners.get(session.sessionId) ?? null,
    }));
  }
  private sourceRow(sessionId: string): SourceRow | undefined {
    return this.sourceRows(eq(sessions.sessionId, sessionId))[0];
  }
  /**
   * The row of a Session that can be a Bunny main conversation. Only Bunny's own
   * Sessions can, so every other Session is ruled out by the shared database
   * alone and the Bunny store is not read for it.
   */
  private mainSourceRow(sessionId: string): SourceRow | undefined {
    return this.sourceRows(
      and(eq(sessions.sessionId, sessionId), eq(sessions.agentName, BUNNY_AGENT_NAME)),
    )[0];
  }
  private afterInitialization(row: SessionRow | undefined): row is SessionRow {
    return Boolean(
      row && row.purpose !== 'bunny-initialized' && (row.createdAtMs ?? 0) >= this.captureFloorMs(),
    );
  }
  /**
   * Sessions older than the Bunny database are never captured: a fresh database has
   * no cursors, so without this floor every old Session would be captured again.
   */
  private captureFloorMs(): number {
    return Math.max(readBunnyInitializedAt(this.bunnyDb), readBunnyStoreCreatedAt(this.bunnyDb));
  }
  cursor(sessionId: string): number {
    return (
      this.bunnyDb
        .select()
        .from(bunnyMemoryCursors)
        .where(eq(bunnyMemoryCursors.sessionId, sessionId))
        .get()?.throughRowId ?? 0
    );
  }
  advance(sessionId: string, throughRowId: number): void {
    this.bunnyDb
      .insert(bunnyMemoryCursors)
      .values({ sessionId, throughRowId, updatedAtMs: this.nowMs() })
      .onConflictDoUpdate({
        target: bunnyMemoryCursors.sessionId,
        set: {
          throughRowId: sql`max(${bunnyMemoryCursors.throughRowId}, ${throughRowId})`,
          updatedAtMs: this.nowMs(),
        },
      })
      .run();
  }
  batch(
    sessionId: string,
    forgotten: string,
    cursor = this.cursor(sessionId),
    maxBytes = 160_000,
  ): CaptureBatch | undefined {
    const source = this.sourceRow(sessionId);
    if (!source || !this.afterInitialization(source.session)) return undefined;
    const kind = bunnyMemorySourceKind(source);
    if (!kind) return undefined;
    const { selected, throughRowId } = selectPendingBatchFromDb({
      db: this.db,
      sessionId,
      kind,
      cursor,
      maxBytes,
    });
    if (throughRowId <= cursor) return undefined;
    const context =
      cursor > 0 ? selectContextRowsFromDb({ db: this.db, sessionId, kind, cursor, maxBytes }) : [];
    const forgottenSources = new Set(sourcesIn(forgotten));
    return {
      sessionId,
      throughRowId,
      messages: [...context, ...selected].filter(
        (msg) => !forgottenSources.has(`${sessionId}/${msg.messageId}`),
      ),
    };
  }
  latestUser(sessionId: string): MemoryMessage | undefined {
    const row = this.db
      .select()
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          eq(messageRows.role, 'user'),
          eq(messageRows.source, 'api'),
        ),
      )
      .orderBy(desc(messageRows.id))
      .limit(1)
      .get();
    return row ? project(row, 0) : undefined;
  }
  requireMain(sessionId: string): void {
    const source = this.mainSourceRow(sessionId);
    const row = source?.session;
    if (
      !row ||
      row.archived ||
      row.sessionType !== 'root' ||
      bunnyMemorySourceKind(source) !== 'main'
    )
      throw new Error('Only active Bunny main conversations can remember');
  }
  readMessage(sessionId: string, messageId: string): string {
    if (!this.candidates().some((row) => row.sessionId === sessionId))
      throw new Error('Not a Bunny memory source');
    const target = this.db
      .select()
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, sessionId), eq(messageRows.messageId, messageId)))
      .limit(1)
      .get();
    if (!target) throw new Error('Message not found');
    const prev = this.db
      .select()
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, sessionId), lt(messageRows.id, target.id)))
      .orderBy(desc(messageRows.id))
      .limit(1)
      .get();
    const next = this.db
      .select()
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, sessionId), gt(messageRows.id, target.id)))
      .orderBy(asc(messageRows.id))
      .limit(1)
      .get();
    const source = this.sourceRow(sessionId);
    const kind = source ? bunnyMemorySourceKind(source) : undefined;
    const windowRows = [prev, target, next].filter((row): row is MessageRow => Boolean(row));
    return windowRows
      .filter((row) => isAllowedMemoryRow(this.db, sessionId, kind, row))
      .map((row) => JSON.stringify(project(row, 0)))
      .join('\n');
  }
}

const MEMORY_SCAN_BATCH_SIZE = 200;
const MEMORY_CONTEXT_LIMIT = 6;
const MEMORY_CONTEXT_SCAN_LIMIT = 400;
const MIN_EMPTY_MESSAGE_BYTES = 256;
const MAX_MEMORY_BATCH_MESSAGES = 400;

interface PendingScanState {
  readonly selected: MemoryMessage[];
  bytes: number;
  throughRowId: number;
  truncated: boolean;
  lastScannedRowId: number;
  lastPendingAssistantId: number | undefined;
}

function appendPendingCandidate(
  state: PendingScanState,
  projected: MemoryMessage,
  maxBytes: number,
): boolean {
  const rawBytes = Buffer.byteLength(projected.text);
  const size = rawBytes > 0 ? rawBytes : Math.max(1, Math.min(MIN_EMPTY_MESSAGE_BYTES, maxBytes));
  if (
    state.selected.length > 0 &&
    (state.bytes + size > maxBytes || state.selected.length >= MAX_MEMORY_BATCH_MESSAGES)
  ) {
    state.truncated = true;
    return false;
  }
  state.throughRowId = projected.rowId;
  state.selected.push(projected);
  state.bytes += size;
  return true;
}

function consumePendingRow(
  state: PendingScanState,
  row: MessageRow,
  opts: {
    readonly db: AppDb;
    readonly kind: 'main' | 'task';
    readonly cursor: number;
    readonly maxBytes: number;
  },
): boolean {
  state.lastScannedRowId = row.id;
  if (opts.kind === 'main') {
    return isMainMessage(row)
      ? appendPendingCandidate(state, project(row, opts.cursor), opts.maxBytes)
      : true;
  }
  if (row.role === 'assistant') {
    // Defer JSON parsing until a subsequent user(api) actually selects this assistant row (F-ad6b1a).
    state.lastPendingAssistantId = row.id;
    return true;
  }
  if (row.role !== 'user' || row.source !== 'api') return true;
  if (state.lastPendingAssistantId !== undefined) {
    const assistantId = state.lastPendingAssistantId;
    state.lastPendingAssistantId = undefined;
    const assistantRow = opts.db
      .select()
      .from(messageRows)
      .where(eq(messageRows.id, assistantId))
      .limit(1)
      .get();
    if (
      assistantRow &&
      !appendPendingCandidate(state, project(assistantRow, opts.cursor), opts.maxBytes)
    ) {
      return false;
    }
  }
  return appendPendingCandidate(state, project(row, opts.cursor), opts.maxBytes);
}

function selectPendingBatchFromDb(input: {
  readonly db: AppDb;
  readonly sessionId: string;
  readonly kind: 'main' | 'task';
  readonly cursor: number;
  readonly maxBytes: number;
}): { readonly selected: MemoryMessage[]; readonly throughRowId: number } {
  const state: PendingScanState = {
    selected: [],
    bytes: 0,
    throughRowId: input.cursor,
    truncated: false,
    lastScannedRowId: input.cursor,
    lastPendingAssistantId: undefined,
  };
  let scanCursor = input.cursor;
  for (;;) {
    const batch = input.db
      .select()
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, input.sessionId), gt(messageRows.id, scanCursor)))
      .orderBy(asc(messageRows.id))
      .limit(MEMORY_SCAN_BATCH_SIZE)
      .all();
    if (batch.length === 0) break;
    for (const row of batch) {
      if (!consumePendingRow(state, row, input)) break;
    }
    if (state.truncated) break;
    const last = batch[batch.length - 1];
    if (!last || batch.length < MEMORY_SCAN_BATCH_SIZE) break;
    scanCursor = last.id;
  }
  // Even ignored system/assignment messages advance the cursor once we reach the end.
  const throughRowId = state.truncated
    ? state.throughRowId
    : Math.max(state.throughRowId, state.lastScannedRowId);
  return { selected: state.selected, throughRowId };
}

interface ContextScanState {
  readonly collected: MemoryMessage[];
  scanned: number;
  needPriorAssistant: boolean;
}

function appendContextBatchRows(
  batch: readonly MessageRow[],
  opts: { readonly kind: 'main' | 'task'; readonly cursor: number; readonly maxBytes: number },
  state: ContextScanState,
): void {
  for (const row of batch) {
    state.scanned += 1;
    const keep = opts.kind === 'main' ? isMainMessage(row) : matchTaskContextRowReverse(row, state);
    if (!keep) continue;
    const projected = project(row, opts.cursor);
    if (Buffer.byteLength(projected.text) > opts.maxBytes) continue;
    state.collected.push(projected);
    if (state.collected.length >= MEMORY_CONTEXT_LIMIT) break;
  }
}

function selectContextRowsFromDb(input: {
  readonly db: AppDb;
  readonly sessionId: string;
  readonly kind: 'main' | 'task';
  readonly cursor: number;
  readonly maxBytes: number;
}): MemoryMessage[] {
  const state: ContextScanState = {
    collected: [],
    scanned: 0,
    needPriorAssistant:
      input.kind === 'task'
        ? hasFollowingUserApiBeforeAssistant(input.db, input.sessionId, input.cursor)
        : false,
  };
  let upperId = input.cursor;
  while (
    upperId > 0 &&
    state.collected.length < MEMORY_CONTEXT_LIMIT &&
    state.scanned < MEMORY_CONTEXT_SCAN_LIMIT
  ) {
    const batch = input.db
      .select()
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, input.sessionId), lte(messageRows.id, upperId)))
      .orderBy(desc(messageRows.id))
      .limit(50)
      .all();
    if (batch.length === 0) break;
    appendContextBatchRows(batch, input, state);
    const oldest = batch[batch.length - 1];
    if (!oldest || batch.length < 50) break;
    upperId = oldest.id - 1;
  }
  state.collected.reverse();
  return state.collected;
}

function matchTaskContextRowReverse(
  row: MessageRow,
  state: { needPriorAssistant: boolean },
): boolean {
  if (row.role === 'user' && row.source === 'api') {
    state.needPriorAssistant = true;
    return true;
  }
  if (row.role === 'assistant' && state.needPriorAssistant) {
    state.needPriorAssistant = false;
    return true;
  }
  return false;
}

function hasFollowingUserApiBeforeAssistant(
  db: AppDb,
  sessionId: string,
  afterRowId: number,
): boolean {
  const nextTrigger = db
    .select({ role: messageRows.role, source: messageRows.source })
    .from(messageRows)
    .where(
      and(
        eq(messageRows.sessionId, sessionId),
        gt(messageRows.id, afterRowId),
        or(
          eq(messageRows.role, 'assistant'),
          and(eq(messageRows.role, 'user'), eq(messageRows.source, 'api')),
        ),
      ),
    )
    .orderBy(asc(messageRows.id))
    .limit(1)
    .get();
  return nextTrigger?.role === 'user' && nextTrigger.source === 'api';
}

function isAllowedMemoryRow(
  db: AppDb,
  sessionId: string,
  kind: 'main' | 'task' | undefined,
  row: MessageRow,
): boolean {
  if (kind !== 'task') return isMainMessage(row);
  if (row.role === 'user' && row.source === 'api') return true;
  if (row.role !== 'assistant') return false;
  return hasFollowingUserApiBeforeAssistant(db, sessionId, row.id);
}

function isMainMessage(row: MessageRow): boolean {
  if (row.role === 'user') return row.source === 'api' || row.source === 'questionnaire';
  return row.role === 'assistant' || row.role === 'tool' || row.role === 'toolResult';
}
function project(row: MessageRow, cursor: number): MemoryMessage {
  return {
    rowId: row.id,
    sessionId: row.sessionId,
    messageId: row.messageId,
    role: row.role ?? '',
    atMs: row.createdAtMs,
    text: redactMemorySecrets(projectText(row)).content,
    processed: row.id <= cursor,
  };
}
function projectText(row: MessageRow): string {
  const data = JSON.parse(row.dataJson) as Record<string, unknown>;
  const content = data.msg_content ?? data.msgContent ?? data.content ?? '';
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  // Questionnaires preserve questions and answers, not just the selected labels.
  if (row.role === 'tool' || row.role === 'toolResult')
    return text.replace(/\s+/gu, ' ').slice(0, 2000);
  if (data.msg_type === 3 || data.msgType === 3) return projectEvent(text);
  return text;
}
function projectEvent(text: string): string {
  try {
    const event = JSON.parse(text) as Record<string, unknown>;
    if (/questionnaire|ask_user/u.test(JSON.stringify(event))) return text;
    return conversationToolEvent(
      String(event.toolName ?? event.tool_name ?? event.eventType ?? '').slice(0, 100),
      text.replace(/\s+/gu, ' ').slice(0, 1600),
    );
  } catch {
    return text.replace(/\s+/gu, ' ').slice(0, 2000);
  }
}
