export type MemoryFailureReason =
  | 'scope-unresolved'
  | 'session-source-unavailable'
  | 'stale-input'
  | 'redaction-failed'
  /** 模型服务环境故障（网络、余额与额度、限流、5xx、鉴权、超时、取消），与会话内容无关。 */
  | 'model-unavailable'
  /** 模型拒绝或无法完成本次请求，且不属于环境故障（4xx 请求错误、内容拦截、无法识别的错误）。 */
  | 'model-request-failed'
  | 'model-invalid-output'
  | 'agent-limit-exceeded'
  | 'size-limit-exceeded'
  | 'store-unavailable'
  | 'view-render-failed'
  | 'view-io-failed'
  | 'view-path-unsafe'
  | 'content-not-found'
  | 'invalid-query';
