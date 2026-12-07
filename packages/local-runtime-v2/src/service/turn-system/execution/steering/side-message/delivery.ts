import type {
  SideMessageDeliveryResult,
  SideMessageFallbackEvent,
  SideMessageRaceReason,
  SteerDeliveryFaultKind,
  SteerDeliveryFaultPort,
  SteerSessionInput,
  SteerSessionResult,
  SideMessageDeliveryCallOptions,
  SubmitTurnResult,
  SubmitTurnSubmission,
  UndeliveredSideMessage,
  UndeliveredSideMessageRecorder,
} from '../../../contracts.js';
import type { CommittedQueueCapability } from '../../../../session-system/index.js';
import type { TurnRepository } from '../../../persistence/contracts.js';
import { createUserMessageId } from '../../../../session-system/shared/user-message-id.js';
import { steeringMessageKey } from '../../../steering-identity.js';
import type { SteerSessionService } from '../steer-session.service.js';

export interface SideMessageDeliveryOptions {
  readonly steer: Pick<SteerSessionService, 'steerWithTargetHook'>;
  readonly submission: { submit(input: SubmitTurnSubmission): Promise<SubmitTurnResult> };
  readonly queue: Pick<CommittedQueueCapability, 'findByClientRequestId'>;
  /** Durable Turn ingress receipts; they outlive the Queue item a Turn consumed. */
  readonly receipts: Pick<TurnRepository, 'findSteeringReceipt'>;
  readonly faults?: SteerDeliveryFaultPort;
  readonly observe?: (event: SideMessageFallbackEvent) => void;
  /** Keeps an undelivered message as a display row and pauses an active Goal. */
  readonly undelivered?: UndeliveredSideMessageRecorder;
  readonly nowMs?: () => number;
}

export interface SideMessageDelivery {
  deliver(
    input: SteerSessionInput,
    callOptions?: SideMessageDeliveryCallOptions,
  ): Promise<SideMessageDeliveryResult>;
}

const SIDE_MESSAGE_RACES: ReadonlySet<string> = new Set<SideMessageRaceReason>([
  'active-turn',
  'delivery-closed',
  'compaction-active',
  'ingress-conflict',
  'priority-blocked',
  'computer-use-requires-new-turn',
  'active-model-override-unsupported',
  'continuation-unavailable',
]);

/** The race outcome each verification fault stands in for at the selected target. */
const FAULT_RACES: Readonly<Record<SteerDeliveryFaultKind, SideMessageRaceReason>> = {
  'turn-ended': 'active-turn',
  closing: 'delivery-closed',
  'continuation-unavailable': 'continuation-unavailable',
  'ingress-conflict': 'ingress-conflict',
  undeliverable: 'active-turn',
};

/** Vetoes one delivery at its selected target; never escapes this module. */
class SubstitutedSteerOutcome extends Error {
  constructor(readonly race: SideMessageRaceReason) {
    super(`Steer delivery outcome substituted: ${race}`);
    this.name = 'SubstitutedSteerOutcome';
  }
}

/** The verification `undeliverable` fault makes the Queue fallback itself fail. */
class InjectedFallbackFailure extends Error {
  constructor() {
    super('Side message Queue fallback failed by verification fault');
    this.name = 'InjectedFallbackFailure';
  }
}

interface DeliveryAttempt {
  targetTurnId?: string;
  fault?: SteerDeliveryFaultKind;
}

/**
 * One delivery workflow for user side messages from every entry (Desktop
 * composer, TUI). A turn-switch race is not the user's error, so the same
 * message moves into the Session Queue; only when that also fails is it
 * reported undelivered.
 */
export function createSideMessageDelivery(
  options: SideMessageDeliveryOptions,
): SideMessageDelivery {
  return {
    deliver: (input, callOptions) =>
      deliverSideMessage(options, input, callOptions?.recordUndelivered !== false),
  };
}

