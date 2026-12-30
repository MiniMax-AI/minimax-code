import { abortError } from '../operations/git-process.js';
import {
  addGitObservation,
  measureGitRead,
  gitWatcherErrorCode,
  type GitReadTrace,
} from '../git-read-observation.js';
import { randomUUID } from 'node:crypto';
import {
  clearWorkspaceEntries,
  currentWorkspaceSnapshotId,
  evictOldestIdleWorkspaceEntry,
  isCurrentWorkspaceSnapshot,
  releaseWorkspaceEntry,
  trimIdleWorkspaceEntries,
} from './snapshot-entry-cache.js';
import {
  createDeferred,
  publishWorkspaceGitChanged,
  StaleWorkspaceGitSnapshotError,
  WorkspaceGitSnapshotManagerClosedError,
  WorkspaceGitSnapshotReleasedError,
  type GitChangesMode,
  type InFlightCompute,
  type InFlightComputeState,
  type InFlightOutcome,
  type VersionedValue,
  type WorkspaceEntry,
  type WorkspaceGitChangedEvent,
  type WorkspaceGitChangeKind,
  type WorkspaceGitSnapshot,
  type WorkspaceGitSnapshotManagerOptions,
} from './snapshot-support.js';

const DEFAULT_MAX_CHANGES_ATTEMPTS = 3;
const DEFAULT_MAX_WORKSPACES = 32;

type AcquiredCompute<T> =
  | { cached: VersionedValue<T>; compute?: undefined }
  | { cached?: undefined; compute: InFlightCompute<T> };

interface ChangesAttemptOutcome<T> {
  result?: WorkspaceGitSnapshot<T>;
  mutationRetry: boolean;
}

