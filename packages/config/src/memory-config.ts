import {
  explicitMemoryVersion,
  isMemoryV2Enabled,
  type MemoryVersionConfig,
} from '@mavis/shared/memory-version';

export { isMemoryV2Enabled } from '@mavis/shared/memory-version';

export interface DailyDigestConfig {
  /**
   * Generate daily digest files under `<dataDir>/agents/<name>/daily/`.
   *
   * This only gates digest generation and daily TTL archival. It does NOT
   * disable the scheduler itself: session-level fallback re-prompts and
   * memory-tracking cleanup continue to run.
   *
   * Default: false.
   */
  enabled: boolean;
}

export interface MemoryConfig {
  /** V1 模式下按 Agent 关闭旧版召回；V2 接管后统一停用。 */
  legacyRecallDisabledAgents?: Record<string, boolean>;
  /**
   * Master switch for desktop memory behavior.
   *
   * When false, the desktop daemon/plugin stop injecting memory, showing
   * memory reminders, auto-generating/cleaning memory, and accepting memory
   * writes through Mavis APIs. Existing files are preserved and read/search
   * remains available for inspection.
   *
   * 新安装的托管 Desktop / TUI 显式写入 false；已有配置缺字段时回退 true。
   */
  enabled: boolean;
  /** 版本选择；解析入口始终补齐，旧调用方可省略。总开关关闭时保留选择。 */
  v2_enabled?: boolean;
  /**
   * Opt-in hot-path reminder that asks the main agent to evaluate durable memory.
   *
   * Default: false.
   */
  proactive: boolean;
  dailyDigest: DailyDigestConfig;
  v2: MemoryV2Config;
}

/** 抽取与整理允许的推理强度档位（设计 §2.3）。 */
export type MemoryReasoningEffort = 'low' | 'medium' | 'high';

export interface MemoryV2Config {
  /** @deprecated 旧版本选择字段；新写入使用 memory.v2_enabled。 */
  enabled?: boolean;
  /** 完整本地执行日志，写入 <dataDir>/memories/logs/；默认关闭。 */
  detailedLoggingEnabled: boolean;
  /** 控制 capture 与 consolidation；V2 接管后可独立暂停。 */
  writeEnabled: boolean;
  /** 控制召回读取，可独立于写入关闭。 */
  recallEnabled: boolean;
  /** 运行中的旧会话空闲多久后允许抽取，按会话内容最后变化时刻判定。 */
  eligibleSessionIdleMs: number;
  /** 单次抽取送模型的 History token 预算，按完整 Turn group 从新到旧裁剪。 */
  maxCaptureInputTokens: number;
  /** 单份会话记忆文档的字节上限；模型返回超出即判输出非法，不截断。 */
  maxSessionDocBytes: number;
  /** 单 scope 参与整理的 Session 数上限。 */
  maxSelectedSessions: number;
  /** 单次整理送模型的 token 上限。 */
  maxConsolidationInputTokens: number;
  /** MEMORY.md 输出上限，同时是 search 单次线性扫描的成本上界。 */
  maxMemoryMarkdownBytes: number;
  /** 生成摘要写入前的 o200k_base token 上限；读取侧完整注入。 */
  maxSummaryInjectionTokens: number;
  /** 每次抽取唤醒最多执行的模型抽取数；unchanged 短路不计数（设计 §2.3）。 */
  maxCaptureSessionsPerWake: number;
  /** 单批抽取最多同时运行的任务数；实际并发也受领取上限约束。 */
  maxCaptureConcurrency: number;
  /** 候选年龄窗（天）；updatedAtMs 超窗的旧会话退出候选资格。 */
  eligibleSessionMaxAgeDays: number;
  /** 同一 source revision 的模型尝试上限；耗尽转 retry-exhausted 终态，新 revision 重置。 */
  maxCaptureAttemptsPerRevision: number;
  /** 抽取失败后的最早重试间隔；失败记账持久化，重启不清零。 */
  captureFailureBackoffMs: number;
  /** 整理成功冷却：距上次成功不足此值时跳过常规重建；治理收敛与首次发布绕过。 */
  publicationCooldownMs: number;
  /** Optional five-field cron window for starting consolidation, in local time; unset disables it. */
  consolidationCron: string | undefined;
  /**
   * Stage Two 整理 agent 每次运行的物理模型请求数上限：上下文压缩请求与上游重试都计入。
   * 耗尽时整轮失败并丢弃工作目录（设计 §5.4）。配置名沿用旧称，已自定义的值不丢失。
   */
  maxConsolidationAgentTurns: number;
  /** MiniMax 登录托管订阅保护线（剩余百分比，0-100）；任一有限窗口低于此值跳过对应后台阶段，未知放行。 */
  minModelQuotaRemainingPercent: number;
  /** 兼容字段：旧配置的抽取模型，仅在 consolidationModel 缺失时作为记忆模型。不进入合同。 */
  captureModel: string | undefined;
  /** 抽取的推理强度。不进入合同。 */
  captureReasoningEffort: MemoryReasoningEffort;
  /** 记忆模型：抽取、整理与迁移共用；undefined 时回退 captureModel，再回退运行时默认模型。不进入合同。 */
  consolidationModel: string | undefined;
  /** 整理的推理强度。不进入合同。 */
  consolidationReasoningEffort: MemoryReasoningEffort;
  /** 留存窗口（天），按 last_used_at_ms ?? captured_at_ms 判断。 */
  retentionDays: number;
}

