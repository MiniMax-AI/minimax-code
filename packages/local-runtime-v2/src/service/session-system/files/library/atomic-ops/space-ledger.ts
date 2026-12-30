import { and, asc, desc, eq, gt, isNull, lt } from 'drizzle-orm';
import type { BunnyDb, BunnyTx } from '../../../../../infra/db/bunny-store.js';
import {
  bunnySettings,
  bunnySpaceLedger,
  bunnySpaces,
  bunnySpaceSessions,
} from '../../../../../infra/db/schema/bunny-store.js';
import {
  SPACE_LEDGER_COORDINATOR_ACTOR,
  type SpaceLedgerActor,
} from '../../../../coordinator-text/index.js';
import { ArtifactCatalogError } from '../errors.js';

export { SPACE_LEDGER_COORDINATOR_ACTOR };
export type BunnySpaceLedgerActor = SpaceLedgerActor;

export const BUNNY_SPACE_LEDGER_ACTIONS = [
  'space.created',
  'space.updated',
  'space.deleted',
  'space.merged',
  'space.split',
  'task.dispatched',
  'task.taken_over',
  'task.completed',
  'task.cancelled',
  'task.failed',
  'task.moved_in',
  'task.moved_out',
  'session.linked',
  'session.unlinked',
  'session.delivered',
  'artifact.imported',
  'context.user_edited',
] as const;

export type BunnySpaceLedgerAction = (typeof BUNNY_SPACE_LEDGER_ACTIONS)[number];

export interface SpaceLedgerEntry {
  readonly seq: number;
  readonly spaceId: string;
  readonly action: BunnySpaceLedgerAction;
  readonly actor: BunnySpaceLedgerActor;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly dedupeKey?: string;
  readonly createdAtMs: number;
}

export interface SpaceLedgerAppendInput {
  readonly spaceId: string;
  readonly action: BunnySpaceLedgerAction;
  readonly actor: BunnySpaceLedgerActor;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly dedupeKey?: string;
  readonly createdAtMs?: number;
}

export interface SpaceContextSnapshot {
  readonly spaceId: string;
  readonly name: string;
  readonly goal: string;
  readonly summary: string;
}

export interface SpaceChangeNotification {
  readonly entry: SpaceLedgerEntry;
  readonly triggerBriefRefresh: boolean;
  readonly sourceContextSnapshots?: readonly SpaceContextSnapshot[];
}

const ACTIONS_NOT_TRIGGERING_REFRESH: ReadonlySet<BunnySpaceLedgerAction> = new Set([
  'space.deleted',
  'context.user_edited',
]);

export function shouldTriggerSpaceBriefRefresh(
  action: BunnySpaceLedgerAction,
  spaceDeleted: boolean,
): boolean {
  if (spaceDeleted) return false;
  return !ACTIONS_NOT_TRIGGERING_REFRESH.has(action);
}

function toEntry(row: typeof bunnySpaceLedger.$inferSelect): SpaceLedgerEntry {
  return {
    seq: row.seq,
    spaceId: row.spaceId,
    action: row.action as BunnySpaceLedgerAction,
    actor: row.actor as BunnySpaceLedgerActor,
    payload: row.payload ?? {},
    ...(row.dedupeKey ? { dedupeKey: row.dedupeKey } : {}),
    createdAtMs: row.createdAtMs,
  };
}

export function appendSpaceLedger(
  db: BunnyDb | BunnyTx,
  input: SpaceLedgerAppendInput,
): { readonly entry: SpaceLedgerEntry; readonly inserted: boolean } {
  const createdAtMs = input.createdAtMs ?? Date.now();
  const dedupeKey = input.dedupeKey?.trim() || null;
  const payload = { ...(input.payload ?? {}) };
  const inserted = db
    .insert(bunnySpaceLedger)
    .values({
      spaceId: input.spaceId,
      action: input.action,
      actor: input.actor,
      payload,
      dedupeKey,
      createdAtMs,
    })
    .onConflictDoNothing()
    .returning()
    .get();
  if (inserted) return { entry: toEntry(inserted), inserted: true };
  if (dedupeKey) {
    const existing = db
      .select()
      .from(bunnySpaceLedger)
      .where(eq(bunnySpaceLedger.dedupeKey, dedupeKey))
      .get();
    if (existing) return { entry: toEntry(existing), inserted: false };
  }
  throw new Error(`Failed to append space ledger entry for ${input.spaceId}`);
}

const DEFAULT_LEDGER_LIMIT = 20;
const MAX_LEDGER_LIMIT = 100;

