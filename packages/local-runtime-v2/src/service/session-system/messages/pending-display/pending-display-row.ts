import { RespDataType, Role, type AgentMessage } from '@mavis/agent-core/protocol/agent-message';

import type { DisplayMessageRecord, MessageWriteOptions } from '../repo/contract.js';
import type { PrewrittenDisplayText } from './pending-display-draft.js';

/** One parse per event for this lane: the row, its PTC snapshot and the tracker share it. */
export function parseStreamResponse(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function displayMessageResponse(response: unknown): AgentMessage | undefined {
  if (!isRecord(response) || response.type !== RespDataType.AgentMessage) return undefined;
  const message = response.agent_message;
  return isAgentMessage(message) ? message : undefined;
}

export function isTerminalAssistantDisplayError(message: AgentMessage): boolean {
  return message.role === Role.Assistant && finishReason(message) === 'error';
}

/**
 * The display row of one projected message. A PTC snapshot of a message this projection
 * pre-wrote only gains tool calls; without its text the row would drop what the user is
 * reading. The terminal message carries the time its last tool ended, which would move a
 * pre-written message down the history; the time the row was written with stands.
 */
export function displayRowMessage(
  merged: AgentMessage,
  kept: { readonly canonical_message_id?: string },
  values: {
    readonly isSnapshot: boolean;
    readonly prewritten?: PrewrittenDisplayText;
    readonly turnId: string;
    readonly queryKey?: string;
  },
): DisplayMessageRecord {
  const prewrittenText = values.isSnapshot ? values.prewritten?.text : undefined;
  return {
    ...merged,
    ...(prewrittenText === undefined ? {} : { msg_content: prewrittenText }),
    ...(values.prewritten ? { timestamp: values.prewritten.timestamp } : {}),
    turn_id: values.turnId,
    ...(values.queryKey ? { query_key: values.queryKey } : {}),
    ...kept,
  };
}

export function displayWriteOptions(
  merged: AgentMessage,
  signal: AbortSignal | undefined,
): MessageWriteOptions | undefined {
  // Tool results and approved abort partials are cleanup facts. Persist them within the
  // write-lock budget even when the lease is cancelled.
  return merged.tool_calls?.length || merged.finish_reason === 'aborted' ? undefined : { signal };
}

function isAgentMessage(value: unknown): value is AgentMessage {
  return isRecord(value) && typeof value.msg_id === 'string' && value.msg_id.length > 0;
}

function finishReason(message: AgentMessage): string | undefined {
  if (message.finish_reason) return message.finish_reason;
  const value = Reflect.get(message, 'finishReason');
  return typeof value === 'string' ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
