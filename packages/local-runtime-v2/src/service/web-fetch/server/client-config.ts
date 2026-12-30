import type { WebFetchServerSwitch } from './build-env-switch.js';

/**
 * Whether one platform user may use the server reader right now. Two sources
 * decide it: the switch for the whole Runtime, and mcp-server's own per-user
 * answer (`not_enabled` with a retry window).
 */
export interface WebFetchClientConfig {
  readonly serverReaderEnabled: boolean;
}

export interface WebFetchClientConfigCacheOptions {
  readonly serverSwitch: WebFetchServerSwitch;
  readonly now?: () => number;
}

export class WebFetchClientConfigCache {
  private readonly serverSwitch: WebFetchServerSwitch;
  private readonly now: () => number;
  /** Users the server answered `not_enabled` for, until their retry window ends. */
  private readonly disabledUntilMs = new Map<string, number>();

  constructor(options: WebFetchClientConfigCacheOptions) {
    this.serverSwitch = options.serverSwitch;
    this.now = options.now ?? Date.now;
  }

  /** The switch for this user, before mcp-server's own per-user answer. */
  serverReaderSwitchedOn(userKey: string): boolean {
    return this.serverSwitch.serverReaderEnabled(userKey);
  }

  get(userKey: string): WebFetchClientConfig {
    if (!this.serverReaderSwitchedOn(userKey)) return DISABLED_CONFIG;
    const disabledUntil = this.disabledUntilMs.get(userKey);
    if (disabledUntil !== undefined && disabledUntil > this.now()) return DISABLED_CONFIG;
    if (disabledUntil !== undefined) this.disabledUntilMs.delete(userKey);
    return ENABLED_CONFIG;
  }

  /**
   * The server declined this user. Honour its retry window instead of asking
   * again on the next fetch.
   */
  disableUntil(userKey: string, retryAfterMs: number | undefined): void {
    const windowMs =
      retryAfterMs !== undefined && retryAfterMs > 0 ? retryAfterMs : DEFAULT_RETRY_MS;
    this.disabledUntilMs.set(userKey, this.now() + windowMs);
  }
}

const DISABLED_CONFIG: WebFetchClientConfig = { serverReaderEnabled: false };
const ENABLED_CONFIG: WebFetchClientConfig = { serverReaderEnabled: true };
const DEFAULT_RETRY_MS = 10 * 60_000;
