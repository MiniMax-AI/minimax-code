import type { LLMRequestLifecycle, LLMUsageRecorder } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';
import type {
  GoalTurnBinding,
  ThreadGoalBudgetCheckResult,
  ThreadGoalBudgetLimits,
  ThreadGoalCreateInput,
  ThreadGoalPatchInput,
  ThreadGoalState,
  TranscriptWindowReader,
  VerificationAttempt,
  VerificationTraceRef,
  VerifierPort,
} from '@mavis/goal';
import { digestThreadGoalObjective, THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON } from '@mavis/goal';
import type { TSchema } from '@sinclair/typebox';

import type { LocalActiveTurnTiming } from './settlement/turn-timing.js';
import type {
  ThreadGoalTurnAdmissionInput,
  ThreadGoalTurnAdmissionPreparation,
} from './admission/admission.js';
import { composeGoalHostModules, type GoalHostModules, type HostGoalStore } from './composition.js';
import {
  emitThreadGoalRuntimeEvent,
  type ThreadGoalChangedEvent,
  type ThreadGoalRuntimeEvent,
} from './observability/events.js';
import {
  isThreadGoalEnabled,
  resolveThreadGoalBudgetLimits,
  type ThreadGoalGateConfig,
} from './lifecycle/gate.js';
import type { GoalKickoffRecall, GoalKickoffRecallDeletion, GoalOwnerDeps } from './contracts.js';
import type { ThreadGoalQueueItemIdentity } from './continuation/kickoff.js';
import type {
  ThreadGoalSettlementDecision,
  ThreadGoalSettlementInput,
} from './settlement/settlement.js';
import type { BoundTurnAccounting } from './admission/turn-context.js';
import type { GoalKickOutcome } from './continuation/continuation.js';
import type { GoalCreateOptions, GoalPatchResult } from './lifecycle/lifecycle.js';
import type { GoalPromptKind, PreparedGoalPrompt } from './prompts/prompt.js';
import { selectGoalReminderPromptKind } from './prompts/reminder-policy.js';
import {
  isGoalUsageRecoveryScheduled,
  publishThreadGoalEvent,
  withThreadGoalEffectiveLimits,
  withThreadGoalUsageRecovery,
} from './observability/wiring.js';
import { GoalBackgroundWaits } from './admission/background-wait.js';

export type {
  ThreadGoalTurnAdmissionInput,
  ThreadGoalTurnAdmissionPreparation,
} from './admission/admission.js';
export type {
  GoalKickoffRecall,
  GoalKickoffRecallDeletion,
  GoalOwnerDeps,
  GoalResumeOutcome,
} from './contracts.js';
export type { GoalCreateOptions, GoalPatchResult } from './lifecycle/lifecycle.js';
export type { ThreadGoalSettlementDecision } from './settlement/settlement.js';

/** The single Goal owner; domain decisions live in the composed deep modules. */
export interface ExternalGoalQuotaAutoResumePort {
  hasPlan(sessionId: string): boolean;
  forgetSession(sessionId: string): void;
}

const MAX_REMEMBERED_QUOTA_STOP_TURNS = 256;

export class GoalService {
  private readonly modules: GoalHostModules;
  private readonly deps: GoalOwnerDeps;
  private readonly backgroundWaits = new GoalBackgroundWaits();
  private configGetter?: () => ThreadGoalGateConfig;
  private externalQuotaAutoResume?: ExternalGoalQuotaAutoResumePort;
  private readonly quotaStoppedTurnBySession = new Map<string, string>();
  private readonly quotaAutoResumeActivatingSessions = new Set<string>();
  private readonly quotaAutoResumeTurnWatchers = new Map<
    string,
    { readonly minEpoch: number; readonly notify: (turnId: string) => void }
  >();
  private announcedExternalPlanSessions = new Set<string>();

  constructor(
    deps: GoalOwnerDeps,
    readonly store: HostGoalStore,
  ) {
    // Every Goal snapshot this owner publishes carries the limits in force,
    // external Desktop quota auto-resume scheduling, and live background wait details.
    this.deps = {
      ...deps,
      publishGlobalEvent: this.backgroundWaits.wrapPublisher(
        withThreadGoalUsageRecovery(
          withThreadGoalEffectiveLimits(deps.publishGlobalEvent, (goal) =>
            this.effectiveBudgetLimits(goal),
          ),
          (sessionId) => this.externalQuotaAutoResume?.hasPlan(sessionId) === true,
        ),
      ),
    };
    this.modules = composeGoalHostModules({
      deps: this.deps,
      backgroundWaits: this.backgroundWaits,
      getStore: () => this.store,
      configGetter: () => this.resolvedConfig(),
      isEnabled: () => this.isEnabled(),
      emitRuntimeEvent: (event) => this.emitRuntimeEvent(event),
      emitStateTransition: (from, goal) => this.emitStateTransition(from, goal),
      handleChanged: (event) => this.handleChanged(event),
      applyChange: (event) => this.applyChange(event),
      handleTurnTimingFinished: (timing) => this.handleTurnTimingFinished(timing),
    });
  }

