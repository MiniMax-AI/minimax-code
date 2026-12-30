import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import type { AppDb } from '../../../../../infra/db/client.js';
import type { BunnyDb, BunnyTx } from '../../../../../infra/db/bunny-store.js';
import {
  clearPendingTaskDirectoryMoves,
  collectSessionsSharingTaskDirectory,
  commitRelocatedTaskCompletions,
  tryRealpathSync,
  readPendingTaskDirectoryMoves,
  recordPendingTaskDirectoryMove,
  runUndoStack,
  type UndoAction,
} from './task-relocation-pending.js';
import type { KeyedOperationQueue } from '../../../../../infra/util/keyed-operation-queue.js';
import {
  bunnyAssignmentTasks,
  bunnySpaceSessions,
} from '../../../../../infra/db/schema/bunny-store.js';
import { sessionAssets } from '../../../../../infra/db/schema/messages.js';
import { sessionFileSyncs } from '../../../../../infra/db/schema/session-file-sync.js';
import { sessions } from '../../../../../infra/db/schema/sessions.js';
import {
  assertLinkableOrdinarySession,
  executeLinkOrdinarySession,
  executeUnlinkOrdinarySession,
} from './ordinary-session-links.js';
import {
  markAssetIndexCurrent,
  reconcileForkDisplayAssets,
  type ForkAssetProjection,
} from '../../repo/fork-copy-projection.js';
import { isAssignedByBunny } from '../../../assignment-tasks/repo/assigned-by-bunny.js';
import { isRemoteAssignment } from '../../../assignment-tasks/repo/contract.js';
import { ArtifactCatalogError, codedCatalogError } from '../errors.js';
import { SPACE_ARTIFACTS_DIR, resolveSpaceDirectory } from '../space-directory.js';
import {
  appendSpaceLedger,
  relocatePathPrefix,
  SPACE_LEDGER_COORDINATOR_ACTOR,
  type BunnySpaceLedgerActor,
  type SpaceLedgerEntry,
} from './space-ledger.js';

type SessionRow = typeof sessions.$inferSelect;

export function readOpenDispatchedTaskIdsInSpace(bunnyDb: BunnyDb, spaceId: string): string[] {
  const linkedIds = bunnyDb
    .select({ sessionId: bunnySpaceSessions.sessionId })
    .from(bunnySpaceSessions)
    .where(eq(bunnySpaceSessions.spaceId, spaceId))
    .all()
    .map((row) => row.sessionId);
  if (linkedIds.length === 0) return [];
  return bunnyDb
    .select({
      sessionId: bunnyAssignmentTasks.sessionId,
      completionState: bunnyAssignmentTasks.completionState,
    })
    .from(bunnyAssignmentTasks)
    .where(inArray(bunnyAssignmentTasks.sessionId, linkedIds))
    .all()
    .filter((row) => row.completionState === null)
    .map((row) => row.sessionId);
}

export { codedCatalogError };

export { assertLinkableOrdinarySession };

export interface TaskMoveCandidate {
  readonly sessionId: string;
  readonly sourceSpaceId: string;
  readonly session: SessionRow | undefined;
  readonly title?: string;
  /** Direct child folder under `spaces/<source>/artifacts/` when the task owns a physical space folder. */
  readonly oldTaskDir?: string;
}

async function tryRealpathAsync(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch {
    return undefined;
  }
}

function directArtifactsChild(
  workspaceDir: string,
  artifactsDir: string,
  canonicalArtifactsDir: string,
): string | undefined {
  const rel = path.relative(artifactsDir, workspaceDir);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  const entry = rel.split(/[\\/]/u)[0];
  return entry ? path.join(canonicalArtifactsDir, entry) : undefined;
}

export { tryRealpathSync };

export type RealpathResolver = (target: string) => string | undefined;

export function resolveOwnedTaskDirectory(
  workspaceDir: string,
  sourceArtifactsDir: string,
  resolveRealpath: RealpathResolver = tryRealpathSync,
): string | undefined {
  if (!workspaceDir) return undefined;
  const direct = directArtifactsChild(workspaceDir, sourceArtifactsDir, sourceArtifactsDir);
  if (direct) return direct;
  const realWorkspace = resolveRealpath(workspaceDir);
  const realArtifacts = resolveRealpath(sourceArtifactsDir);
  if (!realWorkspace || !realArtifacts) return undefined;
  return directArtifactsChild(realWorkspace, realArtifacts, sourceArtifactsDir);
}

