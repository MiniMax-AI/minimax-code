import type { StorageCleanupHost } from '@mavis/shared/storage-cleanup';
import type { GlobalEvent } from '@mavis/shared/global-events';

import { onLocalConfigUpdated } from './infra/config/update.js';
import type { AppDb } from './infra/db/client.js';
import { EventBus, type EventBusClient } from './infra/event-bus/index.js';
import { startHeapUsageMetrics } from './infra/observability/heap-usage-metrics.js';
import { createForkWorktreeAdapter } from './infra/git/fork-worktree-adapter.js';
import { createRuntimePowerDemand } from './infra/power-demand/index.js';
import {
  createProcessLocalRuntimeOwnerIdentity,
  createRuntimeOwnerIdentity,
  type RuntimeOwnerIdentity,
} from './infra/runtime-owner/index.js';
import { Scheduler, type SchedulerClient, type SchedulerOptions } from './infra/scheduler/index.js';
import {
  createStorageSmartCleanupService,
  createSqliteBackupRetentionPolicy,
  type StorageSmartCleanupService,
} from './infra/storage-retention/sqlite-backup-expiry.js';
import {
  createLogRetentionPolicy,
  createStorageRetentionRunner,
  type StorageRetentionPolicy,
  type StorageRetentionSettings,
  type StorageSpaceReclaimLimits,
  type StorageSpaceReclaimResult,
} from './infra/storage-retention/index.js';

interface BackgroundRuntimeClients {
  /** Long-lived Electron/SSH owners borrow Scheduler; interactive CLI/TUI do not. */
  readonly scheduler?: SchedulerClient;
  readonly eventBus: EventBusClient<GlobalEvent>;
  readonly runtimeOwnerIdentity: RuntimeOwnerIdentity;
  readonly forkWorktree: ReturnType<typeof createForkWorktreeAdapter>;
  /** Desktop config write notifications; listeners must unsubscribe on close. */
  readonly subscribeConfigChanges: (listener: () => void) => () => void;
}

export interface CreateBackgroundRuntimeOptions {
  readonly storageCleanupHost?: StorageCleanupHost;
  readonly db: AppDb;
  /** Production hosts persist an exact cross-process Runtime instance lease here. */
  readonly dataDir?: string;
  /** A verified backup reused this boot whose metadata timestamp could not be refreshed. */
  readonly backupToKeep?: string | undefined;
  readonly logger?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
  readonly metrics?: SchedulerOptions['metrics'];
  readonly nowMs?: () => number;
  /** Observes whether running Turns or armed scheduled jobs need the host to stay awake. */
  readonly onPowerDemandChanged?: ((active: boolean) => void) | undefined;
  /** Scheduler handler whose armed timers are user scheduled tasks that count as power demand. */
  readonly powerDemandSchedulerHandlerKey?: string;
  readonly restorePersistedJobExecution?: boolean;
  /** Disable scheduled work for interactive command-line owners. */
  readonly enableScheduler?: boolean;
  /** Long-lived owners count JS heap use per minute; interactive command lines stay timer-free. */
  readonly enableHeapUsageMetrics?: boolean;
  /**
   * Settings > Storage smart cleanup. Read when post-ready maintenance starts;
   * `false` skips the storage retention pass (absent means on).
   * Other maintenance, such as migration backup rotation, always runs.
   */
  readonly isStorageCleanupEnabled?: () => boolean;
  /** Reads the `storageRetention` section of config.yaml when the retention pass starts. */
  readonly readStorageRetentionSettings?: () => StorageRetentionSettings | undefined;
  /** Returns database free pages to the file system after every retention policy ran. */
  readonly reclaimDatabaseSpace?: (
    limits: StorageSpaceReclaimLimits,
  ) => Promise<StorageSpaceReclaimResult>;
  /**
   * Delay before post-ready background maintenance starts (ms).
   * Long-lived desktop hosts pass a positive delay so retention cleanup does not
   * contend with first-screen session/sidebar reads immediately after ready.
   * Defaults to 0 (next tick via setImmediate) for deterministic tests and CLI runs.
   */
  readonly maintenanceDelayMs?: number;
}

