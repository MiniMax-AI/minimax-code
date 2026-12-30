import {
  miniAppPermissionVerdict,
  readMiniAppAgentSessionDetail,
  readMiniAppAgentSessionList,
} from '@mavis/shared/miniapp-surface';

import {
  MiniAppAgentError,
  type MiniAppAgentCaller,
  type MiniAppAgentGateway,
  type MiniAppAgentObserveTarget,
  type MiniAppAgentObservedEvent,
  type MiniAppAgentRunEvent,
  type MiniAppAgentSessionDetail,
  type MiniAppAgentSessions,
  type MiniAppSessionRunEvent,
} from '../../../agent/contracts.js';
import type { MiniAppAgentPolicy } from '../../../contracts.js';
import { cancelledWhileWaiting, type MiniAppGrantWaits } from '../../../grant/index.js';
import { detach } from '../../../../channel-system/settle.js';
import {
  agentClientError,
  agentWireError,
  decodeAgentRequest,
  projectAgentAgents,
  projectAgentCreate,
  projectAgentError,
  projectAgentModels,
  projectAgentResult,
  type AgentReadRequest,
  type AgentRequest,
  type AgentShortRequest,
  type AgentTurnRequest,
  type MiniAppAgentWireError,
} from './agent-codec.js';
import { copyAgentRunEvent } from './agent-events.js';
import type { AgentRequestMethod } from '../host-connector-wire.js';

/**
 * Event frames buffered per request before later ones are dropped. A run's terminal result frame
 * is never dropped; an observer has no per-turn result, so its lifecycle events are retained.
 */
const MAX_QUEUED_AGENT_EVENTS = 256;

/** Events the child must act on; never dropped for the queue bound. */
const INTERACTION_EVENT_TYPES: ReadonlySet<MiniAppAgentRunEvent['type']> = new Set([
  'permission.requested',
  'question.requested',
]);

/** An observed turn's start, final reply and end; only progress frames fall to the bound. */
const OBSERVED_RETAINED_EVENT_TYPES: ReadonlySet<MiniAppAgentObservedEvent['type']> = new Set([
  'turn.started',
  'message.committed',
  'turn.finished',
]);

interface HostAgentSessionInput {
  readonly gateway: MiniAppAgentGateway | undefined;
  /** Where calls needing a grant not chosen yet wait. Absent: they fail with `APPROVAL_REQUIRED`. */
  readonly grantWaits?: Pick<MiniAppGrantWaits, 'run'>;
  readonly identity: {
    readonly pluginId: string;
    readonly processGeneration: string;
    readonly agentPolicy?: MiniAppAgentPolicy;
  };
  readonly lifecycle: {
    gate(): 'open' | 'unavailable' | 'service-restarted';
    isActive(): boolean;
  };
  readonly makeInvocationId: () => string;
  /**
   * `agent.sessionRun`: aborts when the connector goes away (cutover, retirement, teardown) rather
   * than on the child's cancel; ends the call without stopping a turn running in a user session.
   */
  readonly detachSignalOf?: (requestId: string) => AbortSignal | undefined;
  readonly maxFrameBytes: number;
  readonly enqueueResponse: (value: unknown) => Promise<void>;
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}

