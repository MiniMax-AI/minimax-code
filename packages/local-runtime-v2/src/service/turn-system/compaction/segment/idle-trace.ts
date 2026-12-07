import type { SegmentTraceSink } from './ports.js';
import { traceSegmentIdle } from './trace.js';

/** The segment's own conversation after its header and retained text. */
export interface SegmentGrowth {
  readonly tokens: number;
  readonly messages: number;
}

/** A session's idle timer: armed when a Turn ends, ended when the next one begins (spec 17). */
export interface IdleTraceState {
  idleTimer?: ReturnType<typeof setTimeout>;
  idleTraced: boolean;
  lastTurnEndedAtMs?: number;
}

/** Traces `idle` once the session stays without a Turn for `thresholdMs`. */
export function scheduleIdleTrace(
  trace: SegmentTraceSink | undefined,
  sessionId: string,
  state: IdleTraceState,
  input: { readonly growth: SegmentGrowth | undefined; readonly thresholdMs: number },
): void {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTraced = false;
  const { growth, thresholdMs } = input;
  const timer = setTimeout(() => {
    state.idleTimer = undefined;
    state.idleTraced = true;
    traceSegmentIdle(trace, sessionId, {
      phase: 'idle',
      idleMs: thresholdMs,
      ...(growth
        ? { segmentGrowthTokens: growth.tokens, segmentGrowthMessages: growth.messages }
        : {}),
      continued: false,
    });
  }, thresholdMs);
  timer.unref?.();
  state.idleTimer = timer;
}

/** Stops the timer; traces `resumed` when the session had been traced idle. */
export function endIdleTrace(
  trace: SegmentTraceSink | undefined,
  sessionId: string,
  state: IdleTraceState,
  nowMs: number,
): void {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = undefined;
  if (!state.idleTraced || state.lastTurnEndedAtMs === undefined) return;
  state.idleTraced = false;
  traceSegmentIdle(trace, sessionId, {
    phase: 'resumed',
    idleMs: Math.max(0, nowMs - state.lastTurnEndedAtMs),
    continued: true,
  });
}
