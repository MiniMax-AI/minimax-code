import { randomUUID } from 'node:crypto';

import {
  reportStartedTurn,
  type CommittedQueueCapability,
  type QueuePause,
  type SessionFrame,
  type SessionStreamReservation,
  type SessionStreamService,
  type UserMessageAttachment,
} from '../../service/session-system/index.js';
import {
  type AgentHostTurnOutcome,
  type SideMessageDeliveryResult,
  type SideMessageRaceReason,
  type SteerSessionResult,
  type SubmitTurnResult,
  type SubmitTurnSubmission,
  type TurnService,
  type UndeliveredSideMessageRecord,
} from '../../service/turn-system/index.js';
import {
  activatedSteer,
  createTaskChildResumePreDelivery,
  settleTaskChildRound,
  taskChildConcurrencyRejectionFor,
  taskChildResumeRejection,
  taskChildResumeRequestedTurnId,
  type ActivatedRound,
  type TaskChildResumeBindingPort,
  type TaskChildResumePort,
  type TaskChildResumeRejection,
} from './task-child-resume-port.js';

type DirectSendUserInput = SubmitTurnSubmission['input'];

const directSendObservations = new WeakSet<Promise<void>>();

export interface DirectSendInput {
  readonly sessionId: string;
  readonly input: DirectSendUserInput;
  readonly outputContract?: SubmitTurnSubmission['outputContract'];
  readonly executionDeadlineAtMs?: SubmitTurnSubmission['executionDeadlineAtMs'];
  readonly provenance: SubmitTurnSubmission['provenance'];
  readonly displayContent?: string;
  readonly displayAttachments?: readonly UserMessageAttachment[];
  readonly requestedTurnId?: string;
  readonly hideUserMessage?: boolean;
  readonly clientIntent?: string;
  readonly resumePausedQueue?: boolean;
  /** False when re-sending an already recorded undelivered message: failure keeps that row. */
  readonly recordUndelivered?: false;
}

export type DirectSendResult =
  | {
      readonly accepted: true;
      readonly turnId: string;
      readonly completion?: Promise<AgentHostTurnOutcome>;
      readonly frames: AsyncIterableIterator<SessionFrame>;
    }
  | DirectSendSideMessageOutcome
  | DirectSendUndeliveredSideMessage
  | TaskChildResumeRejection
  | Exclude<SubmitTurnResult, { readonly accepted: true }>
  | {
      readonly accepted: false;
      readonly reason:
        | 'active-model-override-unsupported'
        | 'computer-use-requires-new-turn'
        | 'plan-mode-requires-new-turn'
        | 'continuation-unavailable'
        | 'delivery-closed'
        | 'queue-paused';
    };

/**
 * A composer side message that needs no stream of its own: `queued` lost a
 * turn-switch race and now waits in the Session Queue; `duplicate` repeats an
 * already accepted steer and counts as delivered.
 */
export type DirectSendSideMessageOutcome =
  | {
      readonly accepted: true;
      readonly outcome: 'queued';
      readonly sessionId: string;
      readonly turnId: string;
      readonly race: SideMessageDeliveryRace;
      readonly queue: {
        readonly itemId: string;
        readonly position: number;
        readonly ahead: number;
      };
    }
  | {
      readonly accepted: true;
      readonly outcome: 'duplicate';
      readonly sessionId: string;
      readonly turnId: string;
    };

/**
 * A composer side message the runtime received but could neither steer nor
 * queue. `undelivered` is set when it was kept as an undelivered row and its
 * active Goal paused; otherwise the caller keeps the plain failure.
 */
export interface DirectSendUndeliveredSideMessage {
  readonly accepted: false;
  readonly reason: 'side-message-undelivered';
  readonly race: SideMessageRaceReason;
  readonly undelivered?: UndeliveredSideMessageRecord;
}

type SideMessageDeliveryRace = Extract<
  SideMessageDeliveryResult,
  { readonly status: 'queued' }
>['race'];

export interface DirectSendDelivery {
  open(input: DirectSendInput): Promise<DirectSendResult>;
}

export interface DirectSendDeliveryServiceOptions {
  readonly turns: Pick<TurnService, 'submit' | 'steer' | 'deliverSideMessage'>;
  readonly queue: Pick<CommittedQueueCapability, 'snapshot' | 'continueQueue'>;
  readonly stream: Pick<SessionStreamService, 'reserve'>;
  readonly activation: {
    prepareForUserActivation(sessionId: string): Promise<unknown>;
  };
  readonly workspaceGate?: { prepareForSessionStart(sessionId: string): Promise<unknown> };
  /** Binds a composer send in a finished task child Session to its owner. */
  readonly taskChildResume?: TaskChildResumePort;
}

