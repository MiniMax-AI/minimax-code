import { resolveAssignmentTaskSession } from './boundary/index.js';
import { randomUUID } from 'node:crypto';
import { backgroundTaskNotificationReceiptId } from '@mavis/agent-tools/desktop';
import { backgroundTaskNotificationReceiptAliases } from '../background-task/index.js';
import {
  CLOSED_TASK_BACKGROUND_CLOSE,
  CLOSED_TASK_BACKGROUND_OPEN,
  CLOSED_TASK_BACKGROUND_TURN_PREFIX,
} from '@mavis/shared/bunny-task-report';
import { ConversationTurnRejectedError } from '@mavis/conversation-contract';

import { settleInBackground } from '../../infra/async/settle.js';
import {
  isAssignedByBunny,
  type MessageSourceRecord,
  type SessionAssignment,
} from '../session-system/index.js';
import {
  resolveTurnReplyChannel,
  sameReplyChannel,
  type TurnReplyChannel,
} from '../channel-system/index.js';
import type { AssignmentOptions, FinishedBackgroundTask } from './contracts.js';
import { isTerminalEvent } from './report-inbox/report-events.js';

/** Task history event: a background task the task started finished after the task closed. */
const TASK_BACKGROUND_FINISHED = 'task.background_finished' as const;
const WAKE_RETRY_MS = 5_000;
const MAX_WAKE_RETRY_MS = 60_000;
const MAX_PENDING_OWNERS = 128;
const MAX_PENDING_RESULTS_PER_OWNER = 64;

type Options = Pick<
  AssignmentOptions,
  | 'sessions'
  | 'tasks'
  | 'agents'
  | 'conversation'
  | 'logger'
  | 'remote'
  | 'events'
  | 'closedTaskWakeReceipts'
  | 'inboxHand'
> & {
  /**
   * The source a Turn of Bunny's main conversation was recorded with, so a wake
   * never joins a Turn belonging to another chat. Absent: the wake may join any
   * running Turn, as it did before chat isolation existed.
   */
  readonly turnSources?: {
    resolveTurnSource(sessionId: string, turnId: string): Promise<MessageSourceRecord | undefined>;
  };
};

/** One closed task's late results waiting for Bunny's main conversation to be free. */
interface PendingWake {
  readonly ownerSessionId: string;
  readonly assignment: SessionAssignment;
  readonly finished: readonly FinishedBackgroundTask[];
  readonly onDelivered?: (taskIds: readonly string[]) => Promise<void>;
  readonly readEligible?: (taskIds: readonly string[]) => Promise<ReadonlySet<string> | undefined>;
}

export type ClosedTaskBackgroundDeliverOutcome = 'delivered' | 'deferred' | 'busy' | 'unhandled';

function partitionClosedTaskResults(
  finished: readonly FinishedBackgroundTask[],
  closedAt: number | undefined,
): {
  readonly stale: readonly FinishedBackgroundTask[];
  readonly late: readonly FinishedBackgroundTask[];
} {
  if (closedAt === undefined) return { stale: [], late: finished };
  const stale: FinishedBackgroundTask[] = [];
  const late: FinishedBackgroundTask[] = [];
  for (const task of finished) {
    if (task.endedAt !== undefined && task.endedAt <= closedAt) stale.push(task);
    else late.push(task);
  }
  return { stale, late };
}

/** Raised from `preDelivery` when delivery needs to be checked again. */
class ClosedTaskWakeDeferredError extends Error {
  override readonly name = 'AbortError';

  constructor() {
    super('Closed-task background wake withheld');
  }
}

/**
 * Background commands and subagents a Bunny task started that finish after the task
 * closed (review passed, cancelled, ...). Their results do not reopen a task someone
 * closed: they are recorded in its history, nothing runs in the task Session, and Bunny's
 * main conversation is woken with a `background_task` reason saying which closed task's
 * background task finished and where its result is (6.1, 6.2). Open tasks and every
 * other Session keep the ordinary delivery (6.3).
 *
 * A task closed only because Bunny's review Turn ended without a conclusion
 * (`completion.automatic`) was not done: its result takes the ordinary delivery too,
 * which starts a round in the task, and that round reopens it.
 */
