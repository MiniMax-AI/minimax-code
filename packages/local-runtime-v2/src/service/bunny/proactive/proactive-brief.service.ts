import { randomUUID } from 'node:crypto';
import type {
  AfterToolCallHandler,
  AgentExtension,
  TurnAssemblyCtx,
  TurnEndHandler,
} from '@mavis/agent-runtime';
import {
  readBunnyProactiveBriefState,
  readBunnySetting,
  updateBunnyProactiveBriefState,
  writeBunnySetting,
} from '../../../infra/db/bunny-store.js';
import type { BunnyInboxEvent, BunnyInboxOutcome } from '../../bunny-inbox/index.js';
import { isUserSourcedWakeReason, type TurnWakeReason } from '../../turn-system/index.js';
import { BUNNY_AGENT_NAME } from '../contracts.js';
import {
  computeBudgetedBriefTurnReminder,
  dispatchProactiveGlobalEvent,
  mapRejectedBriefSubmissionError,
  proactiveAdoptionCheckFor,
  recordProactiveAfterToolCall,
  type BunnyProactiveBriefServiceOptions,
  type DailyBriefCheckOutcome,
  type InFlightDailyEvaluation,
  type ProactiveViewportSessionTelemetry,
  type TrackedTurnSuggestion,
  type ViewportReturnOutcome,
  type ViewportReturnSnapshotInput,
} from './brief/brief-delivery-runtime.js';
import { logger as runtimeLogger } from '../../../infra/logging/logger.js';
import {
  BRIEF_MAX_LOOKBACK_MS,
  hasDailyBusinessDelta,
  type BriefFactsContext,
  type PendingTurnBriefAttachment,
} from './brief/brief-facts.js';
import {
  BRIEF_HOLD_MS,
  holdPendingBriefsAsMerge,
  releaseMergedBriefs,
  settleHeldBriefs,
  standaloneHeldBriefs,
  settleUndeliveredBriefTurn,
  type BriefSettlementDeps,
} from './brief/brief-hold-settlement.js';
import {
  extractProactiveBriefOrigin,
  findInboxRowBySeq,
  finiteNonNegativeMs,
  isExternalChannelUserTurn,
  latestMainUserMessageAtMs,
  precheckSessionReadyForStandaloneBrief,
  resolveDailyPayloadWithDeliveryEnd,
  resolveInitialBriefNotBeforeFloorMs,
  resolveUnarchivedBunnyMainSessionId,
  resolveUnarchivedBunnyMainSessionIdSync,
  turnKey,
} from './brief/brief-messages.js';
import {
  renderProactiveBriefAnchor,
  type ProactiveBriefKind,
  type ProactiveTieredBudgetMetrics,
} from './brief/brief-payload.js';
import {
  buildProactiveSuggestionAnswerContextReminder,
  buildStandaloneRollbackFromPayload,
  extractQuestionnaireAnswerRequestId,
  extractTrustedQuestionnaireRequestIdFromTurnCtx,
  rollbackUndeliveredStandaloneBrief,
  type StandaloneBriefRollbackSnapshot,
} from './brief/brief-suggestion-runtime.js';
import {
  buildIdleReturnPayload,
  checkIdleReturnGates,
  resolveIdleReturnWindow,
  staleIdleReturnReason,
  viewportReturnLogFields,
  type IdleReturnWindow,
} from './brief/idle-return.js';
import {
  DAILY_BRIEF_IDLE_THRESHOLD_MS,
  dailyBriefDueAtMs,
  dailyBriefTimingBlock,
} from './brief/daily-timing.js';

export type {
  BunnyProactiveBriefServiceOptions,
  DailyBriefCheckOutcome,
  ProactiveViewportSessionTelemetry,
  ViewportReturnOutcome,
  ViewportReturnSnapshotInput,
} from './brief/brief-delivery-runtime.js';

/** @internal */
export const PROACTIVE_BRIEF_DEFER_MS = 1_500;

const DAILY_BRIEF_HANDLER = 'bunny.proactive.dailyBrief';
const DAILY_JOB_SETTING_KEY = 'bunny.proactive.dailyJobId';
const MIN_SCHEDULER_DELAY_MS = 5_000;

export class BunnyProactiveBriefService {
  private readonly composerActiveBySession = new Map<string, boolean>();
  private readonly composerDeferredSeqs = new Set<number>();
  private readonly viewportTelemetryBySession = new Map<
    string,
    ProactiveViewportSessionTelemetry
  >();
  private readonly pendingByRequestedTurnId = new Map<string, PendingTurnBriefAttachment>();
  private readonly attachedByTurnKey = new Map<string, PendingTurnBriefAttachment>();
  private readonly standaloneRollbackByTurnKey = new Map<string, StandaloneBriefRollbackSnapshot>();
  private readonly answerRequestIdByTurnKey = new Map<string, string>();
  private readonly questionnaireWakeTurnKeys = new Set<string>();
  private readonly activeSuggestionByTurnKey = new Map<string, TrackedTurnSuggestion>();
  private inFlightDaily: InFlightDailyEvaluation | undefined;
  private readonly lastMetricsBySession = new Map<string, ProactiveTieredBudgetMetrics>();
  private readonly deliveredSendToUserTurnKeys = new Set<string>();
  private readonly excludedChannelTurnKeys = new Set<string>();
  private dailyTimerJobId: string | undefined;
  private closed = false;
  private unsubscribeEvents: (() => void) | undefined;

  readonly extension: AgentExtension;

  constructor(private readonly options: BunnyProactiveBriefServiceOptions) {
    this.extension = this.createAgentExtension();
    this.registerInboxProcessor();
    this.bindDailyScheduler();
    this.bindGlobalEvents();
  }

  private factsContext(): BriefFactsContext {
    return {
      db: this.options.db,
      bunnyDb: this.options.bunnyDb,
      listActiveSpaces: this.options.listActiveSpaces,
      deletedSpaceIds: () => this.options.deletedSpaceIds?.() ?? new Set<string>(),
      listPendingPermissions: this.options.listPendingPermissions,
      readLiveTaskStates: this.options.readLiveTaskStates,
      readPendingInteractionSessionIds: this.options.readPendingInteractionSessionIds,
      formatTaskFailureReason: this.options.formatTaskFailureReason,
      canMoveTask: this.options.canMoveTask,
      listBunnyCrons: this.options.listBunnyCrons,
      listInstalledSkills: this.options.listInstalledSkills,
    };
  }

