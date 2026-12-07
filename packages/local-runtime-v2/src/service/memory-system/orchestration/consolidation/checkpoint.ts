/**
 * 整理草稿：模型服务故障（额度、余额、限流、过载、网络、超时）让一轮整理中断时，保留工作目录与
 * 本轮冻结的输入，下次唤醒接着编辑草稿，不再整轮重来（§5.6 续跑）。
 *
 * 草稿冻结的是这一轮开始时的输入。之后新抽取的会话、新增的 note 或使用顺序变化不影响续跑：续跑
 * 按冻结的输入发布，这些变化由下一轮增量整理补上。以下情况草稿作废、下次从头整理：Reset 与遗忘、
 * 排除、删除、留存清理这类治理变更（发布草稿会把已删除的内容带回来）、整理合同变化（Prompt 或
 * 整理配置）、已发布产物被改过（只多了「## 记忆请求」行除外）、续跑次数或保留期到上限。
 */
import type { LLMMetricErrorKind } from '@mavis/shared/llm-error-classifier';

import type {
  BaselineFile,
  ConsolidationEditOutputV1,
  MemoryFileStore,
  MemoryModelResult,
  MemoryScopeRow,
  MemoryStateRepository,
  ScopeKey,
  SessionStateRow,
} from '../../contracts.js';
import { MEMORY_SUMMARY_FILE } from '../../contracts.js';
import type { MemoryDiagnosticRecorder } from '../../contracts/diagnostics.js';
import { addedSummaryRequestLines } from '../artifact-edit.js';
import type { ConsolidationJob, ContentChanges } from './artifacts.js';

/** 草稿记录的格式版本；字段含义变化时提升，旧版本的草稿直接丢弃。 */
const CHECKPOINT_VERSION = 1;
/** 同一份草稿最多续跑的次数。续跑期间草稿没有任何改动的那次不计入（例如额度仍未恢复）。 */
const MAX_CHECKPOINT_RESUMES = 5;
/** 草稿最长保留时间，覆盖按周重置的额度。 */
const MAX_CHECKPOINT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 可以留草稿的模型错误类别：模型调用自身的重试用完后仍失败的环境故障。鉴权失败、找不到模型与
 * 取消不在其中，草稿留着也等不到恢复。
 */
const RESUMABLE_ERROR_KINDS: ReadonlySet<LLMMetricErrorKind> = new Set<LLMMetricErrorKind>([
  'usage_limit',
  'credits_exhausted',
  'overloaded',
  'server_error',
  'network',
  'timeout',
]);

/** 一轮整理冻结的输入与运行参数。首次运行由 rebuild 构造，续跑从草稿记录读回，发布也以它为准。 */
export interface FrozenConsolidationRound {
  readonly job: ConsolidationJob;
  readonly inputDigest: string;
  /** 本轮开始时的治理版本；续跑与发布前核对，变了即作废。 */
  readonly governanceRevision: number;
  readonly mode: 'INIT' | 'INCREMENTAL';
  readonly changes: ContentChanges;
  readonly protectedLines: ReadonlySet<string>;
  /** 本轮之外的来源，见 keptSources。 */
  readonly kept: readonly SessionStateRow[];
  /** 工作目录初始的 MEMORY.md；INIT 补回本轮之外来源的条目时从这里取。 */
  readonly initialIndex: string;
  /** 本轮开始时磁盘上的已发布产物；续跑与发布前核对它们没有被改过。 */
  readonly publishedIndex: string | undefined;
  readonly publishedSummary: string | undefined;
  /** 首次冻结的时刻，续跑不改，用来判断保留期。 */
  readonly frozenAtMs: number;
  /** 已计入上限的续跑次数。 */
  readonly resumeCount: number;
}

/** 每轮协调都会读的小记录：只放判断草稿是否失效所需的字段。 */
interface CheckpointMeta {
  readonly version: number;
  readonly frozenAtMs: number;
  readonly resumeCount: number;
  readonly resetEpoch: number;
  readonly governanceRevision: number;
  readonly contractId: string;
}

const NUMERIC_META_FIELDS = [
  'frozenAtMs',
  'resumeCount',
  'resetEpoch',
  'governanceRevision',
] as const satisfies readonly (keyof CheckpointMeta)[];

export type CheckpointDiscardReason =
  | 'invalid'
  | 'reset'
  | 'governance'
  | 'resume-limit'
  | 'expired'
  | 'contract'
  | 'artifacts-changed'
  | 'write-disabled';

/**
 * 这次失败能否留草稿续跑：限流，或额度、余额、过载、5xx、网络、超时这些环境故障，以及本轮自己的
 * 1 小时时限到期。请求预算耗尽、鉴权失败、取消、合同变化与其余失败都不留。
 */
