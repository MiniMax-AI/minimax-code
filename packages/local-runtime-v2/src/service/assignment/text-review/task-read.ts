import { createHash } from 'node:crypto';
import {
  SESSION_MESSAGES_MAX_OUTPUT_CHARS,
  projectSessionMessagesPage,
  sessionMessagesView,
  type SessionMessagesView,
} from '@mavis/agent-tools/desktop';
import { formatBunnyLink } from '@mavis/shared/bunny-links';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import type { WriteReviewGate } from '../../write-review/index.js';
import type { RefusedCopyMatcher } from './refused-copy.js';

/** A stored message as read back, with the fields a withheld copy has to replace. */
export interface ReadMessage {
  readonly msg_id?: unknown;
  readonly msg_content?: unknown;
  readonly msgContent?: unknown;
  readonly content?: unknown;
  readonly thinking_content?: unknown;
  readonly tool_calls?: unknown;
  readonly error?: unknown;
  readonly preparation_error?: unknown;
  readonly undelivered?: unknown;
}

/** The fields a stored message may carry its text in, in the order they are read. */
const BODY_KEYS = ['msg_content', 'msgContent', 'content'] as const;

/** The stored tool call fields a read projects (arguments, streamed arguments, result). */
const TOOL_TEXT_KEYS = ['tool_call_args', 'tool_call_args_delta', 'tool_call_result_data'] as const;

/**
 * What a withheld message keeps: the fields that only name or place it. Every other field (its
 * thinking, failure reasons, any field a read projects later) is dropped, so nothing a read may
 * come to show carries the refused text.
 */
const KEPT_KEYS = [
  'msg_id',
  'parent_msg_id',
  'turn_id',
  'role',
  'msg_type',
  'kind',
  'timestamp',
  'msg_content_source',
  'finish_reason',
  'source',
  'source_message_id',
  'origin',
  'attachments',
] as const;

/** What a withheld tool call keeps besides its withheld texts: its name, ids and status. */
const KEPT_CALL_KEYS = [
  'tool_name',
  'tool_call_id',
  'parent_tool_call_id',
  'tool_call_status',
  'status',
] as const;

/**
 * Projected fields that only name or place a message (ids, role, kind, status, attachment
 * metadata) and are never reviewed; every other text a read returns is.
 */
const UNREVIEWED_KEYS: ReadonlySet<string> = new Set([
  'msg_id',
  'parent_msg_id',
  'turn_id',
  'role',
  'msg_type',
  'kind',
  'msg_content_source',
  'finish_reason',
  'source',
  'source_message_id',
  'origin',
  'attachments',
  'tool_name',
  'tool_call_id',
  'parent_tool_call_id',
  'status',
]);

/** The most characters one review call is sent: the most a read shows of one field. */
const MAX_REVIEW_CHARS = SESSION_MESSAGES_MAX_OUTPUT_CHARS;

/** Between two messages in one text sent for review. */
const MESSAGE_SEPARATOR = '\n\n';

/** What a withheld tool argument or result reads as: still JSON, carrying none of the original. */
const WITHHELD_TOOL_TEXT = JSON.stringify({ withheld: 'write_review' });

/**
 * The review a read goes through, and optionally the messages earlier reads let through, which are
 * not sent again (every message is when absent).
 */
export type TaskReadReview = WriteReviewGate & {
  readonly passed?: PassedReads;
  readonly hasExactRefusal?: (text: string) => boolean;
  readonly getRefusedCopyMatcher?: () => RefusedCopyMatcher | undefined;
};

/** At most this many messages a read let through are remembered (about 64 bytes each). */
const PASSED_READS_LIMIT = 4096;

/**
 * The messages a read let through, by task, message and view, so a page read again (paging back,
 * the same page twice) is not sent to the gateway again. Each entry keeps a digest of what the
 * read returned of the message: a message still being written, or the same message read with a
 * view that returns more of it, is reviewed again. Only a plain pass is remembered; a pass on a
 * gateway outage or deadline is not, so the next read reviews it for real.
 */
