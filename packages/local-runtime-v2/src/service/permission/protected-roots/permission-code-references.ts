import type { Protects } from './canonical-paths.js';
import { WINDOWS_ROOTED } from './powershell-write-targets.js';
import { unwrapLocalFileUris } from './remote-and-export-filter.js';

/** How a protected directory can be spelled in program text, and what of it is protected. */
export interface DirectoryNames {
  /** The directory as written: resolved and canonical. */
  readonly spellings: readonly string[];
  /** The canonical directory that protects() is called with. */
  readonly root: string;
  readonly homeDir: string;
  readonly protects: Protects;
  /** Directories in it the command literally cd's into, which relative paths start from. */
  readonly workingDirectories?: readonly string[];
}

const SEPARATOR = /[\\/]+/.source;
/** Path segments after a name, up to a quote, a space or a code delimiter. */
const CONTINUATION = /((?:[\\/]+[^\\/\s'"\x60,;|&<>()]*)*)/.source;
const NOT_PATH_AFTER = /(?![\w.-])/.source;
const HOME_PREFIX =
  /(?:~|\$HOME|\$\{HOME\}|\$env:HOME|\$env:USERPROFILE|\$\{env:USERPROFILE\}|%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%)/
    .source;

/** Code that builds a path from the home directory, as in join(homedir(), '.minimax'). */
const HOME_EXPRESSION =
  /\b(?:homedir|expanduser|gethomedir)\s*\(|(?:Path|Dir)\.home\b|\$HOME\b|\$\{HOME\}|USERPROFILE|GetFolderPath\s*\(|getenv\s*\(\s*['"]HOME|(?:process\.env|os\.environ(?:\.get)?|ENV)\s*(?:\.\s*HOME\b|[[(]\s*['"]HOME['"])/i;

const POWERSHELL_SYNTAX_HINT_RE =
  /\$env:|\b(?:Join-Path|Set-Content|Add-Content|Out-File|Clear-Content|Copy-Item|Move-Item|Rename-Item|Remove-Item|Get-ChildItem|Set-Location|Push-Location)\b|\[(?:System\.)?IO\.(?:Path|File|Directory)\]::/i;

const QUOTED_CODE_LITERAL_RE = /(['"])([^'"\n]*)\1/g;
const MIXED_QUOTE_CODE_LITERAL_RE = /"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'/g;
const BACKTICK_CODE_LITERAL_RE = /`((?:\\.|[^`\\\n])*)`/g;
const INTERPOLATED_HOME_TOKEN_RE = /^[$#]?\{([^}]+)\}$/;
const LEADING_TRIVIA_RE = /^(?:\s+|\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*)+/;
const JOINED_OPERATOR_RE =
  /^(?:(?<concat>,?\s*[\])]\s*(?:\+\s*[[(]?|\.concat\s*\(\s*\[?))|(?<comma>,(?:\s*(?:\.\.\.|\*)\s*[[(]?)?)|(?<plus>\+)|(?<slash>\/(?![/*])))/i;
const LEADING_PREFIX_BEFORE_QUOTE_RE = /^(?<prefix>[rbfu]{1,2})?(?=['"`])/i;
const RAW_PREFIX_BEFORE_QUOTE_RE = /(?:^|[^\w$])([rbfu]{1,2})$/i;
const KEYWORD_ARG_START_RE = /^[A-Za-z_]\w*\s*=(?!=)/;
const BRACED_NUMERIC_ESCAPE_RE = /\\[ux]\{[0-9a-fA-F]{1,6}\}/;
const ENCODED_PATH_SEPARATOR_RE =
  /\\(?:x2f|x5c|x\{0*(?:2f|5c)\}|u002f|u005c|u\{0*(?:2f|5c)\}|U000000(?:2f|5c)|0?57|134)/i;
const HEX_OR_UNICODE_ESCAPE_RE =
  /^\\(?:x\{([0-9a-fA-F]{1,6})\}|x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/;
const OCTAL_ESCAPE_RE = /^\\([0-3][0-7]{0,2}|[4-7][0-7]?)/;
const PATH_JOIN_CALLEE_RE = /(?:^|[^\w$])(?:join|joinpath|resolve|combine|Path)\s*$/i;
const CLOSING_BRACKETS: ReadonlySet<string> = new Set([')', ']', '}']);
const SIMPLE_CODE_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};

type TruncatedTailMode = 'none' | 'segment' | 'inline-plus';
type EnclosingCommaContext = 'path-call' | 'sequence' | 'object' | 'other';

interface CodePathReference {
  /** Literal path segments after the directory; none for the directory itself. */
  readonly segments: string[];
  /** Built from the home directory in code rather than written as a path. */
  readonly joined: boolean;
}

interface LiteralPiece {
  readonly text: string;
  readonly raw: boolean;
}

interface CollectedJoinedPieces {
  readonly pieces: readonly LiteralPiece[];
  readonly snapshotFirstPiece: boolean;
  readonly truncatedMode: TruncatedTailMode;
  readonly consumedEnd: number;
}

interface DecodedCodeToken {
  readonly text: string;
  readonly complete: boolean;
}

export function isPlainFileSegment(segment: string): boolean {
  return !/[*?[]/.test(segment) && /\.[^.]+$/.test(segment);
}

/** Segments up to the first one only the shell or the program expands; a glob segment ends them. */
export function literalSegments(continuation: string): string[] {
  const segments: string[] = [];
  for (const segment of continuation.split(/[\\/]+/)) {
    if (!segment) continue;
    if (/[$%\x60{}]/.test(segment)) break;
    segments.push(segment);
    if (/[*?[]/.test(segment)) break;
  }
  return segments;
}

/** Every name of the directory in the text, with the literal segments after it. */
export function extractProtectedReferences(
  rawText: string,
  names: DirectoryNames,
  options?: { readonly powershell?: boolean },
): CodePathReference[] {
  const text = unwrapLocalFileUris(rawText);
  const winRoot = WINDOWS_ROOTED.test(names.root);
  const powershell =
    options?.powershell === true || (winRoot && POWERSHELL_SYNTAX_HINT_RE.test(text));
  const found: CodePathReference[] = [];
  for (const spelling of names.spellings) {
    const absolute = new RegExp(absolutePattern(spelling) + NOT_PATH_AFTER + CONTINUATION, 'gi');
    for (const match of text.matchAll(absolute)) {
      pushContinuationReferences(found, text, match, { winRoot, powershell });
    }
    const relative = homeRelative(spelling, names.homeDir);
    if (!relative) continue;
    const body = relative.map(escapeRegExp).join(SEPARATOR);
    const home = new RegExp(
      /(?<![\w$%{}:-])/.source + HOME_PREFIX + SEPARATOR + body + NOT_PATH_AFTER + CONTINUATION,
      'gi',
    );
    for (const match of text.matchAll(home)) {
      pushContinuationReferences(found, text, match, { winRoot, powershell });
    }
    if (HOME_EXPRESSION.test(text)) {
      for (const segments of joinedFromHome(text, relative, { winRoot, powershell })) {
        found.push({ segments, joined: true });
      }
    }
  }
  return found;
}

function pushContinuationReferences(
  found: CodePathReference[],
  sourceText: string,
  match: RegExpExecArray,
  env: { readonly winRoot: boolean; readonly powershell: boolean },
): void {
  const fullMatch = match[0];
  const rawContinuation = match[1] ?? '';
  const nextChar = sourceText[(match.index ?? 0) + fullMatch.length] ?? '';
  const continuation = env.powershell
    ? rawContinuation
    : stripTrailingQuoteEscapeBackslash(rawContinuation, nextChar);
  const hasBracedEscape = !env.powershell && BRACED_NUMERIC_ESCAPE_RE.test(continuation);
  if (!hasBracedEscape) {
    found.push({ segments: literalSegments(continuation), joined: false });
  }
  const rootPrefix = fullMatch.slice(0, fullMatch.length - rawContinuation.length);
  if (shouldDecodeDirectContinuation(continuation, rootPrefix, hasBracedEscape, env)) {
    found.push({
      segments: decodeCodeStringContinuationSegments(continuation, env.winRoot),
      joined: false,
    });
  }
}

function shouldDecodeDirectContinuation(
  continuation: string,
  rootPrefix: string,
  hasBracedEscape: boolean,
  env: { readonly winRoot: boolean; readonly powershell: boolean },
): boolean {
  if (env.powershell || !continuation.includes('\\')) return false;
  return !env.winRoot || rootPrefix.includes('\\\\') || rootPrefix.includes('/') || hasBracedEscape;
}

function stripTrailingQuoteEscapeBackslash(continuation: string, nextChar: string): string {
  if (nextChar !== '"' && nextChar !== "'" && nextChar !== '`') return continuation;
  let trailingBackslashes = 0;
  for (let i = continuation.length - 1; i >= 0 && continuation[i] === '\\'; i -= 1) {
    trailingBackslashes += 1;
  }
  return trailingBackslashes % 2 === 1 ? continuation.slice(0, -1) : continuation;
}

/** The directory spelled as an absolute path, with either separator. */
function absolutePattern(spelling: string): string {
  const tokens = spelling.split(/[\\/]+/);
  const body = tokens.filter(Boolean).map(escapeRegExp).join(SEPARATOR);
  return /^[A-Za-z]:$/.test(tokens[0] ?? '')
    ? /(?<![\w.-])/.source + body
    : /(?<![\w.~$%}:-])/.source + SEPARATOR + body;
}

/** The directory's segments below the home directory, compared without regard to case. */
function homeRelative(spelling: string, homeDir: string): string[] | undefined {
  const target = splitPathTokens(spelling);
  const home = splitPathTokens(homeDir);
  if (home.length === 0 || target.length <= home.length) return undefined;
  return startsWithRelative(target, home) ? target.slice(home.length) : undefined;
}

interface JoinedMatchScope {
  readonly relative: readonly string[];
  readonly winRoot: boolean;
  readonly powershell: boolean;
  readonly allowRawPrefix: boolean;
}

/** Quoted literals that start with the directory's name, as in join(homedir(), '.minimax', 'v2'). */
function joinedFromHome(
  text: string,
  relative: readonly string[],
  env: { readonly winRoot: boolean; readonly powershell: boolean },
): string[][] {
  const found: string[][] = [];
  const patterns: ReadonlyArray<readonly [RegExp, boolean]> = [
    [QUOTED_CODE_LITERAL_RE, true],
    [MIXED_QUOTE_CODE_LITERAL_RE, true],
    [BACKTICK_CODE_LITERAL_RE, false],
  ];
  for (const [pattern, allowRawPrefix] of patterns) {
    let skipUntil = -1;
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      if (start < skipUntil) continue;
      const end = collectJoinedReferencesAtMatch(found, text, match, {
        relative,
        winRoot: env.winRoot,
        powershell: env.powershell,
        allowRawPrefix,
      });
      if (end > skipUntil) skipUntil = end;
    }
  }
  return found;
}

function collectJoinedReferencesAtMatch(
  found: string[][],
  text: string,
  match: RegExpExecArray,
  scope: JoinedMatchScope,
): number {
  const firstPiece = readFirstLiteralPiece(text, match, scope);
  const rawFirstSplit = splitPathTokens(firstPiece.text);
  const firstTokens = stripLeadingHomeInterpolation(rawFirstSplit);
  const rawFirstMatches = startsWithRelative(firstTokens, scope.relative);
  if (
    !rawFirstMatches &&
    (firstPiece.raw ||
      !firstLiteralCouldMatchDecoded(firstPiece.text, scope.relative, scope.winRoot))
  ) {
    return -1;
  }
  const leadOffset = rawFirstSplit.length - firstTokens.length;
  const collected = collectJoinedPieces(text, match, firstPiece, {
    relative: scope.relative,
    leadOffset,
    powershell: scope.powershell,
  });
  const hasBracedNumericEscape = collected.pieces.some(
    (p) => !p.raw && BRACED_NUMERIC_ESCAPE_RE.test(p.text),
  );
  if (rawFirstMatches && !hasBracedNumericEscape) {
    appendRawJoinedReferences(found, firstTokens, collected, scope);
  }
  if (shouldDecodeJoinedLiterals(collected.pieces, scope.winRoot)) {
    appendDecodedJoinedReferences(found, collected, scope.relative, scope.winRoot);
  }
  return collected.consumedEnd;
}

function readFirstLiteralPiece(
  text: string,
  match: RegExpExecArray,
  scope: { readonly allowRawPrefix: boolean; readonly powershell: boolean },
): LiteralPiece {
  const content = readFirstMatchContent(match);
  if (scope.powershell) return { text: content, raw: true };
  if (!scope.allowRawPrefix) return { text: content, raw: false };
  const start = match.index ?? 0;
  const before = text.slice(Math.max(0, start - 3), start);
  const prefix = RAW_PREFIX_BEFORE_QUOTE_RE.exec(before)?.[1] ?? '';
  return { text: content, raw: /r/i.test(prefix) };
}

function readFirstMatchContent(match: RegExpExecArray): string {
  if (match.length === 3 && (match[1] === "'" || match[1] === '"')) {
    return match[2] ?? '';
  }
  return match[1] ?? match[2] ?? '';
}

function appendRawJoinedReferences(
  found: string[][],
  firstTokens: readonly string[],
  collected: CollectedJoinedPieces,
  scope: { readonly relative: readonly string[]; readonly winRoot: boolean },
): void {
  const firstSubTokens = firstTokens.slice(scope.relative.length);
  if (collected.snapshotFirstPiece) {
    const snap = buildSegmentsWithTruncation(firstSubTokens, scope.winRoot, false, 'none')[0];
    if (snap && isStandaloneListFileCandidate(snap)) found.push(snap);
  }
  const tailTokens = [...firstSubTokens];
  for (let i = 1; i < collected.pieces.length; i += 1) {
    const piece = collected.pieces[i];
    if (piece) tailTokens.push(...splitPathTokens(piece.text));
  }
  found.push(
    ...buildSegmentsWithTruncation(tailTokens, scope.winRoot, false, collected.truncatedMode),
  );
}

function isStandaloneListFileCandidate(segments: readonly string[]): boolean {
  const last = segments.at(-1);
  if (!last || !isPlainFileSegment(last)) return false;
  return !(segments.length === 2 && segments[0]?.toLowerCase() === 'sessions');
}

function stripLeadingHomeInterpolation(tokens: readonly string[]): readonly string[] {
  const first = tokens[0] ?? '';
  const expr = INTERPOLATED_HOME_TOKEN_RE.exec(first)?.[1];
  return expr && HOME_EXPRESSION.test(expr) ? tokens.slice(1) : tokens;
}

function splitPathTokens(value: string): string[] {
  return value.split(/[\\/]+/).filter(Boolean);
}

function firstLiteralCouldMatchDecoded(
  firstRaw: string,
  relative: readonly string[],
  winRoot: boolean,
): boolean {
  if (!firstRaw.includes('\\')) return false;
  const decoded = decodeCodeStringPartial(firstRaw, winRoot);
  const tokens = stripLeadingHomeInterpolation(decoded.text.split(/\/+/).filter(Boolean));
  return startsWithRelative(tokens, relative);
}

function classifyEnclosingCommaContext(beforeFirst: string): EnclosingCommaContext {
  const windowStart = Math.max(0, beforeFirst.length - 512);
  let depth = 0;
  for (let i = beforeFirst.length - 1; i >= windowStart; i -= 1) {
    const ch = beforeFirst.charAt(i);
    if (CLOSING_BRACKETS.has(ch)) {
      depth += 1;
    } else if (ch === '[') {
      if (depth === 0) return 'sequence';
      depth -= 1;
    } else if (ch === '{') {
      if (depth === 0) return 'object';
      depth -= 1;
    } else if (ch === '(') {
      if (depth === 0) return classifyOpenParen(beforeFirst.slice(0, i));
      depth -= 1;
    }
  }
  return 'other';
}

function classifyOpenParen(beforeParen: string): EnclosingCommaContext {
  if (!/[A-Za-z0-9_$]\s*$/.test(beforeParen)) return 'sequence';
  return PATH_JOIN_CALLEE_RE.test(beforeParen) ? 'path-call' : 'other';
}

function shouldStopAtOuterComma(commaContext: EnclosingCommaContext, beforeMatch: string): boolean {
  if (commaContext === 'object') return true;
  const withoutPrefix = beforeMatch.replace(/(?:^|(?<=[^\w$]))[rbfu]{1,2}$/i, '');
  if (/:\s*$/.test(withoutPrefix)) return true;
  if (commaContext !== 'other') return false;
  return /[+/]\s*$/.test(withoutPrefix) && !/(?:''|"")\s*[+/]\s*$/.test(withoutPrefix);
}

interface ContinuationScanState {
  readonly text: string;
  readonly pieces: LiteralPiece[];
  readonly relative: readonly string[];
  readonly commaContext: EnclosingCommaContext;
  readonly powershell: boolean;
  readonly stopOnOuterComma: boolean;
  readonly firstHasSubpath: boolean;
  readonly firstHasFileCandidate: boolean;
  readonly precededByComma: boolean;
  snapshotFirstPiece: boolean;
  truncatedMode: TruncatedTailMode;
  consumedEnd: number;
}

function firstPieceCouldStandAlone(
  firstPiece: LiteralPiece,
  commaContext: EnclosingCommaContext,
  minSubTokenCount: number,
): boolean {
  if (commaContext === 'path-call' || commaContext === 'object') return false;
  const firstSplit = splitPathTokens(firstPiece.text);
  if (firstSplit.length <= minSubTokenCount) return false;
  return (
    (firstSplit.at(-1) ?? '').includes('.') || (!firstPiece.raw && firstPiece.text.includes('\\'))
  );
}

function collectJoinedPieces(
  text: string,
  firstMatch: RegExpExecArray,
  firstPiece: LiteralPiece,
  cfg: {
    readonly relative: readonly string[];
    readonly leadOffset: number;
    readonly powershell: boolean;
  },
): CollectedJoinedPieces {
  const matchStart = firstMatch.index ?? 0;
  const beforeWindow = text.slice(Math.max(0, matchStart - 512), matchStart);
  const commaContext = classifyEnclosingCommaContext(beforeWindow);
  const minSubTokenCount = cfg.relative.length + cfg.leadOffset;
  const withoutPrefix = beforeWindow.replace(/(?:^|(?<=[^\w$]))[rbfu]{1,2}$/i, '');
  const state: ContinuationScanState = {
    text,
    pieces: [firstPiece],
    relative: cfg.relative,
    commaContext,
    powershell: cfg.powershell,
    stopOnOuterComma: shouldStopAtOuterComma(commaContext, beforeWindow),
    firstHasSubpath: splitPathTokens(firstPiece.text).length > minSubTokenCount,
    firstHasFileCandidate: firstPieceCouldStandAlone(firstPiece, commaContext, minSubTokenCount),
    precededByComma: /,\s*$/.test(withoutPrefix),
    snapshotFirstPiece: false,
    truncatedMode: 'none',
    consumedEnd: matchStart + firstMatch[0].length,
  };
  let cursor = state.consumedEnd;
  for (;;) {
    const step = tryReadNextJoinedStep(cursor, state);
    if (!step.continueScan) break;
    cursor = step.nextCursor;
  }
  return {
    pieces: state.pieces,
    snapshotFirstPiece: state.snapshotFirstPiece,
    truncatedMode: state.truncatedMode,
    consumedEnd: state.consumedEnd,
  };
}

function skipTriviaCount(text: string, fromIndex: number): number {
  const m = LEADING_TRIVIA_RE.exec(text.slice(fromIndex));
  return m ? m[0].length : 0;
}

interface ParsedLeadingLiteral {
  readonly content: string;
  readonly raw: boolean;
  readonly consumedLength: number;
}

function readLeadingStringLiteral(
  source: string,
  powershell: boolean,
): ParsedLeadingLiteral | undefined {
  const prefixMatch = LEADING_PREFIX_BEFORE_QUOTE_RE.exec(source);
  if (!prefixMatch) return undefined;
  const prefix = prefixMatch.groups?.prefix ?? '';
  const quoteIdx = prefix.length;
  const quote = source.charAt(quoteIdx);
  const raw = powershell || (quote !== '`' && /r/i.test(prefix));
  const allowBackslashEscape = !raw && quote !== "'";
  const endIdx = findClosingQuoteIndex(source, quoteIdx + 1, quote, allowBackslashEscape);
  if (endIdx < 0) return undefined;
  return {
    content: source.slice(quoteIdx + 1, endIdx),
    raw,
    consumedLength: endIdx + 1,
  };
}

function findClosingQuoteIndex(
  source: string,
  startIdx: number,
  quote: string,
  allowBackslashEscape: boolean,
): number {
  for (let i = startIdx; i < source.length; i += 1) {
    const ch = source.charAt(i);
    if (ch === '\n') return -1;
    if (allowBackslashEscape && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function tryReadNextJoinedStep(
  cursor: number,
  state: ContinuationScanState,
): { readonly continueScan: boolean; readonly nextCursor: number } {
  const slice = state.text.slice(cursor);
  const spaceLen = /^[ \t]+/.exec(slice)?.[0].length ?? 0;
  const opStart = cursor + skipTriviaCount(state.text, cursor);
  const opMatch = JOINED_OPERATOR_RE.exec(state.text.slice(opStart));
  if (opMatch) {
    return handleExplicitOperatorStep(opStart, opMatch, state);
  }
  if (spaceLen === 0) return { continueScan: false, nextCursor: cursor };
  const spaceEnd = cursor + spaceLen;
  const lit = readLeadingStringLiteral(state.text.slice(spaceEnd), state.powershell);
  if (!lit) return { continueScan: false, nextCursor: cursor };
  return appendMatchedLiteral(spaceEnd, lit, false, state);
}

function handleExplicitOperatorStep(
  opStart: number,
  opMatch: RegExpExecArray,
  state: ContinuationScanState,
): { readonly continueScan: boolean; readonly nextCursor: number } {
  const viaComma = opMatch.groups?.comma !== undefined;
  if (viaComma && state.stopOnOuterComma) {
    return { continueScan: false, nextCursor: opStart };
  }
  const afterOp = opStart + opMatch[0].length;
  const litStart = afterOp + skipTriviaCount(state.text, afterOp);
  const lit = readLeadingStringLiteral(state.text.slice(litStart), state.powershell);
  if (lit) {
    return appendMatchedLiteral(litStart, lit, viaComma, state);
  }
  state.truncatedMode = classifyUnresolvedOperatorTail(state.text.slice(litStart), opMatch, state);
  return { continueScan: false, nextCursor: litStart };
}

function appendMatchedLiteral(
  litStart: number,
  lit: ParsedLeadingLiteral,
  viaComma: boolean,
  state: ContinuationScanState,
): { readonly continueScan: boolean; readonly nextCursor: number } {
  const pieceTokens = splitPathTokens(lit.content);
  if (viaComma && startsWithRelative(pieceTokens, state.relative)) {
    return { continueScan: false, nextCursor: litStart };
  }
  if (viaComma && state.pieces.length === 1 && state.firstHasFileCandidate) {
    state.snapshotFirstPiece = true;
  }
  state.pieces.push({ text: lit.content, raw: lit.raw });
  const nextCursor = litStart + lit.consumedLength;
  state.consumedEnd = nextCursor;
  return { continueScan: true, nextCursor };
}

function classifyUnresolvedOperatorTail(
  afterTrivia: string,
  opMatch: RegExpExecArray,
  state: ContinuationScanState,
): TruncatedTailMode {
  if (!afterTrivia) return 'none';
  if (opMatch.groups?.plus !== undefined) return classifyPlusOperatorTail(state);
  if (opMatch.groups?.slash !== undefined) return 'segment';
  if (opMatch.groups?.comma !== undefined) return classifyCommaOperatorTail(afterTrivia, state);
  return 'none';
}

function classifyPlusOperatorTail(state: ContinuationScanState): TruncatedTailMode {
  if (
    state.pieces.length === 1 &&
    !state.firstHasSubpath &&
    state.commaContext === 'other' &&
    state.precededByComma
  ) {
    return 'none';
  }
  const lastPiece = state.pieces.at(-1)?.text ?? '';
  return /[\\/]$/.test(lastPiece) ? 'segment' : 'inline-plus';
}

function classifyCommaOperatorTail(
  afterTrivia: string,
  state: ContinuationScanState,
): TruncatedTailMode {
  if (/^[)\]}]/.test(afterTrivia) || KEYWORD_ARG_START_RE.test(afterTrivia)) return 'none';
  if (state.pieces.length === 1 && state.firstHasFileCandidate) {
    state.snapshotFirstPiece = true;
  }
  return state.commaContext === 'path-call' ? 'segment' : 'none';
}

function shouldDecodeJoinedLiterals(pieces: readonly LiteralPiece[], winRoot: boolean): boolean {
  const nonRawWithSlash = pieces.filter((piece) => !piece.raw && piece.text.includes('\\'));
  if (nonRawWithSlash.length === 0) return false;
  if (!winRoot || pieces.length > 1) return true;
  const first = pieces[0]?.text ?? '';
  return (
    first.includes('\\\\') ||
    first.includes('/') ||
    ENCODED_PATH_SEPARATOR_RE.test(first) ||
    BRACED_NUMERIC_ESCAPE_RE.test(first)
  );
}

function appendDecodedJoinedReferences(
  found: string[][],
  collected: CollectedJoinedPieces,
  relative: readonly string[],
  winRoot: boolean,
): void {
  const firstPiece = collected.pieces[0];
  if (collected.snapshotFirstPiece && firstPiece) {
    const snap = decodeJoinedFromHomeSegments([firstPiece], relative, winRoot, 'none')?.[0];
    if (snap && isStandaloneListFileCandidate(snap)) {
      found.push(snap);
    }
  }
  const decodedCandidates = decodeJoinedFromHomeSegments(
    collected.pieces,
    relative,
    winRoot,
    collected.truncatedMode,
  );
  if (decodedCandidates) found.push(...decodedCandidates);
}

function decodeJoinedFromHomeSegments(
  pieces: readonly LiteralPiece[],
  relative: readonly string[],
  winRoot: boolean,
  truncatedMode: TruncatedTailMode,
): string[][] | undefined {
  const rawTokens: string[] = [];
  let truncatedByMalformedEscape = false;
  for (const piece of pieces) {
    const decoded = decodeLiteralPiece(piece, winRoot);
    rawTokens.push(...decoded.text.split(/\/+/).filter(Boolean));
    if (!decoded.complete) {
      const stripped = stripLeadingHomeInterpolation(rawTokens);
      if (!startsWithRelative(stripped, relative)) return undefined;
      truncatedByMalformedEscape = true;
      break;
    }
  }
  const decodedTokens = stripLeadingHomeInterpolation(rawTokens);
  if (!startsWithRelative(decodedTokens, relative)) return undefined;
  const effectiveMode: TruncatedTailMode = truncatedByMalformedEscape ? 'segment' : truncatedMode;
  return buildSegmentsWithTruncation(
    decodedTokens.slice(relative.length),
    winRoot,
    true,
    effectiveMode,
  );
}

function decodeLiteralPiece(piece: LiteralPiece, winRoot: boolean): DecodedCodeToken {
  if (piece.raw) {
    return {
      text: winRoot ? piece.text.replaceAll('\\', '/') : piece.text,
      complete: true,
    };
  }
  return decodeCodeStringPartial(piece.text, winRoot);
}

function buildSegmentsWithTruncation(
  tailTokens: readonly string[],
  winRoot: boolean,
  normalizeDecoded: boolean,
  truncatedMode: TruncatedTailMode,
): string[][] {
  const segments: string[] = [];
  let stoppedAtGlob = false;
  for (const rawSeg of tailTokens) {
    if (!rawSeg) continue;
    const dynIdx = rawSeg.search(/(?:[$%\x60{}]|#(?=\{))/);
    if (dynIdx >= 0) {
      segments.push(interpolatedWildcardSegment(rawSeg, dynIdx, winRoot, normalizeDecoded));
      stoppedAtGlob = true;
      break;
    }
    const seg = normalizeDecoded ? normalizeDecodedSegment(rawSeg, winRoot) : rawSeg;
    if (!seg) continue;
    segments.push(seg);
    if (/[*?[]/.test(seg)) {
      stoppedAtGlob = true;
      break;
    }
  }
  return applyTailTruncationMode(segments, stoppedAtGlob, truncatedMode);
}

function interpolatedWildcardSegment(
  rawSeg: string,
  dynIdx: number,
  winRoot: boolean,
  normalizeDecoded: boolean,
): string {
  if (dynIdx === 0) return '*';
  const rawPrefix = rawSeg.slice(0, dynIdx);
  const prefix = normalizeDecoded ? normalizeDecodedSegment(rawPrefix, winRoot) : rawPrefix;
  return prefix ? `${prefix}*` : '*';
}

function applyTailTruncationMode(
  segments: readonly string[],
  stoppedAtGlob: boolean,
  truncatedMode: TruncatedTailMode,
): string[][] {
  if (stoppedAtGlob || truncatedMode === 'none') return [[...segments]];
  if (truncatedMode === 'inline-plus' && segments.length > 0) {
    const last = segments.at(-1) ?? '';
    return [
      [...segments.slice(0, -1), `${last}*`],
      [...segments, '*'],
    ];
  }
  return [[...segments, '*']];
}

function startsWithRelative(tokens: readonly string[], relative: readonly string[]): boolean {
  return (
    tokens.length >= relative.length &&
    relative.every((token, index) => token.toLowerCase() === tokens[index]?.toLowerCase())
  );
}

function decodeCodeStringContinuationSegments(raw: string, winRoot: boolean): string[] {
  const decoded = decodeCodeStringPartial(raw, winRoot);
  const mode: TruncatedTailMode = decoded.complete ? 'none' : 'segment';
  const candidates = buildSegmentsWithTruncation(decoded.text.split(/\/+/), winRoot, true, mode);
  const first = candidates[0] ?? [];
  if (!decoded.complete && first.length === 1 && first[0] === '*') return [];
  return first;
}

function decodeCodeStringPartial(raw: string, winRoot: boolean): DecodedCodeToken {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== '\\') {
      out += raw[i];
      continue;
    }
    const escaped = readCodeStringEscape(raw, i, winRoot);
    if (!escaped) return { text: out, complete: false };
    out += escaped.char;
    i = escaped.nextIndex - 1;
  }
  return { text: out, complete: true };
}

function readCodeStringEscape(
  raw: string,
  slashIndex: number,
  winRoot: boolean,
): { readonly char: string; readonly nextIndex: number } | undefined {
  const next = raw[slashIndex + 1];
  if (isMalformedSimpleEscape(raw, slashIndex, next)) return undefined;
  if (next === '\\') return { char: winRoot ? '/' : '\\', nextIndex: slashIndex + 2 };
  const control = SIMPLE_CODE_ESCAPES[next];
  if (control !== undefined) return { char: control, nextIndex: slashIndex + 2 };
  return readNumericOrLiteralEscape(raw, slashIndex, next, winRoot);
}

function isMalformedSimpleEscape(
  raw: string,
  slashIndex: number,
  next: string | undefined,
): next is undefined {
  return next === undefined || (next === 'N' && raw[slashIndex + 2] === '{');
}

function readNumericOrLiteralEscape(
  raw: string,
  slashIndex: number,
  next: string,
  winRoot: boolean,
): { readonly char: string; readonly nextIndex: number } | undefined {
  if (next === 'x' || next === 'u' || next === 'U') {
    return readHexOrUnicodeEscape(raw, slashIndex, winRoot);
  }
  if (next >= '0' && next <= '7') return readOctalEscape(raw, slashIndex, winRoot);
  return { char: next, nextIndex: slashIndex + 2 };
}

function readHexOrUnicodeEscape(
  raw: string,
  slashIndex: number,
  winRoot: boolean,
): { readonly char: string; readonly nextIndex: number } | undefined {
  const match = HEX_OR_UNICODE_ESCAPE_RE.exec(raw.slice(slashIndex));
  const hex = match?.slice(1).find(Boolean);
  if (!match || !hex) return undefined;
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint <= 0 || codePoint > 0x10ffff) return undefined;
  const ch = String.fromCodePoint(codePoint);
  return { char: winRoot && ch === '\\' ? '/' : ch, nextIndex: slashIndex + match[0].length };
}

function readOctalEscape(
  raw: string,
  slashIndex: number,
  winRoot: boolean,
): { readonly char: string; readonly nextIndex: number } | undefined {
  const match = OCTAL_ESCAPE_RE.exec(raw.slice(slashIndex));
  if (!match?.[1]) return undefined;
  const codePoint = Number.parseInt(match[1], 8);
  if (codePoint <= 0) return undefined;
  const ch = String.fromCodePoint(codePoint);
  return { char: winRoot && ch === '\\' ? '/' : ch, nextIndex: slashIndex + match[0].length };
}

function normalizeDecodedSegment(rawSeg: string, winRoot: boolean): string {
  if (!winRoot) return rawSeg;
  const withoutAds = rawSeg.split(':')[0] ?? rawSeg;
  return withoutAds === '.' || withoutAds === '..' ? withoutAds : withoutAds.replace(/[. ]+$/, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}