function extractRemoteTaskTitle(executorViewJson: string | null | undefined): string | undefined {
  if (!executorViewJson) return undefined;
  try {
    const parsed = JSON.parse(executorViewJson) as {
      title?: unknown;
      session?: { title?: unknown };
    };
    const raw = typeof parsed.title === 'string' ? parsed.title : parsed.session?.title;
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

function requireDispatchedTaskSession(db: AppDb, bunnyDb: BunnyDb, sessionId: string) {
  const task = bunnyDb
    .select()
    .from(bunnyAssignmentTasks)
    .where(eq(bunnyAssignmentTasks.sessionId, sessionId))
    .get();
  // SSH tasks only move coordinator-owned links; their workspace belongs to the executor.
  if (task && isRemoteAssignment(task)) {
    return {
      session: undefined,
      title: extractRemoteTaskTitle(task.executorViewJson),
    };
  }
  const session = db
    .select()
    .from(sessions)
    .where(and(eq(sessions.sessionId, sessionId), eq(sessions.columnarVersion, 3)))
    .get();
  if (!task && session) {
    throw codedCatalogError(
      `Session ${sessionId} is an ordinary conversation; use bunny_task_space_link_session instead`,
      400,
      'SESSION_NOT_ASSIGNMENT_TASK',
      { sessionId },
    );
  }
  if (!task || !session) {
    throw codedCatalogError(`Task session not found: ${sessionId}`, 404, 'SESSION_NOT_FOUND', {
      sessionId,
    });
  }
  return {
    session,
    title: session.title?.trim() || undefined,
  };
}

export function isTaskTurnRunning(
  session: Pick<SessionRow, 'sessionId' | 'status'>,
  isSessionTurnActive?: (sessionId: string) => boolean,
): boolean {
  return (
    isSessionTurnActive?.(session.sessionId) === true ||
    session.status === 'started' ||
    session.status === 'running'
  );
}

export const MAX_FREE_ENTRY_COPIES = 999;

function resolveEntryExtension(name: string, explicitExt?: string): string {
  if (explicitExt !== undefined) {
    return name.endsWith(explicitExt) ? explicitExt : '';
  }
  return path.extname(name);
}

export function formatFreeEntryName(name: string, copy: number, explicitExt?: string): string {
  if (copy === 0) return name;
  const ext = resolveEntryExtension(name, explicitExt);
  const stem = ext ? name.slice(0, name.length - ext.length) : name;
  return `${stem} (${copy})${ext}`;
}

function freeEntryNameTooLongError(copy: number): ArtifactCatalogError {
  return new ArtifactCatalogError(
    copy === 0
      ? 'File name is too long for the file system'
      : `File name is too long to add the " (${copy})" that a same-name import needs`,
  );
}

export async function writeUnderFreeName(directory: string, name: string, data: Buffer) {
  for (let copy = 0; copy <= MAX_FREE_ENTRY_COPIES; copy += 1) {
    const candidate = formatFreeEntryName(name, copy);
    const filePath = path.join(directory, candidate);
    try {
      await writeFile(filePath, data, { flag: 'wx' });
      return { name: candidate, filePath };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENAMETOOLONG') throw freeEntryNameTooLongError(copy);
      if (code !== 'EEXIST') throw error;
    }
  }
  throw new ArtifactCatalogError('Too many files with this name', 409);
}

export async function runLockedLinkOrdinarySession(input: {
  readonly spaceWrites: KeyedOperationQueue;
  readonly rawSessionSpace: (sessionId: string) => string | undefined;
  readonly requireSpace: (spaceId: string) => void;
  readonly onLinked: (sessionId: string) => void;
  readonly touchSpaceRow?: (tx: BunnyDb | BunnyTx, spaceId: string, nowMs: number) => void;
  readonly mirrorSpaces?: (spaceIds: readonly string[]) => Promise<void>;
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly rootAgents: readonly string[];
  readonly isActiveSpace: (spaceId: string) => boolean;
  readonly emitChanged: (entry: SpaceLedgerEntry) => void;
  readonly nowMs: () => number;
  readonly spaceId: string;
  readonly sessionId: string;
  readonly actor: BunnySpaceLedgerActor;
}) {
  const targetId = input.spaceId.trim();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const prevId = input.rawSessionSpace(input.sessionId);
    const lockKeys = new Set<string>(targetId ? [targetId] : []);
    if (prevId) lockKeys.add(prevId);
    const outcome = await input.spaceWrites.runMany(lockKeys, async () => {
      const latestPrev = input.rawSessionSpace(input.sessionId);
      if (latestPrev && !lockKeys.has(latestPrev)) return { retry: true as const };
      input.requireSpace(targetId);
      const result = executeLinkOrdinarySession({
        db: input.db,
        bunnyDb: input.bunnyDb,
        rootAgents: input.rootAgents,
        isActiveSpace: input.isActiveSpace,
        touchSpaceRow: input.touchSpaceRow,
        emitChanged: input.emitChanged,
        nowMs: input.nowMs(),
        spaceId: targetId,
        sessionId: input.sessionId,
        actor: input.actor,
      });
      if (result.changed) {
        await input.mirrorSpaces?.([
          targetId,
          ...(result.previousSpaceId ? [result.previousSpaceId] : []),
        ]);
      }
      input.onLinked(input.sessionId);
      return { retry: false as const, result };
    });
    if (!outcome.retry) return outcome.result;
  }
  throw codedCatalogError(
    'Concurrent session link contention; retry',
    409,
    'SPACE_LINK_CONTENTION',
  );
}

export async function runLockedUnlinkOrdinarySession(input: {
  readonly spaceWrites: KeyedOperationQueue;
  readonly rawSessionSpace: (sessionId: string) => string | undefined;
  readonly requireSpace: (spaceId: string) => void;
  readonly onUnlinked: (sessionId: string) => void;
  readonly touchSpaceRow?: (tx: BunnyDb | BunnyTx, spaceId: string, nowMs: number) => void;
  readonly mirrorSpaces?: (spaceIds: readonly string[]) => Promise<void>;
  readonly db?: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly isActiveSpace: (spaceId: string) => boolean;
  readonly emitChanged: (entry: SpaceLedgerEntry) => void;
  readonly nowMs: () => number;
  readonly sessionId: string;
  readonly expectedSpaceId?: string;
  readonly actor?: BunnySpaceLedgerActor;
}) {
  const expectedTrimmed = input.expectedSpaceId?.trim();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const prevId = input.rawSessionSpace(input.sessionId);
    const lockKeys = new Set<string>();
    if (expectedTrimmed) lockKeys.add(expectedTrimmed);
    if (prevId) lockKeys.add(prevId);
    const outcome = await input.spaceWrites.runMany(lockKeys, async () => {
      const latestPrev = input.rawSessionSpace(input.sessionId);
      if (latestPrev && !lockKeys.has(latestPrev)) return { retry: true as const };
      const result = executeUnlinkOrdinarySession({
        db: input.db,
        bunnyDb: input.bunnyDb,
        isActiveSpace: input.isActiveSpace,
        requireActiveSpace: input.requireSpace,
        touchSpaceRow: input.touchSpaceRow,
        emitChanged: input.emitChanged,
        nowMs: input.nowMs(),
        sessionId: input.sessionId,
        expectedSpaceId: expectedTrimmed,
        actor: input.actor,
      });
      if (result.unlinked && result.previousSpaceId) {
        await input.mirrorSpaces?.([result.previousSpaceId]);
      }
      input.onUnlinked(input.sessionId);
      return { retry: false as const, result };
    });
    if (!outcome.retry) return outcome.result;
  }
  throw codedCatalogError(
    'Concurrent session unlink contention; retry',
    409,
    'SPACE_LINK_CONTENTION',
  );
}

