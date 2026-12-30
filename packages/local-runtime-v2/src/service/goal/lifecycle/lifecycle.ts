import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';
import {
  isAwaitingUsageRecovery,
  THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON,
  ThreadGoalEpochConflictError,
  ThreadGoalStatusConflictError,
  type ThreadGoalBudgetLimits,
  type ThreadGoalContextWindowResolver,
  type ThreadGoalCreateInput,
  type ThreadGoalPatchInput,
  type ThreadGoalSignalCollector,
  type ThreadGoalState,
  type ThreadGoalStore,
  type ThreadGoalOwnLimits,
  type ThreadGoalTokenBudgetMutationInput,
  type ThreadGoalTokenBudgetMutationResult,
} from '@mavis/goal';
import type { TSchema } from '@sinclair/typebox';

import type {
  GlobalEventPublisher,
  GoalObjectiveAssets,
  GoalOwnerDeps,
  GoalKickoffSendBehavior,
  GoalResumeOutcome,
} from '../contracts.js';
import type {
  LocalActiveTurnTiming,
  LocalActiveTurnTimingReader,
} from '../settlement/turn-timing.js';
import type { GoalContinuation, GoalKickOutcome } from '../continuation/continuation.js';
import type { GoalDependencyGates } from '../admission/dependency-gates.js';
import type {
  ThreadGoalChangedEvent,
  ThreadGoalRuntimeEventSink,
} from '../observability/events.js';
import {
  ThreadGoalAutomationOwnerConflictError,
  ThreadGoalSessionNotFoundError,
  ThreadGoalVerifierSessionError,
} from './gate.js';
import {
  isStatusOnlyResume,
  restartsOrRetargetsGoal,
  withLimitResetOnObjectiveEdit,
  withUserStatusReason,
} from './lifecycle-patch-intent.js';
import type { GoalTimeAccounting } from '../settlement/time-accounting.js';
import type { GoalTurnContextRegistry } from '../admission/turn-context.js';
import { buildThreadGoalRuntimeTools, publishThreadGoalEvent } from '../observability/wiring.js';
import { withPreparedGoalResources } from './objective-resources.js';
import {
  goalChangedResult,
  ownGoalLimits,
  partitionGoalTurnLimits,
  rejectTokenBudgetMutation,
  requestedGoalLimits,
  tokenBudgetConflictResult,
  type TokenBudgetMutationScope,
} from './token-budget-mutation.js';
import type { GoalResumeOutcomes } from './resume.js';
import type { GoalUsageRecoveryRetention } from './usage-recovery-retention.js';
import type { GoalQueuePauseCause } from '../execution/stopped-queue.js';
import { isCurrentEpochThreadGoalContinuation } from '../continuation/kickoff.js';

/** A user patch's resulting Goal, plus what a resume led to when it was one. */
export interface GoalPatchResult {
  readonly goal: ThreadGoalState;
  readonly resume?: GoalResumeOutcome;
}

type GoalLifecycleStore = ThreadGoalStore & {
  patchByUser(goalId: string, input: ThreadGoalPatchInput): Promise<ThreadGoalState>;
  setOwnLimitsAtEpoch(
    goalId: string,
    expectedEpoch: number,
    limits: Partial<ThreadGoalOwnLimits>,
  ): Promise<ThreadGoalState | undefined>;
  pauseActiveBySession(
    sessionId: string,
    reason: NonNullable<ThreadGoalState['statusReason']>,
  ): Promise<ThreadGoalState | undefined>;
  pauseByUser(
    sessionId: string,
    reason: NonNullable<ThreadGoalState['statusReason']>,
  ): Promise<ThreadGoalState | undefined>;
  dismissCompleted(sessionId: string, goalId: string): Promise<ThreadGoalState>;
  transitionActiveAtEpoch(
    goalId: string,
    expectedEpoch: number,
    input:
      | {
          readonly status: 'paused';
          readonly statusReason: 'paused(message_undelivered)';
        }
      | {
          readonly status: 'usage_limited';
          readonly statusReason: typeof THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON;
        },
  ): Promise<ThreadGoalState | undefined>;
  resumeQuotaLimitedAtEpoch?(input: {
    readonly goalId: string;
    readonly expectedUpdatedAt: number;
  }): Promise<ThreadGoalState | undefined>;
};

/** Observes a user objective replacement that keeps the same Goal (spec 4.6). */
export type GoalObjectiveReplacedObserver = (goal: ThreadGoalState) => Promise<void>;

export interface GoalCreateOptions {
  readonly requireKickoffAdmission?: boolean;
  /** How the composer sent the creating message; absent queues the kickoff. */
  readonly sendBehavior?: GoalKickoffSendBehavior;
}

interface GoalLifecycleRuntime {
  readonly isEnabled: () => boolean;
  readonly isUsageRecoveryEnabled?: (() => boolean) | undefined;
  readonly nowMs: () => number;
  readonly publishGlobalEvent: GlobalEventPublisher;
  readonly emitRuntimeEvent: ThreadGoalRuntimeEventSink;
  readonly emitStateTransition: (from: ThreadGoalState['status'], goal: ThreadGoalState) => void;
  readonly abortVerification: (sessionId: string, reason: string) => void;
  readonly handleChanged: (event: ThreadGoalChangedEvent) => void;
  /** `handleChanged` that also reports what happened to the Goal's next Turn. */
  readonly applyChange: (event: ThreadGoalChangedEvent) => Promise<GoalKickOutcome>;
  readonly reportFailure: (sessionId: string, message: string) => void;
  readonly formatError: (error: unknown) => string;
  /** The limits in force for a Goal (its own value, else the global default). */
  readonly effectiveLimits: (goal: ThreadGoalState) => ThreadGoalBudgetLimits;
  /** Single-turn context window status exposed on `get_goal` / `update_goal`. */
  readonly contextWindowOf?: ThreadGoalContextWindowResolver;
}

