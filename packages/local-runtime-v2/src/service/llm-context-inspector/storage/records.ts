import { readFile } from 'node:fs/promises';

import { readJsonl, replaceFileAtomically } from '../../../infra/file/jsonl.js';
import type {
  CapturedPayloadState,
  ExpectedToolIdentity,
  InspectorSessionSource,
} from '../contracts.js';
import { decodeRequestDelta, type RequestDelta } from './request-payload-chain.js';

/** JSONL record shapes of the Inspector history and their strict decoders. */
export interface SessionDiscoveredRecord {
  readonly v: 1;
  readonly type: 'session.discovered';
  readonly sessionId: string;
  readonly source: InspectorSessionSource;
}

export interface CallCapturedEvent {
  readonly v: 1;
  readonly type: 'call.captured';
  readonly callId: string;
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
  readonly attemptCount: number;
  readonly attemptStartedAtMs?: number;
  readonly firstEventAtMs?: number;
  readonly usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  readonly expectedTools: readonly ExpectedToolIdentity[];
  readonly requestState: CapturedPayloadState;
  readonly requestByteLength?: number;
  /** Present when the request is stored as a splice of another Call's request. */
  readonly requestDelta?: RequestDelta;
  readonly responseState: CapturedPayloadState;
  readonly responseByteLength?: number;
  readonly captureEpoch: number;
  readonly outcome?: 'error';
}

export interface CompactionCompletedEvent {
  readonly v: 1;
  readonly type: 'compaction.completed';
  readonly attemptId: string;
  readonly completedAtMs: number;
  readonly captureEpoch: number;
}

export interface ToolExecutionStartedEvent {
  readonly v: 1;
  readonly type: 'tool.execution_started';
  readonly callId: string;
  readonly toolCallId: string;
  readonly startedAtMs: number;
  /** PTC child only: its run_code parent in the same Call. */
  readonly parentToolCallId?: string;
  /** PTC child only: the child's own tool name, absent from the Response. */
  readonly toolName?: string;
}

export interface ToolExecutionCompletedEvent {
  readonly v: 1;
  readonly type: 'tool.execution_completed';
  readonly callId: string;
  readonly toolCallId: string;
  readonly endedAtMs: number;
  readonly isError: boolean;
}

export type InspectorEvent =
  | CallCapturedEvent
  | CompactionCompletedEvent
  | ToolExecutionStartedEvent
  | ToolExecutionCompletedEvent;

export async function readEvents(path: string): Promise<InspectorEvent[]> {
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return [];
    throw error;
  }
  try {
    return await readJsonl(path, decodeEvent);
  } catch (error) {
    if (contents.endsWith('\n')) throw error;
    const lastBoundary = contents.lastIndexOf('\n');
    const tail = contents.slice(lastBoundary + 1);
    try {
      JSON.parse(tail);
      throw error;
    } catch (tailError) {
      if (tailError === error || !(tailError instanceof SyntaxError)) throw tailError;
    }
    const committedPrefix = lastBoundary < 0 ? '' : contents.slice(0, lastBoundary + 1);
    await replaceFileAtomically(path, committedPrefix, async (temporaryPath) => {
      await readJsonl(temporaryPath, decodeEvent);
    });
    return readJsonl(path, decodeEvent);
  }
}

export function decodeEvent(value: unknown): InspectorEvent {
  if (!isObject(value) || value.v !== 1 || typeof value.type !== 'string') {
    throw new Error('unsupported Inspector event');
  }
  switch (value.type) {
    case 'compaction.completed':
      return decodeCompactionEvent(value);
    case 'tool.execution_started':
      return decodeToolStartedEvent(value);
    case 'tool.execution_completed':
      return decodeToolCompletedEvent(value);
    case 'call.captured':
      return decodeCallEvent(value);
    default:
      throw new Error('unknown Inspector event');
  }
}

export function decodeSessionDiscoveredRecord(value: unknown): SessionDiscoveredRecord {
  if (
    !isObject(value) ||
    value.v !== 1 ||
    value.type !== 'session.discovered' ||
    (value.source !== 'electron' && value.source !== 'tui')
  ) {
    throw new Error('unsupported Inspector Session index');
  }
  return {
    v: 1,
    type: 'session.discovered',
    sessionId: requiredString(value.sessionId),
    source: value.source,
  };
}