async function deliverSideMessage(
  options: SideMessageDeliveryOptions,
  input: SteerSessionInput,
  recordUndelivered: boolean,
): Promise<SideMessageDeliveryResult> {
  const fallback = fallbackSubmission(input);
  const context: FallbackContext = { options, input, fallback, attempt: {}, recordUndelivered };
  if (await isAlreadyQueued(options, input.sessionId, fallback.clientRequestId)) {
    // A repeated request whose first attempt already fell back: replay the
    // idempotent enqueue instead of steering a second copy into a Turn.
    return enqueueFallback(context, 'already-queued');
  }
  // Read after the Queue: a Turn admits the queued copy before its item leaves
  // the Queue, so an item missing above has already left its durable receipt.
  const consumed = await findConsumedFallback(options, input.sessionId, fallback.clientRequestId);
  if (consumed) {
    // The queued copy already ran (or runs) as its own Turn; steering it again
    // would deliver the same instruction twice.
    return {
      status: 'delivered',
      result: { delivered: true, mode: 'duplicate', turnId: consumed.turnId },
    };
  }
  const recorded = recordUndelivered
    ? await findRecorded(options, input.sessionId, fallback.userMessageId)
    : undefined;
  // A repeated request whose first attempt was recorded undelivered replays that
  // outcome; delivering it now would leave the recorded row behind as a copy.
  if (recorded) return undeliveredResult(context, 'active-turn', 'already-recorded', recorded);
  const steered = await steerAtTarget(options, input, context.attempt);
  if (steered.delivered) return { status: 'delivered', result: steered };
  if (!isSideMessageRace(steered.reason)) return { status: 'rejected', reason: steered.reason };
  return enqueueFallback(context, steered.reason);
}

type SubstitutableSteerResult =
  | SteerSessionResult
  | { readonly delivered: false; readonly reason: SideMessageRaceReason };

async function steerAtTarget(
  options: SideMessageDeliveryOptions,
  input: SteerSessionInput,
  attempt: DeliveryAttempt,
): Promise<SubstitutableSteerResult> {
  try {
    return await options.steer.steerWithTargetHook(input, async ({ sessionId, turnId }) => {
      attempt.targetTurnId = turnId;
      const fault = await options.faults?.consume({ sessionId, turnId });
      if (!fault) return;
      attempt.fault = fault;
      throw new SubstitutedSteerOutcome(FAULT_RACES[fault]);
    });
  } catch (error) {
    if (error instanceof SubstitutedSteerOutcome) return { delivered: false, reason: error.race };
    throw error;
  }
}

/** One side message on its way into the Queue fallback. */
interface FallbackContext {
  readonly options: SideMessageDeliveryOptions;
  readonly input: SteerSessionInput;
  readonly fallback: FallbackSubmission;
  readonly attempt: DeliveryAttempt;
  readonly recordUndelivered: boolean;
}

type FallbackRace = SideMessageRaceReason | 'already-queued';

async function enqueueFallback(
  context: FallbackContext,
  race: FallbackRace,
): Promise<SideMessageDeliveryResult> {
  let result: SubmitTurnResult;
  try {
    if (context.attempt.fault === 'undeliverable') throw new InjectedFallbackFailure();
    result = await context.options.submission.submit(context.fallback);
  } catch (error) {
    return undelivered(context, race, error);
  }
  if (!result.accepted || result.mode !== 'queued') {
    return undelivered(
      context,
      race,
      result.accepted ? `unexpected-${result.mode}` : result.reason,
    );
  }
  report(context, race, {
    outcome: 'queued',
    queueItemId: result.queue.itemId,
    queuedTurnId: result.turnId,
  });
  return {
    status: 'queued',
    race,
    turnId: result.turnId,
    completion: result.completion,
    queue: result.queue,
  };
}

/**
 * The single seam for a side message the runtime received but could neither
 * steer into a Turn nor queue. The recorder keeps it as an undelivered display
 * row and pauses an active Goal; without one (or with no active Goal) the
 * caller keeps its existing failure reply.
 */
async function undelivered(
  context: FallbackContext,
  race: FallbackRace,
  failure: unknown,
): Promise<SideMessageDeliveryResult> {
  report(context, race, { outcome: 'failed', failure: describeFailure(failure) });
  // A replayed request has no race of its own; the original race already queued it once.
  const reportedRace: SideMessageRaceReason = race === 'already-queued' ? 'active-turn' : race;
  const result = undeliveredResult(context, reportedRace, failure);
  if (!context.recordUndelivered || !context.options.undelivered) return result;
  let record: Awaited<ReturnType<UndeliveredSideMessageRecorder['record']>>;
  try {
    record = await context.options.undelivered.record(result.message);
  } catch {
    // The failure reply stays authoritative when the record cannot be kept.
    return result;
  }
  return record ? { ...result, record } : result;
}

