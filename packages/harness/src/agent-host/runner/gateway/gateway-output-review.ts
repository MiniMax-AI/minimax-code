/**
 * 网关模式 runner 的宿主输出审核适配：为请求不经模型网关审核的宿主（如云端 CHS）在 agent-core
 * 主对话输出收尾处调用送审端口（`/api/v1/harness/check`），把不放行结论转换成统一的
 * `ContentReviewError`（action=2 拦截、action=4 带引导词重发），由 agent-core 与
 * `GatewayTurnRunner` 共用同一套单步重发与单句撤回收尾。
 *
 * - 只审主对话轮次产出的思考（ThinkingContent）与正文（MessageOutput），辅助压缩请求不经过这里；
 * - 审核没有给出结论（超时、网络错误、非 2xx、服务异常或端口抛错）时放行（fail-open），与
 *   `cloud-safety-gate` 一致；
 * - Replace 按带引导词重新生成处理（云端不写固答）；
 * - 每次送审计入 `safety_check_total{stage=thinking|output, verdict, host}`；审核没有结论记
 *   `verdict=unavailable`，因放行不拦截，不报 `safety_unavailable_total`。
 */

import type {
  ContentReviewError,
  ContentReviewTurnOptions,
} from '@mavis/agent-core/pi-turn-runner';
import {
  dialogReviewUnavailable,
  SAFETY_SCENE,
  type ContentSafetyReviewPort,
  type SafetyCheckResult,
} from '@mavis/shared/local-runtime-safety';

import type {
  HarnessSafetyConfig,
  SafetyMetricSink,
  SafetyStage,
  SafetyVerdict,
} from '../../safety/contracts.js';
import { createSafetyMetrics } from '../../safety/observability.js';
import { resolveSafetyPolicy, withSafetyTimeout } from '../../safety/policy.js';

const CONTENT_ACTION_BLOCK = 2;
const CONTENT_ACTION_REGENERATE = 4;
const CONTENT_ERROR_CODE = 50201;
const CONTENT_ERROR_MESSAGE = 'content unavailable';
const REVIEW_TIMED_OUT: SafetyCheckResult = { pass: false, errorKind: 'local_error' };

export interface GatewayOutputReviewOptions {
  readonly review: ContentSafetyReviewPort;
  readonly defaultGuidePrompt: string;
  readonly contentSafety?: HarnessSafetyConfig;
  readonly logger?: {
    warn?(fields: Record<string, unknown>, message: string): void;
  };
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly metricsClient?: SafetyMetricSink;
  readonly host?: 'cloud' | 'desktop';
}

export function createGatewayOutputReview(
  options: GatewayOutputReviewOptions,
): NonNullable<ContentReviewTurnOptions['reviewResponse']> {
  if (typeof options.defaultGuidePrompt !== 'string' || options.defaultGuidePrompt.trim() === '') {
    throw new Error('gateway_output_review_default_guide_prompt_missing');
  }
  const policy = resolveSafetyPolicy(options.contentSafety?.policy);
  const metrics = createSafetyMetrics(
    options.metricsClient,
    options.host ?? options.contentSafety?.host,
  );
  return async ({ stage, content }): Promise<ContentReviewError | undefined> => {
    if (content.trim() === '' || !policy.enabledStages.includes(stage)) return undefined;
    const scene = stage === 'thinking' ? SAFETY_SCENE.ThinkingContent : SAFETY_SCENE.MessageOutput;
    const result = await reviewText(content, scene, policy.timeoutMs, options);
    metrics.check(stage as SafetyStage, verdictOf(result));
    return result === undefined ? undefined : toContentReviewError(result, scene, options);
  };
}

async function reviewText(
  text: string,
  scene: typeof SAFETY_SCENE.ThinkingContent | typeof SAFETY_SCENE.MessageOutput,
  timeoutMs: number,
  options: GatewayOutputReviewOptions,
): Promise<SafetyCheckResult | undefined> {
  try {
    return await withSafetyTimeout(options.review(text, scene), timeoutMs, REVIEW_TIMED_OUT);
  } catch (error) {
    options.logger?.warn?.(
      {
        ...logFields(options, scene),
        error: error instanceof Error ? error.message : String(error),
      },
      '[content-safety] gateway output review failed open',
    );
    return undefined;
  }
}

function logFields(options: GatewayOutputReviewOptions, scene: number): Record<string, unknown> {
  return {
    ...(options.sessionId ? { session_id: options.sessionId } : {}),
    ...(options.turnId ? { turn_id: options.turnId } : {}),
    scene,
  };
}

/**
 * 无结论判定复用共享 `dialogReviewUnavailable`；与 `dialogVerdictKind` 的唯一有意差异是
 * `Replace` 不带 `suggestion` 也记 `regenerate`（云端不写固答，一律按带默认引导词重生成处理）。
 */
function verdictOf(result: SafetyCheckResult | undefined): SafetyVerdict['kind'] {
  if (result === undefined) return 'unavailable';
  if (result.pass) return 'pass';
  if (dialogReviewUnavailable(result)) return 'unavailable';
  return result.action === 'guide' || result.action === 'replace' ? 'regenerate' : 'block';
}

function toContentReviewError(
  result: SafetyCheckResult,
  scene: number,
  options: GatewayOutputReviewOptions,
): ContentReviewError | undefined {
  if (result.pass) return undefined;
  if (dialogReviewUnavailable(result)) {
    options.logger?.warn?.(
      { ...logFields(options, scene), error_kind: result.errorKind },
      '[content-safety] gateway output review unavailable, allowing the reply',
    );
    return undefined;
  }
  if (result.action === 'guide' || result.action === 'replace') {
    const guidePrompt = result.guide_prompt?.trim()
      ? result.guide_prompt
      : options.defaultGuidePrompt;
    return {
      code: CONTENT_ERROR_CODE,
      action: CONTENT_ACTION_REGENERATE,
      guidePrompt,
      message: CONTENT_ERROR_MESSAGE,
    };
  }
  return {
    code: CONTENT_ERROR_CODE,
    action: CONTENT_ACTION_BLOCK,
    message: CONTENT_ERROR_MESSAGE,
  };
}
