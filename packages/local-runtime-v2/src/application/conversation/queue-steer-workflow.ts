import { RuntimeEventStatus, RuntimeEventType } from '@mavis/agent-core/protocol';

import {
  QueueServiceError,
  type SessionFrame,
  type SessionStreamReservation,
  type SessionStreamService,
  type CommittedQueueCapability,
  type QueueDispatchClaim,
  type QueueItem,
} from '../../service/session-system/index.js';
import type {
  QueueSteerControl,
  SteerSessionResult,
  TurnService,
} from '../../service/turn-system/index.js';
import { queueClaimDeliveryInput } from '../../service/turn-system/index.js';
import { ApplicationError } from './errors.js';
import { queueServiceApplicationError } from './queue-service-error.js';
import {
  activatedSteer,
  createTaskChildResumePreDelivery,
  isUserProvenanceSource,
  isUserTaskChildResumeSource,
  settleTaskChildRound,
  subagentConcurrencyLimitError,
  taskChildConcurrencyRejectionFor,
  taskChildResumeRequestedTurnId,
  type TaskChildResumeBindingPort,
  type TaskChildResumePort,
} from './task-child-resume-port.js';

export interface QueueSteerInput {
  readonly sessionId: string;
  readonly queueItemId?: string;
}

export interface QueueSteerResult {
  readonly queueItemId: string;
  readonly turnId: string;
}

const QUEUE_IMMEDIATE_SEND_PRODUCER = 'queue-immediate-send';

/** Everything one claimed send-now carries from its claim through its delivery. */
interface QueueSteerClaimContext {
  readonly claim: QueueDispatchClaim;
  readonly delivery: ReturnType<typeof queueClaimDeliveryInput>;
  readonly reservation: SessionStreamReservation;
  readonly state: { consumed: boolean };
  readonly binding: TaskChildResumeBindingPort | undefined;
}

export interface QueueSteerWorkflowOptions {
  readonly queue: Pick<
    CommittedQueueCapability,
    'requireMutableSession' | 'list' | 'get' | 'continueQueue'
  >;
  readonly turn: Pick<TurnService, 'steer'>;
  readonly control: QueueSteerControl;
  readonly stream: Pick<SessionStreamService, 'reserve'>;
  readonly activation: {
    prepareForUserActivation(sessionId: string): Promise<unknown>;
  };
  readonly workspaceGate?: { prepareForSessionStart(sessionId: string): Promise<unknown> };
  /**
   * Binds a send-now in a finished task child Session to its owner. Absent
   * means no such round is ever opened from the queue panel.
   */
  readonly taskChildResume?: TaskChildResumePort;
}

/** Application workflow steering the claimed Queue head into the active Turn. */
export class QueueSteerWorkflow {
  constructor(private readonly options: QueueSteerWorkflowOptions) {}

  async execute(input: QueueSteerInput): Promise<QueueSteerResult> {
    await this.invokeQueue(() => this.options.queue.requireMutableSession(input.sessionId));
    const selected = await this.requireQueuedItem(input);
    const claim = await this.claimSelected(input.sessionId, selected.itemId);
    // Projected once: a redelivery mints a fresh Turn id per projection, so the
    // resume decision and the steer request have to read the same one.
    const delivery = queueClaimDeliveryInput(claim);
    const binding = await this.prepareTaskChildRound(claim, delivery);
    const reservation = this.options.stream.reserve(input.sessionId);
    const context: QueueSteerClaimContext = {
      claim,
      delivery,
      reservation,
      state: { consumed: false },
      binding,
    };
    try {
      const result = await this.steerClaim(context);
      await settleTaskChildRound(binding, {
        activated: activatedSteer(result),
        instead: result.mode,
      });
      if (claim.message.clientIntent !== 'cloud-handoff') await this.endQueuePause(input.sessionId);
      if (!context.state.consumed) await this.consumeClaim(claim, result);
      if (result.mode === 'activated') await waitForTurnVisibility(reservation.source);
      return { queueItemId: claim.item.itemId, turnId: result.turnId };
    } catch (error) {
      await binding?.fail(error);
      throw error;
    } finally {
      reservation.close();
    }
  }

  /**
   * The same decision the composer and queue-dispatch entries make, taken while
   * the claim is still held. Only the user's own queued message may open a round
   * of its own; every other producer keeps today's behavior, where its round
   * belongs to no task.
   *
   * A rejected round releases the claim so the message stays queued for the next
   * wake, and answers the client with the same 409 the other entries surface.
   */
  private async prepareTaskChildRound(
    claim: QueueDispatchClaim,
    delivery: ReturnType<typeof queueClaimDeliveryInput>,
  ): Promise<TaskChildResumeBindingPort | undefined> {
    const port = this.options.taskChildResume;
    if (
      !port ||
      !isUserTaskChildResumeSource({
        source: delivery.ingress.provenance.source,
        batch: claim.item.immediateSendBatch,
      })
    ) {
      return undefined;
    }
    const resume = await port.prepare({
      childSessionId: claim.sessionId,
      ...(delivery.requestedTurnId ? { requestedTurnId: delivery.requestedTurnId } : {}),
    });
    if (resume.kind === 'resume') return resume.binding;
    if (resume.kind === 'skip') return undefined;
    await this.options.control.release(claim);
    throw subagentConcurrencyLimitError(resume.limit);
  }