function isRenameTargetCollision(code: string | undefined): boolean {
  return code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR';
}

export { clearPendingTaskDirectoryMoves, readPendingTaskDirectoryMoves };

export async function renameToFreeEntry(
  sourcePath: string,
  parentDir: string,
  baseName: string,
  extOrOptions?:
    | string
    | {
        readonly explicitExt?: string;
        readonly beforeRename?: (candidatePath: string) => void;
      },
): Promise<string> {
  const explicitExt = typeof extOrOptions === 'string' ? extOrOptions : extOrOptions?.explicitExt;
  const beforeRename = typeof extOrOptions === 'object' ? extOrOptions?.beforeRename : undefined;
  for (let copy = 0; copy <= MAX_FREE_ENTRY_COPIES; copy += 1) {
    const candidate = path.join(parentDir, formatFreeEntryName(baseName, copy, explicitExt));
    if (existsSync(candidate)) continue;
    if (!existsSync(sourcePath)) return candidate;
    try {
      beforeRename?.(candidate);
      await rename(sourcePath, candidate);
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENAMETOOLONG') throw freeEntryNameTooLongError(copy);
      if (!isRenameTargetCollision(code)) throw error;
    }
  }
  throw codedCatalogError('Too many files with this name', 409, 'ENTRY_CONFLICT');
}

export function inspectDispatchedTaskForMove(input: {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly dataDir: string;
  readonly sessionId: string;
  readonly activeSpaceIds: ReadonlySet<string>;
  readonly targetSpaceId?: string;
  readonly isSessionTurnActive?: (sessionId: string) => boolean;
}): TaskMoveCandidate {
  const { db, bunnyDb, dataDir, sessionId, activeSpaceIds, targetSpaceId, isSessionTurnActive } =
    input;
  const { session, title } = requireDispatchedTaskSession(db, bunnyDb, sessionId);
  const sourceSpaceId = requireActiveTaskSpaceId(bunnyDb, sessionId, activeSpaceIds);
  if (!session || targetSpaceId === sourceSpaceId) {
    return {
      sessionId,
      sourceSpaceId,
      session,
      ...(title ? { title } : {}),
    };
  }
  const sourceArtifactsDir = path.join(
    resolveSpaceDirectory(dataDir, sourceSpaceId),
    SPACE_ARTIFACTS_DIR,
  );
  const oldTaskDir = resolveOwnedTaskDirectory(session.workspaceDir ?? '', sourceArtifactsDir);
  if (oldTaskDir) {
    assertOwnedTaskDirectoryIdle({
      db,
      sessionId,
      oldTaskDir,
      spaceId: sourceSpaceId,
      isSessionTurnActive,
    });
  }
  return {
    sessionId,
    sourceSpaceId,
    session,
    ...(title ? { title } : {}),
    ...(oldTaskDir ? { oldTaskDir } : {}),
  };
}

export function collectMoveTaskLockKeys(
  targetTrimmed: string,
  sessionIds: readonly string[],
  rawSessionSpace: (sessionId: string) => string | undefined,
): Set<string> {
  const lockKeys = new Set<string>(targetTrimmed ? [targetTrimmed] : []);
  for (const rawSid of sessionIds) {
    const trimmedSid = typeof rawSid === 'string' ? rawSid.trim() : '';
    if (!trimmedSid) continue;
    const sourceSpaceId = rawSessionSpace(trimmedSid);
    if (sourceSpaceId) lockKeys.add(sourceSpaceId);
  }
  return lockKeys;
}

