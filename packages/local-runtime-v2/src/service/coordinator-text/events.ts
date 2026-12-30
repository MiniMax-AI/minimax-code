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
  getTaskReportFields,
  isBunnyEnglishLocale,
  resolveTaskReportDoneStatus,
  resolveTaskReportStoppedStatus,
  resolveTaskReportUserStoppedStatus,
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

const ROUND_INITIATOR_EN: Record<keyof typeof ROUND_INITIATOR, string> = {
  assigner: 'Dispatched by you',
  user: 'Initiated by the user in the task session. Not an approval, no verification needed; if ended normally, the task is closed as "Completed by user"',
};

/** One finished round as its report shows it; every text comes escaped. */
export interface TaskReportText {
  readonly external?: { readonly label: string; readonly phase: string };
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
  /** Blocking wrap_up confirmation card awaiting user decision. */
  readonly wrapUp?: {
    readonly recap?: string;
    readonly ask?: string;
    readonly decision?: string;
    readonly actions?: readonly string[];
  };
  /** Set when a blocking wrap_up card existed on the round even if write review withheld it. */
  readonly wrapUpBlocked?: true;
}

function withheldWrapUpNotice(en: boolean): string {
  return en
    ? 'Awaiting user confirmation (wrap_up card withheld by review; do not close the task automatically — ask the user to confirm in the task session).'
    : '等待用户确认（wrap_up 确认卡未通过审核已隐去，请勿自动结案，请提醒用户到任务会话中确认）。';
}

function wrapUpReportLines(
  wrapUp: TaskReportText['wrapUp'],
  wrapUpBlocked: boolean | undefined,
  en: boolean,
): string[] {
  if (!wrapUp) return wrapUpBlocked ? [withheldWrapUpNotice(en)] : [];
  const labels = en
    ? {
        header: 'Awaiting user confirmation (wrap_up; do not close the task automatically):',
        ask: 'Question: ',
        recap: 'Recap: ',
        actions: 'Options: ',
      }
    : {
        header: '等待用户确认（wrap_up 阻断，请勿自动结案）：',
        ask: '待确认问题：',
        recap: '阶段小结：',
        actions: '可选项：',
      };
  const lines: string[] = [labels.header];
  if (wrapUp.ask) lines.push(`${labels.ask}${wrapUp.ask}`);
  if (wrapUp.recap) lines.push(`${labels.recap}${wrapUp.recap}`);
  if (wrapUp.actions?.length) lines.push(`${labels.actions}${wrapUp.actions.join(' / ')}`);
  return lines;
}

function externalReportLines({ external, markedCompleteByUser }: TaskReportText, en: boolean) {
  if (!external) return [];
  const assistant = `${en ? 'Assistant' : '执行方'} · ${external.label} · ${external.phase}`;
  if (markedCompleteByUser) return [assistant];
  return [
    assistant,
    en
      ? 'Check the request against the reply and delivery evidence. Report gaps for the user to decide. Never automatically resend or spend more third-party quota.'
      : '结合回复和交付证据核对核心诉求。存疑时如实告知用户，由用户决定，不自动打回、重发或再次付费。',
  ];
}

export function renderTaskReport(report: TaskReportText): {
  content: string;
  displayContent: string;
} {
  const en = isBunnyEnglishLocale();
  const field = getTaskReportFields();
  const taskUrl = formatBunnyLink({ kind: 'task', id: report.sessionId });
  const location = report.spaceName
    ? `${report.spaceName} · ${report.projectName}`
    : report.projectName;
  const initiator = en ? ROUND_INITIATOR_EN[report.initiator] : ROUND_INITIATOR[report.initiator];
  const markedCompleteLine = en
    ? 'The user has marked this task complete. This report was produced before closure; sync deliverables only without re-verifying or re-dispatching.'
    : '用户已标记完成。这是结案前产生的回报，只同步交付结果，无需复核或重新派工。';
  const errorPrefix = en ? 'Error: ' : '出错：';
  const statusLine =
    report.error === undefined
      ? `${field.status}${roundStatus(report.stopped)}`
      : `${field.status}${errorPrefix}${report.error}`;
  const body = taskReportBlock([
    taskReportHeader(report.title, location, report.sessionId),
    `${field.link}${taskUrl}`,
    `${field.initiator}${initiator}`,
    ...(report.markedCompleteByUser ? [markedCompleteLine] : []),
    statusLine,
    ...externalReportLines(report, en),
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
    ...wrapUpReportLines(report.wrapUp, report.wrapUpBlocked, en),
    field.finalReply,
    ...report.finalReply,
    ...reportFiles(report, field),
  ]);
  const reminder = wrapSystemReminder(
    en
      ? 'If reporting this task to the user, follow the <task_report> section in the system prompt and honor any reporting preferences the user has stated.'
      : '若要向用户汇报这项任务，按系统提示词里的 <task_report> 一节写，并落实用户对汇报提过的要求。',
  );
  return { content: `${body}\n${reminder}`, displayContent: body };
}

