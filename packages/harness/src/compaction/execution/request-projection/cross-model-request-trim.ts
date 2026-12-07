import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import {
  hasThinkingPrefixBinding,
  projectAgentMessagesForModel,
} from '@mavis/agent-core/pi-turn-runner';
import {
  countMessagesWithVisualPricing,
  countProjectedReplayMessages,
  estimateImageBlockTokens,
  resolveCompactionTokenBudget,
} from '@mavis/context-manager';

import {
  omitMessageMediaForRequest,
  trimToolResultBodyForRequest,
} from '../../algorithm/history-reduction.js';

/**
 * Start trimming pre-switch bloat once pre-switch assistant/tool/media tokens
 * exceed 65% of the target model's automatic trigger, leaving a 35% buffer for
 * fixed system/tool context and cross-tokenizer expansion.
 */
const PRE_SWITCH_HIGH_WATERMARK_PERCENT = 65;
const PRE_SWITCH_TARGET_WATERMARK_PERCENT = 50;
const PROTECTED_RECENT_TOOL_ROUNDS = 5;

export interface CrossModelRequestTrimInput<T extends AgentMessage> {
  readonly messages: readonly T[];
  readonly model: Model<Api>;
}

interface PreSwitchWindow {
  readonly measureStart: number;
  readonly switchIndex: number;
  readonly compactedAt?: number;
}

/**
 * Request-only fallback trim across a model switch.
 *
 * Prefix-bound models skip request-only trimming (just like `projectRequestMedia`)
 * so signed thinking prefixes—including sibling Messages models and C->A->B->A
 * switches—stay byte-identical until durable compaction replaces history.
 *
 * For non-prefix-bound models, the decision depends strictly on the immutable
 * pre-switch segment `messages[0 .. switchIndex]` before any whole-request media
 * guard runs, and excludes plain-text user messages so transient Turn markers
 * (`tool-search-context`) commute byte-for-byte.
 */
export function projectCrossModelRequestTrim<T extends AgentMessage>(
  input: CrossModelRequestTrimInput<T>,
): { readonly messages: T[]; readonly trimmedCount: number } {
  const { messages, model } = input;
  if (hasThinkingPrefixBinding(model)) {
    return { messages: [...messages], trimmedCount: 0 };
  }
  const window = resolvePreSwitchWindow(messages, model);
  if (!window) return { messages: [...messages], trimmedCount: 0 };

  const { automaticTriggerAt } = resolveCompactionTokenBudget({
    contextWindow: model.contextWindow,
    configuredMaxOutputTokens: model.maxTokens,
  });
  if (!(automaticTriggerAt > 0)) return { messages: [...messages], trimmedCount: 0 };

  const highWatermark = Math.max(
    1,
    Math.floor((automaticTriggerAt * PRE_SWITCH_HIGH_WATERMARK_PERCENT) / 100),
  );
  const targetWatermark = Math.max(
    1,
    Math.floor((automaticTriggerAt * PRE_SWITCH_TARGET_WATERMARK_PERCENT) / 100),
  );

  const tokenByIndex = new Map<number, number>();
  let remainingTokens = 0;
  for (let index = window.measureStart; index <= window.switchIndex; index += 1) {
    const message = messages[index];
    if (!isFreshMessage(message, window.compactedAt)) continue;
    const tokens = pricePreSwitchMessage(message, model);
    tokenByIndex.set(index, tokens);
    remainingTokens += tokens;
  }

  if (remainingTokens <= highWatermark) {
    return { messages: [...messages], trimmedCount: 0 };
  }

  const working = [...messages];
  const { olderIndices, recentIndices } = partitionTrimCandidates(working, window);
  const state = { working, tokenByIndex, remainingTokens, targetWatermark, trimmedCount: 0 };

  trimPass(state, olderIndices, model);
  if (state.remainingTokens > highWatermark) {
    trimPass(state, recentIndices, model);
  }

  return state.trimmedCount === 0
    ? { messages: [...messages], trimmedCount: 0 }
    : { messages: state.working, trimmedCount: state.trimmedCount };
}

interface TrimMutationState<T extends AgentMessage> {
  readonly working: T[];
  readonly tokenByIndex: Map<number, number>;
  remainingTokens: number;
  readonly targetWatermark: number;
  trimmedCount: number;
}

function trimPass<T extends AgentMessage>(
  state: TrimMutationState<T>,
  indices: readonly number[],
  model: Model<Api>,
): void {
  for (const index of indices) {
    if (state.remainingTokens <= state.targetWatermark) return;
    const current = state.working[index];
    if (!current) continue;
    const omitted = omitMessageMediaForRequest(current);
    if (omitted.omittedCount > 0) {
      applyTrimReplacement(state, index, omitted.message as T, model);
    }
  }
  for (const index of indices) {
    if (state.remainingTokens <= state.targetWatermark) return;
    const current = state.working[index];
    if (!current) continue;
    const trimmed = trimToolResultBodyForRequest(current);
    if (trimmed) {
      applyTrimReplacement(state, index, trimmed as T, model);
    }
  }
}

function applyTrimReplacement<T extends AgentMessage>(
  state: TrimMutationState<T>,
  index: number,
  candidate: T,
  model: Model<Api>,
): void {
  const beforeTokens = state.tokenByIndex.get(index) ?? 0;
  const afterTokens = pricePreSwitchMessage(candidate, model);
  if (afterTokens >= beforeTokens) return;
  state.working[index] = candidate;
  state.tokenByIndex.set(index, afterTokens);
  state.remainingTokens -= beforeTokens - afterTokens;
  state.trimmedCount += 1;
}

