import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { AppDb } from '../../../../../infra/db/client.js';
import type { BunnyDb, BunnyTx } from '../../../../../infra/db/bunny-store.js';
import {
  bunnyArtifactLibrary,
  bunnyAssignmentTasks,
  bunnySpaces,
  bunnySpaceSessions,
} from '../../../../../infra/db/schema/bunny-store.js';
import { SPACE_ARTIFACTS_DIR, resolveSpaceImportsDir } from '../space-directory.js';
import type { SaveSpaceInput } from '../validation.js';
import {
  appendSpaceLedger,
  SPACE_LEDGER_COORDINATOR_ACTOR,
  type BunnySpaceLedgerActor,
  type SpaceContextSnapshot,
  type SpaceLedgerEntry,
} from './space-ledger.js';
import {
  commitRelocatedTaskCompletions,
  runActionsSafely,
  runUndoStack,
  type UndoAction,
} from './task-relocation-pending.js';
import {
  clearPendingTaskDirectoryMoves,
  codedCatalogError,
  formatFreeEntryName,
  inspectDispatchedTaskForMove,
  MAX_FREE_ENTRY_COPIES,
  relocateDispatchedTaskBatch,
  type TaskMoveCandidate,
} from './task-relocation.js';

export type SpaceRow = typeof bunnySpaces.$inferSelect;
export type ImportRow = typeof bunnyArtifactLibrary.$inferSelect;
export type SpaceSummaryItem = SpaceRow & { readonly count: number };

export interface SplitSpaceTargetInput {
  readonly name: string;
  readonly goal?: string;
  readonly projects?: string[];
  readonly sessionIds?: readonly string[];
  readonly importIds?: readonly string[];
}

export interface RewrittenCronSpaceMarker {
  readonly cronId: string;
  readonly previousPrompt: string;
}

export interface AtomicSpaceMutationPort {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly dataDir: string;
  readonly rootAgents: readonly string[];
  readonly nowMs: number;
  readonly activeSpaceIds: ReadonlySet<string>;
  readonly assignedSessionIds: ReadonlySet<string>;
  readonly isSessionTurnActive?: (sessionId: string) => boolean;
  readonly ensureSessionFilesReady?: (sessionId: string) => Promise<void>;
  readonly onTasksMoved?: (sessionIds: readonly string[]) => Promise<void> | void;
  readonly rewriteCronSpaceMarkers?: (
    fromSpaceId: string,
    toSpaceId: string,
  ) => Promise<readonly (string | RewrittenCronSpaceMarker)[]>;
  readonly restoreCronSpaceMarkers?: (
    entries: readonly RewrittenCronSpaceMarker[],
  ) => Promise<void>;
  readonly onSpaceSoftDeleted?: (spaceId: string, spaceRow?: SpaceRow) => void;
  readonly onSpacesCommitted?: (spaceIds: readonly string[]) => void;
  readonly markRetiringSpaces?: (spaceIds: readonly string[]) => () => void;
  readonly markStagingSpaces?: (spaceIds: readonly string[]) => () => void;
  readonly writeUnderFreeName: (
    directory: string,
    name: string,
    data: Buffer,
  ) => Promise<{ name: string; filePath: string }>;
  readonly requireSpace: (spaceId: string) => SpaceRow;
  readonly directoryOf: (spaceId: string) => string;
  readonly readContextSummary: (spaceId: string) => string;
  readonly summarySpaceOf: (spaceId: string) => SpaceSummaryItem | undefined;
  readonly validateAndReviewSpace: (
    input: SaveSpaceInput,
    ignoreSpaceIds?: ReadonlySet<string>,
  ) => Promise<void>;
  readonly saveSpaceInternal: (
    input: SaveSpaceInput,
    options: {
      readonly actor: BunnySpaceLedgerActor;
      readonly ignoreSpaceIds?: ReadonlySet<string>;
      readonly lockAlreadyHeld?: boolean;
      readonly afterUpsertInTx?: (tx: BunnyTx, nowMs: number) => void;
    },
  ) => Promise<{ readonly space: SpaceSummaryItem }>;
  readonly softDeleteSpaceRow: (tx: BunnyDb | BunnyTx, spaceId: string, nowMs: number) => void;
  readonly mirrorDeleted: (spaceId: string) => Promise<void>;
  readonly emitSpaceChanged: (
    entry: SpaceLedgerEntry,
    spaceDeleted: boolean,
    sourceSnapshots?: readonly SpaceContextSnapshot[],
  ) => void;
  readonly migrateWorkingStateSpaceInTx?: (
    tx: BunnyTx,
    sourceSpaceId: string,
    targetSpaceId: string,
    nowMs: number,
  ) => readonly string[];
}

