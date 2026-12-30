import type {
  GoalTurnBinding,
  GoalTurnSignal,
  ThreadGoalBoundUsageResult,
  ThreadGoalSignalCollectionResult,
} from '@mavis/goal';

import type { LocalActiveTurnTiming } from '../settlement/turn-timing.js';
import type { NoProgressBreakerDecision } from '../breaker/breaker.js';

/** Only Goal main execution is bound; budgets wrap up inside that Turn. */
export type BoundGoalTurnKind = 'main';

export interface BoundGoalTurn {
  readonly sessionId: string;
  readonly binding: GoalTurnBinding;
  readonly kind: BoundGoalTurnKind;
  readonly mainTurns: 0 | 1;
  graceStepsUsed: number;
  /**
   * Set while the Goal is paused because a user side message went undelivered:
   * this already admitted Turn may finish its work. `pausedEpoch` is unset only
   * between the decision and the pause write landing.
   */
  undeliveredMessageDrain?: {
    readonly fromEpoch: number;
    pausedEpoch?: number;
    /**
     * Pause attempts still deciding at `fromEpoch`. Concurrent failures read
     * the same epoch and share this one mark; a failed attempt only drops the
     * mark when no other attempt is pending and none committed.
     */
    readonly pending: Set<number>;
  };
}

type UndeliveredMessageDrain = NonNullable<BoundGoalTurn['undeliveredMessageDrain']>;

/** The pause write that a drain mark waits for: commit its epoch, or drop the mark. */
export interface UndeliveredMessageDrainHandle {
  commit(pausedEpoch: number): void;
  cancel(): void;
}

export interface BoundTurnAccounting {
  readonly boundTurn: BoundGoalTurn;
  readonly activeSeconds: number;
  readonly result: ThreadGoalBoundUsageResult;
}

interface BoundTurnSignal {
  readonly sessionId: string;
  readonly signal: GoalTurnSignal;
}

/** One settled Turn's breaker outcome, kept so a settlement retry replays it. */
interface BoundTurnBreakerDecision {
  readonly sessionId: string;
  readonly decision: NoProgressBreakerDecision;
}

/** Everything `detach` removed from one Turn. */
export interface DetachedGoalTurn {
  readonly binding: BoundGoalTurn;
  readonly accounting: BoundTurnAccounting | undefined;
  readonly signal: BoundTurnSignal | undefined;
  readonly breakerDecision: BoundTurnBreakerDecision | undefined;
}

/** Owns all per-Turn Goal bindings, accounting receipts, and model proposals. */
export class GoalTurnContextRegistry {
  private readonly bindings = new Map<string, BoundGoalTurn>();
  private readonly accounting = new Map<string, BoundTurnAccounting>();
  private readonly signals = new Map<string, BoundTurnSignal>();
  private readonly breakerDecisions = new Map<string, BoundTurnBreakerDecision>();
  private readonly detachedTurns = new Map<string, string>();
  private drainTokens = 0;

  getBinding(turnId: string): BoundGoalTurn | undefined {
    return this.bindings.get(turnId);
  }

  setBinding(turnId: string, binding: BoundGoalTurn): void {
    this.bindings.set(turnId, binding);
  }

  deleteBinding(turnId: string): void {
    this.bindings.delete(turnId);
  }

  /**
   * The user deleted the Goal this running Turn works for: the Turn goes on as
   * an ordinary Turn. Everything that tied it to the Goal goes now, before the
   * Turn settles, so its later requests, tools and settlement see no binding.
   * The Turn is remembered as detached until its terminal event asks. Returns
   * what was removed, for `reattach` when the deletion fails.
   */
  detach(sessionId: string, turnId: string): DetachedGoalTurn | undefined {
    const binding = this.bindings.get(turnId);
    if (binding?.sessionId !== sessionId) return undefined;
    const detached: DetachedGoalTurn = {
      binding,
      accounting: this.accounting.get(turnId),
      signal: this.signals.get(turnId),
      breakerDecision: this.breakerDecisions.get(turnId),
    };
    this.bindings.delete(turnId);
    this.accounting.delete(turnId);
    this.signals.delete(turnId);
    this.breakerDecisions.delete(turnId);
    this.detachedTurns.set(turnId, sessionId);
    return detached;
  }

  /**
   * The deletion that detached the Turn failed: the Turn works for its Goal
   * again, with the proposal and accounting it had, as if never detached.
   */
  reattach(sessionId: string, turnId: string, detached: DetachedGoalTurn): void {
    if (this.detachedTurns.get(turnId) !== sessionId) return;
    this.detachedTurns.delete(turnId);
    this.bindings.set(turnId, detached.binding);
    if (detached.accounting) this.accounting.set(turnId, detached.accounting);
    if (detached.signal) this.signals.set(turnId, detached.signal);
    if (detached.breakerDecision) this.breakerDecisions.set(turnId, detached.breakerDecision);
  }

  /**
   * Whether the user's deletion detached this Turn from its Goal, answered once:
   * the Turn's terminal event asks after settlement has already dropped every
   * other trace of the Turn, so the answer is kept until then and released here.
   */
  takeDetached(sessionId: string, turnId: string): boolean {
    if (this.detachedTurns.get(turnId) !== sessionId) return false;
    this.detachedTurns.delete(turnId);
    return true;
  }

