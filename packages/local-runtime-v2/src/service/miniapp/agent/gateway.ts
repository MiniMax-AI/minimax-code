import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { detach } from '../../channel-system/settle.js';

import {
  MINIAPP_AGENT_NAME,
  MiniAppAgentError,
  type BindableMiniAppAgentGateway,
  type MiniAppAgentArena,
  type MiniAppAgentAgents,
  type MiniAppAgentCaller,
  type MiniAppAgentModels,
  type MiniAppAgentModelSelection,
  type MiniAppAgentReplyInput,
  type MiniAppAgentRunEvent,
  type MiniAppAgentRunResult,
  type MiniAppAgentSessionPorts,
  type MiniAppPermissionAsk,
  type MiniAppSessionLineage,
} from './contracts.js';
import {
  invalidAnswer,
  invalidReply,
  invalidText,
  isId,
  readRequestedAgent,
  readRequestedModel,
  readWhenBusy,
} from './gateway-input.js';
import {
  bindSlot,
  createRunSlotPool,
  drain,
  releaseSlot,
  resizePool,
  type Slot,
} from './run-slots.js';
import {
  AUDIT_MESSAGE,
  abortError,
  acquireSlot,
  admit,
  allowsRun,
  authorize,
  confirmDelivery,
  dispatch,
  errorName,
  onAccountReset,
  reject,
  setupFailure,
  unavailable,
  type Admitted,
  type ArenaEntry,
  type GatewayState,
  type MiniAppAgentGatewayOptions,
  type SessionListener,
  type TurnCall,
  type TurnResult,
} from './gateway-admission.js';
import { getSession, listSessions, observe } from './gateway-reads.js';
import { onPermissionRevoked, releaseArena } from './gateway-stops.js';
import { sessionRun } from './host-turns.js';

export type { MiniAppAgentGatewayOptions };

/** A `run` / `answer`: a turn of the Mini App's own session. */
interface AgentTurnCall extends TurnCall {
  readonly start: (
    bound: MiniAppAgentSessionPorts,
    turn: {
      readonly sessionId: string;
      readonly signal: AbortSignal;
      readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
      readonly onOwnTurn?: () => void;
      readonly beforeDelivery: () => void;
    },
  ) => Promise<TurnResult>;
}

/**
 * Host-side admission for Mini App Agent runs: policy, per-plugin run slots with a bounded FIFO
 * of waiting calls, ownership, audit.
 */