/** Always separates labeled deliverables, evidence, and unlabeled files so unlabeled files never pose as auto-shown deliverables. */
function reportFiles(
  report: TaskReportText,
  field: ReturnType<typeof getTaskReportFields>,
): string[] {
  const list = (label: string, paths: readonly string[] | undefined): string[] =>
    paths?.length ? [label, ...paths.map((path) => `- ${path}`)] : [];
  return [
    ...list(field.deliverables, report.deliverables),
    ...list(field.evidence, report.evidence),
    ...list(field.unlabeled, report.files),
  ];
}

function roundStatus(stopped: TaskReportText['stopped']): string {
  if (stopped === 'user') return resolveTaskReportUserStoppedStatus();
  return stopped ? resolveTaskReportStoppedStatus() : resolveTaskReportDoneStatus();
}

/** The line between the head and the tail of a long final reply's preview. */
export function replyOmissionLine(omittedTokens: number): string {
  return isBunnyEnglishLocale()
    ? `… (~ ${String(omittedTokens)} tokens omitted in between) …`
    : `……（中间省略约 ${String(omittedTokens)} token）……`;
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
  if (isBunnyEnglishLocale()) {
    const kept =
      shown === 'edges'
        ? 'only head and tail preview shown here'
        : 'only the opening paragraph is shown here; the full text is in the task session';
    return `(Final reply is ~${String(totalTokens)} tokens; ${kept}. Read the full text with session_id: ${sessionId}: on turns with run_code call await tools.session_messages(...) inside run_code; on other turns call session_messages via mcp_invoke (set tool_name to session_messages); if long, page through with the returned offset to the end. Read the full text before verifying.)`;
  }
  const kept = shown === 'edges' ? '这里只有首尾预览' : '这里只有开头一段，全文在任务会话里';
  return `（最终回复约 ${String(totalTokens)} token，${kept}。读全文用 session_id：${sessionId}：有 run_code 的回合在 run_code 里 await tools.session_messages(...)，其他回合用 mcp_invoke 调 session_messages（tool_name 写 session_messages）；回复太长时按返回的 offset 分段读到结尾。读完全文再核对。）`;
}

/**
 * Why a task's round failed when the app's restart cut it off: its status shows it, and Bunny
 * gets the round back with it as a failed round.
 */
/** @internal */
export const ROUND_INTERRUPTED_BY_RESTART = '这一轮被应用重启打断';
const ROUND_INTERRUPTED_BY_RESTART_EN = 'This round was interrupted by an app restart';
export function resolveRoundInterruptedByRestart(): string {
  return isBunnyEnglishLocale() ? ROUND_INTERRUPTED_BY_RESTART_EN : ROUND_INTERRUPTED_BY_RESTART;
}

/**
 * Why a task's round failed, for a failure the model service reported. A task report and the
 * state block show this instead of the provider's words, so Bunny's context does not fill with
 * long English errors on Turns no user message started. Each reason keeps
 * what Bunny's retry rules need: temporary or not, and whether the user has to act.
 */
