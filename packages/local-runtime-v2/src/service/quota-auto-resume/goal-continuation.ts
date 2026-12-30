import type { SubscriptionQuotaResult } from '../subscription-quota/index.js';
import type { QuotaAutoResumeCoordinator } from './coordinator.js';
import {
  arrivalJitterMs,
  decideQuotaResetResume,
  describeQuotaAutoResumeError as describe,
  evaluateSessionPlanningSkip,
  isTerminalRescheduleSkip,
  readPlannedQuotaArrival,
  type ResolvedPlanModel,
} from './reset-decision.js';
import {
  QUOTA_AUTO_RESUME_MAX_AUTO_RETRY,
  QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS,
  type QuotaAutoResumeDeleteReason,
  type QuotaAutoResumeGoalInspection,
  type QuotaAutoResumeMiniAppForgetReason,
  type QuotaAutoResumePlan,
  type QuotaAutoResumePlanStorePort,
  type QuotaAutoResumePorts,
  type QuotaAutoResumeSessionFacts,
  type QuotaAutoResumeSettlement,
  type QuotaAutoResumeSkipReason,
  type QuotaAutoResumeStartedNoticeView,
  quotaAutoResumeTurnKey as turnKey,
} from './contracts.js';
import type { QuotaAutoResumeTurnTracker } from './turn-tracker.js';

async function inspectQuotaAutoResumeGoalState(
  ports: QuotaAutoResumePorts,
  state: QuotaAutoResumeTurnTracker,
  sessionId: string,
): Promise<QuotaAutoResumeGoalInspection> {
  const inspect = ports.goals.inspect;
  if (inspect) {
    return state.read(() => inspect(sessionId), { kind: 'other-unfinished' as const });
  }
  const unfinished = await state.read(() => ports.goals.hasUnfinishedGoal(sessionId), true);
  return unfinished ? { kind: 'other-unfinished' } : { kind: 'none' };
}

function isMiniAppRunning(ports: QuotaAutoResumePorts, pluginId: string): boolean {
  return ports.isMiniAppRunning ? ports.isMiniAppRunning(pluginId) : true;
}

function sessionPlanningSkipReason(
  ports: QuotaAutoResumePorts,
  state: QuotaAutoResumeTurnTracker,
  session: QuotaAutoResumeSessionFacts,
  startedAtMs: number | undefined,
): QuotaAutoResumeSkipReason | undefined {
  const pluginId = session.miniAppPluginId;
  const deactivated = pluginId ? state.deactivatedPlugins.get(pluginId) : undefined;
  const running = pluginId ? isMiniAppRunning(ports, pluginId) : true;
  return evaluateSessionPlanningSkip(session, startedAtMs, deactivated, running);
}

async function loadEligiblePlanningSession(input: {
  readonly ports: QuotaAutoResumePorts;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly sessionId: string;
  readonly turnId: string;
  readonly startedAtMs: number | undefined;
}): Promise<QuotaAutoResumeSessionFacts | undefined> {
  const { ports, state, sessionId, turnId, startedAtMs } = input;
  if (!ports.enabled()) {
    state.skip(sessionId, turnId, 'setting-disabled');
    return undefined;
  }
  if (!ports.desktopHost) {
    state.skip(sessionId, turnId, 'not-desktop-host');
    return undefined;
  }
  const session = await state.read(() => ports.sessions.get(sessionId, turnId), undefined);
  if (!session) {
    state.skip(sessionId, turnId, 'session-missing');
    return undefined;
  }
  const sessionSkip = sessionPlanningSkipReason(ports, state, session, startedAtMs);
  if (sessionSkip) {
    state.skip(sessionId, turnId, sessionSkip);
    return undefined;
  }
  return session;
}

