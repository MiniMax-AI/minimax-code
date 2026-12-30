/**
 * Token and literal vocabularies for element props. The renderer maps token names to host design
 * tokens.
 */

export const SPACING_TOKENS = ['1', '1.5', '2', '3', '4', '5', '6'] as const;
export type SpacingToken = (typeof SPACING_TOKENS)[number];

export const SIZE_TOKENS = ['xs', 'sm', 'base', 'lg'] as const;
export type SizeToken = (typeof SIZE_TOKENS)[number];

export const WEIGHT_TOKENS = ['default', 'medium', 'semibold'] as const;
export type WeightToken = (typeof WEIGHT_TOKENS)[number];

export const TONE_TOKENS = [
  'primary',
  'secondary',
  'tertiary',
  'accent',
  'danger',
  'success',
  'warning',
] as const;
export type ToneToken = (typeof TONE_TOKENS)[number];

/** A CSS hex color with 3, 4, 6 or 8 digits. */
export type HexColor = `#${string}`;
export type ColorValue = ToneToken | HexColor;

/** A whole percentage from 1% to 100%. */
export type PercentWidth = `${number}%`;

/** A signed whole percentage from -100% to 100% (including 0%, excluding -0%). */
export type SignedPercent = `${number}%` | `-${number}%`;

export const DIMENSION_MAX = 4096;
export type DimensionValue = number | PercentWidth;
export type OffsetValue = number | SignedPercent;
export type OpacityValue = number;

export const Z_INDEX_MAX = 20;
export type ZIndexValue = number;

export function isHexColor(value: unknown): value is HexColor {
  return (
    typeof value === 'string' &&
    /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value)
  );
}

export function isColorValue(value: unknown): value is ColorValue {
  return TONE_TOKENS.some((tone) => tone === value) || isHexColor(value);
}

export function isPercentWidth(value: unknown): value is PercentWidth {
  return typeof value === 'string' && /^(?:100|[1-9]\d?)%$/.test(value);
}

export function isSignedPercent(value: unknown): value is SignedPercent {
  return typeof value === 'string' && /^(?:0|-?(?:100|[1-9]\d?))%$/.test(value);
}

export function isDimensionValue(value: unknown): value is DimensionValue {
  return (
    (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= DIMENSION_MAX) ||
    isPercentWidth(value)
  );
}

export function isOffsetValue(value: unknown): value is OffsetValue {
  return (
    (typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= -DIMENSION_MAX &&
      value <= DIMENSION_MAX) ||
    isSignedPercent(value)
  );
}

export function isOpacityValue(value: unknown): value is OpacityValue {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

export type DisplayValue = 'flex' | 'none';
export const DISPLAY_VALUES = ['flex', 'none'] as const satisfies readonly DisplayValue[];

export type VisibilityValue = 'visible' | 'hidden';
export const VISIBILITY_VALUES = [
  'visible',
  'hidden',
] as const satisfies readonly VisibilityValue[];

export type PositionValue = 'relative' | 'absolute';
export const POSITION_VALUES = ['relative', 'absolute'] as const satisfies readonly PositionValue[];

export type AlignSelfValue = 'auto' | 'start' | 'center' | 'end' | 'stretch';
export const ALIGN_SELF_VALUES = [
  'auto',
  'start',
  'center',
  'end',
  'stretch',
] as const satisfies readonly AlignSelfValue[];

export type PortalTarget = 'site';
export const PORTAL_TARGETS = ['site'] as const satisfies readonly PortalTarget[];
export type PortalValue = boolean | PortalTarget;

export function isPortalValue(value: unknown): value is PortalValue {
  return typeof value === 'boolean' || value === 'site';
}

export const RADIUS_TOKENS = ['sm', 'md', 'lg', 'full'] as const;
export type RadiusToken = (typeof RADIUS_TOKENS)[number];

export const BOX_DIRECTIONS = ['row', 'column'] as const;
export type BoxDirection = (typeof BOX_DIRECTIONS)[number];

export const BOX_ALIGNS = ['start', 'center', 'end', 'stretch'] as const;
export type BoxAlign = (typeof BOX_ALIGNS)[number];

export const BOX_JUSTIFIES = ['start', 'center', 'end', 'between'] as const;
export type BoxJustify = (typeof BOX_JUSTIFIES)[number];

/** Visibility/display of an element while its hover `scope` is hovered. */
export const HOVER_DISPLAYS = ['flex', 'none', 'show', 'hide'] as const;
export type HoverDisplay = (typeof HOVER_DISPLAYS)[number];

export const BUTTON_VARIANTS = ['default', 'plain'] as const;
export type ButtonVariant = (typeof BUTTON_VARIANTS)[number];

/** A drawing hint: `dismiss` draws a compact close control, with `label` as its accessible name. */
export const BUTTON_ROLES = ['dismiss'] as const;
export type ButtonRole = (typeof BUTTON_ROLES)[number];

/**
 * `Icon` is a value type, not an element: a closed set of names the renderer maps to host icon
 * components. Unknown names render as nothing; custom SVG is not accepted.
 */
export const ICON_NAMES = [
  'plus',
  'minus',
  'check',
  'close',
  'search',
  'refresh',
  'settings',
  'edit',
  'trash',
  'copy',
  'link',
  'external-link',
  'file',
  'folder',
  'code',
  'terminal',
  'play',
  'stop',
  'kanban',
  'list',
  'info',
  'warning',
  'error',
  'star',
  'user',
  'clock',
  'calendar',
  'bug',
  'branch',
  'plugin',
  'chevron-right',
  'chevron-down',
  'more',
] as const;
export type IconName = (typeof ICON_NAMES)[number];

/** `Icon.plus === 'plus'`; any prop typed `IconName` also accepts the string literal. */
export const Icon: { readonly [N in IconName]: N } = Object.freeze(
  Object.fromEntries(ICON_NAMES.map((name) => [name, name])) as { [N in IconName]: N },
);
