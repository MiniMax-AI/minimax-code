/**
 * Element catalog (two.md §6): fourteen elements, all in the core tier. Only leaf elements take
 * callbacks; `Box` has no callback prop and clickable rows use `Button` with `variant="plain"`.
 * `Island` embeds a plugin-local surface whose own tree uses `ISLAND_INNER_ELEMENTS`.
 *
 * This is the wire side of the catalog: element metadata, presentation fields and `Handle`-typed
 * props as the renderer receives them. Author props with `ctx` callbacks and JSX belong to the
 * Extension runtime (`local-runtime-v2` `plugin-extension/sdk/contracts/`).
 */

import type {
  AlignSelfValue,
  BoxAlign,
  BoxDirection,
  BoxJustify,
  ButtonRole,
  ButtonVariant,
  ColorValue,
  DimensionValue,
  DisplayValue,
  HoverDisplay,
  IconName,
  OffsetValue,
  OpacityValue,
  PercentWidth,
  PortalValue,
  PositionValue,
  RadiusToken,
  SizeToken,
  SpacingToken,
  ToneToken,
  VisibilityValue,
  WeightToken,
  ZIndexValue,
} from './tokens.js';
import type { Handle, Json } from './tree.js';

export type ElementName =
  | 'Box'
  | 'Text'
  | 'Markdown'
  | 'Code'
  | 'Tag'
  | 'Button'
  | 'Input'
  | 'Select'
  | 'Switch'
  | 'Spinner'
  | 'Progress'
  | 'Link'
  | 'Svg'
  | 'Island';

export const ELEMENT_NAMES = [
  'Box',
  'Text',
  'Markdown',
  'Code',
  'Tag',
  'Button',
  'Input',
  'Select',
  'Switch',
  'Spinner',
  'Progress',
  'Link',
  'Svg',
  'Island',
] as const satisfies readonly ElementName[];

/** Elements a surface module draws inside an `Island`: no nested `Island`. */
export type IslandElementName = Exclude<ElementName, 'Island'>;

export const ISLAND_INNER_ELEMENTS: readonly IslandElementName[] = Object.freeze(
  ELEMENT_NAMES.filter((name): name is IslandElementName => name !== 'Island'),
);

export type ElementChildrenKind = 'nodes' | 'text' | 'none';

export interface ElementSpec {
  /** Props that accept a function; the jsx runtime replaces each with a `Handle`. */
  readonly callbacks: readonly string[];
  readonly children: ElementChildrenKind;
}

export const ELEMENT_CATALOG: Readonly<Record<ElementName, ElementSpec>> = Object.freeze({
  Box: { callbacks: [], children: 'nodes' },
  Text: { callbacks: [], children: 'text' },
  Markdown: { callbacks: [], children: 'none' },
  Code: { callbacks: [], children: 'none' },
  Tag: { callbacks: [], children: 'none' },
  Button: { callbacks: ['onPress'], children: 'none' },
  Input: { callbacks: ['onInput', 'onSubmit'], children: 'none' },
  Select: { callbacks: ['onSelect'], children: 'none' },
  Switch: { callbacks: ['onChange'], children: 'none' },
  Spinner: { callbacks: [], children: 'none' },
  Progress: { callbacks: [], children: 'none' },
  Link: { callbacks: [], children: 'text' },
  Svg: { callbacks: [], children: 'none' },
  Island: { callbacks: [], children: 'none' },
});

export function isElementName(value: unknown): value is ElementName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ELEMENT_CATALOG, value);
}

/**
 * Presentation fields of each element: what the renderer draws, shared by the author props (which
 * add `key`, children and function callbacks) and the wire props (which add `Handle` callbacks).
 * Children travel on the tree node itself, never as a presentation field.
 */
type HoverVisibilityRule =
  | {
      readonly display?: Exclude<HoverDisplay, 'show' | 'hide'>;
      readonly visibility?: VisibilityValue;
    }
  | {
      readonly display: 'show' | 'hide';
      readonly visibility?: never;
    };

export type BaseHoverProps = HoverVisibilityRule & {
  readonly opacity?: OpacityValue;
  readonly scope?: string;
};

export type BoxHoverProps = BaseHoverProps & {
  readonly background?: ColorValue;
  readonly border?: boolean;
};

export type TextHoverProps = BaseHoverProps & {
  readonly tone?: ColorValue;
  readonly background?: ColorValue;
};

export interface CommonLayoutProps {
  readonly display?: DisplayValue;
  readonly visibility?: VisibilityValue;
  readonly opacity?: OpacityValue;
  readonly position?: PositionValue;
  readonly top?: OffsetValue;
  readonly right?: OffsetValue;
  readonly bottom?: OffsetValue;
  readonly left?: OffsetValue;
  readonly zIndex?: ZIndexValue;
  readonly portal?: PortalValue;
  readonly minWidth?: DimensionValue;
  readonly maxWidth?: DimensionValue;
  readonly minHeight?: DimensionValue;
  readonly maxHeight?: DimensionValue;
  readonly grow?: boolean;
  readonly shrink?: boolean;
  readonly alignSelf?: AlignSelfValue;
  readonly margin?: SpacingToken;
  readonly marginX?: SpacingToken;
  readonly marginY?: SpacingToken;
  readonly marginTop?: SpacingToken;
  readonly marginRight?: SpacingToken;
  readonly marginBottom?: SpacingToken;
  readonly marginLeft?: SpacingToken;
}

