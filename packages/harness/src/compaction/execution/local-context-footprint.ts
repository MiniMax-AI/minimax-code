import { Buffer } from 'node:buffer';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import { projectAgentMessagesForModel } from '@mavis/agent-core/pi-turn-runner';
import { countProjectedReplayMessages, createDefaultTokenEstimator } from '@mavis/context-manager';

import type {
  ContextFootprint,
  ContextFootprintSource,
  PairedContextFootprint,
} from '../algorithm/context-footprint.js';
import type { ContextUsageAnchorKey, ContextUsageAnchorState } from './usage-anchor.js';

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
  measurePair(input: {
    readonly beforeMessages: readonly AgentMessage[];
    readonly afterMessages: readonly AgentMessage[];
  }): PairedContextFootprint;
  /** measure() plus its token source and the anchored split. Never used for admission. */
  measureDetailed(messages: readonly AgentMessage[]): DetailedContextFootprint;
}

export function createLocalContextFootprintMeasurer(
  options: LocalContextFootprintOptions,
): LocalContextFootprintMeasurer {
  const tools = options.tools ?? [];
  const estimator = createDefaultTokenEstimator();
  // The fixed context is serialized once per measurer: here it fails closed on an
  // unserializable tool, and the same text is priced and wrapped around every measurement.
  const serializedTools = strictStringify(tools);
  // `JSON.stringify({ systemPrompt, tools, messages })` is exactly this envelope around the
  // serialized messages. JSON.stringify never emits a lone surrogate, so the UTF-8 lengths
  // of the parts add up to the length of the whole.
  const envelopeBytes = Buffer.byteLength(
    `{"systemPrompt":${strictStringify(options.systemPrompt ?? '')},"tools":${serializedTools},"messages":}`,
    'utf8',
  );
  let fixedTokens: number | undefined;
  /** Only a local estimate prices the fixed context; an anchored prompt already contains it. */
  const countFixedTokens = (): number => {
    fixedTokens ??= estimator.estimateMessages([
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

  const serializedBytesOf = (projected: ProjectedMessages): number =>
    envelopeBytes + Buffer.byteLength(strictStringify(projected), 'utf8');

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
    const projected = projectForModel(messages);
    const serializedBytes = serializedBytesOf(projected);
    const match = options.usageAnchor?.state.resolve({
      key: options.usageAnchor.key,
      historyEpoch: options.usageAnchor.historyEpoch,
      messages,
    });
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
    throw new TypeError('Context footprint input must be JSON serializable.', { cause });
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
