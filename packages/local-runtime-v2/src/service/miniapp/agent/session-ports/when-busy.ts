import { randomUUID } from 'node:crypto';

import { miniAppSendOrigin } from '@mavis/shared/miniapp-send-origin';

import {
  createUserMessageId,
  type CommittedQueueCapability,
  type SessionFrame,
  type SessionRecord,
  type UserMessageId,
} from '../../../session-system/index.js';
import type { AgentHostTurnOutcome, TurnService } from '../../../turn-system/index.js';
import { detach, settleQuietly } from '../../../channel-system/settle.js';
import {
  MiniAppAgentError,
  type MiniAppAgentModelSelection,
  type MiniAppHostTurn,
} from '../contracts.js';
import { abortError } from '../gateway-admission.js';
import { modelSelectionFromQueue, modelSelectionFromRecord } from '../model-selection.js';
import {
  ABORTED,
  abortQuietly,
  beforeDispatch,
  committedRows,
  confirmCancelled,
  deliverChecked,
  detachedError,
  detachedOnly,
  emit,
  errorFields,
  finish,
  followOwnedTurn,
  outcomeUnknown,
  preDeliveryCheck,
  read,
  readField,
  rejectedTurn,
  resumeAfterStaleTerminal,
  settleAbortedTurn,
  TIMED_OUT,
  timeoutPromise,
  type FollowInput,
  type FrameSource,
  type RunTurnInput,
  type RunTurnResult,
  type TurnFollowPorts,
} from './turn-follow.js';
import {
  QUEUE_REMOVED,
  watchRequeue,
  type RequeueWatch,
  type RequeueWatchPorts,
} from './requeue-watch.js';
import type { TurnTerminalWatch } from './turn-terminals.js';

/** What `whenBusy` needs beyond following a turn: steering, the session queue, the session model. */
export interface WhenBusyPorts extends TurnFollowPorts, RequeueWatchPorts {
  readonly turns: Pick<TurnService, 'steer' | 'submit' | 'abort'>;
  readonly queue: Pick<CommittedQueueCapability, 'snapshot' | 'list' | 'get' | 'cancel'>;
  readonly repository: {
    get(
      sessionId: string,
    ): Promise<
      | (Pick<
          SessionRecord,
          'agentName' | 'effectiveModel' | 'effectiveModelVariant' | 'effectiveModelThinking'
        > & { readonly sessionKind?: SessionRecord['sessionKind'] })
      | undefined
    >;
  };
  readonly nowMs: () => number;
}

/** The Desktop composer steer producer semantics: never extends a finished answer, kept on stop. */
const MINIAPP_STEER_PRODUCER = 'miniapp-steer';

/** Rejections that mean "a turn is running or work is queued ahead": the text waits in the queue. */
const QUEUE_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  'active-turn',
  'compaction-active',
  'priority-blocked',
  'delivery-closed',
]);

/** How long a queued text that was settled without being seen in a turn may still show up. */
const LANDING_AFTER_SETTLE_TIMEOUT_MS = 15_000;

interface WhenBusyInput extends FollowInput {
  readonly text: string;
  readonly whenBusy?: RunTurnInput['whenBusy'];
  readonly onOwnTurn?: () => void;
  readonly beforeDelivery?: () => void;
  /** `runHostTurn`: re-verifies target eligibility after an intermediate async pause check. */
  readonly recheckTarget?: () => Promise<void>;
  /** `runHostTurn`: the Mini App every text this call submits is stamped with. */
  readonly originPluginId?: string;
  /** `runHostTurn`: told the turn holding the call's slot once the call lets go. */
  readonly onHostTurn?: (turn: MiniAppHostTurn) => void;
  /** `runHostTurn`: ends of the session's turns the call holds no completion for. */
  readonly terminals?: TurnTerminalWatch;
}

/** What starting the text as its own turn reads from the call. */
type StartInput = Pick<
  WhenBusyInput,
  'sessionId' | 'text' | 'beforeDelivery' | 'recheckTarget' | 'originPluginId'
>;

interface WhenBusyRun {
  readonly source: FrameSource;
  readonly aborted: Promise<typeof ABORTED>;
  readonly startedAtMs: number;
}

/** One text's identity, chosen up front so it can be found wherever the runtime puts it. */
interface MessageIdentity {
  readonly requestId: string;
  readonly userMessageId: UserMessageId;
}

