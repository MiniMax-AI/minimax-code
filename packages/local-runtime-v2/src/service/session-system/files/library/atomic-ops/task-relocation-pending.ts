import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { remapTaskCompletionPathsInTx } from '../../../assignment-tasks/repo/drizzle.js';
import type { AppDb } from '../../../../../infra/db/client.js';
import { logger } from '../../../../../infra/logging/logger.js';
import {
  deleteBunnySetting,
  readBunnySetting,
  writeBunnySetting,
  type BunnyDb,
  type BunnyTx,
} from '../../../../../infra/db/bunny-store.js';
import { sessions } from '../../../../../infra/db/schema/sessions.js';
import { relocatePathPrefix } from './space-ledger.js';

type SessionRow = typeof sessions.$inferSelect;

const PENDING_TASK_DIR_MOVES_KEY = 'pending_task_dir_moves';

export interface PendingTaskDirectoryMove {
  readonly sessionId: string;
  readonly fromDir: string;
  readonly realFromDir?: string;
  readonly toDir: string;
  readonly recordedAtMs: number;
}

export function readPendingTaskDirectoryMoves(
  bunnyDb: BunnyDb | BunnyTx,
): Record<string, PendingTaskDirectoryMove> {
  const raw = readBunnySetting<Record<string, PendingTaskDirectoryMove>>(
    bunnyDb,
    PENDING_TASK_DIR_MOVES_KEY,
  );
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

export function tryRealpathSync(target: string): string | undefined {
  try {
    return existsSync(target) ? realpathSync(target) : undefined;
  } catch {
    return undefined;
  }
}

export function commitRelocatedTaskCompletions(
  tx: BunnyTx,
  sessionIds: readonly string[],
  nowMs: number,
): void {
  const pending = readPendingTaskDirectoryMoves(tx);
  for (const sessionId of sessionIds) {
    const move = pending[sessionId];
    if (!move) continue;
    const realToDir = move.realFromDir ? tryRealpathSync(move.toDir) : undefined;
    remapTaskCompletionPathsInTx(
      tx,
      sessionId,
      (value) => {
        if (!path.isAbsolute(value)) return value;
        const normalized = path.normalize(value);
        let mapped = relocatePathPrefix(normalized, move.fromDir, move.toDir);
        if (mapped === normalized && move.realFromDir && realToDir) {
          mapped = relocatePathPrefix(normalized, move.realFromDir, realToDir);
        }
        return mapped === normalized ? value : mapped;
      },
      nowMs,
    );
  }
}

export function recordPendingTaskDirectoryMove(
  bunnyDb: BunnyDb | undefined,
  entry: PendingTaskDirectoryMove,
): void {
  if (!bunnyDb) return;
  const map = readPendingTaskDirectoryMoves(bunnyDb);
  map[entry.sessionId] = entry;
  writeBunnySetting(bunnyDb, PENDING_TASK_DIR_MOVES_KEY, map);
}

export function clearPendingTaskDirectoryMoves(
  bunnyDb: BunnyDb | undefined,
  sessionIds: readonly string[],
): void {
  if (!bunnyDb || sessionIds.length === 0) return;
  const map = readPendingTaskDirectoryMoves(bunnyDb);
  let changed = false;
  for (const id of sessionIds) {
    if (id in map) {
      delete map[id];
      changed = true;
    }
  }
  if (!changed) return;
  if (Object.keys(map).length === 0) {
    deleteBunnySetting(bunnyDb, PENDING_TASK_DIR_MOVES_KEY);
  } else {
    writeBunnySetting(bunnyDb, PENDING_TASK_DIR_MOVES_KEY, map);
  }
}

export function collectSessionsSharingTaskDirectory(
  db: AppDb,
  rootSessionId: string,
  oldTaskDir: string,
  realOldDir?: string,
): SessionRow[] {
  const allRows = db.select().from(sessions).all();
  const byParent = new Map<string, SessionRow[]>();
  for (const row of allRows) {
    if (row.parentSessionId) {
      const list = byParent.get(row.parentSessionId) ?? [];
      list.push(row);
      byParent.set(row.parentSessionId, list);
    }
  }
  const descendants = new Set<string>([rootSessionId]);
  const queue = [rootSessionId];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    for (const child of byParent.get(cur) ?? []) {
      if (!descendants.has(child.sessionId)) {
        descendants.add(child.sessionId);
        queue.push(child.sessionId);
      }
    }
  }
  const matchesDir = (dir: string | null): boolean => {
    if (!dir) return false;
    if (relocatePathPrefix(dir, oldTaskDir, '__probe__') !== dir) return true;
    if (realOldDir && realOldDir !== oldTaskDir) {
      return relocatePathPrefix(dir, realOldDir, '__probe__') !== dir;
    }
    return false;
  };
  return allRows.filter(
    (row) =>
      row.sessionId === rootSessionId ||
      (descendants.has(row.sessionId) &&
        (row.workspaceDir === null || matchesDir(row.workspaceDir))) ||
      matchesDir(row.workspaceDir),
  );
}

export type UndoAction = () => Promise<void> | void;

export async function runActionsSafely(
  actions: readonly UndoAction[],
  context = 'space-atomic-op',
): Promise<void> {
  for (const act of actions) {
    try {
      await act();
    } catch (error) {
      logger.warn(
        { context, error: error instanceof Error ? error.message : String(error) },
        'Space atomic operation cleanup or rollback step failed; startup reconciliation will verify consistency',
      );
    }
  }
}

export async function runUndoStack(
  undos: readonly UndoAction[],
  context = 'space-atomic-op-rollback',
): Promise<void> {
  await runActionsSafely([...undos].reverse(), context);
}