export interface PassedReads {
  has(key: string, text: string): boolean;
  add(key: string, text: string): void;
}

export function passedReads(limit = PASSED_READS_LIMIT): PassedReads {
  const seen = new Map<string, string>();
  return {
    has(key, text) {
      const kept = seen.get(key);
      if (kept === undefined || kept !== digest(text)) return false;
      // The most recently read stay longest.
      seen.delete(key);
      seen.set(key, kept);
      return true;
    },
    add(key, text) {
      seen.delete(key);
      seen.set(key, digest(text));
      for (const oldest of seen.keys()) {
        if (seen.size <= limit) break;
        seen.delete(oldest);
      }
    },
  };
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64');
}

/** Where a passed message is remembered: its task, its id and the read's view. */
function passKey(
  taskId: string,
  message: ReadMessage,
  view: SessionMessagesView,
): string | undefined {
  if (typeof message.msg_id !== 'string' || !message.msg_id) return undefined;
  return JSON.stringify([taskId, message.msg_id, view]);
}

/** One text sent for review and the messages of the page it was built from. */
interface ReviewUnit {
  readonly text: string;
  readonly members: readonly number[];
}

/**
 * A page of a task Session, or of a Session under one, as the coordinator reads it (`session
 * messages`), each message the write review refuses replaced by a notice.
 *
 * What this read will return of a message is reviewed, and nothing else: each message is
 * projected as `session messages` projects it for the read's view (its text and failure
 * reasons; an argument preview, or with tool outputs on the arguments and result; the thinking
 * when asked for), and the projection's text is sent. A field the read does not return is not
 * sent to the review, so a hidden field cannot withhold a visible one. A copy of a refused reply
 * read another way (a shell, another tool) is not followed.
 * The page is reviewed in as few calls as fit the review size; a refused call is then narrowed to
 * the messages in it, and when none is refused alone they are all withheld, since together they are
 * what the review refused.
 *
 * A message an earlier read with the same view let through, unchanged since, is not sent again
 * ({@link PassedReads}). A complete copy of a recorded refusal takes precedence over a pass,
 * including a copy that starts in the visible part of a clipped field. Text stored as fragments
 * or rewritten still goes through gateway review.
 *
 * @param taskId the coordinator's task the page belongs to; the notice links to it.
 * @param view what the read returns; the command's defaults when absent.
 */
export async function withheldTaskMessages<M extends ReadMessage>(
  gate: TaskReadReview | undefined,
  taskId: string,
  messages: readonly M[],
  view: SessionMessagesView = sessionMessagesView({}),
): Promise<readonly M[]> {
  if (!gate) return messages;
  const { passed } = gate;
  const projected = messages.map((message) => projectMessageForReview(message, view));
  const texts = projected.map((message) => {
    const parts: string[] = [];
    collectText(message, parts);
    return parts.join('\n');
  });
  const keys = messages.map((message) => passKey(taskId, message, view));
  const exactRefusals = new Set<number>();
  const sent = texts.map((text, index) => {
    if (gate.hasExactRefusal?.(text)) {
      exactRefusals.add(index);
      return '';
    }
    const key = keys[index];
    if (key && passed?.has(key, text)) return '';
    return text;
  });
  const { refused, unsure } = await refusedMessages(gate, sent, reviewUnits(sent));
  const hasRefusedCopy = gate.getRefusedCopyMatcher?.();
  texts.forEach((text, index) => {
    if (refused.has(index)) return;
    if (
      exactRefusals.has(index) ||
      gate.hasExactRefusal?.(text) ||
      (hasRefusedCopy &&
        (hasRefusedCopy(text) ||
          hasClippedRefusedCopy(messages[index]!, view, projected[index], hasRefusedCopy)))
    ) {
      refused.add(index);
      return;
    }
    const key = keys[index];
    if (!unsure.has(index) && key && sent[index]?.trim()) passed?.add(key, text);
  });
  if (refused.size === 0) return messages;
  const notice = withheldMessage(taskId);
  return messages.map((message, index) =>
    refused.has(index) ? withheld(message, notice) : message,
  );
}