/** Where the text went when it was handed over. */
type Placement =
  | {
      readonly kind: 'turn';
      readonly turnId: string;
      readonly completion: Promise<AgentHostTurnOutcome>;
    }
  /** Handed to the running turn `turnId`, not read yet. */
  | { readonly kind: 'pending'; readonly turnId: string }
  /** Waiting in the session queue; `turnId` is the one reserved for its own turn. */
  | {
      readonly kind: 'queued';
      readonly itemId: string;
      readonly turnId: string;
      readonly settled: Promise<AgentHostTurnOutcome>;
      /** The model the queue froze into the item at admission; its turn runs on it. */
      readonly model?: MiniAppAgentModelSelection;
    };

type Busy = { readonly kind: 'busy'; readonly reason: string };

type Started = Extract<Placement, { readonly kind: 'turn' }> | Busy;

type Attempt = Placement | Busy;

/**
 * A `run` without `whenBusy`: the text opens its own turn, like a Desktop composer send on an
 * idle session, or comes back `busy` without having reached any turn. A busy session is running a
 * turn (whoever started it: this Mini App, the side panel, a background task delivery) or has
 * work waiting ahead.
 */
export async function startIfIdle(options: WhenBusyPorts, input: StartInput): Promise<Started> {
  const message = newMessageIdentity(input.sessionId);
  const first = await startMessage(options, input, message);
  return first.kind === 'busy' ? keepEmptiedPausedQueue(options, input, message, first) : first;
}

/**
 * `whenBusy` follows the Desktop composer: an idle session starts a turn; a busy one queues the
 * text or steers it into the running turn. The call then follows the turn its own text opened,
 * or ends `steered` once a running turn took the text in.
 */
export async function runWhenBusy(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  run: WhenBusyRun,
): Promise<RunTurnResult> {
  const message = newMessageIdentity(input.sessionId);
  // Watched before the text is handed over: the running turn may put it back at any point after.
  const requeue =
    input.whenBusy === 'steer'
      ? watchRequeue(options, input.sessionId, message.userMessageId, input.detachSignal)
      : undefined;
  try {
    return await deliverMessage(options, input, {
      ...run,
      message,
      ...(requeue ? { requeue } : {}),
    });
  } finally {
    requeue?.dispose();
  }
}

interface DeliveryRun extends WhenBusyRun {
  readonly message: MessageIdentity;
  /** Only for a steer: where the runtime put the text back when the running turn did not read it. */
  readonly requeue?: RequeueWatch;
}

async function deliverMessage(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  run: DeliveryRun,
): Promise<RunTurnResult> {
  const { message } = run;
  const placement = await placeMessage(options, input, message);
  if (placement.kind === 'turn') {
    input.onOwnTurn?.();
    reportOwnTurn(options, input, placement);
    return followOwnedTurn(options, input, { ...run, turnId: placement.turnId });
  }
  if (placement.kind === 'pending') {
    emit(input.onEvent, [
      { type: 'message.pending', sessionId: input.sessionId, turnId: placement.turnId },
    ]);
  }
  try {
    return await awaitLanding(options, input, { ...run, placement });
  } catch (error) {
    if (!(error instanceof MiniAppAgentError)) {
      if (placement.kind === 'queued') await cancelQueuedQuietly(options, input, placement);
      if (placement.kind === 'pending') holdPendingSteerTurn(input, placement.turnId);
    }
    throw error;
  }
}

/** The call's own text opened `turnId` in a user's session; switching `session:run` off stops it. */
export function reportOwnTurn(
  options: TurnFollowPorts,
  input: Pick<WhenBusyInput, 'sessionId' | 'onHostTurn'>,
  turn: { readonly turnId: string; readonly completion: Promise<unknown> },
): void {
  const { turnId, completion } = turn;
  input.onHostTurn?.({
    turnId,
    completion,
    abort: () => abortQuietly(options, input.sessionId, turnId, 'miniapp-permission-revoked'),
  });
}

/** Holds the call's slot until the running turn a pending steer was handed to ends. */
function holdPendingSteerTurn(input: WhenBusyInput, turnId: string): void {
  if (!input.onHostTurn || !input.terminals) return;
  input.onHostTurn({ turnId, completion: input.terminals.ended(turnId) });
}

function newMessageIdentity(sessionId: string): MessageIdentity {
  const requestId = randomUUID();
  return {
    requestId,
    userMessageId: createUserMessageId({ sessionId, messageKey: `miniapp:${requestId}` }),
  };
}

