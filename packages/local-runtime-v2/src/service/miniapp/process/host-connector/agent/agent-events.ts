/**
 * Wire shapes of `agent.*` event frames and the field checks they share with the result
 * decoders: what the Host may send for a run, an observer and a `session.run`, copied by exact
 * keys.
 */
import { isMiniAppAgentQuestionMode } from '@mavis/shared/miniapp-surface';
import type { AskQuestionnaireRequest } from '@mavis/shared/questionnaire';

import type {
  MiniAppAgentObservedEvent,
  MiniAppAgentRunEvent,
  MiniAppAgentRunResult,
  MiniAppSessionRunEvent,
} from '../../../agent/contracts.js';
import { readMiniAppAgentModelSelection } from '../../../agent/model-selection.js';
import { HostConnectorProtocolError } from '../host-connector-errors.js';
import { hasExactKeys, isBoundedIdentifier, isRecord } from '../host-connector-wire.js';

export function isModelSelection(value: unknown): boolean {
  return readMiniAppAgentModelSelection(value) !== null;
}

/** Which request an event frame belongs to: `agent.run` / `agent.answer`, an observer, `agent.sessionRun`. */
export type AgentEventKind = 'run' | 'observed' | 'session-run';

type AgentEventOf<K extends AgentEventKind> = K extends 'run'
  ? MiniAppAgentRunEvent
  : K extends 'observed'
    ? MiniAppAgentObservedEvent
    : MiniAppSessionRunEvent;

/**
 * Child side: unknown `type`s (a newer Host) are ignored; a known type with a bad shape is a
 * protocol error.
 */
export function decodeAgentRunEvent<K extends AgentEventKind = 'run'>(
  value: unknown,
  kind?: K,
): AgentEventOf<K> | undefined {
  const eventKind = kind ?? 'run';
  const event = copyAgentRunEvent(value, eventKind);
  if (event) return event as AgentEventOf<K>;
  if (
    isRecord(value) &&
    typeof value.type === 'string' &&
    !isKnownEventType(value.type, eventKind)
  ) {
    return undefined;
  }
  throw new HostConnectorProtocolError('Mini App Agent event is invalid');
}

interface AgentEventShape {
  /** Keys besides `type`, `sessionId` and `turnId`. */
  readonly required: readonly string[];
  readonly optional?: readonly string[];
  /** `turnId` is required unless set. */
  readonly turnId?: 'optional' | 'absent';
  /** `sessionId` is required unless set. */
  readonly sessionIdOptional?: true;
  readonly valid: (value: Record<string, unknown>) => boolean;
}

export const isString = (field: unknown): field is string => typeof field === 'string';

export const isBoolean = (field: unknown): field is boolean => typeof field === 'boolean';

const TEXT_EVENT: AgentEventShape = { required: ['text'], valid: (value) => isString(value.text) };

const AGENT_EVENT_SHAPES: Readonly<Record<MiniAppAgentRunEvent['type'], AgentEventShape>> = {
  'run.queued': {
    required: ['position'],
    turnId: 'absent',
    sessionIdOptional: true,
    valid: (value) =>
      typeof value.position === 'number' &&
      Number.isSafeInteger(value.position) &&
      value.position >= 1,
  },
  'turn.started': { required: ['model'], valid: (value) => isModelSelection(value.model) },
  'text.delta': TEXT_EVENT,
  'message.committed': TEXT_EVENT,
  'tool.started': { required: ['name'], valid: (value) => isString(value.name) },
  'tool.finished': {
    required: ['name', 'ok'],
    valid: (value) => isString(value.name) && typeof value.ok === 'boolean',
  },
  'message.pending': { required: [], valid: () => true },
  'message.steered': { required: [], valid: () => true },
  'permission.requested': {
    required: ['requestId', 'toolName', 'reason'],
    optional: ['toolInput'],
    turnId: 'optional',
    valid: (value) =>
      isBoundedIdentifier(value.requestId) &&
      isString(value.toolName) &&
      isString(value.reason) &&
      isOptional(value, 'toolInput', isString),
  },
  'question.requested': {
    required: ['requestId', 'mode', 'request'],
    turnId: 'optional',
    valid: (value) =>
      isBoundedIdentifier(value.requestId) &&
      isMiniAppAgentQuestionMode(value.mode) &&
      isQuestionnaireRequest(value.request),
  },
  'turn.finished': {
    required: ['status'],
    optional: ['text', 'error'],
    valid: (value) =>
      isRunStatus(value.status) &&
      isOptional(value, 'text', isString) &&
      isOptional(value, 'error', isResultError),
  },
};

/** `observe({ all: true })` adds the session `title` to the lifecycle events. */
function withTitle(shape: AgentEventShape): AgentEventShape {
  return {
    ...shape,
    optional: [...(shape.optional ?? []), 'title'],
    valid: (value) => shape.valid(value) && isOptional(value, 'title', isString),
  };
}

/**
 * An observer's events: no `run.queued` or asks, and `turn.started` names the session's model
 * only when the Host could read it.
 */