function decodeCompactionEvent(value: Record<string, unknown>): CompactionCompletedEvent {
  return {
    v: 1,
    type: 'compaction.completed',
    attemptId: requiredString(value.attemptId),
    completedAtMs: finiteNumber(value.completedAtMs),
    captureEpoch: finiteNumber(value.captureEpoch),
  };
}

function decodeToolStartedEvent(value: Record<string, unknown>): ToolExecutionStartedEvent {
  return {
    v: 1,
    type: 'tool.execution_started',
    callId: requiredString(value.callId),
    toolCallId: requiredString(value.toolCallId),
    startedAtMs: finiteNumber(value.startedAtMs),
    ...(value.parentToolCallId === undefined
      ? {}
      : {
          parentToolCallId: requiredString(value.parentToolCallId),
          toolName: requiredString(value.toolName),
        }),
  };
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return value === undefined ? undefined : finiteNumber(value);
}

function optionalField<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

function decodeToolCompletedEvent(value: Record<string, unknown>): ToolExecutionCompletedEvent {
  return {
    v: 1,
    type: 'tool.execution_completed',
    callId: requiredString(value.callId),
    toolCallId: requiredString(value.toolCallId),
    endedAtMs: finiteNumber(value.endedAtMs),
    isError: requiredBoolean(value.isError),
  };
}

function decodeCallEvent(value: Record<string, unknown>): CallCapturedEvent {
  return {
    v: 1,
    type: 'call.captured',
    callId: requiredString(value.callId),
    turnId: requiredString(value.turnId),
    startedAtMs: finiteNumber(value.startedAtMs),
    durationMs: finiteNumber(value.durationMs),
    providerId: requiredString(value.providerId),
    modelId: requiredString(value.modelId),
    apiId: requiredString(value.apiId),
    attemptCount: finiteNumber(value.attemptCount),
    ...optionalField('attemptStartedAtMs', optionalFiniteNumber(value.attemptStartedAtMs)),
    ...optionalField('firstEventAtMs', optionalFiniteNumber(value.firstEventAtMs)),
    ...(isUsage(value.usage) ? { usage: value.usage } : {}),
    expectedTools: decodeExpectedTools(value.expectedTools),
    requestState: payloadState(value.requestState),
    ...(typeof value.requestByteLength === 'number'
      ? { requestByteLength: finiteNumber(value.requestByteLength) }
      : {}),
    ...optionalField('requestDelta', decodeRequestDelta(value.requestDelta)),
    responseState: payloadState(value.responseState),
    ...(typeof value.responseByteLength === 'number'
      ? { responseByteLength: finiteNumber(value.responseByteLength) }
      : {}),
    captureEpoch: finiteNumber(value.captureEpoch),
    ...(value.outcome === 'error' ? { outcome: 'error' as const } : {}),
  };
}

function decodeExpectedTools(value: unknown): readonly ExpectedToolIdentity[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('invalid expected tools');
  return value.map((tool) => {
    if (!isObject(tool)) throw new Error('invalid expected tool');
    return {
      toolCallId: requiredString(tool.toolCallId),
      toolName: requiredString(tool.toolName),
    };
  });
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('expected string');
  return value;
}

function finiteNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('expected number');
  return value;
}

function requiredBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('expected boolean');
  return value;
}

function payloadState(value: unknown): CapturedPayloadState {
  if (value === 'AVAILABLE' || value === 'OMITTED_TOO_LARGE' || value === 'CAPTURE_FAILED') {
    return value;
  }
  throw new Error('invalid payload state');
}

function isUsage(value: unknown): value is CallCapturedEvent['usage'] {
  return (
    isObject(value) &&
    ['input', 'output', 'cacheRead', 'cacheWrite'].every(
      (key) => typeof value[key] === 'number' && Number.isFinite(value[key]),
    )
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return isObject(error) && error.code === code;
}