/**
 * The text runs as its own turn when the session is idle; a busy session queues it or (with
 * `steer`) hands it to the running turn.
 */
async function placeMessage(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  message: MessageIdentity,
): Promise<Placement> {
  const first =
    input.whenBusy === 'steer'
      ? await steerMessage(options, input, message)
      : await startMessage(options, input, message);
  if (first.kind !== 'busy') return first;
  const kept = await keepEmptiedPausedQueue(options, input, message, first);
  if (kept.kind === 'turn') return kept;
  await input.recheckTarget?.();
  return enqueueMessage(options, input, message);
}

/**
 * An idle session behind a paused queue starts the turn only when nothing the user stopped is
 * still queued, resuming the queue (Desktop's automatic "keep"); otherwise it stays busy.
 */
async function keepEmptiedPausedQueue(
  options: WhenBusyPorts,
  input: StartInput,
  message: MessageIdentity,
  busy: Busy,
): Promise<Started> {
  if (
    busy.reason !== 'priority-blocked' ||
    !(await isPausedWithoutQueuedItems(options, input.sessionId))
  ) {
    return busy;
  }
  await input.recheckTarget?.();
  const kept = await startMessage(options, input, message, { resumePausedQueue: true });
  return kept.kind === 'turn' ? kept : busy;
}

/**
 * A `session.run` text carries its Mini App as `sourceContext.origin`; the queue, a requeued
 * batch and the committed message keep it from here, whichever way the text reaches a turn.
 */
function messageProvenance(
  sessionId: string,
  message: MessageIdentity,
  originPluginId: string | undefined,
) {
  return {
    source: 'miniapp',
    routingFingerprint: `miniapp:${sessionId}:${message.requestId}`,
    ...(originPluginId ? { sourceContext: { origin: miniAppSendOrigin(originPluginId) } } : {}),
  } as const;
}

async function startMessage(
  options: WhenBusyPorts,
  input: StartInput,
  message: MessageIdentity,
  resume: { readonly resumePausedQueue?: true } = {},
): Promise<Started> {
  const { sessionId } = input;
  const result = await deliverChecked(() =>
    options.turns.submit({
      sessionId,
      allowQueue: false,
      input: { text: input.text },
      provenance: messageProvenance(sessionId, message, input.originPluginId),
      userMessageId: message.userMessageId,
      ...(resume.resumePausedQueue
        ? { resumePausedQueue: true, clientIntent: 'paused-queue-keep' }
        : {}),
      delivery: preDeliveryCheck(input.beforeDelivery, input.recheckTarget),
    }),
  );
  if (result.accepted) {
    ignoreCompletion(result.completion);
    return { kind: 'turn', turnId: result.turnId, completion: result.completion };
  }
  if (QUEUE_FALLBACK_REASONS.has(result.reason)) return { kind: 'busy', reason: result.reason };
  throw rejectedTurn();
}

async function steerMessage(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  message: MessageIdentity,
): Promise<Attempt> {
  const { sessionId } = input;
  const result = await deliverChecked(() =>
    options.turns.steer({
      sessionId,
      input: { text: input.text },
      producerId: MINIAPP_STEER_PRODUCER,
      idempotencyKey: message.requestId,
      userMessageId: message.userMessageId,
      provenance: messageProvenance(sessionId, message, input.originPluginId),
      ...preDeliveryCheck(input.beforeDelivery, input.recheckTarget),
    }),
  );
  if (!result.delivered) {
    if (QUEUE_FALLBACK_REASONS.has(result.reason)) return { kind: 'busy', reason: result.reason };
    throw rejectedTurn();
  }
  if (result.mode === 'activated') {
    ignoreCompletion(result.completion);
    return { kind: 'turn', turnId: result.turnId, completion: result.completion };
  }
  if (result.mode === 'steered') return { kind: 'pending', turnId: result.turnId };
  // A fresh idempotency key cannot match an earlier delivery.
  throw outcomeUnknown('Mini App Agent steer matched an earlier delivery');
}

