/**
 * Pure read-only derivation of `executionPhase` and `phaseDetail` from authoritative
 * Session / BackgroundTask / SelfReminder / Permission / Questionnaire / QuotaAutoResume facts.
 *
 * No independent inbox, table, or mutable state machine: every field is computed on read
 * and stays backward-compatible with downstream consumers (e.g. MR !11971).
 */

import { createHash } from 'node:crypto';
import { QUOTA_AUTO_RESUME_MAX_AUTO_RETRY } from '../../quota-auto-resume/index.js';

const MAX_QUOTA_AUTO_RETRY_ATTEMPTS = QUOTA_AUTO_RESUME_MAX_AUTO_RETRY;

function quotaBackoffAttemptOf(
  autoRetryCount: number,
  maxAttempts = MAX_QUOTA_AUTO_RETRY_ATTEMPTS,
): number {
  return Math.min(autoRetryCount + 1, maxAttempts);
}

type AssignmentControlHolder =
  | 'task_llm'
  | 'background_work'
  | 'external_timer'
  | 'user_interaction'
  | 'runtime_recovery'
  | 'none';

export type AssignmentExecutionPhase =
  | 'queued'
  | 'llm_streaming'
  | 'background_only'
  | 'waiting_external_timer'
  | 'waiting_approval'
  | 'waiting_answer'
  | 'waiting_wrap_up_confirm'
  | 'waiting_browser_handoff'
  | 'stalled'
  | 'quota_backoff'
  | 'terminal';

export interface BackgroundWorkSummary {
  readonly activeCount: number;
  readonly subagentCount: number;
  readonly managedBashCount: number;
  readonly hasExplicitDaemon: boolean;
  readonly longestQuietMs: number;
  readonly longestQuietTaskId?: string;
  readonly taskSummaries: readonly string[];
}

export interface PendingSelfReminderFact {
  readonly cronId: string;
  readonly nextFireAtMs: number;
  readonly summary?: string;
}

export interface QuotaAutoResumePlanFact {
  readonly turnId: string;
  readonly resumeAtMs: number;
  readonly interruptedAtMs: number;
  readonly autoRetryCount: number;
  readonly modelName: string;
}

export interface AssignmentPhaseDetail {
  readonly phase: AssignmentExecutionPhase;
  readonly controlHolder: AssignmentControlHolder;
  readonly enteredAtMs: number;
  readonly background?: BackgroundWorkSummary;
  readonly reminder?: {
    readonly reminderCount: number;
    readonly nextFireAtMs: number;
    readonly cronId?: string;
    readonly summary?: string;
  };
  readonly interaction?: {
    readonly kind: 'approval' | 'answer' | 'wrap_up_confirm' | 'browser_handoff';
    readonly requestId: string;
    readonly sourceSessionId: string;
    readonly isSubagent: boolean;
    readonly summary?: string;
    readonly browserHandoffId?: string;
  };
  readonly stallOrBackoff?: {
    readonly kind: 'no_progress' | 'repeated_error' | 'hung_work' | 'quota_backoff';
    readonly reason: string;
    readonly sinceMs: number;
    readonly nextRetryAtMs?: number;
    readonly attempt?: number;
    readonly maxAttempts?: number;
  };
}

