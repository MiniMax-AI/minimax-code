import { isModelAccountOnHoldError } from '@mavis/shared/account-hold-error';
import { LLM_ERROR_CODES } from '@mavis/shared/llm-error-classifier';
import { ACCOUNT_ON_HOLD_ERROR_CODE } from '@mavis/shared/platform-error-codes';

const RETRYABLE_RUNTIME_ERROR_CODES = new Set<number>([
  LLM_ERROR_CODES.LLM_RATE_LIMITED,
  LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
  LLM_ERROR_CODES.LLM_TPM_RATE_LIMITED,
  LLM_ERROR_CODES.LLM_CLUSTER_OVERLOADED,
]);

/**
 * 会话记录上的「可重试」。白名单之外一律不可重试。
 *
 * 账号封控（40321）显式列在这里：服务端在 hold 结束前会一直拒绝，重试只会再撞一次。
 * 它本来就不在白名单里，列出来是为了让这个判断有测试和文档，不靠「没写到」。
 */
const NEVER_RETRYABLE_RUNTIME_ERROR_CODES = new Set<number>([ACCOUNT_ON_HOLD_ERROR_CODE]);

function isProductionRuntimeErrorRetryable(errorCode: number | undefined): boolean {
  if (errorCode === undefined) return false;
  if (NEVER_RETRYABLE_RUNTIME_ERROR_CODES.has(errorCode)) return false;
  return RETRYABLE_RUNTIME_ERROR_CODES.has(errorCode);
}

/** 生产 AgentHost 的回合错误策略：可重试判定，以及终态失败写入的产品错误码。 */
export const productionRuntimeErrorPolicy = {
  isRuntimeErrorRetryable: isProductionRuntimeErrorRetryable,
  // 解析阶段的封控错误要带上 40321，本地判定和服务端拒绝在界面上是同一个码。
  terminalProtocolError: (error: unknown, message: string) =>
    isModelAccountOnHoldError(error) ? { code: ACCOUNT_ON_HOLD_ERROR_CODE, message } : undefined,
};