/** Host-side `agent.*` handling for one generation-bound connector session. */
export function createHostAgentSession(input: HostAgentSessionInput) {
  const { identity, lifecycle } = input;
  let releaseArena: (() => void) | undefined;
  let released = false;
  const admissionError = (): MiniAppAgentWireError | undefined => {
    const gate = lifecycle.gate();
    if (gate === 'service-restarted') return agentWireError('AGENT_UNAVAILABLE', true);
    return gate === 'open' && lifecycle.isActive()
      ? undefined
      : agentWireError('AGENT_UNAVAILABLE');
  };
  const respondError = (id: string, error: MiniAppAgentWireError) =>
    input.enqueueResponse({ v: 1, id, ok: false, error });
  /**
   * Runs Gateway attempts through the grant waits. A released call passes the lifecycle gate
   * again, like a new request. A wait the child itself cancelled reports the cancel; any other
   * unanswered wait (no open page, generation ended, account changed) stays APPROVAL_REQUIRED.
   */
  const grantAttempts =
    (signal: AbortSignal, onWaiting: (waiting: boolean) => void): GrantAttempts =>
    async (attempt) => {
      const admitted = () => {
        const refusal = admissionError();
        if (refusal) throw new MiniAppAgentError(refusal.code, refusal.message, refusal.retryable);
        return attempt();
      };
      if (!input.grantWaits) return admitted();
      const context = {
        pluginId: identity.pluginId,
        processGeneration: identity.processGeneration,
        origin: 'process' as const,
        signal,
        onWaiting,
      };
      try {
        return await input.grantWaits.run(context, admitted);
      } catch (error) {
        throw cancelledWhileWaiting(error, signal, lifecycle.gate() === 'open')
          ? agentClientError('REQUEST_CANCELLED')
          : error;
      }
    };
  /** Policy and lifecycle admission; answers the request itself when refused. */
  const admit = async (id: string): Promise<MiniAppAgentGateway | undefined> => {
    const gateway = input.gateway;
    const declared = identity.agentPolicy?.kind === 'allowlist';
    const refusal = (() => {
      if (!declared) return agentWireError(miniAppPermissionVerdict({ declared, enabled: false })!);
      if (!gateway) return agentWireError('AGENT_UNAVAILABLE');
      return admissionError();
    })();
    if (refusal) await respondError(id, refusal);
    return refusal ? undefined : gateway;
  };

  return {
    /** Registers the arena once; a released session never re-registers. */
    activate(): void {
      const policy = identity.agentPolicy;
      if (released || releaseArena || !input.gateway || policy?.kind !== 'allowlist') return;
      releaseArena = input.gateway.registerArena({
        pluginId: identity.pluginId,
        processGeneration: identity.processGeneration,
        policy,
      });
    },
    release(): void {
      released = true;
      const release = releaseArena;
      releaseArena = undefined;
      release?.();
    },
    /**
     * Runs one `agent.*` request. `agent.run` / `agent.answer` / `agent.sessionRun` follow a turn
     * (admitted receipt, events, terminal); the others are short and mark dispatch so a quiesce
     * drains them. Everything but `reply`, `models` and `agents` may wait for the user's grant,
     * reported through `onWaiting`; those three only need the grant not to be denied and never
     * wait.
     */
    async handle(
      frame: {
        readonly id: string;
        readonly method: AgentRequestMethod;
        readonly params?: Record<string, unknown>;
      },
      signal: AbortSignal,
      markDispatched: () => void,
      onWaiting: (waiting: boolean) => void,
    ): Promise<void> {
      const request = decodeAgentRequest(frame.method, frame.params);
      const gateway = await admit(frame.id);
      if (!gateway) return;
      const detachSignal = input.detachSignalOf?.(frame.id);
      const attempts = grantAttempts(
        detachSignal ? AbortSignal.any([signal, detachSignal]) : signal,
        onWaiting,
      );
      if (isShortAgentRequest(request)) {
        const caller = processCaller(identity);
        await settleShortHostAgent({
          id: frame.id,
          operation:
            request.method === 'agent.create'
              ? () =>
                  attempts(() =>
                    startHostAgentCreate({ gateway, caller, request, signal, markDispatched }),
                  )
              : () => {
                  const started = startShortAgentOperation(gateway, caller, request);
                  markDispatched();
                  return raceAgentSignal(started, signal);
                },
          respond: input.enqueueResponse,
        });
        return;
      }
      if (request.method === 'agent.observe') {
        await observeHostAgent(input, {
          id: frame.id,
          gateway,
          params: request.params,
          signal,
          attempts,
        });
        return;
      }
      if (request.method === 'agent.sessions' || request.method === 'agent.session') {
        await readHostAgentSessions({
          id: frame.id,
          gateway,
          identity,
          request,
          signal,
          attempts,
          respond: input.enqueueResponse,
        });
        return;
      }
      const invocationId = input.makeInvocationId();
      await input.enqueueResponse({ v: 1, id: frame.id, receipt: 'admitted', invocationId });
      const after = admissionError();
      if (after) {
        await respondError(frame.id, after);
        return;
      }
      await followHostAgentTurn(input, {
        id: frame.id,
        gateway,
        request,
        signal,
        ...(detachSignal ? { detachSignal } : {}),
        attempts,
      });
    },
  };
}

