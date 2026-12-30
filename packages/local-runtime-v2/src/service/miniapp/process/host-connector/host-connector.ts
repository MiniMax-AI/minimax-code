import { randomUUID } from 'node:crypto';

import {
  ConnectorGatewayError,
  type HostProcessConnectorGateway,
  type ConnectorToolHandle,
} from '../../../host-connector-system/index.js';
import type { MiniAppAgentGateway } from '../../agent/contracts.js';
import type {
  MiniAppHostConnectorSession,
  MiniAppHostConnectorSessionFactory,
  MiniAppIpcTransport,
  MiniAppToolGateway,
} from '../../contracts.js';
import type { MiniAppGrants } from '../../grant/index.js';
import type { MiniAppHostRequestActivity } from '../../memory/index.js';
import {
  bindMiniAppIpcChannel,
  encodeMiniAppIpcMessage,
  sendMiniAppIpcMessage,
} from '../node-runtime/ipc-transport.js';
import { raceWithSignal } from './host-connector-abort.js';
import { createHostAgentSession } from './agent/agent-session.js';
import {
  connectorGrantRefusal,
  createConnectorGrantView,
  type ConnectorGrantView,
  type HostGrantWaits,
} from './host-connector-grants.js';
import { createHostToolSession } from './host-connector-tool.js';
import type { HostConnectorClient } from './host-connector-client.js';
import {
  createHostConnectorGatewayRelease,
  HostConnectorSessionLifecycle,
} from './host-connector-quiesce.js';
import {
  HostConnectorCancelledError,
  HostConnectorProtocolError,
  HostConnectorRequestTimeoutError,
  type HostConnectorWireError as WireError,
  normalizeGatewayError,
  providerWireError,
  serviceRestartedWireError,
  staleToolWireError,
  unavailableWireError,
} from './host-connector-errors.js';
import {
  type CancelRequestMethod,
  type ChildRequestMethod,
  hasExactKeys,
  hasHostConnectorRequestCapacity,
  type HostConnectorJson,
  type HostConnectorToolRef,
  isAgentMethod,
  isAgentSessionReadMethod,
  isAgentStreamMethod,
  isBoundedIdentifier,
  isCancelMethod,
  isRecord,
  isRequestId,
  isToolMethod,
  REQUEST_MAX_BYTES,
  RESPONSE_MAX_BYTES,
} from './host-connector-wire.js';

export {
  createMiniAppHostConnectorRuntimeClient,
  type HostConnectorClient,
  type MiniAppHostConnectorRuntimeClient,
} from './host-connector-client.js';
export {
  createMiniAppDeprecationReporter,
  type MiniAppDeprecationReporter,
} from './host-connector-deprecation.js';
export type { MiniAppAgentClient, MiniAppSessionClient } from './agent/agent-codec.js';
export type { MiniAppToolClient } from './host-connector-tool.js';

type HostConnectorListedTool = Awaited<ReturnType<HostConnectorClient['list']>>['tools'][number];

interface RequestFrame {
  readonly id: string;
  readonly method: ChildRequestMethod | CancelRequestMethod;
  readonly params?: Record<string, unknown>;
}

interface ActiveHostRequest {
  readonly method: ChildRequestMethod;
  /** The child's own cancel (`agent.cancel`), a deadline, or the end of a non-detaching request. */
  readonly controller: AbortController;
  /**
   * `agent.sessionRun` only: the connector is going away (cutover, retirement, teardown). The
   * request ends, but a turn already running in the user's session is the user's and keeps going.
   */
  readonly detachController: AbortController;
  readonly completion: Promise<void>;
  /** Aborted when a cutover commits: Agent turns, observers and session reads. */
  readonly endsOnCutover: boolean;
  execution?: Promise<void>;
  dispatched: boolean;
  /**
   * Waited for the user's grant: out of its lane from then on, also once released. Set before
   * the `waiting` receipt is written, never reset, so the Host never counts what the child does not.
   */
  waiting: boolean;
}

interface RegisteredActiveHostRequest extends ActiveHostRequest {
  readonly complete: () => void;
  /** Ends the request's activity while it waits for the user; `resume` starts it again. */
  readonly activity: { readonly pause: () => void; readonly resume: () => void };
}

