/**
 * Semantic color derivation, shared by the wallpaper generator and `ctx.theme.set`.
 *
 * The math lives here rather than in `@mavis/ui` because two callers now need it: the renderer
 * derives a whole pack from an image's palette, and the runtime derives one from the handful of
 * anchors a plugin names. Both must produce the same tokens from the same seed, so a plugin's
 * theme is exactly the pack the wallpaper path would have built.
 *
 * Pure: no DOM, no React, no image decoding.
 */

import type { THEME_CODE_TOKENS, THEME_COLOR_TOKENS } from './theme-tokens.js';

/** The anchors a plugin may name; every other token is derived from these. */
export type ExtensionThemeAnchor =
  | 'surface-0'
  | 'text-primary'
  | 'surface-1'
  | 'text-secondary'
  | 'text-tertiary'
  | 'accent'
  | 'border';

/** Every anchor, in the order a theme reads: surfaces, then ink, then accent. */
export const THEME_ANCHOR_NAMES: readonly ExtensionThemeAnchor[] = Object.freeze([
  'surface-0',
  'text-primary',
  'surface-1',
  'text-secondary',
  'text-tertiary',
  'accent',
  'border',
]);

/** A theme without these two cannot be made readable: everything else has a host default. */
export const REQUIRED_THEME_ANCHORS: readonly ExtensionThemeAnchor[] = Object.freeze([
  'surface-0',
  'text-primary',
]);

export const MIN_THEME_ANCHORS = 2;

export type ResolvedThemeMode = 'light' | 'dark';

type ThemeColorToken = (typeof THEME_COLOR_TOKENS)[number];

/** The two tokens the pack's own renderer would otherwise fill in. */
type CompletedColorToken = 'icon_interaction_accent_accent' | 'text_label_accent_inactive';

/**
 * The semantic tokens a mode derives. Names match the CSS variables a theme pack publishes
 * (`--<name>`), so a derived pack is applied through the same path as a bundled one.
 */
export type ThemeModeColors = Readonly<
  Record<Exclude<ThemeColorToken, CompletedColorToken>, string>
>;

/** The 9 syntax roles; they ride `--code-theme-<role>` rather than the semantic token list. */
export type ThemeModeCodeColors = Readonly<Record<(typeof THEME_CODE_TOKENS)[number], string>>;

/** The three colors the window's own background gradient draws with. */
export interface ThemeModeBackdrop {
  readonly base: string;
  readonly glowPrimary: string;
  readonly glowSecondary: string;
}

/** One mode of a theme pack: the shape `@mavis/ui` applies and a plugin theme derives into. */
export interface DerivedThemeMode {
  readonly colors: ThemeModeColors;
  readonly code: ThemeModeCodeColors;
  readonly backdrop: ThemeModeBackdrop;
}

/**
 * A mode with all 47 tokens a pack publishes, `CompletedColorToken` included. This is what a plugin
 * theme hands the window.
 */
export interface CompleteThemeMode extends DerivedThemeMode {
  readonly colors: Readonly<Record<ThemeColorToken, string>>;
}

/** The contrast a mode's ink achieves against the surfaces it sits on. */
export interface ThemeAccessibilityReport {
  /**
   * Worst text-against-surface ratio after every text color was corrected; what the window renders.
   * Correction never leaves it under about 4.1:1, so it can exceed 4.5 while `passed` is false.
   */
  readonly minimumTextContrast: number;
  /**
   * The same measurement of the anchors as the author wrote them, before correction. Both verdicts
   * are judged on it: under 3:1 the palette is rejected, from 3 up to 4.5 it is applied with
   * `passed: false`.
   */
  readonly declaredMinimumTextContrast: number;
  /** The declared text color and the surface it fell short on; only present when not `passed`. */
  readonly worstPair?: readonly [text: string, surface: string];
  /** `declaredMinimumTextContrast >= 4.5`: the anchors read as written, without correction. */
  readonly passed: boolean;
}

/** The anchors a plugin named, hex-normalized; the rest keep the host default. */
export type ThemeAnchors = Partial<Record<ExtensionThemeAnchor, string>>;

/** One set of anchors per mode; at least one is named. */
export type ThemeAnchorHalves = Partial<Record<ResolvedThemeMode, ThemeAnchors>>;

export interface ThemeDeriveInput {
  readonly mode: ResolvedThemeMode;
  /** `surface-0` and `text-primary` are required. */
  readonly anchors: ThemeAnchors;
}

