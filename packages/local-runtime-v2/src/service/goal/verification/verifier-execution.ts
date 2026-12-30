import { randomUUID } from 'node:crypto';

import {
  VerificationDispatchError,
  type SubagentVerificationExecutionPort,
  type SubagentVerificationRunInput,
  type SubagentVerificationRunResult,
  type VerificationDispatchFailureCode,
  type VerificationTraceRef,
  type VerificationUsage,
} from '@mavis/goal';

import { stripModelVerdictCandidates, type LocalTaskRunResult } from '@mavis/agent-tools/desktop';
import { createGoalVerifierToolCallId } from '@mavis/shared/goal-verifier-purpose';
import { isProviderQuotaErrorCode } from '../settlement/failure-classification.js';

/** The subset of dispatch failures a live child run can latch on itself. */
type GoalVerifierRunIssueCode = Extract<
  VerificationDispatchFailureCode,
  'route_unavailable' | 'capability_violation' | 'child_budget_exhausted'
>;

/**
 * Execution facts a settled child run reports back. Observation only.
 *
 * @internal Exported only for focused tests.
 */
export interface GoalVerifierRunOutcome {
  readonly childTurns: number;
  readonly tokens: number;
  readonly usageIncomplete: boolean;
  readonly issue?: {
    readonly code: GoalVerifierRunIssueCode;
    readonly message: string;
  };
}

/**
 * Per-run counter owned by the runtime that hosts the child's Turn hooks.
 *
 * The child runs on the ordinary delegation path, so nothing here authorizes
 * it — it holds any configured execution caps and the counters those caps are
 * checked against, and reports what the run actually spent.
 */
export interface GoalVerifierRunRegistry {
  register(input: {
    readonly runId: string;
    readonly maxTurns?: number;
    readonly maxTokens?: number;
    readonly workerRouteProvider: string;
    readonly hostContext: SubagentVerificationRunInput['attempt']['hostContext'];
    readonly objective: string;
  }): void;
  release(runId: string): GoalVerifierRunOutcome | undefined;
}

/**
 * The shared foreground delegation path the verifier child runs on. Task
 * execution stays a shared capability; the Goal owner only decides what the
 * verifier run is asked to do and how its result becomes a verdict.
 */
export interface GoalVerifierTaskRunner {
  hasSession(sessionId: string): Promise<boolean>;
  /** Copies the parent Session's deny/ask restrictions onto the verifier child. */
  inheritSessionRestrictions(input: {
    readonly sourceSessionId: string;
    readonly targetSessionId: string;
  }): Promise<void>;
  runForeground(input: {
    readonly parentSessionId: string;
    readonly toolCtx: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly toolCallId: string;
    };
    readonly taskInput: {
      readonly description: string;
      readonly prompt: string;
      readonly agent_name: string;
      readonly model: string;
    };
    readonly origin: {
      readonly goalVerifier: {
        readonly runId: string;
        readonly profile: SubagentVerificationRunInput['profile'];
        readonly parentGoalId: string;
        readonly parentTurnId: string;
      };
    };
    readonly prepareChild: (child: {
      readonly subSessionId: string;
      readonly subTurnId: string;
    }) => Promise<void>;
    readonly onChildStarted: (child: {
      readonly subSessionId: string;
      readonly subTurnId?: string;
    }) => void;
    readonly signal: AbortSignal;
  }): Promise<LocalTaskRunResult>;
}

export interface GoalVerifierExecutionObserver {
  onChildStarted(input: {
    readonly attempt: SubagentVerificationRunInput['attempt'];
    readonly traceRef: VerificationTraceRef;
  }): void;
}

/**
 * Runs the Goal verifier child as an ordinary foreground delegation.
 *
 * Everything the bespoke runtime used to build by hand — hidden child Session,
 * background task row, abort plumbing, verdict parsing — already exists on this
 * path and is exercised by every other `task` call. What stays Goal-specific is
 * the run id stamped into the child Turn's origin, which is what lets the host
 * recognize the Turn and attach the verifier reminder, the narrow tool guard,
 * and this run's caps.
 */