export function createMiniAppAgentGateway(
  options: MiniAppAgentGatewayOptions,
): BindableMiniAppAgentGateway {
  const state: GatewayState = {
    options,
    accountEpoch: 1,
    arenas: new Map(),
    pools: new Map(),
    recentStartsMs: new Map(),
    observers: new Map(),
    listeners: new Map(),
    panels: new Map(),
  };
  return {
    bind(next) {
      state.unsubscribeAsks?.();
      state.ports = next;
      state.unsubscribeAsks = next.subscribePermissionAsks((ask) => forwardAsk(state, ask));
    },
    bindGrants(grants) {
      state.unsubscribeGrants?.();
      state.grants = grants;
      state.unsubscribeGrants = grants.subscribe((change) => {
        if (change.kind === 'reset' && change.pluginId === undefined) {
          onAccountReset(state);
          return;
        }
        if (
          change.kind === 'permission' &&
          change.resource === undefined &&
          change.state === 'deny'
        ) {
          onPermissionRevoked(state, change.pluginId, change.permission);
        }
      });
    },
    registerArena: (arena) => registerArena(state, arena),
    async run(caller, input, runOptions = {}) {
      const requested = readRequestedModel(input.model);
      const agent = readRequestedAgent(input.agent, input.sessionId);
      const whenBusy = readWhenBusy(input.whenBusy, input.sessionId);
      return startTurn(
        state,
        {
          caller,
          operation: 'run',
          permission: 'agent:run',
          capability: 'agent.run',
          sessionId: input.sessionId,
          runOptions: { ...runOptions, onQueued: runOptions.onEvent },
          ...requested.call,
          ...agent.call,
          ...whenBusy.call,
          start: (bound, turn) => bound.runTurn({ ...turn, text: input.text, ...whenBusy.call }),
        },
        invalidText(input.text) ?? requested.invalid ?? agent.invalid ?? whenBusy.invalid,
      );
    },
    async answer(caller, input, runOptions = {}) {
      const requested = readRequestedModel(input.model);
      return startTurn(
        state,
        {
          caller,
          operation: 'answer',
          permission: 'agent:run',
          capability: 'agent.run',
          sessionId: input.sessionId,
          runOptions: { ...runOptions, onQueued: runOptions.onEvent },
          ...requested.call,
          start: (bound, turn) =>
            bound.answerQuestion({ ...turn, requestId: input.requestId, answers: input.answers }),
        },
        invalidAnswer(input) ?? requested.invalid,
      );
    },
    sessionRun: (caller, input, runOptions = {}) => sessionRun(state, caller, input, runOptions),
    models: (caller) => listModelOptions(state, caller),
    agents: (caller) => listAgentOptions(state, caller),
    create: (caller, input = {}, createOptions = {}) =>
      createBoundSession(state, caller, input.agent, createOptions.onDispatch),
    reply: (caller, input) => replyPermission(state, caller, input),
    open: (caller, input) => openSession(state, caller, input),
    observe: (caller, input, observeOptions) => observe(state, caller, input, observeOptions),
    sessions: (caller) => listSessions(state, caller),
    session: (caller, input) => getSession(state, caller, input),
    panelOpened({ sessionId, hostSessionId }) {
      const hosts = state.panels.get(sessionId) ?? new Set<string>();
      hosts.add(hostSessionId);
      state.panels.set(sessionId, hosts);
      state.options.logger.info(
        { sessionId, hostSessionId },
        'Mini App Agent session shown in a side panel',
      );
    },
    panelClosed({ sessionId, hostSessionId }) {
      const hosts = state.panels.get(sessionId);
      if (!hosts) return;
      hosts.delete(hostSessionId);
      if (hosts.size === 0) state.panels.delete(sessionId);
    },
    async shouldDenyApproval(sessionId, lineage) {
      // No Mini App run can exist before bind, so nothing here can be a Mini App ask.
      if (!state.ports) return false;
      const root = await resolveApprovalRoot(state.ports, sessionId, lineage);
      return root !== undefined && !canAnswer(state, root);
    },
  };
}

/**
 * The Mini App root an ask belongs to. The Turn's lineage spares the storage walk for every
 * root session; only a delegated child (or a caller without lineage) walks up to its root.
 */
async function resolveApprovalRoot(
  ports: MiniAppAgentSessionPorts,
  sessionId: string,
  lineage: MiniAppSessionLineage | undefined,
): Promise<string | undefined> {
  if (lineage?.miniApp) return sessionId;
  // An ordinary root session or a SideChat (`parentSessionId: null`) is never a Mini App ask.
  if (lineage && !lineage.parentSessionId) return undefined;
  return (await ports.resolveMiniAppRoot(sessionId))?.rootSessionId;
}

/**
 * Someone can answer an ask of this Mini App root: the run that owns it registered `onEvent`,
 * or the Host reported it shown in a chat side panel. Where it was created is not evidence.
 */
function canAnswer(state: GatewayState, rootSessionId: string): boolean {
  return state.listeners.has(rootSessionId) || state.panels.has(rootSessionId);
}

function registerArena(state: GatewayState, arena: MiniAppAgentArena): () => void {
  const previous = state.arenas.get(arena.pluginId);
  if (previous) releaseArena(state, arena.pluginId, previous);
  const maxConcurrent = arena.policy.kind === 'allowlist' ? arena.policy.maxConcurrent : 0;
  const pool = state.pools.get(arena.pluginId);
  if (pool) resizePool(pool, maxConcurrent);
  else state.pools.set(arena.pluginId, createRunSlotPool(maxConcurrent));
  const entry: ArenaEntry = {
    processGeneration: arena.processGeneration,
    policy: arena.policy,
    observers: new Set(),
    released: false,
  };
  state.arenas.set(arena.pluginId, entry);
  return () => {
    releaseArena(state, arena.pluginId, entry);
    if (state.arenas.get(arena.pluginId) === entry) state.arenas.delete(arena.pluginId);
  };
}

