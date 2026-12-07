import { and, asc, eq, isNotNull, isNull, max } from 'drizzle-orm';
import {
  bunnySpaces,
  bunnyWorkingStateEntries as workingStateEntries,
  bunnyWorkingStateEvents as workingStateEvents,
} from '../../infra/db/schema/bunny-store.js';
import {
  WORKING_STATE_KINDS,
  WorkingStateError,
  type WorkingStateDb,
  type WorkingStateCloseReason,
  type WorkingStateEntry,
  type WorkingStateKind,
  type WithdrawnWorkingStateEntry,
} from './contracts.js';
import { renderGlobalConstraintExcerpt } from './render.js';

export type WorkingStateRow = typeof workingStateEntries.$inferSelect;

/**
 * Rows a late review refusal has not hidden. A hidden row stays in the table (the local backup
 * keeps it) but is never injected, listed, read or acted on again.
 */
export const visibleWorkingStateEntry = isNull(workingStateEntries.reviewHiddenAtMs);

const MAX_TEXT = 4000;

export function invalid(message: string): never {
  throw new WorkingStateError(400, 'INVALID_ARGUMENTS', message);
}
export function notFound(): never {
  throw new WorkingStateError(404, 'NOT_FOUND', 'Working-state entry not found');
}
export function notActive(id: string): never {
  throw new WorkingStateError(
    409,
    'ENTRY_NOT_ACTIVE',
    `Entry ${id} is no longer active; list the ledger and act on the current entry.`,
  );
}

export function workingStateKind(value: string): WorkingStateKind {
  if (!(WORKING_STATE_KINDS as readonly string[]).includes(value))
    invalid(`kind must be one of ${WORKING_STATE_KINDS.join(', ')}`);
  return value as WorkingStateKind;
}
/** `space:<id>` is only for a `context_gap`; everything else is global (13.2). */
export function workingStateScope(kind: WorkingStateKind, value: string | undefined): string {
  const scope = value?.trim() || 'global';
  if (scope === 'global') return scope;
  if (kind !== 'context_gap' || !/^space:\S+$/u.test(scope))
    invalid('scope is global; space:<id> is only for context_gap');
  return scope;
}

/**
 * A new entry's `space:<id>` must name a space that exists (13.2). A gap on a space that
 * does not exist cannot be closed the documented way — writing the decision into that
 * space's context.md — so it would stay in the ledger for good.
 */
export function requireKnownSpace(db: WorkingStateDb, scope: string): string {
  if (scope === 'global') return scope;
  const spaceId = scope.slice('space:'.length);
  const found = db
    .select({ id: bunnySpaces.id })
    .from(bunnySpaces)
    .where(eq(bunnySpaces.id, spaceId))
    .get();
  if (!found) invalid(`scope names no existing space: ${spaceId}`);
  return scope;
}
export function workingStateText(value: string, field = 'text'): string {
  if (typeof value !== 'string' || !value.trim()) invalid(`${field} must not be empty`);
  if (value.length > MAX_TEXT) invalid(`${field} must not exceed ${MAX_TEXT} characters`);
  return value.trim();
}
export function workingStateCloseReason(
  value: string,
  allowed: readonly WorkingStateCloseReason[] = ['done', 'answered', 'withdrawn'],
): WorkingStateCloseReason {
  if (!(allowed as readonly string[]).includes(value))
    invalid(`close reason must be one of ${allowed.join(', ')}`);
  return value as WorkingStateCloseReason;
}
/** An optional closing note: absent or blank means none. */
export function closeNoteText(value: string | undefined): string | null {
  if (value === undefined || !value.trim()) return null;
  return workingStateText(value, 'note');
}
export function replacesText(
  kind: WorkingStateKind,
  value: string | null | undefined,
): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (kind !== 'correction') invalid('replaces is only for correction');
  return workingStateText(value, 'replaces');
}
export function expiry(value: number | null | undefined, nowMs: number): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value <= nowMs)
    invalid('expiresAtMs must be a future Unix ms time');
  return value;
}

/** Present only when set: nullable columns become optional fields. */
function optional<K extends string, V>(key: K, value: V | null | undefined): { [P in K]?: V } {
  return (value === null || value === undefined || value === '' ? {} : { [key]: value }) as {
    [P in K]?: V;
  };
}

function rowSource(row: WorkingStateRow): WorkingStateEntry['source'] {
  if (!row.sourceMessageId) return undefined;
  return {
    ...optional('sessionId', row.sourceSessionId),
    messageId: row.sourceMessageId,
    atMs: row.sourceAtMs ?? row.createdAtMs,
  };
}

