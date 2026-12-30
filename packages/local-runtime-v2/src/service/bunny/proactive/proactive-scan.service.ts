import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import type { AppDb } from '../../../infra/db/client.js';
import {
  readBunnyProactiveBriefState,
  updateBunnyProactiveBriefState,
  type BunnyDb,
} from '../../../infra/db/bunny-store.js';
import {
  bunnyAssignmentTaskEvents,
  bunnyAssignmentTasks,
  bunnySpaceLedger,
  bunnySpaceSessions,
} from '../../../infra/db/schema/bunny-store.js';
import { messageRows } from '../../../infra/db/schema/messages.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import { resolveInputWakeReason, type TurnWakeReason } from '../../turn-system/index.js';
import { hasNonEmptySpaceOpenQuestions } from './brief/brief-facts.js';
import {
  computeProactiveScanQuotaTokens,
  resolveProactiveContextEnvelope,
  type ProactiveModelWindowLimits,
} from './budget.js';
import {
  buildBoundedScanBriefing,
  buildExistingAutomationIndex,
  categoryPriority,
  computeSpaceArchiveFacts,
  joinSpaceTaskText,
  parseJsonCandidates,
  validateAndNormalizeCandidate,
  type EvaluatedSpaceFacts,
  type ManualCompletedTaskFact,
  type ProactiveScanCronEntry,
  type ProactiveScanSpaceView,
} from './scan-candidates.js';
import {
  canShowProactiveSuggestionNow,
  expireStaleProactiveCandidates,
  isDifferentLocalDay,
  listBlockedProactiveFingerprints,
  readActiveProactiveCandidate,
  upsertSingleProactiveCandidate,
  type ProactiveSuggestionPayload,
  type ProactiveSuggestionRecord,
} from './suggestion-ledger.js';

const MIN_IDLE_SCAN_INTERVAL_MS = 20 * 3_600_000;
const MANUAL_TASK_WINDOW_MS = 7 * 86_400_000;
const CRON_TRIGGER_PREFIX = '[System CronTask]';
const SPACE_EXCERPT_CHAR_CAP = 1_200;

export type { ProactiveScanCronEntry, ProactiveScanSpaceView };

export type ProactiveScanModelResult =
  | { readonly status: 'ok'; readonly text: string }
  | { readonly status: 'skipped'; readonly reason?: string; readonly retryAtMs?: number };

export interface ProactiveScanRunOutcome {
  readonly status: 'ok' | 'skipped';
  readonly reason?: string;
  readonly expiredCandidates?: number;
  readonly selectedCandidate?: ProactiveSuggestionRecord;
}

function extractParsedText(parsed: { msg_content?: unknown; content?: unknown }): string {
  if (typeof parsed.msg_content === 'string') return parsed.msg_content;
  return typeof parsed.content === 'string' ? parsed.content : '';
}

