import type { ContextUsagePromptRange } from '../../preparation/contracts.js';

/**
 * What one Bunny Turn resends, split into the layers its trace counts
 * (spec 17.1): the system prompt without its memory block, the memory block,
 * the handoff header at position 0, the retained text the checkpoint wrote
 * after it, and the segment's own conversation.
 */
export interface TurnStateLayers {
  readonly systemPrompt: string;
  readonly memory: string;
  /** The position-0 `compactionSummary` of the last segment checkpoint, if any. */
  readonly handoffHeader?: unknown;
  /** Undefined while the segment boundary is unknown (a restart inside a rebuilt segment). */
  readonly retainedText?: readonly unknown[];
  readonly segmentConversation?: readonly unknown[];
}

/**
 * Splits a Turn's prompt and history into its layers. `segmentPrefixLength`
 * is how many records at the head of the history the last checkpoint wrote
 * (header and retained text); 0 before any checkpoint.
 */
export function splitTurnStateLayers(input: {
  readonly systemPrompt: string;
  readonly promptRanges: readonly ContextUsagePromptRange[] | undefined;
  readonly history: readonly unknown[];
  readonly segmentPrefixLength: number | undefined;
}): TurnStateLayers {
  const { history, segmentPrefixLength } = input;
  const header = isHandoffHeader(history[0]) ? history[0] : undefined;
  const bodyStart = header === undefined ? 0 : 1;
  return {
    ...splitMemory(input.systemPrompt, input.promptRanges ?? []),
    ...(header === undefined ? {} : { handoffHeader: header }),
    ...(segmentPrefixLength === undefined
      ? {}
      : {
          retainedText: history.slice(bodyStart, Math.max(bodyStart, segmentPrefixLength)),
          segmentConversation: history.slice(Math.max(bodyStart, segmentPrefixLength)),
        }),
  };
}

function splitMemory(
  systemPrompt: string,
  ranges: readonly ContextUsagePromptRange[],
): Pick<TurnStateLayers, 'systemPrompt' | 'memory'> {
  const memory = ranges
    .filter((range) => range.kind === 'MEMORY')
    .sort((left, right) => left.startOffset - right.startOffset);
  let rest = '';
  let cursor = 0;
  for (const range of memory) {
    rest += systemPrompt.slice(cursor, Math.max(cursor, range.startOffset));
    cursor = Math.max(cursor, range.endOffset);
  }
  return {
    systemPrompt: rest + systemPrompt.slice(cursor),
    memory: memory.map((range) => systemPrompt.slice(range.startOffset, range.endOffset)).join(''),
  };
}

export function isHandoffHeader(message: unknown): boolean {
  return (
    !!message && typeof message === 'object' && Reflect.get(message, 'role') === 'compactionSummary'
  );
}
