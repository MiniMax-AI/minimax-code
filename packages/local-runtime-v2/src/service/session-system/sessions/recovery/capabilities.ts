import { normalizeAbortSource } from '@mavis/agent-core/pi-turn-runner';
import { describeEvalTurnAbort } from '@mavis/harness';

import type {
  AgentSessionStateWriteResult,
  AgentSessionTerminalOutcome,
  SessionRecord,
  SessionRepository,
  SessionStatus,
  SessionUpdateFields,
} from '../repo/contract.js';

export type SessionsService = Pick<
  SessionRepository,
  | 'get'
  | 'getMany'
  | 'has'
  | 'create'
  | 'update'
  | 'delete'
  | 'listPage'
  | 'searchPage'
  | 'listRootPage'
  | 'listProjectRootPage'
  | 'listChildrenMany'
  | 'count'
  | 'touch'
>;

export interface AgentSessionEventIdentity {
  readonly sessionId: string;
  readonly turnId: string;
  readonly turnSequence: number;
  readonly eventId: string;
  readonly runtimeSeq?: number;
}

export interface AgentSessionTerminalInput extends AgentSessionEventIdentity {
  readonly outcome: AgentSessionTerminalOutcome;
  readonly errorMessage?: string;
  readonly errorCode?: number;
  readonly errorSource?: string;
  readonly errorDetail?: string;
}

/**
 * `errorSource` of a Session whose Turn the runtime aborted while shutting
 * down; the Turn controller aborts running Turns with this reason on close.
 */
export const SESSION_SHUTDOWN_SOURCE = 'runtime-shutdown';

/**
 * `errorSource` of a Session whose Turn a person stopped: the stop button on desktop, the phone
 * (Remote Control), the TUI, an IM `/stop` or the Bunny panel all abort with `user_stop`.
 */
const SESSION_USER_STOP_SOURCE = 'user-stop';

/**
 * The one initiator of a `user_stop` abort that still is the user's own: they cancelled the task.
 * Every other initiator marks a non-abandoning stop (`assignment_stop`, a takeover, a stalled
 * round, a cancel by the assigner, `model_switch`, or `turn_continuation`), which shares the
 * `user_stop` reason for Goal/Queue/background handling without marking the task abandoned by the user.
 */
const USER_STOP_INITIATORS: ReadonlySet<string> = new Set(['assignment_cancel_by_user']);

/** Who asked for the abort of this signal, when the abort recorded it (`noteAbortInitiator`). */
export function abortInitiatorOf(signal: AbortSignal | undefined): string | undefined {
  return signal ? describeEvalTurnAbort({ signal }).abortInitiator : undefined;
}

/**
 * Why a Turn was stopped, kept on its Session: the runtime shutting down (`stoppedByRestart`),
 * or a person stopping it (`stoppedByUser`). Any other stop, such as a stop Bunny made or a
 * newer message replacing the round, records nothing.
 */
export function stopSourceOf(
  abortReason: unknown,
  initiator?: string,
): { readonly errorSource?: string } {
  if (abortReason === SESSION_SHUTDOWN_SOURCE) return { errorSource: SESSION_SHUTDOWN_SOURCE };
  if (
    normalizeAbortSource(abortReason) === 'user_stop' &&
    (initiator === undefined || USER_STOP_INITIATORS.has(initiator))
  )
    return { errorSource: SESSION_USER_STOP_SOURCE };
  return {};
}

/** Whether the Session's last Turn was stopped by a person, as `stopSourceOf` recorded it. */
export function stoppedByUser(session: Pick<SessionRecord, 'status' | 'errorSource'>): boolean {
  return session.status === 'aborted' && session.errorSource === SESSION_USER_STOP_SOURCE;
}

export interface SessionStateWriter {
  markStarted(input: AgentSessionEventIdentity): Promise<AgentSessionStateWriteResult>;
  markIdle(input: AgentSessionEventIdentity): Promise<AgentSessionStateWriteResult>;
  markTerminal(input: AgentSessionTerminalInput): Promise<AgentSessionStateWriteResult>;
}

export interface SessionAbortStateWriter {
  markAborted(input: {
    readonly sessionId: string;
    readonly errorMessage: string;
  }): Promise<boolean>;
}

export type SessionExecutionSnapshot = Readonly<SessionRecord>;

export interface SessionExecutionSource {
  getExecutionSnapshot(sessionId: string): Promise<SessionExecutionSnapshot | undefined>;
}

export interface SessionExecutionReadiness {
  ensureExecutionReady(sessionId: string): Promise<unknown>;
}

export function createSessionsService(repository: SessionRepository): SessionsService {
  return repository;
}

/** Owned update fields present as undefined clear the stored values (see rewind commit). */
const CLEARED_ERROR = {
  errorMessage: undefined,
  errorCode: undefined,
  errorSource: undefined,
  errorDetail: undefined,
  errorProviderId: undefined,
} as const satisfies SessionUpdateFields;

export function createSessionStateWriter(
  repository: Pick<SessionRepository, 'applyAgentState'>,
): SessionStateWriter {
  return {
    // A starting Turn supersedes the Session's current error. History keeps the
    // failed messages; only the Session-level status fields are cleared.
    markStarted: (input) =>
      repository.applyAgentState({ ...input, update: { status: 'started', ...CLEARED_ERROR } }),
    markIdle: (input) => repository.applyAgentState({ ...input, update: { status: 'idle' } }),
    markTerminal: (input) =>
      repository.applyAgentState({
        ...input,
        terminalOutcome: input.outcome,
        update: terminalStateUpdate(input),
      }),
  };
}

export function createSessionAbortWriter(
  repository: Pick<SessionRepository, 'update'>,
): SessionAbortStateWriter {
  return {
    markAborted: async ({ sessionId, errorMessage }) =>
      Boolean(await repository.update(sessionId, { status: 'aborted', errorMessage })),
  };
}

export function createSessionExecutionSource(
  repository: Pick<SessionRepository, 'get'>,
  readiness?: SessionExecutionReadiness,
): SessionExecutionSource {
  return {
    getExecutionSnapshot: async (sessionId) => {
      await readiness?.ensureExecutionReady(sessionId);
      const record = await repository.get(sessionId);
      return record ? freezeExecutionSnapshot(record) : undefined;
    },
  };
}

function terminalStateUpdate(input: AgentSessionTerminalInput): SessionUpdateFields & {
  readonly status: SessionStatus;
} {
  if (input.outcome === 'completed') return { status: 'idle' };
  // A stop carries only why it happened, such as the runtime shutting down; it is no error.
  if (input.outcome === 'aborted')
    return { status: 'aborted', ...(input.errorSource ? { errorSource: input.errorSource } : {}) };
  return {
    status: 'error',
    errorMessage: input.errorMessage ?? 'Agent turn failed',
    ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
    ...(input.errorSource ? { errorSource: input.errorSource } : {}),
    ...(input.errorDetail ? { errorDetail: input.errorDetail } : {}),
  };
}

function freezeExecutionSnapshot(record: SessionRecord): SessionExecutionSnapshot {
  const runLocation = record.runLocation ? Object.freeze({ ...record.runLocation }) : undefined;
  return Object.freeze({ ...record, runLocation });
}