/** Adds send_msg SSE and Session activation callbacks around no-Queue submit. */
export class DirectSendDeliveryService implements DirectSendDelivery {
  // ponytail: failed cleanup tokens live until replay; bound this map if failures become sustained.
  private readonly pendingQueuePauseCleanups = new Map<string, QueuePause>();

  constructor(private readonly options: DirectSendDeliveryServiceOptions) {}

  async open(input: DirectSendInput): Promise<DirectSendResult> {
    const reservation = this.options.stream.reserve(input.sessionId);
    let binding: TaskChildResumeBindingPort | undefined;
    try {
      const resume = await this.prepareTaskChildResume(input.sessionId, input.requestedTurnId);
      if (resume.kind === 'rejected') {
        reservation.discardIfEmpty();
        return resume.result;
      }
      binding = resume.binding;
      const steerSend = this.openSteerIntentSend(input, reservation, binding);
      if (steerSend) return await steerSend;
      return await this.submitDirectSend(input, reservation, binding);
    } catch (error) {
      await binding?.fail(error);
      reservation.discardIfEmpty();
      throw error;
    }
  }

  /** The ordinary no-Queue submit, optionally bound to an appended task round. */
  private async submitDirectSend(
    input: DirectSendInput,
    reservation: SessionStreamReservation,
    binding: TaskChildResumeBindingPort | undefined,
  ): Promise<DirectSendResult> {
    const workspaceGate = this.options.workspaceGate;
    const result = await this.options.turns.submit({
      sessionId: input.sessionId,
      ...taskChildResumeRequestedTurnId(binding, input.requestedTurnId),
      input: input.input,
      ...(input.outputContract ? { outputContract: input.outputContract } : {}),
      ...(input.executionDeadlineAtMs !== undefined
        ? { executionDeadlineAtMs: input.executionDeadlineAtMs }
        : {}),
      allowQueue: false,
      provenance: input.provenance,
      ...(input.clientIntent ? { clientIntent: input.clientIntent } : {}),
      ...(input.resumePausedQueue ? { resumePausedQueue: true } : {}),
      delivery: {
        ...directSendDisplayOptions(input),
        onAccepted: ({ turnId }) => reservation.bindTurn(turnId),
        ...(workspaceGate || binding
          ? {
              // The shared accept: a row that cannot be persisted rejects the
              // admission before any session-start work, then the reservation
              // binds and the workspace snapshot gate runs.
              preDelivery: createTaskChildResumePreDelivery({
                binding,
                reservation,
                sessionId: input.sessionId,
                workspaceGate,
              }),
            }
          : {}),
        beforeStart: async () => {
          await retryOnce(() => this.options.activation.prepareForUserActivation(input.sessionId));
        },
      },
    });
    if (!result.accepted) {
      // Read before the claim is released: an admission rejection carries no
      // occupancy of its own, and the cap is what the user has to act on.
      const concurrency = await taskChildConcurrencyRejectionFor(
        this.options.taskChildResume,
        input.sessionId,
        result.reason,
      );
      await binding?.fail(new Error(`Turn submission was rejected: ${result.reason}`));
      reservation.discardIfEmpty();
      if (concurrency) return concurrency;
      return classifyQueuePauseBlock(this.options.queue, input.sessionId, result);
    }
    reportStartedTurn(input.sessionId, result.turnId);
    binding?.registerCompletion({ turnId: result.turnId, completion: result.completion });
    observeCompletion(result.completion, reservation.complete);
    return {
      accepted: true,
      turnId: result.turnId,
      completion: result.completion,
      frames: reservation.source,
    };
  }

  /**
   * One decision for a composer send in a task child Session: today's behavior
   * (`skip`), a surfaced rejection, or the binding that owns the appended round.
   */
  private async prepareTaskChildResume(
    sessionId: string,
    requestedTurnId: string | undefined,
  ): Promise<
    | { readonly kind: 'skip'; readonly binding: undefined }
    | { readonly kind: 'rejected'; readonly result: TaskChildResumeRejection }
    | { readonly kind: 'resume'; readonly binding: TaskChildResumeBindingPort }
  > {
    // The client already reserved this Turn: browser context, replay receipts
    // and UI state are registered under it, so the round keeps it.
    const resume = await this.options.taskChildResume?.prepare({
      childSessionId: sessionId,
      ...(requestedTurnId ? { requestedTurnId } : {}),
    });
    if (resume?.kind === 'rejected') {
      return { kind: 'rejected', result: taskChildResumeRejection(resume) };
    }
    if (resume?.kind === 'resume') return { kind: 'resume', binding: resume.binding };
    return { kind: 'skip', binding: undefined };
  }