export const TASK_ERROR_REASON = {
  get refusal(): string {
    return isBunnyEnglishLocale()
      ? 'Model service refused this round (safety policy block); retrying unchanged will usually be refused again'
      : '模型服务拒绝处理这一轮的请求（安全策略拦截），原样重试通常还会被拒';
  },
  get refusalCooldown(): string {
    return isBunnyEnglishLocale()
      ? 'Model service paused requests briefly after a refusal; retry after a short wait'
      : '模型服务在上一次拒绝后暂停受理，过一会儿才能重试';
  },
  get busy(): string {
    return isBunnyEnglishLocale()
      ? 'Model service is busy or rate-limited (temporary fault)'
      : '模型服务繁忙或限流，属于临时故障';
  },
  get quota(): string {
    return isBunnyEnglishLocale()
      ? 'Model usage quota is exhausted; user action required'
      : '模型用量额度已用完，需要用户处理';
  },
  get auth(): string {
    return isBunnyEnglishLocale()
      ? 'Model service authentication failed; user needs to check sign-in or API key'
      : '模型服务认证失败，需要用户检查登录或模型密钥';
  },
  get network(): string {
    return isBunnyEnglishLocale()
      ? 'Model service connection timed out or network dropped (temporary fault)'
      : '连接模型服务超时或网络中断，属于临时故障';
  },
  get server(): string {
    return isBunnyEnglishLocale()
      ? 'Model service internal error (temporary fault)'
      : '模型服务内部出错，属于临时故障';
  },
  get tooLong(): string {
    return isBunnyEnglishLocale()
      ? 'Conversation context is too long for the model to continue this round'
      : '对话内容太多，模型无法继续处理这一轮';
  },
  get outputLimit(): string {
    return isBunnyEnglishLocale()
      ? 'Model output reached its length limit before finishing this round'
      : '模型输出达到长度上限，这一轮没写完';
  },
  get notFound(): string {
    return isBunnyEnglishLocale()
      ? 'Selected model or service could not be found'
      : '找不到所选的模型或服务';
  },
  get badRequest(): string {
    return isBunnyEnglishLocale()
      ? 'Model service rejected the format or parameters of this request'
      : '模型服务不接受这次请求的格式或参数';
  },
  get aborted(): string {
    return isBunnyEnglishLocale() ? 'This round was aborted' : '这一轮被中止';
  },
  get contentSafetyAuth(): string {
    return isBunnyEnglishLocale()
      ? 'Content safety review authentication failed and withdrew this round; please check account sign-in status'
      : '内容审核登录鉴权失效导致本轮被撤回，需检查账号登录状态';
  },
  get contentSafetyNetwork(): string {
    return isBunnyEnglishLocale()
      ? 'Content safety review network interruption stopped this round before producing a complete reply (temporary fault)'
      : '内容审核网络中断导致本轮停止，未产出完整回复（临时故障）';
  },
  get emptyOutput(): string {
    return isBunnyEnglishLocale()
      ? 'This task round ended without producing a valid text reply, deliverable file, or pending question'
      : '任务本轮已结束，但未产出有效文字回复、交付文件或待答问题';
  },
};

const CONTENT_SAFETY_WITHDRAWAL_DETAIL_PREFIX = 'content_safety_withdrawal:';
const CONTENT_SAFETY_AUTH_WITHDRAWAL_DETAIL = 'content_safety_auth_withdrawal';
const CONTENT_SAFETY_NETWORK_WITHDRAWAL_DETAIL = 'content_safety_network_withdrawal';
export const EMPTY_TASK_ROUND_OUTPUT_DETAIL = 'empty_task_round_output';

function formatContentSafetyWithdrawalDetail(code = 50201): string {
  const normalized = Number.isInteger(code) && code > 0 ? code : 50201;
  return `${CONTENT_SAFETY_WITHDRAWAL_DETAIL_PREFIX}${String(normalized)}`;
}

export function formatSafetyWithdrawalDetail(
  withdrawal:
    | { readonly kind: 'content'; readonly code: number }
    | { readonly kind: 'auth' }
    | { readonly kind: 'network' },
): string {
  if (withdrawal.kind === 'content') return formatContentSafetyWithdrawalDetail(withdrawal.code);
  return withdrawal.kind === 'auth'
    ? CONTENT_SAFETY_AUTH_WITHDRAWAL_DETAIL
    : CONTENT_SAFETY_NETWORK_WITHDRAWAL_DETAIL;
}

