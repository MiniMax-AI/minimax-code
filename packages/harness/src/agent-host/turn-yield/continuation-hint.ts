import { inspectContinuationHistory } from '../history/continuation-history.js';
import type { CanonicalContinuationState, CanonicalHistoryMessages } from '../history/contracts.js';

/**
 * The continuation state of a settled run's committed history, read with the
 * `inspectContinuation` rules. History that fails canonical validation cannot
 * be continued, so it reads as `unavailable`.
 */
export function continuationHintOf(messages: CanonicalHistoryMessages): CanonicalContinuationState {
  try {
    return inspectContinuationHistory(messages);
  } catch {
    return 'unavailable';
  }
}
