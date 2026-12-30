import type { GlobalEventPublisher } from '@mavis/shared/global-events';
import type { AppDb } from '../../infra/db/client.js';
import type { ContentSafetyReviewPort } from '@mavis/shared/local-runtime-safety';
import type { SchedulerClient } from '../../infra/scheduler/index.js';
import { createCronMetrics } from './adapters/metrics.client.js';
import { composeCronService, type CronComposition } from './composition.js';
import type {
  CronDeliveryHandoff,
  CronMainConversationAgents,
  CronMetrics,
  CronMetricsClient,
  CronModelSelectionPort,
  CronScheduleOriginStore,
  CronService,
  CronSessionPorts,
  SelfReminderFailureEvent,
} from './contracts.js';

export interface InitializeCronServiceOptions {
  readonly publishGlobalEvent?: GlobalEventPublisher;
  readonly reviewContent?: ContentSafetyReviewPort;
  readonly db: AppDb;
  readonly scheduler: SchedulerClient;
  readonly sessionPorts?: CronSessionPorts;
  readonly nowMs?: () => number;
  readonly metrics?: CronMetricsClient;
  readonly modelSelection?: CronModelSelectionPort;
  readonly recoverPendingRuns?: boolean;
  readonly mainConversationAgents?: CronMainConversationAgents;
  readonly normalizeMainConversationPrompt?: (prompt: string) => string;
  /** See `CronCompositionOptions.isAgentPaused`. */
  readonly isAgentPaused?: (agentName: string) => boolean;
  /** See `CronCompositionOptions.scheduleOrigins`. */
  readonly scheduleOrigins?: CronScheduleOriginStore;
}

export interface InitializedCronService {
  readonly service: CronService;
  /**
   * Binds the owner that takes runs into the Sessions it accepts (see `CronDeliveryHandoff`);
   * present when the Runtime's session ports read it.
   */
  bindDeliveryHandoff?(handoff: CronDeliveryHandoff): void;
  isSessionOwnedByDefinition(sessionId: string): boolean;
  /** Wakes runs deferred because this session was busy, once its active Turn settles. */
  notifySessionIdle?(sessionId: string): void;
  /** Registers an observer for failed or expired self_reminder runs. */
  onSelfReminderFailed?(listener: (event: SelfReminderFailureEvent) => void): () => void;
  /** Registers an observer for cancelled or deleted self_reminders. */
  onSelfReminderCancelled?(
    listener: (event: { readonly sessionId: string; readonly reminderIds: readonly string[] }) => void,
  ): () => void;
  /** Completes Cron recovery after the shared Scheduler has started. */
  ready(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Initializes the Cron service and registers its Scheduler handler. The caller starts shared
 * background infrastructure before awaiting ready(), preserving the existing start/recovery order.
 */
export function initializeCronService(
  options: InitializeCronServiceOptions,
): InitializedCronService {
  const metrics = createCronMetrics(options.metrics);
  const composition = composeCronService({
    publishGlobalEvent: options.publishGlobalEvent,
    reviewContent: options.reviewContent,
    db: options.db,
    scheduler: options.scheduler,
    ...(options.sessionPorts ? { sessionPorts: options.sessionPorts } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
    ...(options.mainConversationAgents
      ? { mainConversationAgents: options.mainConversationAgents }
      : {}),
    ...(options.normalizeMainConversationPrompt
      ? { normalizeMainConversationPrompt: options.normalizeMainConversationPrompt }
      : {}),
    ...(options.isAgentPaused ? { isAgentPaused: options.isAgentPaused } : {}),
    ...(options.scheduleOrigins ? { scheduleOrigins: options.scheduleOrigins } : {}),
    metrics,
  });
  let readyPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    closePromise ??= composition.close();
    return closePromise;
  };
  const ready = (): Promise<void> => {
    readyPromise ??= reportStartedAndRecover(
      composition,
      metrics,
      options.recoverPendingRuns !== false,
    );
    return readyPromise;
  };

  return {
    service: composition.service,
    isSessionOwnedByDefinition: composition.isSessionOwnedByDefinition,
    notifySessionIdle: composition.notifySessionIdle,
    onSelfReminderFailed: composition.onSelfReminderFailed,
    onSelfReminderCancelled: composition.onSelfReminderCancelled,
    ready,
    close,
  };
}

async function reportStartedAndRecover(
  composition: CronComposition,
  metrics: CronMetrics,
  recoverPendingRuns: boolean,
): Promise<void> {
  metrics.engineStarted();
  if (recoverPendingRuns) await composition.recoverPendingRuns();
}