export function resolveContentSafetyWithdrawalReason(code = 50201): string {
  const normalized = Number.isInteger(code) && code > 0 ? code : 50201;
  return isBunnyEnglishLocale()
    ? `This round was withdrawn by content safety review (${String(normalized)}) without producing a valid reply; retrying unchanged will usually be blocked again`
    : `本轮因内容安全审核（${String(normalized)}）被撤回，未产出有效回复；原样重试通常仍会被拦截`;
}

function parseContentSafetyReviewCode(trimmed: string): number | undefined {
  if (trimmed.startsWith(CONTENT_SAFETY_WITHDRAWAL_DETAIL_PREFIX)) {
    const raw = Number(trimmed.slice(CONTENT_SAFETY_WITHDRAWAL_DETAIL_PREFIX.length));
    return Number.isInteger(raw) && raw > 0 ? raw : 50201;
  }
  const match =
    /^本轮因内容安全审核（(\d+)）被撤回/u.exec(trimmed) ??
    /^This round was withdrawn by content safety review \((\d+)\)/u.exec(trimmed);
  return match ? Number(match[1]) : undefined;
}

const ABNORMAL_PREFIX_MATCHERS: ReadonlyArray<{
  readonly matches: (trimmed: string) => boolean;
  readonly reason: () => string;
}> = [
  {
    matches: (s) =>
      s === CONTENT_SAFETY_AUTH_WITHDRAWAL_DETAIL ||
      s.startsWith('内容审核登录鉴权失效导致本轮被撤回') ||
      s.startsWith('Content safety review authentication failed and withdrew this round'),
    reason: () => TASK_ERROR_REASON.contentSafetyAuth,
  },
  {
    matches: (s) =>
      s === CONTENT_SAFETY_NETWORK_WITHDRAWAL_DETAIL ||
      s.startsWith('内容审核网络中断导致本轮停止') ||
      s.startsWith('Content safety review network interruption stopped this round'),
    reason: () => TASK_ERROR_REASON.contentSafetyNetwork,
  },
  {
    matches: (s) =>
      s === EMPTY_TASK_ROUND_OUTPUT_DETAIL ||
      s.startsWith('任务本轮已结束，但未产出有效文字回复、交付文件或待答问题') ||
      s.startsWith('This task round ended without producing a valid text reply'),
    reason: () => TASK_ERROR_REASON.emptyOutput,
  },
];

export function resolveAbnormalTaskRoundFailureReason(
  detail: string | undefined,
): string | undefined {
  const trimmed = detail?.trim();
  if (!trimmed) return undefined;
  const code = parseContentSafetyReviewCode(trimmed);
  if (code !== undefined) return resolveContentSafetyWithdrawalReason(code);
  return ABNORMAL_PREFIX_MATCHERS.find((entry) => entry.matches(trimmed))?.reason();
}

export function isAbnormalTaskRoundFailureDetail(detail: string | undefined): boolean {
  return resolveAbnormalTaskRoundFailureReason(detail) !== undefined;
}

/** Why a review gave up; the first line of the reason, written for the user. */
export const REVIEW_STOPPED = '核对被停止';
export const REVIEW_STOPPED_EN = 'Verification stopped';
export function resolveReviewStopped(): string {
  return isBunnyEnglishLocale() ? REVIEW_STOPPED_EN : REVIEW_STOPPED;
}

export const REVIEW_FAILURE_CAUSE = {
  get restart(): string {
    return isBunnyEnglishLocale() ? 'App restart interrupted verification' : '应用重启打断了核对';
  },
  get timeout(): string {
    return isBunnyEnglishLocale() ? 'Verification timed out' : '核对超时';
  },
  get failed(): string {
    return isBunnyEnglishLocale()
      ? 'Model or service error during verification'
      : '核对时模型或服务出错';
  },
};

export const VERDICT_REVIEW_GAVE_UP_STOPPED_ZH = '核对任务被停止，没能给出结论';
export const VERDICT_REVIEW_GAVE_UP_STOPPED_EN =
  'Verification task was stopped before producing a conclusion';

/**
 * Why a dispatched review stopped holding a task's conclusion. Each is one line written for
 * the user, and each is followed by REVIEW_GAVE_UP_WAY_OUT so the way out is always said.
 */
