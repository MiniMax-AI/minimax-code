import type {
  AcceptedTurnLease,
  AgentHostCloseResult,
  AgentHostScopedTurnControl,
  AgentHostSteeringMessage,
  AgentHostTurnControl,
} from '../../src/agent-host/runner/contracts.js';

/** A stop the Host accepted for one Turn; `reason` reaches the Turn's signal. */
export interface HostTurnAbortInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly reason: string;
}

/**
 * The Host's answer to a stop. `abort-timeout` is the only settled status a Turn
 * that never stops produces; the others keep the shape of the real answer.
 */
export type HostTurnAbortResult =
  | { readonly status: 'not-running' | 'turn-mismatch' }
  | {
      readonly status: 'aborted' | 'released' | 'abort-timeout';
      readonly turnId: string;
    };

export interface HostTurnController extends AgentHostTurnControl {
  register(lease: Omit<AcceptedTurnLease, 'signal'>): AcceptedTurnLease;
  abort(input: HostTurnAbortInput): Promise<HostTurnAbortResult>;
  forceRelease(sessionId: string, turnId: string): AcceptedTurnLease | undefined;
  activeTurnId(sessionId: string): string | undefined;
  complete(turn: AcceptedTurnLease): void;
}

interface ActiveTurn {
  readonly turn: AcceptedTurnLease;
  readonly abortController: AbortController;
  readonly steering: AgentHostSteeringMessage[];
  steeringWake: AbortController;
  phase: 'running' | 'closing' | 'aborted';
  /** A stop accepted while closing: the close must not be reverted afterwards. */
  closeAbortRequested?: true;
}

/** A Turn a stop was accepted for: aborted, or asked to stop while closing. */
function awaitsStop(entry: ActiveTurn): boolean {
  if (entry.phase === 'aborted') return true;
  return entry.phase === 'closing' && entry.closeAbortRequested === true;
}

/**
 * Test double for the Host Turn controller (owned by local-runtime-v2
 * `service/turn-system/execution/turn-controller/turn.controller.ts`), declared
 * here so agent-host suites stay inside the harness dependency boundary. The
 * concrete controller is a Host concern; the kernel only ever sees the
 * `AgentHostTurnControl` port this returns.
 *
 * It mirrors exactly the ownership rules those suites read:
 * - one active Turn per Session, and a scoped capability that fails closed once
 *   its lease no longer matches the accepted one;
 * - a stop a hung Turn never answers, so `abort` settles as `abort-timeout`;
 * - a force release that hands back the exact accepted lease and marks every
 *   later write of that Turn as dropped, while newer Turns are unaffected.
 *
 * No Turn here ever releases itself: these suites are about a Turn that keeps
 * running after its ownership was taken away.
 */
export function createHostTurnController(): HostTurnController {
  const active = new Map<string, ActiveTurn>();
  const forceReleased = new Set<string>();

  const key = (sessionId: string, turnId: string) => `${sessionId}\u0000${turnId}`;

  const matching = (lease: AcceptedTurnLease): ActiveTurn | undefined => {
    const entry = active.get(lease.sessionId);
    if (!entry) return undefined;
    const accepted = entry.turn;
    const same =
      accepted.turnId === lease.turnId &&
      accepted.leaseId === lease.leaseId &&
      accepted.acceptedSequence === lease.acceptedSequence &&
      accepted.busyReason === lease.busyReason &&
      accepted.signal === lease.signal;
    return same ? entry : undefined;
  };

  const scope = (lease: AcceptedTurnLease): AgentHostScopedTurnControl => ({
    drainSteering: () => {
      const entry = matching(lease);
      if (!entry || entry.phase === 'aborted') return [];
      return entry.steering.splice(0);
    },
    steeringSignal: () => matching(lease)?.steeringWake.signal,
    peekLatestSteering: () => matching(lease)?.steering.at(-1),
    hasPendingUserSteering: () => (matching(lease)?.steering.length ?? 0) > 0,
    ackSteering: () => undefined,
    restoreSteering: (messages) => {
      const entry = matching(lease);
      if (entry && entry.phase !== 'aborted') entry.steering.unshift(...messages);
    },
    tryBeginClose: (): AgentHostCloseResult => {
      const entry = matching(lease);
      if (!entry) return { closed: false, reason: 'stale-lease' };
      if (entry.phase === 'aborted') return { closed: false, reason: 'aborted' };
      if (entry.steering.length > 0) return { closed: false, reason: 'steer-pending' };
      entry.phase = 'closing';
      return { closed: true };
    },
    cancelClose: () => {
      const entry = matching(lease);
      if (!entry || entry.phase !== 'closing' || entry.closeAbortRequested) return false;
      if (entry.turn.signal.aborted) return false;
      entry.phase = 'running';
      return true;
    },
    sealAbnormalTerminal: async () => {
      if (!matching(lease)) {
        throw new Error(`Stale Turn lease: ${lease.sessionId}/${lease.turnId}`);
      }
    },
    openToolResultTail: () => matching(lease)?.phase === 'running',
    closeAndClaimToolResultTail: () => [],
    ackToolResultTail: () => undefined,
  });

  return {
    register: (lease) => {
      if (active.has(lease.sessionId)) {
        throw new Error(`Turn already active: ${lease.sessionId}`);
      }
      const abortController = new AbortController();
      const turn: AcceptedTurnLease = { ...lease, signal: abortController.signal };
      active.set(lease.sessionId, {
        turn,
        abortController,
        steering: [],
        steeringWake: new AbortController(),
        phase: 'running',
      });
      return turn;
    },
    scope,
    abort: async ({ sessionId, turnId, reason }) => {
      const entry = active.get(sessionId);
      if (!entry) return { status: 'not-running' };
      if (entry.turn.turnId !== turnId) return { status: 'turn-mismatch' };
      if (entry.phase === 'closing') {
        entry.closeAbortRequested = true;
      } else if (!entry.turn.signal.aborted) {
        entry.phase = 'aborted';
        entry.steering.splice(0);
        entry.abortController.abort(reason);
      }
      // Nothing releases the Turn here, so the Host's wait for the release always
      // reaches its abort timeout.
      return { status: 'abort-timeout', turnId: entry.turn.turnId };
    },
    forceRelease: (sessionId, turnId) => {
      const entry = active.get(sessionId);
      if (!entry || entry.turn.turnId !== turnId || !awaitsStop(entry)) return undefined;
      forceReleased.add(key(sessionId, turnId));
      active.delete(sessionId);
      return entry.turn;
    },
    isForceReleased: (sessionId, turnId) => forceReleased.has(key(sessionId, turnId)),
    activeTurnId: (sessionId) => active.get(sessionId)?.turn.turnId,
    complete: (turn) => {
      const entry = matching(turn);
      if (entry) active.delete(entry.turn.sessionId);
    },
  };
}
