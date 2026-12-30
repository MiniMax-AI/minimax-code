/** Main passes the opaque handle id to the Mini App preload through Chromium argv. */
export const MINIAPP_SURFACE_ID_ARGUMENT_PREFIX = '--mavis-miniapp-surface-id=';

/**
 * `surface.window` manifest fields: the whitelisted `BaseWindowConstructorOptions`
 * passthrough for a popped-out Mini App window. Position, `parent`, `title`, and
 * close behavior are never declarable; the Host always applies those itself.
 * `clickThrough` is also the ceiling for the page's runtime window `update`.
 */
export const MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS = [
  'width',
  'height',
  'minWidth',
  'minHeight',
] as const;
export const MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS = [
  'resizable',
  'frame',
  'transparent',
  'alwaysOnTop',
  'skipTaskbar',
  'clickThrough',
] as const;
export const MINIAPP_SURFACE_WINDOW_FIELDS = [
  ...MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS,
  ...MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS,
] as const;
export const MINIAPP_SURFACE_WINDOW_DIMENSION_MIN = 200;
export const MINIAPP_SURFACE_WINDOW_DIMENSION_MAX = 10_000;

export type MiniAppSurfaceWindow = {
  readonly [K in (typeof MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS)[number]]?: number;
} & {
  readonly [K in (typeof MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS)[number]]?: boolean;
};

const MINIAPP_SURFACE_WINDOW_FIELD_SET = new Set<string>(MINIAPP_SURFACE_WINDOW_FIELDS);
const MINIAPP_SURFACE_WINDOW_MIN_PAIRS = [
  ['minWidth', 'width'],
  ['minHeight', 'height'],
] as const;

type SurfaceWindowValidation =
  | { readonly ok: true; readonly value: MiniAppSurfaceWindow }
  | { readonly ok: false; readonly reason: string };

function isSurfaceWindowDimension(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MINIAPP_SURFACE_WINDOW_DIMENSION_MIN &&
    value <= MINIAPP_SURFACE_WINDOW_DIMENSION_MAX
  );
}

/**
 * The full `surface.window` rule set, shared by the manifest reader and the
 * Electron broker (which re-validates instead of trusting the Utility side).
 * Returns a copy holding only the declared fields; `undefined` values count as absent.
 */
export function validateMiniAppSurfaceWindow(value: unknown): SurfaceWindowValidation {
  if (!isPlainRecord(value)) return { ok: false, reason: 'surface.window must be an object' };
  if (Object.keys(value).some((key) => !MINIAPP_SURFACE_WINDOW_FIELD_SET.has(key))) {
    return { ok: false, reason: 'surface.window contains an unknown field' };
  }
  const window: { -readonly [K in keyof MiniAppSurfaceWindow]: MiniAppSurfaceWindow[K] } = {};
  for (const key of MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (!isSurfaceWindowDimension(entry)) {
      return {
        ok: false,
        reason: `surface.window.${key} must be an integer between ${MINIAPP_SURFACE_WINDOW_DIMENSION_MIN} and ${MINIAPP_SURFACE_WINDOW_DIMENSION_MAX}`,
      };
    }
    window[key] = entry;
  }
  for (const [minKey, key] of MINIAPP_SURFACE_WINDOW_MIN_PAIRS) {
    const min = window[minKey];
    const size = window[key];
    if (min !== undefined && size !== undefined && min > size) {
      return {
        ok: false,
        reason: `surface.window.${minKey} must not exceed surface.window.${key}`,
      };
    }
  }
  for (const key of MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (typeof entry !== 'boolean') {
      return { ok: false, reason: `surface.window.${key} must be a boolean` };
    }
    window[key] = entry;
  }
  // Electron transparent windows require an explicit frameless surface.
  if (window.transparent === true && window.frame !== false) {
    return {
      ok: false,
      reason: 'surface.window.transparent requires surface.window.frame to be false',
    };
  }
  return { ok: true, value: window };
}

/**
 * Page-side window handle (`window.mcode.miniapp.window`, proposed). Only these
 * data shapes cross the page boundary; launch coordinates and Host state never do.
 */
export interface MiniAppWindowOptions {
  readonly width: number;
  readonly height: number;
  readonly minWidth: number;
  readonly minHeight: number;
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
  readonly resizable: boolean;
  readonly frame: boolean;
  readonly transparent: boolean;
  readonly alwaysOnTop: boolean;
  readonly clickThrough: boolean;
  readonly skipTaskbar: boolean;
}

export type MiniAppWindowState =
  | { readonly mode: 'inline'; readonly modeChangeReloadsPage?: boolean }
  | {
      readonly mode: 'window';
      readonly window: MiniAppWindowOptions;
      readonly modeChangeReloadsPage?: boolean;
    };

export interface MiniAppWindowPatch {
  readonly mode?: 'inline' | 'window';
  readonly width?: number;
  readonly height?: number;
  readonly x?: number;
  readonly y?: number;
  readonly visible?: boolean;
  readonly resizable?: boolean;
  readonly alwaysOnTop?: boolean;
  readonly clickThrough?: boolean;
  readonly skipTaskbar?: boolean;
}

export const MINIAPP_WINDOW_ERROR_CODES = [
  'inline_mode',
  'not_permitted',
  'busy',
  'result_unknown',
  'invalid_request',
] as const;

/** `Error.message` values a page can observe from the window handle. */
export type MiniAppWindowErrorCode = (typeof MINIAPP_WINDOW_ERROR_CODES)[number];

/**
 * Main-to-preload result. `not_found` (the sender is not a managed Mini App main
 * frame) never reaches the page: the preload maps it to `result_unknown`.
 */
