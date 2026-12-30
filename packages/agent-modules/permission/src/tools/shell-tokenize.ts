/**
 * Shell tokenisation primitive used by the bash permission gate and the
 * classifier. Extracted to a dedicated module so both consumers
 * import from the same source — required because the classifier
 * already imports the SAFE first-word set + destructive-kill helper from
 * `bash-permission.ts` would create a circular reference if `shellTokenize`
 * were re-imported in the other direction.
 *
 * Splits an input shell command string into individual arguments,
 * correctly handling single quotes, double quotes, and backslash escaping.
 * Returns unquoted values (e.g. `"my file"` → `my file`).
 *
 * Notes for callers:
 *   - This tokeniser does NOT evaluate command substitution (`$(...)`,
 *     backticks), parameter expansion (`$VAR`), or glob expansion. The
 *     literal text of those constructs is preserved as a token.
 *   - Unquoted backslash escapes the following character. Inside double
 *     quotes it only escapes $, backtick, double quote, backslash or newline.
 *   - Single quotes preserve everything inside literally, including
 *     backslashes and double quotes (no escape processing).
 *   - Double quotes preserve backslashes before other characters literally.
 */
import {
  readBashExpansion,
  isShellCommentStart,
  findShellCommentLineEnd,
} from './bash-expansion.js';

export interface ShellToken {
  value: string;
  start: number;
  end: number;
  quoted: boolean;
  pathSyntax?: { dynamic: boolean; glob: boolean; expandHome: boolean };
}

export function shellTokenize(input: string): string[] {
  return shellTokenizeWithMetadata(input).map((token) => token.value);
}

/** Sentinel containing `$` so redirect/path gates fail closed on unresolvable ANSI-C escapes. */
export const UNRESOLVABLE_ANSI_C_ESCAPE_SENTINEL = '$UNRESOLVABLE_ANSI_C$';

/**
 * Decode one complete Bash `$'...'` ANSI-C escape sequence starting at `backslashIndex`.
 * Supports standard single-char escapes, `\xHH`, octal `\nnn`, `\uHHHH`, and `\UHHHHHHHH`.
 * Returns `undefined` when the sequence is malformed, unrecognized, a `\cX` control
 * escape, or decodes to a NUL byte (`\0`, `\x00`, `\u0000`) that would truncate C paths.
 */
export function consumeAnsiCEscape(
  input: string,
  backslashIndex: number,
): { readonly value: string; readonly nextIndex: number } | undefined {
  const i = backslashIndex + 1;
  if (i >= input.length) return undefined;
  const ch = input[i]!;
  switch (ch) {
    case 'a':
      return { value: '\x07', nextIndex: i + 1 };
    case 'b':
      return { value: '\b', nextIndex: i + 1 };
    case 'e':
    case 'E':
      return { value: '\x1b', nextIndex: i + 1 };
    case 'f':
      return { value: '\f', nextIndex: i + 1 };
    case 'n':
      return { value: '\n', nextIndex: i + 1 };
    case 'r':
      return { value: '\r', nextIndex: i + 1 };
    case 't':
      return { value: '\t', nextIndex: i + 1 };
    case 'v':
      return { value: '\v', nextIndex: i + 1 };
    case '\\':
    case "'":
    case '"':
    case '?':
      return { value: ch, nextIndex: i + 1 };
    case 'x': {
      const hex = input.slice(i + 1, i + 3).match(/^[0-9A-Fa-f]{1,2}/)?.[0];
      if (!hex) return undefined;
      const code = Number.parseInt(hex, 16);
      if (code === 0) return undefined;
      return { value: String.fromCharCode(code), nextIndex: i + 1 + hex.length };
    }
    case 'u':
    case 'U': {
      const maxDigits = ch === 'u' ? 4 : 8;
      const hex = input
        .slice(i + 1, i + 1 + maxDigits)
        .match(new RegExp(`^[0-9A-Fa-f]{1,${maxDigits}}`))?.[0];
      if (!hex) return undefined;
      const cp = Number.parseInt(hex, 16);
      if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
      return { value: String.fromCodePoint(cp), nextIndex: i + 1 + hex.length };
    }
    default: {
      if (ch >= '0' && ch <= '7') {
        const oct = input.slice(i, i + 3).match(/^[0-7]{1,3}/)?.[0];
        if (!oct) return undefined;
        const code = Number.parseInt(oct, 8) & 0xff;
        if (code === 0) return undefined;
        return { value: String.fromCharCode(code), nextIndex: i + oct.length };
      }
      return undefined;
    }
  }
}

