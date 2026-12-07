// Limit local work on very long tool results. Clipped fields only show their prefix.
const MAX_SCREEN_CHARS = 1_000_000;
const JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

function normalizeRefusedText(text: string): string {
  return text.replace(/\s+/g, '');
}

export type RefusedCopyMatcher = (text: string, visibleLength?: number) => boolean;

/** Match a whole refusal, with whitespace changed or with up to two layers of JSON escaping. */
export function createRefusedCopyMatcher(
  refusals: readonly string[],
): RefusedCopyMatcher | undefined {
  if (refusals.length === 0) return undefined;
  const normalized = refusals.map(normalizeRefusedText);
  return (text, visibleLength = text.length) => hasRefusedCopy(text, visibleLength, normalized);
}

function hasRefusedCopy(text: string, visibleLength: number, refusals: readonly string[]): boolean {
  if (!visibleLength) return false;
  if (text.length <= MAX_SCREEN_CHARS || visibleLength < text.length) {
    return matches(text.slice(0, MAX_SCREEN_CHARS), visibleLength, refusals);
  }
  const half = MAX_SCREEN_CHARS / 2;
  return matches(text.slice(0, half), half, refusals) || matches(text.slice(-half), half, refusals);
}

function matches(text: string, visibleLength: number, refusals: readonly string[]): boolean {
  let candidate = text;
  let prefixLength = visibleLength;
  for (let depth = 0; depth <= 2; depth += 1) {
    const output = normalizeRefusedText(candidate);
    const visible =
      prefixLength >= candidate.length
        ? output.length
        : normalizeRefusedText(candidate.slice(0, prefixLength)).length;
    if (
      refusals.some((refusal) => {
        const start = refusal ? output.indexOf(refusal) : -1;
        return start >= 0 && start < visible;
      })
    ) {
      return true;
    }
    if (depth === 2) break;
    let decodedVisible = prefixLength;
    const decoded = candidate.replace(
      /\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g,
      (escape, code: string, at: number) => {
        const shown = Math.min(escape.length, prefixLength - at);
        if (shown > 0) decodedVisible -= shown - 1;
        return code.length === 5
          ? String.fromCharCode(parseInt(code.slice(1), 16))
          : JSON_ESCAPES[code]!;
      },
    );
    if (decoded === candidate) break;
    candidate = decoded;
    prefixLength = decodedVisible;
  }
  return false;
}
