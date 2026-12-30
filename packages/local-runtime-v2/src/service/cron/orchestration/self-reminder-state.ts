import { isSelfReminderId } from '@mavis/shared/cron-purpose';
import type { SchedulerClient } from '../../../infra/scheduler/index.js';
import type {
  CronDefinitionRecord,
  CronDefinitionRepository,
  CronRunRepository,
} from '../contracts.js';

type ReminderStateDependencies = {
  readonly definitions: CronDefinitionRepository;
  readonly runs: CronRunRepository;
  readonly scheduler: Pick<SchedulerClient, 'get' | 'inspect'>;
};

/** 只用持久化事实判定名额，调用方在写事务内完成检查与变更。 */
export function unfinishedSelfReminders(
  sessionId: string,
  deps: ReminderStateDependencies,
): CronDefinitionRecord[] {
  return [...selfReminders(deps.definitions, { sessionId })].filter((definition) =>
    occupiesReminderSlot(definition, deps),
  );
}

/** 调度器已完成一次性触发但尚无本代次 Run 的自提醒（通常因进程在两次落盘之间重启）。 */
export function orphanedCompletedSelfReminders(deps: ReminderStateDependencies): Array<{
  readonly definition: CronDefinitionRecord;
  readonly schedulerTriggerId: string;
  readonly scheduledForMs: number;
}> {
  const orphaned: Array<{
    readonly definition: CronDefinitionRecord;
    readonly schedulerTriggerId: string;
    readonly scheduledForMs: number;
  }> = [];
  for (const definition of selfReminders(deps.definitions, {})) {
    const job = deps.scheduler.inspect(definition.schedulerId);
    if (!job || job.state !== 'completed' || job.runCount <= 0) continue;
    const schedulerTriggerId = `${job.schedulerId}:${job.scheduleGeneration}:${job.runCount}`;
    const run = deps.runs.getBySchedulerTriggerId(schedulerTriggerId);
    if (run && run.cronId === definition.cronId) continue;
    const scheduledForMs =
      job.schedule.kind === 'once' ? job.schedule.runAtMs : definition.createdAtMs;
    orphaned.push({ definition, schedulerTriggerId, scheduledForMs });
  }
  return orphaned;
}

/** 已结束的自提醒：调度终止且本代次 Run 已落终态。不传 sessionId 时覆盖全部会话。 */
export function finishedSelfReminders(
  deps: ReminderStateDependencies,
  sessionId?: string,
): CronDefinitionRecord[] {
  return [...selfReminders(deps.definitions, { sessionId })].filter(
    (definition) => !occupiesReminderSlot(definition, deps),
  );
}

/** 软删记录仍参与 timer 清理，允许取消提交后的清理失败重试；已终止的调度不再改写。 */
export function selfRemindersToCancel(
  sessionId: string,
  deps: ReminderStateDependencies,
  createdBeforeMs?: number,
): CronDefinitionRecord[] {
  return [...selfReminders(deps.definitions, { sessionId, includeDeleted: true })].filter(
    (definition) =>
      (createdBeforeMs === undefined || definition.createdAtMs <= createdBeforeMs) &&
      (definition.deletedAtMs === undefined
        ? occupiesReminderSlot(definition, deps)
        : deps.scheduler.inspect(definition.schedulerId)?.state === 'active'),
  );
}

function* selfReminders(
  definitions: CronDefinitionRepository,
  scope: { readonly sessionId?: string; readonly includeDeleted?: boolean },
): Generator<CronDefinitionRecord> {
  let before: { createdAtMs: number; cronId: string } | undefined;
  do {
    const page = definitions.listPage({ ...scope, before, take: 100 });
    for (const definition of page) {
      if (isSelfReminderId(definition.cronId)) yield definition;
    }
    const last = page.at(-1);
    before =
      page.length === 100 && last
        ? { createdAtMs: last.createdAtMs, cronId: last.cronId }
        : undefined;
  } while (before);
}

function occupiesReminderSlot(
  definition: CronDefinitionRecord,
  deps: { readonly runs: CronRunRepository; readonly scheduler: Pick<SchedulerClient, 'get' | 'inspect'> },
): boolean {
  if (deps.runs.hasPendingForCronId(definition.cronId)) return true;
  const job = deps.scheduler.inspect(definition.schedulerId);
  if (!job || job.state === 'active' || job.state === 'cancelled') return true;
  if (job.state === 'expired') return false;
  // Scheduler 先完成 trigger，再接纳 Cron Run；缺少本代次 Run 时继续占用。
  const run = deps.runs.getBySchedulerTriggerId(
    `${job.schedulerId}:${job.scheduleGeneration}:${job.runCount}`,
  );
  return !run || run.cronId !== definition.cronId || run.status === 'pending';
}
