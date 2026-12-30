import type { LLMCallUsage } from '@mavis/agent-core/pi-turn-runner';

export type InspectorBuildVariant = 'dev' | 'test' | 'internal' | 'unavailable';

export type CapturedPayloadState = 'AVAILABLE' | 'OMITTED_TOO_LARGE' | 'CAPTURE_FAILED';

export interface CapturedPayload {
  readonly state: CapturedPayloadState;
  readonly json?: string;
  readonly byteLength?: number;
}

export interface ExpectedToolIdentity {
  readonly toolCallId: string;
  readonly toolName: string;
}

interface StoredToolSummary extends ExpectedToolIdentity {
  readonly startedAtMs?: number;
  readonly durationMs?: number;
  readonly isError?: boolean;
  /** Present only for a PTC child call; names its run_code parent in the same Call. */
  readonly parentToolCallId?: string;
}

export interface SettledCallRecord {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly attemptCount: number;
  /** When the final successful attempt sent its request, if observed. */
  readonly attemptStartedAtMs?: number;
  /** First provider stream event of the final successful attempt, if observed. */
  readonly firstEventAtMs?: number;
  readonly request: CapturedPayload;
  readonly response: CapturedPayload;
  readonly usage?: LLMCallUsage;
  readonly expectedTools: readonly ExpectedToolIdentity[];
  readonly captureEpoch: number;
  /** Absent for a successful Call; `error` keeps the rejected request for diagnosis. */
  readonly outcome?: 'error';
}

export interface StoredCallSummary {
  readonly callId: string;
  readonly callOrdinal: number;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
  readonly attemptCount: number;
  readonly attemptStartedAtMs?: number;
  readonly firstEventAtMs?: number;
  readonly usage?: LLMCallUsage;
  readonly tools: readonly StoredToolSummary[];
  readonly hasCompactionBefore: boolean;
  readonly captureEpoch: number;
  readonly outcome?: 'error';
}

export interface StoredTurnSummary {
  readonly turnId: string;
  readonly turnOrdinal: number;
  readonly calls: readonly StoredCallSummary[];
}

export interface StoredOverview {
  readonly turns: readonly StoredTurnSummary[];
}

export interface StoredCallDetail {
  readonly callId: string;
  readonly request: CapturedPayload;
  readonly response: CapturedPayload;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
}

/**
 * One captured Call as a listing needs it: identity, whether its request can be rebuilt and its
 * response. Produced for every Call of a Session from a single read of the event log.
 */
export interface StoredCallListing {
  readonly callId: string;
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
  readonly attemptStartedAtMs?: number;
  readonly firstEventAtMs?: number;
  /** The recorded state; AVAILABLE only when the request can still be rebuilt from disk. */
  readonly requestState: CapturedPayloadState;
  /** Recorded AVAILABLE, but a payload file of its chain is gone or damaged. */
  readonly requestPayloadMissing: boolean;
  readonly response: CapturedPayload;
}

/** One captured Call's provider-bound request, as read back for a replay. */
export interface StoredCallRequest {
  readonly callId: string;
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
  readonly outcome?: 'error';
  readonly request: CapturedPayload;
  /**
   * The event says AVAILABLE but the request can no longer be rebuilt from disk:
   * a payload file of its chain was deleted or damaged after capture.
   */
  readonly requestPayloadMissing: boolean;
}

export interface InspectorSessionIdentity {
  readonly sessionId: string;
  readonly title?: string;
  readonly agentName?: string;
  readonly createdAtMs: number;
  readonly historyRelativeDir?: string;
}

export type InspectorSessionSource = 'electron' | 'tui';

export interface InspectorSessionSummary extends InspectorSessionIdentity {
  readonly updatedAtMs: number;
  readonly source: InspectorSessionSource;
}
