/**
 * Zero-dependency JavaScript lexical segmentation, shared by the tool-name
 * alias rewriter and the pre-execution lint. It never parses: it only decides,
 * for each stretch of a program, whether it is executable code or a literal
 * (string, template static text, comment, RegExp literal), so a caller reads
 * identifiers and punctuation without ever reading the text inside a literal.
 *
 * A template interpolation stays executable: the text between an interpolation
 * opener and its closing brace is emitted as code segments, so an expression
 * written inside one is read like any other.
 */

/** Which literal a non-code segment holds. */
type JsNonCodeKind = 'string' | 'template' | 'line-comment' | 'block-comment' | 'regex';

export interface JsSegment {
  readonly kind: 'code' | 'non-code';
  /** `code` for executable text; otherwise which literal the segment holds. */
  readonly literal: 'code' | JsNonCodeKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface JsSegmentScanResult {
  readonly segments: readonly JsSegment[];
  /**
   * True when the program ends inside a string, a block comment, a template
   * literal or an interpolation. Such a program does not lex, so a caller that
   * would rather let the engine report the exact position must not act on what
   * it read here.
   */
  readonly unterminated: boolean;
}

/** Where one literal starts and ends, and whether the program lexes past it. */
interface LiteralSpan {
  /** The literal starts here; anything before it in the token stays code. */
  readonly literalStart: number;
  readonly end: number;
  readonly literal: JsNonCodeKind;
  readonly unterminated: boolean;
}

type ParenKind = 'for' | 'stmt' | 'expr';

interface LexerState {
  readonly templateExprBraces: number[];
  readonly parenKinds: ParenKind[];
  prevCodeTail: string;
}

/** The two characters that open a template interpolation. */
const INTERPOLATION_OPEN = `\${`;

/**
 * One token of the scan, closed forms first so an unterminated alternative can
 * only win where the closed one cannot match. A backtick is written \x60
 * because a raw one is not a legal identity escape in unicode mode.
 */
const HEAD_TOKEN = new RegExp(
  [
    String.raw`(?<string>'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*")`,
    String.raw`(?<openString>'(?:\\[\s\S]|[^'\\\n])*(?:\n|$)|"(?:\\[\s\S]|[^"\\\n])*(?:\n|$))`,
    String.raw`(?<lineComment>//[^\n]*)`,
    String.raw`(?<blockComment>/\*[\s\S]*?\*/)`,
    String.raw`(?<openBlockComment>/\*[\s\S]*$)`,
    String.raw`(?<templateHead>\x60(?:\\[\s\S]|[^\x60\\$]|\$(?!\{))*(?:\x60|\$\{))`,
    String.raw`(?<openTemplateHead>\x60(?:\\[\s\S]|[^\x60\\$]|\$(?!\{))*$)`,
    String.raw`(?<bracket>[(){}])`,
    String.raw`(?<slash>/(?![/*]))`,
  ].join('|'),
  'gu',
);

/** The static text of a template literal after a closed interpolation. */
const TEMPLATE_TAIL = /(?:\\[\s\S]|[^\x60\\$]|\$(?!\{))*(?:\x60|\$\{)/y;
const REGEX_BODY = /(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[dgimsuvy]*/y;
const REGEX_PREFIX_KEYWORD =
  /(?<![\w$.])(?:return|throw|case|delete|void|typeof|instanceof|in|new|yield|await)$/u;
const FOR_HEADER_KEYWORD = /(?<![\w$.])for(?:\s+await)?$/u;
const STMT_HEADER_KEYWORD = /(?<![\w$.])(?:if|while|with)$/u;
const FOR_OF_PREFIX = /(?<!\b(?:const|let|var)\s)(?<![\w$.])of$/u;

/**
 * Splits `code` into ordered segments. Concatenating every segment's text
 * returns the program byte for byte, so a caller may rewrite the code segments
 * and keep every literal as it is.
 */
export function scanJsSegments(code: string): JsSegmentScanResult {
  const segments: JsSegment[] = [];
  const state: LexerState = { templateExprBraces: [], parenKinds: [], prevCodeTail: '' };
  let unterminated = false;
  let codeStart = 0;
  HEAD_TOKEN.lastIndex = 0;

  while (HEAD_TOKEN.lastIndex < code.length) {
    const match = HEAD_TOKEN.exec(code);
    if (!match) break;
    const tokenStart = match.index;
    const codeChunk = code.slice(codeStart, tokenStart);
    const trimmed = codeChunk.trimEnd();
    if (trimmed.length > 0) state.prevCodeTail = trimmed.slice(-24);
    const span = advanceToken(code, match, state);
    if (span === undefined) continue;
    pushCode(segments, code, codeStart, span.literalStart);
    segments.push({
      kind: 'non-code',
      literal: span.literal,
      start: span.literalStart,
      end: span.end,
      text: code.slice(span.literalStart, span.end),
    });
    if (span.unterminated) unterminated = true;
    codeStart = span.end;
    HEAD_TOKEN.lastIndex = span.end;
  }
  pushCode(segments, code, codeStart, code.length);
  if (state.templateExprBraces.length > 0) unterminated = true;
  return { segments, unterminated };
}

function pushCode(segments: JsSegment[], code: string, start: number, end: number): void {
  if (end <= start) return;
  segments.push({ kind: 'code', literal: 'code', start, end, text: code.slice(start, end) });
}

function advanceToken(
  code: string,
  match: RegExpExecArray,
  state: LexerState,
): LiteralSpan | undefined {
  const tokenStart = match.index;
  const token = match[0] ?? '';
  const groups = match.groups ?? {};
  if (groups.bracket !== undefined) return advanceBracketToken(code, tokenStart, token, state);
  if (groups.slash !== undefined) return scanRegexLiteral(code, tokenStart, state);
  return literalSpan(tokenStart, token, groups, state);
}

function literalSpan(
  tokenStart: number,
  token: string,
  groups: Readonly<Record<string, string | undefined>>,
  state: LexerState,
): LiteralSpan {
  const end = tokenStart + token.length;
  if (groups.templateHead !== undefined) return openTemplateHead(tokenStart, token, state);
  if (groups.openTemplateHead !== undefined) {
    return { literalStart: tokenStart, end, literal: 'template', unterminated: true };
  }
  if (groups.string !== undefined) {
    state.prevCodeTail = '"';
    return { literalStart: tokenStart, end, literal: 'string', unterminated: false };
  }
  if (groups.openString !== undefined) {
    return { literalStart: tokenStart, end, literal: 'string', unterminated: true };
  }
  if (groups.lineComment !== undefined) {
    return { literalStart: tokenStart, end, literal: 'line-comment', unterminated: false };
  }
  if (groups.blockComment !== undefined) {
    return { literalStart: tokenStart, end, literal: 'block-comment', unterminated: false };
  }
  return { literalStart: tokenStart, end, literal: 'block-comment', unterminated: true };
}

function openTemplateHead(tokenStart: number, token: string, state: LexerState): LiteralSpan {
  if (token.endsWith(INTERPOLATION_OPEN)) {
    state.templateExprBraces.push(1);
    state.prevCodeTail = INTERPOLATION_OPEN;
  } else {
    state.prevCodeTail = '"';
  }
  return {
    literalStart: tokenStart,
    end: tokenStart + token.length,
    literal: 'template',
    unterminated: false,
  };
}

function advanceBracketToken(
  code: string,
  tokenStart: number,
  token: string,
  state: LexerState,
): LiteralSpan | undefined {
  if (token === '(' || token === ')') return recordParenToken(token, state);
  if (token === '}') return closeTemplateExprBrace(code, tokenStart, state);
  const top = state.templateExprBraces.length - 1;
  if (top >= 0) state.templateExprBraces[top] = (state.templateExprBraces[top] ?? 0) + 1;
  return undefined;
}

function recordParenToken(token: string, state: LexerState): undefined {
  if (token === '(') {
    let kind: ParenKind = 'expr';
    if (FOR_HEADER_KEYWORD.test(state.prevCodeTail)) kind = 'for';
    else if (STMT_HEADER_KEYWORD.test(state.prevCodeTail)) kind = 'stmt';
    state.parenKinds.push(kind);
    state.prevCodeTail = '(';
    return undefined;
  }
  const closed = state.parenKinds.pop();
  state.prevCodeTail = closed === 'for' || closed === 'stmt' ? 'if()' : ')';
  return undefined;
}

function scanRegexLiteral(
  code: string,
  slashIndex: number,
  state: LexerState,
): LiteralSpan | undefined {
  if (!canStartRegexLiteral(state.prevCodeTail, state.parenKinds.at(-1) === 'for')) {
    return undefined;
  }
  REGEX_BODY.lastIndex = slashIndex + 1;
  if (!REGEX_BODY.exec(code)) return undefined;
  state.prevCodeTail = '/';
  return {
    literalStart: slashIndex,
    end: REGEX_BODY.lastIndex,
    literal: 'regex',
    unterminated: false,
  };
}

function canStartRegexLiteral(prev: string, inForHeader: boolean): boolean {
  if (prev.length === 0 || prev === 'if()' || prev.endsWith('=>')) return true;
  if (prev.endsWith('++') || prev.endsWith('--')) return false;
  if (inForHeader && FOR_OF_PREFIX.test(prev)) return true;
  return /[([{},;:?!=+*%&|^~<>]$/u.test(prev) || REGEX_PREFIX_KEYWORD.test(prev);
}

/**
 * The brace that closes an interpolation stays code, so what follows it can be
 * read as code too; the template text after it is a literal again.
 */
function closeTemplateExprBrace(
  code: string,
  tokenStart: number,
  state: LexerState,
): LiteralSpan | undefined {
  const top = state.templateExprBraces.length - 1;
  if (top < 0) return undefined;
  const remaining = (state.templateExprBraces[top] ?? 1) - 1;
  if (remaining > 0) {
    state.templateExprBraces[top] = remaining;
    return undefined;
  }
  state.templateExprBraces.pop();
  TEMPLATE_TAIL.lastIndex = tokenStart + 1;
  const tail = TEMPLATE_TAIL.exec(code);
  if (!tail) {
    return {
      literalStart: tokenStart + 1,
      end: code.length,
      literal: 'template',
      unterminated: true,
    };
  }
  if (tail[0].endsWith(INTERPOLATION_OPEN)) {
    state.templateExprBraces.push(1);
    state.prevCodeTail = INTERPOLATION_OPEN;
  } else {
    state.prevCodeTail = '"';
  }
  return {
    literalStart: tokenStart + 1,
    end: TEMPLATE_TAIL.lastIndex,
    literal: 'template',
    unterminated: false,
  };
}