function trimNonEmptyId(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isFromSpaceAllowed(
  fromSpaceId: string,
  targetSpaceId: string,
  activeSpaceIds: ReadonlySet<string>,
): boolean {
  if (!fromSpaceId) return true;
  return fromSpaceId !== targetSpaceId && activeSpaceIds.has(fromSpaceId);
}

function normalizeMovePrecheckIds(input: {
  readonly sessionId: string | undefined;
  readonly fromSpaceId?: string;
  readonly targetSpaceId: string | undefined;
  readonly activeSpaceIds: ReadonlySet<string>;
}): { sessionId: string; fromSpaceId?: string; targetSpaceId: string } | undefined {
  const sessionId = trimNonEmptyId(input.sessionId);
  const fromSpaceId = trimNonEmptyId(input.fromSpaceId);
  const targetSpaceId = trimNonEmptyId(input.targetSpaceId);
  if (!sessionId || !input.activeSpaceIds.has(targetSpaceId)) return undefined;
  if (!isFromSpaceAllowed(fromSpaceId, targetSpaceId, input.activeSpaceIds)) return undefined;
  return { sessionId, ...(fromSpaceId ? { fromSpaceId } : {}), targetSpaceId };
}

export function canMoveDispatchedTask(input: {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly dataDir: string;
  readonly sessionId: string | undefined;
  readonly fromSpaceId?: string;
  readonly targetSpaceId: string | undefined;
  readonly activeSpaceIds: ReadonlySet<string>;
  readonly isSessionTurnActive?: (sessionId: string) => boolean;
}): boolean {
  const ids = normalizeMovePrecheckIds(input);
  if (!ids) return false;
  try {
    const assigned = input.bunnyDb
      .select({ assignerAgentName: bunnyAssignmentTasks.assignerAgentName })
      .from(bunnyAssignmentTasks)
      .where(eq(bunnyAssignmentTasks.sessionId, ids.sessionId))
      .get();
    if (!isAssignedByBunny(assigned)) return false;
    const inspected = inspectDispatchedTaskForMove({
      db: input.db,
      bunnyDb: input.bunnyDb,
      dataDir: input.dataDir,
      sessionId: ids.sessionId,
      activeSpaceIds: input.activeSpaceIds,
      targetSpaceId: ids.targetSpaceId,
      isSessionTurnActive: input.isSessionTurnActive,
    });
    return ids.fromSpaceId
      ? inspected.sourceSpaceId === ids.fromSpaceId
      : inspected.sourceSpaceId !== ids.targetSpaceId;
  } catch {
    return false;
  }
}

function requireActiveTaskSpaceId(
  bunnyDb: BunnyDb,
  sessionId: string,
  activeSpaceIds: ReadonlySet<string>,
): string {
  const link = bunnyDb
    .select()
    .from(bunnySpaceSessions)
    .where(eq(bunnySpaceSessions.sessionId, sessionId))
    .get();
  if (!link || !activeSpaceIds.has(link.spaceId)) {
    throw codedCatalogError(
      `Task ${sessionId} does not belong to an active space`,
      404,
      'SPACE_NOT_FOUND',
      { sessionId },
    );
  }
  return link.spaceId;
}

function assertOwnedTaskDirectoryIdle(input: {
  readonly db: AppDb;
  readonly sessionId: string;
  readonly oldTaskDir: string;
  readonly spaceId: string;
  readonly isSessionTurnActive?: (sessionId: string) => boolean;
}): void {
  const { db, sessionId, oldTaskDir, spaceId, isSessionTurnActive } = input;
  const sharing = collectSessionsSharingTaskDirectory(db, sessionId, oldTaskDir);
  const activeRow = sharing.find((row) => isTaskTurnRunning(row, isSessionTurnActive));
  if (activeRow) {
    throw codedCatalogError(
      `Cannot move workspace-directory task ${sessionId} while its turn (or child session ${activeRow.sessionId}) is active; stop or wait for the current turn to finish first`,
      409,
      'TASK_MOVE_RUNNING_WORKSPACE',
      { sessionId, activeSessionId: activeRow.sessionId, spaceId },
    );
  }
}

function remapJsonStrings(rawJson: string, remap: (value: string) => string): string {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    let mutated = false;
    const visit = (node: unknown): unknown => {
      if (typeof node === 'string') {
        const next = remap(node);
        if (next !== node) mutated = true;
        return next;
      }
      if (Array.isArray(node)) return node.map(visit);
      if (node && typeof node === 'object') {
        return Object.fromEntries(
          Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, visit(v)]),
        );
      }
      return node;
    };
    const updated = visit(parsed);
    return mutated ? JSON.stringify(updated) : rawJson;
  } catch {
    return rawJson;
  }
}

type RebindTransaction = Parameters<Parameters<AppDb['transaction']>[0]>[0];

