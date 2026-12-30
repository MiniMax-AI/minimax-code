import { access } from 'node:fs/promises';

import { CanonicalHistoryJsonlDataSource } from '../../../../infra/file/canonical-history.js';
import type {
  CanonicalHistoryEnvelope,
  CanonicalHistoryJsonlDataSourceOptions,
} from '../../../../infra/file/canonical-history.js';
import type { CanonicalHistoryFileAdapter } from './canonical-history-contract.js';

/**
 * Decoded history kept across reads, summed over every Session this adapter serves. The budget
 * counts file bytes; line-by-line decoding keeps the records at about 1.1x that on real histories.
 * Capped at 48 MiB with a 3-minute idle TTL so switching through heavy sessions does not retain
 * 256+ MiB of decoded histories indefinitely in NodeService heap.
 */
export const DEFAULT_DECODED_HISTORY_CACHE_BYTES = 48 * 1024 * 1024;
/** Bounds bookkeeping for Sessions whose history is tiny or was never read. */
const MAX_CACHED_HISTORY_FILES = 64;
export const DEFAULT_DECODED_HISTORY_IDLE_TTL_MS = 3 * 60 * 1000;

export interface CreateCanonicalHistoryFileAdapterOptions {
  /** Internal provider only: returned records remain private and immutable. */
  readonly reuseDecodedRecords?: boolean;
  /** Byte budget for reused decoded records; least recently read files are dropped first. */
  readonly decodedCacheBytes?: number;
  /** Idle retention window (ms) before unused decoded records are dropped; <= 0 disables TTL. */
  readonly decodedCacheIdleTtlMs?: number;
  readonly nowMs?: () => number;
  readonly onMalformedLine?: CanonicalHistoryJsonlDataSourceOptions['onMalformedLine'];
}

export function createCanonicalHistoryFileAdapter(
  options: CreateCanonicalHistoryFileAdapterOptions = {},
): CanonicalHistoryFileAdapter {
  return new JsonlCanonicalHistoryFileAdapter(options);
}

interface CachedHistoryEntry {
  readonly source: CanonicalHistoryJsonlDataSource;
  lastAccessedAtMs: number;
}

class JsonlCanonicalHistoryFileAdapter implements CanonicalHistoryFileAdapter {
  /** Insertion order is recency order: every access moves the file to the end. */
  private readonly cachedSources = new Map<string, CachedHistoryEntry>();
  private readonly nowMs: () => number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: CreateCanonicalHistoryFileAdapterOptions) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  async targetExists(path: string) {
    return exists(path);
  }
  async readTarget(path: string) {
    if (!(await exists(path))) return undefined;
    return this.source(path).readActive();
  }
  async readTargetStrict(path: string) {
    if (!(await exists(path))) return undefined;
    return this.cachedRead(path, (source) => source.readActiveStrict());
  }
  async readActive(path: string) {
    return this.source(path).readActive();
  }
  async readActiveStrict(path: string) {
    return this.cachedRead(path, (source) => source.readActiveStrict());
  }
  async readEnvelopesStrict(path: string) {
    return this.cachedRead(path, (source) => source.readEnvelopesStrict());
  }
  async readStrict(path: string) {
    return this.source(path).readStrict();
  }
  async publishInitial(path: string, records: readonly CanonicalHistoryEnvelope[]) {
    return this.source(path).publishInitial(records);
  }
  async append(
    path: string,
    records: readonly CanonicalHistoryEnvelope[],
    verifiedActive?: readonly CanonicalHistoryEnvelope[],
  ) {
    await this.source(path).append(records, verifiedActive);
  }
  async replace(path: string, records: readonly CanonicalHistoryEnvelope[]) {
    await this.source(path).replace(records);
  }
  async replaceActive(path: string, records: readonly CanonicalHistoryEnvelope[]) {
    await this.source(path).replaceActive(records);
  }
  async publishSnapshot(snapshotPath: string, records: readonly CanonicalHistoryEnvelope[]) {
    // Snapshots are written once and never read through the cache.
    return this.createSource(snapshotPath).publishSnapshot(snapshotPath, records);
  }

  forget(path: string) {
    this.cachedSources.delete(path);
    if (this.cachedSources.size === 0 && this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async cachedRead(
    path: string,
    read: (source: CanonicalHistoryJsonlDataSource) => Promise<CanonicalHistoryEnvelope[]>,
  ): Promise<CanonicalHistoryEnvelope[]> {
    this.evictExpiredSources(path);
    try {
      return await read(this.source(path));
    } finally {
      this.trimCachedSources(path);
      this.scheduleIdleSweep();
    }
  }

  private source(path: string): CanonicalHistoryJsonlDataSource {
    if (!this.options.reuseDecodedRecords) return this.createSource(path);
    const now = this.nowMs();
    const existing = this.cachedSources.get(path);
    const entry: CachedHistoryEntry = existing
      ? { source: existing.source, lastAccessedAtMs: now }
      : { source: this.createSource(path), lastAccessedAtMs: now };
    this.cachedSources.delete(path);
    this.cachedSources.set(path, entry);
    return entry.source;
  }

  private createSource(path: string): CanonicalHistoryJsonlDataSource {
    return new CanonicalHistoryJsonlDataSource({
      activePath: path,
      reuseDecodedRecords: this.options.reuseDecodedRecords,
      ...(this.options.onMalformedLine ? { onMalformedLine: this.options.onMalformedLine } : {}),
    });
  }

  private idleTtlMs(): number {
    return this.options.decodedCacheIdleTtlMs ?? DEFAULT_DECODED_HISTORY_IDLE_TTL_MS;
  }

  private evictExpiredSources(keepPath?: string): void {
    const ttlMs = this.idleTtlMs();
    if (ttlMs <= 0 || this.cachedSources.size === 0) return;
    const cutoff = this.nowMs() - ttlMs;
    for (const [path, entry] of this.cachedSources) {
      if (path === keepPath) continue;
      if (entry.lastAccessedAtMs <= cutoff) {
        this.cachedSources.delete(path);
      }
    }
  }

  private scheduleIdleSweep(): void {
    if (!this.options.reuseDecodedRecords) return;
    const ttlMs = this.idleTtlMs();
    if (ttlMs <= 0 || this.cachedSources.size === 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.evictExpiredSources();
      if (this.cachedSources.size > 0) this.scheduleIdleSweep();
    }, ttlMs);
    this.idleTimer.unref?.();
  }

  /** Drops least recently read files until the decoded records fit the budget. */
  private trimCachedSources(keepPath: string): void {
    const budget = this.options.decodedCacheBytes ?? DEFAULT_DECODED_HISTORY_CACHE_BYTES;
    let total = 0;
    for (const entry of this.cachedSources.values()) total += entry.source.cachedBytes();
    for (const [path, entry] of this.cachedSources) {
      if (total <= budget && this.cachedSources.size <= MAX_CACHED_HISTORY_FILES) return;
      if (path === keepPath) continue;
      total -= entry.source.cachedBytes();
      this.cachedSources.delete(path);
    }
  }
}
async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
function isMissing(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
