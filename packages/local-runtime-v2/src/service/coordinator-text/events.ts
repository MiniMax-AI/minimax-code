import { formatBunnyLink } from '@mavis/shared/bunny-links';
/**
 * Reader: Bunny's main conversation model.
 * Injected: as the event message that wakes a Turn (a delivery of `<task-report>`s when task
 * rounds end; the text of a Bunny schedule), and inside a Turn as the round-budget reminder
 * steered in on the third counted round, or the refusal once the budget is spent.
 * Cache: the event message and a steered reminder are written into canonical history, so later
 * requests read them from the cached prefix; a refusal is the result of the refused call.
 */
import {
  TASK_REPORT_DONE_STATUS,
  TASK_REPORT_FIELDS,
  TASK_REPORT_STOPPED_STATUS,
  TASK_REPORT_USER_STOPPED_STATUS,
  taskReportHeader,
} from './contracts.js';
import { taskReportBlock, wrapSystemReminder } from './initialize.js';

// Task reports (assignment/orchestration/report.service.ts).

/** A final reply up to this size enters a review task's turn whole. */
export const FULL_REPLY_TOKENS = 4_000;
/** Each end of a longer reply's preview. */
export const PREVIEW_EDGE_TOKENS = 800;

/**
 * A final reply up to this size enters the task report whole; a longer one keeps only its
 * opening paragraph, cut to this size, and the full text stays in the task session.
 *
 * Sized on 64 real reports (Oct–Dec 2026): the opening paragraph of a final reply ran 93
 * characters at the median, 219 at p90 and 303 at most, and half the replies were short
 * enough to fit whole. So one opening paragraph is never cut in practice, and what is cut is
 * the long body that cost most of a report — the review reads that from the task session.
 */
export const REPORT_REPLY_TOKENS = 300;

/**
 * When a task delivers no local files, the reply text itself is the result (such as a briefing
 * or lookup answer). Keep up to this size whole in the task report so Bunny does not spend extra
 * `session_messages` turns just to read a text-only result.
 */
export const REPORT_TEXT_ONLY_REPLY_TOKENS = 2_000;

const ROUND_INITIATOR = {
  assigner: '你派的一轮',
  user: '用户在任务会话里发起的一轮。不算批准，不用核对；正常结束的，任务已按“用户完成”关闭',
} as const;

/** One finished round as its report shows it; every text comes escaped. */
export interface TaskReportText {
  readonly title: string;
  /** Absent when the task's space was deleted. */
  readonly spaceName?: string;
  readonly projectName: string;
  readonly sessionId: string;
  readonly initiator: keyof typeof ROUND_INITIATOR;
  readonly markedCompleteByUser?: boolean;
  /** The error of a failed round; absent for one that ended normally. */
  readonly error?: string;
  /**
   * The round was stopped before it finished; it has no result to call done. `user` when the
   * user stopped it, `other` when no user stop was recorded.
   */
  readonly stopped?: 'user' | 'other';
  /**
   * The user's own words for the latest assignment; absent when none were recorded. Kept in
   * the report because a review checks the work against them, and after the main
   * conversation is compacted Bunny may no longer have them; they are usually short.
   */
  readonly userWords?: string;
  readonly criteria: readonly string[];
  /** The final reply, whole or as its opening paragraph and where the rest is. */
  readonly finalReply: readonly string[];
  /**
   * Files the round listed. When `deliverables` or `evidence` is given, these are the files the
   * task left without a role; otherwise they are all the round's files, shown under the old label.
   */
  readonly files: readonly string[];
  /** Files and links the task marked role="deliverable"; listed first. */
  readonly deliverables?: readonly string[];
  /** Files the task marked role="evidence". */
  readonly evidence?: readonly string[];
}

export function renderTaskReport(report: TaskReportText): {
  content: string;
  displayContent: string;
} {
  const field = TASK_REPORT_FIELDS;
  const taskUrl = formatBunnyLink({ kind: 'task', id: report.sessionId });
  const location = report.spaceName ? `${report.spaceName} · ${report.projectName}` : report.projectName;
  const body = taskReportBlock([
    taskReportHeader(report.title, location, report.sessionId),
    `${field.link}${taskUrl}`,
    `${field.initiator}${ROUND_INITIATOR[report.initiator]}`,
    ...(report.markedCompleteByUser
      ? ['用户已标记完成。这是结案前产生的回报，只同步交付结果，无需复核或重新派工。']
      : []),
    report.error === undefined
      ? `${field.status}${roundStatus(report.stopped)}`
      : `${field.status}出错：${report.error}`,
    // Quoted line by line, like the task's first message, so no line of the user's words can
    // start a field of its own.
    ...(report.userWords
      ? [field.userWords, ...report.userWords.split('\n').map((line) => `> ${line}`.trimEnd())]
      : []),
    // The task description is not repeated: Bunny wrote it when it dispatched, and it opens the
    // task session for a later read.
    ...(report.criteria.length
      ? [field.criteria, ...report.criteria.map((criterion) => `- ${criterion}`)]
      : []),
    field.finalReply,
    ...report.finalReply,
    ...reportFiles(report),
  ]);
  const reminder = wrapSystemReminder(
    '若要向用户汇报这项任务，按系统提示词里的 <task_report> 一节写，并落实用户对汇报提过的要求。',
  );
  return { content: `${body}\n${reminder}`, displayContent: body };
}

