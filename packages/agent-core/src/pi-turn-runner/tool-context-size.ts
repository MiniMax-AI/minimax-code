import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  capturePlainJsonSnapshot,
  matchesPlainJsonSnapshot,
  type PlainJsonSnapshot,
} from './assembly-fingerprint.js';

const UNSERIALIZABLE_PLACEHOLDER = '[unserializable]';
const MAX_ARGUMENT_SNAPSHOT_NODES = 128;

const TOOL_CONTEXT_TOKEN_BUCKETS = [
  16, 64, 256, 1_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000,
];
const TOOL_CONTEXT_BYTE_BUCKETS = [
  64, 256, 1_000, 4_000, 16_000, 64_000, 256_000, 1_000_000, 4_000_000, 16_000_000,
];

export function createToolContextHistogramBucketsByName(): Record<string, number[]> {
  return {
    pi_tool_operation_result_tokens: [...TOOL_CONTEXT_TOKEN_BUCKETS],
    pi_tool_io_bytes: [...TOOL_CONTEXT_BYTE_BUCKETS],
    pi_tool_operation_result_bytes: [...TOOL_CONTEXT_BYTE_BUCKETS],
    pi_tool_context_resident_bytes: [...TOOL_CONTEXT_BYTE_BUCKETS],
  };
}

export interface ToolContextSizeEstimator {
  estimateTextTokens(text: string): number;
  estimateVisualTokens(): number;
}

export interface MeasuredToolValue {
  bytes: number;
  tokens?: number;
}

export interface ToolContextContribution {
  argumentBytes: number;
  argumentTokens?: number;
  resultBytes: number;
  resultTokens?: number;
}

export interface ToolContextBreakdown extends ToolContextContribution {
  itemCount: number;
  byTool: ReadonlyMap<string, ToolContextContribution>;
  largest?: {
    kind: 'arguments' | 'result';
    toolName: string;
    bytes: number;
    tokens?: number;
  };
}

type MutableToolContextBreakdown = Omit<ToolContextBreakdown, 'byTool'> & {
  byTool: Map<string, ToolContextContribution>;
};

interface CachedArgumentMeasurement {
  readonly snapshot: PlainJsonSnapshot;
  readonly bytes: number;
  tokensByEstimator?: WeakMap<ToolContextSizeEstimator, number>;
}

interface CachedTextMeasurement {
  readonly text: string;
  readonly bytes: number;
  tokensByEstimator?: WeakMap<ToolContextSizeEstimator, number>;
}

interface CachedBinaryBytes {
  readonly data: string;
  readonly bytes: number;
}

const argumentMeasurementCache = new WeakMap<object, CachedArgumentMeasurement>();
const textBlockMeasurementCache = new WeakMap<object, CachedTextMeasurement>();
const stringResultMeasurementCache = new WeakMap<object, CachedTextMeasurement>();
const binaryBlockBytesCache = new WeakMap<object, CachedBinaryBytes>();

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'undefined';
  } catch {
    return UNSERIALIZABLE_PLACEHOLDER;
  }
}

function tryEstimateTextTokens(
  text: string,
  estimator: ToolContextSizeEstimator,
): number | undefined {
  try {
    const tokens = estimator.estimateTextTokens(text);
    return Number.isFinite(tokens) && tokens >= 0 ? tokens : undefined;
  } catch {
    // Observability is fail-open: retain the byte count and omit tokens.
    return undefined;
  }
}

function measureText(text: string, estimator?: ToolContextSizeEstimator): MeasuredToolValue {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (!estimator) return { bytes };
  const tokens = tryEstimateTextTokens(text, estimator);
  return tokens === undefined ? { bytes } : { bytes, tokens };
}