/** Runs one Gateway call, waiting for the user's grant and trying again while it is undecided. */
type GrantAttempts = <T>(attempt: () => Promise<T>) => Promise<T>;

function isShortAgentRequest(request: AgentRequest): request is AgentShortRequest {
  return (
    request.method === 'agent.reply' ||
    request.method === 'agent.models' ||
    request.method === 'agent.agents' ||
    request.method === 'agent.create'
  );
}

/** `reply`, `models`, `agents`: they never wait for the user and are dispatched as they start. */
async function startShortAgentOperation(
  gateway: MiniAppAgentGateway,
  caller: MiniAppAgentCaller,
  request: Exclude<AgentShortRequest, { readonly method: 'agent.create' }>,
): Promise<unknown> {
  switch (request.method) {
    case 'agent.reply':
      return gateway.reply(caller, request.params);
    case 'agent.models':
      return projectAgentModels(await gateway.models(caller));
    case 'agent.agents':
      return projectAgentAgents(await gateway.agents(caller));
  }
}

/**
 * One attempt of `agent.create`. It counts as dispatched work only once the Gateway admitted
 * it, so a refusal, including one that waits for the user, is never in a quiesce drain. A cancel
 * before the Gateway call is a cancel; only one racing work already running is an unknown outcome.
 */
async function startHostAgentCreate(create: {
  readonly gateway: MiniAppAgentGateway;
  readonly caller: MiniAppAgentCaller;
  readonly request: Extract<AgentShortRequest, { readonly method: 'agent.create' }>;
  readonly signal: AbortSignal;
  readonly markDispatched: () => void;
}): Promise<unknown> {
  if (create.signal.aborted) throw agentClientError('REQUEST_CANCELLED');
  const created = create.gateway.create(create.caller, create.request.params, {
    onDispatch: create.markDispatched,
  });
  return projectAgentCreate(await raceAgentSignal(created, create.signal));
}

/**
 * Short `agent.*` requests: no receipt or events; the connector request timeout applies.
 * `agent.reply` settles with `null`.
 */
async function settleShortHostAgent(short: {
  readonly id: string;
  /** Marks the request dispatched once the Gateway runs it, and races the request's signal. */
  readonly operation: () => Promise<unknown>;
  readonly respond: (value: unknown) => Promise<void>;
}): Promise<void> {
  try {
    const result = await short.operation();
    await short.respond({ v: 1, id: short.id, ok: true, result: result ?? null });
  } catch (error) {
    const wireError =
      error instanceof MiniAppAgentError
        ? projectAgentError(error)
        : agentWireError('AGENT_OUTCOME_UNKNOWN');
    await short.respond({ v: 1, id: short.id, ok: false, error: wireError });
  }
}

/**
 * Reads are not dispatched work: a quiesce does not wait for them. The request timeout
 * applies; a lookup that outlives it is reported as retryable unavailable. Only contract fields
 * are sent, so the child's exact-key check holds whatever the Gateway returned.
 */
async function readHostAgentSessions(read: {
  readonly id: string;
  readonly gateway: MiniAppAgentGateway;
  readonly identity: { readonly pluginId: string; readonly processGeneration: string };
  readonly request: AgentReadRequest;
  readonly signal: AbortSignal;
  readonly attempts: GrantAttempts;
  readonly respond: (value: unknown) => Promise<void>;
}): Promise<void> {
  const caller = processCaller(read.identity);
  const { request } = read;
  try {
    const result = await read.attempts<unknown>(() =>
      request.method === 'agent.sessions'
        ? listHostAgentSessions(read.gateway, caller, read.signal)
        : getHostAgentSession(read.gateway, caller, request.params, read.signal),
    );
    await read.respond({ v: 1, id: read.id, ok: true, result });
  } catch (error) {
    const wireError =
      error instanceof MiniAppAgentError
        ? agentWireError(error.code, error.retryable)
        : agentWireError('AGENT_UNAVAILABLE', true);
    await read.respond({ v: 1, id: read.id, ok: false, error: wireError });
  }
}

