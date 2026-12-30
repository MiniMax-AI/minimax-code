import { format } from 'node:util';

import {
  MiniAppAgentError,
  type MiniAppAgentObservedEvent,
  type MiniAppSessionRunEvent,
  type MiniAppAgentRunEvent,
} from '../../agent/contracts.js';

import {
  MINIAPP_TOOL_ERROR_MESSAGES,
  type MiniAppIpcMessage,
  type MiniAppIpcTransport,
} from '../../contracts.js';
import {
  bindMiniAppIpcChannel,
  encodeMiniAppIpcMessage,
  sendMiniAppIpcMessage,
} from '../node-runtime/ipc-transport.js';
import {
  createMiniAppDeprecationReporter,
  type MiniAppDeprecationReporter,
} from './host-connector-deprecation.js';
import {
  agentClientError,
  decodeAgentResult,
  decodeAgentWireError,
  encodeAgentAnswerParams,
  encodeAgentCreateParams,
  encodeAgentObserveParams,
  encodeAgentReplyParams,
  encodeAgentRunParams,
  encodeAgentSessionRunParams,
  type MiniAppAgentClient,
  type MiniAppSessionClient,
} from './agent/agent-codec.js';
import { decodeAgentRunEvent } from './agent/agent-events.js';
import {
  decodeToolResult,
  encodeToolCallParams,
  encodeToolRequestParams,
  type MiniAppToolClient,
  toolClientError,
  toolRequestOutcome,
} from './host-connector-tool.js';
import {
  type HostConnectorDiagnostic,
  type HostConnectorDiagnosticIssue,
  type HostConnectorDisposition,
  HostConnectorError,
  HostConnectorProtocolError,
  type HostConnectorWireError as WireError,
  isSafeHostConnectorDiagnosticConstraint,
  isSafeHostConnectorDiagnosticPath,
} from './host-connector-errors.js';
import {
  type AgentRequestMethod,
  type CancelRequestMethod,
  type ChildRequestMethod,
  hasExactKeys,
  hasHostConnectorRequestCapacity,
  type HostConnectorJson,
  type HostConnectorJsonObject,
  type HostConnectorToolRef,
  isAgentMethod,
  isAgentSessionReadMethod,
  isAgentStreamMethod,
  isBoundedIdentifier,
  isRecord,
  isRequestId,
  isToolMethod,
  REQUEST_MAX_BYTES,
  RESPONSE_MAX_BYTES,
  type ToolRequestMethod,
} from './host-connector-wire.js';

export interface HostConnectorClient {
  list(options?: { readonly signal?: AbortSignal }): Promise<{
    readonly tools: readonly {
      readonly toolRef: HostConnectorToolRef;
      readonly provider: string;
      readonly name: string;
      readonly description?: string;
      readonly inputSchema: HostConnectorJson;
      readonly outputSchema?: HostConnectorJson;
    }[];
    readonly partial: boolean;
  }>;
  call(
    toolRef: HostConnectorToolRef,
    arguments_: HostConnectorJsonObject,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly invocationId: string; readonly value: HostConnectorJson }>;
}

/** Where a streaming `agent.*` request delivers its events; an observer's are decoded as such. */
type AgentEventSink =
  | { readonly observed: false; readonly onEvent: (event: MiniAppAgentRunEvent) => void }
  | { readonly observed: true; readonly onEvent: (event: MiniAppAgentObservedEvent) => void }
  | {
      readonly observed: 'session-run';
      readonly onEvent: (event: MiniAppSessionRunEvent) => void;
    };

interface PendingChildRequest {
  readonly method: ChildRequestMethod;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly events?: AgentEventSink;
  /** Once aborted, events still arriving before the Host settles are consumed but not delivered. */
  readonly signal?: AbortSignal;
  written: boolean;
  /** The Host said it waits for the user's grant; it no longer counts against its lane. */
  waiting: boolean;
  invocationId?: string;
  abortCleanup?: () => void;
}

export interface MiniAppHostConnectorRuntimeClient {
  readonly client: HostConnectorClient;
  readonly agent: MiniAppAgentClient;
  readonly session: MiniAppSessionClient;
  readonly tool: MiniAppToolClient;
  close(): void;
}

