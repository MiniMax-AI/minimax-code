import type { AgentMessage } from '@earendil-works/pi-agent-core';

import {
  RETAINED_FINAL_REPLY,
  RETAINED_FINAL_REPLY_EN,
  RETAINED_FINAL_TEXT_PREFIX_EN,
  RETAINED_FINAL_TEXT_PREFIX_ZH,
  resolveRetainedFinalReply,
  resolveRetainedUserMessage,
  retainedFinalText,
  retainedOlderUserWordsNote,
  parseRetainedOlderUserWordsNote,
  retainedOmission,
  retainedPreview,
  type RetainedOlderUserWordsEntry,
} from '../../../../coordinator-text/index.js';
import type { SegmentRecord, SegmentRecordFacts, TokenCounter } from './contracts.js';
import {
  failedToolCallIds,
  coordinatorVisibleTexts,
  cardConclusions,
  userText,
  userWordsText,
} from './transcript.js';

/** Hidden host record type for text the rebuild rewrote (previews, reports, media, older user words). */
const SEGMENT_NOTE_TYPE = 'bunny_segment_note';

const USER_PASTED_CONTEXT_BLOCKS =
  /<(user-provided-context|mavis-chat-context|html-selection-context|deployed-website-context)\b[^>]*>[\s\S]*?<\/\1>/giu;
const EPHEMERAL_HOST_BLOCKS = /<EPHEMERAL_MESSAGE\b[^>]*>[\s\S]*?<\/EPHEMERAL_MESSAGE>/giu;
const INLINE_ATTACHMENT_TAGS =
  /<attachment\s+name="[^"]*"\s+mime="[^"]*"\s+path="[^"]*"[^>]*>/giu;

/**
 * One retained message: an active record kept verbatim, or a new host record
 * that stands for the record at `from` (its rewrite, note or preview).
 */
type RetainedItem =
  | { readonly kind: 'source'; readonly index: number; readonly message: AgentMessage }
  | { readonly kind: 'new'; readonly from: number; readonly message: AgentMessage };

export interface RetentionInput {
  /** The covered records, position 0 may be the previous header. */
  readonly records: readonly SegmentRecord[];
  readonly facts: SegmentRecordFacts;
  readonly counter: TokenCounter;
  readonly recentTurnsTokens: number;
  readonly userWordsTokens: number;
  /** Asset ID to its one-line description, from this compaction's output. */
  readonly mediaDescriptions: ReadonlyMap<string, string>;
  /** Prefix-cached models: thinking bound to the old prefix is dropped from kept turns. */
  readonly dropThinking: boolean;
  readonly timestamp: number;
  readonly formatTime?: (ms: number) => string;
}

export interface RetentionPlan {
  readonly items: readonly RetainedItem[];
  readonly recentTurnCount: number;
  readonly olderUserWordCount: number;
  /** The last turn did not fit and was reduced to its user message and final text. */
  readonly lastTurnReduced: 'none' | 'final_text' | 'preview';
  readonly recentTokens: number;
  readonly userWordsTokens: number;
}

interface TurnGroup {
  readonly start: number;
  readonly indexes: readonly number[];
}

const PREVIEW_START_CHARS = 600;
const PREVIEW_MIN_CHARS = 24;

/**
 * Retention rules of a Bunny segment rebuild:
 * the most recent complete turns within their share (tool calls and results
 * stay together, delta blocks are removed, reports shrink to their
 * conclusion), at least the last turn, and older user words newest first
 * within their share merged in chronological order into a single
 * `bunny_segment_note` host record with paste blocks stripped.
 */
