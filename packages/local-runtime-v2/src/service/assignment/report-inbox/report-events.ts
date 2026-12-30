/**
 * A task report as it travels through Bunny's inbox (event-driven spec 2.12, 3.5): the round a
 * report stands for, its `turn_ended` event payload, and the checks that decide whether it still
 * reports. Pure data and functions; the report service and the batch delivery share them.
 */
import { resolveAssignmentTaskSession } from '../boundary/index.js';
import {
  EMPTY_TASK_ROUND_OUTPUT_DETAIL,
  formatSafetyWithdrawalDetail,
  isAbnormalTaskRoundFailureDetail,
  resolveRoundInterruptedByRestart,
} from '../../coordinator-text/index.js';
import {
  isAssignedByBunny,
  isRemoteAssignment,
  stoppedByRestart,
  stoppedByUser,
  type AssignmentRound,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import { settleInBackground } from '../../../infra/async/settle.js';
import type { GlobalEvent } from '@mavis/shared/global-events';
import { classifyFinishStepError } from '@mavis/shared/llm-error-classifier';
import type { BunnyInboxEvent } from '../../bunny-inbox/index.js';
import {
  deliveredArtifacts,
  type AssignmentOptions,
  type AssignmentReportItem,
  type AssignmentReportState,
  type AssignmentWrapUp,
} from '../contracts.js';
import { executionLocationLabel } from '../orchestration/execution-location.js';
import {
  isBlockingWrapUp,
  normalizeWrapUpObject,
  readTurnWrapUp,
} from '../state/assignment-status-facts.js';
import { reportDeliveries, type ReportDeliveries } from '../review-checks/review-block.js';
import { checkedByBunny } from '../state/origin-routing.js';
import { readRoundReply } from '../external/round-result.js';
import { lastReply } from '../text-review/task-text.js';
import { reviewedReport, type ReviewedReport } from '../text-review/report-reply.js';

function failedSignal(signal: ReportSignal, detail?: string): ReportSignal {
  return {
    ...signal,
    state: 'failed',
    key: `${signal.sessionId}:${signal.turnId}:failed`,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function preClassifyAbnormalDetail(signal: ReportSignal): ReportSignal | undefined {
  if (!isAbnormalTaskRoundFailureDetail(signal.detail)) return undefined;
  if (signal.state === 'failed') {
    return signal.key.endsWith(':failed') ? signal : failedSignal(signal);
  }
  return signal.state === 'completed' ? failedSignal(signal) : undefined;
}

async function isTaskWaitingOrRunning(
  options: AssignmentOptions,
  sessionId: string,
  assignment: SessionAssignment,
): Promise<boolean> {
  const session = await resolveAssignmentTaskSession(options, sessionId, assignment);
  if (!session || session.archived) return true;
  const status = await options.facts.status(session);
  return (
    status.state === 'running' ||
    status.pendingQuestionCount > 0 ||
    status.pendingPermissionCount > 0
  );
}

async function isEmptyCompletedAssignerRound(
  options: AssignmentOptions,
  signal: ReportSignal,
  assignment: SessionAssignment,
  isUserTurn: (signal: Pick<ReportSignal, 'sessionId' | 'turnId'>) => Promise<boolean>,
): Promise<boolean> {
  if (assignment.completion || (await isUserTurn(signal))) return false;
  if (await isTaskWaitingOrRunning(options, signal.sessionId, assignment)) return false;
  const [reply, assets] = await Promise.all([
    readRoundReply(options, signal.sessionId, signal.turnId),
    options.assets(signal.sessionId, signal.turnId),
  ]);
  return !reply?.trim() && assets.length === 0;
}

async function attachBlockingWrapUp(
  options: AssignmentOptions,
  signal: ReportSignal,
): Promise<ReportSignal> {
  if (!signal.turnId || !options.facts.messages) return signal;
  try {
    const candidate = readTurnWrapUp(await options.facts.messages(signal.sessionId, signal.turnId));
    return isBlockingWrapUp(candidate) ? { ...signal, wrapUp: candidate } : signal;
  } catch {
    return { ...signal, wrapUpUnverified: true };
  }
}

async function readRoundReplyAndWrapUp(
  options: AssignmentOptions,
  sessionId: string,
  signal: Pick<ReportSignal, 'turnId' | 'wrapUp' | 'wrapUpUnverified'>,
): Promise<{
  readonly raw: string | undefined;
  readonly wrapUp: AssignmentWrapUp | undefined;
  readonly wrapUpVerified: boolean;
}> {
  if (!signal.wrapUpUnverified || !signal.turnId || !options.facts.messages) {
    const raw = await readRoundReply(options, sessionId, signal.turnId);
    return { raw, wrapUp: signal.wrapUp, wrapUpVerified: !signal.wrapUpUnverified };
  }
  const ledgerReply = options.externalHarness?.ledger.forTurn(sessionId, signal.turnId)?.resultText;
  try {
    const messages = await options.facts.messages(sessionId, signal.turnId);
    const candidate = readTurnWrapUp(messages);
    const wrapUp = isBlockingWrapUp(candidate) ? candidate : undefined;
    // 与 readRoundReply 保持一致：已登记的空结果也是本轮事实，不回退读旧消息。
    const fallbackReply = messages.length
      ? lastReply(messages as Parameters<typeof lastReply>[0])
      : undefined;
    const raw = typeof ledgerReply === 'string' ? ledgerReply : fallbackReply;
    return { raw, wrapUp, wrapUpVerified: true };
  } catch (error) {
    if (typeof ledgerReply === 'string')
      return { raw: ledgerReply, wrapUp: undefined, wrapUpVerified: false };
    throw error;
  }
}

export async function reviewRoundReply(
  options: AssignmentOptions,
  sessionId: string,
  signal: Pick<ReportSignal, 'turnId' | 'state' | 'wrapUp' | 'wrapUpUnverified'>,
  targetSessionId: string | undefined,
): Promise<ReviewedReport> {
  const resolved = await readRoundReplyAndWrapUp(options, sessionId, signal);
  const reply = await reviewedReport(options.writeReview, resolved.raw ?? '', sessionId, {
    completed: signal.state === 'completed',
    targetSessionId,
    ...(resolved.wrapUp ? { wrapUp: resolved.wrapUp } : {}),
  });
  return resolved.wrapUpVerified
    ? {
        ...reply,
        ...(resolved.wrapUp ? { wrapUpBlocked: true as const } : {}),
        wrapUpVerified: true as const,
      }
    : reply;
}

export async function classifyAbnormalRoundSignal(
  options: AssignmentOptions,
  signal: ReportSignal,
  isUserTurn: (signal: Pick<ReportSignal, 'sessionId' | 'turnId'>) => Promise<boolean>,
): Promise<ReportSignal> {
  const preClassified = preClassifyAbnormalDetail(signal);
  if (preClassified) return preClassified;
  if (signal.state !== 'completed') return signal;
  const assignment = await options.tasks.get(signal.sessionId);
  if (!assignment?.reportBack) return signal;
  const withdrawal = signal.turnId
    ? await options.facts.turnSafetyWithdrawal?.(signal.sessionId, signal.turnId)
    : undefined;
  if (withdrawal) return failedSignal(signal, formatSafetyWithdrawalDetail(withdrawal));
  if (signal.wrapUp) return signal;
  const resolved = await attachBlockingWrapUp(options, signal);
  if (resolved.wrapUp) return resolved;
  return (await isEmptyCompletedAssignerRound(options, resolved, assignment, isUserTurn))
    ? failedSignal(resolved, EMPTY_TASK_ROUND_OUTPUT_DETAIL)
    : resolved;
}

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
  readonly wrapUp?: AssignmentWrapUp;
  readonly wrapUpBlocked?: true;
  readonly wrapUpUnverified?: true;
  /** The app's restart cut this round off: it reports once for its Turn. */
  readonly interrupted?: true;
}
export interface PendingReport extends ReportDeliveries {
  readonly item: AssignmentReportItem;
  readonly turnId: string;
  readonly assignment: SessionAssignment;
  readonly key: string;
  readonly text: string;
  /** The reply's first sentence, already reviewed; '' for a round that is not completed. */
  readonly summary: string;
  readonly spaceName?: string;
  readonly wrapUpBlocked?: true;
  readonly wrapUpUnverified?: true;
}
/** A report read back from its inbox event at delivery. */
export interface QueuedReport extends PendingReport {
  readonly seq: number;
  readonly dedupeKey: string;
  readonly rawPayload: Readonly<Record<string, unknown>>;
}
/**
 * A report's inbox event: pointers to the round, never its reply. `holdUntilMs` keeps the whole
 * batch back: a review retry waits out the refusal cool-down that failed it.
 */
export type ReportPayload = {
  readonly turnId: string;
  readonly state: AssignmentReportState;
  readonly key: string;
  readonly initiator: AssignmentReportItem['initiator'];
  /** Whether Bunny checks this round (`checkedByBunny` when it was captured). */
  readonly checked: boolean;
  readonly assignedAt?: number;
  readonly assignerSessionId: string;
  readonly detail?: string;
  readonly wrapUp?: AssignmentWrapUp;
  readonly wrapUpBlocked?: true;
  readonly wrapUpUnverified?: true;
  readonly interrupted?: true;
  readonly holdUntilMs?: number;
  /** Coordinator Session and Turn that accepted this report batch. */
  readonly deliveredToSessionId?: string;
  readonly deliveredToTurnId?: string;
  /** Single redelivery written after the coordinator's receiving Turn was interrupted. */
  readonly deliveryInterrupted?: true;
};

export function sameAssignment(
  current: SessionAssignment | undefined,
  expected: Pick<ReportPayload, 'assignedAt' | 'assignerSessionId'>,
): boolean {
  return (
    current !== undefined &&
    current.assignedAt === expected.assignedAt &&
    current.assignerSessionId === expected.assignerSessionId
  );
}

/** A report's inbox event: pointers to its round and the facts its delivery checks again. */
export function reportPayload(
  pending: PendingReport,
  signal: ReportSignal,
  holdUntilMs: number | undefined,
): ReportPayload {
  return {
    turnId: pending.turnId,
    state: pending.item.state,
    key: pending.key,
    initiator: pending.item.initiator,
    checked: checkedByBunny(pending),
    ...(pending.assignment.assignedAt === undefined
      ? {}
      : { assignedAt: pending.assignment.assignedAt }),
    assignerSessionId: pending.assignment.assignerSessionId,
    ...(signal.detail ? { detail: signal.detail } : {}),
    ...(pending.item.wrapUp ? { wrapUp: pending.item.wrapUp } : {}),
    ...(pending.wrapUpBlocked ? { wrapUpBlocked: true as const } : {}),
    ...(pending.wrapUpUnverified ? { wrapUpUnverified: true as const } : {}),
    ...(signal.interrupted ? { interrupted: true as const } : {}),
    ...(holdUntilMs === undefined ? {} : { holdUntilMs }),
  };
}

/**
 * The round a reply review is for. One round's reply is one text, however its report is reached:
 * the capture beside the chain and a leftover event's own deferral share one gateway review.
 */
export function roundKey(sessionId: string, turnId: string | undefined): string {
  return `${sessionId}:${turnId ?? ''}`;
}

export function isReportedRoundState(state: unknown): state is 'completed' | 'failed' | 'stopped' {
  return state === 'completed' || state === 'failed' || state === 'stopped';
}

/** A report event's payload, or undefined for one this version cannot read. */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function readReportDeliveryMeta(payload: Readonly<Record<string, unknown>>) {
  const deliveredToSessionId = nonEmptyString(payload['deliveredToSessionId']);
  const deliveredToTurnId = nonEmptyString(payload['deliveredToTurnId']);
  return {
    ...(payload['interrupted'] === true ? { interrupted: true as const } : {}),
    ...(deliveredToSessionId ? { deliveredToSessionId } : {}),
    ...(deliveredToTurnId ? { deliveredToTurnId } : {}),
    ...(payload['deliveryInterrupted'] === true ? { deliveryInterrupted: true as const } : {}),
  };
}

export function readReportPayload(
  payload: Readonly<Record<string, unknown>>,
): ReportPayload | undefined {
  const core = readReportCore(payload);
  if (!core) return undefined;
  const detail = nonEmptyString(payload['detail']);
  const parsedWrapUp = normalizeWrapUpObject(payload['wrapUp']);
  const wrapUp = isBlockingWrapUp(parsedWrapUp) ? parsedWrapUp : undefined;
  return {
    ...core,
    checked: payload['checked'] === true,
    ...(typeof payload['assignedAt'] === 'number' ? { assignedAt: payload['assignedAt'] } : {}),
    ...(detail ? { detail } : {}),
    ...(wrapUp ? { wrapUp } : {}),
    ...(payload['wrapUpBlocked'] === true ? { wrapUpBlocked: true as const } : {}),
    ...(payload['wrapUpUnverified'] === true ? { wrapUpUnverified: true as const } : {}),
    ...readReportDeliveryMeta(payload),
  };
}

/** The fields every report event has, or undefined when one is missing or unknown. */
function readReportCore(
  payload: Readonly<Record<string, unknown>>,
): Pick<ReportPayload, 'turnId' | 'state' | 'key' | 'initiator' | 'assignerSessionId'> | undefined {
  const { turnId, state, key, initiator, assignerSessionId } = payload;
  const known =
    typeof turnId === 'string' &&
    isReportedRoundState(state) &&
    typeof key === 'string' &&
    (initiator === 'user' || initiator === 'assigner') &&
    typeof assignerSessionId === 'string';
  if (!known) return undefined;
  return { turnId, state, key, initiator, assignerSessionId };
}

/** A Turn's end: finished, failed or aborted. */
export function isTerminalEvent(
  event: GlobalEvent,
): event is Extract<GlobalEvent, { type: 'session.finish' | 'session.error' | 'session.abort' }> {
  return (
    event.type === 'session.finish' ||
    event.type === 'session.error' ||
    event.type === 'session.abort'
  );
}

/** Each task's newest event; the older ones of a task, and events of no task, are stale. */
export function newestPerTask(events: readonly BunnyInboxEvent[]): {
  newest: Map<string, BunnyInboxEvent>;
  stale: BunnyInboxEvent[];
} {
  const newest = new Map<string, BunnyInboxEvent>();
  const stale: BunnyInboxEvent[] = [];
  for (const event of events) {
    const sessionId = event.taskSessionId;
    if (!sessionId) {
      stale.push(event);
      continue;
    }
    const older = newest.get(sessionId);
    if (older) stale.push(older);
    newest.set(sessionId, event);
  }
  return { newest, stale };
}

/** Until when a report event holds its batch back; 0 for none. */
export function holdOf(payload: Readonly<Record<string, unknown>>): number {
  const hold = payload['holdUntilMs'];
  return typeof hold === 'number' && Number.isFinite(hold) ? hold : 0;
}
function waitFailureKey(
  harness: AssignmentOptions['externalHarness'],
  assignment: SessionAssignment | undefined,
  sessionId: string,
  turnId: string,
) {
  if (
    !assignment?.external ||
    !harness?.ledger.binding(sessionId)?.capabilities.includes('resume_wait')
  )
    return undefined;
  // 继续等待只会追加正文。没有新增内容时，换轮或重启都不应重报同一个问题。
  const row = harness.ledger.forTurn(sessionId, turnId);
  if (!row) return undefined;
  return `${sessionId}:${assignment.assignedAt}:failed:wait:${row.dispatchId}:${row.resultText?.length ?? 0}:${row.errorCode ?? ''}`;
}

/**
 * A completion is news on every turn. A failure is news once: the same error repeated by later
 * turns of the same assignment would only make the assigner say "nothing new". A new follow-up
 * (new assignedAt) makes the same error news again. A round the restart cut off is news once for
 * its Turn: another restart does not report it again, a later interrupted round does.
 */
export function reportKey(
  assignment: SessionAssignment | undefined,
  signal: ReportSignal,
  harness?: AssignmentOptions['externalHarness'],
): string {
  const assignedAt = assignment?.assignedAt;
  if (signal.state !== 'failed' || signal.interrupted || assignedAt === undefined)
    return signal.key;
  const waitKey = waitFailureKey(harness, assignment, signal.sessionId, signal.turnId);
  if (waitKey) return waitKey;
  const error = (signal.detail ?? '').split(/\r?\n/)[0]!.trim().slice(0, 200);
  return `${signal.sessionId}:${assignedAt}:failed:${error}`;
}
export interface ReportGate {
  readonly key: string;
  readonly reported: Pick<Set<string>, 'has'>;
  readonly initiator: AssignmentReportItem['initiator'];
  /** How the round ended; a stopped one reports where others would not. */
  readonly state?: AssignmentReportState;
  readonly alreadyPending?: boolean;
  /** Redelivering once after the coordinator's receiving Turn was interrupted. */
  readonly deliveryInterrupted?: boolean;
  /** Live `session.error` observed in memory when disk-full left persisted session status stale. */
  readonly observedFailure?: boolean;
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
  return (
    !!task &&
    roundEnded(task.session, gate.state, gate.observedFailure) &&
    recordReports(task, gate)
  );
}

/** What the task record says: a task that reports back, not archived, with this round unreported. */
export function recordReports(task: ReportableTask, gate: ReportGate): boolean {
  const assignment = task.assignment;
  const alreadyReported =
    !gate.deliveryInterrupted &&
    (assignment.lastReportedKey === gate.key || gate.reported.has(gate.key));
  return (
    !task.session.archived &&
    assignment.reportBack === true &&
    allowsReportAfterCompletion(assignment.completion, gate) &&
    !alreadyReported
  );
}
/**
 * Whether the task's last round ended and reports. A completed or failed round ended by itself,
 * or by the app's restart when nobody stopped it. A stopped round ended the moment its abort
 * event arrived, so a state read that still sees the admitted Turn does not hold its report
 * back; the app's own restart is the one stop that stays out, since `recoverRound` reports that
 * round as a failed one at startup.
 */
const MAX_OBSERVED_FAILURES = 512;

export function recordObservedFailure(
  map: Map<string, string>,
  sessionId: string,
  turnId: string,
): void {
  map.delete(sessionId);
  map.set(sessionId, turnId);
  if (map.size > MAX_OBSERVED_FAILURES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function roundEnded(
  session: SessionRecord,
  state?: AssignmentReportState,
  observedFailure = false,
): boolean {
  if (state === 'stopped') return !stoppedByRestart(session);
  if (observedFailure && state === 'failed') return true;
  if (session.status === 'started') return false;
  if (session.status === 'aborted' || session.status === 'interrupted')
    return stoppedByRestart(session);
  return true;
}

export type TerminalEvent = Extract<
  GlobalEvent,
  { type: 'session.finish' | 'session.error' | 'session.abort' }
>;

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

/**
 * A v2 skip: the question stays pending and answerable but has `dismissedAt`
 * set, so it no longer holds the task. Later state events of the same question
 * (answered, injected) also carry `dismissedAt`; only a pending one is the skip.
 */
function isSkipEvent(
  event: GlobalEvent,
): event is Extract<GlobalEvent, { type: 'questionnaire.state' }> {
  return (
    event.type === 'questionnaire.state' &&
    event.payload.state.status === 'pending' &&
    event.payload.state.dismissedAt !== undefined
  );
}

/**
 * Events that release a held task question without starting a continuation turn:
 * a v2 skip, a dismissed owned card (such as plugin-preparation "Not now"), or supersession.
 */
export function isQuestionReleaseEvent(
  event: GlobalEvent,
): event is Extract<
  GlobalEvent,
  { type: 'questionnaire.state' | 'questionnaire.dismiss' | 'questionnaire.superseded' }
> {
  return (
    isSkipEvent(event) ||
    (event.type === 'questionnaire.dismiss' &&
      event.payload.status === 'dismissed' &&
      event.payload.reason !== 'rewind') ||
    event.type === 'questionnaire.superseded'
  );
}

export const REVIEW_RESULT = {
  'session.finish': 'passed',
  'session.error': 'failed',
  'session.abort': 'stopped',
} as const;

/** The terminal event a review held past its Turn would have seen, by how that Turn ended. */
export const HELD_REVIEW_END: Partial<Record<AssignmentReportState, TerminalEvent['type']>> = {
  completed: 'session.finish',
  failed: 'session.error',
  stopped: 'session.abort',
};

export const ROUND_STATE = {
  'session.finish': 'completed',
  'session.error': 'failed',
  'session.abort': 'aborted',
} as const;

export type RoundErrorKind = 'network' | 'empty_output' | 'safety_withdrawal';

/**
 * Why a failed round failed, kept in its history only as a closed enum: `network` when the
 * error reads as a lost connection, `empty_output` or `safety_withdrawal` when an ended round
 * was reclassified by abnormal round protection, nothing otherwise. Raw error text is not stored.
 */
export function roundErrorKind(
  event: TerminalEvent | undefined,
  signal?: Pick<ReportSignal, 'state' | 'detail'>,
): RoundErrorKind | undefined {
  if (signal?.state === 'failed') {
    if (signal.detail === EMPTY_TASK_ROUND_OUTPUT_DETAIL) return 'empty_output';
    if (isAbnormalTaskRoundFailureDetail(signal.detail)) return 'safety_withdrawal';
  }
  if (event?.type === 'session.error') {
    const { error, errorCode } = event.payload as { error?: unknown; errorCode?: unknown };
    const reason = classifyFinishStepError({
      ...(typeof error === 'string' ? { errorMessage: error } : {}),
      ...(typeof errorCode === 'number' ? { statusCode: errorCode } : {}),
    });
    return reason === 'network' ? 'network' : undefined;
  }
  return undefined;
}

export function toVerdictTerminalEvent(
  terminal: TerminalEvent,
  signal: Pick<ReportSignal, 'state'> | undefined,
): TerminalEvent {
  if (signal?.state === 'failed' && terminal.type === 'session.finish') {
    return {
      ...terminal,
      type: 'session.error',
      payload: {
        sessionId: terminal.payload.sessionId,
        agentName: terminal.payload.agentName,
        turnId: terminal.payload.turnId,
        status: 'error',
      },
    };
  }
  return terminal;
}

export async function isUserStartedRound(
  options: Pick<AssignmentOptions, 'facts' | 'logger'>,
  signal: Pick<ReportSignal, 'sessionId' | 'turnId'>,
): Promise<boolean> {
  if (!signal.turnId) return false;
  try {
    return (await options.facts.startedByUser?.(signal.sessionId, signal.turnId)) === true;
  } catch (error) {
    options.logger.warn(
      {
        error: error instanceof Error ? error.message : String(error),
        sessionId: signal.sessionId,
        turnId: signal.turnId,
      },
      'Assignment round source unreadable; reporting it as the assigner round',
    );
    return false;
  }
}

export async function closeCompletedUserRound(
  options: Pick<AssignmentOptions, 'tasks' | 'assets' | 'nowMs' | 'quotaAutoResume'>,
  pending: PendingReport,
): Promise<PendingReport> {
  const { assignment, item } = pending;
  if (
    item.initiator !== 'user' ||
    item.state !== 'completed' ||
    assignment.completion ||
    isBlockingWrapUp(item.wrapUp) ||
    pending.wrapUpBlocked === true ||
    pending.wrapUpUnverified === true
  )
    return pending;
  const closed = await options.tasks.close(item.sessionId, {
    state: 'completed',
    by: 'user',
    at: options.nowMs(),
    reason: 'user_round',
    summary: pending.summary,
    ...(await deliveredArtifacts(options.assets, item.sessionId)),
  });
  if (closed && options.quotaAutoResume?.forgetSession) {
    settleInBackground(Promise.resolve(options.quotaAutoResume.forgetSession(item.sessionId)));
  }
  return closed ? { ...pending, assignment: closed } : pending;
}

export function isAlreadyReportedRoundKey(
  session: SessionRecord,
  assignment: SessionAssignment,
  effective: {
    readonly turnId: string;
    readonly state: AssignmentReportState;
    readonly detail?: string;
    readonly harness?: AssignmentOptions['externalHarness'];
  },
  reportedSet: ReadonlySet<string>,
): boolean {
  const reported = assignment.lastReportedKey;
  const matches = (candidate: string) => reported === candidate || reportedSet.has(candidate);
  const key = `${session.sessionId}:${effective.turnId}:${effective.state}`;
  if (effective.state === 'failed' && !stoppedByRestart(session)) {
    const waitKey = waitFailureKey(
      effective.harness,
      assignment,
      session.sessionId,
      effective.turnId,
    );
    if (waitKey) return matches(waitKey);
    const resolvedDetail = effective.detail ?? session.errorMessage;
    // Only the classified abnormal reasons tell distinct errors apart (C-12). Any other failure
    // stays news once per assignment: the live report and this backstop can read different
    // texts for the same failure (event payload vs session.errorMessage).
    if (resolvedDetail?.trim() && isAbnormalTaskRoundFailureDetail(resolvedDetail)) {
      const exactKey = reportKey(assignment, {
        sessionId: session.sessionId,
        turnId: effective.turnId,
        state: 'failed',
        key,
        detail: resolvedDetail,
      });
      return matches(exactKey);
    }
    const failurePrefix = `${session.sessionId}:${assignment.assignedAt}:failed:`;
    if (reported?.startsWith(failurePrefix)) return true;
  }
  return matches(key);
}

/** Builds the base signal for a round left unreported by the previous process. */
export function buildRecoveredBaseSignal(
  session: SessionRecord,
  last: NonNullable<Awaited<ReturnType<AssignmentOptions['facts']['lastTurn']>>>,
  detail: string | undefined,
): { readonly baseSignal: ReportSignal; readonly interrupted: boolean } {
  const restarted = stoppedByRestart(session);
  const interrupted = restarted && last.state !== 'completed';
  const resolvedDetail = interrupted
    ? resolveRoundInterruptedByRestart()
    : (last.detail ?? (restarted ? undefined : detail));
  return {
    interrupted,
    baseSignal: {
      sessionId: session.sessionId,
      turnId: last.turnId,
      state: last.state,
      key: `${session.sessionId}:${last.turnId}:${last.state}`,
      ...(resolvedDetail ? { detail: resolvedDetail } : {}),
      ...(interrupted ? { interrupted: true } : {}),
    },
  };
}

function buildReportItem(input: {
  readonly options: AssignmentOptions;
  readonly session: SessionRecord;
  readonly signal: ReportSignal;
  readonly initiator: AssignmentReportItem['initiator'];
  readonly wrapUp: AssignmentWrapUp | undefined;
}): AssignmentReportItem {
  const { options, session, signal, initiator, wrapUp } = input;
  return {
    worklineId: options.worklines.sessionSpace(session.sessionId),
    sessionId: session.sessionId,
    title: session.title ?? '',
    projectName: executionLocationLabel(session),
    state: signal.state,
    initiator,
    ...(signal.detail ? { detail: signal.detail } : {}),
    ...(isBlockingWrapUp(wrapUp) ? { wrapUp } : {}),
    ...(signal.state === 'stopped' && stoppedByUser(session)
      ? { stoppedByUser: true as const }
      : {}),
  };
}

export async function buildPendingReportParts(input: {
  readonly options: AssignmentOptions;
  readonly task: ReportableTask;
  readonly signal: ReportSignal;
  readonly initiator: AssignmentReportItem['initiator'];
  readonly text: string;
  readonly summary: string;
  readonly withheld?: true;
  readonly wrapUp?: AssignmentWrapUp;
  readonly wrapUpBlocked?: true;
  readonly wrapUpVerified?: true;
}): Promise<PendingReport> {
  const {
    options,
    task: { session, assignment },
    signal,
    initiator,
  } = input;
  const wrapUp = input.wrapUp;
  const wrapUpBlocked =
    isBlockingWrapUp(signal.wrapUp) ||
    signal.wrapUpBlocked === true ||
    input.wrapUpBlocked === true ||
    isBlockingWrapUp(wrapUp);
  const wrapUpUnverified = signal.wrapUpUnverified === true && input.wrapUpVerified !== true;
  const item = buildReportItem({ options, session, signal, initiator, wrapUp });
  const spaceName = item.worklineId
    ? ((await options.worklines.list()).find((space) => space.id === item.worklineId)?.name ??
      item.worklineId)
    : undefined;
  return {
    ...(await reportDeliveries(options, session, assignment, {
      ...signal,
      initiator,
      reply: input.text,
      withheld: input.withheld,
    })),
    turnId: signal.turnId,
    assignment,
    key: signal.key,
    text: input.text,
    summary: input.summary,
    item,
    spaceName,
    ...(wrapUpBlocked ? { wrapUpBlocked: true as const } : {}),
    ...(wrapUpUnverified ? { wrapUpUnverified: true as const } : {}),
  };
}

function isLocalOpenBunnyAssignment(assignment: SessionAssignment | undefined): boolean {
  if (!assignment || assignment.completion) return false;
  return isAssignedByBunny(assignment) && !isRemoteAssignment(assignment);
}

export async function shouldDeferQuotaAutoResumeReport(input: {
  readonly options: Pick<AssignmentOptions, 'quotaAutoResume'>;
  readonly deferredSessions: Set<string>;
  readonly assignment: SessionAssignment | undefined;
  readonly signal: Pick<ReportSignal, 'sessionId' | 'turnId' | 'state' | 'interrupted'>;
  readonly waitForSettlement: boolean;
}): Promise<boolean> {
  const { options, deferredSessions, assignment, signal, waitForSettlement } = input;
  const port = options.quotaAutoResume;
  if (!port || signal.state !== 'failed' || signal.interrupted || !signal.turnId) return false;
  if (!isLocalOpenBunnyAssignment(assignment)) return false;
  const planned = waitForSettlement
    ? await port.waitForTurnAutoResumePlan({
        sessionId: signal.sessionId,
        turnId: signal.turnId,
      })
    : port.hasPendingAutoResumePlan(signal.sessionId, signal.turnId);
  if (!planned) {
    deferredSessions.delete(signal.sessionId);
    return false;
  }
  deferredSessions.add(signal.sessionId);
  if (!port.hasPendingAutoResumePlan(signal.sessionId, signal.turnId)) {
    deferredSessions.delete(signal.sessionId);
    return false;
  }
  return true;
}

export async function flushReleasedQuotaDeferrals(
  options: Pick<AssignmentOptions, 'quotaAutoResume' | 'tasks' | 'sessions' | 'remote'>,
  deferredSessions: Set<string>,
  recover: (session: SessionRecord) => Promise<void>,
): Promise<void> {
  const port = options.quotaAutoResume;
  if (!port || deferredSessions.size === 0) return;
  for (const sessionId of [...deferredSessions]) {
    if (port.hasPendingAutoResumePlan(sessionId)) continue;
    deferredSessions.delete(sessionId);
    await recoverReleasedQuotaSession(options, sessionId, recover);
  }
}

async function recoverReleasedQuotaSession(
  options: Pick<AssignmentOptions, 'tasks' | 'sessions' | 'remote'>,
  sessionId: string,
  recover: (session: SessionRecord) => Promise<void>,
): Promise<void> {
  const assignment = await options.tasks.get(sessionId);
  if (!assignment?.reportBack || assignment.completion) return;
  const session = await resolveAssignmentTaskSession(options, sessionId, assignment);
  if (!session || session.archived || session.status === 'started') return;
  await recover(session);
}

export async function isBackstopRoundDeferred(input: {
  readonly options: Pick<AssignmentOptions, 'facts' | 'quotaAutoResume'>;
  readonly deferredSessions: Set<string>;
  readonly assignment: SessionAssignment;
  readonly signal: Pick<ReportSignal, 'sessionId' | 'turnId' | 'state'>;
}): Promise<boolean> {
  const { options, deferredSessions, assignment, signal } = input;
  if (
    signal.state === 'completed' &&
    options.facts.listPendingSelfReminders &&
    (await options.facts.listPendingSelfReminders(signal.sessionId)).length > 0
  ) {
    return true;
  }
  return shouldDeferQuotaAutoResumeReport({
    options,
    deferredSessions,
    assignment,
    signal,
    waitForSettlement: false,
  });
}
