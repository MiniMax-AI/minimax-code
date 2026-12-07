import type { AgentMessage as PiAgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import {
  streamSimple,
  type Api,
  type AssistantMessage,
  type TextContent,
  type UserMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import type { PiEventWriter } from '@mavis/agent-core/pi-turn-runner';
import {
  RespDataType,
  type AgentMessage,
  type RespData,
} from '@mavis/agent-core/protocol/agent-message';
import { RuntimeEventType, type IRuntimeEvent } from '@mavis/protocol';

import {
  applyToolCalibration,
  buildContextUsageMeasurement,
  estimatePreparedContext,
} from './context-usage.js';
import {
  ContextUsageCalibrationCoordinator,
  type ContextUsageToolCalibration,
} from './token-counting/context-usage-calibration.js';
import {
  buildContextUsageProviderDiagnostics,
} from './token-counting/context-usage-provider-diagnostics.js';
import type {
  ContextUsageDebugMeasurement,
  ContextUsageMeasurement,
  ContextUsageProviderUsage,
  ContextUsageSnapshot,
  PreparedContextEstimate,
  PromptRange,
} from './context-usage-types.js';
import type { RemoteTokenCounter } from './token-counting/remote-token-counter.js';
import { matchNativeResponse } from './context-usage-response.js';

interface PreparedMeasurement {
  seq: number;
  modelId: string;
  model: Model<Api>;
  response?: AssistantMessage;
  responseObservation?: Promise<void>;
  estimate: Promise<PreparedContextEstimate>;
  toolCalibration?: ContextUsageToolCalibration;
  toolCalibrationRequest?: Promise<ContextUsageToolCalibration | undefined>;
  toolCalibrationInput?: {
    context: Context;
    model: Model<Api>;
  };
  diagnosticInput?: {
    context: Context;
    model: Model<Api>;
    exactProviderPayload?: unknown;
    streamOptions?: SimpleStreamOptions;
  };
  diagnosticsStarted?: boolean;
  diagnosticsRequest?: Promise<void>;
}

type ContextUsageTurnTrackerArgs = [
  contextWindowTokens: number,
  promptRanges: readonly PromptRange[],
  onDebugMeasurement?: (measurement: ContextUsageDebugMeasurement) => void,
  calibrationCoordinator?: ContextUsageCalibrationCoordinator,
  providerDiagnosticCounter?: RemoteTokenCounter,
  requireProviderAnchor?: boolean,
];

/**
 * Captures the Context prepared for each provider call and decorates completed
 * assistant frames. Product snapshots use the message usage anchor and never
 * capture the Provider wire payload or wait for Context Usage remote checks.
 */
export class ContextUsageTurnTracker {
  private readonly contextWindowTokens: number;
  private readonly promptRanges: readonly PromptRange[];
  private readonly onDebugMeasurement?: (measurement: ContextUsageDebugMeasurement) => void;
  private readonly calibrationCoordinator?: ContextUsageCalibrationCoordinator;
  private readonly providerDiagnosticCounter?: RemoteTokenCounter;
  private readonly requireProviderAnchor: boolean;
  private measurementSeq = 0;
  private latestMeasurement: PreparedMeasurement | undefined;

  constructor(...args: ContextUsageTurnTrackerArgs) {
    const [
      contextWindowTokens,
      promptRanges,
      onDebugMeasurement,
      calibrationCoordinator,
      providerDiagnosticCounter,
      requireProviderAnchor = false,
    ] = args;
    this.contextWindowTokens = contextWindowTokens;
    this.promptRanges = promptRanges;
    this.onDebugMeasurement = onDebugMeasurement;
    this.calibrationCoordinator = calibrationCoordinator;
    this.providerDiagnosticCounter = providerDiagnosticCounter;
    this.requireProviderAnchor = requireProviderAnchor;
  }

  wrapStreamFn(inner?: StreamFn, fetchFn?: typeof fetch): StreamFn {
    const base = inner ?? streamSimple;
    return ((model, context, options) => {
      const streamOptions = options as SimpleStreamOptions | undefined;
      const measurement = this.prepareMeasurement(model, context, streamOptions, fetchFn);
      this.latestMeasurement = measurement;
      this.startToolCalibration(measurement, {
        context,
        model,
        ...(streamOptions ? { streamOptions } : {}),
        ...(fetchFn ? { fetchFn } : {}),
      });
      const stream = this.invokeStream({ base, model, context, options, measurement });
      // result() does not consume events. The completed wire frame is emitted after this
      // promise settles, so retain signatures before the bridge's display conversion.
      measurement.responseObservation = observeNativeResponse(stream, measurement);
      return stream;
    }) as StreamFn;
  }

  private prepareMeasurement(
    model: Model<Api>,
    context: Context,
    streamOptions: SimpleStreamOptions | undefined,
    fetchFn?: typeof fetch,
  ): PreparedMeasurement {
    const seq = ++this.measurementSeq;
    const diagnosticInput = this.providerDiagnosticCounter
      ? buildDiagnosticInput(context, model, streamOptions, fetchFn)
      : undefined;
    const toolCalibrationInput = this.calibrationCoordinator
      ? buildToolCalibrationInput(context, model)
      : undefined;
    const toolCalibration = this.calibrationCoordinator?.getCachedToolCalibration({
      context,
      model,
    });
    return {
      seq,
      modelId: model.id,
      model,
      estimate: estimatePreparedContextAsync(context, this.promptRanges, model),
      ...(toolCalibration ? { toolCalibration } : {}),
      ...(toolCalibrationInput ? { toolCalibrationInput } : {}),
      ...(diagnosticInput ? { diagnosticInput } : {}),
    };
  }

  private startToolCalibration(
    measurement: PreparedMeasurement,
    input: Parameters<ContextUsageCalibrationCoordinator['calibrateTools']>[0],
  ): void {
    if (!this.calibrationCoordinator || measurement.toolCalibration) return;
    const request = this.calibrationCoordinator.calibrateTools(input);
    measurement.toolCalibrationRequest = observeToolCalibration(request, measurement);
  }

  private invokeStream(input: {
    base: StreamFn;
    model: Model<Api>;
    context: Context;
    options: SimpleStreamOptions | undefined;
    measurement: PreparedMeasurement;
  }) {
    const { base, model, context, options, measurement } = input;
    const diagnosticInput = measurement.diagnosticInput;
    if (!diagnosticInput) return base(model, context, options);
    const originalOnPayload = options?.onPayload;
    const captureOnPayload: NonNullable<SimpleStreamOptions['onPayload']> = async (
      payload,
      payloadModel,
    ) => {
      const transformed = await originalOnPayload?.(payload, payloadModel);
      diagnosticInput.exactProviderPayload = transformed ?? payload;
      return transformed;
    };
    return base(model, context, { ...options, onPayload: captureOnPayload });
  }

  async decorateRuntimeEvent(event: IRuntimeEvent): Promise<IRuntimeEvent> {
    const parsed = parseDecoratableEvent(event);
    if (!parsed) return event;
    const measurement = this.latestMeasurement;
    if (!measurement) return event;
    const providerUsage = readProviderUsage(parsed.message.usage);
    if (!providerAnchorIsAccepted(this.requireProviderAnchor, providerUsage)) return event;

    const rawPrepared = await resolvePreparedEstimate(measurement);
    if (!rawPrepared || measurement.seq !== this.measurementSeq) return event;
    const response = matchNativeResponse(measurement.response, parsed.message);
    const toolCalibration = this.getToolCalibration(measurement);
    if (measurement.seq !== this.measurementSeq) return event;
    const prepared = applyToolCalibration(rawPrepared, toolCalibration?.tokens);
    const measurementResult = buildTrackedMeasurement({
      contextWindowTokens: this.contextWindowTokens,
      requireProviderAnchor: this.requireProviderAnchor,
      prepared,
      rawPrepared,
      providerUsage,
      toolCalibration,
      toolCalibrationPending: measurement.toolCalibrationRequest !== undefined,
      toolCalibrationFingerprint: this.getPendingFingerprint(measurement, toolCalibration),
      retainedTail: [response ?? wireAssistantToTokenEstimateMessage(parsed.message)],
      ...(response ? { retainedTailModel: measurement.model } : {}),
    });

    this.emitDebugMeasurement(measurementResult.debug);
    this.startProviderDiagnostics(measurement, parsed.message, prepared, measurementResult.debug);
    return decorateEvent({
      event,
      respData: parsed.respData,
      message: parsed.message,
      measurementResult,
      measurement,
    });
  }

  private getPendingFingerprint(
    measurement: PreparedMeasurement,
    calibration: ContextUsageToolCalibration | undefined,
  ): string | undefined {
    if (calibration || !measurement.toolCalibrationRequest || !measurement.toolCalibrationInput)
      return undefined;
    return this.calibrationCoordinator?.getToolFingerprint(measurement.toolCalibrationInput);
  }

  private getToolCalibration(
    measurement: PreparedMeasurement,
  ): ContextUsageToolCalibration | undefined {
    if (measurement.toolCalibration) return measurement.toolCalibration;
    if (!measurement.toolCalibrationInput || !this.calibrationCoordinator) return undefined;
    return this.calibrationCoordinator.getCachedToolCalibration(measurement.toolCalibrationInput);
  }

  private emitDebugMeasurement(measurement: ContextUsageDebugMeasurement): void {
    try {
      this.onDebugMeasurement?.(measurement);
    } catch {
      // Debug capture must never affect the turn or the product snapshot.
    }
  }

  private startProviderDiagnostics(
    measurement: PreparedMeasurement,
    message: AgentMessage,
    prepared: PreparedContextEstimate,
    debug: ContextUsageDebugMeasurement,
  ): void {
    if (
      !this.providerDiagnosticCounter ||
      !measurement.diagnosticInput ||
      measurement.diagnosticsStarted ||
      (message.tool_calls?.length ?? 0) > 0
    ) {
      return;
    }
    measurement.diagnosticsStarted = true;
    measurement.diagnosticsRequest = this.runProviderDiagnostics(
      measurement,
      prepared,
      debug,
      this.providerDiagnosticCounter,
    );
  }

  private async runProviderDiagnostics(
    measurement: PreparedMeasurement,
    prepared: PreparedContextEstimate,
    debug: ContextUsageDebugMeasurement,
    counter: RemoteTokenCounter,
  ): Promise<void> {
    if (!measurement.diagnosticInput) return;
    try {
      const providerDiagnostics = await buildContextUsageProviderDiagnostics({
        ...measurement.diagnosticInput,
        promptRanges: this.promptRanges,
        prepared,
        counter,
        ...(debug.providerInputAnchor === undefined
          ? {}
          : { providerInputAnchor: debug.providerInputAnchor }),
      });
      if (measurement.seq !== this.measurementSeq) return;
      this.emitDebugMeasurement({ ...debug, providerDiagnostics });
    } catch {
      // Optional diagnostics must never affect the turn.
    }
  }
}

async function observeNativeResponse(
  stream: ReturnType<StreamFn>,
  measurement: PreparedMeasurement,
): Promise<void> {
  try {
    const resolved = await stream;
    measurement.response = await resolved.result();
  } catch {
    // Observation must not change delivery; old adapters can still use the wire estimate.
  }
}

async function estimatePreparedContextAsync(
  context: Context,
  promptRanges: readonly PromptRange[],
  model: Model<Api>,
): Promise<PreparedContextEstimate> {
  await Promise.resolve();
  return estimatePreparedContext(context, promptRanges, model);
}

function buildDiagnosticInput(
  context: Context,
  model: Model<Api>,
  streamOptions: SimpleStreamOptions | undefined,
  fetchFn?: typeof fetch,
): PreparedMeasurement['diagnosticInput'] {
  return {
    context: {
      systemPrompt: context.systemPrompt,
      tools: [...(context.tools ?? [])],
      messages: [...(context.messages ?? [])],
    },
    model,
    ...(streamOptions ? { streamOptions } : {}),
    ...(fetchFn ? { fetchFn } : {}),
  };
}

function buildToolCalibrationInput(
  context: Context,
  model: Model<Api>,
): PreparedMeasurement['toolCalibrationInput'] {
  return {
    context: {
      systemPrompt: '',
      tools: [...(context.tools ?? [])],
      messages: [],
    },
    model,
  };
}

async function observeToolCalibration(
  request: Promise<ContextUsageToolCalibration>,
  measurement: PreparedMeasurement,
): Promise<ContextUsageToolCalibration | undefined> {
  try {
    const result = await request;
    measurement.toolCalibration = result;
    return result;
  } catch {
    return undefined;
  }
}

interface ParsedDecoratableEvent {
  respData: RespData;
  message: AgentMessage;
}

function parseDecoratableEvent(event: IRuntimeEvent): ParsedDecoratableEvent | undefined {
  if (event.type !== RuntimeEventType.STREAM_RESP) return undefined;
  const raw = event.payload?.stream_resp;
  if (typeof raw !== 'string' || !raw) return undefined;
  const respData = parseRespData(raw);
  const message = respData?.agent_message;
  return respData?.type === RespDataType.AgentMessage && message
    ? { respData, message }
    : undefined;
}

function providerAnchorIsAccepted(
  requireProviderAnchor: boolean,
  providerUsage: ContextUsageProviderUsage | undefined,
): boolean {
  return (
    !requireProviderAnchor ||
    (hasProviderInputAnchor(providerUsage) &&
      Number.isFinite(providerUsage?.contextWindow) &&
      (providerUsage?.contextWindow ?? 0) > 0)
  );
}

async function resolvePreparedEstimate(
  measurement: PreparedMeasurement,
): Promise<PreparedContextEstimate | undefined> {
  try {
    return await measurement.estimate;
  } catch {
    return undefined;
  }
}

function buildTrackedMeasurement(input: {
  contextWindowTokens: number;
  requireProviderAnchor: boolean;
  prepared: PreparedContextEstimate;
  rawPrepared: PreparedContextEstimate;
  providerUsage: ContextUsageProviderUsage | undefined;
  toolCalibration: ContextUsageToolCalibration | undefined;
  toolCalibrationPending: boolean;
  toolCalibrationFingerprint: string | undefined;
  retainedTail: readonly PiAgentMessage[];
  retainedTailModel?: Model<Api>;
}): ContextUsageMeasurement {
  let result = buildContextUsageMeasurement({
    contextWindowTokens:
      input.requireProviderAnchor && input.providerUsage?.contextWindow
        ? input.providerUsage.contextWindow
        : input.contextWindowTokens,
    prepared: input.prepared,
    providerUsage: input.providerUsage,
    retainedTail: input.retainedTail,
    ...(input.retainedTailModel ? { retainedTailModel: input.retainedTailModel } : {}),
  });
  const localToolsTokens =
    input.rawPrepared.components.find((component) => component.kind === 'TOOLS')?.tokens ?? 0;
  const toolCalibrationDebug = buildToolCalibrationDebug({
    calibration: input.toolCalibration,
    pending: input.toolCalibrationPending,
    fingerprint: input.toolCalibrationFingerprint,
    localTokens: localToolsTokens,
  });
  if (toolCalibrationDebug) {
    result = {
      ...result,
      debug: { ...result.debug, toolCalibration: toolCalibrationDebug },
    };
  }
  return result;
}

function buildToolCalibrationDebug(input: {
  calibration: ContextUsageToolCalibration | undefined;
  pending: boolean;
  fingerprint: string | undefined;
  localTokens: number;
}): ContextUsageDebugMeasurement['toolCalibration'] {
  if (input.calibration) {
    return {
      fingerprint: input.calibration.fingerprint,
      status: input.calibration.status,
      localTokens: input.localTokens,
      ...(input.calibration.tokens === undefined
        ? {}
        : { calibratedTokens: input.calibration.tokens }),
    };
  }
  if (!input.pending) return undefined;
  return {
    fingerprint: input.fingerprint ?? '',
    status: 'PENDING',
    localTokens: input.localTokens,
  };
}

/**
 * `stream_resp` 的 wire 形状，对齐 IDL 的 `archon_protocol.ContextUsage`。
 *
 * 内存里的快照用 camelCase（这个字段最初是 Electron 本地字段，从不上云），而
 * archon-server 是把这一帧反序列化进 IDL 生成的 Go 结构体、json tag 全是 snake_case。
 * 直接序列化快照会让 `context_window_tokens` / `used_tokens` / `total_count_source`
 * 三个键对不上而被静默置零，只有 `components` 活下来——因为它的键名和内层
 * `kind` / `tokens` 两种拼写恰好一致。落库后 used_tokens=0、context_window_tokens=0
 * 还会让前端的环整个不渲染。
 */
interface WireContextUsage {
  context_window_tokens: number;
  used_tokens: number;
  total_count_source: string;
  components: { kind: string; tokens: number }[];
}

function toWireContextUsage(snapshot: ContextUsageSnapshot): WireContextUsage {
  return {
    context_window_tokens: snapshot.contextWindowTokens,
    used_tokens: snapshot.usedTokens,
    total_count_source: snapshot.totalCountSource,
    components: snapshot.components.map((component) => ({
      kind: component.kind,
      tokens: component.tokens,
    })),
  };
}

/** `agent_message` 的 wire 形状：`context_usage` 按 IDL 用 snake_case。 */
type WireAgentMessage = Omit<AgentMessage, 'context_usage'> & {
  context_usage: WireContextUsage;
};

function decorateEvent(input: {
  event: IRuntimeEvent;
  respData: RespData;
  message: AgentMessage;
  measurementResult: ContextUsageMeasurement;
  measurement: PreparedMeasurement;
}): IRuntimeEvent {
  const { event, respData, message, measurementResult, measurement } = input;
  const telemetry = buildTelemetry(event, measurement, measurementResult);
  // 要序列化的对象按 wire 形状单独定型，不用 `as unknown as` 绕过类型检查：
  // AgentMessage.context_usage 是 camelCase 的内存形状，wire 必须符合 IDL 的 snake_case。
  const agentMessage: WireAgentMessage = {
    ...message,
    context_usage: toWireContextUsage(measurementResult.snapshot),
    ...(telemetry ? { context_usage_telemetry: telemetry } : {}),
  };
  const wire = { ...respData, agent_message: agentMessage };
  return {
    ...event,
    payload: { ...event.payload, stream_resp: JSON.stringify(wire) },
  };
}

function buildTelemetry(
  event: IRuntimeEvent,
  measurement: PreparedMeasurement,
  measurementResult: ContextUsageMeasurement,
) {
  if (!event.turn_id || !measurement.modelId) return undefined;
  return {
    trigger: 'terminal' as const,
    turnId: event.turn_id,
    model: measurement.modelId,
    localTokens: measurementResult.debug.rawPreparedTokens,
    ...(measurementResult.debug.providerInputAnchor === undefined
      ? {}
      : { providerTokens: measurementResult.debug.providerInputAnchor }),
    ...(measurementResult.debug.divergence.signedRate === null
      ? {}
      : { divergenceRate: measurementResult.debug.divergence.signedRate }),
    ...(measurementResult.debug.toolCalibration
      ? { toolCalibrationStatus: measurementResult.debug.toolCalibration.status }
      : {}),
  };
}

export function withContextUsageEventWriter(
  delegate: PiEventWriter,
  tracker: ContextUsageTurnTracker,
): PiEventWriter {
  return {
    async pushRuntime(event): Promise<void> {
      await delegate.pushRuntime(await tracker.decorateRuntimeEvent(event));
    },
    async appendEvents(events): Promise<void> {
      const decorated: IRuntimeEvent[] = [];
      for (const event of events) {
        decorated.push(await tracker.decorateRuntimeEvent(event));
      }
      await delegate.appendEvents(decorated);
    },
  };
}

function parseRespData(raw: string): RespData | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as RespData) : undefined;
  } catch {
    return undefined;
  }
}