/** Child-side implementation injected into `start(context)`. */
export function createMiniAppHostConnectorRuntimeClient(options: {
  readonly transport: MiniAppIpcTransport;
  readonly onFatal?: (error: Error) => void;
  /**
   * Reports the deprecated `context.agent` names the module calls; the runner shares one reporter
   * across every client so each id is heard once per process. Absent, nothing is reported.
   */
  readonly deprecation?: MiniAppDeprecationReporter;
}): MiniAppHostConnectorRuntimeClient {
  const pending = new Map<string, PendingChildRequest>();
  let nextRequestId = 1n;
  let closed = false;
  let writeTail = Promise.resolve();

  const detach = bindMiniAppIpcChannel(options.transport, {
    type: 'miniapp:connector',
    maxBytes: RESPONSE_MAX_BYTES,
    onMessage: handleResponse,
    onFatal: fatal,
  });

  function fatal(error: unknown): void {
    if (closed) return;
    closed = true;
    const normalized =
      error instanceof Error ? error : new HostConnectorProtocolError('Host Connector failed');
    for (const [id, entry] of pending) {
      entry.abortCleanup?.();
      entry.reject(familyOf(entry.method).disconnected(entry, id));
    }
    pending.clear();
    detach();
    options.onFatal?.(normalized);
  }

  function handleResponse(value: unknown): void {
    if (!isRecord(value) || value.v !== 1 || !isRequestId(value.id)) {
      throw new HostConnectorProtocolError('Host Connector response envelope is invalid');
    }
    const entry = pending.get(value.id);
    if (!entry) throw new HostConnectorProtocolError('Host Connector response id is unknown');
    if (value.receipt === 'admitted') {
      recordAdmissionReceipt(value, entry);
      return;
    }
    if (value.receipt === 'waiting') {
      recordWaitingReceipt(value, entry);
      return;
    }
    if ('event' in value) {
      deliverAgentEvent(value, entry);
      return;
    }
    const outcome = decodeChildOutcome(entry, value);
    settle(value.id, entry, outcome.error, outcome.result);
  }

  function settle(id: string, entry: PendingChildRequest, error?: Error, result?: unknown): void {
    pending.delete(id);
    entry.abortCleanup?.();
    if (error) entry.reject(error);
    else entry.resolve(result);
  }

  function send(
    method: ChildRequestMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    events?: AgentEventSink,
  ): Promise<unknown> {
    if (closed) return Promise.reject(familyOf(method).unavailable(false));
    if (signal?.aborted) return Promise.reject(familyOf(method).cancelled());
    if (!hasHostConnectorRequestCapacity(method, pending.values())) {
      return Promise.reject(
        method === 'agent.observe'
          ? new MiniAppAgentError('BUSY', 'Mini App Agent is busy', true, 'observer_limit')
          : familyOf(method).unavailable(true),
      );
    }
    const id = allocateRequestId();
    let frame: MiniAppIpcMessage;
    try {
      frame = encodeMiniAppIpcMessage(
        'miniapp:connector',
        { v: 1, id, method, params },
        REQUEST_MAX_BYTES,
      );
    } catch {
      return Promise.reject(familyOf(method).invalidArguments(method));
    }
    return new Promise((resolve, reject) => {
      const entry: PendingChildRequest = {
        method,
        resolve,
        reject,
        written: false,
        waiting: false,
        ...(events ? { events } : {}),
        ...(signal ? { signal } : {}),
      };
      pending.set(id, entry);
      const onAbort = () => {
        if (!entry.written) {
          settle(id, entry, familyOf(method).cancelled());
          return;
        }
        enqueueWrite(async () => {
          if (pending.has(id)) {
            await sendMiniAppIpcMessage(
              options.transport,
              encodeMiniAppIpcMessage(
                'miniapp:connector',
                { v: 1, id, method: familyOf(method).cancelMethod },
                REQUEST_MAX_BYTES,
              ),
            );
          }
        });
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        entry.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }
      enqueueWrite(async () => {
        if (!pending.has(id)) return;
        await sendMiniAppIpcMessage(options.transport, frame, () => {
          entry.written = true;
        });
        if (signal?.aborted) onAbort();
      });
    });
  }

  function enqueueWrite(operation: () => Promise<void>): void {
    writeTail = runChildWrite(writeTail, operation, fatal);
  }

  function allocateRequestId(): string {
    if (nextRequestId > 18_446_744_073_709_551_615n) {
      throw new HostConnectorProtocolError('Host Connector request ids exhausted');
    }
    const value = nextRequestId.toString();
    nextRequestId += 1n;
    return value;
  }

  const client: HostConnectorClient = Object.freeze({
    async list(callOptions?: Parameters<HostConnectorClient['list']>[0]) {
      return (await send('connector.list', {}, callOptions?.signal)) as Awaited<
        ReturnType<HostConnectorClient['list']>
      >;
    },
    async call(
      toolRef: HostConnectorToolRef,
      arguments_: HostConnectorJsonObject,
      callOptions?: Parameters<HostConnectorClient['call']>[2],
    ) {
      if (!isBoundedIdentifier(toolRef) || !isRecord(arguments_)) {
        throw invalidArgumentsError();
      }
      return (await send(
        'connector.call',
        { toolRef, arguments: arguments_ },
        callOptions?.signal,
      )) as Awaited<ReturnType<HostConnectorClient['call']>>;
    },
  });

  const { agent, session } = createChildAgentClients(
    send,
    options.deprecation ?? createMiniAppDeprecationReporter(undefined),
  );
  const tool = createToolClient(send);

  return {
    client,
    agent,
    session,
    tool,
    close() {
      fatal(new HostConnectorProtocolError('Host Connector client closed'));
    },
  };
}