export const VERDICT_REVIEW_GAVE_UP = {
  get missing(): string {
    return isBunnyEnglishLocale() ? 'Verification task no longer exists' : '核对任务已经不在了';
  },
  get closed(): string {
    return isBunnyEnglishLocale() ? 'Verification task was closed' : '核对任务已被关闭';
  },
  get failed(): string {
    return isBunnyEnglishLocale()
      ? 'Verification task encountered an error before producing a conclusion'
      : '核对任务出错，没能给出结论';
  },
  get stopped(): string {
    return isBunnyEnglishLocale()
      ? VERDICT_REVIEW_GAVE_UP_STOPPED_EN
      : VERDICT_REVIEW_GAVE_UP_STOPPED_ZH;
  },
  get switchedOff(): string {
    return isBunnyEnglishLocale()
      ? 'Verification gate was turned off; this task is no longer waiting for a verdict'
      : '等待核对已被关闭，这个任务不再等核对结论';
  },
};

/** The same, for a review that ran past its deadline without reporting. */
export function verdictReviewTimedOut(minutes: number): string {
  return isBunnyEnglishLocale()
    ? `Verification task did not produce a conclusion within ${String(minutes)} minutes`
    : `核对任务超过 ${String(minutes)} 分钟没有给出结论`;
}

/**
 * The same, for a review that did report and whose verdict no coordinator turn ever read.
 *
 * The verdict is not thrown away and the task is not concluded by it: closing a task takes
 * Bunny's confirmation, and that stays true on this path too. The gate opens so the user is
 * not left waiting behind it, with the verdict kept as the evidence of what the review found.
 */
export function verdictUnreadTimedOut(minutes: number): string {
  return isBunnyEnglishLocale()
    ? `Verification conclusion was saved, but went unread for over ${String(minutes)} minutes`
    : `核对结论已经存下，但超过 ${String(minutes)} 分钟没有人读取`;
}

/**
 * What can still happen to a task whose dispatched review gave up; appended to the reason on the
 * same line, on both the report path and the verdict path.
 */
/** @internal */
export const REVIEW_GAVE_UP_WAY_OUT = 'Bunny 可重新核对结案，用户也可标记完成或返工。';
const REVIEW_GAVE_UP_WAY_OUT_EN =
  'Bunny can re-verify and close it, or you can mark it complete or request rework.';
export function resolveReviewGaveUpWayOut(): string {
  return isBunnyEnglishLocale() ? REVIEW_GAVE_UP_WAY_OUT_EN : REVIEW_GAVE_UP_WAY_OUT;
}

/**
 * The same, for a review the user stopped themselves.
 */
/** @internal */
export const REVIEW_STOPPED_WAY_OUT = '需用户要求才重新核对，也可标记完成或返工。';
const REVIEW_STOPPED_WAY_OUT_EN =
  'Re-verification runs only if requested by the user; you can also mark it complete or request rework.';
export function resolveReviewStoppedWayOut(): string {
  return isBunnyEnglishLocale() ? REVIEW_STOPPED_WAY_OUT_EN : REVIEW_STOPPED_WAY_OUT;
}

export function reviewGaveUp(cause: string, retries: number): string {
  return isBunnyEnglishLocale()
    ? `${cause}; still unfinished after ${String(retries)} automatic retries`
    : `${cause}，自动重试 ${String(retries)} 次仍没完成`;
}

export function reviewSteeredDeferralExhausted(retries: number): string {
  return isBunnyEnglishLocale()
    ? `Verification was interrupted by user messages and remains unconfirmed after ${String(retries)} automatic deferrals`
    : `核对被用户插话打断，自动退回重审 ${String(retries)} 次后仍未确认结果`;
}

export function unansweredHeavyToolRefusal(toolName: string): string {
  if (isBunnyEnglishLocale()) {
    return [
      `This ${toolName} call was not executed: this turn started from a user message, and you have not sent any visible reply via send_to_user yet.`,
      'If this is an execution task, dispatch it directly with assignment_create and inform the user via send_to_user; if it genuinely only needs a small action in the main conversation, send a brief acknowledgement via send_to_user first and then proceed.',
      'This check blocks at most once per turn; subsequent calls in this turn will go through.',
    ].join('\n');
  }
  return [
    `这次 ${toolName} 调用没有执行：本轮由用户发消息发起，但你尚未通过 send_to_user 向用户发送可见回复。`,
    '若属于执行任务，请直接调用 assignment_create 派单并用 send_to_user 告知用户；若确需在主对话执行一步小操作，请先调用 send_to_user 回应用户一句再继续。',
    '本检查在单个用户回合最多拦截一次，之后的调用会放行。',
  ].join('\n');
}

