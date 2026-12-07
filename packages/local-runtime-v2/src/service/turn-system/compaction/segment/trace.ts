import type { SegmentContextConfig, SegmentTraceSink } from './ports.js';
import type { RequestDifference } from './request-fingerprint.js';

/** Trace event names (spec 17.1); payloads carry IDs, enums, counts and durations. */
const COMPACTION_EVENT = 'bunny.compaction';
const SEGMENT_EVENT = 'bunny.segment';
const IDLE_EVENT = 'bunny.idle';
/** One emergency handling of a Turn that was about to fail (spec 12.1). */
const EMERGENCY_EVENT = 'bunny.emergency';
/** One context reset the user asked for in a Bunny main conversation (context reset spec 7.2). */
const CONTEXT_RESET_EVENT = 'bunny.context_reset';
/** Effective remote switch value, read back by verification tooling. */
const CONTEXT_CONFIG_EVENT = 'bunny_context_config';

export type SegmentCompactionTrigger =
  | 'soft_line'
  | 'tool_result_watermark'
  | 'hard_line'
  | 'mid_turn_hard_line'
  | 'manual'
  | 'model_switch'
  /** A repeat of a request the provider rejected for its size or images. */
  | 'provider_recovery';

/**
 * Why a segment was rebuilt: a compaction trigger, an emergency rebuild (spec
 * 12.2), or a context reset the user asked for (context reset spec 7.1).
 */
export type SegmentRebuildReason = SegmentCompactionTrigger | 'emergency_rebuild' | 'user_reset';

type SegmentCompactionOutcome =
  | 'started'
  | 'ready'
  | 'committed'
  | 'voided'
  | 'failed'
  | 'skipped'
  | 'deferred'
  /** A ready background result applied inside the same Turn-start hard-line rebuild (11.5). */
  | 'merged'
  /** Handed to the default compaction, which runs the request recovery. */
  | 'delegated';

export interface SegmentCompactionTraceFields {
  readonly trigger: SegmentCompactionTrigger;
  readonly outcome: SegmentCompactionOutcome;
  readonly reason?: string;
  /** The fixed phrase a rejected answer was refused with, cut to 120 characters; never the answer or an upstream error. */
  readonly errorDetail?: string;
  /** Why the model stopped writing the answer a failed rebuild rejected. */
  readonly stopReason?: string;
  readonly background: boolean;
  readonly requestShape?: 'shared_prefix' | 'isolated';
  readonly segmentId?: string | null;
  readonly coveredCount?: number;
  readonly durationMs?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly ledgerDeltaCount?: number;
  readonly ledgerDroppedCount?: number;
  readonly ledgerRevalidatedSkipCount?: number;
  /** Ledger operations a pre-write content review refused and dropped; never their text. */
  readonly ledgerReviewRefusedCount?: number;
  readonly mediaCount?: number;
  readonly failureCount?: number;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  /** Where a compaction request that read little cache first left the main request's prefix. */
  readonly prefixDifference?: RequestDifference;
  /** What a result over 80% of the soft line weighs, committed or rejected (dogfood fixes 8.3). */
  readonly sizeTokens?: SegmentSizeTokens;
  /** Committed at Turn start although its tail took it over 80% of the soft line (8.5). */
  readonly tailOverSoftLine?: boolean;
}

/**
 * The parts of a rebuilt history in tokens: the handoff header's sections, the retained
 * text, the system layer and the uncovered tail, with the total and the soft line.
 */
export interface SegmentSizeTokens {
  readonly summary: number;
  readonly ledger: number;
  readonly spaces: number;
  readonly status: number;
  readonly retained: number;
  readonly system: number;
  readonly tail: number;
  readonly total: number;
  readonly softLine: number;
}

export function traceSegmentCompaction(
  sink: SegmentTraceSink | undefined,
  sessionId: string,
  turnId: string | undefined,
  fields: SegmentCompactionTraceFields,
): void {
  report(sink, { sessionId, turnId }, COMPACTION_EVENT, {
    schema: 'mavis.bunny_compaction.v1',
    session_id: sessionId,
    ...(turnId ? { turn_id: turnId } : {}),
    trigger: fields.trigger,
    outcome: fields.outcome,
    background: fields.background,
    ...optional('reason', fields.reason),
    ...optional('error_detail', fields.errorDetail),
    ...optional('stop_reason', fields.stopReason),
    ...optional('request_shape', fields.requestShape),
    ...(fields.segmentId === undefined ? {} : { segment_id: fields.segmentId }),
    ...optional('covered_count', fields.coveredCount),
    ...optional('duration_ms', fields.durationMs),
    ...optional('cache_read_tokens', fields.cacheReadTokens),
    ...optional('cache_write_tokens', fields.cacheWriteTokens),
    ...optional('input_tokens', fields.inputTokens),
    ...optional('output_tokens', fields.outputTokens),
    ...optional('ledger_delta_count', fields.ledgerDeltaCount),
    ...optional('ledger_dropped_count', fields.ledgerDroppedCount),
    ...optional('ledger_revalidated_skip_count', fields.ledgerRevalidatedSkipCount),
    ...optional('ledger_review_refused_count', fields.ledgerReviewRefusedCount),
    ...optional('media_count', fields.mediaCount),
    ...optional('failure_count', fields.failureCount),
    ...optional('tokens_before', fields.tokensBefore),
    ...optional('tokens_after', fields.tokensAfter),
    ...prefixDifferenceFields(fields.prefixDifference),
    ...(fields.tailOverSoftLine ? { tail_over_soft_line: true } : {}),
    ...sizeTokenFields(fields.sizeTokens),
  });
}

