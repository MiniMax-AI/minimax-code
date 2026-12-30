import type { AfterToolCallHandler, TurnAssemblyCtx } from '@mavis/agent-runtime';
import { ConversationTurnRejectedError } from '@mavis/conversation-contract';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import type { GlobalEvent } from '@mavis/shared/global-events';
import { ASK_USER_TOOL_NAME } from '@mavis/shared/questionnaire';
import { eq } from 'drizzle-orm';
import type { BunnyDb } from '../../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../../infra/db/client.js';
import { questionnaireRequests } from '../../../../infra/db/schema/questionnaire.js';
import { sqliteTableExists } from '../../../../infra/db/sqlite-table-exists.js';
import type { SchedulerClient } from '../../../../infra/scheduler/index.js';
import type { BunnyInbox, BunnyInboxOutcome } from '../../../bunny-inbox/index.js';
import { BUNNY_AGENT_NAME } from '../../contracts.js';
import {
  assembleRawProactiveBriefData,
  belongsToBunnySessionTree,
  hasNonEmptySpaceOpenQuestions,
  type BriefFactsContext,
  type LiveTaskStatusSnapshot,
  type PendingTurnBriefAttachment,
} from './brief-facts.js';
import {
  estimateSessionUsedTokens,
  extractQuestionnaireRequestIdFromToolResult,
  findLatestPendingQuestionnaireRequestId,
  isPendingUnansweredQuestionnaireState,
  parseQuestionnaireStatePayload,
  resolveEffectiveTurnModelLimits,
  resolveUnarchivedBunnyMainSessionIdSync,
  settleProactiveQuestionnaireById,
  turnKey,
} from './brief-messages.js';
import {
  applyProactiveBriefTieredBudget,
  renderProactiveBriefSystemReminder,
  type ProactiveBriefKind,
  type ProactiveBriefSpaceView,
  type ProactiveTieredBudgetMetrics,
} from './brief-payload.js';
import {
  createProactiveAdoptionCheck,
  doesAskUserCallMatchSuggestion,
  doesPersistedQuestionnaireMatchSuggestion,
} from './brief-suggestion-runtime.js';
import {
  computeAvailableRoomTokens,
  computeDailyBriefQuotaTokens,
  computeIdleBriefQuotaTokens,
  resolveProactiveContextEnvelope,
  type ProactiveModelWindowLimits,
} from '../budget.js';
import {
  markProactiveSuggestionShown,
  type ProactiveAdoptionCheck,
  type ProactiveSuggestionOptionsTuple,
} from '../suggestion-ledger.js';

export interface ViewportReturnSnapshotInput {
  readonly sessionId: string;
  readonly leftAtMs?: number;
  readonly returnedAtMs?: number;
  readonly openingUnreadCount: number;
  readonly unreadMessageIds: readonly string[];
  readonly composerActive: boolean;
}

export interface ViewportReturnOutcome {
  readonly enqueued: boolean;
  readonly kind?: ProactiveBriefKind;
  readonly seq?: number;
  readonly notBeforeMs?: number;
  readonly reason?: string;
}

export interface DailyBriefCheckOutcome {
  readonly enqueued: boolean;
  readonly seq?: number;
  readonly notBeforeMs?: number;
  readonly nextCheckAtMs?: number;
  readonly reason?: string;
}

export interface BunnyProactiveBriefServiceOptions {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly hasBunnyStoreData?: () => boolean;
  readonly isKnownBunnyTaskSession?: (sessionId: string) => boolean;
  readonly inbox: Pick<
    BunnyInbox,
    | 'append'
    | 'bypass'
    | 'dueNow'
    | 'endHold'
    | 'find'
    | 'hold'
    | 'openForTarget'
    | 'recheck'
    | 'register'
    | 'releaseHold'
    | 'replaceOpenPayload'
  >;
  readonly nowMs: () => number;
  readonly isBunnyEnabled: () => boolean;
  readonly getActiveMainSessionId: () => string | undefined | Promise<string | undefined>;
  readonly submitBriefTurn: (input: {
    readonly sessionId: string;
    readonly requestedTurnId: string;
    readonly content: string;
    readonly origin: Readonly<Record<string, unknown>>;
  }) => Promise<
    | { readonly kind: 'delivered'; readonly turnId: string }
    | { readonly kind: 'held' | 'compacting' }
  >;
  readonly listActiveSpaces: () => readonly ProactiveBriefSpaceView[];
  readonly deletedSpaceIds?: () => ReadonlySet<string>;
  readonly resolveModelLimits?: (sessionId: string) => Promise<Partial<ProactiveModelWindowLimits>>;
  readonly listPendingPermissions?: () => Promise<
    readonly {
      readonly requestId?: string;
      readonly sessionId: string;
      readonly toolName?: string;
      readonly reason?: string;
    }[]
  >;
  readonly readLiveTaskStates?: () => Promise<ReadonlyMap<string, LiveTaskStatusSnapshot>>;
  readonly readPendingInteractionSessionIds?: () => Promise<ReadonlySet<string>>;
  readonly formatTaskFailureReason?: (error: string) => string;
  readonly canMoveTask?: (input: {
    readonly sessionId: string;
    readonly fromSpaceId: string;
    readonly targetSpaceId: string;
  }) => boolean;
  readonly listBunnyCrons?: BriefFactsContext['listBunnyCrons'];
  readonly listInstalledSkills?: BriefFactsContext['listInstalledSkills'];
  readonly checkDailyManagedQuotaAllowed?: (
    mainSessionId: string,
  ) => Promise<{ readonly allowed: boolean; readonly reason?: string }>;
  readonly scheduler?: SchedulerClient;
  readonly eventBus?: {
    subscribe(subscriber: { next(event: GlobalEvent): void }): () => void;
  };
  readonly inboxNowMs?: () => number;
  readonly englishLocale?: () => boolean;
  readonly warn?: (error: unknown) => void;
  /** Decision log lines; defaults to the runtime log. */
  readonly logger?: {
    readonly info?: (fields: Record<string, unknown>, message: string) => void;
  };
}

