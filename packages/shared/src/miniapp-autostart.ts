import type { MiniAppControlResponse, MiniAppOpenResponse } from './miniapp-surface.js';

/** Startup mode for one Mini App in the current account and deployment on this device. */
export interface MiniAppAutostartState {
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly background?: true;
  readonly limit: number;
}

export interface MiniAppAutostartSetRequest {
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly background?: true;
}

/**
 * `getAutostart` / `setAutostart` answer with the stored switch and the device limit; turning on
 * one more switch than the limit allows fails as `busy` / `capacity_busy`.
 */
export type MiniAppAutostartResponse =
  | { readonly success: true; readonly autostart: MiniAppAutostartState }
  | Extract<MiniAppControlResponse, { success: false }>;

/**
 * Opens a switched-on Mini App's surface when the App starts, without presenting it. The Host
 * starts the backend only when it is stopped and a slot is free; otherwise it skips.
 */
export interface MiniAppAutostartOpenInput {
  readonly sessionId: string;
  readonly pluginId: string;
  readonly windowMode: 'window' | 'inline';
  readonly present: false;
  readonly autostart: true;
  readonly background?: true;
}

/**
 * `skipped`: the Mini App was already running, starting or stopping, so nothing was opened.
 * `deferred`: the host main window is minimized or hidden, so nothing was started; the caller
 * retries once the window is visible again. A full device is a failure with
 * `busy`/`capacity_busy`, not a skip.
 */
export type MiniAppAutostartOpenResponse =
  | { readonly success: true; readonly skipped: true; readonly tab?: never }
  | { readonly success: true; readonly deferred: true; readonly tab?: never }
  | MiniAppOpenResponse;

const MAX_AUTOSTART_LIMIT = 100;

/** Rebuilds a state from contract fields only; any unknown or invalid field rejects it. */
export function parseMiniAppAutostartState(value: unknown): MiniAppAutostartState | null {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, ['pluginId', 'enabled', 'background', 'limit'])
  ) {
    return null;
  }
  const { pluginId, enabled, background, limit } = value;
  if (typeof pluginId !== 'string' || !pluginId || pluginId.length > 256) return null;
  if (typeof enabled !== 'boolean') return null;
  if (background !== undefined && (background !== true || !enabled)) return null;
  if (
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_AUTOSTART_LIMIT
  ) {
    return null;
  }
  return { pluginId, enabled, limit, ...(background ? { background } : {}) };
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
