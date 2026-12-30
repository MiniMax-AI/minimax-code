import { randomUUID } from 'node:crypto';

import {
  ConversationTurnRejectedError,
  type RuntimeConversation,
} from '@mavis/conversation-contract';
import type { GlobalEvent } from '@mavis/shared/global-events';

import {
  createBunnyInboxHand,
  initializeBunnyInbox,
  type BunnyInbox,
  type BunnyInboxEvent,
  type BunnyInboxHand,
  type BunnyInboxFaultHooks,
  type BunnyInboxInput,
  type BunnyInboxOutcome,
} from '../../service/bunny-inbox/index.js';
import type {
  CronDeliveryHandoff,
  CronHandedOffDelivery,
  CronService,
} from '../../service/cron/index.js';
import {
  submittedRequest,
  type QueuedPeerDelivery,
  type QueuedPeerSubmission,
  type UserInputInbox,
} from '../../service/session-system/index.js';
import { composeBunnyUserInputInbox } from './bunny-user-input-composition.js';
import type { MainConversations } from './bunny-main-conversations.js';
import type { BunnyEventTelemetry } from './bunny-event-telemetry.js';

export interface BunnyInboxCompositionInput {
  /** The Bunny store the inbox's table lives in (typed through the inbox's own input). */
  readonly bunnyDb: BunnyInboxInput['bunnyDb'];
  readonly nowMs: () => number;
  readonly logger: { warn(fields: Record<string, unknown>, message: string): void };
  /** Which Sessions are a coordinator's main conversation: the only ones the inbox serves. */
  readonly mainConversations: Pick<MainConversations, 'isMain'>;
  readonly conversation: Pick<RuntimeConversation, 'ingress'>;
  readonly eventBus: { subscribe(subscriber: { next(event: GlobalEvent): void }): () => void };
  readonly onSchedule?: (run: Parameters<CronDeliveryHandoff['handOff']>[0]) => void;
  readonly cron?: {
    readonly service: Pick<CronService, 'deliverHandedOffRun'>;
    bindDeliveryHandoff?(handoff: CronDeliveryHandoff): void;
  };
  readonly bindQueuedPeerDelivery?: (delivery: QueuedPeerDelivery) => void;
  /**
   * Where the user's own message, questionnaire answer and approval decision to the main
   * conversation go before the rest of their entry runs (spec 5).
   */
  readonly bindUserInputInbox?: (inbox: UserInputInbox) => void;
  /** Bunny's event-driven telemetry (spec 8.2); absent, nothing is reported. */
  readonly telemetry?: BunnyEventTelemetry;
  /** Test faults (verify-archon G3); absent in production builds. */
  readonly fault?: BunnyInboxFaultHooks;
}

/**
 * Bunny's inbox and the wake sources of the main conversation that reach it through the neutral
 * ports their generic owners expose (spec 2.1, 4.4): schedules and self-reminders, peer messages
 * and the main conversation's own finished background tasks. Task reports and verdict wakes are
 * written by the assignment services themselves. Each source's own delivery runs as before, so
 * whether an event starts a Turn, joins one or waits, and every retry, stay as they were; only
 * the main conversation of a coordinator goes through the inbox, every other Session as before.
 */
