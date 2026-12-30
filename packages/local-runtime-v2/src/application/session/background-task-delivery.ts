import { settleInBackground } from '../../service/plugin-system/index.js';
import type { BackgroundTaskHost } from '@mavis/agent-tools/desktop';
import {
  requireBackgroundTaskConversation,
  isBackgroundTaskChildSession,
} from '@mavis/agent-tools/desktop';
import { logger } from '@mavis/shared/local-runtime-logging/logger';
import { incrementMetric } from '@mavis/shared/local-runtime-logging/metric-registry';
import { isTerminalTaskStatus, type BackgroundTask } from '@mavis/background-task/local';
import { startConversationBackgroundTaskDeliveryTurn } from './background-task-conversation-delivery.js';
import type {
  AssignmentOriginChannel,
  MessageSourceRecord,
} from '../../service/session-system/index.js';
import {
  resolveTurnReplyChannel,
  sameReplyChannel,
  type TurnReplyChannel,
} from '../../service/channel-system/index.js';
import {
  createDeliveryTaskPreview,
  selectDeliveryBatch,
} from './background-task-delivery-batch.js';
import { isDeterministicModelUnavailableError } from './background-task-delivery-model-guard.js';
import {
  MAX_ACTIVATED_DELIVERY_RETRIES,
  isDeliveryDeferred,
  isTaskDeliverySuppressed,
  isUserStopWindowOpen,
  persistStoppedTaskDelivery,
  userStopAdmissionHold,
} from '../../service/background-task/index.js';

const DELIVERY_RETRY_DELAYS_MS = [1_000, 2_000, 5_000] as const;
const DELIVERY_BURST_WINDOW_MS = 60_000;
const DELIVERY_RECOVERY_INITIAL_MS = 60_000;
const DELIVERY_RECOVERY_MAX_MS = 300_000;
const MAX_DELIVERY_TURNS_PER_WINDOW = 3;
const MAX_DELIVERY_BURST_SESSIONS = 2_048;
const MAX_ACKNOWLEDGED_TASKS = 2_048;
const CLOSED_WAKE_RECOVERY_PAGE_SIZE = 100;
const deliverySchedulers = new WeakMap<BackgroundTaskHost, LocalBackgroundTaskDeliveryScheduler>();
const activeDeliverySchedulers = new Set<LocalBackgroundTaskDeliveryScheduler>();
const deliveryBursts = new WeakMap<
  BackgroundTaskHost,
  Map<string, { windowStartedAt: number; delivered: number }>
>();

type LocalBackgroundTaskDeliveryResult = 'delivered' | 'busy' | 'failed' | 'skipped' | 'deferred';

const closedHosts = new WeakSet<BackgroundTaskHost>();

/**
 * Takes the finished background tasks of a Session that is a closed task, so they never
 * start a Turn there; false leaves them to the ordinary delivery.
 */
type ClosedTaskBackgroundDeliveryOutcome =
  | boolean
  | 'delivered'
  | 'deferred'
  | 'busy'
  | 'unhandled';

export interface ClosedTaskBackgroundRoute {
  deliver(
    ownerSessionId: string,
    tasks: readonly BackgroundTask[],
    onDelivered?: (taskIds: readonly string[]) => Promise<void>,
    readEligible?: (taskIds: readonly string[]) => Promise<ReadonlySet<string> | undefined>,
  ): Promise<ClosedTaskBackgroundDeliveryOutcome>;
  continuedFromTurnId?(sessionId: string, turnId: string): string | undefined;
  ownsUnreportedDelivery?(ownerSessionId: string): Promise<boolean>;
  /** Background results whose assignment history proves a closed-task delivery began. */
  recordedWakePage?(
    afterSeq: number,
    limit: number,
  ): Promise<{
    taskOwners: ReadonlyMap<string, string>;
    nextSeq: number | undefined;
  }>;
  /**
   * The IM chat these finished tasks were started from, when the owner is Bunny's main
   * conversation and every task came from the same chat: the wake's final reply is also
   * sent there. Undefined keeps the wake on the desktop.
   */
  replyChannel?(
    ownerSessionId: string,
    tasks: readonly BackgroundTask[],
  ): Promise<AssignmentOriginChannel | undefined>;
  /**
   * The owner of the Sessions it accepts (a coordinator's main conversation) runs a batch's
   * delivery in its own order and answers what the delivery answered; the busy rules and the
   * retries below stay as they are. Absent, not accepting, or throwing, the batch is delivered
   * here directly.
   */
  readonly handDelivery?: {
    accepts(ownerSessionId: string): boolean;
    /**
     * Where the owner asks for tasks of a batch it holds from before a restart to be delivered
     * again: they are scheduled here as if they had just finished, by the same rules.
     */
    bindRedelivery?(redeliver: (taskIds: readonly string[]) => void): void;
    hand(
      ownerSessionId: string,
      taskIds: readonly string[],
      deliver: () => Promise<LocalBackgroundTaskDeliveryResult>,
    ): Promise<LocalBackgroundTaskDeliveryResult>;
  };
  /**
   * The source a Turn was recorded with, so a completion notice can tell
   * whether the Turn it is about to join belongs to the chat the notice
   * answers in. Absent: the notice keeps today's behaviour and may join any
   * running Turn.
   */
  turnSource?(sessionId: string, turnId: string): Promise<MessageSourceRecord | undefined>;
}
const closedTaskRoutes = new WeakMap<BackgroundTaskHost, ClosedTaskBackgroundRoute>();

