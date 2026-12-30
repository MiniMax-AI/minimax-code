/**
 * The `agent.*` wire codec shared by both ends of the connector channel: what the child encodes
 * and decodes, what the Host decodes from a request and projects into a response.
 */
import {
  isMiniAppAgentPermissionDecision,
  isMiniAppAgentQuestionMode,
  readMiniAppAgentAnswers,
  readMiniAppAgentObserveTarget,
  readMiniAppAgentSessionDetail,
  readMiniAppAgentSessionList,
} from '@mavis/shared/miniapp-surface';

import {
  isMiniAppAgentBusyReason,
  isMiniAppAgentWhenBusy,
  MINIAPP_AGENT_ERROR_CODES,
  MiniAppAgentError,
  type MiniAppAgentAgents,
  type MiniAppAgentAnswerInput,
  type MiniAppAgentBusyReason,
  type MiniAppAgentErrorCode,
  type MiniAppAgentModels,
  type MiniAppAgentModelSelection,
  type MiniAppAgentObserveOptions,
  type MiniAppAgentObserveTarget,
  type MiniAppAgentReplyInput,
  type MiniAppAgentRunInput,
  type MiniAppAgentRunOptions,
  type MiniAppAgentRunResult,
  type MiniAppAgentSessionDetail,
  type MiniAppAgentSessions,
  type MiniAppAgentWhenBusy,
  type MiniAppSessionRunEvent,
  type MiniAppSessionRunResult,
} from '../../../agent/contracts.js';
import { readMiniAppAgentModelSelection } from '../../../agent/model-selection.js';
import {
  hasOptionalKeys,
  isBoolean,
  isModelSelection,
  isOptional,
  isQuestionnaireRequest,
  isResultError,
  isRunStatus,
  isString,
} from './agent-events.js';
import { HostConnectorProtocolError } from '../host-connector-errors.js';
import {
  type AgentRequestMethod,
  hasExactKeys,
  isBoundedIdentifier,
  isRecord,
} from '../host-connector-wire.js';

/** Child-side `context.agent`; mirrors `MiniAppAgentClient` in the authoring API. */
export interface MiniAppAgentClient {
  run(
    input: MiniAppAgentRunInput,
    options?: MiniAppAgentRunOptions,
  ): Promise<MiniAppAgentRunResult>;
  reply(input: MiniAppAgentReplyInput): Promise<void>;
  answer(
    input: MiniAppAgentAnswerInput,
    options?: MiniAppAgentRunOptions,
  ): Promise<MiniAppAgentRunResult>;
  models(): Promise<MiniAppAgentModels>;
  list(): Promise<MiniAppAgentAgents>;
  /** @deprecated `list()`. */
  agents(): Promise<MiniAppAgentAgents>;
  create(input?: { readonly agent?: string }): Promise<{ readonly sessionId: string }>;
  /** @deprecated `context.session.observe`. */
  observe(target: MiniAppAgentObserveTarget, options: MiniAppAgentObserveOptions): Promise<void>;
  /** @deprecated `context.session.list`. */
  sessions(): Promise<MiniAppAgentSessions>;
  /** @deprecated `context.session.get`. */
  session(sessionId: string): Promise<MiniAppAgentSessionDetail>;
}

/** What `context.session.run` takes: the Node path always names the session. */
interface MiniAppNodeSessionRunInput {
  readonly sessionId: string;
  readonly text: string;
  readonly whenBusy?: MiniAppAgentWhenBusy;
}

/** Child-side `context.session`: the user's conversations; mirrors the authoring API. */
export interface MiniAppSessionClient {
  /** Continues one of the user's sessions with a new turn of its own agent and model. */
  run(
    input: MiniAppNodeSessionRunInput,
    options?: {
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: MiniAppSessionRunEvent) => void;
    },
  ): Promise<MiniAppSessionRunResult>;
  list(): Promise<MiniAppAgentSessions>;
  get(sessionId: string): Promise<MiniAppAgentSessionDetail>;
  /** Resolves once the subscription ended (`signal` aborted included); rejects when it failed. */
  observe(target: MiniAppAgentObserveTarget, options: MiniAppAgentObserveOptions): Promise<void>;
}

export interface MiniAppAgentWireError {
  readonly code: MiniAppAgentErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  /** Only on `BUSY`. */
  readonly reason?: MiniAppAgentBusyReason;
}