export interface BackgroundRuntime {
  /** Lifecycle-free capabilities borrowed by business services. */
  readonly clients: BackgroundRuntimeClients;
  /** Receives the running Turn count so it joins scheduled jobs in power demand. */
  reportActiveTurnCount(count: number): void;
  /** Starts all shared background infrastructure after services register handlers. */
  start(): Promise<void>;
  /** Registers a bounded best-effort task before post-ready maintenance starts. */
  registerMaintenance(name: string, task: (signal?: AbortSignal) => Promise<unknown>): void;
  /** Starts registered retention only after the product Runtime is ready. */
  startMaintenance(): void;
  /** Settings > Storage "Clean up now" for this data directory; absent without a dataDir. */
  readonly storageSmartCleanup?: StorageSmartCleanupService;
  /** Adds a storage retention policy to the post-ready pass. */
  registerRetentionPolicy(policy: StorageRetentionPolicy): void;
  /** Stops retention before the business services it uses close. */
  stop(): Promise<void>;
  /** Releases every owned infrastructure resource after business services drain. */
  close(): Promise<void>;
}

export async function createBackgroundRuntime(
  options: CreateBackgroundRuntimeOptions,
): Promise<BackgroundRuntime> {
  const runtimeOwnerIdentity = options.dataDir
    ? await createRuntimeOwnerIdentity({ dataDir: options.dataDir })
    : createProcessLocalRuntimeOwnerIdentity();
  let scheduler: Scheduler | undefined;
  let eventBus: EventBus<GlobalEvent>;
  let forkWorktree: ReturnType<typeof createForkWorktreeAdapter>;
  const powerDemand = createRuntimePowerDemand(options.onPowerDemandChanged);
  try {
    scheduler =
      options.enableScheduler === false
        ? undefined
        : new Scheduler({
            db: options.db,
            ...(options.metrics ? { metrics: options.metrics } : {}),
            ...(options.nowMs ? { nowMs: options.nowMs } : {}),
            ...(options.powerDemandSchedulerHandlerKey
              ? {
                  activeJobObserver: {
                    handlerKey: options.powerDemandSchedulerHandlerKey,
                    onCountChanged: powerDemand.setActiveScheduledJobCount,
                  },
                }
              : {}),
          });
    eventBus = new EventBus<GlobalEvent>();
    forkWorktree = createForkWorktreeAdapter({});
  } catch (error) {
    await runtimeOwnerIdentity.close();
    throw error;
  }
  let startPromise: Promise<void> | undefined;
  let maintenancePromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  let heapUsageMetrics: { stop(): void } | undefined;
  const maintenanceTasks: Array<{
    readonly name: string;
    readonly run: (signal?: AbortSignal) => Promise<unknown>;
  }> = [];
  const retention = createRetentionRunner(options);
  const maintenanceStop = new AbortController();

  const close = (): Promise<void> => {
    closePromise ??= closeBackgroundInfrastructure();
    return closePromise;
  };
  const stop = (): Promise<void> => {
    stopPromise ??= stopBackgroundInfrastructure();
    return stopPromise;
  };
  const start = (): Promise<void> => {
    startPromise ??= startInfrastructure();
    return startPromise;
  };
  const registerMaintenance = (
    name: string,
    task: (signal?: AbortSignal) => Promise<unknown>,
  ): void => {
    if (maintenancePromise) throw new Error('Background maintenance already started');
    maintenanceTasks.push({ name, run: task });
  };
  const registerRetentionPolicy = (policy: StorageRetentionPolicy): void => {
    if (maintenancePromise) throw new Error('Background maintenance already started');
    retention.register(policy);
  };
  const startMaintenance = (): void => {
    maintenancePromise ??= runDeferredMaintenance();
  };

  async function runDeferredMaintenance(): Promise<void> {
    const delayed = await deferMaintenance(options.maintenanceDelayMs, maintenanceStop.signal);
    if (delayed && maintenanceStop.signal.aborted) return;
    await runMaintenanceTasks();
  }

  async function runMaintenanceTasks(): Promise<void> {
    const smartCleanupOff = options.isStorageCleanupEnabled?.() === false;
    const tasks = [...maintenanceTasks];
    if (smartCleanupOff) {
      options.logger?.info(
        { maintenance: ['storage-retention'] },
        'local-runtime-v2 storage retention skipped: smart cleanup is off',
      );
    } else {
      tasks.push({ name: 'storage-retention', run: () => retention.run(maintenanceStop.signal) });
    }
    await Promise.all(
      tasks.map(async ({ name, run }) => {
        try {
          await run(maintenanceStop.signal);
        } catch (error) {
          options.logger?.warn(
            { error, maintenance: name },
            'local-runtime-v2 background maintenance failed',
          );
        }
      }),
    );
  }

  async function stopBackgroundInfrastructure(): Promise<void> {
    maintenanceStop.abort();
    try {
      heapUsageMetrics?.stop();
      if (scheduler) scheduler.stop();
    } finally {
      eventBus.close();
      // Retention ends its current batch once aborted; every task logs its own failure.
      await maintenancePromise;
      await retention.drain();
    }
  }

  async function closeBackgroundInfrastructure(): Promise<void> {
    let firstError: unknown;
    try {
      await stop();
    } catch (error) {
      firstError = error;
    }
    try {
      await maintenancePromise;
    } catch (error) {
      firstError ??= error;
    }
    try {
      await runtimeOwnerIdentity.close();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) throw firstError;
  }

  async function startInfrastructure(): Promise<void> {
    try {
      if (scheduler) {
        scheduler.start({
          restorePersistedJobExecution: options.restorePersistedJobExecution !== false,
        });
      }
      if (options.enableHeapUsageMetrics && options.metrics) {
        heapUsageMetrics ??= startHeapUsageMetrics({ metrics: options.metrics });
      }
    } catch (error) {
      try {
        await close();
      } catch {
        // Startup cleanup is best effort; the Scheduler failure remains primary.
      }
      throw error;
    }
  }

  return {
    clients: {
      ...(scheduler ? { scheduler } : {}),
      eventBus,
      runtimeOwnerIdentity,
      forkWorktree,
      subscribeConfigChanges: onLocalConfigUpdated,
    },
    reportActiveTurnCount: (count) => powerDemand.setActiveTurnCount(count),
    start,
    registerMaintenance,
    registerRetentionPolicy,
    startMaintenance,
    ...dataDirSmartCleanup(options, retention, maintenanceStop.signal),
    stop,
    close,
  };
}