function rebindSingleSessionPaths(ctx: {
  readonly tx: RebindTransaction;
  readonly targetSid: string;
  readonly remap: (value: string) => string;
  readonly nowMs: number;
  readonly prevWorkspaces: Array<{ sessionId: string; workspaceDir: string }>;
  readonly prevAssetsBySession: Map<string, Array<typeof sessionAssets.$inferSelect>>;
  readonly prevSyncs: Array<{ oldRow: typeof sessionFileSyncs.$inferSelect; newPath: string }>;
}): void {
  const { tx, targetSid, remap, nowMs, prevWorkspaces, prevAssetsBySession, prevSyncs } = ctx;
  const latestSession = tx
    .select({ workspaceDir: sessions.workspaceDir })
    .from(sessions)
    .where(eq(sessions.sessionId, targetSid))
    .get();
  if (latestSession?.workspaceDir) {
    const nextWorkspace = remap(latestSession.workspaceDir);
    if (nextWorkspace !== latestSession.workspaceDir) {
      prevWorkspaces.push({ sessionId: targetSid, workspaceDir: latestSession.workspaceDir });
      tx.update(sessions)
        .set({ workspaceDir: nextWorkspace })
        .where(eq(sessions.sessionId, targetSid))
        .run();
    }
  }
  const assetRows = tx
    .select()
    .from(sessionAssets)
    .where(eq(sessionAssets.sessionId, targetSid))
    .all();
  const outcomes: ForkAssetProjection[] = [];
  for (const row of assetRows) {
    const nextPath = remap(row.path);
    const nextKey = remap(row.assetKey);
    const nextData = remapJsonStrings(row.dataJson, remap);
    if (nextPath !== row.path || nextKey !== row.assetKey || nextData !== row.dataJson) {
      const list = prevAssetsBySession.get(targetSid) ?? [];
      list.push(row);
      prevAssetsBySession.set(targetSid, list);
      outcomes.push({ messageId: row.messageId, assetKey: row.assetKey, targetPath: nextPath });
      tx.update(sessionAssets)
        .set({ path: nextPath, assetKey: nextKey, dataJson: nextData, updatedAtMs: nowMs })
        .where(eq(sessionAssets.id, row.id))
        .run();
    }
  }
  if (outcomes.length > 0) {
    reconcileForkDisplayAssets(tx, targetSid, outcomes);
    markAssetIndexCurrent(tx, targetSid, nowMs);
  }
  rebindSingleSessionFileSyncs({ tx, targetSid, remap, nowMs, prevSyncs });
}

function rebindSingleSessionFileSyncs(ctx: {
  readonly tx: RebindTransaction;
  readonly targetSid: string;
  readonly remap: (value: string) => string;
  readonly nowMs: number;
  readonly prevSyncs: Array<{ oldRow: typeof sessionFileSyncs.$inferSelect; newPath: string }>;
}): void {
  const { tx, targetSid, remap, nowMs, prevSyncs } = ctx;
  const syncRows = tx
    .select()
    .from(sessionFileSyncs)
    .where(eq(sessionFileSyncs.sessionId, targetSid))
    .all();
  for (const syncRow of syncRows) {
    const nextSyncPath = remap(syncRow.path);
    if (nextSyncPath === syncRow.path) continue;
    prevSyncs.push({ oldRow: syncRow, newPath: nextSyncPath });
    tx.delete(sessionFileSyncs)
      .where(
        and(eq(sessionFileSyncs.sessionId, targetSid), eq(sessionFileSyncs.path, syncRow.path)),
      )
      .run();
    const nextUpdatedAtMs = Math.max(syncRow.updatedAtMs + 1, nowMs);
    tx.insert(sessionFileSyncs)
      .values({ ...syncRow, path: nextSyncPath, updatedAtMs: nextUpdatedAtMs })
      .onConflictDoUpdate({
        target: [sessionFileSyncs.sessionId, sessionFileSyncs.path],
        set: {
          nodeId: syncRow.nodeId,
          accountId: syncRow.accountId,
          sha256: syncRow.sha256,
          size: syncRow.size,
          mtimeMs: syncRow.mtimeMs,
          drivePath: syncRow.drivePath,
          updatedAtMs: nextUpdatedAtMs,
        },
      })
      .run();
  }
}

export function rebindSessionDatabasePaths(
  db: AppDb,
  sessionId: string,
  remap: (value: string) => string,
  nowOrOptions:
    | number
    | { readonly nowMs: number; readonly additionalSessionIds?: readonly string[] },
): () => void {
  const nowMs = typeof nowOrOptions === 'number' ? nowOrOptions : nowOrOptions.nowMs;
  const additionalSessionIds =
    typeof nowOrOptions === 'number' ? [] : (nowOrOptions.additionalSessionIds ?? []);
  const prevWorkspaces: Array<{ sessionId: string; workspaceDir: string }> = [];
  const prevAssetsBySession = new Map<string, Array<typeof sessionAssets.$inferSelect>>();
  const prevSyncs: Array<{ oldRow: typeof sessionFileSyncs.$inferSelect; newPath: string }> = [];
  db.transaction(
    (tx) => {
      const targetIds = new Set<string>([sessionId, ...additionalSessionIds]);
      for (const row of tx
        .select({ sessionId: sessions.sessionId, workspaceDir: sessions.workspaceDir })
        .from(sessions)
        .all()) {
        if (row.workspaceDir && remap(row.workspaceDir) !== row.workspaceDir) {
          targetIds.add(row.sessionId);
        }
      }
      for (const targetSid of targetIds) {
        rebindSingleSessionPaths({
          tx,
          targetSid,
          remap,
          nowMs,
          prevWorkspaces,
          prevAssetsBySession,
          prevSyncs,
        });
      }
    },
    { behavior: 'immediate' },
  );
  return () => {
    restoreSessionDatabasePaths(db, nowMs, { prevWorkspaces, prevAssetsBySession, prevSyncs });
  };
}