const AGENT_ERROR_MESSAGES: Readonly<Record<MiniAppAgentErrorCode, string>> = {
  NOT_PERMITTED: 'Mini App Agent access is not permitted',
  PERMISSION_DENIED: 'The user switched this Agent permission off for the Mini App',
  BUSY: 'Mini App Agent is busy',
  SESSION_NOT_FOUND: 'Mini App Agent session was not found',
  INVALID_ARGUMENTS: 'Mini App Agent arguments are invalid',
  AGENT_UNAVAILABLE: 'Mini App Agent is unavailable',
  REQUEST_CANCELLED: 'Mini App Agent run was cancelled',
  AGENT_OUTCOME_UNKNOWN: 'Mini App Agent outcome is unknown after dispatch',
  REQUEST_NOT_FOUND: 'Mini App Agent request was not found or already settled',
  APPROVAL_REQUIRED: 'The user has not chosen yet whether the Mini App may use this permission',
};

const AGENT_ERROR_CODES: ReadonlySet<string> = new Set(MINIAPP_AGENT_ERROR_CODES);

export function agentClientError(
  code: MiniAppAgentErrorCode,
  retryable = false,
): MiniAppAgentError {
  return new MiniAppAgentError(code, AGENT_ERROR_MESSAGES[code], retryable);
}

export function encodeAgentRunParams(input: unknown): Record<string, unknown> {
  if (!isRecord(input) || typeof input.text !== 'string' || !hasValidRunOptions(input)) {
    throw agentClientError('INVALID_ARGUMENTS');
  }
  return {
    text: input.text,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...encodeAgentModel(input.model),
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    ...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy }),
  };
}

/**
 * The optional `run` fields besides `model`, which decodes on its own. An `undefined` field is
 * absent, as it is after JSON encoding, so the same check serves the child and the Host.
 */
function hasValidRunOptions(value: Record<string, unknown>): boolean {
  return (
    absentOr(value.sessionId, isBoundedIdentifier) &&
    absentOr(value.agent, isBoundedIdentifier) &&
    absentOr(value.whenBusy, isMiniAppAgentWhenBusy)
  );
}

function absentOr(field: unknown, check: (field: unknown) => boolean): boolean {
  return field === undefined || check(field);
}

function encodeAgentModel(model: unknown): { readonly model?: MiniAppAgentModelSelection } {
  if (model === undefined) return {};
  const selection = readMiniAppAgentModelSelection(model);
  if (!selection) throw agentClientError('INVALID_ARGUMENTS');
  return { model: selection };
}

/** A present `model` must decode; the child client already refuses malformed ones. */
function decodeAgentModel(params: Record<string, unknown>): {
  readonly model?: MiniAppAgentModelSelection;
} {
  if (!('model' in params)) return {};
  const selection = readMiniAppAgentModelSelection(params.model);
  if (!selection) throw new HostConnectorProtocolError('Host Connector request is invalid');
  return { model: selection };
}

/** `session.run` runs on the session's own model and agent, so neither may be passed. */
export function encodeAgentSessionRunParams(input: unknown): Record<string, unknown> {
  if (
    !isRecord(input) ||
    typeof input.text !== 'string' ||
    !isBoundedIdentifier(input.sessionId) ||
    input.model !== undefined ||
    input.agent !== undefined ||
    !absentOr(input.whenBusy, isMiniAppAgentWhenBusy)
  ) {
    throw agentClientError('INVALID_ARGUMENTS');
  }
  return {
    sessionId: input.sessionId,
    text: input.text,
    ...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy }),
  };
}

function decodeAgentSessionRunParams(params: Record<string, unknown> | undefined): {
  readonly params: MiniAppNodeSessionRunInput;
  readonly observe: boolean;
} {
  if (
    !params ||
    !hasOptionalKeys(params, ['sessionId', 'text'], ['whenBusy', 'observe']) ||
    !isBoundedIdentifier(params.sessionId) ||
    typeof params.text !== 'string' ||
    !isOptional(params, 'whenBusy', isMiniAppAgentWhenBusy) ||
    !isOptional(params, 'observe', isBoolean)
  ) {
    throw new HostConnectorProtocolError('Host Connector request is invalid');
  }
  return {
    params: {
      sessionId: params.sessionId,
      text: params.text,
      ...(isMiniAppAgentWhenBusy(params.whenBusy) ? { whenBusy: params.whenBusy } : {}),
    },
    observe: params.observe === true,
  };
}