async function enqueueMessage(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  message: MessageIdentity,
): Promise<Placement> {
  const { sessionId } = input;
  // A queued item runs later without a delivery hook; this is the last point the call can stop it.
  input.beforeDelivery?.();
  const result = await options.turns.submit({
    sessionId,
    allowQueue: true,
    input: { text: input.text },
    provenance: messageProvenance(sessionId, message, input.originPluginId),
    userMessageId: message.userMessageId,
  });
  if (!result.accepted) throw rejectedTurn();
  if (result.mode !== 'queued') {
    ignoreCompletion(result.completion);
    return { kind: 'turn', turnId: result.turnId, completion: result.completion };
  }
  emit(input.onEvent, [{ type: 'run.queued', sessionId, position: result.queue.position }]);
  const model = await frozenItemModel(options, sessionId, result.queue.itemId);
  return {
    kind: 'queued',
    itemId: result.queue.itemId,
    turnId: result.turnId,
    settled: result.completion,
    ...(model ? { model } : {}),
  };
}

/**
 * Queue admission freezes a listed managed model into the item, and the dispatcher runs the turn
 * on it whatever the session switches to meanwhile. Undefined when the item froze none (that turn
 * resolves the session's model when it runs) or when it was already taken.
 */
async function frozenItemModel(
  options: WhenBusyPorts,
  sessionId: string,
  itemId: string,
): Promise<MiniAppAgentModelSelection | undefined> {
  try {
    return modelSelectionFromQueue((await options.queue.get(sessionId, itemId))?.model);
  } catch (error) {
    options.logger.warn(
      { stage: 'queued-model', sessionId, itemId, ...errorFields(error) },
      'Mini App Agent could not read the model its queued message runs on',
    );
    return undefined;
  }
}

async function isPausedWithoutQueuedItems(
  options: WhenBusyPorts,
  sessionId: string,
): Promise<boolean> {
  return beforeDispatch(options, { stage: 'queue-pause-lookup', sessionId }, async () => {
    const [snapshot, items] = await Promise.all([
      options.queue.snapshot(sessionId),
      options.queue.list(sessionId),
    ]);
    return snapshot.pause !== undefined && items.length === 0;
  });
}

/** The run follows its turn through the session stream; the completion only must not go unhandled. */
function ignoreCompletion(completion: Promise<unknown>): void {
  detach(settleQuietly(completion));
}

interface Landing {
  readonly turnId: string;
  /** Taken in by a turn that was already running, rather than opening one. */
  readonly steered: boolean;
}

type LandingWait = DeliveryRun & {
  readonly placement: Exclude<Placement, { readonly kind: 'turn' }>;
};

/**
 * Waits until the text shows up in a turn. A `steered_user` row means a running turn took it in
 * (read, or kept in the conversation when that turn stopped); any other row means it opened
 * its own turn, which the call then follows like `run`.
 */
async function awaitLanding(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  wait: LandingWait,
): Promise<RunTurnResult> {
  const { sessionId } = input;
  const landing = await nextLanding(options, sessionId, wait);
  if (landing === ABORTED) return cancelWaiting(options, input, wait);
  if (landing.steered) {
    emit(input.onEvent, [{ type: 'message.steered', sessionId, turnId: landing.turnId }]);
    return { turnId: landing.turnId, status: 'steered' };
  }
  input.onOwnTurn?.();
  const own = await ownTurn(options, input, wait, landing.turnId);
  reportOwnTurn(options, input, { turnId: landing.turnId, completion: own.completion });
  // Keep the call's own start as the question boundary: the turn may already have asked by now,
  // and a queued text only runs once questions of earlier turns were settled.
  return followOwnedTurn(
    options,
    { ...input, model: own.model },
    { ...wait, turnId: landing.turnId },
  );
}

/** Reads frames until the text's row shows up; the queued item's settlement ends the wait only on removal. */
async function nextLanding(
  options: WhenBusyPorts,
  sessionId: string,
  wait: LandingWait,
): Promise<Landing | typeof ABORTED> {
  const queue = watchQueueSettlement(wait.placement);
  try {
    for (;;) {
      const next = await read(wait.source, stopWaiting(wait, queue));
      if (next === ABORTED) return ABORTED;
      if (next === QUEUE_REMOVED) throw removedBeforeRunning();
      if (next === TIMED_OUT) {
        throw outcomeUnknown('Mini App Agent queued message settled but was not seen in a turn');
      }
      if (next === QUEUE_SETTLED) {
        queue.afterSettled();
        continue;
      }
      if (next.done) {
        throw new Error('Session stream ended before the Mini App Agent message landed');
      }
      const landing = landingOf(next.value, wait.message.userMessageId);
      if (landing) return landing;
      if (endsPendingTurn(wait, next.value)) await wait.requeue?.resolve();
      await resumeAfterStaleTerminal(options, sessionId, wait.source, next.value);
    }
  } finally {
    queue.dispose();
  }
}

