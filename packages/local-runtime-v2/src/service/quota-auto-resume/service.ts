import type { SubscriptionQuotaResult } from '../subscription-quota/index.js';
import { QuotaAutoResumeCoordinator, type ConfirmationCandidate } from './coordinator.js';
import {
  describeQuotaAutoResumeError as describe,
  evaluateSessionGuardDropReason,
  isPersistedTransientRecheckPlan,
  isQuotaWindowRestored,
  partitionDuePlansForDispatch,
} from './reset-decision.js';
import { QuotaAutoResumeTurnTracker } from './turn-tracker.js';
import {
  commitSerialQuotaContinuationOpen,
  decideQuotaAutoResumePlan,
  evaluateTurnAndHistoryGuardDrop,
  forgetDeactivatedMiniAppSession,
  hydrateCoordinatorMiniAppTags,
  recoverStrandedPlanAfterFailedManualResume,
  reschedulePlanWithQuota,
  rescheduleQueuedSerialRemainder,
  validateEarlyMiniAppGuardForPlan,
} from './goal-continuation.js';
import {
  QUOTA_AUTO_RESUME_JITTER_MAX_MS,
  QUOTA_AUTO_RESUME_STALE_MS,
  type QuotaAutoResumeDeleteReason,
  type QuotaAutoResumeManualResumeResult,
  type QuotaAutoResumeMiniAppForgetReason,
  type QuotaAutoResumePlan,
  type QuotaAutoResumePlanStorePort,
  type QuotaAutoResumePorts,
  type QuotaAutoResumeReconcileReason,
  type QuotaAutoResumeService,
  type QuotaAutoResumeSessionFacts,
  type QuotaAutoResumeSettlement,
  type QuotaAutoResumeStartedNoticeView,
  type QuotaAutoResumeStateSnapshot,
  type QuotaAutoResumeTurnRef,
  quotaAutoResumeTurnKey as turnKey,
} from './contracts.js';

interface DuePlanCandidate {
  readonly plan: QuotaAutoResumePlan;
  readonly epoch: number;
  readonly isMiniApp: boolean;
  readonly isOpenBunnyTask: boolean;
}

/**
 * Continues an ordinary conversation Turn that ended on the product quota code
 * (42212) once the account's own 5h Token Plan window resets.
 *
 * Resumptions run strictly one at a time, re-check remaining quota before each
 * subsequent queued Session, and hold multi-Session batches or hidden Mini App
 * Sessions for explicit Desktop confirmation.
 */
export class QuotaAutoResumeServiceImpl implements QuotaAutoResumeService {
  private readonly state: QuotaAutoResumeTurnTracker;
  private readonly coordinator: QuotaAutoResumeCoordinator;
  private reconciling: Promise<void> | undefined;
  private pumping: Promise<void> | undefined;
  private pumpAgain = false;
  private closed = false;

  constructor(
    private readonly ports: QuotaAutoResumePorts,
    private readonly store: QuotaAutoResumePlanStorePort,
  ) {
    this.state = new QuotaAutoResumeTurnTracker(ports);
    this.coordinator = new QuotaAutoResumeCoordinator(undefined, this.ports.nowMs());
  }

  noteQuotaFailureObserved(turn: QuotaAutoResumeTurnRef): void {
    if (!this.closed) this.state.noteQuotaFailureObserved(turn);
  }

  hasPendingAutoResumePlan(sessionId: string, turnId?: string): boolean {
    return !this.closed && this.state.hasPendingPlan(this.store, sessionId, turnId);
  }