export function encodeAgentCreateParams(input: unknown): Record<string, unknown> {
  if (input === undefined) return {};
  if (!isRecord(input) || (input.agent !== undefined && !isBoundedIdentifier(input.agent))) {
    throw agentClientError('INVALID_ARGUMENTS');
  }
  return input.agent === undefined ? {} : { agent: input.agent };
}

function decodeAgentCreateParams(params: Record<string, unknown> | undefined): {
  readonly agent?: string;
} {
  if (
    !params ||
    !hasOptionalKeys(params, [], ['agent']) ||
    !isOptional(params, 'agent', isBoundedIdentifier)
  ) {
    throw new HostConnectorProtocolError('Host Connector request is invalid');
  }
  return typeof params.agent === 'string' ? { agent: params.agent } : {};
}

function decodeAgentRunParams(params: Record<string, unknown> | undefined): {
  readonly params: MiniAppAgentRunInput;
  readonly observe: boolean;
} {
  if (
    !params ||
    !hasOptionalKeys(params, ['text'], ['sessionId', 'observe', 'model', 'agent', 'whenBusy']) ||
    typeof params.text !== 'string' ||
    !hasValidRunOptions(params) ||
    !isOptional(params, 'observe', isBoolean)
  ) {
    throw new HostConnectorProtocolError('Host Connector request is invalid');
  }
  return {
    params: {
      text: params.text,
      ...(typeof params.sessionId === 'string' ? { sessionId: params.sessionId } : {}),
      ...decodeAgentModel(params),
      ...(typeof params.agent === 'string' ? { agent: params.agent } : {}),
      ...(isMiniAppAgentWhenBusy(params.whenBusy) ? { whenBusy: params.whenBusy } : {}),
    },
    observe: params.observe === true,
  };
}

export function encodeAgentReplyParams(input: unknown): Record<string, unknown> {
  if (
    !isRecord(input) ||
    !isBoundedIdentifier(input.sessionId) ||
    !isBoundedIdentifier(input.requestId) ||
    !isMiniAppAgentPermissionDecision(input.decision)
  ) {
    throw agentClientError('INVALID_ARGUMENTS');
  }
  return { sessionId: input.sessionId, requestId: input.requestId, decision: input.decision };
}

function decodeAgentReplyParams(
  params: Record<string, unknown> | undefined,
): MiniAppAgentReplyInput {
  if (
    !params ||
    !hasExactKeys(params, ['sessionId', 'requestId', 'decision']) ||
    !isBoundedIdentifier(params.sessionId) ||
    !isBoundedIdentifier(params.requestId) ||
    !isMiniAppAgentPermissionDecision(params.decision)
  ) {
    throw new HostConnectorProtocolError('Host Connector request is invalid');
  }
  return { sessionId: params.sessionId, requestId: params.requestId, decision: params.decision };
}

export function encodeAgentAnswerParams(input: unknown): Record<string, unknown> {
  const answers = isRecord(input) ? readMiniAppAgentAnswers(input.answers) : null;
  if (
    !isRecord(input) ||
    !answers ||
    !isBoundedIdentifier(input.sessionId) ||
    !isBoundedIdentifier(input.requestId)
  ) {
    throw agentClientError('INVALID_ARGUMENTS');
  }
  return {
    sessionId: input.sessionId,
    requestId: input.requestId,
    answers,
    ...encodeAgentModel(input.model),
  };
}

function decodeAgentAnswerParams(params: Record<string, unknown> | undefined): {
  readonly params: MiniAppAgentAnswerInput;
  readonly observe: boolean;
} {
  const answers = params ? readMiniAppAgentAnswers(params.answers) : null;
  if (
    !params ||
    !answers ||
    !hasOptionalKeys(params, ['sessionId', 'requestId', 'answers'], ['observe', 'model']) ||
    !isBoundedIdentifier(params.sessionId) ||
    !isBoundedIdentifier(params.requestId) ||
    !isOptional(params, 'observe', isBoolean)
  ) {
    throw new HostConnectorProtocolError('Host Connector request is invalid');
  }
  return {
    params: {
      sessionId: params.sessionId,
      requestId: params.requestId,
      answers,
      ...decodeAgentModel(params),
    },
    observe: params.observe === true,
  };
}