function prefixDifferenceFields(difference: RequestDifference | undefined) {
  if (!difference) return {};
  return {
    prefix_first_difference: difference.section,
    ...optional('prefix_difference_message_index', difference.messageIndex),
    ...optional('main_request_message_count', difference.mainMessageCount),
  };
}

function sizeTokenFields(tokens: SegmentSizeTokens | undefined) {
  if (!tokens) return {};
  return {
    header_summary_tokens: tokens.summary,
    header_ledger_tokens: tokens.ledger,
    header_spaces_tokens: tokens.spaces,
    header_status_tokens: tokens.status,
    header_retained_tokens: tokens.retained,
    system_tokens: tokens.system,
    tail_tokens: tokens.tail,
    total_tokens: tokens.total,
    soft_line_tokens: tokens.softLine,
  };
}

export function traceSegmentChange(
  sink: SegmentTraceSink | undefined,
  sessionId: string,
  turnId: string | undefined,
  fields: {
    readonly previousSegmentId: string | null;
    readonly segmentId: string;
    readonly turnCount: number;
    readonly rebuildReason: SegmentRebuildReason;
  },
): void {
  report(sink, { sessionId, turnId }, SEGMENT_EVENT, {
    schema: 'mavis.bunny_segment.v1',
    session_id: sessionId,
    previous_segment_id: fields.previousSegmentId,
    segment_id: fields.segmentId,
    turn_count: fields.turnCount,
    rebuild_reason: fields.rebuildReason,
  });
}

/** 10.3: idle is only traced, never compacted or prewarmed. */
export function traceSegmentIdle(
  sink: SegmentTraceSink | undefined,
  sessionId: string,
  fields: {
    readonly phase: 'idle' | 'resumed';
    readonly idleMs: number;
    /** The segment's own conversation after its header and retained text; absent when unknown. */
    readonly segmentGrowthTokens?: number;
    readonly segmentGrowthMessages?: number;
    readonly continued: boolean;
  },
): void {
  report(sink, { sessionId }, IDLE_EVENT, {
    schema: 'mavis.bunny_idle.v1',
    session_id: sessionId,
    phase: fields.phase,
    idle_ms: fields.idleMs,
    continued: fields.continued,
    ...optional('segment_growth_tokens', fields.segmentGrowthTokens),
    ...optional('segment_growth_messages', fields.segmentGrowthMessages),
  });
}

export interface ResolvedSegmentContextSwitch {
  readonly backgroundCompaction: boolean;
  readonly source: 'host' | 'default';
  /** Emergency rebuilds (spec 13.1); in effect only while `backgroundCompaction` is on too. */
  readonly emergencyRebuild: boolean;
  readonly emergencyRebuildSource: 'host' | 'default';
}

/**
 * 10.5, spec 13: each switch defaults on and fails open on its own. A missing
 * getter (TUI / CLI), a getter that throws, or a value that is not a boolean
 * all mean on.
 */
export function resolveSegmentContextSwitch(
  getConfig: (() => SegmentContextConfig | undefined) | undefined,
): ResolvedSegmentContextSwitch {
  let config: SegmentContextConfig | undefined;
  try {
    config = getConfig?.();
  } catch {
    config = undefined;
  }
  const background = config?.backgroundCompaction;
  const emergency = config?.emergencyRebuild;
  return {
    ...(typeof background === 'boolean'
      ? { backgroundCompaction: background, source: 'host' as const }
      : { backgroundCompaction: true, source: 'default' as const }),
    ...(typeof emergency === 'boolean'
      ? { emergencyRebuild: emergency, emergencyRebuildSource: 'host' as const }
      : { emergencyRebuild: true, emergencyRebuildSource: 'default' as const }),
  };
}

/**
 * Whether the emergency rebuild's handlings run for a Bunny main conversation,
 * resolved the way the compaction coordinator resolves them: both switches on
 * (spec 13.2, 13.3).
 */
export function emergencyRebuildInEffect(
  getConfig: (() => SegmentContextConfig | undefined) | undefined,
): boolean {
  const resolved = resolveSegmentContextSwitch(getConfig);
  return resolved.backgroundCompaction && resolved.emergencyRebuild;
}