  resetRuntimeState(): void {
    this.composerActiveBySession.clear();
    this.composerDeferredSeqs.clear();
    this.viewportTelemetryBySession.clear();
    this.pendingByRequestedTurnId.clear();
    this.attachedByTurnKey.clear();
    this.standaloneRollbackByTurnKey.clear();
    this.answerRequestIdByTurnKey.clear();
    this.questionnaireWakeTurnKeys.clear();
    this.activeSuggestionByTurnKey.clear();
    this.inFlightDaily = undefined;
    this.lastMetricsBySession.clear();
    this.deliveredSendToUserTurnKeys.clear();
    this.excludedChannelTurnKeys.clear();
    this.dailyTimerJobId = undefined;
  }

  noteUserSteering(turn: { readonly sessionId: string; readonly turnId: string }): void {
    const key = turnKey(turn.sessionId, turn.turnId);
    const tracked = this.activeSuggestionByTurnKey.get(key);
    if (tracked && !tracked.boundRequestId) {
      this.activeSuggestionByTurnKey.delete(key);
    }
  }

  lastBudgetMetrics(sessionId: string): ProactiveTieredBudgetMetrics | undefined {
    return this.lastMetricsBySession.get(sessionId);
  }

  viewportTelemetry(sessionId: string): ProactiveViewportSessionTelemetry | undefined {
    const entry = this.viewportTelemetryBySession.get(sessionId);
    return entry ? { ...entry } : undefined;
  }

  private wallInboxNowMs(): number {
    return (this.options.inboxNowMs ?? this.options.nowMs)();
  }

  isComposerActive(sessionId: string): boolean {
    return this.composerActiveBySession.get(sessionId) === true;
  }

  setComposerActive(sessionId: string, active: boolean): void {
    if (!sessionId.trim()) return;
    const prev = this.isComposerActive(sessionId);
    this.composerActiveBySession.set(sessionId, active);
    if (active || !prev || this.closed) return;
    const openRows =
      this.options.inbox.openForTarget?.({
        type: 'proactive_brief',
        targetSessionId: sessionId,
        pendingOnly: true,
      }) ?? [];
    const nowMs = this.wallInboxNowMs();
    let releasedAny = false;
    for (const row of openRows) {
      const wasDeferredByComposer = this.composerDeferredSeqs.delete(row.seq);
      const floorMs = resolveInitialBriefNotBeforeFloorMs(row, PROACTIVE_BRIEF_DEFER_MS);
      if (wasDeferredByComposer && nowMs >= floorMs) {
        this.options.inbox.dueNow(row.dedupeKey);
        releasedAny = true;
      }
    }
    if (releasedAny) this.options.inbox.recheck(sessionId);
  }

  recordViewportLeave(input: { readonly sessionId: string; readonly leftAtMs?: number }): void {
    const atMs = finiteNonNegativeMs(input.leftAtMs) ?? this.options.nowMs();
    if (input.sessionId.trim()) {
      this.composerActiveBySession.set(input.sessionId, false);
      const current = this.viewportTelemetryBySession.get(input.sessionId) ?? {
        leaveCount: 0,
        returnCount: 0,
      };
      this.viewportTelemetryBySession.set(input.sessionId, {
        ...current,
        leaveCount: current.leaveCount + 1,
        lastLeaveAtMs: atMs,
      });
    }
    try {
      const stored = readBunnyProactiveBriefState(this.options.bunnyDb).leftAtMs ?? 0;
      updateBunnyProactiveBriefState(this.options.bunnyDb, { leftAtMs: Math.max(stored, atMs) });
    } catch (error) {
      this.options.warn?.(error);
    }
  }

  recordUserActivity(atMs = this.options.nowMs()): void {
    try {
      const safeAt = Math.max(0, Math.trunc(atMs));
      const current = readBunnyProactiveBriefState(this.options.bunnyDb);
      if (safeAt >= current.lastUserActiveAtMs) {
        updateBunnyProactiveBriefState(this.options.bunnyDb, { lastUserActiveAtMs: safeAt });
      }
      this.armDailyTimer();
    } catch (error) {
      this.options.warn?.(error);
    }
  }

  private computeNextDailyRunAtMs(): number | undefined {
    const state = readBunnyProactiveBriefState(this.options.bunnyDb);
    const baseActiveAt =
      state.lastUserActiveAtMs > 0
        ? state.lastUserActiveAtMs
        : latestMainUserMessageAtMs(this.options.db, this.syncLookupMainSessionId());
    if (baseActiveAt <= 0) return undefined;
    return Math.max(
      this.options.nowMs() + MIN_SCHEDULER_DELAY_MS,
      dailyBriefDueAtMs(state, baseActiveAt),
    );
  }

  armDailyTimer(minDelayMs = MIN_SCHEDULER_DELAY_MS): void {
    const scheduler = this.options.scheduler;
    if (this.closed || !scheduler || !this.options.isBunnyEnabled()) return;
    const computed = this.computeNextDailyRunAtMs();
    if (computed === undefined) return;
    const runAtMs = Math.max(
      computed,
      this.options.nowMs() + Math.max(MIN_SCHEDULER_DELAY_MS, minDelayMs),
    );
    const schedule = { kind: 'once' as const, runAtMs };
    try {
      this.dailyTimerJobId ??= readBunnySetting<string>(
        this.options.bunnyDb,
        DAILY_JOB_SETTING_KEY,
      );
      if (this.dailyTimerJobId && scheduler.get(this.dailyTimerJobId)) {
        scheduler.reschedule(this.dailyTimerJobId, schedule);
      } else {
        this.dailyTimerJobId = scheduler.schedule(DAILY_BRIEF_HANDLER, schedule);
        writeBunnySetting(this.options.bunnyDb, DAILY_JOB_SETTING_KEY, this.dailyTimerJobId);
      }
    } catch (error) {
      this.options.warn?.(error);
    }
  }