interface StoredUserInput {
  readonly text: string;
  readonly wake?: TurnWakeReason;
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A stored user row's text and what it stands for. Provenance lives in the row's `source` and
 * `source_context_json` columns, and the runtime's own wake-reason rules decide what a cron run
 * or a task report is, so this scan counts them the same way the Turn that read them did.
 */
function readStoredUserInput(row: {
  readonly source: string | null;
  readonly sourceContextJson: string | null;
  readonly dataJson: string;
}): StoredUserInput {
  const data = parseJsonRecord(row.dataJson);
  const text = data ? extractParsedText(data) : '';
  if (!row.source) return { text };
  const sourceContext = parseJsonRecord(row.sourceContextJson);
  const wake = resolveInputWakeReason({
    provenance: { source: row.source, ...(sourceContext ? { sourceContext } : {}) },
  });
  return { text, ...(wake ? { wake } : {}) };
}

/** A schedule run (a self-reminder is one too), or text that carries the cron marker. */
function isCronInput(text: string | null | undefined, wake?: TurnWakeReason): boolean {
  if (wake === 'cron' || wake === 'self_reminder') return true;
  return Boolean(text && text.trimStart().startsWith(CRON_TRIGGER_PREFIX));
}

function isFirstTaskMessageCron(db: AppDb, sessionId: string): boolean {
  const firstRow = db
    .select({
      source: messageRows.source,
      sourceContextJson: messageRows.sourceContextJson,
      dataJson: messageRows.dataJson,
    })
    .from(messageRows)
    .where(and(eq(messageRows.sessionId, sessionId), eq(messageRows.role, 'user')))
    .limit(1)
    .get();
  if (!firstRow) return false;
  const parsed = readStoredUserInput(firstRow);
  return isCronInput(parsed.text, parsed.wake);
}

const ASSIGNER_TRIGGER_LOOKBACK_MS = 15 * 60_000;
const ASSIGNER_TRIGGER_LOOKAHEAD_MS = 1_000;
const ASSIGNER_TRIGGER_BATCH_SIZE = 100;
const DEFAULT_MAX_ASSIGNER_TRIGGER_LIGHT_SCAN_ROWS = 50_000;
const ASSIGNER_EARLY_STOP_SLACK_MS = 60_000;
const ASSIGNER_EARLY_STOP_CONSECUTIVE_OLD_ROWS = 200;

interface AssignerCandidateRow {
  readonly id: number;
  readonly createdAtMs: number;
  readonly wake?: TurnWakeReason;
}

function resolveRowWakeReason(row: {
  readonly source: string | null;
  readonly sourceContextJson: string | null;
}): TurnWakeReason | undefined {
  if (!row.source) return undefined;
  const sourceContext = parseJsonRecord(row.sourceContextJson);
  return resolveInputWakeReason({
    provenance: { source: row.source, ...(sourceContext ? { sourceContext } : {}) },
  });
}

interface LightUserRow {
  readonly id: number;
  readonly createdAtMs: number;
  readonly source: string | null;
  readonly sourceContextJson: string | null;
}

function collectAssignerBatchCandidates(
  batch: readonly LightUserRow[],
  bounds: {
    readonly minWindowStartMs: number;
    readonly maxWindowEndMs: number;
    readonly earlyStopCutoffMs: number;
  },
  candidates: AssignerCandidateRow[],
  consecutiveOldRows: number,
): { readonly scanned: number; readonly consecutiveOldRows: number } {
  let scanned = 0;
  let oldStreak = consecutiveOldRows;
  for (const row of batch) {
    scanned += 1;
    if (row.createdAtMs < bounds.earlyStopCutoffMs) {
      // Do not stop on a single out-of-order older timestamp; require a sustained run of older rows (F-fe5b72).
      oldStreak += 1;
      if (oldStreak >= ASSIGNER_EARLY_STOP_CONSECUTIVE_OLD_ROWS) {
        return { scanned, consecutiveOldRows: oldStreak };
      }
      continue;
    }
    oldStreak = 0;
    if (row.createdAtMs < bounds.minWindowStartMs || row.createdAtMs > bounds.maxWindowEndMs) {
      continue;
    }
    const wake = resolveRowWakeReason(row);
    if (wake === 'task_report') continue;
    candidates.push({
      id: row.id,
      createdAtMs: row.createdAtMs,
      ...(wake ? { wake } : {}),
    });
  }
  return { scanned, consecutiveOldRows: oldStreak };
}

function loadAssignerCandidatesForRange(input: {
  readonly db: AppDb;
  readonly assignerSessionId: string;
  readonly minWindowStartMs: number;
  readonly maxWindowEndMs: number;
  readonly maxScanRows?: number;
}): { readonly candidates: AssignerCandidateRow[]; readonly scanTruncated: boolean } {
  const maxScanRows = input.maxScanRows ?? DEFAULT_MAX_ASSIGNER_TRIGGER_LIGHT_SCAN_ROWS;
  const candidates: AssignerCandidateRow[] = [];
  let scanned = 0;
  let consecutiveOldRows = 0;
  let reachedEnd = false;
  let upperId: number | undefined;
  const bounds = {
    minWindowStartMs: input.minWindowStartMs,
    maxWindowEndMs: input.maxWindowEndMs,
    earlyStopCutoffMs: input.minWindowStartMs - ASSIGNER_EARLY_STOP_SLACK_MS,
  };

  while (scanned < maxScanRows) {
    const batchLimit = Math.min(ASSIGNER_TRIGGER_BATCH_SIZE, maxScanRows - scanned);
    const batch = input.db
      .select({
        id: messageRows.id,
        createdAtMs: messageRows.createdAtMs,
        source: messageRows.source,
        sourceContextJson: messageRows.sourceContextJson,
      })
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, input.assignerSessionId),
          eq(messageRows.role, 'user'),
          upperId === undefined ? undefined : lt(messageRows.id, upperId),
        ),
      )
      .orderBy(desc(messageRows.id))
      .limit(batchLimit)
      .all();
    if (batch.length === 0) {
      reachedEnd = true;
      break;
    }

    const step = collectAssignerBatchCandidates(batch, bounds, candidates, consecutiveOldRows);
    scanned += step.scanned;
    consecutiveOldRows = step.consecutiveOldRows;
    if (consecutiveOldRows >= ASSIGNER_EARLY_STOP_CONSECUTIVE_OLD_ROWS) {
      reachedEnd = true;
      break;
    }
    const last = batch[batch.length - 1];
    if (!last || batch.length < batchLimit) {
      reachedEnd = true;
      break;
    }
    upperId = last.id;
  }

  candidates.sort((a, b) => b.createdAtMs - a.createdAtMs || b.id - a.id);
  return { candidates, scanTruncated: !reachedEnd };
}