function measureOwnedText(
  owner: object,
  text: string,
  cache: WeakMap<object, CachedTextMeasurement>,
  estimator?: ToolContextSizeEstimator,
): MeasuredToolValue {
  let entry = cache.get(owner);
  if (!entry || entry.text !== text) {
    const measured = measureText(text, estimator);
    entry = {
      text,
      bytes: measured.bytes,
      ...(estimator && measured.tokens !== undefined
        ? { tokensByEstimator: new WeakMap([[estimator, measured.tokens]]) }
        : {}),
    };
    cache.set(owner, entry);
    return measured;
  }

  if (!estimator) return { bytes: entry.bytes };
  const cachedTokens = entry.tokensByEstimator?.get(estimator);
  if (cachedTokens !== undefined) return { bytes: entry.bytes, tokens: cachedTokens };
  const tokens = tryEstimateTextTokens(text, estimator);
  if (tokens === undefined) return { bytes: entry.bytes };
  entry.tokensByEstimator ??= new WeakMap();
  entry.tokensByEstimator.set(estimator, tokens);
  return { bytes: entry.bytes, tokens };
}

function measureOwnedBinaryBytes(owner: object, data: string): number {
  const cached = binaryBlockBytesCache.get(owner);
  if (cached && cached.data === data) return cached.bytes;
  const bytes = Buffer.byteLength(data, 'utf8');
  binaryBlockBytesCache.set(owner, { data, bytes });
  return bytes;
}

export function measureToolArguments(
  value: unknown,
  estimator?: ToolContextSizeEstimator,
): MeasuredToolValue {
  if (typeof value !== 'object' || value === null) {
    return measureText(safeJsonStringify(value), estimator);
  }

  const cached = argumentMeasurementCache.get(value);
  if (cached && matchesPlainJsonSnapshot(value, cached.snapshot)) {
    if (!estimator) return { bytes: cached.bytes };
    const cachedTokens = cached.tokensByEstimator?.get(estimator);
    if (cachedTokens !== undefined) return { bytes: cached.bytes, tokens: cachedTokens };
    const tokens = tryEstimateTextTokens(safeJsonStringify(value), estimator);
    if (tokens === undefined) return { bytes: cached.bytes };
    cached.tokensByEstimator ??= new WeakMap();
    cached.tokensByEstimator.set(estimator, tokens);
    return { bytes: cached.bytes, tokens };
  }

  const measured = measureText(safeJsonStringify(value), estimator);
  const snapshot = capturePlainJsonSnapshot(value, MAX_ARGUMENT_SNAPSHOT_NODES);
  if (snapshot) {
    argumentMeasurementCache.set(value, {
      snapshot,
      bytes: measured.bytes,
      ...(estimator && measured.tokens !== undefined
        ? { tokensByEstimator: new WeakMap([[estimator, measured.tokens]]) }
        : {}),
    });
  } else {
    argumentMeasurementCache.delete(value);
  }
  return measured;
}

export function measureToolResult(
  value: unknown,
  estimator?: ToolContextSizeEstimator,
): MeasuredToolValue {
  const content = extractResultContent(value);
  if (typeof content === 'string') {
    if (typeof value === 'object' && value !== null) {
      return measureOwnedText(value, content, stringResultMeasurementCache, estimator);
    }
    return measureText(content, estimator);
  }
  if (!Array.isArray(content)) return measureText('', estimator);

  let bytes = 0;
  let tokens = estimator ? 0 : undefined;
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = rawBlock as { type?: unknown; text?: unknown; data?: unknown };
    if (block.type === 'text' && typeof block.text === 'string') {
      const measured = measureOwnedText(rawBlock, block.text, textBlockMeasurementCache, estimator);
      bytes += measured.bytes;
      tokens = mergeTokens(tokens, measured.tokens);
    } else if (block.type === 'image' || block.type === 'video') {
      if (typeof block.data === 'string') bytes += measureOwnedBinaryBytes(rawBlock, block.data);
      if (tokens !== undefined && estimator) {
        try {
          const visualTokens = estimator.estimateVisualTokens();
          tokens =
            Number.isFinite(visualTokens) && visualTokens >= 0 ? tokens + visualTokens : undefined;
        } catch {
          tokens = undefined;
        }
      }
    }
  }
  return tokens === undefined ? { bytes } : { bytes, tokens };
}

