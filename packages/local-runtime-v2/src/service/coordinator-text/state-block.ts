/**
 * Reader: Bunny's main conversation model.
 * Injected: the state block opening every Turn, right after the `<wake>` line: the full state
 * when the session has no delivered baseline (the first Turn, after every compaction), else
 * only what changed outside Bunny's own actions. The compaction handoff header reuses the task
 * rows and the ledger section.
 * Cache: written into canonical history as a hidden message before the Turn's user or event
 * message, so later requests read it from the cached prefix.
 *
 * Bunny's memory (the last section) is read at the end of the system prompt instead, rebuilt
 * when the memory files change, so it is part of the cached system prefix.
 */
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { toNavigationPlainText } from '@mavis/shared/navigation-text';

// The block's sections and its own lines.

export const STATE_SECTIONS = {
  get tasks(): string {
    return isBunnyEnglishLocale() ? 'Tasks:' : '任务：';
  },
  get ledger(): string {
    return isBunnyEnglishLocale() ? 'Recent agreements:' : '近期约定：';
  },
  get contexts(): string {
    return isBunnyEnglishLocale() ? 'Item briefs context.md:' : '事项简报 context.md：';
  },
  get spaces(): string {
    return isBunnyEnglishLocale() ? 'Items:' : '事项：';
  },
  get projects(): string {
    return isBunnyEnglishLocale() ? 'Recent projects:' : '近期项目：';
  },
};

/** An empty list. */
const STATE_NONE = '无';
export function resolveStateNone(): string {
  return isBunnyEnglishLocale() ? 'None' : STATE_NONE;
}

/** The line a block carries when the view read took longer than its cap. */
/** @internal */
export const STALE_STATE_LINE = '状态可能滞后';
export function resolveStaleStateLine(): string {
  return isBunnyEnglishLocale() ? 'State may be lagging' : STALE_STATE_LINE;
}

/** The line a part of the block that could not be read writes in its place. */
const STATE_UNREADABLE_LINE = {
  task_view: '任务：这一轮读不出，读得出后补上',
  previous_turn_start: '上一轮开始时间：这一轮读不出',
  space_list: '事项列表：这一轮读不出，读得出后补上',
  ledger: '近期约定：账本暂时读不出，读得出后补上；需要时用 working_state list 读现行条目',
  overview: '事项和近期项目：这一轮读不出，读得出后补上',
  ui_view: '界面：这一轮读不出',
  recall_precheck: '可能相关的早前对话：这一轮读不出，需要时用 conversation_search 查',
  space_context: '事项简报 context.md：这一轮读不出，读得出后补上',
  reminders: '提醒：这一轮读不出，读得出后补上',
  memory: '记忆：这一轮读不出，读得出后补上',
} as const;

const STATE_UNREADABLE_LINE_EN: Record<keyof typeof STATE_UNREADABLE_LINE, string> = {
  task_view: 'Tasks: unavailable this turn; will catch up once readable',
  previous_turn_start: 'Previous turn start time: unavailable this turn',
  space_list: 'Item list: unavailable this turn; will catch up once readable',
  ledger:
    'Recent agreements: ledger temporarily unavailable; will catch up once readable. Use working_state list if needed',
  overview: 'Items and recent projects: unavailable this turn; will catch up once readable',
  ui_view: 'Interface: unavailable this turn',
  recall_precheck:
    'Possibly relevant earlier conversations: unavailable this turn; use conversation_search if needed',
  space_context: 'Item briefs context.md: unavailable this turn; will catch up once readable',
  reminders: 'Reminders: unavailable this turn; will catch up once readable',
  memory: 'Memory: unavailable this turn; will catch up once readable',
};

/** That line, naming the entries of the part that could not be read when `detail` is given. */
export function stateUnreadableLine(
  item: keyof typeof STATE_UNREADABLE_LINE,
  detail?: string,
): string {
  if (isBunnyEnglishLocale()) {
    const line = STATE_UNREADABLE_LINE_EN[item];
    return detail ? line.replace(': ', `: ${detail} `) : line;
  }
  const line = STATE_UNREADABLE_LINE[item];
  return detail ? line.replace('：', `：${detail} `) : line;
}

