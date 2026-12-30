import type {
  SegmentLedgerCloseReason,
  SegmentLedgerKind,
  ParsedSegmentCheckpoint,
  ParsedLedgerOperation,
  ParsedMediaDescription,
} from './contracts.js';
import {
  SEGMENT_LEDGER_BLOCK,
  SEGMENT_MEDIA_BLOCK,
  SEGMENT_SUMMARY_HEADINGS,
  SEGMENT_SUMMARY_HEADINGS_EN,
  SEGMENT_UNSEEN_MEDIA_PREFIX,
  SEGMENT_UNSEEN_MEDIA_PREFIX_EN,
} from '../../../../coordinator-text/index.js';

/**
 * The output broke the Bunny protocol; the whole result is discarded (12.1). The message names
 * the broken rule and is traced as written, so it is a fixed phrase with at most a line or
 * section number this parser counted: nothing the output wrote goes into it.
 * @internal Exported for the rebuild pipeline, which traces the message, and for focused tests.
 */
export class SegmentCheckpointFormatError extends Error {
  override readonly name: string = 'SegmentCheckpointFormatError';
}

/** Per-entry semantic/value error on a valid JSON ledger object: dropped individually (R10). */
class SegmentLedgerEntryValueError extends SegmentCheckpointFormatError {
  override readonly name = 'SegmentLedgerEntryValueError';
}

const LEDGER_KINDS = new Set<SegmentLedgerKind>([
  'correction',
  'constraint',
  'open_question',
  'context_gap',
]);
const CLOSE_REASONS = new Set<SegmentLedgerCloseReason>(['done', 'answered', 'withdrawn']);
const MAX_TEXT_CHARS = 4_000;

/**
 * Strict parser of a Bunny compaction response. Structural deviations (missing,
 * reordered, duplicated or empty sections, stray text, malformed or non-object
 * JSON lines, invalid media lines) throw {@link SegmentCheckpointFormatError}
 * and discard the whole checkpoint; there is no lenient fallback beyond an
 * unclosed empty media block at the very end. Within `<ledger_delta>`, per-entry
 * operation, field or value errors on valid JSON objects are dropped
 * individually into `droppedLedger` without voiding sibling entries (R10);
 * ledger state and message-index checks happen later, per entry.
 */
export function parseSegmentCheckpoint(text: string): ParsedSegmentCheckpoint {
  const normalized = text.replace(/\r\n?/gu, '\n').trim();
  const ledgerStart = normalized.indexOf(`<${SEGMENT_LEDGER_BLOCK}>`);
  if (ledgerStart < 0) throw new SegmentCheckpointFormatError('ledger block is missing');
  const sections = parseSections(normalized.slice(0, ledgerStart));
  const blocks = parseBlocks(normalized.slice(ledgerStart));
  const { ledger, droppedLedger } = parseLedgerLines(blocks.ledger);
  return {
    sections,
    ledger,
    media: blocks.media.map(parseMediaLine),
    ...(droppedLedger > 0 ? { droppedLedger } : {}),
  };
}

function parseSections(head: string): ParsedSegmentCheckpoint['sections'] {
  const lines = head.trim().split('\n');
  const sections: { heading: string; body: string[] }[] = [];
  for (const line of lines) {
    const heading = /^## (.+)$/u.exec(line)?.[1]?.trim();
    if (heading !== undefined) {
      sections.push({ heading, body: [] });
      continue;
    }
    const current = sections.at(-1);
    if (!current) {
      if (line.trim()) throw new SegmentCheckpointFormatError('text before the first section');
      continue;
    }
    current.body.push(line);
  }
  if (sections.length !== SEGMENT_SUMMARY_HEADINGS.length) {
    throw new SegmentCheckpointFormatError('summary must have exactly five sections');
  }
  const expectedHeadings =
    sections[0]?.heading === SEGMENT_SUMMARY_HEADINGS_EN[0]
      ? SEGMENT_SUMMARY_HEADINGS_EN
      : SEGMENT_SUMMARY_HEADINGS;
  return sections.map((section, index) => {
    if (section.heading !== expectedHeadings[index]) {
      throw new SegmentCheckpointFormatError(`section ${String(index + 1)} heading is wrong`);
    }
    const body = section.body.join('\n').trim();
    if (!body) throw new SegmentCheckpointFormatError(`section "${section.heading}" is empty`);
    return { heading: section.heading, body };
  });
}

function parseBlocks(tail: string): { ledger: string[]; media: string[] } {
  const pattern = new RegExp(
    `^<${SEGMENT_LEDGER_BLOCK}>\\n?([\\s\\S]*?)\\n?</${SEGMENT_LEDGER_BLOCK}>\\s*<${SEGMENT_MEDIA_BLOCK}>\\n?([\\s\\S]*?)\\n?</${SEGMENT_MEDIA_BLOCK}>$`,
    'u',
  );
  const match = pattern.exec(closeTrailingEmptyMediaBlock(tail.trim()));
  if (!match) throw new SegmentCheckpointFormatError('ledger and media blocks are malformed');
  return { ledger: blockLines(match[1] ?? ''), media: blockLines(match[2] ?? '') };
}

/**
 * The one tolerated slip (12.1): output that stops right after opening an
 * empty media block means an empty block. Any content after the opening tag
 * may be cut off, so that output is still rejected.
 */
function closeTrailingEmptyMediaBlock(tail: string): string {
  return tail.endsWith(`<${SEGMENT_MEDIA_BLOCK}>`) ? `${tail}\n</${SEGMENT_MEDIA_BLOCK}>` : tail;
}

function blockLines(body: string): string[] {
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseObject(line: string, label: string): Readonly<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new SegmentCheckpointFormatError(`${label} is not JSON`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SegmentCheckpointFormatError(`${label} is not an object`);
  }
  return value as Readonly<Record<string, unknown>>;
}