  /**
   * The Goal this Session's Turn executes for: the binding admission committed,
   * whatever source queued the Turn (a Goal continuation or a reply to the
   * Goal's questionnaire). Undefined for any other Turn, and once the Turn has
   * settled. Every "is this Turn Goal X's Goal Turn" question asks this.
   */
  goalIdForTurn(sessionId: string, turnId: string): string | undefined {
    const bound = this.bindings.get(turnId);
    return bound?.kind === 'main' && bound.sessionId === sessionId
      ? bound.binding.goalId
      : undefined;
  }

  /**
   * Before the Goal is paused for an undelivered side message, mark its Goal
   * Turns that are current at `fromEpoch` so they keep running to their end
   * (spec 4.4: the running Turn is not interrupted). The mark only ever covers
   * Turns admitted before the pause; no new Goal Turn is admitted while paused.
   */
  beginUndeliveredMessageDrain(
    sessionId: string,
    goalId: string,
    fromEpoch: number,
  ): UndeliveredMessageDrainHandle {
    const token = ++this.drainTokens;
    const marked: Array<{ bound: BoundGoalTurn; drain: UndeliveredMessageDrain }> = [];
    for (const bound of this.bindings.values()) {
      if (
        bound.sessionId === sessionId &&
        bound.kind === 'main' &&
        bound.binding.goalId === goalId &&
        bound.binding.admittedGoalUpdatedAt === fromEpoch
      ) {
        // Another failure at the same epoch already marked this Turn (pending
        // or committed): join its mark instead of replacing it, so whichever
        // attempt wins the pause CAS, the losing one cannot revoke the permit.
        const shared =
          bound.undeliveredMessageDrain?.fromEpoch === fromEpoch
            ? bound.undeliveredMessageDrain
            : undefined;
        const drain = shared ?? { fromEpoch, pending: new Set<number>() };
        drain.pending.add(token);
        bound.undeliveredMessageDrain = drain;
        marked.push({ bound, drain });
      }
    }
    return {
      commit: (pausedEpoch) => {
        for (const { drain } of marked) {
          drain.pending.delete(token);
          drain.pausedEpoch ??= pausedEpoch;
        }
      },
      cancel: () => {
        for (const { bound, drain } of marked) {
          drain.pending.delete(token);
          if (
            drain.pending.size === 0 &&
            drain.pausedEpoch === undefined &&
            bound.undeliveredMessageDrain === drain
          ) {
            delete bound.undeliveredMessageDrain;
          }
        }
      },
    };
  }

  /** A Goal Turn of this session is bound and not finished, running or not yet. */
  hasBindingInSession(sessionId: string): boolean {
    for (const binding of this.bindings.values()) {
      if (binding.sessionId === sessionId) return true;
    }
    return false;
  }

  getAccounting(turnId: string): BoundTurnAccounting | undefined {
    return this.accounting.get(turnId);
  }

  hasAccounting(turnId: string): boolean {
    return this.accounting.has(turnId);
  }

  setAccounting(turnId: string, accounting: BoundTurnAccounting): void {
    this.accounting.set(turnId, accounting);
  }

  getSignal(turnId: string): GoalTurnSignal | undefined {
    return this.signals.get(turnId)?.signal;
  }

  /**
   * The breaker is a persisted counter, not a pure function of the Turn: it
   * advances the Goal epoch when it writes. A settlement retry (for example
   * after a transient continuation enqueue failure) reuses the accounting
   * receipt captured before that write, so re-running the breaker would either
   * count the same Turn twice or fail its CAS against its own epoch. Cache the
   * decision per Turn instead and replay it.
   */
  getBreakerDecision(turnId: string): NoProgressBreakerDecision | undefined {
    return this.breakerDecisions.get(turnId)?.decision;
  }

  setBreakerDecision(turnId: string, sessionId: string, decision: NoProgressBreakerDecision): void {
    this.breakerDecisions.set(turnId, { sessionId, decision });
  }

  collectSignal(turnId: string, signal: GoalTurnSignal): ThreadGoalSignalCollectionResult {
    const boundTurn = this.bindings.get(turnId);
    if (!boundTurn) return 'not_a_goal_turn';
    if (
      boundTurn.kind !== 'main' ||
      boundTurn.binding.goalId !== signal.goalId ||
      boundTurn.binding.objectiveDigest !== signal.objectiveDigest
    ) {
      return 'stale';
    }
    const previous = this.signals.get(turnId)?.signal;
    if (!previous || previous.type !== 'block_proposed' || signal.type === 'block_proposed') {
      this.signals.set(turnId, { sessionId: boundTurn.sessionId, signal });
    }
    return 'accepted';
  }

  finish(timing: Pick<LocalActiveTurnTiming, 'sessionId' | 'turnId'>): void {
    const accounting = this.accounting.get(timing.turnId);
    if (accounting?.boundTurn.sessionId === timing.sessionId) {
      this.accounting.delete(timing.turnId);
    }
    const binding = this.bindings.get(timing.turnId);
    if (binding?.sessionId === timing.sessionId) this.bindings.delete(timing.turnId);
    const signal = this.signals.get(timing.turnId);
    if (signal?.sessionId === timing.sessionId) this.signals.delete(timing.turnId);
    const breaker = this.breakerDecisions.get(timing.turnId);
    if (breaker?.sessionId === timing.sessionId) this.breakerDecisions.delete(timing.turnId);
  }
}