  bindConfigGetter(configGetter: () => ThreadGoalGateConfig): void {
    this.configGetter = configGetter;
  }

  /**
   * The limits in force for a Goal (spec 6.2): its own value, else the global
   * default, else unlimited. The same resolution every budget gate applies.
   */
  effectiveBudgetLimits(
    goal: Pick<ThreadGoalState, 'tokenBudget' | 'requestLimit' | 'activeSecondsLimit'>,
  ): ThreadGoalBudgetLimits {
    return resolveThreadGoalBudgetLimits(goal, () => this.resolvedConfig());
  }

  private resolvedConfig(): ThreadGoalGateConfig {
    return (this.configGetter ?? this.deps.configGetter)?.() ?? {};
  }

  bindVerifier(verifier: VerifierPort, transcriptWindowReader: TranscriptWindowReader): void {
    this.modules.settlement.bindVerifier(verifier, transcriptWindowReader);
  }

  recordVerifierChildStarted(input: {
    readonly attempt: VerificationAttempt;
    readonly traceRef: VerificationTraceRef;
  }): void {
    this.emitRuntimeEvent({
      type: 'goal.verification_child_started',
      at: this.deps.nowMs(),
      payload: {
        goalId: input.attempt.goalId,
        sessionId: input.attempt.sessionId,
        turnId: input.attempt.turnId,
        backend: 'subagent',
        childSessionId: input.traceRef.sessionId,
        ...(input.traceRef.turnId ? { childTurnId: input.traceRef.turnId } : {}),
      },
    });
  }

  isEnabled(): boolean {
    return (
      this.deps.isEnabled?.() ?? isThreadGoalEnabled(this.configGetter ?? this.deps.configGetter)
    );
  }

  createGoal(
    input: ThreadGoalCreateInput,
    options: GoalCreateOptions = {},
  ): Promise<ThreadGoalState> {
    return this.modules.lifecycle.createGoal(input, options);
  }

  /** The patched Goal as clients read it: a resumed background wait keeps its live details. */
  async patchGoal(
    sessionId: string,
    patch: ThreadGoalPatchInput,
  ): Promise<ThreadGoalState | undefined> {
    const state = await this.modules.lifecycle.patchGoal(sessionId, patch);
    return state ? this.backgroundWaits.decorate(state) : undefined;
  }

  /** `patchGoal`, plus what a resume led to when the patch was one (spec §6). */
  async patchGoalWithOutcome(
    sessionId: string,
    patch: ThreadGoalPatchInput,
  ): Promise<GoalPatchResult | undefined> {
    const result = await this.modules.lifecycle.patchGoalWithOutcome(sessionId, patch);
    return result ? { ...result, goal: this.backgroundWaits.decorate(result.goal) } : undefined;
  }

  pauseGoalByUser(sessionId: string): Promise<ThreadGoalState | undefined> {
    return this.modules.lifecycle.pauseGoalByUser(sessionId);
  }

  deleteGoal(sessionId: string): Promise<boolean> {
    return this.modules.lifecycle.deleteGoal(sessionId);
  }

  /**
   * 内容安审撤回了目标的第一轮。按 `deleteGoal` 的方式删除目标，但只在它仍是这一轮
   * 发起的目标、描述也没变时才删；被替换或改过的目标不动。被撤回的这一轮本身不中止：
   * 它已经在结束了。
   */
  async deleteGoalAfterKickoffRecall(
    input: GoalKickoffRecall,
  ): Promise<GoalKickoffRecallDeletion | undefined> {
    const deleted = await this.modules.lifecycle.deleteGoalIf(
      input.sessionId,
      (goal) =>
        goal.goalId === input.goalId &&
        digestThreadGoalObjective(goal.objective) === input.objectiveDigest,
      input.turnId,
    );
    if (!deleted) return undefined;
    return typeof deleted.tokenBudget === 'number'
      ? { goalId: deleted.goalId, tokenBudget: deleted.tokenBudget }
      : { goalId: deleted.goalId };
  }