const OBSERVED_EVENT_SHAPES: Readonly<Record<MiniAppAgentObservedEvent['type'], AgentEventShape>> =
  {
    'turn.started': withTitle({
      required: [],
      optional: ['model'],
      valid: (value) => isOptional(value, 'model', isModelSelection),
    }),
    'text.delta': AGENT_EVENT_SHAPES['text.delta'],
    'message.committed': withTitle(AGENT_EVENT_SHAPES['message.committed']),
    'tool.started': AGENT_EVENT_SHAPES['tool.started'],
    'tool.finished': AGENT_EVENT_SHAPES['tool.finished'],
    'turn.finished': withTitle(AGENT_EVENT_SHAPES['turn.finished']),
  };

/**
 * A `session.run`'s events: the run vocabulary without the asks, which the Host UI answers, and
 * `turn.started` names the session's model only when the Host could read it.
 */
const SESSION_RUN_EVENT_SHAPES: Readonly<Record<MiniAppSessionRunEvent['type'], AgentEventShape>> =
  {
    'run.queued': AGENT_EVENT_SHAPES['run.queued'],
    'message.pending': AGENT_EVENT_SHAPES['message.pending'],
    'message.steered': AGENT_EVENT_SHAPES['message.steered'],
    'turn.started': {
      required: [],
      optional: ['model'],
      valid: (value) => isOptional(value, 'model', isModelSelection),
    },
    'text.delta': AGENT_EVENT_SHAPES['text.delta'],
    'message.committed': AGENT_EVENT_SHAPES['message.committed'],
    'tool.started': AGENT_EVENT_SHAPES['tool.started'],
    'tool.finished': AGENT_EVENT_SHAPES['tool.finished'],
    'turn.finished': AGENT_EVENT_SHAPES['turn.finished'],
  };

const EVENT_SHAPES: Readonly<Record<AgentEventKind, Readonly<Record<string, AgentEventShape>>>> = {
  run: AGENT_EVENT_SHAPES,
  observed: OBSERVED_EVENT_SHAPES,
  'session-run': SESSION_RUN_EVENT_SHAPES,
};

function hasAgentEventEnvelope(value: Record<string, unknown>, shape: AgentEventShape): boolean {
  const sessionKey = shape.sessionIdOptional ? 'optional' : 'required';
  const turnKey = shape.turnId ?? 'required';
  const required = [
    'type',
    ...(sessionKey === 'required' ? ['sessionId'] : []),
    ...(turnKey === 'required' ? ['turnId'] : []),
    ...shape.required,
  ];
  const optional = [
    ...(sessionKey === 'optional' ? ['sessionId'] : []),
    ...(turnKey === 'optional' ? ['turnId'] : []),
    ...(shape.optional ?? []),
  ];
  return (
    isOptional(value, 'sessionId', isBoundedIdentifier) &&
    isOptional(value, 'turnId', isBoundedIdentifier) &&
    hasOptionalKeys(value, required, optional)
  );
}

/**
 * A type a newer Host may add is ignored. An ask on a `session.run` stream is no such type: the
 * Host never forwards one there, so receiving it is a protocol error.
 */
function isKnownEventType(type: string, kind: AgentEventKind): boolean {
  return (
    agentEventShape(type, kind) !== undefined ||
    (kind === 'session-run' && agentEventShape(type, 'run') !== undefined)
  );
}

function agentEventShape(type: string, kind: AgentEventKind): AgentEventShape | undefined {
  const shapes = EVENT_SHAPES[kind];
  return Object.prototype.hasOwnProperty.call(shapes, type) ? shapes[type] : undefined;
}

/**
 * Exact-key copy of a known event; anything else is `undefined` so the Host never sends it.
 * An `undefined` field counts as absent, as it would after JSON encoding.
 */
export function copyAgentRunEvent<K extends AgentEventKind = 'run'>(
  raw: unknown,
  kind?: K,
): AgentEventOf<K> | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string') return undefined;
  const value = Object.fromEntries(Object.entries(raw).filter(([, field]) => field !== undefined));
  const shape = agentEventShape(raw.type, kind ?? 'run');
  if (!shape || !hasAgentEventEnvelope(value, shape) || !shape.valid(value)) return undefined;
  // Every field is now a validated primitive except `error`, whose exact keys were checked,
  // and the questionnaire `request`, whose size the response frame bound limits.
  return {
    ...value,
    ...(isRecord(value.error) ? { error: { ...value.error } } : {}),
    ...(raw.type === 'turn.started' && value.model !== undefined
      ? { model: readMiniAppAgentModelSelection(value.model) }
      : {}),
  } as AgentEventOf<K>;
}

export function isRunStatus(value: unknown): value is MiniAppAgentRunResult['status'] {
  return value === 'finished' || value === 'error' || value === 'aborted' || value === 'steered';
}

/** Envelope check only; the step list is passed through as the Host chat renders it. */
export function isQuestionnaireRequest(value: unknown): value is AskQuestionnaireRequest {
  return (
    isRecord(value) &&
    value.schemaVersion === 2 &&
    isBoundedIdentifier(value.id) &&
    Array.isArray(value.steps)
  );
}

export function isOptional(
  value: Record<string, unknown>,
  key: string,
  check: (field: unknown) => boolean,
): boolean {
  return !(key in value) || check(value[key]);
}

export function isResultError(
  value: unknown,
): value is { readonly code: string; readonly message: string } {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['code', 'message']) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  );
}

export function hasOptionalKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  return hasExactKeys(value, [...required, ...optional.filter((key) => key in value)]);
}
