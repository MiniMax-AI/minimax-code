import type { AgentMessage } from '@earendil-works/pi-agent-core';

import type {
  SegmentHeaderMaterial,
  SegmentRebuildShares,
  SegmentSpaceHighlightView,
  ParsedSegmentCheckpoint,
  TokenCounter,
} from './contracts.js';
import {
  handoffHeaderText,
  handoffOtherSpaces,
  handoffSpaceHead,
  handoffStatusHeading,
  handoffSummarySection,
  handoffTimeLine,
  resolveHandoffNoOpenSpaces,
  resolveHandoffNoOpenTasks,
  resolveHandoffNoSummary,
  resolveHandoffSpacesUnread,
  resolveHandoffStatusCutNote,
  resolveHandoffStatusUnread,
  resolveHandoffSummaryCutNote,
  resolveHandoffTimeUnread,
} from '../../../../coordinator-text/index.js';

const MAX_DETAILED_SPACES = 4;
/** Most of the summary share the retrieval hints may take when the body overflows. */
const LAST_SECTION_RESERVE = 0.25;

export interface RenderedHandoffHeader {
  readonly summary: string;
  readonly sectionTokens: {
    readonly summary: number;
    readonly ledger: number;
    readonly status: number;
    readonly spaces: number;
  };
  /** Ledger entries left out because the share ran out (13.4). */
  readonly ledgerTruncated: number;
  /** IDs of the ledger entries the header actually lists. */
  readonly ledgerShownIds: readonly string[];
}

/** The notes a header writes in place of a section it could not read. */
export interface HandoffUnreadText {
  readonly ledger: string;
  readonly status: string;
  readonly spaces: string;
  readonly time: string;
}

/** An emergency rebuild's notes (emergency rebuild spec 7.3); its ledger note comes with the material. */
const EMERGENCY_UNREAD_TEXT: Omit<HandoffUnreadText, 'ledger'> = {
  get status(): string {
    return resolveHandoffStatusUnread();
  },
  get spaces(): string {
    return resolveHandoffSpacesUnread();
  },
  get time(): string {
    return resolveHandoffTimeUnread();
  },
};

/**
 * Renders the handoff header (12.9). The summary, status and spaces are each
 * cut to their own share of B (7.3); the ledger section arrives already cut to
 * the ledger share by the ledger itself (13.4), and is embedded as given. The
 * retrieval hint and time clues are one line each. An emergency rebuild adds
 * the incident section last, already fitted to its own limit (spec 5.2).
 */
