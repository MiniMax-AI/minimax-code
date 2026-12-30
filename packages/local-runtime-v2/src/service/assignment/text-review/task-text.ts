import { AsyncLocalStorage } from 'node:async_hooks';
import type { ConversationModelSelection } from '@mavis/conversation-contract';
import { formatBunnyLink } from '@mavis/shared/bunny-links';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { WriteReviewBlockedError, type WriteReviewGate } from '../../write-review/index.js';
import type {
  AssignmentCreateInput,
  AssignmentDispatchModelContext,
  AssignmentWriteReviews,
} from '../contracts.js';
import { validateCreateInput } from '../task-input.js';

export interface AssignmentDispatchDecision {
  readonly model?: ConversationModelSelection;
  readonly modelResolved: boolean;
  readonly byok: boolean;
}

interface DispatchScopeState {
  readonly input: AssignmentCreateInput;
  targetSessionId?: string;
  decision?: Promise<AssignmentDispatchDecision>;
  settled?: AssignmentDispatchDecision;
}

const dispatchScopeStorage = new AsyncLocalStorage<DispatchScopeState>();

/**
 * Runs one `create(input)` lifecycle inside a bounded async scope that vanishes on return, so its
 * memoized BYOK decision can never leak onto subsequent `assignment_send` calls on the same turn.
 */
function runCreateDispatchScope<T>(
  input: AssignmentCreateInput,
  run: () => Promise<T>,
): Promise<T> {
  return dispatchScopeStorage.run({ input }, run);
}

/** Binds the freshly allocated `sessionId` of this `create(input)` to its bounded dispatch scope. */
export function bindDispatchScopeSession(input: AssignmentCreateInput, sessionId: string): void {
  const scope = dispatchScopeStorage.getStore();
  if (scope && scope.input === input) {
    scope.targetSessionId = sessionId;
  }
}

/** Memoizes an async outbound dispatch resolution inside the active `create` scope, if any. */
export async function resolveInDispatchScope(
  compute: () => Promise<AssignmentDispatchDecision>,
): Promise<AssignmentDispatchDecision> {
  const scope = dispatchScopeStorage.getStore();
  if (!scope) return compute();
  scope.decision ??= (async () => {
    const value = await compute();
    scope.settled = value;
    return value;
  })();
  return scope.decision;
}

/** Reads the settled outbound dispatch decision when `match` identifies this exact `create`. */
export function currentDispatchDecision(match: {
  readonly input?: AssignmentCreateInput;
  readonly sessionId?: string;
}): AssignmentDispatchDecision | undefined {
  const scope = dispatchScopeStorage.getStore();
  if (!scope) return undefined;
  if (match.input !== undefined && scope.input !== match.input) return undefined;
  if (match.sessionId !== undefined && scope.targetSessionId !== match.sessionId) return undefined;
  return scope.settled;
}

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
 * The texts are judged together first, only to save requests; only a refused whole is reviewed
 * text by text, and then those results decide: texts that each pass go through even though the
 * whole was refused (user decision 2026-11-30). A single text refused as the whole is that text
 * refused.
 */
async function refusalsOneByOne(
  gate: WriteReviewGate,
  texts: readonly string[],
): Promise<ReadonlyMap<number, Refusal>> {
  const whole = await gate.check(texts.join(FIELD_SEPARATOR));
  if (whole.kind !== 'block') return new Map();
  if (texts.length === 1) return new Map([[0, whole]]);
  const alone = await gate.checkAll(texts);
  return new Map(
    alone.flatMap((outcome, index) =>
      outcome.kind === 'block' ? [[index, outcome] as const] : [],
    ),
  );
}

/**
 * Reviews several fields in one call, before any of them is written. A refusal names the field
 * it sits in, so the caller knows what to reword; like every refusal it never repeats the refused
 * characters. The fields are reviewed as {@link refusalsOneByOne} does, so the repository layer,
 * which reviews them grouped differently, reaches the same answer; the first refused field is
 * named.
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
  );
  const [first] = [...refusals].sort(([a], [b]) => a - b);
  const field = first && parts[first[0]];
  if (first && field) throw new WriteReviewBlockedError(field.label, first[1].hit);
}

/** The gates of a dispatch's fields; fields under one scene share one gate instance. */
export type DispatchWriteReviews = Pick<
  AssignmentWriteReviews,
  'taskTitle' | 'taskGoal' | 'doneWhen' | 'userWords' | 'isByokSession' | 'isByokDispatch'
>;

function dispatchTitleLabel(en: boolean): string {
  return en ? 'dispatch title (task title)' : '派任务的 title（任务标题）';
}