function readProviderUsage(usage: AgentMessage['usage']): ContextUsageProviderUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const raw = usage as AgentMessage['usage'] & {
    input_tokens?: unknown;
    output_tokens?: unknown;
  };
  return {
    ...(typeof raw.input_tokens === 'number' ? { input: raw.input_tokens } : {}),
    ...(typeof raw.output_tokens === 'number' ? { output: raw.output_tokens } : {}),
    ...(typeof raw.cache_read === 'number' ? { cacheRead: raw.cache_read } : {}),
    ...(typeof raw.cache_write === 'number' ? { cacheWrite: raw.cache_write } : {}),
    ...(typeof raw.total_tokens === 'number' ? { total: raw.total_tokens } : {}),
    ...(typeof raw.context_tokens === 'number' ? { contextTokens: raw.context_tokens } : {}),
    ...(typeof raw.context_window === 'number' ? { contextWindow: raw.context_window } : {}),
  };
}

function hasProviderInputAnchor(usage: ContextUsageProviderUsage | undefined): boolean {
  return [usage?.input, usage?.cacheRead, usage?.cacheWrite].some(
    (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
  );
}

/**
 * 仅供 BPE 估算：每个 assistant 字段对应独立文本块，保留逐字段编码与一次消息开销。
 * 不用于 provider replay；wire 消息没有 PI assistant 的模型元数据，不能伪造它们。
 */
function wireAssistantToTokenEstimateMessage(message: AgentMessage): UserMessage {
  const content: TextContent[] = [];
  if (message.thinking_content) {
    content.push({ type: 'text', text: message.thinking_content });
  }
  if (message.msg_content) {
    content.push({ type: 'text', text: message.msg_content });
  }
  for (const toolCall of message.tool_calls ?? []) {
    content.push(
      { type: 'text', text: toolCall.tool_name },
      {
        type: 'text',
        text: JSON.stringify(parseJsonValue(toolCall.tool_call_args)) ?? 'undefined',
      },
    );
  }
  return { role: 'user', content, timestamp: message.timestamp ?? 0 };
}

function parseJsonValue(raw: string | undefined): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}
