import { estimateCharsToTokensCjkAware } from '@mavis/context-manager';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';

import {
  defaultSearchTokenizer,
  findTermMessages,
  formatMessageTime,
  indexedMessageTime,
  snippetAround,
  type SearchTokenizer,
  type TermMessage,
} from '../../session-system/index.js';
import type { AppDb } from '../../../infra/db/client.js';
import { recallPointerLine } from '../../coordinator-text/index.js';
import { RECALL_POINTERS_HEADER } from '../../turn-system/index.js';

export interface PrecheckPointer {
  /** Display message ID; `conversation_read` takes it. */
  readonly messageId: string;
  readonly time: string;
  readonly snippet: string;
}

interface PrecheckTrace {
  /** Rare-term candidates taken from the user's text. */
  readonly extractedTerms: number;
  /** Candidates rare enough in the index to count. */
  readonly rareTerms: number;
  readonly trusted: boolean;
  readonly pointers: number;
  readonly failed?: true;
}

export interface PrecheckResult {
  readonly pointers: readonly PrecheckPointer[];
  readonly trace: PrecheckTrace;
}

export interface PrecheckInput {
  readonly sessionId: string;
  readonly userText: string;
  /** Display message IDs already in the front context; they are never pointed to. */
  readonly frontContextMessageIds: ReadonlySet<string> | readonly string[];
  /**
   * Display message IDs of the message being sent. It may already be indexed;
   * neither it nor anything written at or after it is an earlier match.
   */
  readonly currentMessageIds?: readonly string[];
}

type TermKind = 'entity' | 'word';
interface Term {
  readonly text: string;
  readonly kind: TermKind;
}

const MAX_TERMS = 12;
const MAX_POINTERS = 3;
/** A term in more messages than this is not rare. */
const RARE_MAX_MESSAGES = 5;
/** An entity term in at most this many messages is very rare: one is enough. */
const VERY_RARE_MAX_MESSAGES = 2;
const POINTER_TOKEN_BUDGET = 400;
const POINTER_SNIPPET_CHARS = 120;
const RECALL_CUES_ZH = /之前|上次|那天|说过|定的|还记得/u;
const RECALL_CUES_EN =
  /之前|上次|那天|说过|定的|还记得|\b(?:before|earlier|previously|last time|that day|remember|we agreed|you said)\b/iu;