/** Bound once the task owner exists; until then every result takes the ordinary delivery. */
export function bindClosedTaskBackgroundRoute(
  host: BackgroundTaskHost,
  route: ClosedTaskBackgroundRoute,
): void {
  closedTaskRoutes.set(host, route);
  route.handDelivery?.bindRedelivery?.((taskIds) => {
    for (const taskId of taskIds) scheduleLocalBackgroundTaskDelivery(host, taskId);
  });
}

type ReadRequestedDeliveries = (
  afterTaskId: string,
  limit: number,
) => {
  tasks: readonly BackgroundTask[];
  nextTaskId: string | undefined;
};

/** Restores held wakes from task history without replaying ordinary undelivered results. */
export async function recoverClosedTaskBackgroundDelivery(
  host: BackgroundTaskHost,
  signal: AbortSignal,
  readRequestedDeliveries: ReadRequestedDeliveries,
): Promise<void> {
  const route = closedTaskRoutes.get(host);
  const recordedWakePage = route?.recordedWakePage;
  if (!recordedWakePage) return;
  let afterSeq = 0;
  const pending = new Set<string>();
  try {
    while (!signal.aborted) {
      const { taskOwners, nextSeq } = await retryRecoveryRead(
        () => recordedWakePage(afterSeq, CLOSED_WAKE_RECOVERY_PAGE_SIZE),
        afterSeq,
      );
      await collectRecoveryTasks(host, pending, taskOwners, afterSeq);
      if (nextSeq === undefined) break;
      afterSeq = nextSeq;
    }
    if (route?.ownsUnreportedDelivery) {
      await collectRequestedDeliveries(
        pending,
        readRequestedDeliveries,
        route.ownsUnreportedDelivery,
        signal,
      );
    }
  } finally {
    if (!signal.aborted)
      for (const taskId of pending) scheduleLocalBackgroundTaskDelivery(host, taskId);
  }
}

async function collectRequestedDeliveries(
  pending: Set<string>,
  read: ReadRequestedDeliveries,
  ownsUnreportedDelivery: (ownerSessionId: string) => Promise<boolean>,
  signal: AbortSignal,
): Promise<void> {
  const byOwner = new Map<string, Promise<boolean>>();
  let afterTaskId = '';
  while (!signal.aborted) {
    const { tasks, nextTaskId } = read(afterTaskId, CLOSED_WAKE_RECOVERY_PAGE_SIZE);
    for (const task of tasks) {
      if (signal.aborted) return;
      if (pending.has(task.taskId)) continue;
      let eligible = byOwner.get(task.ownerSessionId);
      if (!eligible) {
        eligible = ownsUnreportedDelivery(task.ownerSessionId);
        byOwner.set(task.ownerSessionId, eligible);
      }
      if (await eligible) pending.add(task.taskId);
    }
    if (nextTaskId === undefined) return;
    afterTaskId = nextTaskId;
  }
}

async function collectRecoveryTasks(
  host: BackgroundTaskHost,
  pending: Set<string>,
  taskOwners: ReadonlyMap<string, string>,
  afterSeq: number,
): Promise<void> {
  if (taskOwners.size === 0) return;
  try {
    const { items } = await retryRecoveryRead(
      () =>
        host.backgroundTaskService.list({
          taskIds: [...taskOwners.keys()],
          undeliveredOnly: true,
          excludeDeliveryDeferred: true,
          limit: taskOwners.size,
        }),
      afterSeq,
    );
    for (const task of items) {
      if (!task.isDeleted && taskOwners.get(task.taskId) === task.ownerSessionId)
        pending.add(task.taskId);
    }
  } catch (error) {
    logger.warn({ afterSeq, error }, 'Skipping an unreadable closed-task background result page');
  }
}

async function retryRecoveryRead<T>(read: () => Promise<T>, afterSeq: number): Promise<T> {
  try {
    return await read();
  } catch (error) {
    logger.warn({ afterSeq, error }, 'Retrying a closed-task background recovery read');
    return read();
  }
}

export function closeLocalBackgroundTaskDelivery(host: BackgroundTaskHost): void {
  closedHosts.add(host);
  deliverySchedulers.get(host)?.close();
}

export function scheduleLocalBackgroundTaskDelivery(
  host: BackgroundTaskHost,
  taskId: string,
): void {
  if (closedHosts.has(host)) return;
  let scheduler = deliverySchedulers.get(host);
  if (!scheduler) {
    scheduler = new LocalBackgroundTaskDeliveryScheduler(host);
    deliverySchedulers.set(host, scheduler);
  }
  scheduler.schedule(taskId);
}

export async function hasPendingBackgroundTaskDelivery(
  ownerSessionId: string,
  host?: BackgroundTaskHost,
): Promise<boolean> {
  if (host) {
    if (closedHosts.has(host)) return false;
    const scheduler = deliverySchedulers.get(host);
    return scheduler ? await scheduler.hasPendingForSession(ownerSessionId) : false;
  }
  for (const scheduler of activeDeliverySchedulers) {
    if (await scheduler.hasPendingForSession(ownerSessionId)) return true;
  }
  return false;
}

