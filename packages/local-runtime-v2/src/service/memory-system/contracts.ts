import type { MemoryExecutionQuery, MemoryExecutionRecorder } from './execution/contracts.js';
import type { MemoryDiagnosticRecorder } from './contracts/diagnostics.js';
import type { MemoryRolloutOptions } from './contracts/rollout-contracts.js';
import type {
  MemoryFileSearchInput,
  MemoryFileSearchOutput,
  MemoryFileReadInput,
  MemoryFileReadOutput,
  MemoryFileResult,
  MemoryNoteOutput,
  MemoryToolInput,
  MemoryToolOutput,
} from './contracts/file-contracts.js';
import type { MemoryV2Config as AppMemoryV2Config } from '@mavis/config';
import type { MemoryFailureReason } from './contracts/errors.js';
import type { ConsolidationWorkdirStore } from './contracts/workdir-contracts.js';
import type {
  ScopeKey,
  MemoryScopeRow,
  SessionStateRow,
  CaptureAttemptRow,
  CaptureCommitInput,
  RecordCaptureFailureInput,
  ApplyContentEditInput,
  SelectionInput,
  BaselineFile,
  ConsolidationCommitInput,
  ResetScopeInput,
  ResetScopeRow,
  ExcludeSessionInput,
  DeleteSessionInput,
  RecordUsageInput,
  RecordUsageRow,
  ListExpiredSessionCandidatesInput,
  ExpiredSessionCandidate,
  PruneExpiredInput,
  PruneExpiredRow,
  ReconciliationWork,
  UpdateBaselineSummaryInput,
} from './contracts/storage-contracts.js';
import type { AppDb } from '../../infra/db/client.js';
import type {
  CaptureModelInputV1,
  CaptureModelOutputV1,
  ConsolidationEditInputV1,
  ConsolidationEditOutputV1,
  LegacyMigrationModelInputV1,
  MemoryHistorySnapshotV1,
  MemoryModelResult,
  ResolvedModelContract,
} from './contracts/model-contracts.js';

export type {
  MemoryFileSearchInput,
  MemoryFileSearchOutput,
  MemoryFileReadInput,
  MemoryFileReadOutput,
  MemoryFileResult,
  MemoryToolInput,
  MemoryToolOutput,
} from './contracts/file-contracts.js';

export { MEMORY_SUMMARY_FILE } from './contracts/storage-contracts.js';
export type { MemoryAccountPlan, MemoryRolloutOptions } from './contracts/rollout-contracts.js';

export type {
  ScopeKey,
  MemoryScopeRow,
  SessionStateRow,
  CaptureAttemptRow,
  CaptureCommitInput,
  RecordCaptureFailureInput,
  ApplyContentEditInput,
  SelectionInput,
  BaselineFile,
  ConsolidationCommitInput,
  ResetScopeInput,
  ResetScopeRow,
  ExcludeSessionInput,
  DeleteSessionInput,
  RecordUsageInput,
  RecordUsageRow,
  ListExpiredSessionCandidatesInput,
  ExpiredSessionCandidate,
  PruneExpiredInput,
  PruneExpiredRow,
  ReconciliationWork,
  UpdateBaselineSummaryInput,
} from './contracts/storage-contracts.js';
export type {
  CaptureModelInputV1,
  CaptureModelOutputV1,
  ConsolidationEditInputV1,
  ConsolidationEditOutputV1,
  LegacyMigrationModelInputV1,
  MemoryHistoryEventV1,
  MemoryHistorySnapshotV1,
  MemoryModelResult,
  ResolvedModelContract,
} from './contracts/model-contracts.js';
/**
 * Memory V2 共享契约。
 *
 * 唯一事实源是 `.harness/docs/specs/memory-v2-design.md` 的 §2.2-§2.5、§5.2-§5.14、
 * §5.16、§5.17 与 §10；本文件是这些章节的逐条转写，不引入文档之外的语义。
 * 全部实现模块都只依赖本文件，任何契约调整必须先改设计文档再回写这里。
 *
 * 不包含 §5.15 MemoryApplication：它依赖 thrift-gen 生成的 Desktop 请求/响应类型，
 * IDL 不在本仓库，需另走 desktop-service-idl-first 跨仓流程。
 */

// ---------------------------------------------------------------------------
// 2.2 作用域
// ---------------------------------------------------------------------------
/**
 * 全局作用域的固定标识（§2.2）。本地桌面即单用户，记忆归用户而非某个 Agent 或 Project；
 * Agent、Project 名称与工作目录降级为记忆产物中的内容标注。
 * 保留 ScopeKey 类型与目录层级是为将来再分区留出位置。
 */
export const GLOBAL_SCOPE_KEY = 'global' as ScopeKey;

// ---------------------------------------------------------------------------
// 2.3 配置与触发门槛
// ---------------------------------------------------------------------------
/** Memory V2 的运行期开关与容量上限。默认值与依据见设计 §2.3。 */
export interface MemoryV2Config extends AppMemoryV2Config {
  /** 总开关开启且选择 V2；功能权限由生产配置入口合成。 */
  readonly active: boolean;
}

// ---------------------------------------------------------------------------
// 2.4 History 与抽取确定性
// ---------------------------------------------------------------------------
// 规范化 History 快照与模型任务输入输出见 `model-contracts.ts`，从本文件统一 re-export。

// ---------------------------------------------------------------------------
// 5.2 AccessPolicy
// ---------------------------------------------------------------------------
/** 作用域解析结果。全局单作用域下恒可解析；失败只来自请求会话本身不可读。 */
export type MemoryScopeResolution =
  | {
      /** 表示请求会话存在且上下文可读，scopeKey 恒为 GLOBAL_SCOPE_KEY。 */
      readonly status: 'resolved';
      /** 全局作用域常量；持久行读取时由 Repository 校验后恢复同一品牌。 */
      readonly scopeKey: ScopeKey;
      /** 写入记忆产物 frontmatter 与来源标注的元数据（§2.2、§6.2）；任一缺失按未标注处理。 */
      readonly annotations: {
        readonly agentName?: string;
        readonly projectName?: string;
        readonly workspaceDir?: string;
      };
    }
  | {
      /** 请求会话不存在或上下文不可读；调用方按无记忆继续，管理接口返回同码。 */
      readonly status: 'scope-unresolved';
    };

/** 三类能力分别判定的结果。任一为 false 时 reasons 至少包含一条对应原因。 */
export interface MemoryAccessDecision {
  /** 是否允许对该会话执行 capture 与后续 consolidation。 */
  readonly canGenerate: boolean;
  /** 是否允许注入摘要并开放三个 Memory 工具。 */
  readonly canRecall: boolean;
  /** 是否允许 Desktop 管理操作（读列表、遗忘、Reset、迁移）。 */
  readonly canManage: boolean;
  /** 全部未通过的判定项，按检查顺序排列，供 Desktop 展示与指标标签。 */
  readonly reasons: readonly MemoryAccessReason[];
}

/** 稳定的拒绝原因。新增项只追加，不复用旧值。 */
export type MemoryAccessReason =
  | 'generation-disabled'
  | 'recall-disabled'
  | 'scope-unresolved'
  | 'external-context-excluded'
  | 'session-deleted'
  | 'pre-reset-epoch'
  | 'session-not-root';

/**
 * 作用域解析与权限判定。纯函数，无 I/O、无可变状态，同步返回，以 const 单例导出。
 * 全部输入由调用方备好；本 port 不读 DB、不读文件、不调用 SessionSystem。
 */