export interface ProactiveViewportSessionTelemetry {
  leaveCount: number;
  lastLeaveAtMs?: number;
  returnCount: number;
  lastReturn?: {
    readonly leftAtMs?: number;
    readonly returnedAtMs: number;
    readonly openingUnreadCount: number;
    readonly unreadMessageIds: readonly string[];
    readonly composerActive: boolean;
    readonly outcome: ViewportReturnOutcome;
  };
}

export interface TrackedTurnSuggestion {
  readonly suggestionId: string;
  readonly sessionId: string;
  readonly options: ProactiveSuggestionOptionsTuple;
  boundRequestId?: string;
}

export interface InFlightDailyEvaluation {
  promise: Promise<DailyBriefCheckOutcome>;
  maxDeferMs: number;
  hasExplicitNow: boolean;
  explicitNowMs?: number;
}

export function mapRejectedBriefSubmissionError(
  error: unknown,
  nowMs: number,
  deferMs: number,
): BunnyInboxOutcome {
  if (error instanceof ConversationTurnRejectedError) {
    return error.reason === 'compaction-active'
      ? { kind: 'later', atMs: nowMs + deferMs }
      : { kind: 'wait' };
  }
  throw error;
}

export async function computeBudgetedBriefTurnReminder(input: {
  readonly db: AppDb;
  readonly factsContext: BriefFactsContext;
  readonly ctx: TurnAssemblyCtx;
  readonly attachment: PendingTurnBriefAttachment;
  readonly nowMs: number;
  readonly resolveModelLimits?: BunnyProactiveBriefServiceOptions['resolveModelLimits'];
  readonly englishLocale?: () => boolean;
}): Promise<{
  readonly reminderContent: string;
  readonly metrics: ProactiveTieredBudgetMetrics;
  readonly suggestionToTrack?: TrackedTurnSuggestion;
}> {
  const limits = await resolveEffectiveTurnModelLimits(
    input.db,
    input.ctx,
    input.resolveModelLimits,
  );
  const envelope = resolveProactiveContextEnvelope(limits);
  const usedTokens = estimateSessionUsedTokens(input.db, input.ctx);
  const availableRoomTokens = computeAvailableRoomTokens(envelope.hardLine, usedTokens);
  const quotaTokens =
    input.attachment.kind === 'daily'
      ? computeDailyBriefQuotaTokens(envelope.effectiveWindow)
      : computeIdleBriefQuotaTokens(envelope.effectiveWindow);

  const rawData = await assembleRawProactiveBriefData(
    input.factsContext,
    input.ctx.sessionId,
    input.attachment,
    input.nowMs,
  );
  const budgeted = applyProactiveBriefTieredBudget({
    data: rawData,
    quotaTokens,
    availableRoomTokens,
  });

  const suggestionToTrack = budgeted.data.proactiveSuggestion
    ? {
        suggestionId: budgeted.data.proactiveSuggestion.id,
        sessionId: input.ctx.sessionId,
        options: budgeted.data.proactiveSuggestion.options,
      }
    : undefined;

  const english = (input.englishLocale ?? isBunnyEnglishLocale)();
  const reminderContent = renderProactiveBriefSystemReminder({
    kind: input.attachment.kind,
    english,
    mergedWithUserInput: input.attachment.mergedWithUserInput,
    data: budgeted.data,
  });

  return {
    reminderContent,
    metrics: budgeted.metrics,
    ...(suggestionToTrack ? { suggestionToTrack } : {}),
  };
}

