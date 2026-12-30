

/**
 * Process-local timing for the logical turn currently owned by a session.
 *
 * This deliberately lives above PiTurnRunner: one logical local-runtime turn
 * may invoke the runner more than once while output safety regenerates a
 * response. Persisting this state would also be incorrect because a runtime
 * crash cannot resume the in-flight work and would leave a stale running row.
 */
export interface LocalActiveTurnTiming {
  readonly sessionId: string;
  readonly turnId: string;
  readonly source?: string;
  readonly startedAtMs: number;
  readonly endedAtMs?: number;
  readonly phase: 'running' | 'settling';
}

export interface LocalActiveTurnTimingReader {
  getBySession(sessionId: string): LocalActiveTurnTiming | undefined;
  getByTurn(sessionId: string, turnId: string): LocalActiveTurnTiming | undefined;
  elapsedSeconds(timing: LocalActiveTurnTiming): number;
  onFinished(listener: FinishedListener): () => void;
}

type FinishedListener = (timing: LocalActiveTurnTiming) => void;
