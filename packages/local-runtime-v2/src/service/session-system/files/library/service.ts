import { settleInBackground } from '../../../../infra/async/settle.js';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { AppDb } from '../../../../infra/db/client.js';
import { markBunnyFirstUse, type BunnyDb, type BunnyTx } from '../../../../infra/db/bunny-store.js';
import {
  bunnyAssignmentTasks,
  bunnySpaces,
  bunnySpaceSessions,
} from '../../../../infra/db/schema/bunny-store.js';
import {
  findArtifactCatalogRow,
  spaceArtifactCounts,
  spaceSourceSessions,
  type BunnyCatalogFacts,
  type CatalogVisibility,
  type LibraryRootAgents,
} from '../repo/artifact-catalog.js';
import { readBunnyAssignedSessionIds } from '../../assignment-tasks/repo/assigned-by-bunny.js';
import { parseArtifactId } from './paths.js';
import { createImportedArtifacts, executeImportSpaceFile } from './imports.js';
import { ArtifactCatalogError } from './errors.js';
import {
  checkTidiedSpaceContext,
  currentSpaceContext,
  extractChangedByokPanelBriefFields,
  mergeRefreshedSpaceContextSummary,
  nextSpaceContextSummary,
  readSpaceContext,
  syncSpaceContextGoal,
  writeSpaceContext,
  writeTidiedSpaceContext,
  type SpaceContextSource,
  type SpaceContextWrite,
} from './space-context.js';
import { LEGACY_DEFAULT_SPACE_ID, resolveSpaceDirectory, spacesRoot } from './space-directory.js';
import {
  createStagedSpaceDirectory,
  mirrorSpaceRowMeta,
  reconcileSpaceDirectoryMirror,
} from './space-meta.js';
import { executeReconcileSpaceMirrors } from './reconcile.js';
import {
  appendSpaceLedger,
  deleteSpaceBriefDigestedSeq,
  deleteSpaceContextActivityAt,
  listSpaceLedgerPage,
  readSpaceBriefDigestedSeq,
  recentSpaceLedger,
  recordSpaceTaskHistoryEvents,
  shouldTriggerSpaceBriefRefresh,
  spaceLedgerAfterSeq,
  trackTemporaryIds,
  writeSpaceBriefDigestedSeq,
  writeSpaceContextActivityAt,
  type BunnySpaceLedgerActor,
  type SpaceChangeNotification,
  type SpaceContextSnapshot,
  type SpaceLedgerAppendInput,
  type SpaceLedgerEntry,
  type TaskHistoryEventForLedger,
} from './atomic-ops/space-ledger.js';
import {
  canMoveDispatchedTask,
  codedCatalogError,
  collectMoveTaskLockKeys,
  executeMoveSpaceTasks,
  readOpenDispatchedTaskIdsInSpace,
  runLockedLinkOrdinarySession,
  runLockedUnlinkOrdinarySession,
  writeUnderFreeName,
} from './atomic-ops/task-relocation.js';
import {
  executeMergeSpaces,
  type AtomicSpaceMutationPort,
  type RewrittenCronSpaceMarker,
  type SplitSpaceTargetInput,
} from './atomic-ops/merge-and-split.js';
import { executeSplitSpace } from './atomic-ops/split-space.js';
import {
  emitOrderedSpaceSnapshot,
  executeSoftDeleteSpace,
  recordCommittedSpaceSeqs,
  runWithAtomicSnapshotOrder,
  type AtomicSnapshotOrderHolder,
  type SpaceSnapshotChange,
} from './atomic-ops/space-snapshot-order.js';
import { KeyedOperationQueue } from '../../../../infra/util/keyed-operation-queue.js';
import {
  WriteReviewBlockedError,
  type BunnyItemReview,
  type WriteReviewGate,
} from '../../../write-review/index.js';
import { logger } from '../../../../infra/logging/logger.js';
import type {
  SessionOrphanGuard,
  SessionOrphanSweepOutcome,
} from '../../sessions/lifecycle/orphan-sweep.js';
import { spaceChanges, type SaveSpaceInput } from './validation.js';

export type { SplitSpaceTargetInput };

type SpaceRow = typeof bunnySpaces.$inferSelect;
/** What a save would write, and the row it replaces. */
interface SpaceValues {
  readonly current?: SpaceRow;
  readonly values: ReturnType<typeof spaceChanges>;
}

export interface SaveSpaceCallOptions {
  readonly actor?: BunnySpaceLedgerActor;
  /** Internal callers (`merge`, `split`) record their own aggregated ledger action instead. */
  readonly suppressLedger?: boolean;
  /** Active space IDs about to be soft-deleted in the same atomic operation (`merge`, `split`). */
  readonly ignoreSpaceIds?: ReadonlySet<string>;
  /** True when the caller already holds `this.spaceWrites` for `input.id`. */
  readonly lockAlreadyHeld?: boolean;
  /** Additional Bunny-store writes executed inside the same SQLite transaction as the space upsert. */
  readonly afterUpsertInTx?: (tx: BunnyTx, nowMs: number) => void;
}