function buildDispatchFields(
  gates: DispatchWriteReviews,
  input: Pick<
    AssignmentCreateInput,
    'title' | 'content' | 'doneWhen' | 'userWords' | 'externalPrompt'
  >,
  en: boolean,
): readonly (readonly [WriteReviewGate, ReviewedField])[] {
  return [
    [gates.taskTitle, { label: dispatchTitleLabel(en), text: input.title }],
    [
      gates.taskGoal,
      {
        label: en ? 'dispatch content (task goal)' : '派任务的 content（任务目标）',
        text: input.content,
      },
    ],
    ...(input.externalPrompt
      ? [
          [
            gates.taskGoal,
            { label: en ? 'External request' : '外发指令', text: input.externalPrompt },
          ] as const,
        ]
      : []),
    ...(input.doneWhen ?? []).map(
      (text, index) =>
        [
          gates.doneWhen,
          {
            label: en
              ? `dispatch done_when item ${index + 1} (completion criterion)`
              : `派任务的 done_when 第 ${index + 1} 条（完成标准）`,
            text,
          },
        ] as const,
    ),
    [
      gates.userWords,
      {
        label: en ? "dispatch user_words (user's words)" : '派任务的 user_words（用户原话）',
        text: input.userWords,
      },
    ],
  ];
}

/**
 * A dispatch's own words, as Bunny wrote them (title, goal, done-when criteria, the user's words
 * it quoted), reviewed before the task, its directory or its first message exists. When both the
 * dispatching Session and the target task model run on unmanaged BYOK models, only the short
 * panel-visible `title` is reviewed once; the long dispatch body fields are skipped. Otherwise
 * fields that share a gate go for review together as one request, and one by one only when that
 * request is refused.
 *
 * @internal production callers go through `assertCreateInputWritable`.
 */
export async function assertDispatchWritable(
  gates: DispatchWriteReviews | undefined,
  input: Pick<
    AssignmentCreateInput,
    'title' | 'content' | 'doneWhen' | 'userWords' | 'externalPrompt' | 'executor'
  > &
    AssignmentDispatchModelContext,
): Promise<void> {
  if (!gates) return;
  const en = isBunnyEnglishLocale();
  // 本机默认模型不能证明外部接收方也是非托管 BYOK。
  if (!input.executor && !input.externalPrompt && (await gates.isByokDispatch?.(input)) === true) {
    await assertFieldsWritable(gates.taskTitle, [
      { label: dispatchTitleLabel(en), text: input.title },
    ]);
    return;
  }
  const byGate = new Map<WriteReviewGate, ReviewedField[]>();
  for (const [gate, field] of buildDispatchFields(gates, input, en)) {
    byGate.set(gate, [...(byGate.get(gate) ?? []), field]);
  }
  const settled = await Promise.allSettled(
    [...byGate].map(([gate, group]) => assertFieldsWritable(gate, group)),
  );
  for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
}

/**
 * A dispatch as `assignment_create` sends it: refused when malformed, then reviewed inside a
 * bounded async dispatch scope that vanishes once `afterReview` settles.
 */
export function assertCreateInputWritable(
  gates: DispatchWriteReviews | undefined,
  input: AssignmentCreateInput,
): Promise<void>;
export function assertCreateInputWritable<T>(
  gates: DispatchWriteReviews | undefined,
  input: AssignmentCreateInput,
  afterReview: () => Promise<T>,
): Promise<T>;
export async function assertCreateInputWritable<T>(
  gates: DispatchWriteReviews | undefined,
  input: AssignmentCreateInput,
  afterReview?: () => Promise<T>,
): Promise<T | void> {
  return runCreateDispatchScope(input, async () => {
    validateCreateInput(input);
    await assertDispatchWritable(gates, input);
    if (afterReview) return afterReview();
  });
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
export const WITHHELD_CONCLUSION_EN =
  'Closing summary not recorded: pre-write content review did not pass. The task was closed as usual; rephrase any conclusion you need to share with the user in the conversation.';
function resolveWithheldConclusion(): string {
  return isBunnyEnglishLocale() ? WITHHELD_CONCLUSION_EN : WITHHELD_CONCLUSION;
}

/**
 * What a cancellation records in place of a reason the review refused. The task is stopped all
 * the same: the reason only explains the cancellation, which must not fail over it.
 *
 * @internal Exported for focused tests.
 */
export const WITHHELD_CANCEL_REASON = '取消原因没有记录：写入前内容审核未通过。任务已照常取消。';
export const WITHHELD_CANCEL_REASON_EN =
  'Cancellation reason not recorded: pre-write content review did not pass. The task was cancelled as usual.';
function resolveWithheldCancelReason(): string {
  return isBunnyEnglishLocale() ? WITHHELD_CANCEL_REASON_EN : WITHHELD_CANCEL_REASON;
}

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
    const notice = resolveWithheldConclusion();
    entries[index] = {
      ...entry,
      result: { ...entry.result, summary: notice },
      summaryItem: { ...entry.summaryItem, summary: notice },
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
  return {
    ...request,
    summary: cancelled ? resolveWithheldCancelReason() : resolveWithheldConclusion(),
  };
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
): Promise<{ text: string; withheld?: true }> {
  if (await replyRefused(gate, text)) return { text: withheldReply(sessionId), withheld: true };
  return { text };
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
  return (await gate.check(text)).kind === 'block';
}

/**
 * What a task row records in place of a reply's first sentence the review refused.
 *
 * @internal Exported for focused tests.
 */
export const WITHHELD_SUMMARY = '这一轮回复的首句没有记录：写入前内容审核未通过。';
export const WITHHELD_SUMMARY_EN =
  'Opening sentence of this round reply not recorded: pre-write content review did not pass.';
function resolveWithheldSummary(): string {
  return isBunnyEnglishLocale() ? WITHHELD_SUMMARY_EN : WITHHELD_SUMMARY;
}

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
  return (await gate.check(summary)).kind === 'block' ? resolveWithheldSummary() : summary;
}

