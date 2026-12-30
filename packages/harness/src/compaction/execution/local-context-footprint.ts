import { Buffer } from 'node:buffer';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import {
  hasExternalRequestMediaRefs,
  projectAgentMessagesForModel,
} from '@mavis/agent-core/pi-turn-runner';
import {
  countProjectedReplayMessages,
  createDefaultTokenEstimator,
  type TokenEstimator,
} from '@mavis/context-manager';

import type {
  ContextFootprint,
  ContextFootprintSource,
  PairedContextFootprint,
} from '../algorithm/context-footprint.js';
import {
  readCachedElementJsonBytes,
  readCachedSystemPromptJsonBytes,
  readCachedToolsSerialization,
} from './footprint-serialization-cache.js';
import type { ContextUsageAnchorKey, ContextUsageAnchorState } from './usage-anchor.js';

// Representative wire length of `mm_file://<file_id>` once the File API patcher replaces inline base64.
const EXTERNALIZED_MEDIA_REF_STUB = 'mm_file://00000000000000000000000000000000';

function projectExternalizedMediaWireStubs<T extends { readonly content?: unknown }>(
  messages: readonly T[],
): readonly T[] {
  let anyChanged = false;
  const next = messages.map((message) => {
    const content = message.content;
    if (!Array.isArray(content)) return message;
    let msgChanged = false;
    const nextBlocks = content.map((block) => {
      if (
        !block ||
        typeof block !== 'object' ||
        (block as { readonly type?: unknown }).type !== 'image' ||
        typeof (block as { readonly data?: unknown }).data !== 'string' ||
        (block as { readonly data: string }).data.length <= EXTERNALIZED_MEDIA_REF_STUB.length
      ) {
        return block;
      }
      msgChanged = true;
      return {
        ...(block as Record<string, unknown>),
        data: EXTERNALIZED_MEDIA_REF_STUB,
      };
    });
    if (!msgChanged) return message;
    anyChanged = true;
    return { ...message, content: nextBlocks };
  });
  return anyChanged ? next : messages;
}

interface LocalContextFootprintOptions {
  readonly model: Model<Api>;
  readonly systemPrompt?: string;
  readonly tools?: readonly unknown[];
  readonly usageAnchor?: {
    readonly state: ContextUsageAnchorState;
    readonly key: ContextUsageAnchorKey;
    readonly historyEpoch: number;
  };
}

export type { ContextFootprintSource };

/**
 * `measurePair()` measures both sides with `measureFresh()` and never consults a usage
 * anchor, so a paired footprint is a local estimate by construction - even for a measurer
 * whose `measure()` is anchored.
 *
 * Reported results carry this constant instead of a repeated literal so the claim has one
 * owner: if `measurePair` ever gains an anchor, this is the single line that has to change.
 */
export const PAIRED_FOOTPRINT_SOURCE: ContextFootprintSource = 'local_estimate';

/**
 * The same numbers measure() returns, plus where they came from and how the anchored
 * branch split them.
 *
 * Debug and diagnostics only: nothing on the admission path reads it, and it never
 * changes what measure() decides. It exists so a downstream consumer can tell a
 * Provider-measured value from a local estimate instead of guessing from the number,
 * and so "the panel said 30% and then compaction fired" can be explained.
 */
export interface DetailedContextFootprint extends ContextFootprint {
  readonly source: ContextFootprintSource;
  /** Provider-measured prompt of the request that produced the anchored response. */
  readonly anchoredPromptTokens?: number;
  /** Local replay estimate of the anchored assistant and every message after it. */
  readonly estimatedSuffixTokens?: number;
}

export interface LocalContextFootprintMeasurer {
  measure(messages: readonly AgentMessage[]): ContextFootprint;
  measureSerializedBytes(messages: readonly AgentMessage[]): number;
  measurePair(input: {
    readonly beforeMessages: readonly AgentMessage[];
    readonly afterMessages: readonly AgentMessage[];
  }): PairedContextFootprint;
  /** measure() plus its token source and the anchored split. Never used for admission. */
  measureDetailed(messages: readonly AgentMessage[]): DetailedContextFootprint;
}

// Buffer.byteLength('{"systemPrompt":,,"tools":,"messages":}') without values:
// '{"systemPrompt":' (16) + ',"tools":' (9) + ',"messages":}' (13) = 38 UTF-8 bytes.
const ENVELOPE_WRAPPER_UTF8_BYTES = 38;
const FOOTPRINT_SERIALIZE_ERROR = 'Context footprint input must be JSON serializable.';