/** "Clean up now" exists only for a Runtime that owns a data directory. */
function dataDirSmartCleanup(
  options: CreateBackgroundRuntimeOptions,
  retention: ReturnType<typeof createRetentionRunner>,
  stopSignal: AbortSignal,
): {
  readonly storageSmartCleanup?: StorageSmartCleanupService;
} {
  if (!options.dataDir) return {};
  return {
    storageSmartCleanup: {
      ...createStorageSmartCleanupService({
        dataDir: options.dataDir,
        backupToKeep: options.backupToKeep,
        ...(options.logger ? { logger: options.logger } : {}),
      }),
      run: (signal, protectedSessionIds) =>
        retention.run(
          signal ? AbortSignal.any([stopSignal, signal]) : stopSignal,
          'manual',
          protectedSessionIds,
        ),
    },
  };
}

/** The single post-ready retention pass; diagnostic logs are always part of it. */
function createRetentionRunner(options: CreateBackgroundRuntimeOptions) {
  const retention = createStorageRetentionRunner({
    ...(options.storageCleanupHost ? { hostCleanup: options.storageCleanupHost } : {}),
    ...(options.readStorageRetentionSettings
      ? { readSettings: options.readStorageRetentionSettings }
      : {}),
    ...(options.reclaimDatabaseSpace ? { reclaimSpace: options.reclaimDatabaseSpace } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  if (options.dataDir) {
    retention.register(createLogRetentionPolicy(options.dataDir));
    retention.register(
      createSqliteBackupRetentionPolicy({
        dataDir: options.dataDir,
        backupToKeep: options.backupToKeep,
        ...(options.logger ? { logger: options.logger } : {}),
      }),
    );
  }
  return retention;
}

/** Returns true when a positive delay timer was used; false for immediate next-tick scheduling. */
function deferMaintenance(delayMs: number | undefined, signal: AbortSignal): Promise<boolean> {
  const normalizedDelay =
    typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0
      ? Math.floor(delayMs)
      : 0;
  if (normalizedDelay === 0) {
    return new Promise((resolve) => setImmediate(() => resolve(false)));
  }
  if (signal.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, normalizedDelay);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
