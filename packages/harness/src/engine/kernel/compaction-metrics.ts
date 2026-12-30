import type {
  CompactionModelRole,
  CompactionTokenUsage,
  ContextCompactionLifecycle,
  ContextCompactionLifecycleMetadata,
  ContextCompactionObservation,
  ContextCompactionObserver,
} from '../../agent-host/compaction/contracts.js';
import type { AgentHostCompactionDependencies } from '../../agent-host/contracts.js';
import { reportCompactionFailureBestEffort } from '../../agent-host/runner/observability/compaction-failure-metrics.js';

type CompactionMetricsClient = NonNullable<AgentHostCompactionDependencies['metricsClient']>;

type CompactionTrigger = 'auto' | 'manual';

interface StartedCompaction {
  readonly startedAtMs: number;
  readonly trigger: CompactionTrigger;
}

interface CompactionMetricSinks {
  readonly legacy: CompactionMetricsClient;
  readonly raw: CompactionMetricsClient;
}

type TerminalCompactionObservation = Extract<
  ContextCompactionObservation,
  { readonly status: 'unchanged' | 'aborted' | 'failed' }
>;

/** The Host's Session-side compaction effects the harness calls. */
export interface CompactionEffects {
  readonly lifecycle: ContextCompactionLifecycle;
  readonly observer?: ContextCompactionObserver;
}

/**
 * Outcome, duration, saved-ratio, HMID-recovery and Provider-token metrics of
 * every compaction attempt. A completed attempt is counted only after the
 * Host's lifecycle accepted the committed history; failed, aborted and
 * unchanged attempts are counted from their terminal observation. Recording
 * is best-effort and never changes a compaction outcome.
 */
export class CompactionMetrics {
  private readonly started = new Map<string, StartedCompaction>();

  /** The Host's effects with metric recording; returned unchanged without a metrics client. */
  wrap(
    effects: CompactionEffects,
    client: CompactionMetricsClient | undefined,
    nowMs: () => number,
  ): CompactionEffects {
    if (!client) return effects;
    const sinks: CompactionMetricSinks = { legacy: bestEffortMetrics(client), raw: client };
    const { lifecycle, observer } = effects;
    return {
      lifecycle: {
        completeCommittedHistory: async (input) => {
          await lifecycle.completeCommittedHistory(input);
          bestEffort(() => {
            const started = this.started.get(input.attemptId);
            recordCompleted(
              sinks.legacy,
              input.metadata,
              started && nowMs() - started.startedAtMs,
              input.modelRole,
            );
          });
        },
        failCommittedHistory: (input) => lifecycle.failCommittedHistory(input),
      },
      observer: {
        observe: (input) => {
          bestEffort(() => this.track(sinks, input, nowMs));
          return observer?.observe(input);
        },
      },
    };
  }

  private track(
    sinks: CompactionMetricSinks,
    input: ContextCompactionObservation,
    nowMs: () => number,
  ): void {
    if (input.status === 'started') {
      if (this.started.has(input.attemptId)) return;
      this.started.set(input.attemptId, {
        startedAtMs: nowMs(),
        trigger: input.reason === 'automatic' ? 'auto' : 'manual',
      });
      return;
    }
    const started = this.started.get(input.attemptId);
    this.started.delete(input.attemptId);
    // A completed attempt was counted when the Host's lifecycle accepted it.
    if (input.status === 'completed') return;
    recordTerminal(sinks, input, started, nowMs());
  }
}

function recordCompleted(
  metrics: CompactionMetricsClient,
  metadata: ContextCompactionLifecycleMetadata,
  durationMs: number | undefined,
  modelRole: CompactionModelRole | undefined,
): void {
  const { method } = metadata;
  const trigger = metadata.phase === 'manual' ? 'manual' : 'auto';
  metrics.counter('compact_outcome_total', 1, { trigger, outcome: 'completed', method });
  if (metadata.hmidOverflowRecovered === true) {
    metrics.counter('compact_hmid_overflow_recovery_total', 1, { trigger });
  }
  if (durationMs !== undefined) metrics.histogram('compact_duration_ms', durationMs, { trigger });
  const ratios = [
    ['tokens', metadata.tokensBefore, metadata.tokensAfter],
    ['serialized_bytes', metadata.serializedBytesBefore, metadata.serializedBytesAfter],
  ] as const;
  for (const [dimension, before, after] of ratios) {
    if (before > 0) {
      metrics.histogram('compact_saved_ratio', 1 - after / before, { trigger, method, dimension });
    }
  }
  // The commit carries which model billed the attempt; the totals come from the record the
  // history persisted, which never names a model.
  recordTokenUsage(metrics, metadata.tokenUsage, {
    trigger,
    outcome: 'completed',
    modelRole: modelRole ?? metadata.tokenUsage?.modelRole ?? 'turn',
  });
}

