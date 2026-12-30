import { randomUUID } from 'node:crypto';

import type {
  QuotaAutoResumeActiveBatchView,
  QuotaAutoResumePendingConfirmationView,
  QuotaAutoResumePlan,
  QuotaAutoResumePlannedSessionView,
  QuotaAutoResumeStartedNoticeView,
  QuotaAutoResumeStateChangeEvent,
  QuotaAutoResumeStateSnapshot,
} from './contracts.js';

export interface ConfirmationCandidate {
  readonly sessionId: string;
  readonly isMiniApp: boolean;
}

export interface QueuedSerialItem {
  readonly sessionId: string;
  readonly verifyQuotaFirst: boolean;
}

/**
 * Coordinates pending confirmation batches, monotonic state revisions, and the
 * single-flight serial continuation queue so multiple Sessions never burst together.
 */
export class QuotaAutoResumeCoordinator {
  readonly instanceId: string;
  readonly instanceStartedAtMs: number;
  private readonly miniAppBySession = new Map<string, string>();
  private readonly openBunnyBySession = new Set<string>();
  private readonly confirmationEntries = new Map<string, { readonly isMiniApp: boolean }>();
  private confirmationBatchId: string | null = null;
  private confirmationHeldAtMs: number | null = null;
  private confirmationQuotaStale = false;
  private confirmationFromTimerOnly = true;
  private serialBatchId: string | null = null;
  private serialBatchNoticeTotal = 0;
  private serialBatchNotified = false;
  private readonly countedInBatch = new Set<string>();
  private readonly silentSerialSessions = new Set<string>();
  private preparingSessionId: string | null = null;
  private readonly activeSessionIds = new Set<string>();
  private readonly serialQueue: QueuedSerialItem[] = [];
  private sequence = 0;
  private revision = 0;

  constructor(instanceId: string = randomUUID(), instanceStartedAtMs: number = Date.now()) {
    this.instanceId = instanceId;
    this.instanceStartedAtMs = instanceStartedAtMs;
  }

  hasPendingConfirmation(): boolean {
    return this.confirmationEntries.size > 0;
  }

  shouldHoldOrdinaryTimer(): boolean {
    if (this.confirmationEntries.size === 0) return false;
    if (!this.confirmationFromTimerOnly || this.confirmationEntries.size >= 2) return true;
    for (const entry of this.confirmationEntries.values()) {
      if (!entry.isMiniApp) return true;
    }
    return false;
  }

  isHeldForConfirmation(sessionId: string): boolean {
    return this.confirmationEntries.has(sessionId);
  }

  markConfirmationQuotaStale(): void {
    if (this.confirmationEntries.size > 0) {
      this.confirmationQuotaStale = true;
    }
  }

  isConfirmationQuotaStale(nowMs: number): boolean {
    return (
      this.confirmationQuotaStale ||
      (this.confirmationHeldAtMs !== null && nowMs > this.confirmationHeldAtMs)
    );
  }

  bumpRevision(): number {
    this.revision += 1;
    return this.revision;
  }

  currentRevision(): number {
    return this.revision;
  }

  recordSessionMiniApp(
    sessionId: string,
    miniAppPluginId: string | undefined,
    isOpenBunnyTask = false,
  ): void {
    if (miniAppPluginId) {
      this.miniAppBySession.set(sessionId, miniAppPluginId);
    } else {
      this.miniAppBySession.delete(sessionId);
    }
    if (isOpenBunnyTask) {
      this.openBunnyBySession.add(sessionId);
    } else {
      this.openBunnyBySession.delete(sessionId);
    }
  }

  isMiniAppSession(sessionId: string): boolean {
    return this.miniAppBySession.has(sessionId);
  }

  collectImminentOrdinarySessionIds(
    plans: readonly QuotaAutoResumePlan[],
    horizonMs: number,
  ): string[] {
    return plans
      .filter(
        (candidate) =>
          candidate.resumeAtMs <= horizonMs &&
          !this.miniAppBySession.has(candidate.sessionId) &&
          !this.openBunnyBySession.has(candidate.sessionId) &&
          !this.silentSerialSessions.has(candidate.sessionId) &&
          !this.confirmationEntries.has(candidate.sessionId),
      )
      .map((candidate) => candidate.sessionId);
  }

