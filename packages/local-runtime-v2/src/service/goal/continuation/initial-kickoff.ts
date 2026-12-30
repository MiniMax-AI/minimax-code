import type { ThreadGoalState, ThreadGoalStore } from '@mavis/goal';

import type { GoalOwnerDeps } from '../contracts.js';
import { buildThreadGoalKickoffMessage, threadGoalKickoffClientRequestId } from './kickoff.js';
import type { PreparedGoalPrompt } from '../prompts/prompt.js';
import { goalTurnCount } from '../prompts/reminder-policy.js';

export type InitialKickoffStore = ThreadGoalStore & {
  transitionKickoffState(
    goalId: string,
    expected: ThreadGoalState['kickoffState'],
    next: ThreadGoalState['kickoffState'],
  ): Promise<ThreadGoalState | undefined>;
};

type InitialKickoffExternal = Pick<
  GoalOwnerDeps,
  | 'enqueueInitialContinuationTurn'
  | 'hasPendingInitialContinuation'
  | 'cancelInitialContinuation'
  | 'requestQueueDispatch'
  | 'reportFailure'
  | 'formatError'
>;

interface GoalInitialKickoffCoordinatorDeps {
  readonly store: () => InitialKickoffStore;
  readonly hasActiveTurn: (goal: ThreadGoalState) => boolean;
  readonly preparePrompt: (goal: ThreadGoalState) => Promise<PreparedGoalPrompt>;
  readonly external: InitialKickoffExternal;
}

/** Owns initial Goal kickoff materialization, replacement, recovery, and cancellation. */
export class GoalInitialKickoffCoordinator {
  /** Serialize retirement and rewrites so rapid PATCHes cannot restore an older Goal epoch. */
  private readonly refreshTails = new Map<string, Promise<void>>();
  /*
   * Goals whose queued kickoff was cancelled for a rewrite but not yet
   * re-delivered.
   *
   * `reconcile` otherwise reads `enqueued` with nothing in the Queue as "the
   * kickoff was delivered and consumed". That inference is right for a normal
   * delivery, but a rewrite whose re-enqueue failed leaves exactly the same
   * shape while the kickoff — and the one-shot attachment snapshot it carries —
   * has never run. Remembering the cancel keeps the delivery responsibility
   * with this coordinator until an enqueue actually succeeds.
   */
  private readonly awaitingRedelivery = new Set<string>();

  constructor(private readonly deps: GoalInitialKickoffCoordinatorDeps) {}

  async reconcile(
    goal: ThreadGoalState,
    dispatch: boolean,
    refreshQueued = false,
  ): Promise<ThreadGoalState['kickoffState']> {
    if (goal.status === 'paused') {
      const current = await this.retireAfterPause(goal, dispatch);
      return current?.kickoffState ?? goal.kickoffState;
    }
    const clientRequestId = threadGoalKickoffClientRequestId(goal.goalId);
    const queued = await this.deps.external.hasPendingInitialContinuation(
      goal.sessionId,
      clientRequestId,
    );
    if (await this.consumedWithoutDelivery(goal, queued, clientRequestId)) return 'consumed';
    const stillQueued =
      refreshQueued && queued && goal.status === 'active'
        ? await this.cancelForRedelivery(goal, clientRequestId)
        : queued;
    if (!stillQueued && (await this.enqueueKickoff(goal, clientRequestId)) === 'consumed') {
      return 'consumed';
    }
    this.awaitingRedelivery.delete(goal.goalId);
    await this.markEnqueued(goal);
    if (dispatch) this.deps.external.requestQueueDispatch(goal.sessionId);
    return 'enqueued';
  }

  private async markEnqueued(goal: ThreadGoalState): Promise<void> {
    if (goal.kickoffState !== 'pending') return;
    try {
      await this.deps.store().transitionKickoffState(goal.goalId, 'pending', 'enqueued');
    } catch (error) {
      // Queue admission has committed. Recovery can repair this bookkeeping.
      this.deps.external.reportFailure(
        goal.sessionId,
        `thread_goal_kickoff_state_failed:${this.deps.external.formatError(error)}`,
      );
    }
  }

