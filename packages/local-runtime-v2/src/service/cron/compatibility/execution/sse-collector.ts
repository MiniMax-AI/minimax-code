import {
  MsgType,
  RespDataType,
  Role,
  ToolCallStatus,
  type RespData,
  type ToolCall,
} from '@mavis/agent-core/protocol/agent-message';
import { isAbandonedStreamClosingMessage } from '@mavis/agent-core/protocol';
import { parseMediaTags, type OutboundMediaRef } from '@mavis/shared';
import type { ConversationCommittedMessage } from '@mavis/conversation-contract';

import { parseRespData } from '../../../../infra/transport/http-helpers.js';
import {
  extractToolDetail,
  formatToolResultFallback,
  formatToolSummary,
  sanitizeChannelReplyText,
} from '../message-format.js';

/** Reply-rendering policy retained by the migrated Channel collectors. */
export interface LocalChannelMessageFilter {
  mode: 'result' | 'full';
  includeToolSummary: boolean;
  /** Unused here (only the Feishu delivery reads it); optional for compatibility. */
  taskExtraReminder?: boolean;
}

export interface LocalChannelCollectedResponse {
  text: string;
  chunks: string[];
  finalMessages: number;
  media?: OutboundMediaRef[];
  error?: string;
}

const DEFAULT_MESSAGE_FILTER: LocalChannelMessageFilter = {
  mode: 'result',
  includeToolSummary: false,
};

export interface LocalChannelResponseCollectionOptions {
  preserveAssistantTextAcrossToolCalls?: boolean;
}

/** Collect SSE frames in arrival order, preserving the legacy rendering modes. */
export function collectChannelResponseFromSse(
  raw: string,
  filter?: LocalChannelMessageFilter,
  options?: LocalChannelResponseCollectionOptions,
): LocalChannelCollectedResponse {
  const response = new ChannelResponseAccumulator(filter ?? DEFAULT_MESSAGE_FILTER, options);
  const chunkMsgIds = new Set<string>();
  const thinkingMsgIds = new Set<string>();
  let error: string | undefined;
  const frames: { readonly resp: RespData }[] = [];
  for (const data of decodeSseData(raw)) {
    if (data === '[DONE]') continue;
    const parsed = safeJson(data);
    if (isErrorFrame(parsed)) {
      error = parsed.error;
      continue;
    }
    const resp = parseRespData(data);
    if (!resp || resp.type === RespDataType.Heartbeat) continue;
    frames.push({ resp });
  }
  const abandoned = abandonedMessageIds(frames.map((frame) => frame.resp));
  for (const { resp } of frames) {
    if (abandoned.has(respMessageId(resp) ?? '')) continue;
    response.appendFrame(
      resp,
      collectTextFromResp(resp, chunkMsgIds),
      collectAuxFromResp(resp, thinkingMsgIds),
    );
  }
  return response.finish(error);
}

type CollectedText = { chunk?: string; finalText?: string; finalMessage: boolean };
type CollectedAux = { thinking?: string; toolCalls?: ToolCall[] };

/** Per-call accumulation only; no state survives a collection. */
class ChannelResponseAccumulator {
  private body = '';
  private seenToolCall = false;
  private readonly chunks: string[] = [];
  private readonly toolCalls = new Map<string, ToolCall>();
  private finalMessages = 0;

  constructor(
    private readonly filter: LocalChannelMessageFilter,
    private readonly options?: LocalChannelResponseCollectionOptions,
  ) {}

  appendFrame(resp: RespData, next: CollectedText, aux: CollectedAux): void {
    if (next.finalMessage) this.finalMessages += 1;
    this.appendToolCalls(aux.toolCalls, resp.type === RespDataType.AgentMessageChunk);
    this.appendText(next.finalText);
    this.appendThinking(aux.thinking);
    if (next.chunk) {
      this.chunks.push(next.chunk);
      this.appendText(next.chunk);
    }
  }

  appendMessage(message: ConversationCommittedMessage): void {
    if (message.role === 'user' || message.role === 'system' || message.kind === 'compaction')
      return;
    if (isAbandonedStreamClosingMessage(message.raw)) return;
    this.finalMessages += 1;
    this.appendToolCalls(message.toolCalls, true);
    this.appendText(message.text);
    this.appendThinking(message.thinking);
  }

  private appendToolCalls(calls: readonly ToolCall[] | undefined, isChunk: boolean): void {
    if (!calls?.length) return;
    for (const toolCall of calls) {
      const previous = this.toolCalls.get(toolCall.tool_call_id);
      // A final frame may omit arguments already supplied by its start frame.
      const args = toolCall.tool_call_args || previous?.tool_call_args;
      this.toolCalls.set(toolCall.tool_call_id, { ...toolCall, tool_call_args: args });
      if (
        isChunk &&
        this.filter.mode === 'full' &&
        toolCall.tool_call_status !== ToolCallStatus.Finished
      ) {
        this.body += formatInlineToolCall(toolCall, args);
      }
    }
    if (isChunk && this.filter.mode === 'result') this.seenToolCall = true;
  }

  private appendText(text: string | undefined): void {
    if (!text) return;
    // Only the next text segment consumes a tool-call boundary. Thinking does not.
    if (this.filter.mode === 'result' && this.seenToolCall) {
      if (!this.options?.preserveAssistantTextAcrossToolCalls) this.body = '';
      this.seenToolCall = false;
    }
    this.body += text;
  }

  private appendThinking(thinking: string | undefined): void {
    if (thinking && this.filter.mode === 'full') this.body += thinking;
  }