interface GoalLifecycleDeps {
  readonly objectiveAssets: GoalObjectiveAssets;
  readonly sessionExists: (sessionId: string) => Promise<boolean>;
  readonly store: () => GoalLifecycleStore;
  readonly gates: GoalDependencyGates;
  readonly timeAccounting: GoalTimeAccounting;
  readonly turnContext: GoalTurnContextRegistry;
  readonly turnTimingReader: LocalActiveTurnTimingReader;
  readonly continuation: GoalContinuation;
  readonly resumes: GoalResumeOutcomes;
  readonly usageRecoveryRetention: GoalUsageRecoveryRetention;
  readonly abortThreadGoalTurn?: (sessionId: string, turnId: string) => Promise<boolean>;
  /** Ends the Session's stop or failure Queue pause; see `createStoppedQueueContinuation`. */
  readonly endStoppedQueuePause?: (
    sessionId: string,
    causes: readonly GoalQueuePauseCause[],
  ) => Promise<boolean>;
  /** Ends one failed Turn's Queue pause; see `createFailedTurnPauseRelease`. */
  readonly releaseFailedTurnPause?: GoalOwnerDeps['releaseFailedTurnPause'];
  readonly signalCollector: ThreadGoalSignalCollector;
  readonly runtime: GoalLifecycleRuntime;
}

/** What ending a stop's Queue pause did for a resume. */
type StoppedQueueOutcome =
  | { readonly kind: 'continued' | 'untouched' }
  | Extract<GoalKickOutcome, { readonly kind: 'failed' }>;

const HANDED_OFF: GoalKickOutcome = { kind: 'handed_off' };
/**
 * Every resume — the user's explicit one and automatic quota recovery — ends
 * the pause a stop or a final failure left: an ordinary Turn's failure does not
 * hold back a Goal that should run, the same as for an active Goal (spec §6).
 */
const RESUME_PAUSES: readonly GoalQueuePauseCause[] = ['user-stop', 'turn-final-failure'];

/** Owns CRUD, pause/resume, tool exposure, and live response projection. */
export class GoalLifecycle {
  private readonly objectiveReplacedObservers = new Set<GoalObjectiveReplacedObserver>();

  constructor(private readonly deps: GoalLifecycleDeps) {}

  /** Late-bound by the Application layer, which owns the Goal's display rows. */
  observeObjectiveReplaced(observer: GoalObjectiveReplacedObserver): () => void {
    this.objectiveReplacedObservers.add(observer);
    return () => this.objectiveReplacedObservers.delete(observer);
  }

