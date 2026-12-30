/**
 * Reads a `<review-target>` off the task a dispatch asks to review.
 *
 * Nothing here is written by a model: every field comes from the checked task's own stored
 * state, so the reviewer reads what the task really recorded instead of a hand-copied version.
 *
 * `user_selection_refs` is read back out of the dispatching turn's stored user input. The
 * structured anchors behind a chat-stream reference live only in the UI's localStorage
 * (`packages/ui/src/store/chat-stream-selection-context.ts`), and the UI→runtime send path
 * carries one plain string (`packages/ui/src/components/layout/ChatPanel/composer/
 * useChatSendFlow.ts` sends `transportContent` as `content`; the runtime commits it verbatim as
 * the user row's `msg_content`). The reference block that string carries does spell out the
 * referenced message ID, so the refs are parsed from the stored text rather than from a new
 * column: that needs no change to the send contract, the commit contract, the message row or
 * any of its producers, and it reads references a message was already sent with.
 */
import { CHAT_MESSAGE_QUOTE_PREFIX_RE, decodeChatMessageQuoteText } from '@mavis/shared/navigation-text';

import type { WriteReviewGate } from '../write-review/index.js';
import type { AssignmentDispatchModelContext, AssignmentOptions } from './contracts.js';
import { readRoundReply } from './external/round-result.js';
import type { ReviewSelectionRef, ReviewTarget } from './review-target.js';
import { finalReply } from './text-review/report-reply.js';
import { replyRefused } from './text-review/task-text.js';

/** What reading a review target needs; all of it already exists on `AssignmentOptions`. */
export interface ReviewTargetSources {
  readonly externalHarness?: AssignmentOptions['externalHarness'];
  readonly tasks: {
    get(sessionId: string): Promise<
      | {
          readonly goal?: string;
          readonly doneWhen?: readonly string[];
        }
      | undefined
    >;
  };
  readonly assets: (
    sessionId: string,
    turnId?: string,
  ) => Promise<readonly { path: string; role?: 'deliverable' | 'evidence' }[]>;
  readonly facts: {
    lastTurn(sessionId: string): Promise<{ turnId: string; state: string } | undefined>;
    messages(sessionId: string, turnId: string): Promise<readonly unknown[]>;
  };
  readonly messages: {
    listRecent(
      sessionId: string,
      options: { readonly limit: number; readonly role?: string },
    ): Promise<readonly unknown[]>;
  };
  /**
   * The assignment write review. The checked round's reply goes into the review task's first
   * message, which that task sends to the model, so it is read as the report read it.
   */
  readonly writeReview?: {
    readonly report: WriteReviewGate;
    readonly isByokSession?: (sessionId?: string) => Promise<boolean> | boolean;
    readonly isByokDispatch?: (
      input: AssignmentDispatchModelContext,
    ) => Promise<boolean> | boolean;
  };
}

export interface ReviewTargetReadInput extends AssignmentDispatchModelContext {
  /** What this dispatch was asked to check. */
  readonly reviewOf: { readonly sessionId: string; readonly reportKey?: string };
  /** The dispatching (Bunny) Session, whose turn input carries the user's references. */
  readonly callerSessionId: string;
  /** The dispatching Turn; its input is where this turn's references are. */
  readonly callerTurnId?: string;
}

/** How far back this turn's user input is looked for when the dispatch names no Turn. */
const INPUT_LOOKBACK_MESSAGES = 20;

/**
 * The review target as the checked task recorded it. Every read is best-effort: a field that
 * cannot be read is left out of the block, because a review that says less is still a review,
 * while one that fails to dispatch is not.
 */
