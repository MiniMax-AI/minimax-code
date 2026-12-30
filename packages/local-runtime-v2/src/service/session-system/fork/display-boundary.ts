import { bunnyReplyPrimaryId } from '@mavis/shared/agent-coordination';

import { isBunnyReplyCompanion } from '../messages/query/canonical-assistant-boundaries.js';
import type { DisplayMessageRecord } from '../messages/repo/contract.js';
import {
  isInvalidForkAssistantDisplayRow,
  isSettledCompactionDisplayRow,
  isSpecialDisplayMessageRow,
  isUserMessageId,
  type UserMessageId,
} from '../shared/user-message-id.js';

export interface ForkDisplayBoundary {
  readonly assistant: DisplayMessageRecord | undefined;
  readonly assistantIndex: number;
  readonly assistantCanonicalMessageId: string | undefined;
  readonly beforeUserMessageId: UserMessageId | undefined;
  readonly isLatestConversationMessage: boolean;
  /** Settled compaction row explicitly selected or adsorbed right after `assistant`. */
  readonly compaction?: DisplayMessageRecord;
  readonly compactionIndex?: number;
  /** Inclusive Display message id to copy through (equals `compaction.msg_id` or `assistant.msg_id`). */
  readonly throughDisplayMessageId?: string;
  readonly throughDisplayIndex: number;
}

/** Display-only relation rows never participate in the conversational Fork boundary. */
export function resolveForkDisplayBoundary(
  messages: readonly DisplayMessageRecord[],
  assistantMessageId?: string,
): ForkDisplayBoundary {
  const midTurnUserIds = findMidTurnUserMessageIds(messages);
  if (assistantMessageId !== undefined) {
    return resolveExplicitForkBoundary(messages, assistantMessageId, midTurnUserIds);
  }
  const assistantIndex = primaryRowIndex(messages, findLatestAssistantIndex(messages));
  if (assistantIndex < 0) return emptyForkDisplayBoundary();
  const trailingCompactionIndex = findLastTrailingTurnBoundaryCompactionIndex(
    messages,
    assistantIndex,
    midTurnUserIds,
  );
  if (trailingCompactionIndex >= 0) {
    return resolveCompactionRowBoundary(messages, trailingCompactionIndex, midTurnUserIds);
  }
  const adsorbedIndex = findLastAdsorbedCompactionIndex(messages, assistantIndex, midTurnUserIds);
  return buildForkDisplayBoundary(messages, assistantIndex, adsorbedIndex, midTurnUserIds);
}

function resolveExplicitForkBoundary(
  messages: readonly DisplayMessageRecord[],
  assistantMessageId: string,
  midTurnUserIds: ReadonlySet<string>,
): ForkDisplayBoundary {
  const requestedIndex = messages.findIndex((message) => message.msg_id === assistantMessageId);
  const requested = requestedIndex >= 0 ? messages[requestedIndex] : undefined;
  if (!requested) return emptyForkDisplayBoundary();
  if (isSettledCompaction(requested)) {
    return resolveCompactionRowBoundary(messages, requestedIndex, midTurnUserIds);
  }
  if (isSpecial(requested) && !isBunnyReplyCompanion(requested)) {
    return emptyForkDisplayBoundary();
  }
  const assistantIndex = primaryRowIndex(messages, requestedIndex);
  if (assistantIndex < 0) return emptyForkDisplayBoundary();
  const adsorbedIndex = findLastAdsorbedCompactionIndex(messages, assistantIndex, midTurnUserIds);
  return buildForkDisplayBoundary(messages, assistantIndex, adsorbedIndex, midTurnUserIds);
}

function resolveCompactionRowBoundary(
  messages: readonly DisplayMessageRecord[],
  compactionIndex: number,
  midTurnUserIds: ReadonlySet<string>,
): ForkDisplayBoundary {
  if (!isTurnBoundaryCompaction(messages, compactionIndex, midTurnUserIds)) {
    return emptyForkDisplayBoundary();
  }
  const anchorIndex = primaryRowIndex(
    messages,
    findPrecedingValidAssistantIndex(messages, compactionIndex),
  );
  if (anchorIndex < 0) return emptyForkDisplayBoundary();
  return buildForkDisplayBoundary(messages, anchorIndex, compactionIndex, midTurnUserIds);
}

function emptyForkDisplayBoundary(): ForkDisplayBoundary {
  return {
    assistant: undefined,
    assistantIndex: -1,
    assistantCanonicalMessageId: undefined,
    beforeUserMessageId: undefined,
    isLatestConversationMessage: false,
    throughDisplayIndex: -1,
  };
}