function restoreSessionDatabasePaths(
  db: AppDb,
  nowMs: number,
  saved: {
    readonly prevWorkspaces: readonly {
      readonly sessionId: string;
      readonly workspaceDir: string;
    }[];
    readonly prevAssetsBySession: ReadonlyMap<
      string,
      readonly (typeof sessionAssets.$inferSelect)[]
    >;
    readonly prevSyncs: readonly {
      readonly oldRow: typeof sessionFileSyncs.$inferSelect;
      readonly newPath: string;
    }[];
  },
): void {
  const { prevWorkspaces, prevAssetsBySession, prevSyncs } = saved;
  if (prevWorkspaces.length === 0 && prevAssetsBySession.size === 0 && prevSyncs.length === 0) {
    return;
  }
  db.transaction(
    (tx) => {
      for (const item of prevWorkspaces) {
        tx.update(sessions)
          .set({ workspaceDir: item.workspaceDir })
          .where(eq(sessions.sessionId, item.sessionId))
          .run();
      }
      for (const [targetSid, prevAssets] of prevAssetsBySession) {
        if (prevAssets.length === 0) continue;
        const currentById = new Map(
          tx
            .select({ id: sessionAssets.id, assetKey: sessionAssets.assetKey })
            .from(sessionAssets)
            .where(eq(sessionAssets.sessionId, targetSid))
            .all()
            .map((r) => [r.id, r.assetKey]),
        );
        const undoOutcomes: ForkAssetProjection[] = [];
        for (const old of prevAssets) {
          const curKey = currentById.get(old.id) ?? old.assetKey;
          undoOutcomes.push({ messageId: old.messageId, assetKey: curKey, targetPath: old.path });
          tx.update(sessionAssets)
            .set({
              path: old.path,
              assetKey: old.assetKey,
              dataJson: old.dataJson,
              updatedAtMs: old.updatedAtMs,
            })
            .where(eq(sessionAssets.id, old.id))
            .run();
        }
        reconcileForkDisplayAssets(tx, targetSid, undoOutcomes);
        markAssetIndexCurrent(tx, targetSid, nowMs);
      }
      for (const { oldRow, newPath } of prevSyncs) {
        tx.delete(sessionFileSyncs)
          .where(
            and(
              eq(sessionFileSyncs.sessionId, oldRow.sessionId),
              eq(sessionFileSyncs.path, newPath),
            ),
          )
          .run();
        tx.insert(sessionFileSyncs).values(oldRow).onConflictDoNothing().run();
      }
    },
    { behavior: 'immediate' },
  );
}

async function relocateOwnedTaskDirectory(input: {
  readonly db: AppDb;
  readonly bunnyDb?: BunnyDb;
  readonly sessionId: string;
  readonly oldTaskDir: string;
  readonly targetArtifactsDir: string;
  readonly isSessionTurnActive?: (sessionId: string) => boolean;
  readonly ensureSessionFilesReady?: (sessionId: string) => Promise<void>;
  readonly nowMs: number;
}): Promise<{ readonly movedEntry: string; readonly undo: () => Promise<void> }> {
  const {
    db,
    bunnyDb,
    sessionId,
    oldTaskDir,
    targetArtifactsDir,
    isSessionTurnActive,
    ensureSessionFilesReady,
    nowMs,
  } = input;
  await ensureSessionFilesReady?.(sessionId);
  await mkdir(targetArtifactsDir, { recursive: true });
  const sourceExisted = existsSync(oldTaskDir);
  const realOldDir = sourceExisted ? await tryRealpathAsync(oldTaskDir) : undefined;
  const sharingSessions = collectSessionsSharingTaskDirectory(
    db,
    sessionId,
    oldTaskDir,
    realOldDir,
  );
  for (const shared of sharingSessions) {
    if (shared.sessionId !== sessionId) {
      await ensureSessionFilesReady?.(shared.sessionId);
    }
  }
  const refreshedSharing = collectSessionsSharingTaskDirectory(
    db,
    sessionId,
    oldTaskDir,
    realOldDir,
  );
  const activeShared = refreshedSharing.find((row) => isTaskTurnRunning(row, isSessionTurnActive));
  if (activeShared) {
    throw codedCatalogError(
      `Cannot move workspace-directory task ${sessionId} while its turn (or child session ${activeShared.sessionId}) is active; stop or wait for the current turn to finish first`,
      409,
      'TASK_MOVE_RUNNING_WORKSPACE',
      { sessionId, activeSessionId: activeShared.sessionId },
    );
  }
  const newTaskDir = await renameToFreeEntry(
    oldTaskDir,
    targetArtifactsDir,
    path.basename(oldTaskDir),
    {
      beforeRename: (candidatePath) => {
        recordPendingTaskDirectoryMove(bunnyDb, {
          sessionId,
          fromDir: oldTaskDir,
          ...(realOldDir && realOldDir !== oldTaskDir ? { realFromDir: realOldDir } : {}),
          toDir: candidatePath,
          recordedAtMs: nowMs,
        });
      },
    },
  );
  const didRename = sourceExisted && existsSync(newTaskDir);
  const realNewDir = didRename ? await tryRealpathAsync(newTaskDir) : undefined;
  const remap = (value: string): string => {
    let next = relocatePathPrefix(value, oldTaskDir, newTaskDir);
    if (next === value && realOldDir && realNewDir && realOldDir !== oldTaskDir) {
      next = relocatePathPrefix(value, realOldDir, realNewDir);
    }
    return next;
  };
  let restoreDb: (() => void) | undefined;
  try {
    restoreDb = rebindSessionDatabasePaths(db, sessionId, remap, {
      nowMs,
      additionalSessionIds: refreshedSharing.map((row) => row.sessionId),
    });
  } catch (error) {
    if (didRename && existsSync(newTaskDir)) await rename(newTaskDir, oldTaskDir);
    clearPendingTaskDirectoryMoves(bunnyDb, [sessionId]);
    throw error;
  }
  return {
    movedEntry: newTaskDir,
    undo: async () => {
      if (didRename && existsSync(newTaskDir)) {
        await rename(newTaskDir, oldTaskDir);
      }
      restoreDb?.();
      clearPendingTaskDirectoryMoves(bunnyDb, [sessionId]);
    },
  };
}

