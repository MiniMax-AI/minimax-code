export function shellTokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: string | undefined;
  let escaped = false;

  const flush = (): void => {
    if (current.length > 0) tokens.push(current);
    current = '';
  };

  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      const continuationLength = shellContinuationLength(input, index);
      if (continuationLength > 0) {
        index += continuationLength;
        continue;
      }
      escaped = true;
      continue;
    }
    if (isShellQuoteBoundary(ch, quote)) {
      quote = quote ? undefined : ch;
      continue;
    }
    if (isShellWhitespace(ch) && !quote) {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

function shellContinuationLength(input: string, index: number): number {
  if (input[index + 1] === '\n') return 1;
  return input[index + 1] === '\r' && input[index + 2] === '\n' ? 2 : 0;
}

function isShellQuoteBoundary(ch: string, quote: string | undefined): boolean {
  return (ch === "'" || ch === '"') && (!quote || quote === ch);
}

function isShellWhitespace(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code === 32 || (code >= 9 && code <= 13);
}