/**
 * Admits a `run` / `answer` into a free slot, or queues it behind the calls already waiting so
 * runs start in strict FIFO order. A `whenBusy` call on a session holding a slot shares it.
 */
async function startTurn(
  state: GatewayState,
  call: AgentTurnCall,
  invalid: string | undefined,
): Promise<MiniAppAgentRunResult> {
  const admitted = admit(state, call, invalid);
  return execute(state, admitted, call, await acquireSlot(state, admitted.pool, call));
}

/** Registers the run's caller as the one who answers its asks, for the run's duration. */
function listen(
  state: GatewayState,
  sessionId: string,
  onEvent: ((event: MiniAppAgentRunEvent) => void) | undefined,
): { readonly onEvent?: (event: MiniAppAgentRunEvent) => void; dispose(): void } {
  if (!onEvent) return { dispose: () => undefined };
  const listener: SessionListener = { onEvent };
  state.listeners.set(sessionId, listener);
  return {
    onEvent: (event) => {
      if ('turnId' in event && event.turnId) listener.turnId = event.turnId;
      onEvent(event);
    },
    dispose: () => {
      if (state.listeners.get(sessionId) === listener) state.listeners.delete(sessionId);
    },
  };
}

/**
 * The events a call's turn reports to its caller. A call without `whenBusy` answers the session's
 * asks from the start; a `whenBusy` call only once its own text opened a turn (`onOwnTurn`), so
 * text steered into another call's turn never takes that turn's asks.
 */
function followTurn(
  state: GatewayState,
  sessionId: string,
  call: TurnCall,
): {
  readonly turn: Pick<Parameters<AgentTurnCall['start']>[1], 'onEvent' | 'onOwnTurn'>;
  dispose(): void;
} {
  const { onEvent } = call.runOptions;
  if (call.whenBusy === undefined) {
    const listener = listen(state, sessionId, onEvent);
    return {
      turn: listener.onEvent ? { onEvent: listener.onEvent } : {},
      dispose: listener.dispose,
    };
  }
  let listener: ReturnType<typeof listen> | undefined;
  return {
    turn: {
      ...(onEvent ? { onEvent: (event) => (listener?.onEvent ?? onEvent)(event) } : {}),
      onOwnTurn: () => {
        listener ??= listen(state, sessionId, onEvent);
      },
    },
    dispose: () => listener?.dispose(),
  };
}

/**
 * Routes an ask to the run of its Mini App root; an ask of a delegated child session keeps
 * the child's `sessionId`, which is what the author replies with.
 */
function forwardAsk(state: GatewayState, ask: MiniAppPermissionAsk): void {
  const direct = state.listeners.get(ask.sessionId);
  if (direct) {
    deliverAsk(state, direct, ask);
    return;
  }
  const ports = state.ports;
  // Only an in-flight run can answer; skip the ancestry walk for every other session's ask.
  if (!ports || state.listeners.size === 0) return;
  detach(forwardDelegatedAsk(state, ports, ask));
}

async function forwardDelegatedAsk(
  state: GatewayState,
  ports: MiniAppAgentSessionPorts,
  ask: MiniAppPermissionAsk,
): Promise<void> {
  try {
    const root = await ports.resolveMiniAppRoot(ask.sessionId);
    const listener = root && state.listeners.get(root.rootSessionId);
    if (listener) deliverAsk(state, listener, ask);
  } catch (error) {
    state.options.logger.warn(
      {
        stage: 'ask-routing',
        sessionId: ask.sessionId,
        requestId: ask.requestId,
        ...(ask.turnId ? { turnId: ask.turnId } : {}),
        errorName: errorName(error),
        error: error instanceof Error ? error.message : String(error),
      },
      'Mini App Agent permission ask routing failed',
    );
  }
}

function deliverAsk(
  state: GatewayState,
  listener: SessionListener,
  ask: MiniAppPermissionAsk,
): void {
  const turnId = ask.turnId ?? listener.turnId;
  try {
    listener.onEvent({
      type: 'permission.requested',
      sessionId: ask.sessionId,
      ...(turnId === undefined ? {} : { turnId }),
      requestId: ask.requestId,
      toolName: ask.toolName,
      ...(ask.toolInput === undefined ? {} : { toolInput: ask.toolInput }),
      reason: ask.reason,
    });
  } catch (error) {
    // A listener failure must not break the approval publisher.
    state.options.logger.warn(
      {
        sessionId: ask.sessionId,
        requestId: ask.requestId,
        errorName: errorName(error),
      },
      'Mini App Agent listener threw on ask',
    );
  }
}