export function stateTimeLine(nowMs: number, previousStartMs: number | undefined): string {
  if (isBunnyEnglishLocale()) {
    const since =
      previousStartMs === undefined ? '' : `, ${stateAge(nowMs - previousStartMs)} since last turn`;
    return `Now: ${stateLocalTime(nowMs)}${since}`;
  }
  const since =
    previousStartMs === undefined ? '' : `，距上一轮 ${stateAge(nowMs - previousStartMs)}`;
  return `现在：${stateLocalTime(nowMs)}${since}`;
}

const FENCED_CODE_BLOCK_RE =
  /(?:^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\1[ \t]*(?=\n|$)|$)/gu;
const BLOCKQUOTE_OR_PROTOCOL_QUOTE_LINE_RE =
  /^[ \t]{0,3}(?:>[^\n]*|Quoted message\s*\(message [^\n]*)$/gmu;
const URL_OR_CODE_RE = /https?:\/\/\S+|`[^`]*`/gu;
const HAN_RE = /\p{Script=Han}/gu;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HANGUL_RE = /\p{Script=Hangul}/gu;
const CYRILLIC_RE = /\p{Script=Cyrillic}/gu;
const ARABIC_RE = /\p{Script=Arabic}/gu;
const ASCII_LATIN_RE = /[A-Za-z]/gu;
const EXTENDED_LATIN_RE = /[\u00C0-\u024F]/gu;
const LATIN_WORD_RE = /[A-Za-z\u00C0-\u024F]{2,}/gu;

/**
 * Best-effort script-based language hint for the user's current message.
 * Strips quoted context blocks (retaining user-authored selection comments),
 * Markdown blockquotes, fenced/inline code, and URLs before counting scripts,
 * and returns undefined for very short / ambiguous inputs (e.g. "ok", "stop", code-only).
 */
function extractUserAuthoredProse(userText: string): string {
  if (!userText) return '';
  const withoutCodeAndQuotes = userText
    .replace(/\r\n?/gu, '\n')
    .replace(FENCED_CODE_BLOCK_RE, '\n')
    .replace(BLOCKQUOTE_OR_PROTOCOL_QUOTE_LINE_RE, ' ')
    .replace(URL_OR_CODE_RE, ' ');
  return toNavigationPlainText(withoutCodeAndQuotes).replace(URL_OR_CODE_RE, ' ').trim();
}

function countMatches(text: string, re: RegExp): number {
  return text.match(re)?.length ?? 0;
}

function detectLatinLanguageHint(cleaned: string, asciiLatin: number): string | undefined {
  const extLatin = countMatches(cleaned, EXTENDED_LATIN_RE);
  if (asciiLatin + extLatin < 12) return undefined;
  if (countMatches(cleaned, LATIN_WORD_RE) < 2) return undefined;
  return 'the same Latin-script language as the user message (e.g. English)';
}

function detectUserMessageLanguageHint(userText: string): string | undefined {
  const cleaned = extractUserAuthoredProse(userText);
  if (!cleaned) return undefined;
  const kana = countMatches(cleaned, KANA_RE);
  if (kana >= 2) return 'Japanese';
  const hangul = countMatches(cleaned, HANGUL_RE);
  if (hangul >= 2) return 'Korean';
  const han = countMatches(cleaned, HAN_RE);
  if (han >= 2) return 'Chinese';
  if (han >= 1 || kana >= 1 || hangul >= 1) return undefined;
  const asciiLatin = countMatches(cleaned, ASCII_LATIN_RE);
  if (countMatches(cleaned, CYRILLIC_RE) >= 4) return 'Russian / Cyrillic';
  if (countMatches(cleaned, ARABIC_RE) >= 4) return 'Arabic';
  return detectLatinLanguageHint(cleaned, asciiLatin);
}

/**
 * Explicit per-turn user message language hint for <mcode-state>.
 * Only injected under non-Chinese app locales so Chinese-locale state blocks remain untouched.
 */
export function userMessageLanguageLine(userText: string): string | undefined {
  if (!isBunnyEnglishLocale()) return undefined;
  const lang = detectUserMessageLanguageHint(userText);
  if (!lang) return undefined;
  return `User message language: ${lang} (reply, space names, and task names should match this language rather than appLocale or prompt examples, unless the user explicitly asks for another output language)`;
}

/** What the Bunny panel shows; the space name comes escaped. */
export interface PanelViewText {
  readonly reportedAtMs: number;
  readonly panelOpen: boolean;
  readonly spaceName?: string;
}

export function panelViewLine(view: PanelViewText | undefined, nowMs: number): string {
  if (isBunnyEnglishLocale()) {
    if (!view) return 'Interface: unknown';
    const prefix = `Interface (reported ${stateAge(nowMs - view.reportedAtMs)} ago): `;
    if (!view.panelOpen) return `${prefix}Bunny panel closed`;
    const space = view.spaceName === undefined ? 'All items' : view.spaceName;
    return `${prefix}Bunny panel open, viewing item ${space}`;
  }
  if (!view) return '界面：未知';
  const prefix = `界面（${stateAge(nowMs - view.reportedAtMs)}前上报）：`;
  if (!view.panelOpen) return `${prefix}Bunny 面板未打开`;
  const space = view.spaceName === undefined ? '全部' : ` ${view.spaceName}`;
  return `${prefix}Bunny 面板已打开，打开的事项是${space}`;
}

/** One space of the full block's overview; every text comes escaped. */
export interface SpaceOverviewText {
  readonly name: string;
  readonly id: string;
  /** `''` when the space has no goal. */
  readonly goal: string;
  readonly projects: readonly string[];
  /** Absent when the task view could not be read. */
  readonly openTasks?: number;
}

export function spaceOverviewLine(space: SpaceOverviewText): string {
  if (isBunnyEnglishLocale()) {
    const open = space.openTasks === undefined ? '' : `Open tasks: ${String(space.openTasks)}`;
    return `- ${space.name} (${space.id}): ${spaceDetail(space)}${open}`.trimEnd();
  }
  const open = space.openTasks === undefined ? '' : `未结束的任务 ${String(space.openTasks)} 个`;
  return `- ${space.name}（${space.id}）：${spaceDetail(space)}${open}`;
}

/** The line that stands for spaces with no open task and no change in the last 7 days. */
export function spaceOmittedLine(count: number): string {
  return isBunnyEnglishLocale()
    ? `${count} more items with no open tasks and no changes in the last 7 days are not listed; use bunny_task_space_list to read them.`
    : `另有 ${count} 个事项没有未结束的任务、最近 7 天也没有变动，没有列出，用 bunny_task_space_list 查。`;
}

function spaceDetail(space: SpaceOverviewText): string {
  if (isBunnyEnglishLocale()) {
    const goal = space.goal ? `Goal: ${space.goal}. ` : 'No goal. ';
    const projects = space.projects.length ? space.projects.join(', ') : resolveStateNone();
    return `${goal}Linked projects: ${projects}. `;
  }
  const goal = space.goal ? `目标是${space.goal}。` : '没有目标。';
  const projects = space.projects.length ? space.projects.join('、') : STATE_NONE;
  return `${goal}关联项目：${projects}。`;
}

export function recentProjectLine(name: string, dir: string, idleMs: number): string {
  if (isBunnyEnglishLocale()) {
    return `- ${name}  ${dir}  ${stateAge(idleMs)} ago`;
  }
  return `- ${name}  ${dir}  ${stateAge(idleMs)}前`;
}

function stateAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (isBunnyEnglishLocale()) {
    if (minutes < 60) return `${String(minutes)} min`;
    if (minutes < 1440) return `${String(Math.floor(minutes / 60))} hr`;
    const days = Math.floor(minutes / 1440);
    return `${String(days)} ${days === 1 ? 'day' : 'days'}`;
  }
  if (minutes < 60) return `${String(minutes)} 分钟`;
  if (minutes < 1440) return `${String(Math.floor(minutes / 60))} 小时`;
  return `${String(Math.floor(minutes / 1440))} 天`;
}

const EN_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function stateLocalTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (isBunnyEnglishLocale()) {
    return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${EN_WEEKDAYS[d.getDay()]!} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 周${'日一二三四五六'[d.getDay()]!} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Task rows (assignment/state/task-delta.ts, assignment/orchestration/snapshot.service.ts).

/** A task row: its label, then its escaped parts. */
export function taskRow(label: string, parts: readonly string[]): string {
  return `- [${label}] ${parts.join(' · ')}`;
}

const TASK_STOPPED_DETAIL = '已停止';
export function resolveTaskStoppedDetail(): string {
  return isBunnyEnglishLocale() ? 'Stopped' : TASK_STOPPED_DETAIL;
}

/** A task whose last round the user stopped; going on is theirs to ask for. */
const TASK_STOPPED_BY_USER_DETAIL = '已停止（用户手动停止，等用户说继续再派）';
export function resolveTaskStoppedByUserDetail(): string {
  return isBunnyEnglishLocale()
    ? 'Stopped (manually stopped by user; wait until user asks to continue)'
    : TASK_STOPPED_BY_USER_DETAIL;
}

export function taskTakenOverDetail(successorSessionId: string): string {
  return isBunnyEnglishLocale()
    ? `Taken over by task ${successorSessionId}`
    : `由任务 ${successorSessionId} 接手`;
}

/** How a row names each way a task closes. */
export const TASK_CLOSURE_LABEL = {
  get review_passed(): string {
    return isBunnyEnglishLocale()
      ? 'Closed (concluded after verification)'
      : '已关闭（核对后结案）';
  },
  /** Bunny reached this one by re-checking the work itself, after the dispatched review gave up. */
  get reReviewed(): string {
    return isBunnyEnglishLocale()
      ? 'Closed (concluded after Bunny re-verification)'
      : '已关闭（Bunny 重新核对后结案）';
  },
  get user_marked(): string {
    return isBunnyEnglishLocale() ? 'Closed (marked complete by user)' : '已关闭（用户标记完成）';
  },
  get user_round(): string {
    return isBunnyEnglishLocale() ? 'Closed (completed by user)' : '已关闭（用户完成）';
  },
  get cancelled(): string {
    return isBunnyEnglishLocale() ? 'Cancelled' : '已取消';
  },
  get taken_over(): string {
    return isBunnyEnglishLocale() ? 'Closed (taken over)' : '已关闭（被接手）';
  },
  /** The runtime closed a round that made no progress; the user decides how it ends. */
  get stalled(): string {
    return isBunnyEnglishLocale()
      ? 'Execution interrupted (no progress for a long time; waiting for user to retry, mark complete, or cancel)'
      : '执行中断（长时间无进展，等用户重试、标记完成或取消）';
  },
};

const TASK_CLOSED_LABEL = '已关闭';
export function resolveTaskClosedLabel(): string {
  return isBunnyEnglishLocale() ? 'Closed' : TASK_CLOSED_LABEL;
}

export const TASK_CATEGORY_LABEL = {
  get attention(): string {
    return isBunnyEnglishLocale() ? 'Waiting for you' : '等你处理';
  },
  get error(): string {
    return isBunnyEnglishLocale() ? 'Error' : '出错';
  },
  get ended(): string {
    return isBunnyEnglishLocale() ? 'Recently ended' : '刚结束';
  },
  get running(): string {
    return isBunnyEnglishLocale() ? 'In progress' : '进行中';
  },
};

/** A row for a task leaving a state, and the label of each state a task can be in. */
export const TASK_STATE_LABEL = {
  get recovered(): string {
    return isBunnyEnglishLocale() ? 'Handled, resumed in progress' : '已处理，恢复进行中';
  },
  get unstalled(): string {
    return isBunnyEnglishLocale() ? 'New progress, no longer stalled' : '有新进展，不再停滞';
  },
  get waitingApproval(): string {
    return isBunnyEnglishLocale() ? 'Waiting for your approval' : '等你批准';
  },
  get failed(): string {
    return isBunnyEnglishLocale() ? 'Error' : '出错';
  },
  get reviewFailed(): string {
    return isBunnyEnglishLocale() ? 'Verification error' : '核对出错';
  },
  get attention(): string {
    return isBunnyEnglishLocale() ? 'Waiting for you' : '等你处理';
  },
  get queued(): string {
    return isBunnyEnglishLocale() ? 'Queued' : '排队中';
  },
  get running(): string {
    return isBunnyEnglishLocale() ? 'In progress' : '进行中';
  },
  get stalled(): string {
    return isBunnyEnglishLocale() ? 'In progress · Stalled' : '进行中 · 停滞';
  },
  get reviewing(): string {
    return isBunnyEnglishLocale() ? 'Verifying' : '核对中';
  },
  /**
   * A round that was stopped and is still open; the row's detail says who stopped it. Not 已结束,
   * which a task report uses for a round that ran to its end (TASK_REPORT_DONE_STATUS).
   */
  get stopped(): string {
    return isBunnyEnglishLocale() ? 'Stopped' : '已中止';
  },
};

export function taskRemovedRow(sessionId: string): string {
  return isBunnyEnglishLocale()
    ? `- [${resolveTaskClosedLabel()}] ${sessionId} (task archived or deleted)`
    : `- [${TASK_CLOSED_LABEL}] ${sessionId}（任务已归档或删除）`;
}

/** The changed tasks a block only counts, by category label. */
export function taskCountLine(
  total: number,
  categories: readonly { readonly label: string; readonly count: number }[],
): string {
  if (isBunnyEnglishLocale()) {
    const parts = categories.map(({ label, count }) => `${label}: ${String(count)}`);
    return `${String(total)} more task changes not listed (${parts.join(', ')}); will catch up in later turns`;
  }
  const parts = categories.map(({ label, count }) => `${label} ${String(count)} 个`);
  return `另有 ${String(total)} 个任务变化未列出（${parts.join('，')}），之后几轮补上`;
}

/** Why a running task counts as stalled (assignment/orchestration/activity.service.ts). */
export function stallRepeatedError(firstLine: string): string {
  return isBunnyEnglishLocale()
    ? `Same error occurred 3 times in a row: ${firstLine}`
    : `同样的错误连续出现 3 次：${firstLine}`;
}

const STALL_NO_PROGRESS = '10 分钟没有进展';
export function resolveStallNoProgress(): string {
  return isBunnyEnglishLocale() ? 'No progress for 10 minutes' : STALL_NO_PROGRESS;
}

/** The round's own work never came back and the task was closed for it. */
export function stallHungWork(minutes: number): string {
  return isBunnyEnglishLocale()
    ? `Tool call or background task did not return after ${minutes} minutes; task was closed while keeping produced outputs`
    : `工具调用或后台任务超过 ${minutes} 分钟没有返回，任务已收口并保留已产出内容`;
}

// The user's context.md edits (assignment/state/context-delta.ts); every text comes escaped.

/** The heading a change before the first `## ` section is named by. */
/** @internal */
export const CONTEXT_PREAMBLE_HEADING = '开头';
export function resolveContextPreambleHeading(): string {
  return isBunnyEnglishLocale() ? 'Preamble' : CONTEXT_PREAMBLE_HEADING;
}