export interface AccessPolicy {
  /** 由会话上下文构造解析结果；上下文可读即返回全局 scopeKey 与标注元数据。 */
  resolve(input: {
    /** 会话上下文是否成功读取；false 即 scope-unresolved。 */
    readonly contextAvailable: boolean;
    /** 运行时已解析 Agent 身份；缺失只影响标注，不影响解析。 */
    readonly agentName: string | undefined;
    /** SessionSystem 返回的 Project 名称；缺失按未标注处理。 */
    readonly projectName: string | undefined;
    /** 会话工作目录；缺失按未标注处理。 */
    readonly workspaceDir: string | undefined;
  }): MemoryScopeResolution;

  /** 判定三类能力。调用方已完成 resolve；未解析时直接按 scope-unresolved 处理，不调用本方法。 */
  evaluate(input: {
    /** §2.3 的全局开关与上限快照。 */
    readonly config: MemoryV2Config;
    /** 目标会话的排除状态；未排除时为 undefined。 */
    readonly exclusionReason: string | undefined;
    /** 用户顶层对话身份；兼容 branch 与历史 root，独立于历史抽取门槛。 */
    readonly rootConversation: boolean;
    /** 会话创建时刻，与 resetAtMs 比较判断是否属于当前记忆纪元。 */
    readonly sessionCreatedAtMs: number;
    /** 全局 scope 当前的 reset_at_ms。 */
    readonly resetAtMs: number;
  }): MemoryAccessDecision;
}

// ---------------------------------------------------------------------------
// 5.3 SessionMemorySource
// ---------------------------------------------------------------------------
/**
 * SessionSystem 会话数据的只读包装，承担快速筛选、规范化与脱敏。
 * 不持久化、不写回 SessionSystem。
 */
export interface SessionMemorySource {
  /** 读取会话的身份、标注与策略上下文，供 AccessPolicy 解析与判定。不读消息内容。 */
  readContext(sessionId: string): Promise<SessionMemoryContextResult>;

  /**
   * 读取按 §2.4 规范化、脱敏并裁剪到 token 预算内的 History 快照。
   * `ineligible` 表示未通过真实用户输入、完整 Turn 或 100 token 快速筛选。
   * `invalid` 表示会话存在但内容无法规范化（非法 Unicode、事件序号冲突），
   * 调用方按 §10 的输入脱敏失败路径处理，不重试同一 revision。
   */
  readHistory(input: {
    readonly sessionId: string;
    /** 本次抽取的 token 预算，来自 config.maxCaptureInputTokens。 */
    readonly maxInputTokens: number;
  }): Promise<
    | { readonly status: 'found'; readonly snapshot: MemoryHistorySnapshotV1 }
    | { readonly status: 'not-found' | 'invalid' | 'ineligible' }
  >;

  /** 只取当前修订号，用于提交前的条件校验，避免为比对 revision 读取全量 History。 */
  currentRevision(sessionId: string): Promise<string | 'not-found'>;

  /** 供 Turn 唤醒的协调轮次查询旧会话，先过滤元数据，再读取 History（§5.3）。 */
  listCaptureCandidates(input: {
    /** 只返回创建时间严格小于该值的会话；来自触发 Turn 的可信开始时刻。 */
    readonly createdBeforeMs: number;
    /** 触发会话集合，在元数据过滤阶段排除。 */
    readonly excludeSessionIds: readonly string[];
    /** 空闲判定阈值，来自 config.eligibleSessionIdleMs。 */
    readonly idleForMs: number;
    /** 候选年龄窗（天），来自 config.eligibleSessionMaxAgeDays；updatedAtMs 超窗的会话不返回。 */
    readonly maxAgeDays: number;
    /** 单次返回上限，防止一轮协调无界扩张。 */
    readonly limit: number;
    /** 上一批返回的 nextCursor；首批省略。 */
    readonly cursor?: string;
  }): Promise<{
    /** 按 `updatedAtMs` 升序、`sessionId` 升序返回，排序稳定且与调用时刻无关。 */
    readonly candidates: readonly SessionCaptureCandidate[];
    /** 还有更多候选时返回；为 undefined 表示本轮候选已取尽。 */
    readonly nextCursor?: string;
  }>;
}

// ---------------------------------------------------------------------------
// 5.4 ModelGateway
// ---------------------------------------------------------------------------
/**
 * 全部模型执行的统一出口，含单发调用与内部整理 agent。返回值或产物一律由调用方做
 * 信封校验、脱敏和上限校验后才允许落盘；模型没有提交权限。
 * 单发调用不接触 DB 与文件；consolidateInPlace 只能读写调用方给定的工作目录。
 */
export interface ModelGateway {
  /** 解析当前生效的模型合同；contractId 参与 digest 计算，变化即触发重抽或重建。 */
  resolveContract(kind: 'capture' | 'consolidation' | 'migration'): Promise<ResolvedModelContract>;

  /** 单 Session 抽取，返回会话记忆文档候选。 */
  capture(input: CaptureModelInputV1): Promise<MemoryModelResult<CaptureModelOutputV1>>;

  /**
   * 整理选集（INIT / INCREMENTAL）：在工作目录内驱动内部整理 agent 编辑产物副本（§5.6）。
   * gateway 负责 agent 会话的创建、受限工具集（仅工作目录内读写，无记忆工具、无网络）与回收；
   * agent 结束不代表结果被接受，调用方读回工作目录做信封校验后才决定替换。
   * gateway 执行轮次与 1 小时墙钟上限，累计 token 仅记录用量；
   * 超限按 `agent-limit-exceeded` 失败，由调用方丢弃工作目录。工具结果按 64 KiB 分页。
   */
  consolidateInPlace(
    input: ConsolidationEditInputV1,
  ): Promise<MemoryModelResult<ConsolidationEditOutputV1>>;

  /** 旧记忆一次性迁移，把单个旧文件抽成与 capture 相同的文档信封。 */
  migrateLegacy(
    input: LegacyMigrationModelInputV1,
  ): Promise<MemoryModelResult<CaptureModelOutputV1>>;

  /** 阶段实际通道的订阅额度事实；准入决策归协调器，迁移保持原行为。 */
  readQuota(kind: 'capture' | 'consolidation'): Promise<MemoryModelQuota>;
}

/** 有限窗口保留原始剩余百分比；无限额与未知窗口分别表达。 */
type MemoryQuotaWindow = number | 'unlimited' | 'unknown';
export type MemoryModelQuota =
  | { readonly status: 'not-applicable'; readonly reason: 'unmanaged-model' | 'not-subscribed' }
  | { readonly status: 'unknown'; readonly reason: string }
  | {
      readonly status: 'available';
      readonly fiveHour: MemoryQuotaWindow;
      readonly weekly: MemoryQuotaWindow;
    };

// ---------------------------------------------------------------------------
// 5.5 CaptureService
// ---------------------------------------------------------------------------
/**
 * 单 Session 抽取的结果。只有 `updated` 会推进文档与状态行；`stale-input` 发生在
 * 提交前会话又更新时，事实层保持原值，由新一轮按当前 History 重抽。
 */
export type CaptureResult =
  /** 文档与状态行已同事务提交。`outputDigest` 供调用方判断选集是否变化。 */
  | {
      /** 表示本次抽取的文档与状态水位已经在同一 AppDb 事务提交，镜像已物化或待补物化。 */
      readonly status: 'updated';
      /** 本次成功覆盖的 Session。 */
      readonly sessionId: string;
      /** 按 §6.2 物化的镜像内容指纹，参与整理输入指纹计算。 */
      readonly outputDigest: string;
      /** 本次是否产出非空文档；false 表示合法空结果，该 Session 不进入选集。 */
      readonly hasContent: boolean;
    }
  /**
   * 三种都不是错误，调用方一律不重试：
   * `unchanged`  — source digest 与合同版本都没变，无需重抽；
   * `ineligible` — 未通过 §2.3 资格（活跃中、早于 reset_at_ms、被排除、非根任务等）；
   * `stale-input`— 提交时 sourceRevision 已变，说明会话又更新了，由新一轮处理。
   */
  | {
      /** 具体含义见本联合类型上方说明；stale-input 不推进状态行与文档。 */
      readonly status: 'unchanged' | 'ineligible' | 'stale-input';
    }
  /**
   * 可恢复故障。Reconciler 在失败记账表为该 (session, sourceRevision) 记一次尝试并写入
   * 持久退避时刻（§2.3、§6.1）；同一 revision 耗尽 maxCaptureAttemptsPerRevision 后
   * 转入 retry-exhausted 终态，新 revision 自动重置记账。`model-unavailable` 是环境故障，
   * 不记账，只停止本批模型任务并做进程内会话退避（§10）。不覆盖已有结果。
   */
  | {
      /** 表示本次工作延后，Reconciler 根据 reason 记账并按持久退避重试。 */
      readonly status: 'deferred';
      /** 本次延后的稳定失败码，用于退避分类与指标标签。 */
      readonly reason: MemoryFailureReason;
    };