  /** Routes steer client intents to their authoritative steer-or-activate flow. */
  private openSteerIntentSend(
    input: DirectSendInput,
    reservation: SessionStreamReservation,
    binding: TaskChildResumeBindingPort | undefined,
  ): Promise<DirectSendResult> | undefined {
    if (
      input.executionDeadlineAtMs !== undefined &&
      (isPausedQueueSend(input) || isComposerSteerSend(input.clientIntent))
    ) {
      reservation.discardIfEmpty();
      return Promise.resolve({ accepted: false, reason: 'invalid-input' });
    }
    const changesPlanMode =
      input.clientIntent === 'plan-entry' || input.clientIntent === 'plan-exit';
    if (isPausedQueueSend(input) && !changesPlanMode) {
      return this.openPausedQueueSend(input, reservation, binding);
    }
    if (isComposerSteerSend(input.clientIntent)) {
      return this.openComposerSteerSend(input, reservation, binding);
    }
    return undefined;
  }

  /**
   * Composer steer-intent send: joins the running Turn instead of queueing;
   * an idle Session falls back to normal activation semantics.
   */
  private async openComposerSteerSend(
    input: DirectSendInput,
    reservation: SessionStreamReservation,
    binding: TaskChildResumeBindingPort | undefined,
  ): Promise<DirectSendResult> {
    const idempotencyKey = input.requestedTurnId ?? `composer-steer:${randomUUID()}`;
    const request: Parameters<TurnService['deliverSideMessage']>[0] = {
      sessionId: input.sessionId,
      input: input.input,
      provenance: input.provenance,
      producerId: 'composer-steer',
      idempotencyKey,
      modelSelectionScope: 'activation-only',
      ...(input.outputContract ? { outputContract: input.outputContract } : {}),
      ...taskChildResumeRequestedTurnId(binding, input.requestedTurnId),
      ...(input.clientIntent ? { clientIntent: input.clientIntent } : {}),
      ...(input.resumePausedQueue ? { resumePausedQueue: true } : {}),
      delivery: {
        ...directSendDisplayOptions(input),
        beforeStart: async () => {
          await retryOnce(() => this.options.activation.prepareForUserActivation(input.sessionId));
        },
      },
      preDelivery: createTaskChildResumePreDelivery({
        binding,
        reservation,
        sessionId: input.sessionId,
        workspaceGate: this.options.workspaceGate,
      }),
    };
    // No `fail` here: the outer `open` catch owns the failure path, and the
    // binding writes its terminal row only once.
    const result: Awaited<ReturnType<TurnService['deliverSideMessage']>> =
      input.recordUndelivered === false
        ? await this.options.turns.deliverSideMessage(request, { recordUndelivered: false })
        : await this.options.turns.deliverSideMessage(request);
    const concurrency = await taskChildConcurrencyRejectionFor(
      this.options.taskChildResume,
      input.sessionId,
      result.status === 'rejected' ? result.reason : undefined,
    );
    reportSideMessageTurn(input.sessionId, result);
    await settleTaskChildRound(binding, {
      activated: activatedSideMessage(result),
      instead: result.status,
    });
    if (concurrency) {
      reservation.discardIfEmpty();
      return concurrency;
    }
    return composerSideMessageResult(input.sessionId, reservation, result);
  }

