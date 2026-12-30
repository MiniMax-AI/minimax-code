import { scanJsSegments, type JsSegment, type JsSegmentScanResult } from './js-segments.js';

/** Which deterministic rule refused the program. */
export type PtcLintRuleId =
  | 'markdown_code_fence'
  | 'unsupported_global'
  | 'unsupported_node_import'
  | 'direct_only_tool';

export interface PtcCodeLintIssue {
  readonly rule: PtcLintRuleId;
  readonly message: string;
}

const FENCE = '```';

const MARKDOWN_FENCE_MESSAGE =
  'run_code expects a raw JavaScript async function body in "code", without surrounding Markdown code fences (```). Remove the ``` fences and pass the JavaScript statements directly.';

/**
 * Globals the guest does not bind. QuickJS only fails on them when the program
 * reaches the line that uses one, so a program that writes a file first and
 * calls one later leaves the write behind; this list is what the lint refuses
 * before the Worker starts.
 */
const UNSUPPORTED_GLOBALS: ReadonlySet<string> = new Set([
  'require',
  'process',
  'Buffer',
  '__dirname',
  '__filename',
  'fetch',
  'URL',
  'URLSearchParams',
  'TextEncoder',
  'TextDecoder',
  'structuredClone',
  'atob',
  'btoa',
  'Intl',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
]);

const WEB_GLOBALS: ReadonlySet<string> = new Set(['fetch', 'URL', 'URLSearchParams']);
const TIMER_GLOBALS: ReadonlySet<string> = new Set([
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
]);

type LintTokenKind = 'word' | 'punct' | 'literal';

interface LintToken {
  readonly kind: LintTokenKind;
  /** The word, the punctuation, or the raw text of a literal. */
  readonly text: string;
  /** Decoded value of a string or of a template literal without interpolation. */
  readonly value?: string;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

/** Multi-character punctuators first, so `?.` and `??` never read as a ternary. */
const CODE_TOKEN = /=>|\?\?|\?\.|\.\.\.|[A-Za-z_$][\w$]*|\d[\w.]*|[^\s]/gu;

const ESCAPE = /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/gu;
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  t: '\t',
  r: '\r',
  b: '\b',
  f: '\f',
  v: '\v',
  0: '\0',
};

/** Tokens after which a brace opens an object literal rather than a block. */
const OBJECT_BRACE_PUNCT: ReadonlySet<string> = new Set([
  '=',
  '(',
  ',',
  ':',
  '[',
  '?',
  '??',
  '...',
  '&',
  '|',
  '^',
  '~',
  '!',
  '+',
  '-',
  '*',
  '/',
  '%',
  '<',
  '>',
]);
const OBJECT_BRACE_WORD: ReadonlySet<string> = new Set([
  'return',
  'in',
  'of',
  'new',
  'typeof',
  'void',
  'delete',
  'instanceof',
  'await',
  'yield',
]);

const CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'while',
  'for',
  'switch',
  'with',
  'do',
]);
const MEMBER_MODIFIER_WORDS: ReadonlySet<string> = new Set(['async', 'get', 'set', 'static']);
const MEMBER_PREVIOUS_PUNCT: ReadonlySet<string> = new Set(['{', ',', '*', ';', '}']);
const IMPORT_CLAUSE_PUNCT: ReadonlySet<string> = new Set([',', '*', '{', '}']);

type GroupKind = 'object' | 'class' | 'block' | 'array' | 'paren';

interface ScanState {
  pendingClass: boolean;
  readonly groups: GroupKind[];
}

/**
 * Reads `code` without changing it and returns the first rule it breaks, or
 * `undefined` when nothing is certain. A program that does not lex is never
 * refused here: the engine reports the exact position for those.
 */
export function lintPtcProgramCode(
  code: string,
  options?: { readonly directOnlyToolNames?: readonly string[] },
): PtcCodeLintIssue | undefined {
  const fence = markdownFenceIssue(code);
  if (fence !== undefined) return fence;
  const scan = scanJsSegments(code);
  if (scan.unterminated) return undefined;
  const tokens = tokenize(scan);
  const bindings = collectBindings(tokens);
  const imported = nodeImportIssue(tokens);
  if (imported !== undefined) return imported;
  const directOnly = directOnlyToolIssue(tokens, bindings, options?.directOnlyToolNames);
  if (directOnly !== undefined) return directOnly;
  return unsupportedGlobalIssue(tokens, bindings);
}

