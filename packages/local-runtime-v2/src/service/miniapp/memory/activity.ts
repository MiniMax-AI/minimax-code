/** Streaming subscription: counted once when its request is admitted, never in flight while open. */
const OBSERVE_METHOD = 'agent.observe';

/** What the plugin-process IPC session reports for each admitted request frame. */
export interface MiniAppHostRequestActivity {
  /** Called once per admitted request (not for cancel frames). `agent.observe` only marks activity now. */
  requestStarted(pluginId: string, method: string): void;
  /** Called exactly once per started request when it settles or its session tears down. */
  requestEnded(pluginId: string, method: string): void;
}

export interface MiniAppHostActivityReading {
  /** Requests the Host is serving, summed across generations of the same plugin (cutover overlap). */
  readonly inFlight: number;
  /** When the last request ended, or the last `agent.observe` was established. */
  readonly lastEndedAtMs?: number;
}

export interface MiniAppHostRequestActivityTracker extends MiniAppHostRequestActivity {
  read(pluginId: string): MiniAppHostActivityReading;
}

interface PluginActivity {
  inFlight: number;
  lastEndedAtMs?: number;
}

const IDLE: MiniAppHostActivityReading = Object.freeze({ inFlight: 0 });

/**
 * Host-observed request activity per plugin. Every method counts the same; only the Host's own
 * view of in-flight requests decides it, so a plugin cannot report or forge it.
 */
export function createMiniAppHostRequestActivityTracker(
  options: { readonly nowMs?: () => number } = {},
): MiniAppHostRequestActivityTracker {
  const nowMs = options.nowMs ?? Date.now;
  const plugins = new Map<string, PluginActivity>();
  const entryFor = (pluginId: string): PluginActivity => {
    let entry = plugins.get(pluginId);
    if (!entry) {
      entry = { inFlight: 0 };
      plugins.set(pluginId, entry);
    }
    return entry;
  };
  return {
    requestStarted(pluginId, method) {
      const entry = entryFor(pluginId);
      if (method === OBSERVE_METHOD) {
        entry.lastEndedAtMs = nowMs();
        return;
      }
      entry.inFlight += 1;
    },
    requestEnded(pluginId, method) {
      if (method === OBSERVE_METHOD) return;
      const entry = plugins.get(pluginId);
      // An end without a matching start never drives the count below zero or extends activity.
      if (!entry || entry.inFlight === 0) return;
      entry.inFlight -= 1;
      entry.lastEndedAtMs = nowMs();
    },
    read(pluginId) {
      const entry = plugins.get(pluginId);
      if (!entry) return IDLE;
      return {
        inFlight: entry.inFlight,
        ...(entry.lastEndedAtMs !== undefined ? { lastEndedAtMs: entry.lastEndedAtMs } : {}),
      };
    },
  };
}