export interface ArtifactLibraryRuntimeHooks {
  readonly cancelSpaceOpenTasks?: (
    spaceId: string,
    actor: BunnySpaceLedgerActor,
  ) => Promise<readonly string[]>;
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
  readonly onSpaceChanged?: (change: SpaceChangeNotification) => void;
  readonly onSpaceSnapshotChanged?: (change: SpaceSnapshotChange) => void;
  readonly onSpaceFileImported?: (
    artifact: Awaited<ReturnType<typeof executeImportSpaceFile>>['artifact'],
  ) => void;
  readonly onBunnyContextWritten?: (spaceId: string, atMs: number) => void;
  readonly migrateWorkingStateSpaceInTx?: (
    tx: BunnyTx,
    sourceSpaceId: string,
    targetSpaceId: string,
    nowMs: number,
  ) => readonly string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ArtifactLibraryService {
  private readonly spaceWrites = new KeyedOperationQueue();
  private readonly softDeletingSpaces = new Set<string>();
  private readonly retiringSpaces = new Set<string>();
  private readonly stagingSpaces = new Set<string>();
  private readonly snapshotOrder: AtomicSnapshotOrderHolder = {};
  private knownLinkedSessions = new Set<string>();
  private linkedSessionsLoaded = false;
  private runtimeHooks: ArtifactLibraryRuntimeHooks = {};

  constructor(
    private readonly db: AppDb,
    private readonly bunny: BunnyDb,
    private readonly dataDir: string,
    private readonly options: {
      readonly rootAgents: LibraryRootAgents;
      readonly storeHasData?: () => boolean;
      readonly writeReview?: WriteReviewGate;
      readonly itemReview?: BunnyItemReview;
      readonly isByokSession?: (
        sessionId?: string,
        options?: { readonly allowRootFallback?: boolean },
      ) => Promise<boolean> | boolean;
      readonly nowMs?: () => number;
    },
  ) {
    this.reloadLinkedSessions();
  }

  private storeEmpty(): boolean {
    return this.options.storeHasData?.() === false;
  }

  private nowMs(): number {
    return this.options.nowMs ? this.options.nowMs() : Date.now();
  }

  bindRuntimeHooks(hooks: ArtifactLibraryRuntimeHooks): void {
    this.runtimeHooks = { ...this.runtimeHooks, ...hooks };
    if (!this.linkedSessionsLoaded) this.reloadLinkedSessions();
  }

  /**
   * Reloads the in-memory session-link membership set so ordinary unlinked conversations never
   * query `bunny.sqlite` or rebuild session file indexes on every turn.
   */
  reloadLinkedSessions(): void {
    if (this.storeEmpty()) {
      this.knownLinkedSessions = new Set();
      this.linkedSessionsLoaded = true;
      return;
    }
    try {
      this.knownLinkedSessions = new Set(
        this.bunny
          .select({ sessionId: bunnySpaceSessions.sessionId })
          .from(bunnySpaceSessions)
          .all()
          .map((row) => row.sessionId),
      );
      this.linkedSessionsLoaded = true;
    } catch {
      /* keep previous index when store is unavailable */
    }
  }

  hasKnownLinkedSession(sessionId: string): boolean {
    if (this.storeEmpty()) return false;
    return this.knownLinkedSessions.has(sessionId);
  }

  private get rootAgents(): LibraryRootAgents {
    return this.options.rootAgents;
  }

  private get writeReview(): WriteReviewGate | undefined {
    return this.options.writeReview;
  }

  directory(id: string) {
    return resolveSpaceDirectory(this.dataDir, id);
  }

  spacesRoot() {
    return spacesRoot(this.dataDir);
  }

  private isHiddenSpace(id: string): boolean {
    return this.softDeletingSpaces.has(id) || this.stagingSpaces.has(id);
  }

  activeSpaceIds(): Set<string> {
    if (this.storeEmpty()) return new Set();
    return new Set(
      this.bunny
        .select({ id: bunnySpaces.id })
        .from(bunnySpaces)
        .where(isNull(bunnySpaces.deletedAtMs))
        .all()
        .map((row) => row.id)
        .filter((id) => !this.isHiddenSpace(id)),
    );
  }

  deletedSpaceIds(): Set<string> {
    if (this.storeEmpty()) return new Set();
    const ids = new Set(
      this.bunny
        .select({ id: bunnySpaces.id })
        .from(bunnySpaces)
        .where(isNotNull(bunnySpaces.deletedAtMs))
        .all()
        .map((row) => row.id),
    );
    for (const deletingId of this.softDeletingSpaces) ids.add(deletingId);
    return ids;
  }

  isActiveSpace(spaceId: string): boolean {
    if (this.storeEmpty() || this.isHiddenSpace(spaceId)) return false;
    return Boolean(
      this.bunny
        .select({ id: bunnySpaces.id })
        .from(bunnySpaces)
        .where(and(eq(bunnySpaces.id, spaceId), isNull(bunnySpaces.deletedAtMs)))
        .get(),
    );
  }

  /** True when the space is active and not retiring inside an in-flight merge or deleteSource split. */
  isSpaceAcceptingTasks(spaceId: string): boolean {
    if (this.retiringSpaces.has(spaceId)) return false;
    return this.isActiveSpace(spaceId);
  }

  /** Dispatched task session IDs belonging to soft-deleted spaces. */
  deletedAssignedSessionIds(preloadedDeleted?: ReadonlySet<string>): string[] {
    if (this.storeEmpty()) return [];
    const deleted = preloadedDeleted ?? this.deletedSpaceIds();
    if (deleted.size === 0) return [];
    const assignedSet = new Set(this.bunnyAssignedSessionIds());
    if (assignedSet.size === 0) return [];
    return this.bunny
      .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
      .from(bunnySpaceSessions)
      .all()
      .filter((row) => deleted.has(row.spaceId) && assignedSet.has(row.sessionId))
      .map((row) => row.sessionId);
  }

  rawSessionSpace(sessionId: string): string | undefined {
    if (this.storeEmpty()) return undefined;
    return this.bunny
      .select({ spaceId: bunnySpaceSessions.spaceId })
      .from(bunnySpaceSessions)
      .where(eq(bunnySpaceSessions.sessionId, sessionId))
      .get()?.spaceId;
  }

  isDeletedAssignedSession(sessionId: string): boolean {
    if (this.storeEmpty()) return false;
    const spaceId = this.rawSessionSpace(sessionId);
    if (!spaceId || this.isActiveSpace(spaceId)) return false;
    return Boolean(
      this.bunny
        .select({ taskId: bunnyAssignmentTasks.taskId })
        .from(bunnyAssignmentTasks)
        .where(eq(bunnyAssignmentTasks.sessionId, sessionId))
        .get(),
    );
  }

  sessionSpace(sessionId: string): string | undefined {
    if (this.storeEmpty()) return undefined;
    const spaceId = this.rawSessionSpace(sessionId);
    return spaceId && this.isActiveSpace(spaceId) ? spaceId : undefined;
  }

  /** Active session -> space links (soft-deleted spaces excluded). */
  spaceLinks(): ReadonlyMap<string, string> {
    if (this.storeEmpty()) return new Map();
    const active = this.activeSpaceIds();
    if (active.size === 0) return new Map();
    return new Map(
      this.bunny
        .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
        .from(bunnySpaceSessions)
        .all()
        .filter((row) => active.has(row.spaceId))
        .map((row) => [row.sessionId, row.spaceId]),
    );
  }

  bunnyAssignedSessionIds(): string[] {
    if (this.storeEmpty()) return [];
    return readBunnyAssignedSessionIds(this.bunny);
  }

  catalogVisibility(): CatalogVisibility {
    if (this.storeEmpty()) return { assigned: [], rootAgents: this.rootAgents };
    const deletedAssigned = this.deletedAssignedSessionIds();
    const deletedSet = new Set(deletedAssigned);
    return {
      assigned: this.bunnyAssignedSessionIds().filter((id) => !deletedSet.has(id)),
      rootAgents: this.rootAgents,
      ...(deletedAssigned.length > 0 ? { excludedSessions: deletedAssigned } : {}),
    };
  }

  catalogFacts(): BunnyCatalogFacts {
    if (this.storeEmpty()) {
      return {
        links: new Map(),
        imports: { page: () => [], find: () => undefined, countsBySpace: () => [] },
        assigned: [],
        rootAgents: this.rootAgents,
      };
    }
    const active = this.activeSpaceIds();
    const legacyDefault = active.has(LEGACY_DEFAULT_SPACE_ID) ? LEGACY_DEFAULT_SPACE_ID : undefined;
    return {
      links: this.spaceLinks(),
      imports: createImportedArtifacts(this.bunny, active),
      ...(legacyDefault ? { rootSpaceId: legacyDefault } : {}),
      ...this.catalogVisibility(),
    };
  }

  summary() {
    if (this.storeEmpty()) return { spaces: [] };
    const counts = new Map(
      spaceArtifactCounts(this.db, this.catalogFacts()).map((row) => [row.spaceId, row.count]),
    );
    const spaces = this.bunny
      .select()
      .from(bunnySpaces)
      .where(isNull(bunnySpaces.deletedAtMs))
      .orderBy(desc(bunnySpaces.createdAtMs), bunnySpaces.id)
      .all()
      .filter((space) => !this.isHiddenSpace(space.id))
      .map((space) => ({
        ...space,
        count: counts.get(space.id) ?? 0,
      }));
    return { spaces };
  }

  recordSpaceEvent(
    input: SpaceLedgerAppendInput,
    options: {
      readonly tx?: BunnyDb | BunnyTx;
      readonly spaceDeleted?: boolean;
      readonly touchSpace?: boolean;
      readonly sourceContextSnapshots?: readonly SpaceContextSnapshot[];
    } = {},
  ): { readonly entry: SpaceLedgerEntry; readonly inserted: boolean } {
    if (!options.tx && options.touchSpace) {
      const result = this.bunny.transaction((tx) => {
        const appended = appendSpaceLedger(tx, input);
        if (appended.inserted && !options.spaceDeleted) {
          this.touchSpaceRow(tx, input.spaceId, appended.entry.createdAtMs);
        }
        return appended;
      });
      if (result.inserted) {
        if (!options.spaceDeleted)
          settleInBackground(mirrorSpaceRowMeta(this.bunny, this.dataDir, input.spaceId));
        this.emitSpaceChanged(
          result.entry,
          options.spaceDeleted === true,
          options.sourceContextSnapshots,
        );
      }
      return result;
    }
    const targetDb = options.tx ?? this.bunny;
    const result = appendSpaceLedger(targetDb, input);
    if (result.inserted && !options.tx) {
      this.emitSpaceChanged(
        result.entry,
        options.spaceDeleted === true,
        options.sourceContextSnapshots,
      );
    }
    return result;
  }

  private emitSpaceChanged(
    entry: SpaceLedgerEntry,
    spaceDeleted: boolean,
    sourceContextSnapshots?: readonly SpaceContextSnapshot[],
  ): void {
    const effectivelyDeleted =
      spaceDeleted ||
      this.softDeletingSpaces.has(entry.spaceId) ||
      !this.isActiveSpace(entry.spaceId);
    try {
      this.runtimeHooks.onSpaceChanged?.({
        entry,
        triggerBriefRefresh: shouldTriggerSpaceBriefRefresh(entry.action, effectivelyDeleted),
        ...(sourceContextSnapshots?.length ? { sourceContextSnapshots } : {}),
      });
    } catch (error) {
      logger.warn(
        { spaceId: entry.spaceId, action: entry.action, error: errorMessage(error) },
        'Space change observer failed after ledger commit',
      );
    }
  }

  readLedger(input: {
    readonly spaceId: string;
    readonly limit?: number;
    readonly cursor?: string;
  }) {
    this.requireSpace(input.spaceId);
    return listSpaceLedgerPage(this.bunny, input);
  }

  recentLedger(spaceId: string, limit = 10): SpaceLedgerEntry[] {
    this.requireSpace(spaceId);
    return recentSpaceLedger(this.bunny, spaceId, limit);
  }

  ledgerAfterSeq(spaceId: string, afterSeq: number): SpaceLedgerEntry[] {
    return spaceLedgerAfterSeq(this.bunny, spaceId, afterSeq);
  }

  readBriefDigestedSeq(spaceId: string): number | undefined {
    if (this.storeEmpty()) return undefined;
    return readSpaceBriefDigestedSeq(this.bunny, spaceId);
  }

  writeBriefDigestedSeq(spaceId: string, seq: number): void {
    writeSpaceBriefDigestedSeq(this.bunny, spaceId, seq);
  }

  deleteBriefDigestedSeq(spaceId: string): void {
    if (this.storeEmpty()) return;
    deleteSpaceBriefDigestedSeq(this.bunny, spaceId);
    deleteSpaceContextActivityAt(this.bunny, spaceId);
  }

  /**
   * Synchronously records dispatched-task lifecycle actions into the owning space's ledger inside
   * the same Bunny-store transaction that committed the task history.
   */
  recordTaskHistoryEvents(tx: BunnyTx, events: readonly TaskHistoryEventForLedger[]): void {
    const insertedEntries = recordSpaceTaskHistoryEvents(tx, this.rootAgents, events);
    if (insertedEntries.length > 0) {
      queueMicrotask(() => {
        for (const entry of insertedEntries) {
          this.emitSpaceChanged(entry, this.softDeletingSpaces.has(entry.spaceId));
        }
      });
    }
  }

  async saveSpace(input: SaveSpaceInput, callOptions: SaveSpaceCallOptions = {}) {
    const id = input.id ?? randomUUID();
    await this.reviewSpaceText(this.spaceValues(input, callOptions.ignoreSpaceIds));
    const commit = async () => this.saveSpaceNow(id, input, callOptions);
    return callOptions.lockAlreadyHeld ? commit() : this.spaceWrites.run(id, commit);
  }

  private spaceValues(input: SaveSpaceInput, ignoreSpaceIds?: ReadonlySet<string>): SpaceValues {
    const current = input.id ? this.requireSpace(input.id) : undefined;
    const values = spaceChanges(input, current);
    const existing = this.bunny
      .select()
      .from(bunnySpaces)
      .where(isNull(bunnySpaces.deletedAtMs))
      .all()
      .find(
        (space) =>
          space.id !== current?.id && !ignoreSpaceIds?.has(space.id) && space.name === values.name,
      );
    if (existing)
      throw Object.assign(
        new ArtifactCatalogError(
          `Workline already exists: ${existing.id}`,
          409,
          'WORKLINE_ALREADY_EXISTS',
        ),
        { worklineId: existing.id },
      );
    return { current, values };
  }

  private async reviewSpaceText({ current, values }: SpaceValues) {
    const review = this.options.itemReview;
    if (!review) return;
    const en = isBunnyEnglishLocale();
    const checks: Promise<void>[] = [];
    if (values.name !== current?.name)
      checks.push(review.name.assertWritable(values.name, en ? 'Item name' : '事项名称'));
    if (values.objective !== (current?.objective ?? ''))
      checks.push(review.goal.assertWritable(values.objective, en ? 'Item goal' : '事项目标'));
    const refused = (await Promise.allSettled(checks)).find(
      (result) => result.status === 'rejected',
    );
    if (refused) throw refused.reason;
  }

  private buildSpaceUpsertPayload(current: SpaceRow | undefined, values: SpaceValues['values']) {
    if (!current) return { name: values.name, goal: values.objective, projects: values.projects };
    return {
      ...(current.name !== values.name ? { previousName: current.name, name: values.name } : {}),
      ...(current.objective !== values.objective
        ? { previousGoal: current.objective, goal: values.objective }
        : {}),
      ...(JSON.stringify(current.projects) !== JSON.stringify(values.projects)
        ? { projects: values.projects }
        : {}),
    };
  }

  private async saveSpaceNow(
    id: string,
    input: SaveSpaceInput,
    callOptions: SaveSpaceCallOptions = {},
  ) {
    const { current, values } = this.spaceValues(input, callOptions.ignoreSpaceIds);
    const now = this.nowMs();
    const actor = callOptions.actor ?? 'user';
    let ledgerEntry: SpaceLedgerEntry | undefined;
    const upsert = () =>
      this.bunny.transaction((tx) => {
        this.bunny
          .insert(bunnySpaces)
          .values({ id, ...values, createdAtMs: now, updatedAtMs: now })
          .onConflictDoUpdate({ target: bunnySpaces.id, set: { ...values, updatedAtMs: now } })
          .run();
        if (!callOptions.suppressLedger) {
          ledgerEntry = appendSpaceLedger(tx, {
            spaceId: id,
            action: current ? 'space.updated' : 'space.created',
            actor,
            payload: this.buildSpaceUpsertPayload(current, values),
            createdAtMs: now,
          }).entry;
        }
        callOptions.afterUpsertInTx?.(tx, now);
      });
    if (current) {
      upsert();
      await mirrorSpaceRowMeta(this.bunny, this.dataDir, id);
      if (current.objective !== values.objective)
        await this.syncContextGoal(this.directory(id), id, values.objective, { create: false });
    } else {
      await createStagedSpaceDirectory(
        this.dataDir,
        { id, ...values, createdAtMs: now, updatedAtMs: now, deletedAtMs: null },
        (staging) => this.syncContextGoal(staging, id, values.objective, { create: true }),
        () => {
          upsert();
          markBunnyFirstUse(this.bunny, 'space', now);
        },
      );
    }
    if (ledgerEntry) this.emitSpaceChanged(ledgerEntry, false);
    const saved = this.summary().spaces.find((space) => space.id === id);
    if (!saved) throw new Error(`Saved space missing from summary: ${id}`);
    if (!callOptions.suppressLedger) this.notifySpaceSnapshot(saved);
    return { space: saved };
  }

  private async syncContextGoal(
    directory: string,
    spaceId: string,
    goal: string,
    options: { readonly create: boolean },
  ): Promise<void> {
    try {
      await syncSpaceContextGoal(directory, goal, options);
    } catch (error) {
      logger.warn({ spaceId, error: errorMessage(error) }, 'Space context.md goal sync failed');
    }
  }

  /** Only updates `deletedAtMs` and `updatedAtMs`; never modifies item `name` or `objective`. */
  private softDeleteSpaceRow(tx: BunnyDb | BunnyTx, id: string, nowMs: number): void {
    tx.update(bunnySpaces)
      .set({ deletedAtMs: nowMs, updatedAtMs: nowMs })
      .where(eq(bunnySpaces.id, id))
      .run();
  }

  /** Monotonically advances `updatedAtMs` on an active space; never rewinds it or modifies item text. */
  private touchSpaceRow(tx: BunnyDb | BunnyTx, id: string, nowMs: number): void {
    tx.update(bunnySpaces)
      .set({ updatedAtMs: sql`MAX(${bunnySpaces.updatedAtMs}, ${nowMs})` })
      .where(and(eq(bunnySpaces.id, id), isNull(bunnySpaces.deletedAtMs)))
      .run();
  }

  readContext(id: string): {
    readonly goal: string;
    readonly summary: string;
    readonly revision: string;
    readonly directory: string;
    readonly source: SpaceContextSource;
  } {
    const space = this.requireSpace(id);
    const directory = this.directory(id);
    return { goal: space.objective, ...readSpaceContext(directory), directory };
  }

  async writeContext(
    input: {
      readonly id: string;
      readonly revision: string;
      readonly signal?: AbortSignal;
      readonly callerSessionId?: string;
    } & SpaceContextWrite,
  ) {
    this.requireSpace(input.id);
    const current = currentSpaceContext(this.directory(input.id), input);
    const nextSummary = nextSpaceContextSummary(current.summary, input);
    await this.reviewContext(input, {
      previousSummary: current.summary,
      nextSummary,
      callerSessionId: input.callerSessionId,
    });
    input.signal?.throwIfAborted();
    const result = await this.spaceWrites.run(input.id, async () => {
      const space = this.requireSpace(input.id);
      const directory = this.directory(input.id);
      const written = await writeSpaceContext(directory, {
        goal: space.objective,
        revision: input.revision,
        ...(input.sections ? { sections: input.sections } : { summary: input.summary }),
      });
      if (written.changed) {
        this.notifySpaceSnapshot(space, { directory, summary: written.summary });
      }
      return { ...written, goal: space.objective, directory };
    });
    const now = this.nowMs();
    if (result.changed) writeSpaceContextActivityAt(this.bunny, input.id, now);
    if (input.callerSessionId) {
      this.runtimeHooks.onBunnyContextWritten?.(input.id, now);
    } else if (result.changed) {
      this.recordSpaceEvent({
        spaceId: input.id,
        action: 'context.user_edited',
        actor: 'user',
        payload: { revision: result.revision },
        createdAtMs: now,
      });
    }
    return result;
  }

  /**
   * Background silent brief refresher write path: preserves `约定 / 已定事项 / 待定问题` on regular
   * changes, passes `reviewContext`, and commits under optimistic `revision` locking without
   * emitting a self-triggering change event.
   */
  async refreshContext(input: {
    readonly id: string;
    readonly revision: string;
    readonly summary: string;
    readonly preserveLockedDecisions: boolean;
    readonly signal?: AbortSignal;
  }) {
    this.requireSpace(input.id);
    const current = currentSpaceContext(this.directory(input.id), {
      revision: input.revision,
      summary: input.summary,
    });
    const mergedSummary = mergeRefreshedSpaceContextSummary(current.summary, input.summary, {
      preserveLockedDecisions: input.preserveLockedDecisions,
    });
    await this.reviewContext(
      { summary: mergedSummary },
      { previousSummary: current.summary, nextSummary: mergedSummary, allowRootByokFallback: true },
    );
    input.signal?.throwIfAborted();
    return this.spaceWrites.run(input.id, async () => {
      const space = this.requireSpace(input.id);
      const directory = this.directory(input.id);
      const written = await writeSpaceContext(directory, {
        goal: space.objective,
        revision: input.revision,
        summary: mergedSummary,
      });
      if (written.changed) {
        this.notifySpaceSnapshot(space, { directory, summary: written.summary });
      }
      return { ...written, goal: space.objective, directory, space };
    });
  }

  private async isByokCaller(callerSessionId?: string): Promise<boolean> {
    try {
      if (callerSessionId !== undefined) {
        return (await this.options.isByokSession?.(callerSessionId)) === true;
      }
      return (await this.options.isByokSession?.(undefined, { allowRootFallback: true })) === true;
    } catch {
      return false;
    }
  }

  private async reviewContext(
    input: SpaceContextWrite,
    opts: {
      readonly previousSummary: string;
      readonly nextSummary: string;
      readonly callerSessionId?: string;
      readonly allowRootByokFallback?: boolean;
    },
  ): Promise<void> {
    const gate = this.writeReview;
    if (!gate) return;
    const checkByok = opts.callerSessionId !== undefined || opts.allowRootByokFallback === true;
    if (checkByok && (await this.isByokCaller(opts.callerSessionId))) {
      const visible = extractChangedByokPanelBriefFields(opts.previousSummary, opts.nextSummary);
      if (visible.length > 0) await gate.assertAllWritable(visible);
      return;
    }
    const en = isBunnyEnglishLocale();
    const fields: ReadonlyArray<readonly [string, string]> = input.sections
      ? input.sections.flatMap((section, k) => [
          [
            section.heading,
            en ? `context.md section ${k + 1} (heading)` : `context.md 第 ${k + 1} 段（标题）`,
          ] as const,
          [
            section.content,
            en ? `context.md section ${k + 1} (body)` : `context.md 第 ${k + 1} 段（正文）`,
          ] as const,
        ])
      : [[input.summary, en ? 'Space context.md brief' : '空间 context.md 简报']];
    await gate.assertAllWritable(fields.map(([text, label]) => ({ text, label })));
  }

  async tidyContext(input: {
    readonly id: string;
    readonly revision: string;
    readonly summary: string;
    readonly nowMs: number;
  }) {
    this.requireSpace(input.id);
    const current = currentSpaceContext(this.directory(input.id), input);
    checkTidiedSpaceContext(current.summary, input.summary);
    await this.reviewTidied(input, current.summary);
    return this.spaceWrites.run(input.id, async () => {
      const space = this.requireSpace(input.id);
      const directory = this.directory(input.id);
      const written = await writeTidiedSpaceContext(directory, {
        goal: space.objective,
        revision: input.revision,
        summary: input.summary,
        nowMs: input.nowMs,
      });
      if (written.changed) {
        this.notifySpaceSnapshot(space, { directory, summary: written.summary });
      }
      return { ...written, goal: space.objective, directory };
    });
  }

  private async reviewTidied(
    input: { readonly id: string; readonly summary: string },
    previousSummary: string,
  ) {
    const gate = this.writeReview;
    if (!gate) return;
    const byok = await this.isByokCaller();
    try {
      if (byok) {
        const visible = extractChangedByokPanelBriefFields(previousSummary, input.summary);
        if (visible.length > 0) await gate.assertAllWritable(visible);
        return;
      }
      await gate.assertWritable(
        input.summary,
        isBunnyEnglishLocale() ? 'Space context.md tidied draft' : '空间 context.md 整理稿',
      );
    } catch (error) {
      if (error instanceof WriteReviewBlockedError)
        logger.warn(
          { spaceId: input.id, length: input.summary.length },
          'bunny.space_tidy.review_blocked',
        );
      throw error;
    }
  }
  getSpace(id: string) {
    this.requireSpace(id);
    const space = this.summary().spaces.find((item) => item.id === id);
    if (!space) throw codedCatalogError('Space not found', 404, 'SPACE_NOT_FOUND', { spaceId: id });
    const linked = this.bunny
      .select({ sessionId: bunnySpaceSessions.sessionId })
      .from(bunnySpaceSessions)
      .where(eq(bunnySpaceSessions.spaceId, id))
      .all()
      .map((row) => row.sessionId);
    return {
      space,
      sessions: spaceSourceSessions(this.db, id, { ...this.catalogFacts(), linked }),
    };
  }

  private async mirrorAll(spaceIds: readonly string[]) {
    for (const sid of spaceIds) await mirrorSpaceRowMeta(this.bunny, this.dataDir, sid);
  }

  private sessionLinkSharedPort() {
    return {
      spaceWrites: this.spaceWrites,
      rawSessionSpace: (sid: string) => this.rawSessionSpace(sid),
      requireSpace: (sid: string) => {
        this.requireSpace(sid);
      },
      touchSpaceRow: (tx: BunnyDb | BunnyTx, spaceId: string, atMs: number) =>
        this.touchSpaceRow(tx, spaceId, atMs),
      mirrorSpaces: (spaceIds: readonly string[]) => this.mirrorAll(spaceIds),
      db: this.db,
      bunnyDb: this.bunny,
      isActiveSpace: (spaceId: string) => this.isActiveSpace(spaceId),
      emitChanged: (entry: SpaceLedgerEntry) => this.emitSpaceChanged(entry, false),
      nowMs: () => this.nowMs(),
    };
  }

  async linkSession(input: { id: string; sessionId: string; actor?: BunnySpaceLedgerActor }) {
    return runLockedLinkOrdinarySession({
      ...this.sessionLinkSharedPort(),
      onLinked: (sid) => this.knownLinkedSessions.add(sid),
      rootAgents: this.rootAgents,
      spaceId: input.id,
      sessionId: input.sessionId,
      actor: input.actor ?? 'user',
    });
  }

  async unlinkSession(input: {
    sessionId: string;
    spaceId?: string;
    actor?: BunnySpaceLedgerActor;
  }) {
    return runLockedUnlinkOrdinarySession({
      ...this.sessionLinkSharedPort(),
      onUnlinked: (sid) => this.knownLinkedSessions.delete(sid),
      sessionId: input.sessionId,
      expectedSpaceId: input.spaceId,
      actor: input.actor,
    });
  }

  canMoveTask(input: { sessionId: string; fromSpaceId?: string; targetSpaceId: string }): boolean {
    if (this.storeEmpty()) return false;
    return canMoveDispatchedTask({
      db: this.db,
      bunnyDb: this.bunny,
      dataDir: this.dataDir,
      ...input,
      activeSpaceIds: this.activeSpaceIds(),
      isSessionTurnActive: this.runtimeHooks.isSessionTurnActive,
    });
  }

  async moveTasks(input: {
    readonly targetSpaceId: string;
    readonly sessionIds: readonly string[];
    readonly actor?: BunnySpaceLedgerActor;
  }) {
    const targetTrimmed = input.targetSpaceId.trim();
    const lockKeys = collectMoveTaskLockKeys(targetTrimmed, input.sessionIds, (sid) =>
      this.rawSessionSpace(sid),
    );
    return this.spaceWrites.runMany(lockKeys, async () => {
      this.requireSpace(targetTrimmed);
      return executeMoveSpaceTasks({
        db: this.db,
        bunnyDb: this.bunny,
        dataDir: this.dataDir,
        activeSpaceIds: this.activeSpaceIds(),
        isSessionTurnActive: this.runtimeHooks.isSessionTurnActive,
        ensureSessionFilesReady: this.runtimeHooks.ensureSessionFilesReady,
        onTasksMoved: this.runtimeHooks.onTasksMoved,
        touchSpaceRow: (tx, spaceId, atMs) => this.touchSpaceRow(tx, spaceId, atMs),
        mirrorSpaces: (spaceIds) => this.mirrorAll(spaceIds),
        emitChanged: (entry) => this.emitSpaceChanged(entry, false),
        nowMs: this.nowMs(),
        targetSpaceId: targetTrimmed,
        sessionIds: input.sessionIds,
        actor: input.actor,
      });
    });
  }
  private notifySpaceSnapshot(
    space: SpaceRow,
    options: {
      readonly directory?: string;
      readonly summary?: string;
      readonly deleted?: boolean;
      readonly commitSeq?: number;
    } = {},
  ): void {
    emitOrderedSpaceSnapshot({
      holder: this.snapshotOrder,
      onSpaceSnapshotChanged: this.runtimeHooks.onSpaceSnapshotChanged,
      space,
      directoryOf: (sid) => this.directory(sid),
      ...options,
    });
  }

  private emitSpaceSoftDeleted(spaceId: string, spaceRow?: SpaceRow, commitSeq?: number): void {
    this.runtimeHooks.onSpaceSoftDeleted?.(spaceId, spaceRow);
    if (spaceRow) this.notifySpaceSnapshot(spaceRow, { deleted: true, commitSeq });
  }

  private atomicMutationPort(
    lockedSpaceIds?: ReadonlySet<string>,
    committedSeqs?: Map<string, number>,
  ): AtomicSpaceMutationPort {
    return {
      db: this.db,
      bunnyDb: this.bunny,
      dataDir: this.dataDir,
      rootAgents: this.rootAgents,
      nowMs: this.nowMs(),
      activeSpaceIds: this.activeSpaceIds(),
      assignedSessionIds: new Set(this.bunnyAssignedSessionIds()),
      isSessionTurnActive: this.runtimeHooks.isSessionTurnActive,
      ensureSessionFilesReady: this.runtimeHooks.ensureSessionFilesReady,
      onTasksMoved: this.runtimeHooks.onTasksMoved,
      rewriteCronSpaceMarkers: this.runtimeHooks.rewriteCronSpaceMarkers,
      restoreCronSpaceMarkers: this.runtimeHooks.restoreCronSpaceMarkers,
      onSpaceSoftDeleted: (spaceId, spaceRow) =>
        this.emitSpaceSoftDeleted(spaceId, spaceRow, committedSeqs?.get(spaceId)),
      onSpacesCommitted: (spaceIds) =>
        recordCommittedSpaceSeqs(this.snapshotOrder, committedSeqs, spaceIds),
      migrateWorkingStateSpaceInTx: this.runtimeHooks.migrateWorkingStateSpaceInTx,
      markRetiringSpaces: (ids) => trackTemporaryIds(this.retiringSpaces, ids),
      markStagingSpaces: (ids) => trackTemporaryIds(this.stagingSpaces, ids),
      writeUnderFreeName,
      requireSpace: (spaceId) => this.requireSpace(spaceId),
      directoryOf: (spaceId) => this.directory(spaceId),
      readContextSummary: (spaceId) => this.readContext(spaceId).summary,
      summarySpaceOf: (spaceId) => this.summary().spaces.find((s) => s.id === spaceId),
      validateAndReviewSpace: async (input, ignoreSpaceIds) =>
        this.reviewSpaceText(this.spaceValues(input, ignoreSpaceIds)),
      saveSpaceInternal: (input, options) =>
        this.saveSpace(input, {
          actor: options.actor,
          suppressLedger: true,
          ignoreSpaceIds: options.ignoreSpaceIds,
          lockAlreadyHeld:
            options.lockAlreadyHeld === true && Boolean(input.id && lockedSpaceIds?.has(input.id)),
          afterUpsertInTx: options.afterUpsertInTx,
        }),
      softDeleteSpaceRow: (tx, spaceId, nowMs) => this.softDeleteSpaceRow(tx, spaceId, nowMs),
      mirrorDeleted: async (spaceId) => {
        await mirrorSpaceRowMeta(this.bunny, this.dataDir, spaceId, 'deleted');
      },
      emitSpaceChanged: (entry, spaceDeleted, sourceSnapshots) =>
        this.emitSpaceChanged(entry, spaceDeleted, sourceSnapshots),
    };
  }

  async mergeSpaces(input: {
    readonly sourceSpaceIds: readonly string[];
    readonly targetSpaceId: string;
    readonly name?: string;
    readonly goal?: string;
    readonly projects?: string[];
    readonly actor?: BunnySpaceLedgerActor;
  }) {
    const lockKeys = new Set<string>();
    const targetTrimmed = input.targetSpaceId.trim();
    if (targetTrimmed) lockKeys.add(targetTrimmed);
    for (const rawId of input.sourceSpaceIds) {
      const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
      if (trimmed) lockKeys.add(trimmed);
    }
    return this.spaceWrites.runMany(lockKeys, () =>
      runWithAtomicSnapshotOrder(
        this.snapshotOrder,
        Boolean(this.runtimeHooks.onSpaceSnapshotChanged),
        async (committedSeqs) => {
          const merged = await executeMergeSpaces(
            this.atomicMutationPort(lockKeys, committedSeqs),
            input,
          );
          this.notifySpaceSnapshot(merged.space, {
            commitSeq: committedSeqs?.get(merged.space.id),
          });
          return merged;
        },
      ),
    );
  }

  async splitSpace(input: {
    readonly sourceSpaceId: string;
    readonly targets: readonly SplitSpaceTargetInput[];
    readonly sourceName?: string;
    readonly sourceGoal?: string;
    readonly deleteSource?: boolean;
    readonly actor?: BunnySpaceLedgerActor;
  }) {
    const sourceTrimmed = input.sourceSpaceId.trim();
    const lockKeys = new Set<string>(sourceTrimmed ? [sourceTrimmed] : []);
    return this.spaceWrites.runMany(lockKeys, () =>
      runWithAtomicSnapshotOrder(
        this.snapshotOrder,
        Boolean(this.runtimeHooks.onSpaceSnapshotChanged),
        async (committedSeqs) => {
          const split = await executeSplitSpace(
            this.atomicMutationPort(lockKeys, committedSeqs),
            input,
          );
          if (split.sourceSpace) {
            this.notifySpaceSnapshot(split.sourceSpace, {
              commitSeq: committedSeqs?.get(split.sourceSpace.id),
            });
          }
          for (const target of split.targets) {
            this.notifySpaceSnapshot(target.space, {
              commitSeq: committedSeqs?.get(target.space.id),
            });
          }
          return split;
        },
      ),
    );
  }

  private openDispatchedTaskIdsInSpace(spaceId: string): string[] {
    return this.storeEmpty() ? [] : readOpenDispatchedTaskIdsInSpace(this.bunny, spaceId);
  }

  async deleteSpace(id: string, options: { readonly actor?: BunnySpaceLedgerActor } = {}) {
    this.requireSpace(id);
    const actor = options.actor ?? 'user';
    return this.spaceWrites.run(id, () =>
      executeSoftDeleteSpace({
        bunnyDb: this.bunny,
        dataDir: this.dataDir,
        id,
        actor,
        nowMs: () => this.nowMs(),
        softDeletingSpaces: this.softDeletingSpaces,
        requireStoredActiveSpace: (sid) => this.requireStoredActiveSpace(sid),
        openDispatchedTaskIdsInSpace: (sid) => this.openDispatchedTaskIdsInSpace(sid),
        cancelSpaceOpenTasks: this.runtimeHooks.cancelSpaceOpenTasks,
        softDeleteSpaceRow: (tx, sid, atMs) => this.softDeleteSpaceRow(tx, sid, atMs),
        deleteBriefDigestedSeq: (sid) => this.deleteBriefDigestedSeq(sid),
        emitSpaceSoftDeleted: (sid, row) => this.emitSpaceSoftDeleted(sid, row),
        emitSpaceChanged: (entry, spaceDeleted) => this.emitSpaceChanged(entry, spaceDeleted),
      }),
    );
  }

  async importFile(
    input: { name: string; contentBase64: string; spaceId?: string },
    options: { readonly actor?: BunnySpaceLedgerActor } = {},
  ) {
    const spaceId = input.spaceId?.trim();
    if (!spaceId) throw new ArtifactCatalogError('Space required');
    this.requireSpace(spaceId);
    const imported = await this.spaceWrites.run(spaceId, () =>
      executeImportSpaceFile({
        bunnyDb: this.bunny,
        spaceId,
        input,
        actor: options.actor ?? 'user',
        nowMs: this.nowMs(),
        requireSpace: (sid) => this.requireSpace(sid),
        directoryOf: (sid) => this.directory(sid),
        resolveArtifact: (aid) => this.resolve(aid),
        emitChanged: (entry) => this.emitSpaceChanged(entry, false),
      }),
    );
    try {
      this.runtimeHooks.onSpaceFileImported?.(imported.artifact);
    } catch {
      /* The file and catalog row are committed. */
    }
    return imported;
  }

  private requireStoredActiveSpace(id: string) {
    const space = this.bunny
      .select()
      .from(bunnySpaces)
      .where(and(eq(bunnySpaces.id, id), isNull(bunnySpaces.deletedAtMs)))
      .get();
    if (!space) throw codedCatalogError('Space not found', 404, 'SPACE_NOT_FOUND', { spaceId: id });
    return space;
  }

  private requireSpace(id: string) {
    if (this.isHiddenSpace(id)) {
      throw codedCatalogError('Space not found', 404, 'SPACE_NOT_FOUND', { spaceId: id });
    }
    return this.requireStoredActiveSpace(id);
  }

  async reconcileSpaceMirrors(
    options: { readonly sessionLinks?: SessionOrphanGuard } = {},
  ): Promise<{
    readonly rewritten: string[];
    readonly orphans: string[];
    readonly duplicates: string[];
    readonly sessionLinks?: SessionOrphanSweepOutcome;
  }> {
    return executeReconcileSpaceMirrors({
      db: this.db,
      bunnyDb: this.bunny,
      dataDir: this.dataDir,
      spaceWrites: this.spaceWrites,
      sessionLinks: options.sessionLinks,
      isSessionTurnActive: this.runtimeHooks.isSessionTurnActive,
      directoryOf: (spaceId) => this.directory(spaceId),
      reconcileSpace: (space) =>
        reconcileSpaceDirectoryMirror(this.bunny, this.dataDir, space, (staging) =>
          this.syncContextGoal(staging, space.id, space.objective, { create: true }),
        ),
      reloadLinkedSessions: () => this.reloadLinkedSessions(),
    });
  }

  private resolve(id: string) {
    const parts = parseArtifactId(id);
    if (!parts) throw new ArtifactCatalogError('Invalid artifact id');
    const row = findArtifactCatalogRow(this.db, this.catalogFacts(), parts[0], parts[1]);
    if (!row) throw new ArtifactCatalogError('Artifact not found', 404);
    return row;
  }
}
