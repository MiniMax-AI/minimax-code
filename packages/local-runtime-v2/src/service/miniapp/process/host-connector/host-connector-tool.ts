import { miniAppPermissionVerdict } from '@mavis/shared/miniapp-surface';

import { ConnectorGatewayError } from '../../../host-connector-system/index.js';
import {
  MINIAPP_TOOL_ERROR_MESSAGES,
  type MiniAppListedTool,
  type MiniAppToolCallResult,
  MiniAppToolError,
  type MiniAppToolErrorCode,
  type MiniAppToolGateway,
  type MiniAppToolPolicy,
  type MiniAppToolRuleVerdict,
  type MiniAppToolSession,
  MINIAPP_TOOL_REQUEST_MAX_NAMES,
} from '../../contracts.js';
import { raceWithSignal } from './host-connector-abort.js';
import {
  HostConnectorCancelledError,
  HostConnectorError,
  HostConnectorProtocolError,
  HostConnectorRequestTimeoutError,
  type HostConnectorWireError,
  normalizeGatewayError,
  serviceRestartedWireError,
} from './host-connector-errors.js';
import {
  hasExactKeys,
  type HostConnectorJsonObject,
  isBoundedIdentifier,
  isMiniAppToolNameWithinLimit,
  isRecord,
  type ToolRequestMethod,
} from './host-connector-wire.js';

/** Child-side `context.tool`; mirrors `MiniAppToolClient` in the authoring API. */
export interface MiniAppToolClient {
  list(options?: { readonly signal?: AbortSignal }): Promise<{
    readonly tools: readonly MiniAppListedTool[];
    readonly partial: boolean;
  }>;
  call(
    name: string,
    arguments_: HostConnectorJsonObject,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly invocationId: string } & MiniAppToolCallResult>;
  /** Rejects with `TOOL_APPROVAL_REQUIRED` (carrying `permissions`) when nobody can be asked. */
  request(
    names: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<Readonly<Record<string, MiniAppToolRuleVerdict>>>;
}

function toolWireError(
  code: MiniAppToolErrorCode,
  options: {
    readonly disposition?: HostConnectorWireError['disposition'];
    readonly retryable?: boolean;
    readonly invocationId?: string;
  } = {},
): HostConnectorWireError {
  return {
    code,
    message: MINIAPP_TOOL_ERROR_MESSAGES[code],
    disposition: options.disposition ?? 'not_dispatched',
    retryable: options.retryable ?? false,
    ...(options.invocationId ? { invocationId: options.invocationId } : {}),
  };
}

/** Child side: the same fixed shapes the Host would send, raised locally. */
export function toolClientError(
  code: MiniAppToolErrorCode,
  options: Parameters<typeof toolWireError>[1] = {},
): HostConnectorError {
  const wire = toolWireError(code, options);
  return new HostConnectorError(wire.code, wire.message, wire.disposition, {
    retryable: wire.retryable,
    ...(wire.invocationId ? { invocationId: wire.invocationId } : {}),
  });
}

export function encodeToolRequestParams(names: unknown): Record<string, unknown> {
  if (!isRequestNames(names)) throw toolClientError('INVALID_ARGUMENTS');
  return { names: [...names] };
}

/** Child side: `approvalRequired` becomes the documented error, carrying the current state. */
export function toolRequestOutcome(
  value: unknown,
): Readonly<Record<string, MiniAppToolRuleVerdict>> {
  const result = value as {
    readonly permissions: Readonly<Record<string, MiniAppToolRuleVerdict>>;
    readonly approvalRequired: boolean;
  };
  if (!result.approvalRequired) return result.permissions;
  throw Object.assign(toolClientError('TOOL_APPROVAL_REQUIRED'), {
    permissions: result.permissions,
  });
}

function isRequestNames(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MINIAPP_TOOL_REQUEST_MAX_NAMES &&
    new Set(value).size === value.length &&
    value.every(isMiniAppToolNameWithinLimit)
  );
}

const TOOL_VERDICTS: ReadonlySet<unknown> = new Set(['allow', 'ask', 'deny']);

function isToolRequestResult(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['permissions', 'approvalRequired']) &&
    typeof value.approvalRequired === 'boolean' &&
    isRecord(value.permissions) &&
    Object.values(value.permissions).every((verdict) => TOOL_VERDICTS.has(verdict))
  );
}