/** @internal Single-task ingress for delivery integration tests; production uses the scheduler. */
export async function startLocalBackgroundTaskDeliveryTurn(
  host: BackgroundTaskHost,
  taskId: string,
): Promise<LocalBackgroundTaskDeliveryResult> {
  const task = await host.backgroundTaskService.get(taskId);
  if (!shouldDeliverTask(task)) return 'skipped';
  return deliverBatch({
    host,
    ownerSessionId: task.ownerSessionId,
    previews: [createDeliveryTaskPreview(task)],
    taskIds: [taskId],
  });
}

interface DeliverBatchInput {
  readonly host: BackgroundTaskHost;
  readonly ownerSessionId: string;
  readonly previews: readonly BackgroundTask[];
  readonly taskIds: readonly string[];
  readonly deliveryAttempt?: number;
  readonly onActivatedTurnFailed?: (error: unknown) => void;
}

async function deliverBatch(input: DeliverBatchInput): Promise<LocalBackgroundTaskDeliveryResult> {
  const { host, ownerSessionId, previews, taskIds } = input;
  if (!(await admitSessionForDelivery(host, ownerSessionId, previews, taskIds))) return 'skipped';
  if (isUserStopWindowOpen(host, ownerSessionId)) {
    recordDeliverySuppressed(host, 'user_stop_window');
    logDeliverySuppressed(ownerSessionId, taskIds, 'user_stop_window');
    return 'busy';
  }
  const reservation = reserveDeliveryTurn(host, ownerSessionId);
  if (!reservation) {
    recordBurstLimit(host);
    return 'deferred';
  }
  let delivered = false;
  try {
    const result = await executeReservedBatchDelivery(input);
    delivered = result === 'delivered';
    return result;
  } finally {
    if (!delivered) reservation.delivered = Math.max(0, reservation.delivered - 1);
  }
}

async function executeReservedBatchDelivery(
  input: DeliverBatchInput,
): Promise<LocalBackgroundTaskDeliveryResult> {
  const { host, ownerSessionId, previews, taskIds } = input;
  const snapshot = await host.backgroundTaskService.reminderSnapshot(ownerSessionId);
  const candidates = await Promise.all(
    taskIds.map((taskId) => host.backgroundTaskService.get(taskId)),
  );
  recordSuppressedTargets(host, ownerSessionId, taskIds);
  const unreadIds = new Set(
    candidates
      .filter((task) => isEligibleDeliveryTask(host, ownerSessionId, task))
      .map((task) => task.taskId),
  );
  const tasks = previews.filter((task) => unreadIds.has(task.taskId));
  if (closedHosts.has(host) || tasks.length === 0) return 'skipped';
  const closedTask = await routeToClosedTask(host, ownerSessionId, tasks, candidates);
  if (closedTask) return closedTask;
  if (isUserStopWindowOpen(host, ownerSessionId)) {
    recordDeliverySuppressed(host, 'user_stop_window_recheck');
    logDeliverySuppressed(ownerSessionId, taskIds, 'user_stop_window_recheck');
    return 'busy';
  }
  const reply = await resolveReplyChannel(host, ownerSessionId, candidates, unreadIds);
  return startConversationBackgroundTaskDeliveryTurn({
    host,
    conversation: requireBackgroundTaskConversation(host),
    ownerSessionId,
    tasks,
    ...reply,
    batchTaskIds: taskIds,
    observedTerminalCount: snapshot.terminalTotal,
    ...(input.deliveryAttempt ? { deliveryAttempt: input.deliveryAttempt } : {}),
    ...(input.onActivatedTurnFailed ? { onActivatedTurnFailed: input.onActivatedTurnFailed } : {}),
    holdAtAdmission: (admission) =>
      evaluateAdmissionHold({
        host,
        ownerSessionId,
        tasks,
        taskIds,
        admission,
        replyChannel: reply.replyChannel,
      }),
  });
}

function recordSuppressedTargets(
  host: BackgroundTaskHost,
  ownerSessionId: string,
  taskIds: readonly string[],
): void {
  const suppressedIds = taskIds.filter((taskId) => isTaskDeliverySuppressed(host, taskId));
  if (suppressedIds.length > 0) {
    recordDeliverySuppressed(host, 'user_stop_target', suppressedIds.length);
    logDeliverySuppressed(ownerSessionId, suppressedIds, 'user_stop_target');
  }
}

async function evaluateAdmissionHold(input: {
  readonly host: BackgroundTaskHost;
  readonly ownerSessionId: string;
  readonly tasks: readonly BackgroundTask[];
  readonly taskIds: readonly string[];
  readonly admission: { readonly mode: 'activated' | 'steered'; readonly turnId: string };
  readonly replyChannel: Parameters<typeof foreignTurnChannelHold>[0]['replyChannel'];
}): Promise<'busy' | 'skipped' | undefined> {
  const { host, ownerSessionId, tasks, taskIds, admission, replyChannel } = input;
  if (!(await admitSessionForDelivery(host, ownerSessionId, tasks, taskIds))) {
    recordDeliverySuppressed(host, 'session_archived');
    logDeliverySuppressed(ownerSessionId, taskIds, 'session_archived', {
      ...admission,
      result: 'skipped',
    });
    return 'skipped';
  }
  const refreshed = await Promise.all(
    tasks.map((task) => host.backgroundTaskService.get(task.taskId)),
  );
  const stillUnread = refreshed.filter(
    (task): task is BackgroundTask => !!task && task.deliveredAt === undefined,
  );
  if (stillUnread.length === 0) {
    recordDeliverySuppressed(host, 'delivered_in_context', tasks.length);
    logDeliverySuppressed(ownerSessionId, taskIds, 'delivered_in_context', {
      ...admission,
      result: 'skipped',
    });
    return 'skipped';
  }
  if (stillUnread.length < tasks.length) {
    recordDeliverySuppressed(host, 'delivered_in_context', tasks.length - stillUnread.length);
    logDeliverySuppressed(ownerSessionId, taskIds, 'delivered_in_context', {
      ...admission,
      result: 'busy',
    });
    return 'busy';
  }
  const hold = userStopAdmissionHold(
    host,
    ownerSessionId,
    tasks.map((task) => task.taskId),
  );
  if (hold) {
    const count = 'suppressedIds' in hold ? hold.suppressedIds.length : 1;
    recordDeliverySuppressed(host, hold.reason, count);
    logDeliverySuppressed(
      ownerSessionId,
      'suppressedIds' in hold ? hold.suppressedIds : taskIds,
      hold.reason,
      { ...admission, result: hold.result },
    );
    return hold.result;
  }
  return foreignTurnChannelHold({ host, ownerSessionId, taskIds, admission, replyChannel });
}

