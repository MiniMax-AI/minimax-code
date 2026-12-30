import type { AgentExtension } from '@mavis/agent-runtime';
import type { GlobalEvent } from '@mavis/shared/global-events';

import type { CoordinatorOwnership } from '../../service/session-system/index.js';
import {
  scopeAgentExtension,
  type AgentEventBestEffortObserver,
  type AgentEventContext,
  type AgentHostSteeringMessage,
  type AgentHostTurnTimingPort,
} from '../../service/turn-system/index.js';
import type { TurnTerminal, TurnTerminalExtension } from './turn-lifecycle-event-observer.js';

/**
 * A coordinator's Turn extension, mounted only on a coordinator Agent's own
 * Sessions, judged from the assembly context without a read.
 */
export function scopeToCoordinatorSessions(
  extension: AgentExtension,
  ownership: Pick<CoordinatorOwnership, 'standing'>,
): AgentExtension {
  return scopeAgentExtension(extension, (turn) => ownership.standing(turn) === 'coordinator');
}

/**
 * A coordinator's per-Turn extensions, judged without a read: the execution
 * reminder on every Session a coordinator assigned a task to, a coordinator
 * Agent's own Session included; the round budget and the first-lookup dispatch
 * check on a coordinator Agent's own Sessions.
 */
export function scopeCoordinatorTurnExtensions(
  ownership: Pick<CoordinatorOwnership, 'standing' | 'isAssignedTask'>,
  extensions: {
    readonly executionReminder: AgentExtension;
    readonly roundBudget: AgentExtension;
    readonly firstLookupDispatchCheck?: AgentExtension;
    readonly proactiveBrief?: AgentExtension;
    readonly isExternalAssignedTask?: (sessionId: string) => boolean;
  },
): AgentExtension[] {
  return [
    scopeAgentExtension(
      extensions.executionReminder,
      (turn) =>
        ownership.isAssignedTask(turn.sessionId) ||
        extensions.isExternalAssignedTask?.(turn.sessionId) === true,
    ),
    scopeToCoordinatorSessions(extensions.roundBudget, ownership),
    ...(extensions.firstLookupDispatchCheck
      ? [scopeToCoordinatorSessions(extensions.firstLookupDispatchCheck, ownership)]
      : []),
    ...(extensions.proactiveBrief
      ? [scopeToCoordinatorSessions(extensions.proactiveBrief, ownership)]
      : []),
  ];
}

/** A coordinator's silent-Turn observer: Turn events, consumed steering and the terminal. */
export interface CoordinatorTurnSilence
  extends AgentEventBestEffortObserver, TurnTerminalExtension {
  recordConsumedSteering(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
  }): void;
}

/** Sessions whose Agent is remembered; each Session's Agent is fixed when it is created. */
const MAX_REMEMBERED_SESSIONS = 4096;

/** What the per-Session judgement reads: the roster's standing and the Session's Agent. */
type CoordinatorSessions = Pick<CoordinatorOwnership, 'standing' | 'agentOf'>;

/**
 * A coordinator's Turn observers, reached only for a coordinator Agent's own
 * Sessions. The Session's Agent comes from the event (the Turn context once its
 * preflight has run, or the terminal), from an earlier call of the same Session,
 * or else from one read of the Session in the shared database; it is judged
 * against the roster as it is at each call. A Session whose Agent cannot be
 * read still reaches the observers, as without the scope. `mayCoordinate`
 * answers the same for the coordinator's other per-Session work; a caller that
 * knows the Session's Agent passes it.
 */
export function scopeCoordinatorTurnObservers(
  ownership: CoordinatorSessions,
  observers: {
    readonly silence: CoordinatorTurnSilence;
    readonly state: AgentEventBestEffortObserver;
  },
): {
  readonly silence: CoordinatorTurnSilence;
  readonly state: AgentEventBestEffortObserver;
  readonly mayCoordinate: CoordinatorSessionJudge;
} {
  const reaches = coordinatorSessionJudge(ownership);
  const fromContext = (input: { readonly context: AgentEventContext }) =>
    reaches(input.context.sessionId, input.context.resourceAgentName);
  const fromTerminal = (turn: TurnTerminal) => reaches(turn.context.sessionId, turn.agentName);
  const { silence, state } = observers;
  return {
    silence: {
      recordConsumedSteering: (input) => {
        if (reaches(input.sessionId)) silence.recordConsumedSteering(input);
      },
      observeRuntimeEvent: (input) =>
        fromContext(input) ? silence.observeRuntimeEvent?.(input) : undefined,
      observeHistoryCommitted: (input) =>
        fromContext(input) ? silence.observeHistoryCommitted?.(input) : undefined,
      observeHistoryFailure: (input) =>
        reaches(input.sessionId) ? silence.observeHistoryFailure?.(input) : undefined,
      payload: (turn) => (fromTerminal(turn) ? silence.payload(turn) : undefined),
      published: (turn) => {
        if (fromTerminal(turn)) silence.published(turn);
      },
    },
    state: {
      observeRuntimeEvent: (input) =>
        fromContext(input) ? state.observeRuntimeEvent?.(input) : undefined,
      observeHistoryCommitted: (input) =>
        fromContext(input) ? state.observeHistoryCommitted?.(input) : undefined,
      observeHistoryFailure: (input) =>
        reaches(input.sessionId) ? state.observeHistoryFailure?.(input) : undefined,
    },
    mayCoordinate: reaches,
  };
}