  /**
   * Settles the claimed item after a durably delivered steer. When the active
   * Turn hits the exit boundary before this settles, the steering requeue
   * takes the item identity over and deletes the claimed row first; that
   * vanished claim is settled work, not an error. A claim that resurfaced as
   * the original queued row is real trouble and keeps throwing.
   */
  private async consumeClaim(
    claim: QueueDispatchClaim,
    result: Extract<SteerSessionResult, { readonly delivered: true }>,
  ): Promise<void> {
    try {
      await this.options.control.consume(claim, consumeOutcome(result));
    } catch (error) {
      const survivor = await this.invokeQueue(() =>
        this.options.queue.get(claim.sessionId, claim.item.itemId),
      );
      const transferred = survivor?.immediateSendBatch?.members.some(
        (member) =>
          (member.queueClaim?.itemId === claim.item.itemId &&
            member.queueClaim.claimId === claim.claimId) ||
          (member.sourceMessageId === claim.item.itemId &&
            member.messageKey === `steer:${QUEUE_IMMEDIATE_SEND_PRODUCER}:${claim.claimId}`),
      );
      if (survivor && survivor.createdAt === claim.item.createdAt && !transferred) throw error;
    }
  }

  private async steerClaim(
    context: QueueSteerClaimContext,
  ): Promise<Extract<SteerSessionResult, { readonly delivered: true }>> {
    const { claim } = context;
    const request = this.steerRequest(context);
    let result: SteerSessionResult;
    try {
      result = await this.options.turn.steer(request);
    } catch (error) {
      await this.options.control.release(claim);
      throw error;
    }
    if (!result.delivered) {
      await this.options.control.release(claim);
      // Read before the claim is released above is not possible here; the cap is
      // still what the user has to act on, so it is read from the owner now.
      const concurrency = await taskChildConcurrencyRejectionFor(
        this.options.taskChildResume,
        claim.sessionId,
        result.reason,
      );
      if (concurrency) throw subagentConcurrencyLimitError(concurrency.limit);
      throw new ApplicationError(
        409,
        queueSteerRejectionKey(result.reason),
        `Queue item could not start (${result.reason}): ${claim.sessionId}/${claim.item.itemId}`,
      );
    }
    return result;
  }

  private steerRequest(context: QueueSteerClaimContext): Parameters<TurnService['steer']>[0] {
    const { claim, delivery, reservation, binding } = context;
    return {
      sessionId: claim.sessionId,
      input: delivery.input,
      ...(claim.item.immediateSendBatch
        ? { immediateSendBatch: claim.item.immediateSendBatch }
        : {}),
      createdAt: claim.item.createdAt,
      provenance: delivery.ingress.provenance,
      producerId: QUEUE_IMMEDIATE_SEND_PRODUCER,
      // The idempotency domain is one claim, not the item's lifetime: a
      // requeued item restores its id, and a later send-now must be a fresh
      // delivery instead of replaying the old receipt as a duplicate that
      // consumes the item without any Turn reading it.
      idempotencyKey: claim.claimId,
      // The item's own request id becomes a receipt of the Turn this delivers
      // into, so a repeated request for that item finds it instead of
      // delivering the same message again.
      ...(claim.clientRequestId ? { receiptAliases: [claim.clientRequestId] } : {}),
      modelSelectionScope: 'activation-only',
      admissionPriority: { kind: 'selected-queue-item', queueClaimId: claim.claimId },
      // The queue item's own source, and only that: this receipt is what makes a
      // repeated request for the item find the Turn that already consumed it, so
      // it must not narrow when a batch happens to carry a machine message. The
      // batch members decide whether the round is taken over as a resumed task
      // (`prepareTaskChildRound`), which is a different question.
      ...(isUserProvenanceSource(delivery.ingress.provenance.source)
        ? { sourceMessageId: claim.item.itemId }
        : {}),
      ...(delivery.inputSafetyDecision
        ? { inputSafetyDecision: delivery.inputSafetyDecision }
        : {}),
      ...(delivery.userMessageId ? { userMessageId: delivery.userMessageId } : {}),
      ...taskChildResumeRequestedTurnId(binding, delivery.requestedTurnId),
      ...(delivery.clientIntent ? { clientIntent: delivery.clientIntent } : {}),
      delivery: this.steerDeliveryOptions(context),
      preDelivery: createTaskChildResumePreDelivery({
        binding,
        reservation,
        sessionId: claim.sessionId,
        workspaceGate: this.options.workspaceGate,
      }),
    };
  }

