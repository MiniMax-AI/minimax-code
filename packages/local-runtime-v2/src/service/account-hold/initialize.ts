import { isManagedProviderBaseUrl } from '@mavis/config';
import type { PiLLMRequestFailureHook } from '@mavis/agent-core/pi-turn-runner';

import type { LocalRuntimeAuthContext } from '../../infra/config/auth-context.js';
import { AccountHoldService } from './account-hold.service.js';
import type { AccountHoldServiceOptions } from './contracts.js';
import { readAccountHoldFromErrorSources } from './response-body.js';

export interface InitializeAccountHoldServiceOptions {
  /** 宿主提供的原始登录态读取；服务在它返回的登录态上叠加封控标记。 */
  readonly authContextGetter: () => LocalRuntimeAuthContext | undefined;
  /**
   * 主动查询状态接口。由宿主注入：本模块不依赖网关客户端，
   * 否则 `service/matrix` 和 `service/account-hold` 会互相引用成环。
   */
  readonly queryStatus: AccountHoldServiceOptions['queryStatus'];
  readonly now?: () => number;
}

/**
 * 装配本地的封控状态服务。
 *
 * 状态接口没上线（404）、报错或超时都算没有答案，不带标记，
 * 本地运行时和后端的发布顺序没有要求。
 */
export function initializeAccountHoldService(
  options: InitializeAccountHoldServiceOptions,
): AccountHoldService {
  return new AccountHoldService({
    authContextGetter: options.authContextGetter,
    queryStatus: options.queryStatus,
    ...(options.now ? { now: options.now } : {}),
  });
}

/**
 * 在宿主已有的模型请求失败钩子上叠加被动得知。
 *
 * 模型代理回 HTTP 400 + `errorCode: 40321` 时，本地记下起止时间，之后 60 秒内的请求
 * 在本地判定。原钩子的行为不变；认不出封控时这里什么都不做。
 *
 * 只接受平台模型代理的失败。这个钩子收到所有 provider 的物理请求失败，自带 Key 和
 * 第三方中转的错误包体同样是 40321 形状（`parseEmbeddedJson` 还会从自由文本里截出
 * 嵌着的 JSON），照单全收等于让平台以外的来源伪造本账号的封控状态：平台能力被误拦，
 * `content_review_enabled=false` 时还会顺带跳过本地送审。按 `info.request.baseUrl` 是不是
 * 托管端点过滤；读不到 baseUrl 时不记标记，方向是安全的（请求照发，由云端拒绝）。
 */
export function withAccountHoldPassiveLearning(
  hook: PiLLMRequestFailureHook | undefined,
  accountHold: AccountHoldService,
): PiLLMRequestFailureHook {
  return (info) => {
    const baseUrl = info.request?.baseUrl;
    if (typeof baseUrl === 'string' && isManagedProviderBaseUrl(baseUrl)) {
      const window = readAccountHoldFromErrorSources([
        info.error,
        info.providerError,
        info.errorMessage,
      ]);
      // 钩子里只有 turnId：按托管模型解析时登记的发送者归属，查不到就不带 sender。
      if (window !== undefined) {
        accountHold.reportPassiveHold(window, accountHold.senderForTurn(info.turnId));
      }
    }
    hook?.(info);
  };
}
