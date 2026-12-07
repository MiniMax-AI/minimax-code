import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { replaceFileAtomically } from '../../../../infra/file/jsonl.js';
import { ArtifactCatalogError } from './errors.js';
import {
  SPACE_CONTEXT_SUMMARY_TAG,
  spaceContextConflict,
  spaceContextLockedSectionChanged,
  spaceContextRevisionEcho,
  spaceContextTidyDidNotShrink,
  spaceContextTooLong,
} from '../../../coordinator-text/index.js';

/**
 * `context.md`: what a space is about and where it stands, next to its files.
 *
 * - `<goal>` mirrors the space's goal in the database (D2). The database is the source; the
 *   block is rewritten whenever the goal changes and is never read back.
 * - `<summary>` is Bunny's: where the space stands now and what the user could say next (最新进展
 *   and 推进建议, the two sections the panel shows), then conventions, settled decisions, Bunny's
 *   progress log, open questions and next steps. Only Bunny writes it (task sessions read it); the
 *   user may edit the file directly, so a write carries the revision it was based on and a stale
 *   revision is a conflict.
 *
 * A space without `context.md` reads as empty. Reading never creates or changes a file.
 */
export const SPACE_CONTEXT_FILE = 'context.md';
/** Where a tidy moves the summary it replaces, oldest block first. */
export const SPACE_CONTEXT_ARCHIVE_FILE = 'context-archive.md';
/**
 * The summary a write may still grow to, and the point past which it is marked for a tidy.
 *
 * A write is refused only above `LIMIT`; between the soft limit and it the space is tidied in
 * the background, so Bunny is never stopped from recording what it just learned.
 */
export const SPACE_CONTEXT_SUMMARY_LIMIT = 32000;
export const SPACE_CONTEXT_SUMMARY_SOFT_LIMIT = 12000;
/**
 * The sections a tidy may never change: what the user sees on the panel, standing rules and
 * questions still awaiting an answer.
 */
export const SPACE_CONTEXT_LOCKED_SECTIONS = ['最新进展', '推进建议', '约定', '待定问题'] as const;
/**
 * How much of the current text a conflict carries back.
 *
 * The hard limit, not the soft one. A summary between the soft limit and the hard limit is a
 * legal summary that only a background tidy wants to shrink, so cutting the conflict payload
 * at the soft limit would hand back a prefix the caller can still write whole — and silently
 * drop everything past the cut, on summaries the system itself produces. Cutting at the hard
 * limit leaves that reachable only for a file a hand edit pushed past what any write could
 * produce.
 */
const SPACE_CONTEXT_CONFLICT_SUMMARY_LIMIT = SPACE_CONTEXT_SUMMARY_LIMIT;
/** The recommended `<summary>` sections, in order. Not enforced. */
export const SPACE_CONTEXT_SECTIONS = [
  '最新进展',
  '推进建议',
  '约定',
  '已定事项',
  '进展',
  '待定问题',
  '下一步',
] as const;

export type SpaceContextSource = 'context' | 'empty';
export interface SpaceContextContent {
  readonly summary: string;
  readonly revision: string;
  /** Where the summary came from: context.md, or nothing yet. */
  readonly source: SpaceContextSource;
}

/** What a conflict tells the caller: both revisions, and the summary as it is now. */
/** The current text of one section a write tried to change. */
interface ConflictSection {
  readonly heading: string;
  /**
   * The section as it is now, heading line included, exactly as a write would replace it;
   * empty when the summary has no such section.
   */
  readonly content: string;
}

/** What a conflict tells the caller: both revisions, and the text its write would have replaced. */
export interface SpaceContextConflictDetails {
  /** The revision the caller passed, echoed back so a wrong one is visible. */
  readonly provided_revision: string;
  readonly current_revision: string;
  /** The current summary; only for a write that gave a whole summary. */
  readonly current_summary?: string;
  /** The current text of the sections a section write tried to change; only for that write. */
  readonly current_sections?: readonly ConflictSection[];
  readonly current_content_truncated: boolean;
  readonly next_step: string;
}

export class SpaceContextConflictError extends ArtifactCatalogError {
  readonly code = 'SPACE_CONTEXT_CONFLICT';
  /** The revision that is current. */
  readonly revision: string;
  /**
   * Model-facing details; the mavis tool prints them as `error.details`. The text the write
   * would have replaced travels with the current revision, so one more write finishes the
   * change. The write itself still stops at the revision check: a stale revision overwrites
   * nothing.
   */
  readonly modelDetails: SpaceContextConflictDetails;