/** `onEvent` stays in the child; only the target crosses the channel. */
export function encodeAgentObserveParams(
  target: unknown,
  options: unknown,
): Record<string, unknown> {
  const params = readObserveTarget(target);
  if (!params || !isRecord(options) || typeof options.onEvent !== 'function') {
    throw agentClientError('INVALID_ARGUMENTS');
  }
  return params;
}

function decodeAgentObserveParams(
  params: Record<string, unknown> | undefined,
): MiniAppAgentObserveTarget {
  const target =
    params && hasOptionalKeys(params, [], ['sessionId', 'all']) && readObserveTarget(params);
  if (!target) throw new HostConnectorProtocolError('Host Connector request is invalid');
  return target;
}

/** Exactly one of a bounded `sessionId` or `all: true`. */
function readObserveTarget(value: unknown): MiniAppAgentObserveTarget | null {
  const target = readMiniAppAgentObserveTarget(value);
  if (target && 'sessionId' in target) {
    return isBoundedIdentifier(target.sessionId) ? { sessionId: target.sessionId } : null;
  }
  return target;
}

function decodeAgentSessionGetParams(params: Record<string, unknown> | undefined): {
  readonly sessionId: string;
} {
  if (!params || !hasExactKeys(params, ['sessionId']) || !isBoundedIdentifier(params.sessionId)) {
    throw new HostConnectorProtocolError('Host Connector request is invalid');
  }
  return { sessionId: params.sessionId };
}

/** Exact-key copy of the Gateway's `{ sessions }`; anything malformed is a protocol error. */
function readSessionList(value: unknown): MiniAppAgentSessions | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['sessions'])) return undefined;
  const sessions = readMiniAppAgentSessionList(value.sessions);
  const entries = value.sessions as readonly Record<string, unknown>[];
  const exact =
    sessions &&
    sessions.every((summary, index) => hasExactKeys(entries[index] ?? {}, Object.keys(summary)));
  return exact ? { sessions } : undefined;
}

/** Exact-key copy of the Gateway's `{ session }`. */
function readSessionDetail(value: unknown): MiniAppAgentSessionDetail | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['session'])) return undefined;
  const session = readMiniAppAgentSessionDetail(value.session);
  return session && isRecord(value.session) && hasExactKeys(value.session, Object.keys(session))
    ? session
    : undefined;
}

function isAgentRunResult(value: unknown): value is MiniAppAgentRunResult {
  return (
    isRecord(value) &&
    hasOptionalKeys(
      value,
      ['sessionId', 'status'],
      ['turnId', 'model', 'text', 'error', 'pendingQuestion'],
    ) &&
    isBoundedIdentifier(value.sessionId) &&
    isOptional(value, 'turnId', isBoundedIdentifier) &&
    isOptional(value, 'model', isModelSelection) &&
    isRunStatus(value.status) &&
    isOptional(value, 'text', isString) &&
    isOptional(value, 'error', isResultError) &&
    isOptional(value, 'pendingQuestion', isPendingQuestion)
  );
}

/**
 * Child side: decodes the terminal result of any `agent.*` request. `agent.reply` settles with
 * `result: null`; anything else is a protocol error.
 */
export function decodeAgentResult(method: AgentRequestMethod, value: unknown): unknown {
  const decoded = AGENT_RESULT_DECODERS[method](value);
  if (decoded) return decoded.value;
  throw new HostConnectorProtocolError('Mini App Agent result is invalid');
}

type AgentResultDecoder = (value: unknown) => { readonly value: unknown } | undefined;

const AGENT_RESULT_DECODERS: Readonly<Record<AgentRequestMethod, AgentResultDecoder>> = {
  'agent.reply': (value) => (value === null ? { value: undefined } : undefined),
  'agent.models': (value) => (isAgentModels(value) ? { value } : undefined),
  'agent.agents': (value) => (isAgentAgents(value) ? { value } : undefined),
  'agent.create': (value) =>
    isRecord(value) && hasExactKeys(value, ['sessionId']) && isBoundedIdentifier(value.sessionId)
      ? { value: { sessionId: value.sessionId } }
      : undefined,
  'agent.run': decodeAgentTurnResult,
  'agent.answer': decodeAgentTurnResult,
  // The user's session keeps its questionnaires; a result naming one is not this contract.
  'agent.sessionRun': (value) =>
    isRecord(value) && value.pendingQuestion === undefined
      ? decodeAgentTurnResult(value)
      : undefined,
  'agent.observe': (value) => (value === null ? { value: undefined } : undefined),
  'agent.sessions': (value) => {
    const sessions = readSessionList(value);
    return sessions ? { value: sessions } : undefined;
  },
  'agent.session': (value) => {
    const session = readSessionDetail(value);
    return session ? { value: session } : undefined;
  },
};