export interface ContextSpaceText {
  readonly name: string;
  readonly id: string;
}

export function contextRevisionLine(
  space: ContextSpaceText,
  revision: string,
  changedSections: readonly string[],
): string {
  // Only a prefix, and said to be one: a caller that splices it onto a remembered suffix
  // writes a revision that never matches. A write needs the full one, which a read returns.
  if (isBunnyEnglishLocale()) {
    const head =
      `- context.md for item ${contextSpaceName(space)} was modified ` +
      `(new revision prefix ${revision.slice(0, 8)}, not a writable revision; call bunny_task_space_context_read before writing)`;
    return changedSections.length ? `${head}, changed: ${changedSections.join(', ')}` : head;
  }
  const head =
    `- 事项 ${contextSpaceName(space)}的 context.md 被改过` +
    `（新版本前缀 ${revision.slice(0, 8)}，不是可写的 revision；写前先 bunny_task_space_context_read）`;
  return changedSections.length ? `${head}，改了：${changedSections.join('、')}` : head;
}

export function contextGoalLine(space: ContextSpaceText, goal: string): string {
  if (isBunnyEnglishLocale()) {
    return `- Goal for item ${contextSpaceName(space)} changed to: ${goal || resolveStateNone()}`;
  }
  return `- 事项 ${contextSpaceName(space)}的目标改为：${goal || STATE_NONE}`;
}

