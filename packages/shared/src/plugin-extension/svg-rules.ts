/**
 * What an `Svg.source` may hold, as data: names, words, forms and the checks of one value. The
 * scanner (`svg-contract.ts`) applies it; nothing here reads markup. The limits are `SVG_NODE_MAX`
 * and `SVG_MARKER_NODE_MAX` (`catalog.ts`).
 *
 * The lists follow the checker of the reference implementation's backdrop `<img>` path (design:
 * `.harness/docs/plans/plugin-extension-phase2-theme-render-colors.md` §4.4).
 */

export type SvgRefusalReason =
  /** Nothing but whitespace. */
  | 'empty'
  /** Anything fetched from outside the drawing, or inlined as a `data:` / base64 payload. */
  | 'external-reference'
  | 'raster'
  /** A `<script>` or an event attribute. */
  | 'script'
  /** Embedded HTML. */
  | 'script-vector'
  /** An animation that rewrites `href` or `style`. */
  | 'animation'
  /** A backslash in `<style>` or a tag, a character reference, a character XML or the rules refuse. */
  | 'escape'
  | 'declaration'
  | 'comment'
  | 'style-content'
  | 'style-unterminated'
  /** An attribute that is malformed, of another namespace, or declares one. */
  | 'attribute'
  /** The document element is not an SVG-namespace `<svg>`. */
  | 'root'
  | 'element'
  /** An at-rule or a function off the list. */
  | 'value'
  /** Past `SVG_NODE_MAX` or `SVG_MARKER_NODE_MAX`, or a `marker` in a `marker`. */
  | 'too-many-nodes'
  /** A `use` whose target is, or contains, another `use`. */
  | 'nested-use'
  /** Not well-formed XML. */
  | 'markup';

export interface SvgRefusal {
  readonly ok: false;
  readonly reason: SvgRefusalReason;
  readonly detail?: string;
}

/** A detail quotes plugin markup, so it is cut. */
export const SVG_DETAIL_MAX = 80;

export function refuse(reason: SvgRefusalReason, detail?: string): SvgRefusal {
  if (detail === undefined) return { ok: false, reason };
  const cut = detail.length > SVG_DETAIL_MAX ? `${detail.slice(0, SVG_DETAIL_MAX - 1)}…` : detail;
  return { ok: false, reason, detail: cut };
}

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const XLINK_NS = 'http://www.w3.org/1999/xlink';
export const XML_NS = 'http://www.w3.org/XML/1998/namespace';
export const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';

function wordSet(words: string): ReadonlySet<string> {
  return new Set(words.split(/\s+/u).filter((word) => word !== ''));
}

/** The reference's 49 elements, matched case-sensitively against the local name. */
export const ALLOWED_ELEMENTS = wordSet(`
  animate animateMotion animateTransform set
  circle clipPath defs desc ellipse
  feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDisplacementMap feDropShadow
  feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feMerge feMergeNode feMorphology feOffset feTurbulence
  filter g line linearGradient marker mask mpath path pattern polygon polyline radialGradient rect stop
  style svg symbol text textPath title tspan use
`);

/** The reference's 14 at-rule names, matched lowercased. */
const AT_RULES = wordSet(`
  -webkit-keyframes charset container counter-style keyframes layer media
  page position-try property scope starting-style supports view-transition
`);

/**
 * The reference's 157 function names and parenthesized selector tokens, matched lowercased. `url`
 * is absent on purpose: only a same-document `url(#id)` passes, and it is cut out before this
 * lookup. So are `image`, `image-set`, `cross-fade`, `src`, `attr`, `element` and `paint`.
 */
const FUNCTIONS = wordSet(`
  alpha color color-mix contrast-color dynamic-range-limit-mix hsl hsla hwb lab lch light-dark
  oklab oklch palette-mix rgb rgba -webkit-calc abs acos add anchor anchor-size asin atan
  atan2 calc calc-size clamp cos exp fit-content hypot log max min minmax mod pow progress rem
  repeat round sibling-count sibling-index sign sin sqrt superellipse tan env if var anchored
  at-rule font-format font-tech media named-feature scroll-state selector style supports
  circle ellipse inset path polygon ray rect shape xywh -webkit-gradient
  -webkit-linear-gradient -webkit-radial-gradient -webkit-repeating-linear-gradient
  -webkit-repeating-radial-gradient color-stop conic-gradient from linear-gradient
  radial-gradient repeating-conic-gradient repeating-linear-gradient repeating-radial-gradient
  to matrix matrix3d perspective rotate rotate3d rotatex rotatey rotatez scale scale3d scalex
  scaley scalez skew skewx skewy translate translate3d translatex translatey translatez
  accesskey cubic-bezier linear scroll steps view wallclock blur brightness contrast
  drop-shadow grayscale hue-rotate invert opacity saturate sepia annotation character-variant
  counter counters ornaments styleset stylistic swash -webkit-any active-view-transition-type
  cue dir has highlight host host-context is lang not nth-child nth-last-child
  nth-last-of-type nth-of-type part picker scroll-button slotted state view-transition-group
  view-transition-group-children view-transition-image-pair view-transition-new
  view-transition-old where
`);