function requireHostRequestAdmission(
  id: string,
  method: ChildRequestMethod,
  highestRequestId: bigint,
  requests: ReadonlyMap<string, ActiveHostRequest>,
): bigint {
  const numericId = BigInt(id);
  if (
    numericId <= highestRequestId ||
    !hasHostConnectorRequestCapacity(method, requests.values())
  ) {
    throw new HostConnectorProtocolError('Host Connector request ordering is invalid');
  }
  return numericId;
}

function markHostRequestDispatched(requests: Map<string, ActiveHostRequest>, id: string): void {
  const request = requests.get(id);
  if (request) request.dispatched = true;
}

function dispatchedRequestCompletions(
  requests: ReadonlyMap<string, ActiveHostRequest>,
): readonly Promise<void>[] {
  return [...requests.values()]
    .filter((request) => request.dispatched)
    .map((request) => request.completion);
}

function requestCompletions(
  requests: ReadonlyMap<string, ActiveHostRequest>,
): readonly Promise<void>[] {
  return [...requests.values()].map((request) => request.completion);
}

function registerActiveHostRequest(
  requests: Map<string, ActiveHostRequest>,
  id: string,
  method: ChildRequestMethod,
  activity: HostRequestActivityLedger,
): RegisteredActiveHostRequest {
  const controller = new AbortController();
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  let endActivity = activity.start(method);
  const request: RegisteredActiveHostRequest = {
    method,
    controller,
    detachController: new AbortController(),
    completion,
    endsOnCutover: isAgentStreamMethod(method) || isAgentSessionReadMethod(method),
    dispatched: false,
    waiting: false,
    activity: {
      pause: () => endActivity(),
      resume: () => {
        endActivity = activity.start(method);
      },
    },
    complete: () => {
      requests.delete(id);
      resolveCompletion();
      endActivity();
    },
  };
  requests.set(id, request);
  return request;
}

/**
 * What the Host does when one request starts or stops waiting for the user's grant. Waiting:
 * it leaves its lane (marked before the receipt is written, so the child, which only drops it on
 * reading the receipt, never counts less than the Host), a quiesce no longer waits for it, its
 * deadline stops and it is no longer activity. Released: a full new deadline and activity again;
 * it does not take a lane slot again.
 */
function hostRequestWaiting(
  id: string,
  request: RegisteredActiveHostRequest,
  deadline: HostRequestDeadline,
  postResponse: (value: unknown) => void,
): (waiting: boolean) => void {
  return (waiting) => {
    if (!waiting) {
      deadline.start();
      request.activity.resume();
      return;
    }
    if (!request.waiting) {
      request.waiting = true;
      postResponse({ v: 1, id, receipt: 'waiting' });
    }
    request.dispatched = false;
    deadline.stop();
    request.activity.pause();
  };
}

/** Runs one admitted request under its deadline, telling the Host when it waits for the user. */
function startHostRequest(input: {
  readonly request: RegisteredActiveHostRequest;
  readonly frame: RequestFrame;
  readonly timeoutMs: number | undefined;
  readonly postResponse: (value: unknown, onFailure: (error: unknown) => void) => void;
  readonly dispatch: (
    frame: RequestFrame,
    signal: AbortSignal,
    onWaiting: (waiting: boolean) => void,
  ) => Promise<void>;
  readonly fail: (error: unknown) => void;
}): void {
  const { request, frame } = input;
  const deadline = createHostRequestDeadline(request.controller, input.timeoutMs);
  // The child keeps counting the request until it reads the receipt: a lost receipt must end
  // the channel like any failed response write, or the child's lane stays occupied for good.
  const postResponse = (value: unknown) => input.postResponse(value, input.fail);
  const onWaiting = hostRequestWaiting(frame.id, request, deadline, postResponse);
  request.execution = runTimedHostRequest({
    frame,
    deadline,
    dispatch: (next, signal) => input.dispatch(next, signal, onWaiting),
    signal: request.controller.signal,
    fail: input.fail,
    complete: request.complete,
  });
}

/**
 * Retirement aborts Agent work, then gives the rest a grace period to answer; past it, nothing
 * more is published and everything still running is aborted.
 */