export function createLocalGoalVerifierExecution(
  runner: GoalVerifierTaskRunner,
  registry: GoalVerifierRunRegistry,
  observer?: GoalVerifierExecutionObserver,
): SubagentVerificationExecutionPort {
  return {
    async run(input): Promise<SubagentVerificationRunResult> {
      if (!(await runner.hasSession(input.attempt.sessionId))) {
        throw dispatchFailure('spawn_failed', 'Goal verifier parent Session is unavailable.');
      }
      const workerRouteProvider = modelRouteProvider(input.attempt.workerModelKey);
      if (!workerRouteProvider) {
        throw dispatchFailure(
          'route_unavailable',
          'Goal verifier worker data route is unavailable.',
        );
      }
      const run = new GoalVerifierRun(registry, input, workerRouteProvider);
      const result = await run.execute(runner, observer);
      run.assertUsable(result);
      return run.toRunResult(result);
    },
  };
}

type VerificationRunInput = Parameters<SubagentVerificationExecutionPort['run']>[0];

/** One verifier child run: its caps registration, execution and result shaping. */
class GoalVerifierRun {
  private readonly runId = randomUUID();
  private readonly startedAt = Date.now();
  private outcome: GoalVerifierRunOutcome | undefined;

  constructor(
    private readonly registry: GoalVerifierRunRegistry,
    private readonly input: VerificationRunInput,
    workerRouteProvider: string,
  ) {
    registry.register({
      runId: this.runId,
      ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      workerRouteProvider,
      hostContext: input.attempt.hostContext,
      objective: input.attempt.objective,
    });
  }

  async execute(
    runner: GoalVerifierTaskRunner,
    observer: GoalVerifierExecutionObserver | undefined,
  ): Promise<LocalTaskRunResult> {
    const { input, runId } = this;
    try {
      return await runner.runForeground({
        parentSessionId: input.attempt.sessionId,
        toolCtx: {
          sessionId: input.attempt.sessionId,
          turnId: input.attempt.turnId,
          toolCallId: createGoalVerifierToolCallId(runId),
        },
        taskInput: {
          description: 'Goal verification',
          prompt: input.prompt,
          agent_name: 'verifier',
          // Pins the child to the settled worker's data route rather than
          // letting the target Agent or inherited Session selection pick a different provider.
          model: input.attempt.workerModelKey,
        },
        origin: {
          goalVerifier: {
            runId,
            profile: input.profile,
            parentGoalId: input.attempt.goalId,
            parentTurnId: input.attempt.turnId,
          },
        },
        // The child never runs with more than its parent Session allows.
        prepareChild: ({ subSessionId }) =>
          runner.inheritSessionRestrictions({
            sourceSessionId: input.attempt.sessionId,
            targetSessionId: subSessionId,
          }),
        onChildStarted: (child) => notifyChildStarted(input, observer, child),
        signal: input.signal,
      });
    } catch (error) {
      this.release();
      const code = classifyVerifierFailureCode(input.signal.aborted, readThrownErrorCode(error));
      throw this.failure(
        code,
        input.signal.aborted ? 'Goal verifier child was aborted.' : describeError(error),
      );
    } finally {
      // Released on every exit so a crashed run cannot leave its caps behind
      // for the next one; the outcome below is read from that same release.
      this.release();
    }
  }

  assertUsable(result: LocalTaskRunResult): void {
    if (this.outcome?.issue) {
      throw dispatchFailure(
        this.outcome.issue.code,
        this.outcome.issue.message,
        childUsage(this.outcome, this.elapsed()),
        traceRefOf(result),
      );
    }
    // A result that lands after cancellation is discarded: the dispatching
    // adapter stopped waiting on this run, so it must never become a verdict.
    if (this.input.signal.aborted) {
      throw this.failure('aborted', 'Goal verifier child was aborted.', traceRefOf(result));
    }
    if (result.status !== 'succeeded') {
      const code = classifyVerifierFailureCode(result.status === 'aborted', result.errorCode);
      throw this.failure(
        code,
        result.errorMessage ?? 'Goal verifier child failed.',
        traceRefOf(result),
      );
    }
  }

