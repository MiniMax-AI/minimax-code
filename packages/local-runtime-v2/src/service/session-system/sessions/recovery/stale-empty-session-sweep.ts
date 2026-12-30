import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';

import type { AppDb } from '../../../../infra/db/client.js';
import { agents } from '../../../../infra/db/schema/agents.js';
import { legacyPiHistoryRows } from '../../../../infra/db/schema/legacy-session.js';
import { legacyMessages, messageRows } from '../../../../infra/db/schema/messages.js';
import { legacyQueues, queueItems } from '../../../../infra/db/schema/queue.js';
import { sessions, sessionSideChats } from '../../../../infra/db/schema/sessions.js';
import { sessionLocks, turnIngress } from '../../../../infra/db/schema/turn.js';
import type { SessionHistoryLocationResolver } from '../../messages/history/session-history-location.js';
import { listInternalDefaultRootIds } from '../../shared/internal-default-roots.js';
import type { SessionRecord } from '../repo/contract.js';
import {
  decodeSessionRow,
  encodeSessionRow,
  withoutRootAppMode,
  type SessionStorageRow,
} from '../repo/drizzle/codec.js';
import { applySessionUpdate } from '../repo/drizzle/normalization.js';
import { writeSessionSearchDocument } from '../repo/search.js';
import type { RootAgentPort } from '../root/root-invariant-service.js';

/** Default startup grace window (30 minutes) protecting newly-created blank conversations. */
export const DEFAULT_STALE_EMPTY_SESSION_GRACE_MS = 30 * 60 * 1000;

const PI_HISTORY_ROWS_TABLE = 'local_runtime_pi_history_rows';
const AGENTS_TABLE = 'agents';
const LEGACY_SESSION_DIR_HISTORY_FILES = [
  'ledger.jsonl',
  'snapshot.json',
  'display.jsonl',
] as const;

export interface StaleEmptySessionSweepGuard {
  /** Main database booted in safe-mode or with quarantined migrations. */
  readonly mainDatabaseSafeMode: boolean;
  /** False when startup recovery of persisted state is disabled (quarantined clone). */
  readonly persistedStateRecovered: boolean;
}

export type StaleEmptySessionSweepOutcome =
  | {
      readonly status: 'swept';
      readonly scanned: number;
      readonly archived: number;
      readonly archivedSessionIds: readonly string[];
    }
  | {
      readonly status: 'skipped';
      readonly reason: 'safe-mode' | 'not-recovered';
    }
  | {
      readonly status: 'failed';
      readonly error: string;
    };

export interface StaleEmptySessionSweepDiagnostics {
  reportSummary(summary: StaleEmptySessionSweepOutcome): void;
  reportFailure(error: string): void;
}

export interface SweepStaleEmptyRootSessionsInput {
  readonly db: AppDb;
  readonly historyLocations: Pick<SessionHistoryLocationResolver, 'inspect'>;
  readonly nowMs?: () => number;
  readonly graceMs?: number;
  readonly guard?: StaleEmptySessionSweepGuard;
  readonly agentInternalWorkspaceDir?: (agentName: string) => string;
  readonly rootAgents?: Pick<RootAgentPort, 'get'>;
  readonly pinnedSessionIds?: () => Promise<readonly string[]>;
  readonly diagnostics?: StaleEmptySessionSweepDiagnostics;
}

interface SweepExclusions {
  readonly internalRootIds: ReadonlySet<string>;
  readonly pinnedIds: ReadonlySet<string>;
  readonly pointedRootIds: ReadonlySet<string>;
  readonly unreadableAgents: ReadonlySet<string>;
}

const DEFAULT_GUARD: StaleEmptySessionSweepGuard = {
  mainDatabaseSafeMode: false,
  persistedStateRecovered: true,
};

/**
 * Best-effort startup sweep that archives and hides stale, unnamed, zero-message
 * top-level conversation shells so abandoned blank rows stop polluting the sidebar
 * and inflating project session counts while preserving physical rows for FK/audit integrity.
 *
 * Swept rows carry `staleEmptyHidden: true` so explicit unarchive (`mcode --session <id>`)
 * or direct user-message activation restores `visibility: 'visible'` without exposing
 * internal sessions that were genuinely born hidden.
 */