  constructor(input: {
    readonly providedRevision: string;
    readonly current: SpaceContextContent;
    /** The headings a section write tried to change; absent for a whole-summary write. */
    readonly sections?: readonly string[];
  }) {
    super(spaceContextConflict(input.providedRevision, input.current.revision), 409);
    const carried = conflictContent(input.current.summary, input.sections);
    this.revision = input.current.revision;
    this.modelDetails = {
      provided_revision: spaceContextRevisionEcho(input.providedRevision),
      current_revision: input.current.revision,
      ...carried.details,
      current_content_truncated: carried.truncated,
      next_step: conflictNextStep(input.sections, carried.truncated),
    };
  }
}

/**
 * The current text a conflict carries back: the whole summary, or only the sections the write
 * tried to change, cut at the conflict limit. A section write replaces whole sections, so the
 * rest of the summary is not what its caller has to merge.
 */
function conflictContent(
  summary: string,
  headings: readonly string[] | undefined,
): {
  readonly details: Pick<SpaceContextConflictDetails, 'current_summary' | 'current_sections'>;
  readonly truncated: boolean;
} {
  if (!headings) {
    const truncated = summary.length > SPACE_CONTEXT_CONFLICT_SUMMARY_LIMIT;
    return {
      details: {
        current_summary: truncated
          ? summary.slice(0, SPACE_CONTEXT_CONFLICT_SUMMARY_LIMIT)
          : summary,
      },
      truncated,
    };
  }
  const lines = summary.replace(/\r\n/g, '\n').split('\n');
  const carried: ConflictSection[] = [];
  let used = 0;
  for (const raw of headings) {
    const heading = raw.trim();
    const range = sectionRange(lines, heading);
    const content = range ? trimBlankEdges(lines.slice(range.start, range.end)).join('\n') : '';
    if (used + content.length > SPACE_CONTEXT_CONFLICT_SUMMARY_LIMIT)
      return { details: { current_sections: carried }, truncated: true };
    used += content.length;
    carried.push({ heading, content });
  }
  return { details: { current_sections: carried }, truncated: false };
}

/** What the caller should do with what came back. */
function conflictNextStep(headings: readonly string[] | undefined, truncated: boolean): string {
  const merge = headings
    ? '把 current_sections 里这几节的改动并进你要写的 sections'
    : '把 current_summary 里的改动并进你要写的 summary';
  const step = `${merge}，用 current_revision 再写一次；这次没有写入，不要原样重发。`;
  return truncated ? `回传的内容到上限被截断，先 bunny_task_space_context_read 读完整内容；${step}` : step;
}

export function spaceContextRevision(summary: string): string {
  return createHash('sha256').update(summary).digest('hex').slice(0, 12);
}

/**
 * The `<summary>` of a context.md text; a file without the tags is all summary.
 */
export function parseSpaceContext(text: string): string {
  const goalEnd = text.lastIndexOf('</goal>');
  const start = text.indexOf('<summary>', goalEnd < 0 ? 0 : goalEnd);
  const end = text.lastIndexOf('</summary>');
  if (start >= 0 && end > start) return trimBlock(text.slice(start + '<summary>'.length, end));
  const goalStart = text.indexOf('<goal>');
  const withoutGoal =
    goalStart >= 0 && goalEnd > goalStart
      ? `${text.slice(0, goalStart)}${text.slice(goalEnd + '</goal>'.length)}`
      : text;
  return trimBlock(withoutGoal.replace(/^\s*<!--[\s\S]*?-->/, ''));
}

/** A tag's content without the blank lines and indentation around it. */
function trimBlock(text: string): string {
  return text.trim();
}

/** @internal Exported only for focused tests. */
export function renderSpaceContext(goal: string, summary: string): string {
  return [
    '<!-- 目标由系统从事项设置同步写出，不要手改；现状（summary）由 Bunny 维护。 -->',
    '<goal>',
    ...(goal.trim() ? [goal.trim()] : []),
    '</goal>',
    '',
    '<summary>',
    ...(summary.trim() ? [summary.trim()] : []),
    '</summary>',
    '',
  ].join('\n');
}

/**
 * The summary a new space starts with: the recommended sections, empty.
 * @internal Exported only for focused tests.
 */
export function spaceContextSkeleton(): string {
  return SPACE_CONTEXT_SECTIONS.map((heading) => `## ${heading}`).join('\n\n');
}

export function readSpaceContext(directory: string): SpaceContextContent {
  const file = path.join(directory, SPACE_CONTEXT_FILE);
  if (existsSync(file)) {
    const summary = parseSpaceContext(readFileSync(file, 'utf8'));
    return { summary, revision: spaceContextRevision(summary), source: 'context' };
  }
  return { summary: '', revision: spaceContextRevision(''), source: 'empty' };
}