export function planRetention(input: RetentionInput): RetentionPlan {
  const turns = groupTurns(input.records);
  const conclusions = cardConclusions(input.records);
  const recent: RetainedItem[][] = [];
  let recentTokens = 0;
  let lastTurnReduced: RetentionPlan['lastTurnReduced'] = 'none';
  for (let position = turns.length - 1; position >= 0; position -= 1) {
    const items = turnItems(input, turns[position]!, conclusions);
    const cost = input.counter.countMessages(items.map((item) => item.message));
    if (recentTokens + cost <= input.recentTurnsTokens) {
      recent.unshift(items);
      recentTokens += cost;
      continue;
    }
    if (recent.length === 0) {
      const reduced = reduceLastTurn(input, turns[position]!);
      recent.unshift(reduced.items);
      recentTokens += input.counter.countMessages(reduced.items.map((item) => item.message));
      lastTurnReduced = reduced.mode;
    }
    break;
  }
  const firstRecent = turns.length - recent.length;
  const recentIndexes = new Set(turns.slice(firstRecent).flatMap((turn) => turn.indexes));
  const older = planOlderUserWords(input, recentIndexes);
  return {
    items: [...older.items, ...recent.flat()],
    recentTurnCount: recent.length,
    olderUserWordCount: older.count,
    lastTurnReduced,
    recentTokens,
    userWordsTokens: older.tokens,
  };
}

function groupTurns(records: readonly SegmentRecord[]): TurnGroup[] {
  const turns: { start: number; indexes: number[]; turnId: string }[] = [];
  records.forEach((record, index) => {
    if (
      (index === 0 && record.message.role === 'compactionSummary') ||
      isOlderUserWordsNote(record.message)
    ) {
      return;
    }
    const current = turns.at(-1);
    if (current && current.turnId === record.turnId) current.indexes.push(index);
    else turns.push({ start: index, indexes: [index], turnId: record.turnId });
  });
  return turns;
}

function turnItems(
  input: RetentionInput,
  turn: TurnGroup,
  conclusions: ReadonlyMap<string, string>,
): RetainedItem[] {
  return turn.indexes.flatMap((index): RetainedItem[] => {
    const record = input.records[index]!;
    const { message } = record;
    if (input.facts.isDeltaBlock(message)) return [];
    if (message.role === 'user' && input.facts.classifyUser(record) === 'report') {
      const reduced = input.facts.reduceReport(record, conclusions);
      if (reduced)
        return [
          { kind: 'new', from: index, message: noteMessage(reduced, readTime(message, input)) },
        ];
    }
    if (input.dropThinking && message.role === 'assistant' && hasThinking(message)) {
      return [
        {
          kind: 'new',
          from: index,
          message: { ...message, content: message.content.filter((b) => b.type !== 'thinking') },
        },
      ];
    }
    return [{ kind: 'source', index, message }];
  });
}

/**
 * The last turn alone exceeds the share: keep its user message and Bunny's
 * final visible text; when even those do not fit, keep head and tail previews
 * with the display message ID and a retrieval hint, under new host IDs.
 */
function reduceLastTurn(
  input: RetentionInput,
  turn: TurnGroup,
): { readonly items: RetainedItem[]; readonly mode: 'final_text' | 'preview' } {
  const userIndex =
    turn.indexes.find((index) => isUserWords(input, input.records[index]!)) ??
    turn.indexes.find((index) => input.records[index]!.message.role === 'user');
  const finalText = lastVisibleText(input, turn);
  const userRecord = userIndex === undefined ? undefined : input.records[userIndex];
  const timestamp = input.timestamp;
  const exact: RetainedItem[] = [
    ...(userIndex !== undefined && userRecord
      ? [{ kind: 'source' as const, index: userIndex, message: userRecord.message }]
      : []),
    ...(finalText
      ? [
          {
            kind: 'new' as const,
            from: finalText.index,
            message: noteMessage(retainedFinalText(finalText.text), timestamp),
          },
        ]
      : []),
  ];
  const exactCost = input.counter.countMessages(exact.map((item) => item.message));
  if (exactCost <= input.recentTurnsTokens) return { items: exact, mode: 'final_text' };
  const pieces = [
    ...(userRecord && userIndex !== undefined
      ? [
          {
            label: resolveRetainedUserMessage(),
            id: input.facts.displayMessageId(userRecord),
            text: userWordsText(userRecord.message),
            from: userIndex,
          },
        ]
      : []),
    ...(finalText
      ? [
          {
            label: resolveRetainedFinalReply(),
            id: finalText.displayMessageId,
            text: finalText.text,
            from: finalText.index,
          },
        ]
      : []),
  ];
  const each = Math.max(1, Math.floor(input.recentTurnsTokens / Math.max(1, pieces.length)));
  return {
    items: pieces.map((piece) => ({
      kind: 'new' as const,
      from: piece.from,
      message: noteMessage(fitPreview(piece, each, input.counter), timestamp),
    })),
    mode: 'preview',
  };
}