async function resolveEligiblePlanModelForSettlement(input: {
  readonly ports: QuotaAutoResumePorts;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly sessionId: string;
  readonly turnId: string;
  readonly startedAtMs: number | undefined;
}): Promise<ResolvedPlanModel | undefined> {
  const session = await loadEligiblePlanningSession(input);
  if (!session) return undefined;
  const { ports, state, sessionId, turnId, startedAtMs } = input;
  const goalState = await inspectQuotaAutoResumeGoalState(ports, state, sessionId);
  if (goalState.kind === 'other-unfinished') {
    state.skip(sessionId, turnId, 'goal-active');
    return undefined;
  }
  const modelName = session.modelName?.trim();
  if (!modelName || !ports.usesBuiltinAccountModel(modelName)) {
    state.skip(sessionId, turnId, 'byok-model', session.modelSource);
    return undefined;
  }
  if (goalState.kind !== 'quota-paused') {
    const continuationState = await state.read(
      () => ports.continuation.inspect(sessionId),
      'unavailable',
    );
    if (continuationState !== 'available') {
      state.skip(sessionId, turnId, 'history-unavailable');
      return undefined;
    }
  }
  const postSkip = sessionPlanningSkipReason(ports, state, session, startedAtMs);
  if (postSkip) {
    state.skip(sessionId, turnId, postSkip);
    return undefined;
  }
  return {
    modelName,
    modelSource: session.modelSource,
    ...(session.miniAppPluginId ? { miniAppPluginId: session.miniAppPluginId } : {}),
    ...(session.bunnyAssignmentState === 'open' ? { isOpenBunnyTask: true } : {}),
  };
}

export async function forgetDeactivatedMiniAppSession(input: {
  readonly ports: QuotaAutoResumePorts;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly sessionId: string;
  readonly pluginId: string;
  readonly reason: QuotaAutoResumeMiniAppForgetReason;
  readonly evictSession: (sessionId: string, reason: QuotaAutoResumeDeleteReason) => Promise<void>;
}): Promise<void> {
  const { ports, state, sessionId, pluginId, reason, evictSession } = input;
  const session = await state.read(() => ports.sessions.get(sessionId), undefined);
  if (session?.miniAppPluginId !== pluginId) return;
  state.deactivatedSessions.set(sessionId, reason);
  await evictSession(sessionId, reason);
  await state.firing.get(sessionId);
  for (const [key, turn] of state.autoResumeTurns) {
    if (turn.sessionId !== sessionId) continue;
    state.autoResumeTurns.delete(key);
    state.orphanedTurns.set(key, { sessionId, turnId: turn.turnId });
  }
  for (const turn of state.orphanedTurns.values()) {
    if (turn.sessionId !== sessionId) continue;
    await state.read(() => ports.continuation.abortRunning(sessionId, turn.turnId), undefined);
    state.log('continuation_aborted', {
      session_id: sessionId,
      turn_id: turn.turnId,
      reason,
    });
  }
}

export async function hydrateCoordinatorMiniAppTags(
  ports: QuotaAutoResumePorts,
  state: QuotaAutoResumeTurnTracker,
  coordinator: QuotaAutoResumeCoordinator,
  plans: readonly QuotaAutoResumePlan[],
): Promise<void> {
  for (const plan of plans) {
    const session = await state.read(
      () => ports.sessions.get(plan.sessionId, plan.turnId),
      undefined,
    );
    if (session) {
      coordinator.recordSessionMiniApp(
        plan.sessionId,
        session.miniAppPluginId,
        session.bunnyAssignmentState === 'open',
      );
    }
  }
}

interface OpenQuotaContinuationInput {
  readonly ports: QuotaAutoResumePorts;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly plan: QuotaAutoResumePlan;
  readonly epoch: number;
  readonly unattended?: boolean;
  readonly isEpochActive: (sessionId: string, epoch: number) => boolean;
  readonly emitStateChanged: () => void;
}