/**
 * The indexes of the messages a review refuses, judged and never narrowed, and of those it let
 * through only because the gateway could not judge them (outage, deadline).
 */
async function refusedMessages(
  gate: WriteReviewGate,
  texts: readonly string[],
  units: readonly ReviewUnit[],
): Promise<{ refused: Set<number>; unsure: Set<number> }> {
  // A read has no caller who could act on where a refusal sits, so it is judged, not narrowed:
  // narrowing would only cost serial probes.
  const outcomes = units.length ? await gate.checkAll(units.map((unit) => unit.text)) : [];
  const refused = new Set<number>();
  const unsure = new Set<number>();
  units.forEach((unit, at) => {
    if (outcomes[at]?.kind !== 'allow') unit.members.forEach((member) => unsure.add(member));
  });
  const shared = units.filter((unit, at) => outcomes[at]?.kind === 'block');
  for (const unit of shared)
    if (unit.members.length === 1) unit.members.forEach((m) => refused.add(m));
  const groups = shared.filter((unit) => unit.members.length > 1);
  const alone = await gate.checkAll(
    groups.flatMap((unit) => unit.members.map((member) => texts[member] ?? '')),
  );
  let next = 0;
  for (const unit of groups) {
    const judged = unit.members.map((member) => ({ member, kind: alone[next++]?.kind }));
    const own = judged.filter((entry) => entry.kind === 'block').map((entry) => entry.member);
    (own.length ? own : unit.members).forEach((member) => refused.add(member));
    // A member cleared alone, its group refused only for another, was judged after all.
    for (const entry of judged) if (entry.kind === 'allow') unsure.delete(entry.member);
  }
  return { refused, unsure };
}

/**
 * The page packed into review texts: whole messages joined while they fit, a longer message cut
 * into pieces of its own. Messages with nothing to show are never sent.
 */
function reviewUnits(texts: readonly string[]): ReviewUnit[] {
  const units: ReviewUnit[] = [];
  let open: { text: string; members: number[] } | undefined;
  texts.forEach((text, index) => {
    if (!text.trim()) return;
    if (text.length > MAX_REVIEW_CHARS) {
      for (let at = 0; at < text.length; at += MAX_REVIEW_CHARS)
        units.push({ text: text.slice(at, at + MAX_REVIEW_CHARS), members: [index] });
      return;
    }
    if (open && open.text.length + MESSAGE_SEPARATOR.length + text.length <= MAX_REVIEW_CHARS) {
      open.text += MESSAGE_SEPARATOR + text;
      open.members.push(index);
      return;
    }
    open = { text, members: [index] };
    units.push(open);
  });
  return units;
}

function projectMessageForReview(message: ReadMessage, view: SessionMessagesView) {
  return projectSessionMessagesPage({ messages: [message] }, view).messages?.[0];
}