  private steerDeliveryOptions(
    context: QueueSteerClaimContext,
  ): Parameters<TurnService['steer']>[0]['delivery'] {
    const { claim, delivery, state } = context;
    let accepted: Parameters<QueueSteerControl['observe']>[1] | undefined;
    return {
      propagateDeliveryFailure: true,
      unstartedFromTurnIds: delivery.unstartedFromTurnIds,
      beforeSubmit: (turnId) => this.options.control.prepareDelivery(claim, turnId),
      onAccepted: (result) => {
        accepted = result;
        this.options.control.observe(claim, result);
      },
      ...(delivery.hideUserMessage !== undefined
        ? { hideUserMessage: delivery.hideUserMessage }
        : {}),
      ...(delivery.displayContent !== undefined ? { displayContent: delivery.displayContent } : {}),
      ...(delivery.displayAttachments ? { displayAttachments: delivery.displayAttachments } : {}),
      beforeStart: async () => {
        await this.options.activation.prepareForUserActivation(claim.sessionId);
        if (!accepted) throw new Error('Queue delivery has no accepted Turn');
        await this.consumeClaim(claim, {
          delivered: true,
          mode: 'activated',
          turnId: accepted.turnId,
          completion: accepted.completion,
        });
        state.consumed = true;
      },
    };
  }

  private async claimSelected(sessionId: string, itemId: string): Promise<QueueDispatchClaim> {
    const claim = await this.options.control.claim({ sessionId, itemId });
    if (claim) return claim;
    const current = await this.invokeQueue(() => this.options.queue.get(sessionId, itemId));
    if (!current) throw queueItemNotFound(sessionId, itemId);
    throw queueItemClaimed(sessionId, itemId);
  }

  private async requireQueuedItem(input: QueueSteerInput): Promise<QueueItem> {
    const queueItemId = input.queueItemId;
    const item = queueItemId
      ? await this.invokeQueue(() => this.options.queue.get(input.sessionId, queueItemId))
      : (await this.invokeQueue(() => this.options.queue.list(input.sessionId)))[0];
    if (!item) throw queueItemNotFound(input.sessionId, queueItemId);
    if (item.status !== 'queued') throw queueItemClaimed(input.sessionId, item.itemId);
    return item;
  }

  /**
   * Steer is the explicit user command that ends QueuePaused, so the remaining items drain
   * normally once the joined or activated Turn releases.
   *
   * Called only after steer admission succeeds: a Steer that was never admitted must leave the
   * Queue guarded. At that point the message is already delivered, so this is best-effort — a
   * failing cleanup must not report an accepted Steer as failed, or the client would raise an
   * error and the user could steer the same item twice. A failure simply leaves QueuePaused in
   * place, which is the guarded direction, and the next explicit Continue retries this path.
   */
  private async endQueuePause(sessionId: string): Promise<void> {
    try {
      await this.options.queue.continueQueue(sessionId);
    } catch {
      // Intentionally ignored; see the contract above.
    }
  }

  private async invokeQueue<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof QueueServiceError) throw queueServiceApplicationError(error);
      throw error;
    }
  }
}

function consumeOutcome(
  result: Extract<SteerSessionResult, { readonly delivered: true }>,
): Parameters<QueueSteerControl['consume']>[1] {
  return result.mode === 'activated'
    ? { mode: 'activated', turnId: result.turnId, completion: result.completion }
    : { mode: result.mode, turnId: result.turnId };
}

async function waitForTurnVisibility(source: AsyncIterableIterator<SessionFrame>): Promise<void> {
  for (;;) {
    const next = await source.next();
    if (next.done) throw new Error('Queue Steer Turn stream closed before start');
    if (isStartedOrTerminalFrame(next.value)) return;
  }
}

function isStartedOrTerminalFrame(frame: SessionFrame): boolean {
  if (frame.kind === 'turn-terminal') return true;
  if (frame.kind !== 'runtime-event' || !isRecord(frame.data)) return false;
  const payload = frame.data['payload'];
  return (
    frame.data['type'] === RuntimeEventType.SESSION_STATUS &&
    isRecord(payload) &&
    payload['status'] === RuntimeEventStatus.RUNNING
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function queueItemNotFound(sessionId: string, queueItemId?: string): ApplicationError {
  return new ApplicationError(
    404,
    'local_queue_item_not_found',
    queueItemId
      ? `Queue item not found: ${sessionId}/${queueItemId}`
      : `No queued item is available: ${sessionId}`,
  );
}

function queueItemClaimed(sessionId: string, queueItemId: string): ApplicationError {
  return new ApplicationError(
    409,
    'local_queue_item_claimed',
    `Queue item is already being dispatched: ${sessionId}/${queueItemId}`,
  );
}

function queueSteerRejectionKey(reason: string): string {
  if (reason === 'computer-use-requires-new-turn') return 'local_computer_use_requires_new_turn';
  if (reason === 'plan-mode-requires-new-turn') return 'local_plan_mode_requires_new_turn';
  return 'local_queue_dispatch_rejected';
}