type ChildSend = (
  method: ChildRequestMethod,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  events?: AgentEventSink,
) => Promise<unknown>;

/** Child-side `context.agent` and `context.session` over one connector channel's `send`. */
function createChildAgentClients(
  send: ChildSend,
  deprecation: MiniAppDeprecationReporter,
): { readonly agent: MiniAppAgentClient; readonly session: MiniAppSessionClient } {
  type AgentTurnOptions = Parameters<MiniAppAgentClient['run']>[1];
  type AgentTurnResult = Awaited<ReturnType<MiniAppAgentClient['run']>>;
  const deprecated = deprecation.once.bind(deprecation);

  async function sendAgentTurn(
    method: 'agent.run' | 'agent.answer',
    params: Record<string, unknown>,
    turnOptions: AgentTurnOptions,
  ): Promise<AgentTurnResult> {
    const onEvent = typeof turnOptions?.onEvent === 'function' ? turnOptions.onEvent : undefined;
    // Without `observe` the Host runs the turn with no listener, so its approvals are denied.
    const wireParams = onEvent ? { ...params, observe: true } : params;
    return (await send(
      method,
      wireParams,
      turnOptions?.signal,
      onEvent ? { observed: false, onEvent } : undefined,
    )) as AgentTurnResult;
  }

  async function listAgents() {
    return (await send('agent.agents', {})) as Awaited<ReturnType<MiniAppAgentClient['list']>>;
  }

  const session: MiniAppSessionClient = Object.freeze({
    async run(
      input: Parameters<MiniAppSessionClient['run']>[0],
      runOptions?: Parameters<MiniAppSessionClient['run']>[1],
    ) {
      const params = encodeAgentSessionRunParams(input);
      const onEvent = typeof runOptions?.onEvent === 'function' ? runOptions.onEvent : undefined;
      return (await send(
        'agent.sessionRun',
        onEvent ? { ...params, observe: true } : params,
        runOptions?.signal,
        onEvent ? { observed: 'session-run', onEvent } : undefined,
      )) as Awaited<ReturnType<MiniAppSessionClient['run']>>;
    },
    async list() {
      return (await send('agent.sessions', {})) as Awaited<
        ReturnType<MiniAppSessionClient['list']>
      >;
    },
    async get(sessionId: string) {
      if (!isBoundedIdentifier(sessionId)) throw agentClientError('INVALID_ARGUMENTS');
      return (await send('agent.session', { sessionId })) as Awaited<
        ReturnType<MiniAppSessionClient['get']>
      >;
    },
    async observe(target: unknown, observeOptions: unknown) {
      const params = encodeAgentObserveParams(target, observeOptions);
      const { onEvent, signal } = observeOptions as Parameters<MiniAppSessionClient['observe']>[1];
      return endObservation(
        send('agent.observe', params, signal, { observed: true, onEvent }),
        signal,
      );
    },
  });

  const agent: MiniAppAgentClient = Object.freeze({
    async run(input: Parameters<MiniAppAgentClient['run']>[0], runOptions?: AgentTurnOptions) {
      return sendAgentTurn('agent.run', encodeAgentRunParams(input), runOptions);
    },
    async reply(input: Parameters<MiniAppAgentClient['reply']>[0]) {
      await send('agent.reply', encodeAgentReplyParams(input));
    },
    async answer(
      input: Parameters<MiniAppAgentClient['answer']>[0],
      answerOptions?: AgentTurnOptions,
    ) {
      return sendAgentTurn('agent.answer', encodeAgentAnswerParams(input), answerOptions);
    },
    async models() {
      return (await send('agent.models', {})) as Awaited<ReturnType<MiniAppAgentClient['models']>>;
    },
    list: listAgents,
    agents: deprecated('MINIAPP-DEP-001', listAgents),
    async create(input?: Parameters<MiniAppAgentClient['create']>[0]) {
      return (await send('agent.create', encodeAgentCreateParams(input))) as Awaited<
        ReturnType<MiniAppAgentClient['create']>
      >;
    },
    observe: deprecated('MINIAPP-DEP-004', session.observe),
    sessions: deprecated('MINIAPP-DEP-002', session.list),
    session: deprecated('MINIAPP-DEP-003', session.get),
  });
  return { agent, session };
}