export async function commitSerialQuotaContinuationOpen(input: {
  readonly ports: QuotaAutoResumePorts;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly plan: QuotaAutoResumePlan;
  readonly epoch: number;
  readonly imminentSessions: Iterable<string>;
  readonly manualAttended: boolean;
  readonly isEpochActive: (sessionId: string, epoch: number) => boolean;
  readonly emitStateChanged: (startedNotice?: QuotaAutoResumeStartedNoticeView) => void;
}): Promise<boolean> {
  const { state, coordinator, plan, epoch, imminentSessions, manualAttended, emitStateChanged } =
    input;
  const { sessionId } = plan;
  state.openingResumes.set(sessionId, {
    autoRetryCount: manualAttended ? 0 : plan.autoRetryCount,
    sourceTurnId: plan.turnId,
    abortController: new AbortController(),
  });
  state.unpersistedPlans.delete(sessionId);
  state.earlyResetSessions.delete(sessionId);
  state.createdInThisProcess.delete(sessionId);
  if (manualAttended) state.transientRecheckSessions.delete(sessionId);
  coordinator.markActive(sessionId, manualAttended ? { countInBatch: true } : undefined);
  const startedNotice = manualAttended
    ? undefined
    : coordinator.consumeStartedNotice(sessionId, imminentSessions);
  state.clearTimer(sessionId);
  state.logDelete(plan, manualAttended ? 'manual-resume' : 'fired');
  if (manualAttended) {
    state.log('manual_resume_started', {
      session_id: sessionId,
      turn_id: plan.turnId,
      remaining_queued: coordinator.queuedCount(),
    });
  }
  emitStateChanged(startedNotice);
  return runTrackedQuotaContinuation({
    ports: input.ports,
    state,
    coordinator,
    plan: manualAttended ? { ...plan, autoRetryCount: 0 } : plan,
    epoch,
    ...(manualAttended ? { unattended: false } : {}),
    isEpochActive: input.isEpochActive,
    emitStateChanged: () => emitStateChanged(),
  });
}

async function runTrackedQuotaContinuation(input: OpenQuotaContinuationInput): Promise<boolean> {
  const { state, coordinator, plan, emitStateChanged } = input;
  const { sessionId } = plan;
  const wasMarkedActive = coordinator.isActiveSession(sessionId);
  const opening = openQuotaAutoResumeContinuation(input);
  state.firing.set(sessionId, opening);
  let accepted = false;
  try {
    accepted = await opening;
  } finally {
    state.firing.delete(sessionId);
  }
  const holdsActiveSlot = accepted && state.hasInFlightTurnForSession(sessionId);
  if (!holdsActiveSlot) {
    const clearedNow = coordinator.clearActive(sessionId);
    if (clearedNow || (wasMarkedActive && !coordinator.isActiveSession(sessionId))) {
      emitStateChanged();
    }
  }
  return accepted;
}

function rejectGoalContinuation(
  state: QuotaAutoResumeTurnTracker,
  coordinator: QuotaAutoResumeCoordinator,
  plan: QuotaAutoResumePlan,
  preRegisteredTurnId?: string,
): void {
  if (preRegisteredTurnId) {
    state.autoResumeTurns.delete(
      turnKey({ sessionId: plan.sessionId, turnId: preRegisteredTurnId }),
    );
  }
  state.openingResumes.delete(plan.sessionId);
  coordinator.clearActive(plan.sessionId);
  state.logWarn('continuation_rejected', {
    session_id: plan.sessionId,
    turn_id: plan.turnId,
    resume_at_ms: plan.resumeAtMs,
  });
}

function abandonStaleGoalEpoch(input: {
  readonly state: QuotaAutoResumeTurnTracker;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly sessionId: string;
  readonly stillOpening: boolean;
  readonly resumedTurnId: string | undefined;
}): void {
  const { state, coordinator, sessionId, stillOpening, resumedTurnId } = input;
  if (resumedTurnId) {
    state.autoResumeTurns.delete(turnKey({ sessionId, turnId: resumedTurnId }));
  }
  coordinator.clearActive(sessionId);
  if (stillOpening && resumedTurnId && state.deactivatedSessions.has(sessionId)) {
    state.orphanedTurns.set(turnKey({ sessionId, turnId: resumedTurnId }), {
      sessionId,
      turnId: resumedTurnId,
    });
  }
}

function registerAcceptedGoalResumeTurn(input: {
  readonly state: QuotaAutoResumeTurnTracker;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly plan: QuotaAutoResumePlan;
  readonly epoch: number;
  readonly stillOpening: boolean;
  readonly preRegisteredTurnId: string | undefined;
  readonly resumedTurnId: string | undefined;
}): void {
  const { state, coordinator, plan, epoch, stillOpening, preRegisteredTurnId, resumedTurnId } =
    input;
  const { sessionId } = plan;
  if (!resumedTurnId) {
    if (stillOpening) {
      state.pendingGoalTurnBindings.set(sessionId, {
        epoch,
        autoRetryCount: plan.autoRetryCount,
      });
    }
    coordinator.clearActive(sessionId);
  } else if (stillOpening && !preRegisteredTurnId) {
    state.autoResumeTurns.set(turnKey({ sessionId, turnId: resumedTurnId }), {
      sessionId,
      turnId: resumedTurnId,
      autoRetryCount: plan.autoRetryCount,
      sourceTurnId: plan.turnId,
    });
  }
  state.log('retried', {
    session_id: sessionId,
    turn_id: resumedTurnId ?? plan.turnId,
    resume_at_ms: plan.resumeAtMs,
    auto_retry_count: plan.autoRetryCount,
  });
}

