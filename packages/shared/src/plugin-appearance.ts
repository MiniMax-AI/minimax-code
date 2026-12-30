/**
 * Plugin appearance contract shared by the plugin reader (local runtime), the Electron
 * main process and the renderer. A plugin declares its appearance in
 * `appearance/appearance.json`, referenced by `.minimax-plugin/plugin.json#appearance`.
 *
 * Everything here is data: the host applies themes and fonts itself and only loads
 * page slots (`boot`, `pet`) as static pages in a sandbox. See
 * `.harness/docs/specs/plugin-page-slots/spec.md`.
 */

export const PLUGIN_APPEARANCE_DECLARATION_PATH = 'appearance/appearance.json';
export const PLUGIN_APPEARANCE_SCHEMA_VERSION = 1;

/** Spec 1.7: one appearance item (font, wallpaper image, wallpaper video or poster, page file). */
export const PLUGIN_APPEARANCE_MAX_FILE_BYTES = 100 * 1024 * 1024;
/** Spec 1.7: one page slot's page directory. */
export const PLUGIN_APPEARANCE_MAX_PAGE_DIRECTORY_BYTES = 200 * 1024 * 1024;
/**
 * The whole package of a plugin that declares appearance, derived from the two limits above: room
 * for a full page directory and two of the largest single items. It stays a finite number on
 * purpose — a package cannot lift its own package-level limits by declaring appearance — and it is
 * the same budget the official archive path applies. It is a cap on the package, not the sum of
 * what the item rules allow: a package whose items each pass but together exceed it, or that
 * holds one file larger than it, is rejected as a whole.
 */
export const PLUGIN_APPEARANCE_MAX_PACKAGE_BYTES =
  PLUGIN_APPEARANCE_MAX_PAGE_DIRECTORY_BYTES + 2 * PLUGIN_APPEARANCE_MAX_FILE_BYTES;

export const PLUGIN_APPEARANCE_FONT_EXTENSIONS = ['.woff2', '.ttf', '.otf'] as const;
/** Spec 2.9: wallpaper images and video posters. */
export const PLUGIN_WALLPAPER_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'] as const;
export const PLUGIN_WALLPAPER_VIDEO_EXTENSIONS = ['.mp4', '.webm'] as const;
export const PLUGIN_PAGE_SLOTS = ['boot', 'pet'] as const;
export type PluginPageSlot = (typeof PLUGIN_PAGE_SLOTS)[number];

export type PluginAppearanceMode = 'light' | 'dark';

/** Same token names as the bundled theme packs (`THEME_PACK_COLOR_TOKENS`, `THEME_PACK_CODE_TOKENS`). */
export interface PluginThemeModeDefinition {
  readonly colors: Readonly<Record<string, string>>;
  readonly code?: Readonly<Record<string, string>>;
  readonly backdrop?: {
    readonly base: string;
    readonly glowPrimary: string;
    readonly glowSecondary: string;
  };
}

export interface PluginThemeRecipe {
  readonly elevation?: 'flat' | 'soft' | 'lifted';
  readonly shape?: {
    readonly controlRadius?: number;
    readonly surfaceRadius?: number;
    readonly composerRadius?: number;
    readonly messageRadius?: number;
  };
}

/** A font reference inside a theme: a font this plugin declares, or a family-name list. */
export type PluginFontReference =
  | { readonly font: string }
  | { readonly families: readonly string[] };

export interface PluginThemeDeclaration {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly preview?: {
    readonly canvas: string;
    readonly surface: string;
    readonly accent: string;
    readonly text: string;
  };
  /** At least one mode; a theme with one mode locks the appearance to it (spec 2.2). */
  readonly modes: Partial<Record<PluginAppearanceMode, PluginThemeModeDefinition>>;
  readonly recipe?: PluginThemeRecipe;
  readonly fonts?: { readonly ui?: PluginFontReference; readonly code?: PluginFontReference };
}

export interface PluginFontFile {
  /** Package-relative path ending in .woff2, .ttf or .otf. */
  readonly path: string;
  readonly weight?: string;
  readonly style?: 'normal' | 'italic';
}

export interface PluginFontDeclaration {
  readonly id: string;
  /** CSS family name used to register bundled files. */
  readonly family: string;
  readonly label?: string;
  readonly files?: readonly PluginFontFile[];
  /** Fallback family names, tried in order after `family` (spec 2.3). */
  readonly fallback?: readonly string[];
}

export interface PluginPageDeclaration {
  readonly slot: PluginPageSlot;
  /** Package-relative HTML entry; its directory is the page directory copied to the cache. */
  readonly entry: string;
  readonly label?: string;
}