async function matchesTaskLinkFile(
  fullPath: string,
  entryName: string,
  sessionId: string,
): Promise<boolean> {
  const sid8 = `${sessionId.replace(/^mvs_/u, '').slice(0, 8)}-`;
  if (entryName.startsWith(sid8)) return true;
  try {
    const parsed = JSON.parse(await readFile(fullPath, 'utf8')) as { session_id?: unknown };
    return parsed?.session_id === sessionId;
  } catch {
    return false;
  }
}

async function relocateProjectTaskLinkFiles(
  sourceArtifactsDir: string,
  targetArtifactsDir: string,
  sessionId: string,
): Promise<{ readonly movedEntry?: string; readonly undo: () => Promise<void> }> {
  let entries: string[] = [];
  try {
    entries = await readdir(sourceArtifactsDir);
  } catch {
    return { undo: async () => undefined };
  }
  let movedEntry: string | undefined;
  const movedPairs: Array<[string, string]> = [];
  for (const entry of entries) {
    if (!entry.endsWith('.link.json')) continue;
    const fullPath = path.join(sourceArtifactsDir, entry);
    if (!(await matchesTaskLinkFile(fullPath, entry, sessionId))) continue;
    await mkdir(targetArtifactsDir, { recursive: true });
    const destPath = await renameToFreeEntry(fullPath, targetArtifactsDir, entry, '.link.json');
    movedPairs.push([fullPath, destPath]);
    movedEntry = destPath;
  }
  const undo = async () => {
    for (const [fromPath, toPath] of [...movedPairs].reverse()) {
      if (existsSync(toPath)) await rename(toPath, fromPath);
    }
  };
  return movedEntry ? { movedEntry, undo } : { undo };
}

async function relocateDispatchedTaskArtifacts(input: {
  readonly db: AppDb;
  readonly bunnyDb?: BunnyDb;
  readonly dataDir: string;
  readonly candidate: TaskMoveCandidate;
  readonly targetSpaceId: string;
  readonly isSessionTurnActive?: (sessionId: string) => boolean;
  readonly ensureSessionFilesReady?: (sessionId: string) => Promise<void>;
  readonly nowMs: number;
}): Promise<{ readonly movedEntry?: string; readonly undo: () => Promise<void> }> {
  const {
    db,
    bunnyDb,
    dataDir,
    candidate,
    targetSpaceId,
    isSessionTurnActive,
    ensureSessionFilesReady,
    nowMs,
  } = input;
  const sourceArtifactsDir = path.join(
    resolveSpaceDirectory(dataDir, candidate.sourceSpaceId),
    SPACE_ARTIFACTS_DIR,
  );
  const targetArtifactsDir = path.join(
    resolveSpaceDirectory(dataDir, targetSpaceId),
    SPACE_ARTIFACTS_DIR,
  );
  if (candidate.oldTaskDir) {
    return relocateOwnedTaskDirectory({
      db,
      bunnyDb,
      sessionId: candidate.sessionId,
      oldTaskDir: candidate.oldTaskDir,
      targetArtifactsDir,
      isSessionTurnActive,
      ensureSessionFilesReady,
      nowMs,
    });
  }
  return relocateProjectTaskLinkFiles(sourceArtifactsDir, targetArtifactsDir, candidate.sessionId);
}

export async function executeMoveSpaceTasks(input: {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly dataDir: string;
  readonly activeSpaceIds: ReadonlySet<string>;
  readonly isSessionTurnActive?: (sessionId: string) => boolean;
  readonly ensureSessionFilesReady?: (sessionId: string) => Promise<void>;
  readonly onTasksMoved?: (sessionIds: readonly string[]) => Promise<void> | void;
  readonly touchSpaceRow?: (tx: BunnyDb | BunnyTx, spaceId: string, nowMs: number) => void;
  readonly mirrorSpaces?: (spaceIds: readonly string[]) => Promise<void>;
  readonly emitChanged: (entry: SpaceLedgerEntry) => void;
  readonly nowMs: number;
  readonly targetSpaceId: string;
  readonly sessionIds: readonly string[];
  readonly actor?: BunnySpaceLedgerActor;
}) {
  if (input.sessionIds.length === 0) {
    throw codedCatalogError('At least one task session_id is required', 400, 'EMPTY_SESSION_IDS');
  }
  const trimmedIds = input.sessionIds.map((rawId) => {
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      throw codedCatalogError(
        'Each task session_id must be a non-empty string',
        400,
        'INVALID_SESSION_ID',
      );
    }
    return rawId.trim();
  });
  const uniqueIds = [...new Set(trimmedIds)];
  const candidates = uniqueIds.map((sessionId) =>
    inspectDispatchedTaskForMove({
      db: input.db,
      bunnyDb: input.bunnyDb,
      dataDir: input.dataDir,
      sessionId,
      activeSpaceIds: input.activeSpaceIds,
      targetSpaceId: input.targetSpaceId,
      isSessionTurnActive: input.isSessionTurnActive,
    }),
  );
  const unchangedSessionIds: string[] = [];
  const toMove: TaskMoveCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.sourceSpaceId === input.targetSpaceId)
      unchangedSessionIds.push(candidate.sessionId);
    else toMove.push(candidate);
  }
  if (toMove.length === 0) {
    return {
      targetSpaceId: input.targetSpaceId,
      movedSessionIds: [] as string[],
      unchangedSessionIds,
    };
  }
  const actor = input.actor ?? SPACE_LEDGER_COORDINATOR_ACTOR;
  const { movedSessionIds, ledgerEntries, touchedSpaceIds } = await commitRelocatedSpaceTasks(
    input,
    toMove,
    actor,
  );
  await input.mirrorSpaces?.(touchedSpaceIds);
  await input.onTasksMoved?.(movedSessionIds);
  for (const entry of ledgerEntries) input.emitChanged(entry);
  return { targetSpaceId: input.targetSpaceId, movedSessionIds, unchangedSessionIds };
}

