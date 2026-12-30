export interface ComputerUseState {
  readonly enabled: boolean;
  readonly inflightCount: number;
  readonly lastChangedAtMs: number;
}

export interface ComputerUsePreferenceStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

let enabled = false;
let lastChangedAtMs = 0;
const abortControllers = new Set<AbortController>();

export function setComputerUseEnabled(next: boolean, changedAtMs?: number): ComputerUseState {
  if (enabled !== next) {
    enabled = next;
    lastChangedAtMs = Math.max(Date.now(), lastChangedAtMs + 1);
    if (!next) abortAllComputerUse();
  }
  if (changedAtMs !== undefined) lastChangedAtMs = changedAtMs;
  return snapshotComputerUseState();
}

export function registerComputerUseAbortController(controller: AbortController): () => void {
  abortControllers.add(controller);
  return () => abortControllers.delete(controller);
}

/**
 * The runtime control endpoint can abort calls independently of the agent turn. Every
 * call registers before dispatch, so setEnabled(false) and /computer-use/abort reach the
 * actual CUA transport; `signal` also aborts with the turn. Call `release` when done.
 */
export function registerComputerUseCall(turnSignal: AbortSignal | undefined): {
  readonly signal: AbortSignal;
  readonly release: () => void;
} {
  const control = new AbortController();
  const unregister = registerComputerUseAbortController(control);
  const combined = new AbortController();
  const abort = () => combined.abort();
  for (const signal of [turnSignal, control.signal]) {
    if (signal?.aborted) combined.abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }
  return {
    signal: combined.signal,
    release: () => {
      turnSignal?.removeEventListener('abort', abort);
      control.signal.removeEventListener('abort', abort);
      unregister();
    },
  };
}

export function abortAllComputerUse(): number {
  let count = 0;
  for (const controller of [...abortControllers]) {
    if (!controller.signal.aborted) {
      controller.abort();
      count += 1;
    }
  }
  return count;
}

export function snapshotComputerUseState(): ComputerUseState {
  return { enabled, inflightCount: abortControllers.size, lastChangedAtMs };
}

export function isComputerUseEnabled(): boolean {
  return enabled;
}