/** A batch's delivery, through the bound owner of its Session when that owner takes it. */
function handOrDeliver(
  host: BackgroundTaskHost,
  ownerSessionId: string,
  taskIds: readonly string[],
  deliver: () => Promise<LocalBackgroundTaskDeliveryResult>,
): Promise<LocalBackgroundTaskDeliveryResult> {
  const handoff = closedTaskRoutes.get(host)?.handDelivery;
  let accepted = false;
  try {
    accepted = handoff?.accepts(ownerSessionId) === true;
  } catch {
    // An owner that cannot judge leaves the batch to this delivery.
  }
  return handoff && accepted ? handoff.hand(ownerSessionId, taskIds, deliver) : deliver();
}

async function routeToClosedTask(
  host: BackgroundTaskHost,
  ownerSessionId: string,
  previews: readonly BackgroundTask[],
  candidates: readonly (BackgroundTask | undefined)[],
): Promise<'skipped' | 'busy' | undefined> {
  const route = closedTaskRoutes.get(host);
  if (!route) return undefined;
  const full = new Map(candidates.flatMap((task) => (task ? [[task.taskId, task] as const] : [])));
  // The full task carries its output and child Session; the preview's description is bounded.
  const tasks = previews.map((preview) => ({
    ...(full.get(preview.taskId) ?? preview),
    ...(preview.description === undefined ? {} : { description: preview.description }),
  }));
  const outcome = await route.deliver(
    ownerSessionId,
    tasks,
    async (deliveredTaskIds) => {
      await host.backgroundTaskService.markDelivered(ownerSessionId, [...deliveredTaskIds]);
    },
    async (taskIds) => {
      if (!mayDeliverToSession(host, await host.getSessionById(ownerSessionId))) return new Set();
      const current = await Promise.all(
        taskIds.map((taskId) => host.backgroundTaskService.get(taskId)),
      );
      if (isUserStopWindowOpen(host, ownerSessionId)) return undefined;
      return new Set(
        current
          .filter((task) => isEligibleDeliveryTask(host, ownerSessionId, task))
          .map((task) => task.taskId),
      );
    },
  );
  if (outcome === false || outcome === 'unhandled') return undefined;
  if (outcome === 'busy') return 'busy';
  // Closed-task delivery owns the pending wake. Its history lets startup recover it,
  // and onDelivered marks the background task only after the wake is accepted.
  if (outcome === 'deferred') return 'skipped';
  // Consumed: the task Session's next round does not report them again.
  await host.backgroundTaskService.markDelivered(
    ownerSessionId,
    tasks.map((task) => task.taskId),
  );
  return 'skipped';
}

/** Best-effort: a lookup failure only keeps the wake's reply on the desktop. */
async function resolveReplyChannel(
  host: BackgroundTaskHost,
  ownerSessionId: string,
  candidates: readonly (BackgroundTask | undefined)[],
  unreadIds: ReadonlySet<string>,
): Promise<{ replyChannel?: AssignmentOriginChannel }> {
  const route = closedTaskRoutes.get(host);
  const tasks = candidates.filter(
    (task): task is BackgroundTask => !!task && unreadIds.has(task.taskId),
  );
  if (!route?.replyChannel || tasks.length === 0) return {};
  try {
    const replyChannel = await route.replyChannel(ownerSessionId, tasks);
    return replyChannel ? { replyChannel } : {};
  } catch (error) {
    logger.warn(
      { sessionId: ownerSessionId, error: error instanceof Error ? error.message : String(error) },
      'Background task reply channel lookup failed; the reply stays on the desktop',
    );
    return {};
  }
}

/**
 * Holds a completion notice that would join a Turn belonging to ANOTHER chat.
 *
 * A notice answers in the chat its work was started from. Joining a running
 * Turn of a different chat makes that Turn's final reply — the whole Turn's,
 * not just this notice — go to the wrong chat, and the chat the work came from
 * never hears about it. So a foreign Turn is treated exactly like a busy
 * Session: `busy`, which the scheduler retries and which eventually activates
 * a Turn of its own whose reply goes back to `replyChannel`.
 *
 * Only a `steered` admission can be foreign: an `activated` one started a Turn
 * of its own and carries its own reply address. An unreadable source proves
 * nothing about the chat, so it keeps today's behaviour rather than withholding
 * a notice forever.
 */
