import {
  ATTENTION_ASSIGNMENT_STATES,
  type AssignmentReportState,
  type AssignmentStatus,
} from '../contracts.js';
import { backgroundWorkFingerprint } from '../boundary/phase-derivation.js';
import type { AssignmentCompletion } from '../../session-system/index.js';
import {
  resolveTaskClosedLabel,
  TASK_CATEGORY_LABEL,
  TASK_CLOSURE_LABEL,
  TASK_STATE_LABEL,
  taskCountLine,
  taskRemovedRow,
} from '../../coordinator-text/index.js';

/** Task rows a delta block writes out; further changed tasks are only counted (spec 9.3). */
const MAX_TASK_ROWS = 10;

/** Baseline key prefix of a task. */
export const TASK_KEY = 'task:';
/** A task counted instead of listed: known, not delivered, sent again next time. */
export const UNDELIVERED = 'pending';
/** A stopped round that is still open: it has ended, so it does not wait for the user. */
const STOPPED = 'stopped';
/** A round the runtime closed for making no progress: interrupted, it waits for the user. */
const STALL_CLOSED = 'attention:stall_closed';
type Category = keyof typeof TASK_CATEGORY_LABEL;
const CATEGORY_RANK: Record<Category, number> = { attention: 0, error: 1, ended: 2, running: 3 };

export interface TaskDeltaInput {
  readonly tasks: readonly AssignmentStatus[];
  /** Undefined: no baseline, so the block lists the full state (spec 9.4). */
  readonly baseline: ReadonlyMap<string, string> | undefined;
  /** Bunny's main conversation the block is for. */
  readonly sessionId: string;
  /** Tasks this Turn's event message already describes (a report). */
  readonly explained: ReadonlySet<string>;
  /**
   * How this Turn's report described each task in `explained`. When a reported
   * stop or failure has already resumed running by the time the block renders,
   * the baseline records the reported non-running state rather than `running`
   * so the next block still emits `recovered`.
   */
  readonly explainedStates?: ReadonlyMap<string, AssignmentReportState>;
  /**
   * The view is partial (no full load since startup): a delivered task missing
   * from it is not reported removed, and its baseline stays.
   */
  readonly partial?: boolean;
  /** When the previous Turn started; a full block lists tasks that ended since. */
  readonly previousTurnStartedAt?: number;
  /** Tasks whose owning space was soft-deleted disappear silently without a removed-task line. */
  readonly isDeletedSpaceTask?: (sessionId: string) => boolean;
  readonly render: (task: AssignmentStatus, label: string) => string;
}

export interface TaskDeltaResult {
  readonly lines: readonly string[];
  /** Baseline entries for every task this block counts as delivered. */
  readonly updates: ReadonlyMap<string, string | null>;
  readonly listed: number;
  /** Changed tasks counted instead of listed: they stay undelivered. */
  readonly undelivered: number;
}

type TaskDeltaSelectionInput = Omit<TaskDeltaInput, 'render'>;

interface Row {
  readonly key: string;
  readonly fingerprint: string | null;
  readonly category: Category;
  readonly task?: AssignmentStatus;
  readonly label?: string;
  readonly removedLine?: string;
  readonly at: number;
}

function selectTaskRows(
  input: TaskDeltaSelectionInput,
  updates: Map<string, string | null>,
): { readonly shown: readonly Row[]; readonly counted: readonly Row[] } {
  const activeTasks = input.isDeletedSpaceTask
    ? input.tasks.filter((task) => input.isDeletedSpaceTask!(task.session.sessionId) !== true)
    : input.tasks;
  const effectiveInput: TaskDeltaSelectionInput =
    activeTasks === input.tasks ? input : { ...input, tasks: activeTasks };
  const rows = [...changedRows(effectiveInput, updates), ...removedRows(effectiveInput, updates)];
  rows.sort((a, b) => CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] || b.at - a.at);
  return { shown: rows.slice(0, MAX_TASK_ROWS), counted: rows.slice(MAX_TASK_ROWS) };
}

/** Returns the tasks (at most MAX_TASK_ROWS) that will actually be rendered into the delta block. */
export function selectDisplayedTasks(input: TaskDeltaSelectionInput): readonly AssignmentStatus[] {
  const { shown } = selectTaskRows(input, new Map());
  return shown.flatMap((row) => (row.task ? [row.task] : []));
}

/**
 * The task section of a delta block (spec 9.2-9.4). Each row is the task's
 * current state; a task leaving a state gets a row too. Without a baseline every
 * open task and every task that ended since the previous Turn is listed. More
 * than ten rows: the first ten by "等你处理 > 出错 > 刚结束 > 进行中", the rest
 * counted by category and not delivered, so later blocks send them again.
 */
