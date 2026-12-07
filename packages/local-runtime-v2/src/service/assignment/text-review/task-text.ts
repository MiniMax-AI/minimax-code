import { formatBunnyLink } from '@mavis/shared/bunny-links';
import { WriteReviewBlockedError, type WriteReviewGate } from '../../write-review/index.js';
import type { AssignmentCreateInput, AssignmentWriteReviews } from '../contracts.js';
import { validateCreateInput } from '../task-input.js';

/** One stored text and how the caller names it when it is refused. */
export interface ReviewedField {
  readonly label: string;
  readonly text: string;
}

/** Between two fields in the one text that is sent for review. */
const FIELD_SEPARATOR = '\n\n';

type ReviewOutcome = Awaited<ReturnType<WriteReviewGate['check']>>;
type Refusal = Extract<ReviewOutcome, { readonly kind: 'block' }>;

/**
 * The refusals of several texts, by index: the one rule every joined review in this file follows.
 * The texts are judged together first, only to save requests: the joined text is never narrowed,
 * since a span out of it could straddle two texts. Only a refused whole is reviewed text by text,
 * and then those results decide: texts that each pass go through even though the whole was
 * refused (user decision 2026-11-30). A single text refused as the whole is that text refused.
 *
 * @param locate whether the one-by-one reviews locate the refused span.
 */
async function refusalsOneByOne(
  gate: WriteReviewGate,
  texts: readonly string[],
  locate: boolean,
): Promise<ReadonlyMap<number, Refusal>> {
  const whole = await gate.check(texts.join(FIELD_SEPARATOR), { locate: false });
  if (whole.kind !== 'block') return new Map();
  if (texts.length === 1) return new Map([[0, whole]]);
  const alone = await gate.checkAll(texts, locate ? undefined : { locate: false });
  return new Map(
    alone.flatMap((outcome, index) =>
      outcome.kind === 'block' ? [[index, outcome] as const] : [],
    ),
  );
}

/**
 * Reviews several fields in one call, before any of them is written. A refusal names the field
 * it sits in, with the position counted inside that field, so the caller knows what to reword;
 * like every refusal it never repeats the refused characters. The fields are reviewed as
 * {@link refusalsOneByOne} does, so the repository layer, which reviews them grouped
 * differently, reaches the same answer; the first refused field is named.
 */
export async function assertFieldsWritable(
  gate: WriteReviewGate | undefined,
  fields: readonly ReviewedField[],
): Promise<void> {
  const parts = fields.filter((field) => field.text.trim());
  const [only] = parts;
  if (!gate || !only) return;
  if (parts.length === 1) return gate.assertWritable(only.text, only.label);
  const refusals = await refusalsOneByOne(
    gate,
    parts.map((field) => field.text),
    true,
  );
  const [first] = [...refusals].sort(([a], [b]) => a - b);
  const field = first && parts[first[0]];
  if (first && field) throw new WriteReviewBlockedError(field.label, first[1].hit);
}

/** The gates of a dispatch's fields; fields under one scene share one gate instance. */
export type DispatchWriteReviews = Pick<
  AssignmentWriteReviews,
  'taskTitle' | 'taskGoal' | 'doneWhen' | 'userWords'
>;

/**
 * A dispatch's own words, as Bunny wrote them (title, goal, done-when criteria, the user's words
 * it quoted), reviewed before the task, its directory or its first message exists. Fields that
 * share a gate (one scene) go for review together as one request, and one by one only when that
 * request is refused; fields under gates of their own are reviewed apart, all at once. When several are refused, the first in parameter order is
 * named. The labels name the `assignment_create` parameters, so a refused dispatch says what to
 * reword.
 *
 * @internal production callers go through `assertCreateInputWritable`.
 */
