import { DESKTOP_STREAM_OUTLET, IM_FINAL_REPLY_OUTLET } from '../../bunny-outbox/index.js';
import {
  BUNNY_TRACE_EVENTS,
  METRIC_DEFINITIONS,
  type BunnyTraceEventLabel,
} from '@mavis/shared/local-runtime-logging/metric-registry';
import {
  incrementMetric,
  observeMetric,
  type MetricsClient,
  type RegisteredMetricLabels,
} from '@mavis/shared/local-runtime-logging/metrics';

import { logger as runtimeLogger } from '../../../infra/logging/logger.js';
import type { TurnWakeReason } from '../../turn-system/index.js';
import { countAssignment } from './assignment-metrics.js';
import { failureCode, failureDetail, failureMetricCode } from './sanitize.js';
import { BunnyStateTrace } from './state-trace.js';

/*
 * Bunny's metrics are defined in the shared metric registry
 * (packages/shared/src/local-runtime-logging/metric-registry.ts). Its first output and first
 * visible text are the shared turn metrics with agentKind; a Turn's `model` label here is the
 * model ID it ran on.
 */

export type BunnyConversationTool = RegisteredMetricLabels<'bunny_conversation_tool_ms'>['tool'];

type BunnyPrimaryWake = RegisteredMetricLabels<'bunny_turn_total'>['primary_wake'];

/** The outbox's outlets by name (event-driven spec 6.3); any other is `other`. */
const DISPATCH_OUTLETS: ReadonlyMap<
  string,
  RegisteredMetricLabels<'bunny_dispatch_failure_total'>['outlet']
> = new Map([
  [IM_FINAL_REPLY_OUTLET, 'im_final_reply'],
  [DESKTOP_STREAM_OUTLET, 'desktop_stream'],
]);

/** Trace event labels the registry lists; any other event is `other`. */
const TRACE_EVENTS: ReadonlySet<string> = new Set(BUNNY_TRACE_EVENTS);

/** Wake reasons in the order the primary one is picked: what the user did comes first. */
const WAKE_PRIORITY: readonly (TurnWakeReason & BunnyPrimaryWake)[] = [
  'user',
  'user_answer',
  'task_report',
  'attention',
  'cron',
  'self_reminder',
  'background_task',
  'peer',
  'brief',
];
/** Compaction outcomes that end an attempt; `skipped` counts only when the failure limit is hit. */
const TERMINAL_COMPACTIONS: ReadonlySet<string> = new Set([
  'committed',
  'failed',
  'voided',
  'merged',
  'delegated',
]);

interface Logger {
  info?(fields: Record<string, unknown>, message: string): void;
  warn?(fields: Record<string, unknown>, message: string): void;
}

/** The trace sink every Bunny trace emitter reports through (Developer Tools, then Session Clio). */
interface TraceSink {
  reportRuntimeEvent(
    sessionId: string,
    event: {
      readonly eventType: string;
      readonly payload: unknown;
      readonly origin?: { readonly turnId?: string };
    },
  ): unknown;
}

/** The Bunny modules a failure is reported for (`bunny_failure_total.scope`). */
type BunnyFailureScope =
  | 'memory'
  /** Background upkeep: space brief refresh, space tidy, proactive scan and proactive brief. */
  | 'upkeep'
  | 'ledger'
  | 'search'
  | 'delivery_baseline'
  | 'first_use'
  | 'inbox'
  | 'outbox'
  | 'dispatch'
  | 'user_input';

/** An inbox event at its terminal state, as its trace and metrics read it (no payload). */
export interface BunnyInboxEventEnd {
  readonly seq: number;
  readonly type: string;
  readonly targetSessionId: string;
  readonly status: string;
  readonly attempts: number;
}

/** What a memory write did (`bunny_memory_write_total.op`). */
type BunnyMemoryWriteOp = 'add' | 'update' | 'forget' | 'edit' | 'capture' | 'lint';

export interface BunnyTelemetryOptions {
  readonly trace?: TraceSink;
  readonly metrics?: Pick<MetricsClient, 'counter' | 'histogram'>;
  readonly logger?: Logger;
  readonly taskIdOf?: (sessionId: string) => string;
}

/** What the lifecycle knows about an ended Bunny Turn. */
export interface BunnyTelemetryTurnEnd {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: string;
  readonly silent: boolean;
  readonly consumedUserInput: boolean;
  readonly firstVisibleTextMs?: number;
  /** The model ID the Turn ran on; a metric label only. */
  readonly model?: string;
}

export interface BunnyFailure {
  readonly scope: BunnyFailureScope;
  readonly error: unknown;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly taskId?: string;
}