export function postDispatchHeavyToolRefusal(toolName: string): string {
  if (isBunnyEnglishLocale()) {
    return [
      `This ${toolName} call was refused: a task has already been dispatched via assignment_create in this turn, so the main conversation no longer runs scripts or edits files itself.`,
      'Send any supplemental materials or instructions to the task session via assignment_send, or reply to the user with send_to_user and end this turn.',
    ].join('\n');
  }
  return [
    `这次 ${toolName} 调用被拒绝：本轮已通过 assignment_create 派出任务，主对话不再自行执行脚本或修改文件。`,
    '补充材料请通过 assignment_send 发给任务会话，或调用 send_to_user 回复用户后结束本轮。',
  ].join('\n');
}

// The round budget and review delivery follow-up (bunny/round-budget.ts).

const TURN_ONLY_REMINDER =
  'This reminder applies only to the current Turn. Do not save or generalize it.';

const FREE_CALLS =
  '派任务（assignment_create，含 run_code 里调用）、续派返工（assignment_send）、结案（assignment_summary）、send_to_user、新建事项，以及记忆、账本、定时、设置、context.md 的写入命令本身不计轮次';

const FREE_CALLS_EN =
  'Dispatching tasks (assignment_create, including inside run_code), continuing/reworking tasks (assignment_send), concluding tasks (assignment_summary), send_to_user, creating items, and write commands for memory, ledger, schedules, settings, and context.md do not count toward the round limit';

export function roundBudgetReminder(rounds: number, blockAt: number | undefined): string {
  if (isBunnyEnglishLocale()) {
    const limit =
      blockAt === undefined
        ? ''
        : ` Starting at round ${blockAt}, counted tool calls will be refused.`;
    return wrapSystemReminder([
      `This turn has used ${rounds} counted tool-call rounds (counted per <dispatch>). Per <dispatch>, dispatch a task next (assignment_create) instead of investigating further yourself; "one more check and it will be clear" also exceeds the limit. ${FREE_CALLS_EN}.${limit}`,
      TURN_ONLY_REMINDER,
    ]);
  }
  const limit = blockAt === undefined ? '' : `从第 ${blockAt} 轮起，计数的工具调用会被拒绝。`;
  return wrapSystemReminder([
    `本轮对话已用 ${rounds} 轮计数的工具调用（计法同 <dispatch>）。按 <dispatch>，下一步应派任务（assignment_create），不再自己查；“再查一步就清楚了”也按超过算。${FREE_CALLS}。${limit}`,
    TURN_ONLY_REMINDER,
  ]);
}

export function reviewRoundBudgetReminder(rounds: number, blockAt: number | undefined): string {
  if (isBunnyEnglishLocale()) {
    const limit =
      blockAt === undefined
        ? ''
        : ` Starting at round ${blockAt}, counted tool calls will be refused.`;
    return wrapSystemReminder([
      `Verification in this turn has used ${rounds} counted tool-call rounds (counted per <dispatch>; <results> cap is 3 rounds). If verification passes, record the conclusion with assignment_summary and deliver to the user with send_to_user; if it fails or evidence is insufficient, send it back with assignment_send (or dispatch a verifier sub-Agent) instead of continuing to check in the main conversation. ${FREE_CALLS_EN}.${limit}`,
      TURN_ONLY_REMINDER,
    ]);
  }
  const limit = blockAt === undefined ? '' : `从第 ${blockAt} 轮起，计数的工具调用会被拒绝。`;
  return wrapSystemReminder([
    `本轮核对已用 ${rounds} 轮计数的工具调用（计法同 <dispatch>，<results> 上限为 3 轮）。核对通过请用 assignment_summary 记下结论并用 send_to_user 交付用户；没通过或证据不足请用 assignment_send 发回原任务（或派 verifier 子 Agent 核对），不再在主对话里继续自查。${FREE_CALLS}。${limit}`,
    TURN_ONLY_REMINDER,
  ]);
}