  private hasOpenBriefInInbox(mainSessionId: string): boolean {
    const existing =
      this.options.inbox.openForTarget?.({
        type: 'proactive_brief',
        targetSessionId: mainSessionId,
      }) ?? [];
    return existing.some((row) => row.payload['awaitUserConfluenceOnly'] !== true);
  }

  private checkDailyTimingGates(
    mainSessionId: string,
    nowMs: number,
  ): DailyBriefCheckOutcome | undefined {
    const state = readBunnyProactiveBriefState(this.options.bunnyDb);
    const lastActiveAtMs =
      state.lastUserActiveAtMs > 0
        ? state.lastUserActiveAtMs
        : latestMainUserMessageAtMs(this.options.db, mainSessionId);
    const blocked = dailyBriefTimingBlock(state, lastActiveAtMs, nowMs);
    if (blocked) {
      this.armDailyTimer();
      return { enqueued: false, ...blocked };
    }
    return this.hasOpenBriefInInbox(mainSessionId)
      ? { enqueued: false, reason: 'already-open-in-inbox' }
      : undefined;
  }

  private supersedePendingBriefs(mainSessionId: string, excludeSeq?: number): void {
    const openRows =
      this.options.inbox.openForTarget?.({
        type: 'proactive_brief',
        targetSessionId: mainSessionId,
        pendingOnly: true,
      }) ?? [];
    for (const row of openRows) {
      if (excludeSeq !== undefined && row.seq >= excludeSeq) continue;
      this.options.inbox.bypass(row.seq);
      this.composerDeferredSeqs.delete(row.seq);
    }
  }

  private enqueueDailyInboxRow(
    mainSessionId: string,
    windowStartMs: number,
    nowMs: number,
    options?: { readonly hasExplicitNow?: boolean; readonly deferMs?: number },
  ): DailyBriefCheckOutcome {
    const prevState = readBunnyProactiveBriefState(this.options.bunnyDb);
    const deferMs = Math.max(0, Math.trunc(options?.deferMs ?? 0));
    const inboxBaseMs = options?.hasExplicitNow ? this.wallInboxNowMs() : nowMs;
    const notBeforeMs = inboxBaseMs + deferMs;
    this.supersedePendingBriefs(mainSessionId);
    const inserted = this.options.inbox.append({
      type: 'proactive_brief',
      producer: 'runtime',
      targetSessionId: mainSessionId,
      dedupeKey: `proactive_brief:daily:${mainSessionId}:${nowMs}`,
      notBeforeMs,
      payload: {
        kind: 'daily',
        windowStartMs,
        windowEndMs: nowMs,
        enqueuedAtMs: nowMs,
        initialNotBeforeMs: notBeforeMs,
        previousLastBriefAtMs: prevState.lastBriefAtMs,
        previousLastDailyBriefAtMs: prevState.lastDailyBriefAtMs ?? null,
      },
    });
    if (!inserted) return { enqueued: false, reason: 'duplicate-dedupe-key' };
    this.supersedePendingBriefs(mainSessionId, inserted.seq);
    updateBunnyProactiveBriefState(this.options.bunnyDb, {
      lastDailyBriefAtMs: nowMs,
      lastBriefAtMs: nowMs,
    });
    this.armDailyTimer();
    return { enqueued: true, seq: inserted.seq, notBeforeMs };
  }

  private async checkDailyQuotaRejection(
    mainSessionId: string,
  ): Promise<DailyBriefCheckOutcome | undefined> {
    if (!this.options.checkDailyManagedQuotaAllowed) return undefined;
    const quotaGate = await this.options.checkDailyManagedQuotaAllowed(mainSessionId);
    return quotaGate.allowed
      ? undefined
      : { enqueued: false, reason: quotaGate.reason ?? 'quota-below-20-percent' };
  }

  private checkDailyBusinessWindow(
    mainSessionId: string,
    nowMs: number,
  ): { readonly ok: true; readonly windowStartMs: number } | { readonly ok: false } {
    const lastDaily = readBunnyProactiveBriefState(this.options.bunnyDb).lastDailyBriefAtMs;
    const windowStartMs = Math.max(lastDaily ?? 0, nowMs - BRIEF_MAX_LOOKBACK_MS);
    const hasDelta = hasDailyBusinessDelta({
      ctx: this.factsContext(),
      mainSessionId,
      windowStartMs,
      windowEndMs: nowMs,
      exclusiveStart: Boolean(lastDaily && windowStartMs === lastDaily),
    });
    return hasDelta ? { ok: true, windowStartMs } : { ok: false };
  }

  private checkDailyGatesAndWindow(
    mainSessionId: string,
    nowMs: number,
  ):
    | { readonly ok: true; readonly windowStartMs: number }
    | { readonly ok: false; readonly outcome: DailyBriefCheckOutcome } {
    const blocked = this.checkDailyTimingGates(mainSessionId, nowMs);
    if (blocked) return { ok: false, outcome: blocked };
    const delta = this.checkDailyBusinessWindow(mainSessionId, nowMs);
    if (!delta.ok) return { ok: false, outcome: { enqueued: false, reason: 'no-business-delta' } };
    return { ok: true, windowStartMs: delta.windowStartMs };
  }

  private resolvePostQuotaCommitNowMs(
    entry: InFlightDailyEvaluation,
    startedWallMs: number,
  ): number {
    const currentWallMs = this.options.nowMs();
    if (entry.explicitNowMs === undefined) return currentWallMs;
    return entry.explicitNowMs + Math.max(0, currentWallMs - startedWallMs);
  }

