/**
 * Committed-message reply collection for channel outbound.
 *
 * Migration copy (MR1): the committed-messages half of v1
 * `channels/sse-collector.ts`. The SSE half (`collectChannelResponseFromSse`
 * and its frame decoding) is intentionally NOT migrated — the proposal marks
 * the legacy SSE execution path as delete-with-v1 (MR3); the v2 runner only
 * collects from `RuntimeConversation` committed display messages.
 */
import { isAbandonedStreamClosingMessage } from '@mavis/agent-core/protocol';
import { ToolCallStatus, type ToolCall } from '@mavis/agent-core/protocol/agent-message';
import { bunnyReplyPrimaryId } from '@mavis/shared/agent-coordination';
import { parseMediaTags, type OutboundMediaRef } from '@mavis/shared';
import { isTurnLifecycleMessageKind } from '@mavis/shared/turn-message-kind';
import type { ConversationCommittedMessage } from '@mavis/conversation-contract';

import { toolOnlyChannelReply } from '../../../infra/transport/tool-only-channel-reply.js';
import type { LocalChannelMessageFilter } from '../channel-contracts.js';
import {
  READ_WIDGET_GUIDE_TOOL_NAME,
  SHOW_WIDGET_TOOL_NAME,
  extractToolDetail,
  formatShowWidgetChannelCard,
  formatToolResultFallback,
  formatToolSummary,
  sanitizeChannelReplyText,
} from './message-format.js';
/** Channel reply projection consumed by the runner delivery path. */
export interface LocalChannelCollectedResponse {
  text: string;
  chunks: string[];
  bubbles?: Array<{ text: string; media?: OutboundMediaRef[] }>;
  finalMessages: number;
  media?: OutboundMediaRef[];
  error?: string;
}

/**
 * Default filter when none is supplied — equals legacy behavior (concise
 * `result` mode, no tool-call summary). Kept as a const so every "is this the
 * default?" check stays in sync with the omitted-filter contract.
 */
const DEFAULT_MESSAGE_FILTER: LocalChannelMessageFilter = {
  mode: 'result',
  includeToolSummary: false,
  taskExtraReminder: true,
};

/** Builds the same Channel reply projection from committed display-message DTOs. */
export function collectChannelResponseFromMessages(
  messages: readonly ConversationCommittedMessage[],
  filter?: LocalChannelMessageFilter,
  error?: string,
  /** Bunny's session: a wrap_up close without text stays silent instead of sending tool output. */
  options?: { quietWrapUpClose?: boolean; locale?: string },
): LocalChannelCollectedResponse {
  const f = filter ?? DEFAULT_MESSAGE_FILTER;
  const collector = new CommittedMessageCollector(
    f,
    options?.quietWrapUpClose === true,
    options?.locale,
  );
  messages.forEach((message) => collector.take(message));
  return collector.finish(error);
}

/**
 * Stateful fold over the committed messages, extracted from the v1 inline
 * closure so each step stays inside the complexity budget. Semantics are
 * v1-identical: result mode keeps only the text after the last tool call
 * (with a tool fallback when the text is empty), full mode inlines 🔧
 * markers and thinking.
 */
class CommittedMessageCollector {
  private body = '';
  private readonly completedBodies: string[] = [];
  /** Whether each completed body is a send_to_user delivery (parallel to completedBodies). */
  private readonly completedDelivered: boolean[] = [];
  private previousWasDelivery = false;
  private seenToolCall = false;
  private finalMessages = 0;
  private readonly toolCalls = new Map<string, ToolCall>();
  private readonly emittedWidgetIds = new Set<string>();
  private endedWithWidget = false;

  constructor(
    private readonly filter: LocalChannelMessageFilter,
    private readonly quietWrapUpClose = false,
    private readonly locale?: string,
  ) {}

  private isVisibleBackgroundTool(toolCall: ToolCall): boolean {
    return (
      toolCall.tool_name !== SHOW_WIDGET_TOOL_NAME &&
      toolCall.tool_name !== READ_WIDGET_GUIDE_TOOL_NAME
    );
  }