function encodeLedgerCursor(spaceId: string, seq: number): string {
  return Buffer.from(JSON.stringify({ spaceId, seq })).toString('base64url');
}

function isLedgerCursorPayload(
  parsed: unknown,
  spaceId: string,
): parsed is { readonly spaceId: string; readonly seq: number } {
  if (!parsed || typeof parsed !== 'object') return false;
  const candidate = parsed as { spaceId?: unknown; seq?: unknown };
  return (
    candidate.spaceId === spaceId &&
    typeof candidate.seq === 'number' &&
    Number.isSafeInteger(candidate.seq) &&
    candidate.seq > 0
  );
}

function decodeLedgerCursor(cursor: string | undefined, spaceId: string): number | undefined {
  if (!cursor) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (isLedgerCursorPayload(parsed, spaceId)) return parsed.seq;
  } catch {
    /* invalid cursor handled below */
  }
  throw new ArtifactCatalogError('Invalid space ledger cursor', 400);
}

export function listSpaceLedgerPage(
  bunnyDb: BunnyDb,
  input: { readonly spaceId: string; readonly limit?: number; readonly cursor?: string },
): {
  readonly entries: SpaceLedgerEntry[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
} {
  const rawLimit = input.limit ?? DEFAULT_LEDGER_LIMIT;
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_LEDGER_LIMIT) {
    throw new ArtifactCatalogError(`Invalid ledger limit: must be 1..${MAX_LEDGER_LIMIT}`, 400);
  }
  const beforeSeq = decodeLedgerCursor(input.cursor, input.spaceId);
  const rows = bunnyDb
    .select()
    .from(bunnySpaceLedger)
    .where(
      and(
        eq(bunnySpaceLedger.spaceId, input.spaceId),
        beforeSeq !== undefined ? lt(bunnySpaceLedger.seq, beforeSeq) : undefined,
      ),
    )
    .orderBy(desc(bunnySpaceLedger.seq))
    .limit(rawLimit + 1)
    .all();
  const hasMore = rows.length > rawLimit;
  const entries = rows.slice(0, rawLimit).map(toEntry);
  const last = entries.at(-1);
  return {
    entries,
    hasMore,
    ...(hasMore && last ? { nextCursor: encodeLedgerCursor(input.spaceId, last.seq) } : {}),
  };
}

export function recentSpaceLedger(
  bunnyDb: BunnyDb,
  spaceId: string,
  limit = 10,
): SpaceLedgerEntry[] {
  return bunnyDb
    .select()
    .from(bunnySpaceLedger)
    .where(eq(bunnySpaceLedger.spaceId, spaceId))
    .orderBy(desc(bunnySpaceLedger.seq))
    .limit(limit)
    .all()
    .map(toEntry);
}

export function spaceLedgerAfterSeq(
  bunnyDb: BunnyDb,
  spaceId: string,
  afterSeq: number,
): SpaceLedgerEntry[] {
  return bunnyDb
    .select()
    .from(bunnySpaceLedger)
    .where(and(eq(bunnySpaceLedger.spaceId, spaceId), gt(bunnySpaceLedger.seq, afterSeq)))
    .orderBy(asc(bunnySpaceLedger.seq))
    .all()
    .map(toEntry);
}

export interface TaskHistoryEventForLedger {
  readonly seq: number;
  readonly taskId: string;
  readonly sessionId: string;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAtMs: number;
  readonly assignerAgentName: string;
}

function classifyTaskHistoryEvent(event: TaskHistoryEventForLedger):
  | {
      readonly action:
        | 'task.dispatched'
        | 'task.taken_over'
        | 'task.completed'
        | 'task.cancelled'
        | 'task.failed';
      readonly actor: BunnySpaceLedgerActor;
    }
  | undefined {
  if (event.type === 'task.opened') {
    return { action: 'task.dispatched', actor: SPACE_LEDGER_COORDINATOR_ACTOR };
  }
  if (event.type === 'task.closed') {
    const actor: BunnySpaceLedgerActor =
      event.payload.by === 'user' ? 'user' : SPACE_LEDGER_COORDINATOR_ACTOR;
    const state = event.payload.state;
    if (state === 'taken_over') return { action: 'task.taken_over', actor };
    if (state === 'completed') return { action: 'task.completed', actor };
    if (state === 'cancelled') return { action: 'task.cancelled', actor };
    return undefined;
  }
  if (event.type === 'task.round_ended' && event.payload.state === 'failed') {
    return { action: 'task.failed', actor: 'system' };
  }
  return undefined;
}