function contextSpaceName(space: ContextSpaceText): string {
  return isBunnyEnglishLocale() ? `${space.name} (${space.id})` : `${space.name}（${space.id}）`;
}

// The working-state ledger (working-state/render.ts): delta lines here, the section in the
// handoff header.

type LedgerKind = 'correction' | 'constraint' | 'open_question' | 'context_gap';
type LedgerCloseReason = 'done' | 'answered' | 'withdrawn' | 'expired';

/** The fields of a ledger entry the model reads. */
export interface LedgerEntryText {
  readonly id: string;
  readonly kind: LedgerKind;
  /** `global`, or `space:<id>`. */
  readonly scope: string;
  readonly text: string;
  readonly replaces?: string;
  readonly expiresAtMs?: number;
  readonly supersedes?: string;
  readonly status: 'active' | 'superseded' | 'done';
  readonly closeReason?: LedgerCloseReason;
  readonly closeNote?: string;
  readonly inferred: boolean;
  readonly updatedBy: 'front' | 'compactor' | 'user' | 'system';
}

const KIND_LABEL: Record<LedgerKind, string> = {
  correction: '纠正',
  constraint: '约束',
  open_question: '待答问题',
  context_gap: '待写进 context.md 的决定',
};
const KIND_LABEL_EN: Record<LedgerKind, string> = {
  correction: 'Correction',
  constraint: 'Constraint',
  open_question: 'Open question',
  context_gap: 'Decision pending context.md',
};
const CLOSE_LABEL: Record<LedgerCloseReason, string> = {
  done: '已完成',
  answered: '已回答',
  withdrawn: '已撤回',
  expired: '已到期',
};
const CLOSE_LABEL_EN: Record<LedgerCloseReason, string> = {
  done: 'Done',
  answered: 'Answered',
  withdrawn: 'Withdrawn',
  expired: 'Expired',
};
/** Header sections in injection order. */
const SECTIONS: readonly { title: string; titleEn: string; kinds: readonly LedgerKind[] }[] = [
  {
    title: '纠正与约束',
    titleEn: 'Corrections and constraints',
    kinds: ['correction', 'constraint'],
  },
  { title: '待答问题', titleEn: 'Open questions', kinds: ['open_question'] },
  {
    title: '待写进 context.md 的决定',
    titleEn: 'Decisions pending context.md',
    kinds: ['context_gap'],
  },
];
/** What the closing note is, by close reason. */
const NOTE_LABEL: Record<LedgerCloseReason, string> = {
  done: '说明',
  answered: '回答',
  withdrawn: '撤回原因',
  expired: '说明',
};
const NOTE_LABEL_EN: Record<LedgerCloseReason, string> = {
  done: 'Note',
  answered: 'Answer',
  withdrawn: 'Withdrawal reason',
  expired: 'Note',
};
const CLOSED_BY: Record<LedgerEntryText['updatedBy'], string> = {
  user: '用户关闭',
  system: '到期自动关闭',
  compactor: '整理对话时关闭',
  front: '你关闭',
};
const CLOSED_BY_EN: Record<LedgerEntryText['updatedBy'], string> = {
  user: 'Closed by user',
  system: 'Auto-closed on expiry',
  compactor: 'Closed during compaction',
  front: 'Closed by you',
};

