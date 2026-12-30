import type { SubscriptionQuotaReader } from '../subscription-quota/index.js';
import type { TurnContinuationState } from '../turn-system/index.js';

/** Consecutive automatic retries after which the Runtime stops planning. */
export const QUOTA_AUTO_RESUME_MAX_AUTO_RETRY = 2;
/** An interruption older than this is never resumed automatically after a restart. */
export const QUOTA_AUTO_RESUME_STALE_MS = 24 * 60 * 60 * 1000;
/**
 * Upper bound of the random spread added on top of a reported reset instant.
 * Every Session of one account shares a single 5h window, so they all compute
 * the same arrival; without a spread they continue in the same millisecond.
 */
export const QUOTA_AUTO_RESUME_JITTER_MAX_MS = 30_000;
/** Short re-check backoff when a serial pre-flight quota read fails transiently. */
export const QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS = 60_000;

/** One Session's pending "continue when the Token Plan quota resets" plan. */
export interface QuotaAutoResumePlan {
  readonly sessionId: string;
  /** The failed Turn this plan continues; a newer Turn means the user took over. */
  readonly turnId: string;
  readonly resumeAtMs: number;
  readonly interruptedAtMs: number;
  readonly autoRetryCount: number;
  readonly modelName: string;
  readonly updatedAtMs: number;
}

/** The durable plan rows; the in-process timers only mirror what is stored here. */
export interface QuotaAutoResumePlanStorePort {
  list(): readonly QuotaAutoResumePlan[];
  get(sessionId: string): QuotaAutoResumePlan | undefined;
  upsert(plan: QuotaAutoResumePlan): void;
  delete(sessionId: string): void;
  deleteAll(): void;
}

/**
 * Which selection rule produced the model a plan would continue: an explicit
 * Session selection, or the delivered default an ordinary conversation that
 * never touched the ModelSelector falls back to.
 */
export type QuotaAutoResumeModelSource = 'session' | 'config-default';

/** The Session facts the decision needs; read through the Session owner's public reads. */
export interface QuotaAutoResumeSessionFacts {
  readonly parentSessionId?: string | null;
  readonly archived: boolean;
  readonly visibility?: 'visible' | 'hidden';
  readonly modelName?: string;
  /**
   * Absent when the Session carries no model of its own: channel, task, cron
   * and peek Sessions take theirs from the bound Agent or the task definition.
   */
  readonly modelSource?: QuotaAutoResumeModelSource;
  /** The Mini App plugin whose hidden Session this is. */
  readonly miniAppPluginId?: string;
  /** Present when this Session is a Bunny-dispatched task: open tasks resume unattended, closed ones never resume. */
  readonly bunnyAssignmentState?: 'open' | 'closed';
}

type QuotaAutoResumeContinuationState = TurnContinuationState;

export type QuotaAutoResumeMiniAppForgetReason =
  | 'miniapp-uninstalled'
  | 'miniapp-stopped'
  | 'miniapp-disabled';

export type QuotaAutoResumeSkipReason =
  | 'setting-disabled'
  | 'not-desktop-host'
  | 'session-missing'
  | 'session-archived'
  | 'bunny-task-closed'
  | 'not-root-session'
  | 'hidden-session'
  | 'goal-active'
  | 'byok-model'
  | 'history-unavailable'
  | 'quota-not-applicable'
  | 'quota-unavailable'
  | 'weekly-window-exhausted'
  | 'five-hour-window-available'
  | 'reset-time-unavailable'
  | 'auto-retry-limit-reached'
  | 'miniapp-uninstalled'
  | 'miniapp-stopped'
  | 'miniapp-disabled'
  | 'miniapp-not-running';

export type QuotaAutoResumeDeleteReason =
  | 'user-took-over'
  | 'user-cancelled'
  | 'manual-resume'
  | 'bunny-task-closed'
  | 'batch-dismissed'
  | 'setting-disabled'
  | 'session-removed'
  | 'stale-after-restart'
  | 'fired'
  | 'guard-session'
  | 'guard-miniapp-not-running'
  | 'guard-latest-turn'
  | 'guard-history'
  | 'guard-model'
  | 'continuation-rejected'
  | 'miniapp-uninstalled'
  | 'miniapp-stopped'
  | 'miniapp-disabled';

export type QuotaAutoResumeReconcileReason = 'startup' | 'wake' | 'quota-reset';