/** 准备阶段的检查结果；历史输入估算采用固定 o200k_base，未包含提示词与模型输出。 */
export type CaptureInspection =
  | Exclude<CaptureResult, { readonly status: 'updated' }>
  | {
      readonly status: 'ready';
      readonly historyInputTokens: number;
      readonly agentName?: string;
      readonly projectName?: string;
      readonly workspaceDir?: string;
    };

export interface MemoryInspection {
  readonly createdBeforeMs: number;
  readonly captures: readonly (SessionCaptureCandidate & {
    readonly inspection:
      | CaptureInspection
      | { readonly status: 'backoff'; readonly attempt: CaptureAttemptRow };
  })[];
  readonly consolidation: {
    readonly cooldownUntilMs: number;
    readonly documents: readonly {
      readonly sessionId: string;
      readonly selected: boolean;
      readonly reason: 'selected' | 'selection-limit' | 'input-budget';
      readonly changed: boolean;
      readonly tokens: number;
    }[];
    readonly notes: readonly {
      readonly sessionId: string;
      readonly changed: boolean;
      readonly tokens: number;
    }[];
  };
}

/** 单 Session 抽取的入口。一次调用只处理一个 Session，不触发整理。 */
export interface CaptureService {
  /** sourceRevision、source digest 与抽取合同均未变化时返回 `unchanged`，不会重复消耗模型额度。 */
  capture(candidate: SessionCaptureCandidate): Promise<CaptureResult>;
}

// ---------------------------------------------------------------------------
// 5.6 ConsolidationService
// ---------------------------------------------------------------------------
/** 单 scope 整理的结果。只有 `published` 与 `empty` 会推进完成标记。 */
export type ConsolidationResult =
  /** 模型窗口不足时直接跳过，不发布或推进基线，也不进入失败退避。 */
  | {
      readonly status: 'skipped';
      readonly reason: 'model-context-too-small';
      /** 本轮解析到的模型登记窗口，供诊断事件定位。 */
      readonly contextWindow: number;
    }
  /** 全部文件已重建、完成标记与基线快照已同事务推进。 */
  | {
      /** 表示索引、摘要、退出选集文件清理、完成标记与基线快照已经全部提交。 */
      readonly status: 'published';
      /** 本轮完整选集的规范输入指纹，已经写入 consolidated_digest。 */
      readonly inputDigest: string;
      /** 本轮实际纳入的完整 Session 数量，不含被上限截掉或无内容的 Session。 */
      readonly sessionCount: number;
    }
  /**
   * `unchanged`  — inputDigest 未变且文件通过最低校验，本轮无事可做；
   * `cooldown`   — 距上次成功发布不足 publicationCooldownMs，本轮跳过且不读选集；
   *                治理收敛与首次发布（consolidated_digest IS NULL）绕过本状态；
   * `empty`      — 选集为空，已删除派生文件并写入空选集 digest；
   * `stale-input`— 结束时重读发现 epoch 或选集已变，完成标记不推进，由新一轮处理。
   */
  | {
      /** 具体含义见本联合类型上方说明；cooldown 与 stale-input 均不推进完成标记。 */
      readonly status: 'unchanged' | 'cooldown' | 'empty' | 'stale-input';
    }
  /** 可恢复故障，该 scope 退避后重试；已替换的单个文件保留，完成标记不推进。 */
  | {
      /** 表示本次整理延后，当前完成标记保持原值。 */
      readonly status: 'deferred';
      /** 本次延后的稳定失败码，用于 scope 级退避与指标标签。 */
      readonly reason: MemoryFailureReason;
    };

/** 单 scope 的索引与摘要重建入口。INIT 从当前完整选集生成；INCREMENTAL 在上一版产物上编辑（§5.6）。 */
export interface ConsolidationService {
  /**
   * 重建指定 scope 的当前索引与摘要。同一 scope 串行执行；并发调用由 §11 的写入互斥区
   * 串行化，不会产生交叉写。`reason` 为 'governance' 时绕过成功冷却（治理收敛、forget/Reset 后）。
   */
  rebuild(
    scopeKey: ScopeKey,
    options?: { readonly reason?: 'routine' | 'governance' },
  ): Promise<ConsolidationResult>;
  /**
   * 删除已经不能续跑的草稿（Reset、遗忘等治理变更、续跑次数或保留期到上限）。不调用模型，
   * 每轮协调在额度检查之前执行，草稿里已被遗忘的内容不会因为额度不足而一直留在磁盘上。
   */
  dropStaleCheckpoints(): Promise<void>;
  /** 关闭记忆写入后删除全部草稿：之后不会再整理，草稿里的会话记忆副本不留在磁盘上。 */
  discardCheckpoints(): Promise<void>;
}

// ---------------------------------------------------------------------------
// 5.7 RecallService
// ---------------------------------------------------------------------------
/** 摘要注入结果。三种非 ready 结果都不阻断 Turn，调用方按无记忆继续。 */
export type MemorySummaryResult =
  | {
      /** 表示 markdown 已通过读取门禁，可以注入当前新 Turn。 */
      readonly status: 'ready';
      /** 当前 memory_summary.md 的完整正文；生成阶段负责长度限制，读取侧不裁剪。 */
      readonly markdown: string;
    }
  | {
      /**
       * `empty` 表示当前无完成视图，`disabled` 表示 recallEnabled 关闭，
       * `scope-unresolved` 表示请求会话不可读；三者都按无记忆继续 Turn。
       */
      readonly status: 'empty' | 'disabled' | 'scope-unresolved';
    }
  | {
      /** 表示读取遇到基础设施或内容校验故障，本 Turn 按无记忆继续。 */
      readonly status: 'unavailable';
      /** 供日志、指标和 Desktop 映射使用的稳定失败码，不注入 Agent 上下文。 */
      readonly reason: MemoryFailureReason;
    };

/** Desktop 状态页所需的作用域快照。 */
export type MemoryScopeStatusResult =
  | {
      readonly status: 'ok';
      /** 三类能力的当前判定，直接取自 §5.2 MemoryAccessDecision。 */
      readonly access: MemoryAccessDecision;
      /** 当前选集算出的 inputDigest 与 consolidated_digest 不一致时为 true。 */
      readonly rebuildPending: boolean;
      readonly resetEpoch: number;
      /** 上次整理完成时刻；从未完成过整理时为 undefined。 */
      readonly lastConsolidatedAtMs?: number;
    }
  | { readonly status: 'scope-unresolved' }
  | { readonly status: 'unavailable'; readonly reason: MemoryFailureReason };

