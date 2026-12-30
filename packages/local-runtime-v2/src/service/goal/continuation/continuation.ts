import {
  isContinuationStatus,
  isVerificationInterruptedReason,
  type ThreadGoalContextWindowResolver,
  type ThreadGoalState,
} from '@mavis/goal';

import type { GlobalEventPublisher, GoalKickoffSendBehavior, GoalOwnerDeps } from '../contracts.js';
import type { LocalActiveTurnTimingReader } from '../settlement/turn-timing.js';
import type { GoalDependencyGates } from '../admission/dependency-gates.js';
import type { ThreadGoalChangedEvent } from '../observability/events.js';
import {
  buildThreadGoalContinuationMessage,
  buildThreadGoalKickoffMessage,
  threadGoalKickoffClientRequestId,
  threadGoalRearmClientRequestId,
} from './kickoff.js';
import { GoalInitialKickoffCoordinator, type InitialKickoffStore } from './initial-kickoff.js';
import {
  ObjectiveSteeringTargetChangedError,
  objectiveUpdateSteeringKey,
} from './objective-steering.js';
import { GoalContinuationRearm } from './continuation-rearm.js';
import { detach } from '../execution/detach.js';
import { GoalPromptCoordinator } from '../prompts/prompt-coordinator.js';
import type { GoalTimeAccounting } from '../settlement/time-accounting.js';
import type { GoalTurnContextRegistry } from '../admission/turn-context.js';
import type { GoalTurnHistory } from '../admission/goal-turn-history.js';
import { publishThreadGoalEvent } from '../observability/wiring.js';
import {
  prepareGoalPrompt,
  type GoalPromptKind,
  type PreparedGoalPrompt,
} from '../prompts/prompt.js';

interface GoalContinuationRuntime {
  readonly isEnabled: () => boolean;
  readonly nowMs: () => number;
  readonly publishGlobalEvent: GlobalEventPublisher;
  readonly emitRuntimeEvent: NonNullable<GoalOwnerDeps['emitRuntimeEvent']>;
  readonly abortVerification: (sessionId: string, reason: string) => void;
}

type GoalContinuationExternal = Pick<
  GoalOwnerDeps,
  | 'startContinuationTurn'
  | 'steerContinuationTurn'
  | 'enqueuePostTurnContinuation'
  | 'enqueueInitialContinuationTurn'
  | 'hasPendingInitialContinuation'
  | 'cancelInitialContinuation'
  | 'requestQueueDispatch'
  | 'retireGoalQuestionnaire'
  | 'settleOverdueGoalQuestionnaire'
  | 'reportFailure'
  | 'formatError'
> & {
  readonly pauseActiveGoalForRetraction: (
    sessionId: string,
  ) => Promise<ThreadGoalState | undefined>;
};

interface GoalContinuationDeps {
  readonly store: () => InitialKickoffStore;
  readonly timeAccounting: GoalTimeAccounting;
  readonly turnContext: GoalTurnContextRegistry;
  readonly turnHistory: GoalTurnHistory;
  readonly gates: GoalDependencyGates;
  readonly turnTimingReader: LocalActiveTurnTimingReader;
  readonly resolveContextWindow?: ThreadGoalContextWindowResolver;
  readonly runtime: GoalContinuationRuntime;
  readonly external: GoalContinuationExternal;
}

/**
 * What one attempt to hand an `active` Goal its next Turn did.
 *
 * `none`: there was nothing to start (not active, disabled, deleted).
 * `handed_off`: another owner starts it — the busy Turn's settlement re-arm or
 * the queued kickoff.
 * `submitted`: a continuation entered the Queue; `turnId` names its Turn.
 * `steered`: an objective update was steered into the Goal Turn already running.
 * `failed`: the continuation could not be handed to the Queue.
 */
export type GoalKickOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'handed_off' }
  | { readonly kind: 'submitted'; readonly turnId?: string }
  | { readonly kind: 'steered'; readonly turnId: string }
  | { readonly kind: 'failed'; readonly error: unknown };

const NO_KICK: GoalKickOutcome = { kind: 'none' };
const HANDED_OFF: GoalKickOutcome = { kind: 'handed_off' };

