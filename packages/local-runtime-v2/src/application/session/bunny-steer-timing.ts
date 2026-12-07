import {
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import {
  incrementMetric,
  observeMetric,
  type MetricsClient,
} from '@mavis/shared/local-runtime-logging/metrics';

import {
  isPreemptingUserSteering,
  type AgentEventBestEffortObserver,
  type AgentEventContext,
  type AgentHostTurnTimingPort,
} from '../../service/turn-system/index.js';
import type { SteeringTimingMessage, SteeringTurnMessage } from './coordinator-turn-scope.js';

/**
 * What happened to a message typed while a Bunny Turn runs (`bunny_steer_total.outcome`):
 *
 * - preempted: cancelled the generation in flight and went out with the resend.
 * - merged: arrived after such a cancel and joined the same resend.
 * - waited: nothing to cancel (a tool or a gap between requests); joined the next request.
 * - preempt_failed: asking to cancel failed; joined the next request, the old way.
 * - handed_back: the Turn was already finishing; a follow-up Turn answers it.
 * - turn_ended: the Turn was stopped or ended abnormally before taking it.
 */
export type BunnySteerOutcome =
  | 'preempted'
  | 'merged'
  | 'waited'
  | 'preempt_failed'
  | 'handed_back'
  | 'turn_ended';

/** Outcomes whose message some Turn processed; `turn_ended` has no pickup. */
type PickedUpOutcome = Exclude<BunnySteerOutcome, 'turn_ended'>;

export interface BunnySteerTimingOptions {
  readonly metrics?: Pick<MetricsClient, 'counter' | 'histogram'> | undefined;
  readonly nowMs?: (() => number) | undefined;
}

/** Turns whose terminal never arrived are dropped oldest first past this many. */
const MAX_TRACKED_TURNS = 512;

interface SteerRecord {
  readonly admittedAtMs: number;
  outcome?: Exclude<PickedUpOutcome, 'handed_back'>;
  /** Counted once: consumed, or handed over at Turn teardown. */
  counted?: true;
}

interface SteerTurn {
  /** Admitted, with no preemption answer yet. */
  unresolved: SteerRecord[];
  /** A cancel succeeded and its resend has not taken the steering yet. */
  preemptPending: boolean;
}

/**
 * Messages a person types from a client composer into a running Turn of Bunny's main
 * conversation: one `bunny_steer_total` count each, by outcome, and its
 * `bunny_steer_pickup_ms`, from the running Turn admitting it to processing it starting (the
 * Turn's next model request taking it, or for handed_back the follow-up Turn starting). Bunny's
 * first output and first visible text are the shared turn metrics with agentKind. Every method
 * is best-effort and never throws into the Turn.
 */
export class BunnySteerTiming implements AgentEventBestEffortObserver, AgentHostTurnTimingPort {
  private readonly steerTurns = new Map<string, SteerTurn>();
  private readonly steerRecords = new WeakMap<SteeringTimingMessage, SteerRecord>();
  /** Admission instants waiting for the follow-up Turn, by Session. */
  private readonly handedBack = new Map<string, number[]>();
  private readonly nowMs: () => number;

  constructor(private readonly options: BunnySteerTimingOptions = {}) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  hostStarted(turn: { readonly sessionId: string; readonly turnId: string }): void {
    // A handed-back batch goes to the front of the queue, so this Turn answers it.
    const handedBack = this.handedBack.get(turn.sessionId);
    if (!handedBack) return;
    this.handedBack.delete(turn.sessionId);
    const now = this.nowMs();
    for (const admittedAtMs of handedBack) this.reportPickup('handed_back', now - admittedAtMs);
  }

  /** Part of the Host timing port; steering timing needs nothing when the main request is ready. */
  mainRequestPrepared(_turn: { readonly sessionId: string; readonly turnId: string }): void {}

  /** Runs before the wake a preemption answers, so the answer finds this record. */
  steeringAdmitted(input: SteeringTurnMessage): void {
    const members = userSteeringMembers(input.message);
    if (members.length === 0) return;
    const now = this.nowMs();
    const steerTurn = this.steerTurn(turnKey(input));
    for (const member of members) {
      const record: SteerRecord = { admittedAtMs: now };
      this.steerRecords.set(member, record);
      steerTurn.unresolved.push(record);
    }
  }

  steeringPreemption(
    turn: { readonly sessionId: string; readonly turnId: string },
    result: 'preempted' | 'not-streaming' | 'failed',
  ): void {
    const steerTurn = this.steerTurns.get(turnKey(turn));
    if (!steerTurn) return;
    const outcome = preemptionOutcome(result, steerTurn.preemptPending);
    for (const record of steerTurn.unresolved) record.outcome = outcome;
    steerTurn.unresolved = [];
    if (result === 'preempted') steerTurn.preemptPending = true;
  }

  steeringConsumed(input: SteeringTurnMessage): void {
    const { message } = input;
    if (!isPreemptingUserSteering(message)) return;
    const now = this.nowMs();
    const record = this.steerRecords.get(message);
    const admittedAtMs = record?.admittedAtMs ?? message.createdAt ?? now;
    this.steerTurn(turnKey(input)).preemptPending = false;
    if (record?.counted === true) return;
    const outcome = record?.outcome ?? 'waited';
    if (record) record.counted = true;
    this.countSteer(outcome);
    this.reportPickup(outcome, now - admittedAtMs);
  }

  steeringDiscarded(input: {
    readonly sessionId: string;
    readonly messages: readonly SteeringTimingMessage[];
    readonly cause: 'abort' | 'abnormal-seal' | 'exit-close';
  }): void {
    const now = this.nowMs();
    for (const message of input.messages) {
      for (const member of userSteeringMembers(message)) {
        const record = this.steerRecords.get(member);
        if (record?.counted === true) continue;
        if (record) record.counted = true;
        if (input.cause !== 'exit-close') {
          this.countSteer('turn_ended');
          continue;
        }
        this.countSteer('handed_back');
        const waiting = this.handedBack.get(input.sessionId) ?? [];
        waiting.push(record?.admittedAtMs ?? member.createdAt ?? now);
        this.handedBack.delete(input.sessionId);
        this.handedBack.set(input.sessionId, waiting);
        trimOldest(this.handedBack);
      }
    }
  }

  /** A Turn that ended forgets its steering state. */
  observeRuntimeEvent(input: {
    readonly context: AgentEventContext;
    readonly event: RuntimeEvent;
  }): void {
    if (isTerminal(input.event)) this.steerTurns.delete(turnKey(input.context));
  }

  private steerTurn(key: string): SteerTurn {
    const existing = this.steerTurns.get(key);
    if (existing) return existing;
    const created: SteerTurn = { unresolved: [], preemptPending: false };
    this.steerTurns.set(key, created);
    trimOldest(this.steerTurns);
    return created;
  }

  private countSteer(outcome: BunnySteerOutcome): void {
    incrementMetric(this.options.metrics, 'bunny_steer_total', 1, { outcome });
  }

  private reportPickup(outcome: PickedUpOutcome, pickupMs: number): void {
    if (pickupMs < 0) return;
    observeMetric(this.options.metrics, 'bunny_steer_pickup_ms', pickupMs, { outcome });
  }
}

export function createBunnySteerTiming(options: BunnySteerTimingOptions): BunnySteerTiming {
  return new BunnySteerTiming(options);
}

function userSteeringMembers(message: SteeringTimingMessage): readonly SteeringTimingMessage[] {
  return (message.batchMembers ?? [message]).filter(isPreemptingUserSteering);
}

function preemptionOutcome(
  result: 'preempted' | 'not-streaming' | 'failed',
  preemptPending: boolean,
): Exclude<PickedUpOutcome, 'handed_back'> {
  if (result === 'preempted') return 'preempted';
  if (result === 'failed') return 'preempt_failed';
  return preemptPending ? 'merged' : 'waited';
}

/** Entries whose terminal never arrived are dropped oldest first. */
function trimOldest<TValue>(entries: Map<string, TValue>): void {
  const oldest = entries.keys().next();
  if (entries.size > MAX_TRACKED_TURNS && !oldest.done) entries.delete(oldest.value);
}

function isTerminal(event: RuntimeEvent): boolean {
  if (
    event.type !== RuntimeEventType.SESSION_STATUS &&
    event.type !== RuntimeEventType.TURN_TERMINAL
  ) {
    return false;
  }
  const status = event.payload.status;
  return (
    status === RuntimeEventStatus.COMPLETED ||
    status === RuntimeEventStatus.FAILED ||
    status === RuntimeEventStatus.ABORTED
  );
}

function turnKey(turn: { readonly sessionId: string; readonly turnId: string }): string {
  return `${turn.sessionId}\0${turn.turnId}`;
}