export function validateSpaceContextSummary(summary: string): string {
  if (summary.length > SPACE_CONTEXT_SUMMARY_LIMIT)
    throw new ArtifactCatalogError(
      spaceContextTooLong(summary.length, SPACE_CONTEXT_SUMMARY_LIMIT),
    );
  if (summary.includes('</summary>')) throw new ArtifactCatalogError(SPACE_CONTEXT_SUMMARY_TAG);
  return summary.trim();
}

/** Whether a summary is long enough that the background tidy should shrink it. */
export function spaceContextNeedsTidy(summary: string): boolean {
  return summary.length > SPACE_CONTEXT_SUMMARY_SOFT_LIMIT;
}

/** One section of `<summary>` to replace: its whole heading line and the text under it. */
interface SpaceContextSection {
  readonly heading: string;
  readonly content: string;
}

/** A write gives the whole new summary, or only the sections that change. */
export type SpaceContextWrite =
  | { readonly summary: string; readonly sections?: undefined }
  | { readonly sections: readonly SpaceContextSection[]; readonly summary?: undefined };

/** What is on disk now; throws the conflict a stale `revision` gets. */
export function currentSpaceContext(
  directory: string,
  input: { readonly revision: string } & SpaceContextWrite,
): SpaceContextContent {
  const current = readSpaceContext(directory);
  if (current.revision !== input.revision)
    throw new SpaceContextConflictError({
      providedRevision: input.revision,
      current,
      ...(input.sections ? { sections: input.sections.map((section) => section.heading) } : {}),
    });
  return current;
}

/**
 * The summary a write would leave, checked: the whole new one, or the named sections merged
 * into `current`. Throws what the write itself would throw, so a caller can refuse a write
 * before anything leaves the process.
 */
export function nextSpaceContextSummary(current: string, input: SpaceContextWrite): string {
  return validateSpaceContextSummary(
    input.sections ? mergeSpaceContextSections(current, input.sections) : input.summary,
  );
}

/**
 * The checks a tidied summary must pass against the one it replaces: valid, every locked
 * section unchanged, and shorter. Returns the summary to write; throws what the write would.
 */
export function checkTidiedSpaceContext(current: string, candidate: string): string {
  const summary = validateSpaceContextSummary(candidate);
  for (const heading of SPACE_CONTEXT_LOCKED_SECTIONS)
    if (spaceContextLockedSection(summary, heading) !== spaceContextLockedSection(current, heading))
      throw new ArtifactCatalogError(spaceContextLockedSectionChanged(heading));
  if (summary.length >= current.length)
    throw new ArtifactCatalogError(spaceContextTidyDidNotShrink(current.length, summary.length));
  return summary;
}

/**
 * Rewrites `<summary>` when `revision` is still current, keeping `<goal>` in step with the
 * database: the whole summary, or only the named sections merged into the current one. The
 * merged result passes the same checks as a whole summary. The caller serializes writes to
 * one space.
 */
export async function writeSpaceContext(
  directory: string,
  input: { readonly goal: string; readonly revision: string } & SpaceContextWrite,
): Promise<{ readonly revision: string; readonly changed: boolean; readonly summary: string }> {
  const current = currentSpaceContext(directory, input);
  const summary = nextSpaceContextSummary(current.summary, input);
  await replaceFileAtomically(
    path.join(directory, SPACE_CONTEXT_FILE),
    renderSpaceContext(input.goal, summary),
  );
  return {
    revision: spaceContextRevision(summary),
    changed: summary !== current.summary,
    summary,
  };
}

/**
 * Replaces a summary the tidy rewrote, after moving the summary it replaces into
 * `context-archive.md`. It refuses a stale revision like any write, a summary over the limit,
 * and any change to a locked section (what the panel shows, rules and open questions are Bunny's
 * to retire, not the tidy's). The caller serializes writes to one space.
 */
export async function writeTidiedSpaceContext(
  directory: string,
  input: {
    readonly goal: string;
    readonly revision: string;
    readonly summary: string;
    readonly nowMs: number;
  },
): Promise<{ readonly revision: string; readonly changed: boolean; readonly summary: string }> {
  const current = readSpaceContext(directory);
  if (current.revision !== input.revision)
    throw new SpaceContextConflictError({ providedRevision: input.revision, current });
  const summary = checkTidiedSpaceContext(current.summary, input.summary);
  await appendSpaceContextArchive(directory, current.summary, input.nowMs);
  // The user may have edited the file by hand while the archive was written: their text wins.
  const latest = readSpaceContext(directory);
  if (latest.revision !== input.revision)
    throw new SpaceContextConflictError({ providedRevision: input.revision, current: latest });
  await replaceFileAtomically(
    path.join(directory, SPACE_CONTEXT_FILE),
    renderSpaceContext(input.goal, summary),
  );
  return {
    revision: spaceContextRevision(summary),
    changed: summary !== current.summary,
    summary,
  };
}

