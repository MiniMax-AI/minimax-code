import {
  shouldTriggerSpaceBriefRefresh,
  SpaceContextConflictError,
  type SpaceChangeNotification,
  type SpaceContextSnapshot,
  type SpaceLedgerEntry,
} from '../../session-system/index.js';
import { settleInBackground } from '../../plugin-system/index.js';

interface SpaceBriefRefreshTarget {
  readonly id: string;
  readonly name: string;
  readonly goal: string;
  readonly projects: readonly string[];
  readonly summary: string;
  readonly revision: string;
}

interface SpaceBriefRefresherSpaces {
  isActive(spaceId: string): boolean;
  listActiveIds?(): readonly string[];
  readDigestedSeq?(spaceId: string): number | undefined;
  writeDigestedSeq?(spaceId: string, seq: number): void;
  deleteDigestedSeq?(spaceId: string): void;
  read(spaceId: string): SpaceBriefRefreshTarget | undefined;
  ledgerAfter(spaceId: string, afterSeq: number): readonly SpaceLedgerEntry[];
  tasksAndSessions(spaceId: string): Promise<{
    readonly tasks: readonly Record<string, unknown>[];
    readonly linkedSessions: readonly Record<string, unknown>[];
  }>;
  publish(input: {
    readonly id: string;
    readonly revision: string;
    readonly summary: string;
    readonly preserveLockedDecisions: boolean;
    readonly signal: AbortSignal;
  }): Promise<{ readonly revision: string; readonly changed: boolean; readonly summary: string }>;
}

export interface SpaceBriefRefresherModel {
  complete(input: {
    readonly prompt: string;
    readonly briefing: string;
    readonly signal: AbortSignal;
  }): Promise<
    | { readonly status: 'ok'; readonly text: string }
    | { readonly status: 'skipped'; readonly reason?: string; readonly retryAtMs?: number }
  >;
}

interface PendingSpaceRefresh {
  firstSeq: number;
  lastSeq: number;
  lastEventAtMs: number;
  hasMergeOrSplit: boolean;
  sourceSnapshots: Map<string, SpaceContextSnapshot>;
  awaitingMainIdle: boolean;
}

const DEFAULT_DEBOUNCE_MS = 1500;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 300_000;
const MAX_BRIEF_LEDGER_ENTRIES = 50;

function findLastUserEditIndex(entries: readonly SpaceLedgerEntry[]): number {
  for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
    if (entries[idx]?.action === 'context.user_edited') return idx;
  }
  return -1;
}

function parseLedgerSourceSnapshot(item: unknown): SpaceContextSnapshot | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const rec = item as Record<string, unknown>;
  if (
    typeof rec.spaceId !== 'string' ||
    typeof rec.name !== 'string' ||
    typeof rec.summary !== 'string'
  ) {
    return undefined;
  }
  return {
    spaceId: rec.spaceId,
    name: rec.name,
    goal: typeof rec.goal === 'string' ? rec.goal : '',
    summary: rec.summary,
  };
}