  /** Rebuild a queued kickoff from the newest durable Goal after a decision-epoch advance. */
  async refreshQueuedKickoff(observed: ThreadGoalState): Promise<ThreadGoalState | undefined> {
    try {
      return await this.serialize(observed.sessionId, () => this.refreshCurrentKickoff(observed));
    } catch (error) {
      this.deps.external.reportFailure(
        observed.sessionId,
        `thread_goal_kickoff_refresh_failed:${this.deps.external.formatError(error)}`,
      );
      /*
       * A stale or not-applicable refresh already returned `undefined` above.
       * Reaching here means the rewrite itself failed, so the caller still owes
       * this Goal a runner: swallowing it here is what let the re-arm drain
       * drop the marker and stop the Goal for good.
       */
      throw error;
    }
  }

  /**
   * A paused Goal owns no runnable kickoff. Retire the marker before removing
   * its Queue item: even an already-claimed item then fails admission and cannot
   * pin the FIFO head. The Goal/objective/attachment snapshot remains durable;
   * explicit resume uses a new continuation, carrying first-turn attachments.
   */
  async retireAfterPause(
    observed: ThreadGoalState,
    dispatch = true,
  ): Promise<ThreadGoalState | undefined> {
    try {
      return await this.serialize(observed.sessionId, async () => {
        const current = await this.deps.store().getBySession(observed.sessionId);
        if (
          !current ||
          current.goalId !== observed.goalId ||
          current.status !== 'paused' ||
          current.kickoffState === 'consumed'
        ) {
          return current;
        }
        await this.consume(current);
        try {
          await this.cancel(current);
        } finally {
          if (dispatch) this.deps.external.requestQueueDispatch(current.sessionId);
        }
        return this.deps.store().getBySession(current.sessionId);
      });
    } catch (error) {
      this.deps.external.reportFailure(
        observed.sessionId,
        `thread_goal_kickoff_retire_failed:${this.deps.external.formatError(error)}`,
      );
      return undefined;
    }
  }

