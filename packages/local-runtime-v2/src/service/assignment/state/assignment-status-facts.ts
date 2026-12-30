import {
  isAssignedByBunny,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import { overlayAssignmentPhase } from '../boundary/phase-derivation.js';
import {
  deliverableCount,
  type AssignmentActivity,
  type AssignmentOptions,
  type AssignmentStatus,
  type AssignmentWrapUp,
  type AssignmentWrapUpAction,
} from '../contracts.js';
import { verdictStatus } from '../verdict/verdict-gate.js';

/** An open task whose report `reportKey` the coordinator is reviewing right now. */
export function underReviewBy(
  assignment: SessionAssignment,
  coordinatorId: string,
  reportKey: string,
): boolean {
  return (
    !assignment.completion &&
    assignment.review?.sessionId === coordinatorId &&
    assignment.review.reportKey === reportKey
  );
}

/** A running round without progress shows why (R5.5); waiting rounds are never stalled. */
function stalled(
  reason: string | undefined,
  stalledAtMs?: number,
): Pick<AssignmentStatus, 'stalled' | 'stallReason' | 'stalledAtMs'> | Record<string, never> {
  return reason === undefined ? {} : { stalled: true, stallReason: reason, stalledAtMs };
}

/** A finished round whose review gave up waits for the user, with the reason (R6.4). */
function reviewFailed(
  state: AssignmentStatus['state'],
  assignment: SessionAssignment | undefined,
): Pick<AssignmentStatus, 'state' | 'errorMessage'> | Record<string, never> {
  const error = assignment?.reviewError;
  if (!error || state !== 'completed' || assignment.completion || assignment.review) return {};
  return { state: 'review_failed', errorMessage: error.reason };
}

/** A round that finished or failed, on a task still open and not queued to run again. */
function endedOpenRound(
  state: AssignmentStatus['state'],
  assignment: SessionAssignment | undefined,
): assignment is SessionAssignment {
  return (
    (state === 'completed' || state === 'failed') &&
    assignment !== undefined &&
    !assignment.completion &&
    !assignment.pendingStart
  );
}

function inReviewPhase(status: AssignmentStatus): boolean {
  return Boolean(status.reviewing || status.verdictReviewing || status.awaitingConclusion);
}

/**
 * The `reviewing` flag a Bunny task carries on the wire. Both the list codec and
 * `assignment.updated` carry this optional boolean: presence means a review phase, true means
 * active review work; `reportPending` stays an independent fact. Undefined leaves the status
 * as it is.
 */
export function wireReviewing(status: AssignmentStatus): boolean | undefined {
  const { assignment, state } = status;
  if (!endedOpenRound(state, assignment) || !isAssignedByBunny(assignment)) return undefined;
  if (!inReviewPhase(status)) return undefined;
  if (status.verdictReviewing === true) return true;
  return status.reviewing === true && !status.awaitingConclusion && !status.reportPending;
}

const WRAP_UP_DECISIONS = new Set([
  'none',
  'user_requested',
  'unresolved_choice',
  'permission_boundary',
  'contextual_follow_up',
]);

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function isBlockingWrapUp(wrapUp: AssignmentWrapUp | undefined): wrapUp is AssignmentWrapUp {
  if (!wrapUp) return false;
  if (wrapUp.blocked !== undefined) return wrapUp.blocked;
  return wrapUp.decision !== undefined && wrapUp.decision !== 'none';
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeWrapUpActionItem(item: unknown): AssignmentWrapUpAction | undefined {
  const obj = parseJsonObject(item);
  const kind = obj?.['kind'];
  if (!obj || (kind !== 'reply' && kind !== 'app_action')) return undefined;
  const label = readTrimmedString(obj['label']);
  const action = readTrimmedString(obj['action']);
  const payload = readTrimmedString(obj['payload']);
  const recommended = typeof obj['recommended'] === 'boolean' ? obj['recommended'] : undefined;
  return {
    kind,
    ...(label ? { label } : {}),
    ...(action ? { action } : {}),
    ...(payload ? { payload } : {}),
    ...(recommended !== undefined ? { recommended } : {}),
  };
}

function normalizeWrapUpActions(value: unknown): AssignmentWrapUpAction[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const actions = value
    .map(normalizeWrapUpActionItem)
    .filter((item): item is AssignmentWrapUpAction => item !== undefined);
  return actions.length > 0 ? actions : undefined;
}

const WRAP_UP_DETAIL_KEYS = [
  'suppressed',
  'waiting_for_user',
  'recap',
  'ask',
  'decision',
  'blocked',
] as const;

function unwrapWrapUpSource(obj: Record<string, unknown>): Record<string, unknown> {
  const details = parseJsonObject(obj['details']);
  if (!details) return obj;
  if (details['kind'] === 'wrap_up' || details['kind'] === 'miniapp_suggestion') return details;
  return WRAP_UP_DETAIL_KEYS.some((key) => key in details) ? details : obj;
}

function readWrapUpBlocked(source: Record<string, unknown>): boolean | undefined {
  if (typeof source['blocked'] === 'boolean') return source['blocked'];
  if (typeof source['waiting_for_user'] === 'boolean') return source['waiting_for_user'];
  return undefined;
}

function readWrapUpDecision(source: Record<string, unknown>): AssignmentWrapUp['decision'] {
  const raw = readTrimmedString(source['decision']);
  return raw && WRAP_UP_DECISIONS.has(raw) ? (raw as AssignmentWrapUp['decision']) : undefined;
}

function isNonBlockingWrapUpSource(source: Record<string, unknown>): boolean {
  return (
    source['suppressed'] === true ||
    source['kind'] === 'miniapp_suggestion' ||
    'items' in source ||
    'questions' in source
  );
}

export function normalizeWrapUpObject(raw: unknown): AssignmentWrapUp | undefined {
  const obj = parseJsonObject(raw);
  if (!obj) return undefined;
  const source = unwrapWrapUpSource(obj);
  if (isNonBlockingWrapUpSource(source)) return { blocked: false };
  const recap = readTrimmedString(source['recap']);
  const ask = readTrimmedString(source['ask']);
  const decision = readWrapUpDecision(source);
  const blocked = readWrapUpBlocked(source);
  const actions = normalizeWrapUpActions(source['actions']);
  const result: AssignmentWrapUp = {
    ...(recap ? { recap } : {}),
    ...(ask ? { ask } : {}),
    ...(decision ? { decision } : {}),
    ...(blocked !== undefined ? { blocked } : {}),
    ...(actions ? { actions } : {}),
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

function readWrapUpCall(raw: unknown): AssignmentWrapUp | undefined {
  const call = parseJsonObject(raw);
  const name = call?.['tool_name'] ?? call?.['toolName'];
  if (!call || name !== 'wrap_up') return undefined;
  const status = call['tool_call_status'] ?? call['toolCallStatus'];
  if (status !== undefined && status !== 2) return undefined;
  return (
    normalizeWrapUpObject(call['tool_call_result_data'] ?? call['toolCallResultData']) ??
    normalizeWrapUpObject(call['tool_call_args'] ?? call['toolCallArgs'])
  );
}

function readMessageWrapUp(msg: Record<string, unknown>): AssignmentWrapUp | undefined {
  if (msg['role'] === 'toolResult' && (msg['toolName'] ?? msg['tool_name']) === 'wrap_up') {
    const parsed = normalizeWrapUpObject(msg['details'] ?? msg);
    if (parsed) return parsed;
  }
  const calls = msg['tool_calls'] ?? msg['toolCalls'];
  if (!Array.isArray(calls)) return undefined;
  for (let j = calls.length - 1; j >= 0; j -= 1) {
    const parsed = readWrapUpCall(calls[j]);
    if (parsed) return parsed;
  }
  return undefined;
}

export function readTurnWrapUp(messages: readonly unknown[]): AssignmentWrapUp | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = parseJsonObject(messages[i]);
    const parsed = msg ? readMessageWrapUp(msg) : undefined;
    if (parsed) return parsed;
  }
  return undefined;
}

type StatusReportChecks = {
  awaiting(sessionId: string): boolean;
  reviewing(sessionId: string): boolean;
};

function reportPendingField(
  reports: StatusReportChecks | undefined,
  sessionId: string,
  state: AssignmentStatus['state'],
  assignment: SessionAssignment | undefined,
): { reportPending?: true } {
  const failedBunnyRound =
    state === 'failed' && isAssignedByBunny(assignment) && !assignment.pendingStart;
  if (assignment?.completion || (state !== 'completed' && !failedBunnyRound)) return {};
  return reports?.awaiting(sessionId) ? { reportPending: true } : {};
}

function reviewingField(
  reports: StatusReportChecks | undefined,
  sessionId: string,
  state: AssignmentStatus['state'],
  assignment: SessionAssignment | undefined,
): { reviewing?: true } {
  if (!endedOpenRound(state, assignment)) return {};
  if (state === 'completed' && (assignment.review || assignment.reviewError)) {
    return assignment.review ? { reviewing: true } : {};
  }
  return reports?.reviewing(sessionId) ? { reviewing: true } : {};
}

export async function projectAssignmentStatus(input: {
  readonly session: SessionRecord;
  readonly assignment: SessionAssignment | undefined;
  readonly rawStatus: Awaited<ReturnType<AssignmentOptions['facts']['status']>>;
  readonly remoteFields: Pick<
    AssignmentStatus,
    | 'projectName'
    | 'executorRuntimeId'
    | 'host'
    | 'connectionState'
    | 'gitBranch'
    | 'gitAheadCount'
    | 'gitDirtyCount'
  >;
  readonly worklines: AssignmentOptions['worklines'];
  readonly assets: AssignmentOptions['assets'];
  readonly activity?: {
    current(sessionId: string): Promise<AssignmentActivity | undefined>;
    stallReason(sessionId: string): string | undefined;
    stalledAtMs?(sessionId: string): number | undefined;
  };
  readonly reports?: StatusReportChecks;
  readonly nowMs: number;
}): Promise<AssignmentStatus> {
  const { session, assignment, rawStatus, remoteFields, activity, reports, nowMs } = input;
  const { activityQuestionCount, ...status } = rawStatus;
  const activeRunning = !assignment?.pendingStart && status.state === 'running';
  const stalledInfo =
    activeRunning && !(activityQuestionCount ?? status.pendingQuestionCount)
      ? stalled(activity?.stallReason(session.sessionId), activity?.stalledAtMs?.(session.sessionId))
      : {};
  const phaseOverlay = overlayAssignmentPhase({
    sessionStatus: session.status,
    nowMs,
    existing: status.phaseDetail,
    pendingStart: Boolean(assignment?.pendingStart),
    ...stalledInfo,
  });
  return {
    ...status,
    session,
    ...(assignment ? { assignment } : {}),
    worklineId: input.worklines.sessionSpace(session.sessionId),
    artifactCount: await deliverableCount(
      input.assets,
      session.sessionId,
      assignment,
      session.workspaceDir,
    ),
    ...remoteFields,
    ...(assignment?.pendingStart ? { state: 'queued' as const } : {}),
    ...reviewFailed(status.state, assignment),
    ...reportPendingField(reports, session.sessionId, status.state, assignment),
    ...reviewingField(reports, session.sessionId, status.state, assignment),
    ...verdictStatus(assignment),
    ...(activeRunning
      ? { activity: await activity?.current(session.sessionId), ...stalledInfo }
      : {}),
    ...phaseOverlay,
  };
}

export function isTurnSuperseded(
  expectedTurnId: string | undefined,
  observedTurnId: string | undefined,
): boolean {
  return (
    expectedTurnId !== undefined &&
    observedTurnId !== undefined &&
    observedTurnId !== expectedTurnId
  );
}

interface QuestionnaireLookupPort {
  get?(query: { agentName: string; requestId: string }): Promise<unknown>;
  getPending(query: {
    agentName: string;
    sessionId: string;
    excludeSkipped?: boolean;
  }): Promise<unknown>;
}

export async function isQuestionnaireRequestStillWaiting(
  questionnaires: QuestionnaireLookupPort,
  query: {
    readonly requestId: string;
    readonly sessionId: string;
    readonly agentName: string;
  },
): Promise<boolean> {
  if (questionnaires.get) {
    const record = (await questionnaires.get({
      agentName: query.agentName,
      requestId: query.requestId,
    })) as { sessionId?: string; status?: string; dismissedAt?: number | null } | null | undefined;
    return isPendingQuestionnaireRecord(record, query.sessionId);
  }
  const pending = (await questionnaires.getPending({
    agentName: query.agentName,
    sessionId: query.sessionId,
    excludeSkipped: true,
  })) as { requestId?: string; id?: string } | null | undefined;
  if (!pending) return false;
  const pendingId = pending.requestId ?? pending.id;
  return pendingId === undefined || pendingId === query.requestId;
}

function isPendingQuestionnaireRecord(
  record: { sessionId?: string; status?: string; dismissedAt?: number | null } | null | undefined,
  expectedSessionId: string,
): boolean {
  if (!record) return false;
  if (record.sessionId && record.sessionId !== expectedSessionId) return false;
  if (record.status !== undefined && record.status !== 'pending') return false;
  return typeof record.dismissedAt !== 'number';
}
