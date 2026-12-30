import type { SubscriptionQuotaResult } from '../subscription-quota/index.js';
import {
  defaultQuotaAutoResumeTimers as defaultTimers,
  describeQuotaAutoResumeError as describe,
} from './reset-decision.js';
import {
  QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS,
  type QuotaAutoResumeDeleteReason,
  type QuotaAutoResumeMiniAppForgetReason,
  type QuotaAutoResumeModelSource,
  type QuotaAutoResumePlan,
  type QuotaAutoResumePlanStorePort,
  type QuotaAutoResumePorts,
  type QuotaAutoResumeSettlement,
  type QuotaAutoResumeSkipReason,
  type QuotaAutoResumeTurnRef,
  quotaAutoResumeTurnKey as turnKey,
} from './contracts.js';

export interface TrackedAutoResumeTurn {
  readonly sessionId: string;
  readonly turnId: string;
  readonly autoRetryCount: number;
  readonly sourceTurnId?: string;
}

export interface OpeningAutoResumeTurn {
  readonly autoRetryCount: number;
  readonly sourceTurnId: string;
  readonly abortController?: AbortController;
}

interface PendingGoalTurnBinding {
  readonly epoch: number;
  readonly autoRetryCount: number;
}

export interface DeactivatedPluginRecord {
  readonly atMs: number;
  readonly reason: QuotaAutoResumeMiniAppForgetReason;
}

/**
 * Process-local runtime maps, safe port readers, and structured diagnostics owned
 * by `QuotaAutoResumeServiceImpl`.
 */
export class QuotaAutoResumeTurnTracker {
  readonly timers = new Map<string, unknown>();
  readonly autoResumeTurns = new Map<string, TrackedAutoResumeTurn>();
  readonly openingResumes = new Map<string, OpeningAutoResumeTurn>();
  readonly pendingGoalTurnBindings = new Map<string, PendingGoalTurnBinding>();
  readonly firing = new Map<string, Promise<boolean>>();
  readonly manualResuming = new Map<string, Promise<boolean>>();
  readonly preparingSerial = new Map<string, Promise<boolean>>();
  readonly rescheduling = new Set<string>();
  readonly sessionEpochs = new Map<string, number>();
  readonly deactivatedSessions = new Map<string, QuotaAutoResumeMiniAppForgetReason>();
  readonly orphanedTurns = new Map<string, QuotaAutoResumeTurnRef>();
  readonly deactivatedPlugins = new Map<string, DeactivatedPluginRecord>();
  readonly turnStartedAt = new Map<string, number>();
  readonly planning = new Map<string, number>();
  readonly planningTurns = new Map<string, number>();
  readonly transientRecheckSessions = new Set<string>();
  readonly unpersistedPlans = new Map<string, QuotaAutoResumePlan>();
  readonly createdInThisProcess = new Set<string>();
  readonly confirmedSessions = new Set<string>();
  readonly earlyResetSessions = new Set<string>();
  private readonly pendingSettlements = new Map<
    string,
    {
      readonly sessionId: string;
      readonly promise: Promise<boolean>;
      readonly resolve: (planned: boolean) => void;
    }
  >();

  constructor(private readonly ports: QuotaAutoResumePorts) {}

  noteQuotaFailureObserved(turn: QuotaAutoResumeTurnRef): void {
    const key = turnKey(turn);
    if (this.pendingSettlements.has(key)) return;
    let resolve!: (planned: boolean) => void;
    const promise = new Promise<boolean>((r) => {
      resolve = r;
    });
    this.pendingSettlements.set(key, { sessionId: turn.sessionId, promise, resolve });
  }

  resolvePendingSettlement(turn: QuotaAutoResumeTurnRef, planned: boolean): void {
    const key = turnKey(turn);
    const pending = this.pendingSettlements.get(key);
    if (!pending) return;
    this.pendingSettlements.delete(key);
    pending.resolve(planned);
  }

  resolveSessionPendingSettlements(sessionId: string, planned: boolean): void {
    for (const [key, pending] of [...this.pendingSettlements.entries()]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingSettlements.delete(key);
      pending.resolve(planned);
    }
  }

