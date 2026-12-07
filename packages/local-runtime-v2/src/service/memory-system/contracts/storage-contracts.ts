export type ScopeKey = string & { readonly __brand: 'MemoryScopeKey' };

/** 基线快照与磁盘共用的摘要文件名；保存 note 写摘要与基线同步都按它定位（§5.18）。 */
export const MEMORY_SUMMARY_FILE = 'memory_summary.md';

/** local_runtime_v2_memory_scopes 的一行。全局单作用域（§2.2），保留行形态为将来再分区留位。 */
export interface MemoryScopeRow {
  readonly scopeKey: ScopeKey;
  readonly resetEpoch: number;
  readonly resetAtMs: number;
  /** 治理提交版本；整理成功时记录已消费水位。 */
  readonly governanceRevision: number;
  readonly consolidatedGovernanceRevision: number;
  /** 为 undefined 表示当前无可读记忆，也是 Reset 后的读取门禁。 */
  readonly consolidatedDigest: string | undefined;
  readonly lastConsolidatedAtMs: number | undefined;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** local_runtime_v2_memory_session_states 的一行。 */
export interface SessionStateRow {
  readonly scopeKey: ScopeKey;
  readonly sessionId: string;
  readonly sessionCreatedAtMs: number;
  readonly sourceRevision: string;
  readonly sourceDigest: string;
  readonly captureContractId: string;
  /** 会话记忆文档按 §6.2 物化后的镜像内容指纹。 */
  readonly outputDigest: string;
  /** 会话记忆文档正文；undefined 表示合法空结果或已排除，不进入选集。 */
  readonly content: string | undefined;
  /** 遗忘规则全文；undefined 表示无规则。只由 Reset 或会话删除清除（§5.8）。 */
  readonly forgetRules: string | undefined;
  /** 标注元数据（§2.2）：进入镜像 frontmatter，供补物化逐字节还原；undefined 表示未标注。 */
  readonly agentName: string | undefined;
  readonly projectName: string | undefined;
  readonly workspaceDir: string | undefined;
  readonly capturedAtMs: number;
  readonly lastUsedAtMs: number | undefined;
  readonly exclusionReason: string | undefined;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** local_runtime_v2_memory_capture_attempts 的一行（§6.1 失败记账）。 */
export interface CaptureAttemptRow {
  readonly scopeKey: ScopeKey;
  readonly sessionId: string;
  /** 记账绑定的来源修订；revision 变化即重置计数。 */
  readonly sourceRevision: string;
  readonly attempts: number;
  readonly lastReason: string | undefined;
  /** 最早可重试时刻；到期本身不产生唤醒（§2.3）。 */
  readonly retryAtMs: number;
  readonly updatedAtMs: number;
}

/** recordCaptureFailure 的载荷；同 sourceRevision 记账累加，revision 变化时重置为 1（§6.1）。 */
export interface RecordCaptureFailureInput {
  readonly scopeKey: ScopeKey;
  readonly sessionId: string;
  readonly sourceRevision: string;
  /** 本次失败的稳定失败码，写入 last_reason 供指标与排障。 */
  readonly reason: string;
  /** 最早可重试时刻，now + captureFailureBackoffMs。 */
  readonly retryAtMs: number;
  readonly nowMs: number;
}

/** commitCapture 的条件与载荷。文档正文与状态行在同一事务写入（§5.12）。 */
export interface CaptureCommitInput {
  readonly scopeKey: ScopeKey;
  readonly sessionId: string;
  /** 读取 History 时的 scope 纪元；与当前值不符时返回 stale-input。 */
  readonly expectedResetEpoch: number;
  /** 条件提交依据；状态行不存在时为 undefined，表示按插入处理。 */
  readonly expectedSourceRevision: string | undefined;
  readonly sessionCreatedAtMs: number;
  readonly sourceRevision: string;
  readonly sourceDigest: string;
  readonly captureContractId: string;
  /** 按 §6.2 物化的镜像内容指纹；content 为 undefined 时按空正文计算。 */
  readonly outputDigest: string;
  /** 会话记忆文档正文；undefined 表示合法空结果。 */
  readonly content: string | undefined;
  /** 标注元数据（§2.2）；undefined 表示未标注。 */
  readonly agentName: string | undefined;
  readonly projectName: string | undefined;
  readonly workspaceDir: string | undefined;
  readonly capturedAtMs: number;
}

/** applyContentEdit 的条件与载荷；文档编辑与规则追加同一事务（§5.8 遗忘直编）。 */
export interface ApplyContentEditInput {
  readonly scopeKey: ScopeKey;
  readonly sessionId: string;
  readonly expectedResetEpoch: number;
  /** 编辑前的状态 digest；与当前行不符时返回 stale-input。 */
  readonly expectedOutputDigest: string;
  /** 编辑后的文档正文；undefined 表示清空（整会话遗忘）。 */
  readonly newContent: string | undefined;
  readonly newOutputDigest: string;
  /** 要追加的遗忘规则文本；undefined 表示只编辑内容。 */
  readonly appendForgetRule: string | undefined;
  /** 同时写入的排除原因（整会话遗忘用）；undefined 表示保持现状。 */
  readonly exclusionReason: string | undefined;
  readonly updatedAtMs: number;
}

/** selectCurrentSessions 的输入，对应 §5.6 选集规则第 2-5 步。 */
export interface SelectionInput {
  readonly scopeKey: ScopeKey;
  /** 只取创建于该时刻之后的 Session。 */
  readonly createdAfterMs: number;
  readonly maxSessions: number;
}

/** 基线快照的一行载荷（§6.1 baseline_files）。 */
export interface BaselineFile {
  /** 'MEMORY.md'、'memory_summary.md' 或 'sessions/<sessionId>.md'。 */
  readonly fileName: string;
  readonly content: string;
}

export interface ConsolidationCommitInput {
  readonly scopeKey: ScopeKey;
  /** 开始与结束时重读的纪元，两者必须一致且等于当前值。 */
  readonly expectedResetEpoch: number;
  /** 本轮选集的 (sessionId, outputDigest)，与当前状态不符时返回 stale-input。 */
  readonly expectedSelection: readonly {
    readonly sessionId: string;
    readonly outputDigest: string;
  }[];
  readonly inputDigest: string;
  /** 基线快照载荷：本轮写入磁盘的两份产物 + 选集各会话文档，同事务整体替换基线行（§5.6）。 */
  readonly baselineFiles: readonly BaselineFile[];
  readonly consolidatedAtMs: number;
  /**
   * 续跑发布：输入冻结在保存草稿的那一刻，不再核对 expectedSelection 与 note 的当前状态，
   * 只要求纪元和这里的治理版本都没变；保存之后的新变化留给下一轮增量整理。
   */
  readonly frozenGovernanceRevision?: number;
}

/** updateBaselineSummary 的条件与载荷（§5.18）：只改基线中的摘要这一行。 */
export interface UpdateBaselineSummaryInput {
  readonly scopeKey: ScopeKey;
  /** 基线中该行的当前内容；不符时返回 stale-input，不覆盖并发写入。 */
  readonly expectedContent: string;
  /** 插入请求行后的整份摘要；由调用方对基线内容做同样的插入得到。 */
  readonly content: string;
  readonly updatedAtMs: number;
}

export interface ResetScopeInput {
  readonly scopeKey: ScopeKey;
  readonly requestedAtMs: number;
}

/** resetScope 的提交结果。文件删除在事务外执行，不在此反映。 */
export interface ResetScopeRow {
  readonly scopeKey: ScopeKey;
  readonly resetEpoch: number;
  readonly resetAtMs: number;
}

/** 排除会话：保留状态行、清空文档并记录原因（§5.8）。 */
export interface ExcludeSessionInput {
  readonly scopeKey: ScopeKey;
  readonly sessionId: string;
  /** 条件提交依据，与状态行当前值不符时返回 stale-input。 */
  readonly expectedSourceRevision: string | undefined;
  readonly reason: string;
  readonly updatedAtMs: number;
}

export interface DeleteSessionInput {
  readonly scopeKey: ScopeKey;
  readonly sessionId: string;
}

/** recordUsage 的载荷；存在且同 scope 的行推进，其余忽略并计数（§5.7 引用协议）。 */
export interface RecordUsageInput {
  readonly scopeKey: ScopeKey;
  /** 回答末尾引用标记自报的来源 Session。 */
  readonly sourceSessionIds: readonly string[];
  readonly usedAtMs: number;
}

export interface RecordUsageRow {
  /** 实际推进 last_used_at_ms 的行数。 */
  readonly updated: number;
  /** 不存在或跨 scope 而被忽略的引用数，供指标上报。 */
  readonly ignored: number;
}

export interface ListExpiredSessionCandidatesInput {
  readonly nowMs: number;
  readonly retentionDays: number;
  readonly limit: number;
}

/** 留存清理的只读候选。 */
export interface ExpiredSessionCandidate {
  readonly scopeKey: ScopeKey;
  readonly sessionId: string;
}

/** 单 scope 留存事务的条件输入。 */
export interface PruneExpiredInput {
  readonly scopeKey: ScopeKey;
  readonly sessionIds: readonly string[];
  /** `last_used_at_ms ?? captured_at_ms` 小于该时刻才允许删除。 */
  readonly cutoffAtMs: number;
}

/** pruneExpired 的结果，调用方据此汇总领域结果。 */
export interface PruneExpiredRow {
  readonly prunedSessionIds: readonly string[];
}

/**
 * Reconciler 一次取回的状态侧待办，全部由 AppDb 各表推导，不含任何文件存在性判断。
 * 文件缺失导致的待办由 Reconciler 用 §5.13 的目录列举与本结果求并集后得到。
 */
export interface ReconciliationWork {
  /** 尚未整理的治理版本，允许绕过成功冷却。 */
  readonly scopesNeedingGovernance: readonly ScopeKey[];
  /** consolidated_digest 与当前选集算出的 inputDigest 不一致的 scope，待整理。 */
  readonly scopesNeedingConsolidation: readonly ScopeKey[];
  /** 全部活跃 scope，供 Reconciler 逐个做文件侧最低校验（§5.6）。 */
  readonly activeScopes: readonly ScopeKey[];
  /** Reset 已提交但 consolidated_digest 为空、需重试文件清理的 scope。 */
  readonly scopesNeedingFileCleanup: readonly ScopeKey[];
}