function findTriggeringCandidate(
  candidates: readonly AssignerCandidateRow[],
  assignedAtMs: number,
): AssignerCandidateRow | undefined {
  const windowStartMs = assignedAtMs - ASSIGNER_TRIGGER_LOOKBACK_MS;
  const windowEndMs = assignedAtMs + ASSIGNER_TRIGGER_LOOKAHEAD_MS;
  for (const candidate of candidates) {
    if (candidate.createdAtMs > windowEndMs) continue;
    if (candidate.createdAtMs < windowStartMs) return undefined;
    return candidate;
  }
  return undefined;
}

function isCandidateCronByText(
  db: AppDb,
  rowId: number,
  textCronCache: Map<number, boolean>,
): boolean {
  const cached = textCronCache.get(rowId);
  if (cached !== undefined) return cached;
  const row = db
    .select({ dataJson: messageRows.dataJson })
    .from(messageRows)
    .where(eq(messageRows.id, rowId))
    .limit(1)
    .get();
  const data = row ? parseJsonRecord(row.dataJson) : undefined;
  const text = data ? extractParsedText(data) : '';
  const result = isCronInput(text);
  textCronCache.set(rowId, result);
  return result;
}

function readAuthoritativeTaskOpenedTriggers(
  bunnyDb: BunnyDb,
  taskIds: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (taskIds.length === 0) return out;
  for (const row of bunnyDb
    .select({
      taskId: bunnyAssignmentTaskEvents.taskId,
      payload: bunnyAssignmentTaskEvents.payload,
    })
    .from(bunnyAssignmentTaskEvents)
    .where(
      and(
        inArray(bunnyAssignmentTaskEvents.taskId, taskIds),
        eq(bunnyAssignmentTaskEvents.type, 'task.opened'),
      ),
    )
    .all()) {
    const trigger = row.payload?.['trigger'];
    if (typeof trigger === 'string' && trigger.trim()) {
      out.set(row.taskId, trigger.trim());
    }
  }
  return out;
}

function resolveAssignerCronTasks(input: {
  readonly db: AppDb;
  readonly assignerSessionId: string;
  readonly assignerTasks: readonly (typeof bunnyAssignmentTasks.$inferSelect)[];
  readonly cronTaskSessionIds: Set<string>;
  readonly maxAssignerScanRows?: number;
}): void {
  const assignedTimes = input.assignerTasks.map((task) => task.assignedAtMs);
  const { candidates, scanTruncated } = loadAssignerCandidatesForRange({
    db: input.db,
    assignerSessionId: input.assignerSessionId,
    minWindowStartMs: Math.min(...assignedTimes) - ASSIGNER_TRIGGER_LOOKBACK_MS,
    maxWindowEndMs: Math.max(...assignedTimes) + ASSIGNER_TRIGGER_LOOKAHEAD_MS,
    maxScanRows: input.maxAssignerScanRows,
  });
  const textCronCache = new Map<number, boolean>();
  for (const task of input.assignerTasks) {
    const candidate = findTriggeringCandidate(candidates, task.assignedAtMs);
    if (!candidate) {
      // If the scan hit its row cap before reaching the task's window, conservatively exclude it from manual suggestions (F-92ec04).
      if (scanTruncated) input.cronTaskSessionIds.add(task.sessionId);
      continue;
    }
    if (
      isCronInput(undefined, candidate.wake) ||
      isCandidateCronByText(input.db, candidate.id, textCronCache)
    ) {
      input.cronTaskSessionIds.add(task.sessionId);
    }
  }
}

