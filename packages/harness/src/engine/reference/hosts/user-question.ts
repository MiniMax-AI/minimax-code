import type { UserQuestionHost } from '../../../agent-host/index.js';

type QuestionHandle = Parameters<NonNullable<UserQuestionHost['await']>>[0];
type QuestionOutcome = Awaited<ReturnType<NonNullable<UserQuestionHost['await']>>>;

export interface InMemoryUserQuestionHost {
  readonly host: UserQuestionHost & Required<Pick<UserQuestionHost, 'await'>>;
  /** Answers a question as the user would; its sync wait returns `answered`. */
  answer(requestId: string, content?: string): void;
  /** Questions not yet answered and not released by a Stop. */
  pending(): readonly string[];
}

interface PendingQuestion {
  readonly responseMode: QuestionHandle['responseMode'];
  outcome?: QuestionOutcome;
  awaited: boolean;
  settle?: (outcome: QuestionOutcome) => void;
}

const STOPPED = 'The Turn stopped before the question was answered.';

/**
 * Questions held in memory. A question the model asks with `async: true` is
 * async; every other question is sync. `await` waits once per sync question;
 * a Stop rejects the wait and releases the question.
 */
export function createInMemoryUserQuestionHost(): InMemoryUserQuestionHost {
  const questions = new Map<string, PendingQuestion>();
  let sequence = 0;
  return {
    host: {
      begin: async (_ctx, input, signal) => {
        if (signal?.aborted) throw new Error(STOPPED);
        sequence += 1;
        const requestId = `question-${String(sequence)}`;
        const responseMode = input.async === true ? 'async' : 'sync';
        questions.set(requestId, { responseMode, awaited: false });
        return {
          requestId,
          schemaVersion: 2,
          stepCount: input.steps?.length ?? 0,
          responseMode,
          policyOverridden: false,
        };
      },
      await: (handle, signal) => awaitAnswer(questions, handle.requestId, signal),
    },
    answer: (requestId, content = 'answered') => {
      const question = questions.get(requestId);
      if (!question || question.outcome) throw new Error(`No pending question: ${requestId}`);
      question.outcome = { kind: 'answered', content };
      question.settle?.(question.outcome);
    },
    pending: () =>
      [...questions].flatMap(([requestId, question]) => (question.outcome ? [] : [requestId])),
  };
}

async function awaitAnswer(
  questions: Map<string, PendingQuestion>,
  requestId: string,
  signal: AbortSignal | undefined,
): Promise<QuestionOutcome> {
  const question = questions.get(requestId);
  if (!question || question.responseMode !== 'sync' || question.awaited) {
    throw new Error(`ask_user ${requestId} has no sync wait to await`);
  }
  question.awaited = true;
  if (question.outcome) return question.outcome;
  if (signal?.aborted) {
    questions.delete(requestId);
    throw new Error(STOPPED);
  }
  return new Promise<QuestionOutcome>((resolve, reject) => {
    const onAbort = (): void => {
      questions.delete(requestId);
      reject(new Error(STOPPED));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    question.settle = (outcome) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
  });
}