  /** The running Goal Turn that pausing or clearing this Session's Goal stops. */
  runningGoalTurnId(sessionId: string): string | undefined {
    return this.modules.lifecycle.runningGoalTurnId(sessionId);
  }

  /** Hide a completed Goal's notice on every client; never changes execution. */
  dismissGoal(sessionId: string, goalId: string): Promise<ThreadGoalState> {
    return this.modules.lifecycle.dismissGoal(sessionId, goalId);
  }

  pauseActiveGoalForAbort(sessionId: string): Promise<void> {
    return this.modules.lifecycle.pauseActiveGoalForAbort(sessionId);
  }

  pauseActiveGoalForRetraction(sessionId: string): Promise<ThreadGoalState | undefined> {
    return this.modules.lifecycle.pauseActiveGoalForRetraction(sessionId);
  }

  /** Pause an `active` Goal for an undelivered side message; its running Turn finishes. */
  pauseForUndeliveredMessage(
    sessionId: string,
    goalId: string,
  ): Promise<ThreadGoalState | undefined> {
    return this.modules.lifecycle.pauseForUndeliveredMessage(sessionId, goalId);
  }

  /** Resume the Goal paused for undelivered side messages once none are left. */
  resumeFromUndeliveredMessagePause(sessionId: string, goalId: string): Promise<boolean> {
    return this.modules.lifecycle.resumeFromUndeliveredMessagePause(sessionId, goalId);
  }

  /** Observe a user objective replacement that keeps the same Goal id. */
  observeObjectiveReplaced(observer: (goal: ThreadGoalState) => Promise<void>): () => void {
    return this.modules.lifecycle.observeObjectiveReplaced(observer);
  }

  runtimeToolsFor(
    disabled: boolean,
    sessionId: string,
  ): Promise<RuntimeTool<TSchema, ToolExecutionContext>[]> {
    return this.modules.lifecycle.runtimeToolsFor(disabled, sessionId);
  }

  /** The Goal as clients read it, with the live details of a background wait. */
  async getGoalForResponse(
    sessionId: string,
    persistedState?: ThreadGoalState,
  ): Promise<ThreadGoalState | undefined> {
    const state = await this.modules.lifecycle.getGoalForResponse(sessionId, persistedState);
    return state ? this.backgroundWaits.decorate(state) : undefined;
  }

  handleTurnTimingFinished(timing: LocalActiveTurnTiming): void {
    this.modules.lifecycle.handleTurnTimingFinished(timing);
  }

  handleCreated(goal: ThreadGoalState): Promise<void> {
    return this.modules.lifecycle.handleCreated(goal);
  }

  recoverInitialContinuation(goal: ThreadGoalState): Promise<void> {
    return this.modules.lifecycle.recoverInitialContinuation(goal);
  }

  classifyQueuedItem(
    item: ThreadGoalQueueItemIdentity,
    hasPendingPlan?: (sessionId: string) => Promise<boolean>,
  ): Promise<'ready' | 'defer' | 'cancel'> {
    return this.modules.admission.classifyQueuedItem(item, hasPendingPlan);
  }

  prepareTurnAdmission(
    input: ThreadGoalTurnAdmissionInput,
  ): Promise<ThreadGoalTurnAdmissionPreparation> {
    return this.isEnabled()
      ? this.modules.admission.prepareTurnAdmission(input)
      : Promise.resolve(undefined);
  }

  getTurnBinding(turnId: string): GoalTurnBinding | undefined {
    return this.modules.turnContext.getBinding(turnId)?.binding;
  }

  /** The Goal this Session's Turn is bound to until it settles; undefined for any other Turn. */
  goalIdForTurn(sessionId: string, turnId: string): string | undefined {
    return this.modules.turnContext.goalIdForTurn(sessionId, turnId);
  }

  /** Whether the user's deletion detached this Turn from its Goal; answered once, at its end. */
  takeDetachedTurn(sessionId: string, turnId: string): boolean {
    return this.modules.turnContext.takeDetached(sessionId, turnId);
  }

  /** The durable request barrier of a bound Goal main-execution Turn; undefined for any other Turn. */
  requestLifecycleFor(turn: {
    readonly sessionId: string;
    readonly turnId: string;
  }): LLMRequestLifecycle | undefined {
    return this.isEnabled() ? this.modules.accounting.lifecycleFor(turn) : undefined;
  }

