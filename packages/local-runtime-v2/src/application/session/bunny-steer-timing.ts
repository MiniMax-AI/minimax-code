import {
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import { bunnySteerToolLabel } from '@mavis/shared/local-runtime-logging/metric-registry';
import {
  incrementMetric,
  observeMetric,
  type MetricsClient,
  type RegisteredMetricLabels,
} from '@mavis/shared/local-runtime-logging/metrics';

import {
  assistantReplyProgress,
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

type PickupLabels = RegisteredMetricLabels<'bunny_steer_pickup_ms'>;
type Activity = PickupLabels['activity'];

interface Admission {
  readonly admittedAtMs: number;
  readonly activity: Activity;
}

type ToolLabel = RegisteredMetricLabels<'bunny_steer_tool_wait_ms'>['tool'];

interface RunningTool {
  readonly name: ToolLabel;
  endedAtMs?: number;
}

interface SteerRecord extends Admission {
  readonly tools: readonly RunningTool[];
  outcome?: Exclude<PickedUpOutcome, 'handed_back'>;
  /** Counted once: consumed, or handed over at Turn teardown. */
  counted?: true;
}

interface SteerTurn {
  /** Admitted, with no preemption answer yet. */
  unresolved: SteerRecord[];
  /** A cancel succeeded and its resend has not taken the steering yet. */
  preemptPending: boolean;
  tools: Map<string, RunningTool>;
  retries: Set<string>;
  awaitingText: { admittedAtMs: number; pickedUpAtMs: number; labels: PickupLabels }[];
}

/**
 * Capture activity at admission. Only text observed after pickup counts: the previous
 * generation may still be finishing when the message arrives. A single projected
 * reply can cover several inputs, each with its own admission and pickup times.
 */
export class BunnySteerTiming implements AgentEventBestEffortObserver, AgentHostTurnTimingPort {
  private readonly steerTurns = new Map<string, SteerTurn>();
  private readonly steerRecords = new WeakMap<SteeringTimingMessage, SteerRecord>();
  /** Admission instants waiting for the follow-up Turn, by Session. */
  private readonly handedBack = new Map<string, Admission[]>();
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
    const state = this.steerTurn(turnKey(turn));
    for (const admission of handedBack) this.reportPickup(state, admission, 'handed_back', now);
  }

  /** Part of the Host timing port; steering timing needs nothing when the main request is ready. */
  mainRequestPrepared(_turn: { readonly sessionId: string; readonly turnId: string }): void {}

  retryChanged(
    turn: { sessionId: string; turnId: string; callId: string },
    waiting: boolean,
  ): void {
    const key = turnKey(turn);
    if (waiting) this.steerTurn(key).retries.add(turn.callId);
    else this.steerTurns.get(key)?.retries.delete(turn.callId);
  }

  /** Runs before the wake a preemption answers, so the answer finds this record. */
  steeringAdmitted(input: SteeringTurnMessage): void {
    const members = userSteeringMembers(input.message);
    if (members.length === 0) return;
    const now = this.nowMs();
    const steerTurn = this.steerTurn(turnKey(input));
    // Only the calls already in flight belong to this wait. Their end times
    // are shared by all messages admitted before they finish.
    const tools = [...steerTurn.tools.values()];
    const activity = currentActivity(steerTurn);
    for (const member of members) {
      const record: SteerRecord = { admittedAtMs: now, activity, tools };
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
    const state = this.steerTurn(turnKey(input));
    state.preemptPending = false;
    if (record?.counted === true) return;
    const outcome = record?.outcome ?? 'waited';
    if (record) this.finishWait(record, now);
    const admission: Admission = record ?? {
      admittedAtMs: message.createdAt ?? now,
      activity: 'unknown',
    };
    this.countSteer(outcome, admission.activity);
    this.reportPickup(state, admission, outcome, now);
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
        if (record) this.finishWait(record, now);
        const admission: Admission = record ?? {
          admittedAtMs: member.createdAt ?? now,
          activity: 'unknown',
        };
        if (input.cause !== 'exit-close') {
          this.countSteer('turn_ended', admission.activity);
          continue;
        }
        this.countSteer('handed_back', admission.activity);
        const waiting = this.handedBack.get(input.sessionId) ?? [];
        waiting.push(admission);
        this.handedBack.delete(input.sessionId);
        this.handedBack.set(input.sessionId, waiting);
        trimOldest(this.handedBack);
      }
    }
  }

  observeRuntimeEvent(input: {
    readonly context: AgentEventContext;
    readonly event: RuntimeEvent;
  }): void {
    const { event, context } = input;
    const key = turnKey(context);
    if (event.type === RuntimeEventType.DEBUG_TRACE) return this.observeTool(key, event);
    const state = this.steerTurns.get(key);
    if (!state) return;
    if (isTerminal(event)) {
      this.steerTurns.delete(key);
      for (const { labels } of state.awaitingText) {
        incrementMetric(this.options.metrics, 'bunny_steer_no_text_total', 1, labels);
      }
      return;
    }
    if (!state.awaitingText.length || assistantReplyProgress(event) !== 'visible_text') return;
    const now = this.nowMs();
    for (const { admittedAtMs, pickedUpAtMs, labels } of state.awaitingText) {
      if (now < pickedUpAtMs) continue;
      observeMetric(
        this.options.metrics,
        'bunny_steer_first_visible_text_ms',
        now - admittedAtMs,
        labels,
      );
      observeMetric(
        this.options.metrics,
        'bunny_steer_pickup_to_text_ms',
        now - pickedUpAtMs,
        labels,
      );
    }
    state.awaitingText = [];
  }

  private observeTool(key: string, event: RuntimeEvent): void {
    const trace = event.payload.trace;
    if (trace?.phase !== 'tool_call_started' && trace?.phase !== 'tool_call_completed') return;
    const tool = readTool(trace.attrs_json);
    if (!tool) return;
    if (trace.phase === 'tool_call_started') {
      this.steerTurn(key).tools.set(tool.id, { name: tool.name });
      return;
    }
    const tools = this.steerTurns.get(key)?.tools;
    const running = tools?.get(tool.id);
    if (running) running.endedAtMs = this.nowMs();
    tools?.delete(tool.id);
  }

  private finishWait(record: SteerRecord, now: number): void {
    record.counted = true;
    if (!record.tools.length || now < record.admittedAtMs) return;
    // Parallel calls of the same kind count as one wait through the last finish.
    const latest = new Map<ToolLabel, number>();
    for (const { name, endedAtMs } of record.tools) {
      latest.set(name, Math.max(latest.get(name) ?? 0, endedAtMs ?? Infinity));
    }
    for (const [tool, end] of latest) {
      const ms = Math.min(now, end) - record.admittedAtMs;
      if (ms < 0) continue;
      observeMetric(this.options.metrics, 'bunny_steer_tool_wait_ms', ms, {
        tool,
        end: end > now ? 'cut_short' : 'completed',
      });
    }
  }

  private steerTurn(key: string): SteerTurn {
    const existing = this.steerTurns.get(key);
    if (existing) return existing;
    const created: SteerTurn = {
      unresolved: [],
      preemptPending: false,
      tools: new Map(),
      retries: new Set(),
      awaitingText: [],
    };
    this.steerTurns.set(key, created);
    trimOldest(this.steerTurns);
    return created;
  }

  private countSteer(outcome: BunnySteerOutcome, activity: Activity): void {
    incrementMetric(this.options.metrics, 'bunny_steer_total', 1, { outcome, activity });
  }

  private reportPickup(
    state: SteerTurn,
    { admittedAtMs, activity }: Admission,
    outcome: PickedUpOutcome,
    pickedUpAtMs: number,
  ): void {
    if (pickedUpAtMs < admittedAtMs) return;
    const labels = { outcome, activity };
    observeMetric(
      this.options.metrics,
      'bunny_steer_pickup_ms',
      pickedUpAtMs - admittedAtMs,
      labels,
    );
    state.awaitingText.push({ admittedAtMs, pickedUpAtMs, labels });
  }
}

function currentActivity(state: SteerTurn): Activity {
  if (state.retries.size) return 'retry';
  if (state.tools.size > 1) return 'parallel';
  return state.tools.values().next().value?.name ?? 'none';
}

// The bridge emits paired traces even for tools hidden by the display projection.
// Count only outer calls so a nested tool does not turn run_code into parallel work.
function readTool(raw: string | undefined): { id: string; name: ToolLabel } | undefined {
  if (!raw) return undefined;
  try {
    const {
      tool_call_id: id,
      tool_name: name,
      parent_tool_call_id: parent,
    } = JSON.parse(raw) as Record<string, unknown>;
    if (!id || typeof id !== 'string' || parent) return undefined;
    return { id, name: bunnySteerToolLabel(name) };
  } catch {
    return undefined;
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
