import type { AgentMessage as PiAgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import {
  
  createDefaultTokenEstimator,
} from '@mavis/context-manager';
import type { PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';

interface TokenEstimateOptions {
  model?: Model<Api>;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[unserializable]';
  }
}

export function estimateMessagesTokens(
  messages: readonly PiAgentMessage[],
  _options: TokenEstimateOptions = {},
): number {
  return createDefaultTokenEstimator().estimateMessages([...messages]);
}

/**
 * Estimate of the provider-payload parts that live OUTSIDE the message list:
 * the composed system prompt and the active tool declarations. The message
 * usage/text estimators alone systematically under-count the real payload —
 * a large system prompt plus an MCP-heavy tool registry easily adds tens of
 * thousands of tokens — so trigger gates comparing against the real context
 * window must include this footprint.
 */
export function estimateSystemPromptAndToolTokens(
  systemPrompt: string | undefined,
  tools: PiBeforeLlmCallHookInput['tools'] | undefined,
): number {
  const syntheticMessages: PiAgentMessage[] = [];
  if (systemPrompt) {
    syntheticMessages.push(textEstimateMessage(systemPrompt));
  }
  for (const tool of tools ?? []) {
    syntheticMessages.push(
      textEstimateMessage(
        [tool.name ?? '', tool.description ?? '', safeJsonStringify(tool.parameters)].join('\n'),
      ),
    );
  }
  return syntheticMessages.length > 0 ? estimateMessagesTokens(syntheticMessages) : 0;
}

function textEstimateMessage(text: string): PiAgentMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: 0,
  } as PiAgentMessage;
}