function markdownFenceIssue(code: string): PtcCodeLintIssue | undefined {
  const trimmed = code.trim();
  if (!trimmed.startsWith(FENCE) || !trimmed.endsWith(FENCE)) return undefined;
  if (trimmed.length <= FENCE.length) return undefined;
  return { rule: 'markdown_code_fence', message: MARKDOWN_FENCE_MESSAGE };
}

function tokenize(scan: JsSegmentScanResult): LintToken[] {
  const tokens: LintToken[] = [];
  for (const segment of scan.segments) pushSegmentTokens(tokens, segment);
  return tokens;
}

function pushSegmentTokens(tokens: LintToken[], segment: JsSegment): void {
  if (segment.kind === 'code') {
    for (const match of segment.text.matchAll(CODE_TOKEN)) {
      const text = match[0] ?? '';
      if (text === '') continue;
      tokens.push({ kind: IDENTIFIER.test(text) ? 'word' : 'punct', text });
    }
    return;
  }
  // A comment carries no identifier and no punctuation.
  if (segment.literal === 'line-comment' || segment.literal === 'block-comment') return;
  if (segment.literal === 'regex') {
    tokens.push({ kind: 'literal', text: segment.text });
    return;
  }
  const value = literalValue(segment.text);
  tokens.push({ kind: 'literal', text: segment.text, ...(value === undefined ? {} : { value }) });
}

/** The decoded text of a closed string or of a template without interpolation. */
function literalValue(raw: string): string | undefined {
  const quote = raw[0];
  if (quote === undefined || raw.length < 2) return undefined;
  if (quote !== "'" && quote !== '"' && quote !== '`') return undefined;
  if (raw[raw.length - 1] !== quote) return undefined;
  return decodeEscapes(raw.slice(1, -1));
}

function decodeEscapes(inner: string): string {
  return inner.replace(ESCAPE, (_match, body: string) => {
    if (body === '\n' || body === '\r') return '';
    const simple = SIMPLE_ESCAPES[body];
    if (simple !== undefined) return simple;
    if (body.startsWith('u') || body.startsWith('x')) return codePointOf(body);
    return body;
  });
}

function codePointOf(body: string): string {
  const digits = body.startsWith('u{') ? body.slice(2, -1) : body.slice(1);
  const code = Number.parseInt(digits, 16);
  if (!Number.isFinite(code) || code > 0x10ffff) return body;
  return String.fromCodePoint(code);
}

function isPunct(token: LintToken | undefined, text: string): boolean {
  return token !== undefined && token.kind === 'punct' && token.text === text;
}

function isWord(token: LintToken | undefined, text: string): boolean {
  return token !== undefined && token.kind === 'word' && token.text === text;
}

function tokenValue(token: LintToken | undefined): string | undefined {
  return token !== undefined && token.kind === 'literal' ? token.value : undefined;
}

/**
 * Every name the program binds itself, collected generously: a name read as
 * bound only costs a missed refusal, while a bound name read as a global would
 * refuse a program that is correct.
 */
function collectBindings(tokens: readonly LintToken[]): Set<string> {
  const names = new Set<string>();
  const parens = pairParens(tokens);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (isPunct(token, '(')) collectParamNames(tokens, parens, index, names);
    else if (token.kind === 'word') collectWordBinding(tokens, index, names);
  }
  return names;
}

function pairParens(tokens: readonly LintToken[]): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  tokens.forEach((token, index) => {
    if (token.kind !== 'punct') return;
    if (token.text === '(') {
      open.push(index);
      return;
    }
    if (token.text !== ')' || open.length === 0) return;
    const start = open.pop();
    if (start !== undefined) pairs.set(start, index);
  });
  return pairs;
}

/** Parameters of a function, a method, a catch clause or an arrow function. */
function collectParamNames(
  tokens: readonly LintToken[],
  parens: ReadonlyMap<number, number>,
  openIndex: number,
  names: Set<string>,
): void {
  const closeIndex = parens.get(openIndex);
  if (closeIndex === undefined) return;
  const after = tokens[closeIndex + 1];
  const before = tokens[openIndex - 1];
  const isArrow = isPunct(after, '=>');
  const isDeclaration =
    isPunct(after, '{') &&
    before !== undefined &&
    before.kind === 'word' &&
    !CONTROL_KEYWORDS.has(before.text);
  if (!isArrow && !isDeclaration) return;
  collectGroupWords(tokens, openIndex, closeIndex, names);
}