function lastVisibleText(
  input: RetentionInput,
  turn: TurnGroup,
):
  | { readonly text: string; readonly displayMessageId: string; readonly index: number }
  | undefined {
  const failedCalls = failedToolCallIds(input.records.map((record) => record.message));
  for (let position = turn.indexes.length - 1; position >= 0; position -= 1) {
    const index = turn.indexes[position]!;
    const record = input.records[index]!;
    const text = coordinatorVisibleTexts(record.message, failedCalls).at(-1);
    if (text) return { text, displayMessageId: input.facts.displayMessageId(record), index };
  }
  return undefined;
}

function fitPreview(
  piece: { readonly label: string; readonly id: string; readonly text: string },
  budget: number,
  counter: TokenCounter,
): string {
  let chars = PREVIEW_START_CHARS;
  for (;;) {
    const rendered = renderPreview(piece, chars);
    if (counter.countText(rendered) <= budget || chars <= PREVIEW_MIN_CHARS) return rendered;
    chars = Math.max(PREVIEW_MIN_CHARS, Math.floor(chars / 2));
  }
}

function renderPreview(
  piece: { readonly label: string; readonly id: string; readonly text: string },
  chars: number,
): string {
  return retainedPreview(piece, previewBody(piece.text, chars));
}

/** The head and tail of a text with the length left out between them (12.5). */
export function previewBody(text: string, chars = PREVIEW_START_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length <= chars * 2
    ? trimmed
    : retainedOmission(trimmed.slice(0, chars), trimmed.length - chars * 2, trimmed.slice(-chars));
}

export function isRetainedFinalReply(message: AgentMessage): boolean {
  if (message.role !== 'custom' || Reflect.get(message, 'customType') !== SEGMENT_NOTE_TYPE)
    return false;
  const text = userText(message);
  return (
    text.startsWith(RETAINED_FINAL_TEXT_PREFIX_ZH) ||
    text.startsWith(RETAINED_FINAL_TEXT_PREFIX_EN) ||
    text.startsWith(`${RETAINED_FINAL_REPLY}过长`) ||
    text.startsWith(`${RETAINED_FINAL_REPLY_EN} is too long`)
  );
}

interface CandidateOlderEntry {
  readonly index: number;
  readonly timestamp: number;
  readonly entry: RetainedOlderUserWordsEntry;
}

function isOlderUserWordsNote(message: AgentMessage): boolean {
  return (
    message.role === 'custom' &&
    Reflect.get(message, 'customType') === SEGMENT_NOTE_TYPE &&
    parseRetainedOlderUserWordsNote(userText(message)) !== undefined
  );
}

function carriedOlderEntries(
  input: RetentionInput,
  record: SegmentRecord,
  index: number,
): CandidateOlderEntry[] | undefined {
  if (
    record.message.role !== 'custom' ||
    Reflect.get(record.message, 'customType') !== SEGMENT_NOTE_TYPE
  ) {
    return undefined;
  }
  const parsed = parseRetainedOlderUserWordsNote(userText(record.message));
  if (!parsed) return undefined;
  const timestamp = readTime(record.message, input);
  return parsed.map((entry) => ({
    index,
    timestamp,
    entry: {
      ...entry,
      attachments: entry.attachments.map((asset) => {
        const description = asset.description ?? input.mediaDescriptions.get(asset.assetId);
        return {
          assetId: asset.assetId,
          name: asset.name,
          ...(description === undefined ? {} : { description }),
        };
      }),
    },
  }));
}

