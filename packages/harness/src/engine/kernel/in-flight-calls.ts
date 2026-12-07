/** Engine API entry a closed instance rejects. */
export type HarnessCallEntry = 'run' | 'compact';

/** Rejection of `run` or `compact` once `lifecycle.close()` has started. */
export class HarnessClosedError extends Error {
  constructor(readonly entry: HarnessCallEntry) {
    super(`Harness is closed; ${entry} was rejected.`);
    this.name = 'HarnessClosedError';
  }
}

/**
 * Admits runs and compactions until close starts and keeps the ones in flight,
 * so close can wait for them before the instance releases what it owns.
 */
export class InFlightCalls {
  private readonly pending = new Set<Promise<unknown>>();
  private closing: Promise<void> | undefined;

  /** Starts `call` unless close has started; a closed instance rejects without calling it. */
  admit<T>(entry: HarnessCallEntry, call: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new HarnessClosedError(entry));
    return this.track(call());
  }

  /**
   * Stops admission, waits for the calls in flight (at most `drainTimeoutMs`
   * when set; 0 does not wait) and then runs `release`. Calls still running
   * at that point are not awaited. Every call returns the first call's Promise.
   */
  close(release: () => Promise<void>, drainTimeoutMs: number | undefined): Promise<void> {
    this.closing ??= this.drainAndRelease(release, drainTimeoutMs);
    return this.closing;
  }

  /** Keeps `call` in `pending` until it settles; its outcome passes through unchanged. */
  private async track<T>(call: Promise<T>): Promise<T> {
    this.pending.add(call);
    try {
      return await call;
    } finally {
      this.pending.delete(call);
    }
  }

  private async drainAndRelease(
    release: () => Promise<void>,
    timeoutMs: number | undefined,
  ): Promise<void> {
    await this.drain(timeoutMs);
    await release();
  }

  private async drain(timeoutMs: number | undefined): Promise<void> {
    if (timeoutMs !== undefined && timeoutMs <= 0) return;
    const settled = Promise.allSettled(this.pending);
    if (timeoutMs === undefined) {
      await settled;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([settled, expired]);
    } finally {
      clearTimeout(timer);
    }
  }
}
