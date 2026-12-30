import {
  DAILY_RECENT_CAP_CHARS,
  MEMORY_CONTEXT_CAP_CHARS,
  MEMORY_SUMMARY_INJECTION_CAP_CHARS,
  MEMORY_TAIL_INJECTION_CAP_CHARS,
  createMemoryContextBudget,
} from '@mavis/shared';
import {
  findMarkdownProtectedRanges,
  isIndexInMarkdownProtectedRange,
  type MarkdownProtectedRange,
} from '@mavis/shared/asset-markup';

import type {
  SystemPromptAgentMemory,
  SystemPromptDailyNote,
  SystemPromptMemoryFacts,
} from './contracts.js';
import {
  buildAvailableMemoryTopicsBlock,
  buildDailyMemoryBlock,
  buildMemoryBlock,
  buildMemoryNoteBlock,
  buildUserProfileBlock,
} from './prompt-blocks.js';

type MemoryBudget = ReturnType<typeof createMemoryContextBudget>;

/** 资料被截断时的提示：资料是只读注入，模型读不到也不该去找原文件。 */
const PROFILE_OMISSION_NOTICE = '[Earlier profile entries were omitted to fit the context budget.]';
const PROFILE_HEADING_RE = /^### /gmu;

/**
 * Formats the memory layers inside one shared budget: user profile, canonical
 * memory, read-only legacy owners, then the daily digest.
 */
export function composeMemoryBlocks(facts: SystemPromptMemoryFacts): readonly string[] {
  const blocks: string[] = [];
  const budget = createMemoryContextBudget();
  const userBlock = buildUserMemoryBlock(facts, budget);
  if (userBlock) blocks.push(userBlock);
  for (const memory of facts.agents.filter(({ canonical }) => canonical)) {
    appendCanonicalMemoryBlocks(blocks, memory, budget);
  }
  appendLegacyMemorySnapshots(blocks, facts.agents, budget);
  const shown = budget.take(dailyDigest(facts) ?? '', buildDailyMemoryBlock, 'head');
  if (shown) blocks.push(buildDailyMemoryBlock(shown));
  return blocks;
}

function buildUserMemoryBlock(
  facts: SystemPromptMemoryFacts,
  budget: MemoryBudget,
): string | undefined {
  const user = stripLegacyHtmlComments(facts.userProfile ?? '').trim();
  if (!user) return undefined;
  const render = (content: string) => buildUserProfileBlock(content, facts.userProfileGuidance);
  if (!usesSharedProfileBudget(facts)) {
    const content = budget.take(user, render, 'tail', MEMORY_TAIL_INJECTION_CAP_CHARS);
    return content ? render(content) : undefined;
  }
  // 资料是本轮第一个取用者，剩余预算就是总预算：V2 下不再套 V1 的子上限，也不新增预算。
  const shown = truncateProfileTail(user, MEMORY_CONTEXT_CAP_CHARS - render('').length - 2);
  if (!shown) return undefined;
  const block = render(shown);
  return budget.include(block) ? block : undefined;
}

/**
 * 只有 Host 明确报告 V2、且本轮没有 V1 块与资料争预算时，资料才用整个共享预算。
 * V1 读空或记忆关闭同样会交出空数组，所以不能从空数据反推版本。
 */
function usesSharedProfileBudget(facts: SystemPromptMemoryFacts): boolean {
  return (
    facts.memoryV2 === true &&
    facts.agents.length === 0 &&
    facts.dailyNotes === undefined &&
    facts.dailyDigest === undefined
  );
}

/**
 * 注入前去掉 V1 遗留的隐藏 HTML 注释：它们对模型没有信息量，只占预算。
 * 代码块与行内反引号里的示例保持原样；只处理注入内容，不改用户文件。
 */