async function execute(
  state: GatewayState,
  admitted: Admitted,
  call: AgentTurnCall,
  slot: Slot,
): Promise<MiniAppAgentRunResult> {
  const { bound, pool } = admitted;
  const { runOptions } = call;
  const { controller, queuedAt, joined } = slot;
  let events: ReturnType<typeof followTurn> | undefined;
  const signal = runOptions.signal
    ? AbortSignal.any([controller.signal, runOptions.signal])
    : controller.signal;
  try {
    // Before the session exists: an unusable model must not leave a new session behind.
    const requested = await resolveRequestedModel(state, bound, call);
    // A stale turn must not create a session after the account switch invalidated its admission.
    if (state.accountEpoch !== admitted.accountEpoch) {
      throw reject(state, call.caller, abortError(controller.signal), {
        stage: 'admission',
        operation: call.operation,
      });
    }
    const { sessionId, agentName, model } = await resolveSession(state, bound, call, {
      model: requested,
      signal,
    });
    if (slot.session.sessionId === undefined) bindSlot(pool, slot.session, sessionId);
    if (signal.aborted) {
      // The session may be new and hidden; leave a trace of it with the cancel.
      throw reject(state, call.caller, abortError(signal), {
        stage: 'admission',
        operation: call.operation,
        sessionId,
        cancelledAfterCreate: agentName !== undefined,
      });
    }
    // A new session is created with the requested model already; only an existing one is switched.
    if (call.sessionId !== undefined) {
      await saveSessionModel(state, bound, call, { sessionId, model: requested });
    }
    events = followTurn(state, sessionId, call);
    const turn = {
      sessionId,
      signal,
      ...events.turn,
      beforeDelivery: () => confirmDelivery(state, call, signal, admitted.accountEpoch),
    };
    return await dispatch(
      state,
      call,
      { sessionId, agentName, model: requested ?? model, queuedAt, joined },
      () => call.start(bound, turn),
    );
  } finally {
    events?.dispose();
    releaseSlot(pool, slot);
    drain(pool);
  }
}

/**
 * Checks the model the call asked for like the composer does, once the call holds its slot and
 * before its session is created. `INVALID_ARGUMENTS` reaches the caller as it is.
 */
async function resolveRequestedModel(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  call: TurnCall,
): Promise<MiniAppAgentModelSelection | undefined> {
  if (!call.model) return undefined;
  try {
    return await bound.resolveModel(call.model);
  } catch (error) {
    throw modelFailure(state, call, error, {
      stage: 'resolve-model',
      ...(call.sessionId === undefined ? {} : { sessionId: call.sessionId }),
    });
  }
}

/** Persists the resolved model on the (now existing) session; a failure leaves nothing dispatched. */
async function saveSessionModel(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  call: TurnCall,
  target: { readonly sessionId: string; readonly model: MiniAppAgentModelSelection | undefined },
): Promise<void> {
  const { sessionId, model } = target;
  if (!model) return;
  try {
    await bound.setSessionModel(sessionId, model);
  } catch (error) {
    throw modelFailure(state, call, error, { stage: 'set-session-model', sessionId });
  }
}

function modelFailure(
  state: GatewayState,
  call: TurnCall,
  error: unknown,
  context: { readonly stage: string; readonly sessionId?: string },
): MiniAppAgentError {
  return setupFailure(state, call.caller, error, { ...context, operation: call.operation });
}