function undeliveredResult(
  context: Pick<FallbackContext, 'input' | 'fallback' | 'options'>,
  reportedRace: SideMessageRaceReason,
  failure: unknown,
  record?: Awaited<ReturnType<UndeliveredSideMessageRecorder['record']>>,
): Extract<SideMessageDeliveryResult, { readonly status: 'undelivered' }> {
  const { input } = context;
  const message: UndeliveredSideMessage = {
    sessionId: input.sessionId,
    userMessageId: context.fallback.userMessageId,
    content: input.input.text,
    attachments: input.input.attachments ?? [],
    ...(input.delivery?.displayContent !== undefined
      ? { displayContent: input.delivery.displayContent }
      : {}),
    ...(input.delivery?.displayAttachments
      ? { displayAttachments: input.delivery.displayAttachments }
      : {}),
    ...(input.input.model ? { model: input.input.model } : {}),
    ...(input.input.computerUse ? { computerUse: { enable: input.input.computerUse.enable } } : {}),
    provenance: input.provenance,
    createdAtMs: input.createdAt ?? Math.floor((context.options.nowMs ?? Date.now)()),
    race: reportedRace,
    failure,
  };
  return { status: 'undelivered', race: reportedRace, message, ...(record ? { record } : {}) };
}

async function findRecorded(
  options: SideMessageDeliveryOptions,
  sessionId: string,
  messageId: string,
): Promise<Awaited<ReturnType<UndeliveredSideMessageRecorder['find']>>> {
  try {
    return await options.undelivered?.find(sessionId, messageId);
  } catch {
    // An unreadable record only loses the replay shortcut.
    return undefined;
  }
}

function report(
  context: FallbackContext,
  race: FallbackRace,
  outcome: Pick<SideMessageFallbackEvent, 'outcome' | 'queueItemId' | 'queuedTurnId' | 'failure'>,
): void {
  const { attempt, input } = context;
  try {
    context.options.observe?.({
      sessionId: input.sessionId,
      producerId: input.producerId,
      race,
      ...(attempt.targetTurnId ? { targetTurnId: attempt.targetTurnId } : {}),
      ...(attempt.fault ? { injectedFault: attempt.fault } : {}),
      ...outcome,
    });
  } catch {
    // The fallback outcome is authoritative; its log line is best-effort.
  }
}

type FallbackSubmission = SubmitTurnSubmission & {
  readonly clientRequestId: string;
  readonly userMessageId: NonNullable<SubmitTurnSubmission['userMessageId']>;
};

/**
 * A plain queued user message carrying the same content, attachments, display
 * projection and model choice. Steer-only hooks (pre-delivery, receipts,
 * output contracts) and the steer client intent stay behind; the deterministic
 * client request id makes a repeated request replay the same Queue item.
 */
function fallbackSubmission(input: SteerSessionInput): FallbackSubmission {
  const clientRequestId = `side-message:${input.producerId}:${input.idempotencyKey}`;
  // The display identity the steer itself would have used, so the queued row
  // and any later record of this message share one stable id.
  const userMessageId =
    input.userMessageId ??
    createUserMessageId({ sessionId: input.sessionId, messageKey: steeringMessageKey(input) });
  const delivery = input.delivery;
  return {
    sessionId: input.sessionId,
    input: input.input,
    ...(input.inputSafetyDecision ? { inputSafetyDecision: input.inputSafetyDecision } : {}),
    provenance: input.provenance,
    allowQueue: true,
    clientRequestId,
    userMessageId,
    delivery: {
      ...(delivery?.hideUserMessage !== undefined
        ? { hideUserMessage: delivery.hideUserMessage }
        : {}),
      ...(delivery?.displayContent !== undefined
        ? { displayContent: delivery.displayContent }
        : {}),
      ...(delivery?.displayAttachments ? { displayAttachments: delivery.displayAttachments } : {}),
      userMessageId,
    },
  };
}

/** Queued or claimed: the enqueue replay returns that same item. */
async function isAlreadyQueued(
  options: SideMessageDeliveryOptions,
  sessionId: string,
  clientRequestId: string,
): Promise<boolean> {
  try {
    return Boolean(await options.queue.findByClientRequestId(sessionId, clientRequestId));
  } catch {
    // An unreadable Queue only loses the replay shortcut; the enqueue stays idempotent.
    return false;
  }
}

async function findConsumedFallback(
  options: SideMessageDeliveryOptions,
  sessionId: string,
  clientRequestId: string,
): Promise<{ readonly turnId: string } | undefined> {
  try {
    return await options.receipts.findSteeringReceipt({ sessionId, clientRequestId });
  } catch {
    // An unreadable receipt only loses the replay shortcut.
    return undefined;
  }
}

function isSideMessageRace(reason: string): reason is SideMessageRaceReason {
  return SIDE_MESSAGE_RACES.has(reason);
}

function describeFailure(failure: unknown): string {
  if (typeof failure === 'string') return failure;
  if (failure instanceof Error) return failure.name;
  return 'unknown';
}
