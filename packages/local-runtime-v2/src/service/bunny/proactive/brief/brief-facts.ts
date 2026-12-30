import { parseTurnSafetyWithdrawal } from '@mavis/harness';
import { and, asc, desc, eq, inArray, ne } from 'drizzle-orm';
import { readBunnyProactiveBriefState, type BunnyDb } from '../../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../../infra/db/client.js';
import {
  bunnyAssignmentTaskEvents,
  bunnyAssignmentTasks,
  bunnySpaceSessions,
} from '../../../../infra/db/schema/bunny-store.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
import { turnIngress } from '../../../../infra/db/schema/turn.js';
import {
  formatSafetyWithdrawalDetail,
  resolveAbnormalTaskRoundFailureReason,
  resolveContentSafetyWithdrawalReason,
  TASK_ERROR_REASON,
} from '../../../coordinator-text/index.js';
import { revalidateProactiveCandidateForBrief } from './brief-suggestion-runtime.js';
import {
  extractQuestionTextFromRequestJson,
  isMainQuestionnaireOutlivedBySpace,
  queryLivePendingQuestionnaireRows,
} from './brief-pending-questionnaires.js';
import {
  findSessionAncestor,
  spaceContextSections,
  spaceContextTaskExcerpt,
} from '../../../session-system/index.js';
import { readActiveGlobalOpenQuestions } from '../../../working-state/index.js';
import { BUNNY_AGENT_NAME } from '../../contracts.js';
import { BRIEF_MAX_LOOKBACK_MS, resolveIdleBriefTiming } from './idle-timing.js';
import {
  collectDailyWindowMessages,
  collectIdleUnreadMessages,
  finiteNonNegativeMs,
  type BriefConfluenceRollbackSnapshot,
} from './brief-messages.js';
import {
  MAX_PROACTIVE_CONTEXT_EXCERPT_CHARS,
  toProactiveBriefSuggestionView,
  type ProactiveActiveBlocker,
  type ProactiveBriefData,
  type ProactiveBriefKind,
  type ProactiveBriefSuggestionView,
  type ProactiveDailyBriefData,
  type ProactiveDailyContextExcerpt,
  type ProactiveDailyWindowTaskItem,
  type ProactiveIdleBriefData,
  type ProactiveIdleCompletedTaskItem,
  type ProactiveRunningTaskItem,
  type ProactiveBriefSpaceView,
} from './brief-payload.js';
import {
  buildExistingAutomationIndex,
  type ExistingAutomationIndex,
  type ProactiveScanCronEntry,
} from '../scan-candidates.js';
import {
  canShowProactiveSuggestionNow,
  expireStaleProactiveCandidates,
  readActiveProactiveCandidate,
  type ProactiveSuggestionRecord,
} from '../suggestion-ledger.js';

export { BRIEF_MAX_LOOKBACK_MS } from './idle-timing.js';

const OPEN_QUESTION_HEADING_RE = /^(?:待定问题|待答问题|Open\s+Questions?)$/iu;
const EMPTY_LINE_PLACEHOLDER_RE =
  /^(?:无|暂无|没有|无待定问题|none|n\/a|nil|empty|-|—|\(none\))\.?$/iu;

export interface PendingTurnBriefAttachment {
  readonly kind: ProactiveBriefKind;
  readonly mergedWithUserInput: boolean;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly inboxSeq?: number;
  readonly rollbackOnFailure?: BriefConfluenceRollbackSnapshot;
  /** Inbox rows this Turn holds (merged into a user Turn or delivered standalone), and the cursors its success commits. */
  readonly heldMerge?: HeldMergedBriefs;
}

export interface HeldMergedBriefs {
  readonly seqs: readonly number[];
  readonly lastBriefAtMs: number;
  readonly lastDailyBriefAtMs?: number;
}

interface MainSessionTaskRow {
  readonly task: typeof bunnyAssignmentTasks.$inferSelect;
  readonly session: typeof sessions.$inferSelect | undefined;
  readonly spaceId: string | null;
}

interface PendingPermissionView {
  readonly requestId?: string;
  readonly sessionId: string;
  readonly toolName?: string;
  readonly reason?: string;
}

export interface LiveTaskStatusSnapshot {
  readonly sessionId: string;
  readonly title?: string;
  readonly state: string;
  readonly errorMessage?: string;
  readonly waitingDetail?: string;
  readonly turnStartedAt?: number;
}

export interface BriefFactsContext {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly listActiveSpaces: () => readonly ProactiveBriefSpaceView[];
  readonly deletedSpaceIds: () => ReadonlySet<string>;
  readonly listPendingPermissions?: () => Promise<readonly PendingPermissionView[]>;
  readonly readLiveTaskStates?: () => Promise<ReadonlyMap<string, LiveTaskStatusSnapshot>>;
  readonly readPendingInteractionSessionIds?: () => Promise<ReadonlySet<string>>;
  readonly formatTaskFailureReason?: (error: string) => string;
  readonly canMoveTask?: (input: {
    readonly sessionId: string;
    readonly fromSpaceId: string;
    readonly targetSpaceId: string;
  }) => boolean;
  /** Schedules Bunny owns, and installed skills: a pooled cron / skill suggestion they cover is dropped. */
  readonly listBunnyCrons?: () => readonly ProactiveScanCronEntry[];
  readonly listInstalledSkills?: () => Promise<readonly string[]>;
}