/** A subscription the author cancelled ended normally, even if it never reached the Host. */
async function endObservation(
  sending: Promise<unknown>,
  cancelled: AbortSignal | undefined,
): Promise<void> {
  try {
    await sending;
  } catch (error) {
    if (
      cancelled?.aborted &&
      error instanceof MiniAppAgentError &&
      error.code === 'REQUEST_CANCELLED'
    ) {
      return;
    }
    throw error;
  }
}

function createToolClient(
  send: (
    method: ToolRequestMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>,
): MiniAppToolClient {
  type ToolList = Awaited<ReturnType<MiniAppToolClient['list']>>;
  type ToolCall = Awaited<ReturnType<MiniAppToolClient['call']>>;
  return Object.freeze({
    async list(listOptions?: Parameters<MiniAppToolClient['list']>[0]) {
      return (await send('tool.list', {}, listOptions?.signal)) as ToolList;
    },
    async call(
      name: string,
      arguments_: HostConnectorJsonObject,
      callOptions?: Parameters<MiniAppToolClient['call']>[2],
    ) {
      const params = encodeToolCallParams(name, arguments_);
      return (await send('tool.call', params, callOptions?.signal)) as ToolCall;
    },
    async request(names: readonly string[], requestOptions?: { readonly signal?: AbortSignal }) {
      const params = encodeToolRequestParams(names);
      return toolRequestOutcome(await send('tool.request', params, requestOptions?.signal));
    },
  });
}

async function runChildWrite(
  previous: Promise<void>,
  operation: () => Promise<void>,
  fatal: (error: unknown) => void,
): Promise<void> {
  try {
    await previous;
    await operation();
  } catch (error) {
    fatal(error);
  }
}

function decodeChildOutcome(
  entry: PendingChildRequest,
  value: Record<string, unknown>,
): { readonly error?: Error; readonly result?: unknown } {
  const success = value.ok === true;
  const keys = success ? ['v', 'id', 'ok', 'result'] : ['v', 'id', 'ok', 'error'];
  if (!hasExactKeys(value, keys)) {
    throw new HostConnectorProtocolError('Host Connector response shape is invalid');
  }
  const family = familyOf(entry.method);
  if (success) {
    const result = family.decodeResult(entry.method, value.result);
    assertInvocationIdentity(entry, result);
    return { result };
  }
  const error = family.decodeError(value.error);
  assertInvocationIdentity(entry, error);
  return { error };
}

function deliverAgentEvent(value: Record<string, unknown>, entry: PendingChildRequest): void {
  if (!hasExactKeys(value, ['v', 'id', 'event'])) {
    throw new HostConnectorProtocolError('Host Connector notification shape is invalid');
  }
  if (!isAgentStreamMethod(entry.method)) return;
  // Decoded before the handler runs: a malformed frame is a protocol error, a handler failure not.
  const deliver = agentEventDelivery(entry, value.event);
  if (entry.signal?.aborted) return;
  try {
    deliver?.();
  } catch (error) {
    // A Mini App callback failure must not tear down the shared connector channel or end the
    // run, but the author still needs to see it; child stderr is collected into runtime logs.
    reportAgentEventHandlerError(error);
  }
}

function agentEventDelivery(entry: PendingChildRequest, event: unknown): (() => void) | undefined {
  if (entry.method === 'agent.observe') {
    return observedEventDelivery(decodeAgentRunEvent(event, 'observed'), entry.events);
  }
  if (entry.method === 'agent.sessionRun') {
    return sessionRunEventDelivery(decodeAgentRunEvent(event, 'session-run'), entry.events);
  }
  return runEventDelivery(decodeAgentRunEvent(event), entry.events);
}

function runEventDelivery(
  event: MiniAppAgentRunEvent | undefined,
  events: AgentEventSink | undefined,
): (() => void) | undefined {
  return event && events?.observed === false ? () => events.onEvent(event) : undefined;
}

function sessionRunEventDelivery(
  event: MiniAppSessionRunEvent | undefined,
  events: AgentEventSink | undefined,
): (() => void) | undefined {
  return event && events?.observed === 'session-run' ? () => events.onEvent(event) : undefined;
}

function observedEventDelivery(
  event: MiniAppAgentObservedEvent | undefined,
  events: AgentEventSink | undefined,
): (() => void) | undefined {
  return event && events?.observed === true ? () => events.onEvent(event) : undefined;
}

function reportAgentEventHandlerError(error: unknown): void {
  try {
    process.stderr.write(`${format('[miniapp] agent onEvent handler threw', error)}\n`);
  } catch {
    // Diagnostics are best-effort; a broken stderr must not fail the run either.
  }
}

function decodeConnectorResult(method: ChildRequestMethod, value: unknown): unknown {
  if (!isRecord(value)) throw new HostConnectorProtocolError('Host Connector result is invalid');
  if (method === 'connector.list') {
    if (
      !hasExactKeys(value, ['tools', 'partial']) ||
      !Array.isArray(value.tools) ||
      typeof value.partial !== 'boolean'
    ) {
      throw new HostConnectorProtocolError('Host Connector inventory is invalid');
    }
    return value;
  }
  if (!hasExactKeys(value, ['invocationId', 'value']) || !isBoundedIdentifier(value.invocationId)) {
    throw new HostConnectorProtocolError('Host Connector call result is invalid');
  }
  return value;
}

function decodeWireError(value: unknown): HostConnectorError {
  if (!isWireErrorEnvelope(value)) {
    throw new HostConnectorProtocolError('Host Connector error is invalid');
  }
  const diagnostic = 'diagnostic' in value ? decodeWireDiagnostic(value.diagnostic) : undefined;
  if ((value.code === 'INVALID_ARGUMENTS' || diagnostic) && !isInvalidArgumentsWireError(value)) {
    throw new HostConnectorProtocolError('Host Connector error is invalid');
  }
  return new HostConnectorError(
    value.code,
    value.message,
    value.disposition as HostConnectorDisposition,
    {
      retryable: value.retryable,
      ...(typeof value.invocationId === 'string' ? { invocationId: value.invocationId } : {}),
      ...(diagnostic ? { diagnostic } : {}),
    },
  );
}

function isWireErrorEnvelope(value: unknown): value is Record<string, unknown> & WireError {
  if (!isRecord(value)) return false;
  return (
    hasExactKeys(value, [
      'code',
      'message',
      'disposition',
      'retryable',
      ...('invocationId' in value ? ['invocationId'] : []),
      ...('diagnostic' in value ? ['diagnostic'] : []),
    ]) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    isHostConnectorDisposition(value.disposition) &&
    typeof value.retryable === 'boolean' &&
    (!('invocationId' in value) || isBoundedIdentifier(value.invocationId))
  );
}

function isHostConnectorDisposition(value: unknown): value is HostConnectorDisposition {
  return ['not_dispatched', 'provider_reported', 'unknown_after_dispatch'].includes(String(value));
}

function isInvalidArgumentsWireError(value: WireError): boolean {
  return (
    value.code === 'INVALID_ARGUMENTS' &&
    (value.message === 'Connector arguments are invalid' ||
      value.message === MINIAPP_TOOL_ERROR_MESSAGES.INVALID_ARGUMENTS) &&
    value.disposition === 'not_dispatched' &&
    !value.retryable
  );
}

function decodeWireDiagnostic(value: unknown): HostConnectorDiagnostic {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['issues']) ||
    !Array.isArray(value.issues) ||
    value.issues.length === 0 ||
    value.issues.length > 4
  ) {
    throw new HostConnectorProtocolError('Host Connector error diagnostic is invalid');
  }
  return { issues: value.issues.map(decodeWireDiagnosticIssue) };
}

