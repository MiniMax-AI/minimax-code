import { currentHeapUsageBucket } from '../../../infra/observability/heap-usage-metrics.js';
import type { TurnSubmissionPreparation, TurnSubmissionPreparationResult } from '../contracts.js';

type ReadyPreparation = Extract<TurnSubmissionPreparationResult, { readonly status: 'ready' }>;
type TurnSubmissionCandidate = Parameters<TurnSubmissionPreparation['prepare']>[0];
type GoalTurnAdmissionCandidate = TurnSubmissionCandidate & {
  readonly hasPendingPlan: (sessionId: string) => Promise<boolean>;
  readonly hasPriorityMailboxWork: (sessionId: string) => Promise<boolean>;
};
type GoalTurnAdmissionPreparation = (
  input: GoalTurnAdmissionCandidate,
) => ReturnType<TurnSubmissionPreparation['prepare']>;

/** Compose product participants without weakening any participant's rollback contract. */
export function composeTurnSubmissionPreparations(
  ...candidates: readonly (TurnSubmissionPreparation | undefined)[]
): TurnSubmissionPreparation | undefined {
  const preparations = candidates.filter(
    (candidate): candidate is TurnSubmissionPreparation => candidate !== undefined,
  );
  if (preparations.length === 0) return undefined;
  return {
    async prepare(input) {
      const ready: ReadyPreparation[] = [];
      try {
        for (const preparation of preparations) {
          const result = await preparation.prepare(input);
          if (!result) continue;
          if (result.status === 'rejected') {
            await restoreAll(ready, 'rollback');
            return result;
          }
          ready.push(result);
        }
      } catch (error) {
        await restoreAll(ready, 'rollback', error);
        throw error;
      }
      if (ready.length === 0) return undefined;
      let attemptedCommits = 0;
      return {
        status: 'ready',
        ...(ready.some((preparation) => preparation.beforeHost)
          ? {
              beforeHost: async (signal: AbortSignal) => {
                for (const preparation of ready) {
                  signal.throwIfAborted();
                  await preparation.beforeHost?.(signal);
                }
              },
            }
          : {}),
        commit: async () => {
          for (const preparation of ready) {
            attemptedCommits += 1;
            await preparation.commit();
          }
        },
        rollback: () => restoreAll(ready, 'rollback'),
        compensate: async () => {
          const errors: unknown[] = [];
          for (let index = ready.length - 1; index >= 0; index -= 1) {
            try {
              if (index < attemptedCommits) await ready[index]?.compensate();
              else await ready[index]?.rollback();
            } catch (error) {
              errors.push(error);
            }
          }
          if (errors.length > 0) {
            throw new AggregateError(errors, 'Submission preparation compensation failed');
          }
        },
      };
    },
  };
}

/** Sources the memory pressure design treats as automatic work; every other source is the user's. */
const AUTOMATIC_SUBMISSION_SOURCES = new Set([
  'task',
  'background-task',
  'thread-goal',
  'cron',
  'communication',
  'greeting',
  'team',
]);

interface SubmissionMetrics {
  counter(name: string, value?: number, labels?: Record<string, string>): void;
}

/**
 * Counts every admitted submission by origin and JS heap use, without changing admission. The
 * counts show how much automatic work starts while the heap is already high.
 */
export function createSubmissionMemoryMetricsPreparation(
  metrics: SubmissionMetrics | undefined,
): TurnSubmissionPreparation | undefined {
  if (!metrics) return undefined;
  return {
    prepare: async (candidate) => {
      try {
        metrics.counter('turn_submission_total', 1, {
          origin: submissionOrigin(candidate),
          usage_bucket: currentHeapUsageBucket(),
          mode: 'off',
          platform: process.platform,
        });
      } catch {
        // Observation only; admission never depends on the metrics sink.
      }
      return undefined;
    },
  };
}

function submissionOrigin(candidate: TurnSubmissionCandidate): 'user' | 'auto' {
  if (candidate.genuineUserQueryText || candidate.userInputResume) return 'user';
  return AUTOMATIC_SUBMISSION_SOURCES.has(candidate.provenance.source) ? 'auto' : 'user';
}

/** Adapts the Goal admission participant to the shared Turn preparation contract. */
export function createGoalTurnSubmissionPreparation(input: {
  readonly prepare: GoalTurnAdmissionPreparation | undefined;
  readonly hasPendingPlan: GoalTurnAdmissionCandidate['hasPendingPlan'];
  readonly hasPriorityMailboxWork: GoalTurnAdmissionCandidate['hasPriorityMailboxWork'];
}): TurnSubmissionPreparation | undefined {
  const prepare = input.prepare;
  if (!prepare) return undefined;
  return {
    prepare: (candidate) =>
      prepare({
        ...candidate,
        hasPendingPlan: input.hasPendingPlan,
        hasPriorityMailboxWork: input.hasPriorityMailboxWork,
      }),
  };
}

async function restoreAll(
  ready: readonly ReadyPreparation[],
  method: 'rollback' | 'compensate',
  primaryError?: unknown,
): Promise<void> {
  const errors: unknown[] = [];
  for (let index = ready.length - 1; index >= 0; index -= 1) {
    try {
      await ready[index]?.[method]();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 0) return;
  throw new AggregateError(
    primaryError === undefined ? errors : [primaryError, ...errors],
    `Submission preparation ${method} failed`,
  );
}
