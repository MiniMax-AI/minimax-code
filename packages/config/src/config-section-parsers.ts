import type { NotificationsConfig, PluginsConfig, StartupRecoveryFaultConfig } from './config.js';

export function parsePluginsConfig(raw: unknown): PluginsConfig {
  if (raw === undefined) return { forbidden: [] };
  if (
    raw === null ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)
  ) {
    throw new Error('Invalid plugins config: expected an object.');
  }
  const { forbidden } = raw as Record<string, unknown>;
  if (forbidden === undefined) return { forbidden: [] };
  if (!Array.isArray(forbidden)) {
    throw new Error('Invalid plugins.forbidden config: expected an array of plugin names.');
  }

  const names = new Set<string>();
  for (const [index, name] of forbidden.entries()) {
    if (!isPluginNameEntry(name)) {
      throw new Error(
        `Invalid plugins.forbidden[${index}]: expected a non-empty plugin name string.`,
      );
    }
    names.add(normalizePluginName(name));
  }
  return { forbidden: [...names] };
}

/** What counts as one plugins.forbidden entry; the parser and the fail-closed path share it. */
function isPluginNameEntry(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * How plugin names compare against plugins.forbidden: trimmed, NFKC, lowercased.
 * Every place that enforces the deny-list uses this, so it cannot drift from
 * what the list stores.
 */
export function normalizePluginName(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

/**
 * The plugins.forbidden names that are still readable in an invalid plugins
 * section. Failing closed keeps them: dropping the list would load official
 * plugins the user turned off.
 */
export function readableForbiddenPlugins(raw: unknown): string[] {
  const forbidden =
    raw != null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).forbidden
      : undefined;
  if (!Array.isArray(forbidden)) return [];
  return [...new Set(forbidden.filter(isPluginNameEntry).map(normalizePluginName))];
}

export function parseStartupRecoveryFault(raw: unknown): {
  startupRecoveryFault?: StartupRecoveryFaultConfig;
} {
  if (!raw || typeof raw !== 'object') return {};
  const step: unknown = Reflect.get(raw, 'step');
  const mode: unknown = Reflect.get(raw, 'mode');
  if (typeof step !== 'string' || (mode !== 'hang' && mode !== 'fail')) return {};
  return { startupRecoveryFault: { step, mode } };
}

/** A test fault section kept as written when it is an object; its owner checks its fields. */
export function parseTestFault<K extends 'bunnyInboxFault' | 'bunnyOutboxFault'>(
  key: K,
  raw: unknown,
): Partial<Record<K, Readonly<Record<string, unknown>>>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return { [key]: raw as Readonly<Record<string, unknown>> } as Partial<
    Record<K, Readonly<Record<string, unknown>>>
  >;
}

/**
 * `Config.pluginAppearanceStartupFault`. Test-only: delays or fails parts of the Electron startup
 * for plugin page slot and system font checks. The Electron main process ignores it in production
 * builds.
 */
export interface PluginAppearanceStartupFaultConfig {
  /** Delay before the local runtime is launched, so it becomes ready this much later. */
  readonly runtimeReadyDelayMs?: number;
  /** Make every local runtime launch fail. */
  readonly failRuntimeStart?: boolean;
  /** Make every main window account initialization fail (the auth status check). */
  readonly failAccountInit?: boolean;
  /** Keep the first account initialization unfinished this long. */
  readonly accountInitDelayMs?: number;
  /** Run as if the system asked for reduced motion. */
  readonly reducedMotion?: boolean;
  /** Show no plugin boot screen (the control picture of a boot screen check). */
  readonly skipBootOverlay?: boolean;
  readonly failSystemFonts?: boolean;
  /** Finish listing the system fonts this much later. */
  readonly systemFontsDelayMs?: number;
  /** Return these family names instead of the real system font listing. */
  readonly systemFontsList?: readonly string[];
  /** Return this many generated family names ("Fixture Font 0001"…) instead of the listing. */
  readonly systemFontsGenerate?: number;
  /** Add these family names to the system font listing. */
  readonly systemFontsExtra?: readonly string[];
}

const MAX_PLUGIN_APPEARANCE_READY_DELAY_SECONDS = 600;

const MAX_PLUGIN_APPEARANCE_FONT_NAMES = 10_000;
const MAX_PLUGIN_APPEARANCE_FONT_NAME_LENGTH = 100;

