import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { bunnySpaces } from '../../../../infra/db/schema/bunny-store.js';
import { replaceFileAtomically } from '../../../../infra/file/jsonl.js';
import { SPACE_META_FILE, resolveSpaceDirectory, scanSpaceDirectories } from './space-directory.js';

/**
 * `meta.json`: a read-only mirror of the space's database row, written next to its files so a
 * person or a task can see what the space is. The database stays the source; a missing,
 * broken or hand-edited mirror is rewritten from it, never read back into it.
 */
type SpaceRow = typeof bunnySpaces.$inferSelect;

export interface SpaceMeta {
  readonly schemaVersion: 1;
  readonly mirrorOf: 'bunny/data/bunny.sqlite#local_runtime_task_spaces';
  readonly readOnly: true;
  readonly space_id: string;
  readonly space_name: string;
  readonly goal: string;
  readonly linked_projects: readonly string[];
  /** The space context file, relative to the space directory (D5). */
  readonly 'context-path': 'context.md';
  /** `active`, or `deleting` while the row is being removed. */
  readonly status: 'active' | 'deleting';
  /** When this mirror was written; ignored when comparing with the database. */
  readonly synced_at_ms: number;
}

export function spaceMetaOf(
  space: SpaceRow,
  options: { readonly status?: 'deleting'; readonly syncedAtMs: number },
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
    status: options.status ?? 'active',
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
export function spaceMetaMatches(stored: unknown, expected: SpaceMeta): boolean {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
  return isDeepStrictEqual(withoutSyncTime(stored), withoutSyncTime(expected));
}

function withoutSyncTime(meta: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(meta).filter(([key]) => key !== 'synced_at_ms'));
}

/** Atomically replaces the space's meta.json with the mirror of its row. */
export async function writeSpaceMeta(
  dataDir: string,
  space: SpaceRow,
  options: { readonly status?: 'deleting'; readonly nowMs: number },
): Promise<void> {
  await writeSpaceMetaIn(resolveSpaceDirectory(dataDir, space.id), space, options);
}

/** Atomically writes the mirror of a row into `directory`, e.g. a staging directory. */
export async function writeSpaceMetaIn(
  directory: string,
  space: SpaceRow,
  options: { readonly status?: 'deleting'; readonly nowMs: number },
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