export function composeBunnyInbox(input: BunnyInboxCompositionInput) {
  const isMain = (sessionId: string) => input.mainConversations.isMain(sessionId);
  const inbox = initializeBunnyInbox({
    bunnyDb: input.bunnyDb,
    nowMs: input.nowMs,
    logger: input.logger,
    ...(input.telemetry ? { telemetry: input.telemetry.inbox } : {}),
    ...(input.fault ? { fault: input.fault } : {}),
  });
  const telemetry = input.telemetry;
  let ready = false;
  let redeliverBackground: ((taskIds: readonly string[]) => void) | undefined;
  const hand = createBunnyInboxHand(
    inbox,
    {
      peer_message: (event) => resubmitPeerMessage(input, event),
      // The source re-reads the tasks and hands what is still undelivered through the inbox again.
      background_task_ended: async (event) => {
        if (!redeliverBackground) throw new Error('Background task delivery is not bound yet');
        redeliverBackground(taskIdsOf(event));
        return { kind: 'skipped', reason: 'handed_back' };
      },
    },
    () => ready,
  );
  // Only the main conversation's input goes through the inbox (spec 5.2).
  const userInput = composeBunnyUserInputInbox({
    inbox,
    // Until the inbox takes events up, nothing is written and nothing waits.
    accepts: (sessionId) => ready && isMain(sessionId),
    logger: input.logger,
    nowMs: input.nowMs,
    ...(telemetry ? { telemetry: telemetry.userInput } : {}),
    ...(input.fault ? { fault: input.fault } : {}),
  });
  const clearScheduleExpiryTimers = registerSchedules(input, inbox, isMain);
  registerPeerMessages(input, hand, isMain);
  input.bindUserInputInbox?.(userInput);

  // A compaction or a context reset holds the Session and ends without a Turn end (spec 3.7).
  const settled = (sessionId: string, compactionId: string) => {
    if (!isMain(sessionId)) return;
    try {
      inbox.append({
        type: 'context_settled',
        producer: 'runtime',
        targetSessionId: sessionId,
        dedupeKey: `context_settled:${sessionId}:${compactionId}`,
        payload: { compactionId },
      });
    } catch {
      // The Session's next Turn end takes what waits for it up anyway.
    }
  };
  const unsubscribe = input.eventBus.subscribe({
    next: (event) => {
      if (
        event.type === 'session.compaction.completed' ||
        event.type === 'session.compaction.failed'
      )
        settled(event.payload.sessionId, event.payload.compactionId);
    },
  });

  return {
    inbox,
    /** Readiness: events written from now on are taken up, and the writers that wait use it. */
    ready(options?: { readonly storeEmpty?: boolean }): void {
      inbox.ready(options);
      ready = true;
    },
    /**
     * A context reset of a main conversation ended, completed or failed, and released it: its idle
     * signal, under the ID a completed reset answered with (spec 2.1, 3.7).
     */
    contextResetEnded: (reset: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly compactionId?: string;
    }) => settled(reset.sessionId, reset.compactionId ?? reset.turnId),
    /** The writers that wait for their delivery: a closed task's background wake (spec 2.1). */
    hand,
    /** The main conversation's own finished background tasks (spec 2.1, 3.5). */
    backgroundDelivery: {
      accepts: (ownerSessionId: string) => isMain(ownerSessionId),
      /** How the source delivers again the tasks of an event the previous process left open. */
      bindRedelivery: (redeliver: (taskIds: readonly string[]) => void) => {
        redeliverBackground = redeliver;
      },
      hand: <T extends string>(
        ownerSessionId: string,
        taskIds: readonly string[],
        deliver: () => Promise<T>,
      ): Promise<T> =>
        hand.hand(
          {
            type: 'background_task_ended',
            producer: 'runtime',
            targetSessionId: ownerSessionId,
            dedupeKey: `background_task_ended:${ownerSessionId}:${[...taskIds].sort().join(',')}:${randomUUID()}`,
            payload: { taskIds: [...taskIds] },
          },
          deliver,
          (result) =>
            result === 'delivered' ? { kind: 'done' } : { kind: 'skipped', reason: result },
        ),
    },
    close: async () => {
      clearScheduleExpiryTimers();
      unsubscribe();
      await inbox.close();
    },
  };
}

/**
 * Schedules and self-reminders into a main conversation (spec 3.5): the run is written once and
 * the Worker delivers it through the executor. When the main conversation is busy with an active
 * Turn or compaction, the event waits natively in the inbox (`{ kind: 'wait' }` / `awaiting_idle`)
 * with zero backoff polling and is woken in strict `seq` order by `main_turn_ended` or
 * `context_settled`. A single deadline timer wakes a waiting scheduled run once at its 30-minute
 * expiry bound so neither `cron_runs` nor `bunny_inbox` stays pending indefinitely. Non-idle
 * transient gates (e.g. queue paused, auth pending) still back off via `{ kind: 'later' }`.
 */