/** A list of font family names for the system font test switches; null when malformed. */
function parseFontNameList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = value
    .filter(
      (name): name is string =>
        typeof name === 'string' &&
        name.trim().length > 0 &&
        name.length <= MAX_PLUGIN_APPEARANCE_FONT_NAME_LENGTH,
    )
    .slice(0, MAX_PLUGIN_APPEARANCE_FONT_NAMES);
  return names.length > 0 ? names : undefined;
}

/**
 * `pluginAppearanceStartupFault: { runtimeReadyDelaySeconds: 45 }`, `{ runtimeStart: fail }`,
 * `{ accountInit: fail }`, `{ accountInitDelaySeconds: 20 }`, `{ reducedMotion: true }`,
 * `{ bootOverlay: off }`, or the system font switches `{ systemFonts: fail }`,
 * `{ systemFontsDelaySeconds: 6 }`, `{ systemFontsList: [Georgia] }`,
 * `{ systemFontsGenerate: 2500 }` and `{ systemFontsExtra: [NoSuchFont-Fixture] }`. Anything else
 * is dropped.
 */
export function parsePluginAppearanceStartupFault(raw: unknown): {
  pluginAppearanceStartupFault?: PluginAppearanceStartupFaultConfig;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const delay: unknown = Reflect.get(raw, 'runtimeReadyDelaySeconds');
  const start: unknown = Reflect.get(raw, 'runtimeStart');
  const accountInit: unknown = Reflect.get(raw, 'accountInit');
  const accountInitDelay: unknown = Reflect.get(raw, 'accountInitDelaySeconds');
  const reducedMotion: unknown = Reflect.get(raw, 'reducedMotion');
  const bootOverlay: unknown = Reflect.get(raw, 'bootOverlay');
  const systemFonts: unknown = Reflect.get(raw, 'systemFonts');
  const systemFontsDelay: unknown = Reflect.get(raw, 'systemFontsDelaySeconds');
  const systemFontsGenerate: unknown = Reflect.get(raw, 'systemFontsGenerate');
  const fault: {
    -readonly [Key in keyof PluginAppearanceStartupFaultConfig]: PluginAppearanceStartupFaultConfig[Key];
  } = {};
  const delaySeconds = (value: unknown) =>
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_PLUGIN_APPEARANCE_READY_DELAY_SECONDS
      ? Math.round(value * 1000)
      : undefined;
  const readyDelayMs = delaySeconds(delay);
  if (readyDelayMs !== undefined) fault.runtimeReadyDelayMs = readyDelayMs;
  if (start === 'fail') fault.failRuntimeStart = true;
  if (accountInit === 'fail') fault.failAccountInit = true;
  const accountInitDelayMs = delaySeconds(accountInitDelay);
  if (accountInitDelayMs !== undefined) fault.accountInitDelayMs = accountInitDelayMs;
  if (reducedMotion === true) fault.reducedMotion = true;
  if (bootOverlay === 'off') fault.skipBootOverlay = true;
  if (systemFonts === 'fail') fault.failSystemFonts = true;
  const systemFontsDelayMs = delaySeconds(systemFontsDelay);
  if (systemFontsDelayMs !== undefined) fault.systemFontsDelayMs = systemFontsDelayMs;
  const systemFontsList = parseFontNameList(Reflect.get(raw, 'systemFontsList'));
  if (systemFontsList) fault.systemFontsList = systemFontsList;
  if (
    typeof systemFontsGenerate === 'number' &&
    Number.isInteger(systemFontsGenerate) &&
    systemFontsGenerate > 0 &&
    systemFontsGenerate <= MAX_PLUGIN_APPEARANCE_FONT_NAMES
  ) {
    fault.systemFontsGenerate = systemFontsGenerate;
  }
  const systemFontsExtra = parseFontNameList(Reflect.get(raw, 'systemFontsExtra'));
  if (systemFontsExtra) fault.systemFontsExtra = systemFontsExtra;
  return Object.keys(fault).length > 0 ? { pluginAppearanceStartupFault: fault } : {};
}

export function parseNotificationsConfig(raw: unknown): NotificationsConfig | undefined {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  return {
    branchFinish: typeof obj.branchFinish === 'boolean' ? obj.branchFinish : false,
  };
}