/** A Mini App never writes the user's permission rules: only `allowOnce` / `deny` pass. */
async function replyPermission(
  state: GatewayState,
  caller: MiniAppAgentCaller,
  input: MiniAppAgentReplyInput,
): Promise<void> {
  const { bound } = authorize(state, caller, allowsRun, { undecided: 'pass' });
  const invalid = invalidReply(input);
  if (invalid !== undefined) {
    throw reject(state, caller, new MiniAppAgentError('INVALID_ARGUMENTS', invalid));
  }
  await requireOwnedTree(state, bound, caller, input.sessionId);
  let outcome: 'processed' | 'skipped';
  try {
    outcome = await bound.replyPermission(input);
  } catch (error) {
    // Only a failure before the decision was dispatched arrives as a Mini App Agent error;
    // anything else may have applied the decision.
    const failure =
      error instanceof MiniAppAgentError
        ? error
        : new MiniAppAgentError('AGENT_OUTCOME_UNKNOWN', 'Mini App Agent reply outcome is unknown');
    throw reject(state, caller, failure, {
      stage: 'reply',
      operation: 'reply',
      sessionId: input.sessionId,
      requestId: input.requestId,
      decision: input.decision,
      errorName: errorName(error),
    });
  }
  state.options.logger.info(
    {
      pluginId: caller.pluginId,
      processGeneration: caller.processGeneration,
      source: caller.source,
      sessionId: input.sessionId,
      operation: 'reply',
      decision: input.decision,
      outcome,
    },
    AUDIT_MESSAGE,
  );
  if (outcome === 'skipped') {
    throw new MiniAppAgentError('REQUEST_NOT_FOUND', 'Mini App Agent request is not pending');
  }
}

/**
 * Any root session this plugin owns may be shown in the caller's host chat side panel, whichever
 * chat or Node run created it; a delegated child never qualifies.
 */
async function openSession(
  state: GatewayState,
  caller: MiniAppAgentCaller,
  input: { readonly sessionId: string },
): Promise<{ readonly sessionId: string; readonly hostSessionId: string }> {
  const { bound } = authorize(state, caller);
  const { hostSessionId } = caller;
  if (!hostSessionId) {
    throw reject(
      state,
      caller,
      new MiniAppAgentError('NOT_PERMITTED', 'Mini App is not open in a chat session'),
    );
  }
  const { sessionId } = input;
  if (!isId(sessionId)) {
    throw reject(
      state,
      caller,
      new MiniAppAgentError('INVALID_ARGUMENTS', 'Mini App Agent open needs a sessionId'),
    );
  }
  let root: Awaited<ReturnType<MiniAppAgentSessionPorts['resolveMiniAppRoot']>>;
  try {
    root = await bound.resolveMiniAppRoot(sessionId);
  } catch (error) {
    throw unavailable(state, caller, error, { stage: 'open-lookup', sessionId });
  }
  // Any session this plugin owns may be shown in the chat the Mini App is open in now;
  // where it was created only decides its agent and working directory.
  if (root?.rootSessionId !== sessionId || root.pluginId !== caller.pluginId) {
    throw reject(
      state,
      caller,
      new MiniAppAgentError('SESSION_NOT_FOUND', 'Mini App Agent session not found'),
    );
  }
  state.options.logger.info(
    {
      pluginId: caller.pluginId,
      processGeneration: caller.processGeneration,
      source: caller.source,
      sessionId,
      operation: 'open',
    },
    AUDIT_MESSAGE,
  );
  return { sessionId, hostSessionId };
}

/** `run` / `answer` continue the Mini App session itself, never one of its delegated children. */
async function requireOwned(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  caller: MiniAppAgentCaller,
  sessionId: string,
): Promise<void> {
  await requireOwner(state, caller, sessionId, () => bound.getOwner(sessionId));
}

/** A permission ask may come from the Mini App session or any session it delegated to. */
async function requireOwnedTree(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  caller: MiniAppAgentCaller,
  sessionId: string,
): Promise<void> {
  await requireOwner(
    state,
    caller,
    sessionId,
    async () => (await bound.resolveMiniAppRoot(sessionId))?.pluginId,
  );
}

async function requireOwner(
  state: GatewayState,
  caller: MiniAppAgentCaller,
  sessionId: string,
  readOwner: () => Promise<string | undefined>,
): Promise<void> {
  let owner: string | undefined;
  try {
    owner = await readOwner();
  } catch (error) {
    throw unavailable(state, caller, error, { stage: 'ownership', sessionId });
  }
  if (owner !== caller.pluginId) {
    throw reject(
      state,
      caller,
      new MiniAppAgentError('SESSION_NOT_FOUND', 'Mini App Agent session not found'),
    );
  }
}