function decodeWireDiagnosticIssue(value: unknown): HostConnectorDiagnosticIssue {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['path', 'constraint', ...('limit' in value ? ['limit'] : [])]) ||
    !isSafeHostConnectorDiagnosticPath(value.path) ||
    !isSafeHostConnectorDiagnosticConstraint(value.constraint) ||
    ('limit' in value && (typeof value.limit !== 'number' || !Number.isFinite(value.limit)))
  ) {
    throw new HostConnectorProtocolError('Host Connector error diagnostic is invalid');
  }
  return {
    path: value.path,
    constraint: value.constraint,
    ...('limit' in value ? { limit: value.limit as number } : {}),
  };
}

function recordAdmissionReceipt(value: Record<string, unknown>, entry: PendingChildRequest): void {
  if (
    !familyOf(entry.method).receiptMethods.has(entry.method) ||
    entry.invocationId ||
    !hasExactKeys(value, ['v', 'id', 'receipt', 'invocationId']) ||
    !isBoundedIdentifier(value.invocationId)
  ) {
    throw new HostConnectorProtocolError('Host Connector admission receipt is invalid');
  }
  entry.invocationId = value.invocationId;
}

/** At most one per request; afterwards the request no longer counts against its lane. */
function recordWaitingReceipt(value: Record<string, unknown>, entry: PendingChildRequest): void {
  if (entry.waiting || !hasExactKeys(value, ['v', 'id', 'receipt'])) {
    throw new HostConnectorProtocolError('Host Connector waiting receipt is invalid');
  }
  entry.waiting = true;
}