/** The answer-time re-check of an adopted space suggestion, from the service's live facts. */
export function proactiveAdoptionCheckFor(
  options: BunnyProactiveBriefServiceOptions,
): ProactiveAdoptionCheck {
  return createProactiveAdoptionCheck({
    db: options.db,
    bunnyDb: options.bunnyDb,
    listActiveSpaces: options.listActiveSpaces,
    ...(options.deletedSpaceIds ? { deletedSpaceIds: options.deletedSpaceIds } : {}),
    ...(options.canMoveTask ? { canMoveTask: options.canMoveTask } : {}),
    hasNonEmptySpaceOpenQuestions,
    nowMs: options.nowMs,
  });
}

function tryBindActiveTurnSuggestionOnPendingEvent(input: {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly activeSuggestionByTurnKey: Map<string, TrackedTurnSuggestion>;
  readonly sessionId: string;
  readonly requestId: string;
  readonly nowMs: number;
}): void {
  for (const tracked of input.activeSuggestionByTurnKey.values()) {
    if (tracked.sessionId !== input.sessionId || tracked.boundRequestId) continue;
    if (
      !doesPersistedQuestionnaireMatchSuggestion(
        input.db,
        input.sessionId,
        input.requestId,
        tracked.options,
      )
    ) {
      continue;
    }
    tracked.boundRequestId = input.requestId;
    markProactiveSuggestionShown(input.bunnyDb, {
      suggestionId: tracked.suggestionId,
      questionnaireRequestId: input.requestId,
      shownAtMs: input.nowMs,
    });
    return;
  }
}

function resolveQuestionnaireEventSessionId(
  db: AppDb,
  requestId: string,
  eventSessionId: string,
): string | undefined {
  if (eventSessionId) return eventSessionId;
  if (!requestId.trim() || !sqliteTableExists(db, 'questionnaire_requests')) return undefined;
  try {
    return db
      .select({ sessionId: questionnaireRequests.sessionId })
      .from(questionnaireRequests)
      .where(eq(questionnaireRequests.requestId, requestId.trim()))
      .get()?.sessionId;
  } catch {
    return undefined;
  }
}

interface ProactiveEventDispatchContext {
  readonly event: GlobalEvent;
  readonly options: BunnyProactiveBriefServiceOptions;
  readonly activeSuggestionByTurnKey: Map<string, TrackedTurnSuggestion>;
  readonly recordUserActivity: () => void;
  readonly mainSessionId: string | undefined;
  readonly inBunnyTree: (sessionId: string) => boolean;
}

function handleQuestionnaireDismissProactiveEvent(ctx: ProactiveEventDispatchContext): void {
  const payload = ctx.event.payload as {
    readonly requestId?: unknown;
    readonly sessionId?: unknown;
  };
  const sid = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
  if (sid && ctx.inBunnyTree(sid)) {
    ctx.recordUserActivity();
  }
  const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
  if (!ctx.mainSessionId || !requestId) return;
  if (resolveQuestionnaireEventSessionId(ctx.options.db, requestId, sid) !== ctx.mainSessionId) {
    return;
  }
  const now = ctx.options.nowMs();
  settleProactiveQuestionnaireById({
    db: ctx.options.db,
    bunnyDb: ctx.options.bunnyDb,
    requestId: payload.requestId as string,
    questionnaireStatus: 'dismissed',
    dismissedAt: now,
    isAdoptionStillValid: proactiveAdoptionCheckFor(ctx.options),
    nowMs: now,
  });
}

function isUserActedQuestionnaireState(
  parsed: ReturnType<typeof parseQuestionnaireStatePayload>,
): boolean {
  return (
    parsed.status === 'answered' ||
    parsed.status === 'submitted' ||
    parsed.dismissedAt !== undefined
  );
}

function settleMainSessionQuestionnaireState(
  ctx: ProactiveEventDispatchContext,
  parsed: ReturnType<typeof parseQuestionnaireStatePayload>,
): void {
  if (!ctx.mainSessionId || !parsed.requestId) return;
  if (
    resolveQuestionnaireEventSessionId(ctx.options.db, parsed.requestId, parsed.sessionId) !==
    ctx.mainSessionId
  ) {
    return;
  }
  settleProactiveQuestionnaireById({
    db: ctx.options.db,
    bunnyDb: ctx.options.bunnyDb,
    requestId: parsed.requestId,
    questionnaireStatus: parsed.status,
    dismissedAt: parsed.dismissedAt,
    isAdoptionStillValid: proactiveAdoptionCheckFor(ctx.options),
    nowMs: ctx.options.nowMs(),
  });
}

