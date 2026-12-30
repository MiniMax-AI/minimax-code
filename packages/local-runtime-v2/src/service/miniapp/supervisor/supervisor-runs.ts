import type { MiniAppNodeRuntime } from '../contracts.js';
import * as errors from '../errors.js';
import { clearAfterSettlement } from './cleanup-settlement.js';

type RunEndedListener = (event: { readonly pluginId: string }) => void;

interface PluginRun {
  /** A backend has started since the last run ended. */
  open: boolean;
  /** Started backends whose termination is not proven. */
  readonly live: Set<MiniAppNodeRuntime>;
  /** Start attempts whose start call has not settled and which have not been abandoned. */
  readonly starting: Set<object>;
}

/** One start attempt's hold on its plugin's run. */
export interface RunStartAttempt {
  /**
   * Calls `start`, which must be the runtime factory itself, and tracks the backend it returns. The
   * hold ends as `start` settles: on success in the same step that adds the backend, after adding
   * it; on failure at once. Use the returned runtime: stopping it reports the outcome here.
   */
  start(start: () => Promise<MiniAppNodeRuntime>): Promise<MiniAppNodeRuntime>;
  /**
   * Ends the hold of an attempt that can no longer call `start`; call it where that becomes certain.
   * No effect once `start` was called.
   */
  abandon(): void;
}

/**
 * A plugin's run opens when a backend starts and ends, once, when no backend is live and no start
 * is in flight. The rule reads only what this class records, and every change to that ends by
 * evaluating it: generations, preparations and quarantine play no part.
 *
 * Each proof of termination is recorded in the continuation in which it arrives. The exit
 * subscription is made as the runtime factory resolves, before any other Supervisor code holds the
 * runtime, so it runs before every Supervisor reaction to the same exit, even one that has already
 * happened. A stop is recorded before its caller resumes.
 */
export class SupervisorRunTracker {
  private readonly runs = new Map<string, PluginRun>();
  private readonly listeners = new Set<RunEndedListener>();
  private readonly observations = new Set<Promise<void>>();

  constructor(
    private readonly options: {
      readonly onListenerFailure: (pluginId: string, error: unknown) => void;
    },
  ) {}

  onEnded(listener: RunEndedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Takes the hold synchronously, before anything in `run` can stop the backend it replaces. The
   * hold ends early through the attempt; the `finally` only makes a leak impossible.
   */
  async attempt<T>(pluginId: string, run: (attempt: RunStartAttempt) => Promise<T>): Promise<T> {
    const token = {};
    const release = () => {
      this.change(pluginId, (current) => current.starting.delete(token));
    };
    this.change(pluginId, (current) => current.starting.add(token));
    try {
      return await run(this.startAttempt(pluginId, release));
    } finally {
      release();
    }
  }

  private startAttempt(pluginId: string, release: () => void): RunStartAttempt {
    let started = false;
    return {
      start: async (start) => {
        started = true;
        let runtime: MiniAppNodeRuntime;
        try {
          runtime = await start();
        } catch (error) {
          release();
          throw error;
        }
        const tracked = this.track(pluginId, runtime);
        release();
        return tracked;
      },
      abandon: () => {
        if (!started) release();
      },
    };
  }

  private track(pluginId: string, runtime: MiniAppNodeRuntime): MiniAppNodeRuntime {
    this.change(pluginId, (run) => {
      run.open = true;
      run.live.add(runtime);
    });
    const observed = clearAfterSettlement(this.observeExit(pluginId, runtime), () =>
      this.observations.delete(observed),
    );
    this.observations.add(observed);
    return {
      ...runtime,
      stop: async () => {
        try {
          const result = await runtime.stop();
          if (result.proven) this.remove(pluginId, runtime);
          return result;
        } catch (error) {
          if (errors.isMiniAppRootTerminationProven(error)) this.remove(pluginId, runtime);
          throw error;
        }
      },
    };
  }

  /** Called synchronously from `track`, so its `await` is the first Supervisor reaction to `closed`. */
  private async observeExit(pluginId: string, runtime: MiniAppNodeRuntime): Promise<void> {
    try {
      await runtime.closed;
    } catch {
      // Rejected means termination is unproven; the backend stays live.
      return;
    }
    this.remove(pluginId, runtime);
  }

  private remove(pluginId: string, runtime: MiniAppNodeRuntime): void {
    this.change(pluginId, (run) => run.live.delete(runtime));
  }

  /** The only way a run changes: it ends by evaluating the rule. */
  private change(pluginId: string, mutate: (run: PluginRun) => void): void {
    const run = this.runs.get(pluginId) ?? {
      open: false,
      live: new Set<MiniAppNodeRuntime>(),
      starting: new Set<object>(),
    };
    this.runs.set(pluginId, run);
    mutate(run);
    if (run.live.size > 0 || run.starting.size > 0) return;
    this.runs.delete(pluginId);
    if (run.open) this.notify(pluginId);
  }

  private notify(pluginId: string): void {
    for (const listener of this.listeners) {
      try {
        listener({ pluginId });
      } catch (error) {
        this.options.onListenerFailure(pluginId, error);
      }
    }
  }
}