async function openQuotaAutoResumeGoalContinuation(
  input: OpenQuotaContinuationInput & {
    readonly goalState: Extract<QuotaAutoResumeGoalInspection, { readonly kind: 'quota-paused' }>;
  },
): Promise<boolean> {
  const { ports, state, coordinator, plan, epoch, goalState, isEpochActive, emitStateChanged } =
    input;
  const { sessionId } = plan;
  const resumeGoal = ports.goals.resumeFromQuota;
  if (!resumeGoal) {
    rejectGoalContinuation(state, coordinator, plan);
    return false;
  }
  const abortSignal = state.openingResumes.get(sessionId)?.abortController?.signal;
  let preRegisteredTurnId: string | undefined;
  let settledOpen = false;
  const opened = await resumeGoal({
    sessionId,
    expectedGoalId: goalState.goalId,
    expectedUpdatedAt: goalState.updatedAt,
    ...(abortSignal ? { signal: abortSignal } : {}),
    onTurnAccepted: (turnId: string) => {
      if (settledOpen) {
        const pending = state.pendingGoalTurnBindings.get(sessionId);
        if (!pending || pending.epoch !== epoch) return;
        state.pendingGoalTurnBindings.delete(sessionId);
      }
      if (!isEpochActive(sessionId, epoch)) return;
      preRegisteredTurnId = turnId;
      state.autoResumeTurns.set(turnKey({ sessionId, turnId }), {
        sessionId,
        turnId,
        autoRetryCount: plan.autoRetryCount,
        sourceTurnId: plan.turnId,
      });
      if (settledOpen) {
        coordinator.markActive(sessionId);
        emitStateChanged();
      }
    },
  });
  settledOpen = true;
  if (!opened.accepted) {
    state.pendingGoalTurnBindings.delete(sessionId);
    rejectGoalContinuation(state, coordinator, plan, preRegisteredTurnId);
    return false;
  }
  const stillOpening = state.openingResumes.delete(sessionId);
  const resumedTurnId = opened.turnId ?? preRegisteredTurnId;
  if (!isEpochActive(sessionId, epoch)) {
    state.pendingGoalTurnBindings.delete(sessionId);
    abandonStaleGoalEpoch({ state, coordinator, sessionId, stillOpening, resumedTurnId });
    return false;
  }
  registerAcceptedGoalResumeTurn({
    state,
    coordinator,
    plan,
    epoch,
    stillOpening,
    preRegisteredTurnId,
    resumedTurnId,
  });
  return true;
}

function registerAcceptedOrdinaryResumeTurn(input: {
  readonly state: QuotaAutoResumeTurnTracker;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly plan: QuotaAutoResumePlan;
  readonly epoch: number;
  readonly stillOpening: boolean;
  readonly openedTurnId: string;
  readonly isEpochActive: (sessionId: string, epoch: number) => boolean;
}): boolean {
  const { state, coordinator, plan, epoch, stillOpening, openedTurnId, isEpochActive } = input;
  const { sessionId } = plan;
  if (!isEpochActive(sessionId, epoch)) {
    coordinator.clearActive(sessionId);
    if (stillOpening && state.deactivatedSessions.has(sessionId)) {
      state.orphanedTurns.set(turnKey({ sessionId, turnId: openedTurnId }), {
        sessionId,
        turnId: openedTurnId,
      });
    }
    return false;
  }
  if (stillOpening) {
    state.autoResumeTurns.set(turnKey({ sessionId, turnId: openedTurnId }), {
      sessionId,
      turnId: openedTurnId,
      autoRetryCount: plan.autoRetryCount,
      sourceTurnId: plan.turnId,
    });
  }
  state.log('retried', {
    session_id: sessionId,
    turn_id: openedTurnId,
    resume_at_ms: plan.resumeAtMs,
    auto_retry_count: plan.autoRetryCount,
  });
  return true;
}

