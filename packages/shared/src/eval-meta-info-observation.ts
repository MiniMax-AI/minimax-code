/**
 * Phase timing for automatic meta-info collection.
 *
 * Observations carry only the fixed numeric/enum fields of `CollectionObservation`: no path,
 * command name, environment value or error text ever reaches a listener. Listeners are
 * best-effort — a throwing listener is swallowed so observation can never change or fail the
 * collection it is watching. With no listener the recorder is a no-op and does not even read
 * the clock.
 */

import type {
  CollectionLimitReason,
  CollectionObservation,
  CollectionOutcome,
  CollectionPhase,
} from './collection-policy/index.js';

export type CollectionObservationListener = (event: CollectionObservation) => void;

export interface CollectionPhaseResult {
  readonly outcome: CollectionOutcome;
  readonly rawCount?: number;
  readonly filteredCount?: number;
  readonly retainedCount?: number;
  readonly outputBytes?: number;
  readonly truncated?: boolean;
  readonly scanComplete?: boolean;
  readonly reason?: CollectionLimitReason;
}

export interface CollectionPhaseTimer {
  finish(result: CollectionPhaseResult): void;
}

export interface CollectionObserver {
  /**
   * Starts a phase. `trackProcess` additionally samples process CPU time and RSS, which is only
   * meaningful for the whole-collection phase.
   */
  start(
    phase: CollectionPhase,
    options?: { readonly trackProcess?: boolean },
  ): CollectionPhaseTimer;
}

const NOOP_TIMER: CollectionPhaseTimer = { finish: () => {} };
const NOOP_OBSERVER: CollectionObserver = { start: () => NOOP_TIMER };

export function createCollectionObserver(
  listener: CollectionObservationListener | undefined,
): CollectionObserver {
  if (!listener) return NOOP_OBSERVER;
  return {
    start(phase, options) {
      const startedAtMs = performance.now();
      const trackProcess = options?.trackProcess === true;
      const startedCpuMicros = trackProcess ? readCpuMicros() : undefined;
      const startedRssBytes = trackProcess ? readRssBytes() : undefined;
      let finished = false;
      return {
        finish(result) {
          if (finished) return;
          finished = true;
          const endedCpuMicros = startedCpuMicros === undefined ? undefined : readCpuMicros();
          const endedRssBytes = startedRssBytes === undefined ? undefined : readRssBytes();
          const event: CollectionObservation = {
            phase,
            outcome: result.outcome,
            durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
            ...(startedCpuMicros !== undefined && endedCpuMicros !== undefined
              ? { cpuTimeMs: Math.max(0, Math.round((endedCpuMicros - startedCpuMicros) / 1000)) }
              : {}),
            ...(startedRssBytes !== undefined && endedRssBytes !== undefined
              ? { rssDeltaBytes: Math.round(endedRssBytes - startedRssBytes) }
              : {}),
            ...countField('rawCount', result.rawCount),
            ...countField('filteredCount', result.filteredCount),
            ...countField('retainedCount', result.retainedCount),
            ...countField('outputBytes', result.outputBytes),
            ...(result.truncated === undefined ? {} : { truncated: result.truncated }),
            ...(result.scanComplete === undefined ? {} : { scanComplete: result.scanComplete }),
            ...(result.reason === undefined ? {} : { reason: result.reason }),
          };
          try {
            listener(event);
          } catch {
            // An observer that throws must not change what was collected.
          }
        },
      };
    },
  };
}

function countField(
  name: 'rawCount' | 'filteredCount' | 'retainedCount' | 'outputBytes',
  value: number | undefined,
): Record<string, number> {
  if (value === undefined || !Number.isFinite(value)) return {};
  return { [name]: Math.max(0, Math.round(value)) };
}

function readCpuMicros(): number | undefined {
  try {
    const usage = process.cpuUsage();
    return usage.user + usage.system;
  } catch {
    return undefined;
  }
}

function readRssBytes(): number | undefined {
  try {
    return typeof process.memoryUsage.rss === 'function'
      ? process.memoryUsage.rss()
      : process.memoryUsage().rss;
  } catch {
    return undefined;
  }
}
