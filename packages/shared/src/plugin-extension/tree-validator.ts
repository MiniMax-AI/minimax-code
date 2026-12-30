/**
 * Render tree validator shared by the renderer and the `extension test` harness: structure, token
 * props and caps, without a schema library. Objects are closed (an unknown key fails), and
 * closed-set values that render as nothing when unknown (icons, hover tone and display) become
 * `undefined` instead of failing the subtree. The cleaned value is a copy; the input is untouched.
 */

import { ISLAND_SIZE_MAX, SVG_SIZE_MAX, SVG_SOURCE_MAX } from './catalog.js';
import type { ElementName } from './catalog.js';
import { cloneIslandPlainJson, ISLAND_LIMITS } from './island-limits.js';
import { LINK_HREF_MAX_LENGTH } from './link-href.js';
import type { SiteCoreKind } from './sites.js';
import {
  ALIGN_SELF_VALUES,
  BOX_ALIGNS,
  BOX_DIRECTIONS,
  BOX_JUSTIFIES,
  BUTTON_ROLES,
  BUTTON_VARIANTS,
  DIMENSION_MAX,
  DISPLAY_VALUES,
  HOVER_DISPLAYS,
  ICON_NAMES,
  isColorValue,
  isDimensionValue,
  isOffsetValue,
  isPercentWidth,
  isPortalValue,
  POSITION_VALUES,
  RADIUS_TOKENS,
  SIZE_TOKENS,
  SPACING_TOKENS,
  TONE_TOKENS,
  VISIBILITY_VALUES,
  WEIGHT_TOKENS,
  Z_INDEX_MAX,
} from './tokens.js';
import { checkRenderTreeLimits } from './tree-limits.js';
import { TREE_LIMITS } from './tree.js';
import type { RenderNode, RenderTree, TreeLimits } from './tree.js';

/** Where a value failed: object keys and array indexes from the validated root. */
export type RenderPath = readonly (string | number)[];

export type RenderValidation<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly path: RenderPath;
      readonly message: string;
      readonly category:
        | 'invalid_union'
        | 'unrecognized_keys'
        | 'too_big'
        | 'too_small'
        | 'invalid_type'
        | 'custom';
      /** Internal union selection: malformed structure aborts rather than yielding a dirty value. */
      readonly aborted: boolean;
    };

export interface RenderTreeValidator {
  /** One node with its children; renderers validate subtrees with it to fall back locally. */
  node(value: unknown): RenderValidation<RenderNode>;
  /** A whole tree: caps first, so an oversized or too-deep tree is rejected without recursion. */
  tree(value: unknown): RenderValidation<RenderTree>;
}

type Field = (value: unknown, path: RenderPath) => RenderValidation<unknown>;

const KEY_MAX_LENGTH = 256;
const SHORT_STRING_MAX_LENGTH = 256;

const ok = <T>(value: T): RenderValidation<T> => ({ ok: true, value });
const fail = (
  path: RenderPath,
  message: string,
  category: Extract<RenderValidation<never>, { ok: false }>['category'] = 'invalid_type',
  aborted = true,
): RenderValidation<never> => ({
  ok: false,
  path,
  message,
  category,
  aborted,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Map) &&
    !(value instanceof Set) &&
    !(
      'then' in value &&
      typeof value.then === 'function' &&
      'catch' in value &&
      typeof value.catch === 'function'
    )
  );
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

const optional =
  (field: Field): Field =>
  (value, path) =>
    value === undefined ? ok(undefined) : field(value, path);

/** Any invalid value becomes `undefined`: the renderer draws nothing for it. */
const lenient =
  (field: Field): Field =>
  (value, path) => {
    const result = field(value, path);
    return result.ok ? result : ok(undefined);
  };

const string =
  (max: number): Field =>
  (value, path) => {
    if (typeof value !== 'string') return fail(path, 'Expected a string');
    return value.length > max
      ? fail(path, `String longer than ${max}`, 'too_big', false)
      : ok(value);
  };

/**
 * What breaks the prop contract of a string `Svg.source` before its markup is read: `too-long`
 * (over `SVG_SOURCE_MAX` UTF-16 code units) or `blank`; `undefined` for a source the markup check
 * may scan. This validator refuses the first two with the whole tree (`invalid-svg`), and the
 * Worker exit leaves them to it rather than scanning them.
 */
export function svgSourcePropFault(source: string): 'too-long' | 'blank' | undefined {
  if (source.length > SVG_SOURCE_MAX) return 'too-long';
  return source.trim() === '' ? 'blank' : undefined;
}