function registerSchedules(
  input: BunnyInboxCompositionInput,
  inbox: BunnyInbox,
  isMain: (sessionId: string) => boolean,
): () => void {
  const cron = input.cron;
  if (!cron?.service.deliverHandedOffRun || !cron.bindDeliveryHandoff) return () => undefined;
  const deliver = cron.service.deliverHandedOffRun.bind(cron.service);
  const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let closed = false;
  const clearExpiryTimer = (dedupeKey: string) => {
    const existing = expiryTimers.get(dedupeKey);
    if (!existing) return;
    clearTimeout(existing);
    expiryTimers.delete(dedupeKey);
  };
  const armExpiryTimer = (dedupeKey: string, expiresAtMs: number) => {
    clearExpiryTimer(dedupeKey);
    if (closed) return;
    const delayMs = Math.max(1, Math.min(2 ** 31 - 1, expiresAtMs - input.nowMs()));
    const handle = setTimeout(() => {
      expiryTimers.delete(dedupeKey);
      if (closed) return;
      inbox.retryWaiting({ dedupeKey });
    }, delayMs);
    handle.unref();
    expiryTimers.set(dedupeKey, handle);
  };
  const processor = {
    process: async (events: readonly BunnyInboxEvent[]) => {
      const outcomes: BunnyInboxOutcome[] = [];
      for (const event of events) {
        clearExpiryTimer(event.dedupeKey);
        const delivery = await deliver(runIdOf(event));
        if (delivery.result === 'awaiting_idle' && delivery.expiresAtMs !== undefined) {
          armExpiryTimer(event.dedupeKey, delivery.expiresAtMs);
        }
        outcomes.push(scheduleOutcome(delivery));
      }
      return outcomes;
    },
  };
  inbox.register('schedule_fired', processor);
  inbox.register('reminder_fired', processor);
  cron.bindDeliveryHandoff({
    accepts: isMain,
    // A run the executor hands off again (startup recovery of a run still pending) whose row was
    // given up is written again under a new generation of its key (spec 3.6).
    handOff: (run) => {
      const type = run.selfReminder ? 'reminder_fired' : 'schedule_fired';
      const appended = inbox.append(
        {
          type,
          producer: 'scheduler',
          targetSessionId: run.sessionId,
          dedupeKey: `${type}:${run.runId}`,
          payload: {
            cronId: run.cronId,
            runId: run.runId,
            ...(run.scheduledForMs === undefined ? {} : { plannedAtMs: run.scheduledForMs }),
          },
        },
        { renew: true },
      );
      if (appended) {
        try {
          input.onSchedule?.(run);
        } catch {
          /* The scheduler handoff already committed. */
        }
      }
    },
  });
  return () => {
    closed = true;
    for (const handle of expiryTimers.values()) clearTimeout(handle);
    expiryTimers.clear();
  };
}

function scheduleOutcome(delivery: CronHandedOffDelivery): BunnyInboxOutcome {
  switch (delivery.result) {
    case 'delivered':
      return { kind: 'done' };
    case 'awaiting_idle':
      return { kind: 'wait' };
    case 'later':
      return { kind: 'later', atMs: delivery.retryAtMs };
    case 'expired':
    case 'exhausted':
      return { kind: 'expired', reason: delivery.result };
    case 'withdrawn':
    case 'failed':
    case 'settled':
      return { kind: 'skipped', reason: delivery.result };
  }
}

/**
 * Peer messages queued for a main conversation: the Worker submits each into its input queue as
 * the sender did, and the sender gets the admission or the refusal (spec 3.5).
 */
function registerPeerMessages(
  input: BunnyInboxCompositionInput,
  hand: BunnyInboxHand,
  isMain: (sessionId: string) => boolean,
): void {
  input.bindQueuedPeerDelivery?.({
    deliver: ({ callerSessionId, ...submission }) => {
      if (!isMain(submission.sessionId)) return input.conversation.ingress.submit(submission);
      const dedupeKey = `peer_message:${randomUUID()}`;
      // The queue knows the message by this identity: a delivery again after a restart is the same.
      const identified = {
        ...submission,
        clientRequestId: submission.clientRequestId ?? dedupeKey,
      };
      return hand.hand(
        {
          type: 'peer_message',
          producer: 'session',
          targetSessionId: submission.sessionId,
          dedupeKey,
          // The message as sent, so a restart can deliver it again (spec 3.3).
          payload: { callerSessionId, submission: submittedRequest(identified) },
        },
        () => input.conversation.ingress.submit(identified),
        peerOutcome,
        isRefusal,
      );
    },
  });
}

/** A peer message the previous process left open: submitted again as it was sent. */
async function resubmitPeerMessage(
  input: Pick<BunnyInboxCompositionInput, 'conversation'>,
  event: BunnyInboxEvent,
): Promise<BunnyInboxOutcome> {
  const submission = event.payload['submission'];
  if (!submission || typeof submission !== 'object')
    return { kind: 'skipped', reason: 'writer-gone' };
  try {
    await input.conversation.ingress.submit(submission as QueuedPeerSubmission);
    return peerOutcome();
  } catch (error) {
    if (isRefusal(error)) return { kind: 'skipped', reason: 'refused' };
    throw error;
  }
}

/** A peer message admitted, into a Turn or the input queue, is handed over (spec 3.5). */
function peerOutcome(): BunnyInboxOutcome {
  return { kind: 'done' };
}

/** The queue's refusal is its answer to the sender, as before; never tried again. */
function isRefusal(error: unknown): boolean {
  return error instanceof ConversationTurnRejectedError;
}

function taskIdsOf(event: BunnyInboxEvent): string[] {
  const ids = event.payload['taskIds'];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

function runIdOf(event: BunnyInboxEvent): string {
  const runId = event.payload['runId'];
  return typeof runId === 'string' ? runId : '';
}
