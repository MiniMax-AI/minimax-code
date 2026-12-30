import { readFileSync } from 'node:fs';
import os from 'node:os';

import type { LocalSandboxInvocationIdentity } from '@mavis/agent-tools/desktop';

import { isHeavyCompileOrTestCommand } from './classifier.js';
import type {
  HeavyCommandAcquireInput,
  HeavyCommandMemoryGateOptions,
  HeavyCommandPermit,
} from './contracts.js';

const DEFAULT_HEAVY_COMMAND_MIN_FREE_BYTES = 1200 * 1024 * 1024;
const DEFAULT_HEAVY_COMMAND_MAX_WAIT_MS = 15_000;
const DEFAULT_HEAVY_COMMAND_POLL_MS = 500;

interface SystemMemoryInfoSnapshot {
  readonly total: number;
  readonly free: number;
  readonly available?: number;
  readonly fileBacked?: number;
  readonly purgeable?: number;
}

interface AvailableMemoryReaderDeps {
  readonly platform?: NodeJS.Platform;
  readonly getSystemMemoryInfo?: () => SystemMemoryInfoSnapshot;
  readonly readProcMeminfo?: () => string;
  readonly freemem?: () => number;
}

function clampKiB(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function parseLinuxMemAvailableBytes(meminfo: string): number | undefined {
  const match = /^MemAvailable:\s*(\d+)\s*kB$/imu.exec(meminfo);
  if (!match?.[1]) return undefined;
  const kib = Number.parseInt(match[1], 10);
  return Number.isFinite(kib) && kib >= 0 ? kib * 1024 : undefined;
}

function resolveSystemMemoryInfoGetter(
  override?: () => SystemMemoryInfoSnapshot,
): (() => unknown) | undefined {
  if (override) return override;
  const candidate: unknown = Reflect.get(process, 'getSystemMemoryInfo');
  return typeof candidate === 'function' ? () => candidate.call(process) : undefined;
}

function computeAvailableBytesFromInfo(
  rawInfo: unknown,
  platform: NodeJS.Platform,
): number | undefined {
  if (!rawInfo || typeof rawInfo !== 'object') return undefined;
  const totalKiB = clampKiB(Reflect.get(rawInfo, 'total'));
  if (totalKiB <= 0) return undefined;
  let availKiB = clampKiB(Reflect.get(rawInfo, 'free'));
  if (platform === 'darwin') {
    availKiB += clampKiB(Reflect.get(rawInfo, 'fileBacked'));
    availKiB += clampKiB(Reflect.get(rawInfo, 'purgeable'));
  } else if (platform === 'linux' && typeof Reflect.get(rawInfo, 'available') === 'number') {
    availKiB = clampKiB(Reflect.get(rawInfo, 'available'));
  }
  return Math.min(availKiB, totalKiB) * 1024;
}

function readLinuxProcAvailableBytes(readProc?: () => string): number | undefined {
  try {
    const text = (readProc ?? (() => readFileSync('/proc/meminfo', 'utf8')))();
    return parseLinuxMemAvailableBytes(text);
  } catch {
    return undefined;
  }
}

/**
 * Platform-aware available memory reader aligned with `miniapp/memory/pressure`
 * and Electron's `availableSystemMemoryBytes`.
 *
 * @internal
 */
export function readAvailableSystemMemoryBytes(deps: AvailableMemoryReaderDeps = {}): number {
  const platform = deps.platform ?? process.platform;
  const getter = resolveSystemMemoryInfoGetter(deps.getSystemMemoryInfo);
  if (getter) {
    try {
      const computed = computeAvailableBytesFromInfo(getter(), platform);
      if (computed !== undefined) return computed;
    } catch {
      // Fall through to OS-specific Node fallback.
    }
  }
  if (platform === 'darwin') return Number.POSITIVE_INFINITY;
  if (platform === 'linux') {
    const linuxBytes = readLinuxProcAvailableBytes(deps.readProcMeminfo);
    if (linuxBytes !== undefined) return linuxBytes;
  }
  return (deps.freemem ?? os.freemem)();
}

/**
 * Memory admission gate for heavy compiler/bundler/test-runner commands started
 * as `explicit_background` tasks.
 *
 * Foreground user commands (`direct_foreground` and `managed_foreground`) pass
 * through with zero delay. Only `explicit_background` tasks pause briefly (up to
 * `maxWaitMs`, fail-open) while system available memory is below `minFreeBytes`,
 * avoiding background multi-compiler pagefile thrashing.
 */
export class HeavyCommandMemoryGate {
  private readonly minFreeBytes: number;
  private readonly maxWaitMs: number;
  private readonly pollMs: number;
  private readonly readFreeMemoryBytes: () => number;
  private readonly now: () => number;
  private readonly waiters = new Set<() => void>();

  constructor(options: HeavyCommandMemoryGateOptions = {}) {
    this.minFreeBytes = options.minFreeBytes ?? DEFAULT_HEAVY_COMMAND_MIN_FREE_BYTES;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_HEAVY_COMMAND_MAX_WAIT_MS;
    this.pollMs = options.pollMs ?? DEFAULT_HEAVY_COMMAND_POLL_MS;
    this.readFreeMemoryBytes =
      options.readFreeMemoryBytes ?? (() => readAvailableSystemMemoryBytes());
    this.now = options.now ?? Date.now;
  }

  async acquire(input: HeavyCommandAcquireInput): Promise<HeavyCommandPermit> {
    if (!isHeavyCompileOrTestCommand(input.command)) {
      return { waitedMs: 0, release: () => undefined };
    }
    if (input.signal?.aborted) {
      throw new Error('aborted');
    }
    const waitedMs = this.shouldThrottle(input.identity)
      ? await this.waitForAvailableMemory(input.signal)
      : 0;
    return this.createWakePermit(waitedMs);
  }

  private shouldThrottle(identity: LocalSandboxInvocationIdentity): boolean {
    return identity.operationClass === 'explicit_background';
  }

  private async waitForAvailableMemory(signal?: AbortSignal): Promise<number> {
    const startedAt = this.now();
    const deadline = startedAt + this.maxWaitMs;
    while (this.readFreeMemoryBytes() < this.minFreeBytes) {
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      await this.sleepOrWake(Math.min(this.pollMs, remaining), signal);
    }
    return Math.max(0, this.now() - startedAt);
  }

  private sleepOrWake(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(onWake);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const onWake = () => finish();
      const onAbort = () => finish(new Error('aborted'));
      const timer = setTimeout(onWake, ms);
      timer.unref?.();
      this.waiters.add(onWake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private createWakePermit(waitedMs: number): HeavyCommandPermit {
    let released = false;
    return {
      waitedMs,
      release: () => {
        if (released) return;
        released = true;
        for (const wake of this.waiters) wake();
      },
    };
  }
}

export const sharedHeavyCommandMemoryGate = new HeavyCommandMemoryGate();
