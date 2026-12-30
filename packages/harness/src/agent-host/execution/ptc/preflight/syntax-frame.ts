/**
 * The outer text of a program QuickJS could not compile: the engine's own
 * message, the source lines around the position it names, and at most one
 * sentence that says what to change. It only ever reads the program.
 */

import { scanJsSegments } from './js-segments.js';

const POSITION = /run_code\.js:(\d+)(?::(\d+))?/u;
const LINE_BREAK = /\r\n|[\n\r]/u;
const MAX_LINE_CHARS = 120;

const TRIPLE_QUOTE = /'''|"""/u;
const BACKTICK = /`|\bString\.raw\b/u;
const UNCLOSED_STRING = /unexpected end of string|unterminated/iu;
// What QuickJS 0.31 says for the TypeScript syntax a model tends to write:
// `const a: string = "x"` and `const items: string[] = []` are "missing
// initializer for const variable", a typed parameter is "expecting ','", a
// typed `let` or a type alias is "expecting ';'", and an enum names itself.
const ENUM_KEYWORD = /unsupported keyword:\s*enum\b/iu;
const MISSING_TOKEN =
  /expecting ';'|expecting ','|expecting '\)'|expecting '\('|unexpected token|missing initializer for const variable/iu;
const TYPESCRIPT_ANNOTATION =
  /\binterface\s+[A-Z_$]|\btype\s+[A-Z_$][\w$]*\s*=|\benum\s+[A-Z_$]|:\s*(?:readonly\s+)?(?:string|number|boolean|unknown|any|void|never|Record|Array|Promise|Readonly)\b|\bas\s+(?:const|string|number|boolean|unknown|any|[A-Z][\w$]*)\b/u;

const INPUTS_TRIPLE_QUOTE_HINT =
  "Hint: JavaScript does not have Python triple-quoted strings. Put multi-line text in run_code's top-level inputs object and read inputs.<key> in code.";
const NO_INPUTS_TRIPLE_QUOTE_HINT =
  'Hint: JavaScript does not have Python triple-quoted strings; use template literals or JSON strings instead.';
const INPUTS_QUOTE_HINT = `Hint: JavaScript single- and double-quoted strings cannot span lines, and template literals close at the first unescaped backtick. Put multi-line text or commands with quotes/backticks/\${...} in run_code's top-level inputs object and read inputs.<key> in code.`;
const NO_INPUTS_QUOTE_HINT =
  'Hint: JavaScript single- and double-quoted strings cannot span lines, and template literals close at the first unescaped backtick.';
const TYPESCRIPT_HINT =
  'Hint: run_code executes plain JavaScript, not TypeScript; remove TypeScript type annotations.';

/** What the source frame and the hint are read from. */
interface ErrorWindow {
  readonly message: string;
  /** The whole program, so a hint can tell a template literal that closed from one that did not. */
  readonly rawCode: string;
  readonly lines: readonly string[];
  /** The 1-based line the frame points at. */
  readonly line: number;
  readonly first: number;
  readonly last: number;
  readonly hasInputs: boolean;
}

/** Which directed hint the outer text carries; `none` when nothing was recognisable. */
export type PtcSyntaxHintKind = 'none' | 'triple_quote' | 'quote_backtick' | 'typescript';

/**
 * One parse of a compile error: the outer text plus what the `ptc run_code
 * finished` line and `ptc_syntax_error_total` read, so a caller never parses
 * the message twice.
 */
export interface PtcSyntaxErrorDetail {
  /** The engine message, the source frame and at most one hint; the message alone without a frame. */
  readonly text: string;
  /** Whether a source frame was rendered: the message named a line inside the program. */
  readonly frameShown: boolean;
  readonly hint: PtcSyntaxHintKind;
}

/**
 * Adds the source frame and the hint to `message`, or returns `message`
 * unchanged when it names no position in the program, with what the text was
 * built from.
 */
export function formatPtcSyntaxErrorDetail(
  message: string,
  rawCode: string,
  options?: { readonly hasInputs?: boolean },
): PtcSyntaxErrorDetail {
  const position = POSITION.exec(message);
  const reported = position === null ? Number.NaN : Number(position[1]);
  const lines = rawCode.split(LINE_BREAK);
  if (!Number.isInteger(reported) || reported < 1 || reported > lines.length + 1)
    return { text: message, frameShown: false, hint: 'none' };
  // The runner compiles `(async () => {\n<code>\n})().then(__ptcEncodeResult)`, so a program
  // that ends inside an unclosed token is named on the line after the last one the model
  // wrote: frame that last line, and leave the column out, it counts into the wrapper.
  const atEndOfInput = reported === lines.length + 1;
  const line = atEndOfInput ? lines.length : reported;
  const window: ErrorWindow = {
    message,
    rawCode,
    lines,
    line,
    first: Math.max(1, line - 2),
    last: Math.min(lines.length, line + 1),
    hasInputs: options?.hasInputs !== false,
  };
  const parts = [message, ...frameLines(window, atEndOfInput ? undefined : columnOf(position))];
  const hint = hintFor(window);
  if (hint !== undefined) parts.push(hint.text);
  return { text: parts.join('\n'), frameShown: true, hint: hint?.kind ?? 'none' };
}

function columnOf(position: RegExpExecArray | null): number | undefined {
  if (position === null) return undefined;
  const column = Number(position[2]);
  return Number.isInteger(column) ? column : undefined;
}

function frameLines(window: ErrorWindow, column: number | undefined): readonly string[] {
  const { lines, line, first, last } = window;
  const gutter = String(last).length;
  const frame: string[] = [];
  for (let number = first; number <= last; number += 1) {
    const shown = shownLine(lines[number - 1] ?? '');
    frame.push(`${number === line ? '> ' : '  '}${String(number).padStart(gutter)} | ${shown}`);
    const caret = number === line ? caretLine(shown, column, gutter) : undefined;
    if (caret !== undefined) frame.push(caret);
  }
  return frame;
}

/** A line as it is shown: at most `MAX_LINE_CHARS` characters, then an ellipsis. */
function shownLine(text: string): string {
  if (text.length <= MAX_LINE_CHARS) return text;
  return `${text.slice(0, MAX_LINE_CHARS)}…`;
}

/** The `^` under the column, or undefined when the column is not on screen. */
function caretLine(shown: string, column: number | undefined, gutter: number): string | undefined {
  if (column === undefined || !Number.isInteger(column)) return undefined;
  if (column < 1 || column > shown.length) return undefined;
  const prefix = shown.slice(0, column - 1);
  const pad = prefix.replace(/[^\t]/gu, ' ');
  return `${' '.repeat(2 + gutter)} | ${pad}^`;
}

/** The hint sentence and the category it belongs to; undefined when nothing is recognisable. */
function hintFor(
  window: ErrorWindow,
): { readonly kind: PtcSyntaxHintKind; readonly text: string } | undefined {
  const { message, lines, line, first, last, hasInputs } = window;
  // QuickJS names the keyword it does not support; that is the whole story.
  if (ENUM_KEYWORD.test(message)) return { kind: 'typescript', text: TYPESCRIPT_HINT };
  const shown = lines.slice(first - 1, last).join('\n');
  if (TRIPLE_QUOTE.test(shown)) {
    return {
      kind: 'triple_quote',
      text: hasInputs ? INPUTS_TRIPLE_QUOTE_HINT : NO_INPUTS_TRIPLE_QUOTE_HINT,
    };
  }
  const quoteText = hasInputs ? INPUTS_QUOTE_HINT : NO_INPUTS_QUOTE_HINT;
  if (UNCLOSED_STRING.test(message)) return { kind: 'quote_backtick', text: quoteText };
  const errorLine = lines[line - 1] ?? '';
  // A TypeScript annotation on the line the engine named is the whole cause, so it
  // outranks any backtick: a template literal that closed before this line cannot
  // explain the error, and answering "quote" would send the model away from it.
  if (MISSING_TOKEN.test(message) && TYPESCRIPT_ANNOTATION.test(errorLine)) {
    return { kind: 'typescript', text: TYPESCRIPT_HINT };
  }
  if (hasBrokenBacktick(window)) return { kind: 'quote_backtick', text: quoteText };
  return undefined;
}

/**
 * Whether a backtick in the program can be what the engine choked on: one on the
 * error line itself (a markdown fence or a `String.raw` written inside a template
 * literal closes it early), or one before it that leaves the program lexically
 * open. A template literal that already closed says nothing about a later line,
 * so `scanJsSegments` must still find an unterminated literal before a backtick
 * that merely appears earlier may take the hint away from a plain syntax error.
 */
function hasBrokenBacktick(window: ErrorWindow): boolean {
  const { rawCode, lines, line } = window;
  const errorLine = lines[line - 1] ?? '';
  if (BACKTICK.test(errorLine)) return true;
  const before = lines.slice(0, line).join('\n');
  if (!BACKTICK.test(before)) return false;
  return scanJsSegments(before).unterminated || scanJsSegments(rawCode).unterminated;
}