async function openQuotaAutoResumeContinuation(
  input: OpenQuotaContinuationInput,
): Promise<boolean> {
  const { ports, state, coordinator, plan, epoch, isEpochActive } = input;
  const { sessionId } = plan;
  const existingOpening = state.openingResumes.get(sessionId);
  state.openingResumes.set(sessionId, {
    autoRetryCount: plan.autoRetryCount,
    sourceTurnId: plan.turnId,
    abortController: existingOpening?.abortController ?? new AbortController(),
  });
  const goalState = await inspectQuotaAutoResumeGoalState(ports, state, sessionId);
  if (!isEpochActive(sessionId, epoch)) {
    state.openingResumes.delete(sessionId);
    coordinator.clearActive(sessionId);
    return false;
  }
  if (goalState.kind === 'other-unfinished') {
    rejectGoalContinuation(state, coordinator, plan);
    return false;
  }
  if (goalState.kind === 'quota-paused') {
    return openQuotaAutoResumeGoalContinuation({ ...input, goalState });
  }
  const opened =
    input.unattended === undefined
      ? await ports.continuation.open(sessionId)
      : await ports.continuation.open(sessionId, { unattended: input.unattended });
  const stillOpening = state.openingResumes.delete(sessionId);
  if (!opened.accepted) {
    coordinator.clearActive(sessionId);
    state.logWarn('continuation_rejected', {
      session_id: sessionId,
      turn_id: plan.turnId,
      resume_at_ms: plan.resumeAtMs,
    });
    return false;
  }
  return registerAcceptedOrdinaryResumeTurn({
    state,
    coordinator,
    plan,
    epoch,
    stillOpening,
    openedTurnId: opened.turnId,
    isEpochActive,
  });
}