  isActiveSession(sessionId: string): boolean {
    return this.activeSessionIds.has(sessionId);
  }

  primaryActiveSessionId(): string | null {
    return this.activeSessionIds.values().next().value ?? null;
  }

  queuedCount(): number {
    return this.serialQueue.length;
  }

  queueIndexOf(sessionId: string): number {
    return this.serialQueue.findIndex((item) => item.sessionId === sessionId);
  }

  hasPendingOrQueued(sessionId: string): boolean {
    return (
      this.confirmationEntries.has(sessionId) ||
      this.activeSessionIds.has(sessionId) ||
      this.preparingSessionId === sessionId ||
      this.serialQueue.some((item) => item.sessionId === sessionId)
    );
  }

  private isSerialIdle(): boolean {
    return (
      this.activeSessionIds.size === 0 &&
      this.preparingSessionId === null &&
      this.serialQueue.length === 0
    );
  }

  isQueuedOrPreparing(sessionId: string): boolean {
    return (
      this.preparingSessionId === sessionId ||
      this.serialQueue.some((item) => item.sessionId === sessionId)
    );
  }

  private evictQueuedOrPreparing(sessionId: string): boolean {
    const queueIndex = this.serialQueue.findIndex((item) => item.sessionId === sessionId);
    if (queueIndex >= 0) this.serialQueue.splice(queueIndex, 1);
    const wasPreparing = this.preparingSessionId === sessionId;
    if (wasPreparing) this.preparingSessionId = null;
    return queueIndex >= 0 || wasPreparing;
  }

  private clearConfirmationMeta(): void {
    this.confirmationBatchId = null;
    this.confirmationHeldAtMs = null;
    this.confirmationQuotaStale = false;
    this.confirmationFromTimerOnly = true;
  }

  private stageConfirmationCandidate(
    candidate: ConfirmationCandidate,
    preemptUnconfirmed: ReadonlySet<string> | undefined,
  ): boolean {
    if (this.activeSessionIds.has(candidate.sessionId)) return false;
    if (this.isQueuedOrPreparing(candidate.sessionId)) {
      if (!preemptUnconfirmed?.has(candidate.sessionId)) return false;
      this.evictQueuedOrPreparing(candidate.sessionId);
    }
    const existing = this.confirmationEntries.get(candidate.sessionId);
    if (existing && existing.isMiniApp === candidate.isMiniApp) return false;
    this.confirmationEntries.set(candidate.sessionId, { isMiniApp: candidate.isMiniApp });
    return true;
  }

  private recordConfirmationHoldMeta(
    wasEmpty: boolean,
    options?: { readonly nowMs?: number; readonly fromReconcile?: boolean },
  ): void {
    if (wasEmpty) this.confirmationFromTimerOnly = !options?.fromReconcile;
    else if (options?.fromReconcile) this.confirmationFromTimerOnly = false;
    if (options?.nowMs === undefined) return;
    if (wasEmpty) {
      this.confirmationHeldAtMs = options.nowMs;
      this.confirmationQuotaStale = false;
    } else if (this.confirmationHeldAtMs === null) {
      this.confirmationHeldAtMs = options.nowMs;
    }
  }

  holdForConfirmation(
    candidates: readonly ConfirmationCandidate[],
    options?: {
      readonly preemptUnconfirmed?: ReadonlySet<string>;
      readonly nowMs?: number;
      readonly fromReconcile?: boolean;
    },
  ): boolean {
    const wasEmpty = this.confirmationEntries.size === 0;
    let addedOrUpdated = false;
    for (const candidate of candidates) {
      if (this.stageConfirmationCandidate(candidate, options?.preemptUnconfirmed)) {
        addedOrUpdated = true;
      }
    }
    if (this.isSerialIdle()) this.resetSerialBatch();
    if (this.confirmationEntries.size === 0) return false;
    this.recordConfirmationHoldMeta(wasEmpty, options);
    // Rotate the batchId whenever new members join so an older UI click never
    // approves a newly added Session the user has not seen yet.
    if (addedOrUpdated || this.confirmationBatchId === null) {
      this.confirmationBatchId = `${this.instanceId}:confirm:${++this.sequence}`;
      return true;
    }
    return false;
  }