async function foreignTurnChannelHold(input: {
  readonly host: BackgroundTaskHost;
  readonly ownerSessionId: string;
  readonly taskIds: readonly string[];
  readonly admission: { readonly mode: 'activated' | 'steered'; readonly turnId: string };
  readonly replyChannel: AssignmentOriginChannel | undefined;
}): Promise<'busy' | undefined> {
  const { host, ownerSessionId, taskIds, admission, replyChannel } = input;
  if (admission.mode !== 'steered') return undefined;
  const turnSource = closedTaskRoutes.get(host)?.turnSource;
  if (!turnSource) return undefined;
  let active: TurnReplyChannel | undefined;
  try {
    active = resolveTurnReplyChannel(await turnSource(ownerSessionId, admission.turnId));
  } catch (error) {
    logger.warn(
      {
        sessionId: ownerSessionId,
        turnId: admission.turnId,
        error: error instanceof Error ? error.message : String(error),
      },
      'Background task delivery could not read the running Turn source; joining it as before',
    );
    return undefined;
  }
  if (sameReplyChannel(active, replyChannel)) return undefined;
  incrementMetric(
    host.metricsClient,
    'background_task_delivery_foreign_chat_wait_attempts_total',
    1,
    {},
  );
  logDeliverySuppressed(ownerSessionId, taskIds, 'foreign_turn_channel', {
    ...admission,
    result: 'busy',
    activePlatform: active?.platform,
    replyPlatform: replyChannel?.platform,
  });
  return 'busy';
}

/** Why a batch was held back after a user stop; also the metric/log `reason` label. */
type DeliverySuppressionReason =
  | 'user_stop_window'
  | 'user_stop_window_recheck'
  | 'user_stop_target'
  | 'user_stop_window_admission'
  | 'user_stop_target_admission'
  | 'foreign_turn_channel'
  | 'session_archived'
  | 'delivered_in_context';

function recordDeliverySuppressed(
  host: BackgroundTaskHost,
  reason: DeliverySuppressionReason,
  count = 1,
): void {
  try {
    host.metricsClient?.counter('background_task_delivery_suppressed_total', count, { reason });
  } catch {
    // Telemetry must not turn a deliberate suppression into a retry storm.
  }
}

function logDeliverySuppressed(
  ownerSessionId: string,
  taskIds: readonly string[],
  reason: DeliverySuppressionReason,
  admission?: {
    readonly mode: 'activated' | 'steered';
    readonly turnId: string;
    readonly result: 'busy' | 'skipped';
    readonly activePlatform?: string;
    readonly replyPlatform?: string;
  },
): void {
  try {
    logger.info(
      {
        event: 'background_task_delivery_suppressed',
        sessionId: ownerSessionId,
        taskIds: [...taskIds],
        reason,
        ...(admission ?? {}),
      },
      'Held local background task delivery',
    );
  } catch {
    // Diagnostics must not change the delivery result or abandon retries.
  }
}

interface DeliveryBatch {
  readonly taskIds: readonly string[];
  readonly previews: readonly BackgroundTask[];
  attempts: number;
  activatedRetries?: number;
  recoveryDelayMs?: number;
  retryAtMs?: number;
}

interface SessionDelivery {
  readonly pending: Map<string, BackgroundTask>;
  readonly queued: Set<string>;
  readonly cooling: DeliveryBatch[];
  batch?: DeliveryBatch;
  timer?: ReturnType<typeof setTimeout>;
  timerAtMs?: number;
  inFlight: boolean;
}

