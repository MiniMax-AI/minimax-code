import type {
  AcceptedTurnLease,
  AgentHostCloseResult,
  AgentHostSteeringMessage,
} from '../../agent-host/index.js';
import {
  isHandedBackOnClose,
  isUserSteeringProducer,
  type AgentHostCloseOptions,
} from '../../agent-host/runner/contracts.js';
import type { HarnessTurnControl } from '../contracts.js';

export type InMemorySteeringLane = 'ordinary' | 'tool-result-tail';

export type InMemorySteerStatus =
  | 'accepted'
  | 'not-running'
  | 'turn-mismatch'
  | 'closing'
  | 'delivery-closed';

/** Why a Turn stopped running admitted steering. */
export type InMemoryHandBackCause = 'abort' | 'abnormal-seal' | 'exit-close';

export interface InMemoryHandBack {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messages: readonly AgentHostSteeringMessage[];
  readonly cause: InMemoryHandBackCause;
  readonly workClosed?: true;
}

export interface InMemoryTurnControlOptions {
  /** Receives steering a Turn stopped running; requeue or drop stays a Host decision. */
  readonly onHandBack?: (handBack: InMemoryHandBack) => void;
}

export interface InMemoryAcceptedTurn {
  readonly lease: AcceptedTurnLease;
  readonly control: HarnessTurnControl;
}

/**
 * Reference Host Turn control with one in-process owner per Session. It is the
 * executable statement of the `HarnessTurnControl` contract checked by the
 * conformance suite; a Host with a durable queue keeps the same answers, and a
 * Host whose steering lives in process memory uses it directly.
 */
export interface InMemoryTurnControl {
  /** Accepts one running Turn; a Session holds at most one. */
  accept(input: { readonly sessionId: string; readonly turnId: string }): InMemoryAcceptedTurn;
  /** Host admission of steering into the Session's running Turn. */
  steer(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
    readonly lane?: InMemorySteeringLane;
  }): InMemorySteerStatus;
  /** Stops the Turn. A Turn already closing ends anyway; the stop only forbids a reopen. */
  abort(input: { readonly sessionId: string; readonly reason: string }): boolean;
  /** Releases the Session ownership; the lease's control turns stale. */
  complete(lease: AcceptedTurnLease): void;
}

interface TurnEntry {
  readonly lease: AcceptedTurnLease;
  readonly abortController: AbortController;
  readonly steering: AgentHostSteeringMessage[];
  readonly identities: Set<string>;
  readonly claims: Set<string>;
  readonly tail: AgentHostSteeringMessage[];
  readonly tailClaims: Map<string, readonly AgentHostSteeringMessage[]>;
  tailOpen: number;
  wake: AbortController;
  phase: 'running' | 'closing' | 'aborted';
  /** A stop accepted while closing: the close can no longer be reverted. */
  closeAbortRequested?: true;
  /** Running again after a won close; user steering then waits for the next Turn. */
  reopenedAfterClose?: true;
  abortReason?: string;
}

type HandBack = (
  entry: TurnEntry,
  messages: readonly AgentHostSteeringMessage[],
  cause: InMemoryHandBackCause,
  workClosed?: boolean,
) => void;