function collectGroupWords(
  tokens: readonly LintToken[],
  openIndex: number,
  closeIndex: number,
  names: Set<string>,
): void {
  for (let cursor = openIndex + 1; cursor < closeIndex; cursor += 1) {
    const token = tokens[cursor];
    if (token !== undefined && token.kind === 'word') names.add(token.text);
  }
}

function collectWordBinding(
  tokens: readonly LintToken[],
  index: number,
  names: Set<string>,
): void {
  const word = tokens[index];
  if (word === undefined) return;
  if (word.text === 'const' || word.text === 'let' || word.text === 'var') {
    collectDeclarationPatterns(tokens, index + 1, names);
    return;
  }
  if (word.text === 'function' || word.text === 'class') {
    addWordAt(tokens, index + 1, names);
    addWordAt(tokens, index + 2, names);
    return;
  }
  if (word.text === 'import') {
    collectImportBindings(tokens, index, names);
    return;
  }
  if (isPunct(tokens[index + 1], '=>')) names.add(word.text);
}

function addWordAt(tokens: readonly LintToken[], index: number, names: Set<string>): void {
  const token = tokens[index];
  if (token !== undefined && token.kind === 'word') names.add(token.text);
}

function collectDeclarationPatterns(
  tokens: readonly LintToken[],
  start: number,
  names: Set<string>,
): void {
  let cursor = start;
  while (cursor < tokens.length) {
    collectPatternAt(tokens, cursor, names);
    const next = nextDeclaratorStart(tokens, cursor);
    if (next === undefined) return;
    cursor = next;
  }
}

function collectPatternAt(tokens: readonly LintToken[], index: number, names: Set<string>): void {
  const token = tokens[index];
  if (token === undefined) return;
  if (token.kind === 'word') {
    names.add(token.text);
    return;
  }
  if (!isPunct(token, '{') && !isPunct(token, '[')) return;
  const close = matchingGroupEnd(tokens, index);
  if (close === undefined) return;
  collectGroupWords(tokens, index, close, names);
}

/** The index after the next top-level comma, or undefined at the statement end. */
function nextDeclaratorStart(tokens: readonly LintToken[], from: number): number | undefined {
  let depth = 0;
  for (let cursor = from; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    if (token === undefined || token.kind !== 'punct') continue;
    const step = declaratorStep(token.text, depth);
    if (step === 'end') return undefined;
    if (step === 'next') return cursor + 1;
    if (step === undefined) continue;
    if (step < 0) return undefined;
    depth = step;
  }
  return undefined;
}

/** What one punctuation token does to a declaration's nesting depth. */
function declaratorStep(text: string, depth: number): number | 'end' | 'next' | undefined {
  if (text === '(' || text === '[' || text === '{') return depth + 1;
  if (text === ')' || text === ']' || text === '}') return depth - 1;
  if (depth > 0) return undefined;
  if (text === ';') return 'end';
  if (text === ',') return 'next';
  return undefined;
}

function matchingGroupEnd(tokens: readonly LintToken[], openIndex: number): number | undefined {
  const open = tokens[openIndex]?.text;
  const close = closingBracket(open);
  if (open === undefined || close === undefined) return undefined;
  let depth = 0;
  for (let cursor = openIndex; cursor < tokens.length; cursor += 1) {
    const text = tokens[cursor]?.text;
    if (text === open) depth += 1;
    else if (text === close) {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return undefined;
}

function closingBracket(open: string | undefined): string | undefined {
  if (open === '{') return '}';
  if (open === '[') return ']';
  return undefined;
}

function collectImportBindings(
  tokens: readonly LintToken[],
  index: number,
  names: Set<string>,
): void {
  // A dynamic import binds nothing.
  if (isPunct(tokens[index + 1], '(')) return;
  for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    if (token === undefined) return;
    if (token.kind === 'literal' || isPunct(token, ';')) return;
    if (token.kind === 'word' && token.text !== 'from' && token.text !== 'as') {
      names.add(token.text);
    }
  }
}

function nodeImportIssue(tokens: readonly LintToken[]): PtcCodeLintIssue | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isWord(tokens[index], 'import')) continue;
    if (isImportPropertyOrDeclaration(tokens, index)) continue;
    const specifier = importSpecifierAt(tokens, index);
    if (specifier === undefined || !specifier.startsWith('node:')) continue;
    return { rule: 'unsupported_node_import', message: nodeImportMessage(specifier) };
  }
  return undefined;
}