type LedgerLineParser = (
  value: Readonly<Record<string, unknown>>,
  label: string,
) => ParsedLedgerOperation;

const LEDGER_LINE_PARSERS = new Map<unknown, LedgerLineParser>([
  ['add', parseLedgerAdd],
  [
    'update',
    (value, label) => {
      expectKeys(value, ['op', 'id', 'text', 'scope', 'source'], label);
      if (value.scope !== undefined) {
        if (typeof value.scope !== 'string' || !isValidScope(value.scope)) {
          throw new SegmentLedgerEntryValueError(`${label} scope is invalid`);
        }
      }
      return {
        op: 'update',
        entryId: requireText(value.id, label),
        text: requireText(value.text, label),
        ...(value.scope === undefined ? {} : { scope: value.scope }),
        source: requireSource(value.source, label),
      };
    },
  ],
  [
    'close',
    (value, label) => {
      expectKeys(value, ['op', 'id', 'reason', 'note', 'source'], label);
      const reason = value.reason;
      if (typeof reason !== 'string' || !CLOSE_REASONS.has(reason as SegmentLedgerCloseReason)) {
        throw new SegmentLedgerEntryValueError(`${label} close reason is unknown`);
      }
      // A blank note is no note: it must not void the whole checkpoint.
      const note = value.note === '' ? undefined : value.note;
      return {
        op: 'close',
        entryId: requireText(value.id, label),
        reason: reason as SegmentLedgerCloseReason,
        ...(note === undefined ? {} : { note: requireText(note, label) }),
        ...(value.source === undefined ? {} : { source: requireSource(value.source, label) }),
      };
    },
  ],
]);

function parseLedgerLines(lines: readonly string[]): {
  readonly ledger: ParsedLedgerOperation[];
  readonly droppedLedger: number;
} {
  const ledger: ParsedLedgerOperation[] = [];
  let droppedLedger = 0;
  lines.forEach((line, index) => {
    const label = `ledger line ${String(index + 1)}`;
    // Malformed / non-object JSON indicates a truncated or corrupt block and still throws.
    const value = parseObject(line, label);
    try {
      const parse = LEDGER_LINE_PARSERS.get(value.op);
      if (!parse) throw new SegmentLedgerEntryValueError(`${label} op is unknown`);
      ledger.push(parse(value, label));
    } catch (error) {
      if (
        error instanceof SegmentLedgerEntryValueError ||
        error instanceof SegmentCheckpointFormatError
      ) {
        droppedLedger += 1;
        return;
      }
      throw error;
    }
  });
  return { ledger, droppedLedger };
}

function validateLedgerAddKindAndScope(
  value: Readonly<Record<string, unknown>>,
  label: string,
): { readonly kind: SegmentLedgerKind; readonly scope: string } {
  const kind = value.kind;
  if (typeof kind !== 'string' || !LEDGER_KINDS.has(kind as SegmentLedgerKind)) {
    throw new SegmentLedgerEntryValueError(`${label} kind is unknown`);
  }
  const typedKind = kind as SegmentLedgerKind;
  const scope = value.scope === undefined ? 'global' : value.scope;
  if (typeof scope !== 'string' || !isValidScope(scope)) {
    throw new SegmentLedgerEntryValueError(`${label} scope is invalid`);
  }
  if (value.replaces !== undefined && typedKind !== 'correction') {
    throw new SegmentLedgerEntryValueError(`${label} replaces is only for corrections`);
  }
  return { kind: typedKind, scope };
}

function parseLedgerAdd(
  value: Readonly<Record<string, unknown>>,
  label: string,
): ParsedLedgerOperation {
  expectKeys(value, ['op', 'kind', 'scope', 'text', 'replaces', 'supersedes', 'source'], label);
  const { kind, scope } = validateLedgerAddKindAndScope(value, label);
  const supersedes =
    value.supersedes === undefined ? undefined : requireText(value.supersedes, label);
  return {
    op: 'add',
    kind,
    scope,
    text: requireText(value.text, label),
    ...(value.replaces === undefined ? {} : { replaces: requireText(value.replaces, label) }),
    ...(supersedes === undefined ? {} : { supersedes }),
    source: requireSource(value.source, label),
  };
}

function parseMediaLine(line: string, index: number): ParsedMediaDescription {
  const label = `media line ${String(index + 1)}`;
  const value = parseObject(line, label);
  expectKeys(value, ['asset', 'source', 'description', 'seen'], label);
  if (typeof value.seen !== 'boolean') {
    throw new SegmentCheckpointFormatError(`${label} seen must be a boolean`);
  }
  const description = requireText(value.description, label);
  if (
    !value.seen &&
    !description.startsWith(SEGMENT_UNSEEN_MEDIA_PREFIX) &&
    !description.startsWith(SEGMENT_UNSEEN_MEDIA_PREFIX_EN)
  ) {
    throw new SegmentCheckpointFormatError(`${label} must say the content was not seen`);
  }
  return {
    assetId: requireText(value.asset, label),
    source: requireSource(value.source, label),
    description,
    seen: value.seen,
  };
}

function isValidScope(scope: string): boolean {
  return scope === 'global' || /^space:\S+$/u.test(scope);
}

function expectKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    // The key is the output's own text: the message says only that there is one.
    if (!allowed.includes(key)) {
      throw new SegmentCheckpointFormatError(`${label} has an unexpected field`);
    }
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT_CHARS) {
    throw new SegmentCheckpointFormatError(`${label} text is invalid`);
  }
  return value.trim();
}

function requireSource(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new SegmentCheckpointFormatError(`${label} source must be a message number`);
  }
  return value;
}