function resolveActiveTaskSpaceId(
  tx: BunnyTx,
  event: TaskHistoryEventForLedger,
): string | undefined {
  const payloadSpaceId =
    typeof event.payload.spaceId === 'string' && event.payload.spaceId
      ? event.payload.spaceId
      : undefined;
  const spaceId =
    payloadSpaceId ??
    tx
      .select({ spaceId: bunnySpaceSessions.spaceId })
      .from(bunnySpaceSessions)
      .where(eq(bunnySpaceSessions.sessionId, event.sessionId))
      .get()?.spaceId;
  if (!spaceId) return undefined;
  const activeSpace = tx
    .select({ id: bunnySpaces.id })
    .from(bunnySpaces)
    .where(and(eq(bunnySpaces.id, spaceId), isNull(bunnySpaces.deletedAtMs)))
    .get();
  return activeSpace ? spaceId : undefined;
}

export function recordSpaceTaskHistoryEvents(
  tx: BunnyTx,
  rootAgents: readonly string[],
  events: readonly TaskHistoryEventForLedger[],
): SpaceLedgerEntry[] {
  const insertedEntries: SpaceLedgerEntry[] = [];
  for (const event of events) {
    if (!rootAgents.includes(event.assignerAgentName)) continue;
    const classified = classifyTaskHistoryEvent(event);
    if (!classified) continue;
    const spaceId = resolveActiveTaskSpaceId(tx, event);
    if (!spaceId) continue;
    const appended = appendSpaceLedger(tx, {
      spaceId,
      action: classified.action,
      actor: classified.actor,
      payload: {
        sessionId: event.sessionId,
        taskId: event.taskId,
        ...event.payload,
      },
      dedupeKey: `${classified.action}:${event.taskId}:${event.seq}`,
      createdAtMs: event.createdAtMs,
    });
    if (appended.inserted) insertedEntries.push(appended.entry);
  }
  return insertedEntries;
}

function normalizeDirectoryPrefix(value: string): string {
  const normalized = value.replace(/\\/gu, '/');
  if (normalized === '/' || /^[A-Za-z]:\/$/u.test(normalized)) return normalized;
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 47) end -= 1;
  return normalized.slice(0, end);
}

function shouldComparePathsIgnoreCase(oldTrimmed: string, explicit: boolean | undefined): boolean {
  if (explicit !== undefined) return explicit;
  return process.platform === 'win32' || /^[A-Za-z]:\//u.test(oldTrimmed);
}

