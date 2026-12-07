/**
 * 整理工作目录与草稿的文件读写边界（§5.6），是 MemoryFileStore 的一部分。工作目录在
 * `<dataDir>/memories/tmp/`，草稿在 `<dataDir>/memories/pending/`，都与 scope 目录隔离。
 *
 * 与 `storage-contracts.ts` 同构：从 `contracts.ts` 拆出的单一主题合同文件，消费方仍从
 * `contracts.js` 取用 MemoryFileStore。
 */
import type { ScopeKey } from './storage-contracts.js';

export interface ConsolidationWorkdirStore {
  /**
   * 为一次 INCREMENTAL 整理创建隔离工作目录并写入初始文件（§5.6），返回绝对路径。
   * 目录位于 `<dataDir>/memories/tmp/` 下，与 scope 目录隔离；路径安全校验与 staging 同级。
   */
  createConsolidationWorkdir(
    scopeKey: ScopeKey,
    files: readonly { readonly fileName: string; readonly markdown: string }[],
  ): Promise<string>;
  /** 读回工作目录内的产物文件，供信封校验；校验通过后由调用方经 writeMemoryIndex / writeMemorySummary 原子替换。 */
  readConsolidationWorkdir(
    workDir: string,
  ): Promise<readonly { readonly fileName: string; readonly markdown: string }[]>;
  /** 删除整个工作目录；成功与失败路径都调用，不留残余。 */
  deleteConsolidationWorkdir(workDir: string): Promise<void>;

  /**
   * 把因模型服务故障中断的整理工作目录留作草稿，放到 `<dataDir>/memories/pending/<scopeKey>/`，
   * 同时写入两份记录（小的身份记录与冻结的本轮输入）。每个 scope 只留一份，新的替换旧的。
   */
  saveConsolidationCheckpoint(
    scopeKey: ScopeKey,
    workDir: string,
    records: { readonly meta: string; readonly payload: string },
  ): Promise<void>;
  /** 读取草稿的一份记录；没有草稿时返回 undefined。 */
  readConsolidationCheckpoint(
    scopeKey: ScopeKey,
    record: 'meta' | 'payload',
  ): Promise<string | undefined>;
  /**
   * 取出草稿续跑：工作目录移回 `memories/tmp/` 并返回新路径，草稿记录随即删除。续跑中途进程
   * 退出时不会留下草稿，下次从头整理。
   */
  takeConsolidationCheckpoint(scopeKey: ScopeKey): Promise<string>;
  /** 删除草稿；不存在时静默成功。 */
  deleteConsolidationCheckpoint(scopeKey: ScopeKey): Promise<void>;
  /** 列出存有草稿的 scope，并清掉保存中断留下的残余目录。 */
  listConsolidationCheckpoints(): Promise<readonly ScopeKey[]>;
}