export type MiniAppWindowResult =
  | { readonly success: true; readonly state: MiniAppWindowState }
  | { readonly success: false; readonly code: MiniAppWindowErrorCode | 'not_found' };

const MINIAPP_WINDOW_PATCH_DIMENSIONS = ['width', 'height'] as const;
const MINIAPP_WINDOW_PATCH_COORDINATES = ['x', 'y'] as const;
/** No manifest equivalent; a wide but bounded runtime range keeps a malformed patch from being unbounded. */
const MINIAPP_WINDOW_COORDINATE_MAX = 100_000;
const MINIAPP_WINDOW_PATCH_BOOLEANS = [
  'visible',
  'resizable',
  'alwaysOnTop',
  'clickThrough',
  'skipTaskbar',
] as const;
/** Declared once in the manifest (`surface.window`); a runtime patch never changes them. */
const MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS = new Set([
  'frame',
  'transparent',
  'minWidth',
  'minHeight',
]);
const MINIAPP_WINDOW_PATCH_KEYS = new Set<string>([
  'mode',
  ...MINIAPP_WINDOW_PATCH_DIMENSIONS,
  ...MINIAPP_WINDOW_PATCH_COORDINATES,
  ...MINIAPP_WINDOW_PATCH_BOOLEANS,
]);

export type MiniAppWindowPatchParseResult =
  | { readonly ok: true; readonly patch: MiniAppWindowPatch }
  | { readonly ok: false; readonly code: 'invalid_request' | 'not_permitted' };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readPatchValue(key: string, value: unknown): boolean {
  if (key === 'mode') return value === 'inline' || value === 'window';
  if ((MINIAPP_WINDOW_PATCH_DIMENSIONS as readonly string[]).includes(key)) {
    return (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value > 0 &&
      value <= MINIAPP_SURFACE_WINDOW_DIMENSION_MAX
    );
  }
  if ((MINIAPP_WINDOW_PATCH_COORDINATES as readonly string[]).includes(key)) {
    return (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      Math.abs(value) <= MINIAPP_WINDOW_COORDINATE_MAX
    );
  }
  return typeof value === 'boolean';
}

/**
 * Shared by the preload and Main so both boundaries enforce one allowlist.
 * Non-object / unknown key / wrong type -> `invalid_request`; a construction-only
 * manifest key (`frame`, `transparent`, `minWidth`, `minHeight`) -> `not_permitted`.
 * `undefined` values are treated as absent.
 */
export function parseMiniAppWindowPatch(value: unknown): MiniAppWindowPatchParseResult {
  if (!isPlainRecord(value)) return { ok: false, code: 'invalid_request' };
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  if (
    entries.some(
      ([key]) =>
        !MINIAPP_WINDOW_PATCH_KEYS.has(key) && !MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS.has(key),
    )
  ) {
    return { ok: false, code: 'invalid_request' };
  }
  if (entries.some(([key]) => MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS.has(key))) {
    return { ok: false, code: 'not_permitted' };
  }
  if (entries.some(([key, entry]) => !readPatchValue(key, entry))) {
    return { ok: false, code: 'invalid_request' };
  }
  return { ok: true, patch: Object.fromEntries(entries) as MiniAppWindowPatch };
}

const MINIAPP_WINDOW_OPTION_NUMBERS = [
  'width',
  'height',
  'minWidth',
  'minHeight',
  'x',
  'y',
] as const;
const MINIAPP_WINDOW_OPTION_BOOLEANS = [
  'visible',
  'resizable',
  'frame',
  'transparent',
  'alwaysOnTop',
  'clickThrough',
  'skipTaskbar',
] as const;

function parseMiniAppWindowOptions(value: unknown): MiniAppWindowOptions | null {
  if (!isPlainRecord(value)) return null;
  const options: { -readonly [K in keyof MiniAppWindowOptions]?: MiniAppWindowOptions[K] } = {};
  for (const key of MINIAPP_WINDOW_OPTION_NUMBERS) {
    const entry = value[key];
    if (typeof entry !== 'number' || !Number.isFinite(entry)) return null;
    options[key] = entry;
  }
  for (const key of MINIAPP_WINDOW_OPTION_BOOLEANS) {
    const entry = value[key];
    if (typeof entry !== 'boolean') return null;
    options[key] = entry;
  }
  // Built only from the two key lists above, so the key order is fixed too
  // (the preload compares states by their JSON).
  return options as MiniAppWindowOptions;
}

/** Rebuilds a state from only the contract fields; anything else is dropped. */
export function parseMiniAppWindowState(value: unknown): MiniAppWindowState | null {
  if (!isPlainRecord(value)) return null;
  const behavior =
    value.modeChangeReloadsPage === true ? { modeChangeReloadsPage: true as const } : {};
  if (value.mode === 'inline') return { mode: 'inline', ...behavior };
  if (value.mode !== 'window') return null;
  const window = parseMiniAppWindowOptions(value.window);
  return window ? { mode: 'window', window, ...behavior } : null;
}

/** Page-facing allowlist: `not_found` and unknown codes are not representable here. */
export function parseMiniAppWindowResult(
  value: unknown,
):
  | { readonly success: true; readonly state: MiniAppWindowState }
  | { readonly success: false; readonly code: MiniAppWindowErrorCode }
  | null {
  if (!isPlainRecord(value)) return null;
  if (value.success === true) {
    const state = parseMiniAppWindowState(value.state);
    return state ? { success: true, state } : null;
  }
  const code = MINIAPP_WINDOW_ERROR_CODES.find((candidate) => candidate === value.code);
  return value.success === false && code ? { success: false, code } : null;
}