export async function sweepStaleEmptyRootSessions(
  input: SweepStaleEmptyRootSessionsInput,
): Promise<StaleEmptySessionSweepOutcome> {
  const skipped = evaluateSweepGuard(input.guard ?? DEFAULT_GUARD);
  if (skipped) return reportSummary(input, skipped);

  try {
    const outcome = await executeStaleEmptySweep(input);
    return reportSummary(input, outcome);
  } catch (error) {
    return reportSweepFailure(input, error);
  }
}

function evaluateSweepGuard(
  guard: StaleEmptySessionSweepGuard,
): StaleEmptySessionSweepOutcome | undefined {
  if (!guard.persistedStateRecovered) return { status: 'skipped', reason: 'not-recovered' };
  if (guard.mainDatabaseSafeMode) return { status: 'skipped', reason: 'safe-mode' };
  return undefined;
}

async function executeStaleEmptySweep(
  input: SweepStaleEmptyRootSessionsInput,
): Promise<StaleEmptySessionSweepOutcome> {
  const now = (input.nowMs ?? Date.now)();
  const graceMs = Math.max(0, input.graceMs ?? DEFAULT_STALE_EMPTY_SESSION_GRACE_MS);
  const cutoffMs = now - graceMs;
  const hasPiRows = piHistoryRowsTableExists(input.db);
  const candidates = selectStaleEmptyCandidates(input.db, cutoffMs, hasPiRows);
  if (candidates.length === 0) {
    return { status: 'swept', scanned: 0, archived: 0, archivedSessionIds: [] };
  }

  const exclusions = await buildSweepExclusions(input, candidates);
  const archivedSessionIds = await archiveEligibleCandidates({
    input,
    candidates,
    exclusions,
    cutoffMs,
    nowMs: now,
    hasPiRows,
  });

  return {
    status: 'swept',
    scanned: candidates.length,
    archived: archivedSessionIds.length,
    archivedSessionIds,
  };
}

async function buildSweepExclusions(
  input: SweepStaleEmptyRootSessionsInput,
  candidates: readonly SessionStorageRow[],
): Promise<SweepExclusions> {
  const internalRootIds = new Set(
    listInternalDefaultRootIds(input.db, input.agentInternalWorkspaceDir),
  );
  const pinnedIds = await resolvePinnedSessionIds(input);
  const pointed = await resolvePointedAgentRootIds(input.db, input.rootAgents, candidates);
  return {
    internalRootIds,
    pinnedIds,
    pointedRootIds: pointed.ids,
    unreadableAgents: pointed.unreadableAgents,
  };
}

async function archiveEligibleCandidates(params: {
  readonly input: SweepStaleEmptyRootSessionsInput;
  readonly candidates: readonly SessionStorageRow[];
  readonly exclusions: SweepExclusions;
  readonly cutoffMs: number;
  readonly nowMs: number;
  readonly hasPiRows: boolean;
}): Promise<readonly string[]> {
  const archivedSessionIds: string[] = [];
  for (const row of params.candidates) {
    const record = decodeCandidateSafely(row);
    if (!record || shouldSkipCandidate(record, params.exclusions)) continue;
    if (await hasPersistedDiskHistory(params.input.historyLocations, record)) continue;

    const latestPinnedIds = params.input.pinnedSessionIds
      ? await resolvePinnedSessionIds(params.input)
      : params.exclusions.pinnedIds;
    if (latestPinnedIds.has(record.sessionId)) continue;

    const archived = archiveCandidateIfStillStale({
      db: params.input.db,
      sessionId: record.sessionId,
      cutoffMs: params.cutoffMs,
      nowMs: params.nowMs,
      hasPiRows: params.hasPiRows,
      exclusions: { ...params.exclusions, pinnedIds: latestPinnedIds },
    });
    if (archived) archivedSessionIds.push(record.sessionId);
  }
  return archivedSessionIds;
}