function assertInvocationIdentity(entry: PendingChildRequest, value: unknown): void {
  const family = familyOf(entry.method);
  if (!family.pinsInvocation || !family.receiptMethods.has(entry.method)) return;
  let actual: string | undefined;
  if (value instanceof HostConnectorError) actual = value.invocationId;
  else if (isRecord(value) && typeof value.invocationId === 'string') {
    actual = value.invocationId;
  }
  if (entry.invocationId === actual) return;
  throw new HostConnectorProtocolError('Host Connector invocation identity is invalid');
}

/** Everything the child treats differently per method family, kept in one place. */
interface ChildMethodFamily {
  readonly cancelMethod: CancelRequestMethod;
  /** Methods the Host admits with a receipt carrying an invocation id. */
  readonly receiptMethods: ReadonlySet<ChildRequestMethod>;
  /** Results and errors of receipt methods must echo the admitted invocation id. */
  readonly pinsInvocation: boolean;
  decodeResult(method: ChildRequestMethod, value: unknown): unknown;
  decodeError(value: unknown): Error;
  unavailable(retryable: boolean): Error;
  cancelled(): Error;
  invalidArguments(method: ChildRequestMethod): Error;
  /** The channel ended while the request was pending. */
  disconnected(request: PendingChildRequest, id: string): Error;
}