export interface StagedImportUpdate {
  readonly id: string;
  readonly targetSpaceId: string;
  readonly name: string;
  readonly path: string;
  readonly workspaceDir: string;
  readonly updatedAtMs: number;
}

function pickFreeMissingImportPath(
  directory: string,
  name: string,
  reservedPaths: Set<string>,
): { readonly name: string; readonly filePath: string } {
  for (let copy = 0; copy <= MAX_FREE_ENTRY_COPIES; copy += 1) {
    const candidate = formatFreeEntryName(name, copy);
    const filePath = path.join(directory, candidate);
    if (existsSync(filePath) || reservedPaths.has(filePath)) continue;
    reservedPaths.add(filePath);
    return { name: candidate, filePath };
  }
  throw codedCatalogError('Too many files with this name', 409, 'ENTRY_CONFLICT');
}

async function stageExistingSpaceImportCopy(input: {
  readonly row: ImportRow;
  readonly targetSpaceId: string;
  readonly targetSpaceDir: string;
  readonly writeUnderFreeName: AtomicSpaceMutationPort['writeUnderFreeName'];
  readonly nowMs: number;
  readonly undos: UndoAction[];
  readonly afterCommit: UndoAction[];
}): Promise<StagedImportUpdate> {
  const { row, targetSpaceId, targetSpaceDir, writeUnderFreeName, nowMs, undos, afterCommit } =
    input;
  const importsFolder = resolveSpaceImportsDir(targetSpaceDir);
  const targetImportsDir = path.join(targetSpaceDir, SPACE_ARTIFACTS_DIR, importsFolder);
  await mkdir(targetImportsDir, { recursive: true });
  const data = await readFile(row.path);
  const written = await writeUnderFreeName(targetImportsDir, row.name, data);
  undos.push(async () => {
    if (written.filePath !== row.path) await rm(written.filePath, { force: true });
  });
  if (written.filePath !== row.path) {
    afterCommit.push(() => rm(row.path, { force: true }));
  }
  return {
    id: row.id,
    targetSpaceId,
    name: written.name,
    path: written.filePath,
    workspaceDir: targetImportsDir,
    updatedAtMs: nowMs,
  };
}

async function stageMissingSpaceImportRecord(input: {
  readonly row: ImportRow;
  readonly targetSpaceId: string;
  readonly targetSpaceDir: string;
  readonly nowMs: number;
  readonly reservedMissingPaths: Set<string>;
}): Promise<StagedImportUpdate> {
  const { row, targetSpaceId, targetSpaceDir, nowMs, reservedMissingPaths } = input;
  const importsFolder = resolveSpaceImportsDir(targetSpaceDir);
  const targetImportsDir = path.join(targetSpaceDir, SPACE_ARTIFACTS_DIR, importsFolder);
  await mkdir(targetImportsDir, { recursive: true });
  const free = pickFreeMissingImportPath(targetImportsDir, row.name, reservedMissingPaths);
  return {
    id: row.id,
    targetSpaceId,
    name: free.name,
    path: free.filePath,
    workspaceDir: targetImportsDir,
    updatedAtMs: nowMs,
  };
}

async function stageImportsBatchForTarget(input: {
  readonly imports: readonly ImportRow[];
  readonly targetSpaceId: string;
  readonly targetSpaceDir: string;
  readonly writeUnderFreeName: AtomicSpaceMutationPort['writeUnderFreeName'];
  readonly nowMs: number;
  readonly undos: UndoAction[];
  readonly afterCommit: UndoAction[];
  readonly reservedMissingPaths: Set<string>;
}): Promise<StagedImportUpdate[]> {
  const {
    imports,
    targetSpaceId,
    targetSpaceDir,
    writeUnderFreeName,
    nowMs,
    undos,
    afterCommit,
    reservedMissingPaths,
  } = input;
  const byId = new Map<string, StagedImportUpdate>();
  const missing: ImportRow[] = [];
  for (const row of imports) {
    if (existsSync(row.path)) {
      byId.set(
        row.id,
        await stageExistingSpaceImportCopy({
          row,
          targetSpaceId,
          targetSpaceDir,
          writeUnderFreeName,
          nowMs,
          undos,
          afterCommit,
        }),
      );
    } else {
      missing.push(row);
    }
  }
  for (const row of missing) {
    byId.set(
      row.id,
      await stageMissingSpaceImportRecord({
        row,
        targetSpaceId,
        targetSpaceDir,
        nowMs,
        reservedMissingPaths,
      }),
    );
  }
  return imports.map((row) => byId.get(row.id)!);
}