export function createLocalContextFootprintMeasurer(
  options: LocalContextFootprintOptions,
): LocalContextFootprintMeasurer {
  const tools = options.tools ?? [];
  let estimator: TokenEstimator | undefined;
  const getEstimator = (): TokenEstimator => {
    estimator ??= createDefaultTokenEstimator();
    return estimator;
  };

  // The fixed context is serialized once per measurer (reusing cached UTF-8 bytes when
  // tools are unchanged plain schemas): here it fails closed on an unserializable tool,
  // and the same text is priced and wrapped around every measurement.
  const { serialized: serializedTools, utf8Bytes: toolsUtf8Bytes } = readCachedToolsSerialization(
    tools,
    strictStringify,
  );
  const systemPromptUtf8Bytes = readCachedSystemPromptJsonBytes(
    options.systemPrompt ?? '',
    strictStringify,
  );
  // `JSON.stringify({ systemPrompt, tools, messages })` is exactly this envelope around the
  // serialized messages. JSON.stringify never emits a lone surrogate, so the UTF-8 lengths
  // of the parts add up to the length of the whole.
  const envelopeBytes = ENVELOPE_WRAPPER_UTF8_BYTES + systemPromptUtf8Bytes + toolsUtf8Bytes;

  let fixedTokens: number | undefined;
  /** Only a local estimate prices the fixed context; an anchored prompt already contains it. */
  const countFixedTokens = (): number => {
    fixedTokens ??= getEstimator().estimateMessages([
      ...(options.systemPrompt ? [textMessage(options.systemPrompt)] : []),
      ...(tools.length > 0 ? [textMessage(serializedTools)] : []),
    ]);
    return fixedTokens;
  };

  type ProjectedMessages = ReturnType<typeof projectAgentMessagesForModel>['messages'];

  const projectForModel = (messages: readonly AgentMessage[]): ProjectedMessages =>
    projectAgentMessagesForModel(messages, options.model).messages;

  /**
   * The single token-counting path, shared with checkpoint candidate selection. The full
   * local estimate and the anchored suffix both go through it, so a visual block is priced
   * by its real dimensions on either branch. Keeping a second copy of this arithmetic on the
   * anchored branch is exactly how the trigger and the donut drifted apart.
   */
  const countProjected = (projected: ProjectedMessages): number =>
    countProjectedReplayMessages(projected, options.model);

  const externalizesMedia = hasExternalRequestMediaRefs(options.model);
  const serializedBytesOf = (projected: ProjectedMessages): number =>
    envelopeBytes +
    serializedJsonArrayBytes(
      externalizesMedia ? projectExternalizedMediaWireStubs(projected) : projected,
      FOOTPRINT_SERIALIZE_ERROR,
    );

  const measureSerializedBytes = (messages: readonly AgentMessage[]): number => {
    const serializedBytes = serializedBytesOf(projectForModel(messages));
    validateFootprint(0, serializedBytes);
    return serializedBytes;
  };

  const estimateLocally = (
    projected: ProjectedMessages,
    serializedBytes: number,
  ): ContextFootprint => {
    const inputTokens = countFixedTokens() + countProjected(projected);
    validateFootprint(inputTokens, serializedBytes);
    return { inputTokens, serializedBytes };
  };

  const measureFresh = (messages: readonly AgentMessage[]): ContextFootprint => {
    const projected = projectForModel(messages);
    return estimateLocally(projected, serializedBytesOf(projected));
  };

  /** Only the prompt baseline is provider-measured; the entire new suffix is estimated. */
  const measureDetailed = (messages: readonly AgentMessage[]): DetailedContextFootprint => {
    const match = options.usageAnchor?.state.resolve({
      key: options.usageAnchor.key,
      historyEpoch: options.usageAnchor.historyEpoch,
      messages,
    });
    const projected = projectForModel(messages);
    const serializedBytes = serializedBytesOf(projected);
    if (!match) return { ...estimateLocally(projected, serializedBytes), source: 'local_estimate' };
    // The anchored prompt already contains the fixed context and every message before the
    // anchor, so neither is priced again. Keep the assistant with its tool results while
    // projecting, otherwise results are filtered as orphans. Output billing is not an input
    // measure: hidden reasoning may never be replayed. Count the actual replay text of this
    // entire suffix instead.
    const suffix = projectForModel([match.anchoredMessage, ...match.trailingMessages]);
    const estimatedSuffixTokens = countProjected(suffix);
    const inputTokens = match.absoluteTokens + estimatedSuffixTokens;
    validateFootprint(inputTokens, serializedBytes);
    return {
      inputTokens,
      serializedBytes,
      source: 'provider_anchor',
      anchoredPromptTokens: match.absoluteTokens,
      estimatedSuffixTokens,
    };
  };

  const measure = (messages: readonly AgentMessage[]): ContextFootprint => {
    const detailed = measureDetailed(messages);
    return { inputTokens: detailed.inputTokens, serializedBytes: detailed.serializedBytes };
  };

  return {
    measure,
    measureSerializedBytes,
    measureDetailed,
    measurePair: ({ beforeMessages, afterMessages }) => ({
      before: measureFresh(beforeMessages),
      after: measureFresh(afterMessages),
    }),
  };
}

