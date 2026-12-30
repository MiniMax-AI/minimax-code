/**
 * A reader for the XML an `Svg.source` may be written in: tags, quoted attributes, text, comments
 * and one leading UTF-8 XML declaration, one root, namespaces resolved. It reads left to right in
 * time linear to the source and answers the first thing that is not well-formed, or that a reader
 * after it could take for something else: an unclosed or mismatched tag, an unquoted or repeated
 * attribute, a bare `&`, a name that is none, an undeclared prefix or a namespace XML does not let it
 * stand for. Characters it does not judge: `svg-contract.ts` refuses those before it reads.
 */

import { SVG_NODE_MAX } from './catalog.js';
import {
  EVENT_ATTRIBUTE,
  refuse,
  SVG_DETAIL_MAX,
  XML_NS,
  XMLNS_NS,
  type SvgAttribute,
  type SvgRefusal,
} from './svg-rules.js';

export interface SvgTag {
  /** As written, prefix included. */
  readonly name: string;
  readonly namespace: string;
  readonly local: string;
  readonly attributes: readonly SvgAttribute[];
}

/** Called in document order; a refusal stops the reader and is its answer. */
export interface SvgVisitor {
  open(tag: SvgTag): SvgRefusal | undefined;
  /** Closes the innermost open tag. */
  close(): void;
  /** One run of text between two pieces of markup, its character references read. */
  text(text: string): SvgRefusal | undefined;
}

/** A pseudo-attribute of an XML declaration. */
function skipXmlSpace(text: string, index: number): number {
  let at = index;
  while (at < text.length) {
    const c = text.charCodeAt(at);
    if (c !== 32 && c !== 9 && c !== 13 && c !== 10) break;
    at += 1;
  }
  return at;
}

const PSEUDO_NAME = /(version|encoding|standalone)/uy;
const PSEUDO_ORDER = /^version,(?:encoding,)?(?:standalone,)?$/u;

/** The well-formed XML 1.0 declaration `source` opens with, and the encoding it names. */
function xmlDeclaration(source: string): { text: string; encoding: string } | undefined {
  const end = source.startsWith('<?xml') ? source.indexOf('?>') : -1;
  if (end === -1) return undefined;
  // No encoding named is UTF-8, as XML reads it.
  const values = new Map([['encoding', 'utf-8']]);
  let names = '';
  let at = '<?xml'.length;
  while (at < end) {
    const afterSpace = skipXmlSpace(source, at);
    if (afterSpace === at || afterSpace >= end) break;
    const nameMatch = matchAt(PSEUDO_NAME, source, afterSpace);
    if (!nameMatch) break;
    const name = nameMatch[1] ?? '';
    const eqIdx = skipXmlSpace(source, afterSpace + name.length);
    if (source[eqIdx] !== '=') break;
    const quoteIdx = skipXmlSpace(source, eqIdx + 1);
    const quote = source[quoteIdx];
    if (quote !== '"' && quote !== "'") break;
    const closeQuote = source.indexOf(quote, quoteIdx + 1);
    if (closeQuote === -1 || closeQuote >= end) break;
    names += `${name},`;
    values.set(name, source.slice(quoteIdx + 1, closeQuote));
    at = closeQuote + 1;
  }
  const encoding = values.get('encoding') ?? '';
  const wellFormed =
    at <= end &&
    isSpace(source.slice(at, end)) &&
    PSEUDO_ORDER.test(names) &&
    values.get('version') === '1.0' &&
    /^[A-Za-z][\w.-]*$/u.test(encoding) &&
    ['yes', 'no', undefined].includes(values.get('standalone'));
  return wellFormed ? { text: source.slice(0, end + 2), encoding } : undefined;
}

/**
 * The XML declaration `source` opens with, or `''`: the one `<?…?>` a drawing may hold, and only in
 * UTF-8. The window takes it off before it parses.
 */
