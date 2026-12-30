import type { ChalkInstance } from 'chalk';
import type {
  GlobalThreadGoal,
  GlobalThreadGoalRequestAccounting,
} from '@mavis/shared/global-events';
import type { TuiGoalResume, TuiThreadGoal } from '../../../runtime/port.js';
import { formatTuiDuration } from '../../rendering/duration.js';
import type { Component } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth, visibleWidth } from '../../rendering/text.js';
import { tuiChalk, tuiColors as colors } from '../../theme/runtime.js';

export interface TuiGoalBannerOptions {
  readonly animate?: boolean;
  readonly now?: () => number;
  readonly requestRender?: () => void;
  readonly chalk?: ChalkInstance;
}

const TICK_INTERVAL_MS = 1_000;

export class TuiGoalBanner implements Component {
  private goal: TuiThreadGoal | undefined;
  private baselineSeconds = 0;
  private baselineAtMs = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private animationPaused = false;
  private readonly animate: boolean;
  private readonly now: () => number;
  private readonly requestRender: () => void;
  private readonly chalk: ChalkInstance;

  constructor(options: TuiGoalBannerOptions = {}) {
    this.animate = options.animate ?? true;
    this.now = options.now ?? Date.now;
    this.requestRender = options.requestRender ?? (() => undefined);
    this.chalk = options.chalk ?? tuiChalk;
  }

  setGoal(goal: TuiThreadGoal | undefined): void {
    const now = this.now();
    const continuesActiveGoal =
      goal !== undefined &&
      this.goal !== undefined &&
      goal.goalId === this.goal.goalId &&
      goal.status === 'active' &&
      this.goal.status === 'active';
    // A wait freezes the counter, so carrying it over never adds waited time;
    // once the wait ends the count resumes from the runtime's `timeUsedSeconds`.
    const currentSeconds = continuesActiveGoal ? this.elapsedSeconds(now) : 0;

    this.goal = goal;
    this.baselineSeconds = goal
      ? Math.max(goal.timeUsedSeconds, continuesActiveGoal ? currentSeconds : 0)
      : 0;
    this.baselineAtMs = now;
    if (goal && goalClockRuns(goal) && this.animate && !this.animationPaused) this.startTimer();
    else this.stopTimer();
    this.requestRender();
  }

  setAnimationPaused(paused: boolean): void {
    if (this.animationPaused === paused) return;
    this.animationPaused = paused;
    if (paused) {
      this.stopTimer();
      return;
    }
    if (this.animate && this.goal && goalClockRuns(this.goal)) this.startTimer();
  }

  getGoal(): TuiThreadGoal | undefined {
    return this.goal;
  }

  invalidate(): void {}

  render(rawWidth: number): string[] {
    const width = normalizeWidth(rawWidth);
    const goal = this.goal;
    if (!goal || goal.status === 'complete' || width === 0) return [];

    const presentation = goalPresentation(goal);
    const elapsed = formatGoalTime(this.elapsedSeconds(this.now()), goal);
    const attachment = goal.hasKickoffAttachments ? ' · Attachment' : '';
    let header =
      this.chalk.hex(colors.dim)('  ') +
      this.chalk.bold.hex(presentation.color)('◎ Goal') +
      this.chalk.hex(colors.dim)(' · ') +
      this.chalk.bold.hex(presentation.color)(presentation.label) +
      this.chalk.hex(colors.muted)(` · ${elapsed} active${attachment}`);
    if (visibleWidth(header) > width) {
      header =
        this.chalk.bold.hex(presentation.color)('◎ Goal') +
        this.chalk.hex(colors.dim)(' · ') +
        this.chalk.bold.hex(presentation.color)(presentation.label) +
        this.chalk.hex(colors.muted)(` · ${elapsed}`);
    }
    const policy = goalPolicySummary(goal);
    const verification = latestVerificationSummary(goal.lastVerification);
    const objective = oneLine(goal.objective) || 'Untitled Goal';
    const actions = actionHint(goal.status);
    const lines = [fit(header, width, this.chalk)];
    const backgroundWait = backgroundWaitLine(goal);
    if (backgroundWait) lines.push(fit(backgroundWait, width, this.chalk));
    lines.push(fit(policy, width, this.chalk));
    if (verification) lines.push(fit(verification, width, this.chalk));

    if (visibleWidth(`${objective} · ${actions}`) <= width) {
      lines.push(fit(`${objective} · ${actions}`, width, this.chalk));
      return lines;
    }
    lines.push(fit(objective, width, this.chalk), fit(actions, width, this.chalk));
    return lines;
  }