async function drainRetiringRequests(
  requests: ReadonlyMap<string, ActiveHostRequest>,
  writer: { idle(): Promise<void> },
  timeouts: { readonly graceMs: number; readonly settleMs: number },
  stopPublishing: () => void,
): Promise<void> {
  abortAgentRequests(requests);
  const pending = requestCompletions(requests);
  if (!(await settleWithin(Promise.allSettled(pending), timeouts.graceMs))) {
    stopPublishing();
    for (const request of requests.values()) endHostRequest(request);
  }
  await settleWithin(
    Promise.allSettled([...requestCompletions(requests), writer.idle()]),
    timeouts.settleMs,
  );
}

/**
 * Agent turns, observers and session reads never hold a cutover open: once it commits they are
 * cancelled, so the retired generation receives no more of the user's sessions.
 */
function abortAgentRequests(requests: ReadonlyMap<string, ActiveHostRequest>): void {
  for (const request of requests.values()) {
    if (request.endsOnCutover) {
      endHostRequest(request, new HostConnectorCancelledError('Mini App Agent run cancelled'));
    }
  }
}

/**
 * Ends a request the connector no longer serves. Only the child's explicit cancel stops an
 * `agent.sessionRun` turn; going away only lets go of it.
 */
function endHostRequest(request: ActiveHostRequest, reason?: unknown): void {
  if (request.method === 'agent.sessionRun') request.detachController.abort(reason);
  else request.controller.abort(reason);
}

/**
 * A forced cutover stops waiting for dispatched work that missed the drain deadline. Responses
 * still publish, so each child caller gets its terminal outcome (unknown after dispatch for a
 * call) before the root stops.
 */
function abortDispatchedRequests(requests: ReadonlyMap<string, ActiveHostRequest>): void {
  for (const request of requests.values()) {
    if (request.dispatched) request.controller.abort();
  }
}

/**
 * Started-but-not-ended Host requests of one session. Each ends exactly once: when it settles,
 * or when the session tears down, so a dispatch that never settles cannot keep its plugin active.
 */
interface HostRequestActivityLedger {
  /** Reports the request started; the returned end is idempotent. */
  start(method: ChildRequestMethod): () => void;
  /** Ends every request still open (session teardown or retirement). */
  endAll(): void;
}

function createHostRequestActivityLedger(
  activity: MiniAppHostRequestActivity | undefined,
  pluginId: string,
): HostRequestActivityLedger {
  const open = new Set<() => void>();
  return {
    start(method: ChildRequestMethod): () => void {
      if (!activity) return () => undefined;
      activity.requestStarted(pluginId, method);
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        open.delete(end);
        activity.requestEnded(pluginId, method);
      };
      open.add(end);
      return end;
    },
    endAll(): void {
      for (const end of [...open]) end();
    },
  };
}

interface HostSessionFactoryOptions {
  readonly gateway: HostProcessConnectorGateway;
  readonly agentGateway?: MiniAppAgentGateway;
  /** `connector:<provider>` grants, judged at every `list` / `call`. Absent: all allowed. */
  readonly grants?: MiniAppGrants;
  /** Where calls needing a grant not chosen yet wait. Absent: they fail with `APPROVAL_REQUIRED`. */
  readonly grantWaits?: HostGrantWaits;
  readonly toolGateway?: MiniAppToolGateway;
  readonly makeToolRef?: () => string;
  readonly makeInvocationId?: () => string;
  readonly graceTimeoutMs?: number;
  readonly settleTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** Cap for `tool.list`, which discovers every MCP server; calls are bounded by the gateway. */
  readonly mcpToolRequestTimeoutMs?: number;
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
  /** Hears each admitted request frame and its end (the memory manager's `active`). */
  readonly activity?: MiniAppHostRequestActivity;
}

/** Host-side generation-bound session backed only by the ConnectorGateway seam. */
export function createMiniAppHostConnectorSessionFactory(
  options: HostSessionFactoryOptions,
): MiniAppHostConnectorSessionFactory {
  return {
    create(input) {
      options.gateway.registerHostProcess({
        pluginId: input.pluginId,
        processGeneration: input.processGeneration,
      });
      return createHostConnectorSession(options, input);
    },
  };
}

