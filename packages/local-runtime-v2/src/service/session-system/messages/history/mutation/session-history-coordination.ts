export interface SessionHistoryIoLane {
  run<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
}

export interface SessionHistoryActivity {
  version(sessionId: string): number;
  notify(sessionId: string): void;
  waitForChange(sessionId: string, afterVersion: number, timeoutMs: number): Promise<boolean>;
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

/** Lossless versioned notification used when Display commits just before canonical history. */
export function createSessionHistoryActivity(): SessionHistoryActivity {
  const versions = new Map<string, number>();
  const waiters = new Map<string, Set<HistoryActivityWaiter>>();
  return {
    version: (sessionId) => versions.get(sessionId) ?? 0,
    notify: (sessionId) => {
      const next = (versions.get(sessionId) ?? 0) + 1;
      versions.set(sessionId, next);
      for (const waiter of waiters.get(sessionId) ?? []) {
        if (next > waiter.afterVersion) waiter.settle(true);
      }
    },
    waitForChange: (sessionId, afterVersion, timeoutMs) => {
      if ((versions.get(sessionId) ?? 0) > afterVersion) return Promise.resolve(true);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const entries = waiters.get(sessionId) ?? new Set<HistoryActivityWaiter>();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waiter: HistoryActivityWaiter = {
          afterVersion,
          settle: (changed) => {
            if (!entries.delete(waiter)) return;
            if (timer) clearTimeout(timer);
            if (entries.size === 0) waiters.delete(sessionId);
            resolve(changed);
          },
        };
        entries.add(waiter);
        waiters.set(sessionId, entries);
        timer = setTimeout(() => waiter.settle(false), Math.floor(timeoutMs));
        timer.unref?.();
      });
    },
  };
}

interface HistoryActivityWaiter {
  readonly afterVersion: number;
  readonly settle: (changed: boolean) => void;
}