export function ledgerLocalTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function closeNote(entry: LedgerEntryText): string {
  if (entry.status !== 'done' || !entry.closeNote) return '';
  const labels = isBunnyEnglishLocale() ? NOTE_LABEL_EN : NOTE_LABEL;
  const sep = isBunnyEnglishLocale() ? ': ' : '：';
  return `${labels[entry.closeReason ?? 'done']}${sep}${entry.closeNote}`;
}

function closedMark(entry: LedgerEntryText): string {
  if (entry.status !== 'done') return '';
  if (isBunnyEnglishLocale()) {
    const label = entry.closeReason ? CLOSE_LABEL_EN[entry.closeReason] : CLOSE_LABEL_EN.done;
    return `[Closed: ${label}] `;
  }
  return `【已关闭：${entry.closeReason ? CLOSE_LABEL[entry.closeReason] : CLOSE_LABEL.done}】`;
}

/** One entry as the model reads it: ID, kind, text and the fields that change how to act. */
function formatLedgerEntryEn(entry: LedgerEntryText): string {
  const details = [
    closeNote(entry),
    entry.scope === 'global' ? '' : `item ${entry.scope.slice('space:'.length)}`,
    entry.replaces ? `Do not: ${entry.replaces}` : '',
    entry.expiresAtMs === undefined ? '' : `expires ${ledgerLocalTime(entry.expiresAtMs)}`,
    entry.inferred ? 'inferred' : '',
  ].filter(Boolean);
  return `[${entry.id}] ${closedMark(entry)}${KIND_LABEL_EN[entry.kind]}: ${entry.text}${details.length ? ` (${details.join('; ')})` : ''}`;
}

