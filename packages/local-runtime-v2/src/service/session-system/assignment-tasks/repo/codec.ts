import type {
  bunnyAssignmentTaskEvents as assignmentTaskEvents,
  bunnyAssignmentTasks as assignmentTasks,
} from '../../../../infra/db/schema/bunny-store.js';
import { taskExecutor } from '../../../../infra/db/bunny-task-executor.js';
import type {
  AssignmentCompletionReason,
  AssignmentOriginChannel,
  AssignmentRestartRetries,
  AssignmentReviewError,
  AssignmentDispatchState,
  AssignmentReviewRetries,
  SessionAssignment,
} from './contract.js';
import {
  REVIEW_STOPPED,
  REVIEW_STOPPED_EN,
  VERDICT_REVIEW_GAVE_UP_STOPPED_EN,
  VERDICT_REVIEW_GAVE_UP_STOPPED_ZH,
} from '../../../coordinator-text/index.js';
import {
  readVerdictFacts,
  verdictFactsOf,
  type AssignmentVerdictFacts,
} from './verdict-storage.js';

export type AssignmentTaskRow = typeof assignmentTasks.$inferSelect;
type AssignmentTaskInsert = typeof assignmentTasks.$inferInsert;
export type AssignmentTaskEventRow = typeof assignmentTaskEvents.$inferSelect;

const VIA = ['create', 'send'] as const;
const DISPATCH_STATES: ReadonlySet<string> = new Set([
  'queued',
  'dispatching',
  'dispatched',
  'dispatch_failed',
  'close_pending',
]);

function readDispatchState(value: string | null): AssignmentDispatchState | null {
  if (!value || !DISPATCH_STATES.has(value)) return null;
  return value as AssignmentDispatchState;
}
const COMPLETION_STATES = ['completed', 'cancelled', 'taken_over'] as const;
const COMPLETION_ACTORS = ['assigner', 'user'] as const;
const COMPLETION_REASONS: readonly AssignmentCompletionReason[] = [
  'review_passed',
  'user_marked',
  'user_round',
  'cancelled',
  'taken_over',
  'stalled',
];

/** Spent redelivery of one report; written by review finishes. */
export const REVIEW_REDELIVERED = 'review.redelivered';
/** Replaces the retry budget wholesale: `{ reviewRetries: {...} | null }`. */
export const REVIEW_RETRIES_SET = 'review.retries_set';
/** Replaces the task facts the table has no column for, wholesale: `{ details: {...} }`. */
export const TASK_DETAILS_SET = 'task.details_set';
/** Events the projection folds next to the task row, in sequence order. */
export const PROJECTED_EVENT_TYPES = [
  REVIEW_REDELIVERED,
  REVIEW_RETRIES_SET,
  TASK_DETAILS_SET,
] as const;

/** Task facts kept in the event log instead of columns. */
export interface ProjectedTaskFacts {
  readonly reviewRetries?: AssignmentReviewRetries;
  readonly details?: AssignmentTaskDetails;
}

/**
 * What `task.details_set` carries: the closure's reason, delivered files and
 * successor, and a review that gave up.
 */
export interface AssignmentTaskDetails extends AssignmentVerdictFacts {
  readonly completionReason?: AssignmentCompletionReason;
  readonly completionAutomatic?: true;
  readonly completionReReviewed?: true;
  readonly completionArtifacts?: string[];
  readonly executorTurn?: NonNullable<SessionAssignment['completion']>['executorTurn'];
  /** Present (possibly empty) once the closure recorded artifact roles. */
  readonly completionDeliverables?: string[];
  readonly completionEvidence?: string[];
  readonly completionDeliverablesNamed?: true;
  readonly successorSessionId?: string;
  readonly reviewError?: AssignmentReviewError;
  readonly steeredReviewRetries?: AssignmentReviewRetries;
  readonly restartRetries?: AssignmentRestartRetries;
  readonly pendingStartMode?: 'continuation';
}

export function assignmentTaskId(sessionId: string): string {
  return `tsk_${sessionId}`;
}