  /**
   * A paused Queue is exactly what a failed task child leaves behind, so this
   * path can also open a round of its own and gets the same binding.
   */
  private async openPausedQueueSend(
    input: DirectSendInput,
    reservation: ReturnType<DirectSendDeliveryServiceOptions['stream']['reserve']>,
    binding: TaskChildResumeBindingPort | undefined,
  ): Promise<DirectSendResult> {
    const idempotencyKey = input.requestedTurnId ?? `paused-queue-send:${randomUUID()}`;
    const observedPause = await readQueuePause(this.options.queue, input.sessionId);
    // No `fail` here: the outer `open` catch owns the failure path, and the
    // binding writes its terminal row only once.
    const result: SteerSessionResult = await this.options.turns.steer({
      sessionId: input.sessionId,
      input: input.input,
      provenance: input.provenance,
      producerId: 'paused-queue-composer',
      idempotencyKey,
      modelSelectionScope: 'activation-only',
      ...(input.outputContract ? { outputContract: input.outputContract } : {}),
      ...taskChildResumeRequestedTurnId(binding, input.requestedTurnId),
      ...(input.clientIntent ? { clientIntent: input.clientIntent } : {}),
      ...(input.resumePausedQueue ? { resumePausedQueue: true } : {}),
      delivery: {
        ...directSendDisplayOptions(input),
        beforeStart: async () => {
          await retryOnce(() => this.options.activation.prepareForUserActivation(input.sessionId));
        },
      },
      preDelivery: createTaskChildResumePreDelivery({
        binding,
        reservation,
        sessionId: input.sessionId,
        workspaceGate: this.options.workspaceGate,
      }),
    });
    const concurrency = await taskChildConcurrencyRejectionFor(
      this.options.taskChildResume,
      input.sessionId,
      result.delivered ? undefined : result.reason,
    );
    const activated = activatedSteer(result);
    if (activated) reportStartedTurn(input.sessionId, activated.turnId);
    await settleTaskChildRound(binding, {
      activated,
      instead: result.delivered ? result.mode : 'undelivered',
    });
    if (concurrency) {
      reservation.discardIfEmpty();
      return concurrency;
    }
    return this.handlePausedQueueSendResult(input, reservation, result, observedPause);
  }

  private async handlePausedQueueSendResult(
    input: DirectSendInput,
    reservation: SessionStreamReservation,
    result: SteerSessionResult,
    observedPause: QueuePause | undefined,
  ): Promise<DirectSendResult> {
    const cleanupKey = input.requestedTurnId
      ? `${input.sessionId}\u0000${input.requestedTurnId}`
      : undefined;
    if (!result.delivered) {
      reservation.discardIfEmpty();
      return { accepted: false, reason: result.reason };
    }
    if (result.mode === 'duplicate') {
      await this.retryPendingQueuePauseCleanup(input.sessionId, cleanupKey);
      reservation.discardIfEmpty();
      return { accepted: false, reason: 'duplicate', turnId: result.turnId };
    }
    if (result.mode === 'activated') {
      observeCompletion(result.completion, reservation.complete);
      return {
        accepted: true,
        turnId: result.turnId,
        completion: result.completion,
        frames: reservation.source,
      };
    }
    if (cleanupKey && observedPause) {
      this.pendingQueuePauseCleanups.set(cleanupKey, observedPause);
    }
    const cleaned = await continueQueueAfterDeliveredSteer(
      this.options.queue,
      input.sessionId,
      observedPause,
    );
    if (cleanupKey && observedPause && cleaned) {
      this.pendingQueuePauseCleanups.delete(cleanupKey);
    }
    return {
      accepted: true,
      turnId: result.turnId,
      frames: completeOnTurnTerminal(reservation),
    };
  }

  private async retryPendingQueuePauseCleanup(
    sessionId: string,
    cleanupKey: string | undefined,
  ): Promise<void> {
    if (!cleanupKey) return;
    const pendingCleanup = this.pendingQueuePauseCleanups.get(cleanupKey);
    if (!pendingCleanup) return;
    if (await continueQueueAfterDeliveredSteer(this.options.queue, sessionId, pendingCleanup)) {
      this.pendingQueuePauseCleanups.delete(cleanupKey);
    }
  }
}

/**
 * The Turn a composer steer started on an idle Session, or was queued to run as after it lost the
 * race (event-driven spec 8.2). A repeat of a send already queued was reported by the first one.
 */
function reportSideMessageTurn(sessionId: string, result: SideMessageDeliveryResult): void {
  const activated = activatedSideMessage(result);
  if (activated) reportStartedTurn(sessionId, activated.turnId);
  if (result.status === 'queued' && result.race !== 'already-queued')
    reportStartedTurn(sessionId, result.turnId);
}

function activatedSideMessage(result: SideMessageDeliveryResult): ActivatedRound | undefined {
  if (result.status !== 'delivered') return undefined;
  const delivered = result.result;
  return delivered.mode === 'activated'
    ? { turnId: delivered.turnId, completion: delivered.completion }
    : undefined;
}

