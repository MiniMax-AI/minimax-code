import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { readPtcExecutionDetails, type PtcExecutionDetails } from '@mavis/agent-core/tools';

import { readGenuineUserQueryText } from './genuine-user-query.js';

const TOOL_RESULT_REMOVED_TEXT = '[Tool result removed by context compaction.]';
const PTC_RETURN_REMOVED_TEXT = '[run_code return removed by context compaction.]';
const MEDIA_REMOVED_TEXT = '[Media removed by context compaction.]';
const CROSS_MODEL_MEDIA_OMITTED_TEXT = '[Earlier media omitted after model switch.]';
const CROSS_MODEL_TOOL_OMITTED_SUFFIX =
  '\n...[Earlier tool output omitted after model switch; re-read if needed.]';
const DEFAULT_REQUEST_TOOL_PREVIEW_CHARS = 512;

type ToolResultMessage = Extract<AgentMessage, { readonly role: 'toolResult' }>;

interface ToolCallIdentity {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export interface ToolRound {
  readonly assistantIndex: number;
  readonly resultIndexes: readonly number[];
  readonly toolCallsById: ReadonlyMap<string, ToolCallIdentity>;
}

interface HistoryClosure {
  readonly messageIndexes: readonly number[];
}

export interface AllToolResultsCandidate {
  readonly messages: readonly AgentMessage[];
  readonly trimmedResultCount: number;
  readonly trimmedRoundCount: number;
}

export interface AttachmentFreeCandidate {
  readonly messages: readonly AgentMessage[];
  readonly replacedBlockCount: number;
}

/** Hall: every tool result body is replaced; ToolRound pairing stays intact. */
export function buildAllToolResultsCandidate(
  messages: readonly AgentMessage[],
): AllToolResultsCandidate {
  const replacements = new Map<number, ToolResultMessage>();
  let trimmedRoundCount = 0;

  parseToolRounds(messages).forEach((round) => {
    const replacementCountBeforeRound = replacements.size;
    round.resultIndexes.forEach((index) => {
      const message = messages[index];
      if (!message || message.role !== 'toolResult') {
        throw new TypeError('Context compaction history contains an invalid tool result.');
      }
      const callId = readNonEmpty(message, 'toolCallId');
      if (!callId || !round.toolCallsById.get(callId)?.name) return;
      if (isRemovedToolResult(message)) return;
      const ptcDetails = readPtcExecutionDetails(message);
      if (ptcDetails) {
        const replacement = trimPtcToolReturn(message, ptcDetails);
        if (replacement) replacements.set(index, replacement);
        return;
      }
      replacements.set(index, {
        ...message,
        content: [{ type: 'text', text: TOOL_RESULT_REMOVED_TEXT }],
      });
    });
    if (replacements.size > replacementCountBeforeRound) trimmedRoundCount += 1;
  });

  return {
    messages:
      replacements.size === 0
        ? messages
        : messages.map((message, index) => replacements.get(index) ?? message),
    trimmedResultCount: replacements.size,
    trimmedRoundCount,
  };
}

/**
 * Request-only media omission for one message prior to a model switch.
 * Keeps message roles and toolCallId pairing intact while collapsing consecutive placeholders.
 */
export function omitMessageMediaForRequest(message: AgentMessage): {
  readonly message: AgentMessage;
  readonly omittedCount: number;
} {
  if (!canCarryRequestMedia(message)) return { message, omittedCount: 0 };
  const content = Reflect.get(message, 'content');
  if (!Array.isArray(content)) return { message, omittedCount: 0 };
  let omittedCount = 0;
  const nextContent: unknown[] = [];
  for (const block of content) {
    if (!isStructuredMediaBlock(block)) {
      nextContent.push(block);
      continue;
    }
    omittedCount += 1;
    if (!isCrossModelMediaPlaceholder(nextContent.at(-1))) {
      nextContent.push({ type: 'text', text: CROSS_MODEL_MEDIA_OMITTED_TEXT });
    }
  }
  if (omittedCount === 0) return { message, omittedCount: 0 };
  const replacement = { ...message };
  Reflect.set(replacement, 'content', nextContent);
  return { message: replacement, omittedCount };
}

function canCarryRequestMedia(message: AgentMessage): boolean {
  return message.role === 'user' || message.role === 'toolResult' || message.role === 'custom';
}

function isCrossModelMediaPlaceholder(block: unknown): boolean {
  return (
    !!block &&
    typeof block === 'object' &&
    Reflect.get(block, 'type') === 'text' &&
    Reflect.get(block, 'text') === CROSS_MODEL_MEDIA_OMITTED_TEXT
  );
}

/**
 * Request-only truncation of an oversized toolResult prior to a model switch.
 * Preserves PTC host_forced_content and non-return retained facts via trimPtcToolReturn.
 */
export function trimToolResultBodyForRequest(
  message: AgentMessage,
  maxPreviewChars = DEFAULT_REQUEST_TOOL_PREVIEW_CHARS,
): AgentMessage | undefined {
  if (message.role !== 'toolResult' || isRemovedToolResult(message)) return undefined;
  const ptcDetails = readPtcExecutionDetails(message);
  if (ptcDetails) return trimPtcToolReturn(message, ptcDetails);
  const text = extractToolResultText(message);
  if (text === undefined) return undefined;
  if (text.length <= maxPreviewChars + CROSS_MODEL_TOOL_OMITTED_SUFFIX.length) return undefined;
  const preview = sliceValidUtf16Prefix(text, maxPreviewChars);
  return {
    ...message,
    content: [{ type: 'text', text: `${preview}${CROSS_MODEL_TOOL_OMITTED_SUFFIX}` }],
  };
}

function extractToolResultText(message: ToolResultMessage): string | undefined {
  const raw: unknown = Reflect.get(message, 'content');
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return undefined;
  if (raw.some((block) => isStructuredMediaBlock(block))) return undefined;
  const parts: string[] = [];
  for (const block of raw) {
    if (block && typeof block === 'object' && Reflect.get(block, 'type') === 'text') {
      const value = Reflect.get(block, 'text');
      if (typeof value === 'string') parts.push(value);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function sliceValidUtf16Prefix(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text.slice(0, Math.max(0, maxChars));
  const lastCode = text.charCodeAt(maxChars - 1);
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars;
  return text.slice(0, end);
}

export function buildAttachmentFreeCandidate(
  messages: readonly AgentMessage[],
): AttachmentFreeCandidate {
  const replacements = new Map<number, AgentMessage>();
  let replacedBlockCount = 0;

  messages.forEach((message, index) => {
    const content = Reflect.get(message, 'content');
    if (!Array.isArray(content)) return;
    const nextContent = content.filter((block) => {
      if (!isStructuredMediaBlock(block)) return true;
      replacedBlockCount += 1;
      return false;
    });
    if (nextContent.length !== content.length) {
      const replacement = { ...message };
      Reflect.set(
        replacement,
        'content',
        nextContent.length > 0 ? nextContent : [{ type: 'text', text: MEDIA_REMOVED_TEXT }],
      );
      replacements.set(index, replacement);
    }
  });

  return {
    messages:
      replacements.size === 0
        ? messages
        : messages.map((message, index) => replacements.get(index) ?? message),
    replacedBlockCount,
  };
}

export function buildMinimalGenuineQueryCandidate(
  messages: readonly AgentMessage[],
): readonly AgentMessage[] | undefined {
  const text = findLatestGenuineUserQueryText(messages);
  if (text === undefined) return undefined;
  return [{ role: 'user', content: [{ type: 'text', text }], timestamp: 0 }];
}

export function buildMiddleDeletionCandidate(
  messages: readonly AgentMessage[],
  fits: (messages: readonly AgentMessage[]) => boolean,
): readonly AgentMessage[] | undefined {
  const closures = buildHistoryClosures(messages);
  const protectedClosures = collectProtectedClosures(messages, closures);
  const deletionOrder = middleOutOrder(
    closures.flatMap((_closure, index) => (protectedClosures.has(index) ? [] : [index])),
  );
  const afterDeleting = (count: number) =>
    deleteClosurePrefix(messages, closures, deletionOrder, count);
  if (deletionOrder.length === 0) return undefined;
  const first = afterDeleting(1);
  if (fits(first)) return first;
  if (deletionOrder.length === 1) return undefined;
  // Each fits() call estimates the whole candidate, and the earlier one-closure-
  // at-a-time scan over a history of thousands of closures blocked the event
  // loop for minutes. Deleting more closures never grows the request, so measure
  // the protected skeleton once, then binary-search the shortest fitting prefix
  // of the middle-out order.
  let fitting = afterDeleting(deletionOrder.length);
  if (!fits(fitting)) return undefined;
  let tooFew = 1;
  let enough = deletionOrder.length;
  while (enough - tooFew > 1) {
    const count = tooFew + Math.floor((enough - tooFew) / 2);
    const candidate = afterDeleting(count);
    if (fits(candidate)) {
      enough = count;
      fitting = candidate;
    } else {
      tooFew = count;
    }
  }
  return fitting;
}

function deleteClosurePrefix(
  messages: readonly AgentMessage[],
  closures: readonly HistoryClosure[],
  deletionOrder: readonly number[],
  count: number,
): readonly AgentMessage[] {
  const removedIndexes = new Set<number>();
  deletionOrder.slice(0, count).forEach((closureIndex) => {
    closures[closureIndex]?.messageIndexes.forEach((index) => removedIndexes.add(index));
  });
  const candidate = messages.filter((_message, index) => !removedIndexes.has(index));
  parseToolRounds(candidate);
  return candidate;
}

/**
 * The irreducible remainder of middle deletion: closure 0 plus every closure
 * containing a user message. Used for content-free failure diagnostics only.
 */
export function buildProtectedSkeletonCandidate(
  messages: readonly AgentMessage[],
): readonly AgentMessage[] {
  const closures = buildHistoryClosures(messages);
  const protectedClosures = collectProtectedClosures(messages, closures);
  const keptIndexes = new Set<number>();
  closures.forEach((closure, closureIndex) => {
    if (!protectedClosures.has(closureIndex)) return;
    closure.messageIndexes.forEach((index) => keptIndexes.add(index));
  });
  return messages.filter((_message, index) => keptIndexes.has(index));
}

function collectProtectedClosures(
  messages: readonly AgentMessage[],
  closures: readonly HistoryClosure[],
): ReadonlySet<number> {
  const protectedClosures = new Set([0]);
  closures.forEach((closure, closureIndex) => {
    if (closure.messageIndexes.some((messageIndex) => messages[messageIndex]?.role === 'user')) {
      protectedClosures.add(closureIndex);
    }
  });
  return protectedClosures;
}

function isRemovedToolResult(message: ToolResultMessage): boolean {
  const onlyBlock = message.content.length === 1 ? message.content[0] : undefined;
  return (
    onlyBlock?.type === 'text' &&
    (onlyBlock.text === TOOL_RESULT_REMOVED_TEXT || onlyBlock.text === PTC_RETURN_REMOVED_TEXT)
  );
}

function trimPtcToolReturn(
  message: ToolResultMessage,
  details: PtcExecutionDetails,
): ToolResultMessage | undefined {
  const forced = details.host_forced_content;
  const hasNonReturnFact = details.retained_facts.some(
    (fact) => fact.kind !== 'plugin_feedback' && fact.kind !== 'approval',
  );
  if (!forced) {
    if (hasNonReturnFact) return undefined;
    return {
      ...message,
      content: [{ type: 'text', text: PTC_RETURN_REMOVED_TEXT }],
    };
  }
  const onlyBlock = message.content.length === 1 ? message.content[0] : undefined;
  if (onlyBlock?.type !== 'text') return undefined;
  const prefix = forced.endsWith('\n') ? forced : `${forced}\n`;
  if (!onlyBlock.text.startsWith(prefix) || onlyBlock.text.length === prefix.length)
    return undefined;
  return {
    ...message,
    content: [{ type: 'text', text: `${prefix}${PTC_RETURN_REMOVED_TEXT}` }],
  };
}

export interface SettledToolRoundHistory {
  readonly messages: AgentMessage[];
  readonly droppedToolCalls: number;
  readonly droppedToolResults: number;
  readonly droppedAssistantMessages: number;
}

/**
 * Keeps only what pairs under the {@link parseToolRounds} rule: each Assistant tool call with one
 * result among the tool results directly after it. Drops results outside a round, results naming
 * no call of their round or repeating one, calls without id or name, repeated call ids, calls left
 * without a result, and Assistant messages left with no content. Other messages and blocks stay
 * as they are; a round that already pairs keeps its message objects.
 *
 * Stricter than `withoutUnpairedToolCalls` (engine/history/history-records.ts), which rewind and
 * fork use, on purpose: that one follows `isSettledHistoryPrefix` and needs only a call id, while
 * the result here must pass `parseToolRounds`, which also needs a name and unique call ids. A call
 * without a name that has its result stays after rewind or fork and is left out only of the
 * checkpoint input.
 */
export function settleToolRoundHistory(messages: readonly AgentMessage[]): SettledToolRoundHistory {
  const settled: AgentMessage[] = [];
  const counts = { droppedToolCalls: 0, droppedToolResults: 0, droppedAssistantMessages: 0 };
  let start = 0;
  while (start < messages.length) {
    let end = start + 1;
    while (messages[end]?.role === 'toolResult') end += 1;
    settled.push(...settleRoundMessages(messages[start], messages.slice(start + 1, end), counts));
    start = end;
  }
  return { messages: settled, ...counts };
}

function settleRoundMessages(
  head: AgentMessage | undefined,
  results: readonly AgentMessage[],
  counts: {
    droppedToolCalls: number;
    droppedToolResults: number;
    droppedAssistantMessages: number;
  },
): AgentMessage[] {
  if (!head || head.role === 'toolResult') {
    counts.droppedToolResults += results.length + (head ? 1 : 0);
    return [];
  }
  if (head.role !== 'assistant' || !Array.isArray(head.content)) {
    counts.droppedToolResults += results.length;
    return [head];
  }
  const callIds = new Set(
    head.content.flatMap((block) => {
      const call = readToolCallBlock(block);
      return call ? [call] : [];
    }),
  );
  const answered = new Set<string>();
  const paired = results.filter((result) => {
    const callId = readNonEmpty(result, 'toolCallId');
    const keep = callId !== undefined && callIds.has(callId) && !answered.has(callId);
    if (keep) answered.add(callId);
    else counts.droppedToolResults += 1;
    return keep;
  });
  const kept = new Set<string>();
  const content = head.content.filter((block) => {
    if (block.type !== 'toolCall') return true;
    const callId = readToolCallBlock(block);
    const keep = callId !== undefined && answered.has(callId) && !kept.has(callId);
    if (keep) kept.add(callId);
    else counts.droppedToolCalls += 1;
    return keep;
  });
  if (content.length === 0) {
    counts.droppedAssistantMessages += 1;
    return [];
  }
  return [content.length === head.content.length ? head : { ...head, content }, ...paired];
}

/** The id of a tool call block that has both an id and a name. */
function readToolCallBlock(block: object): string | undefined {
  if (Reflect.get(block, 'type') !== 'toolCall') return undefined;
  const id = readNonEmpty(block, 'id');
  return id && readNonEmpty(block, 'name') ? id : undefined;
}

export function parseToolRounds(messages: readonly AgentMessage[]): ToolRound[] {
  const rounds: ToolRound[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    const calls = readRoundToolCalls(message);
    if (!calls) continue;
    const toolCallsById = indexToolCalls(calls);
    const resultIndexes = settleToolRound(messages, index, calls.length, toolCallsById);
    rounds.push({ assistantIndex: index, resultIndexes, toolCallsById });
    index += resultIndexes.length;
  }
  return rounds;
}

function buildHistoryClosures(messages: readonly AgentMessage[]): HistoryClosure[] {
  const roundsByAssistantIndex = new Map(
    parseToolRounds(messages).map((round) => [round.assistantIndex, round] as const),
  );
  const closures: HistoryClosure[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const round = roundsByAssistantIndex.get(index);
    if (!round) {
      closures.push({ messageIndexes: [index] });
      continue;
    }
    closures.push({ messageIndexes: [round.assistantIndex, ...round.resultIndexes] });
    index += round.resultIndexes.length;
  }
  return closures;
}

function findLatestGenuineUserQueryText(messages: readonly AgentMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (!isUserQueryCandidate(message)) continue;
    if (!hasUserQueryProvenance(message)) continue;
    const queryText = readGenuineUserQueryText(message);
    if (!queryText?.trim() || /^\/compact(?:\s|$)/iu.test(queryText.trim())) continue;
    return queryText;
  }
  return undefined;
}

function hasUserQueryProvenance(message: AgentMessage): boolean {
  return (
    Object.hasOwn(message, 'genuineUserQueryText') || Object.hasOwn(message, 'canonicalTextRange')
  );
}

function isUserQueryCandidate(message: AgentMessage): boolean {
  return message.role === 'user' && !Reflect.get(message, 'archonCompaction');
}

function middleOutOrder(closureIndexes: readonly number[]): number[] {
  if (closureIndexes.length === 0) return [];
  const order: number[] = [];
  const middle = Math.floor((closureIndexes.length - 1) / 2);
  for (let distance = 0; order.length < closureIndexes.length; distance += 1) {
    const backward = middle - distance;
    const backwardIndex = closureIndexes[backward];
    if (backwardIndex !== undefined) order.push(backwardIndex);
    if (distance === 0) continue;
    const forward = middle + distance;
    const forwardIndex = closureIndexes[forward];
    if (forwardIndex !== undefined) order.push(forwardIndex);
  }
  return order;
}

function readRoundToolCalls(message: AgentMessage): ToolCallIdentity[] | undefined {
  if (message.role === 'toolResult') {
    throw new TypeError('Context compaction history contains an orphan tool result.');
  }
  if (message.role !== 'assistant') return undefined;
  const calls = readToolCalls(message);
  return calls.length === 0 ? undefined : calls;
}

function indexToolCalls(calls: readonly ToolCallIdentity[]): ReadonlyMap<string, ToolCallIdentity> {
  const toolCallsById = new Map<string, ToolCallIdentity>();
  calls.forEach((call) => {
    if (toolCallsById.has(call.id)) {
      throw new TypeError('Context compaction history contains a duplicate tool call.');
    }
    toolCallsById.set(call.id, call);
  });
  return toolCallsById;
}

function settleToolRound(
  messages: readonly AgentMessage[],
  assistantIndex: number,
  callCount: number,
  toolCallsById: ReadonlyMap<string, ToolCallIdentity>,
): readonly number[] {
  const resultIndexes: number[] = [];
  const matched = new Set<string>();
  while (resultIndexes.length < callCount) {
    const resultIndex = assistantIndex + resultIndexes.length + 1;
    matched.add(readSettledCallId(messages[resultIndex], toolCallsById, matched));
    resultIndexes.push(resultIndex);
  }
  return resultIndexes;
}

function readSettledCallId(
  result: AgentMessage | undefined,
  toolCallsById: ReadonlyMap<string, ToolCallIdentity>,
  matched: ReadonlySet<string>,
): string {
  if (!result || result.role !== 'toolResult') {
    throw new TypeError('Context compaction history ends before all tool results settle.');
  }
  const callId = readNonEmpty(result, 'toolCallId');
  if (!callId || !toolCallsById.has(callId) || matched.has(callId)) {
    throw new TypeError('Context compaction history contains an invalid tool result.');
  }
  return callId;
}

function readToolCalls(
  message: Extract<AgentMessage, { readonly role: 'assistant' }>,
): ToolCallIdentity[] {
  return message.content.flatMap((block) => {
    if (block.type !== 'toolCall') return [];
    const id = readNonEmpty(block, 'id');
    const name = readNonEmpty(block, 'name');
    if (!id || !name) {
      throw new TypeError('Context compaction history contains an invalid tool call.');
    }
    return [{ id, name, arguments: Reflect.get(block, 'arguments') }];
  });
}

function isStructuredMediaBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false;
  const type = Reflect.get(block, 'type');
  return type === 'image' || type === 'video';
}

function readNonEmpty(value: object, key: string): string | undefined {
  const field = Reflect.get(value, key);
  return typeof field === 'string' && field.trim() ? field.trim() : undefined;
}