function shouldSkipCandidate(record: SessionRecord, exclusions: SweepExclusions): boolean {
  if (!isEligibleDecodedEmptySession(record)) return true;
  if (exclusions.internalRootIds.has(record.sessionId)) return true;
  if (exclusions.pinnedIds.has(record.sessionId)) return true;
  return isPointedOrUnverifiedRoot(record, exclusions);
}

function isPointedOrUnverifiedRoot(record: SessionRecord, exclusions: SweepExclusions): boolean {
  if (record.sessionType !== 'root') return false;
  return (
    exclusions.pointedRootIds.has(record.sessionId) ||
    exclusions.unreadableAgents.has(record.agentName)
  );
}

function reportSummary(
  input: SweepStaleEmptyRootSessionsInput,
  outcome: StaleEmptySessionSweepOutcome,
): StaleEmptySessionSweepOutcome {
  try {
    input.diagnostics?.reportSummary(outcome);
  } catch {
    // Diagnostics must never fail startup readiness.
  }
  return outcome;
}

function reportSweepFailure(
  input: SweepStaleEmptyRootSessionsInput,
  error: unknown,
): StaleEmptySessionSweepOutcome {
  const message = error instanceof Error ? error.message : String(error);
  try {
    input.diagnostics?.reportFailure(message);
  } catch {
    // Diagnostics must never fail startup readiness.
  }
  return { status: 'failed', error: message };
}

function selectStaleEmptyCandidates(
  db: AppDb,
  cutoffMs: number,
  hasPiRows: boolean,
): SessionStorageRow[] {
  return db
    .select()
    .from(sessions)
    .where(staleEmptySessionRowPredicate(db, cutoffMs, hasPiRows))
    .orderBy(asc(sessions.sessionId))
    .all();
}

function staleEmptySessionRowPredicate(
  db: AppDb,
  cutoffMs: number,
  hasPiRows: boolean,
  sessionId?: string,
): SQL {
  const isolatedSessionIds = [
    sql<string>`'qq-queue/' || ${sessions.sessionId}`,
    sql<string>`'channel-queue/' || ${sessions.sessionId}`,
  ];
  return (
    and(
      sessionId === undefined ? undefined : eq(sessions.sessionId, sessionId),
      eq(sessions.columnarVersion, 3),
      isNull(sessions.parentSessionId),
      eq(sessions.sessionKind, 'conversation'),
      inArray(sessions.sessionType, ['root', 'branch']),
      eq(sessions.archived, 0),
      eq(sessions.visibility, 'visible'),
      or(isNull(sessions.purpose), sql`trim(${sessions.purpose}) = ''`),
      isNull(sessions.originCronId),
      or(isNull(sessions.title), sql`trim(${sessions.title}) = ''`),
      isNotNull(sessions.status),
      ne(sessions.status, 'started'),
      lte(sessions.updatedAtMs, cutoffMs),
      or(isNull(sessions.createdAtMs), lte(sessions.createdAtMs, cutoffMs)),
      noBlockingExecutionOrMessagesPredicate(db, isolatedSessionIds, hasPiRows),
    ) ?? sql`1 = 1`
  );
}

