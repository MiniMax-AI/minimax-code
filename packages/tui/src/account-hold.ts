/**
 * 账号封控（account hold）在 TUI 侧的识别和固定文案。
 *
 * 回合失败事件把平台错误码写在 `payload.error.code`：本地判定（模型解析抛
 * `ModelAccountOnHoldError`）和服务端模型代理回 40321 两条来源都走这个字段，
 * 取值可能是数字 40321 或字符串 "40321"。
 */

import { ACCOUNT_ON_HOLD_ERROR_CODE } from '@mavis/shared/platform-error-codes';

/**
 * 平台封控错误码，和 `USER_SEND_RESTRICTED_ERROR_CODE`（40320）并列。
 * 单一来源是 `@mavis/shared`，这里不再自带数字。
 */
export const ACCOUNT_ON_HOLD_PLATFORM_ERROR_CODE = ACCOUNT_ON_HOLD_ERROR_CODE;

/**
 * `mcode exec` 结果和回合失败里的结构化错误码。
 *
 * 名字里带 `EXEC`，避免和 `packages/shared` 里同名的数字常量（40321）撞名。
 */
export const ACCOUNT_ON_HOLD_EXEC_ERROR_CODE = 'account_on_hold';

/** 需求给 CLI 的固定文案；交互式 TUI 显示同一句。 */
export const ACCOUNT_ON_HOLD_MESSAGE = "Your account is on hold and can't use MiniMax Code CLI.";

/** 错误码可能是数字 40321 或字符串 "40321"，两种都认。 */
export function isAccountOnHoldPlatformErrorCode(code: unknown): boolean {
  if (typeof code === 'number') return code === ACCOUNT_ON_HOLD_PLATFORM_ERROR_CODE;
  if (typeof code === 'string') {
    return code.trim() === String(ACCOUNT_ON_HOLD_PLATFORM_ERROR_CODE);
  }
  return false;
}

/**
 * 运行时在封控期拒绝切到智能授权时抛出的错误。
 *
 * 运行时的写入口抛 `AppError(400, 'ACCOUNT_ON_HOLD', …)`：进程内调用拿到的是 `key`，
 * 走本机 HTTP 接口拿到的是 `toErrorBody` 的 `{ code: 400, key, message }`。两种都认，
 * 顺带接受平台错误码 40321。
 */
export function isAccountOnHoldFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, key } = error as { readonly code?: unknown; readonly key?: unknown };
  for (const candidate of [code, key]) {
    if (typeof candidate === 'string' && candidate.trim().toUpperCase() === 'ACCOUNT_ON_HOLD') {
      return true;
    }
  }
  return isAccountOnHoldPlatformErrorCode(code);
}
