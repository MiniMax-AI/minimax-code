import type {
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookDecision,
  PiBeforeLlmCallHookInput,
} from '@mavis/agent-core/pi-turn-runner';

import type { AgentHostCompactionDependencies } from '../contracts.js';
import type {
  ContextCompactionLifecycleMetadata,
  ContextCompactionPhase,
  SegmentCheckpointCommitPlan,
} from './contracts.js';

/** The compaction metadata fields that persist a segment (Bunny) rebuild plan. */
export function segmentPlanFields(plan: SegmentCheckpointCommitPlan): Record<string, unknown> {
  return {
    // New host records are -1 so runner placement can still match the current
    // user by its source index and move it behind a placed marker.
    replacementSourceIndexes: Array.isArray(plan?.sourceIndexes)
      ? plan.sourceIndexes.map((index) => index ?? -1)
      : plan?.sourceIndexes,
    segmentCoveredCount: plan?.coveredCount,
    segmentPrefixDigest: plan?.prefixDigest,
    segmentExpectedId: plan?.expectedSegmentId,
    ...(plan?.background ? { segmentBackground: true } : {}),
    ...(plan?.hidden ? { segmentHidden: true } : {}),
  };
}

/**
 * Reads the persisted segment fields of compaction metadata; undefined when
 * invalid. `replacementSourceIndexes` holds the source index of each kept
 * record and -1 for a new host record; `sourceCount` is how many of the
 * replacement messages it describes (all of them unless runner placement
 * moved the current user behind its markers).
 */
export function readSegmentCheckpointPlan(
  value: Readonly<Record<PropertyKey, unknown>>,
  sourceCount: number,
): SegmentCheckpointCommitPlan | undefined {
  const sourceIndexes = Reflect.get(value, 'replacementSourceIndexes');
  const coveredCount = Reflect.get(value, 'segmentCoveredCount');
  const prefixDigest = Reflect.get(value, 'segmentPrefixDigest');
  const expectedSegmentId = Reflect.get(value, 'segmentExpectedId');
  if (
    !isSegmentSourceIndexes(sourceIndexes, sourceCount) ||
    !isNonNegativeInteger(coveredCount) ||
    typeof prefixDigest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/u.test(prefixDigest) ||
    !isSegmentId(expectedSegmentId)
  ) {
    return undefined;
  }
  return Object.freeze({
    sourceIndexes: Object.freeze(sourceIndexes.map((index) => (index === -1 ? null : index))),
    coveredCount,
    prefixDigest,
    expectedSegmentId,
    background: Reflect.get(value, 'segmentBackground') === true,
    ...(Reflect.get(value, 'segmentHidden') === true ? { hidden: true as const } : {}),
  });
}

/** Exactly `sourceCount` entries, a new header first (-1), then -1 or a source index. */
function isSegmentSourceIndexes(value: unknown, sourceCount: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === sourceCount &&
    value[0] === -1 &&
    value.every((index) => Number.isSafeInteger(index) && (index as number) >= -1)
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSegmentId(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.length > 0);
}

/**
 * A background segment rebuild commits without the compaction card; a hidden
 * one (an emergency rebuild) has no display record even when it fails.
 */
export function readBackgroundSegment(
  value: Readonly<Record<PropertyKey, unknown>>,
  method: ContextCompactionLifecycleMetadata['method'],
): { readonly background?: true; readonly hidden?: true } {
  if (method !== 'llm_segment_checkpoint') return {};
  return {
    ...(Reflect.get(value, 'segmentBackground') === true ? { background: true as const } : {}),
    ...(Reflect.get(value, 'segmentHidden') === true ? { hidden: true as const } : {}),
  };
}

/** Whether the decision started a foreground compaction the request had to wait for. */
interface SegmentCompactionWait {
  started: boolean;
}

/**
 * `bunny_turn_compaction_wait_ms` and its closed `result` label set, mirrored from
 * packages/shared/src/local-runtime-logging/metric-registry.ts. The registry is a Host
 * module the orchestration core must not reach, so the wait is reported through the
 * injected metrics port; a registry change to the name or the label set is not
 * compile-checked here.
 */
const WAIT_METRIC_NAME = 'bunny_turn_compaction_wait_ms';
type WaitResult = 'replaced' | 'continued' | 'skipped' | 'aborted' | 'other' | 'error';

const WAIT_RESULTS: Readonly<Record<string, WaitResult>> = {
  replaceMessages: 'replaced',
  continue: 'continued',
  skip: 'skipped',
  abort: 'aborted',
};

/**
 * Wraps a segment (Bunny) Turn's before-LLM decision so the time its request was held for a
 * compaction it had to wait for is observed in `bunny_turn_compaction_wait_ms`: from the
 * decision to the request going out (or the Turn giving up), only when a foreground compaction
 * started. A rebuild that runs in the background while the request is sent holds nothing and is
 * not counted; `bunny_compaction_run_ms` measures the compaction itself. The decision itself is
 * returned or thrown unchanged.
 */
export function timeSegmentCompactionWait(
  metrics: AgentHostCompactionDependencies['metricsClient'],
  decide: (
    input: PiBeforeLlmCallHookInput,
    wait: SegmentCompactionWait,
  ) => Promise<PiBeforeLlmCallHookDecision>,
): PiBeforeLlmCallHook {
  return async (input) => {
    const wait: SegmentCompactionWait = { started: false };
    const startedAtMs = Date.now();
    let decision: PiBeforeLlmCallHookDecision | undefined;
    try {
      decision = await decide(input, wait);
      return decision;
    } finally {
      if (wait.started)
        recordSegmentCompactionWaitBestEffort(metrics, {
          phase: input.phase,
          decision,
          waitedMs: Math.max(0, Date.now() - startedAtMs),
        });
    }
  };
}

function recordSegmentCompactionWaitBestEffort(
  metrics: AgentHostCompactionDependencies['metricsClient'],
  input: {
    readonly phase: ContextCompactionPhase;
    readonly decision: PiBeforeLlmCallHookDecision | undefined;
    readonly waitedMs: number;
  },
): void {
  // A metric never changes the compaction outcome: the report below never throws.
  reportWaitMetric(metrics, input.waitedMs, {
    phase: input.phase === 'iteration' ? 'iteration' : 'initial',
    result: input.decision ? (WAIT_RESULTS[input.decision.type] ?? 'other') : 'error',
  });
}

/** The registry's `observeMetric` for the wait histogram, over the metrics port. */
function reportWaitMetric(
  metrics: AgentHostCompactionDependencies['metricsClient'],
  waitedMs: number,
  labels: { readonly phase: 'initial' | 'iteration'; readonly result: WaitResult },
): void {
  if (!metrics) return;
  try {
    metrics.histogram(WAIT_METRIC_NAME, waitedMs, { phase: labels.phase, result: labels.result });
  } catch {
    // Metrics must never change the compaction outcome.
  }
}
