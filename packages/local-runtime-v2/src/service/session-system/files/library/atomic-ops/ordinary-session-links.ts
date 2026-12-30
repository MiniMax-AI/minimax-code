import { and, eq } from 'drizzle-orm';
import type { AppDb } from '../../../../../infra/db/client.js';
import type { BunnyDb, BunnyTx } from '../../../../../infra/db/bunny-store.js';
import {
  bunnyAssignmentTasks,
  bunnySpaceSessions,
} from '../../../../../infra/db/schema/bunny-store.js';
import { sessions, sessionSideChats } from '../../../../../infra/db/schema/sessions.js';
import {
  appendSpaceLedger,
  SPACE_LEDGER_COORDINATOR_ACTOR,
  type BunnySpaceLedgerActor,
  type SpaceLedgerEntry,
} from './space-ledger.js';
import { codedCatalogError } from '../errors.js';

type SessionRow = typeof sessions.$inferSelect;

function isHiddenBuiltinRoot(session: SessionRow): boolean {
  return (
    (session.sessionType === 'root' && session.visibility === 'hidden') ||
    session.purpose === 'bunny-initialized'
  );
}

function assertNotSideChatOrHidden(db: AppDb, session: SessionRow): void {
  const sideChat = db
    .select({ id: sessionSideChats.sideSessionId })
    .from(sessionSideChats)
    .where(eq(sessionSideChats.sideSessionId, session.sessionId))
    .get();
  if (sideChat) {
    throw codedCatalogError(
      'SideChat sessions cannot be linked to an item',
      400,
      'SESSION_IS_SIDECHAT',
      { sessionId: session.sessionId },
    );
  }
  if (session.visibility === 'hidden' || session.sessionKind !== 'conversation') {
    throw codedCatalogError(
      'Hidden or non-conversation sessions cannot be linked to an item',
      400,
      'SESSION_NOT_VISIBLE_CONVERSATION',
      { sessionId: session.sessionId },
    );
  }
}

/**
 * Validates that `sessionId` is a local visible ordinary conversation eligible for space linking.
 * Both unarchived and archived visible ordinary conversations are accepted.
 */
export function assertLinkableOrdinarySession(
  db: AppDb,
  bunnyDb: BunnyDb,
  sessionId: string,
  rootAgents: readonly string[],
): SessionRow {
  const session = db
    .select()
    .from(sessions)
    .where(and(eq(sessions.sessionId, sessionId), eq(sessions.columnarVersion, 3)))
    .get();
  if (!session) {
    throw codedCatalogError(`Session not found: ${sessionId}`, 404, 'SESSION_NOT_FOUND', {
      sessionId,
    });
  }
  const task = bunnyDb
    .select({ taskId: bunnyAssignmentTasks.taskId })
    .from(bunnyAssignmentTasks)
    .where(eq(bunnyAssignmentTasks.sessionId, sessionId))
    .get();
  if (task) {
    throw codedCatalogError(
      `Session ${sessionId} is a dispatched task; use bunny_task_space_move_task instead`,
      400,
      'SESSION_IS_ASSIGNMENT_TASK',
      { sessionId },
    );
  }
  if (
    (session.agentName !== null && rootAgents.includes(session.agentName)) ||
    isHiddenBuiltinRoot(session)
  ) {
    throw codedCatalogError(
      'Coordinator or built-in hidden root sessions cannot be linked as ordinary sessions',
      400,
      'SESSION_NOT_ORDINARY_CONVERSATION',
      { sessionId },
    );
  }
  assertNotSideChatOrHidden(db, session);
  return session;
}

export function executeLinkOrdinarySession(input: {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly rootAgents: readonly string[];
  readonly isActiveSpace: (spaceId: string) => boolean;
  readonly touchSpaceRow?: (tx: BunnyDb | BunnyTx, spaceId: string, nowMs: number) => void;
  readonly emitChanged: (entry: SpaceLedgerEntry) => void;
  readonly nowMs: number;
  readonly spaceId: string;
  readonly sessionId: string;
  readonly actor: BunnySpaceLedgerActor;
}) {
  const {
    db,
    bunnyDb,
    rootAgents,
    isActiveSpace,
    touchSpaceRow,
    emitChanged,
    nowMs,
    spaceId,
    sessionId,
    actor,
  } = input;
  const session = assertLinkableOrdinarySession(db, bunnyDb, sessionId, rootAgents);
  const title = session.title?.trim() || undefined;
  const existing = bunnyDb
    .select()
    .from(bunnySpaceSessions)
    .where(eq(bunnySpaceSessions.sessionId, sessionId))
    .get();
  if (existing?.spaceId === spaceId) {
    return { changed: false, spaceId, sessionId };
  }
  const previousActiveSpaceId =
    existing && isActiveSpace(existing.spaceId) ? existing.spaceId : undefined;
  const entries: SpaceLedgerEntry[] = [];
  bunnyDb.transaction((tx) => {
    tx.insert(bunnySpaceSessions)
      .values({ sessionId, spaceId, createdAtMs: nowMs })
      .onConflictDoUpdate({ target: bunnySpaceSessions.sessionId, set: { spaceId } })
      .run();
    if (previousActiveSpaceId) {
      touchSpaceRow?.(tx, previousActiveSpaceId, nowMs);
      entries.push(
        appendSpaceLedger(tx, {
          spaceId: previousActiveSpaceId,
          action: 'session.unlinked',
          actor,
          payload: {
            sessionId,
            ...(title ? { title } : {}),
            movedToSpaceId: spaceId,
          },
          createdAtMs: nowMs,
        }).entry,
      );
    }
    touchSpaceRow?.(tx, spaceId, nowMs);
    entries.push(
      appendSpaceLedger(tx, {
        spaceId,
        action: 'session.linked',
        actor,
        payload: {
          sessionId,
          ...(title ? { title } : {}),
          ...(previousActiveSpaceId ? { previousSpaceId: previousActiveSpaceId } : {}),
        },
        createdAtMs: nowMs,
      }).entry,
    );
  });
  for (const entry of entries) emitChanged(entry);
  return {
    changed: true,
    spaceId,
    sessionId,
    ...(previousActiveSpaceId ? { previousSpaceId: previousActiveSpaceId } : {}),
  };
}