/** The turn a steer was handed to ended without reading it: refresh its requeued item now. */
function endsPendingTurn(wait: LandingWait, frame: SessionFrame): boolean {
  return (
    wait.placement.kind === 'pending' &&
    frame.kind === 'turn-terminal' &&
    frame.turnId === wait.placement.turnId
  );
}

/**
 * What ends the wait besides the text's row: the call's cancel, its queued item settling, or the
 * item a running turn put the steer back into being removed before it ran (a user deleting it).
 */
function stopWaiting(
  wait: LandingWait,
  queue: QueueSettlementWatch,
): Promise<typeof ABORTED | typeof QUEUE_SETTLED | typeof TIMED_OUT | typeof QUEUE_REMOVED> {
  const stop = queue.stopOr(wait.aborted);
  return wait.requeue ? Promise.race([stop, wait.requeue.removed()]) : stop;
}

function removedBeforeRunning(): MiniAppAgentError {
  return new MiniAppAgentError(
    'REQUEST_CANCELLED',
    'Mini App Agent queued message was removed before it ran',
  );
}

const QUEUE_SETTLED = Symbol('queue-settled');

interface QueueSettlementWatch {
  /** `aborted`, raced with the queued item's settlement and, once it failed, a bounded wait. */
  stopOr(
    aborted: Promise<typeof ABORTED>,
  ): Promise<typeof ABORTED | typeof QUEUE_SETTLED | typeof TIMED_OUT>;
  /**
   * The item settled before its row was seen. Removed before it ran: cancelled. `completed`:
   * a running turn took it in (or its own turn already ended); its row tells which. Otherwise
   * the row may still be on its way, so wait for it only a bounded time.
   */
  afterSettled(): void;
  dispose(): void;
}

/** Watches a queued item's completion; a steer has nothing to watch. */
function watchQueueSettlement(
  placement: Exclude<Placement, { readonly kind: 'turn' }>,
): QueueSettlementWatch {
  let outcome: AgentHostTurnOutcome | undefined;
  let settled: Promise<typeof QUEUE_SETTLED> | undefined =
    placement.kind === 'queued'
      ? recordSettlement(placement.settled, (value) => {
          outcome = value;
        })
      : undefined;
  let deadline: ReturnType<typeof timeoutPromise> | undefined;
  return {
    // Only promises that can still settle: each read races them again.
    stopOr: (aborted) =>
      Promise.race([
        aborted,
        ...(settled ? [settled] : []),
        ...(deadline ? [deadline.promise] : []),
      ]),
    afterSettled() {
      settled = undefined;
      // `queue-cancelled` / `queue-composer-transferred` come only from a removal before activation.
      if (outcome?.status === 'aborted' && (outcome.reason ?? '').startsWith('queue-')) {
        throw removedBeforeRunning();
      }
      if (outcome?.status !== 'completed') {
        deadline = timeoutPromise(LANDING_AFTER_SETTLE_TIMEOUT_MS);
      }
    },
    dispose: () => deadline?.dispose(),
  };
}

async function recordSettlement(
  settled: Promise<AgentHostTurnOutcome>,
  record: (outcome: AgentHostTurnOutcome) => void,
): Promise<typeof QUEUE_SETTLED> {
  try {
    record(await settled);
  } catch (error) {
    record({ status: 'failed', error });
  }
  return QUEUE_SETTLED;
}

/** The row the text was committed as, from a live commit or a replayed durable message. */
function landingOf(frame: SessionFrame, userMessageId: UserMessageId): Landing | undefined {
  if (!frame.turnId) return undefined;
  const row = committedRows(frame).find(
    (candidate) => readField(candidate, 'msg_id') === userMessageId,
  );
  if (row === undefined) return undefined;
  return { turnId: frame.turnId, steered: readField(row, 'kind') === STEERED_USER_KIND };
}

/** Message kind of a user row a running turn took in (`UserMessageTurnDelivery.consumeSteering`). */
const STEERED_USER_KIND = 'steered_user';

/**
 * The turn the text opened once it waited. Its model is the one its queue item froze, whether the
 * call queued it or the runtime put a steer back; all calls following that turn report the same.
 */
