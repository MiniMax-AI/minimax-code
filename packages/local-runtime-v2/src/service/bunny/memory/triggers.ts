import type { GlobalEvent } from '@mavis/shared/global-events';
import type { SchedulerClient } from '../../../infra/scheduler/index.js';
import { BUNNY_AGENT_NAME } from '../contracts.js';
import type { BunnyMemoryService } from './memory.service.js';

const HANDLER = 'bunny.memory.idle';
const IDLE_MS = 30 * 60_000;
/** The Scheduler rejects past one-shot times; keep a margin past its own clock read. */
const MIN_DELAY_MS = 5_000;
/** Scheduler callbacks admit work synchronously; this owner drains it on close. */
export function bindBunnyMemoryTriggers(options: {
  service: BunnyMemoryService;
  scheduler?: SchedulerClient;
  events: { subscribe(listener: (event: GlobalEvent) => void): () => void };
  nowMs?: () => number;
  warn: (error: unknown) => void;
  /**
   * Whether Bunny's 30-minute idle upkeep timer runs (`isBunnyEnabledInConfig`).
   */
  enabled?: () => boolean;
  /**
   * Whether legacy Bunny memory (`capture` / `lint` and `bunny/memory/` file reconciliation) runs.
   * Defaults to `enabled` for standalone memory trigger tests; production passes
   * `isBunnyMemoryEnabledInConfig` (permanently `false`) so legacy `MEMORY.md` and
   * memory cursor rows stay completely untouched while `afterLint` upkeep runs.
   */
  memoryEnabled?: () => boolean;
  /** Optional external store for the persisted 30-minute idle scheduler job ID when legacy memory is off. */
  idleJobIdStore?: {
    get(): string | undefined | Promise<string | undefined>;
    set(id: string): void | Promise<void>;
  };
  /** Optional extra user activity timestamp (e.g. questionnaire answers and permission approvals). */
  lastUserActivityAtMs?: () => number;
  /**
   * Other upkeep run in the same 30-minute idle window: `BunnySpaceTidyService` followed by
   * `BunnyProactiveScanService`.
   */
  afterLint?: { run(): Promise<unknown>; stop(): void };
}) {
  const { service, scheduler } = options;
  const nowMs = options.nowMs ?? Date.now;
  const enabled = options.enabled ?? (() => true);
  const memoryEnabled = options.memoryEnabled ?? enabled;
  let timer: string | undefined;
  let closed = false;
  let ready = false;
  let pending = Promise.resolve();
  const enqueue = (run: () => Promise<unknown>) => {
    if (closed) return;
    const previous = pending;
    pending = (async () => {
      try {
        await previous;
        if (!closed) await run();
      } catch (error) {
        options.warn(error);
      }
    })();
  };
  const lastUserAt = () => {
    const fromMessages =
      service.source
        .candidates()
        .filter(
          (row) => !row.archived && row.sessionType === 'root' && row.agentName === BUNNY_AGENT_NAME,
        )
        .map((row) => service.source.latestUser(row.sessionId)?.atMs ?? 0)
        .sort((a, b) => b - a)[0] ?? 0;
    const fromState = options.lastUserActivityAtMs?.() ?? 0;
    return Math.max(fromMessages, fromState);
  };
  const persistIdleJobId = (id: string) => {
    if (memoryEnabled()) {
      enqueue(() => service.store.withLock(() => service.store.setIdleJobId(id)));
    } else if (options.idleJobIdStore) {
      enqueue(async () => {
        await options.idleJobIdStore?.set(id);
      });
    }
  };
  const arm = (minRunAtMs = 0) => {
    if (!ready || closed || !scheduler || !enabled()) return;
    const schedule = {
      kind: 'once' as const,
      runAtMs: Math.max(nowMs() + MIN_DELAY_MS, lastUserAt() + IDLE_MS, minRunAtMs),
    };
    // Background upkeep: a timer failure must not abort runtime startup.
    try {
      if (timer && scheduler.get(timer)) scheduler.reschedule(timer, schedule);
      else {
        timer = scheduler.schedule(HANDLER, schedule);
        persistIdleJobId(timer);
      }
    } catch (error) {
      options.warn(error);
    }
  };
  scheduler?.registerHandler(HANDLER, () => {
    enqueue(async () => {
      // Turned off since this timer was armed: stay idle until a Bunny event re-arms.
      if (!enabled()) return;
      // A queued timer can become stale while a new user message is being committed.
      if (lastUserAt() + IDLE_MS > nowMs()) {
        arm();
        return;
      }
      if (memoryEnabled()) {
        // Legacy once-a-day memory lint when explicitly enabled.
        try {
          await service.lint();
        } catch {
          // The memory service reported the failure and backs off before its next run.
        }
      }
      // Runs SpaceTidy + ProactiveScan serially on the background channel.
      const outcome = await options.afterLint?.run();
      const nextCheckAtMs =
        outcome && typeof outcome === 'object'
          ? (outcome as { readonly nextCheckAtMs?: unknown }).nextCheckAtMs
          : undefined;
      if (typeof nextCheckAtMs === 'number' && Number.isFinite(nextCheckAtMs)) {
        arm(nextCheckAtMs);
      }
    });
  });
  /** Activity in Bunny's main conversation re-arms the idle timer. */
  function onActivity(sessionId: string) {
    try {
      service.source.requireMain(sessionId);
    } catch {
      /* Other conversations are not a Bunny idle boundary. */
      return;
    }
    // The first main conversation of a run that started without one prepares upkeep here.
    if (ready) arm();
    else
      enqueue(async () => {
        await prepare();
        arm();
      });
  }
  const unsubscribe = options.events.subscribe((event) => {
    if (
      enabled() &&
      (event.type === 'session.start' ||
        event.type === 'session.queue.updated' ||
        event.type === 'questionnaire.state')
    ) {
      onActivity(event.payload.sessionId);
    }
  });
  let preparing: Promise<void> | undefined;
  const prepare = (): Promise<void> => {
    preparing ??= (async () => {
      try {
        if (memoryEnabled()) {
          await service.store.withLock(() => service.store.reconcile());
          timer = await service.store.idleJobId();
        } else if (options.idleJobIdStore) {
          timer = await options.idleJobIdStore.get();
        }
      } catch (error) {
        options.warn(error);
      }
      ready = true;
    })();
    return preparing;
  };
  return {
    /** Reconciles state and reads the armed idle timer; runs once. */
    ready: prepare,
    start: () => {
      if (ready) arm();
      else
        enqueue(async () => {
          await prepare();
          arm();
        });
    },
    close: async () => {
      closed = true;
      unsubscribe();
      service.stop();
      options.afterLint?.stop();
      await pending;
      if (memoryEnabled()) {
        await service.store.withLock(async () => undefined);
      }
    },
    /** Developer replay entry: no UI-visible cron definition is created. */
    run: (kind: 'capture' | 'lint', sessionId?: string) =>
      kind === 'capture' ? service.capture(sessionId) : service.lint(true),
  };
}
