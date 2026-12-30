import type { PiBeforeToolCallHook } from '@mavis/agent-core/pi-turn-runner';

import type {
  HarnessSafetyConfig,
  SafetyCheck,
  SafetyMetricSink,
  SafetyPolicy,
  SafetyStage,
  ToolReviewStage,
} from './contracts.js';
import { createSafetyMetrics, type SafetyMetrics } from './observability.js';
import { boundedSafetyCheck, resolveSafetyPolicy, safetyRetryDelay } from './policy.js';

/**
 * 参数审核没放行时给模型的说明。
 *
 * 不能只说「未执行」：模型会去排查为什么，常把触发拦截的那串原文（参数里的变量名、注释、字符串）
 * 复述进下一段思考，思考随后同样被拦，一次参数拦截变成整轮被撤。所以这里说明是内容策略拦截，
 * 并要求不要复述参数。文案面向模型，不要写命中词。
 */
export const TOOL_CALL_NOT_EXECUTED =
  'This tool call was blocked by the content safety policy and did not run. ' +
  'Do not repeat or quote its arguments in your reply or reasoning. ' +
  'Rewrite the call another way, for example with different identifiers or wording.';
/** 结果被拦时给模型的说明，理由同上：说明是内容策略拦截，不复述内容。 */
export const TOOL_RESULT_UNAVAILABLE =
  'This tool result was blocked by the content safety policy. ' +
  'The call ran, but its output cannot be shown. Do not try to reconstruct it; ' +
  'take a different approach.';
/**
 * 回合被中止（用户点了停止）时给模型的说明。
 *
 * 不能说成内容安审拦截：这一轮是用户打断的，下一轮模型看到「被安审拦截」会这样告诉用户。
 * 未完成审核的原始输出同样不能放行，所以仍替换结果，只是如实说明中止。
 */
export const TOOL_CALL_ABORTED =
  'This tool call was interrupted because the turn was aborted before completion.';
export const TOOL_RESULT_ABORTED = TOOL_CALL_ABORTED;

/**
 * Tool-stage review run by the harness. `block`, `regenerate` and an `unavailable`
 * verdict that outlives the retries all fail closed: tool arguments and results have no
 * model output to regenerate, and executing replacement arguments would run a call the
 * model never made.
 *
 * `aborted` is the one outcome that is not a safety verdict: the Turn signal was already
 * aborted, so no review happened. Callers still fail closed on it, but must not report a
 * content-safety block for a turn the user stopped.
 */
export type ToolContentReviewOutcome = 'pass' | 'blocked' | 'unavailable' | 'aborted';

export interface ToolContentReview {
  /** `tool-args`, after the permission gate: whether the call may run. */
  allowsArgs(args: unknown, signal: AbortSignal): Promise<boolean>;
  /** `tool-result`, after the Plugin PostToolUse hooks: whether the result may reach the model. */
  allowsResult(result: unknown, signal: AbortSignal): Promise<boolean>;
  /** Optional detailed verdict so callers can tell a content block from an unavailable review service. */
  readonly reviewArgs?: (args: unknown, signal: AbortSignal) => Promise<ToolContentReviewOutcome>;
  readonly reviewResult?: (
    result: unknown,
    signal: AbortSignal,
  ) => Promise<ToolContentReviewOutcome>;
  /**
   * Counts a PTC child call whose stage was deliberately not sent for review.
   * Optional so a Host test double only has to implement the two checks.
   */
  readonly childCallSkipped?: (stage: ToolReviewStage) => void;
}

export interface ToolContentReviewOptions {
  readonly check: SafetyCheck;
  readonly safety?: HarnessSafetyConfig;
  readonly metrics?: SafetyMetricSink;
  /** Backoff before a retry; defaults to a random 0–5 s delay. */
  readonly retryDelay?: (signal: AbortSignal) => Promise<void>;
}

interface StageRunner {
  readonly check: SafetyCheck;
  readonly policy: SafetyPolicy;
  readonly metrics: SafetyMetrics;
  readonly retryDelay: (signal: AbortSignal) => Promise<void>;
}