async function ownTurn(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  wait: LandingWait,
  turnId: string,
): Promise<{
  readonly model: MiniAppAgentModelSelection | undefined;
  readonly completion: Promise<unknown>;
}> {
  const { placement } = wait;
  if (placement.kind === 'queued') {
    return {
      model: placement.model ?? (await landedModel(options, input.sessionId, input.model)),
      completion: placement.settled,
    };
  }
  const requeued = await wait.requeue?.item();
  return {
    model: requeued?.model ?? (await landedModel(options, input.sessionId, input.model)),
    completion: input.terminals?.ended(turnId) ?? Promise.resolve(),
  };
}

/** A turn without a frozen model runs on the session's model as it is when the turn starts. */
async function landedModel(
  options: WhenBusyPorts,
  sessionId: string,
  fallback: MiniAppAgentModelSelection | undefined,
): Promise<MiniAppAgentModelSelection | undefined> {
  try {
    const record = await options.repository.get(sessionId);
    if (record?.sessionKind === 'channel') return undefined;
    return (record && modelSelectionFromRecord(record)) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * A steer handed to a running turn cannot be withdrawn while that turn may read it, and holds the
 * call's slot until that running turn ends; a single unmerged item the turn already put back into
 * the queue and that is still waiting there is removed instead (on cancel, revoke or detach). A
 * queued text is removed from the queue; one already claimed has opened (or is opening) its own
 * turn, which holds the slot until `placement.settled` and is stopped like `run`'s.
 */
async function cancelWaiting(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  wait: LandingWait,
): Promise<RunTurnResult> {
  const { sessionId } = input;
  const { placement } = wait;
  if (placement.kind === 'pending') {
    const requeued = await wait.requeue?.item({ onlyAlreadyQueued: detachedOnly(input) });
    if (
      requeued?.waiting &&
      requeued.singleMessage &&
      (await removeQueued(options, sessionId, requeued.itemId))
    ) {
      throw abortError(input.signal);
    }
    holdPendingSteerTurn(input, placement.turnId);
    if (detachedOnly(input)) throw detachedError();
    options.logger.warn(
      { stage: 'cancel-steer', sessionId, turnId: placement.turnId },
      'Mini App Agent cancelled a steer the running turn may still read',
    );
    throw outcomeUnknown(
      'Mini App Agent message was handed to the running turn and cannot be withdrawn',
    );
  }
  if (await removeQueued(options, sessionId, placement.itemId)) throw abortError(input.signal);
  const { turnId } = placement;
  // Claimed meanwhile: register its settlement up front so even an unconfirmed/timed-out abort
  // keeps the slot until the turn actually finishes.
  reportOwnTurn(options, input, { turnId, completion: placement.settled });
  if (detachedOnly(input)) throw detachedError();
  const abort = await options.turns.abort({ sessionId, turnId, reason: 'miniapp-cancelled' });
  const terminal = await settleAbortedTurn(options, sessionId, wait.source, turnId);
  return finish(input, confirmCancelled(options, { sessionId, turnId, abort, terminal }));
}

/** True only when the item was still queued and is now gone; a claimed item is not editable. */
async function removeQueued(
  options: WhenBusyPorts,
  sessionId: string,
  itemId: string,
): Promise<boolean> {
  try {
    const removed = await options.queue.cancel(sessionId, itemId);
    return removed !== undefined && removed !== 'not_editable';
  } catch (error) {
    options.logger.warn(
      { stage: 'cancel-queued', sessionId, itemId, ...errorFields(error) },
      'Mini App Agent could not remove its queued message',
    );
    return false;
  }
}

/**
 * The stream was lost while the text waited: do not leave it to run without a caller. An item
 * already claimed has opened its own turn, which is stopped instead (in a user's session: held).
 */
async function cancelQueuedQuietly(
  options: WhenBusyPorts,
  input: WhenBusyInput,
  placement: Extract<Placement, { readonly kind: 'queued' }>,
): Promise<void> {
  const { sessionId } = input;
  if (await removeQueued(options, sessionId, placement.itemId)) return;
  // A turn of a user's session is never stopped for losing sight of it, but the call still holds
  // its slot until it ends, and switching `session:run` off still stops it.
  if (input.includePendingQuestion === false) {
    reportOwnTurn(options, input, { turnId: placement.turnId, completion: placement.settled });
    return;
  }
  await abortQuietly(options, sessionId, placement.turnId);
}