async function listHostAgentSessions(
  gateway: MiniAppAgentGateway,
  caller: MiniAppAgentCaller,
  signal: AbortSignal,
): Promise<MiniAppAgentSessions> {
  const listed = await raceAgentSignal(gateway.sessions(caller), signal);
  const sessions = readMiniAppAgentSessionList(listed.sessions);
  if (!sessions) throw agentClientError('AGENT_UNAVAILABLE', true);
  return { sessions };
}

async function getHostAgentSession(
  gateway: MiniAppAgentGateway,
  caller: MiniAppAgentCaller,
  params: { readonly sessionId: string },
  signal: AbortSignal,
): Promise<{ readonly session: MiniAppAgentSessionDetail }> {
  const session = readMiniAppAgentSessionDetail(
    await raceAgentSignal(gateway.session(caller, params), signal),
  );
  if (!session) throw agentClientError('AGENT_UNAVAILABLE', true);
  return { session };
}

/**
 * One `agent.observe`: progress frames only (no admission receipt, nothing the child must
 * answer), then a `null` result once the subscription ended. Not dispatched work, so a quiesce
 * never waits for it; a committed cutover aborts it.
 */
async function observeHostAgent(
  input: HostAgentSessionInput,
  observe: {
    readonly id: string;
    readonly gateway: MiniAppAgentGateway;
    readonly params: MiniAppAgentObserveTarget;
    readonly signal: AbortSignal;
    readonly attempts: GrantAttempts;
  },
): Promise<void> {
  const events = createAgentEventQueue({
    maxFrameBytes: input.maxFrameBytes,
    enqueueResponse: input.enqueueResponse,
    onRetainedDrop: (event, reason) => reportObservedDrop(input, event, reason),
  });
  let open = true;
  let notifications: Promise<void> | undefined;
  const onEvent = (event: MiniAppAgentObservedEvent) => {
    if (!open) return;
    const projected = copyAgentRunEvent(event, 'observed');
    if (!projected) return;
    notifications =
      events.notify(
        { v: 1, id: observe.id, event: projected },
        OBSERVED_RETAINED_EVENT_TYPES.has(projected.type),
      ) ?? notifications;
  };
  let terminal: unknown;
  try {
    await observe.attempts(() =>
      observe.gateway.observe(processCaller(input.identity), observe.params, {
        signal: observe.signal,
        onEvent,
      }),
    );
    terminal = { v: 1, id: observe.id, ok: true, result: null };
  } catch (error) {
    terminal = {
      v: 1,
      id: observe.id,
      ok: false,
      error: hostAgentWireError(error, observe.signal),
    };
  } finally {
    open = false;
    await notifications;
  }
  if (events.dropped() > 0) {
    input.logger?.warn(
      {
        pluginId: input.identity.pluginId,
        processGeneration: input.identity.processGeneration,
        droppedEvents: events.dropped(),
      },
      'Mini App Agent observer dropped event frames',
    );
  }
  await input.enqueueResponse(terminal);
}

async function followHostAgentTurn(
  input: HostAgentSessionInput,
  turn: {
    readonly id: string;
    readonly gateway: MiniAppAgentGateway;
    readonly request: AgentTurnRequest;
    readonly signal: AbortSignal;
    readonly detachSignal?: AbortSignal;
    readonly attempts: GrantAttempts;
  },
): Promise<void> {
  const events = createAgentEventQueue({
    maxFrameBytes: input.maxFrameBytes,
    enqueueResponse: input.enqueueResponse,
    onRetainedDrop: (event, reason) => reportRetainedDrop(input, turn, event, reason),
  });
  const terminal = await runHostAgent({
    ...turn,
    identity: input.identity,
    notify: events.notify,
  });
  if (events.dropped() > 0) {
    input.logger?.warn(
      {
        pluginId: input.identity.pluginId,
        processGeneration: input.identity.processGeneration,
        droppedEvents: events.dropped(),
      },
      'Mini App Agent run dropped event frames',
    );
  }
  await input.enqueueResponse(terminal);
}

