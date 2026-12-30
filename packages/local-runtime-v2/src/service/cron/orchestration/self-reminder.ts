import { createHash } from 'node:crypto';
import { formatSelfReminderName, isSelfReminderId } from '@mavis/shared/cron-purpose';
import type { SchedulerClient } from '../../../infra/scheduler/index.js';
import type {
  CronDefinitionRecord,
  CronDefinitionRepository,
  CronRunRepository,
  CronRun,
  CronSelfReminderService,
  PendingSelfReminderView,
  SelfReminderFailureEvent,
  SetSelfReminderCommand,
} from '../contracts.js';
import { CronRepositoryError } from '../errors.js';
import type { ContentSafetyReviewPort } from '@mavis/shared/local-runtime-safety';
import { assertCronContentSafe } from './content-safety.js';
import type { CronDataLifecycle } from './lifecycle.js';
import {
  finishedSelfReminders,
  orphanedCompletedSelfReminders,
  unfinishedSelfReminders,
} from './self-reminder-state.js';

/**
 * The fixed reporting line every self reminder's prompt ends with.
 *
 * Exported because the high-risk-write Skills teach the model to tell a
 * reminder it set itself from a scheduled task the user asked for by exactly
 * this ending. Exporting it lets the test that pins those Skills read the source
 * sentence instead of repeating it, so editing one side fails the build.
 *
 * @internal Exported only for that focused test; production reads it here.
 */
export const SELF_REMINDER_REPORTING_LINE =
  'Only report meaningful progress, completion, failure or required user action.';

interface SelfReminderDependencies {
  readonly reviewContent?: ContentSafetyReviewPort;
  readonly lifecycle: Pick<CronDataLifecycle, 'get' | 'create' | 'cancelSelfReminders'>;
  readonly definitions?: CronDefinitionRepository;
  readonly runs?: CronRunRepository;
  readonly scheduler: SchedulerClient;
  readonly nowMs: () => number;
  readonly resolveModel: (model: string | undefined) => string | null | undefined;
  readonly onSelfReminderCancelled?: (event: {
    readonly sessionId: string;
    readonly reminderIds: readonly string[];
  }) => void;
}

export function createSelfReminderService(deps: SelfReminderDependencies): CronSelfReminderService {
  const result = (definition: CronDefinitionRecord) => ({
    reminder_id: definition.cronId,
    task: { cronId: definition.cronId, cronName: definition.name, prompt: definition.prompt },
    active:
      definition.deletedAtMs === undefined &&
      deps.scheduler.inspect(definition.schedulerId)?.state === 'active',
  });
  return {
    async set(command) {
      validateCommand(command);
      const cronId = `self-${createHash('sha256')
        .update(JSON.stringify([command.sessionId, command.turnId, command.toolCallId]))
        .digest('hex')
        .slice(0, 32)}`;
      const existing = deps.lifecycle.get(cronId, true);
      if (existing) return result(existing);
      const nowMs = deps.nowMs();
      const runAtMs = nowMs + command.delaySeconds * 1000;
      if (!Number.isSafeInteger(runAtMs) || runAtMs > 8_640_000_000_000_000) {
        throw new CronRepositoryError(
          'CRON_INVALID_STATE',
          'delay_seconds is outside the supported date range.',
        );
      }
      await assertCronContentSafe(deps.reviewContent, command);
      // 审核期间同一 tool call 的重试可能已写入，保持 reminder 的幂等语义。
      const reviewedExisting = deps.lifecycle.get(cronId, true);
      if (reviewedExisting) return result(reviewedExisting);
      const definition = deps.lifecycle.create({
        cronId,
        agentName: command.agentName,
        name: formatSelfReminderName(cronId),
        prompt: `${command.prompt.trim()}\n\n${SELF_REMINDER_REPORTING_LINE}`,
        schedule: { kind: 'once', runAtMs },
        sessionTarget: { mode: 'sessionId', sessionId: command.sessionId },
        project: command.project,
        model: deps.resolveModel(command.model),
        nowMs,
      });
      return result(definition);
    },
    async cancel(sessionId, options) {
      if (!sessionId.trim()) {
        throw new CronRepositoryError('CRON_INVALID_STATE', 'The current session is required.');
      }
      const reminderIds = deps.lifecycle.cancelSelfReminders(
        sessionId,
        deps.nowMs(),
        options?.createdBeforeMs,
      );
      if (reminderIds.length > 0) {
        try {
          deps.onSelfReminderCancelled?.({ sessionId, reminderIds });
        } catch {
          // Best-effort observer notification must never break cancellation.
        }
      }
      return { cancelled: true, reminder_ids: reminderIds };
    },
    listPending(sessionId): readonly PendingSelfReminderView[] {
      if (!deps.definitions || !deps.runs) return [];
      const unfinished = unfinishedSelfReminders(sessionId, {
        definitions: deps.definitions,
        runs: deps.runs,
        scheduler: deps.scheduler,
      });
      const out: PendingSelfReminderView[] = [];
      for (const definition of unfinished) {
        const job = deps.scheduler.inspect(definition.schedulerId);
        if (job?.state === 'cancelled') continue;
        const nextFireAtMs =
          job?.nextRunAtMs ??
          (job?.schedule.kind === 'once' ? job.schedule.runAtMs : undefined) ??
          definition.createdAtMs;
        const summary = definition.prompt
          .replace(SELF_REMINDER_REPORTING_LINE, '')
          .trim()
          .split(/\r?\n/, 1)[0]
          ?.slice(0, 160);
        out.push({
          cronId: definition.cronId,
          nextFireAtMs,
          ...(summary ? { summary } : {}),
        });
      }
      return out;
    },
  };
}