  waitForTurnAutoResumePlan(turn: QuotaAutoResumeTurnRef): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    return this.state.waitForTurnPlan(this.store, turn);
  }

  async noteTurnStarted(turn: QuotaAutoResumeTurnRef): Promise<void> {
    if (this.closed) return;
    const key = turnKey(turn);
    if (!this.state.turnStartedAt.has(key)) {
      this.state.turnStartedAt.set(key, this.ports.nowMs());
    }
    if (this.state.autoResumeTurns.has(key) || this.state.orphanedTurns.has(key)) return;
    if (
      this.state.deactivatedSessions.has(turn.sessionId) &&
      this.state.openingResumes.has(turn.sessionId)
    ) {
      return;
    }
    this.state.resolveSessionPendingSettlements(turn.sessionId, false);
    this.coordinator.markConfirmationQuotaStale();
    this.state.deactivatedSessions.delete(turn.sessionId);
    this.state.clearSessionCoordinationFlags(turn.sessionId);
    this.state.bumpSessionEpoch(turn.sessionId);
    const removedRuntimeState = this.coordinator.removeSession(turn.sessionId, {
      keepActive: this.state.hasInFlightTurnForSession(turn.sessionId),
    });
    if (!this.readPlan(turn.sessionId)) {
      if (removedRuntimeState) this.emitStateChanged();
      return;
    }
    await this.evictSessionBestEffort(turn.sessionId, 'user-took-over');
  }

  private isQuotaFailedSettlement(settlement: QuotaAutoResumeSettlement): boolean {
    const goalQuotaStopped =
      this.ports.goals.consumeQuotaStopTurn?.(settlement.sessionId, settlement.turnId) === true;
    return (settlement.status === 'failed' && settlement.quotaExceeded) || goalQuotaStopped;
  }

  private finalizeTurnSettlement(
    settlement: QuotaAutoResumeSettlement,
    quotaFailed: boolean,
    wasAutoResumeTurn: boolean,
    clearedActive: boolean,
  ): void {
    const planned = this.hasPendingAutoResumePlan(settlement.sessionId, settlement.turnId);
    this.state.resolvePendingSettlement(settlement, planned);
    if (quotaFailed && !planned) {
      this.emitStateChanged();
    }
    if (wasAutoResumeTurn) {
      queueMicrotask(() => void this.advanceAfterAutoResumeSettlement(quotaFailed, clearedActive));
    }
  }

  async settleTurn(settlement: QuotaAutoResumeSettlement): Promise<void> {
    if (this.closed) return;
    const { startedAtMs, carried, wasOrphaned } = this.state.consumeTurnTracking(settlement);
    const wasAutoResumeTurn = carried !== undefined || wasOrphaned;
    this.state.confirmedSessions.delete(settlement.sessionId);
    this.state.earlyResetSessions.delete(settlement.sessionId);
    const clearedActive = this.coordinator.clearActive(settlement.sessionId);
    const quotaFailed = this.isQuotaFailedSettlement(settlement);
    if (wasAutoResumeTurn) {
      this.state.log('serial_slot_released', {
        session_id: settlement.sessionId,
        turn_id: settlement.turnId,
        status: settlement.status,
        quota_exceeded: quotaFailed,
        remaining_queued: this.coordinator.queuedCount(),
      });
    }
    try {
      if (quotaFailed) await this.plan(settlement, carried, startedAtMs);
    } catch (error) {
      this.state.logWarn('plan_failed', {
        session_id: settlement.sessionId,
        error: describe(error),
      });
    } finally {
      this.finalizeTurnSettlement(settlement, quotaFailed, wasAutoResumeTurn, clearedActive);
    }
  }

  private async advanceAfterAutoResumeSettlement(
    quotaFailed: boolean,
    clearedActive: boolean,
  ): Promise<void> {
    if (this.closed) return;
    const revisionBefore = this.coordinator.currentRevision();
    try {
      if (quotaFailed) {
        await this.rescheduleQueuedRemainder();
        this.emitStateChanged();
      }
      await this.pumpSerialQueue();
      if (clearedActive && this.coordinator.currentRevision() === revisionBefore) {
        this.emitStateChanged();
      }
    } catch (error) {
      this.state.logWarn('serial_advance_failed', { error: describe(error) });
    }
  }

  async abandonTurn(turn: QuotaAutoResumeTurnRef): Promise<void> {
    if (this.closed) return;
    this.state.resolvePendingSettlement(turn, false);
    const { carried, wasOrphaned } = this.state.consumeTurnTracking({
      ...turn,
      status: 'aborted',
      quotaExceeded: false,
    });
    this.state.confirmedSessions.delete(turn.sessionId);
    this.state.earlyResetSessions.delete(turn.sessionId);
    const clearedActive = this.coordinator.clearActive(turn.sessionId);
    if (carried !== undefined || wasOrphaned) {
      this.state.log('serial_slot_released', {
        session_id: turn.sessionId,
        turn_id: turn.turnId,
        status: 'aborted',
        quota_exceeded: false,
        remaining_queued: this.coordinator.queuedCount(),
      });
      queueMicrotask(() => void this.advanceAfterAutoResumeSettlement(false, clearedActive));
    }
  }

  async reconcile(reason: QuotaAutoResumeReconcileReason): Promise<void> {
    let shouldPump = false;
    const previous = this.reconciling;
    const run = (async () => {
      await previous;
      shouldPump = await this.runReconcile(reason);
    })();
    this.reconciling = run;
    try {
      await run;
    } finally {
      if (this.reconciling === run) {
        this.reconciling = undefined;
      }
    }
    if (shouldPump) {
      await this.pumpSerialQueue();
    }
  }

  private dispatchReconciledDuePlans(
    reason: QuotaAutoResumeReconcileReason,
    duePlans: ReadonlyArray<DuePlanCandidate>,
  ): boolean {
    if (reason === 'quota-reset') {
      for (const entry of duePlans) this.state.earlyResetSessions.add(entry.plan.sessionId);
    }
    const { hold, enqueue } = partitionDuePlansForDispatch(
      duePlans,
      this.coordinator.hasPendingConfirmation(),
    );
    if (hold.length > 0) this.holdDuePlans(reason, hold);
    if (enqueue.length === 0) return false;
    this.enqueueDuePlans(reason, enqueue);
    return true;
  }

  private async runReconcile(reason: QuotaAutoResumeReconcileReason): Promise<boolean> {
    if (this.closed || !this.ports.desktopHost) return false;
    if (!this.ports.enabled()) {
      await this.applySetting(false);
      return false;
    }
    if (reason === 'startup') this.state.markPersistedPlansForStartupRecheck(this.store);
    const duePlans = await this.collectDuePlans(reason);
    if (duePlans.length === 0) return false;
    return this.dispatchReconciledDuePlans(reason, duePlans);
  }

  private async collectDuePlans(
    reason: QuotaAutoResumeReconcileReason,
  ): Promise<DuePlanCandidate[]> {
    const now = this.ports.nowMs();
    const restored = new Map<string, Promise<boolean>>();
    const duePlans: DuePlanCandidate[] = [];
    for (const plan of this.listPlans()) {
      const outcome = await this.inspectPlanOnReconcile(plan, reason, now, restored);
      if (outcome) duePlans.push(outcome);
    }
    return duePlans.filter((entry) => this.isPlanStillActive(entry.plan, entry.epoch));
  }

  private holdDuePlans(
    reason: QuotaAutoResumeReconcileReason,
    duePlans: ReadonlyArray<DuePlanCandidate>,
  ): void {
    const candidates: ConfirmationCandidate[] = duePlans.map((entry) => ({
      sessionId: entry.plan.sessionId,
      isMiniApp: entry.isMiniApp,
    }));
    const preemptUnconfirmed = new Set(
      candidates
        .map((item) => item.sessionId)
        .filter((sessionId) => !this.state.confirmedSessions.has(sessionId)),
    );
    for (const entry of duePlans) this.state.clearTimer(entry.plan.sessionId);
    if (
      !this.coordinator.holdForConfirmation(candidates, {
        preemptUnconfirmed,
        nowMs: this.ports.nowMs(),
        fromReconcile: true,
      })
    ) {
      return;
    }
    this.state.log('held_for_confirmation', {
      reason,
      count: candidates.length,
      miniapp_count: candidates.filter((item) => item.isMiniApp).length,
    });
    this.emitStateChanged();
  }

  private enqueueDuePlans(
    reason: QuotaAutoResumeReconcileReason,
    duePlans: ReadonlyArray<DuePlanCandidate>,
  ): void {
    for (const entry of duePlans) {
      this.state.clearTimer(entry.plan.sessionId);
      this.state.log('reconciled', {
        reason,
        action: 'retry-now',
        session_id: entry.plan.sessionId,
        turn_id: entry.plan.turnId,
        resume_at_ms: entry.plan.resumeAtMs,
      });
    }
    const first = duePlans[0]?.plan;
    const blockedBehindActive = this.state.hasInFlightAutoResume();
    const verifyFirst =
      blockedBehindActive || (first ? this.requiresQuotaVerification(first, false) : false);
    const silentIds = new Set(
      duePlans.filter((entry) => entry.isOpenBunnyTask).map((entry) => entry.plan.sessionId),
    );
    const enqueued = this.coordinator.enqueueSerial(
      duePlans.map((entry) => entry.plan.sessionId),
      { verifyFirstQuota: verifyFirst, silentSessionIds: silentIds },
    );
    if (enqueued && blockedBehindActive) {
      for (const entry of duePlans) {
        this.logQueuedSession(reason, entry.plan);
      }
      this.emitStateChanged();
    }
  }

  private logQueuedSession(reason: string, plan: QuotaAutoResumePlan): void {
    const queueIndex = this.coordinator.queueIndexOf(plan.sessionId);
    this.state.log('queued', {
      reason,
      session_id: plan.sessionId,
      turn_id: plan.turnId,
      resume_at_ms: plan.resumeAtMs,
      active_session_id: this.coordinator.primaryActiveSessionId(),
      queue_position: queueIndex >= 0 ? queueIndex + 1 : 1,
      queued_count: this.coordinator.queuedCount(),
    });
  }

  hasPlan(sessionId: string): boolean {
    return this.getPlan(sessionId) !== undefined;
  }

  getPlan(sessionId: string): QuotaAutoResumePlan | undefined {
    return this.closed || !this.ports.desktopHost ? undefined : this.readPlan(sessionId);
  }

  async resumeSessionNow(sessionId: string): Promise<QuotaAutoResumeManualResumeResult> {
    const trimmed = sessionId.trim();
    if (!trimmed || this.closed || !this.ports.desktopHost || !this.ports.enabled()) {
      return { resumed: false, state: await this.getState() };
    }
    const existing = this.state.manualResuming.get(trimmed);
    if (existing) {
      const resumed = await existing;
      return { resumed, state: await this.getState() };
    }
    const run = this.executeManualResumeNow(trimmed);
    this.state.manualResuming.set(trimmed, run);
    let resumed = false;
    try {
      resumed = await run;
    } finally {
      this.state.manualResuming.delete(trimmed);
      recoverStrandedPlanAfterFailedManualResume({
        closed: this.closed,
        resumed,
        sessionId: trimmed,
        state: this.state,
        store: this.store,
        coordinator: this.coordinator,
        armFallback: (plan, ep) => this.armFallbackTransientRecheck(plan, ep),
      });
      if (
        !this.closed &&
        !this.state.hasInFlightAutoResume() &&
        this.coordinator.queuedCount() > 0
      ) {
        queueMicrotask(() => void this.pumpSerialQueue());
      }
    }
    return { resumed, state: await this.getState() };
  }

  private isSessionAlreadyResumingOrRunning(sessionId: string): boolean {
    return (
      this.coordinator.isActiveSession(sessionId) ||
      this.state.firing.has(sessionId) ||
      this.state.openingResumes.has(sessionId) ||
      this.state.hasInFlightTurnForSession(sessionId)
    );
  }

  private async awaitInFlightResumeOutcome(sessionId: string): Promise<boolean | undefined> {
    const preparing = this.state.preparingSerial.get(sessionId);
    if (preparing) {
      if (await preparing) return true;
      return this.readPlan(sessionId) ? undefined : false;
    }
    const firing = this.state.firing.get(sessionId);
    if (firing) return await firing;
    return this.isSessionAlreadyResumingOrRunning(sessionId) ? true : undefined;
  }

  private async prepareManualResumeOpen(
    plan: QuotaAutoResumePlan,
    epoch: number,
  ): Promise<boolean> {
    const revisionBefore = this.coordinator.currentRevision();
    this.state.confirmedSessions.add(plan.sessionId);
    this.state.clearTimer(plan.sessionId);
    const removedFromCoord = this.coordinator.removeSession(plan.sessionId, { keepActive: true });
    const session = await this.guards(plan, epoch);
    if (!session) return false;
    await this.waitForReconcile();
    if (!(await this.recheckSyncSessionGuards(plan, session))) return false;
    if (!this.canCommitSerialOpen(plan, epoch)) {
      if (removedFromCoord && this.coordinator.currentRevision() === revisionBefore) {
        this.emitStateChanged();
      }
      return false;
    }
    return this.deletePlanBeforeOpen(plan, epoch);
  }

  private async executeManualResumeNow(sessionId: string): Promise<boolean> {
    try {
      await this.waitForReconcile();
      if (this.closed || !this.ports.desktopHost || !this.ports.enabled()) return false;
      const inFlightOutcome = await this.awaitInFlightResumeOutcome(sessionId);
      if (inFlightOutcome !== undefined) return inFlightOutcome;
      const plan = this.readPlan(sessionId);
      if (!plan) return false;
      const epoch = this.state.sessionEpoch(sessionId);
      if (!(await this.prepareManualResumeOpen(plan, epoch))) return false;
      return await this.commitSerialContinuationOpen(plan, epoch, [], true);
    } catch (error) {
      if (this.coordinator.clearActive(sessionId)) {
        this.emitStateChanged();
      }
      this.state.logWarn('manual_resume_failed', {
        session_id: sessionId,
        error: describe(error),
      });
      return false;
    } finally {
      this.state.openingResumes.delete(sessionId);
    }
  }

  async getState(): Promise<QuotaAutoResumeStateSnapshot> {
    await hydrateCoordinatorMiniAppTags(this.ports, this.state, this.coordinator, this.listPlans());
    return this.coordinator.snapshot(this.listPlans());
  }

  async confirmPending(batchId?: string): Promise<QuotaAutoResumeStateSnapshot> {
    if (this.closed || !this.ports.desktopHost) return this.getState();
    const quotaStale = this.coordinator.isConfirmationQuotaStale(this.ports.nowMs());
    const confirmed = this.coordinator.takeConfirmed(batchId);
    if (!confirmed || confirmed.length === 0) return this.getState();
    for (const sessionId of confirmed) this.state.confirmedSessions.add(sessionId);
    const firstPlan = confirmed[0] ? this.readPlan(confirmed[0]) : undefined;
    const verifyFirst =
      quotaStale ||
      this.state.hasInFlightAutoResume() ||
      (firstPlan ? this.requiresQuotaVerification(firstPlan, false) : false);
    this.coordinator.enqueueSerial(confirmed, { verifyFirstQuota: verifyFirst });
    this.emitStateChanged();
    await this.pumpSerialQueue();
    return this.getState();
  }

  async dismissPending(batchId?: string): Promise<QuotaAutoResumeStateSnapshot> {
    const targets = this.coordinator.peekConfirmationBatch(batchId);
    if (!targets || targets.length === 0) return this.getState();
    let firstError: unknown;
    let changed = false;
    for (const sessionId of targets) {
      try {
        await this.forgetSessionInternal(sessionId, 'batch-dismissed', {
          preserveConfirmationBatchId: true,
          emit: false,
        });
        changed = true;
      } catch (error) {
        firstError ??= error;
        this.state.logWarn('dismiss_persist_failed', {
          session_id: sessionId,
          error: describe(error),
        });
      }
    }
    if (changed) this.emitStateChanged();
    if (firstError !== undefined) throw firstError;
    return this.getState();
  }

  async applySetting(enabled: boolean): Promise<void> {
    if (this.closed || enabled) return;
    const dropped = this.listPlans();
    const hadRuntimeState =
      this.coordinator.snapshot(dropped).pendingConfirmation !== null || dropped.length > 0;
    this.state.resolveAllPendingSettlements(false);
    this.state.clearAllTimers();
    this.state.bumpDisabledSettingEpochs(dropped);
    this.state.clearAllCoordinationFlags();
    this.coordinator.clearAll();
    this.store.deleteAll();
    for (const plan of dropped) this.state.logDelete(plan, 'setting-disabled');
    if (hadRuntimeState) this.emitStateChanged();
    if (!this.ports.desktopHost) return;
    try {
      await this.ports.goals.applySetting?.(false);
    } catch (error) {
      this.state.logWarn('goal_apply_setting_failed', { error: String(error) });
    }
  }

  async forgetSession(sessionId: string, reason: QuotaAutoResumeDeleteReason): Promise<void> {
    await this.forgetSessionInternal(sessionId, reason, {
      preserveConfirmationBatchId: false,
      emit: true,
    });
  }

  private async forgetSessionInternal(
    sessionId: string,
    reason: QuotaAutoResumeDeleteReason,
    options: { readonly preserveConfirmationBatchId: boolean; readonly emit: boolean },
  ): Promise<void> {
    const persisted = this.store.get(sessionId);
    const plan = this.readPlan(sessionId) ?? persisted;
    if (persisted) {
      this.store.delete(sessionId);
    }
    this.releaseSessionRuntimeState(sessionId, plan, reason, options);
  }

  private async evictSessionBestEffort(
    sessionId: string,
    reason: QuotaAutoResumeDeleteReason,
  ): Promise<void> {
    const persisted = this.store.get(sessionId);
    const plan = this.readPlan(sessionId) ?? persisted;
    if (persisted) {
      try {
        this.store.delete(sessionId);
      } catch (error) {
        this.state.logWarn('plan_delete_failed', {
          session_id: sessionId,
          reason,
          error: describe(error),
        });
      }
    }
    this.releaseSessionRuntimeState(sessionId, plan, reason, {
      preserveConfirmationBatchId: false,
      emit: true,
    });
  }

  private releaseSessionRuntimeState(
    sessionId: string,
    plan: QuotaAutoResumePlan | undefined,
    reason: QuotaAutoResumeDeleteReason,
    options: { readonly preserveConfirmationBatchId: boolean; readonly emit: boolean },
  ): void {
    this.state.resolveSessionPendingSettlements(sessionId, false);
    this.state.clearSessionCoordinationFlags(sessionId);
    this.state.bumpSessionEpoch(sessionId);
    this.state.clearTimer(sessionId);
    const removedCoord = this.coordinator.removeSession(sessionId, {
      keepActive: this.state.hasInFlightTurnForSession(sessionId),
      preserveConfirmationBatchId: options.preserveConfirmationBatchId,
    });
    if (!plan) {
      if (removedCoord && options.emit) this.emitStateChanged();
      return;
    }
    this.state.logDelete(plan, reason);
    if (options.emit) this.emitStateChanged();
  }

  async forgetMiniApp(
    pluginId: string,
    reason: QuotaAutoResumeMiniAppForgetReason = 'miniapp-uninstalled',
  ): Promise<void> {
    this.state.deactivatedPlugins.set(pluginId, { atMs: this.ports.nowMs(), reason });
    const seen = new Set<string>();
    try {
      for (;;) {
        const candidates = [...this.state.activeSessions(this.store)].filter(
          (sessionId) => !seen.has(sessionId),
        );
        if (candidates.length === 0) return;
        for (const sessionId of candidates) {
          seen.add(sessionId);
          await this.forgetMiniAppSession(sessionId, pluginId, reason);
        }
      }
    } catch (error) {
      this.state.logWarn('miniapp_forget_failed', {
        plugin_id: pluginId,
        reason,
        error: describe(error),
      });
    }
  }

  close(): void {
    this.closed = true;
    this.state.resetOnClose();
    this.coordinator.clearAll();
  }

  private isAlreadyHeldOrConfirmed(sessionId: string): boolean {
    if (!this.coordinator.hasPendingOrQueued(sessionId)) return false;
    return (
      this.coordinator.isHeldForConfirmation(sessionId) ||
      this.state.confirmedSessions.has(sessionId)
    );
  }

  private async inspectFuturePlanOnReconcile(
    plan: QuotaAutoResumePlan,
    reason: QuotaAutoResumeReconcileReason,
    restored: Map<string, Promise<boolean>>,
  ): Promise<DuePlanCandidate | undefined> {
    if (reason === 'quota-reset' && (await this.readQuotaRestored(plan, restored))) {
      const due = await this.validatePlanForDue(plan);
      if (due) this.state.earlyResetSessions.add(plan.sessionId);
      return due;
    }
    if (await this.validateEarlyMiniAppGuard(plan)) {
      this.arm(plan, reason);
    }
    return undefined;
  }

  private async inspectPlanOnReconcile(
    plan: QuotaAutoResumePlan,
    reason: QuotaAutoResumeReconcileReason,
    now: number,
    restored: Map<string, Promise<boolean>>,
  ): Promise<DuePlanCandidate | undefined> {
    if (
      this.coordinator.isActiveSession(plan.sessionId) ||
      this.state.rescheduling.has(plan.sessionId) ||
      this.state.manualResuming.has(plan.sessionId)
    ) {
      return undefined;
    }
    if (this.isAlreadyHeldOrConfirmed(plan.sessionId)) {
      await this.revalidateHeldOrQueuedPlan(plan, now);
      return undefined;
    }
    if (plan.resumeAtMs > now) {
      return this.inspectFuturePlanOnReconcile(plan, reason, restored);
    }
    if (now - plan.interruptedAtMs > QUOTA_AUTO_RESUME_STALE_MS) {
      await this.evictSessionBestEffort(plan.sessionId, 'stale-after-restart');
      return undefined;
    }
    return this.validatePlanForDue(plan);
  }

  private async revalidateHeldOrQueuedPlan(plan: QuotaAutoResumePlan, now: number): Promise<void> {
    if (now - plan.interruptedAtMs > QUOTA_AUTO_RESUME_STALE_MS) {
      await this.evictSessionBestEffort(plan.sessionId, 'stale-after-restart');
      return;
    }
    await this.guards(plan, this.state.sessionEpoch(plan.sessionId));
  }

  private async validateEarlyMiniAppGuard(plan: QuotaAutoResumePlan): Promise<boolean> {
    return validateEarlyMiniAppGuardForPlan({
      ports: this.ports,
      state: this.state,
      coordinator: this.coordinator,
      plan,
      evictSession: (sid, reason) => this.evictSessionBestEffort(sid, reason),
    });
  }

  private async validatePlanForDue(
    plan: QuotaAutoResumePlan,
  ): Promise<DuePlanCandidate | undefined> {
    const epoch = this.state.sessionEpoch(plan.sessionId);
    const session = await this.guards(plan, epoch);
    if (!session) return undefined;
    return {
      plan,
      epoch,
      isMiniApp: Boolean(session.miniAppPluginId),
      isOpenBunnyTask: session.bunnyAssignmentState === 'open',
    };
  }

  private readQuotaRestored(
    plan: QuotaAutoResumePlan,
    restored: Map<string, Promise<boolean>>,
  ): Promise<boolean> {
    let read = restored.get(plan.modelName);
    if (!read) {
      read = this.quotaRestored(plan);
      restored.set(plan.modelName, read);
    }
    return read;
  }

  private async forgetMiniAppSession(
    sessionId: string,
    pluginId: string,
    reason: QuotaAutoResumeMiniAppForgetReason,
  ): Promise<void> {
    await forgetDeactivatedMiniAppSession({
      ports: this.ports,
      state: this.state,
      sessionId,
      pluginId,
      reason,
      evictSession: (sid, dropReason) => this.evictSessionBestEffort(sid, dropReason),
    });
  }

  private async plan(
    settlement: QuotaAutoResumeSettlement,
    carriedAutoRetryCount: number | undefined,
    startedAtMs: number | undefined,
  ): Promise<void> {
    const { sessionId } = settlement;
    const key = turnKey(settlement);
    this.state.planning.set(sessionId, (this.state.planning.get(sessionId) ?? 0) + 1);
    this.state.planningTurns.set(key, (this.state.planningTurns.get(key) ?? 0) + 1);
    try {
      await this.decidePlan(settlement, carriedAutoRetryCount, startedAtMs);
    } finally {
      const remaining = (this.state.planning.get(sessionId) ?? 1) - 1;
      if (remaining > 0) this.state.planning.set(sessionId, remaining);
      else this.state.planning.delete(sessionId);
      const turnRemaining = (this.state.planningTurns.get(key) ?? 1) - 1;
      if (turnRemaining > 0) this.state.planningTurns.set(key, turnRemaining);
      else this.state.planningTurns.delete(key);
    }
  }

  private async decidePlan(
    settlement: QuotaAutoResumeSettlement,
    carriedAutoRetryCount: number | undefined,
    startedAtMs: number | undefined,
  ): Promise<void> {
    await decideQuotaAutoResumePlan({
      ports: this.ports,
      store: this.store,
      state: this.state,
      coordinator: this.coordinator,
      settlement,
      carriedAutoRetryCount,
      startedAtMs,
      isEpochActive: (sid, ep) => this.isEpochActive(sid, ep),
      evictSession: (sid, reason) => this.evictSessionBestEffort(sid, reason),
      arm: (plan, reason) => this.arm(plan, reason),
      emitStateChanged: () => this.emitStateChanged(),
    });
  }

  private isMiniAppCurrentlyRunning(pluginId: string): boolean {
    return this.ports.isMiniAppRunning ? this.ports.isMiniAppRunning(pluginId) : true;
  }

  private arm(plan: QuotaAutoResumePlan, reason: string): void {
    this.state.armTimer(plan, reason, (id) => void this.handleTimerDue(id));
  }

  private async waitForReconcile(): Promise<void> {
    for (;;) {
      const active = this.reconciling;
      if (!active) return;
      await active;
    }
  }

  private canProceedWithDueTimer(sessionId: string): boolean {
    return (
      !this.closed &&
      !this.state.rescheduling.has(sessionId) &&
      !this.state.manualResuming.has(sessionId) &&
      !this.coordinator.hasPendingOrQueued(sessionId) &&
      !this.coordinator.isActiveSession(sessionId)
    );
  }

  private holdDueTimer(sessionId: string, isMiniApp: boolean): void {
    if (
      this.coordinator.holdForConfirmation([{ sessionId, isMiniApp }], {
        nowMs: this.ports.nowMs(),
      })
    ) {
      this.state.log('held_for_confirmation', {
        reason: 'timer',
        count: 1,
        miniapp_count: isMiniApp ? 1 : 0,
      });
      this.emitStateChanged();
    }
  }

  private async dispatchDueTimerPlan(sessionId: string, due: DuePlanCandidate): Promise<void> {
    await this.waitForReconcile();
    if (!this.canProceedWithDueTimer(sessionId) || !this.isPlanStillActive(due.plan, due.epoch)) {
      return;
    }
    if (!due.isOpenBunnyTask && (due.isMiniApp || this.coordinator.shouldHoldOrdinaryTimer())) {
      this.holdDueTimer(sessionId, due.isMiniApp);
      return;
    }
    const blockedBehindActive = this.state.hasInFlightAutoResume();
    const verifyFirst = blockedBehindActive || this.requiresQuotaVerification(due.plan, false);
    const enqueued = this.coordinator.enqueueSerial([sessionId], {
      verifyFirstQuota: verifyFirst,
      ...(due.isOpenBunnyTask ? { silentSessionIds: new Set([sessionId]) } : {}),
    });
    if (enqueued && blockedBehindActive) {
      this.logQueuedSession('timer', due.plan);
      this.emitStateChanged();
    }
    await this.pumpSerialQueue();
  }

  private async handleTimerDue(sessionId: string): Promise<void> {
    if (this.closed) return;
    try {
      await this.waitForReconcile();
      if (!this.canProceedWithDueTimer(sessionId)) return;
      const plan = this.readPlan(sessionId);
      if (!plan) return;
      if (plan.resumeAtMs - this.ports.nowMs() > 0) {
        this.arm(plan, 'clock-behind');
        return;
      }
      this.state.clearTimer(sessionId);
      const due = await this.validatePlanForDue(plan);
      if (due) await this.dispatchDueTimerPlan(sessionId, due);
    } catch (error) {
      this.state.logWarn('retry_failed', { session_id: sessionId, error: describe(error) });
    }
  }

  private async pumpSerialQueue(): Promise<void> {
    this.pumpAgain = true;
    while (this.pumpAgain && !this.closed) {
      if (this.pumping) {
        await this.pumping;
        continue;
      }
      const active = this.drainSerialPump();
      this.pumping = active;
      await active;
    }
  }

  private async drainSerialPump(): Promise<void> {
    try {
      while (this.pumpAgain && !this.closed) {
        this.pumpAgain = false;
        await this.runSerialPump();
      }
    } catch (error) {
      this.state.logWarn('serial_pump_failed', { error: describe(error) });
    } finally {
      this.pumping = undefined;
    }
  }

  private async runSerialPump(): Promise<void> {
    while (!this.closed && !this.state.hasInFlightAutoResume()) {
      const next = this.coordinator.shiftNextQueued();
      if (!next) break;
      await this.executeSerialItem(next.sessionId, next.verifyQuotaFirst);
    }
  }

  private async executeSerialItem(sessionId: string, verifyQuotaFirst: boolean): Promise<void> {
    if (
      this.closed ||
      this.state.preparingSerial.has(sessionId) ||
      this.state.firing.has(sessionId) ||
      this.state.manualResuming.has(sessionId)
    ) {
      this.coordinator.clearPreparing(sessionId);
      return;
    }
    let resolvePrepared!: (accepted: boolean) => void;
    this.state.preparingSerial.set(
      sessionId,
      new Promise<boolean>((resolve) => {
        resolvePrepared = resolve;
      }),
    );
    const revisionBefore = this.coordinator.currentRevision();
    if (verifyQuotaFirst || this.coordinator.queuedCount() > 0) {
      this.emitStateChanged();
    }
    const revisionAfterPrepareEmit = this.coordinator.currentRevision();
    let accepted = false;
    try {
      accepted = await this.arriveSerial(sessionId, verifyQuotaFirst);
    } finally {
      this.state.preparingSerial.delete(sessionId);
      resolvePrepared(accepted);
      const clearedPreparing = this.coordinator.clearPreparing(sessionId);
      if (
        clearedPreparing &&
        this.coordinator.currentRevision() === revisionAfterPrepareEmit &&
        revisionAfterPrepareEmit !== revisionBefore
      ) {
        this.emitStateChanged();
      }
    }
  }

  private requiresQuotaVerification(plan: QuotaAutoResumePlan, verifyQuotaFirst: boolean): boolean {
    return (
      verifyQuotaFirst ||
      this.state.earlyResetSessions.has(plan.sessionId) ||
      this.state.transientRecheckSessions.has(plan.sessionId) ||
      isPersistedTransientRecheckPlan(plan)
    );
  }

  private canCommitSerialOpen(plan: QuotaAutoResumePlan, epoch: number): boolean {
    return (
      this.isPlanStillActive(plan, epoch) && !this.coordinator.isHeldForConfirmation(plan.sessionId)
    );
  }

  private readPlan(sessionId: string): QuotaAutoResumePlan | undefined {
    return this.state.readPlan(this.store, sessionId);
  }

  private listPlans(): readonly QuotaAutoResumePlan[] {
    return this.state.listPlans(this.store);
  }

  private async recheckSyncSessionGuards(
    plan: QuotaAutoResumePlan,
    session: QuotaAutoResumeSessionFacts,
  ): Promise<boolean> {
    if (!this.ports.enabled()) {
      await this.evictSessionBestEffort(plan.sessionId, 'setting-disabled');
      return false;
    }
    const postDrop = this.sessionGuardDropReason(plan, session);
    if (postDrop) {
      await this.evictSessionBestEffort(plan.sessionId, postDrop);
      return false;
    }
    return true;
  }

  private async prepareSerialOpen(
    plan: QuotaAutoResumePlan,
    epoch: number,
    verifyQuotaFirst: boolean,
  ): Promise<boolean> {
    const hadActiveReconcile = Boolean(this.reconciling);
    let session = await this.guards(plan, epoch);
    if (!session) return false;
    const mustVerify =
      this.requiresQuotaVerification(plan, verifyQuotaFirst) ||
      session.bunnyAssignmentState === 'open';
    if (!(await this.verifySerialQuotaIfNeeded(plan, epoch, mustVerify))) return false;
    const needGuardRecheck = mustVerify || hadActiveReconcile || Boolean(this.reconciling);
    await this.waitForReconcile();
    if (needGuardRecheck) {
      session = await this.guards(plan, epoch);
      if (!session) return false;
    }
    if (!(await this.recheckSyncSessionGuards(plan, session))) return false;
    return this.canCommitSerialOpen(plan, epoch);
  }

  private commitSerialContinuationOpen(
    plan: QuotaAutoResumePlan,
    epoch: number,
    imminentSessions: Iterable<string>,
    manualAttended: boolean,
  ): Promise<boolean> {
    return commitSerialQuotaContinuationOpen({
      ports: this.ports,
      state: this.state,
      coordinator: this.coordinator,
      plan,
      epoch,
      imminentSessions,
      manualAttended,
      isEpochActive: (sid, ep) => this.isEpochActive(sid, ep),
      emitStateChanged: (notice) => this.emitStateChanged(notice),
    });
  }

  private async arriveSerial(sessionId: string, verifyQuotaFirst: boolean): Promise<boolean> {
    try {
      const plan = this.readPlan(sessionId);
      if (!plan) return false;
      if (plan.resumeAtMs > this.ports.nowMs() && !this.state.earlyResetSessions.has(sessionId)) {
        this.arm(plan, 'clock-behind');
        return false;
      }
      const epoch = this.state.sessionEpoch(sessionId);
      if (!(await this.prepareSerialOpen(plan, epoch, verifyQuotaFirst))) return false;
      const imminentSessions = this.coordinator.collectImminentOrdinarySessionIds(
        this.listPlans(),
        this.ports.nowMs() + QUOTA_AUTO_RESUME_JITTER_MAX_MS,
      );
      if (!this.deletePlanBeforeOpen(plan, epoch)) return false;
      return await this.commitSerialContinuationOpen(
        plan,
        epoch,
        imminentSessions,
        this.state.manualResuming.has(sessionId),
      );
    } catch (error) {
      if (this.coordinator.clearActive(sessionId)) {
        this.emitStateChanged();
      }
      this.state.logWarn('retry_failed', { session_id: sessionId, error: describe(error) });
      return false;
    } finally {
      this.state.openingResumes.delete(sessionId);
    }
  }

  private deletePlanBeforeOpen(plan: QuotaAutoResumePlan, epoch: number): boolean {
    if (this.state.tryDeletePersisted(this.store, plan.sessionId, 'fire_delete_failed')) {
      return true;
    }
    this.armFallbackTransientRecheck(plan, epoch);
    this.emitStateChanged();
    return false;
  }

  private armFallbackTransientRecheck(plan: QuotaAutoResumePlan, epoch: number): void {
    if (!this.isEpochActive(plan.sessionId, epoch)) return;
    this.coordinator.removeSession(plan.sessionId, {
      keepActive: this.state.hasInFlightTurnForSession(plan.sessionId),
    });
    this.arm(this.state.stageTransientFallback(plan), 'transient-quota-recheck');
  }

  private async verifySerialQuotaIfNeeded(
    plan: QuotaAutoResumePlan,
    epoch: number,
    verifyQuotaFirst: boolean,
  ): Promise<boolean> {
    if (!verifyQuotaFirst || this.state.manualResuming.has(plan.sessionId)) return true;
    const quota = await this.state.readQuota(plan.sessionId, plan.turnId, plan.modelName, {
      bypassCache: true,
    });
    await this.waitForReconcile();
    if (!this.canCommitSerialOpen(plan, epoch)) return false;
    if (isQuotaWindowRestored(quota) || this.state.manualResuming.has(plan.sessionId)) {
      this.state.transientRecheckSessions.delete(plan.sessionId);
      return true;
    }
    await this.reschedulePlanWithQuota(plan, epoch, quota);
    await this.rescheduleQueuedRemainder({ modelName: plan.modelName, quota });
    this.emitStateChanged();
    return false;
  }

  private rescheduleContext() {
    return {
      ports: this.ports,
      store: this.store,
      state: this.state,
      coordinator: this.coordinator,
      isPlanStillActive: (plan: QuotaAutoResumePlan, epoch: number) =>
        this.isPlanStillActive(plan, epoch),
      forgetSession: (sid: string, reason: QuotaAutoResumeDeleteReason) =>
        this.forgetSession(sid, reason),
      armFallback: (plan: QuotaAutoResumePlan, epoch: number) =>
        this.armFallbackTransientRecheck(plan, epoch),
      arm: (plan: QuotaAutoResumePlan, reason: string) => this.arm(plan, reason),
    };
  }

  private async rescheduleQueuedRemainder(shared?: {
    readonly modelName: string;
    readonly quota: SubscriptionQuotaResult;
  }): Promise<void> {
    await rescheduleQueuedSerialRemainder(this.rescheduleContext(), shared);
  }

  private async reschedulePlanWithQuota(
    plan: QuotaAutoResumePlan,
    epoch: number,
    quota: SubscriptionQuotaResult,
  ): Promise<void> {
    await reschedulePlanWithQuota(this.rescheduleContext(), plan, epoch, quota);
  }

  private async quotaRestored(plan: QuotaAutoResumePlan): Promise<boolean> {
    return isQuotaWindowRestored(
      await this.state.readQuota(plan.sessionId, plan.turnId, plan.modelName, {
        bypassCache: true,
      }),
    );
  }

  private async guards(
    plan: QuotaAutoResumePlan,
    epoch: number,
  ): Promise<QuotaAutoResumeSessionFacts | undefined> {
    if (!this.ports.enabled()) {
      await this.evictSessionBestEffort(plan.sessionId, 'setting-disabled');
      return undefined;
    }
    const session = await this.state.read(
      () => this.ports.sessions.get(plan.sessionId, plan.turnId),
      undefined,
    );
    const sessionDrop = this.sessionGuardDropReason(plan, session);
    if (!session || sessionDrop) {
      await this.evictSessionBestEffort(plan.sessionId, sessionDrop ?? 'guard-session');
      return undefined;
    }
    this.coordinator.recordSessionMiniApp(
      plan.sessionId,
      session.miniAppPluginId,
      session.bunnyAssignmentState === 'open',
    );
    if (!(await this.turnAndHistoryGuards(plan))) return undefined;
    if (!(await this.recheckSyncSessionGuards(plan, session))) return undefined;
    return this.isPlanStillActive(plan, epoch) ? session : undefined;
  }

  private sessionGuardDropReason(
    plan: QuotaAutoResumePlan,
    session: QuotaAutoResumeSessionFacts | undefined,
  ): QuotaAutoResumeDeleteReason | undefined {
    const canResumeMiniApp = session?.miniAppPluginId
      ? !this.state.deactivatedSessions.has(plan.sessionId) &&
        this.isMiniAppCurrentlyRunning(session.miniAppPluginId)
      : true;
    return evaluateSessionGuardDropReason(plan, session, {
      canResumeMiniApp,
      isBuiltinModel: this.ports.usesBuiltinAccountModel(plan.modelName),
    });
  }

  private async turnAndHistoryGuards(plan: QuotaAutoResumePlan): Promise<boolean> {
    const dropReason = await evaluateTurnAndHistoryGuardDrop(this.ports, this.state, plan);
    if (dropReason) {
      await this.evictSessionBestEffort(plan.sessionId, dropReason);
      return false;
    }
    return true;
  }

  private emitStateChanged(startedNotice?: QuotaAutoResumeStartedNoticeView): void {
    if (this.closed || !this.ports.desktopHost) return;
    const plans = this.listPlans();
    try {
      this.ports.onPlansChanged?.(new Set(plans.map((plan) => plan.sessionId)));
    } catch {
      // Observer notification is best effort.
    }
    if (!this.ports.onStateChanged) return;
    try {
      this.ports.onStateChanged(this.coordinator.toStateEvent(plans, startedNotice));
    } catch {
      // Event publication is best effort and must never alter a plan or Turn.
    }
  }

  private isEpochActive(sessionId: string, epoch: number): boolean {
    return !this.closed && this.ports.enabled() && this.state.sessionEpoch(sessionId) === epoch;
  }

  private isPlanStillActive(plan: QuotaAutoResumePlan, epoch: number): boolean {
    return (
      this.isEpochActive(plan.sessionId, epoch) &&
      this.readPlan(plan.sessionId)?.turnId === plan.turnId
    );
  }
}