/** 单个会话记忆文档的读取结果。 */
export type MemoryReadResult =
  | {
      /** 表示该 Session 仍在当前选集资格内且文档非空。 */
      readonly status: 'ok';
      /** sessions/<sessionId>.md 的当前完整正文（§6.2 物化格式）。 */
      readonly markdown: string;
      /** 遗忘规则镜像内容（§6.2 规则格式）；无规则时省略。§5.15 GetMemoryV2SessionDoc 一并返回。 */
      readonly rulesMarkdown?: string;
      /** 对应的 output_digest，供调用方判断是否与索引同批次。 */
      readonly outputDigest: string;
    }
  | {
      /** `not-found` 覆盖状态行缺失、已排除和文档为空三种情况，调用方不区分。 */
      readonly status: 'not-found' | 'disabled' | 'scope-unresolved';
    }
  | { readonly status: 'unavailable'; readonly reason: MemoryFailureReason };

/** 分页列举当前作用域的会话记忆文档，供 Desktop 管理界面使用。 */
export type MemoryListResult =
  | {
      /** 表示本页已返回；sessions 可能为空数组。 */
      readonly status: 'ok';
      /** 本页会话记忆元数据，按选集顺序排列。 */
      readonly sessions: readonly MemoryListedSession[];
      /** 下一页游标；为 undefined 表示已到末页。 */
      readonly nextCursor?: string;
    }
  | { readonly status: 'empty' | 'scope-unresolved' }
  | { readonly status: 'unavailable'; readonly reason: MemoryFailureReason };

/** Desktop 列表中的单个会话记忆文档摘要。 */
export interface MemoryListedSession {
  /** 来源 Session，遗忘与详情读取以此为入参。 */
  readonly sourceSessionId: string;
  /** 文档一级标题（会话主题），供列表展示；无标题时为空串。 */
  readonly title: string;
  readonly byteSize: number;
  readonly hasForgetRules: boolean;
  /** 抽取时刻，供用户排序。 */
  readonly capturedAtMs: number;
  /** 最近被引用时刻；从未被引用时为 undefined。 */
  readonly lastUsedAtMs?: number;
}

/** 使用记账结果。无载荷结果仍保持 Service 层统一的 `{ status }` 形状。 */
export type MemoryUsageResult =
  | { readonly status: 'updated' | 'scope-unresolved' }
  | { readonly status: 'unavailable'; readonly reason: MemoryFailureReason };

/**
 * 召回侧的全部读取入口。所有方法都先过 AccessPolicy 与 `consolidated_digest` 读取门禁，
 * 每次读取当前状态（视图文件或文档物化），不绑定 Turn 开始时的版本（§5.7）。
 */
export interface RecallService {
  /** 每个 Turn 调用一次，返回待注入的摘要正文；非 ready 结果表示本 Turn 不展示摘要。 */
  loadSummaryForNewTurn(requestSessionId: string): Promise<MemorySummaryResult>;

  /**
   * 单次返回 Desktop 状态页所需的全部字段，承载 §9 的 `GetMemoryV2Status`。
   * 只要求 canManage；会话不可读时返回 status 为 scope-unresolved 的结果而非抛出。
   */
  getScopeStatus(requestSessionId: string): Promise<MemoryScopeStatusResult>;

  /** 工具注册的访问判定，独立于摘要或作用域行是否存在。 */
  canRecall(requestSessionId: string): Promise<boolean>;
  /** 显式用户修改请求独立于全局召回开关，继续遵守会话资格。 */
  canSubmitNote(requestSessionId: string): Promise<boolean>;
  search(
    input: MemoryFileSearchInput & { readonly requestSessionId: string },
  ): Promise<MemoryFileResult<MemoryFileSearchOutput>>;
  read(
    input: MemoryFileReadInput & { readonly requestSessionId: string },
  ): Promise<MemoryFileResult<MemoryFileReadOutput>>;

  /** 读取单个会话记忆文档的当前物化内容（§6.2 格式，与镜像字节一致）。 */
  readSessionMemory(input: {
    /** 发起请求的会话；服务据此解析目标作用域，调用方不构造 scope。 */
    readonly requestSessionId: string;
    /** 目标 Session 标识；服务校验字符集与 scope 归属。 */
    readonly sessionId: string;
  }): Promise<MemoryReadResult>;

  /**
   * 分页列举当前作用域的会话记忆文档，承载 §9 的 `ListMemoryV2Sessions`。
   * 只要求 canManage，不受 recallEnabled 影响：召回关闭时用户仍能查看与管理已有记忆。
   */
  listSessionMemories(input: {
    /** 发起请求的会话；服务据此解析作用域并校验管理权限。 */
    readonly requestSessionId: string;
    /** 上一页返回的 nextCursor；首页省略。游标只在当前 consolidated_digest 内有效。 */
    readonly cursor?: string;
    /** 默认 50，范围 1..200。 */
    readonly limit?: number;
  }): Promise<MemoryListResult>;

  /**
   * 记录引用标记自报的来源 Session（§5.7 引用协议），用于推进留存时间。
   * 存在且同 scope 的行以 `max(existing, usedAtMs)` 推进；不存在或跨 scope 的项忽略并计数上报。
   */
  recordUsage(input: {
    /** 发起请求的会话；服务据此解析作用域。 */
    readonly requestSessionId: string;
    /** 回答末尾引用标记自报的来源 Session。 */
    readonly sourceSessionIds: readonly string[];
    /** 以 `max(existing, usedAtMs)` 单调推进，乱序到达不会回退留存时间。 */
    readonly usedAtMs: number;
  }): Promise<MemoryUsageResult>;
}

// ---------------------------------------------------------------------------
// 5.8 GovernanceService
// ---------------------------------------------------------------------------
/** 治理操作的统一结果。成功只表示领域状态已提交，派生文件由本次调用或后台收敛。 */
export type GovernanceResult =
  | {
      /** 表示领域状态已提交，该 scope 已进入待重建。 */
      readonly status: 'accepted-for-rebuild';
      /** 受影响的作用域，供 Desktop 展示"正在更新记忆文件"。 */
      readonly scopeKey: ScopeKey;
    }
  | {
      /**
       * `content-not-found` 表示目标文本在事实层与视图文件中均未命中；
       * `unchanged` 表示操作合法但当前状态已满足，未产生新的待重建。
       */
      readonly status: 'content-not-found' | 'unchanged' | 'scope-unresolved';
    }
  | { readonly status: 'unavailable'; readonly reason: MemoryFailureReason };

export type AdHocNoteResult = MemoryFileResult<MemoryNoteOutput>;

/** Reset 的结果额外携带新纪元号，供 Desktop 确认与指标记录。 */
export type ResetResult =
  | {
      /** 表示 epoch 已推进、状态行（含文档与遗忘规则）与基线已清空、读取已立即返回空。 */
      readonly status: 'reset';
      readonly scopeKey: ScopeKey;
      /** 推进后的纪元号；只有创建于本纪元的 Session 能进入新的抽取结果。 */
      readonly resetEpoch: number;
      /** 文件删除是否在本次调用内完成；false 表示交由 Reconciler 重试，读取仍为空。 */
      readonly filesDeleted: boolean;
    }
  | { readonly status: 'scope-unresolved' }
  | { readonly status: 'unavailable'; readonly reason: MemoryFailureReason };

/** 一批留存清理的领域结果。 */
export type RetentionResult =
  | {
      readonly status: 'completed';
      /** 本批实际删除的 (scopeKey, sessionId) 对，供指标与日志。 */
      readonly prunedSessions: readonly {
        readonly scopeKey: ScopeKey;
        readonly sessionId: string;
      }[];
      /** 受影响、需要重建的作用域。 */
      readonly affectedScopeKeys: readonly ScopeKey[];
    }
  | { readonly status: 'unavailable'; readonly reason: MemoryFailureReason };

/**
 * 用户与系统对记忆的治理操作。全部同步返回，不等待模型重整理；
 * 直编与状态提交在本次调用内完成，模型级重组织由后台收敛（§5.8）。
 */