export function decodeAssignmentTask(
  row: AssignmentTaskRow,
  facts: ProjectedTaskFacts = {},
): SessionAssignment {
  const where = `Assignment task ${row.taskId}`;
  return {
    assignerSessionId: row.assignerSessionId,
    assignerAgentName: row.assignerAgentName,
    reportBack: row.reportBack,
    assignedAt: row.assignedAtMs,
    via: requireMember(row.via, VIA, `${where}.via`),
    depth: row.depth,
    ...(row.executorKind === taskExecutor.external
      ? {
          external: {
            pluginId: required(row.executorPluginId, `${where}.executor_plugin_id`),
            label: required(row.executorLabel, `${where}.executor_label`),
          },
        }
      : {}),
    ...present('goal', row.goal),
    ...present('doneWhen', row.doneWhen),
    ...present('userWords', row.userWords),
    ...present('originChannel', readOriginChannel(row.originChannel)),
    ...present('review', decodeReview(row, where)),
    ...present('completion', decodeCompletion(row, where, facts.details)),
    ...present('pendingStart', decodePendingStart(row, where, facts.details)),
    ...present('requestId', row.requestId),
    ...present('requestAssignerSessionId', row.requestAssignerSessionId),
    ...present('lastReportedKey', row.lastReportedKey),
    ...present(
      'executorRuntimeId',
      row.executorRuntimeId && row.executorRuntimeId !== 'local' ? row.executorRuntimeId : null,
    ),
    ...present('executorId', row.executorId),
    ...present('dispatchState', readDispatchState(row.dispatchState)),
    ...present('executorViewJson', row.executorViewJson),
    ...present('pendingRemoteDispatchJson', row.pendingRemoteDispatchJson),
    ...present('reviewRetries', facts.reviewRetries),
    ...present('steeredReviewRetries', facts.details?.steeredReviewRetries),
    ...present('restartRetries', facts.details?.restartRetries),
    ...present('reviewError', facts.details?.reviewError),
    ...present('assignerWasRoot', row.assignerWasRoot),
    ...present('reviewTask', facts.details?.reviewTask),
    ...present('verdict', facts.details?.verdict),
    ...present('verdictClaim', facts.details?.verdictClaim),
    ...present('verdictGateReleased', facts.details?.verdictGateReleased),
    ...present('reviewOf', facts.details?.reviewOf),
  };
}

/** An optional projection key, omitted rather than set to null or undefined. */
function present<K extends keyof SessionAssignment>(
  key: K,
  value: SessionAssignment[K] | null | undefined,
): Partial<Pick<SessionAssignment, K>> {
  return value === null || value === undefined
    ? {}
    : ({ [key]: value } as Partial<Pick<SessionAssignment, K>>);
}

function decodeReview(row: AssignmentTaskRow, where: string): SessionAssignment['review'] {
  if (row.reviewSessionId === null) return undefined;
  return {
    sessionId: row.reviewSessionId,
    turnId: required(row.reviewTurnId, `${where}.review_turn_id`),
    reportKey: required(row.reviewReportKey, `${where}.review_report_key`),
    summary: row.reviewSummary ?? '',
  };
}

function decodeCompletion(
  row: AssignmentTaskRow,
  where: string,
  details: AssignmentTaskDetails | undefined,
): SessionAssignment['completion'] {
  if (row.completionState === null) return undefined;
  return {
    state: requireMember(row.completionState, COMPLETION_STATES, `${where}.completion_state`),
    by: requireMember(
      required(row.completionBy, `${where}.completion_by`),
      COMPLETION_ACTORS,
      `${where}.completion_by`,
    ),
    at: required(row.completionAtMs, `${where}.completion_at_ms`),
    ...(details?.executorTurn ? { executorTurn: details.executorTurn } : {}),
    ...(details?.completionReason ? { reason: details.completionReason } : {}),
    ...(details?.completionAutomatic ? { automatic: true as const } : {}),
    ...(details?.completionReReviewed ? { reReviewed: true as const } : {}),
    ...(row.completionSummary === null ? {} : { summary: row.completionSummary }),
    ...(details?.completionArtifacts ? { artifacts: [...details.completionArtifacts] } : {}),
    ...(details ? completionRoles(details) : {}),
    ...(details?.successorSessionId ? { successorSessionId: details.successorSessionId } : {}),
  };
}

/** The artifact roles a closure recorded; absent lists mean it recorded none (older data). */
function completionRoles(details: AssignmentTaskDetails) {
  return {
    ...(details.completionDeliverables
      ? { deliverables: [...details.completionDeliverables] }
      : {}),
    ...(details.completionEvidence ? { evidence: [...details.completionEvidence] } : {}),
    ...(details.completionDeliverablesNamed ? { deliverablesNamed: true as const } : {}),
  };
}