function isImportPropertyOrDeclaration(tokens: readonly LintToken[], index: number): boolean {
  const previous = tokens[index - 1];
  if (isPunct(previous, '.') || isPunct(previous, '?.')) return true;
  return isWord(previous, 'function');
}

function importSpecifierAt(tokens: readonly LintToken[], index: number): string | undefined {
  const next = tokens[index + 1];
  if (next === undefined) return undefined;
  if (isPunct(next, '(')) return tokenValue(tokens[index + 2]);
  if (next.kind === 'literal') return next.value;
  return staticImportSpecifier(tokens, index + 1);
}

function staticImportSpecifier(
  tokens: readonly LintToken[],
  from: number,
): string | undefined {
  for (let cursor = from; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    if (token === undefined) return undefined;
    if (isWord(token, 'from')) return tokenValue(tokens[cursor + 1]);
    if (token.kind === 'word') continue;
    if (token.kind === 'punct' && IMPORT_CLAUSE_PUNCT.has(token.text)) continue;
    return undefined;
  }
  return undefined;
}

function nodeImportMessage(specifier: string): string {
  return `run_code does not support Node built-in module "${specifier}". Use tools.read / tools.write / tools.edit / tools.glob / tools.grep for file operations, or run a node/python script via await tools.bash({ command: ... }).`;
}

interface MemberAccess {
  readonly name: string;
  /** Index of the token after the member. */
  readonly after: number;
}

function directOnlyToolIssue(
  tokens: readonly LintToken[],
  bindings: ReadonlySet<string>,
  names: readonly string[] | undefined,
): PtcCodeLintIssue | undefined {
  if (names === undefined || names.length === 0) return undefined;
  if (bindings.has('tools')) return undefined;
  const wanted = new Set(names);
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isWord(tokens[index], 'tools')) continue;
    const name = directOnlyCallAt(tokens, index, wanted);
    if (name === undefined) continue;
    return { rule: 'direct_only_tool', message: directOnlyToolMessage(name) };
  }
  return undefined;
}

/** The direct-only tool this `tools` token calls, or undefined. */
function directOnlyCallAt(
  tokens: readonly LintToken[],
  index: number,
  wanted: ReadonlySet<string>,
): string | undefined {
  if (isPunct(tokens[index - 1], '.') || isPunct(tokens[index - 1], '?.')) return undefined;
  const access = memberAccessAfter(tokens, index);
  if (access === undefined || !wanted.has(access.name)) return undefined;
  return isCallStart(tokens, access.after) ? access.name : undefined;
}

function memberAccessAfter(
  tokens: readonly LintToken[],
  index: number,
): MemberAccess | undefined {
  return dotAccess(tokens, index) ?? bracketAccess(tokens, index);
}

function dotAccess(tokens: readonly LintToken[], index: number): MemberAccess | undefined {
  const accessor = tokens[index + 1];
  if (!isPunct(accessor, '.') && !isPunct(accessor, '?.')) return undefined;
  const member = tokens[index + 2];
  if (member === undefined || member.kind !== 'word') return undefined;
  return { name: member.text, after: index + 3 };
}

function bracketAccess(tokens: readonly LintToken[], index: number): MemberAccess | undefined {
  let cursor = index + 1;
  if (isPunct(tokens[cursor], '?.')) cursor += 1;
  if (!isPunct(tokens[cursor], '[')) return undefined;
  const key = tokenValue(tokens[cursor + 1]);
  if (key === undefined || !isPunct(tokens[cursor + 2], ']')) return undefined;
  return { name: key, after: cursor + 3 };
}

/** A member read is a call only when a call parenthesis follows it at once. */
function isCallStart(tokens: readonly LintToken[], cursor: number): boolean {
  if (isPunct(tokens[cursor], '(')) return true;
  return isPunct(tokens[cursor], '?.') && isPunct(tokens[cursor + 1], '(');
}

/** The same wording the guest throws at run time (quickjs-runtime.ts). */
function directOnlyToolMessage(name: string): string {
  return `${name} 只能直接调用，不能在 run_code 里调用。Call ${name} as a top-level tool call outside run_code.`;
}