export interface GovernanceService {
  /**
   * §5.18 Ad-hoc Note 通道：把用户显式的记住/遗忘意图当轮落成 note-* 合成会话文档，
   * 零模型成本；记住与遗忘在存储层不区分，语义由整理 agent 执行。
   */
  addAdHocNote(input: {
    readonly requestSessionId: string;
    readonly toolCallId: string;
    /** 发起本次调用的 Turn；据此判定摘要写入是否发生在真实用户输入的根会话 Turn 里。 */
    readonly turnId: string;
    readonly note: string;
  }): Promise<AdHocNoteResult>;

  /** 遗忘一段具体内容：直编三层立即移除目标文本，并给来源会话追加遗忘规则。 */
  forgetContent(input: {
    /** 发起请求的会话；服务据此解析作用域并校验治理权限。 */
    readonly requestSessionId: string;
    /** 目标内容的来源 Session；内容无来源（仅存在于视图）时省略，此时只做视图直编。 */
    readonly sourceSessionId?: string;
    /** 要遗忘的确切文本，来自用户在视图或会话文档中的选取；按行级逐字匹配移除。 */
    readonly targetText: string;
  }): Promise<GovernanceResult>;

  /** 遗忘整个会话的记忆：清空文档、程序级排除后续重抽，并直编移除索引中该来源的条目。 */
  forgetSession(input: {
    /** 发起请求的会话；服务据此解析作用域并校验治理权限。 */
    readonly requestSessionId: string;
    /** 要整体遗忘的来源 Session。 */
    readonly sourceSessionId: string;
  }): Promise<GovernanceResult>;

  /** 清空整个作用域并建立新纪元。`confirmed` 必须为字面量 true，防止误调用。 */
  resetScope(input: {
    /** 发起请求的会话；服务据此解析作用域并校验 Reset 权限。 */
    readonly requestSessionId: string;
    /** 调用方完成用户确认后才传入字面量 true；其它值不构成合法请求。 */
    readonly confirmed: true;
  }): Promise<ResetResult>;

  /** 按外部上下文策略排除某个 Session：保留状态行、清空文档并删除镜像，防止同 revision 反复重试。 */
  excludeSession(input: {
    /** 被排除的 Session 自身；服务据此解析其所属作用域。 */
    readonly requestSessionId: string;
    /** 稳定排除原因，写入 exclusion_reason 并用于后续策略重新评估。 */
    readonly reason: string;
  }): Promise<GovernanceResult>;

  /** SessionSystem 删除会话后的回调。移除状态行（含文档与遗忘规则）与镜像。 */
  onSessionDeleted(input: {
    /** 已删除 Session 的所属会话上下文；SessionSystem 必须在删除前解析并传入。 */
    readonly requestSessionId: string;
  }): Promise<GovernanceResult>;

  /**
   * 执行一批留存清理，由 Reconciler 每轮调用（§5.10）。
   * 按 `last_used_at_ms ?? captured_at_ms` 判断超窗，删除状态行（含文档与规则）与对应镜像。
   * 归属治理节点而非 Reconciler，因为它与 forget / Reset 共享同一套"删除后待重建"的语义。
   */
  applyRetention(input: {
    /** 判定基准时刻。 */
    readonly nowMs: number;
    /** 留存窗口，来自 config.retentionDays。 */
    readonly retentionDays: number;
    /** 单批上限，防止一轮协调长时间占用写入互斥区。 */
    readonly limit: number;
  }): Promise<RetentionResult>;
}

// ---------------------------------------------------------------------------
// 5.9 LegacyMigrationService
// ---------------------------------------------------------------------------
/** 一个待迁移的旧记忆文件。迁移把它当作合成会话交给 Reconciler 调度（§8.3）。 */
export interface LegacyMigrationCandidate {
  /** 合成会话 ID：`legacy-` + 来源 agent 与相对路径的哈希，文件名安全且重跑稳定。 */
  readonly sessionId: string;
  /** 文件内容摘要；失败记账按它计次，内容变化后重新获得重试次数。 */
  readonly sourceRevision: string;
  /** 迁移文档标注的来源 agent。 */
  readonly agentName: string;
  /** 相对 dataDir 的来源路径，只用于日志与文档归因。 */
  readonly sourceFile: string;
  readonly content: string;
  /**
   * 来自用户手写资料时为 true。用户资料 `memory/user.md` 已不再迁移，迁移项恒为 false；
   * 字段属于迁移模型输入，保留不动以免改变迁移合同。
   */
  readonly userAuthored: boolean;
}

/** 单个旧文件的迁移结果。 */
export type LegacyMigrationResult =
  /** 已提交为会话记忆；`empty` 表示模型判定没有可迁移内容，同样视为完成。 */
  | { readonly status: 'migrated' | 'empty' }
  /** 未完成；原因码区分环境故障与文件本身的问题，由 Reconciler 决定是否计次。 */
  | { readonly status: 'deferred'; readonly reason: MemoryFailureReason }
  /** 调用期间合同变化或作用域被 Reset，本次结果作废，下一轮重来。 */
  | { readonly status: 'stale-input' };

/**
 * 旧记忆静默迁移（§8）。用户在启用引导选择迁移后，主 Agent 的旧文件与用户资料逐个迁入全局作用域；
 * 每个文件只迁一次，进度持久化在引导记录里，Reset 不会让旧记忆重新迁入。
 */
export interface LegacyMigrationService {
  /** 迁移已请求时返回尚未完成的旧文件；未请求或已全部完成时返回空。 */
  listPending(): Promise<readonly LegacyMigrationCandidate[]>;
  /** 迁移单个旧文件并直接提交为会话记忆，下一轮整理自动纳入。 */
  migrate(candidate: LegacyMigrationCandidate): Promise<LegacyMigrationResult>;
  /** 文件满重试次数后登记为放弃，算作处理完毕，使迁移能够收尾。 */
  abandon(candidate: LegacyMigrationCandidate): Promise<void>;
}

// ---------------------------------------------------------------------------
// 5.10 Reconciler
// ---------------------------------------------------------------------------
/** 唤醒信号（§5.10）。根任务输入 Turn 允许抽取旧会话；治理操作只申请已有视图维护。 */
export type MemoryWakeSignal =
  | {
      readonly kind: 'task-start';
      /** 触发唤醒的会话；进入候选排除集合，也用于日志与指标定位。 */
      readonly triggerSessionId: string;
      /** 触发唤醒的 Turn，用于同一 Turn 内的重复事件去重。 */
      readonly turnId: string;
      /** 触发 Turn 的可信开始时刻，作为候选创建时间边界。 */
      readonly createdBeforeMs: number;
    }
  | { readonly kind: 'maintenance' }
  /** 启用引导选择迁移后立即申请一轮旧记忆迁移；不扫描普通抽取候选。 */
  | { readonly kind: 'legacy-migration' }
  /** 无界面运行入口显式申请一轮采集；沿用任务唤醒的候选规则与领取上限。 */
  | { readonly kind: 'manual-capture'; readonly createdBeforeMs: number };

/**
 * 从持久状态推导待办并串行执行。每个 Runtime 只有一个进程内 drain。
 * 不保存业务队列：重启丢失内存状态后，下一轮从 DB 与固定路径重新推导全部工作。
 * ready() 只开放准入，不扫描、不建定时器；唤醒只来自 kick（§5.10）。
 */
export interface Reconciler {
  /** 装配完成后调用一次，开放准入；失败由 composition 决定是否暴露服务。 */
  ready(): Promise<void>;

  /** 记录一次唤醒。重复唤醒合并（边界取最早 Turn 开始时刻、合并排除集合），不排队、不阻塞调用方。 */
  kick(signal: MemoryWakeSignal): void;

  /** 停止接纳新唤醒，用于关闭序列的第一步；已接纳的工作仍会被 drain 完成。 */
  stopAdmission(): void;

  /** 执行至无待办或收到中止信号。关闭时由 composition 调用并等待返回。 */
  drain(signal: AbortSignal): Promise<void>;
}