function extractSpaceOpenQuestionsText(summary: string): string {
  if (!summary?.trim()) return '';
  const parts: string[] = [];
  for (const section of spaceContextSections(summary)) {
    const heading = section.heading.replace(/^#+\s*/u, '').trim();
    if (!OPEN_QUESTION_HEADING_RE.test(heading)) continue;
    const realLines = section.body
      .split('\n')
      .map((rawLine) => ({
        raw: rawLine,
        cleaned: rawLine.replace(/^[-*•\d.)\s]+/u, '').trim(),
      }))
      .filter(({ cleaned }) => cleaned.length > 0 && !EMPTY_LINE_PLACEHOLDER_RE.test(cleaned))
      .map(({ raw }) => raw.trimEnd());
    if (realLines.length > 0) parts.push(realLines.join('\n').trim());
  }
  return parts.join('\n\n').trim();
}

export function hasNonEmptySpaceOpenQuestions(summary: string): boolean {
  return extractSpaceOpenQuestionsText(summary).length > 0;
}

interface RemoteInteractionEventSnippet {
  readonly id?: string;
  readonly atMs?: number;
}

interface ParsedRemoteExecutorView {
  readonly title?: string;
  readonly state?: string;
  readonly sessionStatus?: string;
  readonly error?: string;
  readonly waitingDetail?: string;
  readonly turnStartedAt?: number;
  readonly turnEndedAt?: number;
  readonly questionEvents?: readonly RemoteInteractionEventSnippet[];
  readonly permissionEvents?: readonly RemoteInteractionEventSnippet[];
}

function parseRemoteInteractionSnippets(raw: unknown): RemoteInteractionEventSnippet[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const id = pickStringField(item, 'id')?.trim() || pickStringField(item, 'requestId')?.trim();
      return {
        ...(id ? { id } : {}),
        ...(typeof item['atMs'] === 'number' ? { atMs: item['atMs'] } : {}),
      };
    });
}

function pickStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

function pickNumberField(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key];
  return typeof val === 'number' ? val : undefined;
}

function parseRemoteExecutorView(
  rawJson: string | null | undefined,
): ParsedRemoteExecutorView | undefined {
  if (!rawJson?.trim()) return undefined;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return {
      title: pickStringField(parsed, 'title'),
      state: pickStringField(parsed, 'state'),
      sessionStatus: pickStringField(parsed, 'sessionStatus'),
      error: pickStringField(parsed, 'error'),
      waitingDetail: pickStringField(parsed, 'waitingDetail'),
      turnStartedAt: pickNumberField(parsed, 'turnStartedAt'),
      turnEndedAt: pickNumberField(parsed, 'turnEndedAt'),
      questionEvents: parseRemoteInteractionSnippets(parsed['questionEvents']),
      permissionEvents: parseRemoteInteractionSnippets(parsed['permissionEvents']),
    };
  } catch {
    return undefined;
  }
}

function resolveTaskTitle(
  row: MainSessionTaskRow,
  live: LiveTaskStatusSnapshot | undefined,
): string {
  const remote = parseRemoteExecutorView(row.task.executorViewJson);
  return (
    live?.title?.trim() ||
    row.session?.title?.trim() ||
    remote?.title?.trim() ||
    row.task.goal?.trim() ||
    row.task.sessionId
  );
}

function listMainSessionTaskRows(
  ctx: Pick<BriefFactsContext, 'db' | 'bunnyDb'>,
  mainSessionId: string,
  deletedSpaces: ReadonlySet<string>,
): MainSessionTaskRow[] {
  const tasks = ctx.bunnyDb
    .select()
    .from(bunnyAssignmentTasks)
    .where(eq(bunnyAssignmentTasks.assignerSessionId, mainSessionId))
    .all();
  if (tasks.length === 0) return [];
  const taskSessionIds = tasks.map((t) => t.sessionId);
  const spaceLinks = ctx.bunnyDb
    .select({
      sessionId: bunnySpaceSessions.sessionId,
      spaceId: bunnySpaceSessions.spaceId,
    })
    .from(bunnySpaceSessions)
    .where(inArray(bunnySpaceSessions.sessionId, taskSessionIds))
    .all();
  const spaceMap = new Map(spaceLinks.map((row) => [row.sessionId, row.spaceId]));
  const activeTasks = tasks.filter((row) => {
    const sp = spaceMap.get(row.sessionId);
    return !sp || !deletedSpaces.has(sp);
  });
  if (activeTasks.length === 0) return [];
  const sessionList = ctx.db
    .select()
    .from(sessions)
    .where(
      inArray(
        sessions.sessionId,
        activeTasks.map((t) => t.sessionId),
      ),
    )
    .all();
  const sessionMap = new Map(sessionList.map((s) => [s.sessionId, s]));
  return activeTasks.map((task) => ({
    task,
    session: sessionMap.get(task.sessionId),
    spaceId: spaceMap.get(task.sessionId) ?? null,
  }));
}

export function listCompletedTasksForMainSession(
  ctx: Pick<BriefFactsContext, 'db' | 'bunnyDb'>,
  mainSessionId: string,
  windowRange: { readonly startMs: number; readonly endMs: number },
  deletedSpaces: ReadonlySet<string>,
): ProactiveIdleCompletedTaskItem[] {
  const out: ProactiveIdleCompletedTaskItem[] = [];
  for (const row of listMainSessionTaskRows(ctx, mainSessionId, deletedSpaces)) {
    const { task, spaceId } = row;
    if (task.completionState !== 'completed' || task.completionAtMs === null) continue;
    if (task.completionAtMs < windowRange.startMs || task.completionAtMs > windowRange.endMs) {
      continue;
    }
    out.push({
      sessionId: task.sessionId,
      title: resolveTaskTitle(row, undefined),
      spaceId,
      completionSummary: task.completionSummary?.trim() || '',
    });
  }
  return out;
}

