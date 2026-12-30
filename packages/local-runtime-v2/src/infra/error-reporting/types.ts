/**
 * 桌面端错误日志上报的公共类型与可调参数。
 *
 * 本模块为 local-runtime 提供通用错误日志上报能力。首个使用方是 LLM provider 的
 * 物理请求失败，但数据结构不限定事件类型，后续其他子系统可以复用同一链路。
 *
 * 设计约束（见技术方案「MCode 桌面端错误日志批量上报」）：
 * - 只能位于 packages/local-runtime，不得移入 packages/shared，也不得依赖 apps/electron。
 * - 只存内存，不写磁盘、SQLite、outbox 或 dataDir 缓存。
 * - 上报故障不得影响 LLM 请求、自动重试或 turn 结果。
 * - 原始 `event_log` 不做脱敏，但不得以明文离开进程；写入 HTTP 请求体前必须使用
 *   AES-256-GCM 加密（见 ./crypto.ts）。
 */

import type { LocalRuntimeAuthContext } from '../config/auth-context.js';
import type { LocalRuntimeRoutingContext } from '../config/routing-headers.js';
import type { MavisBuildEnv, MavisRegion } from '@mavis/config';

/**
 * 调用方生成并缓存在内存中的一条错误事件。
 *
 * 此阶段 `event_log` 保存原始明文错误。它只在发送时、写入 HTTP 请求体之前加密，
 * 从而保证加密密钥所用的当前登录 token 与同一批请求的认证 token 一致。
 */
export interface DesktopErrorLog {
  /** 错误类别，例如 `'llm_request_failure'`；应保持低基数。 */
  event_type: string;
  /**
   * 内存中：未脱敏的原始错误日志（name、message、stack）。
   * HTTP 请求体中：`v1.<nonce>.<ciphertext+tag>` 加密字符串。
   */
  event_log: string;
  /** 错误发生时间，Unix 毫秒时间戳。 */
  occurred_at_ms: number;
  /**
   * 事件位置的“文件路径 + 函数名”。刻意不含行号，避免无关改动导致值变化，例如：
   * `packages/agent-core/src/pi-turn-runner/metrics.ts#recordLLMSettled`.
   */
  code_location: string;
}

/**
 * 对外暴露的上报接口。调用方只需传入完整的 {@link DesktopErrorLog}；批处理、加密、
 * 认证与传输均由内部完成。
 */
export interface DesktopErrorReporter {
  /**
   * 将事件加入队列。调用方无需等待且不会收到异常：超大事件直接丢弃，达到批量阈值时
   * 触发异步发送。
   */
  report(event: DesktopErrorLog): void;
  /**
   * 立即发送当前缓冲区。进行中的发送完成或被丢弃后返回；关闭时可安全调用，且永不 reject。
   */
  flush(): Promise<void>;
  /**
   * 停止内部定时器并尽力执行一次最终发送，用于进程优雅关闭；永不 reject。
   */
  close(): Promise<void>;
}

/**
 * 行为调节参数。每个字段都有方案指定的默认值（见
 * {@link DESKTOP_ERROR_REPORTING_DEFAULTS}）；测试可覆盖它们以保证结果确定。
 */
export interface DesktopErrorReporterOptions {
  /** 每次发送时读取实时登录态（token 与真实用户 ID）。 */
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** Managed backend 路由请求头，与其他云端调用保持一致。 */
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  /** 可注入的 fetch，默认使用全局 `fetch`；延迟读取以便测试替换。 */
  fetchImpl?: typeof fetch;
  /** endpoint host 的 region 选择器，默认使用 `getRuntimeRegion`。 */
  region?: () => MavisRegion;
  /** endpoint host 的 build env 选择器，默认使用 `getRuntimeBuildEnv`。 */
  buildEnv?: () => MavisBuildEnv;
  /** 可注入时钟，默认使用 `Date.now`。 */
  nowMs?: () => number;
  /** 缓冲达到该数量后发送，默认值见 {@link DESKTOP_ERROR_REPORTING_DEFAULTS.batchSize}。 */
  batchSize?: number;
  /** 发送不满一批事件的空闲定时器，默认 5000 ms。 */
  flushIntervalMs?: number;
  /** 缓冲事件硬上限，超出后丢弃最早事件，默认 200。 */
  maxBufferEvents?: number;
  /** 单次请求的事件上限，每次发送最多取该数量，默认 50。 */
  maxBatchEvents?: number;
}

/** 方案为 {@link DesktopErrorReporterOptions} 指定的默认值。 */
export const DESKTOP_ERROR_REPORTING_DEFAULTS = {
  batchSize: 20,
  flushIntervalMs: 5_000,
  maxBufferEvents: 200,
  maxBatchEvents: 50,
} as const;

/**
 * 单条原始 `event_log` 的最大字节数（16 KiB）。更大的事件整体丢弃，不做截断，
 * 以限制内存和请求大小，并避免发送不完整、可能误导的日志。
 */
export const MAX_EVENT_LOG_BYTES = 16 * 1024;