export function roundBudgetRefusal(rounds: number, blockAt: number): string {
  if (isBunnyEnglishLocale()) {
    return `This turn has used ${rounds} counted tool-call rounds; self-lookup stops at round ${blockAt}. Please dispatch a task (assignment_create), send back to the original task (assignment_send), record a conclusion (assignment_summary), or inform the user via send_to_user. ${FREE_CALLS_EN}, and are exempt from this limit.`;
  }
  return `本轮对话已用 ${rounds} 轮计数的工具调用，从第 ${blockAt} 轮起不再自己查。请派任务（assignment_create）、发回原任务（assignment_send）、结案（assignment_summary），或用 send_to_user 告诉用户现状。${FREE_CALLS}，不受这条限制。`;
}

/**
 * Asked once when a coordinator Turn concludes a reviewed task (explicitly via
 * `assignment_summary`, or implicitly by leaving an open review to auto-close on finish)
 * without delivering anything through `send_to_user`.
 */
/** @internal */
export const REVIEW_CONCLUDED_WITHOUT_DELIVERY_FOLLOW_UP = wrapSystemReminder([
  '这一轮你已经核对结案了任务（或本轮结束时未发回的任务将自动标为已完成），但还没有调用 send_to_user，用户看不到任何结论。请用 send_to_user 把结论发给用户：本轮结案任务的交付物会随这条回复自动显示，不必再附；只有不在其中、又需要交给用户的文件才附 <deliver-assets>。最后一条可带 end_turn=true（context.md 已写过则不必重写）；如果任务还没通过核对，请改用 assignment_send 发回原任务。只有纯后台事件且确实无需通知用户时，才调用 send_to_user({ end_turn: true })（省略 content）静默结束。用户发来的新消息、插话和问卷回答都需要可见回复。',
  TURN_ONLY_REMINDER,
]);

const REVIEW_CONCLUDED_WITHOUT_DELIVERY_FOLLOW_UP_EN = wrapSystemReminder([
  'In this turn you have already verified and concluded a task (or tasks not sent back will automatically close as completed when this turn ends), but you have not called send_to_user yet, so the user cannot see any conclusion. Use send_to_user to send the outcome to the user: deliverables of tasks concluded this turn are shown automatically with that reply and need not be re-attached; attach <deliver-assets> only for extra files not among them that the user needs. Pass end_turn=true on the final message (no need to rewrite context.md if already updated); if the task did not pass verification, send it back with assignment_send instead. Only for a purely background event that genuinely needs no user notification may you call send_to_user({ end_turn: true }) (omitting content) to end silently. New user messages, steerings, and questionnaire answers always require a visible reply.',
  TURN_ONLY_REMINDER,
]);

export function resolveReviewConcludedWithoutDeliveryFollowUp(): string {
  return isBunnyEnglishLocale()
    ? REVIEW_CONCLUDED_WITHOUT_DELIVERY_FOLLOW_UP_EN
    : REVIEW_CONCLUDED_WITHOUT_DELIVERY_FOLLOW_UP;
}

// A Bunny schedule (bunny/orchestration/schedule-space-label.ts).

/** The line naming the space a schedule belongs to, before the schedule's own text. */
export function scheduleSpacePrefix(spaceName: string): string {
  return isBunnyEnglishLocale() ? `Item: ${spaceName}\n\n` : `事项：${spaceName}\n\n`;
}

/** A schedule whose space was deleted names it so instead of by its raw ID. */
export function deletedScheduleSpace(spaceId: string): string {
  return isBunnyEnglishLocale() ? `Deleted (${spaceId})` : `已删除（${spaceId}）`;
}

// Space action ledger actor labels (session-system/files/library/atomic-ops/).

const SPACE_LEDGER_ACTORS = ['user', 'bunny', 'system'] as const;
export type SpaceLedgerActor = (typeof SPACE_LEDGER_ACTORS)[number];
export const SPACE_LEDGER_COORDINATOR_ACTOR: SpaceLedgerActor = 'bunny';