function formatLedgerEntryZh(entry: LedgerEntryText): string {
  const details = [
    closeNote(entry),
    entry.scope === 'global' ? '' : `事项 ${entry.scope.slice('space:'.length)}`,
    entry.replaces ? `不要再：${entry.replaces}` : '',
    entry.expiresAtMs === undefined ? '' : `到期 ${ledgerLocalTime(entry.expiresAtMs)}`,
    entry.inferred ? '推断' : '',
  ].filter(Boolean);
  return `[${entry.id}] ${closedMark(entry)}${KIND_LABEL[entry.kind]}：${entry.text}${details.length ? `（${details.join('；')}）` : ''}`;
}

function formatLedgerEntry(entry: LedgerEntryText): string {
  return isBunnyEnglishLocale() ? formatLedgerEntryEn(entry) : formatLedgerEntryZh(entry);
}

function sectionLines(entries: readonly LedgerEntryText[]): string[] {
  const en = isBunnyEnglishLocale();
  const lines: string[] = [];
  for (const section of SECTIONS) {
    const items = entries.filter((entry) => section.kinds.includes(entry.kind));
    if (!items.length) continue;
    const heading = en ? `${section.titleEn}:` : `${section.title}：`;
    lines.push(heading, ...items.map((entry) => `- ${formatLedgerEntry(entry)}`));
  }
  return lines;
}