export function leadingXmlDeclaration(source: string): string {
  const declaration = xmlDeclaration(source);
  return declaration && isUtf8(declaration.encoding) ? declaration.text : '';
}

function isUtf8(encoding: string): boolean {
  return encoding.toLowerCase() === 'utf-8';
}

/** Wider than an XML name; `QNAME` holds what it read to one. */
const NAME = '[^\\s<>"\'=/!?\\\\]+';
const TAG_NAME = new RegExp(NAME, 'uy');
const TAG_END = /(\/?)>/uy;
const CLOSE_END = />/uy;

const NAME_START =
  'A-Z_a-z\\u00c0-\\u00d6\\u00d8-\\u00f6\\u00f8-\\u02ff\\u0370-\\u037d\\u037f-\\u1fff\\u200c-\\u200d' +
  '\\u2070-\\u218f\\u2c00-\\u2fef\\u3001-\\ud7ff\\uf900-\\ufdcf\\ufdf0-\\ufffd\\u{10000}-\\u{effff}';
const NCNAME = `[${NAME_START}][\\u0300-\\u036f${NAME_START}\\-.0-9\\u00b7\\u203f-\\u2040]*`;
/** A name with at most one prefix, by the namespaces recommendation. */
const QNAME = new RegExp(`^(?:(${NCNAME}):)?(${NCNAME})$`, 'u');
/** A general entity reference (`&name;`) matching the same XML `NCName` grammar. */
const GENERAL_ENTITY = new RegExp(`&${NCNAME};`, 'u');

/** Splits a valid XML qualified name into `{ prefix, local }` (`prefix` is `''` when unprefixed). */
export function splitXmlQName(
  name: string,
): { readonly prefix: string; readonly local: string } | undefined {
  const match = QNAME.exec(name);
  if (!match) return undefined;
  const [, prefix = '', local = ''] = match;
  return { prefix, local };
}

/** Whether `value` contains an XML general entity reference `&name;`. */
export function hasUnresolvedXmlEntity(value: string): boolean {
  return GENERAL_ENTITY.test(value);
}

/** A `<style>` element in any case, behind a prefix or not, in any namespace. */
const STYLE_NAME = /^(?:.*:)?style$/iu;

const REFERENCES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};
const BARE_AMPERSAND = /&(?!(?:amp|lt|gt|quot|apos);)/u;

interface OpenTag {
  readonly name: string;
  /** The prefixes it declares; `''` is the default namespace. */
  readonly declares: readonly string[];
}

export class SvgReader {
  private readonly open: OpenTag[] = [];
  private rooted = false;
  /** The namespaces each prefix is bound to, innermost last. */
  private readonly bindings = new Map<string, string[]>([['xml', [XML_NS]]]);

  constructor(
    private readonly source: string,
    private readonly visitor: SvgVisitor,
  ) {}

  read(): SvgRefusal | undefined {
    const { source } = this;
    const declaration = xmlDeclaration(source);
    if (declaration && !isUtf8(declaration.encoding)) {
      return refuse('declaration', `encoding="${declaration.encoding}"`);
    }
    // A byte order mark opens a document without being part of it.
    let at = source.startsWith('\ufeff') ? 1 : (declaration?.text.length ?? 0);
    for (let open = source.indexOf('<', at); open !== -1; open = source.indexOf('<', at)) {
      const next = this.text(at, open) ?? this.markup(open);
      if (typeof next !== 'number') return next;
      at = next;
    }
    const refused = this.text(at, source.length);
    if (refused) return refused;
    const unclosed = this.open.pop();
    if (unclosed) return refuse('markup', `<${unclosed.name}`);
    return this.rooted ? undefined : refuse('markup');
  }

  /** The index after the comment or tag opening at `open`, or the refusal. */
  private markup(open: number): number | SvgRefusal {
    const { source } = this;
    if (source.startsWith('<!--', open)) return this.comment(open);
    switch (source[open + 1]) {
      case '!':
      case '?':
        return refuse('declaration', this.word(open));
      case '/':
        return this.closeTag(open);
      default:
        return this.openTag(open);
    }
  }