  toRunResult(result: LocalTaskRunResult): SubagentVerificationRunResult {
    const parsedVerdict = result.verification?.modelVerdict;
    const traceRef = traceRefOf(result);
    const outcome = this.outcome;
    return {
      finalText: result.finalText ?? '',
      verdictProse: stripModelVerdictCandidates(result.finalText ?? ''),
      ...(parsedVerdict ? { modelVerdict: parsedVerdict } : {}),
      tokens: outcome ? outcome.tokens : null,
      childTurns: outcome?.childTurns ?? 0,
      incomplete: outcome?.usageIncomplete ?? true,
      ...(traceRef ? { traceRef } : {}),
    };
  }

  private release(): void {
    if (this.released) return;
    this.released = true;
    this.outcome = this.registry.release(this.runId);
  }

  private released = false;

  private elapsed(): number {
    return Math.max(0, Math.ceil((Date.now() - this.startedAt) / 1_000));
  }

  /**
   * A latched issue always wins: it names what actually stopped the run,
   * while the delegation result only reports that the Turn ended.
   */
  private failure(
    code: VerificationDispatchFailureCode,
    message: string,
    traceRef?: VerificationTraceRef,
  ): VerificationDispatchError {
    const usage = childUsage(this.outcome, this.elapsed());
    return this.outcome?.issue
      ? dispatchFailure(this.outcome.issue.code, this.outcome.issue.message, usage, traceRef)
      : dispatchFailure(code, message, usage, traceRef);
  }
}

function notifyChildStarted(
  input: VerificationRunInput,
  observer: GoalVerifierExecutionObserver | undefined,
  child: { readonly subSessionId: string; readonly subTurnId?: string },
): void {
  const traceRef = { sessionId: child.subSessionId, turnId: child.subTurnId };
  try {
    input.onTrace?.(traceRef);
  } catch {
    // The verifier's own trace propagation is best-effort.
  }
  try {
    observer?.onChildStarted({ attempt: input.attempt, traceRef });
  } catch {
    // Runtime observation must never change verifier execution.
  }
}

function childUsage(
  outcome: GoalVerifierRunOutcome | undefined,
  activeSeconds: number,
): VerificationUsage {
  return outcome
    ? {
        tokens: outcome.tokens,
        activeSeconds,
        childTurns: outcome.childTurns,
        incomplete: outcome.usageIncomplete,
      }
    : { tokens: null, activeSeconds, childTurns: 0, incomplete: true };
}

function dispatchFailure(
  code: VerificationDispatchFailureCode,
  message: string,
  usage: VerificationUsage = { tokens: null, activeSeconds: 0, childTurns: 0, incomplete: true },
  traceRef?: VerificationTraceRef,
): VerificationDispatchError {
  return new VerificationDispatchError(code, message, usage, { traceRef });
}

function traceRefOf(result: LocalTaskRunResult): VerificationTraceRef | undefined {
  return result.subSessionId
    ? {
        sessionId: result.subSessionId,
        ...(result.subTurnId ? { turnId: result.subTurnId } : {}),
      }
    : undefined;
}

/**
 * Only structured provider-quota error codes map to `provider_quota`; child
 * `errorMessage` prose may echo workspace text and must never trigger quota parking.
 */
function classifyVerifierFailureCode(
  aborted: boolean,
  code: number | string | undefined,
): 'aborted' | 'provider_quota' | 'child_crash' {
  if (aborted) return 'aborted';
  if (isProviderQuotaErrorCode(code)) return 'provider_quota';
  return 'child_crash';
}

function readThrownErrorCode(error: unknown): number | string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const raw = Reflect.get(error, 'code') ?? Reflect.get(error, 'errorCode');
  return typeof raw === 'number' || typeof raw === 'string' ? raw : undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Provider half of a source-qualified model key (`custom_provider:acme/model`). */
function modelRouteProvider(modelKey: string): string | undefined {
  const normalized = modelKey.trim();
  const separator = normalized.indexOf('/');
  return separator > 0 && separator < normalized.length - 1
    ? normalized.slice(0, separator)
    : undefined;
}
