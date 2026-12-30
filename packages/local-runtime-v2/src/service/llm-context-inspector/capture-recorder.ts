import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { promisify } from 'node:util';
import { gunzip as gunzipCallback } from 'node:zlib';
import type { AgentEvent, StreamFn } from '@earendil-works/pi-agent-core';
import type {
  Api,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import type {
  LLMCallScope,
  LLMCallSettledEvent,
  LlmCaptureAgentEventSource,
  LlmCaptureRecorder,
} from '@mavis/agent-core/pi-turn-runner';
import { isAuxiliaryTokenCountFetchActive } from '@mavis/harness';

import type { CapturedPayload, ExpectedToolIdentity, SettledCallRecord } from './contracts.js';
import {
  createProviderResponseAssembler,
  type ProviderResponseAssembler,
} from './provider-response-reassembler.js';

const CAPTURED_SCOPE: LLMCallScope = 'agent';
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_READ_BYTES = 64 * 1024 * 1024;
const gunzipAsync = promisify(gunzipCallback);
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface CapturePayloadLimits {
  readonly maxPayloadBytes: number;
  readonly maxRequestReadBytes: number;
}

interface ActiveLogicalCall {
  readonly startedAtMs: number;
  readonly captureEpoch: number;
  readonly apiId: string;
  readonly limits: CapturePayloadLimits;
  response: ProviderResponseAssembler;
  /** Reset by each physical attempt, so both describe the final attempt. */
  attemptStartedAtMs?: number;
  firstEventAtMs?: number;
  acceptRequest(payload: CapturedPayload): void;
}

const ACTIVE_LOGICAL_CALL = new AsyncLocalStorage<ActiveLogicalCall>();

export function wrapResolvedFetchForCapture(baseFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    const active = ACTIVE_LOGICAL_CALL.getStore();
    if (active && !isAuxiliaryTokenCountFetchActive()) {
      const payload = await readRequestPayload(input, init, active.limits);
      active.response = createProviderResponseAssembler(
        active.apiId,
        active.limits.maxPayloadBytes,
      );
      active.acceptRequest(payload);
    }
    return baseFetch(input, init);
  };
}

export interface LlmCaptureRecorderWithFetch extends LlmCaptureRecorder {
  wrapFetch(baseFetch: typeof fetch): typeof fetch;
}

interface LlmCaptureSink {
  persistSettledCall(record: SettledCallRecord): Promise<void>;
  recordToolStarted(input: {
    readonly sessionId: string;
    readonly callId: string;
    readonly toolCallId: string;
    readonly startedAtMs: number;
    readonly child?: { readonly parentToolCallId: string; readonly toolName: string };
  }): Promise<void>;
  recordToolCompleted(input: {
    readonly sessionId: string;
    readonly callId: string;
    readonly toolCallId: string;
    readonly endedAtMs: number;
    readonly isError: boolean;
  }): Promise<void>;
}

export interface LlmCaptureRecorderOptions {
  readonly sessionId: string;
  readonly turnId: string;
  readonly sink: LlmCaptureSink;
  readonly captureState: () => { readonly enabled: boolean; readonly epoch: number };
  /** Awaited before each Call reads `captureState`, e.g. to learn the Session's Agent. */
  readonly prepare?: () => Promise<void>;
  readonly nowMs: () => number;
  /** @internal */
  readonly maxPayloadBytes?: number;
  /** @internal */
  readonly maxRequestReadBytes?: number;
}

/**
 * Captures one logical Call with the request of its final attempt. A Call that
 * failed is kept too (marked `outcome: 'error'`) so the rejected request body
 * can be inspected; earlier retried attempts are never kept.
 */
