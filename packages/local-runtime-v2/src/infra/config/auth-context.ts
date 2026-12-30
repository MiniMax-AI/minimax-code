/**
 * 账号封控标记。只在服务端 60 秒内确认过封控时才有，由封控状态服务叠加到登录态上；
 * 过了 endAt 失效，判定交还服务端。身份和 token 都保留。
 */
export interface LocalRuntimeAccountHold {
  /**
   * 封控结束时间，Unix 毫秒。永久封禁没有真实结束时间，这里是占位值
   * （`Number.MAX_SAFE_INTEGER`，或只活一次确认有效期的兜底时间），不用于展示。
   */
  readonly endAt: number;
  /**
   * 永久封禁。服务端不给结束时间，文案不能出现时间；展示前统一过
   * `accountHoldDisplayEndAt`，不要直接把 `endAt` 透给文案或 `details`。
   */
  readonly permanent?: boolean;
}

/** Live local-runtime identity used by managed model and content-safety requests. */
export interface LocalRuntimeAuthContext {
  readonly accessToken?: string;
  readonly loginEpoch?: string;
  readonly realUserID?: string;
  readonly userEmail?: string;
  readonly userName?: string;
  readonly subUserName?: string;
  /** Electron-internal propagation state; omitted by non-Desktop hosts. */
  readonly authState?: 'pending' | 'authenticated' | 'logged_out';
  /** 服务端确认过的账号封控；没有它就是没有答案，平台请求照常发出。 */
  readonly accountHold?: LocalRuntimeAccountHold;
}