  /** What stands at `at`, up to a space or the end of its tag. */
  private word(at: number): string {
    return this.source.slice(at, at + SVG_DETAIL_MAX).split(/[\s>]/u, 1)[0] ?? '';
  }

  private text(from: number, to: number): SvgRefusal | undefined {
    if (from === to) return undefined;
    const text = this.source.slice(from, to);
    if (this.open.length === 0) {
      if (isSpace(text)) return undefined;
      const detail = text.trim();
      return detail === '' ? refuse('markup') : refuse('markup', detail);
    }
    if (text.includes(']]>')) return refuse('markup', ']]>');
    const read = readReferences(text);
    return read === undefined ? refuse('markup', '&') : this.visitor.text(read);
  }

  private comment(open: number): number | SvgRefusal {
    const body = open + '<!--'.length;
    const end = this.source.indexOf('--', body);
    if (end === -1) return refuse('comment', '<!--');
    if (this.source[end + 2] !== '>') return refuse('comment', '--');
    if (this.source.slice(body, end).includes('<')) return refuse('comment', '<');
    return end + '-->'.length;
  }

  private closeTag(open: number): number | SvgRefusal {
    const { source } = this;
    const name = matchAt(TAG_NAME, source, open + 2)?.[0] ?? '';
    const endAt = skipXmlSpace(source, open + 2 + name.length);
    const end = matchAt(CLOSE_END, source, endAt);
    const tag = this.open.pop();
    if (!end || tag?.name !== name) return refuse('markup', this.word(open));
    for (const prefix of tag.declares) this.bindings.get(prefix)?.pop();
    this.visitor.close();
    return endAt + end[0].length;
  }

  private openTag(open: number): number | SvgRefusal {
    const { source } = this;
    const name = matchAt(TAG_NAME, source, open + 1)?.[0];
    if (name === undefined) return refuse('markup', source.slice(open, open + 2));
    const attributes = new Map<string, string>();
    let at = open + 1 + name.length;
    for (;;) {
      const afterSpace = skipXmlSpace(source, at);
      if (afterSpace === at) break;
      const attrName = matchAt(TAG_NAME, source, afterSpace)?.[0];
      if (!attrName) break;
      const eqIdx = skipXmlSpace(source, afterSpace + attrName.length);
      if (source[eqIdx] !== '=') break;
      const quoteIdx = skipXmlSpace(source, eqIdx + 1);
      const quote = source[quoteIdx];
      if (quote !== '"' && quote !== "'") break;
      const from = quoteIdx + 1;
      const value = this.value(attrName, quote, from);
      if (typeof value !== 'string') return value;
      if (attributes.has(attrName)) return refuse('attribute', attrName);
      attributes.set(attrName, readReferences(value) ?? '');
      at = from + value.length + 1;
    }
    const endAt = skipXmlSpace(source, at);
    const end = matchAt(TAG_END, source, endAt);
    if (!end) return this.malformedTag(name, at);
    const after = endAt + end[0].length;
    if (source.slice(open, after).includes('\\')) return refuse('escape', '\\');
    const closes = end[1] === '/';
    const refused =
      this.enter(name, attributes) ??
      (!closes && STYLE_NAME.test(name) ? this.checkStyle(name, after) : undefined);
    if (refused) return refused;
    if (closes) this.leave();
    return after;
  }

  /** The attribute value opening at `from`, as written, or the refusal. */
  private value(attribute: string, quote: string, from: number): string | SvgRefusal {
    if (EVENT_ATTRIBUTE.test(attribute)) return refuse('script', attribute);
    const to = this.source.indexOf(quote, from);
    const value = this.source.slice(from, to === -1 ? from : to);
    if (to === -1 || /[<>]/u.test(value)) return refuse('attribute', attribute);
    return BARE_AMPERSAND.test(value) ? refuse('markup', '&') : value;
  }

