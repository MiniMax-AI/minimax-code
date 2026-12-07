import { streamSimple } from '@earendil-works/pi-ai';
import {
  withLLMRetry,
  type LLMRetryOptions,
  type LLMModelConfig,
} from '@mavis/agent-core/pi-turn-runner';
import type { Context, Tool } from '@earendil-works/pi-ai';

export function mutableTitleContext(context: {
  readonly systemPrompt: string;
  readonly messages: ReadonlyArray<{
    readonly role: 'user';
    readonly content: string;
    readonly timestamp: number;
  }>;
  readonly tools?: readonly Tool[];
}): Context {
  return {
    systemPrompt: context.systemPrompt,
    messages: context.messages.map((message) => ({ ...message })),
    ...(context.tools ? { tools: [...context.tools] } : {}),
  };
}

/** Auxiliary requests must open and settle the selected model's owned call. */
export function textCompletionStream(
  resolved: LLMModelConfig,
  input: Pick<LLMRetryOptions, 'sessionId' | 'turnId' | 'scope' | 'policy'>,
) {
  const stream = resolved.streamFn ?? streamSimple;
  return resolved.callLifecycle
    ? withLLMRetry(stream, { ...input, lifecycle: resolved.callLifecycle })
    : stream;
}