export function encodeToolCallParams(name: unknown, arguments_: unknown): Record<string, unknown> {
  if (!isMiniAppToolNameWithinLimit(name) || !isRecord(arguments_)) {
    throw toolClientError('INVALID_ARGUMENTS');
  }
  return { name, arguments: arguments_ };
}

/** Child side: shape check of a `tool.*` result; anything else is a protocol error. */
export function decodeToolResult(method: ToolRequestMethod, value: unknown): unknown {
  if (method === 'tool.request') {
    if (isToolRequestResult(value)) return value;
  } else if (method === 'tool.list') {
    if (
      isRecord(value) &&
      hasExactKeys(value, ['tools', 'partial']) &&
      Array.isArray(value.tools) &&
      value.tools.every(isListedTool) &&
      typeof value.partial === 'boolean'
    ) {
      return value;
    }
  } else if (isToolCallResult(value)) {
    return value;
  }
  throw new HostConnectorProtocolError('Mini App tool result is invalid');
}

const TOOL_OWNER_KEY: Readonly<Record<string, string>> = { connector: 'provider', mcp: 'server' };

function toolOwnerKey(value: Record<string, unknown>): string | undefined {
  if (typeof value.kind !== 'string' || !Object.hasOwn(TOOL_OWNER_KEY, value.kind))
    return undefined;
  const owner = TOOL_OWNER_KEY[value.kind];
  return owner && typeof value[owner] === 'string' ? owner : undefined;
}

function isListedTool(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const owner = toolOwnerKey(value);
  if (owner === undefined) return false;
  return (
    isMiniAppToolNameWithinLimit(value.name) &&
    typeof value.tool === 'string' &&
    TOOL_VERDICTS.has(value.permission) &&
    hasOptionalString(value, 'description') &&
    hasExactKeys(value, [
      'name',
      'kind',
      owner,
      'tool',
      'inputSchema',
      'permission',
      ...('description' in value ? ['description'] : []),
    ])
  );
}

function hasOptionalString(value: Record<string, unknown>, key: string): boolean {
  return !(key in value) || typeof value[key] === 'string';
}

function isToolCallResult(value: unknown): boolean {
  if (!isRecord(value) || !isBoundedIdentifier(value.invocationId)) return false;
  if (value.kind === 'connector') return hasExactKeys(value, ['invocationId', 'kind', 'value']);
  return (
    value.kind === 'mcp' &&
    hasExactKeys(value, [
      'invocationId',
      'kind',
      'isError',
      'content',
      ...('structuredContent' in value ? ['structuredContent'] : []),
    ]) &&
    typeof value.isError === 'boolean' &&
    Array.isArray(value.content) &&
    (!('structuredContent' in value) || isRecord(value.structuredContent))
  );
}

/** Raised by the dispatch hook when the generation stopped admitting new work. */
class ToolDispatchGateClosedError extends Error {
  override readonly name = 'ToolDispatchGateClosedError';

  constructor(readonly gate: 'unavailable' | 'service-restarted') {
    super('Mini App tool dispatch gate is closed');
  }
}

interface HostToolSessionInput {
  readonly gateway: MiniAppToolGateway | undefined;
  readonly identity: {
    readonly pluginId: string;
    readonly processGeneration: string;
    readonly toolPolicy?: MiniAppToolPolicy;
  };
  readonly lifecycle: {
    gate(): 'open' | 'unavailable' | 'service-restarted';
    isActive(): boolean;
  };
  readonly makeInvocationId: () => string;
  readonly maxFrameBytes: number;
  readonly enqueueResponse: (value: unknown) => Promise<void>;
}

interface ToolFrame {
  readonly id: string;
  readonly method: ToolRequestMethod;
  readonly params?: Record<string, unknown>;
}

/**
 * Host-side `tool.*` handling for one generation-bound connector session. `tool.call` follows the
 * `connector.call` lifecycle: refused before a receipt, admitted with an invocation id, drained by
 * a quiesce once dispatched, and never retried.
 */