/** `undefined` when the policy enables no tool stage, so no hook is installed. */
export function createToolContentReview(
  options: ToolContentReviewOptions,
): ToolContentReview | undefined {
  const policy = resolveSafetyPolicy(options.safety?.policy);
  const argsEnabled = policy.enabledStages.includes('tool-args');
  const resultEnabled = policy.enabledStages.includes('tool-result');
  if (!argsEnabled && !resultEnabled) return undefined;
  const runner: StageRunner = {
    check: options.check,
    policy,
    metrics: createSafetyMetrics(options.metrics, options.safety?.host),
    retryDelay: options.retryDelay ?? safetyRetryDelay,
  };
  const reviewArgs = async (
    args: unknown,
    signal: AbortSignal,
  ): Promise<ToolContentReviewOutcome> =>
    !argsEnabled ? 'pass' : evaluateStage(runner, 'tool-args', serializeToolContent(args), signal);
  const reviewResult = async (
    result: unknown,
    signal: AbortSignal,
  ): Promise<ToolContentReviewOutcome> =>
    !resultEnabled
      ? 'pass'
      : evaluateStage(runner, 'tool-result', serializeToolContent(result), signal);
  return {
    allowsArgs: async (args, signal) => (await reviewArgs(args, signal)) === 'pass',
    allowsResult: async (result, signal) => (await reviewResult(result, signal)) === 'pass',
    reviewArgs,
    reviewResult,
    // Only a stage this policy enables could have reviewed the child call.
    childCallSkipped: (stage) => {
      if (stage === 'tool-args' ? argsEnabled : resultEnabled)
        runner.metrics.childCallSkipped(stage);
    },
  };
}

async function evaluateStage(
  runner: StageRunner,
  stage: SafetyStage,
  content: string | undefined,
  signal: AbortSignal,
): Promise<ToolContentReviewOutcome> {
  // An aborted Turn never produced a verdict, so it is neither a safety failure nor a
  // metric: a timeout or a 500 from the review service keeps `unavailable`.
  if (signal.aborted) return 'aborted';
  if (content === undefined) return 'unavailable';
  for (let attempt = 0; !signal.aborted; attempt += 1) {
    const verdict = await boundedSafetyCheck(
      runner.check,
      { stage, content },
      signal,
      runner.policy.timeoutMs,
    );
    if (signal.aborted) return 'aborted';
    runner.metrics.check(stage, verdict.kind);
    if (verdict.kind !== 'unavailable') {
      return verdict.kind === 'pass' ? 'pass' : 'blocked';
    }
    if (attempt >= runner.policy.maxRetries) {
      runner.metrics.unavailable(stage);
      return 'unavailable';
    }
    await runner.retryDelay(signal);
  }
  return 'aborted';
}

type BeforeToolCallContext = Parameters<PiBeforeToolCallHook>[0];

/**
 * Evaluates content-safety `tool-args` review. PTC child calls skip review only
 * when no Plugin Hook rewrote their arguments; once `updatedInput` alters the
 * child args, the rewritten payload must be reviewed even with `parentToolCallId`.
 */
export async function evaluateToolArgsReview(
  review: ToolContentReview | undefined,
  context: BeforeToolCallContext,
  signal: AbortSignal,
  inputRewrittenByHook = false,
): Promise<ToolContentReviewOutcome> {
  if (review === undefined) return 'pass';
  if (context.parentToolCallId && !inputRewrittenByHook) {
    review.childCallSkipped?.('tool-args');
    return 'pass';
  }
  if (review.reviewArgs) return review.reviewArgs(context.args, signal);
  return (await review.allowsArgs(context.args, signal)) ? 'pass' : 'blocked';
}

/** `tool-result` reviews the result the Plugin PostToolUse hooks saw; a failure replaces it. */
export async function evaluateToolResultReview(
  review: ToolContentReview,
  result: unknown,
  signal: AbortSignal,
): Promise<ToolContentReviewOutcome> {
  if (review.reviewResult) return review.reviewResult(result, signal);
  return (await review.allowsResult(result, signal)) ? 'pass' : 'blocked';
}

/** v1 content: a string as is, anything else as JSON; unserializable content fails closed. */
function serializeToolContent(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return undefined;
  }
}
