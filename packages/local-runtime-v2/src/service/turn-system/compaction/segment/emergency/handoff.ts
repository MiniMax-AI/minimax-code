import {
  BUNNY_HANDOFF_CLOSE,
  BUNNY_HANDOFF_OPEN,
  EMERGENCY_PREVIOUS_SUMMARY_HEADING,
  EMERGENCY_PREVIOUS_SUMMARY_HEADING_EN,
  HANDOFF_INCIDENT_HEADING,
  HANDOFF_INCIDENT_HEADING_EN,
  HANDOFF_SECTIONS_AFTER_SUMMARY,
  HANDOFF_SUMMARY_HEADING,
  HANDOFF_SUMMARY_HEADING_EN,
  incidentNoteText,
  INCIDENT_TELL_USER_PREFIX,
  INCIDENT_TELL_USER_PREFIX_EN,
  INCIDENT_TOLD_USER_BEFORE,
  INCIDENT_TOLD_USER_BEFORE_EN,
  resolveEmergencyPreviousSummaryHeading,
  resolveIncidentToldUserBefore,
  SEGMENT_SUMMARY_HEADINGS,
  SEGMENT_SUMMARY_HEADINGS_EN,
} from '../../../../coordinator-text/index.js';
import type { SegmentRecord, TokenCounter } from '../algorithm/contracts.js';
import { userText } from '../algorithm/transcript.js';
import type { EmergencyFailureCategory, EmergencyRebuildLevel, HistoryRepair } from '../ports.js';

/** Most incident notes a header carries, and their token limit together (spec 5.2). */
const MAX_INCIDENTS = 3;
const INCIDENT_SECTION_TOKENS = 1_000;
/** Lines this short are not cut further. */
const MIN_CUT_LINE = 16;

/** What a new segment carries over from the header it replaces (spec 4.1, 5.2). */
export interface CarriedHandoff {
  readonly sections: readonly { readonly heading: string; readonly body: string }[];
  /** Earlier incident notes, newest first, each as rendered. */
  readonly incidents: readonly string[];
}

/**
 * Reads the summary and incident notes of the header at the head of the
 * active segment: a Bunny header's sections as they were written, a summary
 * in another format whole as one section, nothing without a header.
 */
export function readCarriedHandoff(records: readonly SegmentRecord[]): CarriedHandoff {
  const head = records[0]?.message;
  if (head?.role !== 'compactionSummary') return { sections: [], incidents: [] };
  const text = userText(head);
  if (!text.trimStart().startsWith(BUNNY_HANDOFF_OPEN)) {
    return text.trim()
      ? {
          sections: [{ heading: resolveEmergencyPreviousSummaryHeading(), body: text.trim() }],
          incidents: [],
        }
      : { sections: [], incidents: [] };
  }
  return { sections: summarySections(text), incidents: incidentBlocks(text) };
}

const KNOWN_HEADINGS = new Set<string>([
  ...SEGMENT_SUMMARY_HEADINGS,
  ...SEGMENT_SUMMARY_HEADINGS_EN,
  EMERGENCY_PREVIOUS_SUMMARY_HEADING,
  EMERGENCY_PREVIOUS_SUMMARY_HEADING_EN,
]);

function summarySections(header: string): CarriedHandoff['sections'] {
  // A carried summary may hold `## ` lines of its own: it ends at the header's next section.
  const body = sectionText(header, [HANDOFF_SUMMARY_HEADING, HANDOFF_SUMMARY_HEADING_EN], (line) =>
    HANDOFF_SECTIONS_AFTER_SUMMARY.includes(line),
  );
  if (!body) return [];
  const sections: { heading: string; lines: string[] }[] = [];
  for (const line of body.split('\n')) {
    const heading = /^### (.+)$/u.exec(line)?.[1]?.trim();
    if (heading && KNOWN_HEADINGS.has(heading)) sections.push({ heading, lines: [] });
    else if (sections.length > 0) sections.at(-1)!.lines.push(line);
  }
  if (sections.length > 0) {
    return sections.map((section) => ({
      heading: section.heading,
      body: section.lines.join('\n').trim(),
    }));
  }
  // Only the note a segment without a summary writes: nothing to carry.
  return isParenthesizedPlaceholder(body)
    ? []
    : [{ heading: resolveEmergencyPreviousSummaryHeading(), body }];
}

function isParenthesizedPlaceholder(body: string): boolean {
  if (body.includes('\n')) return false;
  const fullWidth = body.startsWith('（') && body.endsWith('）');
  const ascii = body.startsWith('(') && body.endsWith(')');
  return fullWidth || ascii;
}

/**
 * Earlier incident notes as they were, except what Bunny was to tell the
 * user: by the next rebuild it has usually said it, so a carried note asks
 * only when it has not (spec 5.4).
 */