export interface BunnyMemoryWrite {
  readonly op: BunnyMemoryWriteOp;
  readonly outcome: 'ok' | 'duplicate' | 'skipped' | 'failed';
}

/**
 * Bunny's telemetry (decision 5). Bunny's modules call its named methods; it decides what goes
 * to the trace (Developer Tools and Session Clio), the metrics and the local log. It reports
 * only at boundaries — a Turn's end, a compaction's result, a write, a failure — never from a
 * streaming loop, and nothing it does can fail the caller.
 */
/** The failure scopes spec 8.2 gives a closed error code, shared with their metrics. */
const CLOSED_CODE_SCOPES: ReadonlySet<string> = new Set([
  'inbox',
  'outbox',
  'dispatch',
  'user_input',
]);

export class BunnyTelemetry {
  readonly stateTrace: BunnyStateTrace;
  private readonly logger: Logger;
  /** The current segment of each main conversation, from its compaction trace. */
  private readonly segments = new Map<string, string>();

  constructor(private readonly options: BunnyTelemetryOptions) {
    this.logger = options.logger ?? runtimeLogger;
    // The state trace measures its own events, payload building included.
    this.stateTrace = new BunnyStateTrace(options.trace, {
      measured: (eventType, ms) => this.traceOverhead(eventType, ms),
      ...(options.taskIdOf ? { taskIdOf: options.taskIdOf } : {}),
    });
  }

  /**
   * The trace port segment compaction reports to: the trace as before, plus the current
   * segment of each conversation and the metrics of each compaction that ended.
   */
  segmentTrace(): TraceSink {
    const sink = this.traceSink();
    return {
      reportRuntimeEvent: (sessionId, event) => {
        sink.reportRuntimeEvent(sessionId, event);
        this.guard(() => this.segmentEvent(sessionId, event.eventType, event.payload));
        return undefined;
      },
    };
  }

  /** Whether a Bunny Turn's state injection still waits for its main request to go out. */
  awaitsRequest(turn: { readonly sessionId: string; readonly turnId: string }): boolean {
    try {
      return this.stateTrace.awaitsRequest(turn);
    } catch {
      return false;
    }
  }

  /** A Bunny Turn's main model request went out; its state injection is traced after it. */
  requestSent(turn: { readonly sessionId: string; readonly turnId: string }): void {
    this.guard(() => this.stateTrace.requestSent(turn));
  }

  /**
   * The round budget's summary of a Turn: the log line and trajectory event it always wrote,
   * now also in Developer Tools.
   */
  roundBudget(
    summary: { readonly sessionId: string; readonly turnId: string },
    payload: Readonly<Record<string, unknown>>,
  ): void {
    this.guard(() => {
      this.logger.info?.(
        { event: 'bunny_round_budget_turn_summary', ...payload },
        '[bunny-round-budget] turn summary',
      );
    });
    this.traceSink().reportRuntimeEvent(summary.sessionId, {
      eventType: 'bunny_round_budget_turn_summary',
      payload,
      origin: { turnId: summary.turnId },
    });
  }

  /**
   * One of Bunny's sends was admitted, or one of its stops took effect (`bunny_assignment_total`).
   * Creates and cancels are counted from task history.
   */
  assignmentCalled(action: 'send' | 'stop', reason?: string): void {
    countAssignment(this.options.metrics, action, reason);
  }

  /** A Bunny Turn ended: its trace and metrics. */
  turnEnded(facts: BunnyTelemetryTurnEnd): void {
    this.guard(() => {
      const segmentId = this.segments.get(facts.sessionId);
      const summary = this.stateTrace.ended({ ...facts, ...(segmentId ? { segmentId } : {}) });
      // Only Bunny's main conversation is traced; its other Sessions have no Turn summary.
      if (!summary) return;
      // Its first visible text is pi_turn_first_visible_text_ms{agentKind="bunny_main"}; the
      // trace keeps its own first_visible_text_ms.
      incrementMetric(this.options.metrics, 'bunny_turn_total', 1, {
        primary_wake: primaryWakeReason(summary.wakeReasons),
        silent: facts.silent ? 'true' : 'false',
        model: modelLabel(facts.model),
      });
    });
  }

  /**
   * A Bunny module failed: one warn line with the raw code and the detail (paths removed), and a
   * count by scope and the code from the registry's closed list.
   */
  failure(input: BunnyFailure): void {
    this.guard(() => {
      // The scopes spec 8.2 names log a closed code, the same one the metric counts; the raw code,
      // which tells an extended SQLite failure from its primary one, is kept beside it. A scope
      // that names its own domain code (memory, search, ...) keeps logging it, as it always has.
      const closed = CLOSED_CODE_SCOPES.has(input.scope);
      this.logFailure(
        input,
        closed ? failureMetricCode(input.error) : failureCode(input.error),
        closed ? failureCode(input.error) : undefined,
      );
      incrementMetric(this.options.metrics, 'bunny_failure_total', 1, {
        scope: input.scope,
        code: failureMetricCode(input.error),
      });
    });
  }