function composerSideMessageResult(
  sessionId: string,
  reservation: SessionStreamReservation,
  result: SideMessageDeliveryResult,
): DirectSendResult {
  if (result.status === 'delivered') {
    const delivered = result.result;
    if (delivered.mode === 'duplicate') {
      reservation.discardIfEmpty();
      return { accepted: true, outcome: 'duplicate', sessionId, turnId: delivered.turnId };
    }
    if (delivered.mode === 'activated') {
      observeCompletion(delivered.completion, reservation.complete);
      return {
        accepted: true,
        turnId: delivered.turnId,
        completion: delivered.completion,
        frames: reservation.source,
      };
    }
    return {
      accepted: true,
      turnId: delivered.turnId,
      frames: completeOnTurnTerminal(reservation),
    };
  }
  reservation.discardIfEmpty();
  if (result.status === 'queued') {
    // The queued Turn reports through the Session stream; this request only acknowledges it.
    return {
      accepted: true,
      outcome: 'queued',
      sessionId,
      turnId: result.turnId,
      race: result.race,
      queue: result.queue,
    };
  }
  if (result.status === 'rejected') return { accepted: false, reason: result.reason };
  return {
    accepted: false,
    reason: 'side-message-undelivered',
    race: result.race,
    ...(result.record ? { undelivered: result.record } : {}),
  };
}

async function continueQueueAfterDeliveredSteer(
  queue: Pick<CommittedQueueCapability, 'continueQueue'>,
  sessionId: string,
  expectedPause: QueuePause | undefined,
): Promise<boolean> {
  if (!expectedPause) return true;
  try {
    await queue.continueQueue(sessionId, expectedPause);
    return true;
  } catch {
    // The message already reached the active Turn; cleanup cannot roll delivery back.
    return false;
  }
}

async function readQueuePause(
  queue: Pick<CommittedQueueCapability, 'snapshot'>,
  sessionId: string,
): Promise<QueuePause | undefined> {
  try {
    return (await queue.snapshot(sessionId)).pause;
  } catch {
    // Delivery stays available when Queue cleanup state cannot be read safely.
    return undefined;
  }
}

async function classifyQueuePauseBlock(
  queue: Pick<CommittedQueueCapability, 'snapshot'>,
  sessionId: string,
  result: Exclude<SubmitTurnResult, { readonly accepted: true }>,
): Promise<DirectSendResult> {
  if (result.reason !== 'priority-blocked') return result;
  return (await readQueuePause(queue, sessionId))
    ? { accepted: false, reason: 'queue-paused' }
    : result;
}

function isPausedQueueSend(input: DirectSendInput): boolean {
  return (
    input.resumePausedQueue === true ||
    input.clientIntent === 'paused-queue-keep' ||
    input.clientIntent === 'paused-queue-clear'
  );
}

function isComposerSteerSend(clientIntent: string | undefined): boolean {
  return clientIntent === 'composer-steer';
}

function completeOnTurnTerminal(
  reservation: SessionStreamReservation,
): AsyncIterableIterator<SessionFrame> {
  const source = reservation.source;
  let closed = false;
  const done = (): IteratorResult<SessionFrame> => ({ done: true, value: undefined });
  const iterator: AsyncIterableIterator<SessionFrame> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    async next() {
      if (closed) return done();
      const result = await source.next();
      if (result.done) {
        closed = true;
        return result;
      }
      if (result.value.kind === 'turn-terminal') {
        closed = true;
        reservation.complete();
      }
      return result;
    },
    async return() {
      if (!closed) {
        closed = true;
        reservation.close();
      }
      return done();
    },
  };
  return iterator;
}

async function retryOnce<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    return operation();
  }
}

function observeCompletion(completion: Promise<unknown>, complete: () => void): void {
  directSendObservations.add(completeAfterSettlement(completion, complete));
}

async function completeAfterSettlement(
  completion: Promise<unknown>,
  complete: () => void,
): Promise<void> {
  try {
    await completion;
  } finally {
    complete();
  }
}

function directSendDisplayOptions(
  input: DirectSendInput,
): Pick<
  NonNullable<SubmitTurnSubmission['delivery']>,
  'displayContent' | 'displayAttachments' | 'hideUserMessage'
> {
  return {
    ...(input.displayContent !== undefined ? { displayContent: input.displayContent } : {}),
    ...(input.displayAttachments
      ? { displayAttachments: input.displayAttachments.map((attachment) => ({ ...attachment })) }
      : {}),
    ...(input.hideUserMessage ? { hideUserMessage: true } : {}),
  };
}
