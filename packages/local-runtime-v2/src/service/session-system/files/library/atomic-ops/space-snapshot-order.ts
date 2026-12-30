import type { BunnyDb, BunnyTx } from '../../../../../infra/db/bunny-store.js';
import type { bunnySpaces } from '../../../../../infra/db/schema/bunny-store.js';
import { isSpaceContextFileReadError } from '../errors.js';
import { readSpaceContext } from '../space-context.js';
import { mirrorSpaceRowMeta } from '../space-meta.js';
import {
  appendSpaceLedger,
  type BunnySpaceLedgerActor,
  type SpaceLedgerEntry,
} from './space-ledger.js';

type SpaceRow = typeof bunnySpaces.$inferSelect;

export interface SpaceSnapshotChange {
  readonly space: {
    readonly id: string;
    readonly name: string;
    readonly objective: string;
    readonly projects: readonly string[];
    readonly updatedAtMs: number;
  };
  readonly directory: string;
  readonly summary?: string;
  readonly deleted?: boolean;
}

interface ActiveAtomicSnapshotOrder {
  seq: number;
  activeOps: number;
  readonly latestBySpace: Map<string, number>;
}

export interface AtomicSnapshotOrderHolder {
  current?: ActiveAtomicSnapshotOrder;
}

function safeReadSpaceSummary(directory: string): string | undefined {
  try {
    return readSpaceContext(directory).summary;
  } catch (error) {
    if (isSpaceContextFileReadError(error)) return undefined;
    throw error;
  }
}

function acceptSpaceSnapshotOrder(
  holder: AtomicSnapshotOrderHolder,
  spaceId: string,
  commitSeq: number | undefined,
): boolean {
  const active = holder.current;
  if (!active) return commitSeq === undefined;
  const seq = commitSeq ?? ++active.seq;
  if (seq <= (active.latestBySpace.get(spaceId) ?? 0)) return false;
  active.latestBySpace.set(spaceId, seq);
  return true;
}

export function recordCommittedSpaceSeqs(
  holder: AtomicSnapshotOrderHolder,
  committedSeqs: Map<string, number> | undefined,
  spaceIds: readonly string[],
): void {
  const active = holder.current;
  if (!active || !committedSeqs) return;
  for (const spaceId of spaceIds) {
    committedSeqs.set(spaceId, ++active.seq);
  }
}

export async function runWithAtomicSnapshotOrder<T>(
  holder: AtomicSnapshotOrderHolder,
  enabled: boolean,
  fn: (committedSeqs: Map<string, number> | undefined) => Promise<T>,
): Promise<T> {
  if (!enabled) return fn(undefined);
  const state = (holder.current ??= {
    seq: 0,
    activeOps: 0,
    latestBySpace: new Map<string, number>(),
  });
  state.activeOps += 1;
  try {
    return await fn(new Map<string, number>());
  } finally {
    state.activeOps -= 1;
    if (state.activeOps === 0 && holder.current === state) {
      holder.current = undefined;
    }
  }
}

export function emitOrderedSpaceSnapshot(input: {
  readonly holder: AtomicSnapshotOrderHolder;
  readonly onSpaceSnapshotChanged: ((change: SpaceSnapshotChange) => void) | undefined;
  readonly space: SpaceRow;
  readonly directoryOf: (spaceId: string) => string;
  readonly directory?: string;
  readonly summary?: string;
  readonly deleted?: boolean;
  readonly commitSeq?: number;
}): void {
  const { holder, onSpaceSnapshotChanged, space, directoryOf } = input;
  if (!onSpaceSnapshotChanged) return;
  if (!acceptSpaceSnapshotOrder(holder, space.id, input.commitSeq)) return;
  try {
    const resolvedDir = input.directory ?? directoryOf(space.id);
    const resolvedSummary =
      input.summary ?? (input.deleted ? safeReadSpaceSummary(resolvedDir) : undefined);
    onSpaceSnapshotChanged({
      space,
      directory: resolvedDir,
      ...(resolvedSummary === undefined ? {} : { summary: resolvedSummary }),
      ...(input.deleted ? { deleted: true } : {}),
    });
  } catch {
    /* Space or context already committed. */
  }
}

async function drainOpenSpaceTasks(input: {
  readonly spaceId: string;
  readonly actor: BunnySpaceLedgerActor;
  readonly openDispatchedTaskIdsInSpace: (spaceId: string) => readonly string[];
  readonly cancelSpaceOpenTasks?: (
    spaceId: string,
    actor: BunnySpaceLedgerActor,
  ) => Promise<readonly string[]>;
}): Promise<string[]> {
  if (!input.cancelSpaceOpenTasks) return [];
  const cancelledSet = new Set<string>();
  for (let pass = 0; pass < 8; pass += 1) {
    const batch = await input.cancelSpaceOpenTasks(input.spaceId, input.actor);
    for (const taskId of batch) cancelledSet.add(taskId);
    if (input.openDispatchedTaskIdsInSpace(input.spaceId).length === 0) break;
  }
  return [...cancelledSet];
}

export async function executeSoftDeleteSpace(input: {
  readonly bunnyDb: BunnyDb;
  readonly dataDir: string;
  readonly id: string;
  readonly actor: BunnySpaceLedgerActor;
  readonly nowMs: () => number;
  readonly softDeletingSpaces: Set<string>;
  readonly requireStoredActiveSpace: (id: string) => SpaceRow;
  readonly openDispatchedTaskIdsInSpace: (spaceId: string) => readonly string[];
  readonly cancelSpaceOpenTasks?: (
    spaceId: string,
    actor: BunnySpaceLedgerActor,
  ) => Promise<readonly string[]>;
  readonly softDeleteSpaceRow: (tx: BunnyTx, spaceId: string, nowMs: number) => void;
  readonly deleteBriefDigestedSeq: (spaceId: string) => void;
  readonly emitSpaceSoftDeleted: (spaceId: string, spaceRow: SpaceRow) => void;
  readonly emitSpaceChanged: (entry: SpaceLedgerEntry, spaceDeleted: boolean) => void;
}): Promise<{ readonly deletedSpaceId: string; readonly cancelledTaskIds: readonly string[] }> {
  const { id, actor, softDeletingSpaces } = input;
  input.requireStoredActiveSpace(id);
  softDeletingSpaces.add(id);
  try {
    const cancelledTaskIds = await drainOpenSpaceTasks({
      spaceId: id,
      actor,
      openDispatchedTaskIdsInSpace: input.openDispatchedTaskIdsInSpace,
      cancelSpaceOpenTasks: input.cancelSpaceOpenTasks,
    });
    const spaceRow = input.requireStoredActiveSpace(id);
    const now = input.nowMs();
    let ledgerEntry: SpaceLedgerEntry | undefined;
    input.bunnyDb.transaction((tx) => {
      ledgerEntry = appendSpaceLedger(tx, {
        spaceId: id,
        action: 'space.deleted',
        actor,
        payload: {
          ...(cancelledTaskIds.length > 0 ? { cancelledTaskIds } : {}),
        },
        createdAtMs: now,
      }).entry;
      input.softDeleteSpaceRow(tx, id, now);
    });
    input.deleteBriefDigestedSeq(id);
    await mirrorSpaceRowMeta(input.bunnyDb, input.dataDir, id, 'deleted');
    input.emitSpaceSoftDeleted(id, {
      ...spaceRow,
      deletedAtMs: now,
      updatedAtMs: now,
    });
    if (ledgerEntry) input.emitSpaceChanged(ledgerEntry, true);
    return { deletedSpaceId: id, cancelledTaskIds };
  } finally {
    softDeletingSpaces.delete(id);
  }
}