  private async serialize<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const result = runAfter(this.refreshTails.get(sessionId) ?? Promise.resolve(), operation);
    const tail = settleQuietly(result);
    this.refreshTails.set(sessionId, tail);
    try {
      return await result;
    } finally {
      if (this.refreshTails.get(sessionId) === tail) this.refreshTails.delete(sessionId);
    }
  }

  /**
   * A complete or consumed Goal owes no kickoff, a `pending` kickoff whose Goal
   * already started was delivered elsewhere, and an `enqueued` kickoff that left
   * the Queue without a pending rewrite was delivered.
   */
  private async consumedWithoutDelivery(
    goal: ThreadGoalState,
    queued: boolean,
    clientRequestId: string,
  ): Promise<boolean> {
    if (goal.status === 'complete' || goal.kickoffState === 'consumed') {
      if (queued) {
        await this.deps.external.cancelInitialContinuation(goal.sessionId, clientRequestId);
      }
      await this.consume(goal);
      return true;
    }
    // A pending kickoff whose Goal already ran (or is running) a Turn was
    // delivered by another path; re-enqueueing it would run the kickoff twice.
    if (!queued && goal.kickoffState === 'pending' && this.goalHasStarted(goal)) {
      await this.consume(goal);
      return true;
    }
    if (goal.kickoffState === 'enqueued' && !queued && !this.awaitingRedelivery.has(goal.goalId)) {
      await this.consume(goal);
      return true;
    }
    return false;
  }

  private goalHasStarted(goal: ThreadGoalState): boolean {
    return goalTurnCount(goal) > 0 || this.deps.hasActiveTurn(goal);
  }

  /** Returns whether the kickoff is still queued after the cancel. */
  private async cancelForRedelivery(
    goal: ThreadGoalState,
    clientRequestId: string,
  ): Promise<boolean> {
    await this.deps.external.cancelInitialContinuation(goal.sessionId, clientRequestId);
    // From here the kickoff owes a re-delivery, and only a successful enqueue
    // below discharges it.
    this.awaitingRedelivery.add(goal.goalId);
    return this.deps.external.hasPendingInitialContinuation(goal.sessionId, clientRequestId);
  }

  /**
   * Returns `consumed` when the enqueue failed but the kickoff is already owned
   * elsewhere: the Goal started a Turn or was consumed meanwhile.
   */
  private async enqueueKickoff(
    goal: ThreadGoalState,
    clientRequestId: string,
  ): Promise<'enqueued' | 'consumed'> {
    const prompt = await this.deps.preparePrompt(goal);
    try {
      await this.deps.external.enqueueInitialContinuationTurn(
        goal,
        buildThreadGoalKickoffMessage(
          goal,
          prompt.content,
          goal.kickoffAttachments.map((attachment) => ({ ...attachment })),
        ),
        clientRequestId,
      );
    } catch (error) {
      // A persisted receipt owns the work even if submission lost its ACK.
      if (
        !(await this.deps.external.hasPendingInitialContinuation(goal.sessionId, clientRequestId))
      ) {
        const current = await this.deps.store().getById(goal.goalId);
        if (
          this.deps.hasActiveTurn(goal) ||
          (current !== undefined && goalTurnCount(current) > 0) ||
          current?.kickoffState === 'consumed'
        ) {
          await this.consume(current ?? goal);
          this.awaitingRedelivery.delete(goal.goalId);
          return 'consumed';
        }
        throw error;
      }
      this.deps.external.reportFailure(
        goal.sessionId,
        `thread_goal_kickoff_ack_failed:${this.deps.external.formatError(error)}`,
      );
    }
    return 'enqueued';
  }

  private async refreshCurrentKickoff(
    observed: ThreadGoalState,
  ): Promise<ThreadGoalState | undefined> {
    const current = await this.deps.store().getBySession(observed.sessionId);
    if (!current || current.goalId !== observed.goalId || current.status !== 'active') {
      return undefined;
    }
    // A concurrent pause may have retired the kickoff while this PATCH waited
    // its turn. Resume that Goal through the ordinary continuation.
    if (current.kickoffState === 'consumed') return current;
    await this.reconcile(current, true, true);
    const refreshed = await this.deps.store().getBySession(observed.sessionId);
    return refreshed?.goalId === observed.goalId ? refreshed : undefined;
  }

  async rollbackFailedCreation(goal: ThreadGoalState): Promise<void> {
    if (this.deps.hasActiveTurn(goal)) return;
    const current = await this.deps.store().getById(goal.goalId);
    if (current && (current.updatedAt !== goal.updatedAt || current.kickoffState !== 'pending'))
      return;
    if (
      await this.deps.external.hasPendingInitialContinuation(
        goal.sessionId,
        threadGoalKickoffClientRequestId(goal.goalId),
      )
    )
      return;
    await this.deps.store().delete(goal.goalId);
  }

  cancel(goal: ThreadGoalState): Promise<void> {
    return this.cancelByGoal(goal.sessionId, goal.goalId);
  }

  cancelByGoal(sessionId: string, goalId: string): Promise<void> {
    return this.deps.external.cancelInitialContinuation(
      sessionId,
      threadGoalKickoffClientRequestId(goalId),
    );
  }

  async consumeDelivered(goal: ThreadGoalState): Promise<void> {
    if (goal.kickoffState !== 'enqueued') return;
    const clientRequestId = threadGoalKickoffClientRequestId(goal.goalId);
    if (await this.deps.external.hasPendingInitialContinuation(goal.sessionId, clientRequestId)) {
      return;
    }
    await this.consume(goal);
  }

  async consume(goal: ThreadGoalState): Promise<void> {
    if (goal.kickoffState === 'consumed') return;
    await this.deps.store().transitionKickoffState(goal.goalId, goal.kickoffState, 'consumed');
  }
}

async function runAfter<T>(previous: Promise<void>, run: () => Promise<T>): Promise<T> {
  await previous;
  return run();
}

/** A serialization tail: it orders the next refresh or retirement and never rejects. */
async function settleQuietly(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // The refresh's own caller reports and rethrows the failure.
  }
}
