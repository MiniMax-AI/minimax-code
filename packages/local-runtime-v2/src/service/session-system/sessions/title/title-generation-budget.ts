/** One title task owns preparation, model retries and backoff under the same deadline. */
export class TitleGenerationBudget {
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
  private readonly timeoutController = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(timeoutMs: number, signals: readonly AbortSignal[] = [], deadlineAt?: number) {
    if (!Number.isFinite(timeoutMs) || (deadlineAt !== undefined && !Number.isFinite(deadlineAt))) {
      throw new RangeError('Title budget must be finite');
    }
    const localDeadline = Date.now() + Math.max(0, timeoutMs);
    this.deadlineAt = Math.min(localDeadline, deadlineAt ?? localDeadline);
    this.signal = AbortSignal.any([...signals, this.timeoutController.signal]);
    this.timer = setTimeout(() => this.expire(), Math.max(0, this.deadlineAt - Date.now()));
    this.timer.unref?.();
  }

  get remainingMs(): number {
    const remaining = Math.max(0, this.deadlineAt - Date.now());
    if (remaining === 0) this.expire();
    return this.signal.aborted ? 0 : remaining;
  }

  assertActive(): void {
    this.signal.throwIfAborted();
    // Also check wall time after non-cooperative preparation or a late result.
    if (this.remainingMs === 0) this.signal.throwIfAborted();
  }

  async waitForRetry(delayMs: number): Promise<boolean> {
    if (this.signal.aborted || !Number.isFinite(delayMs) || this.remainingMs === 0) return false;
    if (delayMs <= 0) return true;
    if (delayMs >= this.remainingMs) return false;
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      timer.unref?.();
      this.signal.addEventListener('abort', finish, { once: true });
      if (this.signal.aborted) finish();
    });
    return this.remainingMs > 0;
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  private expire(): void {
    this.timeoutController.abort(new DOMException('Title request timed out', 'TimeoutError'));
  }
}