/**
 * 唤醒信号的产生方。消费根任务普通输入 Turn 的启动事实，核对根任务身份并构造候选边界。由 Turn 侧注册；不判定抽取资格，也不直接调用 capture。
 *
 * 每个普通输入 Turn 唤醒一次并按 turnId 去重；完成、失败、中止、恢复执行、崩溃重放、
 * 子任务启动和 steer（合并进行中 Turn）均不发出抽取唤醒（§2.3、§5.10）。
 */
export interface MemoryTurnObserver {
  /** best-effort 观察者：内部失败只记指标，不影响 Turn 执行。 */
  observeTurnStart(input: {
    readonly sessionId: string;
    readonly turnId: string;
    /** Turn 所有者提供的普通输入 Turn 事实；恢复执行、子任务与崩溃重放不发出。 */
    readonly isOrdinaryInputTurn: boolean;
    /** 本轮输入由用户本人撰写；其他 Agent 的 session send、cron 与后台任务照常唤醒整理，但不写摘要。 */
    readonly isUserAuthoredInput: boolean;
    /** 可信的 Turn 开始时刻，进入唤醒信号的 createdBeforeMs。 */
    readonly startedAtMs: number;
  }): Promise<void>;

  /**
   * 该 (sessionId, turnId) 是否是已核对过根会话身份、且由用户本人撰写的输入 Turn。
   * 摘要写入只认这个事实：子 agent、其他 Agent 的 session send、cron、恢复执行与纯工具链
   * 触发的 Turn 拿不到 true，保存的 note 也就不会进入面向用户的摘要。没有记录时按 false 处理。
   */
  isRootInputTurn(sessionId: string, turnId: string): boolean;
}

// ---------------------------------------------------------------------------
// 5.11 ScopeMutationCoordinator
// ---------------------------------------------------------------------------
/**
 * 按 scopeKey 的写入互斥区。无业务语义：不知道什么是 capture、什么是 consolidation，
 * 也不触发任何工作，只保证同一 scopeKey 的临界区串行、不同 scopeKey 并行。
 * 独立于 Reconciler 存在，使写入服务与 Reconciler 的依赖方向保持单向（§4.2）。
 */
export interface ScopeMutationCoordinator {
  /**
   * 在目标 scope 的互斥区内执行一次文件与状态提交（§11）。capture、governance、
   * consolidation、retention 的同 scope 文件变更与配对 DB 提交都必须经由本方法进入；
   * 模型调用与只读准备在锁外执行。
   * operation 抛出时原样向上抛，互斥区正常释放。
   */
  withScopeMutation<T>(
    scopeKey: ScopeKey,
    operation: () => Promise<T>,
    options?: {
      /** 完成后请求 Reconciler 立即唤醒一轮，用于治理操作后跳过 cooldown 触发重建。 */
      readonly requestWakeOnComplete?: boolean;
    },
  ): Promise<T>;

  /** 由 composition 在装配 Reconciler 后注入唤醒回调，避免构造期循环依赖。 */
  bindWakeSink(wake: () => void): void;
}

// ---------------------------------------------------------------------------
// 5.12 MemoryStateRepository
// ---------------------------------------------------------------------------
/**
 * §6.1 各表的唯一读写边界，含记忆文档、遗忘规则、失败记账与基线快照。
 * 不做选集或资格判断，只忠实执行调用方给定的条件；全部复合写入使用单个 AppDb 事务。
 * 本 port 只碰 AppDb，不读写任何文件。
 */
export interface MemoryStateRepository {
  /** 当前纪元全部有效 note，独立于普通选集。 */
  listAdHocNotes(scopeKey: ScopeKey): Promise<readonly SessionStateRow[]>;
  /** 同键同原文可重试，冲突禁止覆盖。 */
  createAdHocNote(
    input: CaptureCommitInput,
  ): Promise<'committed' | 'unchanged' | 'conflicting-call' | 'stale-epoch'>;
  /** 按稳定 scopeKey 取回或创建作用域行。首次访问以单事务插入，reset_epoch 从 0 开始。 */
  ensureScope(scopeKey: ScopeKey): Promise<MemoryScopeRow>;
  /** 在治理临界区内推进版本；纯文件直编同样持久化待办。 */
  markGovernanceChange(scopeKey: ScopeKey): Promise<void>;
  /** 按稳定 scopeKey 读取作用域行；不存在时返回 undefined，不隐式创建。 */
  getScope(scopeKey: ScopeKey): Promise<MemoryScopeRow | undefined>;
  /** 该 scope 下是否存在任一会话状态行（含 note、迁移文档与已排除行）。 */
  hasSessionStates(scopeKey: ScopeKey): Promise<boolean>;
  /** 读取一个 scope 下单个 Session 的当前抽取水位与文档；不存在时返回 undefined。 */
  getSessionState(scopeKey: ScopeKey, sessionId: string): Promise<SessionStateRow | undefined>;

  /** 条件提交抽取结果：文档正文与状态行同事务写入；成功时删除该 Session 的失败记账行。 */
  commitCapture(input: CaptureCommitInput): Promise<MemoryCommitResult>;
  /** 失败记账：同 `source_revision` 尝试 +1 并写入最早重试时刻；revision 变化时重置为 1。 */
  recordCaptureFailure(input: RecordCaptureFailureInput): Promise<void>;
  /** 读取该 scope 全部失败记账行，供 Reconciler 做退避期与耗尽过滤（§2.3）。 */
  listCaptureAttempts(scopeKey: ScopeKey): Promise<readonly CaptureAttemptRow[]>;

  /** 按 §5.6 的排序与上限返回当前选集，只读状态行（含文档正文），不读文件。 */
  selectCurrentSessions(input: SelectionInput): Promise<readonly SessionStateRow[]>;
  /** 条件推进完成标记，并在同一事务整体替换该 scope 的基线快照行。 */
  commitConsolidation(input: ConsolidationCommitInput): Promise<MemoryCommitResult>;
  /** 读取该 scope 的基线快照行；空数组表示尚无基线，调用方按 INIT 处理（§5.6）。 */
  listBaselineFiles(scopeKey: ScopeKey): Promise<readonly BaselineFile[]>;
  /**
   * 只更新基线中的摘要这一行（§5.18）。保存 note 后由 GovernanceService 调用，让整理把
   * 程序写入的请求行当成已有内容，同时保留用户手改相对基线的身份；基线中没有该行或内容
   * 已被并发改写时返回 stale-input。
   */
  updateBaselineSummary(input: UpdateBaselineSummaryInput): Promise<MemoryCommitResult>;

  /** 治理直编：条件更新文档正文、output digest 与追加遗忘规则，三者同一事务（§5.8）。 */
  applyContentEdit(input: ApplyContentEditInput): Promise<MemoryCommitResult>;

  /** 单事务推进 epoch、清空该 scope 全部状态行（含文档与遗忘规则）与基线快照行、置空 consolidated_digest。 */
  resetScope(input: ResetScopeInput): Promise<ResetScopeRow>;
  /** 条件写入 Session 排除状态并清空文档；revision 已变化时返回 stale-input，交给新一轮重新判断。 */
  excludeSession(input: ExcludeSessionInput): Promise<MemoryCommitResult>;
  /** 会话被删除时移除状态行（含文档与规则）。`unchanged` 表示本就没有该行。 */
  deleteSessionState(input: DeleteSessionInput): Promise<'updated' | 'unchanged'>;
  /** 推进存在且同 scope 的来源 Session 的 last_used_at_ms；未命中的项忽略并返回计数。 */
  recordUsage(input: RecordUsageInput): Promise<RecordUsageRow>;
  /** 全局只读列举超窗候选；GovernanceService 按 scope 分组后进入各自互斥区。 */
  listExpiredSessionCandidates(
    input: ListExpiredSessionCandidatesInput,
  ): Promise<readonly ExpiredSessionCandidate[]>;
  /** 在单个 scope 内重查截止时间并删除仍超窗的请求行。 */
  pruneExpired(input: PruneExpiredInput): Promise<PruneExpiredRow>;