/** Check full fields only for copies overlapping the prefix this view returns. */
function hasClippedRefusedCopy(
  message: ReadMessage,
  view: SessionMessagesView,
  visible: ReturnType<typeof projectMessageForReview>,
  hasRefusedCopy: RefusedCopyMatcher,
): boolean {
  if (!visible) return false;
  const visibleCalls = toolCalls(visible);
  const clippedCall = visibleCalls.some(
    (call) =>
      call.args_truncated === true ||
      call.result_truncated === true ||
      (typeof call.args_preview === 'string' &&
        typeof call.args_chars === 'number' &&
        call.args_preview.length < call.args_chars),
  );
  if (!clippedCall && visible.thinking_truncated !== true) return false;
  const full = projectMessageForReview(message, {
    ...view,
    includeToolOutputs: true,
    maxOutputChars: Number.MAX_SAFE_INTEGER,
  });
  if (!full) return false;
  const matches = (text: unknown, prefix: unknown) =>
    typeof text === 'string' &&
    typeof prefix === 'string' &&
    text.length > prefix.length &&
    text.startsWith(prefix) &&
    hasRefusedCopy(text, prefix.length);
  return (
    matches(full.thinking_content, visible.thinking_content) ||
    toolCalls(full).some((call, index) => {
      const projected = visibleCalls[index];
      return (
        matches(call.args, projected?.args ?? projected?.args_preview) ||
        matches(call.result, projected?.result)
      );
    })
  );
}

/** Every non-empty string under a projected value, skipping the fields that only name it. */
function collectText(value: unknown, into: string[]): void {
  if (typeof value === 'string') {
    if (value !== '') into.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, into);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, item] of Object.entries(value))
    if (!UNREVIEWED_KEYS.has(key)) collectText(item, into);
}

function toolCalls(message: ReadMessage): readonly Record<string, unknown>[] {
  if (!Array.isArray(message.tool_calls)) return [];
  return message.tool_calls.filter(
    (call): call is Record<string, unknown> => typeof call === 'object' && call !== null,
  );
}

/**
 * A message kept to the fields that name or place it ({@link KEPT_KEYS}), whatever the view (the
 * next read may ask for more): every body field it had reads as the notice (always set as its
 * `msg_content`, the one a read shows), and each tool call keeps its name, ids and status with
 * every argument and result withheld, so the reader still sees what the task did.
 */
function withheld<M extends ReadMessage>(message: M, notice: string): M {
  const bodies = BODY_KEYS.filter((key) => key === 'msg_content' || message[key] !== undefined);
  const calls = Array.isArray(message.tool_calls)
    ? { tool_calls: toolCalls(message).map(withheldCall) }
    : {};
  const kept: ReadMessage = {
    ...presentFields(message, KEPT_KEYS),
    ...Object.fromEntries(bodies.map((key) => [key, notice])),
    ...calls,
  };
  // Only fields of the message itself are kept, so the copy is still the stored message's shape.
  return kept as M;
}

/** The fields of a stored record named in `keys`, those it has. */
function presentFields(value: object, keys: readonly string[]): Record<string, unknown> {
  const wanted = new Set(keys);
  return Object.fromEntries(
    Object.entries(value).filter(([key, item]) => wanted.has(key) && item !== undefined),
  );
}

function withheldCall(call: Record<string, unknown>): Record<string, unknown> {
  const fields = TOOL_TEXT_KEYS.filter((key) => call[key] !== undefined && call[key] !== null);
  return {
    ...presentFields(call, KEPT_CALL_KEYS),
    ...Object.fromEntries(fields.map((key) => [key, WITHHELD_TOOL_TEXT])),
  };
}

/** @internal Exported for focused tests. */
export function withheldMessage(taskId: string): string {
  if (isBunnyEnglishLocale()) {
    return (
      'This task message was not forwarded: pre-write content review did not pass, and the body, thinking, tool arguments, and tool results were omitted. ' +
      `The original text remains in the task session; open the task to view it when needed: ${formatBunnyLink({ kind: 'task', id: taskId })} (session ${taskId}). ` +
      'Decide whether the user should inspect it directly; do not guess the original text or attempt to re-read it by another method.'
    );
  }
  return (
    '这条任务消息没有转交：写入前内容审核未通过，正文、思考和工具参数与结果都已略去。' +
    `原文仍在任务会话里，需要时打开任务查看：${formatBunnyLink({ kind: 'task', id: taskId })}（会话 ${taskId}）。` +
    '请据此判断是否需要用户本人查看，不要猜测原文内容，也不要换别的方式重读。'
  );
}