export class ClosedTaskBackgroundService {
  /**
   * Late results whose wake could not go out yet, by the closed task they belong
   * to. Bunny's main conversation was running a Turn of ANOTHER chat, so waking it
   * now would answer that chat and leave this task's own chat with nothing; the
   * wake waits here for that conversation to go idle and then runs as a Turn of
   * its own, whose reply goes back to `originChannel`.
   */
  private readonly pending = new Map<string, PendingWake>();
  private readonly unsubscribe: () => void;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private work: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: Options) {
    this.unsubscribe = options.events.subscribe({
      next: (event) => {
        if (!isTerminalEvent(event) || !this.pending.size) return;
        this.track(() => this.flush(event.payload.sessionId));
      },
    });
  }

  /** Releases the terminal-event subscription and drops every queued wake. */
  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    clearTimeout(this.retryTimer);
    this.pending.clear();
    await this.work;
  }

  /**
   * Takes the finished background tasks of a closed Bunny task; returns false, leaving
   * them to the ordinary delivery, for any other owner. Repeating a call records each
   * background task once and wakes Bunny under the same idempotency key, so a delivery
   * retried after a failure neither duplicates the record nor loses the wake.
   */
  deliver(
    ownerSessionId: string,
    finished: readonly FinishedBackgroundTask[],
    onDelivered?: (taskIds: readonly string[]) => Promise<void>,
    readEligible?: PendingWake['readEligible'],
  ): Promise<ClosedTaskBackgroundDeliverOutcome> {
    const previous = this.work;
    const result = (async () => {
      await previous;
      return this.deliverBatch({ ownerSessionId, finished, onDelivered, readEligible });
    })();
    this.work = (async () => {
      try {
        await result;
      } catch {
        // The caller handles the failure and can retry the batch.
      }
    })();
    return result;
  }

  private async deliverBatch(
    pending: Omit<PendingWake, 'assignment'>,
  ): Promise<ClosedTaskBackgroundDeliverOutcome> {
    const { ownerSessionId, finished } = pending;
    if (this.closed) return 'busy';
    if (finished.length === 0) return 'unhandled';
    const assignment = await this.closedAssignment(ownerSessionId);
    if (!assignment) return 'unhandled';
    const { stale, late } = partitionClosedTaskResults(finished, assignment.completion?.at);
    if (stale.length > 0) await pending.onDelivered?.(stale.map((task) => task.taskId));
    if (late.length === 0) return 'delivered';
    for (const task of late) {
      await this.options.tasks.appendEvent(ownerSessionId, {
        type: TASK_BACKGROUND_FINISHED,
        payload: backgroundPayload(task),
        dedupeKey: `${TASK_BACKGROUND_FINISHED}:${task.taskId}`,
      });
    }
    const target = await this.options.agents.currentRoot(assignment.assignerAgentName);
    const wake = { ...pending, assignment, finished: late };
    if (await this.wake(target, wake)) return 'delivered';
    if (!this.queue(wake)) return 'busy';
    this.retryPending();
    return 'deferred';
  }

  async ownsUnreportedDelivery(ownerSessionId: string): Promise<boolean> {
    return (await this.closedAssignment(ownerSessionId)) !== undefined;
  }

  private async closedAssignment(sessionId: string): Promise<SessionAssignment | undefined> {
    const assignment = await this.options.tasks.get(sessionId);
    if (!assignment?.completion || !isAssignedByBunny(assignment)) return undefined;
    if (!(await resolveAssignmentTaskSession(this.options, sessionId, assignment)))
      return undefined;
    return reopensOnBackgroundResult(assignment.completion) ? undefined : assignment;
  }

  /** Pages by event sequence so concurrent delivery cannot move unread results across pages. */
  async recordedWakePage(afterSeq: number, limit: number) {
    const events = await this.options.tasks.listEvents({
      types: [TASK_BACKGROUND_FINISHED],
      afterSeq,
      limit,
    });
    const taskOwners = new Map<string, string>();
    for (const event of events) {
      const taskId = event.payload.backgroundTaskId;
      if (typeof taskId === 'string') taskOwners.set(taskId, event.sessionId);
    }
    return {
      taskOwners,
      nextSeq: events.length === limit ? events.at(-1)?.seq : undefined,
    };
  }

  /** The active Turn can end before the held wake reaches the queue. */
  private retryPending(delayMs = WAKE_RETRY_MS): void {
    if (this.closed || this.retryTimer || this.pending.size === 0) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.track(async () => {
        try {
          await this.flush();
        } finally {
          this.retryPending(Math.min(delayMs * 2, MAX_WAKE_RETRY_MS));
        }
      });
    }, delayMs);
    this.retryTimer.unref?.();
  }

  /**
   * Merges a wake into the queue by its closed task, so a retried delivery or a
   * second batch for the same task adds its background tasks to the one entry
   * instead of queueing a second wake that would say the same thing twice.
   */
  private queue(wake: PendingWake): boolean {
    const existing = this.pending.get(wake.ownerSessionId);
    if (!existing && this.pending.size >= MAX_PENDING_OWNERS) return false;
    const finished = new Map(existing?.finished.map((task) => [task.taskId, task]));
    for (const task of wake.finished) finished.set(task.taskId, task);
    // The general scheduler retains and retries overflow. Its results are already in task history.
    if (finished.size > MAX_PENDING_RESULTS_PER_OWNER) return false;
    this.pending.set(wake.ownerSessionId, {
      ...wake,
      finished: [...finished.values()],
      onDelivered: wake.onDelivered ?? existing?.onDelivered,
      readEligible: wake.readEligible ?? existing?.readEligible,
    });
    return true;
  }

  /**
   * A terminal event freed a Session: every queued wake whose Bunny main
   * conversation is that Session goes out now, as a Turn of its own. A wake
   * that still cannot go out (another chat's Turn took over meanwhile) stays
   * queued for the next terminal event.
   */
  private async flush(idleSessionId?: string): Promise<void> {
    for (const [ownerSessionId, wake] of [...this.pending]) {
      if (this.closed) return;
      try {
        const target = await this.options.agents.currentRoot(wake.assignment.assignerAgentName);
        if (idleSessionId === undefined || target === idleSessionId)
          await this.flushWake(target, ownerSessionId, wake);
      } catch (error) {
        this.options.logger.warn(
          {
            sessionId: ownerSessionId,
            error: error instanceof Error ? error.message : String(error),
          },
          'Closed-task background wake failed and will be retried',
        );
      }
    }
  }

  private async flushWake(
    target: string,
    ownerSessionId: string,
    wake: PendingWake,
  ): Promise<void> {
    const assignment = await this.closedAssignment(ownerSessionId);
    if (!assignment) {
      this.pending.delete(ownerSessionId);
      return;
    }
    const ids = wake.finished.map((task) => task.taskId);
    const eligible = wake.readEligible ? await wake.readEligible(ids) : new Set(ids);
    if (!eligible) return;
    const finished = wake.finished.filter((task) => eligible.has(task.taskId));
    if (!(await this.wake(target, { ...wake, assignment, finished }))) return;
    if (finished.length > 0) await wake.onDelivered?.(finished.map((task) => task.taskId));
    this.pending.delete(ownerSessionId);
  }

  private track(run: () => Promise<unknown>): void {
    const previous = this.work;
    this.work = (async () => {
      await previous;
      if (this.closed) return;
      try {
        await run();
      } catch (error) {
        this.options.logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'Closed-task background wake flush failed',
        );
      }
    })();
  }

  /**
   * Filters out tasks that already have a main-conversation wake receipt or a
   * completed delivery receipt (including retry aliases) on the child session.
   */
  private async filterUnreceivedFinishedTasks(
    target: string,
    ownerSessionId: string,
    finished: readonly FinishedBackgroundTask[],
  ): Promise<readonly FinishedBackgroundTask[]> {
    const receipts = this.options.closedTaskWakeReceipts;
    if (!receipts) return finished;
    const legacyPrefix = `closed-task-background:${ownerSessionId}:`;
    const clientRequestIds = finished.map((task) =>
      backgroundTaskNotificationReceiptId(task.taskId),
    );
    const ownerAliasToTaskId = new Map<string, string>();
    for (const task of finished) {
      for (const alias of backgroundTaskNotificationReceiptAliases(task.taskId)) {
        ownerAliasToTaskId.set(alias, task.taskId);
      }
    }
    // Admission survives failed or aborted turns. Only a completed child turn suppresses a wake.
    const [confirmed, ownerReceipts] = await Promise.all([
      receipts.findClientRequestBindings({
        sessionId: target,
        clientRequestIds,
        clientRequestIdPrefix: legacyPrefix,
      }),
      receipts.findClientRequestBindings({
        sessionId: ownerSessionId,
        clientRequestIds: [...ownerAliasToTaskId.keys()],
        completedOnly: true,
      }),
    ]);
    const received = new Set(confirmed.map(({ clientRequestId }) => clientRequestId));
    const ownerCompletedTaskIds = new Set<string>();
    for (const receipt of ownerReceipts) {
      const taskId = ownerAliasToTaskId.get(receipt.clientRequestId);
      if (taskId) ownerCompletedTaskIds.add(taskId);
    }
    // Older releases stored all task IDs in the primary receipt, with no per-task aliases.
    const legacyTaskIds = new Set(
      confirmed.flatMap(({ clientRequestId }) =>
        clientRequestId.startsWith(legacyPrefix)
          ? clientRequestId.slice(legacyPrefix.length).split(',')
          : [],
      ),
    );
    return finished.filter(
      (task) =>
        !legacyTaskIds.has(task.taskId) &&
        !ownerCompletedTaskIds.has(task.taskId) &&
        !received.has(backgroundTaskNotificationReceiptId(task.taskId)),
    );
  }

  /**
   * Wakes Bunny's main conversation, unless its running Turn belongs to another
   * chat. Returns false when the wake was withheld and has to wait.
   */
  private async wake(target: string, pending: PendingWake): Promise<boolean> {
    const { ownerSessionId, assignment, readEligible } = pending;
    if (pending.finished.length === 0) return true;
    const finished = await this.filterUnreceivedFinishedTasks(
      target,
      ownerSessionId,
      pending.finished,
    );
    if (finished.length === 0) return true;
    const session = await resolveAssignmentTaskSession(this.options, ownerSessionId, assignment);
    const title = session?.title?.trim() || ownerSessionId;
    const taskIds = finished.map((task) => task.taskId);
    const replyChannel = assignment.originChannel;
    const steer = () =>
      this.options.conversation.ingress.steer({
        sessionId: target,
        source: 'background-task',
        // The trusted background producer keeps the origin, which marks the input as a
        // background-task wake even when it joins a running Turn.
        producerId: 'background-task-delivery',
        idempotencyKey: `closed-task-background:${ownerSessionId}:${[...taskIds].sort().join(',')}`,
        receiptAliases: taskIds.map(backgroundTaskNotificationReceiptId),
        requestedTurnId: `${CLOSED_TASK_BACKGROUND_TURN_PREFIX}${randomUUID()}`,
        message: {
          content: renderClosedTaskBackground({
            title,
            taskSessionId: ownerSessionId,
            completion: assignment.completion,
            finished,
          }),
          attachments: [],
          hideUserMessage: true,
          origin: {
            kind: 'background-task-terminal',
            taskIds,
            // A task dispatched from an IM chat: this wake's final reply is also sent there.
            ...(replyChannel ? { replyChannel } : {}),
          },
        },
        // A running Turn of ANOTHER chat must never absorb this wake: the whole
        // Turn's final reply would go to that chat and this task's own chat would
        // hear nothing. Withholding here leaves the wake to the queue above, which
        // runs it as a Turn of its own once the conversation is free.
        preDelivery: {
          accept: async (admission) => {
            if (readEligible) {
              const eligible = await readEligible(taskIds);
              if (!eligible || taskIds.some((taskId) => !eligible.has(taskId)))
                throw new ClosedTaskWakeDeferredError();
            }
            if (admission.mode !== 'steered') return;
            if (await this.foreignActiveTurn(target, admission.turnId, replyChannel))
              throw new ClosedTaskWakeDeferredError();
          },
        },
      });
    let steered: Awaited<ReturnType<typeof steer>>;
    try {
      // The wake is the main conversation's input: written to its inbox, delivered there as before.
      steered = this.options.inboxHand
        ? await this.options.inboxHand.hand(
            {
              type: 'background_task_ended',
              producer: 'runtime',
              targetSessionId: target,
              dedupeKey: `background_task_ended:${ownerSessionId}:${[...taskIds].sort().join(',')}:${randomUUID()}`,
              payload: { taskSessionId: ownerSessionId, taskIds },
            },
            steer,
            () => ({ kind: 'done' }),
            // The conversation's refusal, and a wake withheld for now (another chat's Turn, or
            // results not yet readable), are answers, as before; any other error is tried again.
            (error) =>
              error instanceof ConversationTurnRejectedError ||
              error instanceof ClosedTaskWakeDeferredError,
          )
        : await steer();
    } catch (error) {
      if (error instanceof ClosedTaskWakeDeferredError) return false;
      throw error;
    }
    if (steered.mode !== 'activated') return true;
    settleInBackground(
      (async () => {
        try {
          await steered.completion;
        } catch (error) {
          this.options.logger.warn(
            { error: error instanceof Error ? error.message : String(error), sessionId: target },
            'Closed-task background wake Turn failed',
          );
        }
      })(),
    );
    return true;
  }

  /**
   * Whether the Turn about to absorb this wake belongs to a different chat than
   * the one the closed task was dispatched from.
   *
   * Without a `turnSources` port there is no way to tell, so the wake keeps its
   * previous behaviour; an unreadable source likewise proves nothing and must
   * not withhold a result forever.
   */
  private async foreignActiveTurn(
    target: string,
    turnId: string,
    replyChannel: SessionAssignment['originChannel'],
  ): Promise<boolean> {
    const turnSources = this.options.turnSources;
    if (!turnSources) return false;
    let active: TurnReplyChannel | undefined;
    try {
      active = resolveTurnReplyChannel(await turnSources.resolveTurnSource(target, turnId));
    } catch (error) {
      this.options.logger.warn(
        {
          error: error instanceof Error ? error.message : String(error),
          sessionId: target,
          turnId,
        },
        'Closed-task background wake could not read the running Turn source; joining it as before',
      );
      return false;
    }
    if (sameReplyChannel(active, replyChannel)) return false;
    this.options.logger.warn(
      {
        sessionId: target,
        turnId,
        reason: 'foreign_turn_channel',
        activePlatform: active?.platform,
        replyPlatform: replyChannel?.platform,
      },
      'Closed-task background wake held: the running Turn belongs to another chat',
    );
    return true;
  }
}