function decodeAgentTurnResult(value: unknown): { readonly value: unknown } | undefined {
  return isAgentRunResult(value) ? { value: projectAgentResult(value) } : undefined;
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isString);
}

function isModelOption(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasOptionalKeys(value, ['providerId', 'modelId', 'displayName'], ['variants', 'thinking']) &&
    isString(value.providerId) &&
    isString(value.modelId) &&
    isString(value.displayName) &&
    isOptional(value, 'variants', isStringArray) &&
    isOptional(value, 'thinking', isThinkingOption)
  );
}

function isThinkingOption(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasOptionalKeys(value, ['efforts'], ['default']) &&
    isStringArray(value.efforts) &&
    isOptional(value, 'default', isString)
  );
}

function isAgentModels(value: unknown): value is MiniAppAgentModels {
  return (
    isRecord(value) &&
    hasOptionalKeys(value, ['models', 'default'], ['host']) &&
    Array.isArray(value.models) &&
    value.models.every(isModelOption) &&
    isModelSelection(value.default) &&
    isOptional(value, 'host', isModelSelection)
  );
}

function isAgentAgents(value: unknown): value is MiniAppAgentAgents {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['agents']) &&
    Array.isArray(value.agents) &&
    value.agents.every(
      (agent) =>
        isRecord(agent) &&
        hasExactKeys(agent, ['name', 'displayName', 'primary']) &&
        isString(agent.name) &&
        isString(agent.displayName) &&
        isBoolean(agent.primary),
    )
  );
}

export function decodeAgentWireError(value: unknown): MiniAppAgentError {
  if (
    !isRecord(value) ||
    !hasOptionalKeys(value, ['code', 'message', 'retryable'], ['reason']) ||
    !AGENT_ERROR_CODES.has(String(value.code)) ||
    typeof value.message !== 'string' ||
    typeof value.retryable !== 'boolean' ||
    !isOptional(
      value,
      'reason',
      (reason) => value.code === 'BUSY' && isMiniAppAgentBusyReason(reason),
    )
  ) {
    throw new HostConnectorProtocolError('Mini App Agent error is invalid');
  }
  return new MiniAppAgentError(
    value.code as MiniAppAgentErrorCode,
    value.message,
    value.retryable,
    value.reason as MiniAppAgentBusyReason | undefined,
  );
}

export type AgentShortRequest =
  | { readonly method: 'agent.reply'; readonly params: MiniAppAgentReplyInput }
  | { readonly method: 'agent.models' | 'agent.agents' }
  | { readonly method: 'agent.create'; readonly params: { readonly agent?: string } };

export type AgentReadRequest =
  | { readonly method: 'agent.sessions' }
  | { readonly method: 'agent.session'; readonly params: { readonly sessionId: string } };

export type AgentRequest =
  | AgentTurnRequest
  | AgentShortRequest
  | AgentReadRequest
  | { readonly method: 'agent.observe'; readonly params: MiniAppAgentObserveTarget };

type AgentRequestDecoder = (
  params: Record<string, unknown> | undefined,
) => Omit<AgentRequest, 'method'>;

/** `agent.*` calls that take no parameters. */
function decodeNoParams(params: Record<string, unknown> | undefined): Record<string, never> {
  if (!params || !hasExactKeys(params, [])) {
    throw new HostConnectorProtocolError('Host Connector request is invalid');
  }
  return {};
}

const AGENT_REQUEST_DECODERS: Readonly<Record<AgentRequestMethod, AgentRequestDecoder>> = {
  'agent.run': decodeAgentRunParams,
  'agent.answer': decodeAgentAnswerParams,
  'agent.sessionRun': decodeAgentSessionRunParams,
  'agent.reply': (params) => ({ params: decodeAgentReplyParams(params) }),
  'agent.create': (params) => ({ params: decodeAgentCreateParams(params) }),
  'agent.models': decodeNoParams,
  'agent.agents': decodeNoParams,
  'agent.observe': (params) => ({ params: decodeAgentObserveParams(params) }),
  'agent.sessions': decodeNoParams,
  'agent.session': (params) => ({ params: decodeAgentSessionGetParams(params) }),
};