export async function relocateDispatchedTaskBatch(input: {
  readonly db: AppDb;
  readonly bunnyDb?: BunnyDb;
  readonly dataDir: string;
  readonly candidates: readonly TaskMoveCandidate[];
  readonly targetSpaceId: string;
  readonly isSessionTurnActive?: (sessionId: string) => boolean;
  readonly ensureSessionFilesReady?: (sessionId: string) => Promise<void>;
  readonly nowMs: number;
  readonly undos: UndoAction[];
  readonly onUndoError?: (sessionId: string, error: unknown) => void;
}): Promise<string[]> {
  const movedSessionIds: string[] = [];
  for (const candidate of input.candidates) {
    const relocated = await relocateDispatchedTaskArtifacts({
      db: input.db,
      bunnyDb: input.bunnyDb,
      dataDir: input.dataDir,
      candidate,
      targetSpaceId: input.targetSpaceId,
      isSessionTurnActive: input.isSessionTurnActive,
      ensureSessionFilesReady: input.ensureSessionFilesReady,
      nowMs: input.nowMs,
    });
    input.undos.push(async () => {
      try {
        await relocated.undo();
      } catch (error) {
        input.onUndoError?.(candidate.sessionId, error);
        throw error;
      }
    });
    movedSessionIds.push(candidate.sessionId);
  }
  return movedSessionIds;
}

async function commitRelocatedSpaceTasks(
  input: {
    readonly db: AppDb;
    readonly bunnyDb: BunnyDb;
    readonly dataDir: string;
    readonly isSessionTurnActive?: (sessionId: string) => boolean;
    readonly ensureSessionFilesReady?: (sessionId: string) => Promise<void>;
    readonly touchSpaceRow?: (tx: BunnyDb | BunnyTx, spaceId: string, nowMs: number) => void;
    readonly nowMs: number;
    readonly targetSpaceId: string;
  },
  toMove: readonly TaskMoveCandidate[],
  actor: BunnySpaceLedgerActor,
): Promise<{
  readonly movedSessionIds: string[];
  readonly ledgerEntries: SpaceLedgerEntry[];
  readonly touchedSpaceIds: string[];
}> {
  const ledgerEntries: SpaceLedgerEntry[] = [];
  const touchedSpaces = new Set<string>([input.targetSpaceId]);
  const undos: UndoAction[] = [];
  try {
    const movedSessionIds = await relocateDispatchedTaskBatch({
      db: input.db,
      bunnyDb: input.bunnyDb,
      dataDir: input.dataDir,
      candidates: toMove,
      targetSpaceId: input.targetSpaceId,
      isSessionTurnActive: input.isSessionTurnActive,
      ensureSessionFilesReady: input.ensureSessionFilesReady,
      nowMs: input.nowMs,
      undos,
    });
    input.bunnyDb.transaction((tx) => {
      commitRelocatedTaskCompletions(tx, movedSessionIds, input.nowMs);
      for (const candidate of toMove) {
        touchedSpaces.add(candidate.sourceSpaceId);
        tx.insert(bunnySpaceSessions)
          .values({
            sessionId: candidate.sessionId,
            spaceId: input.targetSpaceId,
            createdAtMs: input.nowMs,
          })
          .onConflictDoUpdate({
            target: bunnySpaceSessions.sessionId,
            set: { spaceId: input.targetSpaceId },
          })
          .run();
        ledgerEntries.push(
          appendSpaceLedger(tx, {
            spaceId: candidate.sourceSpaceId,
            action: 'task.moved_out',
            actor,
            payload: {
              sessionId: candidate.sessionId,
              ...(candidate.title ? { title: candidate.title } : {}),
              toSpaceId: input.targetSpaceId,
            },
            createdAtMs: input.nowMs,
          }).entry,
          appendSpaceLedger(tx, {
            spaceId: input.targetSpaceId,
            action: 'task.moved_in',
            actor,
            payload: {
              sessionId: candidate.sessionId,
              ...(candidate.title ? { title: candidate.title } : {}),
              fromSpaceId: candidate.sourceSpaceId,
            },
            createdAtMs: input.nowMs,
          }).entry,
        );
      }
      for (const sid of touchedSpaces) {
        input.touchSpaceRow?.(tx, sid, input.nowMs);
      }
    });
    clearPendingTaskDirectoryMoves(input.bunnyDb, movedSessionIds);
    return { movedSessionIds, ledgerEntries, touchedSpaceIds: [...touchedSpaces] };
  } catch (error) {
    await runUndoStack(undos, 'move-space-tasks-rollback');
    throw error;
  }
}
