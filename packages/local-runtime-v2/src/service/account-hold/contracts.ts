import type { AccountHoldStatusAnswer } from '@mavis/shared/account-hold-status';
import type {
  LocalRuntimeAccountHold,
  LocalRuntimeAuthContext,
} from '../../infra/config/auth-context.js';

export type { LocalRuntimeAccountHold };

export {
  ACCOUNT_HOLD_QUERY_TIMEOUT_MS,
  ACCOUNT_HOLD_STATUS_PATH,
} from '@mavis/shared/account-hold-status';
export type { AccountHoldStatusAnswer } from '@mavis/shared/account-hold-status';

/** 本地确认的有效期：只有服务端在 60 秒内确认过封控才带标记。 */
export const ACCOUNT_HOLD_CONFIRMATION_TTL_MS = 60_000;

/**
 * 一次状态查询。返回 `undefined`、抛错或超时都算没有答案。
 *
 * @internal 只有测试直接引用这个别名；生产代码经 `AccountHoldServiceOptions` 使用它。
 */
export type AccountHoldStatusQuery = (
  signal: AbortSignal,
) => Promise<AccountHoldStatusAnswer | undefined>;

/** 封控的起止时间，Unix 毫秒。缺 `endAt` 时按一次确认的有效期兜底。 */
export interface AccountHoldWindow {
  readonly startAt?: number;
  readonly endAt?: number;
}

/**
 * 一次被动上报的发送者身份：发那个请求时读到的登录态。
 *
 * 切换账号时，在途请求的拒绝会迟到。只拿响应包体的上报会一律记到「现在」登录的身份上，
 * 把上一个账号的封控记到新账号头上。带上发送者，和当前登录身份对不上就丢弃这次上报。
 */
export interface AccountHoldSender {
  readonly realUserID?: string;
  readonly accessToken?: string;
}

/**
 * 从发请求时读到的登录态构造一次被动上报的发送者。
 *
 * 插件云端通道、网关客户端和托管模型解析共用这一份。字段不是可选的装饰：
 * `senderIsCurrent` 优先比 `realUserID`，没有就比 `accessToken`。一份漏掉 `accessToken`
 * 的拷贝会让「只有 token、没有 realUserID」的迟到上报直接被判成当前身份，把上一个账号的
 * 封控记到新账号上；一份漏掉 `realUserID` 则会让同一个账号刷新 token 后的上报被丢弃。
 */
export function accountHoldSenderOf(
  auth: { readonly realUserID?: string; readonly accessToken?: string } | undefined,
): AccountHoldSender {
  return {
    ...(auth?.realUserID ? { realUserID: auth.realUserID } : {}),
    ...(auth?.accessToken ? { accessToken: auth.accessToken } : {}),
  };
}

/** 封控状态变化。只通知插件侧，不走 `notifyAuthContextChanged`。 */
export interface AccountHoldChange {
  /** 变化属于哪个登录身份；登出后为 `undefined`。 */
  readonly userKey: string | undefined;
  /**
   * 变化后的封控；`undefined` 表示没有封控。
   *
   * 口径和 `AccountHoldService.currentHold()` 一致：内存里有封控且没过结束时间就算数，
   * 不是「60 秒内确认过」。所以答案过期、复查还没返回时这里仍然是封控，订阅方继续挡住对账；
   * 复查答未封控，或者到了结束时间，才发 `undefined`。
   */
  readonly hold: LocalRuntimeAccountHold | undefined;
}

export type AccountHoldListener = (change: AccountHoldChange) => void;

export interface AccountHoldServiceOptions {
  /** 宿主提供的原始登录态读取；服务自己叠加封控标记，不改写它返回的对象。 */
  readonly authContextGetter: () => LocalRuntimeAuthContext | undefined;
  readonly queryStatus: AccountHoldStatusQuery;
  readonly now?: () => number;
  /** @internal 测试接缝；默认 `ACCOUNT_HOLD_CONFIRMATION_TTL_MS`。 */
  readonly confirmationTtlMs?: number;
  /** @internal 测试接缝；默认 `ACCOUNT_HOLD_QUERY_TIMEOUT_MS`。 */
  readonly queryTimeoutMs?: number;
}

/**
 * 共用的判断函数：登录态上有没有仍然有效的封控标记。
 *
 * 各判断点读到的登录态都已经过封控状态服务叠加，所以只要过期的标记在这里返回空，
 * 所有判断点的口径就一致。纯函数，不发请求、不改状态。
 */
export function accountHoldOf(
  authContext: LocalRuntimeAuthContext | undefined,
  nowMs: number = Date.now(),
): LocalRuntimeAccountHold | undefined {
  const hold = authContext?.accountHold;
  if (!hold || !Number.isFinite(hold.endAt) || hold.endAt <= nowMs) return undefined;
  return hold;
}
