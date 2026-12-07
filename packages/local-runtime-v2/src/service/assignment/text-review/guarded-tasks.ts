import type { AssignmentWriteReviews, AssignmentWriteSource } from '../contracts.js';
import type {
  AssignmentTaskRepository,
  AssignmentVerdict,
  SessionAssignment,
} from '../../session-system/index.js';
import {
  assertFieldsWritable,
  type ReviewedField,
  WITHHELD_CANCEL_REASON,
  WITHHELD_CONCLUSION,
  WITHHELD_SUMMARY,
} from './task-text.js';

/**
 * How each task repository method relates to the write review:
 * - `reviewed`: stores words a model or a person wrote, reviewed here before the write;
 * - `runtime`: stores only what the runtime itself produced (ids, states, timestamps, its own
 *   reasons), or puts back a row that was reviewed when it was first written;
 * - `read`: writes nothing.
 *
 * Typed against the repository contract, so a method added there does not compile until it is
 * placed here: a new write path cannot reach the store without someone deciding about review.
 *
 * @internal exported for the guard test that checks it against the store's methods.
 */
export const ASSIGNMENT_TASK_WRITE_REVIEW = {
  open: 'reviewed',
  openInSpace: 'reviewed',
  reassign: 'reviewed',
  close: 'reviewed',
  finishReview: 'reviewed',
  recordReport: 'reviewed',
  recordVerdict: 'reviewed',
  restore: 'runtime',
  reopen: 'runtime',
  clearPendingStart: 'runtime',
  resumeReview: 'runtime',
  startVerdictReview: 'runtime',
  claimVerdict: 'runtime',
  abandonVerdictReview: 'runtime',
  appendEvent: 'runtime',
  deleteForSession: 'runtime',
  deleteForSessions: 'runtime',
  get: 'read',
  getMany: 'read',
  list: 'read',
  listEvents: 'read',
  listSessionIds: 'read',
  reviewedTaskIds: 'read',
  bunnyCreatedSessionIds: 'read',
  bunnyAssignedSessionIds: 'read',
  assignerBySession: 'read',
} as const satisfies Record<keyof AssignmentTaskRepository, 'reviewed' | 'runtime' | 'read'>;

type ReviewedMethod = {
  [K in keyof typeof ASSIGNMENT_TASK_WRITE_REVIEW]: (typeof ASSIGNMENT_TASK_WRITE_REVIEW)[K] extends 'reviewed'
    ? K
    : never;
}[keyof typeof ASSIGNMENT_TASK_WRITE_REVIEW];

type MethodArgs<K extends ReviewedMethod> = Parameters<AssignmentTaskRepository[K]>;

/** A stored text and the task field it is reviewed as, which picks its review scene. */
type SourcedField = ReviewedField & { readonly source: AssignmentWriteSource };

type Completion = NonNullable<SessionAssignment['completion']>;

/** What each reviewed method is about to store, read from its arguments. */
const STORED_TEXT: {
  readonly [K in ReviewedMethod]: (
    tasks: AssignmentTaskRepository,
    args: MethodArgs<K>,
  ) => Promise<readonly SourcedField[]> | readonly SourcedField[];
} = {
  open: (_tasks, [, assignment]) => assignmentText(assignment),
  openInSpace: (_tasks, [, assignment]) => assignmentText(assignment),
  // A new round carries the task's own words on: only words that changed are new to the store.
  reassign: async (tasks, [sessionId, assignment]) => {
    const before = new Set(assignmentText(await tasks.get(sessionId)).map((field) => field.text));
    return assignmentText(assignment).filter((field) => !before.has(field.text));
  },
  // A hung round's close carries the runtime's own stall notice, never words anyone wrote.
  close: (_tasks, [, completion]) =>
    completion.reason === 'stalled' ? [] : closingText(completion),
  // A review that ends without a conclusion closes on the report's summary, copied from the row:
  // words the store already holds, reviewed when the report was recorded. Reviewing the copy again
  // could refuse it once the gate no longer remembers it, and a refusal here would leave the task
  // in review with nothing to retry it. Only a summary the row does not hold is new.
  finishReview: async (tasks, [sessionId, input]) => {
    const summary = input.completion?.summary;
    if (summary === undefined) return [];
    if (summary === (await tasks.get(sessionId))?.review?.summary) return [];
    return closingText(input.completion);
  },
  recordReport: (_tasks, [, , input]) => reviewSummaryText(input.review?.summary),
  // A reviewer's verdict (source `runtime`) is parsed from its final reply, which the runtime
  // reviewed whole before parsing it and swapped for a notice when refused. The parsed fields are
  // not a substring of that reply, so a second look would be a new review call, and a refusal here
  // would drop the verdict with no retry and leave the checked task waiting for the review timeout.
  recordVerdict: (_tasks, [, verdict]) =>
    verdict.source === 'runtime' ? [] : verdictText(verdict),
};

