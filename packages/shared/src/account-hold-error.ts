import { ACCOUNT_ON_HOLD_ERROR_CODE } from './platform-error-codes.js';

/**
 * 平台模型因账号封控不可用。
 *
 * 模型解析在发请求之前抛出，和 `ModelLoginRequiredError` 并列：重新登录解决不了封控，
 * 身份和 token 都保留，只是平台能力在一段时间内不可用。回合失败事件带上 40321，
 * 本地判定和服务端拒绝在界面上是同一个错误码。
 */
export class ModelAccountOnHoldError extends Error {
  override name = 'ModelAccountOnHoldError';
  readonly code = 'MODEL_ACCOUNT_ON_HOLD';
  /** 平台业务拒绝码，和服务端写进响应 `errorCode` 的值一致。 */
  readonly errorCode = ACCOUNT_ON_HOLD_ERROR_CODE;

  constructor(readonly endAt: number) {
    super(
      `This MiniMax account is on hold until ${formatEndAt(endAt)}. ` +
        'MiniMax platform models cannot be used during the hold.',
    );
  }
}

/**
 * 跨包识别用：harness 和 local-runtime-v2 都从 `@mavis/shared` 导入，
 * 但测试可能同时加载 src 和 dist 两份模块，所以除了 `instanceof` 还认 `name`。
 */
export function isModelAccountOnHoldError(error: unknown): error is ModelAccountOnHoldError {
  if (error instanceof ModelAccountOnHoldError) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'ModelAccountOnHoldError'
  );
}

/** 结束时间来自服务端；超出 Date 范围时退回原始数字，不让构造抛错。 */
function formatEndAt(endAt: number): string {
  const date = new Date(endAt);
  return Number.isNaN(date.getTime()) ? String(endAt) : date.toISOString();
}