/** `Svg.source`: a string with no `svgSourcePropFault`. */
const svgSource: Field = (value, path) => {
  if (typeof value !== 'string') return fail(path, 'Expected a string');
  const fault = svgSourcePropFault(value);
  if (fault === 'too-long') {
    return fail(path, `String longer than ${SVG_SOURCE_MAX}`, 'too_big', false);
  }
  return fault === 'blank' ? fail(path, 'Empty SVG source', 'too_small', false) : ok(value);
};

/** `Svg.width` / `Svg.height`: CSS pixels, finite, above 0 and at most `SVG_SIZE_MAX`. */
const svgSize: Field = (value, path) => {
  if (typeof value !== 'number') return fail(path, 'Expected a number');
  return Number.isFinite(value) && value > 0 && value <= SVG_SIZE_MAX
    ? ok(value)
    : fail(path, `Expected a size above 0 and at most ${SVG_SIZE_MAX}`, 'too_big', false);
};

const oneOf =
  (values: readonly string[]): Field =>
  (value, path) =>
    typeof value === 'string' && values.includes(value)
      ? ok(value)
      : fail(path, `Expected one of ${values.join(' | ')}`);

const boolean: Field = (value, path) =>
  typeof value === 'boolean' ? ok(value) : fail(path, 'Expected a boolean');

/** A whole number within `[min, max]`. */
const integer =
  (min: number, max: number): Field =>
  (value, path) => {
    if (typeof value !== 'number' || Number.isNaN(value)) return fail(path, 'Expected a number');
    if (!Number.isInteger(value)) return fail(path, 'Expected integer', 'invalid_type', false);
    if (value < min) return fail(path, `Number smaller than ${min}`, 'too_small', false);
    return value > max ? fail(path, `Number greater than ${max}`, 'too_big', false) : ok(value);
  };

/** A string with visible text, at most `max` long. */
const nonBlank =
  (max: number): Field =>
  (value, path) => {
    if (typeof value !== 'string') return fail(path, 'Expected a string');
    if (value.length > max) return fail(path, `String longer than ${max}`, 'too_big', false);
    return value.trim() === '' ? fail(path, 'Blank string', 'too_small', false) : ok(value);
  };

/**
 * An optional number that keeps "not written" apart from "written but not finite": absent stays
 * `undefined`, while `null`, `NaN` and `Infinity` (all `null` after JSON) become `null`.
 */
const figure: Field = (value, path) => {
  if (value === undefined) return ok(undefined);
  if (value === null) return ok(null);
  if (typeof value !== 'number') return fail(path, 'Expected a number');
  return ok(Number.isFinite(value) ? value : null);
};

/** A tone token or a hex color; fails like `oneOf` so token-only failures stay unchanged. */
const colorValue: Field = (value, path) =>
  isColorValue(value)
    ? ok(value)
    : fail(path, `Expected one of ${TONE_TOKENS.join(' | ')} or a hex color`);

/** A whole percentage from `"1%"` to `"100%"`. */
const percentWidth: Field = (value, path) =>
  isPercentWidth(value) ? ok(value) : fail(path, 'Expected a percentage from 1% to 100%');

/** A string with at least one character, at most `max` long. */
const nonEmpty =
  (max: number): Field =>
  (value, path) => {
    if (typeof value !== 'string') return fail(path, 'Expected a string');
    if (value.length > max) return fail(path, `String longer than ${max}`, 'too_big', false);
    return value.length === 0 ? fail(path, 'Empty string', 'too_small', false) : ok(value);
  };

/** `Island.width` / `Island.height`: `0..ISLAND_SIZE_MAX` character cells or a percentage. */
const islandSize: Field = (value, path) => {
  if (typeof value === 'string') return percentWidth(value, path);
  if (typeof value !== 'number') return fail(path, 'Expected a number or a percentage');
  return Number.isFinite(value) && value >= 0 && value <= ISLAND_SIZE_MAX
    ? ok(value)
    : fail(path, `Expected a size from 0 to ${ISLAND_SIZE_MAX}`, 'too_big', false);
};

/**
 * `Island.props`: a plain JSON object within the Island props budget. The validated value is the
 * plain copy, read once, never the caller's object (which may carry getters).
 */