/**
 * The ledger section of a handoff header, with the count of entries cut for its share and
 * of stale open entries left out.
 */
export function ledgerHeaderText(
  entries: readonly LedgerEntryText[],
  truncated: number,
  stale = 0,
): string {
  const tail = [
    ...(truncated ? [ledgerOmittedLine(truncated)] : []),
    ...(stale ? [ledgerStaleLine(stale)] : []),
  ];
  if (isBunnyEnglishLocale()) {
    if (!entries.length && !tail.length) return 'Recent agreements: None.';
    return [
      'Recent agreements (working-state ledger, follow current entries):',
      ...sectionLines(entries),
      ...tail,
    ].join('\n');
  }
  if (!entries.length && !tail.length) return '近期约定：无。';
  return ['近期约定（工作状态账本，按现行版本执行）：', ...sectionLines(entries), ...tail].join(
    '\n',
  );
}

/** The line that stands for ledger entries cut for length, in a header or a full block. */
export function ledgerOmittedLine(count: number): string {
  return isBunnyEnglishLocale()
    ? `${count} more entries omitted for length; use working_state list to read all.`
    : `另有 ${count} 条因篇幅没有列出，用 working_state list 读全。`;
}

/** The line that stands for open questions and context gaps nobody touched for 7 days. */
export function ledgerStaleLine(count: number): string {
  return isBunnyEnglishLocale()
    ? `${count} open questions or unrecorded decisions not updated for over 7 days are not listed; use working_state list to read them.`
    : `另有 ${count} 条超过 7 天没有更新的待答问题或待写入决定没有列出，用 working_state list 查。`;
}

const OMITTED_TAIL =
  /^(?:另有 \d+ 条因篇幅没有列出，用 working_state list 读全。|\d+ more entries omitted for length; use working_state list to read all\.)$/;
const STALE_TAIL =
  /^(?:另有 \d+ 条超过 7 天没有更新的待答问题或待写入决定没有列出，用 working_state list 查。|\d+ open questions or unrecorded decisions not updated for over 7 days are not listed; use working_state list to read them\.)$/;

/**
 * Whether a handoff header's ledger section says it cut entries for length or left stale
 * ones out: only the count lines {@link ledgerHeaderText} closes the section with.
 */
export function ledgerHeaderTailCounts(section: string): {
  readonly cut: boolean;
  readonly stale: boolean;
} {
  const tail = section.split('\n').slice(-2);
  return {
    cut: tail.some((line) => OMITTED_TAIL.test(line)),
    stale: tail.some((line) => STALE_TAIL.test(line)),
  };
}

/**
 * A compactor entry withdrawn after a late review refusal. Its text is what the review refused,
 * so the line names only its ID.
 */
export function ledgerWithdrawnLine(id: string): string {
  return isBunnyEnglishLocale()
    ? `- [${id}] This agreement written during compaction was withdrawn (post-write content review did not pass); do not act on it.`
    : `- [${id}] 整理对话时写入的这条约定已撤下（写入后内容审核未通过），不要再按它行事。`;
}