const TASK_ID = /\b(?:tsk|mvs|ses|task)[_-][A-Za-z0-9_-]{3,}\b/giu;
const PATH = /(?:[A-Za-z]:)?(?:[\w.-]+[\\/])+[\w.-]+/gu;
const FILE_NAME = /\b[\w-]+\.[A-Za-z][A-Za-z0-9]{0,7}\b/gu;
const VERSION = /\bv?\d+(?:\.\d+){1,3}(?:-[\w.]+)?\b/giu;
const NUMBER = /\b\d{3,}\b/gu;
const IDENTIFIER = /\b[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/gu;
const ASCII_WORD = /\b[A-Za-z]{4,}\b/gu;
const HAN_WORD = /^\p{Script=Han}{2,}$/u;
const HAN_RUN = /\p{Script=Han}{2,}/gu;
const COMMON_WORDS = new Set([
  '之前',
  '上次',
  '那天',
  '说过',
  '定的',
  '还记得',
  '记得',
  '我们',
  '你们',
  '他们',
  '这个',
  '那个',
  '什么',
  '怎么',
  '怎么样',
  '为什么',
  '可以',
  '一下',
  '现在',
  '今天',
  '明天',
  '昨天',
  '还是',
  '就是',
  '已经',
  '没有',
  '因为',
  '所以',
  '但是',
  '如果',
  '然后',
  '时候',
  '一个',
  '这样',
  '那样',
  '问题',
  '东西',
  '知道',
  '觉得',
  '需要',
  '看看',
  '一起',
  '帮我',
  '那里',
  '这里',
]);
const COMMON_ASCII_ZH = new Set([
  'this',
  'that',
  'with',
  'from',
  'have',
  'what',
  'when',
  'please',
]);
const COMMON_ASCII_EN = new Set([
  ...COMMON_ASCII_ZH,
  'before',
  'earlier',
  'previously',
  'remember',
  'agreed',
]);

/**
 * Runtime pre-check of a user message (spec 15.7): no model call. Rare terms from the
 * text are looked up outside the front context; a message is trusted when it holds two
 * rare terms or one very rare entity (one rare term after a recall cue such as 之前).
 * Any failure returns no pointers, so the round goes on as if nothing was found.
 */
export function precheckConversation(
  db: AppDb,
  input: PrecheckInput,
  tokenizer: SearchTokenizer = defaultSearchTokenizer(),
): PrecheckResult {
  let extracted = 0;
  try {
    const terms = extractTerms(input.userText, tokenizer);
    extracted = terms.length;
    return lookUp(db, input, terms, tokenizer);
  } catch {
    return {
      pointers: [],
      trace: { extractedTerms: extracted, rareTerms: 0, trusted: false, pointers: 0, failed: true },
    };
  }
}

/** The pointer section of a delta block or a hidden pointer message; empty without pointers. */
const RECALL_POINTERS_HEADER_EN =
  'Potentially relevant earlier conversation (each line is only a truncated excerpt and usually omits the conclusion; call conversation_read to read the original message before answering, quoting, or paraphrasing):';

export function renderPrecheckPointers(pointers: readonly PrecheckPointer[]): string {
  if (pointers.length === 0) return '';
  const header = isBunnyEnglishLocale() ? RECALL_POINTERS_HEADER_EN : RECALL_POINTERS_HEADER;
  return [header, ...pointers.map(recallPointerLine)].join('\n');
}

function extractTerms(text: string, tokenizer: SearchTokenizer): Term[] {
  const terms = new Map<string, Term>();
  const add = (value: string, kind: TermKind) => {
    const key = value.toLowerCase();
    if (!terms.has(key) && terms.size < MAX_TERMS) terms.set(key, { text: value, kind });
  };
  let rest = text;
  for (const pattern of [TASK_ID, PATH, FILE_NAME, VERSION, NUMBER, IDENTIFIER]) {
    for (const match of rest.matchAll(pattern)) add(match[0], 'entity');
    // Parts of an entity (the words of pricing-engine) are not terms of their own.
    rest = rest.replace(pattern, ' ');
  }
  for (const match of rest.matchAll(ASCII_WORD)) {
    const commonAscii = isBunnyEnglishLocale() ? COMMON_ASCII_EN : COMMON_ASCII_ZH;
    if (!commonAscii.has(match[0].toLowerCase())) add(match[0], 'word');
  }
  for (const word of chineseWords(rest, tokenizer)) add(word, 'word');
  return [...terms.values()];
}

function chineseWords(text: string, tokenizer: SearchTokenizer): string[] {
  const words = tokenizer.segmentsWords
    ? tokenizer.words(text).map((token) => token.text)
    : [...text.matchAll(HAN_RUN)].flatMap((match) => bigrams(match[0]));
  return words.filter((word) => HAN_WORD.test(word) && !COMMON_WORDS.has(word));
}

function bigrams(run: string): string[] {
  const characters = Array.from(run);
  return characters.slice(0, -1).map((character, index) => character + characters[index + 1]);
}

interface Candidate {
  readonly message: TermMessage;
  readonly terms: Term[];
}

function lookUp(
  db: AppDb,
  input: PrecheckInput,
  terms: readonly Term[],
  tokenizer: SearchTokenizer,
): PrecheckResult {
  const front = new Set(input.frontContextMessageIds);
  const candidates = new Map<string, Candidate>();
  const matches = earlierMatches(db, input, tokenizer);
  let rareTerms = 0;
  for (const term of terms) {
    const messages = matches(term);
    if (messages.length === 0 || messages.length > RARE_MAX_MESSAGES) continue;
    rareTerms += 1;
    const isVeryRare = term.kind === 'entity' && messages.length <= VERY_RARE_MAX_MESSAGES;
    for (const message of messages) {
      if (front.has(message.messageId)) continue;
      const candidate = candidates.get(message.messageId) ?? { message, terms: [] };
      candidate.terms.push(isVeryRare ? { ...term, kind: 'entity' } : { ...term, kind: 'word' });
      candidates.set(message.messageId, candidate);
    }
  }
  const recallCues = isBunnyEnglishLocale() ? RECALL_CUES_EN : RECALL_CUES_ZH;
  const cue = recallCues.test(input.userText);
  const trusted = [...candidates.values()]
    .filter((candidate) => isTrusted(candidate, cue))
    .sort(
      (left, right) =>
        right.terms.length - left.terms.length ||
        right.message.createdAtMs - left.message.createdAtMs,
    )
    .slice(0, MAX_POINTERS);
  const pointers = fitPointers(trusted);
  return {
    pointers,
    trace: {
      extractedTerms: terms.length,
      rareTerms,
      trusted: trusted.length > 0,
      pointers: pointers.length,
    },
  };
}

/**
 * Up to one more than the rare limit of the messages holding a term, written
 * before the message being sent. That message is usually indexed already, and
 * counting it would make every term of its own text look rare.
 */
function earlierMatches(
  db: AppDb,
  input: PrecheckInput,
  tokenizer: SearchTokenizer,
): (term: Term) => TermMessage[] {
  const beforeMs = indexedMessageTime(db, input.sessionId, input.currentMessageIds ?? []);
  return (term) =>
    findTermMessages(db, {
      sessionId: input.sessionId,
      term: term.text,
      limit: RARE_MAX_MESSAGES + 1,
      ...(beforeMs === undefined ? {} : { beforeMs }),
      tokenizer,
    });
}

function isTrusted(candidate: Candidate, cue: boolean): boolean {
  if (candidate.terms.some((term) => term.kind === 'entity')) return true;
  return candidate.terms.length >= (cue ? 1 : 2);
}

function fitPointers(candidates: readonly Candidate[]): PrecheckPointer[] {
  for (let limit = POINTER_SNIPPET_CHARS; ; limit -= 10) {
    const pointers = pointersWithin(candidates, limit);
    if (
      estimateCharsToTokensCjkAware(renderPrecheckPointers(pointers)) <= POINTER_TOKEN_BUDGET ||
      limit <= 20
    )
      return pointers;
  }
}

function pointersWithin(candidates: readonly Candidate[], limit: number): PrecheckPointer[] {
  return candidates.map(({ message, terms }) => ({
    messageId: message.messageId,
    time: formatMessageTime(message.createdAtMs),
    snippet: oneLine(message.body, firstTermOffset(message.body, terms), limit),
  }));
}

/**
 * The snippet, and how much original text it was cut from. A snippet that leaves
 * text out says so: cut ends alone read as a short complete message, and a model
 * that takes one for the whole message answers from the excerpt instead of reading
 * the original.
 */
function oneLine(body: string, center: number, limit: number): string {
  const snippet = snippetAround(body, center, limit).replace(/\s+/gu, ' ');
  const total = Array.from(body).length;
  if (total <= limit) return snippet;
  return isBunnyEnglishLocale()
    ? `${snippet} (${total} chars total)`
    : `${snippet}（原文 ${total} 字）`;
}

function firstTermOffset(body: string, terms: readonly Term[]): number {
  const lower = body.toLowerCase();
  const offsets = terms
    .map((term) => lower.indexOf(term.text.toLowerCase()))
    .filter((offset) => offset >= 0);
  return offsets.length ? Math.min(...offsets) : 0;
}