function recordTerminal(
  sinks: CompactionMetricSinks,
  input: TerminalCompactionObservation,
  started: StartedCompaction | undefined,
  terminalAtMs: number,
): void {
  const unchanged = input.status === 'unchanged';
  const trigger = started?.trigger ?? (unchanged ? 'auto' : 'unknown');
  const outcome = terminalOutcome(input);
  sinks.legacy.counter('compact_outcome_total', 1, { trigger, outcome, method: 'none' });
  if (input.status === 'failed' || input.status === 'aborted') {
    reportCompactionFailureBestEffort(sinks.raw, {
      trigger,
      outcome: input.status,
      errorCode: input.errorCode ?? 'UNKNOWN_ERROR',
    });
  }
  if (started) {
    sinks.legacy.histogram('compact_duration_ms', terminalAtMs - started.startedAtMs, { trigger });
  }
  if (input.status !== 'unchanged') {
    recordTokenUsage(sinks.legacy, input.tokenUsage, {
      trigger,
      outcome,
      // The observation names the model beside its token totals, so the metric reads the role
      // from there; the totals a subscriber sees never carry it.
      modelRole: input.modelRole ?? 'turn',
    });
  }
}

function terminalOutcome(
  input: TerminalCompactionObservation,
): 'below_trigger' | 'filter_only' | 'failed' | 'aborted' {
  if (input.status !== 'unchanged') return input.status;
  return input.reason === 'internal-context-filter' ? 'filter_only' : 'below_trigger';
}

function recordTokenUsage(
  metrics: CompactionMetricsClient,
  tokenUsage: CompactionTokenUsage | undefined,
  labels: {
    readonly trigger: string;
    readonly outcome: string;
    /** The model that sent this compaction's requests. */
    readonly modelRole: CompactionModelRole;
  },
): void {
  if (!tokenUsage) return;
  const kinds = [
    ['input', tokenUsage.inputTokens],
    ['output', tokenUsage.outputTokens],
    ['cache_read', tokenUsage.cacheReadTokens],
    ['cache_write', tokenUsage.cacheWriteTokens],
  ] as const;
  for (const [kind, value] of kinds) {
    metrics.counter('compact_provider_tokens_total', value, {
      trigger: labels.trigger,
      outcome: labels.outcome,
      kind,
      model_role: labels.modelRole,
    });
  }
  if (tokenUsage.incomplete) {
    metrics.counter('compact_provider_token_usage_incomplete_total', 1, {
      trigger: labels.trigger,
      outcome: labels.outcome,
    });
  }
}

/** The counters this module reports; every name is a listed legacy metric name. */
type CompactionCounterName =
  | 'compact_hmid_overflow_recovery_total'
  | 'compact_outcome_total'
  | 'compact_provider_token_usage_incomplete_total'
  | 'compact_provider_tokens_total';

/** The histograms this module reports; every name is a listed legacy metric name. */
type CompactionHistogramName = 'compact_duration_ms' | 'compact_saved_ratio';

/** Each metric call is isolated: one failing call does not drop the others. */
function bestEffortMetrics(client: CompactionMetricsClient): CompactionMetricsClient {
  return {
    counter: (name: CompactionCounterName, value, labels) =>
      bestEffort(() => client.counter(name, value, labels)),
    histogram: (name: CompactionHistogramName, value, labels) =>
      bestEffort(() => client.histogram(name, value, labels)),
  };
}

function bestEffort(record: () => void): void {
  try {
    record();
  } catch {
    // Metrics never change a compaction outcome.
  }
}