function createHostConnectorSession(
  options: HostSessionFactoryOptions,
  input: Parameters<MiniAppHostConnectorSessionFactory['create']>[0],
): MiniAppHostConnectorSession {
  const requests = new Map<string, ActiveHostRequest>();
  let highestRequestId = 0n;
  let refs = new Map<string, ConnectorToolHandle>();
  let refsByHandle = new Map<ConnectorToolHandle, string>();
  const lifecycle = new HostConnectorSessionLifecycle();
  const connectorSwitches = createConnectorGrantView(options.grants, input);
  let handshakeStarted = false;
  let fatalReported = false;
  let publishResponses = true;
  let retirePromise: Promise<void> | undefined;
  const makeToolRef = options.makeToolRef ?? randomUUID;
  const makeInvocationId = options.makeInvocationId ?? randomUUID;
  const timeouts = hostSessionTimeouts(options);
  const activity = createHostRequestActivityLedger(options.activity, input.pluginId);
  const writer = createHostResponseWriter(
    input.transport,
    () => publishResponses && !lifecycle.isRetired() && input.transport.connected !== false,
  );
  const { agent, tool, releaseBindings } = createHostSessionBindings({
    options,
    input,
    lifecycle,
    makeInvocationId: () => requireInvocationId(makeInvocationId()),
    enqueueResponse: writer.enqueue,
    detachSignalOf: (id) => requests.get(id)?.detachController.signal,
  });
  const detach = bindMiniAppIpcChannel(input.transport, {
    type: 'miniapp:connector',
    maxBytes: REQUEST_MAX_BYTES,
    onMessage(value) {
      if (!handshakeStarted) {
        throw new HostConnectorProtocolError('Host Connector request preceded handshake');
      }
      handleFrame(value);
    },
    onFatal: fail,
  });
  function handleFrame(value: unknown): void {
    const frame = decodeRequest(value);
    if (isCancelMethod(frame.method)) {
      cancelHostRequest(requests, frame.id, highestRequestId);
      return;
    }
    highestRequestId = requireHostRequestAdmission(
      frame.id,
      frame.method,
      highestRequestId,
      requests,
    );
    startHostRequest({
      request: registerActiveHostRequest(requests, frame.id, frame.method, activity),
      frame,
      timeoutMs: requestTimeoutMs(frame, timeouts),
      postResponse: writer.post,
      dispatch,
      fail,
    });
  }

  async function dispatch(
    frame: RequestFrame,
    signal: AbortSignal,
    onWaiting: (waiting: boolean) => void,
  ): Promise<void> {
    const markDispatched = () => markHostRequestDispatched(requests, frame.id);
    if (isAgentMethod(frame.method)) {
      return agent.handle({ ...frame, method: frame.method }, signal, markDispatched, onWaiting);
    }
    if (isToolMethod(frame.method)) {
      return tool.handle({ ...frame, method: frame.method }, signal, markDispatched);
    }
    const gate = lifecycle.gate();
    if (gate !== 'open') {
      await respondError(
        frame.id,
        gate === 'service-restarted' ? serviceRestartedWireError() : unavailableWireError(),
      );
      return;
    }
    if (frame.method === 'connector.list') {
      if (!frame.params || !hasExactKeys(frame.params, [])) throw protocolParamsError();
      await list(frame.id, signal);
      return;
    }
    const callParams = decodeCallParams(frame.params);
    if (!lifecycle.isActive()) {
      await respondError(frame.id, unavailableWireError());
      return;
    }
    await dispatchHostConnectorCall({
      id: frame.id,
      toolRef: callParams.toolRef,
      arguments: callParams.arguments,
      signal,
      refs,
      grants: connectorSwitches,
      grantWaits: options.grantWaits,
      onWaiting,
      gateway: options.gateway,
      identity: input,
      makeInvocationId,
      admissionGate: () => lifecycle.gate(),
      markDispatched,
      enqueueResponse: writer.enqueue,
      respond,
      respondError,
    });
  }

  async function list(id: string, signal: AbortSignal): Promise<void> {
    try {
      const inventory = await listHostConnectorTools({
        gateway: options.gateway,
        session: input,
        signal,
        makeToolRef,
        previousRefs: refsByHandle,
        markDispatched: () => markHostRequestDispatched(requests, id),
      });
      ({ refs, refsByHandle } = inventory);
      const tools = connectorSwitches.visible(inventory.tools);
      await respond(id, { tools, partial: inventory.partial });
    } catch (error) {
      await respondError(id, normalizeGatewayError(error));
    }
  }

  const respond = (id: string, result: unknown) => writer.enqueue({ v: 1, id, ok: true, result });
  const respondError = (id: string, error: WireError) =>
    writer.enqueue({ v: 1, id, ok: false, error });

  /** Calls of this generation still waiting for the user end unanswered, page calls included. */
  const endGrantWaits = () =>
    options.grantWaits?.endGeneration(input.pluginId, input.processGeneration);

  async function retire(): Promise<void> {
    endGrantWaits();
    if (!lifecycle.beginRetirement()) return;
    await drainRetiringRequests(requests, writer, timeouts, () => {
      publishResponses = false;
    });
    lifecycle.markRetired();
    activity.endAll();
    refs.clear();
    refsByHandle.clear();
    detach();
    releaseBindings();
  }

  function teardown(): void {
    endGrantWaits();
    publishResponses = false;
    for (const request of requests.values()) endHostRequest(request);
    refs.clear();
    refsByHandle.clear();
    detach();
    releaseBindings();
    activity.endAll();
  }

  function fail(error: unknown): void {
    if (fatalReported || lifecycle.isRetired()) return;
    fatalReported = true;
    lifecycle.beginRetirement();
    teardown();
    retirePromise ??= retire();
    input.onFatal(
      error instanceof Error ? error : new HostConnectorProtocolError('Host Connector failed'),
    );
  }

  return {
    startHandshake() {
      if (!lifecycle.isRetired()) handshakeStarted = true;
    },
    activate() {
      lifecycle.activate();
      agent.activate();
    },
    beginQuiesce(quiesceInput) {
      return lifecycle.beginQuiesce({
        pending: dispatchedRequestCompletions(requests),
        deadlineMs: quiesceInput.deadlineMs,
        signal: quiesceInput.signal,
        // Agent turns are aborted only once the switch is final: a `busy` or resumed quiesce
        // leaves the old generation running, and its in-flight turns must survive that.
        commit: (forced) => {
          endGrantWaits();
          abortAgentRequests(requests);
          if (forced) abortDispatchedRequests(requests);
          refs.clear();
          refsByHandle.clear();
          releaseBindings();
        },
      });
    },
    retire() {
      retirePromise ??= retire();
      return retirePromise;
    },
    close() {
      teardown();
      retirePromise ??= retire();
      return retirePromise;
    },
  };
}

