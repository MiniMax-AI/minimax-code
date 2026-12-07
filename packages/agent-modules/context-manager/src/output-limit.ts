import type { AssistantMessage } from '@earendil-works/pi-ai';

/**
 * Reason of the request that follows a response cut off by the output limit
 * before any visible reply.
 */
export const OUTPUT_LIMIT_RETRY_REASON = 'output_limit_without_reply';
/**
 * Failure reason once the recovery requests are spent. It reaches product
 * surfaces as the turn failure message, where it is recognized as a stable marker.
 */
export const OUTPUT_LIMIT_EXHAUSTED_REASON = 'output_limit_exhausted';
export const DEFAULT_OUTPUT_LIMIT_MAX_RETRIES = 3;

const REASONING_HINT =
  'Your previous response hit the output token limit while you were still reasoning, before it ' +
  'produced any text or tool call. That partial reasoning is kept above. Do not start over or ' +
  'repeat it: continue from where it stopped, keep the rest of the reasoning brief, and produce ' +
  'your answer or next tool call well within the output limit. Break the remaining work into ' +
  'smaller steps.';

const TOOL_CALL_HINT =
  'Your previous response hit the output token limit while it was still writing a tool call, so ' +
  'the response was discarded and that tool call was not run. Continue from the conversation ' +
  'above: reason much more briefly and produce your answer or next tool call well within the ' +
  'output limit. If the tool call itself is large, such as writing a long file, split it into ' +
  'smaller calls.';

const COMPACTED_HINT =
  'Your reasoning that was cut off by the output token limit is no longer shown in full: the ' +
  'earlier conversation, including that reasoning, has been compacted into the summary above. ' +
  'Continue from the summary without working out the plan again: produce your next tool call ' +
  'now, keep any further reasoning brief, and split large work into smaller steps.';

/**
 * Request-only reminder for a continuation whose kept reasoning a compaction
 * folded into its summary: the continuation hint then points at nothing.
 */
export const OUTPUT_LIMIT_COMPACTED_PROMPT = wrapSystemReminder(COMPACTED_HINT);

export type OutputLimitRecoveryDecision =
  /** Not a cut-off response, and no recovery was in progress. */
  | { readonly kind: 'none' }
  /** A response arrived normally after `attempts` recovery requests. */
  | { readonly kind: 'recovered'; readonly attempts: number }
  /** Keep the cut-off reasoning and ask the model to continue from it with `prompt`. */
  | {
      readonly kind: 'continue';
      /** Recovery requests for this step, including this one. */
      readonly attempts: number;
      readonly prompt: string;
    }
  /**
   * Drop the response and repeat the request with `prompt` appended: it was cut
   * inside a tool call, whose arguments are incomplete, or has no reasoning to keep.
   */
  | {
      readonly kind: 'retry';
      /** Recovery requests for this step, including this one. */
      readonly attempts: number;
      readonly truncatedToolCall: boolean;
      readonly prompt: string;
    }
  /** Still cut off after `attempts` recovery requests; fail the turn. */
  | { readonly kind: 'exhausted'; readonly attempts: number; readonly truncatedToolCall: boolean };

/**
 * Decides how to handle a response that may have hit the output limit before
 * producing any visible text, typically because reasoning used up the whole
 * output budget.
 *
 * A response cut off while reasoning is kept, and the model is asked to
 * continue from that reasoning instead of working it out again. A response cut
 * off inside a tool call is dropped (the call is incomplete) and the request is
 * repeated with a hint. Both count toward the same limit.
 *
 * The caller counts `attempts`, the recovery requests already made for this
 * step: a kept response sits between the hints, and a compaction may replace
 * the transcript, so the transcript alone cannot tell how many were made.
 */
export function decideOutputLimitRecovery(
  response: AssistantMessage,
  attempts: number,
  maxRetries = DEFAULT_OUTPUT_LIMIT_MAX_RETRIES,
): OutputLimitRecoveryDecision {
  const hasVisibleText = response.content.some(
    (block) => block.type === 'text' && block.text.trim().length > 0,
  );

  if (response.stopReason !== 'length' || hasVisibleText) {
    const settled = response.stopReason !== 'error' && response.stopReason !== 'aborted';
    return attempts > 0 && settled ? { kind: 'recovered', attempts } : { kind: 'none' };
  }

  const truncatedToolCall = response.content.some((block) => block.type === 'toolCall');
  if (attempts >= maxRetries) return { kind: 'exhausted', attempts, truncatedToolCall };
  const hasReasoning = response.content.some(
    (block) => block.type === 'thinking' && block.thinking.trim().length > 0,
  );
  if (hasReasoning && !truncatedToolCall) {
    return { kind: 'continue', attempts: attempts + 1, prompt: REASONING_PROMPT };
  }
  return {
    kind: 'retry',
    attempts: attempts + 1,
    truncatedToolCall,
    prompt: truncatedToolCall ? TOOL_CALL_PROMPT : DISCARDED_REASONING_PROMPT,
  };
}

/** Whether `message` is a response the output limit cut off before any visible text. */
export function isOutputLimitCutOff(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false;
  const { role, stopReason, content } = message as {
    role?: unknown;
    stopReason?: unknown;
    content?: unknown;
  };
  if (role !== 'assistant' || stopReason !== 'length' || !Array.isArray(content)) return false;
  return !content.some(
    (block) =>
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string' &&
      (block as { text: string }).text.trim().length > 0,
  );
}

const DISCARDED_REASONING_HINT =
  'Your previous response hit the output token limit before it produced any text or tool call, ' +
  'and nothing of it could be kept. Continue from the conversation above: reason much more ' +
  'briefly and produce your answer or next tool call well within the output limit.';

const REASONING_PROMPT = wrapSystemReminder(REASONING_HINT);
const TOOL_CALL_PROMPT = wrapSystemReminder(TOOL_CALL_HINT);
const DISCARDED_REASONING_PROMPT = wrapSystemReminder(DISCARDED_REASONING_HINT);

function wrapSystemReminder(body: string): string {
  return `<system-reminder>\n${body}\n</system-reminder>`;
}