function collectCandidateOlderEntries(
  input: RetentionInput,
  recentIndexes: ReadonlySet<number>,
): CandidateOlderEntry[] {
  const candidates: CandidateOlderEntry[] = [];
  for (let index = input.records.length - 1; index >= 0; index -= 1) {
    const record = input.records[index]!;
    const carried = carriedOlderEntries(input, record, index);
    if (carried) {
      for (let i = carried.length - 1; i >= 0; i -= 1) candidates.push(carried[i]!);
      continue;
    }
    if (recentIndexes.has(index) || !isUserWords(input, record)) continue;
    const entry = olderUserEntry(input, record, index);
    if (entry) candidates.push(entry);
  }
  return candidates;
}

function planOlderUserWords(
  input: RetentionInput,
  recentIndexes: ReadonlySet<number>,
): { readonly items: RetainedItem[]; readonly count: number; readonly tokens: number } {
  if (input.userWordsTokens <= 0) return { items: [], count: 0, tokens: 0 };
  const selected: CandidateOlderEntry[] = [];
  let mergedMessage: AgentMessage | undefined;
  let tokens = 0;

  for (const candidate of collectCandidateOlderEntries(input, recentIndexes)) {
    const nextEntries = [candidate, ...selected];
    const timestamp = nextEntries.at(-1)!.timestamp;
    const nextMessage = noteMessage(
      retainedOlderUserWordsNote(nextEntries.map((item) => item.entry)),
      timestamp,
    );
    const nextTokens = input.counter.countMessages([nextMessage]);
    if (nextTokens > input.userWordsTokens) break;
    selected.unshift(candidate);
    mergedMessage = nextMessage;
    tokens = nextTokens;
  }

  if (selected.length === 0 || !mergedMessage) {
    return { items: [], count: 0, tokens: 0 };
  }

  return {
    items: [{ kind: 'new', from: selected[0]!.index, message: mergedMessage }],
    count: selected.length,
    tokens,
  };
}

function cleanOlderWords(text: string): string {
  return text
    .replace(EPHEMERAL_HOST_BLOCKS, '')
    .replace(USER_PASTED_CONTEXT_BLOCKS, '')
    .replace(INLINE_ATTACHMENT_TAGS, '')
    .trim();
}

function defaultFormatTimestamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function olderUserEntry(
  input: RetentionInput,
  record: SegmentRecord,
  index: number,
): CandidateOlderEntry | undefined {
  const words = cleanOlderWords(userWordsText(record.message));
  const attachments = input.facts.assetsOf(record).map((asset) => {
    const description = input.mediaDescriptions.get(asset.assetId);
    return {
      assetId: asset.assetId,
      name: asset.name,
      ...(description === undefined ? {} : { description }),
    };
  });
  if (!words && attachments.length === 0) return undefined;
  const timestamp = readTime(record.message, input);
  const format = input.formatTime ?? defaultFormatTimestamp;
  return {
    index,
    timestamp,
    entry: {
      displayMessageId: input.facts.displayMessageId(record),
      time: format(timestamp),
      words,
      attachments,
    },
  };
}

function isUserWords(input: RetentionInput, record: SegmentRecord): boolean {
  if (record.message.role !== 'user') return false;
  const kind = input.facts.classifyUser(record);
  return kind === 'typed' || kind === 'questionnaire';
}

function hasThinking(
  message: AgentMessage,
): message is Extract<AgentMessage, { role: 'assistant' }> {
  return (
    message.role === 'assistant' &&
    Array.isArray(message.content) &&
    message.content.some((block) => block.type === 'thinking')
  );
}

function readTime(message: AgentMessage, input: RetentionInput): number {
  const value = Reflect.get(message, 'timestamp');
  return typeof value === 'number' && Number.isFinite(value) ? value : input.timestamp;
}

/** A hidden host note the model reads as context; it never shows in the main conversation. */
function noteMessage(text: string, timestamp: number): AgentMessage {
  return {
    role: 'custom',
    customType: SEGMENT_NOTE_TYPE,
    content: text,
    display: false,
    timestamp,
  } as AgentMessage;
}