  async createGoal(
    input: ThreadGoalCreateInput,
    options: GoalCreateOptions = {},
  ): Promise<ThreadGoalState> {
    if (!(await this.deps.sessionExists(input.sessionId))) {
      throw new ThreadGoalSessionNotFoundError(input.sessionId);
    }
    if (await this.deps.gates.isGoalVerifierChildSession(input.sessionId)) {
      throw new ThreadGoalVerifierSessionError(input.sessionId);
    }
    if (await this.deps.gates.hasAutomationOwnerConflict(input.sessionId)) {
      throw new ThreadGoalAutomationOwnerConflictError(input.sessionId);
    }
    const created = await withPreparedGoalResources(
      this.deps.objectiveAssets,
      input.sessionId,
      input.objectiveResources,
      (objectiveResources) => this.deps.store().create({ ...input, objectiveResources }),
    );
    this.deps.runtime.emitRuntimeEvent({
      type: 'goal.created',
      at: this.deps.runtime.nowMs(),
      payload: {
        goalId: created.goalId,
        sessionId: created.sessionId,
      },
    });
    if (!options.requireKickoffAdmission) {
      await this.handleCreated(created, options.sendBehavior);
      return created;
    }
    try {
      await this.deps.continuation.startInitial(created, false, options.sendBehavior);
    } catch (error) {
      await this.deps.continuation.rollbackFailedCreation(created);
      throw error;
    }
    publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, {
      type: 'created',
      goal: created,
    });
    this.deps.continuation.requestQueueDispatch(created.sessionId);
    return created;
  }

  /**
   * Pause the Goal a user is explicitly leaving, as one atomic transition.
   *
   * This is deliberately a separate entry point rather than a shape match
   * inside `patchGoal`. "The user pressed stop" is an intent, and inferring it
   * from which patch fields happen to be absent fails silently: any layer that
   * adds one more field (a derived `statusReason`, an optimistic-concurrency
   * guard) downgrades the caller to a plain field patch with no error and no
   * log. Routing on the intent at the wire boundary keeps that impossible.
   *
   * `pauseByUser` touches an `active` Goal and one waiting on the account
   * quota (spec §9: a pause always takes effect; §7: a Goal paused while it
   * waits on the quota does not resume on its own). A Goal that already
   * settled into `complete`, `blocked`, or `budget_limited` is reported back
   * unchanged instead of being rewritten to `paused`.
   */
  async pauseGoalByUser(sessionId: string): Promise<ThreadGoalState | undefined> {
    const existing = await this.deps.store().getBySession(sessionId);
    if (!existing) return undefined;
    this.deps.runtime.abortVerification(sessionId, 'paused(user_requested)');
    const paused = await this.deps.store().pauseByUser(sessionId, 'paused(user_requested)');
    // A CAS miss proves `existing` is stale: the row was pausable when we read
    // it and is not now. Passing it as `persistedState` would suppress the
    // re-read and report the concurrent winner's Goal back as `active`.
    if (!paused) return this.getGoalForResponse(sessionId);
    this.deps.usageRecoveryRetention.forget(paused.goalId);
    this.deps.runtime.emitStateTransition(existing.status, paused);
    const projected = (await this.getGoalForResponse(sessionId, paused)) ?? paused;
    this.deps.runtime.handleChanged({ type: 'updated', goal: projected, userPatch: true });
    await this.abortRunningGoalTurn(sessionId, paused.goalId, 'pause');
    // Aborting settles usage and advances the decision epoch. Return the
    // durable post-abort snapshot so the next objective edit has a valid CAS.
    return this.getGoalForResponse(sessionId);
  }

  async patchGoal(
    sessionId: string,
    patch: ThreadGoalPatchInput,
  ): Promise<ThreadGoalState | undefined> {
    return (await this.patchGoalWithOutcome(sessionId, patch))?.goal;
  }

  /**
   * Apply a user patch. When the patch brings a stopped Goal back to `active`
   * the call does not return until that resume has landed (spec §6): a Goal
   * Turn was admitted, the Goal waits on a recorded reason, or the resume
   * failed and the Goal was stopped again (thrown). An objective edit first
   * resets the Goal's limits.
   */
  async patchGoalWithOutcome(
    sessionId: string,
    userPatch: ThreadGoalPatchInput,
  ): Promise<GoalPatchResult | undefined> {
    const existing = await this.deps.store().getBySession(sessionId);
    if (!existing) return undefined;
    const patch = resumeBudgetLimitedOnObjectiveEdit(
      existing,
      withLimitResetOnObjectiveEdit(userPatch),
    );
    await this.assertUserPatchAllowed(sessionId, existing, patch);
    if (isStatusOnlyResume(patch) && existing.status === 'active') {
      return this.resumeActiveGoal(existing, patch);
    }
    if (patch.status === 'active' && existing.status === 'paused') {
      await this.getGoalForResponse(sessionId, existing);
    }
    const updated = await this.writeUserPatchOrObserveResume(sessionId, existing, patch);
    if (!updated) return this.resumeRacedGoal(sessionId, patch);
    return this.publishUserPatch(existing, updated, patch);
  }

  private async publishUserPatch(
    existing: ThreadGoalState,
    updated: ThreadGoalState,
    patch: ThreadGoalPatchInput,
  ): Promise<GoalPatchResult> {
    const { sessionId } = updated;
    this.deps.runtime.emitStateTransition(existing.status, updated);
    await this.notifyObjectiveReplaced(existing, updated, patch);
    const shouldProjectRunningTime = patch.status === 'paused' || patch.status === 'active';
    const projected = shouldProjectRunningTime
      ? ((await this.getGoalForResponse(sessionId, updated)) ?? updated)
      : updated;
    const event = userPatchChangedEvent({ existing, updated, projected, patch });
    if (existing.status === 'active' || updated.status !== 'active') {
      this.deps.runtime.handleChanged(event);
      if (patch.status === 'paused') {
        await this.abortRunningGoalTurn(sessionId, updated.goalId, 'pause');
      }
      return { goal: projected };
    }
    return this.landUserResume(existing, updated, projected, event);
  }

  /**
   * A user patch brought a stopped Goal back to `active`: end the Queue pause
   * its stop may have left, then hand the Goal its next Turn and report what
   * that led to (spec §6).
   */
  private async landUserResume(
    existing: ThreadGoalState,
    updated: ThreadGoalState,
    projected: ThreadGoalState,
    event: ThreadGoalChangedEvent,
  ): Promise<GoalPatchResult> {
    // A resume before the quota reset is a real attempt (spec §7): the quota
    // may be back already (credits, a plan upgrade). If the attempt hits the
    // same quota, the Goal returns to the schedule it had.
    if (isAwaitingUsageRecovery(existing)) {
      this.deps.usageRecoveryRetention.retain(
        updated.goalId,
        updated.updatedAt,
        existing.usageRecoveryAtMs,
      );
    }
    const resume = await this.deps.resumes.resolve(
      updated,
      await this.handOffResumedGoal(updated.sessionId, event, RESUME_PAUSES),
    );
    return { goal: await this.latestGoalForResponse(projected), resume };
  }

  /** End a stop's Queue pause, then hand the reactivated Goal its next Turn. */
  private async handOffResumedGoal(
    sessionId: string,
    event: ThreadGoalChangedEvent,
    pauses: readonly GoalQueuePauseCause[],
  ): Promise<GoalKickOutcome> {
    const queue = await this.continueStoppedQueue(sessionId, pauses);
    return queue.kind === 'failed' ? queue : this.deps.runtime.applyChange(event);
  }

  /**
   * A resume is the Goal returning to this Session's work, so it ends the
   * Queue pause a stop or a final failure left behind while work was pending;
   * otherwise the continuation would park behind it with nothing to start it.
   * A failure is reported and handed to the caller, which fails the resume.
   */
  private async continueStoppedQueue(
    sessionId: string,
    pauses: readonly GoalQueuePauseCause[],
  ): Promise<StoppedQueueOutcome> {
    if (!this.deps.endStoppedQueuePause) return { kind: 'untouched' };
    try {
      return {
        kind: (await this.deps.endStoppedQueuePause(sessionId, pauses)) ? 'continued' : 'untouched',
      };
    } catch (error) {
      this.deps.runtime.reportFailure(
        sessionId,
        `thread_goal_resume_queue_continue_failed:${this.deps.runtime.formatError(error)}`,
      );
      return { kind: 'failed', error };
    }
  }

  /**
   * An ordinary Turn — not a Goal Turn — finally failed. Its failure paused the
   * Session Queue because work was still pending; when that work includes the
   * still-`active` Goal's continuation at its current epoch, the pause would
   * leave the Goal `active` with no Turn, no wait reason and nothing that ever
   * starts it (spec §6). The Goal is the user's standing instruction to keep
   * working, so that pause ends and the Queue is woken.
   *
   * Only that one failure pause ends: FIFO order holds, so a message queued
   * ahead of the continuation still runs first; the failed Turn keeps its
   * failure and is not replayed; a stop's pause and every other Queue gate
   * stay. A Goal that is paused, deleted or replaced, or that has no current
   * continuation queued, leaves the pause to the user. A Goal Turn that then
   * fails settles through its own failure classification, so this never
   * loops. A failure is reported; no entry point is waiting on it.
   */
  async continueAfterOrdinaryTurnFailure(turn: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<void> {
    const release = this.deps.releaseFailedTurnPause;
    if (!release || !this.deps.runtime.isEnabled()) return;
    try {
      const goal = await this.deps.store().getBySession(turn.sessionId);
      if (goal?.status !== 'active') return;
      const released = await release({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        awaited: (items) => items.some((item) => isCurrentEpochThreadGoalContinuation(item, goal)),
      });
      if (released) this.deps.continuation.requestQueueDispatch(turn.sessionId);
    } catch (error) {
      this.deps.runtime.reportFailure(
        turn.sessionId,
        `thread_goal_failed_turn_queue_continue_failed:${this.deps.runtime.formatError(error)}`,
      );
    }
  }

  /**
   * The Goal as it stands after a resume landed — possibly already waiting on a
   * recorded reason — or `fallback` when the row moved to another Goal or back
   * behind the epoch the caller already holds.
   */
  private async latestGoalForResponse(fallback: ThreadGoalState): Promise<ThreadGoalState> {
    const latest = await this.getGoalForResponse(fallback.sessionId);
    return latest?.goalId === fallback.goalId && latest.updatedAt >= fallback.updatedAt
      ? latest
      : fallback;
  }

  /**
   * Shared post-CAS handoff for an automatic account-quota recovery — both
   * Goal-owned explicit-header timers (`landUsageRecoveryResume`) and Desktop
   * `QuotaAutoResumeService` (`resumeFromQuotaAutoResume`).
   */
  private async completeQuotaRecoveryHandoff(
    goal: ThreadGoalState,
    shouldCancelBeforeApply?: () => Promise<boolean>,
  ): Promise<
    | {
        readonly goal: ThreadGoalState;
        readonly outcome: GoalResumeOutcome;
      }
    | undefined
  > {
    let emittedTransition = false;
    const emitResumedTransition = () => {
      if (emittedTransition) return;
      emittedTransition = true;
      this.deps.runtime.emitStateTransition('usage_limited', goal);
    };
    let kick: GoalKickOutcome;
    try {
      const queue = await this.continueStoppedQueue(goal.sessionId, RESUME_PAUSES);
      if (await shouldCancelBeforeApply?.()) return undefined;
      emitResumedTransition();
      kick =
        queue.kind === 'failed'
          ? queue
          : await this.deps.runtime.applyChange({
              type: 'updated',
              goal,
              userPatch: true,
              resumedFromReason: THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON,
            });
    } catch (error) {
      if (await shouldCancelBeforeApply?.()) return undefined;
      emitResumedTransition();
      kick = { kind: 'failed', error };
    }
    try {
      const outcome = await this.deps.resumes.resolve(goal, kick);
      return { goal, outcome };
    } catch (error) {
      this.deps.runtime.reportFailure(
        goal.sessionId,
        `thread_goal_usage_recovery_resume_failed:${this.deps.runtime.formatError(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Resume the Goal the automatic account-quota recovery just reactivated. It
   * lands exactly like a manual resume; a failure is reported rather than
   * thrown because no entry point is waiting on it.
   *
   * That includes ending the Queue pause an ordinary Turn left while the Goal
   * waited on the quota. Stopping such a Turn never paused the Goal, and its
   * final failure did not either, so the scheduled continuation still stands
   * (spec §7); behind either pause it could never start (spec §6). Messages
   * queued before the Goal's continuation run first, in FIFO order, and the
   * failed Turn is not replayed.
   */
  async landUsageRecoveryResume(goal: ThreadGoalState): Promise<void> {
    await this.completeQuotaRecoveryHandoff(goal);
  }

  /**
   * Reactivate a `usage_limited(provider_quota)` Goal on behalf of Desktop
   * `QuotaAutoResumeService`, guarding on `expectedGoalId` and `expectedUpdatedAt`
   * and handing off to the Goal continuation queue.
   */
  async resumeFromQuotaAutoResume(input: {
    readonly sessionId: string;
    readonly expectedGoalId: string;
    readonly expectedUpdatedAt: number;
    readonly signal?: AbortSignal;
  }): Promise<
    | {
        readonly goal: ThreadGoalState;
        readonly outcome: GoalResumeOutcome;
      }
    | undefined
  > {
    const isCanceled = () =>
      input.signal?.aborted === true ||
      !this.deps.runtime.isEnabled() ||
      this.deps.runtime.isUsageRecoveryEnabled?.() === false;
    if (isCanceled()) return undefined;
    const store = this.deps.store();
    if (!store.resumeQuotaLimitedAtEpoch) return undefined;
    const resumed = await store.resumeQuotaLimitedAtEpoch({
      goalId: input.expectedGoalId,
      expectedUpdatedAt: input.expectedUpdatedAt,
    });
    if (!resumed || resumed.sessionId !== input.sessionId) return undefined;
    const revertIfCanceled = async (): Promise<boolean> => {
      if (!isCanceled()) return false;
      if (typeof store.transitionActiveAtEpoch === 'function') {
        const reverted = await store.transitionActiveAtEpoch(resumed.goalId, resumed.updatedAt, {
          status: 'usage_limited',
          statusReason: THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON,
        });
        if (reverted) {
          publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, {
            type: 'updated',
            goal: reverted,
          });
        }
      }
      return true;
    };
    if (await revertIfCanceled()) return undefined;
    return this.completeQuotaRecoveryHandoff(resumed, revertIfCanceled);
  }

  /**
   * A repeated resume of a Goal that is already `active` must not advance the
   * decision epoch: that would invalidate the Goal Turn the first resume just
   * started and schedule a second one. It only makes sure something runs the
   * Goal — and reports what that is.
   */
  private async resumeActiveGoal(
    existing: ThreadGoalState,
    patch: ThreadGoalPatchInput,
  ): Promise<GoalPatchResult> {
    const expectedEpoch = patch.rejectIfUpdatedAtChangedFrom;
    if (expectedEpoch !== undefined && expectedEpoch !== existing.updatedAt) {
      throw new ThreadGoalEpochConflictError(existing.goalId, expectedEpoch, existing.updatedAt);
    }
    const queue = await this.continueStoppedQueue(existing.sessionId, RESUME_PAUSES);
    const resume = await this.deps.resumes.resolve(
      existing,
      await this.kickActiveGoal(existing, queue),
    );
    return { goal: await this.latestGoalForResponse(existing), resume };
  }

  /**
   * Make sure something runs an already `active` Goal. A runner that exists
   * keeps the Goal even if the Queue pause could not be ended; a continuation
   * parked behind a pause that just ended is re-examined right away.
   */
  private async kickActiveGoal(
    goal: ThreadGoalState,
    queue: StoppedQueueOutcome,
  ): Promise<GoalKickOutcome> {
    if (this.hasRunner(goal)) {
      if (queue.kind === 'continued') this.deps.continuation.requestQueueDispatch(goal.sessionId);
      return HANDED_OFF;
    }
    return queue.kind === 'failed' ? queue : this.deps.continuation.kickCurrent(goal);
  }

  /** A concurrent resume reactivated the Goal between our read and our write. */
  private async resumeRacedGoal(
    sessionId: string,
    patch: ThreadGoalPatchInput,
  ): Promise<GoalPatchResult | undefined> {
    const current = await this.deps.store().getBySession(sessionId);
    if (!current) return undefined;
    return this.resumeActiveGoal(current, patch);
  }

  /** Something already runs this Goal: a Turn in its Session, or a recorded wait. */
  private hasRunner(goal: ThreadGoalState): boolean {
    return goal.executionWait !== null || this.deps.gates.isSessionBusy(goal.sessionId);
  }

  async updateTokenBudget(
    context: ToolExecutionContext,
    input: ThreadGoalTokenBudgetMutationInput,
  ): Promise<ThreadGoalTokenBudgetMutationResult> {
    const existing = await this.deps.store().getBySession(context.sessionId);
    if (!existing) {
      return { updated: false, error: 'cannot update goal because this thread has no goal' };
    }
    const scope = this.budgetMutationScope(context, existing);
    const rejected = rejectTokenBudgetMutation(existing, input, scope);
    if (rejected) return rejected;
    if (scope === 'goal_turn') return this.fillLimitsInGoalTurn(context, existing, input);

    const requested = requestedGoalLimits(input);
    const resumed = existing.status === 'budget_limited' && requested.tokenBudget !== undefined;
    let updated: ThreadGoalState;
    try {
      updated = await this.deps.store().patchByUser(existing.goalId, {
        ...requested,
        rejectIfUpdatedAtChangedFrom: input.expectedUpdatedAt,
        ...(resumed ? { status: 'active', statusReason: null } : {}),
      });
    } catch (error) {
      const currentGoal = await this.deps.store().getBySession(context.sessionId);
      const conflict = tokenBudgetConflictResult(error, currentGoal);
      if (conflict) return conflict;
      throw error;
    }

    this.deps.runtime.emitStateTransition(existing.status, updated);
    this.deps.runtime.handleChanged({
      type: 'updated',
      goal: updated,
      userPatch: true,
      ...(resumed && existing.statusReason ? { resumedFromReason: existing.statusReason } : {}),
    });
    this.emitBudgetUpdated(context, existing, updated, { resumed, scope: 'user_turn', kept: [] });
    return {
      updated: true,
      goal: updated,
      previousTokenBudget: existing.tokenBudget,
      previousLimits: ownGoalLimits(existing),
      resumed,
    };
  }

  /** A budget update from the Goal's own running Turn fills caps; any other adjusts them. */
  private budgetMutationScope(
    context: ToolExecutionContext,
    existing: ThreadGoalState,
  ): TokenBudgetMutationScope {
    return this.deps.turnContext.goalIdForTurn(context.sessionId, context.turnId) ===
      existing.goalId
      ? 'goal_turn'
      : 'user';
  }

  /**
   * A budget update made inside the Goal's own running Turn: in practice the
   * kickoff setting the caps its objective states (spec 6.4). It fills only
   * limits the Goal does not have yet, so a value the user set (the
   * `/goal budget=` command at creation) wins deterministically (spec 6.6),
   * and it keeps the decision epoch so the running Turn stays current.
   */
  private async fillLimitsInGoalTurn(
    context: ToolExecutionContext,
    existing: ThreadGoalState,
    input: ThreadGoalTokenBudgetMutationInput,
  ): Promise<ThreadGoalTokenBudgetMutationResult> {
    const { apply, kept } = partitionGoalTurnLimits(existing, requestedGoalLimits(input));
    const updated = await this.deps
      .store()
      .setOwnLimitsAtEpoch(existing.goalId, input.expectedUpdatedAt, apply);
    if (!updated) {
      return goalChangedResult(await this.deps.store().getBySession(context.sessionId));
    }
    if (Object.keys(apply).length > 0) {
      publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, {
        type: 'updated',
        goal: updated,
      });
    }
    this.emitBudgetUpdated(context, existing, updated, {
      resumed: false,
      scope: 'goal_turn',
      kept,
    });
    return {
      updated: true,
      goal: updated,
      previousTokenBudget: existing.tokenBudget,
      previousLimits: ownGoalLimits(existing),
      ...(kept.length > 0 ? { kept } : {}),
      resumed: false,
    };
  }

  private emitBudgetUpdated(
    context: ToolExecutionContext,
    existing: ThreadGoalState,
    updated: ThreadGoalState,
    outcome: {
      readonly resumed: boolean;
      readonly scope: 'user_turn' | 'goal_turn';
      readonly kept: readonly string[];
    },
  ): void {
    this.deps.runtime.emitRuntimeEvent({
      type: 'goal.budget_updated',
      at: this.deps.runtime.nowMs(),
      payload: {
        goalId: updated.goalId,
        sessionId: updated.sessionId,
        turnId: context.turnId,
        ...(context.toolCallId ? { toolCallId: context.toolCallId } : {}),
        oldTokenBudget: existing.tokenBudget,
        newTokenBudget: updated.tokenBudget,
        oldRequestLimit: existing.requestLimit ?? null,
        newRequestLimit: updated.requestLimit ?? null,
        oldActiveSecondsLimit: existing.activeSecondsLimit ?? null,
        newActiveSecondsLimit: updated.activeSecondsLimit ?? null,
        scope: outcome.scope,
        ...(outcome.kept.length > 0 ? { kept: [...outcome.kept] } : {}),
        status: updated.status,
        resumed: outcome.resumed,
      },
    });
  }

  private async assertUserPatchAllowed(
    sessionId: string,
    existing: ThreadGoalState,
    patch: ThreadGoalPatchInput,
  ): Promise<void> {
    // Reactivating or re-aiming a Goal on a verifier child would restart the
    // same stuck loop. Pausing and clearing stay open below so a Goal an
    // earlier build already stored there can still be stopped and removed.
    if (
      restartsOrRetargetsGoal(patch) &&
      (await this.deps.gates.isGoalVerifierChildSession(sessionId))
    ) {
      throw new ThreadGoalVerifierSessionError(sessionId);
    }
    if (patch.expectedGoalId !== undefined && patch.expectedGoalId !== existing.goalId) {
      throw Object.assign(new Error('Goal changed before the objective could be saved.'), {
        statusCode: 409,
        code: 'GOAL_CHANGED',
      });
    }
  }

  /**
   * Write the patch; a bare resume is guarded against a Goal that turned
   * `active` meanwhile. `undefined` means a concurrent resume won that race.
   */
  private async writeUserPatchOrObserveResume(
    sessionId: string,
    existing: ThreadGoalState,
    patch: ThreadGoalPatchInput,
  ): Promise<ThreadGoalState | undefined> {
    if (!isStatusOnlyResume(patch)) return this.writeUserPatch(sessionId, existing, patch);
    try {
      return await this.writeUserPatch(sessionId, existing, {
        ...patch,
        rejectIfCurrentStatus: 'active',
      });
    } catch (error) {
      if (error instanceof ThreadGoalStatusConflictError && error.currentStatus === 'active') {
        return undefined;
      }
      throw error;
    }
  }

  private writeUserPatch(
    sessionId: string,
    existing: ThreadGoalState,
    patch: ThreadGoalPatchInput,
  ): Promise<ThreadGoalState> {
    return withPreparedGoalResources(
      this.deps.objectiveAssets,
      sessionId,
      patch.objectiveResources,
      (objectiveResources) =>
        this.deps.store().patchByUser(
          existing.goalId,
          withUserStatusReason({
            ...patch,
            ...(objectiveResources !== undefined
              ? {
                  objectiveResources,
                  rejectIfUpdatedAtChangedFrom:
                    patch.rejectIfUpdatedAtChangedFrom ?? existing.updatedAt,
                }
              : {}),
          }),
        ),
    );
  }

  /**
   * Hide a completed Goal's notice on every client. Display state only: it
   * publishes the Goal without entering the user-patch execution path.
   */
  async dismissGoal(sessionId: string, goalId: string): Promise<ThreadGoalState> {
    const dismissed = await this.deps.store().dismissCompleted(sessionId, goalId);
    publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, {
      type: 'updated',
      goal: dismissed,
    });
    return dismissed;
  }

  /**
   * The user deletes the Goal. The Goal Turn running now is not stopped: it
   * leaves the Goal and runs to its own end as an ordinary Turn, with no Goal
   * verification or continuation after it; the user stops it like any other
   * Turn. It is detached before the Goal row goes, so none of its requests or
   * tools sees a binding to a missing Goal and winds the Turn down.
   */
  async deleteGoal(sessionId: string): Promise<boolean> {
    const existing = await this.deps.store().getBySession(sessionId);
    if (!existing) return false;
    const runningTurnId = this.runningGoalTurnId(sessionId, existing.goalId);
    const detached = runningTurnId
      ? this.deps.turnContext.detach(sessionId, runningTurnId)
      : undefined;
    try {
      await this.deleteGoalRow(existing);
    } catch (error) {
      // The Goal is still there: its Turn goes on working for it.
      if (runningTurnId && detached) {
        this.deps.turnContext.reattach(sessionId, runningTurnId, detached);
      }
      throw error;
    }
    this.announceDeleted(sessionId, existing);
    return true;
  }

  /**
   * 只在 `matches` 接受时删除会话的目标，返回删掉的目标。用于内容安审撤回首轮：
   * 绑定这个目标、仍在运行的轮次照旧中止。`endingTurnId` 是已经在自行结束的轮次
   * （被撤回的那一轮）：在它自己的处理过程中中止它，只会干等它释放。
   */
  async deleteGoalIf(
    sessionId: string,
    matches: (goal: ThreadGoalState) => boolean,
    endingTurnId?: string,
  ): Promise<ThreadGoalState | undefined> {
    const existing = await this.deps.store().getBySession(sessionId);
    if (!existing || !matches(existing)) return undefined;
    await this.deleteGoalRow(existing);
    this.announceDeleted(sessionId, existing);
    await this.abortRunningGoalTurn(sessionId, existing.goalId, 'clear', endingTurnId);
    return existing;
  }

  private async deleteGoalRow(existing: ThreadGoalState): Promise<void> {
    await this.deps.continuation.cancelInitial(existing);
    await this.deps.store().delete(existing.goalId);
  }

  private announceDeleted(sessionId: string, existing: ThreadGoalState): void {
    this.deps.usageRecoveryRetention.forget(existing.goalId);
    this.deps.runtime.handleChanged({
      type: 'deleted',
      goalId: existing.goalId,
      sessionId,
      kickoffCancelled: true,
    });
  }

  /**
   * A user side message reached the runtime but could be neither steered nor
   * queued while this Goal was `active` (spec 4.4). The Goal stops starting new
   * Goal Turns; the Goal Turn already running is marked so request and tool
   * admission let it finish instead of cutting it off at the next boundary.
   * Verification in flight is aborted like any other pause: its verdict could
   * no longer land on the moved epoch, and a resumed Goal proposes again.
   * Returns the paused Goal, or undefined when it was no longer `active`.
   */
  async pauseForUndeliveredMessage(
    sessionId: string,
    goalId: string,
  ): Promise<ThreadGoalState | undefined> {
    if (!this.deps.runtime.isEnabled()) return undefined;
    const reason = 'paused(message_undelivered)' as const;
    try {
      const existing = await this.deps.store().getBySession(sessionId);
      if (existing?.goalId !== goalId || existing.status !== 'active') return undefined;
      const drain = this.deps.turnContext.beginUndeliveredMessageDrain(
        sessionId,
        goalId,
        existing.updatedAt,
      );
      let paused: ThreadGoalState | undefined;
      try {
        paused = await this.deps.store().transitionActiveAtEpoch(goalId, existing.updatedAt, {
          status: 'paused',
          statusReason: reason,
        });
      } catch (error) {
        drain.cancel();
        throw error;
      }
      if (!paused) {
        drain.cancel();
        return undefined;
      }
      drain.commit(paused.updatedAt);
      this.deps.runtime.abortVerification(sessionId, reason);
      this.deps.runtime.emitStateTransition('active', paused);
      const projected = (await this.getGoalForResponse(sessionId, paused)) ?? paused;
      this.deps.runtime.handleChanged({
        type: 'updated',
        goal: projected.goalId === paused.goalId ? projected : paused,
      });
      return paused;
    } catch (error) {
      this.deps.runtime.reportFailure(
        sessionId,
        `thread_goal_undelivered_message_pause_failed:${this.deps.runtime.formatError(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Every undelivered side message of this Goal was delivered or discarded
   * (spec 4.5): resume it through the same path as the banner's continue, but
   * only while it is still the Goal paused for that reason. The resume is
   * guarded by the paused epoch, so a concurrent pause, edit, resume or
   * deletion keeps its own result. Returns whether this call resumed it.
   */
  async resumeFromUndeliveredMessagePause(sessionId: string, goalId: string): Promise<boolean> {
    if (!this.deps.runtime.isEnabled()) return false;
    const existing = await this.deps.store().getBySession(sessionId);
    if (
      existing?.goalId !== goalId ||
      existing.status !== 'paused' ||
      existing.statusReason !== 'paused(message_undelivered)'
    ) {
      return false;
    }
    try {
      const result = await this.patchGoalWithOutcome(sessionId, {
        status: 'active',
        expectedGoalId: goalId,
        rejectIfUpdatedAtChangedFrom: existing.updatedAt,
      });
      return result?.goal.status === 'active';
    } catch (error) {
      if (error instanceof ThreadGoalEpochConflictError) return false;
      if (error instanceof ThreadGoalStatusConflictError) return false;
      throw error;
    }
  }

  private async notifyObjectiveReplaced(
    existing: ThreadGoalState,
    updated: ThreadGoalState,
    patch: ThreadGoalPatchInput,
  ): Promise<void> {
    if (existing.goalId !== updated.goalId) return;
    if (patch.objective === undefined || patch.objective === existing.objective) return;
    for (const observer of this.objectiveReplacedObservers) {
      try {
        await observer(updated);
      } catch (error) {
        this.deps.runtime.reportFailure(
          updated.sessionId,
          `thread_goal_objective_replaced_observer_failed:${this.deps.runtime.formatError(error)}`,
        );
      }
    }
  }

  async pauseActiveGoalForAbort(sessionId: string): Promise<void> {
    await this.pauseActiveGoal(
      sessionId,
      'paused(user_requested)',
      'thread_goal_abort_pause_failed',
    );
  }

  async pauseActiveGoalForRetraction(sessionId: string): Promise<ThreadGoalState | undefined> {
    return this.pauseActiveGoal(
      sessionId,
      'paused(retracted)',
      'thread_goal_retraction_pause_failed',
    );
  }

  /**
   * The Goal Turn running in this Session: the Turn a pause of its Goal stops
   * and the user's deletion of its Goal detaches. A Turn is a Goal Turn when admission bound it to the Goal,
   * including a reply to the Goal's questionnaire, not by the source that
   * queued it. With `goalId`, only a Turn bound to that Goal counts. Undefined
   * when no Turn runs or the running one is not a Goal Turn, which then keeps
   * running.
   */
  runningGoalTurnId(sessionId: string, goalId?: string): string | undefined {
    const timing = this.deps.turnTimingReader.getBySession(sessionId);
    if (!timing) return undefined;
    const boundGoalId = this.deps.turnContext.goalIdForTurn(sessionId, timing.turnId);
    if (!boundGoalId || (goalId !== undefined && boundGoalId !== goalId)) return undefined;
    return timing.turnId;
  }

  private async abortRunningGoalTurn(
    sessionId: string,
    goalId: string,
    action: 'pause' | 'clear',
    endingTurnId?: string,
  ): Promise<void> {
    const turnId = this.runningGoalTurnId(sessionId, goalId);
    if (!turnId || turnId === endingTurnId || !this.deps.abortThreadGoalTurn) return;
    try {
      await this.deps.abortThreadGoalTurn(sessionId, turnId);
    } catch (error) {
      this.deps.runtime.reportFailure(
        sessionId,
        `thread_goal_${action}_abort_failed:${this.deps.runtime.formatError(error)}`,
      );
    }
  }

  async runtimeToolsFor(
    disabled: boolean,
    _sessionId: string,
  ): Promise<RuntimeTool<TSchema, ToolExecutionContext>[]> {
    if (!this.deps.runtime.isEnabled() || disabled) return [];
    return buildThreadGoalRuntimeTools(this.deps.store(), false, this.deps.signalCollector, {
      budgetMutation: {
        updateTokenBudget: (context, input) => this.updateTokenBudget(context, input),
      },
      limitsOf: this.deps.runtime.effectiveLimits,
      ...(this.deps.runtime.contextWindowOf
        ? { contextWindowOf: this.deps.runtime.contextWindowOf }
        : {}),
    });
  }

  async getGoalForResponse(
    sessionId: string,
    persistedState?: ThreadGoalState,
  ): Promise<ThreadGoalState | undefined> {
    const persisted = persistedState ?? (await this.deps.store().getBySession(sessionId));
    if (!persisted) {
      this.deps.timeAccounting.clearSession(sessionId);
      return undefined;
    }
    const timing = this.deps.turnTimingReader.getBySession(sessionId);
    if (!timing) return persisted;
    const bound = this.deps.turnContext.getBinding(timing.turnId)?.binding;
    if (!bound || bound.goalId !== persisted.goalId) return persisted;
    if (this.deps.turnContext.hasAccounting(timing.turnId)) {
      const authoritative = await this.deps.store().getBySession(sessionId);
      if (!authoritative) this.deps.timeAccounting.clearSession(sessionId);
      return authoritative;
    }
    return this.deps.timeAccounting.project(persisted, timing);
  }

  handleTurnTimingFinished(timing: LocalActiveTurnTiming): void {
    this.deps.timeAccounting.finish(timing);
    this.deps.turnContext.finish(timing);
  }

  async handleCreated(
    goal: ThreadGoalState,
    sendBehavior?: GoalKickoffSendBehavior,
  ): Promise<void> {
    if (!this.deps.runtime.isEnabled()) return;
    publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, { type: 'created', goal });
    try {
      await this.deps.continuation.startInitial(goal, true, sendBehavior);
    } catch (error) {
      this.deps.runtime.reportFailure(
        goal.sessionId,
        `thread_goal_kickoff_materialize_failed:${this.deps.runtime.formatError(error)}`,
      );
    }
  }

  async recoverInitialContinuation(goal: ThreadGoalState): Promise<void> {
    await this.deps.continuation.reconcileInitial(goal, false);
  }

  private async pauseActiveGoal(
    sessionId: string,
    reason: 'paused(user_requested)' | 'paused(retracted)',
    failureCode: string,
  ): Promise<ThreadGoalState | undefined> {
    if (!this.deps.runtime.isEnabled()) return undefined;
    this.deps.runtime.abortVerification(sessionId, reason);
    try {
      const paused = await this.deps.store().pauseActiveBySession(sessionId, reason);
      if (!paused) return undefined;
      this.deps.runtime.emitStateTransition('active', paused);
      const goalForResponse = (await this.getGoalForResponse(sessionId, paused)) ?? paused;
      const pausedForResponse = goalForResponse.goalId === paused.goalId ? goalForResponse : paused;
      this.deps.runtime.handleChanged({ type: 'updated', goal: pausedForResponse });
      return pausedForResponse;
    } catch (error) {
      this.deps.runtime.reportFailure(
        sessionId,
        `${failureCode}:${this.deps.runtime.formatError(error)}`,
      );
      return undefined;
    }
  }
}

/**
 * A budget-limited Goal has no other way back: editing its objective resets
 * its limits, so the edit also puts it back to work unless it names a status.
 */
function resumeBudgetLimitedOnObjectiveEdit(
  existing: ThreadGoalState,
  patch: ThreadGoalPatchInput,
): ThreadGoalPatchInput {
  return existing.status === 'budget_limited' &&
    patch.objective !== undefined &&
    patch.status === undefined
    ? { ...patch, status: 'active' }
    : patch;
}

function userPatchChangedEvent({
  existing,
  updated,
  projected,
  patch,
}: {
  readonly existing: ThreadGoalState;
  readonly updated: ThreadGoalState;
  readonly projected: ThreadGoalState;
  readonly patch: ThreadGoalPatchInput;
}): ThreadGoalChangedEvent {
  // Any write that reactivates a stopped Goal — an explicit resume or a budget
  // change that lifts a budget stop — resumes from that stop's reason.
  const resumedFromReason =
    projected.status === 'active' && existing.status !== 'active' ? existing.statusReason : null;
  const objectiveChanged =
    (patch.objective !== undefined && patch.objective !== existing.objective) ||
    JSON.stringify(updated.objectiveResources ?? []) !==
      JSON.stringify(existing.objectiveResources ?? []);
  return {
    type: 'updated',
    goal: projected,
    userPatch: true,
    ...(resumedFromReason ? { resumedFromReason } : {}),
    ...(objectiveChanged ? { objectiveChanged: true } : {}),
  };
}