export function applyStagedImportUpdatesInTx(
  tx: BunnyTx,
  updates: readonly StagedImportUpdate[],
): void {
  for (const update of updates) {
    tx.update(bunnyArtifactLibrary)
      .set({
        spaceId: update.targetSpaceId,
        name: update.name,
        path: update.path,
        workspaceDir: update.workspaceDir,
        updatedAtMs: update.updatedAtMs,
      })
      .where(eq(bunnyArtifactLibrary.id, update.id))
      .run();
  }
}

export async function rewriteAndTrackCrons(
  port: AtomicSpaceMutationPort,
  fromSpaceId: string,
  toSpaceId: string,
  undos: UndoAction[],
): Promise<string[]> {
  const rewrite = port.rewriteCronSpaceMarkers;
  if (!rewrite) return [];
  const raw = await rewrite(fromSpaceId, toSpaceId);
  const cronIds: string[] = [];
  const restores: RewrittenCronSpaceMarker[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      cronIds.push(item);
    } else {
      cronIds.push(item.cronId);
      restores.push(item);
    }
  }
  if (restores.length > 0 && port.restoreCronSpaceMarkers) {
    const restore = port.restoreCronSpaceMarkers;
    undos.push(async () => {
      await restore(restores);
    });
  } else if (cronIds.length > 0 && restores.length === 0) {
    undos.push(async () => {
      await rewrite(toSpaceId, fromSpaceId);
    });
  }
  return cronIds;
}

interface SourceMergePlan {
  readonly source: SpaceRow;
  readonly taskCandidates: readonly TaskMoveCandidate[];
  readonly ordinarySessionIds: readonly string[];
  readonly imports: readonly ImportRow[];
}

function buildSourceMergePlan(port: AtomicSpaceMutationPort, source: SpaceRow): SourceMergePlan {
  const links = port.bunnyDb
    .select({ sessionId: bunnySpaceSessions.sessionId })
    .from(bunnySpaceSessions)
    .where(eq(bunnySpaceSessions.spaceId, source.id))
    .all()
    .map((r) => r.sessionId);
  const taskCandidates: TaskMoveCandidate[] = [];
  const ordinarySessionIds: string[] = [];
  for (const sessionId of links) {
    if (port.assignedSessionIds.has(sessionId)) {
      taskCandidates.push(
        inspectDispatchedTaskForMove({
          db: port.db,
          bunnyDb: port.bunnyDb,
          dataDir: port.dataDir,
          sessionId,
          activeSpaceIds: port.activeSpaceIds,
          isSessionTurnActive: port.isSessionTurnActive,
        }),
      );
    } else {
      ordinarySessionIds.push(sessionId);
    }
  }
  const imports = port.bunnyDb
    .select()
    .from(bunnyArtifactLibrary)
    .where(eq(bunnyArtifactLibrary.spaceId, source.id))
    .all();
  return { source, taskCandidates, ordinarySessionIds, imports };
}

export async function stageItemsForSpace(input: {
  readonly port: AtomicSpaceMutationPort;
  readonly targetSpaceId: string;
  readonly targetSpaceDir: string;
  readonly tasks: readonly TaskMoveCandidate[];
  readonly imports: readonly ImportRow[];
  readonly undos: UndoAction[];
  readonly afterCommit: UndoAction[];
  readonly onTaskUndoError?: (sessionId: string, error: unknown) => void;
}): Promise<{
  readonly movedTasks: string[];
  readonly movedImports: string[];
  readonly stagedImports: StagedImportUpdate[];
}> {
  const {
    port,
    targetSpaceId,
    targetSpaceDir,
    tasks,
    imports,
    undos,
    afterCommit,
    onTaskUndoError,
  } = input;
  const movedImports: string[] = [];
  const movedTasks = await relocateDispatchedTaskBatch({
    db: port.db,
    bunnyDb: port.bunnyDb,
    dataDir: port.dataDir,
    candidates: tasks,
    targetSpaceId,
    isSessionTurnActive: port.isSessionTurnActive,
    ensureSessionFilesReady: port.ensureSessionFilesReady,
    nowMs: port.nowMs,
    undos,
    onUndoError: onTaskUndoError,
  });
  const stagedImports = await stageImportsBatchForTarget({
    imports,
    targetSpaceId,
    targetSpaceDir,
    writeUnderFreeName: port.writeUnderFreeName,
    nowMs: port.nowMs,
    undos,
    afterCommit,
    reservedMissingPaths: new Set(),
  });
  for (const staged of stagedImports) movedImports.push(staged.id);
  return { movedTasks, movedImports, stagedImports };
}