/** Agent and tool handlers sharing the session's lifecycle, identity and response queue. */
function createHostSessionBindings(binding: {
  readonly options: HostSessionFactoryOptions;
  readonly input: Parameters<MiniAppHostConnectorSessionFactory['create']>[0];
  readonly lifecycle: HostConnectorSessionLifecycle;
  readonly makeInvocationId: () => string;
  readonly enqueueResponse: (value: unknown) => Promise<void>;
  readonly detachSignalOf: (requestId: string) => AbortSignal | undefined;
}) {
  const { options, input, lifecycle, makeInvocationId, enqueueResponse } = binding;
  const releaseGateway = createHostConnectorGatewayRelease(options.gateway, input);
  const agent = createHostAgentSession({
    gateway: options.agentGateway,
    ...(options.grantWaits ? { grantWaits: options.grantWaits } : {}),
    identity: input,
    lifecycle,
    makeInvocationId,
    maxFrameBytes: RESPONSE_MAX_BYTES,
    enqueueResponse,
    detachSignalOf: binding.detachSignalOf,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  const tool = createHostToolSession({
    gateway: options.toolGateway,
    identity: input,
    lifecycle,
    makeInvocationId,
    maxFrameBytes: RESPONSE_MAX_BYTES,
    enqueueResponse,
  });
  return {
    agent,
    tool,
    releaseBindings: () => {
      releaseGateway();
      agent.release();
      tool.release();
    },
  };
}

async function dispatchHostConnectorCall(input: {
  readonly id: string;
  readonly toolRef: string;
  readonly arguments: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly refs: ReadonlyMap<string, ConnectorToolHandle>;
  readonly grants: ConnectorGrantView;
  readonly grantWaits: HostGrantWaits | undefined;
  readonly onWaiting: (waiting: boolean) => void;
  readonly gateway: HostProcessConnectorGateway;
  readonly identity: { readonly pluginId: string; readonly processGeneration: string };
  readonly makeInvocationId: () => string;
  readonly admissionGate: () => 'open' | 'unavailable' | 'service-restarted';
  readonly markDispatched: () => void;
  readonly enqueueResponse: (value: unknown) => Promise<void>;
  readonly respond: (id: string, result: unknown) => Promise<void>;
  readonly respondError: (id: string, error: WireError) => Promise<void>;
}): Promise<void> {
  const handle = input.refs.get(input.toolRef);
  if (!handle) {
    await input.respondError(input.id, staleToolWireError());
    return;
  }
  const refusal = await connectorGrantRefusal(input);
  if (refusal) {
    await input.respondError(input.id, refusal);
    return;
  }
  let invocationId: string | undefined;
  let gatewayPromiseObtained = false;
  try {
    invocationId = requireInvocationId(input.makeInvocationId());
    await input.enqueueResponse({ v: 1, id: input.id, receipt: 'admitted', invocationId });
    const gate = input.admissionGate();
    if (gate !== 'open') {
      await input.respondError(
        input.id,
        gate === 'service-restarted'
          ? serviceRestartedWireError(invocationId)
          : { ...unavailableWireError(), invocationId },
      );
      return;
    }
    const call = beginHostConnectorToolCall({
      gateway: input.gateway,
      handle,
      arguments: input.arguments,
      pluginId: input.identity.pluginId,
      processGeneration: input.identity.processGeneration,
      clientRequestId: input.id,
      invocationId,
      signal: input.signal,
    });
    gatewayPromiseObtained = true;
    input.markDispatched();
    const result = await completeHostConnectorToolCall(call, input.signal, invocationId);
    if (result.isError) {
      await input.respondError(input.id, providerWireError(invocationId));
      return;
    }
    await input.respond(input.id, { invocationId, value: result.value });
  } catch (error) {
    await input.respondError(
      input.id,
      normalizeGatewayError(error, invocationId, gatewayPromiseObtained),
    );
  }
}

function hostSessionTimeouts(options: HostSessionFactoryOptions) {
  return {
    graceMs: Math.max(1, options.graceTimeoutMs ?? 4_000),
    settleMs: Math.max(1, options.settleTimeoutMs ?? 1_000),
    requestMs: Math.max(1, options.requestTimeoutMs ?? 30_000),
    mcpToolMs: Math.max(1, options.mcpToolRequestTimeoutMs ?? 120_000),
  };
}

/**
 * `tool.call` / `tool.request` wait for the user's approval, so the tool gateway bounds each of
 * their phases itself; `tool.list` discovers MCP servers and gets the MCP bound. `agent.run` /
 * `agent.answer` / `agent.observe` have none: the stream owns completion.
 */
function requestTimeoutMs(
  frame: RequestFrame,
  timeouts: ReturnType<typeof hostSessionTimeouts>,
): number | undefined {
  if (isAgentStreamMethod(frame.method)) return undefined;
  if (frame.method === 'tool.call' || frame.method === 'tool.request') return undefined;
  return frame.method === 'tool.list' ? timeouts.mcpToolMs : timeouts.requestMs;
}

interface HostRequestDeadline {
  /** Starts a full period, replacing any running one. */
  start(): void;
  stop(): void;
}

/**
 * Aborts the request once a period passes without it settling. Stopped while the request waits
 * for the user, then started again for a full period: waiting never counts against it.
 */
function createHostRequestDeadline(
  controller: AbortController,
  /** Absent: the request has no deadline. */
  timeoutMs: number | undefined,
): HostRequestDeadline {
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    start() {
      if (timeoutMs === undefined) return;
      stop();
      timer = setTimeout(
        () =>
          controller.abort(
            new HostConnectorRequestTimeoutError('Host Connector request timed out'),
          ),
        timeoutMs,
      );
      timer.unref();
    },
    stop,
  };
}

async function runTimedHostRequest(input: {
  readonly frame: RequestFrame;
  readonly deadline: HostRequestDeadline;
  readonly dispatch: (frame: RequestFrame, signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
  readonly fail: (error: unknown) => void;
  readonly complete: () => void;
}): Promise<void> {
  input.deadline.start();
  try {
    await input.dispatch(input.frame, input.signal);
  } catch (error) {
    input.fail(error);
  } finally {
    input.deadline.stop();
    input.complete();
  }
}

async function listHostConnectorTools(input: {
  readonly gateway: HostProcessConnectorGateway;
  readonly session: {
    readonly pluginId: string;
    readonly processGeneration: string;
    readonly providers: readonly string[];
  };
  readonly signal: AbortSignal;
  readonly makeToolRef: () => string;
  readonly previousRefs: ReadonlyMap<ConnectorToolHandle, string>;
  readonly markDispatched: () => void;
}) {
  const operation = input.gateway.list({
    providerAllowlist: input.session.providers,
    caller: {
      kind: 'host-process',
      pluginId: input.session.pluginId,
      processGeneration: input.session.processGeneration,
    },
    signal: input.signal,
  });
  input.markDispatched();
  const inventory = await raceWithSignal(operation, input.signal);
  const refs = new Map<string, ConnectorToolHandle>();
  const refsByHandle = new Map<ConnectorToolHandle, string>();
  const tools: HostConnectorListedTool[] = [];
  let partial = inventory.partial;
  for (const tool of inventory.tools) {
    try {
      tools.push(
        decodeInventoryTool({
          tool,
          refs,
          refsByHandle,
          previousRefs: input.previousRefs,
          makeToolRef: input.makeToolRef,
        }),
      );
    } catch (error) {
      if (!(error instanceof HostConnectorProtocolError)) throw error;
      partial = true;
    }
  }
  return { tools, refs, refsByHandle, partial };
}

function decodeInventoryTool(input: {
  readonly tool: Awaited<ReturnType<HostProcessConnectorGateway['list']>>['tools'][number];
  readonly refs: Map<string, ConnectorToolHandle>;
  readonly refsByHandle: Map<ConnectorToolHandle, string>;
  readonly previousRefs: ReadonlyMap<ConnectorToolHandle, string>;
  readonly makeToolRef: () => string;
}): HostConnectorListedTool {
  const { tool } = input;
  const inputSchema = parseJson(tool.inputSchemaJson, RESPONSE_MAX_BYTES);
  const outputSchema = tool.outputSchemaJson
    ? parseJson(tool.outputSchemaJson, RESPONSE_MAX_BYTES)
    : undefined;
  const previousRef = input.previousRefs.get(tool.handle);
  const toolRef = previousRef ?? mintToolRef(tool.handle, input.refs, input.makeToolRef);
  if (previousRef && input.refs.has(toolRef)) {
    throw new HostConnectorProtocolError('Host Connector tool reference collided');
  }
  if (previousRef) input.refs.set(toolRef, tool.handle);
  input.refsByHandle.set(tool.handle, toolRef);
  return {
    toolRef: toolRef as HostConnectorToolRef,
    provider: tool.provider,
    name: tool.providerToolName,
    ...(tool.description ? { description: tool.description } : {}),
    inputSchema,
    ...(outputSchema === undefined ? {} : { outputSchema }),
  };
}

function beginHostConnectorToolCall(input: {
  readonly gateway: HostProcessConnectorGateway;
  readonly handle: ConnectorToolHandle;
  readonly arguments: Record<string, unknown>;
  readonly pluginId: string;
  readonly processGeneration: string;
  readonly clientRequestId: string;
  readonly invocationId: string;
  readonly signal: AbortSignal;
}): ReturnType<HostProcessConnectorGateway['call']> {
  return input.gateway.call({
    handle: input.handle,
    arguments: input.arguments,
    caller: {
      kind: 'host-process',
      pluginId: input.pluginId,
      processGeneration: input.processGeneration,
    },
    hostRequest: {
      clientRequestId: input.clientRequestId,
      invocationId: input.invocationId,
    },
    signal: input.signal,
  });
}

async function completeHostConnectorToolCall(
  operation: ReturnType<HostProcessConnectorGateway['call']>,
  signal: AbortSignal,
  invocationId: string,
) {
  const result = await raceWithSignal(operation, signal);
  let value: HostConnectorJson;
  try {
    value = result.isError ? null : parseJson(result.resultJson ?? 'null', RESPONSE_MAX_BYTES);
  } catch {
    throw new ConnectorGatewayError(
      'CONNECTOR_RESULT_INVALID',
      'Connector result was invalid after dispatch',
      'unknown_after_dispatch',
      invocationId,
    );
  }
  return {
    isError: result.isError,
    value,
  };
}

function mintToolRef(
  handle: ConnectorToolHandle,
  target: Map<string, ConnectorToolHandle>,
  makeToolRef: () => string,
): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const ref = makeToolRef();
    if (isBoundedIdentifier(ref) && !target.has(ref)) {
      target.set(ref, handle);
      return ref;
    }
  }
  throw new HostConnectorProtocolError('Host Connector could not mint a tool ref');
}