/** Appends one replaced summary to the archive, oldest block first. */
async function appendSpaceContextArchive(
  directory: string,
  summary: string,
  nowMs: number,
): Promise<void> {
  const file = path.join(directory, SPACE_CONTEXT_ARCHIVE_FILE);
  const previous = existsSync(file) ? readFileSync(file, 'utf8').trimEnd() : '';
  const time = new Date(nowMs).toISOString();
  const block = `## ${time}（${summary.length} 字符）\n\n${summary}`;
  await replaceFileAtomically(file, previous ? `${previous}\n\n${block}\n` : `${block}\n`);
}

const MARKDOWN_HEADING = /^(#{1,6})\s+\S/;

function headingLevel(line: string): number | undefined {
  return MARKDOWN_HEADING.exec(line.trim())?.[1]?.length;
}

/**
 * Replaces each named section of a summary. A section runs from its heading line (matched as
 * the whole line, trimmed) to the next heading of the same or a higher level, so its
 * sub-sections go with it. Empty content removes the section; a heading not found is added
 * at the end. The two sections the panel shows (`## 最新进展`, `## 推进建议`) are the exception:
 * written, they always go to the top, in that order, before the first `## ` heading, so a
 * summary that predates them gets them at its start. Heading-like lines inside fenced or
 * indented code are not headings. Text outside the named sections stays as it is, except blank
 * lines where a section was cut out.
 * @internal Exported only for focused tests.
 */
export function mergeSpaceContextSections(
  summary: string,
  updates: readonly SpaceContextSection[],
): string {
  let lines = summary.trim() ? summary.replace(/\r\n/g, '\n').split('\n') : [];
  for (const update of updates) {
    const heading = update.heading.trim();
    const content = update.content.trim();
    const block = content ? [heading, '', ...content.split('\n')] : [];
    const range = sectionRange(lines, heading);
    if (PANEL_SECTION_HEADINGS.includes(heading)) {
      const rest = range ? joinParts([lines.slice(0, range.start), lines.slice(range.end)]) : lines;
      const at = panelSectionIndex(rest, heading);
      lines = joinParts([rest.slice(0, at), block, rest.slice(at)]);
      continue;
    }
    lines = range
      ? joinParts([lines.slice(0, range.start), block, lines.slice(range.end)])
      : joinParts([lines, block]);
  }
  return lines.join('\n').trim();
}

/** The panel's sections, as heading lines, in the order they open the summary. */
const PANEL_SECTION_HEADINGS: readonly string[] = SPACE_CONTEXT_SECTIONS.slice(0, 2).map(
  (heading) => `## ${heading}`,
);

/**
 * Where a panel section goes: after the panel sections that come before it, else before the
 * first `## ` heading, else at the end (a summary of free text only).
 */
function panelSectionIndex(lines: readonly string[], heading: string): number {
  for (const earlier of PANEL_SECTION_HEADINGS.slice(
    0,
    PANEL_SECTION_HEADINGS.indexOf(heading),
  ).reverse()) {
    const range = sectionRange(lines, earlier);
    if (range) return range.end;
  }
  const structural = structuralLines(lines);
  const first = lines.findIndex((line, index) => structural[index] && headingLevel(line) === 2);
  return first < 0 ? lines.length : first;
}

/** Where the section under `heading` starts and ends (exclusive), or undefined when absent. */
function sectionRange(
  lines: readonly string[],
  heading: string,
): { start: number; end: number } | undefined {
  const structural = structuralLines(lines);
  const start = lines.findIndex((line, index) => structural[index] && line.trim() === heading);
  if (start < 0) return undefined;
  const level = headingLevel(heading);
  let end = start + 1;
  while (end < lines.length) {
    const next = structural[end] ? headingLevel(lines[end] ?? '') : undefined;
    if (next !== undefined && (level === undefined || next <= level)) break;
    end += 1;
  }
  return { start, end };
}

/**
 * Every `## <heading>` section of a summary, heading line and sub-sections included, in order:
 * the text a tidy must keep byte for byte. Headings inside fenced or indented code do not start
 * or end a section, so a rule written after a code example still counts as part of it.
 */
export function spaceContextLockedSection(summary: string, heading: string): string {
  const lines = summary.replace(/\r\n/g, '\n').split('\n');
  const structural = structuralLines(lines);
  const parts: string[] = [];
  for (let start = 0; start < lines.length; start += 1) {
    if (!structural[start] || lines[start]?.trim() !== `## ${heading}`) continue;
    let end = start + 1;
    while (end < lines.length && !(structural[end] && (headingLevel(lines[end] ?? '') ?? 7) <= 2))
      end += 1;
    parts.push(trimBlankEdges(lines.slice(start, end)).join('\n'));
    start = end - 1;
  }
  return parts.join('\n\n');
}

/** Lines that can be a heading: outside fenced code and not indented as code. */
function structuralLines(lines: readonly string[]): boolean[] {
  let fence: string | undefined;
  return lines.map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== undefined) {
      // A closing fence carries no info string, as in session-system/messages/repo/search-match.ts:
      // a nested ```lang line inside the block must not end it, or heading-like lines after it
      // would read as headings and cut the section short.
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
      return false;
    }
    if (marker !== undefined) {
      fence = marker;
      return false;
    }
    return /^ {0,3}\S/.test(line);
  });
}