  /**
   * 供 Reconciler 一次取回状态侧的待办：digest 不匹配的 scope、Reset 未完成清理的 scope。
   * 只查 AppDb 各表，不判断任何文件是否存在——文件侧缺失由 Reconciler 用 §5.13 的目录列举补齐。
   */
  listReconciliationWork(nowMs: number): Promise<ReconciliationWork>;
}

// ---------------------------------------------------------------------------
// 5.13 MemoryFileStore
// ---------------------------------------------------------------------------
/**
 * §2.6 作用域目录内的文件读写边界。目录内全部文件都是派生镜像（§2.1），可从 DB 重建；
 * 写入语义统一为 temp + rename（§6.3），返回即表示该单个文件已完整替换；
 * 不代表本轮整理完成，也不保证与其它文件来自同一批次。
 * 读取方法在文件不存在时一律返回 undefined，由调用方决定是重物化、重建还是当作空。
 * 本 port 不感知 DB 状态，也不决定文件内容。
 */
export interface MemoryFileStore extends ConsolidationWorkdirStore {
  writeAdHocNoteMirror(scopeKey: ScopeKey, filename: string, markdown: string): Promise<void>;
  readAdHocNoteMirror(scopeKey: ScopeKey, filename: string): Promise<string | undefined>;
  listAdHocNoteFiles(scopeKey: ScopeKey): Promise<readonly string[]>;
  deleteAdHocNoteMirror(scopeKey: ScopeKey, filename: string): Promise<void>;
  /** 物化一个 Session 的镜像文件；内容为调用方按 §6.2 从 content 拼装的结果。 */
  writeSessionMemory(scopeKey: ScopeKey, sessionId: string, markdown: string): Promise<void>;
  /** 读取一个 Session 的当前镜像文件；文件不存在时返回 undefined，不读取其它 scope。 */
  readSessionMemory(scopeKey: ScopeKey, sessionId: string): Promise<string | undefined>;
  /** 删除一个 Session 的镜像文件；只处理文件，不删除状态行。 */
  deleteSessionMemory(scopeKey: ScopeKey, sessionId: string): Promise<void>;

  /** 物化一个 Session 的遗忘规则镜像 `sessions/<sessionId>.rules.md`；内容来自 forget_rules 列。 */
  writeSessionRules(scopeKey: ScopeKey, sessionId: string, markdown: string): Promise<void>;
  /** 读取一个 Session 的遗忘规则镜像；文件不存在时返回 undefined。 */
  readSessionRules(scopeKey: ScopeKey, sessionId: string): Promise<string | undefined>;
  /** 删除一个 Session 的遗忘规则镜像；规则本体在 DB，删除镜像不影响规则生效。 */
  deleteSessionRules(scopeKey: ScopeKey, sessionId: string): Promise<void>;

  /** 完整替换目标 scope 的 `MEMORY.md`；只提交该单文件，不推进 consolidated_digest。 */
  writeMemoryIndex(scopeKey: ScopeKey, markdown: string): Promise<void>;
  /** 读取目标 scope 的 `MEMORY.md`；文件不存在时返回 undefined。 */
  readMemoryIndex(scopeKey: ScopeKey): Promise<string | undefined>;
  /** 完整替换目标 scope 的 `memory_summary.md`；只提交该单文件，不推进 consolidated_digest。 */
  writeMemorySummary(scopeKey: ScopeKey, markdown: string): Promise<void>;
  /** 读取目标 scope 的 `memory_summary.md`；文件不存在时返回 undefined。 */
  readMemorySummary(scopeKey: ScopeKey): Promise<string | undefined>;

  /** 返回目录中实际存在的 sessionId（不含规则镜像），用于识别退出选集后应删除的残留文件。 */
  listSessionMemoryFiles(scopeKey: ScopeKey): Promise<readonly string[]>;
  /** Reset 与空选集时清空该 scope 目录；失败由 Reconciler 重试，不阻塞事务。 */
  deleteScopeFiles(scopeKey: ScopeKey): Promise<void>;
  /** 清理上一轮中断留下的临时文件，每轮协调开始时调用。 */
  cleanupTemps(scopeKey: ScopeKey): Promise<void>;
  /** 列举 `scopes/` 层级下的全部目录名，供 Reconciler 删除非 global 的孤儿目录（§6.4）。 */
  listScopeDirs(): Promise<readonly string[]>;
  /** 整体删除一个 scope 目录（孤儿回收用）；目录不存在时静默成功。 */
  deleteScopeDir(dirName: string): Promise<void>;

  /** 读取 Agent 旧版记忆目录（§8.1）。只读，不修改旧文件；不含用户资料。 */
  readLegacyAgentSources(agentName: string): Promise<
    readonly {
      /** 相对 dataDir 的路径，参与合成 Session ID 的哈希。 */
      readonly sourceFile: string;
      readonly content: string;
    }[]
  >;
  /**
   * 旧版迁移把“关于你”（`memory/user.md`）写成空文件，原文留在副本 `<dataDir>/memories/legacy/user.md`。
   * 资料仍是空文件、副本有内容时用副本写回，返回 true；其余情况不动，返回 false。
   */
  restoreClearedUserProfile(): Promise<boolean>;
  /** Reset 时删除用户资料的迁移副本。 */
  deleteLegacyUserSnapshot(): Promise<void>;
}

// ---------------------------------------------------------------------------
// 5.14 AgentAdapter
// ---------------------------------------------------------------------------
/** 三个工具共享可信调用上下文，模型参数仅包含各自业务字段。 */
export interface MemoryAgentTool {
  readonly name: MemoryToolInput['tool'];
  readonly description: string;
  execute(
    input: MemoryToolInput,
    context: {
      readonly requestSessionId: string;
      readonly toolCallId: string;
      /** 运行时装配的 per-turn 上下文提供的 Turn 身份。 */
      readonly turnId: string;
    },
  ): Promise<MemoryToolOutput>;
}

/**
 * Prompt 注入与工具装配。不决定 scope，也不做权限判定——两者都由 RecallService 内部
 * 经 AccessPolicy 完成；本适配器只消费结果。
 */
/** 摘要的模型可见形态；结构与 Turn 系统的 MemorySummaryContext 一致（§2.5）。 */
export type MemorySummaryContext =
  | { readonly status: 'ready'; readonly content: string }
  | { readonly status: 'none' }
  | { readonly status: 'disabled' };

export interface MemoryAgentContribution {
  /**
   * Turn 打开时调用一次。只决定系统提示里的稳定规则与工具，不读取摘要；
   * 无权限时返回空 developerBlocks 与空 tools，按无记忆继续 Turn。
   */
  prepare(sessionId: string): Promise<{
    /** 系统提示里的记忆规则；内容不随摘要变化，保持提示词前缀稳定。 */
    readonly developerBlocks: readonly string[];
    /** 本 Turn 可用的工具；召回关闭时为空数组。 */
    readonly tools: readonly MemoryAgentTool[];
  }>;

  /**
   * 当前摘要的模型可见形态：完整的 `<system-reminder>` 块，正文已转义。
   * Turn 系统每个 Turn 调用一次（§2.5）：同一上下文窗口内已有摘要消息时原样冻结，
   * 没有时放入 `ready` 的正文；`none`（尚未生成或存储读取失败）不放入也不撤下；
   * `disabled`（无召回权限，含 Reset 前创建的会话）时从模型请求中撤下已有摘要。
   */
  loadSummaryContext(sessionId: string): Promise<MemorySummaryContext>;