export function renderHandoffHeader(input: {
  readonly checkpoint: Pick<ParsedSegmentCheckpoint, 'sections'>;
  readonly material: SegmentHeaderMaterial;
  readonly shares: SegmentRebuildShares;
  readonly counter: TokenCounter;
  readonly formatTime: (ms: number) => string;
  readonly incidents?: string;
  /** The reset note only a user's context reset writes, after the time clues (context reset spec 4.2). */
  readonly resetNote?: string;
  /** What the summary section says when there are no sections; "no summary" by default. */
  readonly noSummaryNote?: string;
  /**
   * An emergency rebuild's header: a section whose material could not be read,
   * or that cannot be written, says so and the rest of the header is written
   * as usual (emergency rebuild spec 7.3). A compaction's header writes an
   * unread section as empty.
   */
  readonly noteUnreadable?: boolean;
  /** The unread notes in place of the emergency rebuild's (a context reset's, spec 5.3). */
  readonly unreadText?: HandoffUnreadText;
}): RenderedHandoffHeader {
  const { counter, shares, material } = input;
  const unread = new Set(input.noteUnreadable ? (material.unread ?? []) : []);
  const notes = input.unreadText ?? EMERGENCY_UNREAD_TEXT;
  const ledger =
    input.unreadText && unread.has('ledger')
      ? { ...material.ledgerSection, text: input.unreadText.ledger }
      : material.ledgerSection;
  const section = <T>(write: () => T, note: () => T): T => {
    if (!input.noteUnreadable) return write();
    try {
      return write();
    } catch {
      return note();
    }
  };
  const measured = (text: string) => ({ text, tokens: counter.countText(text) });
  const status = unread.has('status')
    ? measured(notes.status)
    : section(
        () => renderStatusSection(material, shares.status, counter, input.formatTime),
        () => measured(notes.status),
      );
  const spaces = unread.has('spaces')
    ? measured(notes.spaces)
    : section(
        () => renderSpacesSection(material.spaces, shares.spaces, counter),
        () => measured(notes.spaces),
      );
  const time = section(
    () =>
      handoffTimeLine(
        input.formatTime(material.segmentStartedAtMs),
        material.lastTurnAtMs === undefined ? undefined : input.formatTime(material.lastTurnAtMs),
      ),
    () => notes.time,
  );
  const compose = (summaryText: string, sections: boolean) =>
    handoffHeaderText({
      summary: summaryText,
      ledger: sections ? ledger.text : '',
      status: sections ? status.text : '',
      spaces: sections ? spaces.text : '',
      time,
      ...(sections && input.resetNote ? { reset: input.resetNote } : {}),
      ...(sections && input.incidents ? { incidents: input.incidents } : {}),
    });
  // The fixed scaffolding is paid from the summary share so the header never
  // exceeds the sum of its shares.
  const scaffold = counter.countText(compose('', false));
  const noSummary = input.noSummaryNote ?? resolveHandoffNoSummary();
  const summary =
    input.checkpoint.sections.length === 0
      ? { text: noSummary, tokens: counter.countText(noSummary) }
      : fitSummary(input.checkpoint.sections, Math.max(0, shares.summary - scaffold), counter);
  const text = compose(summary.text, true);
  return {
    summary: text,
    sectionTokens: {
      summary: summary.tokens,
      ledger: counter.countText(ledger.text),
      status: status.tokens,
      spaces: spaces.tokens,
    },
    ledgerTruncated: ledger.truncated,
    ledgerShownIds: ledger.entryIds,
  };
}

export function buildHeaderMessage(
  summary: string,
  tokensBefore: number,
  timestamp: number,
): AgentMessage {
  return { role: 'compactionSummary', summary, tokensBefore, timestamp } as AgentMessage;
}

/** Task status snapshot (12.9) within its share of B; also measured to find the spare share. */
export function renderStatusSection(
  material: Pick<SegmentHeaderMaterial, 'status' | 'segmentStartedAtMs'>,
  share: number,
  counter: TokenCounter,
  formatTime: (ms: number) => string,
): { readonly text: string; readonly tokens: number } {
  const cutoff = material.status?.cutoffAtMs ?? material.segmentStartedAtMs;
  const lines = [
    handoffStatusHeading(formatTime(cutoff)),
    ...(material.status && material.status.lines.length > 0
      ? material.status.lines
      : [resolveHandoffNoOpenTasks()]),
  ];
  const fitted = fitLines(lines, share, counter, resolveHandoffStatusCutNote());
  return { text: fitted.text, tokens: fitted.tokens };
}

/**
 * Space highlights (12.9): spaces with open tasks by recent activity; at most
 * four get their goal, the context.md summary revision and an excerpt cut at
 * a section boundary, sharing the space share evenly; the rest are named only.
 * Also measured to find the spare share the ledger may use (12.9).
 */