export function renderTaskDelta(input: TaskDeltaInput): TaskDeltaResult {
  const updates = new Map<string, string | null>();
  const { shown, counted } = selectTaskRows(input, updates);
  for (const row of shown) updates.set(row.key, row.fingerprint);
  // A counted task new to the baseline is recorded as undelivered, so it is never
  // mistaken later for one Bunny dispatched and already knows about.
  for (const row of counted) if (!input.baseline?.has(row.key)) updates.set(row.key, UNDELIVERED);
  const lines = shown.map((row) =>
    row.task ? input.render(row.task, row.label ?? '') : (row.removedLine ?? ''),
  );
  return {
    lines: [...lines, ...countLine(counted)],
    updates,
    listed: shown.length,
    undelivered: counted.length,
  };
}

/** A row for each task whose state differs from the baseline; silent ones go to `updates`. */
function changedRows(input: TaskDeltaSelectionInput, updates: Map<string, string | null>): Row[] {
  const rows: Row[] = [];
  for (const task of input.tasks) {
    const key = taskKey(task);
    const fingerprint = taskFingerprint(task);
    const previous = input.baseline?.get(key);
    if (isSilent(task, input, previous, fingerprint)) {
      const next = silentBaselineFingerprint(task, input, previous, fingerprint);
      if (next !== undefined && next !== previous) updates.set(key, next);
      continue;
    }
    if (previous === fingerprint) continue;
    rows.push({
      key,
      fingerprint,
      category: categoryOf(task),
      task,
      label: transitionLabel(task, previous, fingerprint) ?? stateLabel(task),
      at: task.assignment?.completion?.at ?? task.session.updatedAtMs,
    });
  }
  return rows;
}

/** A row for each delivered task the view no longer has: archived or deleted. */
function removedRows(input: TaskDeltaSelectionInput, updates: Map<string, string | null>): Row[] {
  if (input.partial) return [];
  const present = new Set(input.tasks.map(taskKey));
  const rows: Row[] = [];
  for (const [key] of input.baseline ?? []) {
    if (!key.startsWith(TASK_KEY) || present.has(key)) continue;
    const sessionId = key.slice(TASK_KEY.length);
    if (input.isDeletedSpaceTask?.(sessionId) === true) {
      updates.set(key, null);
      continue;
    }
    rows.push({
      key,
      fingerprint: null,
      category: 'ended' as const,
      removedLine: taskRemovedRow(sessionId),
      at: 0,
    });
  }
  return rows;
}

function taskKey(task: AssignmentStatus): string {
  return `${TASK_KEY}${task.session.sessionId}`;
}

const RUNNING_TRACKED_PHASES = new Set([
  'background_only',
  'waiting_external_timer',
  'quota_backoff',
]);

function runningTaskFingerprint(task: AssignmentStatus): string {
  // Entering or leaving a stall, or a new reason for it, is a change Bunny sees (R5.5).
  if (task.stalled) return `running:stalled:${task.stallReason ?? ''}`;
  const phase = task.executionPhase;
  if (!phase || !RUNNING_TRACKED_PHASES.has(phase)) return 'running';
  if (phase === 'waiting_external_timer') {
    return `running:phase:${phase}:${task.phaseDetail?.reminder?.nextFireAtMs ?? ''}`;
  }
  if (phase === 'background_only') {
    const fp = backgroundWorkFingerprint(task.phaseDetail?.background);
    return fp ? `running:phase:${phase}:${fp}` : `running:phase:${phase}`;
  }
  return `running:phase:${phase}`;
}

/** A task's delivered state: what a later block compares against. */
function taskFingerprint(task: AssignmentStatus): string {
  const completion = task.assignment?.completion;
  if (isStallClosure(completion)) return STALL_CLOSED;
  if (completion)
    return ['ended', completion.state, completion.by, completion.reason].filter(Boolean).join(':');
  if (task.state === 'failed') {
    return task.executionPhase === 'quota_backoff' ? 'running:phase:quota_backoff' : 'error';
  }
  if (task.state === 'stopped') return STOPPED;
  if (ATTENTION_ASSIGNMENT_STATES.has(task.state)) {
    return task.executionPhase === 'waiting_browser_handoff'
      ? 'attention:waiting_browser_handoff'
      : `attention:${task.state}`;
  }
  return runningTaskFingerprint(task);
}

function isSilent(
  task: AssignmentStatus,
  input: TaskDeltaSelectionInput,
  previous: string | undefined,
  fingerprint: string,
): boolean {
  if (input.explained.has(task.session.sessionId)) return true;
  if (!input.baseline) {
    // A full block lists open tasks and the ones that ended since the previous Turn; a stalled
    // closure still waits on the user, so it is listed like an open task.
    const completion = task.assignment?.completion;
    const closedAt = isStallClosure(completion) ? undefined : completion?.at;
    return (
      closedAt !== undefined &&
      (input.previousTurnStartedAt === undefined || closedAt <= input.previousTurnStartedAt)
    );
  }
  // Bunny's own dispatch, cancel and takeover are in its history already (spec 9.2).
  const completion = task.assignment?.completion;
  if (completion?.by === 'assigner' && completion.state !== 'completed') return true;
  return (
    previous === undefined &&
    fingerprint === 'running' &&
    task.assignment?.assignerSessionId === input.sessionId
  );
}