export interface QuotaAutoResumePlannedSessionView {
  readonly sessionId: string;
  readonly turnId: string;
  readonly resumeAtMs: number;
  readonly miniAppPluginId?: string;
}

export interface QuotaAutoResumePendingConfirmationView {
  readonly batchId: string;
  readonly totalCount: number;
  readonly miniAppCount: number;
  readonly sessionIds: readonly string[];
}

export interface QuotaAutoResumeStartedNoticeView {
  readonly batchId: string;
  readonly totalCount: number;
  readonly sessionId: string;
}

export interface QuotaAutoResumeActiveBatchView {
  readonly batchId: string;
  readonly totalCount: number;
  readonly activeSessionId: string | null;
  readonly activeCount?: number;
  readonly preparingSessionId?: string | null;
  readonly queuedCount: number;
  readonly queuedSessionIds?: readonly string[];
}

export interface QuotaAutoResumeStateSnapshot {
  readonly instanceId: string;
  readonly instanceStartedAtMs?: number;
  readonly revision: number;
  readonly plannedSessions: readonly QuotaAutoResumePlannedSessionView[];
  readonly pendingConfirmation: QuotaAutoResumePendingConfirmationView | null;
  readonly activeBatch: QuotaAutoResumeActiveBatchView | null;
}

export interface QuotaAutoResumeStateChangeEvent {
  readonly instanceId: string;
  readonly instanceStartedAtMs?: number;
  readonly revision: number;
  readonly plannedSessions: QuotaAutoResumePlannedSessionView[];
  readonly pendingConfirmation: {
    readonly batchId: string;
    readonly totalCount: number;
    readonly miniAppCount: number;
    readonly sessionIds: string[];
  } | null;
  readonly activeBatch?: {
    readonly batchId: string;
    readonly totalCount: number;
    readonly activeSessionId: string | null;
    readonly activeCount?: number;
    readonly preparingSessionId?: string | null;
    readonly queuedCount: number;
    readonly queuedSessionIds?: string[];
  } | null;
  readonly startedNotice?: QuotaAutoResumeStartedNoticeView;
}

export interface QuotaAutoResumeTurnRef {
  readonly sessionId: string;
  readonly turnId: string;
}

/** The one key format both the observer and the service use for a Turn. */
export function quotaAutoResumeTurnKey(turn: QuotaAutoResumeTurnRef): string {
  return `${turn.sessionId}\0${turn.turnId}`;
}

export interface QuotaAutoResumeSettlement extends QuotaAutoResumeTurnRef {
  readonly status: 'completed' | 'failed' | 'aborted';
  /** The Turn ended on the product quota code (42212). */
  readonly quotaExceeded: boolean;
}

export interface QuotaAutoResumeLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export type QuotaAutoResumeGoalInspection =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'quota-paused';
      readonly goalId: string;
      readonly updatedAt: number;
    }
  | { readonly kind: 'other-unfinished' };

export interface QuotaAutoResumePorts {
  readonly nowMs: () => number;
  /** The user setting; absent means enabled. */
  readonly enabled: () => boolean;
  /** Only a Desktop-owned Runtime may resume: no CLI or headless host attends the wait. */
  readonly desktopHost: boolean;
  readonly quota: Pick<SubscriptionQuotaReader, 'read'>;
  readonly sessions: {
    get(sessionId: string, turnId?: string): Promise<QuotaAutoResumeSessionFacts | undefined>;
    latestTurnId(sessionId: string): Promise<string | undefined>;
  };
  readonly goals: {
    hasUnfinishedGoal(sessionId: string): Promise<boolean>;
    inspect?(sessionId: string): Promise<QuotaAutoResumeGoalInspection>;
    consumeQuotaStopTurn?(sessionId: string, turnId: string): boolean;
    resumeFromQuota?(input: {
      readonly sessionId: string;
      readonly expectedGoalId: string;
      readonly expectedUpdatedAt: number;
      readonly signal?: AbortSignal;
      readonly onTurnAccepted?: (turnId: string) => void;
    }): Promise<
      { readonly accepted: true; readonly turnId?: string } | { readonly accepted: false }
    >;
    applySetting?(enabled: boolean): Promise<void>;
  };
  /** True when the Session runs a built-in account model rather than a BYOK key. */
  readonly usesBuiltinAccountModel: (modelName: string) => boolean;
  /**
   * True only while the owning Mini App currently has an active runtime. A cold,
   * stopped or disabled Mini App never resumes hidden background Sessions on its own.
   */
  readonly isMiniAppRunning?: (pluginId: string) => boolean;
  /** Publishes state changes for the Desktop banner, confirmation dialog and toast. */
  readonly onStateChanged?: (event: QuotaAutoResumeStateChangeEvent) => void;
  /** Notifies late-bound runtime observers (such as Goal projection) when planned Sessions change. */
  readonly onPlansChanged?: (plannedSessionIds: ReadonlySet<string>) => void;
  readonly continuation: {
    inspect(sessionId: string): Promise<QuotaAutoResumeContinuationState>;
    open(
      sessionId: string,
      options?: { readonly unattended?: boolean },
    ): Promise<{ readonly accepted: true; readonly turnId: string } | { readonly accepted: false }>;
    cancelOpening?(sessionId: string): void;
    /** Stops this Turn if it still runs in the Session; a no-op when it does not. */
    abortRunning(sessionId: string, turnId: string): Promise<void>;
  };
  readonly logger?: QuotaAutoResumeLogger;
  /** Test seam for the arrival spread; absent means `Math.random`. */
  readonly random?: () => number;
  /** Test seam for the one timer each plan owns. */
  readonly timers?: {
    setTimeout(handler: () => void, delayMs: number): { unref?: () => void };
    clearTimeout(handle: unknown): void;
  };
}

