/** One indexed token and its UTF-16 range in the source text. */
export interface SearchToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/**
 * The part of `Intl.Segmenter` the tokenizer uses; tests replace it.
 * @internal Exported only for focused tests.
 */
export interface WordSegmenter {
  segment(text: string): Iterable<{
    readonly segment: string;
    readonly index: number;
    readonly isWordLike?: boolean;
  }>;
}

export interface SearchTokenizer {
  /** Stored with every document; a change rebuilds the index in the background. */
  readonly version: string;
  /** False when the platform cannot split Chinese into words: only the single-character column is used. */
  readonly segmentsWords: boolean;
  /** Word-level tokens; empty when {@link segmentsWords} is false. */
  words(text: string): SearchToken[];
  /** Every CJK character on its own, other letter and digit runs whole. */
  chars(text: string): SearchToken[];
}

/** Bump when tokenizing or the indexed document text changes: the index is rebuilt. */
const TOKENIZER_FORMAT = 'v2';
const PROBE_TEXT = '我在南京市工作';
const TOKEN_RUN = /[\p{L}\p{N}\p{M}]+/gu;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HAN_WORD = /^\p{Script=Han}{2,}$/u;

function isCjkCharacter(character: string): boolean {
  return CJK.test(character);
}

function createIntlSegmenter(): WordSegmenter | undefined {
  if (typeof Intl.Segmenter !== 'function') return undefined;
  return new Intl.Segmenter('zh', { granularity: 'word' });
}

/**
 * Detects at construction whether the segmenter really splits Chinese into words.
 * Packaged builds without full ICU data split it into single characters; those fall
 * back to the single-character column only (spec 15.4).
 * @internal Exported only for focused tests.
 */
export function createSearchTokenizer(
  createSegmenter: () => WordSegmenter | undefined = createIntlSegmenter,
  icuVersion: string = process.versions.icu ?? 'unknown',
): SearchTokenizer {
  const segmenter = probeSegmenter(createSegmenter);
  const words = segmenter ? `icu-${icuVersion}` : 'none';
  return {
    version: `${TOKENIZER_FORMAT};words=${words};chars=1`,
    segmentsWords: segmenter !== undefined,
    words: (text) => (segmenter ? wordTokens(segmenter, text) : []),
    chars: charTokens,
  };
}

let defaultTokenizer: SearchTokenizer | undefined;

/** Process-wide tokenizer; the platform check runs once. */
export function defaultSearchTokenizer(): SearchTokenizer {
  defaultTokenizer ??= createSearchTokenizer();
  return defaultTokenizer;
}

function probeSegmenter(create: () => WordSegmenter | undefined): WordSegmenter | undefined {
  try {
    const segmenter = create();
    if (!segmenter) return undefined;
    for (const { segment } of segmenter.segment(PROBE_TEXT)) {
      if (HAN_WORD.test(segment)) return segmenter;
    }
  } catch {
    // An unusable segmenter is the same as a missing one.
  }
  return undefined;
}

function wordTokens(segmenter: WordSegmenter, text: string): SearchToken[] {
  const tokens: SearchToken[] = [];
  for (const { segment, index, isWordLike } of segmenter.segment(text)) {
    if (isWordLike === false) continue;
    for (const match of segment.matchAll(TOKEN_RUN)) {
      const start = index + (match.index ?? 0);
      tokens.push({ text: match[0].toLowerCase(), start, end: start + match[0].length });
    }
  }
  return tokens;
}

function charTokens(text: string): SearchToken[] {
  const tokens: SearchToken[] = [];
  for (const match of text.matchAll(TOKEN_RUN)) {
    splitRun(match[0], match.index ?? 0, tokens);
  }
  return tokens;
}

/** Splits one letter/digit run: CJK characters one by one, the rest as whole runs. */
function splitRun(run: string, offset: number, tokens: SearchToken[]): void {
  let pending = -1;
  let position = 0;
  const flush = (end: number) => {
    if (pending < 0) return;
    tokens.push({
      text: run.slice(pending, end).toLowerCase(),
      start: offset + pending,
      end: offset + end,
    });
    pending = -1;
  };
  for (const character of run) {
    if (isCjkCharacter(character)) {
      flush(position);
      tokens.push({
        text: character,
        start: offset + position,
        end: offset + position + character.length,
      });
    } else if (pending < 0) {
      pending = position;
    }
    position += character.length;
  }
  flush(position);
}