/**
 * `agentName` is set only for a newly created session; continuing never changes the agent or
 * the working directory, both bound at creation.
 */
async function resolveSession(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  call: TurnCall,
  options: {
    readonly model: MiniAppAgentModelSelection | undefined;
    readonly signal: AbortSignal;
  },
): Promise<{
  readonly sessionId: string;
  readonly agentName?: string;
  readonly model?: MiniAppAgentModelSelection;
}> {
  const { caller, sessionId } = call;
  if (sessionId !== undefined) {
    await requireOwned(state, bound, caller, sessionId);
    return { sessionId };
  }
  return bindNewSession(state, bound, caller, {
    agent: call.agent,
    operation: call.operation,
    model: options.model,
    signal: options.signal,
  });
}

/** Creates the session a first `run` would, in the agent / directory / model the caller's context gives. */
async function bindNewSession(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  caller: MiniAppAgentCaller,
  request: {
    readonly agent: string | undefined;
    readonly operation: string;
    /** A model the call asked for; replaces the context's model in the new session record. */
    readonly model?: MiniAppAgentModelSelection | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<{
  readonly sessionId: string;
  readonly agentName: string;
  readonly model: MiniAppAgentModelSelection;
}> {
  const { pluginId, hostSessionId } = caller;
  try {
    const context = await creationContext(state, bound, caller, request.agent);
    // Stop before persisting a session if the turn was cancelled, revoked, or switched out during lookup.
    if (request.signal?.aborted) throw abortError(request.signal);
    const { agentName, workspaceDir, createDir } = context;
    const model = request.model ?? context.model;
    // The default's limit belongs to the default selection only, not to a model the call chose.
    const contextWindow = request.model ? undefined : context.contextWindow;
    const created = await bound.createSession({
      pluginId,
      agentName,
      workspaceDir,
      createDir,
      model,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(hostSessionId ? { hostSessionId } : {}),
    });
    return { sessionId: created.sessionId, agentName, model };
  } catch (error) {
    throw setupFailure(state, caller, error, {
      stage: 'create-session',
      operation: request.operation,
    });
  }
}

/** `create`: a session bound like a first `run`'s, with no turn and no run slot. */
async function createBoundSession(
  state: GatewayState,
  caller: MiniAppAgentCaller,
  agent: string | undefined,
  onDispatch: (() => void) | undefined,
): Promise<{ readonly sessionId: string }> {
  const { bound } = authorize(state, caller);
  const requested = readRequestedAgent(agent, undefined);
  if (requested.invalid !== undefined) {
    throw reject(state, caller, new MiniAppAgentError('INVALID_ARGUMENTS', requested.invalid));
  }
  onDispatch?.();
  const { sessionId, agentName, model } = await bindNewSession(state, bound, caller, {
    agent: requested.call.agent,
    operation: 'create',
  });
  state.options.logger.info(
    {
      pluginId: caller.pluginId,
      processGeneration: caller.processGeneration,
      source: caller.source,
      sessionId,
      operation: 'create',
      phase: 'admission',
      agentName,
      model: `${model.providerId}/${model.modelId}`,
    },
    AUDIT_MESSAGE,
  );
  return { sessionId };
}

async function listModelOptions(
  state: GatewayState,
  caller: MiniAppAgentCaller,
): Promise<MiniAppAgentModels> {
  const { bound } = authorize(state, caller, allowsRun, { undecided: 'pass' });
  try {
    const [models, fallback] = await Promise.all([bound.listModels(), bound.resolveModel()]);
    const host = caller.hostSessionId
      ? await bound.resolveHostSession(caller.hostSessionId)
      : undefined;
    return { models, default: fallback, ...(host ? { host: host.model ?? fallback } : {}) };
  } catch (error) {
    throw setupFailure(state, caller, error, { stage: 'list-models', operation: 'models' });
  }
}

async function listAgentOptions(
  state: GatewayState,
  caller: MiniAppAgentCaller,
): Promise<MiniAppAgentAgents> {
  const { bound } = authorize(state, caller, allowsRun, { undecided: 'pass' });
  try {
    return { agents: await bound.listAgents() };
  } catch (error) {
    throw setupFailure(state, caller, error, { stage: 'list-agents', operation: 'agents' });
  }
}

/** The chosen agent must be one the runtime offers; checked where the session is about to be bound. */
async function requireKnownAgent(bound: MiniAppAgentSessionPorts, agent: string): Promise<void> {
  const agents = await bound.listAgents();
  if (!agents.some((option) => option.name === agent)) {
    throw new MiniAppAgentError('INVALID_ARGUMENTS', 'Mini App Agent agent is not available');
  }
}

interface CreationContext {
  readonly agentName: string;
  readonly workspaceDir: string;
  /** Only the plugin directory is created; a host project directory must already exist. */
  readonly createDir: boolean;
  /** The host chat's model, else the runtime default; frozen into the new session record. */
  readonly model: MiniAppAgentModelSelection;
  /** The runtime default's context window; present only when `model` is that default. */
  readonly contextWindow?: number;
}

/**
 * A new session follows its host chat: that chat's agent (or the chosen one), and its project
 * directory when the chat has one that still exists. Without a host chat: the default (or chosen)
 * agent and the plugin directory. The model is the host chat's, else the runtime default.
 */
async function creationContext(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  caller: MiniAppAgentCaller,
  agent?: string,
): Promise<CreationContext> {
  if (agent !== undefined) await requireKnownAgent(bound, agent);
  const { pluginId, hostSessionId } = caller;
  const host = hostSessionId ? await bound.resolveHostSession(hostSessionId) : undefined;
  if (!host?.agentName) {
    const agentName = await bound.resolveAgentWriteTarget(agent ?? MINIAPP_AGENT_NAME);
    if (hostSessionId) {
      state.options.logger.info(
        { pluginId, hostSessionId, agentName, workspaceSource: 'plugin' },
        'Mini App Agent host chat session not found; using the default agent',
      );
    }
    return pluginWorkspace(state, pluginId, agentName, await bound.defaultSessionModel());
  }
  // A host session already owns a persisted identity; only logical selections need resolving.
  const agentName =
    agent === undefined ? host.agentName : await bound.resolveAgentWriteTarget(agent);
  return hostCreationContext(state, bound, caller, { host, agentName });
}

async function hostCreationContext(
  state: GatewayState,
  bound: MiniAppAgentSessionPorts,
  caller: MiniAppAgentCaller,
  target: {
    readonly host: NonNullable<Awaited<ReturnType<MiniAppAgentSessionPorts['resolveHostSession']>>>;
    readonly agentName: string;
  },
): Promise<CreationContext> {
  const { host, agentName } = target;
  const { pluginId, hostSessionId } = caller;
  const model = host.model ? { selection: host.model } : await bound.defaultSessionModel();
  const projectDir = host.isDefaultWorkspace ? '' : host.workspaceDir;
  if (!projectDir) return pluginWorkspace(state, pluginId, agentName, model);
  if (await isDirectory(projectDir)) {
    return {
      agentName,
      workspaceDir: projectDir,
      createDir: false,
      ...creationModel(model),
    };
  }
  state.options.logger.info(
    { pluginId, hostSessionId, agentName, workspaceSource: 'plugin' },
    'Mini App Agent host chat project directory is gone; using the plugin directory',
  );
  return pluginWorkspace(state, pluginId, agentName, model);
}

interface SnapshotModel {
  readonly selection: MiniAppAgentModelSelection;
  readonly contextWindow?: number;
}

function creationModel(model: SnapshotModel): Pick<CreationContext, 'model' | 'contextWindow'> {
  return {
    model: model.selection,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
  };
}

function pluginWorkspace(
  state: GatewayState,
  pluginId: string,
  agentName: string,
  model: SnapshotModel,
): CreationContext {
  return {
    agentName,
    ...creationModel(model),
    // Must stay under `agents/<agentName>/miniapps`: the rest of dataDir is private runtime state
    // the agent cannot read back (see fs-permission `isProtectedRuntimeRead`). A host chat's
    // project directory is an ordinary working directory and needs no such exemption.
    workspaceDir: join(
      state.options.dataDir,
      'agents',
      agentName,
      'miniapps',
      encodeURIComponent(pluginId),
    ),
    createDir: true,
  };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
