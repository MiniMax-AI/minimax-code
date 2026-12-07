import { hasExplicitDialogueCountConflict } from './miniapp-dialogue-count.js';

/** Only an unambiguous same-fragment, same-unit integer net-change assertion is checked here. */
function hasExplicitNetConflict(material: string): boolean {
  try {
    const source = JSON.parse(material);
    if (!Array.isArray(source?.artifact)) return false;
    const paragraphs: string[] = source.artifact.map((line: { text?: unknown }) =>
      typeof line?.text === 'string' ? line.text : '',
    );
    if (paragraphs.some((text) => /^\s*(?:#{1,6}\s*)?(?:错误示例|反例)|```/.test(text)))
      return false;
    return paragraphs.some(conflictsWithNetChange);
  } catch {
    return false; // Outside this narrow grammar: leave the existing semantic review in place.
  }
}

function conflictsWithNetChange(text: string): boolean {
  // Quotes, examples and corrections may intentionally describe an incorrect assertion.
  if (/^\s*>|["“”`]|错误|应为|例如|示例/.test(text)) return false;
  const quantity = String.raw`(?<![\d.,，+−\-A-Za-z])(\d+)\s*(条|箱|件|份|人|项|个)`;
  const before = [
    ...text.matchAll(
      new RegExp(
        String.raw`(?:初始|原始)(?:总量|总数|数量)?\s*(?:为|有|是|共|计)?\s*${quantity}`,
        'g',
      ),
    ),
    ...text.matchAll(new RegExp(String.raw`${quantity}\s*(?:原始|初始)`, 'g')),
  ];
  const after = [
    ...text.matchAll(
      new RegExp(String.raw`最终(?:保留|剩余|剩下)\s*(?:为|有)?\s*${quantity}`, 'g'),
    ),
  ];
  const change = [
    ...text.matchAll(
      new RegExp(
        String.raw`净(减少|增加|减|增)\s*(?:了|为)?\s*${quantity}(?=\s*(?:[，,。；;！!？?]|$))`,
        'g',
      ),
    ),
  ];
  if (before.length !== 1 || after.length !== 1 || change.length !== 1) return false;
  return netChangeMismatch(before[0], after[0], change[0]);
}

function netChangeMismatch(
  before: RegExpMatchArray | undefined,
  after: RegExpMatchArray | undefined,
  change: RegExpMatchArray | undefined,
): boolean {
  if (!before || !after || !change || before[2] !== after[2] || before[2] !== change[3])
    return false;
  const direction = /^减/.test(String(change[1])) ? -1n : 1n;
  return (
    BigInt(before[1] as string) + direction * BigInt(change[2] as string) !==
    BigInt(after[1] as string)
  );
}

export function explicitQualityConflict(material: string): string | undefined {
  if (hasExplicitDialogueCountConflict(material)) return 'reject_dialogue_count';
  if (hasExplicitNetConflict(material)) return 'reject_net_change';
  return undefined;
}
