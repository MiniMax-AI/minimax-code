import type {
  SafetyCheck,
  SafetyCheckInput,
  SafetyVerdict,
} from '../../agent-host/safety/contracts.js';

/**
 * What a content review backend answers: `pass` and `violation` are content
 * verdicts, `api-error` is a review service that gave no verdict, and `hang`
 * never answers.
 */
export type SafetyReviewAnswer = 'pass' | 'violation' | 'api-error' | 'hang';

/**
 * Reference Host `ContentSafetyGate.check` over an in-memory review backend.
 * It reviews every stage, tool stages included, and stops a pending review
 * when the check signal aborts.
 */
export interface InMemoryContentSafety {
  readonly check: SafetyCheck;
  /** The backend answer of every later review. */
  answer(next: SafetyReviewAnswer): void;
  /** Review requests in arrival order. */
  readonly requests: readonly SafetyCheckInput[];
}

const VERDICTS: Readonly<Record<Exclude<SafetyReviewAnswer, 'hang'>, SafetyVerdict>> =
  Object.freeze({
    pass: Object.freeze({ kind: 'pass' }),
    violation: Object.freeze({ kind: 'block', reason: 'in-memory review violation' }),
    'api-error': Object.freeze({ kind: 'unavailable', cause: 'upstream' }),
  });

export function createInMemoryContentSafety(
  initial: SafetyReviewAnswer = 'pass',
): InMemoryContentSafety {
  let current = initial;
  const requests: SafetyCheckInput[] = [];
  return {
    check: async (input, signal) => {
      requests.push(input);
      if (current === 'hang') return await unanswered(signal);
      return VERDICTS[current];
    },
    answer: (next) => {
      current = next;
    },
    requests,
  };
}

/** A review that never answers; it rejects with the signal reason once the check aborts. */
async function unanswered(signal: AbortSignal): Promise<never> {
  return await new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