async function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw abortError();
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function awaitInFlightOutcome<T>(
  compute: InFlightCompute<T>,
  signal?: AbortSignal,
): Promise<VersionedValue<T>> {
  const outcome = await raceWithSignal(compute.outcome, signal);
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

function createInFlightCompute<T>(params: {
  snapshotId: string;
  startMutationSequence: number;
  controller: AbortController;
  pinned: boolean;
  start: (state: InFlightComputeState) => Promise<InFlightOutcome<T>>;
}): InFlightCompute<T> {
  const state: InFlightComputeState = {
    snapshotId: params.snapshotId,
    startMutationSequence: params.startMutationSequence,
    controller: params.controller,
    consumers: 1,
    pinned: params.pinned,
    settled: false,
  };
  const outcome = params.start(state);
  return Object.assign(state, { outcome });
}

export type {
  GitChangesMode,
  WorkspaceGitChangedEvent,
  WorkspaceGitChangeKind,
  WorkspaceGitSnapshot,
  WorkspaceGitSnapshotManagerOptions,
  WorkspaceGitWatchCallbacks,
  WorkspaceGitWatchHandle,
} from './snapshot-support.js';

/**
 * Runtime-owned source of truth for one Git snapshot per workspace.
 *
 * In-flight work and completed values share the same snapshot id. A watcher or
 * mutation advances that id before a later request can join the old work. A
 * request that crosses the boundary retries against the new id instead of
 * returning an apparently precise stale result.
 */
export class WorkspaceGitSnapshotManager<TBase, TFull, TMetadata = never> {
  private readonly entries = new Map<string, WorkspaceEntry<TBase, TFull, TMetadata>>();
  private readonly instanceId: string;
  private readonly maxWorkspaces: number;
  private readonly maxChangesAttempts: number;
  private readonly reuseCompletedResults: boolean;
  private readonly changeNotificationWindowMs: number;
  private snapshotSequence = 0;
  private usageSequence = 0;
  private closed = false;

  constructor(
    private readonly options: WorkspaceGitSnapshotManagerOptions<TBase, TFull, TMetadata>,
  ) {
    this.instanceId = options.instanceId ?? randomUUID();
    this.maxWorkspaces = Math.max(1, options.maxWorkspaces ?? DEFAULT_MAX_WORKSPACES);
    this.maxChangesAttempts = Math.max(
      1,
      Math.trunc(options.maxChangesAttempts ?? DEFAULT_MAX_CHANGES_ATTEMPTS),
    );
    this.reuseCompletedResults = options.reuseCompletedResults !== false;
    this.changeNotificationWindowMs = Math.max(0, options.changeNotificationWindowMs ?? 0);
  }

  getChanges(
    workspace: string,
    mode: 'fast',
    trace?: GitReadTrace,
    signal?: AbortSignal,
  ): Promise<WorkspaceGitSnapshot<TBase>>;
  getChanges(
    workspace: string,
    mode: 'full',
    trace?: GitReadTrace,
    signal?: AbortSignal,
  ): Promise<WorkspaceGitSnapshot<TFull>>;
  async getChanges(
    workspace: string,
    mode: GitChangesMode,
    trace?: GitReadTrace,
    signal?: AbortSignal,
  ): Promise<WorkspaceGitSnapshot<TBase | TFull>> {
    let watcherRetries = 0;
    for (;;) {
      if (signal?.aborted) throw abortError();
      const entry = this.getOrCreateEntry(workspace);
      entry.activeReaders += 1;
      const finalAttempt = watcherRetries >= this.maxChangesAttempts - 1;
      let mutationRetry = false;
      try {
        addGitObservation(trace, 'attempts');
        if (trace) {
          trace.workspace_key = entry.observationKey;
          trace.start_snapshot ??= entry.snapshotId;
        }
        const outcome = await this.readChangesAttempt({
          entry,
          mode,
          trace,
          signal,
          finalAttempt,
        });
        if (outcome.result) return outcome.result;
        mutationRetry = outcome.mutationRetry;
      } finally {
        if (trace) {
          trace.end_snapshot = entry.snapshotId;
          trace.watcher_healthy = entry.watcherHealthy;
          trace.watcher_error = entry.watcherErrorCode ?? 'none';
          trace.invalidation_reason = entry.lastInvalidationReason ?? 'none';
        }
        this.finishRead(entry);
      }
      if (!mutationRetry) watcherRetries += 1;
    }
  }

  private async readChangesAttempt(params: {
    entry: WorkspaceEntry<TBase, TFull, TMetadata>;
    mode: GitChangesMode;
    trace: GitReadTrace | undefined;
    signal: AbortSignal | undefined;
    finalAttempt: boolean;
  }): Promise<ChangesAttemptOutcome<TBase | TFull>> {
    const { entry, mode, trace, signal, finalAttempt } = params;
    await raceWithSignal(
      measureGitRead(trace, 'watcher_setup_ms', () => this.ensureWatcher(entry)),
      signal,
    );
    await this.waitForReadBarrier(entry, trace, signal);
    this.beginReadGeneration(entry);
    const requestSnapshotId = entry.snapshotId;
    const startMutationSequence = entry.mutationSequence;
    const acquired = this.acquireChangesCompute(entry, mode, trace, finalAttempt);
    try {
      const result = await this.awaitChangesCompute(acquired, mode, trace, signal);
      await raceWithSignal(
        measureGitRead(trace, 'classification_wait_ms', () =>
          this.waitForPathClassification(entry),
        ),
        signal,
      );
      return await this.settleChangesAttempt({
        entry,
        result,
        finalAttempt,
        startMutationSequence,
        trace,
        signal,
      });
    } catch (error) {
      return this.handleChangesFailure({
        entry,
        requestSnapshotId,
        startMutationSequence,
        finalAttempt,
        error,
        trace,
        signal,
      });
    } finally {
      this.releaseChangesCompute(entry, mode, acquired);
    }
  }

  private acquireChangesCompute(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    mode: GitChangesMode,
    trace: GitReadTrace | undefined,
    finalAttempt: boolean,
  ): AcquiredCompute<TBase> | AcquiredCompute<TFull> {
    return mode === 'fast'
      ? this.acquireBase(entry, trace, finalAttempt)
      : this.acquireFull(entry, trace, finalAttempt);
  }

  private async awaitChangesCompute(
    acquired: AcquiredCompute<TBase> | AcquiredCompute<TFull>,
    mode: GitChangesMode,
    trace: GitReadTrace | undefined,
    signal: AbortSignal | undefined,
  ): Promise<VersionedValue<TBase | TFull>> {
    const result = await measureGitRead<VersionedValue<TBase | TFull>>(
      trace,
      mode === 'fast' ? 'base_wait_ms' : 'full_wait_ms',
      async () => {
        if (acquired.cached) return acquired.cached;
        const outcome: Promise<InFlightOutcome<TBase | TFull>> = acquired.compute.outcome;
        const settled = await raceWithSignal(outcome, signal);
        if (!settled.ok) throw settled.error;
        return settled.value;
      },
    );
    if (signal?.aborted) throw abortError();
    return result;
  }

  private releaseChangesCompute(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    mode: GitChangesMode,
    acquired: AcquiredCompute<TBase> | AcquiredCompute<TFull>,
  ): void {
    if (!acquired.compute) return;
    if (mode === 'fast') {
      this.releaseBaseConsumer(entry, acquired.compute as InFlightCompute<TBase>);
    } else {
      this.releaseFullConsumer(entry, acquired.compute as InFlightCompute<TFull>);
    }
  }

  private async settleChangesAttempt(params: {
    entry: WorkspaceEntry<TBase, TFull, TMetadata>;
    result: VersionedValue<TBase | TFull>;
    finalAttempt: boolean;
    startMutationSequence: number;
    trace: GitReadTrace | undefined;
    signal: AbortSignal | undefined;
  }): Promise<ChangesAttemptOutcome<TBase | TFull>> {
    const { entry, result, finalAttempt, startMutationSequence, trace, signal } = params;
    if (this.isStableResult(entry, result.snapshotId)) {
      return { result, mutationRetry: false };
    }
    if (entry.disposed) throw new WorkspaceGitSnapshotReleasedError();
    if (this.canReturnFinalAttempt(entry, finalAttempt, startMutationSequence)) {
      return { result: { ...result, stale: true }, mutationRetry: false };
    }
    const mutationRetry = this.isMutationRetry(entry, startMutationSequence);
    await this.waitForReadBarrier(entry, trace, signal);
    return { mutationRetry };
  }

  private canReturnFinalAttempt(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    finalAttempt: boolean,
    startMutationSequence: number,
  ): boolean {
    return (
      finalAttempt &&
      this.isCurrentEntry(entry) &&
      !entry.mutating &&
      entry.mutationSequence === startMutationSequence &&
      !this.closed
    );
  }

  private isMutationRetry(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    startMutationSequence: number,
  ): boolean {
    return entry.mutating || entry.mutationSequence !== startMutationSequence;
  }

  private async handleChangesFailure(params: {
    entry: WorkspaceEntry<TBase, TFull, TMetadata>;
    requestSnapshotId: string;
    startMutationSequence: number;
    finalAttempt: boolean;
    error: unknown;
    trace: GitReadTrace | undefined;
    signal: AbortSignal | undefined;
  }): Promise<ChangesAttemptOutcome<TBase | TFull>> {
    const { entry, requestSnapshotId, startMutationSequence, finalAttempt, error, trace, signal } =
      params;
    if (signal?.aborted) throw abortError();
    await this.waitForReadBarrier(entry, trace, signal);
    if (signal?.aborted) throw abortError();
    if (this.closed) throw new WorkspaceGitSnapshotManagerClosedError();
    if (error instanceof WorkspaceGitSnapshotReleasedError || entry.disposed) {
      throw new WorkspaceGitSnapshotReleasedError();
    }
    const mutationRetry = this.isMutationRetry(entry, startMutationSequence);
    if (
      this.shouldRetryChangesFailure({
        entry,
        requestSnapshotId,
        error,
        finalAttempt,
        mutationRetry,
      })
    ) {
      return { mutationRetry };
    }
    throw error;
  }

  private shouldRetryChangesFailure(params: {
    entry: WorkspaceEntry<TBase, TFull, TMetadata>;
    requestSnapshotId: string;
    error: unknown;
    finalAttempt: boolean;
    mutationRetry: boolean;
  }): boolean {
    const { entry, requestSnapshotId, error, finalAttempt, mutationRetry } = params;
    if (finalAttempt && !mutationRetry) return false;
    if (error instanceof StaleWorkspaceGitSnapshotError) return true;
    return !this.isCurrentEntry(entry) || entry.snapshotId !== requestSnapshotId || entry.mutating;
  }

  async getMetadata(workspace: string): Promise<WorkspaceGitSnapshot<TMetadata>> {
    const loader = this.options.loadMetadata;
    if (!loader) {
      throw new Error('WorkspaceGitSnapshotManager metadata loader is not configured');
    }
    for (;;) {
      const entry = this.getOrCreateEntry(workspace);
      entry.activeReaders += 1;
      try {
        const result = await this.readMetadataAttempt(entry, loader);
        if (result) return result;
      } finally {
        this.finishRead(entry);
      }
    }
  }

  private async readMetadataAttempt(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    loader: (workspace: string) => Promise<TMetadata>,
  ): Promise<WorkspaceGitSnapshot<TMetadata> | undefined> {
    await this.ensureWatcher(entry);
    await this.waitForReadBarrier(entry);
    this.beginReadGeneration(entry);
    if (entry.metadata !== undefined) {
      return { snapshotId: entry.snapshotId, value: entry.metadata };
    }
    const revision = entry.metadataRevision;
    const request = entry.metadataRequest ?? this.startMetadataRequest(entry, revision, loader);
    try {
      const result = await request;
      await this.waitForPathClassification(entry);
      if (this.isStableMetadata(entry, result.revision)) {
        return { snapshotId: entry.snapshotId, value: result.value };
      }
      await this.waitForReadBarrier(entry);
      if (entry.disposed) throw new WorkspaceGitSnapshotReleasedError();
      return undefined;
    } catch (error) {
      return this.handleMetadataFailure(entry, revision, error);
    }
  }

  private async handleMetadataFailure(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    revision: number,
    error: unknown,
  ): Promise<undefined> {
    await this.waitForReadBarrier(entry);
    if (this.closed) throw new WorkspaceGitSnapshotManagerClosedError();
    if (error instanceof WorkspaceGitSnapshotReleasedError || entry.disposed) {
      throw new WorkspaceGitSnapshotReleasedError();
    }
    if (!this.isCurrentEntry(entry)) return undefined;
    if (entry.metadataRevision !== revision || entry.mutating) return undefined;
    throw error;
  }

  private isStableMetadata(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    revision: number,
  ): boolean {
    return this.isCurrentEntry(entry) && !entry.mutating && entry.metadataRevision === revision;
  }

  private finishRead(entry: WorkspaceEntry<TBase, TFull, TMetadata>): void {
    entry.activeReaders -= 1;
    if (entry.activeReaders === 0) {
      entry.readGenerationSnapshotId = undefined;
      if (!this.canReuseCompleted(entry)) {
        entry.base = undefined;
        entry.full = undefined;
        entry.metadata = undefined;
      }
    }
    this.trimEntries();
  }

  currentSnapshotId(workspace: string): string | undefined {
    return currentWorkspaceSnapshotId(this.entries, workspace);
  }

  /** Associates a caller-visible spelling with the canonical snapshot owner. */
  registerWorkspaceAlias(workspace: string, alias: string): void {
    const entry = this.getOrCreateEntry(workspace);
    if (alias !== workspace) entry.aliases.add(alias);
  }

  /**
   * Establishes the workspace watcher without running a Git status query.
   * Probe uses this boundary so a non-Git directory can observe a later
   * `git init` while ordinary file churn remains query-free.
   */
  async observeWorkspace(workspace: string): Promise<void> {
    const entry = this.getOrCreateEntry(workspace);
    entry.activeReaders += 1;
    try {
      await this.ensureWatcher(entry);
      if (!this.isCurrentEntry(entry) || entry.disposed) {
        throw new WorkspaceGitSnapshotReleasedError();
      }
    } finally {
      this.finishRead(entry);
    }
  }

  /** Retires one workspace generation and closes every resource owned by it. */
  releaseWorkspace(workspace: string): boolean {
    return releaseWorkspaceEntry(this.entries, workspace);
  }

  isCurrentSnapshot(workspace: string, snapshotId: string): boolean {
    return isCurrentWorkspaceSnapshot(this.entries, workspace, snapshotId);
  }

  invalidate(
    workspace: string,
    options: {
      kind?: WorkspaceGitChangeKind;
      notify?: boolean;
      reason?: WorkspaceGitChangedEvent['reason'];
    } = {},
  ): string {
    const entry = this.getOrCreateEntry(workspace);
    const kind = options.kind ?? 'repository';
    this.advanceSnapshot(entry, kind, options.reason ?? 'manual');
    if (options.notify !== false) {
      this.publishChanged(entry, kind, options.reason ?? 'manual');
    }
    return entry.snapshotId;
  }

  /** Serializes product-owned Git writes and exposes only the final state to readers. */
  async runMutation<T>(
    workspace: string,
    kind: WorkspaceGitChangeKind,
    operation: () => Promise<T>,
  ): Promise<T> {
    const entry = this.getOrCreateEntry(workspace);
    entry.mutationReservations += 1;
    try {
      const previous = entry.mutationTail;
      const gate = createDeferred();
      entry.mutationTail = this.appendMutationBarrier(previous, gate.promise);
      await this.waitForSettledBarrier(previous);
      if (!this.isCurrentEntry(entry)) {
        gate.resolve();
        if (this.closed) throw new WorkspaceGitSnapshotManagerClosedError();
        throw new WorkspaceGitSnapshotReleasedError();
      }

      entry.mutating = true;
      entry.mutationSequence += 1;
      entry.mutationObservedKind = undefined;
      this.resolvePendingValidation(entry);
      this.advanceSnapshot(entry, kind);
      try {
        return await operation();
      } finally {
        const finalKind = this.mergeChangeKind(entry.mutationObservedKind, kind);
        entry.mutationObservedKind = undefined;
        entry.mutating = false;
        entry.mutationSequence += 1;
        this.advanceSnapshot(entry, finalKind);
        try {
          this.publishChanged(entry, finalKind, 'mutation');
        } finally {
          gate.resolve();
        }
      }
    } finally {
      entry.mutationReservations -= 1;
      this.trimEntries();
    }
  }

  private async appendMutationBarrier(previous: Promise<void>, next: Promise<void>): Promise<void> {
    await this.waitForSettledBarrier(previous);
    await next;
  }

  private async waitForSettledBarrier(barrier: Promise<void>): Promise<void> {
    try {
      await barrier;
    } catch {
      // A failed product operation cannot poison the workspace mutation queue.
    }
  }

  invalidateAll(reason: WorkspaceGitChangedEvent['reason'] = 'manual'): void {
    for (const entry of this.entries.values()) {
      this.advanceSnapshot(entry, 'repository', reason);
      this.publishChanged(entry, 'repository', reason);
    }
  }

  clear(): void {
    clearWorkspaceEntries(this.entries);
  }

  /** Permanently releases this runtime-owned manager and prevents resource resurrection. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clear();
  }

  private getOrCreateEntry(workspace: string): WorkspaceEntry<TBase, TFull, TMetadata> {
    if (this.closed) throw new WorkspaceGitSnapshotManagerClosedError();
    const existing = this.entries.get(workspace);
    if (existing) {
      existing.lastUsed = ++this.usageSequence;
      return existing;
    }

    this.evictIfNeeded();
    const observationKey = this.nextSnapshotId();
    const entry = {
      workspace,
      observationKey,
      activeBaseLoads: 0,
      activeFullLoads: 0,
      aliases: new Set<string>(),
      snapshotId: observationKey,
      metadataRevision: 0,
      activeComputeControllers: new Set<AbortController>(),
      watcherHealthy: this.options.startWatcher === undefined,
      watcherSetup: Promise.resolve(),
      watcherSetupAttempts: 0,
      watcherSetupPending: false,
      watcherErrorReported: false,
      mutationTail: Promise.resolve(),
      mutating: false,
      mutationSequence: 0,
      mutationObservedKind: undefined,
      mutationReservations: 0,
      activeReaders: 0,
      lastUsed: ++this.usageSequence,
      disposed: false,
    } satisfies WorkspaceEntry<TBase, TFull, TMetadata>;
    this.entries.set(workspace, entry);
    entry.watcherSetup = this.scheduleWatcherSetup(entry);
    return entry;
  }

  /**
   * A failed watcher is retried only when the next product read arrives. The
   * setup itself is singleflight, so progressive fast/full readers do not each
   * create a watcher and persistent failures do not create a background loop.
   */
  private async ensureWatcher(entry: WorkspaceEntry<TBase, TFull, TMetadata>): Promise<void> {
    const setupWasPending = entry.watcherSetupPending;
    await entry.watcherSetup;
    if (
      setupWasPending ||
      !this.options.startWatcher ||
      entry.watcherHealthy ||
      entry.readGenerationSnapshotId === entry.snapshotId ||
      !this.isCurrentEntry(entry)
    ) {
      return;
    }
    await this.scheduleWatcherSetup(entry);
  }

  private scheduleWatcherSetup(entry: WorkspaceEntry<TBase, TFull, TMetadata>): Promise<void> {
    if (!this.options.startWatcher || entry.watcherSetupPending || !this.isCurrentEntry(entry)) {
      return entry.watcherSetup;
    }
    entry.watcherSetupPending = true;
    const recovering = entry.watcherSetupAttempts > 0;
    entry.watcherSetupAttempts += 1;
    const setup = this.startWatcherAndClearPending(entry, recovering);
    entry.watcherSetup = setup;
    return setup;
  }

  private async startWatcherAndClearPending(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    recovering: boolean,
  ): Promise<void> {
    try {
      await this.startWatcher(entry, recovering);
    } finally {
      entry.watcherSetupPending = false;
    }
  }

  private async startWatcher(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    recovering: boolean,
  ): Promise<void> {
    if (!this.options.startWatcher) return;
    let setupFailed = false;
    try {
      const watcher = await this.options.startWatcher(entry.workspace, {
        onPotentialChange: () => this.onPotentialChange(entry),
        onIgnoredOnly: () => this.onIgnoredOnly(entry),
        onChange: (kind) => this.onWatcherChange(entry, kind),
        onError: (error) => {
          setupFailed = true;
          this.onWatcherError(entry, error);
        },
      });
      if (!this.isCurrentEntry(entry) || setupFailed) {
        watcher.close();
        return;
      }
      entry.watcher = watcher;
      if (recovering) this.advanceSnapshot(entry, 'repository', 'recovery');
      entry.watcherHealthy = true;
      entry.watcherErrorCode = undefined;
      entry.watcherErrorReported = false;
    } catch (error) {
      if (!setupFailed) this.onWatcherError(entry, error);
    }
  }

  private onPotentialChange(entry: WorkspaceEntry<TBase, TFull, TMetadata>): void {
    if (!this.isCurrentEntry(entry)) return;
    if (entry.mutating) {
      return;
    }
    entry.pendingValidation ??= createDeferred();
  }

  private onIgnoredOnly(entry: WorkspaceEntry<TBase, TFull, TMetadata>): void {
    if (!this.isCurrentEntry(entry)) return;
    this.resolvePendingValidation(entry);
  }

  private onWatcherChange(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    kind: WorkspaceGitChangeKind,
  ): void {
    if (!this.isCurrentEntry(entry)) return;
    if (entry.mutating) {
      entry.mutationObservedKind = this.mergeChangeKind(entry.mutationObservedKind, kind);
      this.resolvePendingValidation(entry);
      return;
    }
    this.advanceSnapshot(entry, kind, 'watcher');
    this.resolvePendingValidation(entry);
    this.publishChanged(entry, kind, 'watcher');
  }

  private onWatcherError(entry: WorkspaceEntry<TBase, TFull, TMetadata>, error: unknown): void {
    if (!this.isCurrentEntry(entry)) return;
    const shouldPublish = !entry.watcherErrorReported;
    entry.watcherErrorReported = true;
    if (entry.mutating) entry.mutationObservedKind = 'repository';
    entry.watcher?.close();
    entry.watcher = undefined;
    entry.watcherHealthy = false;
    entry.watcherErrorCode = gitWatcherErrorCode(error);
    this.advanceSnapshot(entry, 'repository', 'watcher-error');
    this.resolvePendingValidation(entry);
    if (shouldPublish) this.publishChanged(entry, 'repository', 'watcher-error');
  }

  private acquireBase(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    trace: GitReadTrace | undefined,
    pinned: boolean,
  ): AcquiredCompute<TBase> {
    if (trace) trace.base_compute_id = `${entry.snapshotId}:base`;
    if (entry.base?.snapshotId === entry.snapshotId) {
      addGitObservation(trace, 'base_cache_hits');
      return { cached: entry.base };
    }
    if (entry.baseRequest && !entry.baseRequest.controller.signal.aborted) {
      addGitObservation(trace, 'base_inflight_joins');
      entry.baseRequest.consumers += 1;
      if (pinned) entry.baseRequest.pinned = true;
      return { compute: entry.baseRequest };
    }

    const snapshotId = entry.snapshotId;
    const controller = new AbortController();
    entry.activeComputeControllers.add(controller);
    const compute = createInFlightCompute<TBase>({
      snapshotId,
      startMutationSequence: entry.mutationSequence,
      controller,
      pinned,
      start: (handle) => this.loadBaseRequestAndClear(entry, handle, trace),
    });
    entry.baseRequest = compute;
    return { compute };
  }

  private releaseBaseConsumer(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    compute: InFlightCompute<TBase>,
  ): void {
    compute.consumers -= 1;
    if (compute.consumers <= 0 && !compute.settled) {
      if (entry.baseRequest === compute) entry.baseRequest = undefined;
      compute.controller.abort();
    }
  }

  private async loadBaseRequestAndClear(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    compute: InFlightComputeState,
    trace?: GitReadTrace,
  ): Promise<InFlightOutcome<TBase>> {
    const { snapshotId } = compute;
    addGitObservation(trace, 'base_loads');
    entry.activeBaseLoads += 1;
    if (trace)
      trace.max_active_base_loads = Math.max(
        trace.max_active_base_loads ?? 0,
        entry.activeBaseLoads,
      );
    try {
      const value = await measureGitRead(trace, 'base_compute_ms', () =>
        this.options.loadBase(entry.workspace, trace, compute.controller.signal),
      );
      const result = { snapshotId, value };
      if (this.isStableResult(entry, snapshotId)) entry.base = result;
      return { ok: true, value: result };
    } catch (error) {
      return { ok: false, error };
    } finally {
      compute.settled = true;
      entry.activeBaseLoads -= 1;
      entry.activeComputeControllers.delete(compute.controller);
      if (entry.baseRequest?.controller === compute.controller) entry.baseRequest = undefined;
      this.trimEntries();
    }
  }

  private acquireFull(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    trace: GitReadTrace | undefined,
    pinned: boolean,
  ): AcquiredCompute<TFull> {
    if (trace) trace.full_compute_id = `${entry.snapshotId}:full`;
    if (entry.full?.snapshotId === entry.snapshotId) {
      addGitObservation(trace, 'full_cache_hits');
      return { cached: entry.full };
    }
    if (entry.fullRequest && !entry.fullRequest.controller.signal.aborted) {
      addGitObservation(trace, 'full_inflight_joins');
      entry.fullRequest.consumers += 1;
      if (pinned) {
        entry.fullRequest.pinned = true;
        if (entry.baseRequest?.snapshotId === entry.fullRequest.snapshotId) {
          entry.baseRequest.pinned = true;
        }
      }
      return { compute: entry.fullRequest };
    }

    const snapshotId = entry.snapshotId;
    const controller = new AbortController();
    entry.activeComputeControllers.add(controller);
    const compute = createInFlightCompute<TFull>({
      snapshotId,
      startMutationSequence: entry.mutationSequence,
      controller,
      pinned,
      start: (handle) => this.loadFullRequestAndClear(entry, handle, trace),
    });
    entry.fullRequest = compute;
    return { compute };
  }

  private releaseFullConsumer(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    compute: InFlightCompute<TFull>,
  ): void {
    compute.consumers -= 1;
    if (compute.consumers <= 0 && !compute.settled) {
      if (entry.fullRequest === compute) entry.fullRequest = undefined;
      compute.controller.abort();
    }
  }

  private async readBaseForFull(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    compute: InFlightComputeState,
    trace: GitReadTrace | undefined,
  ): Promise<VersionedValue<TBase>> {
    const baseAcquired = this.acquireBase(entry, trace, compute.pinned);
    try {
      return await measureGitRead(trace, 'base_wait_ms', () =>
        baseAcquired.cached
          ? Promise.resolve(baseAcquired.cached)
          : awaitInFlightOutcome(baseAcquired.compute, compute.controller.signal),
      );
    } finally {
      if (baseAcquired.compute) this.releaseBaseConsumer(entry, baseAcquired.compute);
    }
  }

  private assertFullBaseUsable(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    compute: InFlightComputeState,
    baseSnapshotId: string,
  ): void {
    if (this.closed) throw new WorkspaceGitSnapshotManagerClosedError();
    if (entry.disposed || !this.isCurrentEntry(entry)) {
      throw new WorkspaceGitSnapshotReleasedError();
    }
    const mutated = entry.mutating || entry.mutationSequence !== compute.startMutationSequence;
    if (mutated || (!compute.pinned && !this.isStableResult(entry, baseSnapshotId))) {
      throw new StaleWorkspaceGitSnapshotError();
    }
  }

  private async loadFullRequestAndClear(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    compute: InFlightComputeState,
    trace?: GitReadTrace,
  ): Promise<InFlightOutcome<TFull>> {
    const { snapshotId } = compute;
    addGitObservation(trace, 'full_loads');
    entry.activeFullLoads += 1;
    if (trace)
      trace.max_active_full_loads = Math.max(
        trace.max_active_full_loads ?? 0,
        entry.activeFullLoads,
      );
    try {
      const base = await this.readBaseForFull(entry, compute, trace);
      await raceWithSignal(
        measureGitRead(trace, 'classification_wait_ms', () =>
          this.waitForPathClassification(entry),
        ),
        compute.controller.signal,
      );
      this.assertFullBaseUsable(entry, compute, base.snapshotId);
      const value = await measureGitRead(trace, 'full_compute_ms', () =>
        this.options.loadFull(entry.workspace, base.value, trace, compute.controller.signal),
      );
      const result = { snapshotId: base.snapshotId, value };
      if (
        this.isStableResult(entry, snapshotId) &&
        (this.options.shouldCacheFull?.(value) ?? true)
      ) {
        entry.full = result;
      }
      return { ok: true, value: result };
    } catch (error) {
      return { ok: false, error };
    } finally {
      compute.settled = true;
      entry.activeFullLoads -= 1;
      entry.activeComputeControllers.delete(compute.controller);
      if (entry.fullRequest?.controller === compute.controller) entry.fullRequest = undefined;
      this.trimEntries();
    }
  }

  private startMetadataRequest(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    revision: number,
    loader: (workspace: string) => Promise<TMetadata>,
  ): Promise<{ revision: number; value: TMetadata }> {
    const request = this.loadMetadataRequestAndClear(entry, revision, loader);
    entry.metadataRequest = request;
    return request;
  }

  private async loadMetadataRequestAndClear(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    revision: number,
    loader: (workspace: string) => Promise<TMetadata>,
  ): Promise<{ revision: number; value: TMetadata }> {
    try {
      const value = await loader(entry.workspace);
      if (this.isStableMetadata(entry, revision)) entry.metadata = value;
      return { revision, value };
    } finally {
      if (entry.metadataRevision === revision) entry.metadataRequest = undefined;
      this.trimEntries();
    }
  }

  private advanceSnapshot(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    kind: WorkspaceGitChangeKind,
    reason: GitReadTrace['invalidation_reason'] = 'mutation',
  ): void {
    const previousBase = entry.baseRequest;
    const previousFull = entry.fullRequest;
    entry.lastInvalidationReason = reason;
    entry.snapshotId = this.nextSnapshotId();
    entry.readGenerationSnapshotId = undefined;
    entry.base = undefined;
    entry.full = undefined;
    entry.baseRequest = undefined;
    entry.fullRequest = undefined;
    const forceAbort = reason === 'mutation';
    if (forceAbort) {
      for (const controller of entry.activeComputeControllers) controller.abort();
    } else {
      if (previousFull && !previousFull.settled && !previousFull.pinned) {
        previousFull.controller.abort();
      }
      if (previousBase && !previousBase.settled && !previousBase.pinned) {
        previousBase.controller.abort();
      }
    }
    if (kind === 'repository') {
      entry.metadata = undefined;
      entry.metadataRevision += 1;
      entry.metadataRequest = undefined;
    }
  }

  private publishChanged(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    kind: WorkspaceGitChangeKind,
    reason: WorkspaceGitChangedEvent['reason'],
  ): void {
    const onChanged = this.options.onChanged;
    publishWorkspaceGitChanged({
      entry,
      kind,
      reason,
      ...(onChanged
        ? {
            onChanged: (event: WorkspaceGitChangedEvent) => {
              try {
                onChanged(event);
              } catch {
                // The repository/file mutation and snapshot transition already
                // committed. Delivery is best-effort and cannot turn that
                // successful product operation into a caller-visible failure.
              } finally {
                this.trimEntries();
              }
            },
          }
        : { onChanged: undefined }),
      notificationWindowMs: this.changeNotificationWindowMs,
      isCurrent: () => this.isCurrentEntry(entry),
    });
  }

  private canReuseCompleted(entry: WorkspaceEntry<TBase, TFull, TMetadata>): boolean {
    return (
      this.reuseCompletedResults &&
      entry.watcherHealthy &&
      !entry.pendingValidation &&
      !entry.mutating &&
      entry.mutationReservations === 0 &&
      !entry.disposed
    );
  }

  private mergeChangeKind(
    current: WorkspaceGitChangeKind | undefined,
    next: WorkspaceGitChangeKind,
  ): WorkspaceGitChangeKind {
    return current === 'repository' || next === 'repository' ? 'repository' : 'workspace';
  }

  /**
   * An unhealthy watcher cannot prove that two sequential physical reads saw
   * the same repository state. Give each standalone read a fresh identity,
   * while concurrent fast/full/metadata readers still join the active work.
   */
  private beginReadGeneration(entry: WorkspaceEntry<TBase, TFull, TMetadata>): void {
    if (this.canReuseCompleted(entry)) return;
    if (entry.readGenerationSnapshotId === entry.snapshotId) return;
    this.advanceSnapshot(entry, 'repository', 'unhealthy-watcher');
    entry.readGenerationSnapshotId = entry.snapshotId;
  }

  private isStableResult(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    snapshotId: string,
  ): boolean {
    return (
      this.isCurrentEntry(entry) &&
      !entry.mutating &&
      !entry.pendingValidation &&
      entry.snapshotId === snapshotId
    );
  }

  private isCurrentEntry(entry: WorkspaceEntry<TBase, TFull, TMetadata>): boolean {
    return !entry.disposed && this.entries.get(entry.workspace) === entry;
  }

  private async waitForPathClassification(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
  ): Promise<void> {
    while (entry.pendingValidation) await entry.pendingValidation.promise;
  }

  private async waitForReadBarrier(
    entry: WorkspaceEntry<TBase, TFull, TMetadata>,
    trace?: GitReadTrace,
    signal?: AbortSignal,
  ): Promise<void> {
    await raceWithSignal(
      measureGitRead(trace, 'mutation_wait_ms', () => entry.mutationTail),
      signal,
    );
    await raceWithSignal(
      measureGitRead(trace, 'classification_wait_ms', () => this.waitForPathClassification(entry)),
      signal,
    );
  }

  private resolvePendingValidation(entry: WorkspaceEntry<TBase, TFull, TMetadata>): void {
    const pending = entry.pendingValidation;
    entry.pendingValidation = undefined;
    pending?.resolve();
  }

  private evictIfNeeded(): void {
    if (this.entries.size < this.maxWorkspaces) return;
    evictOldestIdleWorkspaceEntry(this.entries);
  }

  private trimEntries(): void {
    trimIdleWorkspaceEntries(this.entries, this.maxWorkspaces);
  }

  private nextSnapshotId(): string {
    this.snapshotSequence += 1;
    return `${this.instanceId}:${this.snapshotSequence}`;
  }
}