  /** The refusal of a tag that neither goes on nor ends at `at`. */
  private malformedTag(name: string, at: number): SvgRefusal {
    const rest = this.source.slice(at, at + SVG_DETAIL_MAX).trimStart();
    if (rest === '') return refuse('markup', `<${name}`);
    // A backslash where an attribute should be is an escape before it is a malformed attribute.
    return rest.startsWith('\\') ? refuse('escape', '\\') : refuse('attribute', `${name} ${rest}`);
  }

  /** Opens `name`: declares its namespaces, resolves its names and hands it to the visitor. */
  private enter(name: string, written: ReadonlyMap<string, string>): SvgRefusal | undefined {
    if (this.open.length === 0 && this.rooted) return refuse('markup', `<${name}`);
    this.rooted = true;
    // The browser's parser gives up on an element nested deeper than this.
    if (this.open.length >= SVG_NODE_MAX) return refuse('too-many-nodes', 'depth');
    const declares: string[] = [];
    for (const [attribute, value] of written) {
      const prefix = declaredPrefix(attribute);
      if (prefix === undefined) continue;
      if (!isBindable(prefix, value)) return refuse('attribute', attribute);
      this.bind(prefix, value);
      declares.push(prefix);
    }
    this.open.push({ name, declares });
    const resolved = this.resolve(name);
    if (!resolved) return refuse('markup', name);
    const attributes = this.resolveAttributes(written);
    if (!Array.isArray(attributes)) return attributes;
    return this.visitor.open({ name, ...resolved, attributes });
  }

  private leave(): void {
    for (const prefix of this.open.pop()?.declares ?? []) this.bindings.get(prefix)?.pop();
    this.visitor.close();
  }

  private bind(prefix: string, namespace: string): void {
    const bound = this.bindings.get(prefix);
    if (bound) bound.push(namespace);
    else this.bindings.set(prefix, [namespace]);
  }

  /** The namespace and local name of an element, or `undefined` when its name is none or unbound. */
  private resolve(name: string): { namespace: string; local: string } | undefined {
    const parts = splitXmlQName(name);
    if (!parts) return undefined;
    const { prefix, local } = parts;
    const namespace = this.bindings.get(prefix)?.at(-1) ?? (prefix === '' ? '' : undefined);
    return namespace === undefined ? undefined : { namespace, local };
  }

  private resolveAttributes(written: ReadonlyMap<string, string>): SvgAttribute[] | SvgRefusal {
    const attributes: SvgAttribute[] = [];
    const seen = new Set<string>();
    for (const [name, value] of written) {
      const resolved = this.resolveAttribute(name);
      if (!resolved) return refuse('attribute', name);
      const key = `${resolved.namespace} ${resolved.local}`;
      if (seen.has(key)) return refuse('attribute', name);
      seen.add(key);
      attributes.push({ name, ...resolved, value });
    }
    return attributes;
  }

  /** The default namespace does not reach attributes, and `xmlns` is a name of its own. */
  private resolveAttribute(name: string): { namespace: string; local: string } | undefined {
    if (declaredPrefix(name) !== undefined) {
      return QNAME.test(name)
        ? { namespace: XMLNS_NS, local: name.slice(name.indexOf(':') + 1) }
        : undefined;
    }
    if (name.includes(':')) return this.resolve(name);
    return QNAME.test(name) ? { namespace: '', local: name } : undefined;
  }