export interface ThemeDeriveResult {
  readonly mode: ResolvedThemeMode;
  readonly modeData: CompleteThemeMode;
  readonly accessibility: ThemeAccessibilityReport;
  /** Whether the panels came out light or dark (`panelScheme`), whatever `mode` asked for. */
  readonly scheme: ResolvedThemeMode;
  /** Tokens that were corrected or filled from a host default; what `inspect` shows the author. */
  readonly diagnostics: readonly string[];
  /**
   * Present when the anchors the author wrote — measured before any correction — are below
   * `MINIMUM_TEXT_CONTRAST`; `set` rejects the whole theme and `pair` names the two colors to fix.
   */
  readonly reject?: { readonly pair: readonly [string, string]; readonly ratio: number };
}

/** Text must reach WCAG AA; below this, as declared, the anchors are refused rather than corrected. */
export const MINIMUM_TEXT_CONTRAST = 3;
/** The ratio a theme reports as comfortable, and the floor a correction aims past. */
export const COMFORTABLE_TEXT_CONTRAST = 4.5;
/** The correction aims a little past AA so rounding in a color space cannot land under it. */
export const CONTRAST_CORRECTION_TARGET = 4.65;

/**
 * The color the host supplies when a plugin names none. These are the default pack's own values,
 * copied rather than imported so a plugin theme can never make the bundled packs import this file.
 */
const DEFAULT_WHITE = '#ffffff';
const DEFAULT_BLACK = '#171717';
const DEFAULT_LIGHT_SURFACE = '#f7f7f5';
const DEFAULT_DARK_SURFACE = '#171717';
const DEFAULT_DARK_CANVAS = '#101010';
const DEFAULT_LIGHT_TEXT = '#20201f';
const DEFAULT_DARK_TEXT = '#f2f2ee';
const DEFAULT_LIGHT_SECONDARY_TEXT = '#5e5e5a';
const DEFAULT_DARK_SECONDARY_TEXT = '#b5b5af';
const DEFAULT_LIGHT_TERTIARY_TEXT = '#777772';
const DEFAULT_DARK_TERTIARY_TEXT = '#989892';
const DEFAULT_ACCENT = '#0094fc';
/** Modes the wallpaper generator offers; a plugin theme always derives the `balanced` depth. */
export type ThemeDepth = 'neutral' | 'balanced' | 'vibrant';

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));
const byte = (value: number) => Math.round(clamp(value) * 255);
const channel = (value: number) => byte(value).toString(16).padStart(2, '0');

/** `#rrggbbaa` → `#rrggbb` + alpha; a bare `#rgb`/`#rrggbb` is opaque. */
export function splitAlpha(value: string): { readonly hex: string; readonly alpha: number } {
  const normalized = normalizeHex(value);
  const alpha = normalized.length === 9 ? Number.parseInt(normalized.slice(7), 16) / 255 : 1;
  return { hex: normalized.slice(0, 7), alpha };
}

/**
 * The one color syntax a theme may name: `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`, answered in the
 * canonical `#rrggbb` / `#rrggbbaa` form, or `undefined` for anything else. This is the boundary
 * check `theme.set` validates against *and* the normalization the derivation reads, so a color can
 * never be approved in one form and derived in another (`#fff` used to pass the host and then be
 * absorbed as mid grey here).
 */
export function parseThemeHex(value: string): string | undefined {
  if (!/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(value)) return undefined;
  const digits = value.slice(1).toLowerCase();
  // A short form repeats each digit: `#abcf` is `#aabbccff`.
  const expanded =
    digits.length <= 4 ? [...digits].map((digit) => `${digit}${digit}`).join('') : digits;
  return `#${expanded}`;
}

/**
 * Takes a color to its canonical form, falling back to mid grey. The one place a malformed color is
 * absorbed: a caller that has not been through `parseThemeHex` (the wallpaper's own seeds) cannot
 * hand the derivation something it would misread.
 */
export function normalizeHex(value: string): string {
  return parseThemeHex(value) ?? '#6f6f6f';
}