  peekConfirmationBatch(batchId?: string): readonly string[] | undefined {
    if (this.confirmationEntries.size === 0) return undefined;
    if (batchId !== undefined && batchId !== this.confirmationBatchId) return undefined;
    return [...this.confirmationEntries.keys()];
  }

  takeConfirmed(batchId?: string): readonly string[] | undefined {
    const sessionIds = this.peekConfirmationBatch(batchId);
    if (!sessionIds) return undefined;
    this.confirmationEntries.clear();
    this.clearConfirmationMeta();
    return sessionIds;
  }

  private collectEnqueuableSessions(sessionIds: readonly string[]): string[] {
    const added: string[] = [];
    for (const sessionId of sessionIds) {
      this.confirmationEntries.delete(sessionId);
      const busy = this.activeSessionIds.has(sessionId) || this.isQueuedOrPreparing(sessionId);
      if (!busy && !added.includes(sessionId)) {
        added.push(sessionId);
      }
    }
    if (this.confirmationEntries.size === 0) {
      this.clearConfirmationMeta();
    }
    return added;
  }

  enqueueSerial(
    sessionIds: readonly string[],
    options?: {
      readonly verifyFirstQuota?: boolean;
      readonly silentSessionIds?: ReadonlySet<string>;
    },
  ): boolean {
    const added = this.collectEnqueuableSessions(sessionIds);
    if (added.length === 0) return false;
    const silentIds = options?.silentSessionIds;
    const notifiableAdded = silentIds
      ? added.filter((id) => !silentIds.has(id)).length
      : added.length;

    const startingNewBatch = this.isSerialIdle();
    if (startingNewBatch) {
      this.serialBatchId = `${this.instanceId}:batch:${++this.sequence}`;
      this.serialBatchNoticeTotal = notifiableAdded;
      this.serialBatchNotified = false;
      this.countedInBatch.clear();
    } else {
      this.serialBatchNoticeTotal += notifiableAdded;
    }

    added.forEach((sessionId, index) => {
      if (silentIds?.has(sessionId)) {
        this.silentSerialSessions.add(sessionId);
      } else {
        this.silentSerialSessions.delete(sessionId);
        this.countedInBatch.add(sessionId);
      }
      const verifyQuotaFirst =
        startingNewBatch && index === 0 ? Boolean(options?.verifyFirstQuota) : true;
      this.serialQueue.push({ sessionId, verifyQuotaFirst });
    });
    return true;
  }

  shiftNextQueued(): QueuedSerialItem | undefined {
    const next = this.serialQueue.shift();
    this.preparingSessionId = next?.sessionId ?? null;
    return next;
  }

  clearPreparing(sessionId: string): boolean {
    let cleared = false;
    if (this.preparingSessionId === sessionId) {
      this.preparingSessionId = null;
      cleared = true;
    }
    if (this.isSerialIdle()) {
      this.resetSerialBatch();
    }
    return cleared;
  }

  drainRemainingQueued(): string[] {
    const remaining = this.serialQueue.splice(0).map((item) => item.sessionId);
    if (this.activeSessionIds.size === 0 && this.preparingSessionId === null) {
      this.resetSerialBatch();
    }
    return remaining;
  }