export async function evaluateTurnAndHistoryGuardDrop(
  ports: QuotaAutoResumePorts,
  state: QuotaAutoResumeTurnTracker,
  plan: QuotaAutoResumePlan,
): Promise<QuotaAutoResumeDeleteReason | undefined> {
  const latestTurnId = await state.read(
    () => ports.sessions.latestTurnId(plan.sessionId),
    undefined,
  );
  if (latestTurnId !== undefined && latestTurnId !== plan.turnId) {
    return 'guard-latest-turn';
  }
  const goalState = await inspectQuotaAutoResumeGoalState(ports, state, plan.sessionId);
  if (goalState.kind === 'other-unfinished') {
    return 'guard-session';
  }
  if (goalState.kind === 'quota-paused') {
    try {
      const continuationState = await ports.continuation.inspect(plan.sessionId);
      return continuationState === 'running' ? 'guard-history' : undefined;
    } catch (error) {
      state.logWarn('read_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return 'guard-history';
    }
  }
  const continuationState = await state.read(
    () => ports.continuation.inspect(plan.sessionId),
    'unavailable',
  );
  return continuationState !== 'available' ? 'guard-history' : undefined;
}

export interface SerialRescheduleContext {
  readonly ports: QuotaAutoResumePorts;
  readonly store: QuotaAutoResumePlanStorePort;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly isPlanStillActive: (plan: QuotaAutoResumePlan, epoch: number) => boolean;
  readonly forgetSession: (sessionId: string, reason: QuotaAutoResumeDeleteReason) => Promise<void>;
  readonly armFallback: (plan: QuotaAutoResumePlan, epoch: number) => void;
  readonly arm: (plan: QuotaAutoResumePlan, reason: string) => void;
}

export async function reschedulePlanWithQuota(
  ctx: SerialRescheduleContext,
  plan: QuotaAutoResumePlan,
  epoch: number,
  quota: SubscriptionQuotaResult,
): Promise<void> {
  if (!ctx.isPlanStillActive(plan, epoch) || ctx.state.manualResuming.has(plan.sessionId)) return;
  const decision = decideQuotaResetResume(quota);
  const now = ctx.ports.nowMs();
  if (decision.kind === 'skip' && isTerminalRescheduleSkip(decision.reason)) {
    try {
      await ctx.forgetSession(plan.sessionId, 'continuation-rejected');
      ctx.state.transientRecheckSessions.delete(plan.sessionId);
    } catch (error) {
      ctx.state.logWarn('reschedule_delete_failed', {
        session_id: plan.sessionId,
        error: describe(error),
      });
      ctx.armFallback(plan, epoch);
    }
    return;
  }
  ctx.state.confirmedSessions.delete(plan.sessionId);
  ctx.state.earlyResetSessions.delete(plan.sessionId);
  ctx.coordinator.removeSession(plan.sessionId, {
    keepActive: ctx.state.hasInFlightTurnForSession(plan.sessionId),
  });
  const isTransient = decision.kind === 'skip';
  if (isTransient) ctx.state.transientRecheckSessions.add(plan.sessionId);
  else ctx.state.transientRecheckSessions.delete(plan.sessionId);
  const delayMs = isTransient
    ? QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS
    : decision.delaySeconds * 1000 + arrivalJitterMs(ctx.ports.random ?? Math.random);
  const updated: QuotaAutoResumePlan = { ...plan, resumeAtMs: now + delayMs, updatedAtMs: now };
  ctx.state.persistRescheduledPlan(ctx.store, plan, updated, isTransient);
  ctx.arm(updated, isTransient ? 'transient-quota-recheck' : 'rescheduled-serial');
}

async function rescheduleDrainedSerialItem(
  ctx: SerialRescheduleContext,
  sessionId: string,
  shared?: { readonly modelName: string; readonly quota: SubscriptionQuotaResult },
): Promise<void> {
  try {
    if (ctx.state.manualResuming.has(sessionId)) return;
    const plan = ctx.state.readPlan(ctx.store, sessionId);
    if (!plan) return;
    const epoch = ctx.state.sessionEpoch(sessionId);
    try {
      const quota =
        shared && shared.modelName === plan.modelName
          ? shared.quota
          : await ctx.state.readQuota(plan.sessionId, plan.turnId, plan.modelName, {
              bypassCache: true,
            });
      await reschedulePlanWithQuota(ctx, plan, epoch, quota);
    } catch (error) {
      ctx.state.logWarn('reschedule_item_failed', {
        session_id: sessionId,
        error: describe(error),
      });
      ctx.armFallback(plan, epoch);
    }
  } finally {
    ctx.state.rescheduling.delete(sessionId);
  }
}

export async function rescheduleQueuedSerialRemainder(
  ctx: SerialRescheduleContext,
  shared?: { readonly modelName: string; readonly quota: SubscriptionQuotaResult },
): Promise<void> {
  const remaining = ctx.coordinator.drainRemainingQueued();
  if (remaining.length === 0) return;
  for (const sessionId of remaining) {
    if (ctx.state.manualResuming.has(sessionId)) continue;
    ctx.state.transientRecheckSessions.add(sessionId);
    ctx.state.rescheduling.add(sessionId);
  }
  try {
    for (const sessionId of remaining) {
      await rescheduleDrainedSerialItem(ctx, sessionId, shared);
    }
  } finally {
    for (const sessionId of remaining) {
      ctx.state.rescheduling.delete(sessionId);
    }
  }
}

export function recoverStrandedPlanAfterFailedManualResume(input: {
  readonly closed: boolean;
  readonly resumed: boolean;
  readonly sessionId: string;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly store: QuotaAutoResumePlanStorePort;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly armFallback: (plan: QuotaAutoResumePlan, epoch: number) => void;
}): void {
  if (input.closed || input.resumed) return;
  const plan = input.state.readPlan(input.store, input.sessionId);
  if (!plan) return;
  if (
    !input.state.timers.has(input.sessionId) &&
    !input.coordinator.isQueuedOrPreparing(input.sessionId) &&
    !input.coordinator.isHeldForConfirmation(input.sessionId)
  ) {
    input.armFallback(plan, input.state.sessionEpoch(input.sessionId));
  }
}

export async function validateEarlyMiniAppGuardForPlan(input: {
  readonly ports: QuotaAutoResumePorts;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly plan: QuotaAutoResumePlan;
  readonly evictSession: (sessionId: string, reason: QuotaAutoResumeDeleteReason) => Promise<void>;
}): Promise<boolean> {
  const { ports, state, coordinator, plan, evictSession } = input;
  const session = await state.read(
    () => ports.sessions.get(plan.sessionId, plan.turnId),
    undefined,
  );
  if (!session) return true;
  coordinator.recordSessionMiniApp(
    plan.sessionId,
    session.miniAppPluginId,
    session.bunnyAssignmentState === 'open',
  );
  if (session.archived) {
    await evictSession(plan.sessionId, 'guard-session');
    return false;
  }
  if (session.bunnyAssignmentState === 'closed') {
    await evictSession(plan.sessionId, 'bunny-task-closed');
    return false;
  }
  if (session.miniAppPluginId && !isMiniAppRunning(ports, session.miniAppPluginId)) {
    await evictSession(plan.sessionId, 'guard-miniapp-not-running');
    return false;
  }
  return true;
}

export async function decideQuotaAutoResumePlan(input: {
  readonly ports: QuotaAutoResumePorts;
  readonly store: QuotaAutoResumePlanStorePort;
  readonly state: QuotaAutoResumeTurnTracker;
  readonly coordinator: QuotaAutoResumeCoordinator;
  readonly settlement: QuotaAutoResumeSettlement;
  readonly carriedAutoRetryCount: number | undefined;
  readonly startedAtMs: number | undefined;
  readonly isEpochActive: (sessionId: string, epoch: number) => boolean;
  readonly evictSession: (sessionId: string, reason: QuotaAutoResumeDeleteReason) => Promise<void>;
  readonly arm: (plan: QuotaAutoResumePlan, reason: string) => void;
  readonly emitStateChanged: () => void;
}): Promise<void> {
  const {
    ports,
    store,
    state,
    coordinator,
    settlement,
    carriedAutoRetryCount,
    startedAtMs,
    isEpochActive,
    evictSession,
    arm,
    emitStateChanged,
  } = input;
  const { sessionId, turnId } = settlement;
  const deactivatedReason = state.deactivatedSessions.get(sessionId);
  if (deactivatedReason) {
    state.skip(sessionId, turnId, deactivatedReason);
    return;
  }
  const epoch = state.sessionEpoch(sessionId);
  const autoRetryCount = carriedAutoRetryCount === undefined ? 0 : carriedAutoRetryCount + 1;
  if (autoRetryCount >= QUOTA_AUTO_RESUME_MAX_AUTO_RETRY) {
    await evictSession(sessionId, 'continuation-rejected');
    state.skip(sessionId, turnId, 'auto-retry-limit-reached');
    return;
  }
  const model = await resolveEligiblePlanModelForSettlement({
    ports,
    state,
    sessionId,
    turnId,
    startedAtMs,
  });
  if (model === undefined) return;
  const arrival = await readPlannedQuotaArrival({
    readQuota: (options) => state.readQuota(sessionId, turnId, model.modelName, options),
    carriedAutoRetryCount,
    startedAtMs,
    nowMs: ports.nowMs,
    random: ports.random ?? Math.random,
  });
  if (!isEpochActive(sessionId, epoch)) return;
  if (arrival.kind === 'skip') {
    state.skip(sessionId, turnId, arrival.reason);
    return;
  }
  const plan: QuotaAutoResumePlan = {
    sessionId,
    turnId,
    resumeAtMs: arrival.resetAtMs + arrival.jitterMs,
    interruptedAtMs: arrival.nowMs,
    autoRetryCount,
    modelName: model.modelName,
    updatedAtMs: arrival.nowMs,
  };
  state.createdInThisProcess.add(sessionId);
  state.unpersistedPlans.delete(sessionId);
  coordinator.recordSessionMiniApp(sessionId, model.miniAppPluginId, model.isOpenBunnyTask);
  store.upsert(plan);
  state.log('planned', {
    session_id: sessionId,
    turn_id: turnId,
    reset_at_ms: arrival.resetAtMs,
    resume_at_ms: plan.resumeAtMs,
    jitter_ms: arrival.jitterMs,
    auto_retry_count: autoRetryCount,
    model_source: model.modelSource,
    ...(arrival.crossedResetWindow ? { crossed_reset_window: true } : {}),
  });
  arm(plan, 'plan');
  emitStateChanged();
}
