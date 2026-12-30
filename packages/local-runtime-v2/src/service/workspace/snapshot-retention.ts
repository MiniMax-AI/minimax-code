import type { StorageRetentionPolicy } from '../../infra/storage-retention/index.js';
import { DAY_MS } from '../../infra/storage-retention/index.js';
export interface WorkspaceSnapshotSessionUsage {
  readonly sessionId: string;
  readonly bytes?: number;
  readonly exclusiveBytes: number;
  readonly sharedFiles: readonly { readonly identity: string; readonly sizeBytes: number; readonly linkCount: number }[];
  readonly updatedAtMs: number;
  readonly partial?: boolean;
}
export interface WorkspaceSnapshotMaintenance {
  listSnapshotSessions?(
    options?: {
      readonly shouldStop?: () => boolean;
      readonly shouldMeasure?: (sessionId: string, updatedAtMs: number) => Promise<boolean> | boolean;
    },
  ): Promise<readonly WorkspaceSnapshotSessionUsage[]>;
  reclaimSessionSnapshot?(
    sessionId: string,
    predicate?: (snapshot: WorkspaceSnapshotSessionUsage) => Promise<boolean> | boolean,
  ): Promise<{ readonly status: "reclaimed" | "skipped" | "busy"; readonly deletedBytes: number }>;
}

interface SnapshotRetentionOptions {
  readonly indexing: WorkspaceSnapshotMaintenance;
  readonly getSession: (
    id: string,
  ) => Promise<{ archived: boolean; status: string; updatedAtMs: number } | undefined>;
  readonly hasActiveTurn: (id: string) => boolean;
  readonly hasPendingWork: (id: string) => Promise<boolean>;
  readonly isPinned: (id: string) => Promise<boolean>;
}

/** Counts shared files only after all their links were removed by this pass. */
function releasedSnapshotBytes(usages: readonly WorkspaceSnapshotSessionUsage[]): number {
  let bytes = 0;
  const shared = new Map<string, { sizeBytes: number; linkCount: number; seen: number }>();
  for (const usage of usages) {
    bytes += usage.exclusiveBytes;
    for (const file of usage.sharedFiles) {
      const item = shared.get(file.identity) ?? { ...file, seen: 0 };
      item.seen += 1;
      shared.set(file.identity, item);
    }
  }
  for (const file of shared.values()) if (file.seen >= file.linkCount) bytes += file.sizeBytes;
  return bytes;
}

/** Reuses the capture lane: snapshots cannot disappear during a new capture. */
export function createWorkspaceSnapshotRetentionPolicy(
  options: SnapshotRetentionOptions,
): StorageRetentionPolicy {
  return {
    name: 'workspace_snapshots',
    retention: { kind: 'age', defaultValue: 90, unitMs: DAY_MS },
    async run(controls) {
      const { listSnapshotSessions, reclaimSessionSnapshot } = options.indexing;
      if (!listSnapshotSessions || !reclaimSessionSnapshot)
        return { deletedEntries: 0, deletedBytes: 0 };
      const eligible = async (id: string, updatedAtMs: number) => {
        if (
          controls.shouldStop() ||
          controls.protectedSessionIds?.has(id) ||
          (await options.isPinned(id))
        )
          return false;
        const session = await options.getSession(id);
        if (await isSessionBusy(options, id, session)) return false;
        if (!session) return !controls.shouldStop();
        return (
          !controls.shouldStop() &&
          (controls.manual === true ||
            session.archived ||
            Math.max(session.updatedAtMs, updatedAtMs) <= controls.cutoffMs)
        );
      };
      const reclaimed: WorkspaceSnapshotSessionUsage[] = [];
      let incomplete = false;
      const usages = await listSnapshotSessions.call(options.indexing, {
        shouldStop: controls.shouldStop,
        shouldMeasure: async (id, updatedAtMs) =>
          controls.consumeEntry() && eligible(id, updatedAtMs),
        onMeasured: async (usage: any) => {
          if (controls.shouldStop()) {
            incomplete = true;
            return;
          }
          try {
            const result = await reclaimSessionSnapshot.call(
              options.indexing,
              usage.sessionId,
              (snapshot) => eligible(usage.sessionId, snapshot.updatedAtMs),
            );
            if (result.status === 'reclaimed') reclaimed.push(usage);
          } catch {
            incomplete = true;
          }
          await controls.yieldToOtherWriters();
        },
      });
      incomplete ||= controls.shouldStop() || usages.some((usage: any) => usage.partial);
      return {
        deletedEntries: reclaimed.length,
        deletedBytes: releasedSnapshotBytes(reclaimed),
        ...(incomplete ? { truncated: true } : {}),
      };
    },
  };
}

/** Unavailable pending-work state must preserve the snapshot. */
async function isSessionBusy(
  options: SnapshotRetentionOptions,
  id: string,
  session: { status: string } | undefined,
): Promise<boolean> {
  if (session?.status === 'started' || options.hasActiveTurn(id)) return true;
  try {
    return await options.hasPendingWork(id);
  } catch {
    return true;
  }
}
