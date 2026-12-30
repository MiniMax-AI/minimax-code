import type { GlobalEventPublisher } from '@mavis/shared/global-events';
import { isSelfReminderId } from '@mavis/shared/cron-purpose';
import type { ContentSafetyReviewPort } from '@mavis/shared/local-runtime-safety';
import type { AppDb } from '../../infra/db/client.js';
import type { ScheduledJob, SchedulerClient } from '../../infra/scheduler/index.js';
import { SqliteCronDefinitionRepository } from './adapters/definition.repository.js';
import { createCronMetrics } from './adapters/metrics.client.js';
import { SqliteCronRunRepository } from './adapters/run.repository.js';
import { createCronService } from './orchestration/cron.service.js';
import { CronExecutor, type CronExecutionLogger } from './orchestration/executor.js';
import { CronDataLifecycle } from './orchestration/lifecycle.js';
import {
  CRON_SCHEDULER_HANDLER_KEY,
  type CronDefinitionRepository,
  type CronMetricTask,
  type CronMainConversationAgents,
  type CronMetrics,
  type CronModelSelectionPort,
  type CronScheduleOriginStore,
  type CronService,
  type CronSessionCreationPort,
  type CronSessionDeliveryPort,
  type CronSessionPorts,
  type SelfReminderFailureEvent,
} from './contracts.js';
import { toCronSchedule } from './orchestration/schedule.js';

export interface CronCompositionOptions {
  readonly publishGlobalEvent?: GlobalEventPublisher;
  readonly reviewContent?: ContentSafetyReviewPort;
  readonly db: AppDb;
  readonly scheduler: SchedulerClient;
  readonly sessionPorts?: CronSessionPorts;
  readonly nowMs?: () => number;
  readonly executionLogger?: CronExecutionLogger;
  readonly metrics?: CronMetrics;
  readonly modelSelection?: CronModelSelectionPort;
  readonly mainConversationAgents?: CronMainConversationAgents;
  readonly normalizeMainConversationPrompt?: (prompt: string) => string;
  /**
   * Live pause for one Agent's scheduled work (the Bunny beta switch). A paused
   * definition's due trigger is recorded as skipped; the definition and its
   * schedule stay, so the next period runs once the Agent is resumed.
   */
  readonly isAgentPaused?: (agentName: string) => boolean;
  /** IM chat addresses of main-conversation schedules (Bunny store). */
  readonly scheduleOrigins?: CronScheduleOriginStore;
}

export interface CronComposition {
  readonly service: CronService;
  readonly executor: CronExecutor;
  /** True while an active Single task owns this session for its whole lifetime. */
  isSessionOwnedByDefinition(sessionId: string): boolean;
  /** Wakes runs deferred because this session was busy, once its active Turn settles. */
  notifySessionIdle(sessionId: string): void;
  /** Registers an observer for failed or expired self_reminder runs. */
  onSelfReminderFailed(listener: (event: SelfReminderFailureEvent) => void): () => void;
  /** Registers an observer for cancelled or deleted self_reminders. */
  onSelfReminderCancelled(
    listener: (event: { readonly sessionId: string; readonly reminderIds: readonly string[] }) => void,
  ): () => void;
  recoverPendingRuns(): Promise<void>;
  close(): Promise<void>;
}

const NOOP_EXECUTION_LOGGER: CronExecutionLogger = {
  warn: () => undefined,
};

const CRON_EXECUTOR_UNAVAILABLE = 'CRON_EXECUTOR_UNAVAILABLE';

const SOURCE_QUALIFIED_MODEL_SELECTION: CronModelSelectionPort = {
  resolve: (rawModel) => {
    const modelKey = rawModel.trim();
    const separator = modelKey.indexOf('/');
    return separator > 0 && separator < modelKey.length - 1
      ? { kind: 'resolved', modelKey }
      : { kind: 'not_found' };
  },
};

