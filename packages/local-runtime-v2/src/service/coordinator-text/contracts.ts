/**
 * The tags, field labels and data escape of the coordinator's runtime text, shared by the
 * code that writes a block and the code that finds it again.
 *
 * Readers: Bunny's main conversation (state block, task reports, memory, handoff header), its
 * task sessions (execution reminder), its compaction model (five section headings) and the
 * conversation search index (task reports). The report envelope is shared with the chat UI.
 * The blocks themselves are put together in `initialize.ts`.
 */
import {
  TASK_REPORT_FIELDS,
  TASK_REPORT_FIELDS_EN,
  isBunnyEnglishLocale,
  readTaskReportHeader,
  taskReportSessionId,
  unescapeAssignmentData,
} from '@mavis/shared/bunny-task-report';

/** The coordinator's state block, `full` or `delta`, opening every Turn. */
export const MCODE_STATE_TAG = 'mcode-state';

/** The handoff header at the start of a compacted main conversation. */
export const BUNNY_HANDOFF_OPEN = '<bunny-handoff>';
export const BUNNY_HANDOFF_CLOSE = '</bunny-handoff>';

/** Bunny's long-term memory at the end of its system prompt. */
export const BUNNY_MEMORY_TAG = 'bunny-memory';

export {
  SYSTEM_REMINDER_OPEN,
  SYSTEM_REMINDER_CLOSE,
  TASK_REPORT_OPEN,
  TASK_REPORT_CLOSE,
  escapeAssignmentData,
  getTaskReportFields,
  hasTaskReport,
  isBunnyEnglishLocale,
  taskReportBodies,
  taskReportHeader,
} from '@mavis/shared/bunny-task-report';

/** The status of a round that ended normally. */
const TASK_REPORT_DONE_STATUS = '已结束';
const TASK_REPORT_DONE_STATUS_EN = 'Finished';

export function resolveTaskReportDoneStatus(): string {
  return isBunnyEnglishLocale() ? TASK_REPORT_DONE_STATUS_EN : TASK_REPORT_DONE_STATUS;
}

/**
 * The status of a round that was stopped before it finished, with no record of the user
 * stopping it. Neutral on purpose: it does not claim nobody stopped it, only that no user stop
 * was recorded.
 */
const TASK_REPORT_STOPPED_STATUS = '已中断（这一轮没跑完就被中断，没有记录到用户手动停止）';
const TASK_REPORT_STOPPED_STATUS_EN =
  'Interrupted (this round was interrupted before finishing, with no user stop recorded)';

export function resolveTaskReportStoppedStatus(): string {
  return isBunnyEnglishLocale() ? TASK_REPORT_STOPPED_STATUS_EN : TASK_REPORT_STOPPED_STATUS;
}

/**
 * The status of a round the user stopped themselves, from any of their stop buttons or an IM
 * `/stop`. It says it is not a timeout, an error or a restart, and that the decision to go on is
 * the user's, because a bare "stopped" left Bunny guessing a time limit and sending the task out
 * again on its own.
 */
const TASK_REPORT_USER_STOPPED_STATUS =
  '已中断（用户手动停止了这一轮，不是超时、出错或应用重启）。这是用户的决定：不要自行续派或重派这项任务，等用户说继续再派';
const TASK_REPORT_USER_STOPPED_STATUS_EN =
  "Interrupted (the user manually stopped this round; not a timeout, error, or app restart). This is the user's decision: do not resume or re-dispatch this task on your own; wait until the user asks to continue";

export function resolveTaskReportUserStoppedStatus(): string {
  return isBunnyEnglishLocale()
    ? TASK_REPORT_USER_STOPPED_STATUS_EN
    : TASK_REPORT_USER_STOPPED_STATUS;
}

const REPORT_TITLE = new RegExp(
  `^(?:${TASK_REPORT_FIELDS.task}|${TASK_REPORT_FIELDS_EN.task})(.+?)(?:（|\\s*\\()`,
  'mu',
);
const REPORT_STATUS = new RegExp(
  `^(?:${TASK_REPORT_FIELDS.status}|${TASK_REPORT_FIELDS_EN.status})(.+)$`,
  'mu',
);

/** The fields read back from one report body; a missing line leaves its field empty. */
export interface TaskReportFields {
  readonly sessionId?: string;
  readonly title?: string;
  readonly status?: string;
  /** The goal as the assigner wrote it, unescaped; `''` when the report has none. */
  readonly goal: string;
}

export function readTaskReport(body: string): TaskReportFields {
  const header = readTaskReportHeader(body);
  const fields = header?.fields ?? body;
  const sessionId = header?.sessionId ?? taskReportSessionId(body);
  const title = (header?.title ?? REPORT_TITLE.exec(body)?.[1])?.trim();
  const status = REPORT_STATUS.exec(fields)?.[1]?.trim();
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(title === undefined ? {} : { title }),
    ...(status === undefined ? {} : { status }),
    goal: reportGoal(fields),
  };
}

/**
 * The goal field's label before it was renamed to `TASK_REPORT_FIELDS.goal`. Reports are stored
 * as written, and the search index re-reads them on every rebuild, so reports written before the
 * rename still carry this label.
 */
const LEGACY_TASK_REPORT_GOAL_FIELD = '目标：';
const LEGACY_TASK_REPORT_GOAL_FIELD_EN = 'Goal: ';

const GOAL_FIELDS = [
  TASK_REPORT_FIELDS.goal,
  TASK_REPORT_FIELDS_EN.goal,
  LEGACY_TASK_REPORT_GOAL_FIELD,
  LEGACY_TASK_REPORT_GOAL_FIELD_EN,
] as const;

const CRITERIA_FIELDS = [TASK_REPORT_FIELDS.criteria, TASK_REPORT_FIELDS_EN.criteria] as const;

function reportGoal(body: string): string {
  const lines = body.split('\n');
  // The first line carrying either label is the goal field: it comes before the final reply,
  // whose text can itself start a line with either label.
  const start = lines.findIndex((line) => GOAL_FIELDS.some((field) => line.startsWith(field)));
  if (start < 0) return '';
  const label = GOAL_FIELDS.find((field) => lines[start]!.startsWith(field))!;
  const end = lines.findIndex(
    (line, index) => index > start && CRITERIA_FIELDS.some((criteria) => line.startsWith(criteria)),
  );
  const goal = lines
    .slice(start, end < 0 ? start + 1 : end)
    .join('\n')
    .slice(label.length);
  return unescapeAssignmentData(goal).trim();
}

/** Section headings of the compaction model's handoff summary, in protocol order. */
export const SEGMENT_SUMMARY_HEADINGS = [
  '目标与当前话题',
  '进行中的事与下一步',
  '刚完成的事',
  '等待中的事',
  '检索线索',
] as const;

export const SEGMENT_SUMMARY_HEADINGS_EN = [
  'Goal and current topic',
  'In-progress work and next steps',
  'Recently finished work',
  'Pending items',
  'Retrieval clues',
] as const;
