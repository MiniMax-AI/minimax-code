import {
  isAssignedByBunny,
  originChannelColumn,
  type AssignmentOriginChannel,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import type { AssignmentCreateInput, AssignmentReportItem } from '../contracts.js';
import { isBlockingWrapUp } from './assignment-status-facts.js';
import { isVerdictGated } from '../verdict/verdict-gate.js';

/** Shared predicate: a report carrying a blocking wrap_up confirmation card cannot enter ordinary review/closure. */
export function isBlockingWrapUpReport(report: {
  readonly wrapUp?: AssignmentReportItem['wrapUp'];
  readonly wrapUpBlocked?: true;
  readonly wrapUpUnverified?: true;
}): boolean {
  return (
    report.wrapUpBlocked === true ||
    report.wrapUpUnverified === true ||
    isBlockingWrapUp(report.wrapUp)
  );
}

/** What routing a report Turn reads of each report it carries. */
interface RoutedReport {
  readonly item: AssignmentReportItem;
  readonly assignment: SessionAssignment;
  readonly key: string;
  readonly needsDecision?: true;
  readonly wrapUpBlocked?: true;
  readonly wrapUpUnverified?: true;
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
  if (pending.needsDecision || pending.item.state !== 'completed') return false;
  if (
    isBlockingWrapUpReport({
      wrapUp: pending.item.wrapUp,
      wrapUpBlocked: pending.wrapUpBlocked,
      wrapUpUnverified: pending.wrapUpUnverified,
    })
  )
    return false;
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

/** The assigner facts of a new round; the caller is a checked Bunny conversation. */
export function makeAssignment(
  nowMs: () => number,
  caller: SessionRecord,
  input: { via: 'create' | 'send'; reportBack: boolean; requestId?: string },
): SessionAssignment {
  const { via, reportBack, requestId } = input;
  return {
    assignerSessionId: caller.sessionId,
    assignerAgentName: caller.agentName,
    assignerWasRoot: caller.sessionType === 'root',
    reportBack,
    assignedAt: nowMs(),
    via,
    depth: 1,
    ...(requestId ? { requestId, requestAssignerSessionId: caller.sessionId } : {}),
  };
}

export function createdAssignment(
  nowMs: () => number,
  input: AssignmentCreateInput,
  queued: boolean,
  start: {
    readonly caller: SessionRecord;
    readonly attachments: readonly string[];
    readonly external?: SessionAssignment['external'];
    readonly dispatchId?: string;
    readonly instruction: string;
    /** The task this one takes over; its successor answers in the same chat. */
    readonly takenOver: SessionAssignment | undefined;
  },
): SessionAssignment {
  const { attachments, instruction, takenOver } = start;
  return {
    ...makeAssignment(nowMs, start.caller, {
      via: 'create',
      reportBack: input.reportBack !== false,
      requestId: input.requestId,
    }),
    ...(start.external ? { external: start.external } : {}),
    goal: input.content,
    doneWhen: input.doneWhen,
    userWords: input.userWords,
    // A takeover is dispatched from the original's report Turn, which has no chat of its
    // own: like a desktop send, it keeps the chat the work answers in.
    ...followUpOrigin(input.originChannel, takenOver),
    ...(input.reviewOf ? { reviewOf: { ...input.reviewOf } } : {}),
    ...(queued
      ? {
          pendingStart: {
            ...(start.dispatchId ? { dispatchId: start.dispatchId } : {}),
            content: instruction,
            queuedAt: nowMs(),
            ...(attachments.length ? { attachments: [...attachments] } : {}),
          },
        }
      : {}),
  };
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