/** True when `input` leaves a single, double, ANSI-C `$'...'` quote or trailing `\` unclosed. */
export function hasUnclosedShellQuote(input: string): boolean {
  let inSingleQuote = false;
  let inAnsiSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;
  let previousExpansionEnd = -1;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (
      !escaped &&
      !inAnsiSingleQuote &&
      isShellCommentStart(input, i, inSingleQuote, inDoubleQuote, previousExpansionEnd)
    ) {
      i = findShellCommentLineEnd(input, i);
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inAnsiSingleQuote) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === "'") {
        inAnsiSingleQuote = false;
      }
      continue;
    }
    if (ch === '\\' && !inSingleQuote) {
      const next = input[i + 1];
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && input[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (inDoubleQuote && next !== undefined && !['$', '`', '"', '\\'].includes(next)) {
        continue;
      }
      escaped = true;
      continue;
    }
    const expansion = !inSingleQuote && readBashExpansion(input, i, !inDoubleQuote);
    if (expansion) {
      if (expansion.malformed) return true;
      previousExpansionEnd = expansion.end;
      i = expansion.end - 1;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote && ch === '$' && input[i + 1] === "'") {
      inAnsiSingleQuote = true;
      i += 1;
      continue;
    }
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
  }
  return inSingleQuote || inAnsiSingleQuote || inDoubleQuote || escaped;
}

export function shellTokenizeWithMetadata(input: string, includePathSyntax = false): ShellToken[] {
  const tokens: ShellToken[] = [];
  let current = '';
  let currentStart: number | undefined;
  let currentQuoted = false;
  let inSingleQuote = false;
  let inAnsiSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;
  let previousExpansionEnd = -1;
  let dynamic = false;
  let glob = false;

  const startCurrent = (index: number): void => {
    currentStart ??= index;
  };

  const flushCurrent = (end: number): void => {
    if (current.length > 0) {
      tokens.push({
        value: current,
        start: currentStart ?? end,
        end,
        quoted: currentQuoted,
        ...(includePathSyntax
          ? {
              pathSyntax: {
                dynamic,
                glob,
                expandHome:
                  input[currentStart ?? end] === '~' &&
                  (input[(currentStart ?? end) + 1] === '/' || (currentStart ?? end) + 1 === end),
              },
            }
          : {}),
      });
    }
    current = '';
    currentStart = undefined;
    currentQuoted = false;
    dynamic = false;
    glob = false;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;

    // Comments cannot leak quote state into following commands.
    if (
      !escaped &&
      !inAnsiSingleQuote &&
      isShellCommentStart(input, i, inSingleQuote, inDoubleQuote, previousExpansionEnd)
    ) {
      flushCurrent(i);
      i = findShellCommentLineEnd(input, i);
      continue;
    }

    if (escaped) {
      startCurrent(i - 1);
      current += ch;
      currentQuoted = true;
      escaped = false;
      continue;
    }

    if (inAnsiSingleQuote) {
      if (ch === '\\') {
        const decoded = consumeAnsiCEscape(input, i);
        if (decoded) {
          current += decoded.value;
          i = decoded.nextIndex - 1;
        } else {
          // Keep unresolvable escape sequence uncollapsed so static path gates fail closed.
          dynamic = true;
          current += UNRESOLVABLE_ANSI_C_ESCAPE_SENTINEL;
          if (i + 1 < input.length) i += 1;
        }
      } else if (ch === "'") {
        inAnsiSingleQuote = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\' && !inSingleQuote) {
      const next = input[i + 1];
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && input[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (inDoubleQuote && next !== undefined && !['$', '`', '"', '\\'].includes(next)) {
        startCurrent(i);
        current += ch;
        continue;
      }
      startCurrent(i);
      currentQuoted = true;
      escaped = true;
      continue;
    }

    const expansion = !inSingleQuote && readBashExpansion(input, i, !inDoubleQuote);
    if (expansion) {
      startCurrent(i);
      current += input.slice(i, expansion.end);
      dynamic = true;
      previousExpansionEnd = expansion.end;
      i = expansion.end - 1;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && ch === '$' && input[i + 1] === "'") {
      startCurrent(i);
      currentQuoted = true;
      dynamic = true;
      inAnsiSingleQuote = true;
      i += 1;
      continue;
    }

    if (ch === "'" && !inDoubleQuote) {
      startCurrent(i);
      currentQuoted = true;
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (ch === '"' && !inSingleQuote) {
      startCurrent(i);
      currentQuoted = true;
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (isShellWhitespace(ch) && !inSingleQuote && !inDoubleQuote) {
      flushCurrent(i);
      continue;
    }

    startCurrent(i);
    if (!inSingleQuote && (ch === '$' || ch === '`')) dynamic = true;
    if (!inSingleQuote && !inDoubleQuote && /[*?[]/.test(ch)) glob = true;
    current += ch;
  }

  flushCurrent(input.length);

  return tokens;
}

function isShellWhitespace(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code === 32 || (code >= 9 && code <= 13);
}