/**
 * SMIL elements; `attributeName` decides whether each stays, goes, or refuses the drawing, and the
 * window's `still` variant removes them all.
 */
export const ANIMATION_ELEMENTS = wordSet('animate animateMotion animateTransform set');
/** What an animation may not rewrite. */
const FIXED_TARGETS = wordSet('href style');

const XML_ATTRIBUTES = wordSet('space lang');
const DECLARED_NAMESPACES = wordSet(`${SVG_NS} ${XLINK_NS}`);

/** An event attribute anywhere, behind a namespace prefix or not. */
export const EVENT_ATTRIBUTE = /^(?:[^:]*:)?on[a-z]+$/iu;

/** Words refused wherever they stand in the source. The detail is the match without the `<`. */
export const REFUSED_WORDS: readonly (readonly [reason: SvgRefusalReason, pattern: RegExp])[] = [
  ['raster', /<(?:[\w.-]+:)?(?:image|feimage)(?![\w.-])/iu],
  ['script', /<(?:[^\s<>"'=/:]+:)?script(?![\w.-])/iu],
  ['script-vector', /<(?:[\w.-]+:)?foreignobject(?![\w.-])/iu],
  ['external-reference', /<\?xml-stylesheet/iu],
  ['external-reference', /@(?:font-face|import)(?![\w-])/iu],
  ['external-reference', /(?:image-set|cross-fade|(?<![\w-])src)\(/iu],
  ['external-reference', /base64(?=\s*,)/iu],
  ['animation', /attributeName\s*=\s*["']\s*(?:[\w.-]+:)?href\s*["']/iu],
];

/** A local fragment, as a regex source. */
const FRAGMENT = '#[A-Za-z_][\\w.:-]*';

/** Each word, wherever it stands, and what must follow it: a fragment of the same drawing. */
export const LOCAL_REFERENCES: readonly (readonly [word: RegExp, local: RegExp])[] = [
  [
    /url\(/giu,
    // A quote inside an attribute may be written as a reference.
    new RegExp(`[ \\t\\n\\r\\f]*(["']|&quot;|&apos;|)${FRAGMENT}\\1[ \\t\\n\\r\\f]*\\)`, 'uy'),
  ],
  [/(?<![\w.-])href(?![\w.-])/giu, new RegExp(`\\s*=\\s*(["'])${FRAGMENT}\\1`, 'uy')],
];

/** What an XML document may not hold, or a text scan could miss: controls and stray code units. */
export const REFUSED_CHARACTER =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff\ufffe\uffff]/u;

/**
 * A character reference other than the five names XML defines: it spells a character the scan for
 * words would not see. A `&` that begins none is not well-formed, which is the XML reader's to say.
 */
export const REFUSED_REFERENCE = /&(?!(?:amp|lt|gt|quot|apos);)[^\s;&<]+;/u;

/** What `dropsSvgElement` reads of one element. */
export interface SvgElementFacts {
  /** The local name of an element in the SVG namespace. */
  readonly name: string;
  readonly attributeName: string | null;
  /** The `href` of no namespace, else the XLink one. */
  readonly href: string | null;
  readonly parentIsRoot: boolean;
  readonly rootId: string | null;
}

/**
 * Whether the window takes this element out with its subtree before it draws: `metadata`, and an
 * animation of `media` or of the root's own `width` / `height`. What it takes out counts as one
 * node and is held to the rules on words and on well-formed XML only.
 */
export function dropsSvgElement(element: SvgElementFacts): boolean {
  if (element.name === 'metadata') return true;
  if (!ANIMATION_ELEMENTS.has(element.name)) return false;
  const target = animationTarget(element.attributeName);
  if (target === 'media') return true;
  if (target !== 'width' && target !== 'height') return false;
  // Without `href` an animation targets its parent; with one, the element it names.
  if (element.href === null) return element.parentIsRoot;
  return element.rootId !== null && element.href === `#${element.rootId}`;
}

/** The animated attribute, trimmed, lowercased, without a prefix. */
function animationTarget(attributeName: string | null): string {
  return (attributeName ?? '').trim().toLowerCase().replace(/^.*:/u, '');
}

/** Refuses an animation of `href` or `style`; `undefined` for any other element. */
export function checkAnimation(
  element: Pick<SvgElementFacts, 'name' | 'attributeName'>,
): SvgRefusal | undefined {
  if (!ANIMATION_ELEMENTS.has(element.name)) return undefined;
  const target = animationTarget(element.attributeName);
  return FIXED_TARGETS.has(target) ? refuse('animation', `attributeName: ${target}`) : undefined;
}

export interface SvgAttribute {
  /** As written, prefix included. */
  readonly name: string;
  readonly namespace: string;
  readonly local: string;
  /** With its character references read. */
  readonly value: string;
}

/**
 * Attributes are judged by namespace; there is no list of names. Where an `href` points is settled
 * by `LOCAL_REFERENCES` before this.
 */
export function checkAttribute(attribute: SvgAttribute): SvgRefusal | undefined {
  const { name, namespace, local, value } = attribute;
  switch (namespace) {
    case '':
      if (/^on/iu.test(local)) return refuse('script', name);
      return checkCss(name, local === 'style' ? stripCssComments(value) : value);
    case XLINK_NS:
      return local === 'href' ? undefined : refuse('attribute', name);
    case XML_NS:
      return XML_ATTRIBUTES.has(local) ? checkCss(name, value) : refuse('attribute', name);
    case XMLNS_NS:
      return DECLARED_NAMESPACES.has(value) ? undefined : refuse('attribute', name);
    default:
      return refuse('attribute', name);
  }
}

/** A CSS comment, or an unclosed one running to the end of the text as CSS reads it. */
const CSS_COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/gu;

/**
 * Drops the CSS comments of a `<style>` text or a `style` attribute, so a comment can neither split
 * `url(` nor hide a declaration or a brace. The window drops them too: what is checked is what gets
 * drawn, so `ur/**\/l(x)` is judged as `url(x)`.
 */
export function stripCssComments(css: string): string {
  return css.includes('/*') ? css.replace(CSS_COMMENT, '') : css;
}

const SPACE_OR_CONTROL = /[\s\u0000-\u001f]/gu;

/** A same-document `url(#id)`, optionally quoted and padded with CSS whitespace. */
const URL_FRAGMENT = new RegExp(
  `url\\([ \\t\\n\\r\\f]*(["']?)${FRAGMENT}\\1[ \\t\\n\\r\\f]*\\)`,
  'giu',
);

/**
 * The check `<style>` text and every attribute value pass, comments already dropped: no `data:` even
 * split by whitespace, no `url(` other than a same-document fragment, and only listed at-rules and
 * functions. `where` names the value in the detail.
 */
export function checkCss(where: string, css: string): SvgRefusal | undefined {
  if (/data:/iu.test(css.replace(SPACE_OR_CONTROL, ''))) {
    return refuse('external-reference', 'data:');
  }
  const rest = css.replace(URL_FRAGMENT, '');
  if (/url\(/iu.test(rest)) return refuse('external-reference', 'url(');
  const unquoted = blankCssStrings(rest);
  const unquotedFull = blankCssStrings(css);
  const unlisted =
    unlistedAtRule(unquoted) ?? misplacedAtRule(unquotedFull) ?? unlistedFunction(unquoted);
  return unlisted === undefined ? undefined : refuse('value', `${where}: ${unlisted}`);
}

/**
 * Replaces the body of single- and double-quoted CSS string literals with spaces (preserving quotes
 * and character offsets) so `@` and `(` inside CSS strings (such as `content: "foo(1) @bar"`) are
 * not misread as at-rules or function calls. Backslash escapes are refused earlier by the reader,
 * and CSS string literals end at an unescaped line break (`\n`, `\r`, `\f`).
 */
function blankCssStrings(css: string): string {
  if (!css.includes('"') && !css.includes("'")) return css;
  let out = '';
  let quote = '';
  let spanStart = 0;
  for (let i = 0; i < css.length; i += 1) {
    const ch = css.charAt(i);
    if (quote === '') {
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += css.slice(spanStart, i + 1);
        spanStart = i + 1;
      }
    } else if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') {
      out += ' '.repeat(i - spanStart) + ch;
      quote = '';
      spanStart = i + 1;
    }
  }
  out += quote === '' ? css.slice(spanStart) : ' '.repeat(css.length - spanStart);
  return out;
}

/**
 * An at-rule begins a rule: it stands at the start, or after `{`, `}` or `;` and any whitespace.
 * One in the middle of a selector or a declaration is not CSS, and cutting it out (the window's
 * `still` variant cuts `@keyframes`) must not join what stood on either side of it.
 */
function misplacedAtRule(css: string): string | undefined {
  for (let at = css.indexOf('@'); at !== -1; at = css.indexOf('@', at + 1)) {
    const name = /^[\w-]+/u.exec(css.slice(at + 1, at + 1 + AT_RULE_NAME_MAX))?.[0];
    if (name === undefined) continue;
    let before = at;
    while (before > 0 && /\s/u.test(css.charAt(before - 1))) before -= 1;
    if (before > 0 && !'{};'.includes(css.charAt(before - 1))) {
      return `@${name.toLowerCase()} inside a rule`;
    }
  }
  return undefined;
}

/** Longer than any listed at-rule name: enough to quote one in a refusal. */
const AT_RULE_NAME_MAX = 32;

function unlistedAtRule(css: string): string | undefined {
  for (const [, name = ''] of css.matchAll(/@([\w-]+)/gu)) {
    if (!AT_RULES.has(name.toLowerCase())) return `@${name.toLowerCase()}`;
  }
  return undefined;
}

/** Reads each name back from its `(`: a forward pattern would retry every start of a long word. */
function unlistedFunction(css: string): string | undefined {
  for (let open = css.indexOf('('); open !== -1; open = css.indexOf('(', open + 1)) {
    let start = open;
    while (start > 0 && /[\w-]/u.test(css.charAt(start - 1))) start -= 1;
    const name = css.slice(start, open).toLowerCase();
    if (name !== '' && !FUNCTIONS.has(name)) return `${name}(`;
  }
  return undefined;
}