export function createInMemoryTurnControl(
  options: InMemoryTurnControlOptions = {},
): InMemoryTurnControl {
  const entries = new Map<string, TurnEntry>();
  let sequence = 0;
  const handBack: HandBack = (entry, messages, cause, workClosed) => {
    if (messages.length === 0) return;
    try {
      options.onHandBack?.({
        sessionId: entry.lease.sessionId,
        turnId: entry.lease.turnId,
        messages: [...messages],
        cause,
        ...(workClosed ? { workClosed: true as const } : {}),
      });
    } catch {
      // The hand-off never breaks Turn teardown.
    }
  };
  const live = (entry: TurnEntry): TurnEntry | undefined =>
    entries.get(entry.lease.sessionId) === entry ? entry : undefined;

  return {
    accept: ({ sessionId, turnId }) => {
      if (entries.has(sessionId)) throw new Error(`Turn already active: ${sessionId}`);
      sequence += 1;
      const abortController = new AbortController();
      const lease: AcceptedTurnLease = {
        sessionId,
        turnId,
        leaseId: `in-memory-lease-${String(sequence)}`,
        busyReason: 'turn',
        acceptedSequence: sequence,
        acceptedAtMs: sequence,
        signal: abortController.signal,
      };
      const entry = newEntry(lease, abortController);
      entries.set(sessionId, entry);
      return { lease, control: bindControl(entry, live, handBack) };
    },
    steer: (input) => steer(entries.get(input.sessionId), input),
    abort: ({ sessionId, reason }) => {
      const entry = entries.get(sessionId);
      if (!entry) return false;
      if (entry.phase === 'closing') {
        entry.closeAbortRequested = true;
        return true;
      }
      if (!entry.abortController.signal.aborted) abortEntry(entry, reason, handBack);
      return true;
    },
    complete: (lease) => {
      const entry = entries.get(lease.sessionId);
      if (entry?.lease !== lease) return;
      entries.delete(lease.sessionId);
      clearControl(entry);
    },
  };
}

function newEntry(lease: AcceptedTurnLease, abortController: AbortController): TurnEntry {
  return {
    lease,
    abortController,
    steering: [],
    identities: new Set(),
    claims: new Set(),
    tail: [],
    tailClaims: new Map(),
    tailOpen: 0,
    wake: new AbortController(),
    phase: 'running',
  };
}

function bindControl(
  entry: TurnEntry,
  live: (entry: TurnEntry) => TurnEntry | undefined,
  handBack: HandBack,
): HarnessTurnControl {
  return {
    steeringSignal: () => live(entry)?.wake.signal,
    drainSteering: async () => drainSteering(live(entry)),
    ackSteering: async (messages) => {
      const current = live(entry);
      messages.forEach((message) => current?.claims.delete(steeringIdentity(message)));
    },
    restoreSteering: async (messages) => restoreSteering(live(entry), messages, handBack),
    tryBeginClose: async (closeOptions) => tryBeginClose(live(entry), handBack, closeOptions),
    cancelClose: async () => cancelClose(live(entry)),
    sealAbnormalTerminal: async () => sealAbnormalTerminal(live(entry), entry.lease, handBack),
    toolResultTail: {
      open: async () => openToolResultTail(live(entry)),
      closeAndClaim: async (toolCallId) => closeAndClaimToolResultTail(live(entry), toolCallId),
      ack: async (toolCallId) => {
        live(entry)?.tailClaims.delete(toolCallId);
      },
    },
  };
}

function steer(
  entry: TurnEntry | undefined,
  input: Parameters<InMemoryTurnControl['steer']>[0],
): InMemorySteerStatus {
  const lane = input.lane ?? 'ordinary';
  if (!entry) return 'not-running';
  if (entry.lease.turnId !== input.turnId) return 'turn-mismatch';
  if (isClosedToSteer(entry, input.message, lane)) return 'closing';
  if (lane === 'tool-result-tail' && entry.tailOpen === 0) return 'delivery-closed';
  const identity = steeringIdentity(input.message);
  if (entry.identities.has(identity)) return 'accepted';
  (lane === 'ordinary' ? entry.steering : entry.tail).push(input.message);
  entry.identities.add(identity);
  if (lane === 'ordinary') {
    const wake = entry.wake;
    entry.wake = new AbortController();
    wake.abort();
  }
  return 'accepted';
}

/**
 * A closing Turn takes no steering. After a reopen, user steering still waits:
 * the won close already handed earlier user input back, and newer input must
 * not overtake it. Machine delivery joins the continuation.
 */
function isClosedToSteer(
  entry: TurnEntry,
  message: AgentHostSteeringMessage,
  lane: InMemorySteeringLane,
): boolean {
  if (entry.phase !== 'running') return true;
  return (
    lane === 'ordinary' &&
    entry.reopenedAfterClose === true &&
    isUserSteeringProducer(message.producerId)
  );
}

function drainSteering(entry: TurnEntry | undefined): readonly AgentHostSteeringMessage[] {
  if (!entry || entry.phase === 'aborted') return [];
  const claimed = entry.steering.splice(0);
  claimed.forEach((message) => entry.claims.add(steeringIdentity(message)));
  return claimed;
}

