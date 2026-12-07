import type { MemoryFileStore, ScopeKey } from '../../contracts.js';

/** 发布前的正式产物；数据库提交失败时据此回滚。 */
export interface PublishedArtifacts {
  readonly index: string | undefined;
  readonly summary: string | undefined;
}

export async function readPublishedArtifacts(
  fileStore: MemoryFileStore,
  scopeKey: ScopeKey,
): Promise<PublishedArtifacts> {
  return {
    index: await fileStore.readMemoryIndex(scopeKey),
    summary: await fileStore.readMemorySummary(scopeKey),
  };
}

export async function restoreArtifacts(
  fileStore: MemoryFileStore,
  scopeKey: ScopeKey,
  prior: PublishedArtifacts,
): Promise<void> {
  if (prior.index !== undefined) await fileStore.writeMemoryIndex(scopeKey, prior.index);
  if (prior.summary !== undefined) {
    await fileStore.writeMemorySummary(scopeKey, prior.summary);
  }
}
