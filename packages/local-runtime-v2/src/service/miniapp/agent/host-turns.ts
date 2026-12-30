/**
 * `session.run` turns in a user's session: admitting and running a call, and holding its slot
 * until the turn ends once the caller lets go.
 */
import {
  MiniAppAgentError,
  type MiniAppAgentCaller,
  type MiniAppAgentSessionPorts,
  type MiniAppHostTurn,
  type MiniAppSessionRunEvent,
  type MiniAppSessionRunInput,
  type MiniAppSessionRunOptions,
  type MiniAppSessionRunResult,
} from './contracts.js';
import { readSessionRunTarget } from './gateway-input.js';
import { drain, releaseSlot, type RunSlotPool, type Slot } from './run-slots.js';
import {
  abortError,
  acquireSlot,
  allowsSessionRun,
  authorize,
  confirmDelivery,
  dispatch,
  refuseRunningSession,
  reject,
  setupFailure,
  type Admitted,
  type GatewayState,
  type TurnCall,
} from './gateway-admission.js';

interface SessionRunCall extends TurnCall {
  readonly sessionId: string;
  readonly text: string;
  readonly onEvent?: (event: MiniAppSessionRunEvent) => void;
}

/**
 * `session.run`: text for one of the user's own sessions. Admitted, queued and rate limited like
 * `run` in the same per-plugin pool, but the session is the user's: it is only checked, never
 * created or switched to another model, and its asks stay with the Host UI. A detached call lets
 * go of a turn that is already running; its slot frees only when that turn ends.
 */
export async function sessionRun(
  state: GatewayState,
  caller: MiniAppAgentCaller,
  input: MiniAppSessionRunInput,
  runOptions: MiniAppSessionRunOptions,
): Promise<MiniAppSessionRunResult> {
  const admitted = authorize(state, caller, allowsSessionRun);
  const target = readSessionRunTarget(caller, input);
  if ('invalid' in target) {
    throw reject(state, caller, new MiniAppAgentError('INVALID_ARGUMENTS', target.invalid));
  }
  const { sessionId, whenBusy } = target;
  const call: SessionRunCall = {
    caller,
    operation: 'sessionRun',
    permission: 'session:run',
    capability: 'session.run',
    sessionId,
    runOptions: {
      ...(runOptions.signal ? { signal: runOptions.signal } : {}),
      ...(runOptions.detachSignal ? { detachSignal: runOptions.detachSignal } : {}),
      ...(runOptions.onEvent ? { onQueued: runOptions.onEvent } : {}),
    },
    ...(whenBusy ? { whenBusy } : {}),
    text: input.text,
    ...(runOptions.onEvent ? { onEvent: runOptions.onEvent } : {}),
  };
  refuseRunningSession(state, call, admitted.pool, sessionId);
  const slot = await acquireSlot(state, admitted.pool, call);
  return executeSessionRun(state, admitted, call, slot);
}

async function executeSessionRun(
  state: GatewayState,
  admitted: Admitted,
  call: SessionRunCall,
  slot: Slot,
): Promise<MiniAppSessionRunResult> {
  const { bound, pool } = admitted;
  const { caller, sessionId, runOptions } = call;
  const signal = anySignal(slot.controller.signal, runOptions.signal);
  const detachSignal = anySignal(slot.detachController.signal, runOptions.detachSignal);
  let heldByTurn = false;
  try {
    if (state.accountEpoch !== admitted.accountEpoch) {
      throw reject(state, caller, abortError(signal), {
        stage: 'admission',
        operation: call.operation,
      });
    }
    await resolveWritableSession(state, bound, call);
    if (signal.aborted || detachSignal.aborted) {
      throw reject(state, caller, abortError(signal), {
        stage: 'admission',
        operation: call.operation,
        sessionId,
      });
    }
    const turn = {
      sessionId,
      text: call.text,
      originPluginId: caller.pluginId,
      signal,
      detachSignal,
      ...(call.whenBusy ? { whenBusy: call.whenBusy } : {}),
      ...(call.onEvent ? { onEvent: call.onEvent } : {}),
      onHostTurn: (hostTurn: MiniAppHostTurn) => {
        slot.hostTurn = hostTurn;
      },
      // A caller that went away before delivery must not leave its text behind in the session.
      beforeDelivery: () =>
        confirmDelivery(
          state,
          call,
          AbortSignal.any([signal, detachSignal]),
          admitted.accountEpoch,
        ),
    };
    return await dispatch(
      state,
      call,
      { sessionId, queuedAt: slot.queuedAt, joined: slot.joined },
      () => bound.runHostTurn(turn),
    );
  } catch (error) {
    // A turn the call's text opened (or a pending steer let go of before it was read) may outlive
    // the call however it failed: hold the slot until that turn ends.
    heldByTurn = slot.hostTurn !== undefined;
    throw error;
  } finally {
    if (heldByTurn) detach(holdUntilTurnEnds(pool, slot));
    else {
      releaseSlot(pool, slot);
      drain(pool);
    }
  }
}

function anySignal(own: AbortSignal, caller: AbortSignal | undefined): AbortSignal {
  return caller ? AbortSignal.any([own, caller]) : own;
}

/** Checked once the call holds its slot; the session may have been archived while it waited. */
async function resolveWritableSession(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  call: SessionRunCall,
): Promise<void> {
  try {
    await bound.resolveWritableUserSession(call.sessionId);
  } catch (error) {
    throw setupFailure(state, call.caller, error, {
      stage: 'resolve-session',
      operation: call.operation,
      sessionId: call.sessionId,
    });
  }
}

/**
 * A turn the call no longer follows keeps its slot, so reopening a page cannot exceed
 * `agentConcurrency`, and stays under the switch: turning `session:run` off stops a turn the call
 * opened.
 */
async function holdUntilTurnEnds(pool: RunSlotPool, slot: Slot): Promise<void> {
  const { hostTurn } = slot;
  const { signal } = slot.controller;
  const stop = () => {
    if (hostTurn?.abort) detach(hostTurn.abort());
  };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  try {
    await settleQuietly(hostTurn?.completion);
  } finally {
    signal.removeEventListener('abort', stop);
    releaseSlot(pool, slot);
    drain(pool);
  }
}

async function settleQuietly(promise: Promise<unknown> | undefined): Promise<void> {
  try {
    await promise;
  } catch {
    // Callers only wait for settlement; the turn outcome already belongs to the Host session.
  }
}

function detach(promise: Promise<void>): void {
  detached.add(promise);
  queueMicrotask(() => detached.delete(promise));
}

const detached = new Set<Promise<void>>();