/** Only a closure nobody decided on gives way to the task's own late results. */
function reopensOnBackgroundResult(completion: NonNullable<SessionAssignment['completion']>) {
  return (
    completion.automatic === true &&
    completion.state === 'completed' &&
    completion.by === 'assigner' &&
    completion.reason === 'review_passed'
  );
}

/** Identifiers, enums and times only, like every task history payload. */
function backgroundPayload(task: FinishedBackgroundTask): Record<string, string | number> {
  const childSessionId = task.metadata?.['childSessionId'];
  return {
    backgroundTaskId: task.taskId,
    kind: task.kind,
    status: task.status,
    ...(task.endedAt === undefined ? {} : { endedAtMs: task.endedAt }),
    ...(typeof childSessionId === 'string' && childSessionId ? { childSessionId } : {}),
  };
}

/** @internal Exported for focused tests. */
export function renderClosedTaskBackground(input: {
  readonly title: string;
  readonly taskSessionId: string;
  readonly completion: SessionAssignment['completion'];
  readonly finished: readonly FinishedBackgroundTask[];
}): string {
  const closure = input.completion
    ? [input.completion.state, input.completion.reason].filter(Boolean).join(', ')
    : 'closed';
  return [
    CLOSED_TASK_BACKGROUND_OPEN,
    `Task "${escapeXml(input.title)}" (session_id="${escapeXml(input.taskSessionId)}") was already closed (${escapeXml(closure)}) when these background tasks it started finished:`,
    ...input.finished.map((task) => `  ${renderTask(task)}`),
    'The task stays closed: the result is recorded in its task history and nothing ran in the task session.',
    "Read a background command's result from its output_file, and a background subagent's reply with the session_messages tool on its session_id.",
    'Decide yourself whether to tell the user, send the task more work, or say nothing.',
    CLOSED_TASK_BACKGROUND_CLOSE,
  ].join('\n');
}

function renderTask(task: FinishedBackgroundTask): string {
  const childSessionId = task.metadata?.['childSessionId'];
  const attributes = [
    `task_id="${escapeXml(task.taskId)}"`,
    `kind="${escapeXml(task.kind)}"`,
    `status="${escapeXml(task.status)}"`,
    ...(task.description ? [`description="${escapeXml(task.description)}"`] : []),
    ...(task.endedAt === undefined ? [] : [`ended_at_ms="${task.endedAt}"`]),
    ...(task.outputRef?.uri ? [`output_file="${escapeXml(task.outputRef.uri)}"`] : []),
    ...(typeof childSessionId === 'string' && childSessionId
      ? [`session_id="${escapeXml(childSessionId)}"`]
      : []),
  ];
  return `<task ${attributes.join(' ')}/>`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
