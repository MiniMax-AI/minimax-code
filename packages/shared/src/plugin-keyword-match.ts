/**
 * 与插件市场和已安装列表保持一致：整句命中单个字段，或每个空白分词分别命中。
 * 中文没有词边界，用相邻双字匹配复合词；拉丁词从词首匹配，单字仍须直接命中。
 */
export function pluginMatchesKeyword(
  texts: readonly (string | undefined)[],
  keyword: string,
): boolean {
  const query = normalizedSearchText(keyword);
  if (!query) return true;
  const fields = texts
    .filter((value): value is string => value !== undefined)
    .map(normalizedSearchText);
  // Checked per field: a keyword carrying a newline must not join two fields.
  if (fields.some((field) => field.includes(query))) return true;
  // Parts and terms hold no whitespace, so they never span the separator.
  const text = fields.join('\n');
  const words = text.match(LATIN_WORD) ?? [];
  return query
    .split(/\s+/u)
    .filter(Boolean)
    .every(
      (part) =>
        text.includes(part) ||
        keywordTerms(part).some((term) =>
          HAN_START.test(term) ? text.includes(term) : words.some((word) => word.startsWith(term)),
        ),
    );
}

const LATIN_WORD = /[\p{Script=Latin}\p{Nd}]+/gu;
const KEYWORD_RUN = /[\p{Script=Latin}\p{Nd}]+|\p{Script=Han}+/gu;
const HAN_START = /^\p{Script=Han}/u;

function normalizedSearchText(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

function keywordTerms(part: string): string[] {
  return (part.match(KEYWORD_RUN) ?? []).flatMap((run) => {
    const chars = [...run];
    if (!HAN_START.test(run)) return chars.length >= 2 ? [run] : [];
    return chars.slice(0, -1).map((char, index) => char + (chars[index + 1] ?? ''));
  });
}