/** Owns Goal continuation scheduling, kickoff materialization, and objective steering. */
export class GoalContinuation {
  private readonly rearm: GoalContinuationRearm;
  private readonly initialKickoff: GoalInitialKickoffCoordinator;
  private readonly promptCoordinator: GoalPromptCoordinator;

  constructor(private readonly deps: GoalContinuationDeps) {
    this.promptCoordinator = new GoalPromptCoordinator({
      nowMs: deps.runtime.nowMs,
      emitRuntimeEvent: deps.runtime.emitRuntimeEvent,
    });
    this.initialKickoff = new GoalInitialKickoffCoordinator({
      store: deps.store,
      hasActiveTurn: (goal) => {
        const timing = deps.turnTimingReader.getBySession(goal.sessionId);
        return (
          timing !== undefined &&
          deps.turnContext.getBinding(timing.turnId)?.binding.goalId === goal.goalId
        );
      },
      preparePrompt: (goal) => this.preparePrompt(goal, 'kickoff'),
      external: deps.external,
    });
    this.rearm = new GoalContinuationRearm({
      store: deps.store,
      patchFacts: deps,
      refreshQueuedKickoff: (goal) => this.initialKickoff.refreshQueuedKickoff(goal),
      submitActiveContinuation: (input) =>
        this.submitActiveContinuation(input, { rebuiltAfterEpochAdvance: true }),
    });
  }

  handleChanged(event: ThreadGoalChangedEvent): void {
    detach(this.applyChange(event));
  }

