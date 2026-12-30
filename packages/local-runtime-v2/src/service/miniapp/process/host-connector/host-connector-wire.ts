/** Frame limits, identifiers and JSON shapes shared by the child client and the Host session. */
export const REQUEST_MAX_BYTES = 256 * 1024;
export const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_IDENTIFIER_BYTES = 256;
/** The ordinary request lane; the grant waiting area takes the same bound per Mini App. */
export const MAX_PENDING = 16;
/** Permission replies must still enter when Agent turns fill the ordinary request budget. */
const MAX_PENDING_AGENT_REPLIES = 16;
/** Observers live until cancelled, so they get a lane of their own (the Gateway allows 4). */
const MAX_PENDING_AGENT_OBSERVERS = 4;

type JsonPrimitive = null | boolean | number | string;
export type HostConnectorJson =
  | JsonPrimitive
  | { readonly [key: string]: HostConnectorJson }
  | readonly HostConnectorJson[];
export type HostConnectorJsonObject = { readonly [key: string]: HostConnectorJson };

declare const HOST_CONNECTOR_TOOL_REF: unique symbol;
export type HostConnectorToolRef = string & {
  readonly [HOST_CONNECTOR_TOOL_REF]: true;
};

export type ChildRequestMethod =
  | 'connector.list'
  | 'connector.call'
  | 'agent.run'
  | 'agent.sessionRun'
  | 'agent.reply'
  | 'agent.answer'
  | 'agent.models'
  | 'agent.agents'
  | 'agent.create'
  | 'agent.observe'
  | 'agent.sessions'
  | 'agent.session'
  | 'tool.list'
  | 'tool.call'
  | 'tool.request';

export type AgentRequestMethod = Extract<ChildRequestMethod, `agent.${string}`>;
export type ToolRequestMethod = Extract<ChildRequestMethod, `tool.${string}`>;
export type CancelRequestMethod = 'connector.cancel' | 'agent.cancel' | 'tool.cancel';

/** Bounds a tool runtime name on the wire; longer names are never listed or sent. */
const TOOL_NAME_MAX_BYTES = 1024;

export function isMiniAppToolNameWithinLimit(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= TOOL_NAME_MAX_BYTES
  );
}

export function isToolMethod(method: string): method is ToolRequestMethod {
  return method === 'tool.list' || method === 'tool.call' || method === 'tool.request';
}

export function isCancelMethod(method: unknown): method is CancelRequestMethod {
  return method === 'connector.cancel' || method === 'agent.cancel' || method === 'tool.cancel';
}

type PendingLane = 'reply' | 'observe' | 'request';

const LANE_LIMITS: Readonly<Record<PendingLane, number>> = {
  reply: MAX_PENDING_AGENT_REPLIES,
  observe: MAX_PENDING_AGENT_OBSERVERS,
  request: MAX_PENDING,
};

function pendingLane(method: ChildRequestMethod): PendingLane {
  if (method === 'agent.reply') return 'reply';
  return method === 'agent.observe' ? 'observe' : 'request';
}

/**
 * Both endpoints retain one pending map, with separately bounded lanes for permission replies
 * and observers so neither starves, or is starved by, ordinary requests.
 *
 * A request waiting for the user's grant leaves its lane for good, on both ends: the Host marks
 * it `waiting` before it writes the `waiting` receipt, the child once it reads that receipt, so
 * the Host never counts a request the child no longer counts.
 */
export function hasHostConnectorRequestCapacity(
  method: ChildRequestMethod,
  pending: Iterable<{ readonly method: ChildRequestMethod; readonly waiting?: boolean }>,
): boolean {
  const lane = pendingLane(method);
  const limit = LANE_LIMITS[lane];
  let count = 0;
  for (const request of pending) {
    if (!request.waiting && pendingLane(request.method) === lane && ++count >= limit) return false;
  }
  return true;
}

export function isAgentMethod(method: string): method is AgentRequestMethod {
  return isAgentShortMethod(method) || isAgentStreamMethod(method);
}

/** Request/response `agent.*` calls: no admission receipt, events or run slot. */
function isAgentShortMethod(
  method: string,
): method is Exclude<
  AgentRequestMethod,
  'agent.run' | 'agent.answer' | 'agent.sessionRun' | 'agent.observe'
> {
  return (
    method === 'agent.reply' ||
    method === 'agent.models' ||
    method === 'agent.agents' ||
    method === 'agent.create' ||
    method === 'agent.sessions' ||
    method === 'agent.session'
  );
}

/**
 * Turn-following requests: no request timeout, streamed events, ended on cutover (a
 * `agent.sessionRun` only lets go of a turn already running in the user's session). The short
 * `agent.*` requests are drained and timed like a connector call.
 */
function isAgentTurnMethod(
  method: string,
): method is 'agent.run' | 'agent.answer' | 'agent.sessionRun' {
  return method === 'agent.run' || method === 'agent.answer' || method === 'agent.sessionRun';
}

/**
 * `agent.*` calls that only read the user's sessions. They change nothing, so losing one is
 * never an unknown outcome.
 */
export function isAgentSessionReadMethod(
  method: string,
): method is 'agent.observe' | 'agent.sessions' | 'agent.session' {
  return method === 'agent.observe' || method === 'agent.sessions' || method === 'agent.session';
}

/**
 * Requests that stream event frames until they settle: the turn-following ones and
 * `agent.observe`. None has a request timeout, and a committed cutover aborts them all.
 */
export function isAgentStreamMethod(
  method: string,
): method is 'agent.run' | 'agent.answer' | 'agent.sessionRun' | 'agent.observe' {
  return isAgentTurnMethod(method) || method === 'agent.observe';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isBoundedIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value) <= MAX_IDENTIFIER_BYTES
  );
}

export function isRequestId(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/u.test(value)) return false;
  try {
    return BigInt(value) <= 18_446_744_073_709_551_615n;
  } catch {
    return false;
  }
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