function formatRelocatedRemainder(newDir: string, remainder: string): string {
  const useBackslash = newDir.includes('\\') && !newDir.includes('/');
  let cleanEnd = newDir.length;
  while (cleanEnd > 0 && (newDir[cleanEnd - 1] === '/' || newDir[cleanEnd - 1] === '\\')) cleanEnd -= 1;
  const cleanNew = newDir.slice(0, cleanEnd);
  if (!remainder) return cleanNew || newDir;
  const sep = useBackslash ? '\\' : '/';
  const formatted = useBackslash ? remainder.replace(/\//gu, '\\') : remainder;
  return `${cleanNew}${sep}${formatted}`;
}

/**
 * Cross-platform directory prefix replacement (macOS & Windows).
 * Matches strictly on a directory boundary so `/spaces/a` never matches `/spaces/ab`.
 */
const SPACE_BRIEF_DIGESTED_SEQS_KEY = 'space_brief_digested_seqs';
const SPACE_CONTEXT_ACTIVITY_AT_KEY = 'space_context_activity_at_ms';

function isValidSeqCursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseSpaceNumberMap(raw: string | undefined): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, number] => Boolean(entry[0]) && isValidSeqCursor(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

function readSpaceNumberMap(db: BunnyDb | BunnyTx, settingKey: string): Record<string, number> {
  const row = db
    .select({ valueJson: bunnySettings.valueJson })
    .from(bunnySettings)
    .where(eq(bunnySettings.key, settingKey))
    .get();
  return parseSpaceNumberMap(row?.valueJson);
}

function saveSpaceNumberMap(
  db: BunnyDb | BunnyTx,
  settingKey: string,
  map: Record<string, number>,
): void {
  if (Object.keys(map).length === 0) {
    db.delete(bunnySettings).where(eq(bunnySettings.key, settingKey)).run();
    return;
  }
  const valueJson = JSON.stringify(map);
  db.insert(bunnySettings)
    .values({ key: settingKey, valueJson })
    .onConflictDoUpdate({ target: bunnySettings.key, set: { valueJson } })
    .run();
}

function upsertMonotonicSpaceNumber(
  db: BunnyDb | BunnyTx,
  settingKey: string,
  spaceId: string,
  value: number,
): void {
  const normalized = Math.max(0, Math.trunc(value));
  const apply = (tx: BunnyDb | BunnyTx) => {
    const map = readSpaceNumberMap(tx, settingKey);
    const prev = map[spaceId];
    if (prev !== undefined && prev >= normalized) return;
    map[spaceId] = normalized;
    saveSpaceNumberMap(tx, settingKey, map);
  };
  if ('transaction' in db && typeof db.transaction === 'function') {
    db.transaction((tx) => apply(tx));
  } else {
    apply(db);
  }
}

function removeSpaceNumberEntry(
  db: BunnyDb | BunnyTx,
  settingKey: string,
  spaceId?: string,
): void {
  if (spaceId === undefined) {
    db.delete(bunnySettings).where(eq(bunnySettings.key, settingKey)).run();
    return;
  }
  const apply = (tx: BunnyDb | BunnyTx) => {
    const map = readSpaceNumberMap(tx, settingKey);
    if (!(spaceId in map)) return;
    delete map[spaceId];
    saveSpaceNumberMap(tx, settingKey, map);
  };
  if ('transaction' in db && typeof db.transaction === 'function') {
    db.transaction((tx) => apply(tx));
  } else {
    apply(db);
  }
}

export function readSpaceBriefDigestedSeq(
  db: BunnyDb | BunnyTx,
  spaceId: string,
): number | undefined {
  return readSpaceNumberMap(db, SPACE_BRIEF_DIGESTED_SEQS_KEY)[spaceId];
}

export function writeSpaceBriefDigestedSeq(
  db: BunnyDb | BunnyTx,
  spaceId: string,
  seq: number,
): void {
  upsertMonotonicSpaceNumber(db, SPACE_BRIEF_DIGESTED_SEQS_KEY, spaceId, seq);
}

export function deleteSpaceBriefDigestedSeq(db: BunnyDb | BunnyTx, spaceId?: string): void {
  removeSpaceNumberEntry(db, SPACE_BRIEF_DIGESTED_SEQS_KEY, spaceId);
}

export function readSpaceContextActivityMap(db: BunnyDb | BunnyTx): Record<string, number> {
  return readSpaceNumberMap(db, SPACE_CONTEXT_ACTIVITY_AT_KEY);
}

export function readSpaceContextActivityAt(
  db: BunnyDb | BunnyTx,
  spaceId: string,
): number | undefined {
  return readSpaceNumberMap(db, SPACE_CONTEXT_ACTIVITY_AT_KEY)[spaceId];
}

export function writeSpaceContextActivityAt(
  db: BunnyDb | BunnyTx,
  spaceId: string,
  atMs: number,
): void {
  upsertMonotonicSpaceNumber(db, SPACE_CONTEXT_ACTIVITY_AT_KEY, spaceId, atMs);
}

export function deleteSpaceContextActivityAt(db: BunnyDb | BunnyTx, spaceId?: string): void {
  removeSpaceNumberEntry(db, SPACE_CONTEXT_ACTIVITY_AT_KEY, spaceId);
}

export function relocatePathPrefix(
  targetPath: string,
  oldDir: string,
  newDir: string,
  options: { readonly caseInsensitive?: boolean } = {},
): string {
  if (!targetPath || !oldDir || !newDir) return targetPath;
  const oldTrimmed = normalizeDirectoryPrefix(oldDir);
  if (!oldTrimmed) return targetPath;
  const targetNorm = targetPath.replace(/\\/gu, '/');
  const ignoreCase = shouldComparePathsIgnoreCase(oldTrimmed, options.caseInsensitive);
  const cmpTarget = ignoreCase ? targetNorm.toLowerCase() : targetNorm;
  const cmpOld = ignoreCase ? oldTrimmed.toLowerCase() : oldTrimmed;
  if (cmpTarget === cmpOld) return formatRelocatedRemainder(newDir, '');
  const oldWithSlash = cmpOld.endsWith('/') ? cmpOld : `${cmpOld}/`;
  if (!cmpTarget.startsWith(oldWithSlash)) return targetPath;
  return formatRelocatedRemainder(newDir, targetNorm.slice(oldWithSlash.length));
}

export function trackTemporaryIds(target: Set<string>, ids: readonly string[]): () => void {
  const added: string[] = [];
  for (const id of ids) {
    if (!target.has(id)) {
      target.add(id);
      added.push(id);
    }
  }
  return () => {
    for (const id of added) target.delete(id);
  };
}