function detectCronTriggeredTasks(
  db: AppDb,
  bunnyDb: BunnyDb,
  tasks: readonly (typeof bunnyAssignmentTasks.$inferSelect)[],
  maxAssignerScanRows?: number,
): Set<string> {
  const cronTaskSessionIds = new Set<string>();
  if (tasks.length === 0) return cronTaskSessionIds;

  const openedTriggers = readAuthoritativeTaskOpenedTriggers(
    bunnyDb,
    tasks.map((task) => task.taskId),
  );
  const unresolvedByAssigner = new Map<string, Array<typeof bunnyAssignmentTasks.$inferSelect>>();

  for (const task of tasks) {
    const openedTrigger = openedTriggers.get(task.taskId);
    if (
      openedTrigger === 'cron' ||
      isCronInput(task.userWords) ||
      isFirstTaskMessageCron(db, task.sessionId)
    ) {
      cronTaskSessionIds.add(task.sessionId);
      continue;
    }
    if (openedTrigger === 'user') continue;
    const list = unresolvedByAssigner.get(task.assignerSessionId);
    if (list) list.push(task);
    else unresolvedByAssigner.set(task.assignerSessionId, [task]);
  }

  for (const [assignerSessionId, assignerTasks] of unresolvedByAssigner) {
    resolveAssignerCronTasks({
      db,
      assignerSessionId,
      assignerTasks,
      cronTaskSessionIds,
      maxAssignerScanRows,
    });
  }
  return cronTaskSessionIds;
}