function decodePendingStart(
  row: AssignmentTaskRow,
  where: string,
  details?: AssignmentTaskDetails,
): SessionAssignment['pendingStart'] {
  const external = row.executorKind === taskExecutor.external;
  const content = external ? row.externalStart?.content : row.pendingStartContent;
  if (content == null) return undefined;
  const attachments = readPaths(
    external ? row.externalStart?.attachments : row.pendingStartAttachments,
  );
  return {
    ...(external
      ? { dispatchId: required(row.pendingDispatchId, `${where}.pending_dispatch_id`) }
      : {}),
    content,
    queuedAt: required(
      external ? (row.externalStart?.queuedAt ?? null) : row.pendingStartQueuedAtMs,
      `${where}.pending_start_queued_at_ms`,
    ),
    ...(details?.pendingStartMode === 'continuation' ? { mode: 'continuation' as const } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

/** A stored path list; anything that is not a list of non-empty paths reads as none. */
function readPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
}

type AssignmentColumns = Omit<
  AssignmentTaskInsert,
  'taskId' | 'sessionId' | 'revision' | 'createdAtMs' | 'updatedAtMs'
>;

/** Columns owned by a projection; identity, revision and timestamps are added by the writer. */
export function encodeAssignmentTask(assignment: SessionAssignment): AssignmentColumns {
  validateAssignment(assignment);
  return {
    assignerSessionId: assignment.assignerSessionId,
    assignerAgentName: assignment.assignerAgentName,
    assignerWasRoot: assignment.assignerWasRoot ?? null,
    via: assignment.via,
    depth: assignment.depth,
    reportBack: assignment.reportBack,
    assignedAtMs: assignment.assignedAt,
    ...encodeExecutor(assignment),
    goal: assignment.goal ?? null,
    doneWhen: assignment.doneWhen ? [...assignment.doneWhen] : null,
    userWords: assignment.userWords ?? null,
    originChannel: assignment.originChannel ? originChannelColumn(assignment.originChannel) : null,
    requestId: assignment.requestId ?? null,
    requestAssignerSessionId: assignment.requestAssignerSessionId ?? null,
    lastReportedKey: assignment.lastReportedKey ?? null,
    ...encodeRemoteColumns(assignment),
    ...encodeGroups(assignment),
  };
}

/** Grouped facts are stored whole or not at all, matching the table checks. */
function encodeRemoteColumns(assignment: SessionAssignment) {
  return {
    executorRuntimeId: assignment.executorRuntimeId ?? 'local',
    executorId: assignment.executorId ?? null,
    dispatchState: assignment.dispatchState ?? null,
    executorViewJson: assignment.executorViewJson ?? null,
    pendingRemoteDispatchJson: assignment.pendingRemoteDispatchJson ?? null,
  };
}

function encodeExecutor(assignment: SessionAssignment) {
  const pending = assignment.external ? assignment.pendingStart : undefined;
  if (pending && !pending.dispatchId) throw new Error('External task requires a dispatch id');
  return {
    executorKind: assignment.external ? taskExecutor.external : taskExecutor.builtIn,
    executorPluginId: assignment.external?.pluginId ?? null,
    executorLabel: assignment.external?.label ?? null,
    pendingDispatchId: pending?.dispatchId ?? null,
    externalStart: pending
      ? { content: pending.content, queuedAt: pending.queuedAt, attachments: pending.attachments }
      : null,
  } as const;
}

function encodeGroups({ external, pendingStart: start, completion, review }: SessionAssignment) {
  const pendingStart = external ? undefined : start;
  return {
    pendingStartContent: pendingStart?.content ?? null,
    pendingStartQueuedAtMs: pendingStart?.queuedAt ?? null,
    pendingStartAttachments: pendingStart?.attachments?.length
      ? [...pendingStart.attachments]
      : null,
    ...encodeCompletion(completion),
    reviewSessionId: review?.sessionId ?? null,
    reviewTurnId: review?.turnId ?? null,
    reviewReportKey: review?.reportKey ?? null,
    reviewSummary: review?.summary ?? null,
  };
}

function encodeCompletion(completion: SessionAssignment['completion']) {
  return {
    completionState: completion?.state ?? null,
    completionBy: completion?.by ?? null,
    completionAtMs: completion?.at ?? null,
    completionSummary: completion?.summary ?? null,
  };
}

/**
 * Folds the projected events in sequence order. A redelivery sets the budget
 * spent on its report; a wholesale set (restore, reassignment, a finished
 * review) replaces or clears it. The latest details event holds the details.
 */
export function projectTaskFacts(
  events: readonly Pick<AssignmentTaskEventRow, 'type' | 'payload'>[],
): ProjectedTaskFacts {
  let reviewRetries: AssignmentReviewRetries | undefined;
  let details: AssignmentTaskDetails | undefined;
  for (const event of events) {
    if (event.type === REVIEW_REDELIVERED) {
      const reportKey = event.payload.reportKey;
      const attempt = event.payload.attempt;
      reviewRetries =
        typeof reportKey === 'string' && isCount(attempt)
          ? { reportKey, count: attempt }
          : undefined;
    } else if (event.type === REVIEW_RETRIES_SET) {
      reviewRetries = readRetries(event.payload.reviewRetries);
    } else if (event.type === TASK_DETAILS_SET) {
      details = readDetails(event.payload.details);
    }
  }
  return {
    ...(reviewRetries ? { reviewRetries } : {}),
    ...(details ? { details } : {}),
  };
}

/** The facts of `assignment` that `task.details_set` stores. */
export function taskDetails(assignment: SessionAssignment | undefined): AssignmentTaskDetails {
  const reason = assignment?.completion?.reason;
  const automatic = assignment?.completion?.automatic;
  const reReviewed = assignment?.completion?.reReviewed;
  const artifacts = assignment?.completion?.artifacts;
  const successor = assignment?.completion?.successorSessionId;
  const reviewError = assignment?.reviewError;
  return {
    ...(reason ? { completionReason: reason } : {}),
    ...(automatic ? { completionAutomatic: true as const } : {}),
    ...(reReviewed ? { completionReReviewed: true as const } : {}),
    ...(artifacts?.length ? { completionArtifacts: [...artifacts] } : {}),
    ...(assignment?.completion?.executorTurn
      ? { executorTurn: assignment.completion.executorTurn }
      : {}),
    ...roleDetails(assignment?.completion),
    ...(successor ? { successorSessionId: successor } : {}),
    ...(reviewError
      ? {
          reviewError: {
            reportKey: reviewError.reportKey,
            reason: reviewError.reason,
            at: reviewError.at,
            ...(reviewError.stopped ? { stopped: true as const } : {}),
            ...(reviewError.deliveryUnverified ? { deliveryUnverified: true as const } : {}),
          },
        }
      : {}),
    ...retryAndStartDetails(assignment),
    ...verdictFactsOf(assignment),
  };
}

function retryAndStartDetails(assignment: SessionAssignment | undefined) {
  const steered = assignment?.steeredReviewRetries;
  const restart = assignment?.restartRetries;
  const mode = assignment?.pendingStart?.mode;
  return {
    ...(steered
      ? { steeredReviewRetries: { reportKey: steered.reportKey, count: steered.count } }
      : {}),
    ...(restart
      ? { restartRetries: { assignedAt: restart.assignedAt, count: restart.count } }
      : {}),
    ...(mode === 'continuation' ? { pendingStartMode: 'continuation' as const } : {}),
  };
}

function roleDetails(completion: SessionAssignment['completion']) {
  return {
    ...(completion?.deliverables ? { completionDeliverables: [...completion.deliverables] } : {}),
    ...(completion?.evidence ? { completionEvidence: [...completion.evidence] } : {}),
    ...(completion?.deliverablesNamed ? { completionDeliverablesNamed: true as const } : {}),
  };
}

/** Details are always built by {@link taskDetails}, so equal facts serialize the same. */
export function sameTaskDetails(
  left: AssignmentTaskDetails,
  right: AssignmentTaskDetails,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function readDetails(value: unknown): AssignmentTaskDetails | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const reason: unknown = Reflect.get(value, 'completionReason');
  const automatic: unknown = Reflect.get(value, 'completionAutomatic');
  const reReviewed: unknown = Reflect.get(value, 'completionReReviewed');
  const artifacts = readArtifacts(Reflect.get(value, 'completionArtifacts'));
  const successor: unknown = Reflect.get(value, 'successorSessionId');
  const reviewError: unknown = Reflect.get(value, 'reviewError');
  return {
    ...(reason === undefined
      ? {}
      : {
          completionReason: requireMember(
            String(reason),
            COMPLETION_REASONS,
            'task.details_set.completionReason',
          ),
        }),
    ...(automatic === true ? { completionAutomatic: true as const } : {}),
    ...(reReviewed === true ? { completionReReviewed: true as const } : {}),
    ...(artifacts?.length ? { completionArtifacts: artifacts } : {}),
    ...readExecutorTurn(Reflect.get(value, 'executorTurn')),
    ...readRoleDetails(value),
    ...(typeof successor === 'string' && successor ? { successorSessionId: successor } : {}),
    ...(reviewError === undefined ? {} : { reviewError: readReviewError(reviewError) }),
    ...readRestartDetails(value),
    ...readVerdictFacts(value),
  };
}

function readRestartDetails(value: object) {
  const steeredReviewRetries = readRetries(Reflect.get(value, 'steeredReviewRetries'));
  const restartRetries: unknown = Reflect.get(value, 'restartRetries');
  const pendingStartMode: unknown = Reflect.get(value, 'pendingStartMode');
  return {
    ...(steeredReviewRetries ? { steeredReviewRetries } : {}),
    ...(restartRetries === undefined ? {} : { restartRetries: readRestartRetries(restartRetries) }),
    ...(pendingStartMode === 'continuation' ? { pendingStartMode: 'continuation' as const } : {}),
  };
}

function readExecutorTurn(value: unknown) {
  if (!value || typeof value !== 'object') return {};
  const at: unknown = Reflect.get(value, 'at');
  const id: unknown = Reflect.get(value, 'id');
  return isCount(at)
    ? { executorTurn: { at, ...(typeof id === 'string' && id ? { id } : {}) } }
    : {};
}

function readRoleDetails(value: object) {
  const deliverables = readRolePaths(value, 'completionDeliverables');
  const evidence = readRolePaths(value, 'completionEvidence');
  const named: unknown = Reflect.get(value, 'completionDeliverablesNamed');
  return {
    ...(deliverables ? { completionDeliverables: deliverables } : {}),
    ...(evidence ? { completionEvidence: evidence } : {}),
    ...(named === true ? { completionDeliverablesNamed: true as const } : {}),
  };
}

/** A role list may be empty (the closure named none), unlike the artifacts list. */
function readRolePaths(
  value: object,
  key: 'completionDeliverables' | 'completionEvidence',
): string[] | undefined {
  const list: unknown = Reflect.get(value, key);
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || !item))
    throw new Error(`task.details_set.${key} is malformed`);
  return list as string[];
}