  dispose(): void {
    this.stopTimer();
  }

  private elapsedSeconds(now: number): number {
    if (!this.goal || !goalClockRuns(this.goal))
      return Math.max(0, Math.floor(this.baselineSeconds));
    const liveSeconds = Math.max(0, Math.floor((now - this.baselineAtMs) / 1_000));
    return Math.max(0, Math.floor(this.baselineSeconds + liveSeconds));
  }

  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(this.requestRender, TICK_INTERVAL_MS);
    this.timer.unref();
  }

  private stopTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

export function formatGoalElapsed(rawSeconds: number): string {
  return formatTuiDuration(rawSeconds);
}

export function formatGoalCompletionReceipt(goal: GlobalThreadGoal): string {
  return [
    '✓ Goal complete',
    formatGoalTime(goal.timeUsedSeconds, goal),
    ...goalUsageItems(goal),
  ].join(' · ');
}

export function formatGoalSummary(goal: GlobalThreadGoal): string {
  const backgroundWait = backgroundWaitLine(goal);
  const lines = [
    `Goal · ${goalPresentation(goal).label}`,
    ...(backgroundWait ? [backgroundWait] : []),
    `Objective: ${oneLine(goal.objective) || 'Untitled Goal'}`,
    `Time used: ${formatGoalTime(goal.timeUsedSeconds, goal)}`,
    goalUsageItems(goal).join(' · '),
    ...tokenBreakdown(goal),
  ];
  const accounting = goalRequestAccounting(goal);
  if (accounting) lines.push(requestBreakdown(accounting));
  const verification = latestVerificationSummary(goal.lastVerification);
  if (verification) lines.push(verification);
  lines.push(actionHint(goal.status));
  return lines.join('\n');
}

/**
 * The line `/goal resume` and Goal `/retry` print for what the resume led to.
 * The flow reports a `queued` resume only once its Goal Turn starts.
 */
export function formatGoalResumeReport(resumed: Pick<TuiGoalResume, 'goal' | 'outcome'>): string {
  if (resumed.outcome === 'started' || resumed.outcome === 'queued') return 'Goal resumed.';
  if (resumed.outcome === 'waiting') {
    const wait = resumed.goal.executionWait;
    if (!wait) return 'Goal resumed.';
    const backgroundWait = backgroundWaitLine(resumed.goal);
    return backgroundWait ? `${waitLabel(wait)}\n${backgroundWait}` : waitLabel(wait);
  }
  return `Goal not resumed: it is ${statusPresentation(resumed.goal.status).label.toLowerCase()}.`;
}

function actionHint(status: GlobalThreadGoal['status']): string {
  if (status === 'active') return '/goal pause · /goal edit · /goal clear';
  if (status === 'complete') {
    return '/goal <objective> starts a new Goal · /goal clear removes this Goal';
  }
  if (status === 'budget_limited') {
    // Editing the objective resets the limits and continues the Goal.
    return '/goal edit · /goal clear';
  }
  if (status === 'paused') {
    return '/goal resume · /goal edit · /goal clear';
  }
  return '/goal resume · /goal edit · /goal clear';
}