export function rebindSessionsInTx(
  tx: BunnyTx,
  sessionIds: readonly string[],
  targetSpaceId: string,
  nowMs: number,
): void {
  for (const sessionId of sessionIds) {
    tx.insert(bunnySpaceSessions)
      .values({ sessionId, spaceId: targetSpaceId, createdAtMs: nowMs })
      .onConflictDoUpdate({
        target: bunnySpaceSessions.sessionId,
        set: { spaceId: targetSpaceId },
      })
      .run();
  }
}

interface StagedMergedSource {
  readonly plan: SourceMergePlan;
  readonly movedTasks: readonly string[];
  readonly movedImports: readonly string[];
  readonly rewrittenCrons: readonly string[];
}

function commitOneMergedSourceInTx(input: {
  readonly tx: BunnyTx;
  readonly txNowMs: number;
  readonly port: AtomicSpaceMutationPort;
  readonly staged: StagedMergedSource;
  readonly targetId: string;
  readonly actor: BunnySpaceLedgerActor;
}): {
  readonly ordinaryIds: readonly string[];
  readonly migratedWorkingStateIds: readonly string[];
} {
  const { tx, txNowMs, port, staged, targetId, actor } = input;
  const movedTaskSet = new Set(staged.movedTasks);
  const currentLinks = tx
    .select({ sessionId: bunnySpaceSessions.sessionId })
    .from(bunnySpaceSessions)
    .where(eq(bunnySpaceSessions.spaceId, staged.plan.source.id))
    .all()
    .map((r) => r.sessionId);
  const ordinarySet = new Set<string>(staged.plan.ordinarySessionIds);
  for (const sid of currentLinks) {
    if (movedTaskSet.has(sid)) continue;
    const isTask =
      port.assignedSessionIds.has(sid) ||
      Boolean(
        tx
          .select({ taskId: bunnyAssignmentTasks.taskId })
          .from(bunnyAssignmentTasks)
          .where(eq(bunnyAssignmentTasks.sessionId, sid))
          .get(),
      );
    if (isTask) {
      throw codedCatalogError(
        `Source space ${staged.plan.source.id} received a new task concurrently during merge`,
        409,
        'SPACE_CONCURRENT_MODIFICATION',
      );
    }
    ordinarySet.add(sid);
  }
  commitRelocatedTaskCompletions(tx, staged.movedTasks, txNowMs);
  const ordinaryIds = [...ordinarySet];
  rebindSessionsInTx(tx, [...staged.movedTasks, ...ordinaryIds], targetId, txNowMs);
  const migratedWorkingStateIds =
    port.migrateWorkingStateSpaceInTx?.(tx, staged.plan.source.id, targetId, txNowMs) ?? [];
  appendSpaceLedger(tx, {
    spaceId: staged.plan.source.id,
    action: 'space.merged',
    actor,
    payload: {
      role: 'source',
      targetSpaceId: targetId,
      movedTaskIds: staged.movedTasks,
      movedSessionIds: ordinaryIds,
      movedImportIds: staged.movedImports,
      ...(staged.rewrittenCrons.length > 0 ? { movedCronIds: staged.rewrittenCrons } : {}),
      ...(migratedWorkingStateIds.length > 0
        ? { migratedWorkingStateEntryIds: [...migratedWorkingStateIds] }
        : {}),
    },
    createdAtMs: txNowMs,
  });
  port.softDeleteSpaceRow(tx, staged.plan.source.id, txNowMs);
  return { ordinaryIds, migratedWorkingStateIds };
}