function readArtifacts(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item))
    throw new Error('task.details_set.completionArtifacts is malformed');
  return value as string[];
}

function readRestartRetries(value: unknown): AssignmentRestartRetries {
  const field = (key: string): unknown =>
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  const assignedAt = field('assignedAt');
  const count = field('count');
  if (
    typeof assignedAt !== 'number' ||
    !Number.isFinite(assignedAt) ||
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 0
  )
    throw new Error('task.details_set.restartRetries is malformed');
  return { assignedAt, count };
}

function readReviewError(value: unknown): AssignmentReviewError {
  const field = (key: string): unknown =>
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  const reportKey = field('reportKey');
  const reason = field('reason');
  const at = field('at');
  const stopped = field('stopped');
  if (typeof reportKey !== 'string' || typeof reason !== 'string' || typeof at !== 'number')
    throw new Error('task.details_set.reviewError is malformed');
  return {
    reportKey,
    reason,
    at,
    ...(stopped === true || stoppedHeadline(reason) ? { stopped: true as const } : {}),
    ...(field('deliveryUnverified') === true ? { deliveryUnverified: true as const } : {}),
  };
}

/**
 * Whether a stored give-up reason is one the user stopped, for records written before the
 * `stopped` fact existed.
 *
 * Both give-up paths used to write only a reason, and both led it with their own stopped headline:
 * the report path with `REVIEW_STOPPED`, the verdict path with `VERDICT_REVIEW_GAVE_UP.stopped`. A
 * record like that reads back today with no `stopped`, which is exactly the fact the conclusion
 * path needs to refuse concluding a task the user deliberately stopped checking — so an upgraded
 * runtime would let Bunny close it on its own reading. Reading the headline back here keeps every
 * reader of a stored reason agreeing with what the user was told on the card.
 *
 * Only the first line is read, and only as a prefix: the headline is followed on that same line by
 * the way out, and a diagnostic detail may follow on a line of its own. No other give-up headline
 * starts with either string, so a review that merely failed is never mistaken for a stopped one.
 */