export function measureToolContext(
  messages: readonly AgentMessage[],
  estimator?: ToolContextSizeEstimator,
  normalizeToolName: (toolName: string) => string = (toolName) => toolName,
): ToolContextBreakdown {
  const toolNamesByCallId = new Map<string, string>();
  const breakdown: MutableToolContextBreakdown = {
    argumentBytes: 0,
    ...(estimator ? { argumentTokens: 0 } : {}),
    resultBytes: 0,
    ...(estimator ? { resultTokens: 0 } : {}),
    itemCount: 0,
    byTool: new Map(),
  };

  for (const message of messages) {
    if (message.role === 'assistant') {
      const content = (message as AgentMessage & { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as {
          type?: unknown;
          id?: unknown;
          name?: unknown;
          arguments?: unknown;
        };
        if (block.type !== 'toolCall' || typeof block.name !== 'string') continue;
        const toolName = safeNormalizeToolName(block.name, normalizeToolName);
        if (typeof block.id === 'string') toolNamesByCallId.set(block.id, toolName);
        addMeasurement(
          breakdown,
          toolName,
          'arguments',
          measureToolArguments(block.arguments, estimator),
          estimator !== undefined,
        );
      }
      continue;
    }

    if (message.role === 'toolResult') {
      const result = message as AgentMessage & { toolCallId?: unknown };
      const toolName =
        typeof result.toolCallId === 'string'
          ? (toolNamesByCallId.get(result.toolCallId) ?? 'unknown')
          : 'unknown';
      addMeasurement(
        breakdown,
        toolName,
        'result',
        measureToolResult(message, estimator),
        estimator !== undefined,
      );
    }
  }

  return breakdown;
}

function extractResultContent(value: unknown): unknown {
  if (typeof value === 'string' || Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return '';
  return (value as { content?: unknown }).content ?? '';
}

function safeNormalizeToolName(
  toolName: string,
  normalizeToolName: (toolName: string) => string,
): string {
  try {
    const normalized = normalizeToolName(toolName);
    return normalized || 'unknown';
  } catch {
    return 'unknown';
  }
}

function emptyContribution(withTokens: boolean): ToolContextContribution {
  return {
    argumentBytes: 0,
    ...(withTokens ? { argumentTokens: 0 } : {}),
    resultBytes: 0,
    ...(withTokens ? { resultTokens: 0 } : {}),
  };
}

function addMeasurement(
  breakdown: MutableToolContextBreakdown,
  toolName: string,
  kind: 'arguments' | 'result',
  measured: MeasuredToolValue,
  withTokens: boolean,
): void {
  const contribution = breakdown.byTool.get(toolName) ?? emptyContribution(withTokens);
  const bytesKey = kind === 'arguments' ? 'argumentBytes' : 'resultBytes';
  const tokensKey = kind === 'arguments' ? 'argumentTokens' : 'resultTokens';

  breakdown[bytesKey] += measured.bytes;
  contribution[bytesKey] += measured.bytes;
  breakdown[tokensKey] = mergeTokens(breakdown[tokensKey], measured.tokens);
  contribution[tokensKey] = mergeTokens(contribution[tokensKey], measured.tokens);
  breakdown.byTool.set(toolName, contribution);
  breakdown.itemCount += 1;

  const candidate = {
    kind,
    toolName,
    bytes: measured.bytes,
    ...(measured.tokens !== undefined ? { tokens: measured.tokens } : {}),
  };
  if (!breakdown.largest || measurementScore(candidate) > measurementScore(breakdown.largest)) {
    breakdown.largest = candidate;
  }
}

function mergeTokens(current: number | undefined, next: number | undefined): number | undefined {
  if (current === undefined || next === undefined) return undefined;
  return current + next;
}

function measurementScore(value: MeasuredToolValue): number {
  return value.tokens ?? value.bytes;
}