/** False for a Session whose Agent does not coordinate, or that does not exist; `agentName` is the Session's own. */
export type CoordinatorSessionJudge = (sessionId: string, agentName?: string) => boolean;

/** A coordinator's Turn timing: Host checkpoints, user steering and reply events. */
export interface CoordinatorTurnTiming
  extends AgentEventBestEffortObserver, AgentHostTurnTimingPort {
  retryChanged?(
    turn: { sessionId: string; turnId: string; callId: string },
    waiting: boolean,
  ): void;
  /** User steering joined the running Turn. */
  steeringAdmitted?(input: SteeringTurnMessage): void;
  /** The running Turn took a steering message into its next model request. */
  steeringConsumed?(input: SteeringTurnMessage): void;
  /** The Turn stopped running with this steering unconsumed. */
  steeringDiscarded?(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly messages: readonly SteeringTimingMessage[];
    readonly cause: 'abort' | 'abnormal-seal' | 'exit-close';
  }): void;
}

/** The fields steering timing reads; the same object identifies the message end to end. */
export interface SteeringTimingMessage {
  readonly provenance?: { readonly source: string };
  readonly producerId: string;
  readonly createdAt?: number | undefined;
  readonly batchMembers?: readonly SteeringTimingMessage[] | undefined;
}

export interface SteeringTurnMessage {
  readonly sessionId: string;
  readonly turnId: string;
  readonly message: SteeringTimingMessage;
}

/**
 * A coordinator's Turn timing, reached only for the Sessions that may be a
 * coordinator Agent's own, judged as `mayCoordinate` judges them.
 */
export function scopeCoordinatorTurnTiming(
  timing: CoordinatorTurnTiming,
  mayCoordinate: CoordinatorSessionJudge,
): CoordinatorTurnTiming {
  return {
    hostStarted: (turn) => {
      if (mayCoordinate(turn.sessionId)) timing.hostStarted(turn);
    },
    mainRequestPrepared: (turn) => {
      if (mayCoordinate(turn.sessionId)) timing.mainRequestPrepared(turn);
    },
    steeringPreemption: (turn, result) => {
      if (mayCoordinate(turn.sessionId)) timing.steeringPreemption?.(turn, result);
    },
    retryChanged: (turn, waiting) => {
      if (mayCoordinate(turn.sessionId)) timing.retryChanged?.(turn, waiting);
    },
    steeringAdmitted: (input) => {
      if (mayCoordinate(input.sessionId)) timing.steeringAdmitted?.(input);
    },
    steeringConsumed: (input) => {
      if (mayCoordinate(input.sessionId)) timing.steeringConsumed?.(input);
    },
    steeringDiscarded: (input) => {
      if (mayCoordinate(input.sessionId)) timing.steeringDiscarded?.(input);
    },
    observeRuntimeEvent: (input) =>
      mayCoordinate(input.context.sessionId, input.context.resourceAgentName)
        ? timing.observeRuntimeEvent?.(input)
        : undefined,
  };
}

/** Global events whose `agentName` is their Session's own Agent. */
const SESSION_AGENT_EVENTS: ReadonlySet<string> = new Set(['session.created', 'session.start']);

/**
 * A coordinator's global-event subscription, reached only by events of the
 * Sessions that may be a coordinator Agent's own, judged as `mayCoordinate`
 * judges them. A Session's creation and its Turn starts name its Agent; an
 * event of no Session reaches the listener.
 */
export function scopeEventsToCoordinatorSessions(
  events: { subscribe(observer: { next(event: GlobalEvent): void }): () => void },
  mayCoordinate: CoordinatorSessionJudge,
): { subscribe(listener: (event: GlobalEvent) => void): () => void } {
  return {
    subscribe: (listener) =>
      events.subscribe({
        next: (event) => {
          if (eventMayCoordinate(event, mayCoordinate)) listener(event);
        },
      }),
  };
}

function eventMayCoordinate(event: GlobalEvent, mayCoordinate: CoordinatorSessionJudge): boolean {
  const payload = event.payload as { readonly sessionId?: unknown; readonly agentName?: unknown };
  if (typeof payload.sessionId !== 'string') return true;
  const agentName =
    SESSION_AGENT_EVENTS.has(event.type) && typeof payload.agentName === 'string'
      ? payload.agentName
      : undefined;
  return mayCoordinate(payload.sessionId, agentName);
}

/**
 * Remembers each Session's Agent, never the verdict: a roster read again later
 * judges the same Session anew.
 */
function coordinatorSessionJudge(ownership: CoordinatorSessions): CoordinatorSessionJudge {
  const agents = new Map<string, string>();
  const remember = (sessionId: string, agentName: string) => {
    if (agents.has(sessionId)) return;
    agents.set(sessionId, agentName);
    const oldest = agents.keys().next();
    if (agents.size > MAX_REMEMBERED_SESSIONS && !oldest.done) agents.delete(oldest.value);
  };
  /** The Session's Agent; null for a missing Session, undefined when it cannot be read. */
  const agentOf = (sessionId: string): string | null | undefined => {
    const known = agents.get(sessionId);
    if (known !== undefined || !ownership.agentOf) return known;
    try {
      return ownership.agentOf(sessionId);
    } catch {
      return undefined;
    }
  };
  return (sessionId, agentName) => {
    const agent = agentName ?? agentOf(sessionId);
    if (agent === undefined) return true;
    if (agent === null) return false;
    remember(sessionId, agent);
    return ownership.standing({ sessionId, agentName: agent }) === 'coordinator';
  };
}