function stripLegacyHtmlComments(raw: string): string {
  if (!raw.includes('<!--')) return raw;
  const ranges = findMarkdownProtectedRanges(raw);
  let result = '';
  let cursor = 0;
  let searchPos = 0;
  while (searchPos < raw.length) {
    const start = raw.indexOf('<!--', searchPos);
    if (start === -1) break;
    const closeIdx = raw.indexOf('-->', start + 4);
    if (closeIdx === -1) break;
    const end = closeIdx + 3;
    searchPos = end;
    if (isIndexInMarkdownProtectedRange(start, ranges)) continue;
    const lineStart = raw.lastIndexOf('\n', start - 1) + 1;
    const nextNewline = raw.indexOf('\n', end);
    const lineEnd = nextNewline === -1 ? raw.length : nextNewline + 1;
    // 注释独占一行时连同该行删掉，避免留下空行；否则只删注释本身。
    const aloneOnLine =
      raw.slice(lineStart, start).trim() === '' && raw.slice(end, lineEnd).trim() === '';
    result += raw.slice(cursor, aloneOnLine ? lineStart : start);
    cursor = aloneOnLine ? lineEnd : end;
  }
  return result + raw.slice(cursor);
}

/** 超预算时保留尾部，并从尾部里第一条完整的 `### ` 标题开始，避免注入半条规则。 */
function truncateProfileTail(content: string, bodyBudget: number): string | undefined {
  if (content.length <= bodyBudget) return content;
  const textBudget = bodyBudget - PROFILE_OMISSION_NOTICE.length - 1;
  if (textBudget <= 0) return undefined;
  let start = content.length - textBudget;
  // 不从代理对的后一半开始。
  if (/[\uDC00-\uDFFF]/u.test(content.charAt(start))) start += 1;
  const ranges = findMarkdownProtectedRanges(content);
  start = skipEnclosingCodeRange(ranges, content.length, start);
  const heading = firstEntryHeading(content, ranges, start);
  return `${PROFILE_OMISSION_NOTICE}\n${content.slice(heading ?? start)}`;
}

/** 尾部起点落在代码示例里时跳到示例结束处，避免注入半截围栏。 */
function skipEnclosingCodeRange(
  ranges: readonly MarkdownProtectedRange[],
  contentLength: number,
  from: number,
): number {
  const enclosing = ranges.find((range) => from >= range.start && from < range.end);
  return enclosing && enclosing.end < contentLength ? enclosing.end : from;
}

/** 尾部里第一条不在代码示例里的 `### ` 条目标题；围栏里的示例标题不算。 */
function firstEntryHeading(
  content: string,
  ranges: readonly MarkdownProtectedRange[],
  from: number,
): number | undefined {
  for (const match of content.matchAll(PROFILE_HEADING_RE)) {
    const index = match.index ?? 0;
    if (index >= from && !isIndexInMarkdownProtectedRange(index, ranges)) return index;
  }
  return undefined;
}

function dailyDigest(facts: SystemPromptMemoryFacts): string | undefined {
  return facts.dailyNotes ? formatDailyDigest(facts.dailyNotes) : facts.dailyDigest?.trim();
}

function renderSummary(memory: SystemPromptAgentMemory): (content: string) => string {
  return (content) => buildMemoryBlock('agent_memory_summary', memory.wording.summary, content);
}

function renderTail(memory: SystemPromptAgentMemory): (content: string) => string {
  return (content) => buildMemoryBlock('agent_memory_tail', memory.wording.tail, content);
}

function appendCanonicalMemoryBlocks(
  blocks: string[],
  memory: SystemPromptAgentMemory,
  budget: MemoryBudget,
): void {
  appendCanonicalMain(blocks, memory, budget);
  if (memory.topics.length > 0) {
    const topics = buildAvailableMemoryTopicsBlock(memory.topics, memory.wording.topics);
    if (budget.include(topics)) blocks.push(topics);
  }
}

/** Over the tail cap, the summary index (or a fallback note) points at older entries. */
function appendCanonicalMain(
  blocks: string[],
  memory: SystemPromptAgentMemory,
  budget: MemoryBudget,
): void {
  const main = memory.main.trim();
  if (!main) return;
  const summary = memory.summary.trim();
  const capped = main.length > MEMORY_TAIL_INJECTION_CAP_CHARS;
  if (capped && summary) {
    const render = renderSummary(memory);
    const shown = budget.take(summary, render, 'head', MEMORY_SUMMARY_INJECTION_CAP_CHARS);
    if (shown) blocks.push(render(shown));
  }
  const render = renderTail(memory);
  const shown = budget.take(main, render, 'tail', MEMORY_TAIL_INJECTION_CAP_CHARS);
  if (shown) blocks.push(render(shown));
  const note = buildMemoryNoteBlock(memory.wording.note);
  if (capped && !summary && budget.include(note)) blocks.push(note);
}