/**
 * The three wallpaper adjustments a plugin wallpaper exposes in the plugin settings area
 * (spec 2.12). Ranges and fallbacks are those of the user's own wallpaper
 * (`clampWallpaperAppearance` / `getDefaultWallpaperAppearance` in `packages/ui`); keep both
 * in step. Saturation and position always use the existing defaults.
 */
export interface PluginWallpaperAdjustments {
  readonly blur: number;
  readonly dim: number;
  readonly readingSurfaceOpacity: number;
}

/** Longest value a `text` plugin setting accepts; the host rejects longer ones (spec 6.2). */
export const PLUGIN_SETTING_TEXT_MAX_LENGTH = 10_000;

export const PLUGIN_WALLPAPER_ADJUSTMENT_KEYS = ['blur', 'dim', 'readingSurfaceOpacity'] as const;
export type PluginWallpaperAdjustmentKey = (typeof PLUGIN_WALLPAPER_ADJUSTMENT_KEYS)[number];

export const PLUGIN_WALLPAPER_ADJUSTMENT_RANGES: Readonly<
  Record<PluginWallpaperAdjustmentKey, { readonly min: number; readonly max: number }>
> = {
  blur: { min: 0, max: 30 },
  dim: { min: 0, max: 70 },
  readingSurfaceOpacity: { min: 0, max: 100 },
};

/**
 * Adjustments of a plugin wallpaper that declares no defaults: the values a wallpaper the user
 * uploads starts with (`getDefaultWallpaperAppearance()` in the renderer, kept equal by a test).
 */
export const PLUGIN_WALLPAPER_FALLBACK_ADJUSTMENTS: PluginWallpaperAdjustments = {
  blur: 10,
  dim: 22,
  readingSurfaceOpacity: 60,
};

/** Clamps one adjustment into its range; undefined for a value that is not a finite number. */
export function clampPluginWallpaperAdjustment(
  key: PluginWallpaperAdjustmentKey,
  value: unknown,
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const range = PLUGIN_WALLPAPER_ADJUSTMENT_RANGES[key];
  return Math.min(range.max, Math.max(range.min, value));
}

interface PluginWallpaperBase {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  /** Initial adjustments; a missing key uses the wallpaper defaults (spec 2.12). */
  readonly defaults?: Partial<PluginWallpaperAdjustments>;
}

/** Spec 2.9: an image, or a muted looping video with a poster image. */
export type PluginWallpaperDeclaration =
  | (PluginWallpaperBase & { readonly image: string })
  | (PluginWallpaperBase & { readonly video: string; readonly poster: string });

export type PluginSettingValue = boolean | number | string | readonly string[];

interface PluginSettingBase {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
}

export type PluginSettingDeclaration =
  | (PluginSettingBase & { readonly type: 'boolean'; readonly default?: boolean })
  | (PluginSettingBase & {
      readonly type: 'select';
      readonly options: readonly { readonly value: string; readonly label: string }[];
      readonly default?: string;
    })
  | (PluginSettingBase & {
      readonly type: 'multiselect';
      readonly options: readonly { readonly value: string; readonly label: string }[];
      readonly default?: readonly string[];
    })
  | (PluginSettingBase & {
      readonly type: 'number';
      readonly min?: number;
      readonly max?: number;
      readonly default?: number;
    })
  | (PluginSettingBase & { readonly type: 'text'; readonly default?: string })
  | (PluginSettingBase & {
      /** Pick among package files the plugin lists (spec 6.2). */
      readonly type: 'files';
      readonly files: readonly string[];
      readonly default?: readonly string[];
    });

/** A validated appearance contribution: invalid items are already dropped (spec 1.6). */
export interface PluginAppearanceContribution {
  readonly themes: readonly PluginThemeDeclaration[];
  readonly fonts: readonly PluginFontDeclaration[];
  readonly pages: readonly PluginPageDeclaration[];
  readonly settings: readonly PluginSettingDeclaration[];
  readonly wallpapers: readonly PluginWallpaperDeclaration[];
}

/** One plugin's appearance as the runtime reports it to the Electron main process. */
export interface PluginAppearanceEntry {
  /** Stable host key, the install identity: `<name>@<marketplace>`. */
  readonly pluginKey: string;
  readonly pluginName: string;
  readonly displayName?: string;
  readonly source: string;
  readonly enabled: boolean;
  /** Absolute package root, read by the main process when it materializes the cache. */
  readonly rootPath: string;
  /** Changes whenever any file of the contribution changes. */
  readonly contentDigest: string;
  readonly contribution: PluginAppearanceContribution;
}