const FAIL_CLOSED_SESSION_CREATION: CronSessionCreationPort = {
  create: () =>
    Promise.reject(new Error('Cron session creation is not available on this runtime host')),
  discard: () => Promise.resolve(),
};

const FAIL_CLOSED_DELIVERY: CronSessionDeliveryPort = {
  deliver: () =>
    Promise.resolve({
      delivered: false,
      errorCode: CRON_EXECUTOR_UNAVAILABLE,
      error: 'Cron delivery is not available on this runtime host',
    }),
};

function scheduleOriginsField(store: CronScheduleOriginStore | undefined) {
  return store ? { scheduleOrigins: store } : {};
}

function optionalMainAgentFields(options: CronCompositionOptions) {
  return {
    ...(options.mainConversationAgents
      ? { mainConversationAgents: options.mainConversationAgents }
      : {}),
    ...(options.normalizeMainConversationPrompt
      ? { normalizeMainConversationPrompt: options.normalizeMainConversationPrompt }
      : {}),
  };
}

export function composeCronService(options: CronCompositionOptions): CronComposition {
  const nowMs = options.nowMs ?? Date.now;
  const metrics = options.metrics ?? createCronMetrics();
  const definitions = new SqliteCronDefinitionRepository(options.db);
  const runs = new SqliteCronRunRepository(options.db);
  const lifecycle = new CronDataLifecycle({
    db: options.db,
    scheduler: options.scheduler,
    definitions,
    runs,
    ...optionalMainAgentFields(options),
  });

  const selfReminderFailedListeners = new Set<(event: SelfReminderFailureEvent) => void>();
  const bufferedStartupReminderFailures: SelfReminderFailureEvent[] = [];
  const selfReminderCancelledListeners = new Set<
    (event: { readonly sessionId: string; readonly reminderIds: readonly string[] }) => void
  >();
  const emitSelfReminderFailed = (event: SelfReminderFailureEvent): void => {
    if (selfReminderFailedListeners.size === 0) {
      if (bufferedStartupReminderFailures.length < 64) {
        bufferedStartupReminderFailures.push(event);
      }
      return;
    }
    for (const listener of selfReminderFailedListeners) {
      try {
        listener(event);
      } catch {
        // Best-effort observer fanout.
      }
    }
  };
  const emitSelfReminderCancelled = (event: {
    readonly sessionId: string;
    readonly reminderIds: readonly string[];
  }): void => {
    for (const listener of selfReminderCancelledListeners) {
      try {
        listener(event);
      } catch {
        // Best-effort observer fanout.
      }
    }
  };
  const executor = new CronExecutor({
    db: options.db,
    definitions,
    runs,
    scheduler: options.scheduler,
    lifecycle,
    sessionCreation: options.sessionPorts?.sessionCreation ?? FAIL_CLOSED_SESSION_CREATION,
    delivery: options.sessionPorts?.delivery ?? FAIL_CLOSED_DELIVERY,
    nowMs,
    logger: options.executionLogger ?? NOOP_EXECUTION_LOGGER,
    metrics,
    ...(options.mainConversationAgents
      ? { mainConversationAgents: options.mainConversationAgents }
      : {}),
    onSelfReminderFailed: emitSelfReminderFailed,
  });

  const acceptScheduledTrigger = (
    schedulerId: string,
    job: ScheduledJob,
    scheduledForMs: number,
    metricTask: CronMetricTask | undefined,
  ): void => {
    const accepted = executor.acceptScheduledTrigger({
      schedulerId,
      triggerId: `${schedulerId}:${job.scheduleGeneration}:${job.runCount}`,
      scheduledForMs,
      ...(metricTask ? { triggerMetric: { source: 'schedule', task: metricTask } } : {}),
    });
    if (!accepted.accepted && metricTask) {
      metrics.taskTriggered(
        metricTask,
        'schedule',
        accepted.errorCode === 'CRON_PERSIST_FAILED' ? 'error' : 'skipped',
      );
    }
    if (!accepted.accepted && accepted.errorCode === 'CRON_PERSIST_FAILED') {
      throw new Error('Cron scheduled trigger persistence failed');
    }
  };

  options.scheduler.registerHandler(
    CRON_SCHEDULER_HANDLER_KEY,
    async (schedulerId, scheduledForMs) => {
      const job = options.scheduler.get(schedulerId);
      if (!job) return;
      const metricTask = resolveScheduledMetricTask(definitions, job);
      const definition = definitions.getBySchedulerId(schedulerId);
      if (
        definition &&
        (options.isAgentPaused?.(definition.agentName) === true ||
          (await executor.isTargetArchived(definition)))
      ) {
        if (metricTask) metrics.taskTriggered(metricTask, 'schedule', 'skipped');
        return;
      }
      acceptScheduledTrigger(schedulerId, job, scheduledForMs, metricTask);
    },
  );

  const service = createCronService({
    publishGlobalEvent: options.publishGlobalEvent,
    reviewContent: options.reviewContent,
    lifecycle,
    scheduler: options.scheduler,
    definitions,
    runs,
    executor,
    sessionCreation: options.sessionPorts?.sessionCreation ?? FAIL_CLOSED_SESSION_CREATION,
    nowMs,
    metrics,
    modelSelection: options.modelSelection ?? SOURCE_QUALIFIED_MODEL_SELECTION,
    ...scheduleOriginsField(options.scheduleOrigins),
    onSelfReminderCancelled: emitSelfReminderCancelled,
  });
  return {
    service,
    executor,
    isSessionOwnedByDefinition: (sessionId) =>
      hasActiveDefinitionOwningSession(definitions, sessionId),
    notifySessionIdle: (sessionId) => executor.notifySessionIdle(sessionId),
    onSelfReminderFailed: (listener) => {
      selfReminderFailedListeners.add(listener);
      if (bufferedStartupReminderFailures.length > 0) {
        const pending = bufferedStartupReminderFailures.splice(0);
        for (const event of pending) {
          try {
            listener(event);
          } catch {
            // Best-effort replay of startup self-reminder failures.
          }
        }
      }
      return () => {
        selfReminderFailedListeners.delete(listener);
      };
    },
    onSelfReminderCancelled: (listener) => {
      selfReminderCancelledListeners.add(listener);
      return () => {
        selfReminderCancelledListeners.delete(listener);
      };
    },
    recoverPendingRuns: async () => {
      await executor.recoverPendingRuns();
    },
    close: async () => {
      // Stop definition mutations and queue scheduling before waiting. Session-side
      // reconciliation must drain while its downstream Session owner is alive.
      const results = await Promise.allSettled([service.close(), executor.close()]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    },
  };
}

function hasActiveDefinitionOwningSession(
  definitions: CronDefinitionRepository,
  sessionId: string,
): boolean {
  let before: { createdAtMs: number; cronId: string } | undefined;
  do {
    const page = definitions.listPage({
      take: 200,
      ...(before ? { before } : {}),
    });
    if (
      page.some(
        (definition) =>
          !isSelfReminderId(definition.cronId) &&
          definition.sessionTarget.mode === 'sessionId' &&
          definition.sessionTarget.sessionId === sessionId,
      )
    ) {
      return true;
    }
    const last = page.at(-1);
    before =
      page.length === 200 && last
        ? { createdAtMs: last.createdAtMs, cronId: last.cronId }
        : undefined;
  } while (before);
  return false;
}

function resolveScheduledMetricTask(
  definitions: CronDefinitionRepository,
  job: ScheduledJob,
): CronMetricTask | undefined {
  try {
    const definition = definitions.getBySchedulerId(job.schedulerId);
    if (!definition) return undefined;
    return {
      agentName: definition.agentName,
      schedule: toCronSchedule(job.schedule),
      sessionTarget: definition.sessionTarget,
    };
  } catch {
    return undefined;
  }
}