export function createLlmCaptureRecorder(
  options: LlmCaptureRecorderOptions,
): LlmCaptureRecorderWithFetch {
  let candidate: LogicalCallCandidate | undefined;
  const persistedCallIds = new Set<string>();
  const pending = new Set<Promise<void>>();
  const toolOwners = new Map<string, ToolOwner | null>();
  let agentEventSource: LlmCaptureAgentEventSource | undefined;
  let unsubscribeAgent: (() => void) | undefined;
  const limits: CapturePayloadLimits = {
    maxPayloadBytes: options.maxPayloadBytes ?? MAX_PAYLOAD_BYTES,
    maxRequestReadBytes: options.maxRequestReadBytes ?? MAX_REQUEST_READ_BYTES,
  };

  return {
    wrapLogicalStreamFn(inner: StreamFn, settings: { scope: LLMCallScope }): StreamFn {
      if (settings.scope !== CAPTURED_SCOPE) return inner;
      return (async (model, context, streamOptions?: SimpleStreamOptions) => {
        await safePrepare(options.prepare);
        const capture = safeCaptureState(options.captureState);
        if (!capture.enabled) return inner(model, context, streamOptions);
        ensureToolEventSubscription();

        const startedAtMs = options.nowMs();
        const apiId = String(model.api);
        const active: ActiveLogicalCall = {
          startedAtMs,
          captureEpoch: capture.epoch,
          apiId,
          limits,
          response: createProviderResponseAssembler(apiId, limits.maxPayloadBytes),
          acceptRequest(request) {
            active.attemptStartedAtMs = options.nowMs();
            active.firstEventAtMs = undefined;
            candidate = {
              startedAtMs,
              captureEpoch: capture.epoch,
              apiId,
              request,
              active,
            };
          },
        };
        candidate = {
          startedAtMs,
          captureEpoch: capture.epoch,
          apiId,
          request: { state: 'CAPTURE_FAILED' },
          active,
        };
        const callerObserver = streamOptions?.onProviderStreamEvent;
        const observedOptions: SimpleStreamOptions = {
          ...(streamOptions ?? {}),
          onProviderStreamEvent: (event, eventModel) => {
            if (active.firstEventAtMs === undefined) active.firstEventAtMs = options.nowMs();
            active.response.observe(event);
            callProviderEventObserver(callerObserver, event, eventModel);
          },
        };
        const source = await ACTIVE_LOGICAL_CALL.run(active, () =>
          inner(model, context, observedOptions),
        );
        return withActiveContext(source, active);
      }) as StreamFn;
    },

    wrapFetch(baseFetch: typeof fetch): typeof fetch {
      return wrapResolvedFetchForCapture(baseFetch);
    },

    observeCallSettled(event: LLMCallSettledEvent): void {
      const settled = candidate;
      candidate = undefined;
      if (!shouldPersist(event, settled)) return;
      persistedCallIds.add(event.callId);
      const failed = event.final.outcome === 'error';
      const expectedTools = failed ? [] : (event.expectedTools ?? []);
      bindExpectedTools(toolOwners, event.callId, expectedTools);
      const persist = persistSettledCallIgnoringFailure(options.sink, {
        sessionId: options.sessionId,
        turnId: options.turnId,
        callId: event.callId,
        providerId: event.provider,
        modelId: event.model,
        apiId: settled.apiId,
        startedAtMs: settled.startedAtMs,
        durationMs: Math.max(0, options.nowMs() - settled.startedAtMs),
        attemptCount: Math.max(1, event.requestAttempts),
        ...attemptTiming(settled.active),
        request: settled.request,
        response: settled.active.response.snapshot(),
        ...(event.usage ? { usage: event.usage } : {}),
        expectedTools,
        captureEpoch: settled.captureEpoch,
        ...(failed ? { outcome: 'error' as const } : {}),
      });
      pending.add(persist);
    },

    observeAgentEvents(source: LlmCaptureAgentEventSource): void {
      agentEventSource = source;
    },

    async drain(): Promise<void> {
      unsubscribeAgent?.();
      unsubscribeAgent = undefined;
      await Promise.all([...pending]);
    },
  };

  function shouldPersist(
    event: LLMCallSettledEvent,
    settled: LogicalCallCandidate | undefined,
  ): settled is LogicalCallCandidate {
    if (event.scope !== CAPTURED_SCOPE || event.final.outcome === 'abort') return false;
    if (!settled || persistedCallIds.has(event.callId)) return false;
    const current = safeCaptureState(options.captureState);
    return current.enabled && current.epoch === settled.captureEpoch;
  }

  function observeToolEvent(event: AgentEvent): void {
    if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end') return;
    if (event.type === 'tool_execution_start') bindChildTool(event);
    const owner = toolOwners.get(event.toolCallId);
    if (!owner || owner.toolName !== event.toolName) return;
    const observedAtMs = options.nowMs();
    if (event.type === 'tool_execution_end') toolOwners.delete(event.toolCallId);
    const persist =
      event.type === 'tool_execution_start'
        ? persistIgnoringFailure(() =>
            options.sink.recordToolStarted({
              sessionId: options.sessionId,
              callId: owner.callId,
              toolCallId: event.toolCallId,
              startedAtMs: observedAtMs,
              ...(owner.parentToolCallId
                ? { child: { parentToolCallId: owner.parentToolCallId, toolName: owner.toolName } }
                : {}),
            }),
          )
        : persistIgnoringFailure(() =>
            options.sink.recordToolCompleted({
              sessionId: options.sessionId,
              callId: owner.callId,
              toolCallId: event.toolCallId,
              endedAtMs: observedAtMs,
              isError: event.isError,
            }),
          );
    pending.add(persist);
  }

  /**
   * A PTC child has a host-assigned ID that no Response declares. It belongs to
   * the Call that owns its parent while that parent is still running; a child
   * of an unknown parent stays unobserved like any other orphan event.
   */
  function bindChildTool(event: Extract<AgentEvent, { type: 'tool_execution_start' }>): void {
    const parentToolCallId = event.parentToolCallId;
    if (!parentToolCallId || toolOwners.has(event.toolCallId)) return;
    const parent = toolOwners.get(parentToolCallId);
    if (!parent || parent.parentToolCallId) return;
    toolOwners.set(event.toolCallId, {
      callId: parent.callId,
      toolName: event.toolName,
      parentToolCallId,
    });
  }

  function ensureToolEventSubscription(): void {
    if (unsubscribeAgent || !agentEventSource) return;
    try {
      unsubscribeAgent = agentEventSource.subscribe(observeToolEvent);
    } catch {
      // Capture observation is best-effort and cannot change provider behavior.
    }
  }
}

