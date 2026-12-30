import type { AgentMessage } from '@mavis/agent-core/protocol/agent-message';
import type { ConversationCommittedMessage } from '@mavis/conversation-contract';

export function toAgentMessages(messages: readonly ConversationCommittedMessage[]): AgentMessage[] {
  return messages.flatMap<AgentMessage>((message) => {
    if (isAgentMessage(message.raw)) return [message.raw];
    const msgId = message.msgId;
    if (!msgId) return [];
    return [
      {
        msg_id: msgId,
        ...(message.role === 'user' || message.role === 'assistant' ? { role: message.role } : {}),
        ...(message.text ? { msg_content: message.text } : {}),
        ...(message.thinking ? { thinking_content: message.thinking } : {}),
        ...(message.toolCalls ? { tool_calls: [...message.toolCalls] } : {}),
        ...compactionKind(message),
      },
    ];
  });
}

function compactionKind(message: ConversationCommittedMessage): Pick<AgentMessage, 'kind'> {
  if (
    message.kind === 'compaction_start' ||
    message.kind === 'compaction' ||
    message.kind === 'compaction_failed'
  ) {
    return { kind: message.kind };
  }
  return {};
}

function isAgentMessage(value: unknown): value is AgentMessage {
  return (
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'msg_id') === 'string'
  );
}