export interface CommonStyleProps<THover = BaseHoverProps> extends CommonLayoutProps {
  readonly width?: DimensionValue;
  readonly height?: DimensionValue;
  readonly hover?: THover;
}

export interface BoxPresentationProps extends CommonStyleProps<BoxHoverProps> {
  readonly padding?: SpacingToken;
  readonly gap?: SpacingToken;
  readonly direction?: BoxDirection;
  readonly align?: BoxAlign;
  readonly justify?: BoxJustify;
  readonly wrap?: boolean;
  readonly border?: boolean;
  readonly radius?: RadiusToken;
  readonly background?: ColorValue;
  /** Hover group name. */
  readonly scope?: string;
  /** Scroll this Box horizontally when its content is wider. */
  readonly scrollX?: boolean;
  /** Override `padding` on the horizontal axis. */
  readonly paddingX?: SpacingToken;
  /** Override `padding` on the vertical axis. */
  readonly paddingY?: SpacingToken;
}

export interface TextPresentationProps extends CommonStyleProps<TextHoverProps> {
  readonly size?: SizeToken;
  readonly weight?: WeightToken;
  readonly tone?: ColorValue;
  readonly background?: ColorValue;
  readonly truncate?: boolean;
  /** Monospace font at the same size. */
  readonly mono?: boolean;
  /** Fixed-width digits. */
  readonly tabular?: boolean;
  /** Clamp to this many lines (1–100); takes precedence over `truncate`. */
  readonly maxLines?: number;
}

export interface MarkdownPresentationProps extends CommonStyleProps<BaseHoverProps> {
  readonly text: string;
  /** Body text in the secondary text color. */
  readonly dim?: boolean;
}

export interface CodePresentationProps extends CommonStyleProps<BaseHoverProps> {
  readonly source: string;
  readonly language?: string;
  /** Fixes wrapping for this block; absent follows the reader's code block preference. */
  readonly wrap?: boolean;
}

export interface TagPresentationProps extends CommonStyleProps<BaseHoverProps> {
  readonly label: string;
  readonly tone?: ToneToken;
}

export interface ButtonPresentationProps extends CommonStyleProps<BaseHoverProps> {
  readonly label: string;
  readonly tone?: ToneToken;
  readonly size?: SizeToken;
  readonly disabled?: boolean;
  readonly icon?: IconName;
  readonly variant?: ButtonVariant;
  /** Drawing hint: `dismiss` draws a compact close control; `label` stays its accessible name. */
  readonly role?: ButtonRole;
}

export interface InputPresentationProps extends CommonStyleProps<BaseHoverProps> {
  readonly value?: string;
  readonly placeholder?: string;
  readonly label?: string;
  /** Visible lines, 1-12 (default 1); 2 or more is a fixed-height multi-line field. */
  readonly rows?: number;
  /** Text of a submit button, drawn only when the Input has `onSubmit`. */
  readonly submitLabel?: string;
}

export interface SelectOption {
  readonly value: string;
  readonly label: string;
}

export interface SelectPresentationProps extends CommonStyleProps<BaseHoverProps> {
  readonly value?: string;
  readonly options: readonly SelectOption[];
  /** Accessible name; a Select shows no caption of its own, so this is what names it. */
  readonly label?: string;
}

export interface SwitchPresentationProps extends CommonStyleProps<BaseHoverProps> {
  readonly checked: boolean;
  readonly label?: string;
}

export interface SpinnerPresentationProps extends CommonStyleProps<BaseHoverProps> {
  readonly label?: string;
}

export interface ProgressPresentationProps extends CommonStyleProps<BaseHoverProps> {
  /** What is in progress; also the bar's accessible name. */
  readonly label: string;
  /** Amount done; omitted, the task shows as running with no known end. */
  readonly value?: number;
  /** The end `value` counts up to; defaults to 1, so `value` may be a fraction. */
  readonly max?: number;
  /** Replaces the shown percentage, e.g. `"412 / 900"`. */
  readonly valueText?: string;
  /** Fill color of the bar. */
  readonly tone?: ColorValue;
}

export interface LinkPresentationProps extends CommonStyleProps<BaseHoverProps> {
  /** Address to open; only `https:` and `http://localhost` open, anything else shows as text. */
  readonly href: string;
  /** Shown when the Link has no text children; the address is shown when both are missing. */
  readonly label?: string;
  readonly size?: SizeToken;
}

/**
 * The most markup one `Svg` may carry, counted as JS `String.length` (UTF-16 code units). It is the
 * `Svg.source` cap of its own, not the text cap other props share, and the tree validator's alone
 * (the author test's and the renderer's), so a drawing is never accepted on one side and refused on
 * the other. The tree's byte cap still applies to the tree as a whole, at the Worker exit too.
 */
