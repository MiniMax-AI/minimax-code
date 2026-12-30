import type { LocalSessionRuntime } from '../conversation/session-record.js';

export type LocalRuntimeTelemetryPhase = 'start' | 'success' | 'failure' | 'disabled';

export interface LocalRuntimeTelemetryEvent {
  runtime: LocalSessionRuntime;
  sessionId: string;
  turnId?: string;
  phase: LocalRuntimeTelemetryPhase;
  message?: string;
}

export type LocalRuntimeTelemetrySink = (event: LocalRuntimeTelemetryEvent) => void;
