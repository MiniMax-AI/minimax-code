/**
 * 模型层合同（§2.4、§5.4）：规范化 History 快照与三类模型任务的输入输出。
 *
 * 与 `storage-contracts.ts` 同构：从 `contracts.ts` 拆出的单一主题合同文件，
 * 消费方仍统一从 `contracts.js` 导入，本文件不单独成为公共入口。
 */
import type { MemoryReasoningEffort } from '@mavis/config';
import type { LLMMetricErrorKind } from '@mavis/shared/llm-error-classifier';
import type { MemoryFailureReason } from './errors.js';

// ---------------------------------------------------------------------------
// 2.4 History 与抽取确定性
// ---------------------------------------------------------------------------
/** SessionMemorySource 返回的规范化 History 快照，是抽取的唯一输入。 */
export interface MemoryHistorySnapshotV1 {
  /** SessionSystem 分配的稳定会话标识，用于读取 History 与命名镜像文件。 */
  readonly sessionId: string;
  /** 会话创建时刻，用于与 scope 的 reset_at_ms 比较，判断是否属于当前记忆纪元。 */
  readonly sessionCreatedAtMs: number;
  /** SessionSystem 的会话修订号；用于条件提交，防止旧结果覆盖新内容。 */
  readonly sourceRevision: string;
  /** 会话内容最后变化的时刻，仅用于排序与可观测，不参与条件提交判断。 */
  readonly sourceUpdatedAtMs: number;
  /** 已按 §2.4 规范化、脱敏并裁剪到 token 预算内的事件，按时间升序。 */
  readonly events: readonly MemoryHistoryEventV1[];
}

export interface MemoryHistoryEventV1 {
  /** 稳定事件 ID，用于排序、去重与故障定位。 */
  readonly eventId: string;
  /** 逻辑事件序号，用于 §2.4 第 2 步排序。 */
  readonly sequence: number;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly kind: 'text' | 'tool-result';
  /** 已脱敏的 UTF-8 文本，换行统一为 LF。 */
  readonly content: string;
}

// ---------------------------------------------------------------------------
// 5.4 模型调用合同
// ---------------------------------------------------------------------------
/** 模型调用的统一结果包装。 */
export type MemoryModelResult<T> =
  | { readonly status: 'ok'; readonly output: T }
  /** 上游限流；retryAtMs 存在时 Reconciler 在该时刻前不再发起模型任务。 */
  | { readonly status: 'rate-limited'; readonly retryAtMs?: number }
  /** 合同在调用期间发生变化，本次结果作废，不落盘。 */
  | { readonly status: 'stale-contract' }
  | {
      readonly status: 'failed';
      readonly reason: MemoryFailureReason;
      /**
       * 底层模型错误的类别。目前只有整理在 `model-unavailable` 时给出，整理据此判断草稿能否留到
       * 下次续跑（额度、余额、过载、网络、超时可以，鉴权、取消不行）。
       */
      readonly errorKind?: LLMMetricErrorKind;
    };

/** 当前生效的模型调用快照与持久化产物合同。 */
export interface ResolvedModelContract {
  /** 包含 prompt 哈希，只用于校验进行中的模型调用。 */
  readonly contractId: string;
  /** 不含 prompt 哈希；参与历史文档 digest 与整理基线的兼容判断。 */
  readonly artifactContractId: string;
  /** 配置指定的模型（§2.3）；未配置时为运行时默认模型的解析结果。 */
  readonly modelName: string;
  /** 配置指定的推理强度（§2.3），不影响已有产物的兼容性。 */
  readonly reasoningEffort: MemoryReasoningEffort;
  /** Prompt 内容哈希，保证相同输入产生相同模型输入字节（§2.4）。 */
  readonly promptSha256: string;
  readonly outputSchemaVersion: 3;
  /** 模型登记的完整上下文窗口，未扣除输出预算或本地输入限额。 */
  readonly contextWindow: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}

/** 抽取模型的输入；source_digest 由会话身份、来源修订与产物合同计算。 */
export interface CaptureModelInputV1 {
  readonly contractId: string;
  readonly snapshot: MemoryHistorySnapshotV1;
  /** 该会话当前的遗忘规则全文；无规则时为 undefined。不参与 source_digest（§2.4）。 */
  readonly forgetRules: string | undefined;
  /**
   * 该会话上一版记忆文档正文；首次抽取或上次为空结果时为 undefined。
   * 长会话重抽只能看到预算内的最新历史，旧文档让早期结论不随裁剪丢失（§5.5）。
   */
  readonly previousDocument: string | undefined;
  /** 单份文档的输出字节上限，来自 config.maxSessionDocBytes。 */
  readonly maxDocBytes: number;
  readonly signal: AbortSignal;
}

/** 网关交给保存层的文档：抽取三字段经确定性组装，迁移直接返回正文。 */
export interface CaptureModelOutputV1 {
  /** §6.2 会话记忆文档正文（不含 frontmatter，由服务拼装）。空串表示无值得保存的内容。 */
  readonly document: string;
}

/** INIT / INCREMENTAL 整理的输入。gateway 据此在工作目录内驱动内部整理 agent（§5.6）。 */
export interface ConsolidationEditInputV1 {
  readonly mode: 'INIT' | 'INCREMENTAL';
  readonly contractId: string;
  /** file-store 分配的工作目录绝对路径；agent 的读写边界。 */
  readonly workDir: string;
  /** 相对上次成功基线的变更事实，程序按 §5.6 第 1 步合成；概要进 agent 首条简报，逐行 diff 在工作目录 changes.md。 */
  readonly changes: {
    readonly addedSessionIds: readonly string[];
    readonly updatedSessionIds: readonly string[];
    readonly removedSessionIds: readonly string[];
    readonly addedNotePaths: readonly string[];
    readonly updatedNotePaths: readonly string[];
    readonly removedNotePaths: readonly string[];
    /** 产物文件存在基线 diff（权威修改）时为 true，对应判断规则 8。 */
    readonly artifactsModified: boolean;
    /** 本轮之外的来源中遗忘规则有变化的会话；规则文件在工作目录，命中的内容需移除。 */
    readonly forgetRuleSourceIds: readonly string[];
  };
  readonly maxIndexBytes: number;
  /** Publication limit; the gateway uses 80% for prompting and the service validates this limit. */
  readonly maxSummaryTokens: number;
  /** 本次运行的物理模型请求上限（压缩与重试都计入），来自 config.maxConsolidationAgentTurns。 */
  readonly maxRequests: number;
  /** 续跑上次因模型服务故障中断的整理：工作目录里的两份草稿已经包含上次完成的修改。 */
  readonly resumed?: boolean;
  readonly signal: AbortSignal;
}

/** 文件整理的完成标记。结果以工作目录内容为准，本类型不携带正文。 */
export interface ConsolidationEditOutputV1 {
  readonly completed: true;
}

/** 迁移模型的输入。单个旧文件抽成一份会话记忆文档，服务按文件循环调用。 */
export interface LegacyMigrationModelInputV1 {
  readonly contractId: string;
  readonly source: {
    /** 旧记忆来源文件的相对路径，进入合成 Session ID `legacy:<sourceFile>`。 */
    readonly sourceFile: string;
    readonly content: string;
    /** 来自用户手写 user.md 时为 true，模型据此归入"用户偏好"小节并保留原文引用（§8.2）。 */
    readonly userAuthored: boolean;
  };
  /** 迁移文档的来源 agent 标注。 */
  readonly agentName: string;
  /** 单份文档的输出字节上限，来自 config.maxSessionDocBytes。 */
  readonly maxDocBytes: number;
  readonly signal: AbortSignal;
}
