// Test fixture copied verbatim from local-runtime-v2 `src/service/session-system/messages/history/mutation/session-history-coordination.ts`; Harness tests must not import the desktop Host.

export interface SessionHistoryIoLane {
  run<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
}

/** Full compaction lifetime is independent of the short physical JSONL I/O lane. */
export interface SessionHistoryCompactionBarrier {
  begin(sessionId: string, attemptId: string, turnId?: string): Promise<void>;
  end(sessionId: string, attemptId: string): void;
  endTurn(sessionId: string, turnId: string): void;
  run<T>(sessionId: string, capture: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export function createSessionHistoryCompactionBarrier(): SessionHistoryCompactionBarrier {
  const lane = createSessionHistoryIoLane();
  const active = new Map<string, { attemptId: string; turnId?: string; release(): void }>();
  return {
    async begin(sessionId, attemptId, turnId) {
      const release = await lane.acquire(sessionId);
      active.set(sessionId, { attemptId, turnId, release });
    },
    end: (sessionId, attemptId) => {
      const entry = active.get(sessionId);
      if (entry?.attemptId !== attemptId) return;
      active.delete(sessionId);
      entry.release();
    },
    endTurn: (sessionId, turnId) => {
      const entry = active.get(sessionId);
      if (entry?.turnId !== turnId) return;
      active.delete(sessionId);
      entry.release();
    },
    async run(sessionId, capture, signal) {
      if (!signal) return lane.run(sessionId, capture);
      signal.throwIfAborted();
      let aborted!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        aborted = () => reject(signal.reason);
        signal.addEventListener('abort', aborted, { once: true });
      });
      const pending = lane.run(sessionId, async () => {
        signal.removeEventListener('abort', aborted);
        signal.throwIfAborted();
        return capture();
      });
      try {
        return await Promise.race([pending, cancelled]);
      } finally {
        signal.removeEventListener('abort', aborted);
      }
    },
  };
}

/** Serializes physical history I/O shared by the canonical provider and mutation adapter. */
export function createSessionHistoryIoLane(): SessionHistoryIoLane & {
  acquire(sessionId: string): Promise<() => void>;
} {
  const lanes = new Map<string, Promise<void>>();
  async function acquire(sessionId: string): Promise<() => void> {
    const previous = lanes.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    lanes.set(sessionId, current);
    await previous;
    return () => {
      release();
      if (lanes.get(sessionId) === current) lanes.delete(sessionId);
    };
  }
  return {
    acquire,
    async run(sessionId, operation) {
      const release = await acquire(sessionId);
      try {
        return await operation();
      } finally {
        release();
      }
    },
  };
}
