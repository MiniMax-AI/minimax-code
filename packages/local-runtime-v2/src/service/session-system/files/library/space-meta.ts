import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import type { BunnyDb } from '../../../../infra/db/bunny-store.js';
import { bunnySpaces } from '../../../../infra/db/schema/bunny-store.js';
import { replaceFileAtomically } from '../../../../infra/file/jsonl.js';
import { logger } from '../../../../infra/logging/logger.js';
import {
  SPACE_ARTIFACTS_DIR,
  SPACE_META_FILE,
  resolveSpaceDirectory,
  scanSpaceDirectories,
  spaceDirectoryName,
  spaceStagingDirectory,
  spacesRoot,
} from './space-directory.js';

/**
 * `meta.json`: a read-only mirror of the space's database row, written next to its files so a
 * person or a task can see what the space is. The database stays the source; a missing,
 * broken or hand-edited mirror is rewritten from it, never read back into it.
 */
type SpaceRow = typeof bunnySpaces.$inferSelect;

interface SpaceMeta {
  readonly schemaVersion: 1;
  readonly mirrorOf: 'bunny/data/bunny.sqlite#local_runtime_task_spaces';
  readonly readOnly: true;
  readonly space_id: string;
  readonly space_name: string;
  readonly goal: string;
  readonly linked_projects: readonly string[];
  /** The space context file, relative to the space directory (D5). */
  readonly 'context-path': 'context.md';
  /** `active`, `deleted` when soft-deleted in place, or `deleting` for legacy interrupted hard-deletes. */
  readonly status: 'active' | 'deleting' | 'deleted';
  /** When this mirror was written; ignored when comparing with the database. */
  readonly synced_at_ms: number;
}

function spaceMetaOf(
  space: SpaceRow,
  options: { readonly status?: 'deleting' | 'deleted'; readonly syncedAtMs: number },
): SpaceMeta {
  return {
    schemaVersion: 1,
    mirrorOf: 'bunny/data/bunny.sqlite#local_runtime_task_spaces',
    readOnly: true,
    space_id: space.id,
    space_name: space.name,
    goal: space.objective,
    linked_projects: [...space.projects],
    'context-path': 'context.md',
    status: options.status ?? (space.deletedAtMs != null ? 'deleted' : 'active'),
    synced_at_ms: options.syncedAtMs,
  };
}

/** The parsed meta.json of a directory, or undefined when it is missing or not JSON. */
export function readSpaceMeta(directory: string): unknown {
  try {
    return JSON.parse(readFileSync(path.join(directory, SPACE_META_FILE), 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** Whether a stored mirror says exactly what the database says, whenever it was written. */
function spaceMetaMatches(stored: unknown, expected: SpaceMeta): boolean {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
  return isDeepStrictEqual(withoutSyncTime(stored), withoutSyncTime(expected));
}

function withoutSyncTime(meta: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(meta).filter(([key]) => key !== 'synced_at_ms'));
}

/** Atomically replaces the space's meta.json with the mirror of its row. */
async function writeSpaceMeta(
  dataDir: string,
  space: SpaceRow,
  options: { readonly status?: 'deleting' | 'deleted'; readonly nowMs: number },
): Promise<void> {
  await writeSpaceMetaIn(resolveSpaceDirectory(dataDir, space.id), space, options);
}

/** Atomically writes the mirror of a row into `directory`, e.g. a staging directory. */
async function writeSpaceMetaIn(
  directory: string,
  space: SpaceRow,
  options: { readonly status?: 'deleting' | 'deleted'; readonly nowMs: number },
): Promise<void> {
  const meta = spaceMetaOf(space, { status: options.status, syncedAtMs: options.nowMs });
  await replaceFileAtomically(
    path.join(directory, SPACE_META_FILE),
    `${JSON.stringify(meta, null, 2)}\n`,
  );
}

/** Directories on disk that no database row claims, and IDs claimed by several directories. */
export function unclaimedSpaceDirectories(
  dataDir: string,
  spaceIds: ReadonlySet<string>,
): { readonly orphans: string[]; readonly duplicates: Map<string, string[]> } {
  const orphans: string[] = [];
  const duplicates = new Map<string, string[]>();
  for (const [id, directories] of scanSpaceDirectories(dataDir)) {
    if (!spaceIds.has(id)) orphans.push(...directories);
    else if (directories.length > 1) duplicates.set(id, directories);
  }
  return { orphans: orphans.sort(), duplicates };
}

const META_WRITE_FAILED =
  'Space meta.json mirror write failed; startup reconciliation will repair it';

function metaErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function createStagedSpaceDirectory(
  dataDir: string,
  space: SpaceRow,
  stageGoal: (stagingDirectory: string) => Promise<void>,
  commit: () => void,
): Promise<void> {
  const staging = spaceStagingDirectory(dataDir, space.id);
  await rm(staging, { recursive: true, force: true });
  try {
    await mkdir(path.join(staging, SPACE_ARTIFACTS_DIR), { recursive: true });
    try {
      await writeSpaceMetaIn(staging, space, { nowMs: Date.now() });
    } catch (error) {
      logger.warn({ spaceId: space.id, error: metaErrorMessage(error) }, META_WRITE_FAILED);
    }
    await stageGoal(staging);
    commit();
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  const target = path.join(spacesRoot(dataDir), spaceDirectoryName(space.id, space.name));
  try {
    await rename(staging, target);
  } catch (error) {
    logger.error(
      { spaceId: space.id, staging, target, error: metaErrorMessage(error) },
      'Space directory could not be moved into place; startup reconciliation will build it',
    );
  }
}

export async function mirrorSpaceRowMeta(
  bunny: BunnyDb,
  dataDir: string,
  id: string,
  status?: 'deleting' | 'deleted',
): Promise<boolean> {
  const space = bunny.select().from(bunnySpaces).where(eq(bunnySpaces.id, id)).get();
  if (!space) return false;
  try {
    await writeSpaceMeta(dataDir, space, { status, nowMs: Date.now() });
    return true;
  } catch (error) {
    logger.warn({ spaceId: id, error: metaErrorMessage(error) }, META_WRITE_FAILED);
    return false;
  }
}

export async function reconcileSpaceDirectoryMirror(
  bunny: BunnyDb,
  dataDir: string,
  space: SpaceRow,
  stageGoal: (stagingDirectory: string) => Promise<void>,
): Promise<boolean> {
  const directory = resolveSpaceDirectory(dataDir, space.id);
  if (!existsSync(directory)) {
    await createStagedSpaceDirectory(dataDir, space, stageGoal, () => undefined);
    return true;
  }
  const stored = readSpaceMeta(directory);
  if (spaceMetaMatches(stored, spaceMetaOf(space, { syncedAtMs: 0 }))) return false;
  return mirrorSpaceRowMeta(bunny, dataDir, space.id);
}
