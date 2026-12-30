import { getConfig, isBackgroundTelemetryDisabled } from '@mavis/config';
import { logger } from '@mavis/shared/local-runtime-logging';

import { settleInBackground } from '../../infra/async/settle.js';
const fetchCommonConfigValues = async (..._args: unknown[]): Promise<Record<string, unknown>> => ({});

const DEFAULT_INTERVAL_MS = 30 * 60_000;
/** First retry while no read has succeeded yet; doubles per failure up to the interval. */
const FIRST_RETRY_MS = 30_000;
const JITTER_RATIO = 0.1;
const FETCH_TIMEOUT_MS = 5_000;

/** What the store knows about one key. */
export type CommonConfigValue =
  /** No read has succeeded yet, or the key is not registered with this store. */
  | { readonly state: 'unknown' }
  /** The last successful read did not have the key. */
  | { readonly state: 'absent' }
  /** The raw value from the last successful read. */
  | { readonly state: 'present'; readonly value: unknown };

export interface CommonConfigStoreOptions {
  /** Keys read by every refresh. */
  readonly keys: readonly string[];
  /**
   * Reads the keys; defaults to the public common_config endpoint over the global `fetch`, with the
   * runtime's preview secret and lane, like the model presets.
   */
  readonly fetchValues?: (keys: readonly string[]) => Promise<Readonly<Record<string, unknown>>>;
  /**
   * Called after every successful read with the freshly fetched values, so a reader can react to
   * a change without waiting for its own next call. Observational: a throw never fails the read.
   */
  readonly onRefresh?: (values: Readonly<Record<string, unknown>>) => void;
  readonly intervalMs?: number;
  /** Jitter source in [0, 1). */
  readonly random?: () => number;
  readonly nowMs?: () => number;
  readonly remoteRefreshEnabled?: () => boolean;
}

export interface CommonConfigStore {
  /** Reads the keys now and keeps them fresh until `close()`. */
  start(): void;
  get(key: string): CommonConfigValue;
  /** Stops refreshing; a read still in flight is discarded. */
  close(): void;
}

const UNKNOWN: CommonConfigValue = { state: 'unknown' };
const ABSENT: CommonConfigValue = { state: 'absent' };

/**
 * Runtime cache of Desktop `common_config` (Apollo) keys.
 *
 * `start()` reads every registered key in one request, and the store reads them again 27–30
 * minutes after each attempt (the interval minus up to 10% jitter, so clients that started
 * together spread out). Readers get the last successful values synchronously and never wait on
 * the network; each reader picks its own default for a key that is `unknown` or `absent`.
 *
 * A failed read keeps the last values, logs a warning and tries again on the next tick. Until a
 * read has succeeded, the next try comes sooner: 30 seconds after the first failure, doubling up
 * to the interval, so a runtime that started offline picks the values up shortly after the
 * network returns. Timers stop while the system sleeps and the wall clock does not, so a read that finds the last
 * attempt a full interval old by the wall clock starts a refresh in the background; that read
 * still returns the values the store has. Nothing is written to disk: every runtime starts from
 * `unknown`.
 */
export function createCommonConfigStore(options: CommonConfigStoreOptions): CommonConfigStore {
  const keys = [...new Set(options.keys)];
  const registered = new Set(keys);
  const fetchValues = options.fetchValues ?? fetchRuntimeCommonConfig;
  const remoteRefreshEnabled =
    options.remoteRefreshEnabled ??
    (options.fetchValues ? () => true : () => !isBackgroundTelemetryDisabled(getConfig()));
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const random = options.random ?? Math.random;
  const now = options.nowMs ?? Date.now;
  let values: Readonly<Record<string, unknown>> | undefined;
  let lastAttemptMs = 0;
  let started = false;
  let closed = false;
  let inFlight = false;
  // Failed reads before the first successful one.
  let failuresBeforeFirstRead = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const nextDelayMs = (): number =>
    values ? intervalMs : Math.min(intervalMs, FIRST_RETRY_MS * 2 ** (failuresBeforeFirstRead - 1));
  const schedule = (): void => {
    clearTimeout(timer);
    if (closed || !remoteRefreshEnabled()) return;
    timer = setTimeout(refresh, nextDelayMs() * (1 - JITTER_RATIO * random()));
    timer.unref();
  };
  const refresh = (): void => {
    if (closed || inFlight) return;
    if (!remoteRefreshEnabled()) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    inFlight = true;
    lastAttemptMs = now();
    settleInBackground(read());
  };
  // Never rejects: a failure keeps the last values and the next tick tries again.
  const read = async (): Promise<void> => {
    try {
      const fetched = await fetchValues(keys);
      if (!closed) {
        values = fetched;
        try {
          options.onRefresh?.(fetched);
        } catch {
          // A change observer must never turn a good read into a failure.
        }
      }
    } catch (error) {
      if (!values) failuresBeforeFirstRead += 1;
      if (!closed) {
        logger.warn(
          {
            event: 'common_config_refresh',
            error_name: error instanceof Error ? error.name : typeof error,
            keys: keys.length,
          },
          '[common-config] refresh failed, keeping the last values',
        );
      }
    } finally {
      inFlight = false;
      schedule();
    }
  };
  // A negative age means the clock was set back; read again rather than trust the old stamp.
  const due = (): boolean => {
    const ageMs = now() - lastAttemptMs;
    return ageMs < 0 || ageMs >= intervalMs;
  };

  return {
    start() {
      if (started || closed) return;
      started = true;
      refresh();
    },
    get(key) {
      if (started && !inFlight && due()) refresh();
      if (!values || !registered.has(key)) return UNKNOWN;
      return Object.hasOwn(values, key) ? { state: 'present', value: values[key] } : ABSENT;
    },
    close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

function fetchRuntimeCommonConfig(
  keys: readonly string[],
): Promise<Readonly<Record<string, unknown>>> {
  return fetchCommonConfigValues(keys, {
    timeoutMs: FETCH_TIMEOUT_MS,
    previewSecret: process.env.PREVIEW_SECRET,
    lane: process.env.MAVIS_PLUGIN_CLOUD_LANE,
  });
}