export function traceSegmentContextConfig(
  sink: SegmentTraceSink | undefined,
  sessionId: string,
  resolved: ResolvedSegmentContextSwitch,
): void {
  report(sink, { sessionId }, CONTEXT_CONFIG_EVENT, {
    schema: 'mavis.bunny_context_config.v1',
    session_id: sessionId,
    background_compaction: resolved.backgroundCompaction,
    source: resolved.source,
    emergency_rebuild: resolved.emergencyRebuild,
    emergency_rebuild_source: resolved.emergencyRebuildSource,
  });
}

/** Trace fields of one emergency handling (spec 12.1); IDs, enums, counts and durations. */
export interface EmergencyTraceFields {
  readonly action: string;
  readonly category: string;
  readonly level: string;
  readonly result: string;
  /** Why a handling ended as `rebuild_failed` (dogfood fixes spec 5.5). */
  readonly failureReason?: string;
  /** The optional part a skip left out (spec 7.1). */
  readonly item?: string;
  readonly errorCode?: number;
  readonly replacedCounts: Readonly<Record<string, number>>;
  readonly affinityRotated: boolean;
  readonly backupFile?: string;
  readonly durationMs: number;
}

/** The trace payload of one emergency handling; the diagnostics record repeats it. */
export function emergencyPayload(
  sessionId: string,
  turnId: string,
  fields: EmergencyTraceFields,
): Readonly<Record<string, unknown>> {
  return {
    schema: 'mavis.bunny_emergency.v1',
    session_id: sessionId,
    turn_id: turnId,
    action: fields.action,
    category: fields.category,
    level: fields.level,
    result: fields.result,
    ...optional('failure_reason', fields.failureReason),
    ...optional('item', fields.item),
    ...optional('error_code', fields.errorCode),
    replaced_counts: { ...fields.replacedCounts },
    affinity_rotated: fields.affinityRotated,
    ...optional('backup_file', fields.backupFile),
    duration_ms: fields.durationMs,
  };
}

export function traceEmergency(
  sink: SegmentTraceSink | undefined,
  sessionId: string,
  turnId: string,
  payload: Readonly<Record<string, unknown>>,
): void {
  report(sink, { sessionId, turnId }, EMERGENCY_EVENT, payload);
}

/** Why a context reset failed (context reset spec 5.4, 7.2). */
export type ContextResetFailureCategory = 'write_failed' | 'database' | 'other';

/** Trace fields of one context reset (context reset spec 7.2); IDs, enums, counts and durations. */
export interface ContextResetTraceFields {
  readonly result: 'completed' | 'failed';
  readonly hadRunningTurn: boolean;
  /** The running Turn did not stop within the stop timeout and was ended by force (3.1). */
  readonly forcedStop: boolean;
  /** The session identifier model requests carry was replaced (4.6). */
  readonly affinityRotated: boolean;
  /** File name of the raw-bytes backup of the history (5.1). */
  readonly backupFile?: string;
  /** Header sections whose material could not be read (5.3). */
  readonly unreadSections: readonly string[];
  readonly failureCategory?: ContextResetFailureCategory;
  readonly durationMs: number;
  readonly previousSegmentId?: string | null;
  readonly segmentId?: string;
}

/** The trace payload of one context reset; the diagnostics record repeats it. */
export function contextResetPayload(
  sessionId: string,
  turnId: string,
  fields: ContextResetTraceFields,
): Readonly<Record<string, unknown>> {
  return {
    schema: 'mavis.bunny_context_reset.v1',
    session_id: sessionId,
    turn_id: turnId,
    rebuild_reason: 'user_reset' satisfies SegmentRebuildReason,
    result: fields.result,
    had_running_turn: fields.hadRunningTurn,
    forced_stop: fields.forcedStop,
    affinity_rotated: fields.affinityRotated,
    ...optional('backup_file', fields.backupFile),
    unread_sections: [...fields.unreadSections],
    ...optional('failure_category', fields.failureCategory),
    duration_ms: fields.durationMs,
    ...(fields.previousSegmentId === undefined
      ? {}
      : { previous_segment_id: fields.previousSegmentId }),
    ...optional('segment_id', fields.segmentId),
  };
}

export function traceContextReset(
  sink: SegmentTraceSink | undefined,
  sessionId: string,
  turnId: string,
  payload: Readonly<Record<string, unknown>>,
): void {
  report(sink, { sessionId, turnId }, CONTEXT_RESET_EVENT, payload);
}

function report(
  sink: SegmentTraceSink | undefined,
  target: { readonly sessionId: string; readonly turnId?: string | undefined },
  eventType: string,
  payload: Readonly<Record<string, unknown>>,
): void {
  if (!sink?.reportRuntimeEvent) return;
  const { sessionId, turnId } = target;
  try {
    sink.reportRuntimeEvent(sessionId, {
      eventType,
      payload,
      ...(turnId ? { origin: { turnId } } : {}),
    });
  } catch {
    // Trace capture never changes compaction behavior.
  }
}

function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}