  private async runSingleFlightDailyEvaluation(
    entry: InFlightDailyEvaluation,
  ): Promise<DailyBriefCheckOutcome> {
    const startedWallMs = this.options.nowMs();
    try {
      const mainSessionId = await this.resolveUnarchivedMainSessionId();
      if (!mainSessionId) return { enqueued: false, reason: 'no-main-session' };

      const preCheck = this.checkDailyGatesAndWindow(
        mainSessionId,
        entry.explicitNowMs ?? startedWallMs,
      );
      if (!preCheck.ok) return preCheck.outcome;

      const quotaRejected = await this.checkDailyQuotaRejection(mainSessionId);
      if (quotaRejected) return quotaRejected;
      if (this.closed || !this.options.isBunnyEnabled()) {
        return { enqueued: false, reason: 'bunny-disabled' };
      }
      if ((await this.resolveUnarchivedMainSessionId()) !== mainSessionId) {
        return { enqueued: false, reason: 'no-main-session' };
      }

      const commitNowMs = this.resolvePostQuotaCommitNowMs(entry, startedWallMs);
      const postCheck = this.checkDailyGatesAndWindow(mainSessionId, commitNowMs);
      if (!postCheck.ok) return postCheck.outcome;

      return this.enqueueDailyInboxRow(mainSessionId, postCheck.windowStartMs, commitNowMs, {
        hasExplicitNow: entry.hasExplicitNow,
        deferMs: entry.maxDeferMs,
      });
    } finally {
      if (this.inFlightDaily === entry) {
        this.inFlightDaily = undefined;
      }
    }
  }

  evaluateDailyBriefNow(options?: {
    readonly nowMs?: number;
    readonly deferMs?: number;
  }): Promise<DailyBriefCheckOutcome> {
    if (this.closed || !this.options.isBunnyEnabled()) {
      return Promise.resolve({ enqueued: false, reason: 'bunny-disabled' });
    }
    const requestedDeferMs = Math.max(0, Math.trunc(options?.deferMs ?? 0));
    const explicitNowMs = finiteNonNegativeMs(options?.nowMs);
    if (this.inFlightDaily) {
      this.inFlightDaily.maxDeferMs = Math.max(this.inFlightDaily.maxDeferMs, requestedDeferMs);
      if (explicitNowMs !== undefined) {
        this.inFlightDaily.hasExplicitNow = true;
        this.inFlightDaily.explicitNowMs = Math.max(
          this.inFlightDaily.explicitNowMs ?? 0,
          explicitNowMs,
        );
      }
      return this.inFlightDaily.promise;
    }

    const entry: InFlightDailyEvaluation = {
      promise: Promise.resolve({ enqueued: false }),
      maxDeferMs: requestedDeferMs,
      hasExplicitNow: explicitNowMs !== undefined,
      ...(explicitNowMs !== undefined ? { explicitNowMs } : {}),
    };
    this.inFlightDaily = entry;
    entry.promise = this.runSingleFlightDailyEvaluation(entry);
    return entry.promise;
  }

  private recordViewportReturnTelemetry(
    input: ViewportReturnSnapshotInput,
    timing: { readonly returnedAtMs: number; readonly leftAtMs: number | undefined },
    outcome: ViewportReturnOutcome,
  ): ViewportReturnOutcome {
    if (!input.sessionId.trim()) return outcome;
    const current = this.viewportTelemetryBySession.get(input.sessionId) ?? {
      leaveCount: 0,
      returnCount: 0,
    };
    this.viewportTelemetryBySession.set(input.sessionId, {
      ...current,
      returnCount: current.returnCount + 1,
      lastReturn: {
        ...(timing.leftAtMs !== undefined ? { leftAtMs: timing.leftAtMs } : {}),
        returnedAtMs: timing.returnedAtMs,
        openingUnreadCount: Math.max(0, Math.trunc(input.openingUnreadCount || 0)),
        unreadMessageIds: [...input.unreadMessageIds].filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
        composerActive: input.composerActive === true,
        outcome,
      },
    });
    return outcome;
  }

  private enqueueIdleReturnRow(
    mainSessionId: string,
    input: ViewportReturnSnapshotInput,
    timing: {
      readonly window: IdleReturnWindow;
      readonly unreadMessageIds: readonly string[];
      readonly returnedAtMs: number;
      readonly openingUnreadCount: number;
      readonly composerActive: boolean;
    },
  ): ViewportReturnOutcome {
    const prevState = readBunnyProactiveBriefState(this.options.bunnyDb);
    const inboxBaseMs =
      input.returnedAtMs !== undefined ? this.wallInboxNowMs() : timing.returnedAtMs;
    const notBeforeMs = inboxBaseMs + PROACTIVE_BRIEF_DEFER_MS;
    this.supersedePendingBriefs(mainSessionId);
    const inserted = this.options.inbox.append({
      type: 'proactive_brief',
      producer: 'runtime',
      targetSessionId: mainSessionId,
      dedupeKey: `proactive_brief:idle_task:${mainSessionId}:${timing.returnedAtMs}`,
      notBeforeMs,
      payload: buildIdleReturnPayload({ ...timing, notBeforeMs, previousState: prevState }),
    });
    if (!inserted) return { enqueued: false, reason: 'duplicate-dedupe-key' };
    this.supersedePendingBriefs(mainSessionId, inserted.seq);
    updateBunnyProactiveBriefState(this.options.bunnyDb, { lastBriefAtMs: timing.returnedAtMs });
    return { enqueued: true, kind: 'idle_task', seq: inserted.seq, notBeforeMs };
  }

