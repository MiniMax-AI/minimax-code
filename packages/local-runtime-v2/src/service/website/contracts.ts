import type { AccountHoldSender } from '../account-hold/index.js';
import type { LocalRuntimeAuthContext } from '../model-system/index.js';
import type { LocalRuntimeRoutingContext } from '../../infra/config/routing-headers.js';
import { type WebsiteDeployGateway } from './deploy/archive-upload.js';

export interface LocalWebsiteDeployClientOptions {
  /** 注入 gateway(测试用);省略时按 authContext/baseUrl 构造 LocalMatrixClient。 */
  gateway?: WebsiteDeployGateway;
  authContext?: LocalRuntimeAuthContext;
  /**
   * 宿主的实时身份来源，每次网关请求现取，优先于 authContext 快照。提供它时，部署会绑定到
   * 构建时的 loginEpoch，中途换账号或登出会直接失败。
   */
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** 网关 POST 返回 401 时请宿主刷新 token；只在提供 authContextGetter 时生效。 */
  authContextInvalidator?: (
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ) => void | Promise<void>;
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  /** 被动得知：部署网关响应带 40321 时上报包体。 */
  accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
  baseUrl?: string;
  maxTotalBytes?: number;
  ignorePatterns?: readonly RegExp[];
  uploadTimeoutMs?: number;
  /** Desktop data root used by the existing local asset store for website covers. */
  dataDir?: string;
  /** Injectable only to keep the bounded cover download deterministic in unit tests. */
  fetchImpl?: typeof fetch;
}