  /** Holds the content of a `<style>` to text: it starts at `from` and ends at its own end tag. */
  private checkStyle(name: string, from: number): SvgRefusal | undefined {
    const { source } = this;
    const end = source.indexOf('<', from);
    if (end === -1) return refuse('style-unterminated');
    const css = source.slice(from, end);
    if (css.includes('\\')) return refuse('escape', '\\');
    for (let open = css.indexOf('/*'); open !== -1; ) {
      const close = css.indexOf('*/', open + 2);
      if (close === -1) return refuse('comment', '/*');
      open = css.indexOf('/*', close + 2);
    }
    if (source[end + 1] !== '/') return refuse('style-content', this.word(end));
    const closing = end + 2;
    const closed =
      source.startsWith(name, closing) &&
      matchAt(CLOSE_END, source, skipXmlSpace(source, closing + name.length));
    return closed ? undefined : refuse('style-unterminated');
  }
}

/** The prefix an `xmlns` attribute declares (`''` for the default namespace), else `undefined`. */
function declaredPrefix(attribute: string): string | undefined {
  if (attribute === 'xmlns') return '';
  return attribute.startsWith('xmlns:') ? attribute.slice('xmlns:'.length) : undefined;
}

/** Whether XML lets `prefix` stand for `namespace`. */
function isBindable(prefix: string, namespace: string): boolean {
  if (prefix === 'xmlns' || namespace === XMLNS_NS) return false;
  if ((prefix === 'xml') !== (namespace === XML_NS)) return false;
  return namespace === '' ? prefix === '' : isUriReference(namespace);
}

/** RFC 3986 characters of a path segment, with `%XX` read as one of them. */
const SEGMENTS = /^[\w.~!$&'()*+,;=:@/-]*$/u;
const QUERY = /^[\w.~!$&'()*+,;=:@/?-]*$/u;
const FRAGMENT_PART = /^[\w.~!$&'()*+,;=:@/?[\]-]*$/u;
const USER_INFO = /^[\w.~!$&'()*+,;=:-]*$/u;
const HOST = /^(?:\[[^\]]*\]|[\w.~!$&'()*+,;=-]*)$/u;

/** Whether `text` is an RFC 3986 URI reference, as the browser's parser wants a namespace to be. */
function isUriReference(text: string): boolean {
  const [beforeFragment, fragment] = cutAt(text.replace(/%[0-9A-Fa-f]{2}/gu, '~'), '#');
  const [beforeQuery, query] = cutAt(beforeFragment, '?');
  if (!FRAGMENT_PART.test(fragment ?? '') || !QUERY.test(query ?? '')) return false;
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u.exec(beforeQuery)?.[0] ?? '';
  const rest = beforeQuery.slice(scheme.length);
  if (!rest.startsWith('//')) {
    // Without a scheme, a colon in the first segment would read as one.
    return SEGMENTS.test(rest) && (scheme !== '' || !cutAt(rest, '/')[0].includes(':'));
  }
  const slash = rest.indexOf('/', 2);
  const authority = rest.slice(2, slash === -1 ? undefined : slash);
  return isAuthority(authority) && (slash === -1 || SEGMENTS.test(rest.slice(slash)));
}

function isAuthority(authority: string): boolean {
  const at = authority.indexOf('@');
  if (at !== -1 && !USER_INFO.test(authority.slice(0, at))) return false;
  const host = authority.slice(at + 1);
  const colon = host.indexOf(':', host.lastIndexOf(']') + 1);
  if (colon === -1) return HOST.test(host);
  return HOST.test(host.slice(0, colon)) && /^\d{1,9}$/u.test(host.slice(colon + 1));
}

/** `text` up to the first `mark`, and what follows it if there is one. */
function cutAt(text: string, mark: string): [before: string, after: string | undefined] {
  const at = text.indexOf(mark);
  return at === -1 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
}

/** `text` with its character references read, or `undefined` when a `&` begins none. */
function readReferences(text: string): string | undefined {
  if (!text.includes('&')) return text;
  if (BARE_AMPERSAND.test(text)) return undefined;
  return text.replace(/&[a-z]+;/gu, (reference) => REFERENCES[reference] ?? reference);
}

function isSpace(text: string): boolean {
  return /^[ \t\r\n]*$/u.test(text);
}

/** A sticky pattern matched exactly at `index`. */
export function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}