/**
 * Memory V2 功能参数的基础缺省值，与设计 §2.3 同步。生成与使用在这里是关闭的：领域服务直接装配
 * （`resolveMemoryV2Config`）时沿用显式启用语义。应用解析配置时的缺省值见 config.ts 的 `DEFAULTS.memory`：
 * 所有渠道缺省 V2，生成与使用开启。
 */
export const MEMORY_V2_DEFAULTS: Readonly<MemoryV2Config> = {
  enabled: false,
  detailedLoggingEnabled: false,
  writeEnabled: false,
  recallEnabled: false,
  eligibleSessionIdleMs: 6 * 60 * 60 * 1000,
  maxCaptureInputTokens: 64_000,
  maxSessionDocBytes: 64 * 1024,
  maxSelectedSessions: 256,
  maxConsolidationInputTokens: 256_000,
  maxMemoryMarkdownBytes: 2 * 1024 * 1024,
  maxSummaryInjectionTokens: 2_500,
  maxCaptureSessionsPerWake: 6,
  maxCaptureConcurrency: 2,
  eligibleSessionMaxAgeDays: 30,
  maxCaptureAttemptsPerRevision: 3,
  captureFailureBackoffMs: 60 * 60 * 1000,
  publicationCooldownMs: 6 * 60 * 60 * 1000,
  consolidationCron: undefined,
  maxConsolidationAgentTurns: 128,
  minModelQuotaRemainingPercent: 20,
  captureModel: undefined,
  captureReasoningEffort: 'low',
  consolidationModel: undefined,
  consolidationReasoningEffort: 'medium',
  retentionDays: 90,
};

// ── Memory config parsing ──────────────────────────────────────

/**
 * 显式选择 V2、生成与使用都关闭的字段。新安装、升级前已关闭旧版记忆的迁移和最低档账号的关闭都写这一组。
 * 没写版本时缺省也是 V2，这里仍显式写出版本，不依赖缺省值。
 */
const MEMORY_V2_OFF = {
  v2_enabled: true,
  v2: { writeEnabled: false, recallEnabled: false },
} as const;

/** 同一组字段写成 `updateConfig` 的点路径补丁，供 Runtime 写配置时使用。 */
export function memoryV2OffConfigUpdates(): Record<string, boolean> {
  const updates: Record<string, boolean> = { 'memory.v2_enabled': MEMORY_V2_OFF.v2_enabled };
  for (const [key, value] of Object.entries(MEMORY_V2_OFF.v2)) updates[`memory.v2.${key}`] = value;
  return updates;
}