async function executeAtomicMergeCommit(input: {
  readonly port: AtomicSpaceMutationPort;
  readonly perSourcePlan: readonly SourceMergePlan[];
  readonly sourceIds: readonly string[];
  readonly sourceSet: ReadonlySet<string>;
  readonly sourceSnapshots: readonly SpaceContextSnapshot[];
  readonly targetId: string;
  readonly targetSaveInput: SaveSpaceInput;
  readonly actor: BunnySpaceLedgerActor;
}) {
  const {
    port,
    perSourcePlan,
    sourceIds,
    sourceSet,
    sourceSnapshots,
    targetId,
    targetSaveInput,
    actor,
  } = input;
  const targetSpaceDir = port.directoryOf(targetId);
  const allMovedTaskIds: string[] = [];
  const allMovedOrdinaryIds: string[] = [];
  const allMovedImportIds: string[] = [];
  const allMovedCronIds: string[] = [];
  const stagedSources: StagedMergedSource[] = [];
  const undos: UndoAction[] = [];
  const afterCommit: UndoAction[] = [];
  let targetLedger: SpaceLedgerEntry | undefined;
  let savedTargetSpace: SpaceSummaryItem | undefined;

  try {
    const perSourceTasks: string[][] = [];
    for (const plan of perSourcePlan) {
      perSourceTasks.push(
        await relocateDispatchedTaskBatch({
          db: port.db,
          bunnyDb: port.bunnyDb,
          dataDir: port.dataDir,
          candidates: plan.taskCandidates,
          targetSpaceId: targetId,
          isSessionTurnActive: port.isSessionTurnActive,
          ensureSessionFilesReady: port.ensureSessionFilesReady,
          nowMs: port.nowMs,
          undos,
        }),
      );
    }

    const allStagedImports = await stageImportsBatchForTarget({
      imports: perSourcePlan.flatMap((plan) => plan.imports),
      targetSpaceId: targetId,
      targetSpaceDir,
      writeUnderFreeName: port.writeUnderFreeName,
      nowMs: port.nowMs,
      undos,
      afterCommit,
      reservedMissingPaths: new Set(),
    });
    const stagedImportById = new Map(allStagedImports.map((u) => [u.id, u]));

    for (let idx = 0; idx < perSourcePlan.length; idx += 1) {
      const plan = perSourcePlan[idx]!;
      const movedTasks = perSourceTasks[idx]!;
      const movedImports = plan.imports.map((imp) => stagedImportById.get(imp.id)!.id);
      const rewrittenCrons = await rewriteAndTrackCrons(port, plan.source.id, targetId, undos);
      stagedSources.push({ plan, movedTasks, movedImports, rewrittenCrons });
      allMovedTaskIds.push(...movedTasks);
      allMovedImportIds.push(...movedImports);
      allMovedCronIds.push(...rewrittenCrons);
    }

    const allMigratedWorkingStateEntryIds: string[] = [];
    const saved = await port.saveSpaceInternal(targetSaveInput, {
      actor,
      ignoreSpaceIds: sourceSet,
      lockAlreadyHeld: true,
      afterUpsertInTx: (tx, txNowMs) => {
        applyStagedImportUpdatesInTx(tx, allStagedImports);
        allMovedOrdinaryIds.length = 0;
        allMigratedWorkingStateEntryIds.length = 0;
        for (const staged of stagedSources) {
          const res = commitOneMergedSourceInTx({
            tx,
            txNowMs,
            port,
            staged,
            targetId,
            actor,
          });
          allMovedOrdinaryIds.push(...res.ordinaryIds);
          allMigratedWorkingStateEntryIds.push(...res.migratedWorkingStateIds);
        }
        targetLedger = appendSpaceLedger(tx, {
          spaceId: targetId,
          action: 'space.merged',
          actor,
          payload: {
            role: 'target',
            sourceSpaceIds: sourceIds,
            movedTaskIds: allMovedTaskIds,
            movedSessionIds: allMovedOrdinaryIds,
            movedImportIds: allMovedImportIds,
            movedCronIds: allMovedCronIds,
            migratedWorkingStateEntryIds: allMigratedWorkingStateEntryIds,
            sourceContextSnapshots: sourceSnapshots,
          },
          createdAtMs: txNowMs,
        }).entry;
      },
    });
    port.onSpacesCommitted?.([targetId, ...sourceIds]);
    savedTargetSpace = port.summarySpaceOf(targetId) ?? saved.space;
  } catch (error) {
    await runUndoStack(undos);
    throw error;
  }

  clearPendingTaskDirectoryMoves(port.bunnyDb, allMovedTaskIds);
  await runActionsSafely(afterCommit);
  for (const staged of stagedSources) {
    await port.mirrorDeleted(staged.plan.source.id);
    port.onSpaceSoftDeleted?.(staged.plan.source.id, {
      ...staged.plan.source,
      deletedAtMs: port.nowMs,
      updatedAtMs: port.nowMs,
    });
  }
  return {
    savedTargetSpace: savedTargetSpace!,
    targetLedger: targetLedger!,
    allMovedTaskIds,
    allMovedOrdinaryIds,
    allMovedImportIds,
    allMovedCronIds,
    allMigratedWorkingStateEntryIds: [
      ...((targetLedger?.payload.migratedWorkingStateEntryIds as string[] | undefined) ?? []),
    ],
  };
}