export async function readReviewTarget(
  sources: ReviewTargetSources,
  input: ReviewTargetReadInput,
): Promise<ReviewTarget> {
  const { sessionId, reportKey } = input.reviewOf;
  const assignment = await read(() => sources.tasks.get(sessionId));
  const materials = reportKey
    ? await readNamedReport(sources, sessionId, reportKey, input)
    : await readLatestRound(sources, sessionId, input);
  const refs = await readSelectionRefs(sources, input);
  return {
    sessionId,
    ...(reportKey ? { reportKey } : {}),
    ...(assignment?.goal ? { goal: assignment.goal } : {}),
    ...(assignment?.doneWhen?.length ? { doneWhen: assignment.doneWhen } : {}),
    ...roundFields(materials),
    ...(refs.length ? { userSelectionRefs: refs } : {}),
  };
}

/** The part of the block one round's materials fill; a field with nothing recorded is left out. */
function roundFields(materials: RoundMaterials): Partial<ReviewTarget> {
  return {
    ...(materials.reply.length ? { finalReply: materials.reply } : {}),
    ...(materials.withheld ? { replyWithheld: true as const } : {}),
    ...roundFiles(materials.files ?? []),
    ...(materials.turnId ? { roundTurnId: materials.turnId } : {}),
    // A withheld reply is material the reviewer does not get, so the block says so as well.
    ...(materials.unavailable || materials.withheld ? { materialsUnavailable: true as const } : {}),
  };
}

/**
 * The round's files, grouped by declared role once any of them carries one; a round that
 * declared no role keeps the single list. Each path once.
 */
function roundFiles(files: NonNullable<RoundMaterials['files']>): Partial<ReviewTarget> {
  const paths = (role?: 'deliverable' | 'evidence') => [
    ...new Set(files.filter((file) => file.role === role).map((file) => file.path)),
  ];
  if (!files.some((file) => file.role)) return files.length ? { files: paths() } : {};
  const unlabeled = paths();
  return {
    deliverables: paths('deliverable'),
    evidence: paths('evidence'),
    ...(unlabeled.length ? { files: unlabeled } : {}),
  };
}

/** One round's reply as the reviewer may read it. */
interface RoundReply {
  readonly reply: readonly string[];
  /** The write review refused the reply, so none of it is handed over. */
  readonly withheld?: true;
}

/** The reply and files of one round of the checked task, or the marker that there are none. */
interface RoundMaterials extends RoundReply {
  readonly files: readonly { path: string; role?: 'deliverable' | 'evidence' }[] | undefined;
  /**
   * The Turn the reply and the files were both read from, when the dispatch named no report and
   * the round is therefore named nowhere else. A named report already carries its Turn in its key.
   */
  readonly turnId?: string;
  /**
   * The dispatch named a report whose own round could not be located. Nothing stands in for
   * it: another round's reply or files are never handed over labelled as that report.
   */
  readonly unavailable?: true;
}

/**
 * The round a report key names, read from that round and from nowhere else.
 *
 * Every producer of a report key writes it as `<sessionId>:<turnId>:<state>`
 * (`report.service.ts` for a delivered report, `assignment.service.ts` for a conclusion),
 * so the round under review is read off the key itself and both the reply and the delivered
 * files are read with that same Turn. A key of any other shape — the failed-report variant
 * carries the error text in place of the round state — names no round this can find, and
 * neither does a key whose round recorded nothing: both degrade explicitly instead.
 */
async function readNamedReport(
  sources: ReviewTargetSources,
  sessionId: string,
  reportKey: string,
  dispatch: AssignmentDispatchModelContext,
): Promise<RoundMaterials> {
  const turnId = reportKeyTurn(sessionId, reportKey);
  const reply = turnId ? await boundReply(sources, sessionId, turnId, dispatch) : undefined;
  if (!turnId || reply === undefined) return { reply: [], files: undefined, unavailable: true };
  return {
    ...reply,
    files: await read(() => sources.assets(sessionId, turnId)),
  };
}