  async reportViewportReturn(input: ViewportReturnSnapshotInput): Promise<ViewportReturnOutcome> {
    const composerActive = input.composerActive === true;
    this.setComposerActive(input.sessionId, composerActive);
    const returnedAtMs = finiteNonNegativeMs(input.returnedAtMs) ?? this.options.nowMs();
    const clientLeftAtMs = finiteNonNegativeMs(input.leftAtMs);
    const finish = (leftAtMs: number | undefined, outcome: ViewportReturnOutcome) =>
      this.recordViewportReturnTelemetry(input, { returnedAtMs, leftAtMs }, outcome);

    if (this.closed || !this.options.isBunnyEnabled()) {
      return finish(clientLeftAtMs, { enqueued: false, reason: 'bunny-disabled' });
    }
    const mainSessionId = await this.resolveUnarchivedMainSessionId();
    if (!mainSessionId || mainSessionId !== input.sessionId) {
      return finish(clientLeftAtMs, { enqueued: false, reason: 'not-active-main-session' });
    }

    const state = readBunnyProactiveBriefState(this.options.bunnyDb);
    const window = resolveIdleReturnWindow({
      persistedLeftAtMs: state.leftAtMs,
      clientLeftAtMs,
      lastViewportReturnAtMs: state.lastViewportReturnAtMs,
      lastUserActiveAtMs: state.lastUserActiveAtMs,
      lastBriefAtMs: state.lastBriefAtMs,
      returnedAtMs,
    });
    updateBunnyProactiveBriefState(this.options.bunnyDb, {
      leftAtMs: null,
      lastViewportReturnAtMs: Math.max(state.lastViewportReturnAtMs ?? 0, returnedAtMs),
    });
    const openingUnreadCount = Math.max(0, Math.trunc(input.openingUnreadCount || 0));
    const decided = (outcome: ViewportReturnOutcome, unreadCount?: number) => {
      this.logInfo(
        viewportReturnLogFields({
          sessionId: input.sessionId,
          state,
          clientLeftAtMs,
          window,
          returnedAtMs,
          openingUnreadCount,
          unreadCount,
          outcome,
        }),
        '[bunny-proactive] viewport return',
      );
      return finish(window?.leftAtMs ?? clientLeftAtMs, outcome);
    };

    const dailyOutcome = await this.evaluateDailyBriefNow({
      nowMs: returnedAtMs,
      deferMs: PROACTIVE_BRIEF_DEFER_MS,
    });
    if (dailyOutcome.enqueued) {
      return decided({
        enqueued: true,
        kind: 'daily',
        seq: dailyOutcome.seq,
        notBeforeMs: dailyOutcome.notBeforeMs,
      });
    }

    const gate = checkIdleReturnGates({
      ctx: this.factsContext(),
      mainSessionId,
      window,
      input,
      returnedAtMs,
      hasOpenBrief: () => this.hasOpenBriefInInbox(mainSessionId),
    });
    if ('reason' in gate) return decided({ enqueued: false, reason: gate.reason });
    return decided(
      this.enqueueIdleReturnRow(mainSessionId, input, {
        window: gate.window,
        unreadMessageIds: gate.unreadMessageIds,
        returnedAtMs,
        openingUnreadCount,
        composerActive,
      }),
      gate.unreadCount,
    );
  }

  private attachStandaloneBriefTurn(key: string, sessionId: string, origin: unknown): void {
    const originBrief = extractProactiveBriefOrigin(origin);
    const seq = originBrief?.inboxSeq;
    const inboxRow =
      typeof seq === 'number' ? findInboxRowBySeq(this.options.bunnyDb, sessionId, seq) : undefined;
    const kind: ProactiveBriefKind =
      originBrief?.kind === 'idle_task' || inboxRow?.payload['kind'] === 'idle_task'
        ? 'idle_task'
        : 'daily';
    const payload: Readonly<Record<string, unknown>> = inboxRow?.payload ?? originBrief ?? { kind };
    const deliveredAtMs = finiteNonNegativeMs(payload['deliveredAtMs']) ?? this.options.nowMs();
    this.attachedByTurnKey.set(key, {
      kind,
      mergedWithUserInput: false,
      payload,
      ...(typeof seq === 'number'
        ? { inboxSeq: seq, heldMerge: standaloneHeldBriefs(seq, payload, kind, deliveredAtMs) }
        : {}),
    });
    this.standaloneRollbackByTurnKey.set(
      key,
      buildStandaloneRollbackFromPayload(payload, kind, deliveredAtMs),
    );
  }

  private holdAndMergePendingBriefs(key: string, sessionId: string, nowMs: number): void {
    const attachment = holdPendingBriefsAsMerge(this.settlementDeps(), {
      sessionId,
      composerDeferredSeqs: this.composerDeferredSeqs,
      nowMs,
    });
    if (attachment) this.attachedByTurnKey.set(key, attachment);
  }

  private settlementDeps(): BriefSettlementDeps {
    return {
      bunnyDb: this.options.bunnyDb,
      inbox: this.options.inbox,
      nowMs: () => this.options.nowMs(),
      wallInboxNowMs: () => this.wallInboxNowMs(),
      armDailyTimer: (minDelayMs) => this.armDailyTimer(minDelayMs),
      warn: this.options.warn,
    };
  }

  private consumeRequestedTurnAttachment(turnId: string, key: string): boolean {
    const byRequested = this.pendingByRequestedTurnId.get(turnId);
    if (!byRequested) return false;
    this.pendingByRequestedTurnId.delete(turnId);
    this.attachedByTurnKey.set(key, byRequested);
    this.standaloneRollbackByTurnKey.set(
      key,
      buildStandaloneRollbackFromPayload(
        byRequested.payload,
        byRequested.kind,
        this.options.nowMs(),
      ),
    );
    return true;
  }

  private handleUserWakeConfluence(
    key: string,
    input: {
      readonly sessionId: string;
      readonly wakeReasons: readonly TurnWakeReason[];
      readonly origin?: unknown;
      readonly source?: string;
      readonly sourceContext?: Readonly<Record<string, unknown>>;
      readonly channelAnchored?: boolean;
      readonly nowMs?: number;
    },
  ): void {
    const nowMs = finiteNonNegativeMs(input.nowMs) ?? this.options.nowMs();
    this.recordUserActivity(nowMs);
    if (input.source === 'questionnaire' || input.wakeReasons.includes('user_answer')) {
      this.questionnaireWakeTurnKeys.add(key);
    }
    const answerReqId = extractQuestionnaireAnswerRequestId(input);
    if (answerReqId) {
      this.answerRequestIdByTurnKey.set(key, answerReqId);
    }
    if (isExternalChannelUserTurn(input)) {
      this.excludedChannelTurnKeys.add(key);
      return;
    }
    this.holdAndMergePendingBriefs(key, input.sessionId, nowMs);
  }

  prepareMainTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly wakeReasons: readonly TurnWakeReason[];
    readonly origin?: unknown;
    readonly source?: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
    readonly channelAnchored?: boolean;
    readonly nowMs?: number;
  }): void {
    try {
      const key = turnKey(input.sessionId, input.turnId);
      if (this.attachedByTurnKey.has(key) || this.excludedChannelTurnKeys.has(key)) return;
      if (this.consumeRequestedTurnAttachment(input.turnId, key)) return;
      if (this.syncLookupMainSessionId() !== input.sessionId) return;
      if (input.wakeReasons.includes('brief')) {
        this.attachStandaloneBriefTurn(key, input.sessionId, input.origin);
      } else if (input.wakeReasons.some(isUserSourcedWakeReason)) {
        this.handleUserWakeConfluence(key, input);
      }
    } catch (error) {
      this.options.warn?.(error);
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;
    this.resetRuntimeState();
  }

  private registerInboxProcessor(): void {
    this.options.inbox.register('proactive_brief', {
      batch: true,
      process: async (
        events: readonly BunnyInboxEvent[],
      ): Promise<readonly BunnyInboxOutcome[]> => {
        if (events.length === 0) return [];
        const outcomes: BunnyInboxOutcome[] = [];
        const newestIdx = events.length - 1;
        for (let i = 0; i < events.length; i += 1) {
          // A hold that ran out while its Turn still runs: hold it again, never deliver it twice.
          if (this.isHeldByLiveTurn(events[i]!.seq)) {
            outcomes.push({ kind: 'held', forMs: BRIEF_HOLD_MS });
            continue;
          }
          outcomes.push(
            i < newestIdx
              ? { kind: 'skipped', reason: 'superseded' }
              : await this.deliverInboxBriefEvent(events[i]!),
          );
        }
        return outcomes;
      },
    });
  }

  private isHeldByLiveTurn(seq: number): boolean {
    for (const attachments of [this.attachedByTurnKey, this.pendingByRequestedTurnId]) {
      for (const attachment of attachments.values()) {
        if (attachment.heldMerge?.seqs.includes(seq)) return true;
      }
    }
    return false;
  }

  private precheckInboxBriefDelivery(
    mainSessionId: string,
    nowMs: number,
    eventSeq: number,
  ): BunnyInboxOutcome | undefined {
    if (this.isComposerActive(mainSessionId)) {
      this.composerDeferredSeqs.add(eventSeq);
      return { kind: 'later', atMs: nowMs + PROACTIVE_BRIEF_DEFER_MS };
    }
    this.composerDeferredSeqs.delete(eventSeq);
    return precheckSessionReadyForStandaloneBrief(this.options.db, mainSessionId);
  }

  private finalizeDeliveredBriefSubmission(
    mainSessionId: string,
    requestedTurnId: string,
    deliveredTurnId: string,
    ctx: {
      readonly event: BunnyInboxEvent;
      readonly attachment: PendingTurnBriefAttachment;
      readonly nowMs: number;
    },
  ): BunnyInboxOutcome {
    const deliveredKey = turnKey(mainSessionId, deliveredTurnId);
    if (deliveredTurnId !== requestedTurnId) {
      this.pendingByRequestedTurnId.delete(requestedTurnId);
      this.attachedByTurnKey.set(deliveredKey, ctx.attachment);
    }
    const dailyCursorMs = ctx.attachment.heldMerge?.lastDailyBriefAtMs ?? ctx.nowMs;
    this.standaloneRollbackByTurnKey.set(
      deliveredKey,
      buildStandaloneRollbackFromPayload(
        ctx.attachment.payload,
        ctx.attachment.kind,
        Math.max(ctx.nowMs, dailyCursorMs),
      ),
    );
    this.supersedePendingBriefs(mainSessionId, ctx.event.seq);
    try {
      this.options.inbox.replaceOpenPayload(ctx.event.dedupeKey, {
        ...ctx.attachment.payload,
        deliveredToTurnId: deliveredTurnId,
        deliveredAtMs: ctx.nowMs,
      });
    } catch {
      // Best-effort metadata update while the Turn holds the row.
    }
    // The Turn holds the row: its end settles it and commits the cursors (settleHeldBriefs).
    return { kind: 'held', forMs: BRIEF_HOLD_MS };
  }

  private async submitStandaloneBriefEvent(
    mainSessionId: string,
    event: BunnyInboxEvent,
    nowMs: number,
  ): Promise<BunnyInboxOutcome> {
    const kind: ProactiveBriefKind = event.payload['kind'] === 'idle_task' ? 'idle_task' : 'daily';
    const requestedTurnId = `turn_proactive_brief_${randomUUID()}`;
    const resolved = resolveDailyPayloadWithDeliveryEnd(event.payload, kind, nowMs);
    const attachment: PendingTurnBriefAttachment = {
      kind,
      mergedWithUserInput: false,
      payload: resolved.payload,
      inboxSeq: event.seq,
      heldMerge: standaloneHeldBriefs(event.seq, resolved.payload, kind, nowMs),
    };
    this.pendingByRequestedTurnId.set(requestedTurnId, attachment);
    try {
      const submission = await this.options.submitBriefTurn({
        sessionId: mainSessionId,
        requestedTurnId,
        content: renderProactiveBriefAnchor(kind),
        origin: { proactiveBrief: { kind, inboxSeq: event.seq } },
      });
      if (submission.kind !== 'delivered') {
        this.pendingByRequestedTurnId.delete(requestedTurnId);
        return submission.kind === 'compacting'
          ? { kind: 'later', atMs: nowMs + PROACTIVE_BRIEF_DEFER_MS }
          : { kind: 'wait' };
      }
      return this.finalizeDeliveredBriefSubmission(
        mainSessionId,
        requestedTurnId,
        submission.turnId,
        { event, attachment, nowMs },
      );
    } catch (error) {
      this.pendingByRequestedTurnId.delete(requestedTurnId);
      return mapRejectedBriefSubmissionError(error, nowMs, PROACTIVE_BRIEF_DEFER_MS);
    }
  }

  private rollbackSkippedInboxEvent(event: BunnyInboxEvent): void {
    const kind: ProactiveBriefKind = event.payload['kind'] === 'idle_task' ? 'idle_task' : 'daily';
    try {
      const rewound = rollbackUndeliveredStandaloneBrief(
        this.options.bunnyDb,
        buildStandaloneRollbackFromPayload(event.payload, kind),
      );
      if (rewound && kind === 'daily') this.armDailyTimer();
    } catch (error) {
      this.options.warn?.(error);
    }
  }

  private async deliverInboxBriefEvent(event: BunnyInboxEvent): Promise<BunnyInboxOutcome> {
    if (this.closed || !this.options.isBunnyEnabled()) {
      this.rollbackSkippedInboxEvent(event);
      return { kind: 'skipped', reason: 'bunny-disabled' };
    }
    const mainSessionId = await this.resolveUnarchivedMainSessionId();
    if (!mainSessionId || mainSessionId !== event.targetSessionId) {
      this.rollbackSkippedInboxEvent(event);
      return { kind: 'skipped', reason: 'not-active-main-session' };
    }
    if (event.payload['awaitUserConfluenceOnly'] === true) {
      return { kind: 'wait' };
    }
    const blocked = this.blockInboxBriefDelivery(mainSessionId, event);
    if (blocked) return blocked;
    const lowQuota = await this.skipDailyBriefOnLowQuota(mainSessionId, event);
    if (lowQuota) return lowQuota;
    // The user may have started typing or a Turn may have started while quota was checked.
    const blockedAfterQuota = this.blockInboxBriefDelivery(mainSessionId, event);
    if (blockedAfterQuota) return blockedAfterQuota;
    const stale = this.skipStaleIdleReturn(event);
    if (stale) return stale;
    return this.submitStandaloneBriefEvent(mainSessionId, event, this.options.nowMs());
  }

  private skipStaleIdleReturn(event: BunnyInboxEvent): BunnyInboxOutcome | undefined {
    if (event.payload['kind'] !== 'idle_task') return undefined;
    const state = readBunnyProactiveBriefState(this.options.bunnyDb);
    const reason = staleIdleReturnReason(event.payload, state.lastUserActiveAtMs);
    if (!reason) return undefined;
    this.rollbackSkippedInboxEvent(event);
    this.logInfo(
      {
        event: 'bunny_proactive_idle_brief_skipped',
        seq: event.seq,
        reason,
        returnedAtMs: event.payload['returnedAtMs'],
        awayStartMs: event.payload['awayStartMs'] ?? event.payload['leftAtMs'],
        lastUserActiveAtMs: state.lastUserActiveAtMs,
      },
      '[bunny-proactive] queued return brief skipped at delivery',
    );
    return { kind: 'skipped', reason };
  }

  private logInfo(fields: Record<string, unknown>, message: string): void {
    try {
      (this.options.logger ?? runtimeLogger).info?.(fields, message);
    } catch {
      // Logging must never change a brief decision.
    }
  }

  private blockInboxBriefDelivery(
    mainSessionId: string,
    event: BunnyInboxEvent,
  ): BunnyInboxOutcome | undefined {
    const blocked = this.precheckInboxBriefDelivery(mainSessionId, this.options.nowMs(), event.seq);
    if (blocked?.kind === 'skipped') this.rollbackSkippedInboxEvent(event);
    return blocked;
  }

  /**
   * A queued daily brief can wait behind a running Turn or a restart; quota may drop below the
   * 20% gate meanwhile, so check again right before the automatic Turn starts.
   */
  private async skipDailyBriefOnLowQuota(
    mainSessionId: string,
    event: BunnyInboxEvent,
  ): Promise<BunnyInboxOutcome | undefined> {
    if (event.payload['kind'] === 'idle_task') return undefined;
    const quotaRejected = await this.checkDailyQuotaRejection(mainSessionId);
    if (!quotaRejected) return undefined;
    this.rollbackSkippedInboxEvent(event);
    return { kind: 'skipped', reason: quotaRejected.reason ?? 'quota-below-20-percent' };
  }

  settleMainTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly status: 'completed' | 'failed' | 'aborted';
  }): void {
    try {
      this.settleProactiveTurnEnd(input.status, input);
    } catch (error) {
      this.options.warn?.(error);
    }
  }

  private createAgentExtension(): AgentExtension {
    const afterToolCall: AfterToolCallHandler = (event, _signal, ctx) => {
      try {
        recordProactiveAfterToolCall({
          event,
          ctx,
          options: this.options,
          deliveredSendToUserTurnKeys: this.deliveredSendToUserTurnKeys,
          activeSuggestionByTurnKey: this.activeSuggestionByTurnKey,
        });
      } catch (error) {
        this.options.warn?.(error);
      }
      return undefined;
    };

    const onTurnEnd: TurnEndHandler = (event, ctx) => {
      this.settleMainTurn({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        status:
          event.reason === 'failed' || event.reason === 'aborted' ? event.reason : 'completed',
      });
    };

    return {
      id: 'bunny-proactive-brief-reminder',
      description:
        'Attach request-only proactive briefing instructions and tiered data to the opening turn message without polluting canonical history.',
      init: (pi) => {
        pi.registerReminderProvider({
          name: 'bunny-proactive-brief',
          compute: async (ctx) => {
            if (ctx.agentName !== BUNNY_AGENT_NAME) return null;
            return this.computeTurnReminder(ctx);
          },
        });
        pi.on('after_tool_call', afterToolCall);
        pi.on('turn_end', onTurnEnd);
      },
    };
  }

  private settleProactiveTurnEnd(
    reason: string | undefined,
    ctx: { readonly sessionId: string; readonly turnId: string },
  ): void {
    const key = turnKey(ctx.sessionId, ctx.turnId);
    this.consumeRequestedTurnAttachment(ctx.turnId, key);
    const attachment = this.attachedByTurnKey.get(key);
    const standaloneRollback = this.standaloneRollbackByTurnKey.get(key);
    const deliveredToUser = this.deliveredSendToUserTurnKeys.delete(key);
    this.attachedByTurnKey.delete(key);
    this.standaloneRollbackByTurnKey.delete(key);
    this.answerRequestIdByTurnKey.delete(key);
    this.questionnaireWakeTurnKeys.delete(key);
    this.excludedChannelTurnKeys.delete(key);
    this.activeSuggestionByTurnKey.delete(key);
    const undelivered = (reason === 'failed' || reason === 'aborted') && !deliveredToUser;
    const deps = this.settlementDeps();
    if (attachment?.heldMerge) {
      settleHeldBriefs(deps, attachment.heldMerge, attachment.mergedWithUserInput, !undelivered);
    }
    if (!undelivered) return;
    settleUndeliveredBriefTurn(deps, {
      reason,
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      attachment,
      standaloneRollback,
      deferMs: PROACTIVE_BRIEF_DEFER_MS,
      retryAfterMs: DAILY_BRIEF_IDLE_THRESHOLD_MS,
    });
  }

  private resolveTurnAttachment(ctx: TurnAssemblyCtx): PendingTurnBriefAttachment | undefined {
    const key = turnKey(ctx.sessionId, ctx.turnId);
    const existing = this.attachedByTurnKey.get(key);
    if (existing) return existing;
    return this.consumeRequestedTurnAttachment(ctx.turnId, key)
      ? this.attachedByTurnKey.get(key)
      : undefined;
  }

  private currentActiveSpaceIds(): Set<string> {
    const deleted = this.options.deletedSpaceIds?.() ?? new Set<string>();
    return new Set(
      this.options
        .listActiveSpaces()
        .filter((s) => !deleted.has(s.id))
        .map((s) => s.id),
    );
  }

  private resolveSuggestionAnswerReminder(ctx: TurnAssemblyCtx): string | undefined {
    const key = turnKey(ctx.sessionId, ctx.turnId);
    const requestId =
      this.answerRequestIdByTurnKey.get(key) ??
      extractTrustedQuestionnaireRequestIdFromTurnCtx(ctx, this.questionnaireWakeTurnKeys.has(key));
    if (!requestId) return undefined;
    // Optional context: a failed read must not fail the user's own questionnaire answer Turn.
    try {
      return buildProactiveSuggestionAnswerContextReminder({
        db: this.options.db,
        bunnyDb: this.options.bunnyDb,
        sessionId: ctx.sessionId,
        requestId,
        activeSpaceIds: () => this.currentActiveSpaceIds(),
        isAdoptionStillValid: proactiveAdoptionCheckFor(this.options),
      });
    } catch (error) {
      this.options.warn?.(error);
      return undefined;
    }
  }

  private async computeTurnReminder(
    ctx: TurnAssemblyCtx,
  ): Promise<{ readonly requestOnly: true; readonly content: string } | null> {
    const attachment = this.resolveTurnAttachment(ctx);
    const answerContextBlock = this.resolveSuggestionAnswerReminder(ctx);
    const answerOnly = answerContextBlock
      ? {
          requestOnly: true as const,
          content: `<system-reminder>\n${answerContextBlock}\n</system-reminder>`,
        }
      : null;
    if (!attachment) return answerOnly;

    const key = turnKey(ctx.sessionId, ctx.turnId);
    let computed: Awaited<ReturnType<typeof computeBudgetedBriefTurnReminder>>;
    try {
      computed = await computeBudgetedBriefTurnReminder({
        db: this.options.db,
        factsContext: this.factsContext(),
        ctx,
        attachment,
        nowMs: this.options.nowMs(),
        resolveModelLimits: this.options.resolveModelLimits,
        englishLocale: this.options.englishLocale,
      });
    } catch (error) {
      // A standalone brief Turn exists only for the brief: it fails and rewinds. The user's own
      // Turn runs on without it, and the brief stays pending for later.
      if (!attachment.mergedWithUserInput) throw error;
      this.options.warn?.(error);
      this.attachedByTurnKey.delete(key);
      releaseMergedBriefs(this.settlementDeps(), attachment);
      return answerOnly;
    }
    this.lastMetricsBySession.set(ctx.sessionId, computed.metrics);
    if (computed.suggestionToTrack) {
      this.activeSuggestionByTurnKey.set(key, computed.suggestionToTrack);
    }

    return {
      requestOnly: true,
      content: answerContextBlock
        ? `${computed.reminderContent}\n<system-reminder>\n${answerContextBlock}\n</system-reminder>`
        : computed.reminderContent,
    };
  }

  private syncLookupMainSessionId(): string | undefined {
    return resolveUnarchivedBunnyMainSessionIdSync(
      this.options.db,
      this.options.getActiveMainSessionId,
    );
  }

  private resolveUnarchivedMainSessionId(): Promise<string | undefined> {
    return resolveUnarchivedBunnyMainSessionId(
      this.options.db,
      this.options.getActiveMainSessionId,
    );
  }

  private bindDailyScheduler(): void {
    this.options.scheduler?.registerHandler(DAILY_BRIEF_HANDLER, async () => {
      await this.consumeDailySchedulerWake();
    });
  }

  private async consumeDailySchedulerWake(): Promise<void> {
    try {
      const outcome = await this.evaluateDailyBriefNow();
      if (
        !outcome.enqueued &&
        outcome.reason !== 'bunny-disabled' &&
        outcome.reason !== 'no-main-session' &&
        outcome.nextCheckAtMs === undefined
      ) {
        this.armDailyTimer(DAILY_BRIEF_IDLE_THRESHOLD_MS);
      }
    } catch (error) {
      this.options.warn?.(error);
      this.armDailyTimer(DAILY_BRIEF_IDLE_THRESHOLD_MS);
    }
  }

  private bindGlobalEvents(): void {
    if (!this.options.eventBus) return;
    this.unsubscribeEvents = this.options.eventBus.subscribe({
      next: (event) => {
        if (this.closed) return;
        try {
          dispatchProactiveGlobalEvent({
            event,
            options: this.options,
            closed: this.closed,
            activeSuggestionByTurnKey: this.activeSuggestionByTurnKey,
            recordUserActivity: () => this.recordUserActivity(),
          });
        } catch (error) {
          this.options.warn?.(error);
        }
      },
    });
  }
}
