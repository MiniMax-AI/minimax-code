/**
 * The two parts of an item brief (`context.md`) shown to the user in the Bunny panel;
 * the other sections (`## 进展` included) are Bunny's own working notes.
 */
export interface BunnyItemBrief {
  /** The first non-empty line of `## 最新进展`: one short sentence on where the item stands. */
  progress?: string;
  /** Up to two list items of `## 推进建议` the user can say to Bunny next. */
  suggestions: string[];
}

const PROGRESS_HEADINGS = ['最新进展', 'Latest Progress', 'Latest progress'] as const;
const SUGGESTIONS_HEADINGS = [
  '推进建议',
  'Suggested Next Steps',
  'Next suggestions',
] as const;
const MAX_SUGGESTIONS = 2;
const LIST_MARKER = /^(?:[-*+]\s+|\d+[.)]\s+)/;

function firstNonEmptySection(
  sections: ReadonlyMap<string, string[]>,
  candidates: readonly string[],
): string[] {
  for (const name of candidates) {
    const lines = sections.get(name);
    if (lines?.some((line) => line.trim().length > 0)) return lines;
  }
  return [];
}

/** Reads the panel-visible brief from Markdown `## heading` sections. */
export function parseBunnyItemBrief(summary: string): BunnyItemBrief {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of summary.replace(/\r\n/g, '\n').split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const name = (heading[1] ?? '').replace(/\s+#+$/, '').trim();
      current = sections.get(name) ?? [];
      sections.set(name, current);
      continue;
    }
    current?.push(line);
  }
  const progress = firstNonEmptySection(sections, PROGRESS_HEADINGS)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(LIST_MARKER, '')
    .trim();
  const suggestions = firstNonEmptySection(sections, SUGGESTIONS_HEADINGS)
    .map((line) => line.trim())
    .filter((line) => LIST_MARKER.test(line))
    .map((line) => line.replace(LIST_MARKER, '').trim())
    .filter(Boolean)
    .slice(0, MAX_SUGGESTIONS);
  return { ...(progress ? { progress } : {}), suggestions };
}