/** @internal Exported for focused tests. */
export function withheldReply(sessionId: string): string {
  if (isBunnyEnglishLocale()) {
    return (
      'The final reply of this round was not forwarded: pre-write content review did not pass. ' +
      `The original text remains in the task session; open the task to view it when needed: ${formatBunnyLink({ kind: 'task', id: sessionId })} (session ${sessionId}). ` +
      'Decide whether the user should inspect it directly, and do not guess the original text.'
    );
  }
  return (
    '这一轮的最终回复没有转交：写入前内容审核未通过。' +
    `原文仍在任务会话里，需要时打开任务查看：${formatBunnyLink({ kind: 'task', id: sessionId })}（会话 ${sessionId}）。` +
    '请据此判断是否需要用户本人查看，不要猜测原文内容。'
  );
}

const checkedReviewSummaries = new WeakSet<object>();

/** Marks a report `review` payload whose `summary` was already reviewed off-chain. */
export function markReviewSummaryChecked<T extends object>(review: T): T {
  checkedReviewSummaries.add(review);
  return review;
}

/** Whether `review` was already reviewed off-chain before entering `tasks.recordReport`. */
export function isReviewSummaryChecked(review: unknown): boolean {
  return typeof review === 'object' && review !== null && checkedReviewSummaries.has(review);
}

export interface CoordinatorAssignmentTarget {
  readonly assignerSessionId?: string;
  readonly assignerAgentName?: string;
  readonly assignerWasRoot?: boolean;
}

/**
 * Resolves the coordinator Session that currently owns receiving inbound task reports/verdicts:
 * for root-assigned tasks this is strictly the current active root Session (never a rotated-out
 * historical `assignerSessionId`), failing closed to `undefined` if root lookup fails.
 */
async function resolveCoordinatorTargetSessionId(
  assignment: CoordinatorAssignmentTarget | undefined,
  currentRoot?: (agentName: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  if (!assignment) return undefined;
  if (!assignment.assignerWasRoot) return assignment.assignerSessionId;
  if (!currentRoot || !assignment.assignerAgentName) return undefined;
  try {
    return await currentRoot(assignment.assignerAgentName);
  } catch {
    return undefined;
  }
}

/**
 * Whether the coordinator target Session for `assignment` currently selects an unmanaged BYOK
 * model. When `currentRoot` is omitted in isolated repository unit tests, `assignerWasRoot`
 * falls back to `gates.isByokSession(undefined)`; in production `currentRoot` is always wired and
 * errors fail closed (`false`).
 */
export async function isByokCoordinatorTarget(
  gates: Pick<AssignmentWriteReviews, 'isByokSession'> | undefined,
  assignment: CoordinatorAssignmentTarget | undefined,
  currentRoot?: (agentName: string) => Promise<string | undefined>,
): Promise<boolean> {
  if (!gates?.isByokSession || !assignment) return false;
  if (assignment.assignerWasRoot && !currentRoot) {
    return (await gates.isByokSession(undefined)) === true;
  }
  const targetSessionId = await resolveCoordinatorTargetSessionId(assignment, currentRoot);
  return Boolean(targetSessionId) && (await gates.isByokSession(targetSessionId)) === true;
}

/**
 * Shared outbound dispatch BYOK check used by both the service pre-flight
 * (`withAssignmentByokContext` -> `assertDispatchWritable` / `readReviewTarget`) and the
 * repository backstop (`guarded-tasks.ts` `open` / `openInSpace` / `reassign`):
 * both the dispatching coordinator Session (`assignerSessionId` / `callerSessionId`, never
 * `currentRoot`) AND the target task endpoint must resolve to unmanaged BYOK models.
 */
export async function isByokOutboundPair(
  gates: Pick<AssignmentWriteReviews, 'isByokSession'> | undefined,
  assignerSessionId: string | undefined,
  isTargetByok: () => Promise<boolean> | boolean,
): Promise<boolean> {
  if (!gates?.isByokSession || !assignerSessionId) return false;
  if ((await gates.isByokSession(assignerSessionId)) !== true) return false;
  return (await isTargetByok()) === true;
}