function noBlockingExecutionOrMessagesPredicate(
  db: AppDb,
  isolatedSessionIds: readonly SQL<string>[],
  hasPiRows: boolean,
): SQL | undefined {
  return and(
    notExists(
      db
        .select({ sessionId: sessionLocks.sessionId })
        .from(sessionLocks)
        .where(eq(sessionLocks.sessionId, sessions.sessionId)),
    ),
    notExists(
      db
        .select({ turnId: turnIngress.turnId })
        .from(turnIngress)
        .where(
          and(eq(turnIngress.sessionId, sessions.sessionId), eq(turnIngress.status, 'accepted')),
        ),
    ),
    notExists(
      db
        .select({ id: queueItems.id })
        .from(queueItems)
        .where(
          or(
            eq(queueItems.sessionId, sessions.sessionId),
            ...isolatedSessionIds.map((isolated) => eq(queueItems.sessionId, isolated)),
          ),
        ),
    ),
    notExists(
      db
        .select({ sessionId: legacyQueues.sessionId })
        .from(legacyQueues)
        .where(
          and(
            or(
              eq(legacyQueues.sessionId, sessions.sessionId),
              ...isolatedSessionIds.map((isolated) => eq(legacyQueues.sessionId, isolated)),
            ),
            sql`trim(${legacyQueues.itemsJson}) NOT IN ('', '[]')`,
          ),
        ),
    ),
    notExists(
      db
        .select({ sideSessionId: sessionSideChats.sideSessionId })
        .from(sessionSideChats)
        .where(
          or(
            eq(sessionSideChats.sideSessionId, sessions.sessionId),
            eq(sessionSideChats.mainSessionId, sessions.sessionId),
          ),
        ),
    ),
    notExists(
      db
        .select({ id: messageRows.id })
        .from(messageRows)
        .where(eq(messageRows.sessionId, sessions.sessionId)),
    ),
    notExists(
      db
        .select({ sessionId: legacyMessages.sessionId })
        .from(legacyMessages)
        .where(eq(legacyMessages.sessionId, sessions.sessionId)),
    ),
    hasPiRows
      ? notExists(
          db
            .select({ id: legacyPiHistoryRows.id })
            .from(legacyPiHistoryRows)
            .where(eq(legacyPiHistoryRows.sessionId, sessions.sessionId)),
        )
      : undefined,
  );
}

function decodeCandidateSafely(row: SessionStorageRow): SessionRecord | undefined {
  try {
    return decodeSessionRow(row);
  } catch {
    return undefined;
  }
}

function isEligibleDecodedEmptySession(record: SessionRecord): boolean {
  return (
    isEligibleTopLevelConversation(record) &&
    isUnnamedDefaultTitle(record) &&
    hasNoSpecialSessionBindings(record)
  );
}

function isEligibleTopLevelConversation(record: SessionRecord): boolean {
  const isTopLevelType = record.sessionType === 'root' || record.sessionType === 'branch';
  return (
    record.parentSessionId === null &&
    record.sessionKind === 'conversation' &&
    isTopLevelType &&
    !record.archived &&
    (record.visibility ?? 'visible') === 'visible' &&
    record.status !== 'started'
  );
}

function isUnnamedDefaultTitle(record: SessionRecord): boolean {
  return (record.title ?? '').trim() === '' && record.titleSource === 'default';
}

function hasNoSpecialSessionBindings(record: SessionRecord): boolean {
  return (
    !record.purpose?.trim() &&
    !record.originCronId &&
    !record.sideChatOrigin &&
    !record.miniAppOrigin &&
    !record.interactionMode
  );
}

async function resolvePinnedSessionIds(
  input: Pick<SweepStaleEmptyRootSessionsInput, 'pinnedSessionIds'>,
): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  if (input.pinnedSessionIds) {
    for (const id of await input.pinnedSessionIds()) {
      const trimmed = id.trim();
      if (trimmed) ids.add(trimmed);
    }
  }
  return ids;
}

async function resolvePointedAgentRootIds(
  db: AppDb,
  rootAgents: Pick<RootAgentPort, 'get'> | undefined,
  candidates: readonly SessionStorageRow[],
): Promise<{
  readonly ids: ReadonlySet<string>;
  readonly unreadableAgents: ReadonlySet<string>;
}> {
  const ids = readAgentTablePointedRootIds(db);
  const unreadableAgents = new Set<string>();
  if (!rootAgents) return { ids, unreadableAgents };

  for (const agentName of collectRootCandidateAgentNames(candidates)) {
    try {
      const agent = await rootAgents.get(agentName);
      if (agent?.rootSessionId) ids.add(agent.rootSessionId);
    } catch {
      unreadableAgents.add(agentName);
    }
  }
  return { ids, unreadableAgents };
}

function collectRootCandidateAgentNames(candidates: readonly SessionStorageRow[]): Set<string> {
  const names = new Set<string>();
  for (const row of candidates) {
    const name = row.agentName?.trim();
    if (row.sessionType === 'root' && name) names.add(name);
  }
  return names;
}