function readLatestRoundEventFailure(bunnyDb: BunnyDb, taskId: string): string | undefined {
  const latestRoundEvent = bunnyDb
    .select({ payload: bunnyAssignmentTaskEvents.payload })
    .from(bunnyAssignmentTaskEvents)
    .where(
      and(
        eq(bunnyAssignmentTaskEvents.taskId, taskId),
        eq(bunnyAssignmentTaskEvents.type, 'task.round_ended'),
      ),
    )
    .orderBy(asc(bunnyAssignmentTaskEvents.seq))
    .all()
    .at(-1);
  if (latestRoundEvent?.payload?.['state'] !== 'failed') return undefined;
  const errorKind = latestRoundEvent.payload['errorKind'];
  if (errorKind === 'empty_output') return TASK_ERROR_REASON.emptyOutput;
  if (errorKind === 'safety_withdrawal') return resolveContentSafetyWithdrawalReason();
  if (errorKind === 'network') return TASK_ERROR_REASON.network;
  return 'Latest task round failed';
}

const IN_FLIGHT_INGRESS_STATUSES = new Set(['accepted']);

function formatBriefTaskFailure(
  ctx: Pick<BriefFactsContext, 'formatTaskFailureReason'>,
  raw: string | undefined,
  fallback: string,
): string {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (ctx.formatTaskFailureReason) return ctx.formatTaskFailureReason(trimmed) || fallback;
  return resolveAbnormalTaskRoundFailureReason(trimmed) ?? fallback;
}

function extractSafetyWithdrawalDetailFromJson(rawMetadataJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(rawMetadataJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const sw = parseTurnSafetyWithdrawal(
      (parsed as Readonly<Record<string, unknown>>)['safetyWithdrawal'],
    );
    if (!sw) return undefined;
    const detail = formatSafetyWithdrawalDetail(sw);
    return resolveAbnormalTaskRoundFailureReason(detail) ?? detail;
  } catch {
    return undefined;
  }
}

function readLatestTurnIngressFailure(db: AppDb, sessionId: string): string | undefined {
  const latestTurn = db
    .select({
      status: turnIngress.status,
      inputMetadataJson: turnIngress.inputMetadataJson,
    })
    .from(turnIngress)
    .where(and(eq(turnIngress.sessionId, sessionId), ne(turnIngress.busyReason, 'compaction')))
    .orderBy(desc(turnIngress.acceptedAtMs))
    .limit(1)
    .get();
  if (!latestTurn || IN_FLIGHT_INGRESS_STATUSES.has(latestTurn.status)) return undefined;
  if (latestTurn.status === 'failed') return 'Latest task round failed';
  return extractSafetyWithdrawalDetailFromJson(latestTurn.inputMetadataJson);
}

function resolveViewTaskFailureVerdict(
  ctx: Pick<BriefFactsContext, 'formatTaskFailureReason'>,
  remoteView: ParsedRemoteExecutorView | undefined,
  live: LiveTaskStatusSnapshot | undefined,
): { readonly settled: boolean; readonly failure?: string } {
  if (live) {
    if (live.state === 'failed' || live.state === 'review_failed') {
      return {
        settled: true,
        failure: formatBriefTaskFailure(ctx, live.errorMessage, 'Task round failed'),
      };
    }
    return { settled: live.state !== 'completed' };
  }
  if (!remoteView) return { settled: false };
  if (remoteView.state === 'failed' || remoteView.state === 'review_failed') {
    return {
      settled: true,
      failure: formatBriefTaskFailure(ctx, remoteView.error, 'Remote task round failed'),
    };
  }
  return { settled: remoteView.state !== 'completed' };
}

function resolveSessionErrorDetail(
  ctx: Pick<BriefFactsContext, 'formatTaskFailureReason'>,
  session: typeof sessions.$inferSelect | undefined,
): string | undefined {
  if (session?.status === 'error') {
    return formatBriefTaskFailure(
      ctx,
      session.errorMessage ?? undefined,
      'Task session ended with error',
    );
  }
  const msg = session?.errorMessage?.trim();
  return msg ? formatBriefTaskFailure(ctx, msg, msg) : undefined;
}

function resolveUnclosedTaskFailureDetail(
  ctx: Pick<BriefFactsContext, 'db' | 'bunnyDb' | 'formatTaskFailureReason'>,
  task: typeof bunnyAssignmentTasks.$inferSelect,
  session: typeof sessions.$inferSelect | undefined,
  live?: LiveTaskStatusSnapshot,
): string | undefined {
  if (task.dispatchState === 'dispatch_failed') return 'Remote task dispatch failed';
  const viewVerdict = resolveViewTaskFailureVerdict(
    ctx,
    parseRemoteExecutorView(task.executorViewJson),
    live,
  );
  if (viewVerdict.settled) return viewVerdict.failure;
  if (session?.status === 'started') return undefined;
  const ingressFailure = readLatestTurnIngressFailure(ctx.db, task.sessionId);
  const specificSafetyDetail =
    ingressFailure && ingressFailure !== 'Latest task round failed' ? ingressFailure : undefined;
  return (
    resolveSessionErrorDetail(ctx, session) ??
    specificSafetyDetail ??
    readLatestRoundEventFailure(ctx.bunnyDb, task.taskId) ??
    ingressFailure
  );
}

async function resolveOwnerMainOrTaskSessionId(
  db: AppDb,
  candidateSessionId: string,
  mainSessionId: string,
  assignedBySessionId: ReadonlyMap<string, unknown>,
): Promise<string | undefined> {
  if (candidateSessionId === mainSessionId) return mainSessionId;
  if (assignedBySessionId.has(candidateSessionId)) return candidateSessionId;
  try {
    const ancestor = await findSessionAncestor(
      (id) => {
        const row = db
          .select({ sessionId: sessions.sessionId, parentSessionId: sessions.parentSessionId })
          .from(sessions)
          .where(eq(sessions.sessionId, id))
          .get();
        return Promise.resolve(
          row
            ? {
                sessionId: row.sessionId,
                ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
              }
            : undefined,
        );
      },
      candidateSessionId,
      (s) => s.sessionId === mainSessionId || assignedBySessionId.has(s.sessionId),
    );
    return ancestor?.sessionId;
  } catch {
    return undefined;
  }
}