/**
 * The checked task's latest round; used only when the dispatch names no report.
 *
 * The reply and the delivered files are read with that same Turn, and with no Turn to read by
 * there is nothing to hand over at all: neither another round's reply nor its files are
 * labelled as this round's. Reading the Session as a whole instead would put an unlabelled
 * round's materials in a block that says it is the round under review — a task that delivered
 * a draft in one round and the final version in the next would hand the reviewer both, and a
 * review that passes on those is worse than one that finds nothing.
 *
 * With no round located, the block carries the same explicit degradation line the named-report
 * path uses, so the reviewer can see the materials are missing rather than read a round nobody
 * named. That line promises no other round's reply or files were injected, and both paths keep
 * that promise.
 */
async function readLatestRound(
  sources: ReviewTargetSources,
  sessionId: string,
  dispatch: AssignmentDispatchModelContext,
): Promise<RoundMaterials> {
  const last = await read(() => sources.facts.lastTurn(sessionId));
  if (!last) return { reply: [], files: undefined, unavailable: true };
  const reply = await boundReply(sources, sessionId, last.turnId, dispatch);
  return {
    ...(reply ?? { reply: [] }),
    // Delivered files are read with the same round as the reply, never across the Session.
    files: await read(() => sources.assets(sessionId, last.turnId)),
    turnId: last.turnId,
  };
}

/** The Turn a report key names, or undefined when it names none this reader can locate. */
function reportKeyTurn(sessionId: string, reportKey: string): string | undefined {
  const parts = reportKey.split(':');
  if (parts.length !== 3 || parts[0] !== sessionId) return undefined;
  const turnId = parts[1];
  const state = parts[2];
  return turnId && state ? turnId : undefined;
}

/**
 * One round's reply, reviewed and bounded exactly as the task report does it. A reply the review
 * refused is never handed over: the block says so in words for the reviewer, not the notice
 * Bunny got, which points at a task the reviewer cannot open. The report already reviewed this
 * text, and the shared gate remembers that verdict.
 */
async function boundReply(
  sources: ReviewTargetSources,
  sessionId: string,
  turnId: string,
  dispatch: AssignmentDispatchModelContext,
): Promise<RoundReply | undefined> {
  const raw = await read(() => readRoundReply(sources, sessionId, turnId));
  if (raw === undefined) return undefined;
  const byok = (await sources.writeReview?.isByokDispatch?.(dispatch)) === true;
  if (!byok && (await replyRefused(sources.writeReview?.report, raw)))
    return { reply: [], withheld: true };
  return { reply: raw.trim() ? finalReply(raw, sessionId) : [] };
}

/** The references in the dispatching turn's own input, newest input first. */
async function readSelectionRefs(
  sources: ReviewTargetSources,
  input: ReviewTargetReadInput,
): Promise<readonly ReviewSelectionRef[]> {
  const { callerSessionId, callerTurnId } = input;
  const messages = callerTurnId
    ? await read(() => sources.facts.messages(callerSessionId, callerTurnId))
    : await read(() =>
        sources.messages.listRecent(input.callerSessionId, {
          limit: INPUT_LOOKBACK_MESSAGES,
          role: 'user',
        }),
      );
  const texts = (messages ?? [])
    .filter((message) => messageRole(message) === 'user')
    .map(messageText)
    .filter((text): text is string => typeof text === 'string' && text.length > 0);
  return parseSelectionRefs(texts.join('\n'));
}

/** A read that cannot fail the dispatch; a failing read contributes nothing. */
async function read<T>(run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch {
    return undefined;
  }
}

function messageRole(message: unknown): unknown {
  return typeof message === 'object' && message !== null ? Reflect.get(message, 'role') : undefined;
}

function messageText(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const body =
    Reflect.get(message, 'msg_content') ??
    Reflect.get(message, 'msgContent') ??
    Reflect.get(message, 'content');
  return typeof body === 'string' ? body : undefined;
}

// The reference block's shape is owned by the UI formatters; these read it back the same way
// `packages/ui/src/store/chat-context-display.ts` does.