const islandProps: Field = (value, path) => {
  if (!isRecord(value)) return fail(path, 'Expected an object');
  const copy = cloneIslandPlainJson(
    value,
    ISLAND_LIMITS.maxPropsValues,
    ISLAND_LIMITS.maxPropsDepth,
    ISLAND_LIMITS.maxPropsChars,
  );
  return copy.ok
    ? ok(copy.value)
    : fail(path, `Island props exceed limits: ${copy.violation.kind}`, 'custom', false);
};

/** `Island.incarnation`: a positive safe integer the host issued. */
const incarnation: Field = (value, path) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    ? ok(value)
    : fail(path, 'Expected a positive safe integer', 'invalid_type', false);

/** Finite opacity in `[0, 1]`. */
const opacityValue: Field = (value, path) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fail(path, 'Expected a finite number');
  }
  if (value < 0) return fail(path, 'Number smaller than 0', 'too_small', false);
  return value > 1 ? fail(path, 'Number greater than 1', 'too_big', false) : ok(value);
};

/** `portal`: boolean or `'site'`. */
const portalValue: Field = (value, path) =>
  isPortalValue(value) ? ok(value) : fail(path, 'Expected a boolean or "site"');

/** Non-Svg dimension: finite number in `[0, DIMENSION_MAX]` or a whole percentage from 1% to 100%. */
const dimensionValue: Field = (value, path) =>
  isDimensionValue(value)
    ? ok(value)
    : fail(path, `Expected a number from 0 to ${DIMENSION_MAX} or a percentage from 1% to 100%`);

/** Position offset: finite number in `[-DIMENSION_MAX, DIMENSION_MAX]` or a signed whole percentage. */
const offsetValue: Field = (value, path) =>
  isOffsetValue(value)
    ? ok(value)
    : fail(
        path,
        `Expected a number from -${DIMENSION_MAX} to ${DIMENSION_MAX} or a signed percentage from -100% to 100%`,
      );

/** `Svg.width`: a `percentWidth` string, else `svgSize` pixels. */
const svgWidth: Field = (value, path) =>
  typeof value === 'string' ? percentWidth(value, path) : svgSize(value, path);

const handle: Field = (value, path) => {
  if (!isRecord(value)) return fail(path, 'Expected a callback handle');
  return object({
    plugin: (plugin, at) =>
      typeof plugin !== 'string'
        ? fail(at, 'Expected a string')
        : plugin.length === 0
          ? fail(at, 'Empty plugin', 'too_small', false)
          : ok(plugin),
    handle: (id, at) => {
      if (typeof id !== 'number' || Number.isNaN(id)) return fail(at, 'Expected a number');
      if (!Number.isInteger(id)) return fail(at, 'Expected integer', 'invalid_type', false);
      return id < 0 ? fail(at, 'Negative handle', 'too_small', false) : ok(id);
    },
  })(value, path);
};

const literal =
  (expected: string): Field =>
  (value, path) =>
    value === expected ? ok(value) : fail(path, `Expected "${expected}"`);

const array =
  (item: Field): Field =>
  (value, path) => {
    if (!Array.isArray(value)) return fail(path, 'Expected an array');
    const out: unknown[] = [];
    let failure: Extract<RenderValidation<unknown>, { ok: false }> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const result = item(value[index], [...path, index]);
      if (!result.ok)
        failure = failure ? { ...failure, aborted: failure.aborted || result.aborted } : result;
      else out.push(result.value);
    }
    return failure ?? ok(out);
  };

/** Closed object: declared keys are checked in order, then any other key fails. */
const object =
  (shape: Readonly<Record<string, Field>>): Field =>
  (value, path) => {
    if (!isRecord(value)) return fail(path, 'Expected an object');
    const out: Record<string, unknown> = {};
    let failure: Extract<RenderValidation<unknown>, { ok: false }> | undefined;
    for (const [key, field] of Object.entries(shape)) {
      const result = field(value[key], [...path, key]);
      if (!result.ok)
        failure = failure ? { ...failure, aborted: failure.aborted || result.aborted } : result;
      else if (key !== '__proto__' && (result.value !== undefined || key in value))
        out[key] = result.value;
    }
    const keys: string[] = [];
    for (const key in value) if (!hasOwn(shape, key)) keys.push(key);
    return (
      failure ??
      (keys.length === 0 ? ok(out) : fail(path, 'Unknown key', 'unrecognized_keys', false))
    );
  };