  resolveAllPendingSettlements(planned: boolean): void {
    for (const pending of this.pendingSettlements.values()) {
      pending.resolve(planned);
    }
    this.pendingSettlements.clear();
  }

  private isPlanningForTurn(sessionId: string, turnId?: string): boolean {
    if (turnId !== undefined) return this.planningTurns.has(turnKey({ sessionId, turnId }));
    return this.planning.has(sessionId);
  }

  private hasActiveResumeForSourceTurn(sessionId: string, turnId?: string): boolean {
    const opening = this.openingResumes.get(sessionId);
    if (opening) return turnId === undefined || opening.sourceTurnId === turnId;
    for (const turn of this.autoResumeTurns.values()) {
      if (turn.sessionId === sessionId) {
        return turnId === undefined || turn.sourceTurnId === turnId;
      }
    }
    return false;
  }

  hasPendingPlan(
    store: QuotaAutoResumePlanStorePort,
    sessionId: string,
    turnId?: string,
  ): boolean {
    const plan = this.readPlan(store, sessionId);
    if (plan) return turnId === undefined || plan.turnId === turnId;
    if (this.isPlanningForTurn(sessionId, turnId)) return true;
    return this.hasActiveResumeForSourceTurn(sessionId, turnId);
  }

  async waitForTurnPlan(
    store: QuotaAutoResumePlanStorePort,
    turn: QuotaAutoResumeTurnRef,
    timeoutMs = 15_000,
  ): Promise<boolean> {
    const key = turnKey(turn);
    const pending = this.pendingSettlements.get(key);
    if (!pending) {
      return this.hasPendingPlan(store, turn.sessionId, turn.turnId);
    }
    let handle: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      handle = defaultTimers.setTimeout(() => {
        // A timer callback has no caller to reject to: a failed plan read ends the wait as
        // "no plan" instead of escaping as an uncaught exception.
        try {
          resolve(this.hasPendingPlan(store, turn.sessionId, turn.turnId));
        } catch (error) {
          this.logWarn('plan_wait_read_failed', {
            session_id: turn.sessionId,
            turn_id: turn.turnId,
            error: describe(error),
          });
          resolve(false);
        }
      }, timeoutMs);
      handle.unref?.();
    });
    try {
      return await Promise.race([pending.promise, timedOut]);
    } finally {
      if (handle !== undefined) defaultTimers.clearTimeout(handle);
    }
  }

  markPersistedPlansForStartupRecheck(store: QuotaAutoResumePlanStorePort): void {
    for (const existing of this.listPlans(store)) {
      if (!this.createdInThisProcess.has(existing.sessionId)) {
        this.transientRecheckSessions.add(existing.sessionId);
      }
    }
  }

  readPlan(
    store: QuotaAutoResumePlanStorePort,
    sessionId: string,
  ): QuotaAutoResumePlan | undefined {
    return this.unpersistedPlans.get(sessionId) ?? store.get(sessionId);
  }

  listPlans(store: QuotaAutoResumePlanStorePort): readonly QuotaAutoResumePlan[] {
    const persisted = store.list();
    if (this.unpersistedPlans.size === 0) return persisted;
    const seen = new Set<string>();
    const merged = persisted.map((plan) => {
      seen.add(plan.sessionId);
      return this.unpersistedPlans.get(plan.sessionId) ?? plan;
    });
    for (const [sessionId, fallback] of this.unpersistedPlans) {
      if (!seen.has(sessionId)) merged.push(fallback);
    }
    return merged;
  }

  hasInFlightAutoResume(): boolean {
    return (
      this.preparingSerial.size > 0 ||
      this.rescheduling.size > 0 ||
      this.firing.size > 0 ||
      this.manualResuming.size > 0 ||
      this.openingResumes.size > 0 ||
      this.autoResumeTurns.size > 0 ||
      this.orphanedTurns.size > 0
    );
  }

  hasInFlightTurnForSession(sessionId: string): boolean {
    if (this.firing.has(sessionId) || this.openingResumes.has(sessionId)) return true;
    for (const turn of this.autoResumeTurns.values()) {
      if (turn.sessionId === sessionId) return true;
    }
    for (const turn of this.orphanedTurns.values()) {
      if (turn.sessionId === sessionId) return true;
    }
    return false;
  }

  activeSessions(store: QuotaAutoResumePlanStorePort): Set<string> {
    return new Set([
      ...this.listPlans(store).map((plan) => plan.sessionId),
      ...this.planning.keys(),
      ...this.firing.keys(),
      ...this.manualResuming.keys(),
      ...this.openingResumes.keys(),
      ...[...this.autoResumeTurns.values()].map((turn) => turn.sessionId),
    ]);
  }

  consumeTurnTracking(settlement: QuotaAutoResumeSettlement): {
    readonly startedAtMs: number | undefined;
    readonly carried: number | undefined;
    readonly wasOrphaned: boolean;
  } {
    const key = turnKey(settlement);
    const startedAtMs = this.turnStartedAt.get(key);
    this.turnStartedAt.delete(key);
    let carried = this.autoResumeTurns.get(key)?.autoRetryCount;
    this.autoResumeTurns.delete(key);
    const wasOrphaned = this.orphanedTurns.delete(key);
    const opening = this.openingResumes.get(settlement.sessionId);
    if (carried === undefined && opening && opening.sourceTurnId !== settlement.turnId) {
      carried = opening.autoRetryCount;
      this.openingResumes.delete(settlement.sessionId);
    }
    return { startedAtMs, carried, wasOrphaned };
  }

  sessionEpoch(sessionId: string): number {
    return this.sessionEpochs.get(sessionId) ?? 0;
  }

  bumpSessionEpoch(sessionId: string): void {
    this.sessionEpochs.set(sessionId, this.sessionEpoch(sessionId) + 1);
    this.pendingGoalTurnBindings.delete(sessionId);
    const opening = this.openingResumes.get(sessionId);
    if (opening) {
      opening.abortController?.abort();
      this.ports.continuation.cancelOpening?.(sessionId);
    }
  }

  bumpDisabledSettingEpochs(dropped: readonly QuotaAutoResumePlan[]): void {
    const sessionIds = new Set<string>(dropped.map((plan) => plan.sessionId));
    for (const sessionId of this.openingResumes.keys()) sessionIds.add(sessionId);
    for (const sessionId of this.pendingGoalTurnBindings.keys()) sessionIds.add(sessionId);
    for (const sessionId of sessionIds) this.bumpSessionEpoch(sessionId);
  }

  armTimer(plan: QuotaAutoResumePlan, reason: string, onDue: (sessionId: string) => void): void {
    this.clearTimer(plan.sessionId);
    const delayMs = Math.max(0, plan.resumeAtMs - this.ports.nowMs());
    const timers = this.ports.timers ?? defaultTimers;
    const handle = timers.setTimeout(() => {
      queueMicrotask(() => onDue(plan.sessionId));
    }, delayMs);
    handle.unref?.();
    this.timers.set(plan.sessionId, handle);
    this.log('timer_armed', {
      reason,
      session_id: plan.sessionId,
      turn_id: plan.turnId,
      resume_at_ms: plan.resumeAtMs,
      delay_ms: delayMs,
    });
  }

  tryDeletePersisted(
    store: QuotaAutoResumePlanStorePort,
    sessionId: string,
    logEvent: string,
  ): boolean {
    try {
      if (store.get(sessionId)) store.delete(sessionId);
      return true;
    } catch (error) {
      this.logWarn(logEvent, { session_id: sessionId, error: describe(error) });
      return false;
    }
  }

  persistRescheduledPlan(
    store: QuotaAutoResumePlanStorePort,
    previous: QuotaAutoResumePlan,
    updated: QuotaAutoResumePlan,
    isTransient: boolean,
  ): void {
    if (isTransient) {
      this.unpersistedPlans.set(previous.sessionId, updated);
      return;
    }
    try {
      store.upsert(updated);
      this.unpersistedPlans.delete(previous.sessionId);
    } catch (error) {
      this.unpersistedPlans.set(previous.sessionId, updated);
      this.transientRecheckSessions.add(previous.sessionId);
      this.logWarn('reschedule_persist_failed', {
        session_id: previous.sessionId,
        error: describe(error),
      });
    }
  }

  stageTransientFallback(plan: QuotaAutoResumePlan): QuotaAutoResumePlan {
    const now = this.ports.nowMs();
    this.confirmedSessions.delete(plan.sessionId);
    this.earlyResetSessions.delete(plan.sessionId);
    const fallback: QuotaAutoResumePlan = {
      ...plan,
      resumeAtMs: now + QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS,
      updatedAtMs: now,
    };
    this.unpersistedPlans.set(plan.sessionId, fallback);
    this.transientRecheckSessions.add(plan.sessionId);
    return fallback;
  }

  clearTimer(sessionId: string): void {
    const handle = this.timers.get(sessionId);
    if (handle === undefined) return;
    this.timers.delete(sessionId);
    (this.ports.timers ?? defaultTimers).clearTimeout(handle);
  }

  clearAllTimers(): void {
    for (const sessionId of [...this.timers.keys()]) {
      this.clearTimer(sessionId);
    }
  }

  clearSessionCoordinationFlags(sessionId: string): void {
    this.pendingGoalTurnBindings.delete(sessionId);
    this.unpersistedPlans.delete(sessionId);
    this.transientRecheckSessions.delete(sessionId);
    this.createdInThisProcess.delete(sessionId);
    this.confirmedSessions.delete(sessionId);
    this.earlyResetSessions.delete(sessionId);
  }

  clearAllCoordinationFlags(): void {
    this.pendingGoalTurnBindings.clear();
    this.unpersistedPlans.clear();
    this.transientRecheckSessions.clear();
    this.createdInThisProcess.clear();
    this.confirmedSessions.clear();
    this.earlyResetSessions.clear();
  }

  resetOnClose(): void {
    this.resolveAllPendingSettlements(false);
    this.clearAllTimers();
    for (const [sessionId, opening] of [...this.openingResumes.entries()]) {
      opening.abortController?.abort();
      this.ports.continuation.cancelOpening?.(sessionId);
    }
    this.clearAllCoordinationFlags();
    this.autoResumeTurns.clear();
    this.orphanedTurns.clear();
    this.manualResuming.clear();
    this.preparingSerial.clear();
    this.rescheduling.clear();
    this.turnStartedAt.clear();
    this.openingResumes.clear();
  }

  async read<T>(load: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await load();
    } catch (error) {
      this.logWarn('read_failed', { error: describe(error) });
      return fallback;
    }
  }

  async readQuota(
    sessionId: string,
    turnId: string,
    modelName: string,
    options?: { readonly bypassCache?: boolean },
  ): Promise<SubscriptionQuotaResult> {
    const result = await this.read(
      () =>
        options ? this.ports.quota.read(modelName, options) : this.ports.quota.read(modelName),
      {
        status: 'unknown',
        reason: 'quota-request-unavailable',
      } as const,
    );
    if (result.status !== 'available') {
      this.logWarn('quota_unreadable', {
        session_id: sessionId,
        turn_id: turnId,
        status: result.status,
        reason: result.reason,
      });
    }
    return result;
  }

  skip(
    sessionId: string,
    turnId: string,
    reason: QuotaAutoResumeSkipReason,
    modelSource?: QuotaAutoResumeModelSource,
  ): void {
    this.log('skipped', {
      session_id: sessionId,
      turn_id: turnId,
      reason,
      ...(modelSource ? { model_source: modelSource } : {}),
    });
  }

  logDelete(plan: QuotaAutoResumePlan, reason: QuotaAutoResumeDeleteReason): void {
    this.log('plan_deleted', {
      session_id: plan.sessionId,
      turn_id: plan.turnId,
      resume_at_ms: plan.resumeAtMs,
      reason,
    });
  }

  log(event: string, fields: Record<string, unknown>): void {
    try {
      this.ports.logger?.info(
        { event: `quota_auto_resume_${event}`, ...fields },
        '[quota-auto-resume]',
      );
    } catch {
      // Diagnostics must never change a Turn outcome or a plan.
    }
  }

  logWarn(event: string, fields: Record<string, unknown>): void {
    try {
      this.ports.logger?.warn(
        { event: `quota_auto_resume_${event}`, ...fields },
        '[quota-auto-resume]',
      );
    } catch {
      // Diagnostics must never change a Turn outcome or a plan.
    }
  }
}