class LocalBackgroundTaskDeliveryScheduler {
  private readonly sessions = new Map<string, SessionDelivery>();
  private readonly lookups = new Set<string>();
  private readonly lookupPromises = new Map<string, Promise<void>>();
  private readonly acknowledged = new Set<string>();
  private readonly lookupTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly host: BackgroundTaskHost) {
    activeDeliverySchedulers.add(this);
  }

  close(): void {
    activeDeliverySchedulers.delete(this);
    for (const state of this.sessions.values()) if (state.timer) clearTimeout(state.timer);
    for (const timer of this.lookupTimers.values()) clearTimeout(timer);
    this.sessions.clear();
    this.lookupPromises.clear();
    this.lookupTimers.clear();
    this.acknowledged.clear();
  }

  async hasPendingForSession(ownerSessionId: string): Promise<boolean> {
    if (closedHosts.has(this.host)) return false;
    if (this.lookupPromises.size > 0) {
      await Promise.allSettled([...this.lookupPromises.values()]);
    }
    const state = this.sessions.get(ownerSessionId);
    if (!state) return false;
    return (
      state.pending.size > 0 ||
      state.cooling.length > 0 ||
      state.inFlight ||
      state.batch !== undefined
    );
  }

  schedule(taskId: string): void {
    if (
      closedHosts.has(this.host) ||
      this.acknowledged.has(taskId) ||
      this.lookups.has(taskId) ||
      this.lookupTimers.has(taskId)
    )
      return;

    const p = this.runTrackedLookup(taskId);
    this.lookupPromises.set(taskId, p);
    settleInBackground(p);
  }

  private async runTrackedLookup(taskId: string): Promise<void> {
    try {
      await this.enqueue(taskId, 0);
    } finally {
      this.lookupPromises.delete(taskId);
    }
  }

  private async enqueue(taskId: string, attempts: number, recoveryDelayMs?: number): Promise<void> {
    this.lookups.add(taskId);
    try {
      const task = await this.host.backgroundTaskService.get(taskId);
      if (closedHosts.has(this.host) || this.acknowledged.has(taskId) || !shouldDeliverTask(task))
        return;
      const preview = createDeliveryTaskPreview(task);
      const state = this.ensureSessionState(task.ownerSessionId);
      if (state.queued.has(taskId)) return;
      state.queued.add(taskId);
      state.pending.set(taskId, preview);
      if (!state.inFlight && !state.batch) this.scheduleNext(task.ownerSessionId, state);
    } catch (error) {
      this.warn(taskId, error);
      this.retryLookup(taskId, attempts, recoveryDelayMs);
    } finally {
      this.lookups.delete(taskId);
    }
  }

  private ensureSessionState(ownerSessionId: string): SessionDelivery {
    let state = this.sessions.get(ownerSessionId);
    if (!state) {
      state = { pending: new Map(), queued: new Set(), cooling: [], inFlight: false };
      this.sessions.set(ownerSessionId, state);
    }
    return state;
  }

  private retryLookup(taskId: string, attempts: number, recoveryDelayMs?: number): void {
    const fastDelayMs = DELIVERY_RETRY_DELAYS_MS[attempts];
    const delayMs = fastDelayMs ?? nextRecoveryDelayMs(recoveryDelayMs);
    if (!closedHosts.has(this.host)) {
      const timer = setTimeout(() => {
        this.lookupTimers.delete(taskId);

        settleInBackground(
          this.enqueue(
            taskId,
            Math.min(attempts + 1, DELIVERY_RETRY_DELAYS_MS.length),
            fastDelayMs === undefined ? delayMs : undefined,
          ),
        );
      }, delayMs);
      timer.unref?.();
      this.lookupTimers.set(taskId, timer);
    }
  }

  private async run(ownerSessionId: string, state: SessionDelivery): Promise<void> {
    if (closedHosts.has(this.host) || state.inFlight) return;
    const batch = state.batch ?? this.takeNextBatch(state);
    if (!batch) {
      this.scheduleNext(ownerSessionId, state);
      return;
    }
    state.inFlight = true;
    state.batch = batch;
    try {
      let result: LocalBackgroundTaskDeliveryResult;
      try {
        result = await handOrDeliver(this.host, ownerSessionId, batch.taskIds, () =>
          deliverBatch({
            host: this.host,
            ownerSessionId,
            previews: batch.previews,
            taskIds: batch.taskIds,
            deliveryAttempt: batch.activatedRetries ?? 0,
            onActivatedTurnFailed: (error) => {
              settleInBackground(this.retryAfterActivatedTurnFailure(ownerSessionId, batch, error));
            },
          }),
        );
      } catch (error) {
        this.warn(ownerSessionId, error);
        result = 'failed';
      }
      this.finishBatch(ownerSessionId, state, batch, result);
    } finally {
      state.inFlight = false;
    }
  }

  private async readTaskForRetry(
    taskId: string,
  ): Promise<
    { readonly kind: 'ok'; readonly task: BackgroundTask | undefined } | { readonly kind: 'error' }
  > {
    try {
      return { kind: 'ok', task: await this.host.backgroundTaskService.get(taskId) };
    } catch {
      return { kind: 'error' };
    }
  }

  private async retryAfterActivatedTurnFailure(
    ownerSessionId: string,
    failedBatch: DeliveryBatch,
    error: unknown,
  ): Promise<void> {
    const nextActivatedRetry = (failedBatch.activatedRetries ?? 0) + 1;
    if (closedHosts.has(this.host) || nextActivatedRetry > MAX_ACTIVATED_DELIVERY_RETRIES) return;
    if (isDeterministicModelUnavailableError(error)) {
      // The Turn was refused before any upstream request, so every retry would fail the same way.
      // The tasks stay acknowledged and unread: the next Turn on a usable model announces them.
      this.warnSkippedModelRetry(ownerSessionId, failedBatch, error);
      return;
    }
    this.warn(ownerSessionId, error);
    for (const taskId of failedBatch.taskIds) this.acknowledged.delete(taskId);
    const previews = await this.filterEligibleRetryPreviews(ownerSessionId, failedBatch);
    if (previews.length === 0) return;
    const state = this.ensureSessionState(ownerSessionId);
    const taskIds = previews.map((preview) => preview.taskId);
    for (const taskId of taskIds) state.queued.add(taskId);
    const retryCandidate: DeliveryBatch = {
      taskIds,
      previews,
      attempts: nextActivatedRetry - 1,
      activatedRetries: nextActivatedRetry,
    };
    this.enqueueActivatedRetryCandidate(ownerSessionId, state, retryCandidate);
  }

  private enqueueActivatedRetryCandidate(
    ownerSessionId: string,
    state: SessionDelivery,
    retryCandidate: DeliveryBatch,
  ): void {
    if (!state.inFlight && !state.batch) {
      state.batch = retryCandidate;
      this.retryBatch(ownerSessionId, state, retryCandidate);
      return;
    }
    const delayMs =
      DELIVERY_RETRY_DELAYS_MS[retryCandidate.attempts] ??
      nextRecoveryDelayMs(retryCandidate.recoveryDelayMs);
    retryCandidate.attempts += 1;
    retryCandidate.retryAtMs = Date.now() + delayMs;
    state.cooling.push(retryCandidate);
    if (!state.inFlight) {
      this.scheduleNext(ownerSessionId, state);
    }
  }

  private async filterEligibleRetryPreviews(
    ownerSessionId: string,
    failedBatch: DeliveryBatch,
  ): Promise<BackgroundTask[]> {
    const reads = await Promise.all(
      failedBatch.taskIds.map(async (taskId) => ({
        taskId,
        outcome: await this.readTaskForRetry(taskId),
      })),
    );
    if (closedHosts.has(this.host)) return [];
    const eligibleIds = new Set<string>();
    for (const { taskId, outcome } of reads) {
      // Transient store read errors must preserve the preview for retry rather than
      // treating the task as deleted; formal delivery re-validates eligibility.
      if (
        outcome.kind === 'error' ||
        isEligibleDeliveryTask(this.host, ownerSessionId, outcome.task)
      ) {
        eligibleIds.add(taskId);
      }
    }
    return failedBatch.previews.filter((preview) => eligibleIds.has(preview.taskId));
  }

  private finishBatch(
    ownerSessionId: string,
    state: SessionDelivery,
    batch: DeliveryBatch,
    result: LocalBackgroundTaskDeliveryResult,
  ): void {
    if (result === 'deferred') {
      this.deferBatch(ownerSessionId, state, batch);
      return;
    }
    if (result === 'failed' || result === 'busy') {
      this.retryBatch(ownerSessionId, state, batch);
      return;
    }
    for (const taskId of batch.taskIds) state.queued.delete(taskId);
    if (result === 'delivered' && !closedHosts.has(this.host)) this.acknowledge(batch);
    state.batch = undefined;
    this.scheduleNext(ownerSessionId, state);
    this.maybeWakeQueueAfterDelivery(ownerSessionId, state);
  }

  private maybeWakeQueueAfterDelivery(ownerSessionId: string, state: SessionDelivery): void {
    if (state.pending.size > 0 || state.cooling.length > 0 || closedHosts.has(this.host)) return;
    try {
      this.host.wakeSessionQueueAfterDependencyRelease?.(ownerSessionId);
    } catch {
      // Queue wake failures never invalidate completed background delivery.
    }
  }

  private deferBatch(ownerSessionId: string, state: SessionDelivery, batch: DeliveryBatch): void {
    // An attempted batch keeps its idempotency key because a failed response may hide an ACK.
    if (batch.attempts === 0) {
      const pending = [...state.pending];
      state.pending.clear();
      for (const preview of batch.previews) state.pending.set(preview.taskId, preview);
      for (const [taskId, preview] of pending) state.pending.set(taskId, preview);
      state.batch = undefined;
    }
    this.defer(ownerSessionId, state, remainingDeliveryWindowMs(this.host, ownerSessionId));
  }

  private retryBatch(ownerSessionId: string, state: SessionDelivery, batch: DeliveryBatch): void {
    const delayMs = DELIVERY_RETRY_DELAYS_MS[batch.attempts];
    if (delayMs !== undefined) {
      batch.attempts += 1;
      this.defer(ownerSessionId, state, delayMs);
      return;
    }
    // Preserve attempted batches while fresh work gets its own transport budget.
    batch.recoveryDelayMs = nextRecoveryDelayMs(batch.recoveryDelayMs);
    batch.retryAtMs = Date.now() + batch.recoveryDelayMs;
    state.cooling.push(batch);
    state.batch = undefined;
    this.scheduleNext(ownerSessionId, state);
  }

  private acknowledge(batch: DeliveryBatch): void {
    for (const taskId of batch.taskIds) {
      this.acknowledged.add(taskId);
      if (this.acknowledged.size <= MAX_ACKNOWLEDGED_TASKS) continue;
      const oldest = this.acknowledged.values().next().value;
      if (oldest !== undefined) this.acknowledged.delete(oldest);
    }
  }

  private takeNextBatch(state: SessionDelivery): DeliveryBatch | undefined {
    const due = state.cooling.findIndex((batch) => (batch.retryAtMs ?? 0) <= Date.now());
    if (due >= 0) return state.cooling.splice(due, 1)[0];
    if (state.pending.size === 0) return undefined;
    const previews = selectDeliveryBatch(state.pending);
    const taskIds = previews.map((task) => task.taskId);
    for (const taskId of taskIds) state.pending.delete(taskId);
    return { taskIds, previews, attempts: 0 };
  }

  private scheduleNext(ownerSessionId: string, state: SessionDelivery): void {
    if (state.pending.size > 0) {
      this.defer(ownerSessionId, state, 0);
    } else if (state.cooling.length > 0) {
      const next = state.cooling.reduce(
        (earliest, batch) => Math.min(earliest, batch.retryAtMs ?? Date.now()),
        Number.POSITIVE_INFINITY,
      );
      this.defer(ownerSessionId, state, Math.max(0, next - Date.now()));
    } else {
      this.sessions.delete(ownerSessionId);
    }
  }

  private defer(ownerSessionId: string, state: SessionDelivery, delayMs: number): void {
    if (closedHosts.has(this.host)) return;
    const timerAtMs = Date.now() + delayMs;
    if (state.timer && state.timerAtMs !== undefined && state.timerAtMs <= timerAtMs) return;
    if (state.timer) clearTimeout(state.timer);
    state.timerAtMs = timerAtMs;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      state.timerAtMs = undefined;

      settleInBackground(this.run(ownerSessionId, state));
    }, delayMs);
    state.timer.unref?.();
  }

  private warnSkippedModelRetry(
    ownerSessionId: string,
    batch: DeliveryBatch,
    error: unknown,
  ): void {
    const reason = error instanceof Error ? error.message : String(error);
    try {
      this.host.matrixLogger?.warn(
        { sessionId: 'local-background-task-delivery', turnId: ownerSessionId },
        `Local background task delivery skipped activated retry for ${batch.taskIds.join(', ')}: model configuration or route is unavailable (${reason})`,
      );
    } catch {
      // Diagnostic sinks cannot turn a deliberate suppression into a retry.
    }
  }

  private warn(identity: string, error: unknown): void {
    const noticeIdentity = identity.length <= 160 ? identity : `${identity.slice(0, 160)}…`;
    try {
      this.host.matrixLogger?.warn(
        { sessionId: 'local-background-task-delivery', turnId: noticeIdentity },
        `Local background task delivery failed for ${noticeIdentity}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } catch {
      // Diagnostic sinks cannot abandon an accepted notification or its bounded retries.
    }
  }
}

function nextRecoveryDelayMs(previousMs: number | undefined): number {
  return Math.min(
    previousMs === undefined ? DELIVERY_RECOVERY_INITIAL_MS : previousMs * 2,
    DELIVERY_RECOVERY_MAX_MS,
  );
}

function remainingDeliveryWindowMs(host: BackgroundTaskHost, ownerSessionId: string): number {
  const burst = deliveryBursts.get(host)?.get(ownerSessionId);
  const remainingMs =
    burst && burst.delivered >= MAX_DELIVERY_TURNS_PER_WINDOW
      ? Math.max(0, burst.windowStartedAt + DELIVERY_BURST_WINDOW_MS - host.nowMs())
      : 0;
  return remainingMs + 1 + Math.floor(Math.random() * 100);
}

function shouldDeliverTask(task: BackgroundTask | undefined): task is BackgroundTask {
  return (
    !!task && !task.isDeleted && isTerminalTaskStatus(task.status) && task.deliveredAt === undefined
  );
}

function isEligibleDeliveryTask(
  host: BackgroundTaskHost,
  ownerSessionId: string,
  task: BackgroundTask | undefined,
): task is BackgroundTask {
  return (
    shouldDeliverTask(task) &&
    task.ownerSessionId === ownerSessionId &&
    !isDeliveryDeferred(task) &&
    !isTaskDeliverySuppressed(host, task.taskId)
  );
}

function reserveDeliveryTurn(
  host: BackgroundTaskHost,
  ownerSessionId: string,
): { windowStartedAt: number; delivered: number } | undefined {
  const burst = getDeliveryBurst(host, ownerSessionId);
  if (burst.delivered >= MAX_DELIVERY_TURNS_PER_WINDOW) return undefined;
  burst.delivered += 1;
  return burst;
}

function getDeliveryBurst(
  host: BackgroundTaskHost,
  ownerSessionId: string,
): { windowStartedAt: number; delivered: number } {
  let bySession = deliveryBursts.get(host);
  if (!bySession) {
    bySession = new Map();
    deliveryBursts.set(host, bySession);
  }
  const now = host.nowMs();
  const existing = bySession.get(ownerSessionId);
  if (existing && now - existing.windowStartedAt < DELIVERY_BURST_WINDOW_MS) {
    bySession.delete(ownerSessionId);
    bySession.set(ownerSessionId, existing);
    return existing;
  }
  const fresh = { windowStartedAt: now, delivered: 0 };
  bySession.set(ownerSessionId, fresh);
  if (bySession.size > MAX_DELIVERY_BURST_SESSIONS) {
    const oldest = bySession.keys().next().value;
    if (oldest !== undefined) bySession.delete(oldest);
  }
  return fresh;
}

function recordBurstLimit(host: BackgroundTaskHost): void {
  try {
    host.metricsClient?.counter('background_task_delivery_suppressed_total', 1, {
      reason: 'session_burst_limit',
    });
  } catch {
    // Telemetry must not turn a deliberate suppression into a retry storm.
  }
}

async function admitSessionForDelivery(
  host: BackgroundTaskHost,
  ownerSessionId: string,
  previews: readonly BackgroundTask[],
  taskIds: readonly string[],
): Promise<boolean> {
  const session = await host.getSessionById(ownerSessionId);
  if (mayDeliverToSession(host, session)) return true;
  if (session?.archived) await settleArchivedSessionDelivery(host, previews, taskIds);
  return false;
}

async function settleArchivedSessionDelivery(
  host: BackgroundTaskHost,
  previews: readonly BackgroundTask[],
  taskIds: readonly string[],
): Promise<void> {
  const service = host.backgroundTaskService as Partial<
    Pick<BackgroundTaskHost['backgroundTaskService'], 'get' | 'patch'>
  >;
  if (typeof service.patch !== 'function') return;
  const patcher = { patch: service.patch.bind(host.backgroundTaskService) };
  const previewById = new Map(previews.map((task) => [task.taskId, task]));
  await Promise.all(
    taskIds.map(async (taskId) => {
      const current =
        (typeof service.get === 'function' ? await service.get(taskId) : undefined) ??
        previewById.get(taskId);
      if (current) await persistStoppedTaskDelivery(current, patcher);
    }),
  );
}

function mayDeliverToSession(
  host: BackgroundTaskHost,
  session: Awaited<ReturnType<BackgroundTaskHost['getSessionById']>>,
): boolean {
  return (
    !closedHosts.has(host) &&
    !!session &&
    !session.archived &&
    !isBackgroundTaskChildSession(session)
  );
}