  /**
   * Apply one observed Goal change and report what happened to the Goal's next
   * Turn. `handleChanged` is the fire-and-forget form; a resume awaits this so
   * its entry point can say whether the Goal started, waits or failed.
   */
  async applyChange(event: ThreadGoalChangedEvent): Promise<GoalKickOutcome> {
    if (!this.deps.runtime.isEnabled()) return NO_KICK;
    const projectedEvent = this.projectTurnTiming(event);
    this.applyReminderAndRearm(projectedEvent);
    if (projectedEvent.type !== 'deleted' && projectedEvent.goal.status === 'paused') {
      detach(this.initialKickoff.retireAfterPause(projectedEvent.goal));
    }
    if (projectedEvent.type === 'updated' && projectedEvent.objectiveChanged === true) {
      return this.steerOrKickObjectiveUpdate(
        projectedEvent.goal,
        projectedEvent.userPatch === true,
      );
    }

    publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, projectedEvent);
    if (projectedEvent.type === 'deleted' || projectedEvent.goal.status === 'complete') {
      this.retireFinishedGoal(projectedEvent);
      return NO_KICK;
    }
    if (projectedEvent.goal.status !== 'active') {
      this.promptCoordinator.clearRecovery(projectedEvent.goal.goalId);
    }
    return this.maybeKick(projectedEvent);
  }

  /**
   * Hand an `active` Goal that has nothing running for it its next Turn, at
   * its current epoch and without writing the Goal. A repeated resume of an
   * already running Goal lands here and folds onto the same epoch key.
   */
  kickCurrent(goal: ThreadGoalState): Promise<GoalKickOutcome> {
    if (!this.deps.runtime.isEnabled()) return Promise.resolve(NO_KICK);
    return this.maybeKick({ type: 'updated', goal });
  }

  /**
   * Resume the active-time clock for a Goal that is running again, and project
   * the live elapsed time into a just-paused Goal whose Turn has not been
   * accounted yet.
   */
  private projectTurnTiming(event: ThreadGoalChangedEvent): ThreadGoalChangedEvent {
    if (event.type === 'deleted') return event;
    const eventTiming = this.deps.turnTimingReader.getBySession(event.goal.sessionId);
    if (!eventTiming) return event;
    if (event.goal.status !== 'paused') {
      this.deps.timeAccounting.resume(eventTiming, event.goal);
      return event;
    }
    if (this.deps.turnContext.hasAccounting(eventTiming.turnId)) return event;
    return { ...event, goal: this.deps.timeAccounting.project(event.goal, eventTiming) };
  }

  private applyReminderAndRearm(event: ThreadGoalChangedEvent): void {
    if (event.type === 'deleted') {
      this.promptCoordinator.clear(event.goalId);
      return;
    }
    if (event.type !== 'updated' || event.userPatch !== true) return;
    if (event.resumedFromReason !== undefined && event.goal.status === 'active') {
      // Every resumed stop re-reads the durable Goal before continuing; a
      // verification interrupted by the stop also gets its own note.
      this.promptCoordinator.armRecovery(event.goal.goalId);
      if (isVerificationInterruptedReason(event.resumedFromReason)) {
        this.promptCoordinator.armVerificationInterrupted(
          event.goal.goalId,
          event.resumedFromReason,
        );
      }
    }
    this.rearm.armUserPatch(event.goal);
  }

  /** A deleted or completed Goal releases every owned resource and pending kickoff. */
  private retireFinishedGoal(event: ThreadGoalChangedEvent): void {
    const sessionId = event.type === 'deleted' ? event.sessionId : event.goal.sessionId;
    const goalId = event.type === 'deleted' ? event.goalId : event.goal.goalId;
    this.rearm.clear(sessionId);
    this.promptCoordinator.clear(goalId);
    this.deps.turnHistory.forget(goalId);
    if (event.type === 'deleted') {
      this.deps.timeAccounting.clearSession(sessionId);
      this.deps.runtime.abortVerification(sessionId, 'goal_deleted');
    }
    detach(
      this.reportingFailure(sessionId, 'thread_goal_questionnaire_retire_failed', () =>
        this.deps.external.retireGoalQuestionnaire(sessionId, goalId),
      ),
    );
    if (event.type !== 'deleted' || event.kickoffCancelled !== true) {
      detach(
        this.reportingFailure(sessionId, 'thread_goal_kickoff_cancel_failed', () =>
          this.initialKickoff.cancelByGoal(sessionId, goalId),
        ),
      );
    }
    if (event.type !== 'deleted') {
      detach(
        this.reportingFailure(sessionId, 'thread_goal_kickoff_consume_failed', () =>
          this.initialKickoff.consume(event.goal),
        ),
      );
    }
  }

  async injectObjectiveUpdatedSteering(goal: ThreadGoalState, userPatch = false): Promise<void> {
    if (!this.deps.runtime.isEnabled()) return;
    await this.steerOrKickObjectiveUpdate(goal, userPatch);
  }

  private async steerOrKickObjectiveUpdate(
    goal: ThreadGoalState,
    userPatch: boolean,
  ): Promise<GoalKickOutcome> {
    const observedTurnId = this.deps.turnTimingReader.getBySession(goal.sessionId)?.turnId;
    this.promptCoordinator.armObjectiveUpdate(goal.goalId);
    this.deps.runtime.publishGlobalEvent({
      type: 'thread_goal.objective_updated_steering',
      payload: { sessionId: goal.sessionId, goalId: goal.goalId },
    });
    publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, { type: 'updated', goal });
    const steeredTurnId = await this.steerObjectiveUpdate(goal, observedTurnId);
    if (steeredTurnId !== undefined) return { kind: 'steered', turnId: steeredTurnId };
    return this.maybeKick({
      type: 'updated',
      goal,
      ...(userPatch ? { userPatch: true } : {}),
    });
  }

  /**
   * Steer the objective-updated prompt into the running Turn and return that
   * Turn's id; `undefined` means kick instead.
   */
  private async steerObjectiveUpdate(
    goal: ThreadGoalState,
    observedTurnId: string | undefined,
  ): Promise<string | undefined> {
    const steer = this.deps.external.steerContinuationTurn;
    if (!steer || !(await this.canSteerActiveTurn(goal))) return undefined;
    try {
      const prompt = await this.preparePrompt(goal, 'objective-updated');
      const steered = await steer({
        sessionId: goal.sessionId,
        message: buildThreadGoalContinuationMessage(goal, prompt.content, 'active'),
        idempotencyKey: objectiveUpdateSteeringKey(goal),
        onAccepted: async ({ mode, turnId }) => {
          if (
            mode !== 'steered' ||
            turnChanged(observedTurnId, turnId) ||
            (await this.hasKickBlocker(goal))
          ) {
            throw new ObjectiveSteeringTargetChangedError();
          }
        },
      });
      if (steered.mode === 'activated' || turnChanged(observedTurnId, steered.turnId)) {
        throw new ObjectiveSteeringTargetChangedError();
      }
      this.promptCoordinator.clearObjectiveUpdate(goal.goalId);
      // The steered prompt rides a Turn whose binding this same PATCH has
      // already invalidated, so that Turn's settlement will stop at the
      // stale stage and never enqueue the next one. Re-arm here.
      this.rearm.armUserPatch(goal);
      return steered.turnId;
    } catch (error) {
      if (!(error instanceof ObjectiveSteeringTargetChangedError)) {
        this.deps.external.reportFailure(
          goal.sessionId,
          `thread_goal_objective_steering_failed:${this.deps.external.formatError(error)}`,
        );
      }
      return undefined;
    }
  }

  /**
   * Steer only while a Turn is running or admitted. On an idle session a steer
   * would activate a new Turn that the objective steering then rejects,
   * binding and revoking a Turn before the kick starts the real one.
   */
  private async canSteerActiveTurn(goal: ThreadGoalState): Promise<boolean> {
    return (
      goal.status === 'active' &&
      goal.kickoffState === 'consumed' &&
      (this.deps.gates.isSessionBusy(goal.sessionId) ||
        this.deps.turnContext.hasBindingInSession(goal.sessionId)) &&
      !(await this.hasKickBlocker(goal))
    );
  }

  async reconcileInitial(
    goal: ThreadGoalState,
    dispatch: boolean,
  ): Promise<ThreadGoalState['kickoffState']> {
    return this.initialKickoff.reconcile(goal, dispatch);
  }

  /**
   * Deliver a just-created Goal's kickoff. Sent with `steer` (the composer's
   * rule for an ordinary message), a Goal created while an ordinary Turn runs
   * joins that Turn instead of waiting behind it in the Queue.
   */
  async startInitial(
    goal: ThreadGoalState,
    dispatch: boolean,
    sendBehavior?: GoalKickoffSendBehavior,
  ): Promise<ThreadGoalState['kickoffState']> {
    if (sendBehavior === 'steer' && (await this.steerInitialKickoff(goal))) return 'consumed';
    return this.initialKickoff.reconcile(goal, dispatch);
  }

  /**
   * Steer the kickoff into the running Turn and report whether it joined.
   *
   * The joined Turn stays unbound: it neither counts toward the Goal nor can
   * complete it. It carries the kickoff's prompt, attachments and the user's
   * objective as its visible message, so the kickoff is consumed here, and the
   * re-arm hands the Goal its own Turn once the joined Turn settles. Anything
   * that would hold the steer back — a pending questionnaire or permission, or
   * the Turn ending before delivery — leaves the kickoff to the Queue.
   */
  private async steerInitialKickoff(goal: ThreadGoalState): Promise<boolean> {
    if (!(await this.canSteerInitialKickoff(goal))) return false;
    if (!(await this.deliverKickoffSteer(goal))) return false;
    this.rearm.armSteeredKickoff(goal);
    try {
      await this.initialKickoff.consume(goal);
    } catch (error) {
      // The kickoff already rides the joined Turn. A durable `pending` left by
      // a failed write is rebuilt as a kickoff by the re-arm (at least once).
      this.deps.external.reportFailure(
        goal.sessionId,
        `thread_goal_kickoff_state_failed:${this.deps.external.formatError(error)}`,
      );
    }
    return true;
  }

  private async canSteerInitialKickoff(goal: ThreadGoalState): Promise<boolean> {
    if (
      !this.deps.external.steerContinuationTurn ||
      !this.deps.runtime.isEnabled() ||
      goal.status !== 'active' ||
      goal.kickoffState !== 'pending' ||
      !this.deps.gates.isSessionBusy(goal.sessionId)
    ) {
      return false;
    }
    return !(await this.hasKickBlocker(goal));
  }

  /** Whether the kickoff joined the Turn running when the Goal was created. */
  private async deliverKickoffSteer(goal: ThreadGoalState): Promise<boolean> {
    const steer = this.deps.external.steerContinuationTurn;
    if (!steer) return false;
    const observedTurnId = this.deps.turnTimingReader.getBySession(goal.sessionId)?.turnId;
    try {
      const prompt = await this.preparePrompt(goal, 'kickoff');
      const steered = await steer({
        sessionId: goal.sessionId,
        message: buildThreadGoalKickoffMessage(
          goal,
          prompt.content,
          goal.kickoffAttachments.map((attachment) => ({ ...attachment })),
        ),
        displayContent: goal.objective,
        idempotencyKey: threadGoalKickoffClientRequestId(goal.goalId),
        onAccepted: async ({ mode, turnId }) => {
          if (
            mode !== 'steered' ||
            turnChanged(observedTurnId, turnId) ||
            (await this.hasKickBlocker(goal))
          ) {
            throw new ObjectiveSteeringTargetChangedError();
          }
        },
      });
      return steered.mode !== 'activated' && !turnChanged(observedTurnId, steered.turnId);
    } catch (error) {
      if (!(error instanceof ObjectiveSteeringTargetChangedError)) {
        this.deps.external.reportFailure(
          goal.sessionId,
          `thread_goal_kickoff_steering_failed:${this.deps.external.formatError(error)}`,
        );
      }
      return false;
    }
  }

  rollbackFailedCreation(goal: ThreadGoalState): Promise<void> {
    return this.initialKickoff.rollbackFailedCreation(goal);
  }

  cancelInitial(goal: ThreadGoalState): Promise<void> {
    return this.initialKickoff.cancel(goal);
  }

  requestQueueDispatch(sessionId: string): void {
    this.deps.external.requestQueueDispatch(sessionId);
  }

  consumeDeliveredInitial(goal: ThreadGoalState): Promise<void> {
    return this.initialKickoff.consumeDelivered(goal);
  }

  async enqueueActive(input: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<void> {
    // Snapshot before the submission starts: an explicit user Turn can reset the
    // breaker while the Goal read and prompt build are in flight, and the item
    // this call is about to hand over would then already be stale.
    const observed = this.rearm.observe(input.sessionId);
    const submitted = await this.submitActiveContinuation(input);
    if (submitted === 'unavailable') return;
    // This settlement scheduled the follow-up itself (or found nothing left to
    // schedule); a queued re-arm of that same generation would only duplicate it.
    this.rearm.clearScheduled(input.sessionId, observed);
  }

  /** Take responsibility for the follow-up an explicit user Turn's reset invalidated. */
  armExplicitResetRearm(goal: ThreadGoalState): void {
    this.rearm.armExplicitReset(goal);
  }

  /** Rebuild the follow-up an out-of-band epoch advance left the Goal without. */
  drainContinuationRearm(input: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<void> {
    return this.rearm.drain(input);
  }

  /**
   * Rebuild the next `active` continuation from durable state and hand it to
   * the Queue. Deliberately does not touch the re-arm marker: the drain path
   * claims the marker before it starts and must not delete an arm that a newer
   * epoch writer installed while this submission was in flight.
   */
  private async submitActiveContinuation(
    input: {
      readonly sessionId: string;
      readonly turnId: string;
    },
    options: { readonly rebuiltAfterEpochAdvance?: boolean } = {},
  ): Promise<'submitted' | 'not-continuable' | 'unavailable'> {
    const enqueue = this.deps.external.enqueuePostTurnContinuation;
    if (!enqueue) return 'unavailable';
    try {
      const goal = await this.deps.store().getBySession(input.sessionId);
      if (!goal || !isContinuationStatus(goal.status)) return 'not-continuable';
      const prompt = await this.selectPrompt(goal);
      await enqueue({
        sessionId: input.sessionId,
        turnId: input.turnId,
        message: buildThreadGoalContinuationMessage(goal, prompt.content, 'active'),
        /*
         * A rebuild carries the settling Turn's id, whose default follow-up key
         * belongs to the epoch that was just invalidated. Key it by the epoch it
         * is actually being rebuilt at, so the Queue cannot fold it onto the
         * stale row while retries of this same rebuild stay idempotent.
         */
        ...(options.rebuiltAfterEpochAdvance
          ? { clientRequestId: threadGoalRearmClientRequestId(goal) }
          : {}),
      });
      this.recordPromptSubmitted(goal, prompt.kind);
      return 'submitted';
    } catch (error) {
      this.deps.external.reportFailure(
        input.sessionId,
        `thread_goal_continuation_enqueue_failed:${this.deps.external.formatError(error)}`,
      );
      throw error;
    }
  }

  /**
   * Whether startup recovery should hand an `active` Goal a continuation.
   *
   * Deliberately blind to dependency gates: a recovered continuation that is
   * blocked is deferred by the Queue, which records the wait reason and starts
   * it once the blocker clears. Skipping it here would leave the Goal `active`
   * with nothing that ever runs it.
   */
  async shouldRecoverActive(goal: ThreadGoalState): Promise<boolean> {
    return this.deps.runtime.isEnabled() && isContinuationStatus(goal.status);
  }

  /**
   * Give an `active` Goal its next Turn.
   *
   * Dependency gates are not consulted here on purpose. The continuation goes
   * to the Queue either way: an unblocked one is admitted at once, a blocked
   * one is deferred by the Queue's own gate check — which records the wait
   * reason the user sees and re-runs on every dependency release. Returning
   * early on a blocker, as this used to, left a resumed Goal `active` with no
   * Turn, no wait reason and nothing that would ever start it. The one
   * exception is this Goal's questionnaire that expired while it was paused:
   * it is answered here and the answer is the next Turn, as when it expires
   * during an active Goal.
   */
  private async maybeKick(event: ThreadGoalChangedEvent): Promise<GoalKickOutcome> {
    if (!this.deps.runtime.isEnabled() || event.type === 'deleted') return NO_KICK;
    if (event.goal.status !== 'active') return NO_KICK;
    // Snapshot before any await: this kick only owns the debt that already
    // existed when it started, never one an epoch advance installs mid-flight.
    const observedRearm = this.rearm.observe(event.goal.sessionId);
    let goal: ThreadGoalState | undefined;
    try {
      goal = await this.goalReadyToKick(event);
      if (goal && (await this.settleOverdueQuestionnaire(goal))) return HANDED_OFF;
    } catch (error) {
      this.deps.external.reportFailure(
        event.goal.sessionId,
        `thread_goal_continuation_start_failed:${this.deps.external.formatError(error)}`,
      );
      return { kind: 'failed', error };
    }
    if (!goal) return HANDED_OFF;
    return this.startKick(goal, event, observedRearm);
  }

  private async goalReadyToKick(
    event: Exclude<ThreadGoalChangedEvent, { type: 'deleted' }>,
  ): Promise<ThreadGoalState | undefined> {
    let goal: ThreadGoalState | undefined = event.goal;
    const shouldRefreshQueuedKickoff =
      goal.kickoffState !== 'consumed' &&
      event.type === 'updated' &&
      event.userPatch === true &&
      !this.rearm.isArmed(goal.sessionId);
    if (shouldRefreshQueuedKickoff) {
      goal = await this.refreshQueuedKickoffForKick(goal);
      if (!goal) return undefined;
    }
    if (this.deps.gates.isSessionBusy(goal.sessionId)) return undefined;
    if (goal.kickoffState !== 'consumed') {
      const kickoffState = await this.initialKickoff.reconcile(goal, true);
      if (kickoffState !== 'consumed') return undefined;
    }
    return goal;
  }

  /*
   * `maybeKick` is fire-and-forget, so a failed rewrite must not surface as an
   * unhandled rejection. The coordinator already reported it and still holds
   * the re-delivery responsibility, so the next reconcile re-enqueues the
   * original kickoff rather than inferring it was consumed.
   */
  private async refreshQueuedKickoffForKick(
    goal: ThreadGoalState,
  ): Promise<ThreadGoalState | undefined> {
    let refreshed: ThreadGoalState | undefined;
    try {
      refreshed = await this.initialKickoff.refreshQueuedKickoff(goal);
    } catch {
      return undefined;
    }
    if (!refreshed || refreshed.status !== 'active') return undefined;
    return refreshed.kickoffState === 'consumed' ? refreshed : undefined;
  }

  private async hasKickBlocker(goal: ThreadGoalState): Promise<boolean> {
    return (
      (await this.deps.gates.hasPendingQuestionnaire(goal.sessionId, goal.goalId)) ||
      (await this.deps.gates.hasPendingPermission(goal.sessionId)) ||
      (await this.deps.gates.hasRequiredBackgroundWork(goal.sessionId, goal.goalId)) !== false
    );
  }

  private async startKick(
    goal: ThreadGoalState,
    event: ThreadGoalChangedEvent,
    observedRearm: ReturnType<GoalContinuationRearm['observe']>,
  ): Promise<GoalKickOutcome> {
    try {
      const prompt = await this.selectPrompt(goal);
      const started = await this.deps.external.startContinuationTurn(
        goal.sessionId,
        buildThreadGoalContinuationMessage(goal, prompt.content, 'active'),
        event.type === 'created' ? goal.objective : undefined,
      );
      if (started === 'already-active') return HANDED_OFF;
      // This kick is the follow-up for the debt observed above; a newer arm
      // belongs to a newer epoch and must survive.
      this.rearm.clearScheduled(goal.sessionId, observedRearm);
      this.recordPromptSubmitted(goal, prompt.kind);
      return { kind: 'submitted', ...(started ? { turnId: started.turnId } : {}) };
    } catch (error) {
      this.deps.external.reportFailure(
        goal.sessionId,
        `thread_goal_continuation_start_failed:${this.deps.external.formatError(error)}`,
      );
      return { kind: 'failed', error };
    }
  }

  async selectPrompt(
    goal: ThreadGoalState,
  ): Promise<PreparedGoalPrompt & { readonly kind: GoalPromptKind }> {
    const kind =
      this.promptCoordinator.selectOverride(goal) ??
      (goal.noProgressStreak > 0 || goal.noToolStreak > 0 ? 'nudge' : 'continuation');
    const prepared = await this.preparePrompt(goal, kind);
    const notice = this.promptCoordinator.verificationInterruptedNotice(goal.goalId);
    return {
      ...prepared,
      ...(notice ? { content: [prepared.content, notice].join('\n\n') } : {}),
      kind,
    };
  }

  recordPromptSubmitted(goal: ThreadGoalState, kind: GoalPromptKind): void {
    this.promptCoordinator.recordSubmitted(goal, kind);
  }

  async preparePrompt(goal: ThreadGoalState, kind: GoalPromptKind): Promise<PreparedGoalPrompt> {
    const nudgeFacts = kind === 'nudge' ? await this.readNudgeRuntimeFacts(goal) : undefined;
    return prepareGoalPrompt(goal, kind, {
      ...(nudgeFacts ? { nudgeFacts } : {}),
    });
  }

  private async readNudgeRuntimeFacts(goal: ThreadGoalState) {
    const [contextWindow, finishedBackgroundTaskCount] = await Promise.all([
      this.readContextWindowSafely(goal),
      this.deps.gates.countFinishedBackgroundWork(goal.sessionId, goal.goalId),
    ]);
    if (!contextWindow && finishedBackgroundTaskCount <= 0) return undefined;
    return {
      ...(contextWindow ? { contextWindow } : {}),
      ...(finishedBackgroundTaskCount > 0 ? { finishedBackgroundTaskCount } : {}),
    };
  }

  private async readContextWindowSafely(goal: ThreadGoalState) {
    try {
      return await this.deps.resolveContextWindow?.(goal);
    } catch {
      return undefined;
    }
  }

  private async selectPromptText(goal: ThreadGoalState): Promise<string> {
    const prepared = await this.selectPrompt(goal);
    this.recordPromptSubmitted(goal, prepared.kind);
    return prepared.content;
  }

  private async settleOverdueQuestionnaire(goal: ThreadGoalState): Promise<boolean> {
    const settle = this.deps.external.settleOverdueGoalQuestionnaire;
    return settle ? settle(goal.sessionId, goal.goalId) : false;
  }

  /** Detached retirement work reports its own failure instead of rejecting unhandled. */
  private async reportingFailure(
    sessionId: string,
    code: string,
    work: () => unknown,
  ): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.deps.external.reportFailure(
        sessionId,
        `${code}:${this.deps.external.formatError(error)}`,
      );
    }
  }
}

function turnChanged(observedTurnId: string | undefined, turnId: string): boolean {
  return observedTurnId !== undefined && turnId !== observedTurnId;
}