type RetainedDropReason = 'oversized' | 'serialize_failed';

/** The observer would miss this turn's start or end, so it is reported now. */
function reportObservedDrop(
  input: HostAgentSessionInput,
  event: AgentEventFrame['event'],
  reason: RetainedDropReason,
): void {
  input.logger?.warn(
    {
      pluginId: input.identity.pluginId,
      processGeneration: input.identity.processGeneration,
      sessionId: event.sessionId,
      ...('turnId' in event ? { turnId: event.turnId } : {}),
      type: event.type,
      reason,
    },
    'Mini App Agent observer dropped a turn lifecycle event frame',
  );
}

interface AgentEventFrame {
  readonly v: 1;
  readonly id: string;
  readonly event: MiniAppAgentRunEvent | MiniAppAgentObservedEvent | MiniAppSessionRunEvent;
}

/**
 * A dropped interaction frame leaves the turn waiting on an ask the child never saw, so it is
 * reported now rather than after the turn; a dropped approval is denied so the turn can go on.
 */
function reportRetainedDrop(
  input: HostAgentSessionInput,
  turn: { readonly id: string; readonly gateway: MiniAppAgentGateway },
  event: AgentEventFrame['event'],
  reason: RetainedDropReason,
): void {
  if (event.type !== 'permission.requested' && event.type !== 'question.requested') return;
  const fields = {
    pluginId: input.identity.pluginId,
    processGeneration: input.identity.processGeneration,
    sessionId: event.sessionId,
    requestId: event.requestId,
    type: event.type,
    reason,
  };
  input.logger?.warn(fields, 'Mini App Agent run dropped an interaction event frame');
  if (event.type === 'permission.requested')
    denyDroppedPermission(input, turn.gateway, event, fields);
}

/**
 * Detached on purpose: the terminal frame must not wait on a reply that takes no signal.
 * Runs after the Gateway's listener callback returns, since that callback is delivering
 * the very ask being denied.
 */
function denyDroppedPermission(
  input: HostAgentSessionInput,
  gateway: MiniAppAgentGateway,
  event: Extract<MiniAppAgentRunEvent, { type: 'permission.requested' }>,
  fields: Record<string, unknown>,
): void {
  detach(
    (async () => {
      await Promise.resolve();
      try {
        await gateway.reply(processCaller(input.identity), {
          sessionId: event.sessionId,
          requestId: event.requestId,
          decision: 'deny',
        });
      } catch (error) {
        input.logger?.warn(
          { ...fields, errorName: error instanceof Error ? error.name : typeof error },
          'Mini App Agent could not deny a dropped permission request',
        );
      }
    })(),
  );
}

/**
 * Per-request event notifier. Oversized, non-JSON or over-budget event frames are dropped and
 * counted; a run's terminal frame still settles it. `retained` frames skip the budget: an
 * approval or a questionnaire the child must answer (dropping one stalls the turn), and an
 * observer's `turn.started` / `message.committed` / `turn.finished` (it has no per-turn result
 * to fall back on). If one cannot be sent at all, `onRetainedDrop` hears about it immediately.
 */
function createAgentEventQueue(input: {
  readonly maxFrameBytes: number;
  readonly enqueueResponse: (value: unknown) => Promise<void>;
  readonly onRetainedDrop: (event: AgentEventFrame['event'], reason: RetainedDropReason) => void;
}): {
  notify(frame: AgentEventFrame, retained: boolean): Promise<void> | undefined;
  dropped(): number;
} {
  let queuedEvents = 0;
  let droppedEvents = 0;
  const drop = () => {
    droppedEvents += 1;
    return undefined;
  };
  return {
    notify(frame, retained) {
      if (!retained && queuedEvents >= MAX_QUEUED_AGENT_EVENTS) return drop();
      const unsendable = unsendableFrameReason(frame, input.maxFrameBytes);
      if (unsendable) {
        if (retained) input.onRetainedDrop(frame.event, unsendable);
        return drop();
      }
      queuedEvents += 1;
      return settleQueuedEvent(input.enqueueResponse(frame), () => {
        queuedEvents -= 1;
      });
    },
    dropped: () => droppedEvents,
  };
}