/** An entry's line in a state block; a full block lists it as it stands. */
function ledgerDeltaLineEn(entry: LedgerEntryText): string {
  if (entry.status === 'done') {
    const note = closeNote(entry);
    const reason = entry.closeReason ? CLOSE_LABEL_EN[entry.closeReason] : CLOSE_LABEL_EN.done;
    return `- [${entry.id}] ${CLOSED_BY_EN[entry.updatedBy]} (${reason}): ${entry.text}${note ? ` (${note})` : ''}`;
  }
  if (entry.updatedBy === 'compactor')
    return `- Written during compaction ${formatLedgerEntry(entry)}`;
  const verb = entry.supersedes
    ? `Modified by user (supersedes ${entry.supersedes})`
    : 'Added by user';
  return `- ${verb} ${formatLedgerEntry(entry)}`;
}

function ledgerDeltaLineZh(entry: LedgerEntryText): string {
  if (entry.status === 'done') {
    const note = closeNote(entry);
    return `- [${entry.id}] ${CLOSED_BY[entry.updatedBy]}（${entry.closeReason ? CLOSE_LABEL[entry.closeReason] : CLOSE_LABEL.done}）：${entry.text}${note ? `（${note}）` : ''}`;
  }
  if (entry.updatedBy === 'compactor') return `- 整理对话时写入 ${formatLedgerEntry(entry)}`;
  const verb = entry.supersedes ? `用户修改（替代 ${entry.supersedes}）` : '用户新增';
  return `- ${verb} ${formatLedgerEntry(entry)}`;
}

export function ledgerDeltaLine(entry: LedgerEntryText, full: boolean): string | undefined {
  if (entry.status === 'superseded') return undefined;
  if (full) return `- ${formatLedgerEntry(entry)}`;
  return isBunnyEnglishLocale() ? ledgerDeltaLineEn(entry) : ledgerDeltaLineZh(entry);
}

// Recall pointers (bunny/conversation-search/precheck.ts); the heading stays with the
// AgentHost, which writes and recognises the pointer message.

export function recallPointerLine(pointer: {
  readonly messageId: string;
  readonly time: string;
  readonly snippet: string;
}): string {
  return `- [${pointer.messageId}] ${pointer.time} ${pointer.snippet}`;
}

// Bunny's memory at the end of the system prompt (bunny/memory/format.ts).

const MEMORY_BASIS_EN: Readonly<Record<string, string>> = {
  用户原话: "user's words",
  用户确认: 'user confirmed',
  'AI 推断': 'AI inferred',
};

const MEMORY_GROUP_EN: Readonly<Record<string, string>> = {
  做法: 'Practices',
  画像: 'Profile',
  倾向: 'Preferences',
  去处: 'Locations',
};

/** One remembered entry; `basis` says how it was learned. */
export function memoryInjectionLine(entry: {
  readonly content: string;
  readonly example?: string;
  readonly basis: string;
  readonly repeated: boolean;
}): string {
  if (isBunnyEnglishLocale()) {
    const basis = MEMORY_BASIS_EN[entry.basis] ?? entry.basis;
    return `- ${entry.content}${entry.example ? ` e.g.: ${entry.example}` : ''} (${basis}${entry.repeated ? ', repeated' : ''})`;
  }
  return `- ${entry.content}${entry.example ? ` 例：${entry.example}` : ''}（${entry.basis}${entry.repeated ? '，多次' : ''}）`;
}

export function memoryInjectionGroup(type: string, lines: readonly string[]): string {
  const heading = isBunnyEnglishLocale() ? (MEMORY_GROUP_EN[type] ?? type) : type;
  return `${heading}\n${lines.join('\n')}`;
}

/** Where the details behind the injected memory are. */
const MEMORY_INJECTION_TAIL =
  '这里只有已经确认的条目；还没确认的条目、细节和出处在 memory/memory.md 和 memory/daily/YYYY/MM/DD.md，需要时用 grep 和 read 查。';

export function resolveMemoryInjectionTail(): string {
  return isBunnyEnglishLocale()
    ? 'Only confirmed entries appear here; unconfirmed entries, details, and sources are in memory/memory.md and memory/daily/YYYY/MM/DD.md — inspect them with grep and read when needed.'
    : MEMORY_INJECTION_TAIL;
}