function incidentBlocks(header: string): string[] {
  const body = sectionText(
    header,
    [HANDOFF_INCIDENT_HEADING, HANDOFF_INCIDENT_HEADING_EN],
    (line) => /^## /u.test(line),
  );
  if (!body) return [];
  const blocks: string[][] = [];
  for (const line of body.split('\n')) {
    const isTellLine =
      line.startsWith(INCIDENT_TELL_USER_PREFIX) || line.startsWith(INCIDENT_TELL_USER_PREFIX_EN);
    const alreadyCarried =
      line === INCIDENT_TOLD_USER_BEFORE || line === INCIDENT_TOLD_USER_BEFORE_EN;
    const carried = isTellLine && !alreadyCarried ? resolveIncidentToldUserBefore() : line;
    if (line.startsWith('### ')) blocks.push([line]);
    else blocks.at(-1)?.push(carried);
  }
  return blocks.map((lines) => lines.join('\n').trim());
}

/** The text under any matching `## heading` up to the line that ends it or the header's end. */
function sectionText(
  header: string,
  headings: readonly string[],
  ends: (line: string) => boolean,
): string {
  const lines = header.split('\n');
  const start = lines.findIndex((line) => headings.includes(line));
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith(BUNNY_HANDOFF_CLOSE) || ends(line));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

/** One incident as the note records it (spec 5.1). */
export interface EmergencyIncident {
  readonly occurredAtMs: number;
  readonly turnId: string;
  readonly category: EmergencyFailureCategory;
  readonly errorCode?: number;
  readonly excerpt: string;
  readonly level: EmergencyRebuildLevel;
  /** Records replaced or removed, by kind. */
  readonly replaced: Readonly<Record<string, number>>;
  /** The user's unreplied content the rebuild could not keep as it was (spec 5.1, 5.4). */
  readonly affected?: readonly AffectedUserContent[];
  /** The history repair the rebuild follows (spec 6.2, 6.3). */
  readonly repair?: HistoryRepair;
}

/**
 * One user message the rebuild could not keep as it was: its display message
 * ID, the names of the attachments it replaced, and whether its own words
 * became a head-and-tail preview or went into a file (4.3, 4.5).
 */
export interface AffectedUserContent {
  readonly messageId: string;
  readonly names: readonly string[];
  /** Its images and videos became placeholders (4.4). */
  readonly media: boolean;
  readonly shortened?: 'preview' | 'file';
}

/**
 * The incident note of one emergency rebuild (spec 5.1). Given a counter, it
 * fits the incident section's 1k tokens (5.2): only the affected content can
 * make it that long, and then as many messages as fit are named and the note
 * says how many more there are; their placeholders in the conversation still
 * name each file.
 */
export function renderIncident(
  incident: EmergencyIncident,
  formatTime: (ms: number) => string,
  counter?: TokenCounter,
): string {
  const all = incident.affected?.length ?? 0;
  const fits = (listed: number) =>
    !counter ||
    counter.countText(renderNote(incident, formatTime, listed)) <= INCIDENT_SECTION_TOKENS;
  if (fits(all)) return renderNote(incident, formatTime, all);
  let low = 0;
  let high = all;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return renderNote(incident, formatTime, low);
}

/** The note naming the first `listed` affected messages one by one. */
function renderNote(
  incident: EmergencyIncident,
  formatTime: (ms: number) => string,
  listed: number,
): string {
  const affected = incident.affected ?? [];
  return incidentNoteText({
    time: formatTime(incident.occurredAtMs),
    turnId: incident.turnId,
    category: incident.category,
    ...(incident.errorCode === undefined ? {} : { errorCode: incident.errorCode }),
    excerpt: incident.excerpt.replace(/\s+/gu, ' '),
    level: incident.level,
    replaced: Object.entries(incident.replaced)
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => ({ kind, count })),
    ...(incident.repair ? { repair: incident.repair } : {}),
    ...(affected.length > 0
      ? {
          affected: {
            named: affected.slice(0, listed),
            unlisted: affected.length - listed,
            media: affected.some((item) => item.media),
          },
        }
      : {}),
  });
}

/**
 * The incident section: the newest note first, at most three, within 1k
 * tokens together; the oldest go first when they do not fit (spec 5.2). A
 * newest note over the limit on its own is shortened to fit.
 */
export function fitIncidents(notes: readonly string[], counter: TokenCounter): string {
  const [newest, ...older] = notes.slice(0, MAX_INCIDENTS);
  if (newest === undefined) return '';
  const kept = [fitNote(newest, counter)];
  for (const note of older) {
    if (counter.countText([...kept, note].join('\n\n')) > INCIDENT_SECTION_TOKENS) break;
    kept.push(note);
  }
  return kept.join('\n\n');
}

/** Halves the note's longest line until it fits; every line keeps its start. */
function fitNote(note: string, counter: TokenCounter): string {
  const lines = note.split('\n').map((line) => Array.from(line));
  while (
    counter.countText(lines.map((line) => line.join('')).join('\n')) > INCIDENT_SECTION_TOKENS
  ) {
    const longest = lines.reduce((top, line) => (line.length > top.length ? line : top));
    if (longest.length <= MIN_CUT_LINE) break;
    longest.splice(Math.floor(longest.length / 2), Infinity, '…');
  }
  return lines.map((line) => line.join('')).join('\n');
}