function restoreSteering(
  entry: TurnEntry | undefined,
  messages: readonly AgentHostSteeringMessage[],
  handBack: HandBack,
): void {
  if (!entry) return;
  const restored = messages.filter((message) => entry.claims.delete(steeringIdentity(message)));
  if (entry.phase === 'aborted') {
    handBack(entry, restored, 'abort');
    return;
  }
  entry.steering.unshift(...restored);
}

function tryBeginClose(
  entry: TurnEntry | undefined,
  handBack: HandBack,
  options?: AgentHostCloseOptions,
): AgentHostCloseResult {
  if (!entry) return { closed: false, reason: 'stale-lease' };
  if (entry.phase === 'aborted') {
    return {
      closed: false,
      reason: 'aborted',
      ...(entry.abortReason ? { abortReason: entry.abortReason } : {}),
    };
  }
  const workClosed = options?.workClosed === true;
  // A final close follows the runner's last poll: nothing is left to consume pending input.
  if (options?.final !== true && holdsClose(entry, workClosed)) {
    return { closed: false, reason: 'steer-pending' };
  }
  handBack(entry, entry.steering.splice(0), 'exit-close', workClosed);
  entry.phase = 'closing';
  return { closed: true };
}

/**
 * In-flight consumption, and machine steering that has no requeue lane, keep
 * the Turn polling. User steering never extends a finished answer.
 */
function holdsClose(entry: TurnEntry, workClosed: boolean): boolean {
  return (
    entry.claims.size > 0 ||
    entry.tail.length > 0 ||
    entry.tailClaims.size > 0 ||
    entry.steering.some((message) => !isHandedBackOnClose(message.producerId, workClosed))
  );
}

function cancelClose(entry: TurnEntry | undefined): boolean {
  if (!entry || entry.phase !== 'closing' || entry.closeAbortRequested) return false;
  if (entry.abortController.signal.aborted) return false;
  entry.phase = 'running';
  entry.reopenedAfterClose = true;
  return true;
}

function sealAbnormalTerminal(
  entry: TurnEntry | undefined,
  lease: AcceptedTurnLease,
  handBack: HandBack,
): void {
  if (!entry) throw new Error(`Stale Turn lease: ${lease.sessionId}/${lease.turnId}`);
  handBack(entry, entry.steering.slice(), 'abnormal-seal');
  clearControl(entry);
  if (entry.phase !== 'aborted') entry.phase = 'closing';
}

function openToolResultTail(entry: TurnEntry | undefined): boolean {
  if (!entry || entry.phase !== 'running') return false;
  entry.tailOpen += 1;
  return true;
}

function closeAndClaimToolResultTail(
  entry: TurnEntry | undefined,
  toolCallId: string,
): readonly AgentHostSteeringMessage[] {
  if (!entry || entry.phase === 'aborted') return [];
  entry.tailOpen = Math.max(0, entry.tailOpen - 1);
  const replay = entry.tailClaims.get(toolCallId);
  if (replay) return replay;
  const claimed = entry.tail.splice(0);
  if (claimed.length > 0) entry.tailClaims.set(toolCallId, claimed);
  return claimed;
}

function abortEntry(entry: TurnEntry, reason: string, handBack: HandBack): void {
  entry.phase = 'aborted';
  entry.abortReason = reason;
  handBack(entry, entry.steering.slice(), 'abort');
  // Drained claims stay restorable, so a failed consumption still reaches the Host.
  clearControl(entry, true);
  entry.abortController.abort(reason);
}

function clearControl(entry: TurnEntry, preserveClaims = false): void {
  entry.steering.splice(0);
  if (!preserveClaims) entry.claims.clear();
  entry.tail.splice(0);
  entry.tailClaims.clear();
  entry.tailOpen = 0;
}

function steeringIdentity(
  message: Pick<AgentHostSteeringMessage, 'producerId' | 'idempotencyKey'>,
): string {
  return `${message.producerId}\u0000${message.idempotencyKey}`;
}