/** Malformed params are a protocol error, raised before any response is written. */
export function decodeAgentRequest(
  method: AgentRequestMethod,
  params: Record<string, unknown> | undefined,
): AgentRequest {
  // Each decoder returns exactly the fields of its method's request shape.
  return { method, ...AGENT_REQUEST_DECODERS[method](params) } as AgentRequest;
}

/** `observe` is set when the child passed `onEvent`; without it the turn runs unobserved. */
export type AgentTurnRequest =
  | {
      readonly method: 'agent.run';
      readonly params: MiniAppAgentRunInput;
      readonly observe: boolean;
    }
  | {
      readonly method: 'agent.answer';
      readonly params: MiniAppAgentAnswerInput;
      readonly observe: boolean;
    }
  | {
      readonly method: 'agent.sessionRun';
      readonly params: MiniAppNodeSessionRunInput;
      readonly observe: boolean;
    };

export function agentWireError(
  code: MiniAppAgentErrorCode,
  retryable = false,
  reason?: MiniAppAgentBusyReason,
): MiniAppAgentWireError {
  return { code, message: AGENT_ERROR_MESSAGES[code], retryable, ...(reason ? { reason } : {}) };
}

/** Host-side messages may carry internal detail; the child only gets the fixed text. */
export function projectAgentError(error: MiniAppAgentError): MiniAppAgentWireError {
  const reason =
    error.code === 'BUSY' && isMiniAppAgentBusyReason(error.reason) ? error.reason : undefined;
  return agentWireError(error.code, error.retryable, reason);
}

export function projectAgentResult(result: MiniAppAgentRunResult): MiniAppAgentRunResult {
  const model = readMiniAppAgentModelSelection(result.model);
  return {
    sessionId: result.sessionId,
    ...(result.turnId ? { turnId: result.turnId } : {}),
    ...(model ? { model } : {}),
    status: result.status,
    ...(result.text === undefined ? {} : { text: result.text }),
    ...(result.error ? { error: { code: result.error.code, message: result.error.message } } : {}),
    ...(result.pendingQuestion
      ? {
          pendingQuestion: {
            requestId: result.pendingQuestion.requestId,
            mode: result.pendingQuestion.mode,
            request: result.pendingQuestion.request,
          },
        }
      : {}),
  };
}

/** Whitelist copies: a field the runtime adds later must not break the child's strict decoder. */
export function projectAgentModels(result: MiniAppAgentModels): MiniAppAgentModels {
  const defaultModel = readMiniAppAgentModelSelection(result.default);
  const host = readMiniAppAgentModelSelection(result.host);
  if (!defaultModel) throw new MiniAppAgentError('AGENT_UNAVAILABLE', 'Default model is invalid');
  return {
    models: result.models.map((model) => ({
      providerId: model.providerId,
      modelId: model.modelId,
      displayName: model.displayName,
      ...(model.variants ? { variants: [...model.variants] } : {}),
      ...(model.thinking
        ? {
            thinking: {
              efforts: [...model.thinking.efforts],
              ...(model.thinking.default === undefined ? {} : { default: model.thinking.default }),
            },
          }
        : {}),
    })),
    default: defaultModel,
    ...(host ? { host } : {}),
  };
}

export function projectAgentAgents(result: MiniAppAgentAgents): MiniAppAgentAgents {
  return {
    agents: result.agents.map((agent) => ({
      name: agent.name,
      displayName: agent.displayName,
      primary: agent.primary,
    })),
  };
}

export function projectAgentCreate(result: { readonly sessionId: string }): {
  readonly sessionId: string;
} {
  return { sessionId: result.sessionId };
}

function isPendingQuestion(
  value: unknown,
): value is NonNullable<MiniAppAgentRunResult['pendingQuestion']> {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['requestId', 'mode', 'request']) &&
    isBoundedIdentifier(value.requestId) &&
    isMiniAppAgentQuestionMode(value.mode) &&
    isQuestionnaireRequest(value.request)
  );
}