export function createHostToolSession(input: HostToolSessionInput) {
  const { identity, lifecycle } = input;
  const granted = identity.toolPolicy?.kind === 'allowlist';
  let session: MiniAppToolSession | undefined =
    input.gateway && granted
      ? input.gateway.open({
          caller: { pluginId: identity.pluginId, processGeneration: identity.processGeneration },
        })
      : undefined;
  const respondError = (id: string, error: HostConnectorWireError) =>
    input.enqueueResponse({ v: 1, id, ok: false, error });
  const gateError = (invocationId?: string): HostConnectorWireError | undefined => {
    const gate = lifecycle.gate();
    if (gate === 'service-restarted') return serviceRestartedWireError(invocationId);
    return gate === 'open' ? undefined : toolWireError('TOOL_UNAVAILABLE', { invocationId });
  };

  async function list(
    frame: ToolFrame,
    active: MiniAppToolSession,
    signal: AbortSignal,
    markDispatched: () => void,
  ) {
    if (!frame.params || !hasExactKeys(frame.params, [])) throw protocolParamsError();
    const refusal = gateError();
    if (refusal) return respondError(frame.id, refusal);
    let dispatched = false;
    try {
      const inventory = await raceWithSignal(
        active.list({
          signal,
          onDispatch: () => {
            dispatched = true;
            markDispatched();
          },
        }),
        signal,
      );
      return await respondBounded(frame.id, inventory, toolWireError('TOOL_RESULT_TOO_LARGE'));
    } catch (error) {
      return respondError(frame.id, hostToolWireError(error, signal, undefined, dispatched));
    }
  }

  async function call(
    frame: { readonly id: string; readonly params: ToolCallParams },
    active: MiniAppToolSession,
    signal: AbortSignal,
    markDispatched: () => void,
  ) {
    const refusal =
      gateError() ?? (lifecycle.isActive() ? undefined : toolWireError('TOOL_UNAVAILABLE'));
    if (refusal) return respondError(frame.id, refusal);
    const { params } = frame;
    const denied = active.admit(params.name);
    if (denied) return respondError(frame.id, projectToolError(denied));
    const invocationId = input.makeInvocationId();
    await input.enqueueResponse({ v: 1, id: frame.id, receipt: 'admitted', invocationId });
    const closed = gateError(invocationId);
    if (closed) return respondError(frame.id, closed);
    let dispatched = false;
    try {
      const result = await active.call({
        name: params.name,
        arguments: params.arguments,
        invocationId,
        clientRequestId: frame.id,
        signal,
        onDispatch: () => {
          const gate = lifecycle.gate();
          if (gate !== 'open') throw new ToolDispatchGateClosedError(gate);
          dispatched = true;
          markDispatched();
        },
      });
      return await respondBounded(
        frame.id,
        { invocationId, ...result },
        toolWireError('TOOL_RESULT_TOO_LARGE', {
          disposition: 'unknown_after_dispatch',
          invocationId,
        }),
      );
    } catch (error) {
      return respondError(frame.id, hostToolWireError(error, signal, invocationId, dispatched));
    }
  }

  async function request(
    frame: { readonly id: string; readonly names: readonly unknown[] },
    active: MiniAppToolSession,
    signal: AbortSignal,
  ) {
    const refusal = gateError();
    if (refusal) return respondError(frame.id, refusal);
    try {
      const result = await active.request({ names: frame.names, signal });
      return await respondBounded(frame.id, result, toolWireError('TOOL_RESULT_TOO_LARGE'));
    } catch (error) {
      return respondError(frame.id, hostToolWireError(error, signal, undefined, false));
    }
  }

  async function respondBounded(
    id: string,
    result: unknown,
    tooLarge: HostConnectorWireError,
  ): Promise<void> {
    const frame = { v: 1, id, ok: true, result };
    if (!fitsFrame(frame, input.maxFrameBytes)) return respondError(id, tooLarge);
    return input.enqueueResponse(frame);
  }

  return {
    release(): void {
      const released = session;
      session = undefined;
      released?.release();
    },
    async handle(frame: ToolFrame, signal: AbortSignal, markDispatched: () => void): Promise<void> {
      // A malformed frame is a protocol error even when tools are not granted.
      const params = frame.method === 'tool.call' ? decodeCallParams(frame.params) : undefined;
      const names = frame.method === 'tool.request' ? decodeRequestNames(frame.params) : undefined;
      const active = session;
      if (!active) {
        await respondError(
          frame.id,
          toolWireError(
            granted
              ? 'TOOL_UNAVAILABLE'
              : miniAppPermissionVerdict({ declared: false, enabled: false })!,
          ),
        );
        return;
      }
      if (params) await call({ id: frame.id, params }, active, signal, markDispatched);
      else if (names) await request({ id: frame.id, names }, active, signal);
      else await list(frame, active, signal, markDispatched);
    },
  };
}