function textMessage(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: 0 };
}

function strictStringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('value is undefined');
    return serialized;
  } catch (cause) {
    throw new TypeError(FOOTPRINT_SERIALIZE_ERROR, { cause });
  }
}

function validateFootprint(inputTokens: number, serializedBytes: number): void {
  if (
    !Number.isSafeInteger(inputTokens) ||
    inputTokens < 0 ||
    !Number.isSafeInteger(serializedBytes) ||
    serializedBytes < 0
  ) {
    throw new TypeError('Context footprint must contain non-negative safe integers.');
  }
}

/**
 * Computes `Buffer.byteLength(JSON.stringify(items), 'utf8')` one element at a
 * time so measuring a multi-hundred-MiB image-heavy history never allocates a
 * monolithic JSON string in V8 Large Object Space or hits V8's ~512 MiB string
 * length limit.
 */
function serializedJsonArrayBytes(items: readonly unknown[], errorMessage: string): number {
  if (hasCustomToJson(items)) {
    return Buffer.byteLength(strictJsonStringify(items, errorMessage), 'utf8');
  }
  let total = 2;
  for (let index = 0; index < items.length; index += 1) {
    if (index > 0) total += 1;
    total += serializedArrayElementBytes(items, index, errorMessage);
  }
  return total;
}

/**
 * Computes `Buffer.byteLength(JSON.stringify(context), 'utf8')` for an object
 * carrying a `messages` array property without materializing the full
 * serialized `messages` string at once.
 */
export function serializedContextWithMessagesBytes<
  T extends { readonly messages: readonly unknown[] },
>(context: T, errorMessage: string): number {
  if (hasCustomToJson(context) || hasCustomToJson(context.messages)) {
    return Buffer.byteLength(strictJsonStringify(context, errorMessage), 'utf8');
  }
  const shell = strictJsonStringify({ ...context, messages: [] }, errorMessage);
  return (
    Buffer.byteLength(shell, 'utf8') - 2 + serializedJsonArrayBytes(context.messages, errorMessage)
  );
}

function strictJsonStringify(value: unknown, errorMessage: string): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('value is undefined');
    return serialized;
  } catch (cause) {
    throw new TypeError(errorMessage, { cause });
  }
}

function serializedCustomToJsonElementBytes(item: unknown, index: number): number {
  const key = String(index);
  const wrapped = JSON.stringify({ [key]: item });
  if (wrapped === undefined || wrapped === '{}') return 4;
  const prefixBytes = Buffer.byteLength(`{${JSON.stringify(key)}:`, 'utf8');
  return Buffer.byteLength(wrapped, 'utf8') - prefixBytes - 1;
}

function uncachedArrayElementBytes(item: unknown, index: number): number {
  if (hasCustomToJson(item)) return serializedCustomToJsonElementBytes(item, index);
  const serialized = JSON.stringify(item);
  return serialized === undefined ? 4 : Buffer.byteLength(serialized, 'utf8');
}

function serializedArrayElementBytes(
  items: readonly unknown[],
  index: number,
  errorMessage: string,
): number {
  try {
    if (!(index in items)) return 4;
    const item = items[index];
    if (typeof item === 'object' && item !== null) {
      const cached = readCachedElementJsonBytes(item, (target) =>
        strictJsonStringify(target, errorMessage),
      );
      if (cached !== undefined) return cached;
    }
    return uncachedArrayElementBytes(item, index);
  } catch (cause) {
    throw new TypeError(errorMessage, { cause });
  }
}

function hasCustomToJson(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'toJSON' in value &&
    typeof Reflect.get(value, 'toJSON') === 'function'
  );
}