export interface BackgroundWorkItemInput {
  readonly taskId?: string;
  readonly kind?: string;
  readonly description?: string;
  readonly updatedAt?: number;
  readonly createdAt?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function backgroundTaskLabel(task: BackgroundWorkItemInput): string {
  return task.description?.trim() || task.taskId || task.kind || 'background';
}

function classifyBackgroundTask(task: BackgroundWorkItemInput): 'bash' | 'subagent' {
  return task.kind === 'bash' ? 'bash' : 'subagent';
}

export function computeBackgroundWorkSummary(
  tasks: readonly BackgroundWorkItemInput[],
  nowMs: number,
): BackgroundWorkSummary | undefined {
  if (tasks.length === 0) return undefined;
  let subagentCount = 0;
  let managedBashCount = 0;
  const hasExplicitDaemon = false;
  let longestQuietMs = 0;
  let longestQuietTaskId: string | undefined;
  const taskSummaries: string[] = [];

  for (const task of tasks) {
    const category = classifyBackgroundTask(task);
    if (category === 'bash') managedBashCount += 1;
    else subagentCount += 1;
    const quietMs = Math.max(0, nowMs - (task.updatedAt ?? task.createdAt ?? nowMs));
    if (quietMs >= longestQuietMs) {
      longestQuietMs = quietMs;
      longestQuietTaskId = task.taskId;
    }
    if (taskSummaries.length < 5) taskSummaries.push(backgroundTaskLabel(task));
  }

  return {
    activeCount: tasks.length,
    subagentCount,
    managedBashCount,
    hasExplicitDaemon,
    longestQuietMs,
    ...(longestQuietTaskId ? { longestQuietTaskId } : {}),
    taskSummaries,
  };
}

const DEFAULT_BG_SUMMARY_MAX_ITEMS = 3;
const DEFAULT_BG_SUMMARY_MAX_ITEM_LEN = 48;
const DEFAULT_BG_SUMMARY_MAX_TOTAL_LEN = 160;

function truncateInline(value: string, maxLen: number): string {
  const normalized = value.replace(/\s+/gu, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1))}…`;
}

/** Structured type counts for running background work (safe fallback without untrusted text). */
export function formatBackgroundWorkCounts(
  summary: BackgroundWorkSummary | undefined,
): string | undefined {
  if (!summary || summary.activeCount <= 0) return undefined;
  const rawDaemonCount = Math.max(
    0,
    summary.activeCount - summary.subagentCount - summary.managedBashCount,
  );
  const daemonCount = summary.hasExplicitDaemon ? Math.max(1, rawDaemonCount) : rawDaemonCount;
  const parts: string[] = [];
  if (summary.managedBashCount > 0) parts.push(`${summary.managedBashCount} 个后台命令`);
  if (summary.subagentCount > 0) parts.push(`${summary.subagentCount} 个子代理`);
  if (daemonCount > 0) parts.push(`${daemonCount} 个常驻进程`);
  if (parts.length === 0) parts.push(`${summary.activeCount} 个后台任务`);
  return parts.join('、');
}

/** Concise bounded description of active background tasks (counts + taskSummaries). */
export function formatBackgroundWorkSummary(
  summary: BackgroundWorkSummary | undefined,
  options?: {
    readonly maxItems?: number;
    readonly maxItemLength?: number;
    readonly maxTotalLength?: number;
  },
): string | undefined {
  const counts = formatBackgroundWorkCounts(summary);
  if (!counts || !summary) return undefined;
  const maxItems = options?.maxItems ?? DEFAULT_BG_SUMMARY_MAX_ITEMS;
  const maxItemLength = options?.maxItemLength ?? DEFAULT_BG_SUMMARY_MAX_ITEM_LEN;
  const maxTotalLength = options?.maxTotalLength ?? DEFAULT_BG_SUMMARY_MAX_TOTAL_LEN;
  const shown = summary.taskSummaries
    .map((item) => truncateInline(item, maxItemLength))
    .filter(Boolean)
    .slice(0, maxItems);
  if (shown.length === 0) return counts;
  const suffix = summary.activeCount > shown.length ? ` 等共 ${summary.activeCount} 项` : '';
  return truncateInline(`${counts}：${shown.join('；')}${suffix}`, maxTotalLength);
}

/** Stable fingerprint of active background work (ignores ticking `longestQuietMs`). */
export function backgroundWorkFingerprint(summary: BackgroundWorkSummary | undefined): string {
  if (!summary || summary.activeCount <= 0) return '';
  const items = summary.taskSummaries
    .map((item) => item.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .join('|');
  const digest = items ? createHash('sha256').update(items).digest('hex').slice(0, 16) : '';
  return `${summary.activeCount}/${summary.subagentCount}/${summary.managedBashCount}/${summary.hasExplicitDaemon ? 1 : 0}:${digest}`;
}

export interface DeriveAssignmentPhaseInput {
  readonly taskSessionId: string;
  readonly sessionStatus: string;
  readonly state: string;
  readonly nowMs: number;
  readonly waitingDetail?: string;
  readonly pendingPermissions?: readonly {
    readonly requestId?: string;
    readonly sessionId: string;
    readonly toolName?: string;
    readonly reason?: string;
  }[];
  readonly blockingQuestion?: {
    readonly requestId?: string;
    readonly sourceSessionId: string;
    readonly browserHandoffId?: string;
    readonly summary?: string;
  };
  readonly blockingWrapUp?: boolean;
  readonly background?: BackgroundWorkSummary;
  readonly hasPendingBackgroundDelivery?: boolean;
  readonly pendingSelfReminders?: readonly PendingSelfReminderFact[];
  readonly quotaPlan?: QuotaAutoResumePlanFact;
  readonly stalled?: boolean;
  readonly stallReason?: string;
  readonly stalledAtMs?: number;
  readonly turnStartedAt?: number;
}

type DerivedPhaseResult = {
  readonly executionPhase: AssignmentExecutionPhase;
  readonly phaseDetail: AssignmentPhaseDetail;
};

function deriveInteractionPhase(input: DeriveAssignmentPhaseInput): DerivedPhaseResult | undefined {
  const firstPerm = input.pendingPermissions?.[0];
  if (firstPerm || input.state === 'waiting_approval') {
    const sourceSessionId = firstPerm?.sessionId ?? input.taskSessionId;
    return {
      executionPhase: 'waiting_approval',
      phaseDetail: {
        phase: 'waiting_approval',
        controlHolder: 'user_interaction',
        enteredAtMs: input.nowMs,
        interaction: {
          kind: 'approval',
          requestId: firstPerm?.requestId ?? '',
          sourceSessionId,
          isSubagent: sourceSessionId !== input.taskSessionId,
          ...(input.waitingDetail ? { summary: input.waitingDetail } : {}),
        },
      },
    };
  }
  if (input.blockingQuestion) {
    return deriveQuestionPhase(input, input.blockingQuestion);
  }
  if (input.blockingWrapUp) {
    return {
      executionPhase: 'waiting_wrap_up_confirm',
      phaseDetail: {
        phase: 'waiting_wrap_up_confirm',
        controlHolder: 'user_interaction',
        enteredAtMs: input.nowMs,
        interaction: {
          kind: 'wrap_up_confirm',
          requestId: '',
          sourceSessionId: input.taskSessionId,
          isSubagent: false,
          ...(input.waitingDetail ? { summary: input.waitingDetail } : {}),
        },
      },
    };
  }
  return undefined;
}

function deriveQuestionPhase(
  input: DeriveAssignmentPhaseInput,
  question: NonNullable<DeriveAssignmentPhaseInput['blockingQuestion']>,
): DerivedPhaseResult {
  const isBrowser = Boolean(question.browserHandoffId);
  const phase: AssignmentExecutionPhase = isBrowser ? 'waiting_browser_handoff' : 'waiting_answer';
  const summary = question.summary ?? input.waitingDetail;
  return {
    executionPhase: phase,
    phaseDetail: {
      phase,
      controlHolder: 'user_interaction',
      enteredAtMs: input.nowMs,
      interaction: {
        kind: isBrowser ? 'browser_handoff' : 'answer',
        requestId: question.requestId ?? '',
        sourceSessionId: question.sourceSessionId,
        isSubagent: question.sourceSessionId !== input.taskSessionId,
        ...(summary ? { summary } : {}),
        ...(question.browserHandoffId ? { browserHandoffId: question.browserHandoffId } : {}),
      },
    },
  };
}

function deriveStalledPhase(input: DeriveAssignmentPhaseInput): DerivedPhaseResult {
  const sinceMs = input.stalledAtMs ?? input.nowMs;
  return {
    executionPhase: 'stalled',
    phaseDetail: {
      phase: 'stalled',
      controlHolder: input.sessionStatus === 'started' ? 'task_llm' : 'background_work',
      enteredAtMs: sinceMs,
      stallOrBackoff: {
        kind: 'no_progress',
        reason: input.stallReason ?? 'stalled',
        sinceMs,
      },
      ...(input.background ? { background: input.background } : {}),
    },
  };
}

function deriveRunningPhase(
  input: DeriveAssignmentPhaseInput,
  enteredAtMs: number,
): DerivedPhaseResult {
  if (input.stalled) return deriveStalledPhase(input);
  if (input.sessionStatus === 'started') {
    return {
      executionPhase: 'llm_streaming',
      phaseDetail: {
        phase: 'llm_streaming',
        controlHolder: 'task_llm',
        enteredAtMs,
        ...(input.background ? { background: input.background } : {}),
      },
    };
  }
  if (input.background || input.hasPendingBackgroundDelivery) {
    return {
      executionPhase: 'background_only',
      phaseDetail: {
        phase: 'background_only',
        controlHolder: 'background_work',
        enteredAtMs,
        ...(input.background ? { background: input.background } : {}),
      },
    };
  }
  return deriveExternalTimerPhase(input, enteredAtMs);
}

function deriveExternalTimerPhase(
  input: DeriveAssignmentPhaseInput,
  enteredAtMs: number,
): DerivedPhaseResult {
  const reminders = input.pendingSelfReminders;
  const nextReminder = reminders?.reduce<PendingSelfReminderFact | undefined>(
    (earliest, item) => (!earliest || item.nextFireAtMs < earliest.nextFireAtMs ? item : earliest),
    undefined,
  );
  if (nextReminder && reminders) {
    return {
      executionPhase: 'waiting_external_timer',
      phaseDetail: {
        phase: 'waiting_external_timer',
        controlHolder: 'external_timer',
        enteredAtMs,
        reminder: {
          reminderCount: reminders.length,
          nextFireAtMs: nextReminder.nextFireAtMs,
          cronId: nextReminder.cronId,
          ...(nextReminder.summary ? { summary: nextReminder.summary } : {}),
        },
      },
    };
  }
  return {
    executionPhase: 'llm_streaming',
    phaseDetail: { phase: 'llm_streaming', controlHolder: 'task_llm', enteredAtMs },
  };
}

export function deriveAssignmentPhase(input: DeriveAssignmentPhaseInput): DerivedPhaseResult {
  const interaction = deriveInteractionPhase(input);
  if (interaction) return interaction;
  if (input.quotaPlan) {
    return {
      executionPhase: 'quota_backoff',
      phaseDetail: {
        phase: 'quota_backoff',
        controlHolder: 'runtime_recovery',
        enteredAtMs: input.quotaPlan.interruptedAtMs,
        stallOrBackoff: {
          kind: 'quota_backoff',
          reason: `Quota auto-resume scheduled for ${input.quotaPlan.modelName}`,
          sinceMs: input.quotaPlan.interruptedAtMs,
          nextRetryAtMs: input.quotaPlan.resumeAtMs,
          attempt: quotaBackoffAttemptOf(input.quotaPlan.autoRetryCount),
          maxAttempts: MAX_QUOTA_AUTO_RETRY_ATTEMPTS,
        },
      },
    };
  }
  const enteredAtMs = input.turnStartedAt ?? input.nowMs;
  if (input.state === 'queued') {
    return {
      executionPhase: 'queued',
      phaseDetail: { phase: 'queued', controlHolder: 'none', enteredAtMs },
    };
  }
  if (input.state !== 'running') {
    return {
      executionPhase: 'terminal',
      phaseDetail: { phase: 'terminal', controlHolder: 'none', enteredAtMs },
    };
  }
  return deriveRunningPhase(input, enteredAtMs);
}

/** Applies assignment-layer queued/stalled overlays onto a derived phase result. */
export function overlayAssignmentPhase(input: {
  readonly sessionStatus: string;
  readonly nowMs: number;
  readonly existing?: AssignmentPhaseDetail;
  readonly pendingStart?: boolean;
  readonly stalled?: boolean;
  readonly stallReason?: string;
  readonly stalledAtMs?: number;
}): DerivedPhaseResult | undefined {
  if (input.pendingStart) {
    const enteredAtMs = input.existing?.enteredAtMs ?? input.nowMs;
    return {
      executionPhase: 'queued',
      phaseDetail: { phase: 'queued', controlHolder: 'none', enteredAtMs },
    };
  }
  if (!input.stalled) return undefined;
  return deriveStalledPhase({
    taskSessionId: '',
    sessionStatus: input.sessionStatus,
    state: 'running',
    nowMs: input.nowMs,
    stalled: true,
    stallReason: input.stallReason,
    stalledAtMs: input.stalledAtMs,
    background: input.existing?.background,
  });
}
