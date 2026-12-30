import type { TurnSafetyWithdrawal } from '@mavis/harness';
import { collectMessageAssetItems, isHttpUrl } from '@mavis/shared/asset-markup';
import type {
  AssignmentExecutionView,
  AssignmentExecutorEvent,
  SessionMessageView,
} from '@mavis/protocol/local';

import {
  EMPTY_TASK_ROUND_OUTPUT_DETAIL,
  resolveAbnormalTaskRoundFailureReason,
} from '../../coordinator-text/index.js';
import { readErrorCode, type PeerRuntimeRegistry } from '../../peer-runtime/index.js';
import {
  isRemoteAssignment,
  type AssignmentTaskRepository,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import type {
  AssignmentAsset,
  AssignmentOptions,
  AssignmentReportState,
  AssignmentState,
  FinishedBackgroundTask,
} from '../contracts.js';

export async function readRecordedAbnormalRoundDetail(
  tasks: Partial<Pick<AssignmentTaskRepository, 'listEvents'>>,
  sessionId: string,
  turnId: string | undefined,
): Promise<string | undefined> {
  if (!turnId || !tasks.listEvents) return undefined;
  try {
    const events = await tasks.listEvents({
      sessionId,
      types: ['task.round_ended'],
    });
    for (let idx = events.length - 1; idx >= 0; idx -= 1) {
      const ev = events[idx]!;
      if (ev.payload['turnId'] !== turnId) continue;
      if (ev.payload['state'] === 'failed' && ev.payload['errorKind'] === 'empty_output') {
        return EMPTY_TASK_ROUND_OUTPUT_DETAIL;
      }
      return undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function normalizeRemoteSessionStatus(raw: string | undefined): SessionRecord['status'] {
  return raw === 'started' ||
    raw === 'idle' ||
    raw === 'error' ||
    raw === 'aborted' ||
    raw === 'interrupted'
    ? raw
    : 'idle';
}

type SyntheticRemoteViewInput = {
  readonly sessionStatus?: string;
  readonly agentName?: string;
  readonly workspaceDir?: string;
  readonly title?: string;
  readonly archived?: boolean;
  readonly runLocation?: string;
  readonly projectDir?: string;
  readonly turnEndedAt?: number;
  readonly turnStartedAt?: number;
};

function buildSyntheticRunLocation(
  assignment: SessionAssignment,
  view: SyntheticRemoteViewInput | undefined,
): Pick<SessionRecord, 'runLocation'> {
  if (view?.runLocation !== 'new-worktree' && view?.runLocation !== 'existing-worktree') {
    return {};
  }
  return {
    runLocation: {
      mode: view.runLocation,
      parentRepoDir: view.projectDir ?? view.workspaceDir ?? '',
      resolvedDir: view.workspaceDir ?? '',
      createdAt: assignment.assignedAt,
    },
  };
}

export function toSyntheticSessionRecord(
  sessionId: string,
  assignment: SessionAssignment,
  view: SyntheticRemoteViewInput | undefined,
): SessionRecord {
  const status = normalizeRemoteSessionStatus(view?.sessionStatus);
  return {
    sessionId,
    agentName: view?.agentName ?? 'mavis',
    runtime: 'pi-agent',
    workspaceDir: view?.workspaceDir ?? '',
    title: view?.title ?? assignment.goal ?? '',
    sessionKind: 'conversation',
    sessionType: 'branch',
    parentSessionId: null,
    archived: view?.archived === true,
    status,
    isDefaultWorkspace: false,
    ...buildSyntheticRunLocation(assignment, view),
    createdAtMs: assignment.assignedAt,
    updatedAtMs: view?.turnEndedAt ?? view?.turnStartedAt ?? assignment.assignedAt,
  };
}

export interface RemoteTurnOutcomeInput {
  readonly activeTurnId?: string;
  readonly isEarlierOutcome: boolean;
  readonly state: string | undefined;
  readonly turnId: string | undefined;
  readonly endedAt: number;
  readonly detail?: string;
  readonly safetyWithdrawal?: TurnSafetyWithdrawal;
}

function buildLastCompletedTurn(
  state: 'completed' | 'failed' | 'stopped',
  input: RemoteTurnOutcomeInput,
) {
  if (!input.turnId) return undefined;
  return {
    turnId: input.turnId,
    state,
    endedAt: input.endedAt,
    ...(input.detail ? { detail: input.detail } : {}),
    ...(input.safetyWithdrawal ? { safetyWithdrawal: input.safetyWithdrawal } : {}),
  };
}

export function isExecutorIdentityMismatch(
  expected: string | undefined,
  actual: string | undefined,
): boolean {
  return Boolean(expected && actual && expected !== actual);
}

export function shouldDeferMissingRemoteSnapshot(
  view: { readonly sessionStatus?: string; readonly closed?: boolean },
  fallback?: { readonly archived?: boolean; readonly gapIsolatedAt?: number },
  gapProtected = false,
): boolean {
  return (
    gapProtected &&
    view.sessionStatus === 'missing' &&
    !view.closed &&
    fallback?.archived !== true &&
    fallback?.gapIsolatedAt === undefined
  );
}

export function computeRemoteTurnOutcome(input: RemoteTurnOutcomeInput): {
  readonly state?: string;
  readonly error?: string | undefined;
  readonly sessionStatus?: string;
  readonly activeTurnId?: undefined;
  readonly unconfirmedTurnStartAt?: undefined;
  readonly turnEndedAt?: number;
  readonly lastCompletedTurn?: ReturnType<typeof buildLastCompletedTurn>;
  readonly pendingPermissionCount?: number;
  readonly pendingQuestionCount?: number;
  readonly questionEvents?: undefined;
  readonly permissionEvents?: undefined;
  readonly gapIsolatedAt?: undefined;
} {
  if (input.activeTurnId && input.turnId && input.activeTurnId !== input.turnId) return {};
  if (!input.state || input.isEarlierOutcome) return {};
  const isTerminal =
    input.state === 'completed' || input.state === 'failed' || input.state === 'stopped';
  const terminalPatch = isTerminal
    ? {
        sessionStatus: 'idle',
        activeTurnId: undefined,
        unconfirmedTurnStartAt: undefined,
        turnEndedAt: input.endedAt,
        lastCompletedTurn: buildLastCompletedTurn(input.state, input),
      }
    : {};
  return {
    state: input.state,
    error: input.detail,
    ...terminalPatch,
    pendingPermissionCount: 0,
    pendingQuestionCount: 0,
    questionEvents: undefined,
    permissionEvents: undefined,
    gapIsolatedAt: undefined,
  };
}

type MessageClient = Pick<Awaited<ReturnType<PeerRuntimeRegistry['client']>>, 'getMessages'>;

export function deliveredFiles(message: SessionMessageView): AssignmentAsset[] {
  if (message.role !== 'assistant' || !message.msgContent) return [];
  const content = message.msgContent;
  const declared = collectMessageAssetItems(content, {
    includeDeclaredLinks: true,
    includeStandaloneMedia: false,
  });
  const paths = new Set(declared.map((item: any) => item.path));
  return collectMessageAssetItems(content, { includeDeclaredLinks: true })
    .filter((item: any) => paths.has(item.path) || item.role || isHttpUrl(item.path))
    .map(({ path, role }) => (role ? { path, role } : { path }));
}

function snapshotMatches(message: SessionMessageView, view: AssignmentExecutionView) {
  if (!message.turnId) return false;
  if (message.timestamp === undefined) return true;
  const at = Number(message.timestamp);
  return (
    (view.turnStartedAt === undefined || at >= Number(view.turnStartedAt)) &&
    (view.turnEndedAt === undefined || at <= Number(view.turnEndedAt))
  );
}

async function* messagePages(client: MessageClient, sessionId: string) {
  const cursors = new Set<string>();
  let before: string | undefined;
  for (;;) {
    const page = await client.getMessages({ id: sessionId, limit: 50, before });
    yield page.messages ?? [];
    if (!page.hasMore && !page.nextCursor) return;
    if (!page.nextCursor || cursors.has(page.nextCursor)) throw new Error('Invalid message cursor');
    const nextCursor: string = page.nextCursor;
    before = nextCursor;
    cursors.add(nextCursor);
  }
}

export async function readTurnMessages(
  client: MessageClient,
  sessionId: string,
  target: string | AssignmentExecutionView,
) {
  const history: SessionMessageView[] = [];
  for await (const messages of messagePages(client, sessionId)) {
    if (!target) return messages;
    const matches = messages.filter((message: any) =>
      typeof target === 'string'
        ? (message.turnId ?? Reflect.get(message, 'turn_id')) === target
        : snapshotMatches(message, target),
    );
    history.unshift(...matches);
    // 页内按时间正序排列。命中页首时，前一页还可能有同一轮的消息。
    if (history.length && (!matches.length || matches[0] !== messages[0])) break;
  }
  // 快照没有轮次 ID。时间范围内有多轮时保留待恢复状态，不能猜测或提交空报告。
  if (typeof target !== 'string' && new Set(history.map((msg: any) => msg.turnId)).size !== 1) return [];
  return history;
}

export interface RemoteTurnFinishRef {
  readonly turnId: string;
  readonly endedAt: number;
  readonly hadEndedView?: boolean;
}

type RemoteTurnOrderView = {
  readonly activeTurnId?: string;
  readonly sessionStatus?: string;
  readonly state?: string;
  readonly turnStartedAt?: number;
  readonly turnAcceptedAtFloor?: number;
  readonly turnEndedAt?: number;
  readonly previousTurnEndedAt?: number;
  readonly gapIsolatedAt?: number;
  readonly pendingPermissionCount?: number;
  readonly pendingQuestionCount?: number;
  readonly lastCompletedTurn?: {
    readonly turnId: string;
    readonly endedAt: number;
  };
};

export function isEarlierOutcome(current: RemoteTurnOrderView, end: number): boolean {
  return (
    end < Math.max(current.turnAcceptedAtFloor ?? 0, current.turnEndedAt ?? 0) ||
    (current.previousTurnEndedAt !== undefined && end <= current.previousTurnEndedAt)
  );
}

function snapshotBlockedByGapIsolation(
  start: number,
  end: number,
  current: RemoteTurnOrderView,
): boolean {
  if (current.gapIsolatedAt === undefined) return false;
  const floor = Math.max(
    current.turnEndedAt ?? 0,
    current.turnAcceptedAtFloor ?? 0,
    current.turnStartedAt ?? 0,
  );
  return (start > 0 ? start : end) <= floor;
}

function isStartBeforeKnownEnd(start: number, current: RemoteTurnOrderView): boolean {
  const knownEnd = Math.max(current.turnEndedAt ?? 0, current.previousTurnEndedAt ?? 0);
  return start > 0 && start < knownEnd;
}

export function snapshotIsOlder(
  view: AssignmentExecutionView,
  current?: RemoteTurnOrderView,
): boolean {
  if (!current) return false;
  const start = Number(view.turnStartedAt ?? 0);
  if (start > 0 && start < (current.turnAcceptedAtFloor ?? 0)) return true;
  const end = Number(view.turnEndedAt ?? 0);
  if (snapshotBlockedByGapIsolation(start, end, current)) return true;
  return end > 0 ? isEarlierOutcome(current, end) : isStartBeforeKnownEnd(start, current);
}

export function isSnapshotConfirmedByGapIsolation(
  view: AssignmentExecutionView,
  current?: RemoteTurnOrderView,
): boolean {
  if (!current || current.gapIsolatedAt === undefined) return false;
  if (view.sessionStatus === 'missing') return true;
  const start = Number(view.turnStartedAt ?? 0);
  const end = Number(view.turnEndedAt ?? 0);
  return snapshotBlockedByGapIsolation(start, end, current);
}

function hasConcurrentRestartInView(
  current: RemoteTurnOrderView,
  previous?: RemoteTurnOrderView,
): boolean {
  if (previous === undefined || current === previous) return false;
  return current.sessionStatus === 'started' && previous.sessionStatus !== 'started';
}

function isNewerTurnInView(
  current: RemoteTurnOrderView,
  finish: RemoteTurnFinishRef,
  previous?: RemoteTurnOrderView,
): boolean {
  if (current.activeTurnId && current.activeTurnId !== finish.turnId) return true;
  if (finish.hadEndedView && current.turnEndedAt === undefined) return true;
  if (hasConcurrentRestartInView(current, previous)) return true;
  if (current.turnAcceptedAtFloor !== undefined && current.turnAcceptedAtFloor > finish.endedAt) {
    return true;
  }
  if (current.turnEndedAt !== undefined || current.turnStartedAt === undefined) return false;
  return current.turnStartedAt > finish.endedAt;
}

function isSameTurnTerminalSnapshot(
  current: RemoteTurnOrderView,
  finish: RemoteTurnFinishRef,
): boolean {
  const last = current.lastCompletedTurn;
  if (last) return last.turnId === finish.turnId;
  return current.turnStartedAt !== undefined && current.turnStartedAt <= finish.endedAt;
}

function hasLaterCompletionInView(
  current: RemoteTurnOrderView,
  finish: RemoteTurnFinishRef,
): boolean {
  const last = current.lastCompletedTurn;
  if (last && last.turnId !== finish.turnId && last.endedAt >= finish.endedAt) return true;
  if (current.previousTurnEndedAt !== undefined && current.previousTurnEndedAt >= finish.endedAt) {
    return true;
  }
  return Boolean(
    current.turnEndedAt !== undefined &&
      current.turnEndedAt > finish.endedAt &&
      !isSameTurnTerminalSnapshot(current, finish),
  );
}

function hasNewerPendingInteraction(
  current: RemoteTurnOrderView,
  previous?: RemoteTurnOrderView,
): boolean {
  if (previous === undefined || current === previous) return false;
  const waiting =
    (current.pendingPermissionCount ?? 0) > 0 ||
    (current.pendingQuestionCount ?? 0) > 0 ||
    current.state === 'waiting_approval' ||
    current.state === 'waiting_answer';
  return waiting && current.turnEndedAt === undefined;
}

export function isRemoteTurnFinishSuperseded(
  current: RemoteTurnOrderView | undefined,
  finish: RemoteTurnFinishRef,
  previous?: RemoteTurnOrderView,
): boolean {
  if (!current || current.sessionStatus === 'missing') return false;
  return (
    isNewerTurnInView(current, finish, previous) ||
    hasLaterCompletionInView(current, finish) ||
    hasNewerPendingInteraction(current, previous)
  );
}

function validOutputRef(output: FinishedBackgroundTask['outputRef']): boolean {
  return (
    output === undefined ||
    (output !== null &&
      typeof output === 'object' &&
      (output.uri === undefined || typeof output.uri === 'string'))
  );
}

function hasValidBackgroundDetails(task: Partial<FinishedBackgroundTask>): boolean {
  return (
    (task.description === undefined || typeof task.description === 'string') &&
    (task.endedAt === undefined || typeof task.endedAt === 'number') &&
    validOutputRef(task.outputRef) &&
    (task.metadata === undefined || (task.metadata && typeof task.metadata === 'object'))
  );
}

export function isFinishedBackgroundTask(value: unknown): value is FinishedBackgroundTask {
  if (!value || typeof value !== 'object') return false;
  const task = value as Partial<FinishedBackgroundTask>;
  return (
    typeof task.taskId === 'string' &&
    typeof task.kind === 'string' &&
    typeof task.status === 'string' &&
    hasValidBackgroundDetails(task)
  );
}

export function readAssetRoles(value: unknown): AssignmentAsset[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((asset: unknown) => {
    if (!asset || typeof asset !== 'object') return [];
    const path = Reflect.get(asset, 'path');
    const role = Reflect.get(asset, 'role');
    if (typeof path !== 'string' || (role !== 'deliverable' && role !== 'evidence')) return [];
    return [{ path, role }];
  });
}

const PERMANENT_TASK_READ_ERROR_CODES = new Set([
  'SESSION_NOT_FOUND',
  'MESSAGE_DATA_CORRUPT',
  'data-corrupt',
  'DATA_CORRUPT',
]);
const PERMANENT_TASK_READ_ERROR_RE =
  /Invalid message cursor|MESSAGE_DATA_CORRUPT|Display message row is corrupt|data[-_ ]corrupt|SESSION_NOT_FOUND|session not found/i;

export function isPermanentTaskReadError(error: unknown): boolean {
  if (!error) return false;
  const code = readErrorCode(error);
  if (code && PERMANENT_TASK_READ_ERROR_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return PERMANENT_TASK_READ_ERROR_RE.test(message);
}

export function eventDedupeKey(
  executorId: string,
  event: Pick<AssignmentExecutorEvent, 'sessionId' | 'turnId' | 'kind' | 'seq'>,
): string {
  return `${executorId}|${(event.sessionId ?? "")}|${event.turnId ?? ''}|${event.kind}|${String(event.seq)}`;
}

export function parsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function toReportState(raw: unknown): AssignmentReportState {
  if (raw === 'failed' || raw === 'stopped') return raw;
  return 'completed';
}

export function toTerminalTurnState(state: string): 'completed' | 'failed' | 'stopped' {
  if (state === 'failed') return 'failed';
  if (state === 'stopped') return 'stopped';
  return 'completed';
}

function resolveRemoteErrorMessage(
  view: { readonly error?: string } | undefined,
  abnormalDetail: string | undefined,
): string | undefined {
  const rawError = view?.error ?? abnormalDetail;
  if (!rawError) return undefined;
  return resolveAbnormalTaskRoundFailureReason(rawError) ?? rawError;
}

function optionalRemoteTurnBounds(
  view: { readonly turnStartedAt?: number; readonly turnEndedAt?: number } | undefined,
): { readonly turnStartedAt?: number; readonly turnEndedAt?: number } {
  return {
    ...(view?.turnStartedAt !== undefined ? { turnStartedAt: view.turnStartedAt } : {}),
    ...(view?.turnEndedAt !== undefined ? { turnEndedAt: view.turnEndedAt } : {}),
  };
}

const VALID_REMOTE_STATES: ReadonlySet<string> = new Set<AssignmentState>([
  'queued',
  'running',
  'waiting_approval',
  'waiting_answer',
  'completed',
  'failed',
  'stopped',
  'review_failed',
]);

export function resolveRemoteState(
  view: { readonly state: string } | undefined,
  assignment: SessionAssignment | undefined,
): AssignmentState {
  if (assignment?.dispatchState === 'dispatch_failed') return 'failed';
  if (assignment?.dispatchState === 'queued') return 'queued';
  if (assignment?.dispatchState === 'dispatching') return 'running';
  if (view && VALID_REMOTE_STATES.has(view.state)) return view.state as AssignmentState;
  return 'running';
}

function resolveWaitingDetail(
  view: { readonly identityChanged?: boolean; readonly waitingDetail?: string } | undefined,
  assignment: SessionAssignment | undefined,
): string | undefined {
  if (view?.identityChanged) return '开发机已更换';
  if (assignment?.dispatchState === 'dispatching') return '派单确认中';
  if (view?.waitingDetail) return view.waitingDetail;
  return undefined;
}

export function isOpenExecution(view: { closed: boolean; archived: boolean }): boolean {
  return !view.closed && !view.archived;
}

export function isInteractionEvent(event: AssignmentExecutorEvent): boolean {
  return event.kind === 'needs_user' || event.kind === 'needs_user_cleared';
}

function acceptsClosedTaskEvent(
  completion: NonNullable<SessionAssignment['completion']>,
  event: AssignmentExecutorEvent,
): boolean {
  if (isInteractionEvent(event)) return false;
  if (event.kind !== 'turn_started') return true;
  return (
    completion.state === 'completed' &&
    (!event.turnId || event.turnId !== completion.executorTurn?.id)
  );
}

export function ownsEvent(
  assignment: SessionAssignment | undefined,
  runtimeId: string,
  executorId: string,
  event: AssignmentExecutorEvent,
): boolean {
  if (!assignment || !isRemoteAssignment(assignment)) return false;
  if (assignment.completion && !acceptsClosedTaskEvent(assignment.completion, event)) return false;
  return assignment.executorId
    ? assignment.executorId === executorId
    : assignment.executorRuntimeId === runtimeId;
}

export function pageProgress(input: {
  readonly blocked: boolean;
  readonly count: number;
  readonly cursor: number;
  readonly lastSeq: number;
  readonly batchLimit: number;
}): 'deferred' | 'more' | 'done' {
  if (input.blocked) return 'deferred';
  if (input.count >= input.batchLimit) return 'more';
  if (input.cursor >= input.lastSeq) return 'done';
  return input.count === 0 ? 'deferred' : 'more';
}

interface PendingFinish<TSignal = { readonly state: string }> {
  readonly signal: TSignal;
  readonly endedAt: number;
}

export interface PendingSession<TSignal = { readonly state: string }> {
  readonly finishes: PendingFinish<TSignal>[];
  start?: { event: AssignmentExecutorEvent; previousEnd: number };
}

export type PendingSessions<TSignal = { readonly state: string }> = Map<string, PendingSession<TSignal>>;

export function pendingFor<TSignal>(
  pending: PendingSessions<TSignal>,
  sessionId: string,
): PendingSession<TSignal> {
  const entry = pending.get(sessionId) ?? { finishes: [] };
  pending.set(sessionId, entry);
  return entry;
}

export function confirmsFinish(
  view: { readonly turnEndedAt?: number; readonly turnStartedAt?: number; readonly state?: string } | undefined,
  finish: { readonly endedAt: number; readonly signal: { readonly state: string } },
  previousEnd?: number,
): boolean {
  if (view?.turnEndedAt === undefined || view.state !== finish.signal.state) return false;
  if (previousEnd !== undefined && view.turnEndedAt <= previousEnd) return false;
  return view.turnStartedAt === undefined
    ? view.turnEndedAt === finish.endedAt
    : view.turnStartedAt <= finish.endedAt;
}

export function hasUnconfirmedStart(
  pendingSessions: ReadonlyMap<string, { readonly start?: unknown }>,
  confirmed: ReadonlySet<string> | undefined,
): boolean {
  for (const [id, entry] of pendingSessions) {
    if (entry.start && !confirmed?.has(id)) return true;
  }
  return false;
}

export function pullPageCursor(
  events: readonly AssignmentExecutorEvent[],
  page: { readonly gap?: boolean; readonly lastSeq: bigint | number },
  cursor: number,
): number {
  // Older executors report the end of the queue in lastSeq. Use that watermark only
  // for a reconciled gap with no retained events, never to skip over a full page.
  const pageEnd = events.at(-1)?.seq ?? (page.gap ? page.lastSeq : cursor);
  return Math.max(cursor, Number(pageEnd));
}

function resolveGapGuardEndedAt(
  view: AssignmentExecutionView,
  expectedView: RemoteTurnOrderView | undefined,
): number {
  const candidates = [
    view.turnEndedAt,
    view.turnStartedAt,
    expectedView?.turnEndedAt,
    expectedView?.turnAcceptedAtFloor,
    expectedView?.turnStartedAt,
  ];
  return Number(candidates.find((value) => value !== undefined) ?? 0);
}

export function buildGapOutcomeGuard(
  view: AssignmentExecutionView,
  expectedView: RemoteTurnOrderView | undefined,
): { readonly expectedTurn?: RemoteTurnFinishRef; readonly failureKey: string } {
  const turnId = expectedView?.lastCompletedTurn?.turnId ?? expectedView?.activeTurnId ?? '';
  const hasBounds = view.turnStartedAt !== undefined || view.turnEndedAt !== undefined;
  if (!hasBounds) {
    return { failureKey: `gap:${turnId || '0:0'}` };
  }
  const fallbackEndedAt = resolveGapGuardEndedAt(view, expectedView);
  const expectedTurn: RemoteTurnFinishRef = {
    turnId,
    endedAt: Number(fallbackEndedAt),
    hadEndedView: expectedView?.turnEndedAt !== undefined,
  };
  return {
    expectedTurn,
    failureKey: `gap:${view.turnStartedAt ?? 0}:${view.turnEndedAt ?? 0}`,
  };
}

export function incrementGapFailureCount(
  counts: Map<string, Map<string, number>>,
  sessionId: string,
  key: string,
): { readonly perKey: Map<string, number>; readonly failures: number } {
  let perKey = counts.get(sessionId);
  if (!perKey) counts.set(sessionId, (perKey = new Map()));
  if (key.startsWith('gap:')) {
    for (const existing of [...perKey.keys()]) {
      if (existing.startsWith('gap:') && existing !== key) perKey.delete(existing);
    }
  }
  return { perKey, failures: (perKey.get(key) ?? 0) + 1 };
}

export interface QuestionEvent {
  readonly id: string;
  readonly atMs: number;
}

export interface CachedRemoteExecutionView {
  readonly agentName?: string;
  readonly projectDir?: string;
  readonly userStartedTurnId?: string;
  readonly sessionId: string;
  readonly sessionStatus: string;
  readonly archived: boolean;
  readonly title: string;
  readonly workspaceDir: string;
  readonly state: string;
  readonly pendingPermissionCount: number;
  readonly pendingQuestionCount: number;
  /** Only unclosed asks observed in the event stream, never inferred from a snapshot. */
  readonly questionEvents?: readonly QuestionEvent[];
  readonly permissionEvents?: readonly QuestionEvent[];
  readonly clearedRequests?: readonly string[];
  readonly waitingDetail?: string;
  readonly turnStartedAt?: number;
  /** Only ingress times are comparable to snapshot starts. Legacy events carry publication time alone. */
  readonly turnAcceptedAtFloor?: number;
  readonly activeTurnId?: string;
  /** 无入库时间或轮次身份的开始事件，不能区分换轮与同轮补充输入。 */
  readonly unconfirmedTurnStartAt?: number;
  readonly pendingInteractionSplit?: boolean;
  /** 旧端开始事件不含入库时间。保留上一轮结束边界，避免迟到的终态释放当前轮的槽位。 */
  readonly previousTurnEndedAt?: number;
  readonly turnEndedAt?: number;
  /** Coordinator local timestamp when this task was isolated after bounded gap failures (never mixed with executor clock). */
  readonly gapIsolatedAt?: number;
  /** The latest terminal event received from the executor. A polled view has no turn ID. */
  readonly lastCompletedTurn?: {
    readonly turnId: string;
    readonly state: 'completed' | 'failed' | 'stopped';
    readonly endedAt: number;
    readonly detail?: string;
    readonly safetyWithdrawal?: TurnSafetyWithdrawal;
  };
  readonly error?: string;
  readonly runningBackgroundTask: boolean;
  readonly closed: boolean;
  readonly host?: string;
  readonly projectName?: string;
  readonly runLocation?: string;
  readonly identityChanged?: boolean;
  readonly gitBranch?: string;
  readonly gitAheadCount?: number;
  readonly gitDirtyCount?: number;
  readonly deliveredAssetPaths?: readonly string[];
  readonly assetPathsByTurnId?: Readonly<Record<string, readonly string[]>>;
  readonly assetRoles?: readonly AssignmentAsset[];
  readonly assetRolesByTurnId?: Readonly<Record<string, readonly AssignmentAsset[]>>;
}

export function latestCompletedTurn(
  view: AssignmentExecutionView | CachedRemoteExecutionView,
  completed: CachedRemoteExecutionView['lastCompletedTurn'],
) {
  if (!completed || view.turnEndedAt === undefined) return undefined;
  // Both times come from the executor. The start of a later turn invalidates the old ID.
  const startedAt = view.turnStartedAt === undefined ? undefined : Number(view.turnStartedAt);
  const sameRound =
    startedAt === undefined
      ? Number(view.turnEndedAt) === completed.endedAt
      : startedAt <= completed.endedAt;
  return sameRound ? completed : undefined;
}

export function optionalViewExtras(view: AssignmentExecutionView | CachedRemoteExecutionView) {
  return {
    ...(view.waitingDetail ? { waitingDetail: view.waitingDetail } : {}),
    ...(view.turnStartedAt !== undefined
      ? {
          turnStartedAt: Number(view.turnStartedAt),
          turnAcceptedAtFloor: Number(view.turnStartedAt),
        }
      : {}),
    ...(view.turnEndedAt !== undefined ? { turnEndedAt: Number(view.turnEndedAt) } : {}),
    ...(view.error ? { error: view.error } : {}),
    ...(view.gitBranch ? { gitBranch: view.gitBranch } : {}),
    ...(view.gitAheadCount !== undefined ? { gitAheadCount: Number(view.gitAheadCount) } : {}),
    ...(view.gitDirtyCount !== undefined ? { gitDirtyCount: Number(view.gitDirtyCount) } : {}),
  };
}

export function toStatusFacts(
  view: CachedRemoteExecutionView | undefined,
  assignment: SessionAssignment | undefined,
  abnormalDetail?: string,
): Awaited<ReturnType<AssignmentOptions['facts']['status']>> {
  const rawState = resolveRemoteState(view, assignment);
  const state = abnormalDetail && rawState === 'completed' ? 'failed' : rawState;
  const waitingDetail = resolveWaitingDetail(view, assignment);
  const errorMessage = resolveRemoteErrorMessage(view, abnormalDetail);
  return {
    state,
    pendingPermissionCount: view?.pendingPermissionCount ?? 0,
    pendingQuestionCount: view?.pendingQuestionCount ?? 0,
    ...(waitingDetail ? { waitingDetail } : {}),
    ...optionalRemoteTurnBounds(view),
    ...(errorMessage ? { errorMessage } : {}),
  };
}