/** Joins parts with one blank line, trimming blank lines only where two parts meet. */
function joinParts(parts: ReadonlyArray<readonly string[]>): string[] {
  const kept = parts.map(trimBlankEdges).filter((part) => part.length > 0);
  return kept.flatMap((part, index) => (index === 0 ? [...part] : ['', ...part]));
}

function trimBlankEdges(part: readonly string[]): readonly string[] {
  let start = 0;
  let end = part.length;
  while (start < end && !part[start]?.trim()) start += 1;
  while (end > start && !part[end - 1]?.trim()) end -= 1;
  return part.slice(start, end);
}

/**
 * Rewrites `<goal>` from the database, keeping the summary. A space that has no context.md yet
 * gets one only when `create` is set (a new space).
 */
export async function syncSpaceContextGoal(
  directory: string,
  goal: string,
  options: { readonly create?: boolean } = {},
): Promise<boolean> {
  const file = path.join(directory, SPACE_CONTEXT_FILE);
  if (!existsSync(file)) {
    if (!options.create) return false;
    await replaceFileAtomically(file, renderSpaceContext(goal, spaceContextSkeleton()));
    return true;
  }
  const text = readFileSync(file, 'utf8');
  const next = renderSpaceContext(goal, parseSpaceContext(text));
  if (next === text) return false;
  await replaceFileAtomically(file, next);
  return true;
}

/** The body of one `## heading` section, or an empty string. */
export function spaceContextSection(summary: string, heading: string): string {
  return sections(summary).find((section) => section.heading === heading)?.body ?? '';
}

/**
 * The first ~`limit` characters of the summary's non-empty sections, leaving out the `omit`
 * headings, cut at a section boundary when one is close enough, else at a line break.
 */
export function spaceContextExcerpt(
  summary: string,
  limit = 800,
  omit: readonly string[] = [],
): string {
  const parts = sections(summary);
  const content = parts.length
    ? parts
        .filter((section) => section.body && !omit.includes(section.heading))
        .map((section) =>
          section.heading ? `## ${section.heading}\n${section.body}` : section.body,
        )
        .join('\n\n')
    : summary.trim();
  if (content.length <= limit) return content;
  const head = content.slice(0, limit);
  // Prefer a section boundary, then a line break, as long as it keeps at least half the limit.
  const cut =
    [head.lastIndexOf('\n## '), head.lastIndexOf('\n')].find((index) => index > limit / 2) ?? limit;
  return `${content.slice(0, cut).trimEnd()}\n…`;
}

interface Section {
  readonly heading: string;
  readonly body: string;
}

/** The summary's `## ` sections in order; text before the first heading has an empty heading. */
export function spaceContextSections(summary: string): readonly Section[] {
  return sections(summary);
}

/** `## ` sections of a Markdown text; text before the first heading has an empty heading. */
function sections(text: string): Section[] {
  const result: Section[] = [];
  let heading = '';
  let lines: string[] = [];
  const flush = () => {
    const body = lines.join('\n').trim();
    if (heading || body) result.push({ heading, body });
  };
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const match = /^## +(.+?)\s*$/.exec(line);
    if (!match) {
      lines.push(line);
      continue;
    }
    flush();
    heading = match[1]!;
    lines = [];
  }
  flush();
  return result;
}