function unsupportedGlobalIssue(
  tokens: readonly LintToken[],
  bindings: ReadonlySet<string>,
): PtcCodeLintIssue | undefined {
  const state: ScanState = { pendingClass: false, groups: [] };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token.kind === 'punct') {
      trackPunctuation(token, tokens[index - 1], state);
      continue;
    }
    if (token.kind !== 'word') continue;
    if (isWord(token, 'class')) state.pendingClass = true;
    if (!UNSUPPORTED_GLOBALS.has(token.text) || bindings.has(token.text)) continue;
    if (isExemptGlobalUse(tokens, index, state)) continue;
    return { rule: 'unsupported_global', message: unsupportedGlobalMessage(token.text) };
  }
  return undefined;
}

function trackPunctuation(
  token: LintToken,
  previous: LintToken | undefined,
  state: ScanState,
): void {
  if (token.text === '(' || token.text === '[' || token.text === '{') {
    state.groups.push(openingGroupKind(token.text, previous, state));
    return;
  }
  if (token.text === ')' || token.text === ']' || token.text === '}') state.groups.pop();
}

function openingGroupKind(
  text: string,
  previous: LintToken | undefined,
  state: ScanState,
): GroupKind {
  if (text === '(') return 'paren';
  if (text === '[') return 'array';
  if (state.pendingClass) {
    state.pendingClass = false;
    return 'class';
  }
  if (previous === undefined) return 'block';
  if (previous.kind === 'punct' && OBJECT_BRACE_PUNCT.has(previous.text)) return 'object';
  if (previous.kind === 'word' && OBJECT_BRACE_WORD.has(previous.text)) return 'object';
  return 'block';
}

function isExemptGlobalUse(
  tokens: readonly LintToken[],
  index: number,
  state: ScanState,
): boolean {
  if (isPropertyAccessOrTypeof(tokens, index)) return true;
  if (isPropertyKey(tokens, index, state)) return true;
  return isMemberDefinitionName(tokens, index, state);
}

function isPropertyAccessOrTypeof(tokens: readonly LintToken[], index: number): boolean {
  const previous = tokens[index - 1];
  if (previous === undefined) return false;
  if (previous.kind === 'punct') return previous.text === '.' || previous.text === '?.';
  return previous.kind === 'word' && previous.text === 'typeof';
}

/**
 * An identifier between `{` or `,` and `:` inside an object literal is a
 * property key, never a reference to a global. The colon that ends an outer
 * ternary can only come after the literal's closing brace, so the enclosing
 * group decides this — a ternary around the literal never changes it.
 */
function isPropertyKey(
  tokens: readonly LintToken[],
  index: number,
  state: ScanState,
): boolean {
  if (state.groups.at(-1) !== 'object') return false;
  if (!isPunct(tokens[index + 1], ':')) return false;
  const previous = tokens[index - 1];
  return isPunct(previous, '{') || isPunct(previous, ',');
}

function isMemberDefinitionName(
  tokens: readonly LintToken[],
  index: number,
  state: ScanState,
): boolean {
  if (!isPunct(tokens[index + 1], '(')) return false;
  const enclosing = state.groups.at(-1);
  if (enclosing !== 'object' && enclosing !== 'class') return false;
  const previous = tokens[index - 1];
  if (previous === undefined) return false;
  if (previous.kind === 'word') return MEMBER_MODIFIER_WORDS.has(previous.text);
  return previous.kind === 'punct' && MEMBER_PREVIOUS_PUNCT.has(previous.text);
}

function unsupportedGlobalMessage(name: string): string {
  if (WEB_GLOBALS.has(name)) {
    return `"${name}" is not available in the run_code sandbox. Use await tools.web_fetch({ url }) for HTTP requests, or parse URL strings with standard string/RegExp methods.`;
  }
  if (TIMER_GLOBALS.has(name)) {
    return `"${name}" is not available in the run_code sandbox; timers and sleep loops are unsupported. Use await tools.task_output({ task_id, wait_ms }) to wait on a background task, or return now and check in a later turn.`;
  }
  return `"${name}" is not available in the run_code sandbox (no Node, Buffer, Web encoding, structuredClone, or Intl globals). Use parameterized tools (tools.read / tools.write / tools.edit) or run a node/python command via await tools.bash({ command: ... }).`;
}