function handleQuestionnaireStateProactiveEvent(ctx: ProactiveEventDispatchContext): void {
  if (ctx.event.type !== 'questionnaire.state') return;
  const parsed = parseQuestionnaireStatePayload(ctx.event);
  if (isPendingUnansweredQuestionnaireState(parsed)) {
    if (ctx.mainSessionId && parsed.sessionId === ctx.mainSessionId) {
      tryBindActiveTurnSuggestionOnPendingEvent({
        db: ctx.options.db,
        bunnyDb: ctx.options.bunnyDb,
        activeSuggestionByTurnKey: ctx.activeSuggestionByTurnKey,
        sessionId: parsed.sessionId,
        requestId: parsed.requestId,
        nowMs: ctx.options.nowMs(),
      });
    }
    return;
  }
  if (
    parsed.sessionId &&
    isUserActedQuestionnaireState(parsed) &&
    ctx.inBunnyTree(parsed.sessionId)
  ) {
    ctx.recordUserActivity();
  }
  settleMainSessionQuestionnaireState(ctx, parsed);
}

const PROACTIVE_GLOBAL_EVENT_TYPES = new Set<string>([
  'permission.resolved',
  'questionnaire.dismiss',
  'questionnaire.state',
]);

function canProcessProactiveGlobalEvent(input: {
  readonly event: GlobalEvent;
  readonly options: BunnyProactiveBriefServiceOptions;
  readonly closed: boolean;
}): boolean {
  if (input.closed || !input.options.isBunnyEnabled()) return false;
  if (input.options.hasBunnyStoreData?.() === false) return false;
  return PROACTIVE_GLOBAL_EVENT_TYPES.has(input.event.type);
}

export function dispatchProactiveGlobalEvent(input: {
  readonly event: GlobalEvent;
  readonly options: BunnyProactiveBriefServiceOptions;
  readonly closed: boolean;
  readonly activeSuggestionByTurnKey: Map<string, TrackedTurnSuggestion>;
  readonly recordUserActivity: () => void;
}): void {
  if (!canProcessProactiveGlobalEvent(input)) return;
  const { event, options } = input;
  const mainSessionId = resolveUnarchivedBunnyMainSessionIdSync(
    options.db,
    options.getActiveMainSessionId,
  );
  const inBunnyTree = (sessionId: string) =>
    belongsToBunnySessionTree(options.db, options.bunnyDb, sessionId, {
      mainId: mainSessionId,
      isKnownBunnyTaskSession: options.isKnownBunnyTaskSession,
    });

  if (event.type === 'permission.resolved') {
    const payload = event.payload as { readonly sessionId?: unknown };
    if (typeof payload.sessionId === 'string' && inBunnyTree(payload.sessionId)) {
      input.recordUserActivity();
    }
    return;
  }
  const ctx: ProactiveEventDispatchContext = {
    event,
    options,
    activeSuggestionByTurnKey: input.activeSuggestionByTurnKey,
    recordUserActivity: input.recordUserActivity,
    mainSessionId,
    inBunnyTree,
  };
  if (event.type === 'questionnaire.dismiss') {
    handleQuestionnaireDismissProactiveEvent(ctx);
    return;
  }
  handleQuestionnaireStateProactiveEvent(ctx);
}

export function recordProactiveAfterToolCall(input: {
  readonly event: Parameters<AfterToolCallHandler>[0];
  readonly ctx: Parameters<AfterToolCallHandler>[2];
  readonly options: Pick<BunnyProactiveBriefServiceOptions, 'db' | 'bunnyDb' | 'nowMs'>;
  readonly deliveredSendToUserTurnKeys: Set<string>;
  readonly activeSuggestionByTurnKey: Map<string, TrackedTurnSuggestion>;
}): void {
  const { event, ctx, options } = input;
  if (ctx.agentName !== BUNNY_AGENT_NAME || event.isError) return;
  const key = turnKey(ctx.sessionId, ctx.turnId);
  if (event.toolCall.name === 'send_to_user') {
    input.deliveredSendToUserTurnKeys.add(key);
    return;
  }
  if (event.toolCall.name !== ASK_USER_TOOL_NAME) return;
  const tracked = input.activeSuggestionByTurnKey.get(key);
  if (!tracked || tracked.boundRequestId) return;
  const nowMs = options.nowMs();
  const requestId =
    extractQuestionnaireRequestIdFromToolResult(event.result) ??
    findLatestPendingQuestionnaireRequestId(options.db, ctx.sessionId, nowMs);
  if (
    !requestId ||
    !doesAskUserCallMatchSuggestion({
      db: options.db,
      sessionId: ctx.sessionId,
      toolArgs: event.toolCall.arguments,
      requestId,
      expectedOptions: tracked.options,
    })
  ) {
    return;
  }
  markProactiveSuggestionShown(options.bunnyDb, {
    suggestionId: tracked.suggestionId,
    questionnaireRequestId: requestId,
    shownAtMs: nowMs,
  });
  tracked.boundRequestId = requestId;
}