function findNextBoundaryUserId(
  messages: readonly DisplayMessageRecord[],
  searchAfter: number,
  midTurnUserIds: ReadonlySet<string>,
): UserMessageId | undefined {
  for (let index = searchAfter + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (
      message &&
      !isSpecial(message) &&
      message.role === 'user' &&
      isUserMessageId(message.msg_id) &&
      !midTurnUserIds.has(message.msg_id)
    ) {
      return message.msg_id;
    }
  }
  return undefined;
}

function hasSubsequentAssistantMessage(
  messages: readonly DisplayMessageRecord[],
  afterIndex: number,
): boolean {
  return messages
    .slice(afterIndex + 1)
    .some((candidate) => Boolean(candidate) && !isSpecial(candidate) && candidate.role === 'assistant');
}

function findLastTrailingTurnBoundaryCompactionIndex(
  messages: readonly DisplayMessageRecord[],
  afterAssistantIndex: number,
  midTurnUserIds: ReadonlySet<string>,
): number {
  for (let index = messages.length - 1; index > afterAssistantIndex; index -= 1) {
    const candidate = messages[index];
    if (
      candidate &&
      isSettledCompaction(candidate) &&
      isTurnBoundaryCompaction(messages, index, midTurnUserIds)
    ) {
      return index;
    }
  }
  return -1;
}

function hasSubsequentTurnBoundaryCompaction(
  messages: readonly DisplayMessageRecord[],
  compactionIndex: number,
  midTurnUserIds: ReadonlySet<string>,
): boolean {
  if (compactionIndex < 0) return false;
  return messages
    .slice(compactionIndex + 1)
    .some(
      (candidate, offset) =>
        isSettledCompaction(candidate) &&
        isTurnBoundaryCompaction(messages, compactionIndex + 1 + offset, midTurnUserIds),
    );
}

function isLatestForkDisplayBoundary(
  messages: readonly DisplayMessageRecord[],
  assistant: DisplayMessageRecord | undefined,
  compactionIndex: number,
  midTurnUserIds: ReadonlySet<string>,
): boolean {
  if (!assistant) return false;
  if (compactionIndex >= 0) {
    return (
      findNextBoundaryUserId(messages, compactionIndex, midTurnUserIds) === undefined &&
      !hasSubsequentAssistantMessage(messages, compactionIndex) &&
      !hasSubsequentTurnBoundaryCompaction(messages, compactionIndex, midTurnUserIds)
    );
  }
  const latestConversationMessage = messages.slice().reverse().find(isConversationMessage);
  return latestConversationMessage?.msg_id === assistant.msg_id;
}

function buildForkDisplayBoundary(
  messages: readonly DisplayMessageRecord[],
  assistantIndex: number,
  compactionIndex: number,
  midTurnUserIds: ReadonlySet<string>,
): ForkDisplayBoundary {
  const assistant = messages[assistantIndex];
  const compaction = compactionIndex >= 0 ? messages[compactionIndex] : undefined;
  const throughDisplayIndex = compactionIndex >= 0 ? compactionIndex : assistantIndex;
  const throughDisplayMessage = compaction ?? assistant;
  const throughId =
    typeof throughDisplayMessage?.msg_id === 'string' && throughDisplayMessage.msg_id.length > 0
      ? throughDisplayMessage.msg_id
      : undefined;
  const isLatest = isLatestForkDisplayBoundary(messages, assistant, compactionIndex, midTurnUserIds);

  return {
    assistant,
    assistantIndex,
    assistantCanonicalMessageId: canonicalMessageId(assistant),
    beforeUserMessageId: findNextBoundaryUserId(messages, throughDisplayIndex, midTurnUserIds),
    isLatestConversationMessage: isLatest,
    ...(compaction ? { compaction, compactionIndex } : {}),
    ...(throughId ? { throughDisplayMessageId: throughId } : {}),
    throughDisplayIndex,
  };
}

function isCompanionOfPrimary(
  candidate: DisplayMessageRecord,
  primaryId: string | undefined,
): boolean {
  return (
    Boolean(primaryId) &&
    isBunnyReplyCompanion(candidate) &&
    typeof candidate.msg_id === 'string' &&
    bunnyReplyPrimaryId(candidate.msg_id) === primaryId
  );
}