  finish(error: string | undefined): LocalChannelCollectedResponse {
    if (this.filter.mode === 'result' && this.body.trim() === '' && this.toolCalls.size > 0) {
      this.body = formatToolResultFallback(this.toolCalls);
    }
    // Extract media from the agent body before appending the tool-summary suffix.
    const parsedBody = parseMediaTags(this.body.replace(/\n{3,}/g, '\n\n'));
    let text = sanitizeChannelReplyText(parsedBody.text);
    if (this.filter.includeToolSummary && this.toolCalls.size > 0) {
      text += `\n\n---\n${formatToolSummary(this.toolCalls)}`;
    }
    return {
      text,
      chunks: this.chunks,
      finalMessages: this.finalMessages,
      ...(parsedBody.media.length > 0 ? { media: parsedBody.media } : {}),
      ...(error ? { error } : {}),
    };
  }
}

function formatInlineToolCall(toolCall: ToolCall, args: ToolCall['tool_call_args']): string {
  const detail = extractToolDetail(toolCall.tool_name, args);
  const label = detail ? `${toolCall.tool_name} → ${detail}` : toolCall.tool_name;
  return `\n\n🔧 ${label}\n\n`;
}

function collectTextFromResp(resp: RespData, chunkMsgIds: Set<string>): CollectedText {
  if (resp.type === RespDataType.AgentMessageChunk && resp.agent_message_chunk) {
    const chunk = resp.agent_message_chunk.msg_content;
    if (resp.agent_message_chunk.msg_id) chunkMsgIds.add(resp.agent_message_chunk.msg_id);
    return { ...(chunk ? { chunk } : {}), finalMessage: false };
  }
  if (resp.type === RespDataType.AgentMessage && resp.agent_message) {
    return collectFinalText(resp.agent_message, chunkMsgIds);
  }
  return { finalMessage: false };
}

function collectFinalText(
  message: NonNullable<RespData['agent_message']>,
  chunkMsgIds: Set<string>,
): CollectedText {
  if (message.role === Role.User || message.msg_type === MsgType.SystemEvent)
    return { finalMessage: false };
  const duplicated = message.msg_id ? chunkMsgIds.has(message.msg_id) : false;
  return {
    ...(message.msg_content && !duplicated ? { finalText: message.msg_content } : {}),
    finalMessage: true,
  };
}

/** Thinking dedup is independent of text dedup, and compaction thinking stays internal. */
function collectAuxFromResp(resp: RespData, thinkingMsgIds: Set<string>): CollectedAux {
  if (resp.type === RespDataType.AgentMessageChunk && resp.agent_message_chunk) {
    return collectChunkAux(resp.agent_message_chunk, thinkingMsgIds);
  }
  if (resp.type === RespDataType.AgentMessage && resp.agent_message) {
    return collectFinalAux(resp.agent_message, thinkingMsgIds);
  }
  return {};
}

function collectChunkAux(
  chunk: NonNullable<RespData['agent_message_chunk']>,
  thinkingMsgIds: Set<string>,
): CollectedAux {
  const out: CollectedAux = {};
  if (chunk.tool_calls && chunk.tool_calls.length > 0) out.toolCalls = chunk.tool_calls;
  if (chunk.thinking_content && chunk.kind !== 'compaction') {
    if (chunk.msg_id) thinkingMsgIds.add(chunk.msg_id);
    out.thinking = chunk.thinking_content;
  }
  return out;
}

function collectFinalAux(
  message: NonNullable<RespData['agent_message']>,
  thinkingMsgIds: Set<string>,
): CollectedAux {
  if (message.role === Role.User || message.msg_type === MsgType.SystemEvent) return {};
  const out: CollectedAux = {};
  if (message.tool_calls && message.tool_calls.length > 0) out.toolCalls = message.tool_calls;
  const duplicated = message.msg_id ? thinkingMsgIds.has(message.msg_id) : false;
  if (message.thinking_content && message.kind !== 'compaction' && !duplicated)
    out.thinking = message.thinking_content;
  return out;
}

/**
 * Message ids of attempts the runtime abandoned and resent: the half answer is
 * closed with `finish_reason: 'length'` and no usage, and the resend streams
 * under a new id. Dropping every frame of the abandoned id keeps the cron reply
 * to the resent answer only. The chunks arrive before their closing message, so
 * the ids are resolved over the whole drained stream first.
 */
function abandonedMessageIds(frames: readonly RespData[]): Set<string> {
  const ids = new Set<string>();
  for (const resp of frames) {
    const message = resp.type === RespDataType.AgentMessage ? resp.agent_message : undefined;
    if (message?.msg_id && isAbandonedStreamClosingMessage(message)) ids.add(message.msg_id);
  }
  return ids;
}

function respMessageId(resp: RespData): string | undefined {
  if (resp.type === RespDataType.AgentMessageChunk) return resp.agent_message_chunk?.msg_id;
  if (resp.type === RespDataType.AgentMessage) return resp.agent_message?.msg_id;
  return undefined;
}

function decodeSseData(raw: string): string[] {
  return raw.split(/\n\n/u).flatMap((event) => {
    const dataLines = event
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /u, ''));
    return dataLines.length > 0 ? [dataLines.join('\n')] : [];
  });
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function isErrorFrame(value: unknown): value is { type: 'error'; error: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    (value as { type?: unknown }).type === 'error' &&
    typeof (value as { error?: unknown }).error === 'string'
  );
}