  markActive(sessionId: string, options?: { readonly countInBatch?: boolean }): void {
    if (this.preparingSessionId === sessionId) {
      this.preparingSessionId = null;
    }
    if (options?.countInBatch) {
      this.silentSerialSessions.delete(sessionId);
    }
    const isSilent = this.silentSerialSessions.has(sessionId);
    if (this.serialBatchId === null) {
      this.serialBatchId = `${this.instanceId}:batch:${++this.sequence}`;
      this.serialBatchNoticeTotal = isSilent ? 0 : 1;
      this.serialBatchNotified = false;
      this.countedInBatch.clear();
    } else if (options?.countInBatch && !isSilent && !this.countedInBatch.has(sessionId)) {
      this.serialBatchNoticeTotal += 1;
    }
    if (!isSilent) {
      this.countedInBatch.add(sessionId);
    }
    this.activeSessionIds.add(sessionId);
  }

  clearActive(sessionId: string): boolean {
    let changed = false;
    if (this.preparingSessionId === sessionId) {
      this.preparingSessionId = null;
      changed = true;
    }
    if (this.activeSessionIds.delete(sessionId)) {
      changed = true;
    }
    if (this.isSerialIdle()) {
      this.resetSerialBatch();
    }
    return changed;
  }

  consumeStartedNotice(
    sessionId: string,
    imminentSessionIds?: Iterable<string>,
  ): QuotaAutoResumeStartedNoticeView | undefined {
    if (this.serialBatchNotified || !this.serialBatchId) return undefined;
    if (this.silentSerialSessions.has(sessionId) || this.serialBatchNoticeTotal === 0) {
      return undefined;
    }
    this.serialBatchNotified = true;
    this.countedInBatch.add(sessionId);
    if (imminentSessionIds) {
      for (const candidateId of imminentSessionIds) {
        if (
          !this.silentSerialSessions.has(candidateId) &&
          !this.openBunnyBySession.has(candidateId)
        ) {
          this.countedInBatch.add(candidateId);
        }
      }
    }
    return {
      batchId: this.serialBatchId,
      totalCount: Math.max(1, this.countedInBatch.size, this.serialBatchNoticeTotal),
      sessionId,
    };
  }

  private removeConfirmationEntry(sessionId: string, preserveBatchId = false): boolean {
    const hadConfirm = this.confirmationEntries.delete(sessionId);
    if (this.confirmationEntries.size === 0) {
      this.clearConfirmationMeta();
    } else if (hadConfirm && !preserveBatchId) {
      this.confirmationBatchId = `${this.instanceId}:confirm:${++this.sequence}`;
    }
    return hadConfirm;
  }

  removeSession(
    sessionId: string,
    options?: { readonly keepActive?: boolean; readonly preserveConfirmationBatchId?: boolean },
  ): boolean {
    const hadMiniApp = this.miniAppBySession.delete(sessionId);
    this.openBunnyBySession.delete(sessionId);
    this.silentSerialSessions.delete(sessionId);
    const hadConfirm = this.removeConfirmationEntry(
      sessionId,
      options?.preserveConfirmationBatchId,
    );
    const evictedQueued = this.evictQueuedOrPreparing(sessionId);
    const wasActive = !options?.keepActive && this.activeSessionIds.delete(sessionId);
    if (this.isSerialIdle()) this.resetSerialBatch();
    return hadMiniApp || hadConfirm || evictedQueued || wasActive;
  }

  clearAll(): void {
    this.miniAppBySession.clear();
    this.openBunnyBySession.clear();
    this.confirmationEntries.clear();
    this.clearConfirmationMeta();
    this.serialQueue.splice(0);
    this.preparingSessionId = null;
    this.activeSessionIds.clear();
    this.resetSerialBatch();
  }

  snapshot(plans: readonly QuotaAutoResumePlan[]): QuotaAutoResumeStateSnapshot {
    return {
      instanceId: this.instanceId,
      instanceStartedAtMs: this.instanceStartedAtMs,
      revision: this.revision,
      plannedSessions: this.projectPlans(plans),
      pendingConfirmation: this.projectPendingConfirmation(),
      activeBatch: this.projectActiveBatch(),
    };
  }