  take(message: ConversationCommittedMessage): void {
    if (
      message.role === 'user' ||
      message.role === 'system' ||
      isTurnLifecycleMessageKind(message.kind) ||
      isAbandonedAttempt(message)
    ) {
      return;
    }
    this.finalMessages += 1;
    this.armToolCallReset(message);
    this.takeText(message);
    message.toolCalls?.forEach((toolCall) => this.takeToolCall(toolCall));
    this.takeWidgetCards(message.toolCalls);
    // Re-arm after taking this message's pre-tool text so a subsequent
    // post-tool assistant reply still replaces it in result mode.
    this.armToolCallReset(message);
    if (message.thinking && this.filter.mode === 'full') this.appendBody(message.thinking);
  }

  private armToolCallReset(message: ConversationCommittedMessage): void {
    const hasBackgroundTool = (message.toolCalls ?? []).some((toolCall) =>
      this.isVisibleBackgroundTool(toolCall),
    );
    if (hasBackgroundTool && this.filter.mode === 'result') {
      this.seenToolCall = true;
    }
  }

  private takeText(message: ConversationCommittedMessage): void {
    if (!message.text) return;
    if (this.filter.mode === 'result' && this.seenToolCall) {
      this.resetAfterToolCall();
    }
    const id = message.msgId;
    const delivery =
      message.raw?.msg_content_source === 'send_to_user' ||
      (id !== undefined && bunnyReplyPrimaryId(id) !== id);
    if (this.body && (delivery || this.previousWasDelivery)) {
      this.completedBodies.push(this.body);
      this.completedDelivered.push(this.previousWasDelivery);
      this.body = '';
      this.endedWithWidget = false;
    }
    this.separateWidgetTail(message.text);
    this.previousWasDelivery = delivery;
    this.endedWithWidget = false;
    this.appendBody(message.text);
  }

  private separateWidgetTail(nextText: string): void {
    if (!this.endedWithWidget || !this.body.trim() || !nextText.trim()) return;
    if (!/(?:\n[ \t]*){2}$/u.test(this.body) && !/^(?:[ \t]*\n){2}/u.test(nextText)) {
      this.body += '\n\n';
    }
  }

  private takeWidgetCards(toolCalls: readonly ToolCall[] | undefined): void {
    if (!toolCalls?.length) return;
    for (const tc of toolCalls) {
      if (tc.tool_name !== SHOW_WIDGET_TOOL_NAME) continue;
      if (this.emittedWidgetIds.has(tc.tool_call_id)) continue;
      const merged = this.toolCalls.get(tc.tool_call_id) ?? tc;
      const card = formatShowWidgetChannelCard(merged, this.locale);
      if (!card) continue;
      if (this.filter.mode === 'result' && this.seenToolCall) {
        this.resetAfterToolCall();
      }
      this.emittedWidgetIds.add(tc.tool_call_id);
      this.appendWidgetCard(card);
    }
  }

  private appendWidgetCard(card: string): void {
    if (this.body.trim().length > 0 && !/(?:\n[ \t]*){2}$/u.test(this.body)) {
      this.body += '\n\n';
    }
    this.body += card;
    this.endedWithWidget = true;
  }

  private resetAfterToolCall(): void {
    // Result mode: text after a tool call replaces ordinary pre-tool narration
    // (and its draft files), while every send_to_user delivery already reached
    // the user as a formal bubble and keeps its words and attachments in order.
    if (this.body && this.previousWasDelivery) {
      this.completedBodies.push(this.body);
      this.completedDelivered.push(true);
    }
    const keptBodies = this.completedBodies.filter((_, index) => this.completedDelivered[index]);
    this.completedBodies.splice(0, this.completedBodies.length, ...keptBodies);
    this.completedDelivered.splice(
      0,
      this.completedDelivered.length,
      ...keptBodies.map(() => true),
    );
    this.body = '';
    this.previousWasDelivery = false;
    this.seenToolCall = false;
    this.endedWithWidget = false;
  }

  private appendBody(segment: string): void {
    if (
      this.filter.mode === 'full' &&
      this.body.trim().length > 0 &&
      segment.trim().length > 0 &&
      !/(?:\n[ \t]*){2}$/u.test(this.body) &&
      !/^(?:[ \t]*\n){2}/u.test(segment)
    ) {
      this.body += '\n\n';
    }
    this.body += segment;
  }