interface ToolOwner {
  readonly callId: string;
  readonly toolName: string;
  readonly parentToolCallId?: string;
}

function attemptTiming(active: ActiveLogicalCall): {
  attemptStartedAtMs?: number;
  firstEventAtMs?: number;
} {
  return {
    ...(active.attemptStartedAtMs === undefined
      ? {}
      : { attemptStartedAtMs: active.attemptStartedAtMs }),
    ...(active.firstEventAtMs === undefined ? {} : { firstEventAtMs: active.firstEventAtMs }),
  };
}

interface LogicalCallCandidate {
  readonly startedAtMs: number;
  readonly captureEpoch: number;
  readonly apiId: string;
  readonly request: CapturedPayload;
  readonly active: ActiveLogicalCall;
}

function withActiveContext(
  source: AssistantMessageEventStream,
  active: ActiveLogicalCall,
): AssistantMessageEventStream {
  return {
    [Symbol.asyncIterator]() {
      const iterator = ACTIVE_LOGICAL_CALL.run(active, () => source[Symbol.asyncIterator]());
      const wrapped: AsyncIterator<AssistantMessageEvent> = {
        next: (...args) => ACTIVE_LOGICAL_CALL.run(active, () => iterator.next(...args)),
      };
      const returnFromIterator = iterator.return?.bind(iterator);
      if (returnFromIterator) {
        wrapped.return = (...args) =>
          ACTIVE_LOGICAL_CALL.run(active, () => returnFromIterator(...args));
      }
      const throwIntoIterator = iterator.throw?.bind(iterator);
      if (throwIntoIterator) {
        wrapped.throw = (...args) =>
          ACTIVE_LOGICAL_CALL.run(active, () => throwIntoIterator(...args));
      }
      return wrapped;
    },
    result: () => ACTIVE_LOGICAL_CALL.run(active, () => source.result()),
  } as AssistantMessageEventStream;
}

async function persistSettledCallIgnoringFailure(
  sink: LlmCaptureSink,
  record: SettledCallRecord,
): Promise<void> {
  try {
    await sink.persistSettledCall(record);
  } catch {
    // Capture persistence is best-effort and cannot change Call settlement.
  }
}

async function persistIgnoringFailure(operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch {
    // Tool timing is best-effort and cannot change Agent behavior.
  }
}

function bindExpectedTools(
  owners: Map<string, ToolOwner | null>,
  callId: string,
  tools: readonly ExpectedToolIdentity[],
): void {
  owners.clear();
  for (const tool of tools) {
    if (owners.has(tool.toolCallId)) {
      owners.set(tool.toolCallId, null);
      continue;
    }
    owners.set(tool.toolCallId, { callId, toolName: tool.toolName });
  }
}

