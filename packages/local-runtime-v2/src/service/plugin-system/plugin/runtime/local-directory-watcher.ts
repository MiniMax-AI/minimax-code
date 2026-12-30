import { watch, type FSWatcher } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import {
  deferred,
  settleInBackground,
  waitUntilSettledOrDeadline,
  type Deferred,
} from '../../plugin-system-helpers.js';

const DEFAULT_DEBOUNCE_MS = 150;
const EVENT_DELIVERY_GRACE_MS = 20;
const DEFAULT_ADMISSION_WAIT_TIMEOUT_MS = 20_000;

export interface LocalPluginDirectoryWatcherPort {
  start(): Promise<void>;
  whenIdle(): Promise<void>;
  /** Re-reads the watched roots after the set of linked roots changed. */
  refreshRoots?(): Promise<void>;
  close(): void;
}

export interface LocalPluginWatchRoots {
  /** `<dataDir>/plugins`; created when missing. */
  readonly owned: string;
  /** Linked roots are watched in place and never created. */
  readonly linked?: () => Promise<readonly string[]>;
}

/**
 * Coalesces external changes below `<dataDir>/plugins` and every linked root
 * into one runtime rebuild.
 * @internal Exported for focused watcher tests; owners use `createLocalPluginDirectoryWatcher`.
 */
export class LocalPluginDirectoryWatcher implements LocalPluginDirectoryWatcherPort {
  private readonly watchers = new Map<string, FSWatcher>();
  private timer: NodeJS.Timeout | undefined;
  private idle: Deferred<void> | undefined;
  private requestedGeneration = 0;
  private running = false;
  private started = false;
  private closed = false;

  constructor(
    private readonly roots: LocalPluginWatchRoots,
    private readonly onChange: () => Promise<void>,
    private readonly debounceMs = DEFAULT_DEBOUNCE_MS,
    private readonly admissionWaitTimeoutMs = DEFAULT_ADMISSION_WAIT_TIMEOUT_MS,
  ) {}

  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    try {
      await mkdir(this.roots.owned, { recursive: true });
    } catch {
      // Native watching is an optimization. Explicit Marketplace refresh and
      // mutation APIs remain available when the platform cannot create it.
    }
    await this.refreshRoots();
  }

  async refreshRoots(): Promise<void> {
    if (!this.started || this.closed) return;
    let linked: readonly string[] = [];
    try {
      linked = (await this.roots.linked?.()) ?? [];
    } catch {
      // An unreadable link registry leaves only the owned root watched.
    }
    if (this.closed) return;
    const desired = new Set([this.roots.owned, ...linked]);
    for (const [root, watcher] of this.watchers) {
      if (desired.has(root)) continue;
      watcher.close();
      this.watchers.delete(root);
    }
    for (const root of desired) {
      if (!this.watchers.has(root)) this.watchRoot(root);
    }
  }

  protected createWatcher(root: string, onChange: () => void): FSWatcher {
    return watch(root, { persistent: false, recursive: true }, onChange);
  }

  async whenIdle(): Promise<void> {
    // A filesystem write can resolve before its native watch event is
    // delivered. Give the OS a short delivery window before observing `idle`
    // so a turn admitted immediately after Plugin Creator finishes sees the
    // resulting publication. The debounce wait is paid only after a change.
    await new Promise<void>((resolve) => setTimeout(resolve, EVENT_DELIVERY_GRACE_MS));
    const idle = this.idle?.promise;
    if (idle) await waitUntilSettledOrDeadline(idle, this.admissionWaitTimeoutMs);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.running) this.settleIdle();
  }

  private watchRoot(root: string): void {
    let watcher: FSWatcher;
    try {
      watcher = this.createWatcher(root, () => this.markChanged());
    } catch {
      // A missing linked root is listed as unavailable; a later refresh retries.
      return;
    }
    this.watchers.set(root, watcher);
    // A watcher error must not surface as an uncaught EventEmitter error and
    // terminate the Desktop process. Keep the last published snapshot and the
    // other roots; the explicit Marketplace refresh remains the recovery path.
    watcher.on('error', () => {
      watcher.close();
      if (this.watchers.get(root) === watcher) this.watchers.delete(root);
      if (this.watchers.size === 0) {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        if (!this.running) this.settleIdle();
      }
    });
  }

  private markChanged(): void {
    if (this.closed) return;
    this.requestedGeneration += 1;
    this.idle ??= deferred<void>();
    this.schedule();
  }

  private schedule(): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // The callback owns its fail-open boundary; the watcher must stay alive
      // after a malformed, partially-written custom Plugin is observed.
      settleInBackground(this.flushSafely());
    }, this.debounceMs);
  }

  private async flushSafely(): Promise<void> {
    try {
      await this.flush();
    } catch {
      // The next filesystem event retries after an incomplete external write.
    }
  }

  private async flush(): Promise<void> {
    if (this.closed || this.running) return;
    this.running = true;
    const generation = this.requestedGeneration;
    try {
      await this.onChange();
    } finally {
      this.running = false;
      if (!this.closed && generation !== this.requestedGeneration) {
        this.schedule();
      } else {
        this.settleIdle();
      }
    }
  }

  private settleIdle(): void {
    this.idle?.resolve();
    this.idle = undefined;
  }
}

/**
 * Watches `<dataDir>/plugins` and every linked root unless the owner supplies
 * its own watcher (test seam).
 */
export function createLocalPluginDirectoryWatcher(
  owner: {
    readonly dataDir: string;
    readonly localDirectoryWatcherFactory?: (
      onChange: () => Promise<void>,
    ) => LocalPluginDirectoryWatcherPort;
  },
  onChange: () => Promise<void>,
  linked?: LocalPluginWatchRoots['linked'],
): LocalPluginDirectoryWatcherPort {
  return owner.localDirectoryWatcherFactory
    ? owner.localDirectoryWatcherFactory(onChange)
    : new LocalPluginDirectoryWatcher(
        { owned: path.join(owner.dataDir, 'plugins'), ...(linked ? { linked } : {}) },
        onChange,
      );
}