  private takeToolCall(toolCall: ToolCall): void {
    const previous = this.toolCalls.get(toolCall.tool_call_id);
    const mergedArgs = toolCall.tool_call_args || previous?.tool_call_args;
    this.toolCalls.set(toolCall.tool_call_id, { ...toolCall, tool_call_args: mergedArgs });
    if (
      toolCall.tool_name !== 'wrap_up' &&
      toolCall.tool_name !== SHOW_WIDGET_TOOL_NAME &&
      toolCall.tool_name !== READ_WIDGET_GUIDE_TOOL_NAME &&
      this.filter.mode === 'full' &&
      toolCall.tool_call_status !== ToolCallStatus.Finished
    ) {
      const detail = extractToolDetail(toolCall.tool_name, mergedArgs);
      const label = detail ? `${toolCall.tool_name} → ${detail}` : toolCall.tool_name;
      this.body += `\n\n🔧 ${label}\n\n`;
    }
  }

  finish(error?: string): LocalChannelCollectedResponse {
    let lastBody = this.body;
    let includeToolSummary = this.filter.includeToolSummary;
    if (
      !this.completedBodies.length &&
      this.filter.mode === 'result' &&
      !lastBody.trim() &&
      this.toolCalls.size
    ) {
      const fallback = toolOnlyChannelReply(
        this.toolCalls,
        includeToolSummary,
        formatToolResultFallback,
        this.quietWrapUpClose,
      );
      lastBody = fallback.text;
      includeToolSummary = fallback.includeToolSummary;
    }
    const seen = new Set<string>();
    const bubbles = [...this.completedBodies, lastBody].map((body) => {
      const parsed = parseMediaTags(body.replace(/\n{3,}/g, '\n\n'));
      const media = uniqueByPath(parsed.media, seen);
      return { text: sanitizeChannelReplyText(parsed.text), ...(media.length ? { media } : {}) };
    });
    const last = bubbles[bubbles.length - 1]!;
    if (includeToolSummary && this.toolCalls.size) {
      last.text += `\n\n---\n${formatToolSummary(this.toolCalls)}`;
    }
    const media = bubbles.flatMap((bubble) => bubble.media ?? []);
    return {
      text: bubbles
        .map((bubble) => bubble.text)
        .filter(Boolean)
        .join('\n\n'),
      ...(bubbles.length > 1 ? { bubbles } : {}),
      chunks: [],
      finalMessages: this.finalMessages,
      ...(media.length > 0 ? { media } : {}),
      ...(error ? { error } : {}),
    };
  }
}

/**
 * A collected reply with the runtime's files and note added to its last bubble. Added after
 * collection, so result mode never mistakes them for a later reply that replaces the words. A
 * failed reply is left as it is. The observer already dropped the files the reply carries, after
 * resolving the reply's paths against its own workspace; a path here is still unresolved, so only
 * the very same path is skipped, and a relative one never hides a task's file of the same name.
 */
export function withReplyAttachments(
  collected: LocalChannelCollectedResponse,
  attachments: { readonly files: readonly string[]; readonly note?: string } | undefined,
): LocalChannelCollectedResponse {
  if (!attachments || collected.error) return collected;
  const carried = new Set((collected.media ?? []).map((ref) => ref.path));
  const extra = [...new Set(attachments.files)]
    .filter((path) => !carried.has(path))
    .flatMap((path) => parseMediaTags(`<media src="${escapeAttribute(path)}" />`).media);
  const note = attachments.note?.trim() ?? '';
  if (!extra.length && !note) return collected;
  const append = (text: string) => [text, note].filter(Boolean).join('\n\n');
  const bubbles = collected.bubbles?.map((bubble, index, all) => {
    if (index !== all.length - 1) return bubble;
    const media = [...(bubble.media ?? []), ...extra];
    return { text: append(bubble.text), ...(media.length ? { media } : {}) };
  });
  const media = [...(collected.media ?? []), ...extra];
  return {
    ...collected,
    text: append(collected.text),
    ...(bubbles ? { bubbles } : {}),
    ...(media.length ? { media } : {}),
  };
}

/** A path as a `<media src>` attribute value, so it parses back unchanged. */
function escapeAttribute(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
}

/** The first delivery of each file, in order; a file delivered twice goes out once. */
function uniqueByPath(media: readonly OutboundMediaRef[], seen: Set<string>): OutboundMediaRef[] {
  return media.filter((ref) => {
    if (seen.has(ref.path)) return false;
    seen.add(ref.path);
    return true;
  });
}

/**
 * The half answer of an attempt the runtime abandoned and resent. The resent
 * attempt is a separate message in the same turn, so replying with both would
 * send the IM user the half answer followed by the full one.
 */
function isAbandonedAttempt(message: ConversationCommittedMessage): boolean {
  return isAbandonedStreamClosingMessage(message.raw);
}