export interface PluginAppearanceList {
  /** Signed-in Runtime account used to read the installed set, when available. */
  readonly accountId?: string;
  /** Bumps whenever the published plugin snapshot changes. */
  readonly revision: number;
  /**
   * Plugins whose appearance could be read. One whose declaration or files cannot be read right
   * now is left out without a new revision, so the same revision can list different entries.
   */
  readonly entries: readonly PluginAppearanceEntry[];
  /**
   * Keys of every installed plugin, with or without an entry above. The main process keeps the
   * stored settings of a plugin named here: missing from `entries` is not an uninstall.
   */
  readonly installedPluginKeys?: readonly string[];
  /** Desktop launchers use manifest names, which can differ from marketplace entry names. */
  readonly installedMiniAppIds?: readonly string[];
  /** Local keys follow the same publication as entries, so a preview cannot consume a boot-page install. */
  readonly publishedPluginKeys?: readonly string[];
}

/** A selection points at one item of one plugin; it is kept while the plugin is disabled (spec 7.2). */
export interface PluginAppearanceRef {
  readonly pluginKey: string;
  readonly itemId: string;
}

export type PluginAppearanceSelectionKind =
  | 'theme'
  | 'uiFont'
  | 'codeFont'
  | 'wallpaper'
  | 'boot'
  | 'pet';

/** Pet bridge session summary (spec 5.3). */
export type PetSessionStatus = 'awaiting' | 'running' | 'completed' | 'error' | 'idle';
export interface PetSessionSummary {
  readonly sessionId: string;
  readonly title: string;
  readonly status: PetSessionStatus;
}

const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** The id of a theme, font, wallpaper or setting: what a declaration may use and the host accepts. */
export function isPluginAppearanceItemId(value: unknown): value is string {
  return typeof value === 'string' && ITEM_ID.test(value);
}

/** Largest radius a theme may set, in px: the bound of both the declaration check and the renderer. */
export const PLUGIN_THEME_MAX_RADIUS = 64;

/**
 * Theme token names a theme may set. The bundled theme packs use these same lists
 * (`THEME_PACK_COLOR_TOKENS` / `THEME_PACK_CODE_TOKENS` in the renderer are these arrays).
 */
export {
  THEME_CODE_TOKENS as PLUGIN_THEME_CODE_TOKENS,
  THEME_COLOR_TOKENS as PLUGIN_THEME_COLOR_TOKENS,
} from './plugin-extension/theme-tokens.js';

/**
 * Reader diagnostics. `DECLARATION_INVALID` drops the whole appearance; the item codes drop one
 * theme, font, wallpaper, page or setting; `FIELD_IGNORED` drops one unknown field (e.g. `iconStyle`, `css`).
 * A diagnostic names the item or field, never its value.
 */
export const PLUGIN_APPEARANCE_DIAGNOSTIC_CODES = [
  'APPEARANCE_DECLARATION_INVALID',
  'APPEARANCE_ITEM_INVALID',
  'APPEARANCE_ITEM_TOO_LARGE',
  'APPEARANCE_FIELD_IGNORED',
  'APPEARANCE_DIAGNOSTICS_TRUNCATED',
] as const;
export type PluginAppearanceDiagnosticCode = (typeof PLUGIN_APPEARANCE_DIAGNOSTIC_CODES)[number];

export interface PluginAppearanceDiagnostic {
  readonly code: PluginAppearanceDiagnosticCode;
  /** `appearance/appearance.json`, `themes/<id>`, `fonts/<id>`, `wallpapers/<id>`, `pages/<slot>`, `settings/<key>`, or a field below one. */
  readonly name: string;
}

/**
 * Package file facts the caller gathered for the paths the declaration references
 * (`listPluginAppearanceReferencedPaths`). A path is absent when it is not a regular file
 * (or directory) inside the package.
 */
export interface PluginAppearanceFileFacts {
  /** Package-relative POSIX path → size in bytes. */
  readonly files: Readonly<Record<string, number>>;
  /** Page directory (package-relative POSIX path) → sum of all file sizes and the largest one. */
  readonly directories: Readonly<
    Record<string, { readonly totalBytes: number; readonly largestFileBytes: number }>
  >;
}

export interface PluginAppearanceValidation {
  /** `undefined` when the declaration itself is invalid (spec 1.6). */
  readonly contribution: PluginAppearanceContribution | undefined;
  readonly diagnostics: readonly PluginAppearanceDiagnostic[];
}