async function readRequestPayload(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  limits: CapturePayloadLimits,
): Promise<CapturedPayload> {
  try {
    const body = init?.body;
    const encodings = readContentEncodings(input, init);
    if (typeof body === 'string') {
      return readStringRequestPayload(body, encodings, limits);
    }
    const binary = readBinaryBody(body);
    if (!binary) return { state: 'CAPTURE_FAILED' };
    if (encodings.length === 0) {
      if (binary.byteLength > limits.maxRequestReadBytes) {
        return { state: 'OMITTED_TOO_LARGE', byteLength: binary.byteLength };
      }
      return decodeUtf8RequestPayload(binary, limits.maxPayloadBytes);
    }
    if (isSingleGzipEncoding(encodings)) {
      return await decompressGzipRequestPayload(binary, limits);
    }
    return { state: 'CAPTURE_FAILED' };
  } catch {
    return { state: 'CAPTURE_FAILED' };
  }
}

function readStringRequestPayload(
  body: string,
  encodings: readonly string[],
  limits: CapturePayloadLimits,
): CapturedPayload {
  if (encodings.length > 0) return { state: 'CAPTURE_FAILED' };
  const byteLength = byteLengthOf(body);
  if (byteLength > limits.maxRequestReadBytes || byteLength > limits.maxPayloadBytes) {
    return { state: 'OMITTED_TOO_LARGE', byteLength };
  }
  return { state: 'AVAILABLE', json: body, byteLength };
}

function readBinaryBody(body: RequestInit['body']): Uint8Array | undefined {
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return undefined;
}

function readContentEncodings(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): readonly string[] {
  const requestHeaders = input instanceof Request ? input.headers : undefined;
  const initHeaders = init?.headers;
  if (!requestHeaders && initHeaders === undefined) return [];
  const merged = new Headers(requestHeaders);
  if (initHeaders !== undefined) {
    new Headers(initHeaders).forEach((value, key) => merged.set(key, value));
  }
  const raw = merged.get('content-encoding');
  if (!raw) return [];
  return raw
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(isNonIdentityEncoding);
}

function isNonIdentityEncoding(token: string): boolean {
  return token.length > 0 && token !== 'identity';
}

function isSingleGzipEncoding(encodings: readonly string[]): boolean {
  return encodings.length === 1 && (encodings[0] === 'gzip' || encodings[0] === 'x-gzip');
}

async function decompressGzipRequestPayload(
  compressed: Uint8Array,
  limits: CapturePayloadLimits,
): Promise<CapturedPayload> {
  if (compressed.byteLength > limits.maxRequestReadBytes) {
    return { state: 'OMITTED_TOO_LARGE' };
  }
  try {
    const decompressed = await gunzipAsync(compressed, {
      maxOutputLength: limits.maxPayloadBytes,
    });
    return decodeUtf8RequestPayload(decompressed, limits.maxPayloadBytes);
  } catch (error) {
    return isBufferTooLargeError(error)
      ? { state: 'OMITTED_TOO_LARGE' }
      : { state: 'CAPTURE_FAILED' };
  }
}

function decodeUtf8RequestPayload(bytes: Uint8Array, maxPayloadBytes: number): CapturedPayload {
  const byteLength = bytes.byteLength;
  if (byteLength > maxPayloadBytes) {
    return { state: 'OMITTED_TOO_LARGE', byteLength };
  }
  const json = UTF8_FATAL_DECODER.decode(bytes);
  return { state: 'AVAILABLE', json, byteLength };
}

function isBufferTooLargeError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ERR_BUFFER_TOO_LARGE'
  );
}

function byteLengthOf(value: string): number {
  try {
    return Buffer.byteLength(value, 'utf8');
  } catch {
    return value.length;
  }
}

async function safePrepare(prepare: (() => Promise<void>) | undefined): Promise<void> {
  try {
    await prepare?.();
  } catch {
    // Capture must never block or fail the provider call.
  }
}

function safeCaptureState(read: () => { readonly enabled: boolean; readonly epoch: number }): {
  readonly enabled: boolean;
  readonly epoch: number;
} {
  try {
    const state = read();
    return {
      enabled: state.enabled === true,
      epoch: Number.isFinite(state.epoch) ? state.epoch : Number.NaN,
    };
  } catch {
    return { enabled: false, epoch: Number.NaN };
  }
}

function callProviderEventObserver(
  observer: SimpleStreamOptions['onProviderStreamEvent'],
  event: unknown,
  model: Model<Api>,
): void {
  try {
    observer?.(event, model);
  } catch {
    // Capture and caller observation are isolated from provider behavior.
  }
}