/**
 * The runtime's own notices stored in place of a refused summary, cancel reason or conclusion.
 * They are not anyone's words, and reviewing them would put a gateway call back on the write
 * queue the refused text was reviewed off.
 */
const WITHHELD_NOTICES: ReadonlySet<string> = new Set([
  WITHHELD_SUMMARY,
  WITHHELD_CANCEL_REASON,
  WITHHELD_CONCLUSION,
]);

/** Whether a summary holds written words to review: present, and not a runtime notice. */
function writtenSummary(summary: string | undefined): summary is string {
  return summary !== undefined && !WITHHELD_NOTICES.has(summary);
}

/** A closure's summary: a cancelled task's is its cancel reason, any other its conclusion. */
function closingText(completion: Completion | undefined): SourcedField[] {
  const summary = completion?.summary;
  if (!writtenSummary(summary)) return [];
  return completion?.state === 'cancelled'
    ? [{ label: '任务取消原因', text: summary, source: 'cancelReason' }]
    : [{ label: '任务结案摘要', text: summary, source: 'summary' }];
}

function reviewSummaryText(summary: string | undefined): SourcedField[] {
  return writtenSummary(summary)
    ? [{ label: '任务回报摘要', text: summary, source: 'report' }]
    : [];
}

function verdictText(verdict: AssignmentVerdict | undefined): SourcedField[] {
  if (!verdict) return [];
  const fields: ReviewedField[] = [
    ...(verdict.summary === undefined ? [] : [{ label: '核对结论摘要', text: verdict.summary }]),
    ...(verdict.raw === undefined ? [] : [{ label: '核对结论原文', text: verdict.raw }]),
    ...verdict.evidence.flatMap((item) => [
      { label: '核对证据', text: item.ref },
      ...(item.detail === undefined ? [] : [{ label: '核对证据说明', text: item.detail }]),
    ]),
  ];
  return fields.map((field) => ({ ...field, source: 'verdict' }));
}

/**
 * Every text of a task row someone wrote. `pendingStart.content` is left out: it is the task's
 * first message, built from the fields reviewed here plus the runtime's own instruction text.
 * A review task's first message also quotes the checked round's reply; review-target-reader
 * reviews that reply before quoting it and hands over a notice in place of a refused one.
 */
function assignmentText(assignment: SessionAssignment | undefined): SourcedField[] {
  if (!assignment) return [];
  return [
    ...(assignment.goal === undefined
      ? []
      : [{ label: '任务目标', text: assignment.goal, source: 'taskGoal' as const }]),
    ...(assignment.doneWhen ?? []).map((text) => ({
      label: '完成标准',
      text,
      source: 'doneWhen' as const,
    })),
    ...(assignment.userWords === undefined
      ? []
      : [{ label: '用户原话', text: assignment.userWords, source: 'userWords' as const }]),
    ...reviewSummaryText(assignment.review?.summary),
    ...closingText(assignment.completion),
    ...verdictText(assignment.verdict),
  ];
}

/**
 * Reviews each field through its own gate, one call per field present. Grouped by the fields'
 * own sources, so a source a field newly carries is reviewed without a list here to keep in step.
 */
async function assertSourcedWritable(
  gates: AssignmentWriteReviews,
  fields: readonly SourcedField[],
): Promise<void> {
  const groups = new Map<AssignmentWriteSource, ReviewedField[]>();
  for (const { source, label, text } of fields) {
    groups.set(source, [...(groups.get(source) ?? []), { label, text }]);
  }
  for (const [source, group] of groups) await assertFieldsWritable(gates[source], group);
}

function isReviewed(key: PropertyKey): key is ReviewedMethod {
  return (
    typeof key === 'string' &&
    Object.hasOwn(ASSIGNMENT_TASK_WRITE_REVIEW, key) &&
    ASSIGNMENT_TASK_WRITE_REVIEW[key as keyof typeof ASSIGNMENT_TASK_WRITE_REVIEW] === 'reviewed'
  );
}

/**
 * The task repository the assignment services write through: every method that stores written
 * words reviews them first and throws `WriteReviewBlockedError` instead of writing, so no task
 * row ever holds a refused text whichever service, tool or panel route asked for the write.
 *
 * It is the backstop, not the place a caller learns of a refusal: the services review the same
 * words earlier, where they can still refuse a dispatch whole or swap a reply for a notice, and
 * each kind of write's shared gate remembers what passed, so this second look costs no extra
 * review call.
 */
export function reviewTaskWrites<T extends AssignmentTaskRepository>(
  tasks: T,
  gates: AssignmentWriteReviews,
): T {
  return new Proxy(tasks, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (!isReviewed(key)) return value.bind(target);
      const storedText = STORED_TEXT[key] as (
        tasks: AssignmentTaskRepository,
        args: readonly unknown[],
      ) => Promise<readonly SourcedField[]> | readonly SourcedField[];
      return async (...args: unknown[]) => {
        await assertSourcedWritable(gates, await storedText(target, args));
        return Reflect.apply(value, target, args) as unknown;
      };
    },
  });
}
