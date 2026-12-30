import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  ModelCompleteReason,
  ModelCompleteResult,
  ModelUsage,
} from '../../sdk/contracts/context.js';
import { nonNegativeCount } from '../../sdk/model-usage.js';

/** Why a model call did not answer: its own deadline, the caller's abort, else the provider. */
export function reasonOf(timedOut: boolean, aborted: boolean): ModelCompleteReason {
  if (timedOut) return 'timeout';
  return aborted ? 'aborted' : 'provider-error';
}

export function usageOf(usage: AssistantMessage['usage'] | undefined): ModelUsage | undefined {
  return usage
    ? {
        inputTokens: nonNegativeCount(usage.input),
        outputTokens: nonNegativeCount(usage.output),
        cacheReadTokens: nonNegativeCount(usage.cacheRead),
        cacheWriteTokens: nonNegativeCount(usage.cacheWrite),
      }
    : undefined;
}

export function classify(
  result: AssistantMessage,
  timedOut: boolean,
  aborted: boolean,
): ModelCompleteResult {
  const reason = reasonOf(timedOut, aborted || result.stopReason === 'aborted');
  if (reason !== 'provider-error' || result.stopReason === 'error') {
    return { isAnswered: false, reason };
  }
  const text = result.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')
    .trim();
  return text === '' ? { isAnswered: false, reason: 'empty-reply' } : { isAnswered: true, text };
}
