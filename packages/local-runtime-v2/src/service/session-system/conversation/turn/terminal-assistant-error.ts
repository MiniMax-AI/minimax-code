import type { AgentMessage as PiAgentMessage } from '@earendil-works/pi-agent-core';

export function isTerminalAssistantPiError(message: PiAgentMessage): boolean {
  const record = message as { role?: unknown; stopReason?: unknown };
  return record.role === 'assistant' && record.stopReason === 'error';
}