async function collectPendingQuestionnaires(
  ctx: Pick<BriefFactsContext, 'db' | 'bunnyDb' | 'deletedSpaceIds'>,
  mainSessionId: string,
  assignedBySessionId: ReadonlyMap<string, MainSessionTaskRow>,
  nowMs: number,
): Promise<Extract<ProactiveActiveBlocker, { kind: 'pending_questionnaire' }>[]> {
  const { db } = ctx;
  const deletedSpaces = ctx.deletedSpaceIds();
  const rows = queryLivePendingQuestionnaireRows(db, nowMs);
  const out: Extract<ProactiveActiveBlocker, { kind: 'pending_questionnaire' }>[] = [];
  for (const row of rows) {
    const ownerId = await resolveOwnerMainOrTaskSessionId(
      db,
      row.sessionId,
      mainSessionId,
      assignedBySessionId,
    );
    if (!ownerId) continue;
    if (
      row.sessionId === mainSessionId &&
      isMainQuestionnaireOutlivedBySpace(ctx, row, deletedSpaces)
    ) {
      continue;
    }
    const question = extractQuestionTextFromRequestJson(row.requestJson);
    const taskMeta = assignedBySessionId.get(ownerId);
    out.push({
      kind: 'pending_questionnaire',
      requestId: row.requestId,
      sessionId: ownerId,
      ...(taskMeta?.session?.title ? { sessionTitle: taskMeta.session.title } : {}),
      ...(taskMeta ? { spaceId: taskMeta.spaceId } : {}),
      question: question || row.requestId,
    });
  }
  return out;
}

async function safeListPendingPermissions(
  listFn: BriefFactsContext['listPendingPermissions'],
): Promise<readonly PendingPermissionView[]> {
  if (!listFn) return [];
  try {
    return await listFn();
  } catch {
    return [];
  }
}

async function collectPendingPermissionBlockers(
  ctx: BriefFactsContext,
  mainSessionId: string,
  assignedBySessionId: ReadonlyMap<string, MainSessionTaskRow>,
): Promise<ProactiveActiveBlocker[]> {
  const blockers: ProactiveActiveBlocker[] = [];
  const rawPerms = await safeListPendingPermissions(ctx.listPendingPermissions);
  for (const perm of rawPerms) {
    const ownerTaskId = await resolveOwnerMainOrTaskSessionId(
      ctx.db,
      perm.sessionId,
      mainSessionId,
      assignedBySessionId,
    );
    if (!ownerTaskId) continue;
    const taskMeta = assignedBySessionId.get(ownerTaskId);
    blockers.push({
      kind: 'pending_permission',
      ...(perm.requestId ? { requestId: perm.requestId } : {}),
      sessionId: ownerTaskId,
      ...(taskMeta?.session?.title ? { sessionTitle: taskMeta.session.title } : {}),
      ...(taskMeta ? { spaceId: taskMeta.spaceId } : {}),
      ...(perm.toolName ? { toolName: perm.toolName } : {}),
      ...(perm.reason ? { reason: perm.reason } : {}),
    });
  }
  return blockers;
}

async function safeReadLiveTaskStates(
  ctx: Pick<BriefFactsContext, 'readLiveTaskStates'>,
): Promise<ReadonlyMap<string, LiveTaskStatusSnapshot>> {
  if (!ctx.readLiveTaskStates) return new Map();
  try {
    return await ctx.readLiveTaskStates();
  } catch {
    return new Map();
  }
}

function resolveWaitingInteractionDetail(
  liveDetail: string | undefined,
  remoteDetail: string | undefined,
  fallback: string,
): string {
  return liveDetail?.trim() || remoteDetail?.trim() || fallback;
}

function buildFallbackWaitingBlocker(input: {
  readonly row: MainSessionTaskRow;
  readonly live: LiveTaskStatusSnapshot | undefined;
  readonly hasQuestionSession: ReadonlySet<string>;
  readonly hasPermSession: ReadonlySet<string>;
}): ProactiveActiveBlocker | undefined {
  const { row, live, hasQuestionSession, hasPermSession } = input;
  if (row.task.completionState !== null) return undefined;
  const remote = parseRemoteExecutorView(row.task.executorViewJson);
  const state = live?.state ?? remote?.state;
  const title = resolveTaskTitle(row, live);
  if (state === 'waiting_answer' && !hasQuestionSession.has(row.task.sessionId)) {
    const lastQ = remote?.questionEvents?.at(-1);
    return {
      kind: 'pending_questionnaire',
      ...(lastQ?.id ? { requestId: lastQ.id } : {}),
      sessionId: row.task.sessionId,
      sessionTitle: title,
      spaceId: row.spaceId,
      question: resolveWaitingInteractionDetail(
        live?.waitingDetail,
        remote?.waitingDetail,
        'Waiting for user answer',
      ),
    };
  }
  if (state === 'waiting_approval' && !hasPermSession.has(row.task.sessionId)) {
    const lastP = remote?.permissionEvents?.at(-1);
    return {
      kind: 'pending_permission',
      ...(lastP?.id ? { requestId: lastP.id } : {}),
      sessionId: row.task.sessionId,
      sessionTitle: title,
      spaceId: row.spaceId,
      reason: resolveWaitingInteractionDetail(
        live?.waitingDetail,
        remote?.waitingDetail,
        'Waiting for user approval',
      ),
    };
  }
  return undefined;
}