const SURFACE_LINE = /^Surface:\s*([\w-]+)\s*$/u;
const EXCERPT_LINE =
  /^Quoted excerpt(?:\s+\d+)?\s*\(message ([^,]+?), part (\d+)\)(\s+\[activity card\])?:\s*"/u;

interface RefScan {
  readonly lines: readonly string[];
  readonly refs: ReviewSelectionRef[];
  readonly seen: Set<string>;
}

/**
 * Every reference the text carries, in order, each once per message and part.
 *
 * A quoted text may span lines — the formatter escapes quotes and backslashes but not
 * newlines — so the quote is read to its unescaped closing quote rather than to end of line.
 */
export function parseSelectionRefs(text: string): readonly ReviewSelectionRef[] {
  const scan: RefScan = { lines: text.split('\n'), refs: [], seen: new Set<string>() };
  let surface: string | undefined;
  for (let index = 0; index < scan.lines.length; index += 1) {
    const line = scan.lines[index] ?? '';
    const surfaceMatch = SURFACE_LINE.exec(line);
    if (surfaceMatch) {
      surface = surfaceMatch[1];
      continue;
    }
    const match = matchQuoteLine(line);
    if (!match) continue;
    // A quoted text may carry lines of its own, including one shaped like `Surface: ...`.
    // Those belong to the quote, so the scan resumes after the quote rather than reading them
    // as metadata for whatever reference comes next.
    index = appendSelectionRef(scan, index, match, surface);
  }
  return scan.refs;
}

/** A whole-message quote wins over an excerpt on the same line; neither is not a quote. */
function matchQuoteLine(line: string): RegExpExecArray | null {
  return CHAT_MESSAGE_QUOTE_PREFIX_RE.exec(line) ?? EXCERPT_LINE.exec(line);
}

/**
 * Records the reference `match` names, unless it names none or repeats one already read.
 * Returns the last line the quote occupied, so the caller resumes after the quoted text
 * instead of reading lines that belong to it.
 */
function appendSelectionRef(
  scan: RefScan,
  index: number,
  match: RegExpExecArray,
  surface: string | undefined,
): number {
  // Read the quote first: it decides where the scan resumes, even for a reference this
  // scan records nothing for.
  const messageId = match[1]?.trim();
  const quoted = readQuoted(scan.lines, index, match[0].length, messageId);
  if (!messageId) return quoted.lastLine;
  const part = match[2]?.trim() ?? '';
  const key = `${messageId}\u0000${part}`;
  if (scan.seen.has(key)) return quoted.lastLine;
  scan.seen.add(key);
  scan.refs.push({
    messageId,
    ...(surface ? { surface } : {}),
    ...(quoted.text ? { summary: firstSentence(quoted.text) } : {}),
  });
  return quoted.lastLine;
}

/**
 * The quoted text that starts at `start` on `lines[index]`, up to its unescaped closing quote.
 * The formatter escapes `\` and `"` (`quoteText`), so an escaped quote does not end it.
 */
function readQuoted(
  lines: readonly string[],
  index: number,
  start: number,
  messageId?: string,
): { readonly text: string; readonly lastLine: number } {
  let text = (lines[index] ?? '').slice(start);
  let cursor = index;
  for (;;) {
    const end = closingQuote(text);
    if (end >= 0) return { text: decodeChatMessageQuoteText(text.slice(0, end), messageId), lastLine: cursor };
    cursor += 1;
    const next = lines[cursor];
    // An unterminated quote is a truncated or edited block; keep what it does carry.
    if (next === undefined) return { text: decodeChatMessageQuoteText(text, messageId), lastLine: cursor - 1 };
    text += `\n${next}`;
  }
}

/** The index of the first `"` in `text` that no backslash escapes, or -1. */
function closingQuote(text: string): number {
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '"') return index;
  }
  return -1;
}

/** The first sentence, so a reference line stays one line however long the quote is. */
function firstSentence(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.match(/^[^。！？.!?]+[。！？.!?]?/u)?.[0]?.trim() ?? flat;
}