  /**
   * A write to Bunny's memory finished: remember's add, update and forget, the user's edit in
   * settings, or a background capture or lint run.
   */
  memoryWritten(input: BunnyMemoryWrite): void {
    incrementMetric(this.options.metrics, 'bunny_memory_write_total', 1, {
      op: input.op,
      outcome: input.outcome,
    });
  }

  /**
   * An inbox event reached its terminal state (event-driven spec 8.2): counted and timed by type
   * and outcome, and one `bunny.inbox_event` trace event with its sequence, attempts and wait;
   * never its payload. A type or outcome the registry does not list is not counted.
   */
  inboxSettled(event: BunnyInboxEventEnd, waitedMs: number): void {
    this.guard(() => {
      const labels = METRIC_DEFINITIONS.bunny_inbox_event_total.labels;
      const type = registeredValue(labels.type, event.type);
      const outcome = registeredValue(labels.outcome, event.status);
      if (type && outcome) {
        incrementMetric(this.options.metrics, 'bunny_inbox_event_total', 1, { type, outcome });
        observeMetric(this.options.metrics, 'bunny_inbox_event_ms', waitedMs, { type, outcome });
      }
    });
    this.traceSink().reportRuntimeEvent(event.targetSessionId, {
      eventType: 'bunny.inbox_event',
      payload: {
        seq: event.seq,
        type: event.type,
        outcome: event.status,
        attempts: event.attempts,
        waited_ms: waitedMs,
      },
    });
  }

  /** A delivery of an inbox event failed and is tried again. */
  inboxRetried(type: string): void {
    this.guard(() => {
      const known = registeredValue(METRIC_DEFINITIONS.bunny_inbox_retry_total.labels.type, type);
      if (known)
        incrementMetric(this.options.metrics, 'bunny_inbox_retry_total', 1, { type: known });
    });
  }

  /** How the wait for the Worker ended on one of the user's inputs, and how long it lasted. */
  userInputTaken(
    kind: string,
    take: RegisteredMetricLabels<'bunny_user_input_take_total'>['take'],
    waitedMs: number,
  ): void {
    this.guard(() => {
      const known = registeredValue(
        METRIC_DEFINITIONS.bunny_user_input_take_total.labels.kind,
        kind,
      );
      if (!known) return;
      incrementMetric(this.options.metrics, 'bunny_user_input_take_total', 1, {
        kind: known,
        take,
      });
      observeMetric(this.options.metrics, 'bunny_user_input_wait_ms', waitedMs, {
        kind: known,
        take,
      });
    });
  }

  /**
   * From an entry receiving the user's input to the first word of the Turn it started, or was
   * queued to run as, handed to the desktop.
   */
  userInputFirstWord(ms: number): void {
    observeMetric(this.options.metrics, 'bunny_user_input_first_word_ms', Math.max(0, ms), {});
  }

  /** An outbox record was written. */
  outboxRecorded(kind: string): void {
    this.guard(() => {
      const known = registeredValue(METRIC_DEFINITIONS.bunny_outbox_record_total.labels.kind, kind);
      if (known)
        incrementMetric(this.options.metrics, 'bunny_outbox_record_total', 1, { kind: known });
    });
  }

  /** An outbox write gave up after its retries; its frame or event went on without it. */
  outboxFallback(op: 'append' | 'update', kind: string | undefined): void {
    this.guard(() => {
      const labels = METRIC_DEFINITIONS.bunny_outbox_fallback_total.labels;
      incrementMetric(this.options.metrics, 'bunny_outbox_fallback_total', 1, {
        op,
        kind: registeredValue(labels.kind, kind) ?? 'unknown',
      });
    });
  }

  /** An outlet of the outbox failed to hand a record over. */
  dispatchFailed(outlet: string): void {
    incrementMetric(this.options.metrics, 'bunny_dispatch_failure_total', 1, {
      outlet: DISPATCH_OUTLETS.get(outlet) ?? 'other',
    });
  }

  /**
   * One conversation search or read finished, called directly or from `run_code`: its latency
   * (spec 18.1's budget), and a call counted for the Turn it ran in.
   */
  searched(
    tool: BunnyConversationTool,
    ms: number,
    turn?: { readonly sessionId: string; readonly turnId: string },
  ): void {
    observeMetric(this.options.metrics, 'bunny_conversation_tool_ms', ms, { tool });
    if (turn) this.guard(() => this.stateTrace.toolFinished(turn.sessionId, turn.turnId, tool));
  }