function stopsAdsorptionAtConversationRow(
  candidate: DisplayMessageRecord,
  midTurnUserIds: ReadonlySet<string>,
): boolean {
  if (candidate.role === 'user' && isUserMessageId(candidate.msg_id)) {
    return !midTurnUserIds.has(candidate.msg_id);
  }
  return candidate.role === 'assistant';
}

/**
 * Finds the last settled turn-boundary `kind === 'compaction'` row between `assistantIndex`
 * and the next non-mid-turn conversation message (or end of history). Returns -1 if none.
 */
function findLastAdsorbedCompactionIndex(
  messages: readonly DisplayMessageRecord[],
  assistantIndex: number,
  midTurnUserIds: ReadonlySet<string>,
): number {
  const anchor = messages[assistantIndex];
  if (!anchor || isInvalidForkAssistantDisplayRow(anchor)) return -1;
  const primaryId = anchor.msg_id;
  let lastCompactionIndex = -1;
  for (let index = assistantIndex + 1; index < messages.length; index += 1) {
    const candidate = messages[index];
    if (!candidate || isCompanionOfPrimary(candidate, primaryId)) continue;
    if (isSettledCompaction(candidate)) {
      if (isTurnBoundaryCompaction(messages, index, midTurnUserIds)) {
        lastCompactionIndex = index;
      }
      continue;
    }
    if (isSpecial(candidate)) continue;
    if (stopsAdsorptionAtConversationRow(candidate, midTurnUserIds)) break;
  }
  return lastCompactionIndex;
}

function isTurnBoundaryCompaction(
  messages: readonly DisplayMessageRecord[],
  compactionIndex: number,
  midTurnUserIds: ReadonlySet<string>,
): boolean {
  for (let index = compactionIndex + 1; index < messages.length; index += 1) {
    const candidate = messages[index];
    if (!candidate || isSpecial(candidate)) continue;
    if (candidate.role === 'user' && isUserMessageId(candidate.msg_id)) {
      if (midTurnUserIds.has(candidate.msg_id)) continue;
      return true;
    }
    if (candidate.role === 'assistant') {
      return false;
    }
  }
  return true;
}

function findPrecedingValidAssistantIndex(
  messages: readonly DisplayMessageRecord[],
  beforeIndex: number,
): number {
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (
      candidate &&
      !isSpecial(candidate) &&
      candidate.role === 'assistant' &&
      !isInvalidForkAssistantDisplayRow(candidate)
    ) {
      return index;
    }
  }
  return -1;
}

function findMidTurnUserMessageIds(messages: readonly DisplayMessageRecord[]): ReadonlySet<string> {
  const turnsWithAssistant = new Set<string>();
  const result = new Set<string>();
  for (const message of messages) {
    if (isSpecial(message)) continue;
    const turnId = message.turnId ?? message.meta?.turnId;
    if (typeof turnId !== 'string' || turnId.length === 0) continue;
    if (message.role === 'assistant') {
      turnsWithAssistant.add(turnId);
      continue;
    }
    if (
      message.role === 'user' &&
      isUserMessageId(message.msg_id) &&
      turnsWithAssistant.has(turnId)
    ) {
      result.add(message.msg_id);
    }
  }
  return result;
}

function isSettledCompaction(message: DisplayMessageRecord): boolean {
  return isSettledCompactionDisplayRow(message);
}

/** A companion bubble of a multi-part send_to_user reply cuts where its primary row does. */
function primaryRowIndex(messages: readonly DisplayMessageRecord[], index: number): number {
  const picked = index >= 0 ? messages[index] : undefined;
  if (!picked || !isBunnyReplyCompanion(picked) || typeof picked.msg_id !== 'string') return index;
  const primary = bunnyReplyPrimaryId(picked.msg_id);
  const primaryIndex = messages.findIndex((message) => message.msg_id === primary);
  return primaryIndex >= 0 ? primaryIndex : index;
}

function canonicalMessageId(message: DisplayMessageRecord | undefined): string | undefined {
  const value = message?.canonical_message_id;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function findLatestAssistantIndex(messages: readonly DisplayMessageRecord[]): number {
  const reverseIndex = messages
    .slice()
    .reverse()
    .findIndex((message) => message.role === 'assistant' && !isSpecial(message));
  return reverseIndex < 0 ? -1 : messages.length - reverseIndex - 1;
}

function isConversationMessage(message: DisplayMessageRecord): boolean {
  if (isSpecial(message)) return false;
  return (
    message.role === 'assistant' || (message.role === 'user' && isUserMessageId(message.msg_id))
  );
}

function isSpecial(message: DisplayMessageRecord): boolean {
  return isSpecialDisplayMessageRow(message);
}