function appendWaitingTaskBlockers(input: {
  readonly blockers: ProactiveActiveBlocker[];
  readonly assignedRows: readonly MainSessionTaskRow[];
  readonly liveStates: ReadonlyMap<string, LiveTaskStatusSnapshot>;
}): void {
  const { blockers, assignedRows, liveStates } = input;
  const hasQuestionSession = new Set(
    blockers
      .filter(
        (b): b is Extract<ProactiveActiveBlocker, { kind: 'pending_questionnaire' }> =>
          b.kind === 'pending_questionnaire',
      )
      .map((b) => b.sessionId),
  );
  const hasPermSession = new Set(
    blockers
      .filter(
        (b): b is Extract<ProactiveActiveBlocker, { kind: 'pending_permission' }> =>
          b.kind === 'pending_permission',
      )
      .map((b) => b.sessionId),
  );

  for (const row of assignedRows) {
    const extra = buildFallbackWaitingBlocker({
      row,
      live: liveStates.get(row.task.sessionId),
      hasQuestionSession,
      hasPermSession,
    });
    if (extra) blockers.push(extra);
  }
}

async function collectActiveBlockers(input: {
  readonly ctx: BriefFactsContext;
  readonly mainSessionId: string;
  readonly activeSpaces: readonly ProactiveBriefSpaceView[];
  readonly nowMs: number;
  readonly liveStates: ReadonlyMap<string, LiveTaskStatusSnapshot>;
}): Promise<ProactiveActiveBlocker[]> {
  const { ctx, mainSessionId, activeSpaces, nowMs, liveStates } = input;
  const deletedSpaces = ctx.deletedSpaceIds();
  const blockers: ProactiveActiveBlocker[] = [];

  for (const q of readActiveGlobalOpenQuestions(ctx.bunnyDb, nowMs)) {
    blockers.push({
      kind: 'global_open_question',
      entryId: q.id,
      text: q.text,
      updatedAtMs: q.updatedAtMs,
    });
  }

  const assignedRows = listMainSessionTaskRows(ctx, mainSessionId, deletedSpaces);
  const assignedBySessionId = new Map(assignedRows.map((r) => [r.task.sessionId, r]));

  blockers.push(
    ...(await collectPendingQuestionnaires(ctx, mainSessionId, assignedBySessionId, nowMs)),
  );
  blockers.push(
    ...(await collectPendingPermissionBlockers(ctx, mainSessionId, assignedBySessionId)),
  );
  appendWaitingTaskBlockers({ blockers, assignedRows, liveStates });

  for (const row of assignedRows) {
    const { task, session, spaceId } = row;
    if (task.completionState !== null) continue;
    const live = liveStates.get(task.sessionId);
    const failureDetail = resolveUnclosedTaskFailureDetail(ctx, task, session, live);
    if (!failureDetail) continue;
    blockers.push({
      kind: 'failed_task',
      sessionId: task.sessionId,
      title: resolveTaskTitle(row, live),
      spaceId,
      detail: failureDetail,
    });
  }

  for (const space of activeSpaces) {
    if (deletedSpaces.has(space.id)) continue;
    const openText = extractSpaceOpenQuestionsText(space.summary);
    if (!openText) continue;
    blockers.push({
      kind: 'space_open_questions',
      spaceId: space.id,
      spaceName: space.name,
      text: openText,
    });
  }

  return blockers;
}

function isRemoteDispatchedTaskRunning(executorViewJson: string | null | undefined): boolean {
  const remote = parseRemoteExecutorView(executorViewJson);
  if (!remote) return true;
  return (
    remote.state === 'running' || remote.state === 'queued' || remote.sessionStatus === 'started'
  );
}

function isTaskActivelyRunning(
  row: MainSessionTaskRow,
  live: LiveTaskStatusSnapshot | undefined,
): boolean {
  if (live) return live.state === 'running' || live.state === 'queued';
  const { task, session } = row;
  if (session?.status === 'started' || task.pendingStartQueuedAtMs !== null) return true;
  if (task.dispatchState === 'queued' || task.dispatchState === 'dispatching') return true;
  return (
    task.dispatchState === 'dispatched' && isRemoteDispatchedTaskRunning(task.executorViewJson)
  );
}

function collectRunningTasks(
  ctx: Pick<BriefFactsContext, 'db' | 'bunnyDb'>,
  mainSessionId: string,
  deletedSpaces: ReadonlySet<string>,
  liveStates: ReadonlyMap<string, LiveTaskStatusSnapshot>,
): ProactiveRunningTaskItem[] {
  const out: ProactiveRunningTaskItem[] = [];
  for (const row of listMainSessionTaskRows(ctx, mainSessionId, deletedSpaces)) {
    const { task, session, spaceId } = row;
    if (task.completionState !== null) continue;
    const live = liveStates.get(task.sessionId);
    if (!isTaskActivelyRunning(row, live)) continue;
    const remote = parseRemoteExecutorView(task.executorViewJson);
    out.push({
      sessionId: task.sessionId,
      title: resolveTaskTitle(row, live),
      spaceId,
      startedAtMs:
        live?.turnStartedAt ||
        remote?.turnStartedAt ||
        task.assignedAtMs ||
        session?.createdAtMs ||
        0,
    });
  }
  return out;
}

function isTimestampInRange(
  ts: number | null,
  range: { readonly startMs: number; readonly endMs: number },
): ts is number {
  return ts !== null && ts >= range.startMs && ts <= range.endMs;
}