function extractLedgerSourceSnapshots(payload: unknown): SpaceContextSnapshot[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const raw = (payload as { sourceContextSnapshots?: unknown }).sourceContextSnapshots;
  if (!Array.isArray(raw)) return [];
  const out: SpaceContextSnapshot[] = [];
  for (const item of raw) {
    const parsed = parseLedgerSourceSnapshot(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function mergePendingRefresh(
  existing: PendingSpaceRefresh | undefined,
  change: SpaceChangeNotification,
): PendingSpaceRefresh {
  const { seq, action, createdAtMs, payload } = change.entry;
  const snapshots = existing?.sourceSnapshots ?? new Map<string, SpaceContextSnapshot>();
  const resolvedSnapshots =
    change.sourceContextSnapshots && change.sourceContextSnapshots.length > 0
      ? change.sourceContextSnapshots
      : extractLedgerSourceSnapshots(payload);
  for (const snap of resolvedSnapshots) {
    snapshots.set(snap.spaceId, snap);
  }
  const isMergeOrSplit = action === 'space.merged' || action === 'space.split';
  return {
    firstSeq: existing ? Math.min(existing.firstSeq, seq) : seq,
    lastSeq: Math.max(existing?.lastSeq ?? 0, seq),
    lastEventAtMs: Math.max(existing?.lastEventAtMs ?? 0, createdAtMs),
    hasMergeOrSplit: Boolean(existing?.hasMergeOrSplit) || isMergeOrSplit,
    sourceSnapshots: snapshots,
    awaitingMainIdle: false,
  };
}

function combineBatches(
  older: PendingSpaceRefresh,
  newer: PendingSpaceRefresh | undefined,
): PendingSpaceRefresh {
  if (!newer) return older;
  const snapshots = new Map<string, SpaceContextSnapshot>(older.sourceSnapshots);
  for (const [k, v] of newer.sourceSnapshots) snapshots.set(k, v);
  return {
    firstSeq: Math.min(older.firstSeq, newer.firstSeq),
    lastSeq: Math.max(older.lastSeq, newer.lastSeq),
    lastEventAtMs: Math.max(older.lastEventAtMs, newer.lastEventAtMs),
    hasMergeOrSplit: older.hasMergeOrSplit || newer.hasMergeOrSplit,
    sourceSnapshots: snapshots,
    awaitingMainIdle: newer.awaitingMainIdle,
  };
}

/**
 * Silently refreshes each active space's `context.md` `<summary>` in the background after
 * substantive item changes, debounced per `spaceId` (1.5s) and yielding to any active Bunny
 * main conversation Turn. Never writes to `bunny_inbox` or wakes Bunny's main conversation.
 */
export class BunnySpaceBriefRefresherService {
  private readonly abort = new AbortController();
  private readonly nowMs: () => number;
  private readonly debounceMs: number;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pending = new Map<string, PendingSpaceRefresh>();
  private readonly runningPerSpace = new Map<string, Promise<void>>();
  private readonly digestedSeq = new Map<string, number>();
  private readonly lastBunnyWriteAtMs = new Map<string, number>();
  private readonly lastUserEditSeq = new Map<string, number>();
  private readonly spaceBackoff = new Map<string, { failures: number; retryAtMs: number }>();
  private quotaRetryAtMs = 0;

  constructor(
    private readonly options: {
      readonly spaces: SpaceBriefRefresherSpaces;
      readonly model: SpaceBriefRefresherModel;
      readonly readPrompt: () => Promise<string>;
      readonly isMainTurnActive?: () => boolean;
      readonly debounceMs?: number;
      readonly nowMs?: () => number;
      readonly warn: (error: unknown) => void;
    },
  ) {
    this.nowMs = options.nowMs ?? Date.now;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  private getDigestedSeq(spaceId: string): number | undefined {
    const cached = this.digestedSeq.get(spaceId);
    if (cached !== undefined) return cached;
    try {
      const persisted = this.options.spaces.readDigestedSeq?.(spaceId);
      if (persisted !== undefined) {
        this.digestedSeq.set(spaceId, persisted);
        return persisted;
      }
    } catch (error) {
      this.options.warn(error);
    }
    return undefined;
  }

  private setDigestedSeq(spaceId: string, seq: number): void {
    const prev = this.getDigestedSeq(spaceId);
    const next = prev === undefined ? Math.max(0, seq) : Math.max(prev, seq);
    this.digestedSeq.set(spaceId, next);
    try {
      this.options.spaces.writeDigestedSeq?.(spaceId, next);
    } catch (error) {
      this.options.warn(error);
    }
  }

  private clearDigestedSeq(spaceId: string): void {
    this.digestedSeq.delete(spaceId);
    try {
      this.options.spaces.deleteDigestedSeq?.(spaceId);
    } catch (error) {
      this.options.warn(error);
    }
  }

  /**
   * Re-arms any active space that had persisted an undigested cursor baseline before a normal
   * runtime restart inside the debounce or backoff window.
   */
  recoverPending(): void {
    if (this.abort.signal.aborted) return;
    for (const spaceId of this.options.spaces.listActiveIds?.() ?? []) {
      this.recoverSpaceBacklog(spaceId);
    }
  }

  private recoverSpaceBacklog(spaceId: string): void {
    const cursor = this.getDigestedSeq(spaceId);
    if (cursor === undefined) return;
    const backlog = this.options.spaces.ledgerAfter(spaceId, cursor);
    if (backlog.length === 0) return;
    const lastUserEditIdx = findLastUserEditIndex(backlog);
    if (lastUserEditIdx >= 0) {
      this.setDigestedSeq(spaceId, backlog[lastUserEditIdx]!.seq);
    }
    const remaining = lastUserEditIdx >= 0 ? backlog.slice(lastUserEditIdx + 1) : backlog;
    const refreshable = remaining.filter((entry) =>
      shouldTriggerSpaceBriefRefresh(entry.action, false),
    );
    let merged = this.pending.get(spaceId);
    for (const entry of refreshable) {
      merged = mergePendingRefresh(merged, { entry, triggerBriefRefresh: true });
    }
    if (merged && refreshable.length > 0) {
      this.pending.set(spaceId, merged);
      this.armTimer(spaceId);
    }
  }

  recordBunnyContextWrite(spaceId: string, atMs = this.nowMs()): void {
    const prev = this.lastBunnyWriteAtMs.get(spaceId) ?? 0;
    if (atMs >= prev) this.lastBunnyWriteAtMs.set(spaceId, atMs);
  }

  onSpaceDeleted(spaceId: string): void {
    this.cancelPending(spaceId);
    this.clearDigestedSeq(spaceId);
    this.spaceBackoff.delete(spaceId);
    this.lastUserEditSeq.delete(spaceId);
  }

  notify(change: SpaceChangeNotification): void {
    if (this.abort.signal.aborted) return;
    const { spaceId, action, seq } = change.entry;
    if (!change.triggerBriefRefresh) {
      if (action === 'space.deleted' || !this.options.spaces.isActive(spaceId)) {
        this.onSpaceDeleted(spaceId);
      } else if (action === 'context.user_edited') {
        const prev = this.lastUserEditSeq.get(spaceId) ?? 0;
        if (seq > prev) this.lastUserEditSeq.set(spaceId, seq);
        this.cancelPending(spaceId);
        this.setDigestedSeq(spaceId, seq);
      }
      return;
    }
    if (!this.options.spaces.isActive(spaceId)) return;
    if (this.getDigestedSeq(spaceId) === undefined) {
      this.setDigestedSeq(spaceId, Math.max(0, seq - 1));
    }
    this.pending.set(spaceId, mergePendingRefresh(this.pending.get(spaceId), change));
    this.armTimer(spaceId);
  }

  onMainTurnSettled(): void {
    if (this.abort.signal.aborted) return;
    if (this.options.isMainTurnActive?.() === true) return;
    for (const [spaceId, batch] of this.pending) {
      if (batch.awaitingMainIdle && !this.timers.has(spaceId)) {
        batch.awaitingMainIdle = false;
        this.scheduleFlush(spaceId);
      }
    }
  }

  async stop(): Promise<void> {
    this.abort.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
    await Promise.allSettled([...this.runningPerSpace.values()]);
  }

  /** @internal Test helper to flush a space immediately without waiting for real timers. */
  async flushNow(spaceId: string): Promise<void> {
    const timer = this.timers.get(spaceId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(spaceId);
    }
    await this.flush(spaceId);
  }

  /** @internal Test helper to await any in-flight per-space refresh promises. */
  async waitForIdle(): Promise<void> {
    while (this.runningPerSpace.size > 0) {
      await Promise.allSettled([...this.runningPerSpace.values()]);
    }
  }

  private cancelPending(spaceId: string): void {
    const timer = this.timers.get(spaceId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(spaceId);
    }
    this.pending.delete(spaceId);
  }

  private armTimer(spaceId: string, delayMs = this.debounceMs): void {
    const existing = this.timers.get(spaceId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(
      () => {
        this.timers.delete(spaceId);
        this.scheduleFlush(spaceId);
      },
      Math.max(1, delayMs),
    );
    timer.unref?.();
    this.timers.set(spaceId, timer);
  }

  private retryBlockedUntil(spaceId: string): number {
    return Math.max(this.quotaRetryAtMs, this.spaceBackoff.get(spaceId)?.retryAtMs ?? 0);
  }

  private requeueForBackoff(spaceId: string, batch: PendingSpaceRefresh): void {
    if (this.abort.signal.aborted || !this.options.spaces.isActive(spaceId)) return;
    this.pending.set(spaceId, combineBatches(batch, this.pending.get(spaceId)));
    const waitMs = Math.max(this.debounceMs, this.retryBlockedUntil(spaceId) - this.nowMs());
    this.armTimer(spaceId, waitMs);
  }

  private scheduleFlush(spaceId: string): void {
    settleInBackground(
      (async () => {
        try {
          await this.flush(spaceId);
        } catch (error) {
          this.options.warn(error);
        }
      })(),
    );
  }

  private flush(spaceId: string): Promise<void> {
    const previous = this.runningPerSpace.get(spaceId);
    const next = this.chainFlush(spaceId, previous, () => {
      if (this.runningPerSpace.get(spaceId) === next) {
        this.runningPerSpace.delete(spaceId);
      }
    });
    this.runningPerSpace.set(spaceId, next);
    return next;
  }

  private async chainFlush(
    spaceId: string,
    previous: Promise<void> | undefined,
    cleanup: () => void,
  ): Promise<void> {
    try {
      if (previous) {
        try {
          await previous;
        } catch {
          /* serialize per-space refreshes */
        }
      }
      await this.runFlush(spaceId);
    } finally {
      cleanup();
    }
  }

  private takeReadyBatch(spaceId: string): PendingSpaceRefresh | undefined {
    if (this.abort.signal.aborted) return undefined;
    const batch = this.pending.get(spaceId);
    if (!batch) return undefined;
    if (!this.options.spaces.isActive(spaceId)) {
      this.pending.delete(spaceId);
      return undefined;
    }
    if (this.options.isMainTurnActive?.() === true) {
      batch.awaitingMainIdle = true;
      return undefined;
    }
    const bunnyWroteAt = this.lastBunnyWriteAtMs.get(spaceId);
    if (bunnyWroteAt !== undefined && bunnyWroteAt >= batch.lastEventAtMs) {
      this.pending.delete(spaceId);
      this.setDigestedSeq(spaceId, batch.lastSeq);
      return undefined;
    }
    const now = this.nowMs();
    const blockedUntil = this.retryBlockedUntil(spaceId);
    if (blockedUntil > now) {
      this.armTimer(spaceId, blockedUntil - now);
      return undefined;
    }
    this.pending.delete(spaceId);
    return batch;
  }

  private async runFlush(spaceId: string): Promise<void> {
    let batch = this.takeReadyBatch(spaceId);
    while (batch) {
      let hasMoreBacklog = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const outcome = await this.runFlushAttempt(spaceId, batch, attempt === 0);
        if (outcome === 'retry_conflict') continue;
        hasMoreBacklog = outcome === 'continue_backlog';
        break;
      }
      if (!hasMoreBacklog) return;
      const digested = this.getDigestedSeq(spaceId) ?? batch.firstSeq;
      const remainder: PendingSpaceRefresh = {
        firstSeq: digested + 1,
        lastSeq: Math.max(batch.lastSeq, digested + 1),
        lastEventAtMs: batch.lastEventAtMs,
        hasMergeOrSplit: batch.hasMergeOrSplit,
        sourceSnapshots: new Map(),
        awaitingMainIdle: false,
      };
      this.pending.set(spaceId, combineBatches(remainder, this.pending.get(spaceId)));
      batch = this.takeReadyBatch(spaceId);
    }
  }

  private collectRefreshChunkSnapshots(
    batch: PendingSpaceRefresh,
    ledgerEntries: readonly SpaceLedgerEntry[],
  ): {
    readonly combinedSnapshots: Map<string, SpaceContextSnapshot>;
    readonly preserveLockedDecisions: boolean;
  } {
    const combinedSnapshots = new Map<string, SpaceContextSnapshot>(batch.sourceSnapshots);
    let chunkHasMergeOrSplit = false;
    for (const entry of ledgerEntries) {
      if (entry.action === 'space.merged' || entry.action === 'space.split') {
        chunkHasMergeOrSplit = true;
      }
      const extracted = extractLedgerSourceSnapshots(entry.payload);
      for (const snap of extracted) {
        if (!combinedSnapshots.has(snap.spaceId)) combinedSnapshots.set(snap.spaceId, snap);
      }
    }
    return {
      combinedSnapshots,
      preserveLockedDecisions: !(batch.hasMergeOrSplit || chunkHasMergeOrSplit),
    };
  }

  private selectLedgerChunk(
    spaceId: string,
    batch: PendingSpaceRefresh,
  ): {
    readonly ledgerEntries: readonly SpaceLedgerEntry[];
    readonly hasRemainingBacklog: boolean;
  } {
    const afterSeq = this.getDigestedSeq(spaceId) ?? Math.max(0, batch.firstSeq - 1);
    const allEntries = this.options.spaces.ledgerAfter(spaceId, afterSeq);
    const ledgerEntries =
      allEntries.length > MAX_BRIEF_LEDGER_ENTRIES
        ? allEntries.slice(0, MAX_BRIEF_LEDGER_ENTRIES)
        : allEntries;
    const chunkLastSeq = ledgerEntries.at(-1)?.seq ?? 0;
    const hasRemainingBacklog = allEntries.length > ledgerEntries.length && chunkLastSeq > afterSeq;
    return { ledgerEntries, hasRemainingBacklog };
  }

  private async buildRefreshInputs(
    spaceId: string,
    batch: PendingSpaceRefresh,
  ): Promise<
    | {
        readonly status: 'ready';
        readonly current: SpaceBriefRefreshTarget;
        readonly ledgerEntries: readonly SpaceLedgerEntry[];
        readonly hasRemainingBacklog: boolean;
        readonly prompt: string;
        readonly briefing: string;
        readonly preserveLockedDecisions: boolean;
      }
    | { readonly status: 'inactive' }
    | { readonly status: 'failed' }
  > {
    if (this.abort.signal.aborted || !this.options.spaces.isActive(spaceId)) {
      return { status: 'inactive' };
    }
    try {
      const current = this.options.spaces.read(spaceId);
      if (!current) {
        if (this.abort.signal.aborted || !this.options.spaces.isActive(spaceId)) {
          return { status: 'inactive' };
        }
        this.backOffSpace(spaceId);
        return { status: 'failed' };
      }
      const { ledgerEntries, hasRemainingBacklog } = this.selectLedgerChunk(spaceId, batch);
      const [prompt, tasksAndSessions] = await Promise.all([
        this.options.readPrompt(),
        this.options.spaces.tasksAndSessions(spaceId),
      ]);
      const { combinedSnapshots, preserveLockedDecisions } = this.collectRefreshChunkSnapshots(
        batch,
        ledgerEntries,
      );
      const briefing = JSON.stringify({
        space: {
          id: current.id,
          name: current.name,
          goal: current.goal,
          projects: current.projects,
          revision: current.revision,
        },
        currentSummary: current.summary,
        preserveLockedDecisions,
        ledgerEntries,
        tasks: tasksAndSessions.tasks,
        linkedSessions: tasksAndSessions.linkedSessions,
        ...(combinedSnapshots.size > 0
          ? { sourceContextSnapshots: [...combinedSnapshots.values()] }
          : {}),
      });
      return {
        status: 'ready',
        current,
        ledgerEntries,
        hasRemainingBacklog,
        prompt,
        briefing,
        preserveLockedDecisions,
      };
    } catch (error) {
      this.options.warn(error);
      if (this.abort.signal.aborted || !this.options.spaces.isActive(spaceId)) {
        return { status: 'inactive' };
      }
      this.backOffSpace(spaceId);
      return { status: 'failed' };
    }
  }

  private async requestModelSummary(
    spaceId: string,
    prompt: string,
    briefing: string,
  ): Promise<
    | { readonly ok: true; readonly text: string }
    | { readonly ok: false; readonly backedOff: boolean }
  > {
    let modelResult: Awaited<ReturnType<SpaceBriefRefresherModel['complete']>>;
    try {
      modelResult = await this.options.model.complete({
        prompt,
        briefing,
        signal: this.abort.signal,
      });
    } catch (error) {
      this.options.warn(error);
      this.backOffSpace(spaceId);
      return { ok: false, backedOff: true };
    }
    if (this.abort.signal.aborted) return { ok: false, backedOff: false };
    if (modelResult.status === 'skipped') {
      if (modelResult.retryAtMs !== undefined && modelResult.retryAtMs > this.quotaRetryAtMs) {
        this.quotaRetryAtMs = modelResult.retryAtMs;
      } else {
        this.backOffSpace(spaceId);
      }
      return { ok: false, backedOff: true };
    }
    if (modelResult.status !== 'ok' || !modelResult.text.trim()) {
      this.backOffSpace(spaceId);
      return { ok: false, backedOff: true };
    }
    this.spaceBackoff.delete(spaceId);
    return { ok: true, text: modelResult.text };
  }

  private isSupersededByUserEdit(spaceId: string, baselineUserEditSeq: number): boolean {
    return (this.lastUserEditSeq.get(spaceId) ?? 0) > baselineUserEditSeq;
  }

  private isSupersededByBunnyWrite(spaceId: string, batch: PendingSpaceRefresh): boolean {
    const bunnyWroteAt = this.lastBunnyWriteAtMs.get(spaceId);
    return bunnyWroteAt !== undefined && bunnyWroteAt >= batch.lastEventAtMs;
  }

  private yieldBatchIfCoordinatorBusy(
    spaceId: string,
    batch: PendingSpaceRefresh,
    baselineUserEditSeq: number,
  ): boolean {
    if (this.isSupersededByUserEdit(spaceId, baselineUserEditSeq)) return true;
    if (this.isSupersededByBunnyWrite(spaceId, batch)) {
      this.setDigestedSeq(spaceId, batch.lastSeq);
      return true;
    }
    if (this.options.isMainTurnActive?.() === true) {
      if (!this.abort.signal.aborted && this.options.spaces.isActive(spaceId)) {
        const merged = combineBatches(batch, this.pending.get(spaceId));
        merged.awaitingMainIdle = true;
        this.pending.set(spaceId, merged);
      }
      return true;
    }
    return false;
  }

  private async runFlushAttempt(
    spaceId: string,
    batch: PendingSpaceRefresh,
    canRetryConflict: boolean,
  ): Promise<'done' | 'retry_conflict' | 'continue_backlog'> {
    const baselineUserEditSeq = this.lastUserEditSeq.get(spaceId) ?? 0;
    if (baselineUserEditSeq >= batch.lastSeq) return 'done';
    if (this.yieldBatchIfCoordinatorBusy(spaceId, batch, baselineUserEditSeq)) return 'done';
    const inputs = await this.buildRefreshInputs(spaceId, batch);
    if (inputs.status === 'inactive') return 'done';
    if (this.yieldBatchIfCoordinatorBusy(spaceId, batch, baselineUserEditSeq)) return 'done';
    if (inputs.status === 'failed') {
      this.requeueForBackoff(spaceId, batch);
      return 'done';
    }
    const summaryResult = await this.requestModelSummary(spaceId, inputs.prompt, inputs.briefing);
    if (this.yieldBatchIfCoordinatorBusy(spaceId, batch, baselineUserEditSeq)) return 'done';
    if (!summaryResult.ok) {
      if (summaryResult.backedOff) this.requeueForBackoff(spaceId, batch);
      return 'done';
    }
    return this.publishRefreshedBrief({
      spaceId,
      batch,
      inputs,
      summary: summaryResult.text,
      canRetryConflict,
      baselineUserEditSeq,
    });
  }

  private async publishRefreshedBrief(params: {
    readonly spaceId: string;
    readonly batch: PendingSpaceRefresh;
    readonly inputs: Extract<
      Awaited<ReturnType<BunnySpaceBriefRefresherService['buildRefreshInputs']>>,
      { readonly status: 'ready' }
    >;
    readonly summary: string;
    readonly canRetryConflict: boolean;
    readonly baselineUserEditSeq: number;
  }): Promise<'done' | 'retry_conflict' | 'continue_backlog'> {
    const { spaceId, batch, inputs, summary, canRetryConflict, baselineUserEditSeq } = params;
    try {
      await this.options.spaces.publish({
        id: spaceId,
        revision: inputs.current.revision,
        summary,
        preserveLockedDecisions: inputs.preserveLockedDecisions,
        signal: this.abort.signal,
      });
      this.advanceDigestedCursor(spaceId, batch.lastSeq, inputs);
      return inputs.hasRemainingBacklog ? 'continue_backlog' : 'done';
    } catch (error) {
      if (this.yieldBatchIfCoordinatorBusy(spaceId, batch, baselineUserEditSeq)) {
        return 'done';
      }
      if (error instanceof SpaceContextConflictError && canRetryConflict) {
        return 'retry_conflict';
      }
      this.options.warn(error);
      return 'done';
    }
  }

  private advanceDigestedCursor(
    spaceId: string,
    batchLastSeq: number,
    inputs: {
      readonly ledgerEntries: readonly SpaceLedgerEntry[];
      readonly hasRemainingBacklog: boolean;
    },
  ): void {
    const chunkLastSeq = inputs.ledgerEntries.at(-1)?.seq ?? 0;
    const advancedTo = inputs.hasRemainingBacklog
      ? chunkLastSeq
      : Math.max(batchLastSeq, chunkLastSeq);
    this.setDigestedSeq(spaceId, advancedTo);
  }

  private backOffSpace(spaceId: string): void {
    const failures = (this.spaceBackoff.get(spaceId)?.failures ?? 0) + 1;
    const retryAtMs =
      this.nowMs() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 6));
    this.spaceBackoff.set(spaceId, { failures, retryAtMs });
  }
}