export const SVG_SOURCE_MAX = 131_072;

/** The largest `Svg.width` / `Svg.height`, in CSS pixels. */
export const SVG_SIZE_MAX = 4096;

/**
 * Nodes one drawing may hold: its elements and non-blank text nodes plus the elements every `use`
 * clones. With `use` reaching only a subtree free of `use` (depth one), this bounds what the image
 * instantiates, not only what the author wrote.
 */
export const SVG_NODE_MAX = 5_000;

/**
 * Elements one `marker` may hold, counting what every `use` in it clones. A marker is drawn once per
 * vertex of each path that names it, which `SVG_NODE_MAX` does not see.
 */
export const SVG_MARKER_NODE_MAX = 16;

/**
 * SVG artwork, drawn as an image (`<img src="data:image/svg+xml,…">`): it runs no script, fetches
 * nothing and never touches the page. On scene sites (`SiteSpec.svgScene`, i.e. `backdrop`),
 * `source` is also held to the pure-vector scene contract (`checkSvgContract`): the runtime refuses
 * the hook's answer for a drawing that breaks one, and the renderer asks the same check before it
 * draws. On other sites (`above-prompt`, `above-prompt-list`, `pane`), only the prop contract
 * below applies and the browser's SVG-as-image mode provides isolation (including embedded `data:`
 * bitmaps). `alt` names the drawing for a screen reader, and an absent `alt` marks it decorative.
 *
 * A prop off this list, children or an out-of-range value rejects the whole render tree, not just
 * the drawing.
 */
export interface SvgPresentationProps extends CommonLayoutProps {
  /** SVG markup: not blank, at most `SVG_SOURCE_MAX` UTF-16 code units. */
  readonly source: string;
  /** Accessible name; at most 256 characters. Absent means the drawing is decorative. */
  readonly alt?: string;
  /**
   * Box width: CSS pixels (finite, above 0, at most `SVG_SIZE_MAX`) or a `PercentWidth` from `'1%'`
   * to `'100%'` of the slot. Absent fills the slot on `backdrop` and uses the SVG's own size on
   * other sites.
   */
  readonly width?: number | PercentWidth;
  /** Box height in CSS pixels only, with the same pixel range as `width`. */
  readonly height?: number;
  readonly hover?: BaseHoverProps;
}

/** The upper bound of a numeric `Island.width` / `Island.height`, in character cells. */
export const ISLAND_SIZE_MAX = 10_000;

/**
 * A plugin-local UI surface: the surface module at `module` runs in a sandbox and draws its own tree
 * of `ISLAND_INNER_ELEMENTS`. The Island's `key` (required, 1..256 characters) lives on the node.
 */
export interface IslandPresentationProps {
  /** Surface module path: an author writes `./` or `../` relative; the wire carries the plugin-root path. */
  readonly module: string;
  /** Plain JSON handed to the surface render function; absent means `{}`. */
  readonly props?: Readonly<Record<string, Json>>;
  /** Character columns `0..ISLAND_SIZE_MAX`, or a percentage of the parent. */
  readonly width?: number | PercentWidth;
  /** Character rows `0..ISLAND_SIZE_MAX`, or a percentage of the parent. */
  readonly height?: number | PercentWidth;
  readonly grow?: boolean;
}

// Wire props: the props of a serialized node as the renderer receives them. Every callback field
// is a `Handle`; there is no `key` (it lives on the node) and no children.

export interface WireButtonProps extends ButtonPresentationProps {
  readonly onPress?: Handle;
}

export interface WireInputProps extends InputPresentationProps {
  readonly onInput?: Handle;
  readonly onSubmit?: Handle;
}

export interface WireSelectProps extends SelectPresentationProps {
  readonly onSelect?: Handle;
}

export interface WireSwitchProps extends SwitchPresentationProps {
  readonly onChange?: Handle;
}

/** A non-finite figure the author wrote arrives as `null`; a missing one stays absent. */
export interface WireProgressProps extends Omit<ProgressPresentationProps, 'value' | 'max'> {
  readonly value?: number | null;
  readonly max?: number | null;
}

/**
 * `plugin` is stamped by the host. `incarnation` is issued by the host to a live instance (a
 * positive safe integer); an Island without one is drawn as a host placeholder.
 */
export interface WireIslandProps extends IslandPresentationProps {
  readonly plugin: string;
  readonly incarnation?: number;
}

export interface WireElementPropsMap {
  Box: BoxPresentationProps;
  Text: TextPresentationProps;
  Markdown: MarkdownPresentationProps;
  Code: CodePresentationProps;
  Tag: TagPresentationProps;
  Button: WireButtonProps;
  Input: WireInputProps;
  Select: WireSelectProps;
  Switch: WireSwitchProps;
  Spinner: SpinnerPresentationProps;
  Progress: WireProgressProps;
  Link: LinkPresentationProps;
  Svg: SvgPresentationProps;
  Island: WireIslandProps;
}