export function hexToRgb(value: string): Rgb {
  const hex = normalizeHex(value).slice(1);
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

export function rgbToHex({ r, g, b }: Rgb): string {
  return `#${channel(r / 255)}${channel(g / 255)}${channel(b / 255)}`;
}

export function rgbToHsl({ r, g, b }: Rgb): Hsl {
  const red = r / 255;
  const green = g / 255;
  const blue = b / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;
  let hue = 0;
  if (delta > 0) {
    if (max === red) hue = ((green - blue) / delta) % 6;
    else if (max === green) hue = (blue - red) / delta + 2;
    else hue = (red - green) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  const lightness = (max + min) / 2;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  return { h: hue, s: saturation, l: lightness };
}

export function hslToHex({ h, s, l }: Hsl): string {
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const section = (((h % 360) + 360) % 360) / 60;
  const x = chroma * (1 - Math.abs((section % 2) - 1));
  let red = 0;
  let green = 0;
  let blue = 0;
  if (section < 1) [red, green] = [chroma, x];
  else if (section < 2) [red, green] = [x, chroma];
  else if (section < 3) [green, blue] = [chroma, x];
  else if (section < 4) [green, blue] = [x, chroma];
  else if (section < 5) [red, blue] = [x, chroma];
  else [red, blue] = [chroma, x];
  const match = l - chroma / 2;
  return rgbToHex({ r: byte(red + match), g: byte(green + match), b: byte(blue + match) });
}

export function mix(first: string, second: string, amount: number): string {
  const a = hexToRgb(first);
  const b = hexToRgb(second);
  const weight = clamp(amount);
  return rgbToHex({
    r: Math.round(a.r + (b.r - a.r) * weight),
    g: Math.round(a.g + (b.g - a.g) * weight),
    b: Math.round(a.b + (b.b - a.b) * weight),
  });
}

export function composite(foreground: string, background: string, alpha: number): string {
  return mix(background, foreground, clamp(alpha));
}

export function withAlpha(value: string, alpha: number): string {
  return `${normalizeHex(value).slice(0, 7)}${channel(alpha)}`;
}

export function relativeLuminance(value: string): number {
  const rgb = hexToRgb(value);
  const linear = [rgb.r, rgb.g, rgb.b].map((entry) => {
    const normalized = entry / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  const [red = 0, green = 0, blue = 0] = linear;
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

export function getContrastRatio(first: string, second: string): number {
  const high = Math.max(relativeLuminance(first), relativeLuminance(second));
  const low = Math.min(relativeLuminance(first), relativeLuminance(second));
  return (high + 0.05) / (low + 0.05);
}

/** Nudges a color's lightness until it clears `target` on one background. */
export function ensureContrast(
  value: string,
  background: string,
  target = COMFORTABLE_TEXT_CONTRAST,
): string {
  if (getContrastRatio(value, background) >= target) return normalizeHex(value).slice(0, 7);
  const hsl = rgbToHsl(hexToRgb(value));
  const backgroundIsLight = relativeLuminance(background) > 0.45;
  for (let step = 1; step <= 20; step += 1) {
    const candidate = hslToHex({
      ...hsl,
      l: clamp(hsl.l + (backgroundIsLight ? -1 : 1) * step * 0.035),
    });
    if (getContrastRatio(candidate, background) >= target) return candidate;
  }
  return backgroundIsLight ? DEFAULT_BLACK : DEFAULT_LIGHT_SURFACE;
}

export function minimumContrast(value: string, backgrounds: readonly string[]): number {
  return Math.min(...backgrounds.map((background) => getContrastRatio(value, background)));
}

/**
 * Nudges a color's lightness — keeping its hue — until it clears `target` on every background it can
 * land on, and otherwise answers with whichever of the palette's own inks reads best there.
 *
 * Both directions are tried: away from the background's lightness first, then the other way, because
 * a mid grey surface has no obvious direction and a hue keeps its character unless only the opposite
 * move reads.
 *
 * The fallback bounds the result from below: against any background, the better of near-black and
 * near-white reads at about 4.1:1 at worst (the two curves cross near luminance 0.19, a mid-dark
 * grey), so a corrected text color never drops under 3:1 even where neither ink reaches 4.5:1.
 */
export function ensureContrastAcross(
  value: string,
  backgrounds: readonly string[],
  target = CONTRAST_CORRECTION_TARGET,
): string {
  if (minimumContrast(value, backgrounds) >= target) return normalizeHex(value).slice(0, 7);
  const base = rgbToHsl(hexToRgb(value));
  const lighter = relativeLuminance(backgrounds[0] ?? DEFAULT_WHITE) <= 0.45;
  for (const direction of lighter ? [1, -1] : [-1, 1]) {
    for (let step = 1; step <= 28; step += 1) {
      const candidate = hslToHex({ ...base, l: clamp(base.l + direction * step * 0.035) });
      if (minimumContrast(candidate, backgrounds) >= target) return candidate;
    }
  }
  const blackContrast = minimumContrast(DEFAULT_BLACK, backgrounds);
  const whiteContrast = minimumContrast(DEFAULT_LIGHT_SURFACE, backgrounds);
  return blackContrast >= whiteContrast ? DEFAULT_BLACK : DEFAULT_LIGHT_SURFACE;
}

/**
 * The wallpaper's three depths: the same hue, at three chroma and lightness budgets, so a photo
 * yields a neutral, a balanced and a vibrant reading of one accent.
 */
export function tuneAnchor(value: string, depth: ThemeDepth): string {
  const hsl = rgbToHsl(hexToRgb(value));
  if (depth === 'neutral') {
    return hslToHex({ h: hsl.h, s: clamp(hsl.s * 0.4, 0.08, 0.2), l: 0.48 });
  }
  if (depth === 'balanced') {
    return hslToHex({ h: hsl.h, s: clamp(hsl.s * 0.9, 0.18, 0.48), l: 0.48 });
  }
  return hslToHex({ h: hsl.h, s: clamp(hsl.s * 1.25, 0.32, 0.68), l: 0.5 });
}

/** The anchors a mode is built from, after the caller resolved every default it wanted. */
export interface DeriveModeAnchors {
  /** The accent hue every surface is tinted with and every interaction color is built from. */
  readonly seed: string;
  /** `surface-0`: the configurable base canvas. Defaults to a tinted white/black. */
  readonly surface?: string;
  /** `surface-1`: the panel surface. Defaults to a tint of `seed`. */
  readonly surfaceRaised?: string;
  /** `text-primary`. Defaults to the palette's own ink. */
  readonly textPrimary?: string;
  readonly textSecondary?: string;
  readonly textTertiary?: string;
  /** `accent`: marks, focus rings and the accent label. Defaults to `seed`. */
  readonly accent?: string;
  /** `border`: the hairline between surfaces. Defaults to `text-primary` at low alpha. */
  readonly border?: string;
  readonly depth?: ThemeDepth;
  /**
   * The color a translucent surface is measured over: the wallpaper behind a pack, or the plugin's
   * own base surface. Mid grey when nothing better is known.
   */
  readonly backdrop?: string;
  /** `true` when `backdrop` is a user-chosen base surface rather than an unknown background. */
  readonly backdropIsSurface?: boolean;
}

/**
 * Whether a palette's panels are light or dark. A base surface the author names decides it by its
 * own luminance, so a dark `surface-0` darkens the panels of both modes; without one the requested
 * mode does, as for the wallpaper's own packs. The one rule: the derivation tints by it, and a
 * window wearing a single-mode plugin theme takes the same light or dark as its panels.
 */
export function panelScheme(
  anchors: Pick<DeriveModeAnchors, 'surface' | 'surfaceRaised'>,
  mode: ResolvedThemeMode,
): ResolvedThemeMode {
  const base = anchors.surfaceRaised ?? anchors.surface;
  if (base === undefined) return mode;
  return relativeLuminance(base) > 0.45 ? 'light' : 'dark';
}

/**
 * The single derivation: seed + anchors → 47 colors, 9 code roles and the window backdrop.
 *
 * Every surface is a tint of the anchor rather than a fixed grey, and every text color is pushed
 * to 4.5:1 against the surfaces it can land on, so the pack stays readable over a bright or a dark
 * wallpaper and over a plugin's own artwork.
 */
export function deriveMode(anchors: DeriveModeAnchors, mode: ResolvedThemeMode): DerivedThemeMode {
  const { seed, depth = 'balanced', backdrop, backdropIsSurface = false } = anchors;
  // Text-bearing surfaces must remain readable even over the brightest or darkest backdrop pixel.
  // The depth changes chroma and depth, not the safety floor.
  const surfaceOpacity = depth === 'neutral' ? 0.9 : depth === 'balanced' ? 0.86 : 0.82;
  const elevatedOpacity = depth === 'neutral' ? 0.96 : depth === 'balanced' ? 0.94 : 0.92;
  // The tone every surface follows. A dark base darkens the panels and a light one lightens them,
  // so a palette never gets a near-white panel mixed into it; without a base the seed tints them,
  // exactly as the wallpaper's own packs do.
  const base = anchors.surfaceRaised ?? anchors.surface ?? seed;
  const lightSurface = panelScheme(anchors, mode) === 'light';
  const canvas = lightSurface
    ? mix(base, DEFAULT_WHITE, 0.91)
    : mix(base, DEFAULT_DARK_CANVAS, 0.87);
  const surface = lightSurface
    ? mix(base, DEFAULT_WHITE, 0.96)
    : mix(base, DEFAULT_DARK_SURFACE, 0.91);
  // A panel the author names is the color they asked to see, not a tint of it.
  const raised =
    anchors.surfaceRaised === undefined
      ? lightSurface
        ? mix(base, DEFAULT_WHITE, 0.985)
        : mix(base, '#242424', 0.9)
      : normalizeHex(anchors.surfaceRaised).slice(0, 7);
  const tertiary = lightSurface ? mix(base, DEFAULT_WHITE, 0.82) : mix(base, '#303030', 0.78);
  // Ink is corrected against the surfaces it can land on, at the opacity the pack publishes them
  // with. A theme pack's panels are translucent over a wallpaper, so both extremes stand in for the
  // unknown photo; a plugin theme names its own base surface, and measuring that one instead of the
  // extremes is what keeps a dark palette from being read as a mid grey panel.
  const readableBackgrounds = surfacesUnder(
    [
      { color: surface, alpha: surfaceOpacity },
      { color: raised, alpha: elevatedOpacity },
      { color: tertiary, alpha: surfaceOpacity },
      { color: canvas, alpha: Math.max(0.68, surfaceOpacity - 0.02) },
    ],
    backdropIsSurface ? backdrop : undefined,
  );
  const primaryText = ensureContrastAcross(
    anchors.textPrimary ?? (lightSurface ? DEFAULT_LIGHT_TEXT : DEFAULT_DARK_TEXT),
    readableBackgrounds,
  );
  const secondaryText = ensureContrastAcross(
    anchors.textSecondary ??
      (lightSurface ? DEFAULT_LIGHT_SECONDARY_TEXT : DEFAULT_DARK_SECONDARY_TEXT),
    readableBackgrounds,
  );
  const tertiaryText = ensureContrastAcross(
    anchors.textTertiary ??
      (lightSurface ? DEFAULT_LIGHT_TERTIARY_TEXT : DEFAULT_DARK_TERTIARY_TEXT),
    readableBackgrounds,
  );
  const accent = anchors.accent ? normalizeHex(anchors.accent).slice(0, 7) : seed;
  const accentText = ensureContrastAcross(accent, readableBackgrounds);
  // The primary button's fill follows the panel it sits on, not the requested mode: an author's own
  // base surface decides whether the window reads light or dark. Its label is whatever reads on the
  // corrected primary ink, because buttons that paint `text_default_primary` as a background put
  // `text_default_inverted` on that ink, not on `surface`.
  const primaryAction = lightSurface ? mix(seed, '#161616', 0.55) : mix(seed, DEFAULT_WHITE, 0.72);
  const inverted =
    getContrastRatio(DEFAULT_BLACK, primaryText) >= getContrastRatio(DEFAULT_WHITE, primaryText)
      ? DEFAULT_BLACK
      : DEFAULT_WHITE;
  const border = anchors.border ? normalizeHex(anchors.border) : undefined;

  return {
    colors: {
      bg_default_primary: withAlpha(surface, surfaceOpacity),
      bg_default_primary_elevated: withAlpha(raised, elevatedOpacity),
      bg_default_secondary: withAlpha(canvas, Math.max(0.64, surfaceOpacity - 0.08)),
      bg_default_secondary_elevated: withAlpha(surface, elevatedOpacity),
      bg_default_tertiary: withAlpha(tertiary, surfaceOpacity),
      bg_default_tertiary_elevated: withAlpha(raised, elevatedOpacity),
      bg_default_scrim: withAlpha(canvas, Math.max(0.68, surfaceOpacity - 0.02)),
      bg_grouped_primary: withAlpha(canvas, Math.max(0.64, surfaceOpacity - 0.08)),
      bg_grouped_primary_elevated: withAlpha(surface, elevatedOpacity),
      bg_grouped_secondary: withAlpha(surface, surfaceOpacity),
      bg_grouped_secondary_elevated: withAlpha(raised, elevatedOpacity),
      bg_grouped_tertiary: withAlpha(tertiary, surfaceOpacity),
      bg_grouped_tertiary_elevated: withAlpha(raised, elevatedOpacity),
      bg_interaction_accent_focus_blue: seed,
      bg_interaction_accent_focus_highlight: withAlpha(mix(seed, surface, 0.72), 0.92),
      bg_interaction_primary_default: primaryAction,
      bg_interaction_primary_hover: mix(
        primaryAction,
        lightSurface ? '#000000' : DEFAULT_WHITE,
        0.1,
      ),
      bg_interaction_primary_press: mix(
        primaryAction,
        lightSurface ? '#000000' : DEFAULT_WHITE,
        0.18,
      ),
      bg_interaction_primary_selected: primaryAction,
      bg_interaction_secondary_default: withAlpha(primaryText, 0.05),
      bg_interaction_secondary_hover: withAlpha(primaryText, 0.09),
      bg_interaction_secondary_press: withAlpha(primaryText, 0.14),
      bg_interaction_secondary_selected: withAlpha(seed, 0.18),
      bg_interaction_tertiary_hover: withAlpha(seed, 0.1),
      bg_interaction_tertiary_press: withAlpha(seed, 0.16),
      bg_interaction_tertiary_selected: withAlpha(seed, 0.13),
      bg_status_blue: withAlpha(mix(seed, surface, 0.65), 0.92),
      border_accent: accent,
      border_default: border ? withAlpha(border, 0.5) : withAlpha(primaryText, 0.15),
      border_heavy: border ? withAlpha(border, 0.9) : withAlpha(primaryText, 0.72),
      border_light: border ? withAlpha(border, 0.25) : withAlpha(primaryText, 0.09),
      icon_default_accent: accent,
      icon_default_inverted: inverted,
      icon_default_primary: primaryText,
      icon_default_secondary: secondaryText,
      icon_default_tertiary: tertiaryText,
      text_default_accent: accentText,
      text_default_inverted: inverted,
      text_default_primary: primaryText,
      text_default_secondary: secondaryText,
      text_default_tertiary: tertiaryText,
      text_label_accent_default: accentText,
      text_label_accent_hover: ensureContrast(
        mix(accentText, lightSurface ? '#000000' : DEFAULT_WHITE, 0.12),
        surface,
      ),
      text_label_accent_press: ensureContrast(
        mix(accentText, lightSurface ? '#000000' : DEFAULT_WHITE, 0.22),
        surface,
      ),
      utility_scrollbar: withAlpha(primaryText, 0.24),
    },
    code: {
      default: primaryText,
      muted: tertiaryText,
      comment: tertiaryText,
      keyword: ensureContrastAcross(
        mix(seed, lightSurface ? '#713b94' : '#d8a5ed', 0.5),
        readableBackgrounds,
      ),
      string: ensureContrastAcross(
        mix(seed, lightSurface ? '#317a4e' : '#8dcc9b', 0.55),
        readableBackgrounds,
      ),
      function: ensureContrastAcross(
        mix(seed, lightSurface ? '#365f9f' : '#9bb7ef', 0.55),
        readableBackgrounds,
      ),
      type: ensureContrastAcross(
        mix(seed, lightSurface ? '#875525' : '#e2b77d', 0.55),
        readableBackgrounds,
      ),
      property: ensureContrastAcross(
        mix(seed, lightSurface ? '#995545' : '#e79b88', 0.55),
        readableBackgrounds,
      ),
      number: ensureContrastAcross(
        mix(seed, lightSurface ? '#246d7a' : '#86cbd6', 0.55),
        readableBackgrounds,
      ),
    },
    backdrop: {
      base: canvas,
      glowPrimary: mix(seed, lightSurface ? DEFAULT_WHITE : '#303030', 0.58),
      glowSecondary: mix(seed, lightSurface ? '#e5e5e5' : '#1d1d1d', 0.72),
    },
  };
}

/**
 * An anchor without its alpha. A base surface, an ink or an accent is a solid color, and carrying
 * an author's alpha into the derivation would tint every token built from it.
 */
function opaque(value: string | undefined): string | undefined {
  return value === undefined ? undefined : splitAlpha(value).hex;
}

/**
 * What a translucent surface can sit on. A theme pack is drawn over a wallpaper, so both extremes
 * are measured; a plugin theme's artwork is its own, and the base surface it names is what its
 * panels actually sit on. Measuring the extremes there would read a dark palette as mid grey and
 * refuse ink that is plainly legible.
 */
function backdropsOf(base: string | undefined): readonly string[] {
  return base === undefined ? ['#000000', DEFAULT_WHITE] : [base];
}

/**
 * Every surface as the window draws it: each one composited over the backdrop it can land on. With
 * no base that is both black and white — a wallpaper can be either — and with a base it is the base
 * itself, which the author chose and the panels sit on.
 */
function surfacesUnder(
  tones: readonly { readonly color: string; readonly alpha: number }[],
  base?: string,
): readonly string[] {
  const backgrounds: string[] = [];
  for (const { color, alpha } of tones) {
    for (const behind of backdropsOf(base)) backgrounds.push(composite(color, behind, alpha));
  }
  return backgrounds;
}

/**
 * The worst text-against-surface ratio a mode reaches, and the pair that produced it. The surfaces
 * are composited over black and white because a theme pack's backgrounds are translucent and sit
 * on whatever the window draws behind them — a wallpaper, a plugin's SVG, or nothing.
 */
export function worstTextContrast(
  mode: DerivedThemeMode,
  /** A plugin's own base surface: the backdrop its translucent panels actually sit on. */
  base?: string,
): {
  readonly ratio: number;
  readonly pair: readonly [string, string];
} {
  const textColors = [
    mode.colors.text_default_primary,
    mode.colors.text_default_secondary,
    mode.colors.text_default_tertiary,
    mode.colors.text_default_accent,
  ];
  const surfaces = [
    mode.colors.bg_default_primary,
    mode.colors.bg_default_primary_elevated,
    mode.colors.bg_default_scrim,
    mode.colors.bg_grouped_secondary,
    mode.colors.bg_grouped_secondary_elevated,
    mode.colors.bg_grouped_tertiary,
  ];
  let ratio = Number.POSITIVE_INFINITY;
  let pair: readonly [string, string] = [textColors[0] ?? '', surfaces[0] ?? ''];
  for (const surface of surfaces) {
    const { hex, alpha } = splitAlpha(surface);
    for (const behind of backdropsOf(base)) {
      const background = composite(hex, behind, alpha);
      for (const text of textColors) {
        const candidate = getContrastRatio(text, background);
        if (candidate < ratio) {
          ratio = candidate;
          pair = [text, background];
        }
      }
    }
  }
  return { ratio, pair };
}

/** The worst ratio of one mode's four text roles against its six surfaces; kept for the wallpaper. */
export function modeMinimumTextContrast(mode: DerivedThemeMode, base?: string): number {
  return worstTextContrast(mode, base).ratio;
}

/** What the author's own palette can be corrected to, and the pair that decided it. */
export interface DeclaredContrast {
  /** The worst ratio as written; `Infinity` when the author wrote no ink or no surface. */
  readonly ratio: number;
  /** What the best possible ink reaches on the same pair. Below 3:1 nothing can be read there. */
  readonly bestPossibleRatio: number;
  /** The author's text color and the surface it sits on. */
  readonly pair: readonly [string, string];
}

/**
 * The contrast the author's own colors reach on each other, and the best any correction could do on
 * the same pair. Measured on the anchors, not on the derived pack: the derivation always reaches
 * AA, so a floor applied to its result could never fail, while a refusal has to name the two colors
 * the author can actually change.
 *
 * `accent` is not an ink here. An accent is a mark and a fill before it is text; the theme's accent
 * *text* is corrected like every other text role, and a palette whose accent is a pleasant mid blue
 * on white is not a palette to refuse.
 */
export function declaredThemeContrast(anchors: ThemeAnchors): DeclaredContrast {
  // Surfaces keep their alpha here: a translucent panel is exactly the case no ink can save, and it
  // is the case the floor exists for. Ink is always measured opaque — a text color with alpha is a
  // text color the author made see-through, and the correction would flatten it anyway.
  const rawOf = (anchor: ExtensionThemeAnchor, keepAlpha: boolean): string | undefined => {
    const value = anchors[anchor];
    if (value === undefined) return undefined;
    const normalized = normalizeHex(value);
    return keepAlpha ? normalized : normalized.slice(0, 7);
  };
  const inks = [
    rawOf('text-primary', false),
    rawOf('text-secondary', false),
    rawOf('text-tertiary', false),
  ].filter((color): color is string => color !== undefined);
  // A border is a line, not a background: text is not measured against it. The surfaces text
  // actually sits on are the base and the panel.
  const surfaces = [rawOf('surface-0', true), rawOf('surface-1', true)].filter(
    (color): color is string => color !== undefined,
  );
  if (inks.length === 0 || surfaces.length === 0) {
    return {
      ratio: Number.POSITIVE_INFINITY,
      bestPossibleRatio: Number.POSITIVE_INFINITY,
      pair: ['', ''],
    };
  }
  let ratio = Number.POSITIVE_INFINITY;
  let bestPossibleRatio = Number.POSITIVE_INFINITY;
  let pair: readonly [string, string] = [inks[0] ?? '', surfaces[0] ?? ''];
  for (const surface of surfaces) {
    const { hex, alpha } = splitAlpha(surface);
    // A surface sits on whatever the plugin draws behind it; both extremes are its worst cases.
    for (const behind of ['#000000', DEFAULT_WHITE]) {
      const background = composite(hex, behind, alpha);
      // What any ink could reach here, kept apart from the pair below: it answers "could a
      // correction have saved this?", never "which colors did the author get wrong".
      bestPossibleRatio = Math.min(
        bestPossibleRatio,
        Math.max(
          getContrastRatio('#000000', background),
          getContrastRatio(DEFAULT_WHITE, background),
        ),
      );
      for (const text of inks) {
        const candidate = getContrastRatio(text, background);
        // The pair is recorded where the minimum is: a message that names a different pair than
        // the one the ratio came from is unfixable for the author.
        if (candidate < ratio) {
          ratio = candidate;
          pair = [text, background];
        }
      }
    }
  }
  return { ratio, bestPossibleRatio, pair };
}

/**
 * Resolves a plugin's anchors into a full mode: missing anchors take the host's value for the
 * mode, and every text color is corrected to 4.5:1 on the surfaces it can land on. The verdict is
 * measured on the anchors as written, before correction: below 3:1 nothing could read the pair and
 * the theme is rejected whole instead of being repainted.
 */
export function deriveThemePack(input: ThemeDeriveInput): ThemeDeriveResult {
  const { mode, anchors } = input;
  const diagnostics: string[] = [];
  const surface0 = opaque(anchors['surface-0']);
  const textPrimary = opaque(anchors['text-primary']);
  // The accent defines the hue every interaction color is built from. Without one it is the host
  // default pack's accent — never the base surface, which would draw focus rings, accent marks and
  // the Switch fill in the background's own color.
  const accent = opaque(anchors.accent);
  const seed = accent ?? DEFAULT_ACCENT;
  const modeAnchors: DeriveModeAnchors = {
    seed,
    ...(surface0 !== undefined ? { backdrop: surface0, backdropIsSurface: true } : {}),
    ...(surface0 !== undefined ? { surface: surface0 } : {}),
    ...(anchors['surface-1'] !== undefined ? { surfaceRaised: opaque(anchors['surface-1']) } : {}),
    ...(textPrimary !== undefined ? { textPrimary } : {}),
    ...(anchors['text-secondary'] !== undefined
      ? { textSecondary: opaque(anchors['text-secondary']) }
      : {}),
    ...(anchors['text-tertiary'] !== undefined
      ? { textTertiary: opaque(anchors['text-tertiary']) }
      : {}),
    ...(accent !== undefined ? { accent } : {}),
    ...(anchors.border !== undefined ? { border: anchors.border } : {}),
  };
  const derived = deriveMode(modeAnchors, mode);
  const scheme = panelScheme(modeAnchors, mode);
  // A theme pack lets its renderer fill the Switch's own fill and its off-state label from the
  // accent, because older packs predate those tokens. A plugin theme publishes all 47: the overlay
  // replaces the pack's whole color layer, so a token left to a fallback would show the bundled
  // pack's value through a plugin's palette.
  const modeData: CompleteThemeMode = {
    ...derived,
    colors: {
      ...derived.colors,
      icon_interaction_accent_accent: derived.colors.icon_default_accent,
      text_label_accent_inactive: withAlpha(derived.colors.icon_default_accent, 0.6),
    },
  };

  // Both verdicts are on the palette the author wrote, measured before any correction. The
  // correction's black-or-white fallback never reads under about 4.1:1 (see `ensureContrastAcross`),
  // so a 3:1 floor applied to its result could never refuse anything; measuring the declared
  // anchors keeps the refusal real and names the two colors the author can actually change. This is
  // also where CC measures: its renderer has no correction step, so its palette check sees exactly
  // the author's derived colors.
  //
  //   >= 4.5  the theme reads as written; nothing to say
  //   3..4.5  corrected, applied, `passed: false` — the band an author tunes rather than fixes
  //   < 3     refused whole: the pair is too far from readable to correct without repainting it,
  //           and `pair` names the two anchors the author has to change
  const declared = declaredThemeContrast(anchors);
  const worst = worstTextContrast(modeData, surface0);
  for (const anchor of THEME_ANCHOR_NAMES) {
    if (anchors[anchor] !== undefined) continue;
    diagnostics.push(`${anchor} falls back to the host default`);
  }
  // Every ink the author named and the correction moved is reported, so a palette that passed with
  // `passed: false` says which color was changed and to what.
  const inks: readonly (readonly [ExtensionThemeAnchor, string | undefined, string])[] = [
    ['text-primary', textPrimary, modeData.colors.text_default_primary],
    ['text-secondary', opaque(anchors['text-secondary']), modeData.colors.text_default_secondary],
    ['text-tertiary', opaque(anchors['text-tertiary']), modeData.colors.text_default_tertiary],
  ];
  for (const [anchor, declaredInk, corrected] of inks) {
    if (declaredInk === undefined || declaredInk === corrected) continue;
    diagnostics.push(
      `${anchor} corrected from ${declaredInk} to ${corrected} to reach ${COMFORTABLE_TEXT_CONTRAST}:1`,
    );
  }
  const accessibility: ThemeAccessibilityReport = {
    // The corrected theme's own floor, so a caller can tell "saved by correction" from "reads as
    // written" without re-running the measurement.
    minimumTextContrast: worst.ratio,
    declaredMinimumTextContrast: declared.ratio,
    ...(declared.ratio < COMFORTABLE_TEXT_CONTRAST ? { worstPair: declared.pair } : {}),
    passed: declared.ratio >= COMFORTABLE_TEXT_CONTRAST,
  };
  if (declared.ratio < MINIMUM_TEXT_CONTRAST) {
    return {
      mode,
      modeData,
      accessibility,
      scheme,
      diagnostics: Object.freeze(diagnostics),
      reject: { pair: declared.pair, ratio: declared.ratio },
    };
  }
  return { mode, modeData, accessibility, scheme, diagnostics: Object.freeze(diagnostics) };
}

/**
 * Both modes of a theme, each derived from its own half. A half the author left out is the other
 * half's pack, the same colors under either mode: a theme of one half is single-mode, and deriving
 * its anchors for the mode they were not written for would only shift its accents.
 */
export function deriveThemeModes(
  halves: ThemeAnchorHalves,
): Readonly<Record<ResolvedThemeMode, ThemeDeriveResult>> {
  const light = halves.light && deriveThemePack({ mode: 'light', anchors: halves.light });
  const dark = halves.dark && deriveThemePack({ mode: 'dark', anchors: halves.dark });
  const named = light ?? dark;
  if (!named) throw new Error('A theme names at least one mode');
  return { light: light ?? named, dark: dark ?? named };
}