function stoppedHeadline(reason: string): boolean {
  const headline = reason.split('\n', 1)[0] ?? '';
  return (
    headline.startsWith(REVIEW_STOPPED) ||
    headline.startsWith(REVIEW_STOPPED_EN) ||
    headline.startsWith(VERDICT_REVIEW_GAVE_UP_STOPPED_ZH) ||
    headline.startsWith(VERDICT_REVIEW_GAVE_UP_STOPPED_EN)
  );
}

export function sameReviewRetries(
  left: AssignmentReviewRetries | undefined,
  right: AssignmentReviewRetries | undefined,
): boolean {
  return left?.reportKey === right?.reportKey && left?.count === right?.count;
}

function readRetries(value: unknown): AssignmentReviewRetries | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const reportKey = Reflect.get(value, 'reportKey');
  const count = Reflect.get(value, 'count');
  return typeof reportKey === 'string' && isCount(count) ? { reportKey, count } : undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const ORIGIN_REQUIRED = ['platform', 'clientName', 'chatId', 'chatType'] as const;

/**
 * Keeps only address fields, so nothing else a caller put on the object (such
 * as a WeChat context token) reaches the column.
 */
export function originChannelColumn(origin: AssignmentOriginChannel): AssignmentOriginChannel {
  return {
    platform: origin.platform,
    clientName: origin.clientName,
    chatId: origin.chatId,
    chatType: origin.chatType,
    ...presentText('senderId', origin.senderId),
    ...presentText('threadId', origin.threadId),
    ...presentText('sourceMessageId', origin.sourceMessageId),
  };
}