export interface QuotaAutoResumeManualResumeResult {
  readonly resumed: boolean;
  readonly state: QuotaAutoResumeStateSnapshot;
}

export interface QuotaAutoResumeService {
  /** A new Turn was admitted for the Session; the user is attending it again. */
  noteTurnStarted(turn: QuotaAutoResumeTurnRef): Promise<void>;
  /** Records synchronously on terminal event observation that this Turn hit 42212 and awaits settlement planning. */
  noteQuotaFailureObserved?(turn: QuotaAutoResumeTurnRef): void;
  /** Waits for an observed 42212 Turn's settlement planning to complete and reports whether a plan was created. */
  waitForTurnAutoResumePlan?(turn: QuotaAutoResumeTurnRef): Promise<boolean>;
  /** True while this Session (or specific Turn) still owns a pending plan or active opening continuation. */
  hasPendingAutoResumePlan?(sessionId: string, turnId?: string): boolean;
  /** The Turn settled durably; the only place a plan may be created. */
  settleTurn(settlement: QuotaAutoResumeSettlement): Promise<void>;
  /** Durable settlement failed and the Turn was abandoned; releases in-flight tracking without planning. */
  abandonTurn(turn: QuotaAutoResumeTurnRef): Promise<void>;
  /**
   * Startup and system-wake reconciliation of every stored plan. `quota-reset`
   * comes from a reset card restoring the quota before the window resets: each
   * plan whose account quota now has room continues sequentially.
   */
  reconcile(reason: QuotaAutoResumeReconcileReason): Promise<void>;
  /** The user setting changed; turning it off drops every plan. */
  applySetting(enabled: boolean): Promise<void>;
  /** The Session was deleted, archived or cancelled by the user. */
  forgetSession(sessionId: string, reason: QuotaAutoResumeDeleteReason): Promise<void>;
  /**
   * The Mini App was uninstalled, explicitly stopped or disabled: its Sessions
   * lose their plans, the continuations this service opened for them are aborted,
   * a Turn already running then plans nothing, and none is planned again until
   * the Session is used anew. Never rejects.
   */
  forgetMiniApp(pluginId: string, reason?: QuotaAutoResumeMiniAppForgetReason): Promise<void>;
  /** Synchronous check for whether a Session currently holds an active auto-resume plan. */
  hasPlan?(sessionId: string): boolean;
  /** Synchronous read of a Session's persisted/in-flight auto-resume plan with full metadata. */
  getPlan?(sessionId: string): QuotaAutoResumePlan | undefined;
  /** Immediately dequeues and resumes a single Session at the user's explicit request. */
  resumeSessionNow?(sessionId: string): Promise<QuotaAutoResumeManualResumeResult>;
  /** Current planned Sessions, pending confirmation batch and active serial batch. */
  getState(): Promise<QuotaAutoResumeStateSnapshot>;
  /** User approved continuing the pending confirmation batch sequentially. */
  confirmPending(batchId?: string): Promise<QuotaAutoResumeStateSnapshot>;
  /** User dismissed the pending confirmation batch, dropping those plans. */
  dismissPending(batchId?: string): Promise<QuotaAutoResumeStateSnapshot>;
  close(): void;
}