function nextLocalMidnightAfter(tsMs: number): number {
  const d = new Date(tsMs);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

export class BunnyProactiveScanService {
  private running = false;
  private resetEpoch = 0;
  private readonly abort = new AbortController();

  constructor(
    private readonly options: {
      readonly db: AppDb;
      readonly bunnyDb: BunnyDb;
      readonly nowMs: () => number;
      readonly isBunnyEnabled: () => boolean;
      readonly getActiveMainSessionId: () => string | undefined;
      readonly listActiveSpaces: () => readonly ProactiveScanSpaceView[];
      /** Schedules Bunny owns (the cron's `agentName`), whatever their display names are. */
      readonly listBunnyCrons?: () => readonly ProactiveScanCronEntry[];
      readonly listInstalledSkills?: () => Promise<readonly string[]>;
      readonly readPendingInteractionSessionIds?: () => Promise<ReadonlySet<string>>;
      readonly canMoveTask?: (input: {
        readonly sessionId: string;
        readonly fromSpaceId: string;
        readonly targetSpaceId: string;
      }) => boolean;
      readonly resolveModelLimits?: (
        sessionId: string,
      ) => Promise<Partial<ProactiveModelWindowLimits>>;
      readonly readPrompt: () => Promise<string>;
      readonly completeScanModel: (input: {
        readonly prompt: string;
        readonly briefing: string;
        readonly signal: AbortSignal;
      }) => Promise<ProactiveScanModelResult>;
      readonly warn: (error: unknown) => void;
      readonly maxAssignerScanRows?: number;
    },
  ) {}

  stop(): void {
    this.abort.abort();
  }

  noteBunnyReset(): void {
    this.resetEpoch += 1;
  }

  currentNowMs(): number {
    return this.options.nowMs();
  }

  /** Gate check shared by the 30-minute idle upkeep window before invoking background models. */
  isIdleWindowDue(nowMs = this.options.nowMs()): {
    due: boolean;
    reason?: string;
    nextCheckAtMs?: number;
  } {
    if (this.abort.signal.aborted) return { due: false, reason: 'stopped' };
    if (!this.options.isBunnyEnabled()) return { due: false, reason: 'bunny-disabled' };
    if (!this.options.getActiveMainSessionId()) return { due: false, reason: 'no-main-session' };
    const briefState = readBunnyProactiveBriefState(this.options.bunnyDb);
    if (briefState.lastIdleScanAtMs !== undefined) {
      const nextCheckAtMs = Math.max(
        nextLocalMidnightAfter(briefState.lastIdleScanAtMs),
        briefState.lastIdleScanAtMs + MIN_IDLE_SCAN_INTERVAL_MS,
      );
      if (!isDifferentLocalDay(briefState.lastIdleScanAtMs, nowMs)) {
        return { due: false, reason: 'same-local-day', nextCheckAtMs };
      }
      if (nowMs - briefState.lastIdleScanAtMs < MIN_IDLE_SCAN_INTERVAL_MS) {
        return { due: false, reason: 'under-20h-interval', nextCheckAtMs };
      }
    }
    return { due: true };
  }

  private checkRunEntryGate(
    nowMs: number,
    skipIntervalGate: boolean | undefined,
  ):
    | { readonly ok: true; readonly mainSessionId: string }
    | { readonly ok: false; readonly reason?: string } {
    if (this.abort.signal.aborted) return { ok: false, reason: 'stopped' };
    if (this.running) return { ok: false, reason: 'already-running' };
    if (!skipIntervalGate) {
      const gate = this.isIdleWindowDue(nowMs);
      if (!gate.due) return { ok: false, reason: gate.reason };
    } else if (!this.options.isBunnyEnabled()) {
      return { ok: false, reason: 'bunny-disabled' };
    }
    const mainSessionId = this.options.getActiveMainSessionId();
    return mainSessionId ? { ok: true, mainSessionId } : { ok: false, reason: 'no-main-session' };
  }

  private loadLinkedSessionUpdatedAtMap(
    linkedSessionIdsBySpace: ReadonlyMap<string, readonly string[]>,
  ): Map<string, number> {
    const allLinkedIds = [...new Set([...linkedSessionIdsBySpace.values()].flat())];
    const linkedUpdatedAtById = new Map<string, number>();
    if (allLinkedIds.length === 0) return linkedUpdatedAtById;
    for (const row of this.options.db
      .select({ sessionId: sessions.sessionId, updatedAtMs: sessions.updatedAtMs })
      .from(sessions)
      .where(inArray(sessions.sessionId, allLinkedIds))
      .all()) {
      linkedUpdatedAtById.set(row.sessionId, row.updatedAtMs);
    }
    return linkedUpdatedAtById;
  }

  private async evaluateSingleActiveSpace(input: {
    readonly space: ProactiveScanSpaceView;
    readonly spaceTasks: readonly (typeof bunnyAssignmentTasks.$inferSelect)[];
    readonly linkedSessionIds: readonly string[];
    readonly linkedUpdatedAtById: ReadonlyMap<string, number>;
    readonly waitingSessionIds: ReadonlySet<string> | undefined;
    readonly nowMs: number;
  }): Promise<EvaluatedSpaceFacts> {
    const { space, spaceTasks, linkedSessionIds, linkedUpdatedAtById, waitingSessionIds, nowMs } =
      input;
    const latestLedgerRow = this.options.bunnyDb
      .select({ createdAtMs: bunnySpaceLedger.createdAtMs })
      .from(bunnySpaceLedger)
      .where(eq(bunnySpaceLedger.spaceId, space.id))
      .orderBy(desc(bunnySpaceLedger.seq))
      .limit(1)
      .get();
    const hasOpenQuestions = hasNonEmptySpaceOpenQuestions(space.summary);
    const facts = computeSpaceArchiveFacts({
      spaceUpdatedAtMs: space.updatedAtMs,
      latestLedgerCreatedAtMs: latestLedgerRow?.createdAtMs ?? 0,
      spaceTasks,
      linkedSessionIds,
      linkedUpdatedAtById,
      ...(waitingSessionIds ? { waitingSessionIds } : {}),
      hasOpenQuestions,
      nowMs,
    });

    return {
      id: space.id,
      name: space.name,
      goal: space.goal,
      projects: space.projects,
      updatedAtMs: space.updatedAtMs,
      lastActivityAtMs: facts.lastActivityAtMs,
      totalTaskCount: spaceTasks.length,
      openTaskCount: facts.openTaskCount,
      hasOpenQuestions,
      hasPendingInteraction: facts.hasPendingInteraction,
      archiveEligible: facts.archiveEligible,
      contextExcerpt: space.summary.slice(0, SPACE_EXCERPT_CHAR_CAP),
    };
  }

  private async evaluateActiveSpaces(
    spacesRaw: readonly ProactiveScanSpaceView[],
    tasksBySpace: ReadonlyMap<string, readonly (typeof bunnyAssignmentTasks.$inferSelect)[]>,
    linkedSessionIdsBySpace: ReadonlyMap<string, readonly string[]>,
    nowMs: number,
  ): Promise<EvaluatedSpaceFacts[]> {
    const waitingSessionIds = this.options.readPendingInteractionSessionIds
      ? await this.options.readPendingInteractionSessionIds()
      : undefined;
    const linkedUpdatedAtById = this.loadLinkedSessionUpdatedAtMap(linkedSessionIdsBySpace);
    const evaluated: EvaluatedSpaceFacts[] = [];
    for (const space of spacesRaw) {
      evaluated.push(
        await this.evaluateSingleActiveSpace({
          space,
          spaceTasks: tasksBySpace.get(space.id) ?? [],
          linkedSessionIds: linkedSessionIdsBySpace.get(space.id) ?? [],
          linkedUpdatedAtById,
          waitingSessionIds,
          nowMs,
        }),
      );
    }
    return evaluated;
  }

  private collectRecentManualTasks(
    allBunnyTasks: readonly (typeof bunnyAssignmentTasks.$inferSelect)[],
    spaceIdBySession: ReadonlyMap<string, string>,
    nowMs: number,
  ): {
    readonly manualTasks: ManualCompletedTaskFact[];
    readonly cronTriggeredTaskIds: Set<string>;
  } {
    const sevenDaysAgo = nowMs - MANUAL_TASK_WINDOW_MS;
    const recentCompletedRows = allBunnyTasks.filter(
      (task) =>
        task.completionState === 'completed' &&
        (task.completionAtMs ?? task.updatedAtMs) >= sevenDaysAgo &&
        (task.completionAtMs ?? task.updatedAtMs) <= nowMs,
    );
    const cronTriggeredTaskIds = detectCronTriggeredTasks(
      this.options.db,
      this.options.bunnyDb,
      recentCompletedRows,
      this.options.maxAssignerScanRows,
    );
    const manualRows = recentCompletedRows
      .filter((task) => !cronTriggeredTaskIds.has(task.sessionId))
      .sort((a, b) => (b.completionAtMs ?? b.updatedAtMs) - (a.completionAtMs ?? a.updatedAtMs));

    const sessionIdsToLookup = manualRows.map((row) => row.sessionId);
    const titleBySession = new Map<string, string>();
    if (sessionIdsToLookup.length > 0) {
      for (const rec of this.options.db
        .select({ sessionId: sessions.sessionId, title: sessions.title })
        .from(sessions)
        .where(inArray(sessions.sessionId, sessionIdsToLookup))
        .all()) {
        if (rec.title) titleBySession.set(rec.sessionId, rec.title);
      }
    }

    const manualTasks: ManualCompletedTaskFact[] = manualRows.map((task) => ({
      sessionId: task.sessionId,
      title: titleBySession.get(task.sessionId) ?? task.goal?.slice(0, 80) ?? task.sessionId,
      goal: (task.goal ?? '').slice(0, 300),
      summary: (task.completionSummary ?? '').slice(0, 360),
      ...(spaceIdBySession.has(task.sessionId)
        ? { spaceId: spaceIdBySession.get(task.sessionId) }
        : {}),
      completedAtMs: task.completionAtMs ?? task.updatedAtMs,
    }));
    return { manualTasks, cronTriggeredTaskIds };
  }

  private selectTopCandidate(input: {
    readonly rawText: string;
    readonly nowMs: number;
    readonly spaceById: ReadonlyMap<string, ProactiveScanSpaceView>;
    readonly evaluatedSpaces: readonly EvaluatedSpaceFacts[];
    readonly spaceIdBySession: ReadonlyMap<string, string>;
    readonly spaceTaskTexts: ReadonlyMap<string, string>;
    readonly manualTasks: readonly ManualCompletedTaskFact[];
    readonly cronTriggeredTaskIds: ReadonlySet<string>;
    readonly existingCrons: readonly ProactiveScanCronEntry[];
    readonly installedSkills: readonly string[];
  }): ProactiveSuggestionRecord | undefined {
    const rawCandidates = parseJsonCandidates(input.rawText);
    const evaluatedSpaceMap = new Map(input.evaluatedSpaces.map((s) => [s.id, s]));
    const manualTaskIdSet = new Set(input.manualTasks.map((t) => t.sessionId));
    const automationIndex = buildExistingAutomationIndex(
      input.existingCrons,
      input.installedSkills,
    );
    const english = isBunnyEnglishLocale();

    const validCandidates: Array<{
      fingerprint: string;
      category: ProactiveSuggestionRecord['category'];
      confidence: number;
      payload: ProactiveSuggestionPayload;
    }> = [];

    for (const raw of rawCandidates) {
      try {
        const validated = validateAndNormalizeCandidate({
          raw,
          bunnyDb: this.options.bunnyDb,
          nowMs: input.nowMs,
          spaceById: input.spaceById,
          evaluatedSpaceMap,
          spaceIdBySession: input.spaceIdBySession,
          canMoveTask: this.options.canMoveTask,
          spaceTaskTexts: input.spaceTaskTexts,
          manualTaskIdSet,
          cronTriggeredTaskIds: input.cronTriggeredTaskIds,
          ...automationIndex,
          english,
        });
        if (validated) validCandidates.push(validated);
      } catch (error) {
        this.options.warn(error);
      }
    }

    validCandidates.sort((left, right) => {
      const pDiff = categoryPriority(right.category) - categoryPriority(left.category);
      return pDiff !== 0 ? pDiff : right.confidence - left.confidence;
    });

    const winner = validCandidates[0];
    if (!winner) return undefined;
    return upsertSingleProactiveCandidate(this.options.bunnyDb, {
      fingerprint: winner.fingerprint,
      category: winner.category,
      confidence: winner.confidence,
      payload: winner.payload,
      nowMs: input.nowMs,
    });
  }

  private checkPreScanGates(nowMs: number): {
    readonly expiredCandidates: number;
    readonly skipReason?: string;
  } {
    const expiredCandidates = expireStaleProactiveCandidates(this.options.bunnyDb, nowMs);
    if (readActiveProactiveCandidate(this.options.bunnyDb, nowMs)) {
      updateBunnyProactiveBriefState(this.options.bunnyDb, { lastIdleScanAtMs: nowMs });
      return { expiredCandidates, skipReason: 'candidate-pool-occupied' };
    }
    const briefState = readBunnyProactiveBriefState(this.options.bunnyDb);
    if (!canShowProactiveSuggestionNow(briefState.lastSuggestionShownAtMs, nowMs)) {
      updateBunnyProactiveBriefState(this.options.bunnyDb, { lastIdleScanAtMs: nowMs });
      return { expiredCandidates, skipReason: 'suggestion-shown-recently' };
    }
    return { expiredCandidates };
  }

  private loadTaskAndSpaceIndex() {
    const spacesRaw = this.options.listActiveSpaces();
    const spaceById = new Map(spacesRaw.map((space) => [space.id, space]));
    const allBunnyTasks = this.options.bunnyDb
      .select()
      .from(bunnyAssignmentTasks)
      .where(eq(bunnyAssignmentTasks.assignerAgentName, 'bunny'))
      .all();
    const spaceLinks = this.options.bunnyDb.select().from(bunnySpaceSessions).all();
    const spaceIdBySession = new Map(spaceLinks.map((row) => [row.sessionId, row.spaceId]));
    const linkedSessionIdsBySpace = new Map<string, string[]>();
    for (const link of spaceLinks) {
      const list = linkedSessionIdsBySpace.get(link.spaceId) ?? [];
      list.push(link.sessionId);
      linkedSessionIdsBySpace.set(link.spaceId, list);
    }
    const tasksBySpace = new Map<string, (typeof bunnyAssignmentTasks.$inferSelect)[]>();
    for (const task of allBunnyTasks) {
      const sid = spaceIdBySession.get(task.sessionId);
      if (!sid) continue;
      const list = tasksBySpace.get(sid) ?? [];
      list.push(task);
      tasksBySpace.set(sid, list);
    }
    return {
      spacesRaw,
      spaceById,
      allBunnyTasks,
      spaceIdBySession,
      linkedSessionIdsBySpace,
      tasksBySpace,
    };
  }

  private buildSpaceTaskTexts(
    tasksBySpace: ReadonlyMap<string, readonly (typeof bunnyAssignmentTasks.$inferSelect)[]>,
  ): Map<string, string> {
    const spaceTaskTexts = new Map<string, string>();
    for (const [sid, tasks] of tasksBySpace.entries()) {
      const joined = joinSpaceTaskText(tasks);
      if (joined) spaceTaskTexts.set(sid, joined);
    }
    return spaceTaskTexts;
  }

  private async resolveScanBudgetTokens(mainSessionId: string): Promise<number> {
    const modelLimits = (await this.options.resolveModelLimits?.(mainSessionId)) ?? {};
    const envelope = resolveProactiveContextEnvelope(modelLimits);
    return computeProactiveScanQuotaTokens(envelope.effectiveWindow);
  }

  private async executeActiveScanWindow(
    mainSessionId: string,
    nowMs: number,
    expiredCandidates: number,
  ): Promise<ProactiveScanRunOutcome> {
    const startResetEpoch = this.resetEpoch;
    const {
      spacesRaw,
      spaceById,
      allBunnyTasks,
      spaceIdBySession,
      linkedSessionIdsBySpace,
      tasksBySpace,
    } = this.loadTaskAndSpaceIndex();
    const evaluatedSpaces = await this.evaluateActiveSpaces(
      spacesRaw,
      tasksBySpace,
      linkedSessionIdsBySpace,
      nowMs,
    );
    const { manualTasks, cronTriggeredTaskIds } = this.collectRecentManualTasks(
      allBunnyTasks,
      spaceIdBySession,
      nowMs,
    );
    if (manualTasks.length < 2 && evaluatedSpaces.length < 2) {
      updateBunnyProactiveBriefState(this.options.bunnyDb, { lastIdleScanAtMs: nowMs });
      return { status: 'skipped', reason: 'insufficient-activity', expiredCandidates };
    }
    const scanBudgetTokens = await this.resolveScanBudgetTokens(mainSessionId);
    const existingCrons = this.options.listBunnyCrons?.() ?? [];
    const installedSkills = [...((await this.options.listInstalledSkills?.()) ?? [])];
    const blockedFingerprints = listBlockedProactiveFingerprints(this.options.bunnyDb, nowMs);
    const briefingJson = buildBoundedScanBriefing({
      spaces: evaluatedSpaces,
      manualTasks,
      existingCrons,
      installedSkills,
      blockedFingerprints,
      budgetTokens: scanBudgetTokens,
    });
    const prompt = await this.options.readPrompt();
    const modelResult = await this.options.completeScanModel({
      prompt,
      briefing: briefingJson,
      signal: this.abort.signal,
    });
    if (this.resetEpoch !== startResetEpoch || !this.options.isBunnyEnabled()) {
      return { status: 'skipped', reason: 'reset-during-scan', expiredCandidates };
    }
    if (modelResult.status !== 'ok') {
      return {
        status: 'skipped',
        reason: modelResult.reason ?? 'model-skipped',
        expiredCandidates,
      };
    }
    const selectedCandidate = this.selectTopCandidate({
      rawText: modelResult.text,
      nowMs,
      spaceById,
      evaluatedSpaces,
      spaceIdBySession,
      spaceTaskTexts: this.buildSpaceTaskTexts(tasksBySpace),
      manualTasks,
      cronTriggeredTaskIds,
      existingCrons,
      installedSkills,
    });
    updateBunnyProactiveBriefState(this.options.bunnyDb, { lastIdleScanAtMs: nowMs });
    return {
      status: 'ok',
      expiredCandidates,
      ...(selectedCandidate ? { selectedCandidate } : {}),
    };
  }

  async run(options?: { skipIntervalGate?: boolean }): Promise<ProactiveScanRunOutcome> {
    const nowMs = this.options.nowMs();
    const entry = this.checkRunEntryGate(nowMs, options?.skipIntervalGate);
    if (!entry.ok) return { status: 'skipped', reason: entry.reason };

    this.running = true;
    try {
      const preGate = this.checkPreScanGates(nowMs);
      if (preGate.skipReason) {
        return {
          status: 'skipped',
          reason: preGate.skipReason,
          expiredCandidates: preGate.expiredCandidates,
        };
      }
      return await this.executeActiveScanWindow(
        entry.mainSessionId,
        nowMs,
        preGate.expiredCandidates,
      );
    } finally {
      this.running = false;
    }
  }
}

/**
 * Coordinates the 30-minute idle maintenance window:
 * 1) Checks Bunny enabled, active main conversation, cross-day & >= 20h interval, and both
 *    5-hour and weekly managed subscription quotas >= 20% (fusing immediately with 0 LLM calls
 *    when either window is < 20%).
 * 2) Runs `BunnySpaceTidyService.run()` first, then `BunnyProactiveScanService.run()`, serially
 *    on the background channel using `defaultModel` + `reasoningEffort: 'low'`.
 */
export class BunnyIdleUpkeepCoordinator {
  private running = false;
  private closed = false;

  constructor(
    private readonly options: {
      readonly spaceTidy: {
        run(): Promise<{ status: 'ok' | 'skipped'; tidied: number; reason?: string }>;
        stop(): void;
      };
      readonly proactiveScan: BunnyProactiveScanService;
      readonly checkQuotaAllowed: () => Promise<{ allowed: boolean; reason?: string }>;
    },
  ) {}

  stop(): void {
    this.closed = true;
    this.options.spaceTidy.stop();
    this.options.proactiveScan.stop();
  }

  async run(): Promise<{
    readonly status: 'ok' | 'skipped';
    readonly reason?: string;
    readonly nextCheckAtMs?: number;
    readonly tidy?: { status: 'ok' | 'skipped'; tidied: number; reason?: string };
    readonly scan?: ProactiveScanRunOutcome;
  }> {
    if (this.closed) return { status: 'skipped', reason: 'stopped' };
    if (this.running) return { status: 'skipped', reason: 'already-running' };
    const gate = this.options.proactiveScan.isIdleWindowDue();
    if (!gate.due) {
      return {
        status: 'skipped',
        reason: gate.reason,
        ...(gate.nextCheckAtMs !== undefined ? { nextCheckAtMs: gate.nextCheckAtMs } : {}),
      };
    }
    this.running = true;
    try {
      const quota = await this.options.checkQuotaAllowed();
      if (!quota.allowed) {
        const reason = quota.reason ?? 'quota-below-20-percent';
        return {
          status: 'skipped',
          reason,
          ...(reason === 'quota-below-20-percent'
            ? { nextCheckAtMs: this.options.proactiveScan.currentNowMs() + 3_600_000 }
            : {}),
        };
      }
      const tidy = await this.options.spaceTidy.run();
      if (this.closed) return { status: 'skipped', reason: 'stopped', tidy };
      const scan = await this.options.proactiveScan.run({ skipIntervalGate: true });
      return { status: 'ok', tidy, scan };
    } finally {
      this.running = false;
    }
  }
}
