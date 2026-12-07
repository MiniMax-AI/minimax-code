import type { GlobalEvent } from '@mavis/shared/global-events';
import {
  isAssignedByBunny,
  originChannelColumn,
  stoppedByRestart,
  type AssignmentOriginChannel,
  type AssignmentRound,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import type { AssignmentReportItem, AssignmentReportState } from '../contracts.js';
import { isVerdictGated } from '../verdict/verdict-gate.js';

/** What routing a report Turn reads of each report it carries. */
interface RoutedReport {
  readonly item: AssignmentReportItem;
  readonly assignment: SessionAssignment;
  readonly key: string;
}

/** Bunny checks its own rounds of its own tasks; the user's round is not Bunny's to check. */
export function checkedByBunny(pending: RoutedReport): boolean {
  return (
    !pending.assignment.completion &&
    isAssignedByBunny(pending.assignment) &&
    pending.item.initiator === 'assigner'
  );
}

/**
 * The reports that share the first report's chat, in batch order; one Turn answers one
 * chat. Reports from other chats wait in the batch and go out once this Turn has ended.
 */
export function sameOrigin<T extends RoutedReport>(items: readonly T[]): T[] {
  const first = items[0];
  if (!first) return [];
  const key = originKey(first);
  return items.filter((pending) => originKey(pending) === key);
}

/**
 * The `assignmentReport` origin of a report Turn. A report from an IM chat names the chat,
 * so the channel reply observer answers there, and is marked when a failure of this Turn
 * would be retried: the chat hears only the last one.
 *
 * Each item carries the task's goal as Bunny wrote it. The report text no longer repeats it,
 * so the conversation search index reads it here; the model never sees the origin.
 */
export function assignmentReportOrigin(items: readonly RoutedReport[], maxReviewRetries: number) {
  const channel = items[0]?.assignment.originChannel;
  const retried = (pending: RoutedReport) => reviewRetriedOnFailure(pending, maxReviewRetries);
  return {
    assignmentReport: {
      items: items.map(({ item, assignment, key }) => ({
        ...item,
        goal: assignment.goal ?? '',
        reportKey: key,
      })),
      ...(channel ? { channel: { ...channel } } : {}),
      ...(channel && items.some(retried) ? { retriedOnFailure: true } : {}),
    },
  };
}

/**
 * Whether a failed review of this report would deliver it again: the same test
 * `acknowledge` (a review is recorded) and `reviewRetry` (retries are left) apply.
 */
function reviewRetriedOnFailure(pending: RoutedReport, maxReviewRetries: number): boolean {
  if (!checkedByBunny(pending) || isVerdictGated(pending.assignment)) return false;
  if (pending.item.state !== 'completed') return false;
  const retries = pending.assignment.reviewRetries;
  const spent = retries?.reportKey === pending.key ? retries.count : 0;
  return spent < maxReviewRetries;
}

/** Where a report answers: its task's IM chat, or '' for the desktop. */
function originKey(pending: RoutedReport): string {
  const channel = pending.assignment.originChannel;
  return channel
    ? JSON.stringify([channel.platform, channel.clientName, channel.chatId, channel.threadId ?? ''])
    : '';
}

/** The open task a new one takes over; its successor answers in the same chat. */
export interface TakenOver {
  readonly sessionId: string;
  readonly assignment: SessionAssignment;
}

/** An IM send moves replies to its chat; a desktop send keeps where the task answers. */
export function followUpOrigin(
  sent: AssignmentOriginChannel | undefined,
  current: SessionAssignment | undefined,
): { originChannel?: AssignmentOriginChannel } {
  const channel = sent ?? current?.originChannel;
  return channel ? { originChannel: originChannelColumn(channel) } : {};
}

export type TerminalEvent = Extract<
  GlobalEvent,
  { type: 'session.finish' | 'session.error' | 'session.abort' }
>;

export interface ReportableTask {
  readonly session: SessionRecord;
  readonly assignment: SessionAssignment;
}

export interface ReportSignal {
  readonly sessionId: string;
  readonly turnId: string;
  readonly state: AssignmentReportState;
  readonly key: string;
  readonly detail?: string;
  /** The app's restart cut this round off: it reports once for its Turn. */
  readonly interrupted?: true;
}

interface ReportGate {
  readonly key: string;
  readonly reported: Pick<Set<string>, 'has'>;
  readonly initiator: AssignmentReportItem['initiator'];
  /** How the round ended; a stopped one reports where others would not. */
  readonly state?: AssignmentReportState;
  readonly alreadyPending?: boolean;
}

export interface RoundGate {
  readonly task: ReportableTask;
  readonly key: string;
  readonly initiator: AssignmentReportItem['initiator'];
}

/**
 * The round a report carries in the task's own history. A stopped round has none: `recordRound`
 * already wrote it as `aborted`, so recording it again here would double the entry.
 */
export function reportRound(pending: {
  readonly turnId: string;
  readonly item: Pick<AssignmentReportItem, 'state'>;
}): { round?: AssignmentRound } {
  const state = pending.item.state;
  if (!pending.turnId || (state !== 'completed' && state !== 'failed')) return {};
  return { round: { turnId: pending.turnId, state } };
}

export function sameAssignment(
  current: SessionAssignment | undefined,
  expected: SessionAssignment,
): boolean {
  return (
    current?.assignedAt === expected.assignedAt &&
    current.assignerSessionId === expected.assignerSessionId
  );
}

/**
 * A completion is news on every turn. A failure is news once: the same error repeated by later
 * turns of the same assignment would only make the assigner say "nothing new". A new follow-up
 * (new assignedAt) makes the same error news again. A round the restart cut off is news once for
 * its Turn: another restart does not report it again, a later interrupted round does.
 */
export function reportKey(
  assignment: SessionAssignment | undefined,
  signal: {
    readonly sessionId: string;
    readonly state: AssignmentReportState;
    readonly key: string;
    readonly detail?: string;
    readonly interrupted?: true;
  },
): string {
  const assignedAt = assignment?.assignedAt;
  if (signal.state !== 'failed' || signal.interrupted || assignedAt === undefined)
    return signal.key;
  const error = ((signal.detail ?? '').split(/\r?\n/)[0] ?? '').trim().slice(0, 200);
  return `${signal.sessionId}:${assignedAt}:failed:${error}`;
}

function allowsReportAfterCompletion(
  completion: SessionAssignment['completion'],
  gate: ReportGate,
): boolean {
  if (!completion) return true;
  if (gate.initiator === 'user' && completion.reason === 'user_round') return true;
  return (
    gate.alreadyPending === true &&
    gate.state === 'completed' &&
    completion.state === 'completed' &&
    completion.reason === 'user_marked'
  );
}

/** An open task reports; so does the user's round that just closed it. */
export function canReport(
  task: ReportableTask | undefined,
  gate: ReportGate,
): task is ReportableTask {
  return !!task && roundEnded(task.session, gate.state) && recordReports(task, gate);
}

/** What the task record says: a task that reports back, not archived, with this round unreported. */
export function recordReports(task: ReportableTask, gate: ReportGate): boolean {
  const assignment = task.assignment;
  return (
    !task.session.archived &&
    assignment.reportBack === true &&
    allowsReportAfterCompletion(assignment.completion, gate) &&
    assignment.lastReportedKey !== gate.key &&
    !gate.reported.has(gate.key)
  );
}

/**
 * Whether the task's last round ended and reports. A completed or failed round ended by itself,
 * or by the app's restart when nobody stopped it. A stopped round ended the moment its abort
 * event arrived, so a state read that still sees the admitted Turn does not hold its report
 * back; the app's own restart is the one stop that stays out, since `recoverRound` reports that
 * round as a failed one at startup.
 */
export function roundEnded(session: SessionRecord, state?: AssignmentReportState): boolean {
  if (state === 'stopped') return !stoppedByRestart(session);
  if (session.status === 'started') return false;
  if (session.status === 'aborted' || session.status === 'interrupted')
    return stoppedByRestart(session);
  return true;
}

export function isTerminalEvent(event: GlobalEvent): event is TerminalEvent {
  return (
    event.type === 'session.finish' ||
    event.type === 'session.error' ||
    event.type === 'session.abort'
  );
}

export function reportSignal(event: GlobalEvent): ReportSignal | undefined {
  switch (event.type) {
    case 'session.finish':
      return terminalSignal(event.payload, 'completed');
    case 'session.error':
      return terminalSignal(event.payload, 'failed');
    // A stopped round reports too: without this the assigner never learns the task
    // stopped and its card waits for a conclusion that never comes.
    case 'session.abort':
      return terminalSignal(event.payload, 'stopped');
    default:
      return undefined;
  }
}

function terminalSignal(
  payload: { sessionId: string; turnId: string; error?: string },
  state: AssignmentReportState,
): ReportSignal {
  return {
    sessionId: payload.sessionId,
    turnId: payload.turnId,
    state,
    key: `${payload.sessionId}:${payload.turnId}:${state}`,
    ...(payload.error ? { detail: payload.error } : {}),
  };
}