export function renderSpacesSection(
  spaces: readonly SegmentSpaceHighlightView[],
  share: number,
  counter: TokenCounter,
): { readonly text: string; readonly tokens: number } {
  const open = spaces
    .filter((space) => space.hasOpenTasks)
    .sort((left, right) => right.lastActiveAtMs - left.lastActiveAtMs);
  if (open.length === 0) {
    const emptySpaces = resolveHandoffNoOpenSpaces();
    return { text: emptySpaces, tokens: counter.countText(emptySpaces) };
  }
  const detailed = open.slice(0, MAX_DETAILED_SPACES);
  const others = open.slice(MAX_DETAILED_SPACES);
  const othersLine = others.length > 0 ? handoffOtherSpaces(others.map((space) => space.name)) : '';
  const perSpace = Math.max(
    1,
    Math.floor((share - (othersLine ? counter.countText(othersLine) : 0)) / detailed.length),
  );
  const blocks = detailed.map((space) => {
    const head = handoffSpaceHead(space);
    const excerpt = fitExcerpt(space, perSpace - counter.countText(`${head}\n`), counter);
    return excerpt ? `${head}\n${excerpt}` : head;
  });
  const text = [...blocks, ...(othersLine ? [othersLine] : [])].join('\n');
  return { text, tokens: counter.countText(text) };
}

/** The longest section-cut excerpt within `budget` tokens; characters are a first guess. */
function fitExcerpt(
  space: SegmentSpaceHighlightView,
  budget: number,
  counter: TokenCounter,
): string {
  if (budget <= 0) return '';
  let limit = budget * 4;
  while (limit >= 40) {
    const excerpt = space.excerpt(limit);
    if (!excerpt || counter.countText(excerpt) <= budget) return excerpt;
    limit = Math.floor(limit * 0.7);
  }
  return '';
}

function fitChars(text: string, budget: number, counter: TokenCounter): string {
  if (!text || budget <= 0) return '';
  if (counter.countText(text) <= budget) return text;
  let chars = text.length;
  while (chars > 8) {
    chars = Math.floor(chars / 2);
    const candidate = `${text.slice(0, chars)}…`;
    if (counter.countText(candidate) <= budget) return candidate;
  }
  return '';
}

/**
 * Fits the checkpoint's five sections (12.2) into the summary share. The last
 * one is the retrieval hints: it is what makes cut detail findable again, so it
 * is kept and the cut falls in the body above it (12.9).
 */
function fitSummary(
  sections: readonly { readonly heading: string; readonly body: string }[],
  share: number,
  counter: TokenCounter,
): { readonly text: string; readonly tokens: number } {
  const linesOf = handoffSummarySection;
  const all = sections.flatMap(linesOf);
  const hints = sections.at(-1);
  const full = all.join('\n');
  const summaryCutNote = resolveHandoffSummaryCutNote();
  if (hints === undefined || sections.length < 2 || counter.countText(full) <= share)
    return fitLines(all, share, counter, summaryCutNote);
  const last = linesOf(hints);
  const reserve = Math.min(
    counter.countText(last.join('\n')),
    Math.floor(share * LAST_SECTION_RESERVE),
  );
  const head = fitLines(
    sections.slice(0, -1).flatMap(linesOf),
    Math.max(0, share - reserve),
    counter,
    summaryCutNote,
  );
  const tail = fitLines(last, reserve, counter, summaryCutNote);
  const text = [head.text, tail.text].join('\n');
  return { text, tokens: counter.countText(text) };
}

/** Keeps whole lines from the top until the share is used, then a cut note. */
function fitLines(
  lines: readonly string[],
  share: number,
  counter: TokenCounter,
  cutNote: string,
): { readonly text: string; readonly tokens: number } {
  const full = lines.join('\n');
  if (counter.countText(full) <= share) return { text: full, tokens: counter.countText(full) };
  const kept: string[] = [];
  for (const line of lines) {
    const next = [...kept, line, cutNote].join('\n');
    if (counter.countText(next) > share) {
      const room = share - counter.countText([...kept, cutNote].join('\n'));
      const partial = fitChars(line, room, counter);
      if (partial) kept.push(partial);
      break;
    }
    kept.push(line);
  }
  const text = [...kept, cutNote].join('\n');
  return { text, tokens: counter.countText(text) };
}