function appendLegacyMemorySnapshots(
  blocks: string[],
  agents: readonly SystemPromptAgentMemory[],
  budget: MemoryBudget,
): void {
  // All retired owners share one additional tail-sized budget.
  let legacyBudget = MEMORY_TAIL_INJECTION_CAP_CHARS;
  for (const memory of agents.filter(({ canonical }) => !canonical)) {
    legacyBudget = appendLegacyMemoryBlocks(blocks, memory, legacyBudget, budget);
    if (legacyBudget <= 0) break;
  }
}

function appendLegacyMemoryBlocks(
  blocks: string[],
  memory: SystemPromptAgentMemory,
  legacyBudget: number,
  budget: MemoryBudget,
): number {
  let remaining = legacyBudget;
  if (remaining <= 0) return 0;
  remaining = appendLegacyPart(blocks, memory.main, remaining, {
    budget,
    render: renderTail(memory),
    keep: 'tail',
    cap: remaining,
  });
  remaining = appendLegacyPart(blocks, memory.summary, remaining, {
    budget,
    render: renderSummary(memory),
    keep: 'head',
    cap: Math.min(MEMORY_SUMMARY_INJECTION_CAP_CHARS, remaining),
  });
  return appendLegacyTopics(blocks, memory, remaining, budget);
}

function appendLegacyPart(
  blocks: string[],
  rawContent: string,
  legacyBudget: number,
  part: {
    readonly budget: MemoryBudget;
    readonly render: (content: string) => string;
    readonly keep: 'head' | 'tail';
    readonly cap: number;
  },
): number {
  const content = rawContent.trim();
  if (!content || legacyBudget <= 0) return legacyBudget;
  const shown = part.budget.take(content, part.render, part.keep, part.cap);
  if (!shown) return legacyBudget;
  blocks.push(part.render(shown));
  return legacyBudget - shown.length;
}

function appendLegacyTopics(
  blocks: string[],
  memory: SystemPromptAgentMemory,
  legacyBudget: number,
  budget: MemoryBudget,
): number {
  if (legacyBudget <= 0 || memory.topics.length === 0) return legacyBudget;
  let remainingTopics = memory.topics;
  while (remainingTopics.length > 0) {
    const candidate = buildAvailableMemoryTopicsBlock(remainingTopics, memory.wording.topics);
    if (candidate.length <= legacyBudget && budget.include(candidate)) {
      blocks.push(candidate);
      return legacyBudget - candidate.length;
    }
    remainingTopics = remainingTopics.slice(0, -1);
  }
  return legacyBudget;
}

/** The two most recent days keep their tail; older days collapse into a one-line summary. */
function formatDailyDigest(notes: readonly SystemPromptDailyNote[]): string | undefined {
  const sections: string[] = [];
  for (const [offset, note] of notes.entries()) {
    const content = stripTerminalActivityLines(note.content);
    if (!content) continue;
    if (offset <= 1) {
      sections.push(
        `## ${note.date}\n${
          content.length > DAILY_RECENT_CAP_CHARS
            ? `... (truncated)\n${content.slice(-DAILY_RECENT_CAP_CHARS)}`
            : content
        }`,
      );
    } else {
      const flat = content.slice(0, 500).replace(/\n/gu, ' ').trim();
      sections.push(`## ${note.date} (summary)\n${flat}${content.length > 500 ? '...' : ''}`);
    }
  }
  return sections.length > 0 ? sections.slice(0, 8).join('\n\n') : undefined;
}

const TERMINAL_ACTIVITY_LINE_RE =
  /^- (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) session=\S+ turn=\S+ status=(?:finished|error|aborted|interrupted)$/u;

function stripTerminalActivityLines(content: string): string {
  return content
    .split(/\r?\n/u)
    .filter((line) => !isTerminalActivityLine(line))
    .join('\n')
    .trim();
}

function isTerminalActivityLine(line: string): boolean {
  const match = TERMINAL_ACTIVITY_LINE_RE.exec(line);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  return isValidActivityTimestamp({ year, month, day, hour, minute, second });
}

function isValidActivityTimestamp(input: {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}): boolean {
  const { year, month, day, hour, minute, second } = input;
  if (!isValidActivityClock(month, hour, minute, second)) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maxDay = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return day >= 1 && day <= maxDay;
}

function isValidActivityClock(
  month: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  return month >= 1 && month <= 12 && hour <= 23 && minute <= 59 && second <= 59;
}
