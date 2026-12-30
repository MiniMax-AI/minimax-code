/** Per-plugin, per-minute quotas (two.md §3 调用入口检查). */
export const EXTENSION_QUOTAS = {
  httpFetch: 60,
  mcpCall: 60,
  toast: 6,
} as const;

/** Bounds of one `ctx.http.fetch`; `responseMaxBytes` counts decoded bytes, as they are read. */
export const HTTP_FETCH_LIMITS = {
  timeoutMs: 30_000,
  responseMaxBytes: 4 * 1024 * 1024,
  bodyMaxLength: 4_194_304,
} as const;

/**
 * `ctx.command.register` budgets. A session's snapshot is one renderer frame: past `perSession`
 * commands it could no longer fit the stream and the session's palette would reconnect-loop, so
 * the excess registration is refused. `registerCallsPerActivation` bounds the calls that change a
 * command, each of which costs a snapshot; a plugin registers its commands once, in `session.start`.
 */
export const COMMAND_REGISTRATION = {
  perSession: 32,
  registerCallsPerActivation: 64,
} as const;

const WINDOW_MS = 60_000;

/** `first-drop`: the first refusal of a run of refusals, the one worth diagnosing. */
export type RateLimitVerdict = 'allowed' | 'first-drop' | 'dropped';

/** Sliding one-minute window keyed by plugin id, on an injected clock. */
export class PerPluginRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly dropping = new Set<string>();

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
  ) {}

  tryTake(pluginId: string): boolean {
    return this.take(pluginId) === 'allowed';
  }

  take(pluginId: string): RateLimitVerdict {
    const now = this.now();
    const recent = (this.hits.get(pluginId) ?? []).filter((at) => now - at < WINDOW_MS);
    this.hits.set(pluginId, recent);
    if (recent.length < this.limit) {
      recent.push(now);
      this.dropping.delete(pluginId);
      return 'allowed';
    }
    if (this.dropping.has(pluginId)) return 'dropped';
    this.dropping.add(pluginId);
    return 'first-drop';
  }
}