function validateCommand(command: SetSelfReminderCommand): void {
  for (const value of [
    command.sessionId,
    command.turnId,
    command.toolCallId,
    command.agentName,
    command.prompt,
  ]) {
    if (!value?.trim()) {
      throw new CronRepositoryError(
        'CRON_INVALID_STATE',
        'Complete reminder provenance and a prompt are required.',
      );
    }
  }
  if (!Number.isSafeInteger(command.delaySeconds) || command.delaySeconds <= 0) {
    throw new CronRepositoryError(
      'CRON_INVALID_STATE',
      'delay_seconds must be a positive integer.',
    );
  }
}

/** Notifies an observer when a self_reminder run settles as failed/expired; best-effort. */
export function notifySelfReminderRunFailed(
  deps: {
    readonly onSelfReminderFailed?: (event: SelfReminderFailureEvent) => void;
    readonly definitions: CronDefinitionRepository;
  },
  outcome: {
    readonly pending: { readonly cronId: string; readonly scheduledForMs?: number };
    readonly settled: CronRun;
    readonly errorCode: string;
    readonly error?: string;
  },
): void {
  const { onSelfReminderFailed: listener, definitions } = deps;
  const { pending, settled, errorCode, error } = outcome;
  if (!listener || !isSelfReminderId(pending.cronId)) return;
  const definition = definitions.get(pending.cronId);
  const targetSessionId =
    settled.sessionId ??
    (definition?.sessionTarget.mode === 'sessionId'
      ? definition.sessionTarget.sessionId
      : undefined);
  if (!targetSessionId) return;
  try {
    listener({
      sessionId: targetSessionId,
      cronId: pending.cronId,
      ...(pending.scheduledForMs !== undefined ? { nextFireAtMs: pending.scheduledForMs } : {}),
      errorCode,
      reason: error ?? errorCode,
    });
  } catch {
    // Best-effort observer notification must never alter Cron failure persistence.
  }
}

/** Notifies observers when a recovered self_reminder run failed due to process restart. */
export function notifyRecoveredSelfReminderRestart(
  deps: {
    readonly onSelfReminderFailed?: (event: SelfReminderFailureEvent) => void;
    readonly definitions: CronDefinitionRepository;
    readonly runs: CronRunRepository;
  },
  input: {
    readonly outcomes: CronRun[];
    readonly pending: CronRun;
    readonly errorCode: string;
    readonly error: string;
  },
): void {
  const settled = deps.runs.get(input.pending.runId);
  if (!settled) return;
  input.outcomes.push(settled);
  notifySelfReminderRunFailed(deps, {
    pending: input.pending,
    settled,
    errorCode: input.errorCode,
    error: input.error,
  });
}