/** Grouped by role once the round carries roles; a round without them keeps the single list. */
function reportFiles(report: TaskReportText): string[] {
  const field = TASK_REPORT_FIELDS;
  const list = (label: string, paths: readonly string[] | undefined): string[] =>
    paths?.length ? [label, ...paths.map((path) => `- ${path}`)] : [];
  if (report.deliverables === undefined && report.evidence === undefined) {
    return list(field.files, report.files);
  }
  return [
    ...list(field.deliverables, report.deliverables),
    ...list(field.evidence, report.evidence),
    ...list(field.unlabeled, report.files),
  ];
}

function roundStatus(stopped: TaskReportText['stopped']): string {
  if (stopped === 'user') return TASK_REPORT_USER_STOPPED_STATUS;
  return stopped ? TASK_REPORT_STOPPED_STATUS : TASK_REPORT_DONE_STATUS;
}

/** The line between the head and the tail of a long final reply's preview. */
export function replyOmissionLine(omittedTokens: number): string {
  return `……（中间省略约 ${String(omittedTokens)} token）……`;
}

/**
 * The note after a cut reply: where the full reply is and how to read it, on a Turn with
 * run_code (its `tools.session_messages` child) and on one without (`mcp_invoke`). A review
 * task sees the reply's head and tail (`edges`); a task report keeps its opening paragraph.
 */
export function replyPreviewNote(
  totalTokens: number,
  sessionId: string,
  shown: 'edges' | 'opening' = 'edges',
): string {
  const kept = shown === 'edges' ? '这里只有首尾预览' : '这里只有开头一段，全文在任务会话里';
  return `（最终回复约 ${String(totalTokens)} token，${kept}。读全文用 session_id：${sessionId}：有 run_code 的回合在 run_code 里 await tools.session_messages(...)，其他回合用 mcp_invoke 调 session_messages（tool_name 写 session_messages）；回复太长时按返回的 offset 分段读到结尾。读完全文再核对。）`;
}

/**
 * Why a task's round failed when the app's restart cut it off: its status shows it, and Bunny
 * gets the round back with it as a failed round.
 */
export const ROUND_INTERRUPTED_BY_RESTART = '这一轮被应用重启打断';

/**
 * Why a task's round failed, for a failure the model service reported. A task report and the
 * state block show this instead of the provider's words, so Bunny's context does not fill with
 * long English errors on Turns no user message started. Each reason keeps
 * what Bunny's retry rules need: temporary or not, and whether the user has to act.
 */
export const TASK_ERROR_REASON = {
  refusal: '模型服务拒绝处理这一轮的请求（安全策略拦截），原样重试通常还会被拒',
  refusalCooldown: '模型服务在上一次拒绝后暂停受理，过一会儿才能重试',
  busy: '模型服务繁忙或限流，属于临时故障',
  quota: '模型用量额度已用完，需要用户处理',
  auth: '模型服务认证失败，需要用户检查登录或模型密钥',
  network: '连接模型服务超时或网络中断，属于临时故障',
  server: '模型服务内部出错，属于临时故障',
  tooLong: '对话内容太多，模型无法继续处理这一轮',
  outputLimit: '模型输出达到长度上限，这一轮没写完',
  notFound: '找不到所选的模型或服务',
  badRequest: '模型服务不接受这次请求的格式或参数',
  aborted: '这一轮被中止',
} as const;

/** Why a review gave up; the first line of the reason, written for the user. */
export const REVIEW_STOPPED = '核对被停止';

export const REVIEW_FAILURE_CAUSE = {
  restart: '应用重启打断了核对',
  timeout: '核对超时',
  failed: '核对时模型或服务出错',
} as const;

/**
 * Why a dispatched review stopped holding a task's conclusion. Each is one line written for
 * the user, and each is followed by REVIEW_GAVE_UP_WAY_OUT so the way out is always said.
 */
export const VERDICT_REVIEW_GAVE_UP = {
  missing: '核对任务已经不在了',
  closed: '核对任务已被关闭',
  failed: '核对任务出错，没能给出结论',
  stopped: '核对任务被停止，没能给出结论',
  switchedOff: '等待核对已被关闭，这个任务不再等核对结论',
} as const;

/** The same, for a review that ran past its deadline without reporting. */
export function verdictReviewTimedOut(minutes: number): string {
  return `核对任务超过 ${String(minutes)} 分钟没有给出结论`;
}

/**
 * The same, for a review that did report and whose verdict no coordinator turn ever read.
 *
 * The verdict is not thrown away and the task is not concluded by it: closing a task takes
 * Bunny's confirmation, and that stays true on this path too. The gate opens so the user is
 * not left waiting behind it, with the verdict kept as the evidence of what the review found.
 */
export function verdictUnreadTimedOut(minutes: number): string {
  return `核对结论已经存下，但超过 ${String(minutes)} 分钟没有人读取`;
}