function unsendableFrameReason(
  frame: AgentEventFrame,
  maxFrameBytes: number,
): RetainedDropReason | undefined {
  let json: string | undefined;
  try {
    json = JSON.stringify(frame);
  } catch {
    return 'serialize_failed';
  }
  if (json === undefined) return 'serialize_failed';
  return Buffer.byteLength(json) > maxFrameBytes ? 'oversized' : undefined;
}

function processCaller(identity: {
  readonly pluginId: string;
  readonly processGeneration: string;
}): MiniAppAgentCaller {
  return {
    pluginId: identity.pluginId,
    processGeneration: identity.processGeneration,
    source: 'process',
  };
}

async function runHostAgent(run: {
  readonly id: string;
  readonly gateway: MiniAppAgentGateway;
  readonly identity: { readonly pluginId: string; readonly processGeneration: string };
  readonly request: AgentTurnRequest;
  readonly signal: AbortSignal;
  readonly detachSignal?: AbortSignal;
  readonly attempts: GrantAttempts;
  readonly notify: (frame: AgentEventFrame, retained: boolean) => Promise<void> | undefined;
}): Promise<unknown> {
  let terminal = false;
  let notifications: Promise<void> | undefined;
  const { request } = run;
  const kind = request.method === 'agent.sessionRun' ? 'session-run' : 'run';
  // The Gateway denies approvals of a run nobody listens to, so only an observing child gets one.
  const onEvent = (event: MiniAppAgentRunEvent | MiniAppSessionRunEvent) => {
    if (terminal) return;
    const projected = copyAgentRunEvent(event, kind);
    if (!projected) return;
    notifications =
      run.notify(
        { v: 1, id: run.id, event: projected },
        INTERACTION_EVENT_TYPES.has(projected.type),
      ) ?? notifications;
  };
  const options = { signal: run.signal, ...(request.observe ? { onEvent } : {}) };
  const caller = processCaller(run.identity);
  try {
    const result = await run.attempts(() => {
      switch (request.method) {
        case 'agent.run':
          return run.gateway.run(caller, request.params, options);
        case 'agent.answer':
          return run.gateway.answer(caller, request.params, options);
        case 'agent.sessionRun':
          return run.gateway.sessionRun(caller, request.params, {
            ...options,
            ...(run.detachSignal ? { detachSignal: run.detachSignal } : {}),
          });
      }
    });
    return { v: 1, id: run.id, ok: true, result: projectAgentResult(result) };
  } catch (error) {
    return { v: 1, id: run.id, ok: false, error: hostAgentWireError(error, run.signal) };
  } finally {
    terminal = true;
    // The shared write queue already orders notifications before the terminal frame.
    await notifications;
  }
}

async function settleQueuedEvent(write: Promise<void>, settled: () => void): Promise<void> {
  try {
    await ignoreRejection(write);
  } finally {
    settled();
  }
}

async function ignoreRejection(operation: Promise<void>): Promise<void> {
  try {
    await operation;
  } catch {
    // Transport loss is reported by the owning session's channel binding.
  }
}

function hostAgentWireError(error: unknown, signal: AbortSignal): MiniAppAgentWireError {
  if (error instanceof MiniAppAgentError) return projectAgentError(error);
  return signal.aborted
    ? agentWireError('REQUEST_CANCELLED')
    : agentWireError('AGENT_OUTCOME_UNKNOWN');
}

/**
 * `gateway.reply` takes no signal; a timeout or teardown stops waiting for it, but the
 * decision may still apply, so the caller reports an unknown outcome.
 */
async function raceAgentSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