function buildWindowTaskBase(
  row: MainSessionTaskRow,
  spaceById: ReadonlyMap<string, ProactiveBriefSpaceView>,
  live: LiveTaskStatusSnapshot | undefined,
) {
  const { task, spaceId } = row;
  const title = resolveTaskTitle(row, live);
  return {
    sessionId: task.sessionId,
    title,
    spaceId,
    spaceName: spaceId ? (spaceById.get(spaceId)?.name ?? null) : null,
    goal: task.goal?.trim() || title,
  };
}

function toDailyWindowTaskItem(
  ctx: Pick<BriefFactsContext, 'db' | 'bunnyDb' | 'formatTaskFailureReason'>,
  row: MainSessionTaskRow,
  options: {
    readonly windowRange: { readonly startMs: number; readonly endMs: number };
    readonly spaceById: ReadonlyMap<string, ProactiveBriefSpaceView>;
    readonly liveStates: ReadonlyMap<string, LiveTaskStatusSnapshot>;
  },
): ProactiveDailyWindowTaskItem | undefined {
  const { task, session } = row;
  const live = options.liveStates.get(task.sessionId);
  if (
    task.completionState === 'completed' &&
    isTimestampInRange(task.completionAtMs, options.windowRange)
  ) {
    return {
      ...buildWindowTaskBase(row, options.spaceById, live),
      completionState: 'completed',
      completionSummary: task.completionSummary?.trim() || '',
      completionAtMs: task.completionAtMs,
    };
  }
  if (task.completionState === null && isTimestampInRange(task.updatedAtMs, options.windowRange)) {
    const failure = resolveUnclosedTaskFailureDetail(ctx, task, session, live);
    if (!failure) return undefined;
    return {
      ...buildWindowTaskBase(row, options.spaceById, live),
      completionState: 'failed',
      completionSummary: failure,
      completionAtMs: task.updatedAtMs,
    };
  }
  return undefined;
}

function collectDailyWindowTasks(input: {
  readonly ctx: BriefFactsContext;
  readonly mainSessionId: string;
  readonly windowRange: { readonly startMs: number; readonly endMs: number };
  readonly spaceById: ReadonlyMap<string, ProactiveBriefSpaceView>;
  readonly liveStates: ReadonlyMap<string, LiveTaskStatusSnapshot>;
}): ProactiveDailyWindowTaskItem[] {
  const out: ProactiveDailyWindowTaskItem[] = [];
  for (const row of listMainSessionTaskRows(
    input.ctx,
    input.mainSessionId,
    input.ctx.deletedSpaceIds(),
  )) {
    const item = toDailyWindowTaskItem(input.ctx, row, input);
    if (item) out.push(item);
  }
  return out;
}

function collectActiveSpaceIdsForDailyBrief(input: {
  readonly ctx: BriefFactsContext;
  readonly mainSessionId: string;
  readonly windowTasks: readonly ProactiveDailyWindowTaskItem[];
  readonly runningTasks: readonly ProactiveRunningTaskItem[];
}): Set<string> {
  const ids = new Set<string>();
  for (const { task, spaceId } of listMainSessionTaskRows(
    input.ctx,
    input.mainSessionId,
    input.ctx.deletedSpaceIds(),
  )) {
    if (task.completionState === null && spaceId) ids.add(spaceId);
  }
  for (const wt of input.windowTasks) if (wt.spaceId) ids.add(wt.spaceId);
  for (const rt of input.runningTasks) if (rt.spaceId) ids.add(rt.spaceId);
  return ids;
}

function formatSpaceContextExcerpt(
  space: ProactiveBriefSpaceView,
): ProactiveDailyContextExcerpt | undefined {
  const rawSummary = space.summary?.trim() ?? '';
  if (!rawSummary) return undefined;
  const formatted =
    spaceContextTaskExcerpt(rawSummary, { omitConventions: false }).trim() ||
    rawSummary.slice(0, MAX_PROACTIVE_CONTEXT_EXCERPT_CHARS);
  return {
    spaceId: space.id,
    spaceName: space.name,
    updatedAtMs: space.updatedAtMs,
    excerpt: formatted.slice(0, MAX_PROACTIVE_CONTEXT_EXCERPT_CHARS),
  };
}

function collectDailyContextExcerpts(input: {
  readonly ctx: BriefFactsContext;
  readonly mainSessionId: string;
  readonly activeSpaces: readonly ProactiveBriefSpaceView[];
  readonly windowStartMs: number;
  readonly windowTasks: readonly ProactiveDailyWindowTaskItem[];
  readonly runningTasks: readonly ProactiveRunningTaskItem[];
}): ProactiveDailyContextExcerpt[] {
  const openTaskSpaceIds = collectActiveSpaceIdsForDailyBrief(input);
  const excerpts: ProactiveDailyContextExcerpt[] = [];
  for (const space of input.activeSpaces) {
    if (space.updatedAtMs < input.windowStartMs && !openTaskSpaceIds.has(space.id)) continue;
    const excerpt = formatSpaceContextExcerpt(space);
    if (excerpt) excerpts.push(excerpt);
  }
  excerpts.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return excerpts;
}

async function safeReadPendingInteractionSessionIds(
  ctx: BriefFactsContext,
): Promise<ReadonlySet<string> | undefined> {
  if (!ctx.readPendingInteractionSessionIds) return undefined;
  try {
    return await ctx.readPendingInteractionSessionIds();
  } catch {
    return undefined;
  }
}

/**
 * Bunny's schedules and installed skills for re-checking a pooled cron / skill suggestion. A source
 * that cannot be read counts as covering nothing, so the suggestion stays as the scan admitted it.
 */