function statusPresentation(status: GlobalThreadGoal['status']): {
  readonly label: string;
  readonly color: string;
} {
  if (status === 'active') return { label: 'Active', color: colors.orbit };
  if (status === 'paused') return { label: 'Paused', color: colors.warning };
  if (status === 'blocked') return { label: 'Blocked', color: colors.error };
  if (status === 'complete') return { label: 'Complete', color: colors.success };
  if (status === 'budget_limited') return { label: 'Budget limited', color: colors.warning };
  return { label: 'Usage limited', color: colors.warning };
}

/**
 * An `active` Goal that is parked reads as its wait, not as "Active".
 *
 * This mirrors the Desktop banner rule exactly: the wait replaces the status
 * *label* while the status keeps its own colour, because a wait is an execution
 * detail inside `active` rather than a different lifecycle state. Waits are
 * only meaningful while `active`; the runtime already forces them to null
 * elsewhere, and the status check here keeps that true even for a client fed a
 * stale projection.
 */
function goalPresentation(goal: GlobalThreadGoal): {
  readonly label: string;
  readonly color: string;
} {
  const presentation = statusPresentation(goal.status);
  const wait = goal.status === 'active' ? goal.executionWait : undefined;
  return wait ? { ...presentation, label: waitLabel(wait) } : presentation;
}

type GoalExecutionWait = NonNullable<GlobalThreadGoal['executionWait']>;

/**
 * A background wait names how many tasks hold the Goal, and an unreadable
 * task list says so instead of claiming a wait (spec G2-07). A runtime that
 * sends no task details keeps the per-reason wording.
 */
function waitLabel(wait: GoalExecutionWait): string {
  if (wait.reason === 'required_background' && wait.waitedTasks) {
    const count = wait.waitedTasks.length;
    return `Waiting for ${count} background ${count === 1 ? 'task' : 'tasks'}`;
  }
  if (wait.reason === 'dependency_unavailable' && wait.backgroundTasksUnreadable) {
    return 'Unable to read background task status';
  }
  return WAIT_LABELS[wait.reason];
}

/**
 * The line under a background wait: the waited task names, then how many of
 * the Goal's background tasks are done out of all of them (done + waiting).
 */
function backgroundWaitLine(goal: GlobalThreadGoal): string | undefined {
  const wait = goal.status === 'active' ? goal.executionWait : undefined;
  if (wait?.reason !== 'required_background' || !wait.waitedTasks) return undefined;
  const done = wait.finishedTaskCount ?? 0;
  const names = wait.waitedTasks.map((task) => oneLine(task.name) || 'Unnamed task');
  return `${names.join(', ')} · done ${done} / total ${done + wait.waitedTasks.length}`;
}

/**
 * Full-key map, deliberately not a partial lookup with a fallback: adding a
 * wait reason to the shared enum must fail this compile rather than silently
 * degrade the TUI to showing "Active" for a Goal that is in fact parked.
 * Wording tracks the Desktop `goal.banner.wait.*` strings.
 */
const WAIT_LABELS: Record<NonNullable<GlobalThreadGoal['executionWait']>['reason'], string> = {
  questionnaire: 'Waiting for your answer',
  permission: 'Waiting for permission',
  plan: 'Waiting for Plan to finish',
  required_background: 'Waiting for background tasks',
  automation_owner_conflict: 'Waiting for automation',
  dependency_unavailable: 'Waiting for a dependency',
  verification: 'Verifying the result',
  unknown: 'Waiting for requirements',
};

function goalPolicySummary(goal: TuiThreadGoal): string {
  const items = goalUsageItems(goal);
  if (goal.status === 'usage_limited') items.push(usageLimitedGuide(goal));
  return items.join(' · ');
}

/**
 * Spec §7: a scheduled automatic recovery says so, without a time or a
 * countdown; without a trusted reset time the Goal waits for a manual resume.
 */
function usageLimitedGuide(goal: TuiThreadGoal): string {
  return goal.usageRecoveryScheduled
    ? 'Goal will continue automatically after the quota resets.'
    : 'Resume after provider access recovers';
}

type GoalRequestAccounting = Required<Omit<GlobalThreadGoalRequestAccounting, 'accountingVersion'>>;