function assertNotAssignmentTaskForUnlink(bunnyDb: BunnyDb, sessionId: string): void {
  const isTask = Boolean(
    bunnyDb
      .select({ taskId: bunnyAssignmentTasks.taskId })
      .from(bunnyAssignmentTasks)
      .where(eq(bunnyAssignmentTasks.sessionId, sessionId))
      .get(),
  );
  if (isTask) {
    throw codedCatalogError(
      `Session ${sessionId} is a dispatched task and cannot be unlinked from its space`,
      400,
      'SESSION_IS_ASSIGNMENT_TASK',
      { sessionId },
    );
  }
}

function assertExpectedSpaceMatch(
  sessionId: string,
  currentActiveSpaceId: string | undefined,
  expectedSpaceId: string | undefined,
): void {
  if (expectedSpaceId && currentActiveSpaceId && currentActiveSpaceId !== expectedSpaceId) {
    throw codedCatalogError(
      `Session ${sessionId} is linked to ${currentActiveSpaceId}, not ${expectedSpaceId}`,
      409,
      'SPACE_LINK_MISMATCH',
      { sessionId, currentSpaceId: currentActiveSpaceId, expectedSpaceId },
    );
  }
}

function readOrdinarySessionTitle(db: AppDb | undefined, sessionId: string): string | undefined {
  if (!db) return undefined;
  return (
    db
      .select({ title: sessions.title })
      .from(sessions)
      .where(eq(sessions.sessionId, sessionId))
      .get()
      ?.title?.trim() || undefined
  );
}

export function executeUnlinkOrdinarySession(input: {
  readonly db?: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly isActiveSpace: (spaceId: string) => boolean;
  readonly requireActiveSpace: (spaceId: string) => void;
  readonly touchSpaceRow?: (tx: BunnyDb | BunnyTx, spaceId: string, nowMs: number) => void;
  readonly emitChanged: (entry: SpaceLedgerEntry) => void;
  readonly nowMs: number;
  readonly sessionId: string;
  readonly expectedSpaceId?: string;
  readonly actor?: BunnySpaceLedgerActor;
}) {
  const {
    db,
    bunnyDb,
    isActiveSpace,
    requireActiveSpace,
    touchSpaceRow,
    emitChanged,
    nowMs,
    sessionId,
    expectedSpaceId,
  } = input;
  const actor = input.actor ?? SPACE_LEDGER_COORDINATOR_ACTOR;
  if (expectedSpaceId) requireActiveSpace(expectedSpaceId);
  assertNotAssignmentTaskForUnlink(bunnyDb, sessionId);
  const existing = bunnyDb
    .select()
    .from(bunnySpaceSessions)
    .where(eq(bunnySpaceSessions.sessionId, sessionId))
    .get();
  if (!existing) return { unlinked: false, sessionId };
  const currentActiveSpaceId = isActiveSpace(existing.spaceId) ? existing.spaceId : undefined;
  assertExpectedSpaceMatch(sessionId, currentActiveSpaceId, expectedSpaceId);
  const title = currentActiveSpaceId ? readOrdinarySessionTitle(db, sessionId) : undefined;
  let ledgerEntry: SpaceLedgerEntry | undefined;
  bunnyDb.transaction((tx) => {
    tx.delete(bunnySpaceSessions).where(eq(bunnySpaceSessions.sessionId, sessionId)).run();
    if (currentActiveSpaceId) {
      touchSpaceRow?.(tx, currentActiveSpaceId, nowMs);
      ledgerEntry = appendSpaceLedger(tx, {
        spaceId: currentActiveSpaceId,
        action: 'session.unlinked',
        actor,
        payload: {
          sessionId,
          ...(title ? { title } : {}),
        },
        createdAtMs: nowMs,
      }).entry;
    }
  });
  if (ledgerEntry) emitChanged(ledgerEntry);
  return {
    unlinked: Boolean(currentActiveSpaceId),
    sessionId,
    ...(currentActiveSpaceId ? { previousSpaceId: currentActiveSpaceId } : {}),
  };
}