async function readExistingAutomationForCandidate(
  ctx: BriefFactsContext,
  candidate: ProactiveSuggestionRecord,
): Promise<ExistingAutomationIndex | undefined> {
  if (candidate.category !== 'cron' && candidate.category !== 'skill') return undefined;
  const readOrNone = async <T>(read: () => readonly T[] | Promise<readonly T[]>) => {
    try {
      return await read();
    } catch {
      return [];
    }
  };
  const [crons, skills] = await Promise.all([
    readOrNone(() => ctx.listBunnyCrons?.() ?? []),
    readOrNone(async () => (await ctx.listInstalledSkills?.()) ?? []),
  ]);
  return buildExistingAutomationIndex(crons, skills);
}

async function pickCandidateSuggestionForBrief(input: {
  readonly ctx: BriefFactsContext;
  readonly activeSpaces: readonly ProactiveBriefSpaceView[];
  readonly deletedSpaces: ReadonlySet<string>;
  readonly activeBlockers: readonly ProactiveActiveBlocker[];
  readonly waitingSessionIds?: ReadonlySet<string>;
  readonly mergedWithUserInput: boolean;
  readonly nowMs: number;
}): Promise<ProactiveBriefSuggestionView | null> {
  if (input.mergedWithUserInput) return null;
  expireStaleProactiveCandidates(input.ctx.bunnyDb, input.nowMs);
  const briefState = readBunnyProactiveBriefState(input.ctx.bunnyDb);
  if (!canShowProactiveSuggestionNow(briefState.lastSuggestionShownAtMs, input.nowMs)) return null;
  const candidate = readActiveProactiveCandidate(input.ctx.bunnyDb, input.nowMs);
  if (!candidate) return null;
  const existingAutomation = await readExistingAutomationForCandidate(input.ctx, candidate);
  const revalidated = revalidateProactiveCandidateForBrief({
    db: input.ctx.db,
    bunnyDb: input.ctx.bunnyDb,
    candidate,
    activeSpaces: input.activeSpaces,
    deletedSpaces: input.deletedSpaces,
    activeBlockers: input.activeBlockers,
    ...(input.waitingSessionIds ? { waitingSessionIds: input.waitingSessionIds } : {}),
    ...(input.ctx.canMoveTask ? { canMoveTask: input.ctx.canMoveTask } : {}),
    ...(existingAutomation ? { existingAutomation } : {}),
    hasNonEmptySpaceOpenQuestions,
    nowMs: input.nowMs,
  });
  return revalidated ? toProactiveBriefSuggestionView(revalidated) : null;
}

export async function assembleRawProactiveBriefData(
  ctx: BriefFactsContext,
  mainSessionId: string,
  attachment: PendingTurnBriefAttachment,
  nowMs: number,
): Promise<ProactiveBriefData> {
  const spaces = ctx.listActiveSpaces();
  const spaceById = new Map(spaces.map((s) => [s.id, s]));
  const deletedSpaces = ctx.deletedSpaceIds();

  const [liveStates, waitingSessionIds] = await Promise.all([
    safeReadLiveTaskStates(ctx),
    safeReadPendingInteractionSessionIds(ctx),
  ]);
  const [activeBlockers, runningTasks] = await Promise.all([
    collectActiveBlockers({ ctx, mainSessionId, activeSpaces: spaces, nowMs, liveStates }),
    Promise.resolve(collectRunningTasks(ctx, mainSessionId, deletedSpaces, liveStates)),
  ]);
  const proactiveSuggestion = await pickCandidateSuggestionForBrief({
    ctx,
    activeSpaces: spaces,
    deletedSpaces,
    activeBlockers,
    ...(waitingSessionIds ? { waitingSessionIds } : {}),
    mergedWithUserInput: attachment.mergedWithUserInput,
    nowMs,
  });

  if (attachment.kind === 'daily') {
    const briefState = readBunnyProactiveBriefState(ctx.bunnyDb);
    const rawStart = finiteNonNegativeMs(attachment.payload['windowStartMs']);
    const windowEndMs = Math.max(
      0,
      finiteNonNegativeMs(attachment.payload['windowEndMs']) ?? nowMs,
    );
    const windowStartMs = Math.max(
      rawStart !== undefined ? rawStart : (briefState.lastDailyBriefAtMs ?? 0),
      windowEndMs - BRIEF_MAX_LOOKBACK_MS,
    );
    const windowHours = Math.max(
      1,
      Math.round(((windowEndMs - windowStartMs) / 3_600_000) * 10) / 10,
    );
    const windowTasks = collectDailyWindowTasks({
      ctx,
      mainSessionId,
      windowRange: { startMs: windowStartMs, endMs: windowEndMs },
      spaceById,
      liveStates,
    });
    const contextExcerpts = collectDailyContextExcerpts({
      ctx,
      mainSessionId,
      activeSpaces: spaces,
      windowStartMs,
      windowTasks,
      runningTasks,
    });
    const windowMessages = collectDailyWindowMessages(ctx.db, ctx.bunnyDb, mainSessionId, {
      startMs: windowStartMs,
      endMs: windowEndMs,
    });

    const dailyData: ProactiveDailyBriefData = {
      kind: 'daily',
      windowHours,
      activeBlockers,
      windowTasks,
      runningTasks,
      contextExcerpts,
      windowMessages,
      proactiveSuggestion,
    };
    return dailyData;
  }

  const { returnedAtMs, awayMinutes, sinceMs, minutesSinceLastBrief } = resolveIdleBriefTiming(
    attachment.payload,
    nowMs,
  );
  const completedTasks = listCompletedTasksForMainSession(
    ctx,
    mainSessionId,
    { startMs: sinceMs, endMs: returnedAtMs },
    deletedSpaces,
  );
  const unreadMessageIds = Array.isArray(attachment.payload['unreadMessageIds'])
    ? (attachment.payload['unreadMessageIds'] as unknown[]).filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : [];
  const unreadMessages = collectIdleUnreadMessages(
    ctx.db,
    ctx.bunnyDb,
    mainSessionId,
    unreadMessageIds,
  );

  const idleData: ProactiveIdleBriefData = {
    kind: 'idle_task',
    awayMinutes,
    ...(minutesSinceLastBrief !== undefined ? { minutesSinceLastBrief } : {}),
    activeBlockers,
    completedTasks,
    runningTasks,
    unreadMessages,
    proactiveSuggestion,
  };
  return idleData;
}