/** Recovers orphaned completed self_reminders, notifies expired ones, and retires finished ones. */
export function retireFinishedSelfRemindersWithNotification(deps: {
  readonly onSelfReminderFailed?: (event: SelfReminderFailureEvent) => void;
  readonly definitions: CronDefinitionRepository;
  readonly runs: CronRunRepository;
  readonly scheduler: Pick<SchedulerClient, 'get' | 'inspect'>;
  readonly lifecycle: Pick<CronDataLifecycle, 'retireFinishedSelfReminders'>;
  readonly nowMs: () => number;
}): void {
  settleOrphanedCompletedSelfReminders(deps);
  notifyExpiredSelfRemindersBeforeRetire(deps);
  deps.lifecycle.retireFinishedSelfReminders(deps.nowMs());
}

/**
 * Settles one-shot self_reminders whose scheduler job persisted as `completed` before a
 * restart prevented the Cron run from being created, so `listPending` cannot hang forever.
 */
function settleOrphanedCompletedSelfReminders(deps: {
  readonly onSelfReminderFailed?: (event: SelfReminderFailureEvent) => void;
  readonly definitions: CronDefinitionRepository;
  readonly runs: CronRunRepository;
  readonly scheduler: Pick<SchedulerClient, 'get' | 'inspect'>;
  readonly nowMs: () => number;
}): void {
  const orphaned = orphanedCompletedSelfReminders({
    definitions: deps.definitions,
    runs: deps.runs,
    scheduler: deps.scheduler,
  });
  for (const { definition, schedulerTriggerId, scheduledForMs } of orphaned) {
    const failedAtMs = deps.nowMs();
    const pending = deps.runs.insertPendingScheduled(
      definition.cronId,
      schedulerTriggerId,
      failedAtMs,
      scheduledForMs,
    );
    deps.runs.claimExecution(pending.runId, failedAtMs);
    const marked = deps.runs.markFailed({
      runId: pending.runId,
      failedAtMs,
      errorCode: 'PROCESS_RESTARTED',
      error: 'self_reminder_orphaned_after_scheduler_trigger',
    });
    if (!marked) continue;
    const settled = deps.runs.get(pending.runId) ?? pending;
    notifySelfReminderRunFailed(deps, {
      pending,
      settled,
      errorCode: 'PROCESS_RESTARTED',
      error: 'self_reminder_orphaned_after_scheduler_trigger',
    });
  }
}

/** Notifies observers for self_reminders whose one-shot scheduler job expired while offline. */
function notifyExpiredSelfRemindersBeforeRetire(deps: {
  readonly onSelfReminderFailed?: (event: SelfReminderFailureEvent) => void;
  readonly definitions: CronDefinitionRepository;
  readonly runs: CronRunRepository;
  readonly scheduler: Pick<SchedulerClient, 'get' | 'inspect'>;
}): void {
  const listener = deps.onSelfReminderFailed;
  if (!listener) return;
  const finished = finishedSelfReminders({
    definitions: deps.definitions,
    runs: deps.runs,
    scheduler: deps.scheduler,
  });
  for (const definition of finished) {
    if (definition.sessionTarget.mode !== 'sessionId' || !definition.sessionTarget.sessionId) {
      continue;
    }
    const job = deps.scheduler.inspect(definition.schedulerId);
    if (job?.state !== 'expired') continue;
    const nextFireAtMs = job.schedule.kind === 'once' ? job.schedule.runAtMs : undefined;
    try {
      listener({
        sessionId: definition.sessionTarget.sessionId,
        cronId: definition.cronId,
        ...(nextFireAtMs !== undefined ? { nextFireAtMs } : {}),
        errorCode: 'SELF_REMINDER_EXPIRED',
        reason: 'self_reminder_expired_while_offline',
      });
    } catch {
      // Best-effort observer notification must never block retirement.
    }
  }
}
