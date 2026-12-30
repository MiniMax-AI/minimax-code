import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

import type { ReadonlySqliteQueryStatement, ReadonlySqliteWorkerOptions } from './contracts.js';
import { READONLY_SQLITE_WORKER_SCRIPT, resolveBetterSqlite3Path } from './worker-script.js';

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

interface PendingRequest {
  readonly resolve: (results: unknown[]) => void;
  readonly reject: (error: Error) => void;
}

export class ReadonlySqliteWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly resolvedSqliteModulePath: string | undefined;

  constructor(private readonly options: ReadonlySqliteWorkerOptions) {
    this.resolvedSqliteModulePath = resolveBetterSqlite3Path(options.sqlite3ModulePath, options.db);
  }

  isAvailable(): boolean {
    return (
      !this.closed &&
      Boolean(this.resolvedSqliteModulePath) &&
      Boolean(this.options.databasePath) &&
      this.options.databasePath !== ':memory:' &&
      existsSync(this.options.databasePath)
    );
  }

  async executeBatch(statements: readonly ReadonlySqliteQueryStatement[]): Promise<unknown[]> {
    if (statements.length === 0) return [];
    const worker = this.ensureWorker();
    const id = this.nextId++;
    this.clearIdleTimer();
    try {
      return await new Promise<unknown[]>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        worker.postMessage({ type: 'batch', id, statements });
      });
    } finally {
      if (this.pending.size === 0) this.armIdleTimer();
    }
  }

  async queryAll<T = unknown>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const [rows] = await this.executeBatch([{ sql, params, mode: 'all' }]);
    return (rows as T[] | undefined) ?? [];
  }

  async queryGet<T = unknown>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T | undefined> {
    const [row] = await this.executeBatch([{ sql, params, mode: 'get' }]);
    return row as T | undefined;
  }

  close(): void {
    this.closed = true;
    this.disposeWorker(new Error('ReadonlySqliteWorkerClient closed'));
  }

  async closeAsync(): Promise<void> {
    this.closed = true;
    const current = this.worker;
    this.disposeWorker(new Error('ReadonlySqliteWorkerClient closed'));
    if (!current) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        finish();
      }, 250);
      timer.unref?.();
      current.once('exit', finish);
    });
    try {
      await current.terminate();
    } catch {
      // Worker already exited.
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    if (!this.isAvailable() || !this.resolvedSqliteModulePath) {
      throw new Error('Readonly SQLite worker is unavailable');
    }
    const worker = new Worker(READONLY_SQLITE_WORKER_SCRIPT, {
      eval: true,
      workerData: {
        databasePath: this.options.databasePath,
        sqlite3ModulePath: this.resolvedSqliteModulePath,
      },
    });
    worker.unref();
    worker.on(
      'message',
      (msg: { id?: number; ok?: boolean; results?: unknown[]; error?: string }) => {
        if (typeof msg?.id !== 'number') return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.results ?? []);
        else entry.reject(new Error(msg.error ?? 'Readonly SQLite worker query failed'));
      },
    );
    worker.on('error', (err) => {
      this.disposeWorker(err instanceof Error ? err : new Error(String(err)));
    });
    worker.on('exit', (code) => {
      if (this.worker === worker) {
        this.worker = null;
        this.failPending(new Error(`Readonly SQLite worker exited (${String(code)})`));
      }
    });
    this.worker = worker;
    return worker;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const timeoutMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (timeoutMs <= 0 || !this.worker) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) {
        this.disposeWorker(new Error('Readonly SQLite worker idle timeout'));
      }
    }, timeoutMs);
    this.idleTimer.unref?.();
  }

  private failPending(error: Error): void {
    for (const [, req] of this.pending) req.reject(error);
    this.pending.clear();
  }

  private disposeWorker(reason: Error): void {
    this.clearIdleTimer();
    const current = this.worker;
    this.worker = null;
    this.failPending(reason);
    if (current) {
      try {
        current.postMessage({ type: 'close' });
      } catch {
        // Worker already exited.
      }
    }
  }
}