function cancelHostRequest(
  requests: ReadonlyMap<string, ActiveHostRequest>,
  id: string,
  highestRequestId: bigint,
): void {
  const request = requests.get(id);
  if (request) {
    request.controller.abort(new HostConnectorCancelledError('Request cancelled'));
  } else if (BigInt(id) > highestRequestId) {
    throw new HostConnectorProtocolError('Host Connector cancel id is unknown');
  }
}

function createHostResponseWriter(transport: MiniAppIpcTransport, shouldPublish: () => boolean) {
  let tail = Promise.resolve();
  return {
    enqueue(value: unknown): Promise<void> {
      const operation = writeHostResponse(tail, shouldPublish, transport, value);
      tail = ignoreFailure(operation);
      return operation;
    },
    /**
     * Queues a frame nobody waits for. A failed write goes to `onFailure`, as an awaited
     * response's would: the transport can fail a send without a channel event.
     */
    post(value: unknown, onFailure: (error: unknown) => void): void {
      tail = reportFailure(writeHostResponse(tail, shouldPublish, transport, value), onFailure);
    },
    idle: () => tail,
  };
}

async function writeHostResponse(
  previous: Promise<void>,
  shouldPublish: () => boolean,
  transport: MiniAppIpcTransport,
  value: unknown,
): Promise<void> {
  await previous;
  if (!shouldPublish()) return;
  await sendMiniAppIpcMessage(
    transport,
    encodeMiniAppIpcMessage('miniapp:connector', value, RESPONSE_MAX_BYTES),
  );
}