/** 新安装写入的记忆配置：旧版总开关关闭，并写入 `MEMORY_V2_OFF`。 */
export function freshInstallMemoryConfig(): Record<string, unknown> {
  return { enabled: false, v2_enabled: MEMORY_V2_OFF.v2_enabled, v2: { ...MEMORY_V2_OFF.v2 } };
}

/**
 * 升级前关闭了旧版记忆（`memory.enabled: false`），也从未选择过版本（`explicitMemoryVersion` 为
 * undefined）。切到 V2 后这类配置保持关闭；解析与写盘迁移共用这一判断。
 */
function isLegacyOffWithoutVersion(memoryObj: Record<string, unknown>): boolean {
  return memoryObj.enabled === false && explicitMemoryVersion(memoryObj) === undefined;
}

/**
 * 升级前关闭了旧版记忆、也从未选择过版本的配置，切到 V2 后保持关闭：显式选择 V2，并把生成与使用写成关闭；
 * `v2` 不是对象时是无效值，同样按空对象处理并覆盖。写入后配置带有显式版本，条件不再成立，因此只会生效一次。
 * 返回值表示 `raw` 是否被修改。
 */
export function migrateLegacyMemoryOffToV2(raw: Record<string, unknown>): boolean {
  const memoryObj = plainObject(raw.memory);
  if (!memoryObj || !isLegacyOffWithoutVersion(memoryObj)) return false;
  memoryObj.v2_enabled = MEMORY_V2_OFF.v2_enabled;
  memoryObj.v2 = { ...(plainObject(memoryObj.v2) ?? {}), ...MEMORY_V2_OFF.v2 };
  return true;
}

