import type { TuiStreamEvent } from '../../../runtime/stream-events.js';

interface OutputSample {
  outputTokens: number;
  decodeDurationMs: number;
}

/** Provider output divided by summed decode time, matching DeepSeek Harness turn metrics. */
export class TuiTurnOutputRate {
  private turnId: string | undefined;
  private readonly samples = new Map<string, OutputSample>();
  private value: number | undefined;

  beginTurn(turnId: string): void {
    this.reset();
    this.turnId = turnId;
  }

  apply(turnId: string, event: TuiStreamEvent): number | undefined {
    if (turnId !== this.turnId) return this.value;
    if (
      event.type === 'messages-replaced' ||
      (event.type === 'message' &&
        (event.message.kind === 'compaction' || event.message.kind === 'context_reset'))
    ) {
      return this.resetSamples();
    }
    if (
      event.type !== 'message' ||
      event.message.role !== 'assistant' ||
      !event.message.id ||
      event.message.kind
    )
      return this.value;
    const outputTokens = event.message.usage?.outputTokens;
    const decodeDurationMs = event.message.usage?.decodeDurationMs;
    // Missing timing is not a zero-duration sample and must not use the full request duration.
    if (!nonnegativeFinite(outputTokens) || !nonnegativeFinite(decodeDurationMs)) return this.value;
    if (
      bufferedBurst(
        outputTokens,
        decodeDurationMs,
        event.message.usage?.requestDurationMs,
      )
    )
      return this.value;
    this.samples.set(event.message.id, { outputTokens, decodeDurationMs });
    let tokens = 0;
    let duration = 0;
    for (const sample of this.samples.values()) {
      tokens += sample.outputTokens;
      duration += sample.decodeDurationMs;
    }
    const rate = duration > 0 ? tokens / (duration / 1_000) : undefined;
    this.value = nonnegativeFinite(rate) && rate > 0 ? rate : undefined;
    return this.value;
  }

  /** Clears pre-compaction samples while keeping the active Turn open for post-compaction steps. */
  resetSamples(): undefined {
    this.samples.clear();
    this.value = undefined;
    return undefined;
  }

  finalize(): number | undefined {
    return this.value;
  }

  current(): number | undefined {
    return this.value;
  }

  currentEstimated(): boolean | undefined {
    return this.value === undefined ? undefined : false;
  }

  reset(): void {
    this.turnId = undefined;
    this.samples.clear();
    this.value = undefined;
  }
}

/** Buffered upstream output arrives in one burst; its decode window says nothing about model speed. */
const BURST_MIN_TOKENS_PER_SECOND = 1_000;
const BURST_MAX_DECODE_SHARE = 0.1;

function bufferedBurst(
  tokens: number,
  decodeMs: number,
  requestMs: number | undefined,
): boolean {
  if (!nonnegativeFinite(requestMs) || decodeMs >= requestMs * BURST_MAX_DECODE_SHARE)
    return false;
  return tokens > (decodeMs / 1_000) * BURST_MIN_TOKENS_PER_SECOND;
}

function nonnegativeFinite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