/**
 * Request accounting exists only on a Goal the runtime marks with accounting
 * version 2. Any other Goal (Cloud, or an older runtime) keeps its Turn counter;
 * the two units are never merged.
 */
function goalRequestAccounting(goal: GlobalThreadGoal): GoalRequestAccounting | undefined {
  if (goal.accountingVersion !== 2) return undefined;
  return {
    requestsUsed: counter(goal.requestsUsed),
    workRequests: counter(goal.workRequests),
    graceRequests: counter(goal.graceRequests),
    legacyTurns: counter(goal.legacyTurns),
    reservedRequests: counter(goal.reservedRequests),
    unknownRequests: counter(goal.unknownRequests),
    usageIncomplete: goal.usageIncomplete === true,
  };
}

/**
 * Spec §6.8: the Goal clock runs only while the Goal executes. Any non-active
 * status freezes it, and so does a wait (background tasks, an answer, a
 * permission, verification) inside `active`.
 */
function goalClockRuns(goal: GlobalThreadGoal): boolean {
  return goal.status === 'active' && !goal.executionWait;
}

interface GoalLimits {
  readonly tokenLimit?: number;
  readonly requestLimit?: number;
  readonly activeSecondsLimit?: number;
}

/**
 * The limits in force (spec §6.11). A runtime that resolves limits sends
 * `effectiveLimits`, where a missing member means that dimension is unlimited;
 * an older runtime does not, and only its `tokenBudget` caps the Goal.
 */
function goalLimits(goal: GlobalThreadGoal): GoalLimits {
  const effective = goal.effectiveLimits;
  if (!effective) {
    const tokenLimit = limitValue(goal.tokenBudget);
    return tokenLimit === undefined ? {} : { tokenLimit };
  }
  const tokenLimit = limitValue(effective.tokenLimit);
  const requestLimit = limitValue(effective.requestLimit);
  const activeSecondsLimit = limitValue(effective.activeSecondsLimit);
  return {
    ...(tokenLimit !== undefined ? { tokenLimit } : {}),
    ...(requestLimit !== undefined ? { requestLimit } : {}),
    ...(activeSecondsLimit !== undefined ? { activeSecondsLimit } : {}),
  };
}