  /**
   * Turn 结束时调用一次，把回答末尾引用标记自报的来源 Session 提交给 RecallService.recordUsage；
   * 整轮无标记则不调用（§5.7 引用协议）。适配层负责解析标记并从用户可见文本中剥离。
   * best-effort：失败只记指标，不影响 Turn 结果。
   */
  recordTurnUsage(input: {
    readonly sessionId: string;
    /** 回答末尾引用标记自报的来源 Session。 */
    readonly sourceSessionIds: readonly string[];
    readonly completedAtMs: number;
  }): Promise<void>;
}

// ---------------------------------------------------------------------------
// 5.16 共享类型
// ---------------------------------------------------------------------------
/** Repository 层的提交结果，无附加载荷（§5.1）。 */
export type MemoryCommitResult = 'committed' | 'unchanged' | 'stale-input';

/** 会话身份、标注与策略上下文，供 AccessPolicy 解析与判定。 */
export type SessionMemoryContextResult =
  | {
      readonly status: 'found';
      readonly sessionId: string;
      /** 运行时已解析的规范 Agent 身份；缺失只影响标注。 */
      readonly canonicalAgentName: string | undefined;
      /** SessionSystem 的 Project 名称；未选择 Project 时为 undefined，按未标注处理。 */
      readonly projectName: string | undefined;
      /** 会话工作目录；缺失按未标注处理。 */
      readonly workspaceDir: string | undefined;
      readonly createdAtMs: number;
      readonly updatedAtMs: number;
      /** 用户顶层对话身份；兼容 branch 与历史 root，独立于历史抽取门槛。 */
      readonly rootConversation: boolean;
      readonly memoryPolicy?: { readonly writeEnabled: boolean; readonly recallEnabled: boolean };
    }
  | { readonly status: 'not-found' };

/** Reconciler 推导 capture 候选时使用的最小会话信息。 */
export interface SessionCaptureCandidate {
  readonly sessionId: string;
  readonly createdAtMs: number;
  /** 会话内容最后变化时刻，用于空闲判定与排序。 */
  readonly updatedAtMs: number;
  /** 会话内容修订号，供 CaptureService 在读取完整 History 前做未变化判定。 */
  readonly sourceRevision: string;
}

// ---------------------------------------------------------------------------
// §8 启用引导
// ---------------------------------------------------------------------------
/** 旧记忆处置：进行引导 / 全部放弃；未检测到旧记忆时记 none-detected。 */
export type MemoryOnboardingLegacyChoice = 'migrate' | 'abandon' | 'none-detected';
/** 存量会话处置：正常提取 / 全部不再提取（Reset 纪元语义）。 */
export type MemoryOnboardingBackfillChoice = 'extract' | 'reset';

export interface MemoryOnboardingRecord {
  readonly completedAtMs: number;
  readonly legacyChoice: MemoryOnboardingLegacyChoice;
  readonly backfillChoice: MemoryOnboardingBackfillChoice;
  /**
   * 已完成迁移的旧文件合成会话 ID；与作用域状态分开保存，Reset 后旧记忆不再迁入。
   * 静默迁移版本选择迁移时写入空数组；旧版预览流程只在接受成功后写 `migrate`、没有该字段，
   * 表示迁移已经完成。
   */
  readonly migratedLegacySessionIds?: readonly string[];
  /** 满重试次数后放弃的旧文件合成会话 ID；与已迁移的一样算作处理完毕，不阻塞收尾。 */
  readonly abandonedLegacySessionIds?: readonly string[];
  /** 全部文件处理完毕后已停用主 Agent 旧版召回；缺失时由下一轮补做收尾。 */
  readonly legacyRecallDisabled?: true;
  /** 选择迁移时全局作用域的 Reset 纪元；之后发生 Reset 即停止剩余迁移。 */
  readonly legacyMigrationResetEpoch?: number;
}

export interface MemoryOnboardingState {
  /** 缺失或损坏都视为没有完成记录。 */
  readonly record: MemoryOnboardingRecord | undefined;
  readonly needsOnboarding: boolean;
}

export type MemoryOnboardingCompleteResult =
  | { readonly status: 'completed'; readonly record: MemoryOnboardingRecord }
  | { readonly status: 'invalid-query' };

/** 启用引导完成记录与展示判定（§8 头部）。 */
export interface MemoryOnboarding {
  inspect(): Promise<MemoryOnboardingState>;
  /** 幂等：已有完成记录时原样返回，不覆盖迁移进度。 */
  complete(input: {
    readonly legacyChoice: string;
    readonly backfillChoice: string;
  }): Promise<MemoryOnboardingCompleteResult>;
  /** 登记一个旧文件迁移完成；没有完成记录或不是静默迁移记录时忽略。 */
  markLegacySessionMigrated(sessionId: string): void;
  /** 登记一个旧文件满重试次数后放弃。 */
  markLegacySessionAbandoned(sessionId: string): void;
  /** 登记迁移收尾已完成：主 Agent 旧版召回已停用。 */
  markLegacyRecallDisabled(): void;
}

// ---------------------------------------------------------------------------
// 5.17 装配入口
// ---------------------------------------------------------------------------
/** initializeMemorySystem 的注入边界。全部 required port 由 composition root 提供，不做 noop 或 fallback 实现。 */
export interface InitializeMemorySystemOptions {
  readonly disableLegacyRecall: (agentName: string) => Promise<void>;
  readonly db: AppDb;
  readonly dataDir: string;
  /** 由 SessionSystem 侧装配后注入，Memory Runtime 不直接依赖 SessionSystem 实现。 */
  readonly source: SessionMemorySource;
  /** 每次读取当前配置快照，不缓存，使配置变更在下一轮协调生效。 */
  readonly config: () => MemoryV2Config;
  readonly model: ModelGateway;
  readonly diagnostics?: MemoryDiagnosticRecorder;
  readonly execution?: MemoryExecutionRecorder;
  readonly nowMs?: () => number;
  /** 后台失败上报，best-effort；本地详细日志独立记录失败。 */
  readonly reportFailure?: (error: unknown) => void;
  /** 可选：当前模型/供应商配置指纹，供配置熔断器在配置修复后自动解除熔断。 */
  readonly modelConfigFingerprint?: (kind: 'capture' | 'consolidation') => string;
  /** 正式版上线的一次性处理（rollout.ts）；仅 Runtime 入口装配，缺失时不执行。 */
  readonly rollout?: MemoryRolloutOptions;
}

/** 对已整理摘要的文件编辑参加记忆发布互斥，保留手改基线。 */
export interface MemorySummaryEditor {
  withFileEdit<T>(path: string, edit: () => Promise<T>): Promise<T>;
}

/** 装配结果。对外只经 index.ts re-export，服务外部不直接 import 内部实现。 */
export interface InitializedMemorySystem {
  readonly summaryEditor: MemorySummaryEditor;
  readonly executions: MemoryExecutionQuery;
  /** 无模型生成的诊断检查；复用生产候选、抽取准备与整理选集规则。 */
  inspect(createdBeforeMs: number): Promise<MemoryInspection>;
  readonly recall: RecallService;
  readonly governance: GovernanceService;
  readonly legacyMigration: LegacyMigrationService;
  /** 启用引导完成记录（§8 头部），供 Desktop 门控。 */
  readonly onboarding: MemoryOnboarding;
  readonly reconciler: Reconciler;
  /** 供测试与诊断观察互斥区状态；生产调用方不直接使用。 */
  readonly scopeMutation: ScopeMutationCoordinator;
  /** 供 Agent 侧装配 Prompt 注入与工具。 */
  readonly agent: MemoryAgentContribution;
  readonly turnObserver: MemoryTurnObserver;
  /** 完成准入开放前的准备；失败时 runtime 先停 background infra 再 drain services。 */
  ready(): Promise<void>;
  /** 关闭序列：stopAdmission -> drain -> 释放资源。 */
  close(): Promise<void>;
}
