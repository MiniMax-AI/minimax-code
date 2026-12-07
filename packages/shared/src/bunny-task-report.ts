/** One assignment delivery can contain several reports, each with its own model-only reminders. */
export const TASK_REPORT_OPEN = '<task-report>';
export const TASK_REPORT_CLOSE = '</task-report>';
export const SYSTEM_REMINDER_OPEN = '<system-reminder>';
export const SYSTEM_REMINDER_CLOSE = '</system-reminder>';

export const TASK_REPORT_FIELDS = {
  task: '任务：',
  sessionId: '会话 ID：',
  link: '任务链接：',
  initiator: '发起：',
  status: '状态：',
  userWords: '用户原话：',
  /**
   * Reports written before the report was thinned carried the task description here; new
   * reports leave it in the task session. Kept so the search index can still read old ones.
   */
  goal: '任务说明：',
  criteria: '完成标准：',
  finalReply: '最终回复：',
  files: '交付的文件：',
  deliverables: '交付物：',
  evidence: '证据：',
  unlabeled: '未标角色：',
} as const;

const REPORT_STATES = [
  'completed', 'failed', 'stopped', 'waiting_approval', 'waiting_answer',
] as const;
export type AssignmentReportState = (typeof REPORT_STATES)[number];

export function isAssignmentReportState(value: unknown): value is AssignmentReportState {
  return REPORT_STATES.some((state) => state === value);
}

const TASK_REPORT_PATTERN = new RegExp(`${TASK_REPORT_OPEN}([\\s\\S]*?)${TASK_REPORT_CLOSE}`, 'gu');
const SESSION_ID_IN_TEXT = new RegExp(`${TASK_REPORT_FIELDS.sessionId}([^）)\\s]+)`, 'u');
const SESSION_FIELD = `，${TASK_REPORT_FIELDS.sessionId}`;
const LOCATION_OPEN = '（';
const LOCATION_CLOSE = '）';
const HEADER_ID = new RegExp(`${SESSION_FIELD}([^${LOCATION_CLOSE}\\s]+)${LOCATION_CLOSE}(?=\\r?\\n|$)`, 'u');

function reportTitlePrefix(title: string): string {
  return `${TASK_REPORT_FIELDS.task}${title}${LOCATION_OPEN}`;
}

/** The Runtime passes already escaped report fields, including the optional space in location. */
export function taskReportHeader(title: string, location: string, sessionId: string): string {
  return `${reportTitlePrefix(title)}${location}${SESSION_FIELD}${sessionId}${LOCATION_CLOSE}`;
}

/** Compaction has only the text. Skip matching bracket pairs belonging to the project name. */
function locationStart(text: string, end: number): number {
  let depth = 0;
  for (let i = end - 1; i >= TASK_REPORT_FIELDS.task.length; i--) {
    if (text[i] === LOCATION_CLOSE) depth++;
    if (text[i] === LOCATION_OPEN) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/** With origin metadata, skip the complete title even when it contains brackets or field labels. */
export function readTaskReportHeader(body: string, declaredTitle?: string) {
  const text = body.trimStart();
  const prefix = declaredTitle === undefined ? TASK_REPORT_FIELDS.task : reportTitlePrefix(declaredTitle);
  if (!text.startsWith(prefix)) return undefined;
  const id = HEADER_ID.exec(text.slice(prefix.length));
  if (!id?.[1]) return undefined;
  const locationEnd = prefix.length + id.index;
  const start = declaredTitle === undefined ? locationStart(text, locationEnd) : prefix.length - 1;
  if (start < 0) return undefined;
  const end = locationEnd + id[0].length;
  return {
    title: declaredTitle ?? text.slice(TASK_REPORT_FIELDS.task.length, start),
    sessionId: id[1],
    location: text.slice(start + 1, locationEnd),
    header: text.slice(0, end),
    fields: text.slice(end),
  };
}

export function hasTaskReport(text: string): boolean {
  return text.includes(TASK_REPORT_OPEN);
}

/** Report fields are escaped by the runtime, so only the envelope can close a report. */
export function taskReportBodies(text: string): string[] {
  return Array.from(text.matchAll(TASK_REPORT_PATTERN), ([, body = '']) => body);
}

/** Escape a data field before embedding it in the coordinator's message envelope. */
export function escapeAssignmentData(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function unescapeAssignmentData(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export function taskReportSessionId(body: string): string | undefined {
  return SESSION_ID_IN_TEXT.exec(body)?.[1];
}

interface DeliveredReportIdentity {
  readonly title: string;
  readonly sessionId: string;
  readonly projectName?: string;
}

function hasReportIdentity(body: string, item: DeliveredReportIdentity): boolean {
  const title = escapeAssignmentData(item.title);
  const parsed = readTaskReportHeader(body, title);
  if (!item.sessionId || !parsed) return false;
  const { header, location } = parsed;
  if (typeof item.projectName === 'string') {
    const project = escapeAssignmentData(item.projectName);
    if (location !== project && !location.endsWith(` · ${project}`)) return false;
  } else if (/[\r\n]/u.test(location)) {
    // Without location metadata, do not read past the header into arbitrary report text.
    return false;
  }
  return header === taskReportHeader(title, location, escapeAssignmentData(item.sessionId));
}

function isReportSeparator(text: string): boolean {
  const gap = text.trim();
  if (!gap) return true;
  if (!gap.startsWith(SYSTEM_REMINDER_OPEN) || !gap.endsWith(SYSTEM_REMINDER_CLOSE)) return false;
  const reminder = gap.slice(SYSTEM_REMINDER_OPEN.length, -SYSTEM_REMINDER_CLOSE.length);
  return !reminder.includes(SYSTEM_REMINDER_OPEN) && !reminder.includes(SYSTEM_REMINDER_CLOSE);
}

/** Hide model-only instructions only when the entire delivery matches its declared reports. */
export function displayTaskReportBodies(
  text: string,
  items: readonly DeliveredReportIdentity[],
): string[] | undefined {
  const content = text.trim();
  if (!content.startsWith(TASK_REPORT_OPEN)) return undefined;
  const bodies: string[] = [];
  let end = 0;
  for (const match of content.matchAll(TASK_REPORT_PATTERN)) {
    if (!isReportSeparator(content.slice(end, match.index))) return undefined;
    const body = (match[1] ?? '').trim();
    const item = items[bodies.length];
    if (!item || body.includes(TASK_REPORT_OPEN) || !hasReportIdentity(body, item)) {
      return undefined;
    }
    bodies.push(unescapeAssignmentData(body));
    end = match.index + match[0].length;
  }
  return bodies.length > 0 && bodies.length === items.length && isReportSeparator(content.slice(end))
    ? bodies
    : undefined;
}
