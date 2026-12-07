/** Check only explicit, unambiguous counts of speaker-labelled English dialogue. */
export function hasExplicitDialogueCountConflict(material: string): boolean {
  try {
    const source = JSON.parse(material);
    if (!Array.isArray(source?.requirements) || !Array.isArray(source?.artifact)) return false;
    const expected = expectedDialogueCount(source.requirements);
    const actual = dialogueSentenceCount(source.artifact);
    return expected !== undefined && actual !== undefined && actual !== expected;
  } catch {
    return false;
  }
}

function expectedDialogueCount(requirements: Array<{ text?: unknown }>): number | undefined {
  const expectations = new Set<number>();
  for (const item of requirements) {
    if (typeof item?.text !== 'string') return undefined;
    // Quoted examples, negation and multiple groups need semantic interpretation.
    if (
      /[“”"`]|至少|至多|最多|最少|不少于|不超过|不多于|大约|左右|以上|以下|以内|(?:不要|不必|无需).{0,12}[\d一二两三四五六七八九十]+\s*句|[\d一二两三四五六七八九十]\s*(?:组|段|套)/.test(
        item.text,
      )
    )
      return undefined;
    for (const match of item.text.matchAll(
      /(?:^|[^\d第一二两三四五六七八九十])([1-9]\d?|[一二两三四五六七八九十])\s*句(?:英语|英文)(?:对话|问答)/g,
    )) {
      expectations.add(Number(match[1]) || chineseCount(match[1] ?? ''));
    }
  }
  return expectations.size === 1 ? [...expectations][0] : undefined;
}

function dialogueSentenceCount(artifact: Array<{ text?: unknown }>): number | undefined {
  const lines = artifact.map((item) => item?.text);
  if (lines.some((line) => typeof line !== 'string')) return undefined;
  const textLines = lines as string[];
  if (textLines.some((line) => line.includes('```'))) return undefined;
  const dialogue = textLines
    .filter((line) => /^\s*(?:\*\*)?[A-Z]\s*[:：]/.test(line))
    .map((line) => line.replace(/^\s*(?:\*\*)?[A-Z]\s*[:：](?:\*\*)?\s*/, ''))
    .filter((line) => !/[\u3400-\u9fff]/.test(line));
  if (dialogue.length < 2 || dialogue.some(ambiguousSentenceBoundary)) return undefined;
  return dialogue.reduce((total, line) => total + (line.match(/[.!?]+/g)?.length ?? 0), 0);
}

function chineseCount(value: string): number {
  return value === '两' ? 2 : '一二三四五六七八九十'.indexOf(value) + 1;
}

function ambiguousSentenceBoundary(line: string): boolean {
  return (
    !/[.!?]["”']?\s*$/.test(line) ||
    /(?:\.{2,}|\d\.\d|[A-Za-z]\.[A-Za-z]\.|\b(?:Mr|Mrs|Ms|Dr|Prof|St|vs|etc)\.|https?:|www\.|`)/i.test(
      line,
    ) ||
    /[.!?]["”']?\s*[a-z]/.test(line) ||
    /[.!?]\s*["“']/.test(line)
  );
}