  /**
   * The counting-only recorder of a Turn whose requests a Goal is charged for
   * outside the request ledger: a sub-session round a Goal Turn started, or a
   * Goal Turn's automatic compaction. Undefined for every other Turn.
   */
  usageRecorderFor(turn: {
    readonly sessionId: string;
    readonly turnId: string;
  }): LLMUsageRecorder | undefined {
    return this.modules.tokenCharging.usageRecorderFor(turn);
  }

  /** A Turn asked for a round in another Session; see `GoalTokenCharging.attributeRound`. */
  attributeSubSessionRound(input: {
    readonly parentSessionId: string;
    readonly parentTurnId: string;
    readonly childTurnId: string;
    readonly kind?: string;
  }): Promise<void> {
    return this.modules.tokenCharging.attributeRound(input);
  }

  forgetSubSessionRound(childTurnId: string): void {
    this.modules.tokenCharging.forgetRound(childTurnId);
  }

  /** The queue runs a requested round under a fresh Turn id; see `GoalTokenCharging.transferRound`. */
  transferSubSessionRound(input: {
    readonly previousTurnIds: readonly string[];
    readonly turnId: string;
  }): void {
    this.modules.tokenCharging.transferRound(input);
  }

  /** True once a bound Goal Turn may send neither a work nor a wrap-up request. */
  shouldStopAfterStep(turn: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<boolean> {
    return this.modules.accounting.shouldStopAfterStep(turn);
  }

  /** True once a bound Goal Turn may send no further work request (only wrap-up, or nothing). */
  isWorkClosed(turn: { readonly sessionId: string; readonly turnId: string }): Promise<boolean> {
    return this.modules.accounting.isWorkClosed(turn);
  }

  /**
   * Startup recovery of requests the previous process left open: never-sent
   * reservations are released, possibly-sent requests stay as unknown
   * occupancy and are never re-sent.
   */
  async recoverInterruptedRequests(): Promise<void> {
    await this.store.recoverInterruptedRequests();
  }

  checkTurnBudget(input: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<ThreadGoalBudgetCheckResult> {
    return this.modules.admission.checkTurnBudget(input);
  }

  handleChanged(event: ThreadGoalChangedEvent): void {
    this.syncUsageRecovery(event);
    this.modules.continuation.handleChanged(event);
  }

  private applyChange(event: ThreadGoalChangedEvent): Promise<GoalKickOutcome> {
    this.syncUsageRecovery(event);
    return this.modules.continuation.applyChange(event);
  }

  /**
   * Reconcile the recovery timer against every observed change, so a Goal that
   * stops being quota-parked (resumed, paused, cleared, replaced, completed)
   * loses its timer at the same moment its row does.
   */
  bindExternalQuotaAutoResume(port: ExternalGoalQuotaAutoResumePort): void {
    this.externalQuotaAutoResume = port;
  }

  isUsageRecoveryScheduled(
    goal: Pick<ThreadGoalState, 'sessionId' | 'status' | 'statusReason' | 'usageRecoveryAtMs'>,
  ): boolean {
    return isGoalUsageRecoveryScheduled(
      goal,
      this.externalQuotaAutoResume?.hasPlan(goal.sessionId) === true,
    );
  }

  consumeQuotaStopTurn(sessionId: string, turnId: string): boolean {
    if (this.quotaStoppedTurnBySession.get(sessionId) !== turnId) return false;
    this.quotaStoppedTurnBySession.delete(sessionId);
    return true;
  }

  private installQuotaAutoResumeTurnWatcher(
    goalId: string,
    minEpoch: number,
    onTurnAccepted?: (turnId: string) => void,
  ):
    | {
        readonly isNotified: () => boolean;
        readonly notify: (turnId: string) => void;
        readonly release: () => void;
      }
    | undefined {
    if (!onTurnAccepted) return undefined;
    let notified = false;
    const release = () => {
      if (this.quotaAutoResumeTurnWatchers.get(goalId) === entry) {
        this.quotaAutoResumeTurnWatchers.delete(goalId);
      }
    };
    const entry = {
      minEpoch,
      notify: (turnId: string) => {
        if (notified) return;
        notified = true;
        release();
        onTurnAccepted(turnId);
      },
    };
    this.quotaAutoResumeTurnWatchers.set(goalId, entry);
    return { isNotified: () => notified, notify: entry.notify, release };
  }

  async resumeFromQuotaAutoResume(input: {
    readonly sessionId: string;
    readonly expectedGoalId: string;
    readonly expectedUpdatedAt: number;
    readonly signal?: AbortSignal;
    readonly onTurnAccepted?: (turnId: string) => void;
  }): Promise<
    { readonly accepted: true; readonly turnId?: string } | { readonly accepted: false }
  > {
    if (input.signal?.aborted) return { accepted: false };
    this.quotaAutoResumeActivatingSessions.add(input.sessionId);
    const watcher = this.installQuotaAutoResumeTurnWatcher(
      input.expectedGoalId,
      input.expectedUpdatedAt + 1,
      input.onTurnAccepted,
    );
    let retainWatcher = false;
    try {
      const resumed = await this.modules.lifecycle.resumeFromQuotaAutoResume({
        sessionId: input.sessionId,
        expectedGoalId: input.expectedGoalId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (!resumed) return { accepted: false };
      if (resumed.outcome.kind === 'started') {
        watcher?.notify(resumed.outcome.turnId);
        return { accepted: true, turnId: resumed.outcome.turnId };
      }
      if (resumed.outcome.kind === 'queued' || resumed.outcome.kind === 'waiting') {
        retainWatcher = Boolean(watcher && !watcher.isNotified());
        return { accepted: true };
      }
      return { accepted: false };
    } finally {
      if (!retainWatcher) watcher?.release();
      this.quotaAutoResumeActivatingSessions.delete(input.sessionId);
    }
  }

  async notifyExternalQuotaPlansChanged(plannedSessionIds: ReadonlySet<string>): Promise<void> {
    const previous = this.announcedExternalPlanSessions;
    const next = new Set(plannedSessionIds);
    this.announcedExternalPlanSessions = next;
    const changed = new Set<string>();
    for (const id of previous) {
      if (!next.has(id)) changed.add(id);
    }
    for (const id of next) {
      if (!previous.has(id)) changed.add(id);
    }
    for (const sessionId of changed) {
      try {
        const goal = await this.getGoalForResponse(sessionId);
        if (
          goal &&
          goal.status === 'usage_limited' &&
          goal.statusReason === THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON
        ) {
          publishThreadGoalEvent(this.deps.publishGlobalEvent, { type: 'updated', goal });
        }
      } catch {
        // Best-effort UI projection refresh.
      }
    }
  }

  private evictStaleQuotaRecoveryState(
    goal: ThreadGoalState,
    userPatch: boolean | undefined,
  ): void {
    const isQuotaParked =
      goal.status === 'usage_limited' &&
      goal.statusReason === THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON;
    if (!isQuotaParked) {
      this.quotaStoppedTurnBySession.delete(goal.sessionId);
    }
    if (this.quotaAutoResumeActivatingSessions.has(goal.sessionId)) return;
    if (goal.status !== 'active' || userPatch === true) {
      this.quotaAutoResumeTurnWatchers.delete(goal.goalId);
    }
    if (!isQuotaParked || userPatch === true) {
      this.externalQuotaAutoResume?.forgetSession(goal.sessionId);
    }
  }

  private syncUsageRecovery(event: ThreadGoalChangedEvent): void {
    if (event.type === 'deleted') {
      this.quotaAutoResumeTurnWatchers.delete(event.goalId);
      this.quotaStoppedTurnBySession.delete(event.sessionId);
      this.modules.usageRecovery.cancel(event.goalId);
      this.externalQuotaAutoResume?.forgetSession(event.sessionId);
      return;
    }
    this.modules.usageRecovery.sync(event.goal);
    this.evictStaleQuotaRecoveryState(event.goal, event.userPatch);
  }

  /**
   * Re-arm automatic account-quota recovery from the durable rows.
   *
   * Called once during startup recovery. A recovery time that elapsed while
   * this process was not running resumes its Goal immediately instead of being
   * lost, which is the whole point of keeping the schedule on the row.
   */
  recoverUsageLimitedGoals(): Promise<number> {
    if (!this.isEnabled()) return Promise.resolve(0);
    return this.modules.usageRecovery.recoverFromStore();
  }

  /** Cancel and clear any Goal-owned quota recovery schedules when Desktop auto-resume is turned off. */
  async applyDesktopQuotaAutoResumeSetting(enabled: boolean): Promise<void> {
    if (enabled || !this.deps.isUsageRecoveryEnabled) return;
    await this.modules.usageRecovery.clearScheduledRecoveries();
  }

  /** Release recovery timers; the durable rows keep the schedule. */
  stopUsageRecovery(): void {
    this.quotaAutoResumeTurnWatchers.clear();
    this.modules.usageRecovery.stop();
  }

  /** Record a bound Turn's active time; its tokens were charged per request by the ledger. */
  recordTurnAccounting(
    sessionId: string,
    turnId: string,
  ): Promise<BoundTurnAccounting | undefined> {
    return this.modules.settlement.recordTurnAccounting(sessionId, turnId);
  }

  async settleInjectedTurn(
    input: ThreadGoalSettlementInput,
  ): Promise<ThreadGoalSettlementDecision> {
    const decision = await this.modules.settlement.settleInjectedTurn(input);
    if (
      decision.action === 'settled' &&
      decision.reason === THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON
    ) {
      this.quotaStoppedTurnBySession.delete(input.sessionId);
      this.quotaStoppedTurnBySession.set(input.sessionId, input.turnId);
      while (this.quotaStoppedTurnBySession.size > MAX_REMEMBERED_QUOTA_STOP_TURNS) {
        const oldest = this.quotaStoppedTurnBySession.keys().next().value;
        if (oldest === undefined) break;
        this.quotaStoppedTurnBySession.delete(oldest);
      }
    }
    return decision;
  }

  /** An ordinary Turn finally failed; keep the active Goal going (spec §6). */
  continueAfterOrdinaryTurnFailure(turn: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<void> {
    return this.modules.lifecycle.continueAfterOrdinaryTurnFailure(turn);
  }

  shouldRecoverActiveContinuation(goal: ThreadGoalState): Promise<boolean> {
    return this.modules.continuation.shouldRecoverActive(goal);
  }

  injectObjectiveUpdatedSteering(goal: ThreadGoalState): Promise<void> {
    return this.modules.continuation.injectObjectiveUpdatedSteering(goal);
  }

  preparePrompt(goal: ThreadGoalState, kind: GoalPromptKind): Promise<PreparedGoalPrompt> {
    return this.modules.continuation.preparePrompt(goal, kind);
  }

  async prepareRecoveryPrompt(
    goal: ThreadGoalState,
  ): Promise<PreparedGoalPrompt & { kind: GoalPromptKind }> {
    const kind =
      selectGoalReminderPromptKind({ goal, recoveryPending: true }) ?? ('recovery' as const);
    return { ...(await this.preparePrompt(goal, kind)), kind };
  }

  recordPromptSubmitted(goal: ThreadGoalState, kind: GoalPromptKind): void {
    this.modules.continuation.recordPromptSubmitted(goal, kind);
  }

  private emitStateTransition(from: ThreadGoalState['status'], goal: ThreadGoalState): void {
    if (goal.status === from || goal.statusReason === null) return;
    this.emitRuntimeEvent({
      type: 'goal.state_transitioned',
      at: this.deps.nowMs(),
      payload: {
        goalId: goal.goalId,
        sessionId: goal.sessionId,
        from,
        to: goal.status,
        reason: goal.statusReason,
      },
    });
  }

  private emitRuntimeEvent(event: ThreadGoalRuntimeEvent): void {
    if (event.type === 'goal.turn_bound') {
      const watcher = this.quotaAutoResumeTurnWatchers.get(event.payload.goalId);
      if (watcher && event.payload.goalUpdatedAt >= watcher.minEpoch) {
        watcher.notify(event.payload.turnId);
      }
    }
    emitThreadGoalRuntimeEvent(event, this.deps.emitRuntimeEvent);
  }

  /**
   * Retire `verification` waits left behind by a previous process.
   *
   * Verification runs entirely in memory, so no dispatch can outlive a
   * restart: every such wait found here is stale by construction. Clearing is
   * epoch-guarded and never advances `updatedAt`, so it publishes the corrected
   * projection without touching the Turn admission decision epoch. Returns the
   * number of Goals actually corrected.
   */
  async clearStaleVerificationWaits(): Promise<number> {
    const stale = await this.store.listGoalsWaitingOnVerification();
    let cleared = 0;
    for (const goal of stale) {
      const updated = await this.store.clearExecutionWaitAtEpoch({
        goalId: goal.goalId,
        expectedUpdatedAt: goal.updatedAt,
      });
      if (!updated) continue;
      cleared += 1;
      publishThreadGoalEvent(this.deps.publishGlobalEvent, { type: 'updated', goal: updated });
    }
    return cleared;
  }
}