function limitValue(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/** Time used, followed by the time limit in the same format when one is in force. */
function formatGoalTime(seconds: number, goal: GlobalThreadGoal): string {
  const limit = goalLimits(goal).activeSecondsLimit;
  const used = formatGoalElapsed(seconds);
  return limit === undefined ? used : `${used} / ${formatGoalElapsed(limit)}`;
}

/**
 * Tokens and this Goal's requests, or its Turns when it is not counted in
 * requests, each as "used / limit" when a limit is in force. A Goal counted in
 * Turns never shows a request limit.
 */
function goalUsageItems(goal: GlobalThreadGoal): string[] {
  const limits = goalLimits(goal);
  const accounting = goalRequestAccounting(goal);
  const incomplete = accounting?.usageIncomplete ? '+' : '';
  const tokensUsed = `${formatGoalCount(goal.tokensUsed)}${incomplete}`;
  const tokens =
    limits.tokenLimit === undefined
      ? `${tokensUsed} tokens`
      : `${tokensUsed} / ${formatGoalCount(limits.tokenLimit)} tokens`;
  if (!accounting) return [tokens, `${formatGoalCount(goal.turnsUsed)} turns`];
  const requestsUsed = formatGoalCount(accounting.requestsUsed);
  const requests =
    limits.requestLimit !== undefined
      ? `${requestsUsed} / ${formatGoalCount(limits.requestLimit)} requests`
      : `${requestsUsed} ${accounting.requestsUsed === 1 ? 'request' : 'requests'}`;
  return [tokens, requests];
}

/**
 * `/goal` summary lines under the token count, one part per line, for a Goal
 * metered in four parts (spec §5.3), leaving out a cache write the model
 * route never reported. A legacy or Cloud Goal has no breakdown and shows
 * none; the status banner and completion receipt never show it.
 */
function tokenBreakdown(goal: GlobalThreadGoal): string[] {
  const usage = goal.tokenUsage;
  if (!usage) return [];
  return [
    `  Input ${formatGoalCount(usage.inputTokens)}`,
    ...(usage.cacheWriteTokens === undefined
      ? []
      : [`  Cache write ${formatGoalCount(usage.cacheWriteTokens)}`]),
    `  Cache read ${formatGoalCount(usage.cacheReadTokens)}`,
    `  Output ${formatGoalCount(usage.outputTokens)}`,
  ];
}

/**
 * `/goal` summary line listing what the request count is made of: work and
 * wrap-up requests always (spec §4.7 lists both), unconfirmed requests when
 * there are any, then in-flight reservations (not yet in the count),
 * pre-upgrade Turns, and a missing-usage marker when present.
 */
function requestBreakdown(accounting: GoalRequestAccounting): string {
  const parts = [`work ${accounting.workRequests}`, `wrap-up ${accounting.graceRequests}`];
  if (accounting.unknownRequests > 0) parts.push(`unconfirmed ${accounting.unknownRequests}`);
  const items = [`Requests: ${accounting.requestsUsed} (${parts.join(', ')})`];
  if (accounting.reservedRequests > 0) items.push(`${accounting.reservedRequests} in flight`);
  if (accounting.legacyTurns > 0) {
    items.push(
      `${accounting.legacyTurns} ${accounting.legacyTurns === 1 ? 'turn' : 'turns'} before upgrade`,
    );
  }
  if (accounting.usageIncomplete) items.push('usage incomplete');
  return items.join(' · ');
}

function counter(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function latestVerificationSummary(
  verification: GlobalThreadGoal['lastVerification'],
): string | undefined {
  if (!verification) return undefined;
  const items = [`Latest verifier: ${verdictPresentation(verification.verdict)}`];
  if (verification.verdict === 'not_met') {
    items.push(`not-met streak ${Math.max(0, Math.floor(verification.notMetStreak))}`);
    const missing = verification.missing.map(oneLine).filter(Boolean);
    if (missing.length > 0) {
      const visible = missing.slice(0, 2).join('; ');
      const omitted = Math.max(0, missing.length - 2);
      items.push(`missing: ${visible}${omitted > 0 ? ` +${omitted}` : ''}`);
    }
  }
  return items.join(' · ');
}

function verdictPresentation(
  verdict: NonNullable<GlobalThreadGoal['lastVerification']>['verdict'],
): string {
  if (verdict === 'met') return 'Met';
  if (verdict === 'not_met') return 'Not met';
  if (verdict === 'impossible') return 'Impossible';
  return 'Inconclusive';
}

export function formatGoalCount(rawValue: number): string {
  const value = Math.max(0, Math.floor(rawValue));
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${formatCompactCount(value / 1_000)}K`;
  return `${formatCompactCount(value / 1_000_000)}M`;
}

function formatCompactCount(value: number): string {
  return value >= 10 || Number.isInteger(value) ? String(Math.round(value)) : value.toFixed(1);
}

/**
 * Annotation evidence a Goal objective carries for verification and
 * continuation. The TUI has no annotation UI and shows the objective the user
 * wrote, so the block is dropped here. Tag names mirror the Composer's
 * chat-context contract; the TUI does not depend on the UI package.
 */
const OBJECTIVE_EVIDENCE_RE =
  /<(user-provided-context|mavis-chat-context|html-selection-context|deployed-website-context)\b[^>]*>[\s\S]*?<\/\1>/gu;

function oneLine(value: string): string {
  return sanitizeTerminalText(value.replace(OBJECTIVE_EVIDENCE_RE, ''))
    .replace(/\s+/gu, ' ')
    .trim();
}

function fit(value: string, width: number, chalk: ChalkInstance): string {
  return truncateToWidth(value, width, chalk.hex(colors.dim)('…'));
}

function normalizeWidth(width: number): number {
  return Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
}