  private segmentEvent(sessionId: string, eventType: string, payload: unknown): void {
    if (!isRecord(payload)) return;
    const segmentId = stringOf(payload['segment_id']);
    if (eventType === 'bunny.segment' && segmentId) this.segments.set(sessionId, segmentId);
    if (eventType === 'bunny.compaction' && isFinishedCompaction(payload))
      this.compactionFinished(payload);
  }

  private compactionFinished(payload: Record<string, unknown>): void {
    const labels = METRIC_DEFINITIONS.bunny_compaction_total.labels;
    const trigger = registeredValue(labels.trigger, payload['trigger']);
    const outcome = registeredValue(labels.outcome, payload['outcome']);
    // Segment compaction reports registered triggers and outcomes only; nothing else is counted.
    if (!trigger || !outcome) return;
    const metrics = this.options.metrics;
    incrementMetric(metrics, 'bunny_compaction_total', 1, { trigger, outcome });
    const durationMs = numberOf(payload['duration_ms']);
    if (durationMs !== undefined)
      observeMetric(metrics, 'bunny_compaction_run_ms', durationMs, { outcome });
    // The saved share is 1 - after / before over the two sums.
    const before = numberOf(payload['tokens_before']);
    const after = numberOf(payload['tokens_after']);
    if (outcome === 'committed' && before && after !== undefined) {
      incrementMetric(metrics, 'bunny_compaction_before_tokens_total', before, {});
      incrementMetric(metrics, 'bunny_compaction_after_tokens_total', after, {});
    }
  }

  /** The failure's one warn line; a log that fails still lets it be counted and reported. */
  private logFailure(
    input: Omit<BunnyFailure, 'scope'> & { readonly scope: string },
    code: string,
    rawCode?: string,
  ) {
    this.guard(() =>
      this.logger.warn?.(
        {
          scope: input.scope,
          code,
          ...(rawCode !== undefined && rawCode !== code ? { code_raw: rawCode } : {}),
          ...(input.sessionId ? { session_id: input.sessionId } : {}),
          ...(input.turnId ? { turn_id: input.turnId } : {}),
          ...(input.taskId ? { task_id: input.taskId } : {}),
          detail: failureDetail(input.error),
        },
        'bunny.failure',
      ),
    );
  }

  /** The trace sink, measured; it never fails the caller. */
  private traceSink(): TraceSink {
    const trace = this.options.trace;
    return {
      reportRuntimeEvent: (sessionId, event) => {
        if (!trace) return undefined;
        const startedAt = performance.now();
        try {
          return trace.reportRuntimeEvent(sessionId, event);
        } catch {
          return undefined;
        } finally {
          this.traceOverhead(event.eventType, performance.now() - startedAt);
        }
      },
    };
  }

  /** Building and reporting one trace event: what the trace costs Bunny's Turns. */
  private traceOverhead(eventType: string, ms: number): void {
    observeMetric(this.options.metrics, 'bunny_trace_overhead_ms', ms, {
      event: traceEventLabel(eventType),
    });
  }

  private guard(run: () => void): void {
    try {
      run();
    } catch {
      // Telemetry never changes what Bunny does.
    }
  }
}

/** A compaction that ended; a skip counts only when the failure limit stopped it. */
function isFinishedCompaction(payload: Record<string, unknown>): boolean {
  const outcome = String(payload['outcome']);
  return (
    TERMINAL_COMPACTIONS.has(outcome) ||
    (outcome === 'skipped' && payload['reason'] === 'failure_limit')
  );
}

/** Longer model IDs are cut: a label stays short whatever a custom provider names its model. */
const MAX_MODEL_LABEL_LENGTH = 64;

/** A Turn's model as a metric label: its model ID, `unknown` when the Turn resolved none. */
function modelLabel(model: string | undefined): string {
  const id = model?.trim();
  return id ? id.slice(0, MAX_MODEL_LABEL_LENGTH) : 'unknown';
}

function primaryWakeReason(reasons: readonly string[]): BunnyPrimaryWake {
  return WAKE_PRIORITY.find((reason) => reasons.includes(reason)) ?? 'none';
}

/** A trace event's `event` label: its name without the `bunny.` or `bunny_` prefix, else other. */
function traceEventLabel(eventType: string): BunnyTraceEventLabel {
  const name = eventType.replace(/^bunny[._]/, '');
  return TRACE_EVENTS.has(name) ? (name as BunnyTraceEventLabel) : 'other';
}

/** `value` when the registry lists it for the label, else undefined. */
function registeredValue<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((candidate) => candidate === value);
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