export async function assertDispatchWritable(
  gates: DispatchWriteReviews | undefined,
  input: Pick<AssignmentCreateInput, 'title' | 'content' | 'doneWhen' | 'userWords'>,
): Promise<void> {
  if (!gates) return;
  const fields: readonly (readonly [WriteReviewGate, ReviewedField])[] = [
    [gates.taskTitle, { label: '派任务的 title（任务标题）', text: input.title }],
    [gates.taskGoal, { label: '派任务的 content（任务目标）', text: input.content }],
    ...(input.doneWhen ?? []).map(
      (text, index) =>
        [
          gates.doneWhen,
          { label: `派任务的 done_when 第 ${index + 1} 条（完成标准）`, text },
        ] as const,
    ),
    [gates.userWords, { label: '派任务的 user_words（用户原话）', text: input.userWords }],
  ];
  const byGate = new Map<WriteReviewGate, ReviewedField[]>();
  for (const [gate, field] of fields) byGate.set(gate, [...(byGate.get(gate) ?? []), field]);
  const settled = await Promise.allSettled(
    [...byGate].map(([gate, group]) => assertFieldsWritable(gate, group)),
  );
  for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
}

/** A dispatch as `assignment_create` sends it: refused when malformed, then reviewed. */
export async function assertCreateInputWritable(
  gates: DispatchWriteReviews | undefined,
  input: AssignmentCreateInput,
): Promise<void> {
  validateCreateInput(input);
  await assertDispatchWritable(gates, input);
}

/**
 * What a conclusion records in place of a summary the review refused. The task is concluded all
 * the same: the summary only describes the conclusion, and refusing the whole batch for it would
 * leave every task in it open.
 *
 * @internal Exported for focused tests.
 */
export const WITHHELD_CONCLUSION =
  '结案摘要没有记录：写入前内容审核未通过。任务已照常结案；需要告诉用户的结论，请换个说法在对话里说。';

/**
 * What a cancellation records in place of a reason the review refused. The task is stopped all
 * the same: the reason only explains the cancellation, which must not fail over it.
 *
 * @internal Exported for focused tests.
 */
export const WITHHELD_CANCEL_REASON = '取消原因没有记录：写入前内容审核未通过。任务已照常取消。';

/** One conclusion of an `assignment_summary` batch, as far as its review needs it. */
interface ConclusionEntry {
  readonly result: { readonly summary: string };
  readonly summaryItem: { readonly summary: string };
}

/**
 * The conclusions of one `assignment_summary` call, each summary the review refuses replaced by
 * {@link WITHHELD_CONCLUSION} in place, so the batch is concluded rather than refused. Each
 * summary is judged and never narrowed: a refused one is replaced whole.
 */
export async function withholdRefusedConclusions(
  gate: WriteReviewGate | undefined,
  entries: ConclusionEntry[],
): Promise<void> {
  const refused = await refusedFields(
    gate,
    entries.map((entry) => entry.result.summary),
  );
  refused.forEach((index) => {
    const entry = entries[index];
    if (!entry) return;
    entries[index] = {
      ...entry,
      result: { ...entry.result, summary: WITHHELD_CONCLUSION },
      summaryItem: { ...entry.summaryItem, summary: WITHHELD_CONCLUSION },
    };
  });
}

/**
 * A completion request, its summary replaced when the review refuses it: a cancellation's reason
 * (reviewed as one) by {@link WITHHELD_CANCEL_REASON}, a conclusion's summary by
 * {@link WITHHELD_CONCLUSION}. The caller reviews it before it joins the service's one write
 * queue, as a dispatch is: a slow review must not hold every other task's dispatch, rework and
 * queued start behind it.
 */
export async function withWritableReason<
  T extends { readonly summary?: string; readonly state: 'completed' | 'cancelled' },
>(
  gates: Pick<AssignmentWriteReviews, 'summary' | 'cancelReason'> | undefined,
  request: T,
): Promise<T> {
  const { summary } = request;
  if (summary === undefined) return request;
  const cancelled = request.state === 'cancelled';
  const refused = await refusedFields(cancelled ? gates?.cancelReason : gates?.summary, [summary]);
  if (!refused.size) return request;
  return { ...request, summary: cancelled ? WITHHELD_CANCEL_REASON : WITHHELD_CONCLUSION };
}