  toStateEvent(
    plans: readonly QuotaAutoResumePlan[],
    startedNotice?: QuotaAutoResumeStartedNoticeView,
  ): QuotaAutoResumeStateChangeEvent {
    const revision = this.bumpRevision();
    const pending = this.projectPendingConfirmation();
    const activeBatch = this.projectActiveBatch();
    return {
      instanceId: this.instanceId,
      instanceStartedAtMs: this.instanceStartedAtMs,
      revision,
      plannedSessions: this.projectPlans(plans),
      pendingConfirmation: pending
        ? {
            batchId: pending.batchId,
            totalCount: pending.totalCount,
            miniAppCount: pending.miniAppCount,
            sessionIds: [...pending.sessionIds],
          }
        : null,
      activeBatch: activeBatch
        ? {
            batchId: activeBatch.batchId,
            totalCount: activeBatch.totalCount,
            activeSessionId: activeBatch.activeSessionId,
            activeCount: activeBatch.activeCount,
            preparingSessionId: activeBatch.preparingSessionId,
            queuedCount: activeBatch.queuedCount,
            queuedSessionIds: [...(activeBatch.queuedSessionIds ?? [])],
          }
        : null,
      ...(startedNotice ? { startedNotice } : {}),
    };
  }

  private projectPlans(plans: readonly QuotaAutoResumePlan[]): QuotaAutoResumePlannedSessionView[] {
    return plans.map((plan) => {
      const miniAppPluginId = this.miniAppBySession.get(plan.sessionId);
      return {
        sessionId: plan.sessionId,
        turnId: plan.turnId,
        resumeAtMs: plan.resumeAtMs,
        ...(miniAppPluginId ? { miniAppPluginId } : {}),
      };
    });
  }

  private projectPendingConfirmation(): QuotaAutoResumePendingConfirmationView | null {
    if (!this.confirmationBatchId || this.confirmationEntries.size === 0) return null;
    const sessionIds = [...this.confirmationEntries.keys()];
    let miniAppCount = 0;
    for (const entry of this.confirmationEntries.values()) {
      if (entry.isMiniApp) miniAppCount += 1;
    }
    return {
      batchId: this.confirmationBatchId,
      totalCount: sessionIds.length,
      miniAppCount,
      sessionIds,
    };
  }

  private visiblePreparingSessionId(): string | null {
    return this.preparingSessionId !== null &&
      !this.silentSerialSessions.has(this.preparingSessionId)
      ? this.preparingSessionId
      : null;
  }

  private hasActiveBatchWork(
    activeSessionId: string | null,
    preparingSessionId: string | null,
    queuedCount: number,
  ): boolean {
    if (activeSessionId !== null || preparingSessionId !== null) return true;
    return this.serialBatchNotified && queuedCount > 0;
  }

  private projectActiveBatch(): QuotaAutoResumeActiveBatchView | null {
    if (!this.serialBatchId || this.serialBatchNoticeTotal === 0 || this.isSerialIdle()) {
      return null;
    }
    const visibleActiveIds = [...this.activeSessionIds].filter(
      (id) => !this.silentSerialSessions.has(id),
    );
    const activeSessionId = visibleActiveIds[0] ?? null;
    const preparingSessionId = this.visiblePreparingSessionId();
    const queuedSessionIds = this.serialQueue
      .map((item) => item.sessionId)
      .filter((id) => !this.silentSerialSessions.has(id));
    if (!this.hasActiveBatchWork(activeSessionId, preparingSessionId, queuedSessionIds.length)) {
      return null;
    }
    return {
      batchId: this.serialBatchId,
      totalCount: Math.max(1, this.countedInBatch.size, this.serialBatchNoticeTotal),
      activeSessionId,
      activeCount: visibleActiveIds.length,
      preparingSessionId,
      queuedCount: queuedSessionIds.length,
      queuedSessionIds,
    };
  }

  private resetSerialBatch(): void {
    this.serialBatchId = null;
    this.serialBatchNoticeTotal = 0;
    this.serialBatchNotified = false;
    this.countedInBatch.clear();
    this.silentSerialSessions.clear();
  }
}