export function isResumableFailure(
  result: MemoryModelResult<ConsolidationEditOutputV1>,
  timedOut: boolean,
): boolean {
  if (result.status === 'rate-limited') return true;
  if (result.status !== 'failed' || result.reason === 'agent-limit-exceeded') return false;
  if (timedOut) return true;
  return (
    result.reason === 'model-unavailable' &&
    result.errorKind !== undefined &&
    RESUMABLE_ERROR_KINDS.has(result.errorKind)
  );
}

/** 当前磁盘产物与基线，用来核对冻结之后有没有被改过。 */
export interface PublishedState {
  readonly index: string | undefined;
  readonly summary: string | undefined;
  readonly baseline: readonly BaselineFile[];
}

/**
 * 冻结之后已发布产物与基线的变化。摘要只多了「## 记忆请求」行（保存 note 时程序直接写入）时返回
 * 这些行，发布时补进草稿；索引、其余基线或摘要别处有任何变化时返回 undefined，草稿作废，
 * 免得覆盖用户手改或治理直编。
 */
export function publishedDrift(
  round: FrozenConsolidationRound,
  current: PublishedState,
): readonly string[] | undefined {
  if (current.index !== round.publishedIndex) return undefined;
  if (baselineKey(round.job.baseline) !== baselineKey(current.baseline)) return undefined;
  const baselineLines = summaryDrift(summaryOf(round.job.baseline), summaryOf(current.baseline));
  if (baselineLines === undefined) return undefined;
  return summaryDrift(round.publishedSummary, current.summary);
}

function summaryDrift(
  before: string | undefined,
  after: string | undefined,
): readonly string[] | undefined {
  if (before === after) return [];
  if (before === undefined || after === undefined) return undefined;
  return addedSummaryRequestLines(before, after);
}

function summaryOf(baseline: readonly BaselineFile[]): string | undefined {
  return baseline.find((file) => file.fileName === MEMORY_SUMMARY_FILE)?.content;
}

/** 除摘要外的基线内容；摘要单独按请求行比较。 */
function baselineKey(baseline: readonly BaselineFile[]): string {
  return JSON.stringify(
    baseline
      .filter((file) => file.fileName !== MEMORY_SUMMARY_FILE)
      .map((file) => JSON.stringify([file.fileName, file.content]))
      .sort(),
  );
}

function staleReason(
  meta: CheckpointMeta,
  scope: MemoryScopeRow | undefined,
  nowMs: number,
): CheckpointDiscardReason | undefined {
  if (!scope || scope.resetEpoch !== meta.resetEpoch) return 'reset';
  if (scope.governanceRevision !== meta.governanceRevision) return 'governance';
  if (meta.resumeCount >= MAX_CHECKPOINT_RESUMES) return 'resume-limit';
  if (nowMs - meta.frozenAtMs > MAX_CHECKPOINT_AGE_MS) return 'expired';
  return undefined;
}

function decodeMeta(text: string | undefined): CheckpointMeta | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Partial<CheckpointMeta> | null;
    if (value?.version !== CHECKPOINT_VERSION || typeof value.contractId !== 'string')
      return undefined;
    return NUMERIC_META_FIELDS.every((field) => Number.isSafeInteger(value[field]))
      ? (value as CheckpointMeta)
      : undefined;
  } catch {
    return undefined;
  }
}

type StoredRound = Omit<
  FrozenConsolidationRound,
  'protectedLines' | 'frozenAtMs' | 'resumeCount' | 'governanceRevision'
> & { readonly protectedLines: readonly string[] };

function decodePayload(
  text: string | undefined,
  meta: CheckpointMeta,
): FrozenConsolidationRound | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Partial<StoredRound> | null;
    if (
      typeof value?.inputDigest !== 'string' ||
      typeof value.job !== 'object' ||
      !Array.isArray(value.protectedLines)
    )
      return undefined;
    const stored = value as StoredRound;
    return {
      ...stored,
      protectedLines: new Set(stored.protectedLines),
      frozenAtMs: meta.frozenAtMs,
      resumeCount: meta.resumeCount,
      governanceRevision: meta.governanceRevision,
    };
  } catch {
    return undefined;
  }
}

function encode(round: FrozenConsolidationRound): { meta: string; payload: string } {
  const meta: CheckpointMeta = {
    version: CHECKPOINT_VERSION,
    frozenAtMs: round.frozenAtMs,
    resumeCount: round.resumeCount,
    resetEpoch: round.job.resetEpoch,
    governanceRevision: round.governanceRevision,
    contractId: round.job.contract.contractId,
  };
  const payload: StoredRound = {
    job: round.job,
    inputDigest: round.inputDigest,
    mode: round.mode,
    changes: round.changes,
    protectedLines: [...round.protectedLines],
    kept: round.kept,
    initialIndex: round.initialIndex,
    publishedIndex: round.publishedIndex,
    publishedSummary: round.publishedSummary,
  };
  return { meta: JSON.stringify(meta), payload: JSON.stringify(payload) };
}