interface ToolCallParams {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

function decodeCallParams(params: Record<string, unknown> | undefined): ToolCallParams {
  if (
    !params ||
    !hasExactKeys(params, ['name', 'arguments']) ||
    !isMiniAppToolNameWithinLimit(params.name) ||
    !isRecord(params.arguments)
  ) {
    throw protocolParamsError();
  }
  return { name: params.name, arguments: params.arguments };
}

/** Shape only; the gateway answers a bad name list with `INVALID_ARGUMENTS`. */
function decodeRequestNames(params: Record<string, unknown> | undefined): readonly unknown[] {
  if (!params || !hasExactKeys(params, ['names']) || !Array.isArray(params.names)) {
    throw protocolParamsError();
  }
  return params.names;
}

function projectToolError(error: MiniAppToolError): HostConnectorWireError {
  return toolWireError(error.code, { disposition: error.disposition, retryable: error.retryable });
}

/**
 * Host-side messages may carry internal detail; the child only gets fixed text. The code names the
 * cause; the disposition alone says whether the tool may have run.
 */
function hostToolWireError(
  error: unknown,
  signal: AbortSignal,
  invocationId: string | undefined,
  dispatched: boolean,
): HostConnectorWireError {
  const wire =
    typedToolWireError(error, invocationId, dispatched) ?? untypedToolWireError(dispatched);
  return withAbortCause(withInvocationId(wire, invocationId), signal);
}

/** Errors that carry their own dispatch verdict. */
function typedToolWireError(
  error: unknown,
  invocationId: string | undefined,
  dispatched: boolean,
): HostConnectorWireError | undefined {
  if (error instanceof MiniAppToolError) return projectToolError(error);
  if (error instanceof ToolDispatchGateClosedError) {
    return error.gate === 'service-restarted'
      ? serviceRestartedWireError(invocationId)
      : toolWireError('TOOL_UNAVAILABLE');
  }
  if (!(error instanceof ConnectorGatewayError)) return undefined;
  const normalized = normalizeGatewayError(error, invocationId, dispatched);
  return normalized.disposition === 'unknown_after_dispatch'
    ? toolWireError('TOOL_OUTCOME_UNKNOWN', { disposition: 'unknown_after_dispatch' })
    : normalized;
}

/** An abort reason or a Host failure without its own verdict. */
function untypedToolWireError(dispatched: boolean): HostConnectorWireError {
  return dispatched
    ? toolWireError('TOOL_OUTCOME_UNKNOWN', { disposition: 'unknown_after_dispatch' })
    : toolWireError('TOOL_UNAVAILABLE', { retryable: true });
}

/**
 * A request aborted by its timeout or by `tool.cancel` reports that cause instead of a generic
 * unknown or unavailable outcome. Retrying is safe only when nothing was dispatched.
 */
function withAbortCause(wire: HostConnectorWireError, signal: AbortSignal): HostConnectorWireError {
  if (!signal.aborted || !ABORT_REPLACEABLE_CODES.has(wire.code)) return wire;
  const cause = abortCause(signal.reason);
  if (!cause) return wire;
  const disposition =
    wire.disposition === 'not_dispatched' ? 'not_dispatched' : 'unknown_after_dispatch';
  return toolWireError(cause, {
    disposition,
    retryable: cause === 'TOOL_TIMEOUT' && disposition === 'not_dispatched',
    ...(wire.invocationId ? { invocationId: wire.invocationId } : {}),
  });
}

/** Codes that only say "aborted" or "unknown"; an abort cause is more precise. */
const ABORT_REPLACEABLE_CODES: ReadonlySet<string> = new Set([
  'REQUEST_CANCELLED',
  'TOOL_OUTCOME_UNKNOWN',
  'TOOL_UNAVAILABLE',
]);

function abortCause(reason: unknown): 'TOOL_TIMEOUT' | 'REQUEST_CANCELLED' | undefined {
  if (reason instanceof HostConnectorRequestTimeoutError) return 'TOOL_TIMEOUT';
  return reason instanceof HostConnectorCancelledError ? 'REQUEST_CANCELLED' : undefined;
}

function withInvocationId(
  wire: HostConnectorWireError,
  invocationId: string | undefined,
): HostConnectorWireError {
  // The child pins the admitted identity; never echo a different one from the Gateway.
  return invocationId ? { ...wire, invocationId } : wire;
}

function fitsFrame(frame: unknown, maxBytes: number): boolean {
  try {
    const json = JSON.stringify({ type: 'miniapp:connector', payload: frame });
    return json !== undefined && Buffer.byteLength(json) <= maxBytes;
  } catch {
    return false;
  }
}

function protocolParamsError(): HostConnectorProtocolError {
  return new HostConnectorProtocolError('Host Connector request is invalid');
}