function presentText<K extends 'senderId' | 'threadId' | 'sourceMessageId'>(
  key: K,
  value: unknown,
): Partial<Record<K, string>> {
  if (typeof value !== 'string' || !value.trim()) return {};
  const field: Partial<Record<K, string>> = {};
  field[key] = value;
  return field;
}

/** A malformed or partial address reads as none: the task just stays on the desktop. */
export function readOriginChannel(value: unknown): AssignmentOriginChannel | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  for (const key of ORIGIN_REQUIRED) {
    const field: unknown = Reflect.get(value, key);
    if (typeof field !== 'string' || !field.trim()) return undefined;
  }
  return originChannelColumn(value as AssignmentOriginChannel);
}

function validateOriginChannel(origin: AssignmentOriginChannel | undefined): void {
  if (
    origin &&
    ORIGIN_REQUIRED.some((key) => {
      const field: unknown = origin[key];
      return typeof field !== 'string' || !field.trim();
    })
  )
    throw new Error('assignment.originChannel must name platform, client, chat and chat type');
}

function validateAssignment(assignment: SessionAssignment): void {
  requireMember(assignment.via, VIA, 'assignment.via');
  // Only Bunny assigns, and its tasks never assign further: every task is one level deep.
  if (assignment.depth !== 1) throw new Error('assignment.depth must be 1');
  if (!assignment.assignerSessionId.trim() || !assignment.assignerAgentName.trim())
    throw new Error('assignment assigner must not be empty');
  if (!Number.isSafeInteger(assignment.assignedAt))
    throw new Error('assignment.assignedAt must be a safe integer');
  if (assignment.doneWhen?.some((item) => typeof item !== 'string' || !item.trim()))
    throw new Error('assignment.doneWhen must contain non-empty strings');
  validateOriginChannel(assignment.originChannel);
  if (
    assignment.pendingStart?.attachments?.some((item) => typeof item !== 'string' || !item.trim())
  )
    throw new Error('pendingStart.attachments must contain non-empty paths');
  if (assignment.completion) validateCompletion(assignment.completion);
}

function validateCompletion(completion: NonNullable<SessionAssignment['completion']>): void {
  requireMember(completion.state, COMPLETION_STATES, 'completion.state');
  requireMember(completion.by, COMPLETION_ACTORS, 'completion.by');
  if (completion.reason !== undefined)
    requireMember(completion.reason, COMPLETION_REASONS, 'completion.reason');
  for (const key of ['artifacts', 'deliverables', 'evidence'] as const)
    if (completion[key]?.some((item) => typeof item !== 'string' || !item.trim()))
      throw new Error(`completion.${key} must contain non-empty paths`);
}

function requireMember<T extends string>(value: string, allowed: readonly T[], field: string): T {
  if (!(allowed as readonly string[]).includes(value))
    throw new Error(`${field} has unsupported value ${value}`);
  return value as T;
}

function required<T>(value: T | null, field: string): T {
  if (value === null) throw new Error(`${field} is missing`);
  return value;
}