const CONNECTOR_FAMILY: ChildMethodFamily = {
  cancelMethod: 'connector.cancel',
  receiptMethods: new Set(['connector.call']),
  pinsInvocation: true,
  decodeResult: decodeConnectorResult,
  decodeError: decodeWireError,
  unavailable: (retryable) => unavailableError(retryable),
  cancelled: cancelledError,
  invalidArguments: (method) =>
    method === 'connector.call'
      ? invalidArgumentsError()
      : new HostConnectorProtocolError('Host Connector list request is invalid'),
  disconnected: (request, id) =>
    request.method === 'connector.call' && request.written
      ? new HostConnectorError(
          'CONNECTOR_OUTCOME_UNKNOWN',
          'Host Connector transport ended after dispatch became possible',
          'unknown_after_dispatch',
          { retryable: false, invocationId: request.invocationId ?? id },
        )
      : unavailableError(true),
};

const AGENT_FAMILY: ChildMethodFamily = {
  cancelMethod: 'agent.cancel',
  receiptMethods: new Set(['agent.run', 'agent.answer', 'agent.sessionRun']),
  pinsInvocation: false,
  decodeResult: (method, value) => decodeAgentResult(method as AgentRequestMethod, value),
  decodeError: decodeAgentWireError,
  unavailable: (retryable) => agentClientError('AGENT_UNAVAILABLE', retryable),
  cancelled: () => agentClientError('REQUEST_CANCELLED'),
  invalidArguments: () => agentClientError('INVALID_ARGUMENTS'),
  // Reads and observers change nothing, so losing them is never an unknown outcome.
  disconnected: (request) =>
    request.written && !isAgentSessionReadMethod(request.method)
      ? agentClientError('AGENT_OUTCOME_UNKNOWN')
      : agentClientError('AGENT_UNAVAILABLE', true),
};

const TOOL_FAMILY: ChildMethodFamily = {
  cancelMethod: 'tool.cancel',
  receiptMethods: new Set(['tool.call']),
  pinsInvocation: true,
  decodeResult: (method, value) => decodeToolResult(method as ToolRequestMethod, value),
  decodeError: decodeWireError,
  unavailable: (retryable) => toolClientError('TOOL_UNAVAILABLE', { retryable }),
  cancelled: () => toolClientError('REQUEST_CANCELLED'),
  invalidArguments: (method) =>
    method === 'tool.list'
      ? new HostConnectorProtocolError('Host Connector list request is invalid')
      : toolClientError('INVALID_ARGUMENTS'),
  disconnected: (request, id) =>
    request.method === 'tool.call' && request.written
      ? toolClientError('TOOL_OUTCOME_UNKNOWN', {
          disposition: 'unknown_after_dispatch',
          invocationId: request.invocationId ?? id,
        })
      : toolClientError('TOOL_UNAVAILABLE', { retryable: true }),
};

function familyOf(method: ChildRequestMethod): ChildMethodFamily {
  if (isAgentMethod(method)) return AGENT_FAMILY;
  return isToolMethod(method) ? TOOL_FAMILY : CONNECTOR_FAMILY;
}

function unavailableError(retryable = false): HostConnectorError {
  return new HostConnectorError(
    'CONNECTOR_UNAVAILABLE',
    'Host Connector is unavailable',
    'not_dispatched',
    { retryable },
  );
}

function cancelledError(): HostConnectorError {
  return new HostConnectorError(
    'REQUEST_CANCELLED',
    'Host Connector request was cancelled',
    'not_dispatched',
    { retryable: false },
  );
}

function invalidArgumentsError(): HostConnectorError {
  return new HostConnectorError(
    'INVALID_ARGUMENTS',
    'Host Connector arguments must fit one JSON frame',
    'not_dispatched',
    { retryable: false },
  );
}