/** The closing fields of a row; an active row past its expiry reads as expired. */
function rowClosure(row: WorkingStateRow, nowMs: number) {
  const expiredAt =
    row.status === 'active' && row.expiresAtMs !== null && row.expiresAtMs <= nowMs
      ? row.expiresAtMs
      : undefined;
  if (expiredAt === undefined)
    return {
      status: row.status,
      ...optional('closeReason', row.closeReason),
      ...optional('closeNote', row.closeNote),
      updatedBy: row.updatedBy,
      updatedAtMs: row.updatedAtMs,
      ...optional('closedAtMs', row.closedAtMs),
    };
  return {
    status: 'done' as const,
    closeReason: 'expired' as const,
    updatedBy: 'system' as const,
    updatedAtMs: Math.max(row.updatedAtMs, expiredAt),
    closedAtMs: expiredAt,
  };
}

/**
 * The stored row as callers see it. An active entry past its expiry reads as expired even
 * before the sweep writes it, so a read never shows a stale constraint and never writes.
 */
export function toWorkingStateEntry(row: WorkingStateRow, nowMs: number): WorkingStateEntry {
  const source = rowSource(row);
  return {
    id: row.id,
    kind: row.kind,
    scope: row.scope,
    text: row.text,
    ...optional('replaces', row.replaces),
    ...optional('expiresAtMs', row.expiresAtMs),
    ...optional('supersedes', row.supersedes),
    ...(source ? { source } : {}),
    author: row.author,
    inferred: row.inferred,
    ...optional('handoffAtMs', row.handoffAtMs),
    createdAtMs: row.createdAtMs,
    ...rowClosure(row, nowMs),
  };
}

/** The ledger revision: the sequence of its latest change (11.7). */
export function readWorkingStateRevision(db: WorkingStateDb): number {
  return (
    db
      .select({ seq: max(workingStateEvents.seq) })
      .from(workingStateEvents)
      .get()?.seq ?? 0
  );
}

/** Read-only ledger rows for owners that only render (execution reminder, feedback). */
export function readWorkingStateEntries(db: WorkingStateDb, nowMs: number): WorkingStateEntry[] {
  return db
    .select()
    .from(workingStateEntries)
    .where(visibleWorkingStateEntry)
    .orderBy(asc(workingStateEntries.createdAtMs), asc(workingStateEntries.id))
    .all()
    .map((row) => toWorkingStateEntry(row, nowMs));
}

/** Entries a late review refusal hid: the delta block tells the model the ones it may have read. */
export function readWithdrawnWorkingStateEntries(db: WorkingStateDb): WithdrawnWorkingStateEntry[] {
  return db
    .select({ id: workingStateEntries.id, handoffAtMs: workingStateEntries.handoffAtMs })
    .from(workingStateEntries)
    .where(isNotNull(workingStateEntries.reviewHiddenAtMs))
    .orderBy(asc(workingStateEntries.createdAtMs), asc(workingStateEntries.id))
    .all()
    .map((row) => ({ id: row.id, carried: row.handoffAtMs !== null }));
}

/** The global-constraint lines a Bunny task's execution reminder carries (13.8). */
export function readGlobalConstraintExcerpt(db: WorkingStateDb, nowMs: number): string[] {
  return renderGlobalConstraintExcerpt(
    db
      .select()
      .from(workingStateEntries)
      .where(
        and(
          eq(workingStateEntries.status, 'active'),
          eq(workingStateEntries.scope, 'global'),
          eq(workingStateEntries.kind, 'constraint'),
          visibleWorkingStateEntry,
        ),
      )
      .all()
      .map((row) => toWorkingStateEntry(row, nowMs)),
  );
}

/** Empties the ledger and its change events; Bunny initialization runs it (2.3). */
export function clearWorkingStateLedger(tx: WorkingStateDb): void {
  tx.delete(workingStateEvents).run();
  tx.delete(workingStateEntries).run();
}

/** Every ledger row and event, hidden rows included, for the local backup a reset keeps. */
export function exportWorkingStateLedger(db: WorkingStateDb) {
  return {
    revision: readWorkingStateRevision(db),
    entries: db.select().from(workingStateEntries).all(),
    events: db.select().from(workingStateEvents).all(),
  };
}

/**
 * The ledger as a diagnostic bundle carries it off this machine: as in the backup, except that
 * a hidden row keeps its fields but not its text. Its text is what a review refused.
 */
export function reportWorkingStateLedger(db: WorkingStateDb) {
  const ledger = exportWorkingStateLedger(db);
  return {
    ...ledger,
    entries: ledger.entries.map((row) =>
      row.reviewHiddenAtMs === null ? row : { ...row, text: '', replaces: null, closeNote: null },
    ),
  };
}