export function parseMemoryConfig(
  raw: Record<string, unknown>,
  memoryDefaults: MemoryConfig,
): MemoryConfig {
  const memoryObj = plainObject(raw.memory) ?? {};
  const dailyDigestObj = plainObject(memoryObj.dailyDigest) ?? {};
  const v2Obj = plainObject(memoryObj.v2) ?? {};
  // 旧版记忆关闭且从未选择过版本：解析时生成与使用同样缺省关闭，写盘迁移失败或外部配置文件也不会被缺省值打开。
  const defaults = isLegacyOffWithoutVersion(memoryObj)
    ? { ...memoryDefaults.v2, ...MEMORY_V2_OFF.v2 }
    : memoryDefaults.v2;

  const disabledAgents = memoryObj.legacyRecallDisabledAgents;
  return {
    legacyRecallDisabledAgents:
      disabledAgents && typeof disabledAgents === 'object' && !Array.isArray(disabledAgents)
        ? Object.fromEntries(
            Object.entries(disabledAgents).filter(([, value]) => typeof value === 'boolean'),
          )
        : {},
    enabled: typeof memoryObj.enabled === 'boolean' ? memoryObj.enabled : memoryDefaults.enabled,
    proactive:
      typeof memoryObj.proactive === 'boolean' ? memoryObj.proactive : memoryDefaults.proactive,
    dailyDigest: {
      enabled:
        typeof dailyDigestObj.enabled === 'boolean'
          ? dailyDigestObj.enabled
          : memoryDefaults.dailyDigest.enabled,
    },
    // 版本只认配置自己的选择；没有时取缺省版本，所有渠道都是 V2。
    v2_enabled: explicitMemoryVersion(memoryObj) ?? isMemoryV2Enabled(memoryDefaults),
    v2: {
      ...(typeof v2Obj.enabled === 'boolean' ? { enabled: v2Obj.enabled } : {}),
      detailedLoggingEnabled: booleanOr(
        v2Obj.detailedLoggingEnabled,
        defaults.detailedLoggingEnabled,
      ),
      writeEnabled: booleanOr(v2Obj.writeEnabled, defaults.writeEnabled),
      recallEnabled: booleanOr(v2Obj.recallEnabled, defaults.recallEnabled),
      eligibleSessionIdleMs: positiveIntegerOr(
        v2Obj.eligibleSessionIdleMs,
        defaults.eligibleSessionIdleMs,
      ),
      maxCaptureInputTokens: positiveIntegerOr(
        v2Obj.maxCaptureInputTokens,
        defaults.maxCaptureInputTokens,
      ),
      maxSessionDocBytes: positiveIntegerOr(v2Obj.maxSessionDocBytes, defaults.maxSessionDocBytes),
      maxSelectedSessions: positiveIntegerOr(
        v2Obj.maxSelectedSessions,
        defaults.maxSelectedSessions,
      ),
      maxConsolidationInputTokens: positiveIntegerOr(
        v2Obj.maxConsolidationInputTokens,
        defaults.maxConsolidationInputTokens,
      ),
      maxMemoryMarkdownBytes: positiveIntegerOr(
        v2Obj.maxMemoryMarkdownBytes,
        defaults.maxMemoryMarkdownBytes,
      ),
      maxSummaryInjectionTokens: positiveIntegerOr(
        v2Obj.maxSummaryInjectionTokens,
        defaults.maxSummaryInjectionTokens,
      ),
      maxCaptureSessionsPerWake: positiveIntegerOr(
        v2Obj.maxCaptureSessionsPerWake,
        defaults.maxCaptureSessionsPerWake,
      ),
      maxCaptureConcurrency: positiveIntegerOr(
        v2Obj.maxCaptureConcurrency,
        defaults.maxCaptureConcurrency,
      ),
      eligibleSessionMaxAgeDays: positiveIntegerOr(
        v2Obj.eligibleSessionMaxAgeDays,
        defaults.eligibleSessionMaxAgeDays,
      ),
      maxCaptureAttemptsPerRevision: positiveIntegerOr(
        v2Obj.maxCaptureAttemptsPerRevision,
        defaults.maxCaptureAttemptsPerRevision,
      ),
      captureFailureBackoffMs: positiveIntegerOr(
        v2Obj.captureFailureBackoffMs,
        defaults.captureFailureBackoffMs,
      ),
      publicationCooldownMs: positiveIntegerOr(
        v2Obj.publicationCooldownMs,
        defaults.publicationCooldownMs,
      ),
      consolidationCron:
        typeof v2Obj.consolidationCron === 'string'
          ? v2Obj.consolidationCron.trim() || undefined
          : defaults.consolidationCron,
      maxConsolidationAgentTurns: positiveIntegerOr(
        v2Obj.maxConsolidationAgentTurns,
        defaults.maxConsolidationAgentTurns,
      ),
      minModelQuotaRemainingPercent: percentOr(
        v2Obj.minModelQuotaRemainingPercent,
        defaults.minModelQuotaRemainingPercent,
      ),
      captureModel: modelNameOr(v2Obj.captureModel, defaults.captureModel),
      captureReasoningEffort: reasoningEffortOr(
        v2Obj.captureReasoningEffort,
        defaults.captureReasoningEffort,
      ),
      consolidationModel: modelNameOr(v2Obj.consolidationModel, defaults.consolidationModel),
      consolidationReasoningEffort: reasoningEffortOr(
        v2Obj.consolidationReasoningEffort,
        defaults.consolidationReasoningEffort,
      ),
      retentionDays: positiveIntegerOr(v2Obj.retentionDays, defaults.retentionDays),
    },
  };
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function positiveIntegerOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function percentOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100
    ? value
    : fallback;
}

function modelNameOr(value: unknown, fallback: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function reasoningEffortOr(value: unknown, fallback: MemoryReasoningEffort): MemoryReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high' ? value : fallback;
}

/** V2 接管后，旧 Agent 记忆退出召回。 */
export function isLegacyMemoryRecallEnabled(
  memory:
    | (MemoryVersionConfig & {
        enabled?: boolean;
        legacyRecallDisabledAgents?: Readonly<Record<string, boolean>>;
      })
    | undefined,
  agentName: string,
): boolean {
  return (
    !isMemoryV2Enabled(memory) &&
    memory?.enabled !== false &&
    memory?.legacyRecallDisabledAgents?.[agentName] !== true
  );
}
