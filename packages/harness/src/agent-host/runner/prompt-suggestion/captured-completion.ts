import type { AssistantMessage, Context, SimpleStreamOptions } from '@earendil-works/pi-ai';
import {
  composeStreamFn,
  type LLMModelConfig,
  type PiLlmCallPreparedHookInput,
} from '@mavis/agent-core/pi-turn-runner';

export interface CapturedModel {
  readonly resolved: LLMModelConfig;
  readonly payloadFactory: (signal: AbortSignal) => NonNullable<SimpleStreamOptions['onPayload']>;
  readonly model: PiLlmCallPreparedHookInput['model'];
  readonly thinkingLevel: PiLlmCallPreparedHookInput['thinkingLevel'];
}

export async function capturedCompletion(
  capture: CapturedModel,
  context: Context,
  signal: AbortSignal,
): Promise<AssistantMessage> {
  const transform = capture.payloadFactory(signal);
  const level = capture.thinkingLevel;
  const stream = await composeStreamFn(capture.resolved)(capture.model, context, {
    ...(level && level !== 'off' ? { reasoning: level } : {}),
    apiKey: capture.resolved.apiKey,
    headers: capture.resolved.headers,
    maxRetries: 0,
    signal,
    onPayload: async (payload, model) => (await transform(payload, model)) ?? payload,
  });
  return stream.result();
}

export function completionText(message: AssistantMessage): string {
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

export function isTextCompletion(message: AssistantMessage): boolean {
  return (
    message.stopReason === 'stop' &&
    !message.errorMessage &&
    message.content.every((part) => part.type === 'text' || part.type === 'thinking')
  );
}