function silentBaselineFingerprint(
  task: AssignmentStatus,
  input: TaskDeltaSelectionInput,
  previous: string | undefined,
  fingerprint: string,
): string | undefined {
  const sessionId = task.session.sessionId;
  if (input.explained.has(sessionId) && isRunningFingerprint(fingerprint)) {
    const reported = input.explainedStates?.get(sessionId);
    if (reported === 'stopped') return STOPPED;
    if (reported === 'failed') return 'error';
    if (reported === 'completed') return fingerprint;
    if (
      previous !== undefined &&
      (previous === 'error' || previous === STOPPED || previous.startsWith('attention:'))
    )
      return previous;
  }
  return fingerprint;
}

function isRunningFingerprint(fingerprint: string): boolean {
  return (
    fingerprint === 'running' ||
    fingerprint.startsWith('running:phase:') ||
    fingerprint.startsWith('running:ui:') ||
    isStalledFingerprint(fingerprint)
  );
}

function isStallClosure(completion: AssignmentCompletion | undefined): boolean {
  return completion?.reason === 'stalled';
}

function categoryOf(task: AssignmentStatus): Category {
  const fingerprint = taskFingerprint(task);
  if (fingerprint.startsWith('ended:') || fingerprint === STOPPED) return 'ended';
  if (fingerprint === 'error') return 'error';
  if (fingerprint.startsWith('attention:')) return 'attention';
  return 'running';
}

function isStalledFingerprint(fingerprint: string | undefined): boolean {
  return fingerprint?.startsWith('running:stalled:') === true;
}

/** Leaving a state is written as its own row (spec 9.3). */
function transitionLabel(
  task: AssignmentStatus,
  previous: string | undefined,
  fingerprint: string,
): string | undefined {
  const completion = task.assignment?.completion;
  if (completion) return closureLabel(completion);
  if (
    fingerprint === 'running' &&
    previous !== undefined &&
    (previous === 'error' || previous === STOPPED || previous.startsWith('attention:'))
  )
    return TASK_STATE_LABEL.recovered;
  if (fingerprint === 'running' && isStalledFingerprint(previous))
    return TASK_STATE_LABEL.unstalled;
  return undefined;
}

function closureLabel(completion: AssignmentCompletion): string {
  // A conclusion Bunny reached by re-checking the work itself is not the dispatched review's
  // verdict — that review never produced one — so the row says which it is.
  if (completion.reason === 'review_passed' && completion.reReviewed)
    return TASK_CLOSURE_LABEL.reReviewed;
  if (completion.reason) return TASK_CLOSURE_LABEL[completion.reason];
  return completion.state === 'cancelled' ? TASK_CLOSURE_LABEL.cancelled : resolveTaskClosedLabel();
}

const RUNNING_PHASE_LABEL: Partial<
  Record<NonNullable<AssignmentStatus['executionPhase']>, string>
> = {
  waiting_external_timer: '定时等待',
  background_only: '后台运行中',
  quota_backoff: '限流退避中',
};

function runningStateLabel(task: AssignmentStatus): string {
  if (task.stalled) return TASK_STATE_LABEL.stalled;
  const phaseLabel = task.executionPhase ? RUNNING_PHASE_LABEL[task.executionPhase] : undefined;
  return phaseLabel ?? TASK_STATE_LABEL.running;
}

function attentionLabel(task: AssignmentStatus): string | undefined {
  if (task.state === 'waiting_approval') return TASK_STATE_LABEL.waitingApproval;
  if (task.state === 'waiting_answer' && task.executionPhase === 'waiting_browser_handoff') {
    return '等浏览器操作';
  }
  return ATTENTION_ASSIGNMENT_STATES.has(task.state) ? TASK_STATE_LABEL.attention : undefined;
}

function stateLabel(task: AssignmentStatus): string {
  if (task.state === 'failed') {
    return task.executionPhase === 'quota_backoff' ? '限流退避中' : TASK_STATE_LABEL.failed;
  }
  if (task.state === 'review_failed') return TASK_STATE_LABEL.reviewFailed;
  if (task.state === 'stopped') return TASK_STATE_LABEL.stopped;
  const attention = attentionLabel(task);
  if (attention) return attention;
  if (task.assignment?.pendingStart || task.state === 'queued') return TASK_STATE_LABEL.queued;
  if (task.state === 'running') return runningStateLabel(task);
  return TASK_STATE_LABEL.reviewing;
}

function countLine(counted: readonly Row[]): string[] {
  if (counted.length === 0) return [];
  const counts = new Map<Category, number>();
  for (const row of counted) counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
  const categories = (Object.keys(CATEGORY_RANK) as Category[])
    .filter((category) => counts.has(category))
    .map((category) => ({ label: TASK_CATEGORY_LABEL[category], count: counts.get(category)! }));
  return [taskCountLine(counted.length, categories)];
}