export interface ConsolidationCheckpointsDeps {
  readonly fileStore: MemoryFileStore;
  readonly repository: Pick<MemoryStateRepository, 'getScope' | 'listBaselineFiles'>;
  readonly diagnostics?: MemoryDiagnosticRecorder;
  readonly nowMs: () => number;
}

/** 草稿的保存、读取、取出与清理；判断规则见本文件开头。 */
export class ConsolidationCheckpoints {
  constructor(private readonly deps: ConsolidationCheckpointsDeps) {}

  async has(scopeKey: ScopeKey): Promise<boolean> {
    return (await this.deps.fileStore.readConsolidationCheckpoint(scopeKey, 'meta')) !== undefined;
  }

  /**
   * 保存草稿，工作目录随之移走。保存失败返回 false，由调用方照常删除工作目录，下次从头整理。
   */
  async save(
    round: FrozenConsolidationRound,
    workDir: string,
    failure: { readonly reason: string; readonly errorKind?: LLMMetricErrorKind },
  ): Promise<boolean> {
    const scopeKey = round.job.scopeKey;
    try {
      await this.deps.fileStore.saveConsolidationCheckpoint(scopeKey, workDir, encode(round));
    } catch (error) {
      this.event('consolidation.checkpoint-save-failed', { scopeKey, error: String(error) });
      return false;
    }
    this.event('consolidation.checkpoint-saved', {
      scopeKey,
      ...failure,
      frozenAtMs: round.frozenAtMs,
      resumeCount: round.resumeCount,
    });
    return true;
  }

  /** 读出可以续跑的草稿；已经失效或读不出的草稿就地删除并返回 undefined。 */
  async load(
    scope: MemoryScopeRow,
    contractId: string,
  ): Promise<FrozenConsolidationRound | undefined> {
    const { fileStore } = this.deps;
    const meta = decodeMeta(await fileStore.readConsolidationCheckpoint(scope.scopeKey, 'meta'));
    if (!meta) return this.discard(scope.scopeKey, 'invalid');
    const stale =
      staleReason(meta, scope, this.deps.nowMs()) ??
      (meta.contractId === contractId ? undefined : 'contract');
    if (stale) return this.discard(scope.scopeKey, stale);
    const round = decodePayload(
      await fileStore.readConsolidationCheckpoint(scope.scopeKey, 'payload'),
      meta,
    );
    if (!round) return this.discard(scope.scopeKey, 'invalid');
    if (publishedDrift(round, await this.published(scope.scopeKey)) === undefined)
      return this.discard(scope.scopeKey, 'artifacts-changed');
    return round;
  }

  /** 取出草稿的工作目录续跑；草稿记录随即删除。 */
  take(scopeKey: ScopeKey): Promise<string> {
    return this.deps.fileStore.takeConsolidationCheckpoint(scopeKey);
  }

  async published(scopeKey: ScopeKey): Promise<PublishedState> {
    return {
      index: await this.deps.fileStore.readMemoryIndex(scopeKey),
      summary: await this.deps.fileStore.readMemorySummary(scopeKey),
      baseline: await this.deps.repository.listBaselineFiles(scopeKey),
    };
  }

  /** 删除已经失效的草稿。只读身份记录，不调用模型；单个 scope 出错不影响其余。 */
  async dropStale(): Promise<void> {
    for (const scopeKey of await this.deps.fileStore.listConsolidationCheckpoints()) {
      try {
        const meta = decodeMeta(
          await this.deps.fileStore.readConsolidationCheckpoint(scopeKey, 'meta'),
        );
        const reason = meta
          ? staleReason(meta, await this.deps.repository.getScope(scopeKey), this.deps.nowMs())
          : 'invalid';
        if (reason) await this.discard(scopeKey, reason);
      } catch (error) {
        this.event('consolidation.checkpoint-cleanup-failed', { scopeKey, error: String(error) });
      }
    }
  }

  /** 不论是否失效，删除全部草稿；单个 scope 出错不影响其余。 */
  async dropAll(reason: CheckpointDiscardReason): Promise<void> {
    for (const scopeKey of await this.deps.fileStore.listConsolidationCheckpoints()) {
      try {
        await this.discard(scopeKey, reason);
      } catch (error) {
        this.event('consolidation.checkpoint-cleanup-failed', { scopeKey, error: String(error) });
      }
    }
  }

  /** 记录一次作废；草稿已经取出时只记事件。 */
  discarded(scopeKey: ScopeKey, reason: CheckpointDiscardReason): void {
    this.event('consolidation.checkpoint-discarded', { scopeKey, reason });
  }

  private async discard(scopeKey: ScopeKey, reason: CheckpointDiscardReason): Promise<undefined> {
    await this.deps.fileStore.deleteConsolidationCheckpoint(scopeKey);
    this.discarded(scopeKey, reason);
    return undefined;
  }

  private event(event: string, payload: unknown): void {
    this.deps.diagnostics?.event(event, payload);
  }
}