export async function executeMergeSpaces(
  port: AtomicSpaceMutationPort,
  input: {
    readonly sourceSpaceIds: readonly string[];
    readonly targetSpaceId: string;
    readonly name?: string;
    readonly goal?: string;
    readonly projects?: string[];
    readonly actor?: BunnySpaceLedgerActor;
  },
) {
  const actor = input.actor ?? SPACE_LEDGER_COORDINATOR_ACTOR;
  if (input.sourceSpaceIds.length === 0) {
    throw codedCatalogError('At least one source_space_id is required', 400, 'EMPTY_SOURCE_SPACES');
  }
  const sourceIds = [
    ...new Set(
      input.sourceSpaceIds.map((rawId) => {
        if (typeof rawId !== 'string' || rawId.trim().length === 0) {
          throw codedCatalogError(
            'Each source_space_id must be a non-empty string',
            400,
            'INVALID_SPACE_ID',
          );
        }
        return rawId.trim();
      }),
    ),
  ];
  const targetIdTrimmed = input.targetSpaceId.trim();
  if (!targetIdTrimmed) {
    throw codedCatalogError('target_space_id must be a non-empty string', 400, 'INVALID_SPACE_ID');
  }
  const target = port.requireSpace(targetIdTrimmed);
  if (sourceIds.includes(target.id)) {
    throw codedCatalogError(
      'target_space_id must not appear in source_space_ids',
      400,
      'MERGE_TARGET_IN_SOURCES',
    );
  }
  const sourceSpaces = sourceIds.map((id) => port.requireSpace(id));
  const sourceSet = new Set(sourceIds);
  const sourceSnapshots: SpaceContextSnapshot[] = sourceSpaces.map((space) => ({
    spaceId: space.id,
    name: space.name,
    goal: space.objective,
    summary: port.readContextSummary(space.id),
  }));
  const perSourcePlan = sourceSpaces.map((source) => buildSourceMergePlan(port, source));
  const mergedProjects = input.projects ?? [
    ...new Set([...target.projects, ...sourceSpaces.flatMap((s) => s.projects)]),
  ];
  const targetSaveInput: SaveSpaceInput = {
    id: target.id,
    name: input.name ?? target.name,
    objective: input.goal !== undefined ? input.goal : target.objective,
    projects: mergedProjects,
  };
  const releaseRetiring = port.markRetiringSpaces?.(sourceIds);
  let committed: Awaited<ReturnType<typeof executeAtomicMergeCommit>>;
  try {
    await port.validateAndReviewSpace(targetSaveInput, sourceSet);
    committed = await executeAtomicMergeCommit({
      port,
      perSourcePlan,
      sourceIds,
      sourceSet,
      targetId: target.id,
      targetSaveInput,
      actor,
      sourceSnapshots,
    });
  } finally {
    releaseRetiring?.();
  }
  await port.onTasksMoved?.(committed.allMovedTaskIds);
  port.emitSpaceChanged(committed.targetLedger, false, sourceSnapshots);
  return {
    space: committed.savedTargetSpace,
    mergedSourceSpaceIds: sourceIds,
    movedTaskIds: committed.allMovedTaskIds,
    movedSessionIds: committed.allMovedOrdinaryIds,
    movedImportIds: committed.allMovedImportIds,
    movedCronIds: committed.allMovedCronIds,
    migratedWorkingStateEntryIds: committed.allMigratedWorkingStateEntryIds,
  };
}
