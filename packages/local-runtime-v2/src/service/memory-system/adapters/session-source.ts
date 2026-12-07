import type {
  MemoryHistorySnapshotV1,
  SessionCaptureCandidate,
  SessionMemoryContextResult,
  SessionMemorySource,
} from '../contracts.js';

/**
 * Port to the SessionSystem for reading raw session data.
 * The adapter normalizes and sanitizes per §2.4.
 */
export interface SessionSystemPort {
  getSessionContext(sessionId: string): Promise<SessionMemoryContextResult>;
  getSessionHistory(input: {
    readonly sessionId: string;
    readonly maxInputTokens: number;
  }): Promise<
    | { readonly status: 'found'; readonly snapshot: MemoryHistorySnapshotV1 }
    | { readonly status: 'not-found' | 'invalid' | 'ineligible' }
  >;
  getCurrentRevision(sessionId: string): Promise<string | 'not-found'>;
  listCaptureCandidates(input: {
    readonly createdBeforeMs: number;
    readonly excludeSessionIds: readonly string[];
    readonly idleForMs: number;
    readonly maxAgeDays: number;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<{
    readonly candidates: readonly SessionCaptureCandidate[];
    readonly nextCursor?: string;
  }>;
}

export class SessionMemorySourceAdapter implements SessionMemorySource {
  constructor(private readonly port: SessionSystemPort) {}

  readContext(sessionId: string): Promise<SessionMemoryContextResult> {
    return this.port.getSessionContext(sessionId);
  }

  readHistory(input: {
    readonly sessionId: string;
    readonly maxInputTokens: number;
  }): Promise<
    | { readonly status: 'found'; readonly snapshot: MemoryHistorySnapshotV1 }
    | { readonly status: 'not-found' | 'invalid' | 'ineligible' }
  > {
    return this.port.getSessionHistory(input);
  }

  currentRevision(sessionId: string): Promise<string | 'not-found'> {
    return this.port.getCurrentRevision(sessionId);
  }

  listCaptureCandidates(input: {
    readonly createdBeforeMs: number;
    readonly excludeSessionIds: readonly string[];
    readonly idleForMs: number;
    readonly maxAgeDays: number;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<{
    readonly candidates: readonly SessionCaptureCandidate[];
    readonly nextCursor?: string;
  }> {
    return this.port.listCaptureCandidates(input);
  }
}