function hasRemoteViewBusinessActivityInWindow(
  remote: ParsedRemoteExecutorView | undefined,
  inWindow: (ts: number) => boolean,
): boolean {
  if (!remote) return false;
  if (remote.turnStartedAt !== undefined && inWindow(remote.turnStartedAt)) return true;
  if (remote.turnEndedAt !== undefined && inWindow(remote.turnEndedAt)) return true;
  if (remote.questionEvents?.some((ev) => ev.atMs !== undefined && inWindow(ev.atMs))) return true;
  return Boolean(remote.permissionEvents?.some((ev) => ev.atMs !== undefined && inWindow(ev.atMs)));
}

function hasTaskBusinessDeltaInWindow(
  bunnyDb: BunnyDb,
  task: typeof bunnyAssignmentTasks.$inferSelect,
  inWindow: (ts: number) => boolean,
): boolean {
  if (inWindow(task.assignedAtMs)) return true;
  if (task.completionAtMs !== null && inWindow(task.completionAtMs)) return true;
  if (
    hasRemoteViewBusinessActivityInWindow(parseRemoteExecutorView(task.executorViewJson), inWindow)
  ) {
    return true;
  }
  const events = bunnyDb
    .select({ createdAtMs: bunnyAssignmentTaskEvents.createdAtMs })
    .from(bunnyAssignmentTaskEvents)
    .where(eq(bunnyAssignmentTaskEvents.taskId, task.taskId))
    .all();
  return events.some((ev) => inWindow(ev.createdAtMs));
}

export function hasDailyBusinessDelta(input: {
  readonly ctx: BriefFactsContext;
  readonly mainSessionId: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly exclusiveStart?: boolean;
}): boolean {
  const { ctx, mainSessionId, windowStartMs, windowEndMs, exclusiveStart = false } = input;
  const inWindow = (ts: number) =>
    exclusiveStart
      ? ts > windowStartMs && ts <= windowEndMs
      : ts >= windowStartMs && ts <= windowEndMs;
  const messages = collectDailyWindowMessages(ctx.db, ctx.bunnyDb, mainSessionId, {
    startMs: windowStartMs,
    endMs: windowEndMs,
  }).filter((m) => inWindow(m.atMs));
  if (messages.length > 0) return true;

  for (const { task } of listMainSessionTaskRows(ctx, mainSessionId, ctx.deletedSpaceIds())) {
    if (hasTaskBusinessDeltaInWindow(ctx.bunnyDb, task, inWindow)) return true;
  }
  return false;
}

export interface BunnyTreeLookupScope {
  readonly mainId?: string;
  readonly isKnownBunnyTaskSession?: (sessionId: string) => boolean;
}

function isMatchedBunnyAgentRow(
  row:
    | {
        readonly agentName: string | null;
        readonly sessionType: string | null;
        readonly sessionKind: string;
      }
    | undefined,
  sessionId: string,
  scope?: BunnyTreeLookupScope,
): boolean {
  if (row?.agentName !== BUNNY_AGENT_NAME) return false;
  if (
    scope &&
    'mainId' in scope &&
    row.sessionType === 'root' &&
    row.sessionKind === 'conversation'
  ) {
    return sessionId === scope.mainId;
  }
  return true;
}

function isDirectBunnyOrAssignedSession(
  db: AppDb,
  bunnyDb: BunnyDb,
  sessionId: string,
  scope?: BunnyTreeLookupScope,
): { readonly matched: true } | { readonly matched: false; readonly parentId: string | null } {
  if (scope?.mainId && sessionId === scope.mainId) return { matched: true };
  const row = db
    .select({
      agentName: sessions.agentName,
      parentSessionId: sessions.parentSessionId,
      sessionType: sessions.sessionType,
      sessionKind: sessions.sessionKind,
    })
    .from(sessions)
    .where(eq(sessions.sessionId, sessionId))
    .get();
  if (isMatchedBunnyAgentRow(row, sessionId, scope)) return { matched: true };
  if (scope?.isKnownBunnyTaskSession) {
    return scope.isKnownBunnyTaskSession(sessionId)
      ? { matched: true }
      : { matched: false, parentId: row?.parentSessionId ?? null };
  }
  const assigned = bunnyDb
    .select({ sessionId: bunnyAssignmentTasks.sessionId })
    .from(bunnyAssignmentTasks)
    .where(eq(bunnyAssignmentTasks.sessionId, sessionId))
    .get();
  return assigned ? { matched: true } : { matched: false, parentId: row?.parentSessionId ?? null };
}

export function belongsToBunnySessionTree(
  db: AppDb,
  bunnyDb: BunnyDb,
  sessionId: string,
  scope?: BunnyTreeLookupScope,
): boolean {
  let cursor: string | null = sessionId;
  let depth = 0;
  while (cursor && depth <= 6) {
    const step = isDirectBunnyOrAssignedSession(db, bunnyDb, cursor, scope);
    if (step.matched) return true;
    cursor = step.parentId;
    depth += 1;
  }
  return false;
}