/**
 * The indexes of the texts the review refuses, judged and never narrowed, as
 * {@link refusalsOneByOne} decides: texts that each pass are kept even when they were refused
 * together.
 */
async function refusedFields(
  gate: WriteReviewGate | undefined,
  texts: readonly string[],
): Promise<Set<number>> {
  const sent = texts.flatMap((text, index) => (text.trim() ? [index] : []));
  if (!gate || !sent.length) return new Set();
  const refusals = await refusalsOneByOne(
    gate,
    sent.map((index) => texts[index] ?? ''),
    false,
  );
  return new Set([...refusals.keys()].flatMap((at) => sent.slice(at, at + 1)));
}

/**
 * What a task's final reply says when it enters the coordinator's history or the task record.
 *
 * The reply was already shown to the user in the task, but here it becomes input again: it is
 * stored and replayed into every later turn of the coordinator. A refused reply is replaced, not
 * dropped, so the report still arrives and Bunny can carry on; the replacement names the task
 * and where to read the original, and carries no part of the refused text.
 */
export async function reviewedReply(
  gate: WriteReviewGate | undefined,
  text: string,
  sessionId: string,
): Promise<string> {
  return (await replyRefused(gate, text)) ? withheldReply(sessionId) : text;
}

/** A stored message as read back: only the fields a round's final reply is found by. */
interface ReadMessage {
  readonly role?: unknown;
  readonly turn_id?: unknown;
  readonly msg_content?: unknown;
  readonly msgContent?: unknown;
  readonly content?: unknown;
}

/** A message's text, from the first of its body fields that is set. */
function replyBody(message: ReadMessage | undefined): unknown {
  return message?.msg_content ?? message?.msgContent ?? message?.content;
}

/**
 * The index of the last non-empty assistant text, or -1: the one definition of a round's final
 * reply, shared by the report, the verdict and the review's first message.
 */
function lastReplyIndex(messages: readonly ReadMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const body = replyBody(message);
    if (message?.role === 'assistant' && typeof body === 'string' && body.trim()) return index;
  }
  return -1;
}

/** A round's final reply as text: the last non-empty assistant message, or '' when there is none. */
export function lastReply(messages: readonly ReadMessage[]): string {
  const body = replyBody(messages[lastReplyIndex(messages)]);
  return typeof body === 'string' ? body : '';
}

/**
 * Whether the write review refuses a task's final reply; an empty reply is never sent. It only
 * judges: a refused reply is replaced whole, so no caller acts on where the refusal lies.
 */
export async function replyRefused(
  gate: WriteReviewGate | undefined,
  text: string,
): Promise<boolean> {
  if (!gate || !text.trim()) return false;
  return (await gate.check(text, { locate: false })).kind === 'block';
}

/**
 * What a task row records in place of a reply's first sentence the review refused.
 *
 * @internal Exported for focused tests.
 */
export const WITHHELD_SUMMARY = '这一轮回复的首句没有记录：写入前内容审核未通过。';

/**
 * A summary the runtime derives from an already reviewed reply (its first sentence), as the task
 * row may store it. The reply passed as a whole, yet the sentence is reviewed on its own once the
 * remembered verdict is gone, and the review can judge it alone differently. Bookkeeping that runs
 * after a report was delivered has no caller to hand a refusal to, so it records a notice instead.
 */
export async function writableSummary(
  gate: WriteReviewGate | undefined,
  summary: string,
): Promise<string> {
  if (!gate || !summary.trim()) return summary;
  return (await gate.check(summary, { locate: false })).kind === 'block'
    ? WITHHELD_SUMMARY
    : summary;
}

/** @internal Exported for focused tests. */
export function withheldReply(sessionId: string): string {
  return (
    '这一轮的最终回复没有转交：写入前内容审核未通过。' +
    `原文仍在任务会话里，需要时打开任务查看：${formatBunnyLink({ kind: 'task', id: sessionId })}（会话 ${sessionId}）。` +
    '请据此判断是否需要用户本人查看，不要猜测原文内容。'
  );
}