/**
 * What can still happen to a task whose dispatched review gave up; appended to the reason on the
 * same line, on both the report path and the verdict path.
 *
 * Same line on purpose: the task card and the panel row show only the first line of
 * `errorMessage`, so a way out on a line of its own would be stored and never shown.
 *
 * Written for both of its readers, because both act on it. Bunny re-checking the delivered work
 * is the review that was owed — the dispatched one never produced a conclusion — so it may
 * conclude the task from that; the user can still close it from the panel, and either of them
 * can send it more work instead. Kept to one short clause each: it rides on a card line that
 * already leads with why the review failed, and names no tool, because the user reads it
 * verbatim.
 *
 * This used to say only the user could close it, which is what left Bunny reporting a batch as
 * finished while the panel still counted every one of those tasks as waiting.
 */
export const REVIEW_GAVE_UP_WAY_OUT = 'Bunny 可重新核对结案，用户也可标记完成或返工。';

/**
 * The same, for a review the user stopped themselves.
 *
 * Deliberately does not offer Bunny the re-check: the user stopped it, so whether it runs again
 * is theirs to say, and the prompt already tells Bunny not to redo it unasked. Kept as short as
 * the one above, and it rides on the same first line.
 */
export const REVIEW_STOPPED_WAY_OUT = '需用户要求才重新核对，也可标记完成或返工。';

export function reviewGaveUp(cause: string, retries: number): string {
  return `${cause}，自动重试 ${String(retries)} 次仍没完成`;
}

// The round budget and review delivery follow-up (bunny/round-budget.ts).

const TURN_ONLY_REMINDER =
  'This reminder applies only to the current Turn. Do not save or generalize it.';

const FREE_CALLS =
  '派任务（assignment_create，含 run_code 里调用）、续派返工（assignment_send）、结案（assignment_summary）、send_to_user、新建事项，以及记忆、账本、定时、设置、context.md 的写入命令本身不计轮次';

export function roundBudgetReminder(rounds: number, blockAt: number | undefined): string {
  const limit = blockAt === undefined ? '' : `从第 ${blockAt} 轮起，计数的工具调用会被拒绝。`;
  return wrapSystemReminder([
    `本轮对话已用 ${rounds} 轮计数的工具调用（计法同 <dispatch>）。按 <dispatch>，下一步应派任务（assignment_create），不再自己查；“再查一步就清楚了”也按超过算。${FREE_CALLS}。${limit}`,
    TURN_ONLY_REMINDER,
  ]);
}

export function reviewRoundBudgetReminder(rounds: number, blockAt: number | undefined): string {
  const limit = blockAt === undefined ? '' : `从第 ${blockAt} 轮起，计数的工具调用会被拒绝。`;
  return wrapSystemReminder([
    `本轮核对已用 ${rounds} 轮计数的工具调用（计法同 <dispatch>，<results> 上限为 3 轮）。核对通过请用 assignment_summary 记下结论并用 send_to_user 交付用户；没通过或证据不足请用 assignment_send 发回原任务（或派 verifier 子 Agent 核对），不再在主对话里继续自查。${FREE_CALLS}。${limit}`,
    TURN_ONLY_REMINDER,
  ]);
}

export function roundBudgetRefusal(rounds: number, blockAt: number): string {
  return `本轮对话已用 ${rounds} 轮计数的工具调用，从第 ${blockAt} 轮起不再自己查。请派任务（assignment_create）、发回原任务（assignment_send）、结案（assignment_summary），或用 send_to_user 告诉用户现状。${FREE_CALLS}，不受这条限制。`;
}

/**
 * Asked once when a coordinator Turn concludes a reviewed task (explicitly via
 * `assignment_summary`, or implicitly by leaving an open review to auto-close on finish)
 * without delivering anything through `send_to_user`.
 */
export const REVIEW_CONCLUDED_WITHOUT_DELIVERY_FOLLOW_UP = wrapSystemReminder([
  '这一轮你已经核对结案了任务（或本轮结束时未发回的任务将自动标为已完成），但还没有调用 send_to_user，用户看不到任何结论。请用 send_to_user 把结论发给用户：本轮结案任务的交付物会随这条回复自动显示，不必再附；只有不在其中、又需要交给用户的文件才附 <deliver-assets>。最后一条可带 end_turn=true（context.md 已写过则不必重写）；如果任务还没通过核对，请改用 assignment_send 发回原任务。只有纯后台事件且确实无需通知用户时，才调用 send_to_user({ end_turn: true })（省略 content）静默结束。用户发来的新消息、插话和问卷回答都需要可见回复。',
  TURN_ONLY_REMINDER,
]);

// A Bunny schedule (bunny/orchestration/schedule-space-label.ts).

/** The line naming the space a schedule belongs to, before the schedule's own text. */
export function scheduleSpacePrefix(spaceName: string): string {
  return `事项：${spaceName}\n\n`;
}

/** A schedule whose space was deleted names it so instead of by its raw ID. */
export function deletedScheduleSpace(spaceId: string): string {
  return `已删除（${spaceId}）`;
}