async function reportFailure(
  operation: Promise<unknown>,
  onFailure: (error: unknown) => void,
): Promise<void> {
  try {
    await operation;
  } catch (error) {
    onFailure(error);
  }
}

async function ignoreFailure(operation: Promise<unknown>): Promise<void> {
  try {
    await operation;
  } catch {
    // The owning state machine reports or intentionally suppresses transport failure.
  }
}

function decodeCallParams(params: Record<string, unknown> | undefined): {
  readonly toolRef: string;
  readonly arguments: Record<string, unknown>;
} {
  if (
    !params ||
    !hasExactKeys(params, ['toolRef', 'arguments']) ||
    !isBoundedIdentifier(params.toolRef) ||
    !isRecord(params.arguments)
  ) {
    throw protocolParamsError();
  }
  return { toolRef: params.toolRef, arguments: params.arguments };
}

function decodeRequest(value: unknown): RequestFrame {
  if (!isRecord(value) || value.v !== 1 || !isRequestId(value.id)) throw protocolParamsError();
  if (isCancelMethod(value.method) && hasExactKeys(value, ['v', 'id', 'method'])) {
    return { id: value.id, method: value.method };
  }
  if (
    !isParamsMethod(value.method) ||
    !hasExactKeys(value, ['v', 'id', 'method', 'params']) ||
    !isRecord(value.params)
  ) {
    throw protocolParamsError();
  }
  return { id: value.id, method: value.method, params: value.params };
}

function isParamsMethod(value: unknown): value is ChildRequestMethod {
  return (
    value === 'connector.list' ||
    value === 'connector.call' ||
    (typeof value === 'string' && (isAgentMethod(value) || isToolMethod(value)))
  );
}

function parseJson(json: string, maxBytes: number): HostConnectorJson {
  if (Buffer.byteLength(json) > maxBytes) {
    throw new HostConnectorProtocolError('Host Connector payload exceeds its frame limit');
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new HostConnectorProtocolError('Host Connector payload is not valid JSON');
  }
  return value as HostConnectorJson;
}

async function settleWithin(operation: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    resolvesTrue(operation),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return result;
}

async function resolvesTrue(operation: Promise<unknown>): Promise<true> {
  await operation;
  return true;
}

function protocolParamsError(): HostConnectorProtocolError {
  return new HostConnectorProtocolError('Host Connector request is invalid');
}

function requireInvocationId(value: unknown): string {
  if (!isBoundedIdentifier(value)) {
    throw new HostConnectorProtocolError('Host Connector invocation id is invalid');
  }
  return value;
}