function readAgentTablePointedRootIds(db: AppDb): Set<string> {
  const ids = new Set<string>();
  try {
    const rows = db
      .select({
        mainSessionId: agents.mainSessionId,
        legacyHistorySessionId: agents.legacyHistorySessionId,
      })
      .from(agents)
      .all();
    for (const row of rows) {
      if (row.mainSessionId?.trim()) ids.add(row.mainSessionId.trim());
      if (row.legacyHistorySessionId?.trim()) ids.add(row.legacyHistorySessionId.trim());
    }
  } catch (error) {
    if (!isMissingTableError(error, AGENTS_TABLE)) throw error;
  }
  return ids;
}

async function hasPersistedDiskHistory(
  historyLocations: Pick<SessionHistoryLocationResolver, 'inspect'>,
  record: SessionRecord,
): Promise<boolean> {
  try {
    const paths = await historyLocations.inspect(record);
    const filesToCheck = [
      paths.messages,
      ...LEGACY_SESSION_DIR_HISTORY_FILES.map((name) => join(paths.sessionDir, name)),
    ];
    for (const filePath of filesToCheck) {
      if (await fileHasContentOrUnexpectedShape(filePath)) return true;
    }
    return await directoryHasEntriesOrUnexpectedError(paths.snapshots);
  } catch {
    // Fail closed if history paths cannot be safely inspected.
    return true;
  }
}

async function fileHasContentOrUnexpectedShape(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return !info.isFile() || info.isSymbolicLink() || info.size > 0;
  } catch (error) {
    return !hasErrnoCode(error, 'ENOENT');
  }
}

async function directoryHasEntriesOrUnexpectedError(path: string): Promise<boolean> {
  try {
    const entries = await readdir(path);
    return entries.length > 0;
  } catch (error) {
    return !hasErrnoCode(error, 'ENOENT');
  }
}

function archiveCandidateIfStillStale(input: {
  readonly db: AppDb;
  readonly sessionId: string;
  readonly cutoffMs: number;
  readonly nowMs: number;
  readonly hasPiRows: boolean;
  readonly exclusions: SweepExclusions;
}): boolean {
  return input.db.transaction(
    (tx) => {
      const freshRow = tx
        .select()
        .from(sessions)
        .where(staleEmptySessionRowPredicate(tx, input.cutoffMs, input.hasPiRows, input.sessionId))
        .get();
      if (!freshRow || isTransactionallyExcluded(tx, freshRow, input.exclusions)) return false;

      const current = decodeCandidateSafely(freshRow);
      if (!current || !isEligibleDecodedEmptySession(current)) return false;

      const archivedRecord = withoutRootAppMode(
        applySessionUpdate(
          current,
          {
            archived: true,
            visibility: 'hidden',
            staleEmptyHidden: true,
            updatedAtMs: current.updatedAtMs,
          },
          input.nowMs,
        ),
      );
      const encoded = encodeSessionRow(archivedRecord, {
        preservedRecordJson: freshRow.recordJson,
        projectId: freshRow.projectId,
      });
      tx.update(sessions).set(encoded).where(eq(sessions.sessionId, current.sessionId)).run();
      writeSessionSearchDocument(tx, archivedRecord);
      return true;
    },
    { behavior: 'immediate' },
  );
}

function isTransactionallyExcluded(
  tx: AppDb,
  row: SessionStorageRow,
  exclusions: SweepExclusions,
): boolean {
  const id = row.sessionId;
  if (exclusions.internalRootIds.has(id) || exclusions.pinnedIds.has(id)) return true;
  if (row.sessionType !== 'root') return false;
  return exclusions.pointedRootIds.has(id) || readAgentTablePointedRootIds(tx).has(id);
}

function piHistoryRowsTableExists(db: AppDb): boolean {
  try {
    db.select({ id: legacyPiHistoryRows.id }).from(legacyPiHistoryRows).limit(1).get();
    return true;
  } catch (error) {
    if (isMissingTableError(error, PI_HISTORY_ROWS_TABLE)) return false;
    throw error;
  }
}

function isMissingTableError(error: unknown, tableName: string): boolean {
  return error instanceof Error && error.message === `no such table: ${tableName}`;
}

export function hasErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === code;
}