function elementFields(
  limits: TreeLimits,
  node: Field,
  disallowPortal = false,
): Readonly<Record<ElementName, Field>> {
  const text = string(limits.maxTextLength);
  const optionalText = optional(text);
  const shortText = optional(string(SHORT_STRING_MAX_LENGTH));
  const spacing = optional(oneOf(SPACING_TOKENS));
  const tone = optional(oneOf(TONE_TOKENS));
  const color = optional(colorValue);
  const size = optional(oneOf(SIZE_TOKENS));
  const flag = optional(boolean);
  const callback = optional(handle);
  const dimension = optional(dimensionValue);
  const offset = optional(offsetValue);
  const baseHoverFields = {
    display: lenient(oneOf(HOVER_DISPLAYS)),
    visibility: lenient(oneOf(VISIBILITY_VALUES)),
    opacity: optional(opacityValue),
    scope: shortText,
  };
  const baseHover = optional(object(baseHoverFields));
  const boxHover = optional(
    object({
      ...baseHoverFields,
      background: lenient(colorValue),
      border: flag,
    }),
  );
  const textHover = optional(
    object({
      ...baseHoverFields,
      tone: lenient(colorValue),
      background: lenient(colorValue),
    }),
  );
  const commonLayoutFields: Record<string, Field> = {
    display: optional(oneOf(DISPLAY_VALUES)),
    visibility: optional(oneOf(VISIBILITY_VALUES)),
    opacity: optional(opacityValue),
    position: optional(oneOf(POSITION_VALUES)),
    top: offset,
    right: offset,
    bottom: offset,
    left: offset,
    zIndex: optional(integer(0, Z_INDEX_MAX)),
    portal: optional(
      disallowPortal
        ? (value, path) =>
            value === false
              ? ok(false)
              : fail(path, 'portal is not allowed on this site', 'invalid_type', false)
        : portalValue,
    ),
    minWidth: dimension,
    maxWidth: dimension,
    minHeight: dimension,
    maxHeight: dimension,
    grow: flag,
    shrink: flag,
    alignSelf: optional(oneOf(ALIGN_SELF_VALUES)),
    margin: spacing,
    marginX: spacing,
    marginY: spacing,
    marginTop: spacing,
    marginRight: spacing,
    marginBottom: spacing,
    marginLeft: spacing,
  };
  const commonDimensions = {
    width: dimension,
    height: dimension,
  };
  const element = (type: ElementName, props: Record<string, Field>, children?: Field): Field =>
    object({
      type: literal(type),
      key: optional(string(KEY_MAX_LENGTH)),
      props: object(props),
      ...(children ? { children: optional(array(children)) } : {}),
    });

  return {
    Box: element(
      'Box',
      {
        padding: spacing,
        gap: spacing,
        direction: optional(oneOf(BOX_DIRECTIONS)),
        align: optional(oneOf(BOX_ALIGNS)),
        justify: optional(oneOf(BOX_JUSTIFIES)),
        wrap: flag,
        border: flag,
        radius: optional(oneOf(RADIUS_TOKENS)),
        background: color,
        hover: boxHover,
        scope: shortText,
        scrollX: flag,
        paddingX: spacing,
        paddingY: spacing,
        ...commonLayoutFields,
        ...commonDimensions,
      },
      node,
    ),
    Text: element(
      'Text',
      {
        size,
        weight: optional(oneOf(WEIGHT_TOKENS)),
        tone: color,
        background: color,
        truncate: flag,
        mono: flag,
        tabular: flag,
        maxLines: optional(integer(1, 100)),
        hover: textHover,
        ...commonLayoutFields,
        ...commonDimensions,
      },
      text,
    ),
    Markdown: element('Markdown', {
      text,
      dim: flag,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Code: element('Code', {
      source: text,
      language: shortText,
      wrap: flag,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Tag: element('Tag', {
      label: text,
      tone,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Button: element('Button', {
      label: text,
      tone,
      size,
      disabled: flag,
      icon: lenient(oneOf(ICON_NAMES)),
      variant: optional(oneOf(BUTTON_VARIANTS)),
      role: optional(oneOf(BUTTON_ROLES)),
      onPress: callback,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Input: element('Input', {
      value: optionalText,
      placeholder: optionalText,
      label: optionalText,
      rows: optional(integer(1, 12)),
      submitLabel: optional(nonBlank(64)),
      onInput: callback,
      onSubmit: callback,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Select: element('Select', {
      value: optionalText,
      options: array(object({ value: text, label: text })),
      label: optionalText,
      onSelect: callback,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Switch: element('Switch', {
      checked: boolean,
      label: optionalText,
      onChange: callback,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Spinner: element('Spinner', {
      label: optionalText,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Progress: element('Progress', {
      label: nonBlank(SHORT_STRING_MAX_LENGTH),
      value: figure,
      max: figure,
      valueText: shortText,
      tone: color,
      hover: baseHover,
      ...commonLayoutFields,
      ...commonDimensions,
    }),
    Link: element(
      'Link',
      {
        href: string(LINK_HREF_MAX_LENGTH),
        label: shortText,
        size,
        hover: baseHover,
        ...commonLayoutFields,
        ...commonDimensions,
      },
      text,
    ),
    Svg: element('Svg', {
      source: svgSource,
      alt: shortText,
      width: optional(svgWidth),
      height: optional(svgSize),
      hover: baseHover,
      ...commonLayoutFields,
    }),
    // The key is required: it names the instance. A repeated `(plugin, key)` in one tree is not
    // refused here; the host issues no incarnation to the repeat and the renderer downgrades it.
    Island: object({
      type: literal('Island'),
      key: nonEmpty(ISLAND_LIMITS.maxKeyLength),
      props: object({
        plugin: nonEmpty(limits.maxTextLength),
        module: nonEmpty(limits.maxTextLength),
        props: optional(islandProps),
        width: optional(islandSize),
        height: optional(islandSize),
        grow: flag,
        incarnation: optional(incarnation),
      }),
    }),
  };
}

export interface RenderTreeValidatorOptions {
  /** A site's element allow-list (`SiteSpec.elements`); absent accepts the whole catalog. */
  readonly elements?: readonly ElementName[];
  /** A site's `coreKind`: `none` refuses the host node, the site has no host view to show. */
  readonly coreKind?: SiteCoreKind;
  /** Refuses `portal: true` and `portal: 'site'` on child-window sites (`SiteSpec.disallowPortal`). */
  readonly disallowPortal?: boolean;
}

/** Builds a validator for one set of caps (a site's tree profile) and element allow-list. */
export function createRenderTreeValidator(
  limits: TreeLimits = TREE_LIMITS,
  options: RenderTreeValidatorOptions = {},
): RenderTreeValidator {
  const allowed = options.elements ? new Set<string>(options.elements) : undefined;
  const text = string(limits.maxTextLength);
  const hostNode = object({ type: literal('host') });
  const host: Field =
    options.coreKind === 'none'
      ? (_value, path) => fail(path, 'This site has no host view to draw', 'custom', false)
      : hostNode;
  const node: Field = (value, path) => {
    const result = rawNode(value, path);
    // Match the old string/discriminated-object union: only non-aborted branches expose their
    // issue path. A structural failure reports the union root, not a nested speculative path.
    return !result.ok && result.aborted ? fail(path, 'Invalid input', 'invalid_union') : result;
  };
  const rawNode: Field = (value, path) => {
    if (typeof value === 'string') return text(value, path);
    if (!isRecord(value)) return fail(path, 'Expected a text or element node');
    if (value.type === 'host') return host(value, path);
    const type = value.type;
    if (allowed && typeof type === 'string' && hasOwn(elements, type) && !allowed.has(type)) {
      return fail([...path, 'type'], `${type} is not allowed on this site`, 'custom', false);
    }
    const field =
      typeof type === 'string' && hasOwn(elements, type)
        ? elements[type as ElementName]
        : undefined;
    return field ? field(value, path) : fail([...path, 'type'], 'Unknown element type');
  };
  const elements = elementFields(limits, node, options.disallowPortal === true);
  const nodes = array(node);
  return Object.freeze({
    node: (value: unknown) => {
      if (isRecord(value) && typeof value.type === 'string') {
        const violation = checkRenderTreeLimits(value, limits);
        if (violation && violation.kind !== 'text' && violation.kind !== 'unserializable') {
          return fail([], `Render tree exceeds limits: ${violation.kind}`, 'custom');
        }
      }
      return node(value, []) as RenderValidation<RenderNode>;
    },
    tree: (value: unknown) => {
      const violation = checkRenderTreeLimits(value, limits);
      if (violation) return fail([], `Render tree exceeds limits: ${violation.kind}`, 'custom');
      const result = (Array.isArray(value) ? nodes : node)(value, []);
      return (
        !result.ok && result.aborted ? fail([], 'Invalid input', 'invalid_union') : result
      ) as RenderValidation<RenderTree>;
    },
  });
}