function partitionTrimCandidates(
  messages: readonly AgentMessage[],
  window: PreSwitchWindow,
): { readonly olderIndices: number[]; readonly recentIndices: number[] } {
  const toolAssistantIndices: number[] = [];
  for (let index = window.measureStart; index <= window.switchIndex; index += 1) {
    const message = messages[index];
    if (!isFreshMessage(message, window.compactedAt)) continue;
    if (isToolCallAssistant(message)) toolAssistantIndices.push(index);
  }
  const protectedStart =
    toolAssistantIndices.length >= PROTECTED_RECENT_TOOL_ROUNDS
      ? (toolAssistantIndices[toolAssistantIndices.length - PROTECTED_RECENT_TOOL_ROUNDS] ??
        window.switchIndex + 1)
      : window.measureStart;

  const olderIndices: number[] = [];
  const recentIndices: number[] = [];
  for (let index = window.measureStart; index <= window.switchIndex; index += 1) {
    if (!isFreshMessage(messages[index], window.compactedAt)) continue;
    if (index < protectedStart) olderIndices.push(index);
    else recentIndices.push(index);
  }
  return { olderIndices, recentIndices };
}

function pricePreSwitchMessage(message: AgentMessage, model: Model<Api>): number {
  if (message.role === 'assistant') {
    if (!isReplayableAssistant(message)) return 0;
    const projected = projectAgentMessagesForModel([message], model).messages;
    return countProjectedReplayMessages(projected, model);
  }
  if (message.role === 'toolResult' || message.role === 'custom') {
    return countMessagesWithVisualPricing([message], model);
  }
  if (message.role === 'user') {
    return priceUserMediaBlocks(message, model);
  }
  return 0;
}

function priceUserMediaBlocks(message: AgentMessage, model: Model<Api>): number {
  const content: unknown = Reflect.get(message, 'content');
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const type: unknown = Reflect.get(block, 'type');
    if (type === 'image' || type === 'video') {
      total += estimateImageBlockTokens(block as Record<string, unknown>, { model });
    }
  }
  return total;
}

function resolvePreSwitchWindow(
  messages: readonly AgentMessage[],
  model: Model<Api>,
): PreSwitchWindow | undefined {
  const boundary = resolveFreshCompactionBoundary(messages);
  if (!boundary) return undefined;

  const lastForeignAssistant = findLastForeignAssistantIndex(messages, boundary, model);
  if (lastForeignAssistant === -1) return undefined;
  const switchIndex = endOfToolRound(messages, lastForeignAssistant);
  if (switchIndex <= boundary.firstFreshIndex) return undefined;

  return {
    measureStart: boundary.firstFreshIndex,
    switchIndex,
    ...(boundary.compactedAt === undefined ? {} : { compactedAt: boundary.compactedAt }),
  };
}

function findLastForeignAssistantIndex(
  messages: readonly AgentMessage[],
  boundary: { readonly firstFreshIndex: number; readonly compactedAt?: number },
  model: Model<Api>,
): number {
  let found = -1;
  for (let index = boundary.firstFreshIndex; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isFreshMessage(message, boundary.compactedAt) || !isReplayableAssistant(message)) continue;
    if (hasModelIdentity(message) && !matchesTargetModel(message, model)) found = index;
  }
  return found;
}

function endOfToolRound(messages: readonly AgentMessage[], assistantIndex: number): number {
  let end = assistantIndex;
  while (messages[end + 1]?.role === 'toolResult') end += 1;
  return end;
}

function resolveFreshCompactionBoundary(messages: readonly AgentMessage[]):
  | {
      readonly firstFreshIndex: number;
      readonly compactedAt?: number;
    }
  | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (!candidate || candidate.role !== 'compactionSummary') continue;
    const keptCount: unknown = Reflect.get(candidate, 'keptMessageCount');
    if (keptCount !== undefined) {
      if (typeof keptCount !== 'number' || !Number.isSafeInteger(keptCount) || keptCount < 0) {
        return undefined;
      }
      return { firstFreshIndex: index + 1 + keptCount };
    }
    if (!Number.isFinite(candidate.timestamp)) return undefined;
    return { firstFreshIndex: index + 1, compactedAt: candidate.timestamp };
  }
  return { firstFreshIndex: 0 };
}

function isFreshMessage(
  message: AgentMessage | undefined,
  compactedAt: number | undefined,
): message is AgentMessage {
  if (!message) return false;
  return (
    compactedAt === undefined ||
    (Number.isFinite(message.timestamp) && message.timestamp > compactedAt)
  );
}

function isReplayableAssistant(
  message: AgentMessage,
): message is Extract<AgentMessage, { readonly role: 'assistant' }> {
  return (
    message.role === 'assistant' &&
    message.stopReason !== 'error' &&
    message.stopReason !== 'aborted'
  );
}

function isToolCallAssistant(message: AgentMessage): boolean {
  return (
    isReplayableAssistant(message) &&
    Array.isArray(message.content) &&
    message.content.some((block) => block.type === 'toolCall')
  );
}

function hasModelIdentity(message: Extract<AgentMessage, { readonly role: 'assistant' }>): boolean {
  return (
    typeof message.provider === 'string' &&
    message.provider.length > 0 &&
    typeof message.api === 'string' &&
    message.api.length > 0 &&
    typeof message.model === 'string' &&
    message.model.length > 0
  );
}

function matchesTargetModel(
  message: Extract<AgentMessage, { readonly role: 'assistant' }>,
  model: Model<Api>,
): boolean {
  return (
    message.provider === model.provider && message.api === model.api && message.model === model.id
  );
}
