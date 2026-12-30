import { settleInBackground } from '../../plugin-system-helpers.js';

/**
 * A marketplace syncs at most once per this interval, manual refreshes included.
 * @internal Exported for focused auto-sync timing tests.
 */
export const AUTO_SYNC_MIN_INTERVAL_MS = 10 * 60_000;
/** @internal Exported for focused auto-sync timing tests. */
export const AUTO_SYNC_FIRST_TICK_MS = 30_000;
const TICK_INTERVAL_MS = 60_000;

export interface AutoSyncTarget {
  /** Git marketplaces with auto-update enabled and their last successful sync. */
  candidates(): Promise<readonly { readonly name: string; readonly lastSyncedAtMs?: number }[]>;
  /** Refreshes one marketplace and updates its eligible Plugins. */
  sync(name: string): Promise<void>;
}

/**
 * Background sync of marketplaces with auto-update enabled. Failed attempts
 * also count toward the interval, so an unreachable host is not polled on
 * every tick. Failures only reach `onError` (logs and metrics).
 */
export class AutoUpdater {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;
  private readonly lastAttemptAt = new Map<string, number>();

  constructor(
    private readonly target: AutoSyncTarget,
    private readonly options: {
      readonly now: () => number;
      readonly onError: (error: unknown) => void;
    },
  ) {}

  start(): void {
    if (this.timer || this.stopped) return;
    this.schedule(AUTO_SYNC_FIRST_TICK_MS);
  }

  /** Stops scheduling and waits for a sync already in progress. */
  async dispose(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.running;
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.running = this.tick();
      settleInBackground(this.running);
    }, delayMs);
    // Background sync never keeps the host process alive.
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    try {
      for (const candidate of await this.target.candidates()) {
        if (this.stopped) return;
        await this.syncWhenDue(candidate);
      }
    } catch (error) {
      this.options.onError(error);
    } finally {
      if (!this.stopped) this.schedule(TICK_INTERVAL_MS);
    }
  }

  private async syncWhenDue(candidate: {
    readonly name: string;
    readonly lastSyncedAtMs?: number;
  }): Promise<void> {
    const now = this.options.now();
    const last = Math.max(
      candidate.lastSyncedAtMs ?? 0,
      this.lastAttemptAt.get(candidate.name) ?? 0,
    );
    if (now - last < AUTO_SYNC_MIN_INTERVAL_MS) return;
    this.lastAttemptAt.set(candidate.name, now);
    try {
      await this.target.sync(candidate.name);
    } catch (error) {
      this.options.onError(error);
    }
  }
}
