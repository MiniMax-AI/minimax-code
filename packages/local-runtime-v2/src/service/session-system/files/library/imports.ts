import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { and, count, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm';

import type { BunnyDb } from '../../../../infra/db/bunny-store.js';
import { bunnyArtifactLibrary } from '../../../../infra/db/schema/bunny-store.js';
import type {
  ArtifactCatalogRow,
  ArtifactCategory,
  ImportedArtifacts,
} from '../repo/artifact-catalog.js';
import {
  appendSpaceLedger,
  type BunnySpaceLedgerActor,
  type SpaceLedgerEntry,
} from './atomic-ops/space-ledger.js';
import { writeUnderFreeName } from './atomic-ops/task-relocation.js';
import { artifactId, artifactView } from './paths.js';
import { SPACE_ARTIFACTS_DIR, resolveSpaceImportsDir } from './space-directory.js';
import { importContents } from './validation.js';

type ImportRow = typeof bunnyArtifactLibrary.$inferSelect;

/** An imported file in catalog shape: no session, so nothing to open as its source. */
function catalogRow(row: ImportRow): ArtifactCatalogRow {
  return {
    assetKey: row.assetKey,
    name: row.name,
    category: row.category as ArtifactCategory,
    path: row.path,
    sessionId: '',
    sessionTitle: '',
    sessionArchived: 0,
    workspaceDir: row.workspaceDir,
    messageId: '',
    deliveredAtMs: row.importedAtMs,
    spaceId: row.spaceId,
    updatedAtMs: row.updatedAtMs,
    origin: 'import',
    sourceAvailable: 0,
    externalDelivery: 0,
    assetIndex: 0,
    dataJson: null,
  };
}

function spaceScopeCondition(
  spaceId: string | undefined,
  activeList: readonly string[] | undefined,
) {
  if (spaceId) return eq(bunnyArtifactLibrary.spaceId, spaceId);
  if (activeList) {
    return activeList.length > 0
      ? or(
          isNull(bunnyArtifactLibrary.spaceId),
          inArray(bunnyArtifactLibrary.spaceId, [...activeList]),
        )
      : isNull(bunnyArtifactLibrary.spaceId);
  }
  return undefined;
}

/**
 * The files the user imported into active spaces, read from the Bunny store in the catalog's order.
 * Soft-deleted spaces keep their `space_id` in storage, so filtering to `activeSpaceIds` hides
 * their imports across both space-scoped and global catalog queries while keeping legacy unowned
 * (`space_id IS NULL`) rows readable in global listings.
 */
export function createImportedArtifacts(
  bunny: BunnyDb,
  activeSpaceIds?: ReadonlySet<string>,
): ImportedArtifacts {
  const table = bunnyArtifactLibrary;
  const activeList = activeSpaceIds ? [...activeSpaceIds] : undefined;
  const isVisibleSpace = (id: string | null | undefined): boolean =>
    Boolean(id && (!activeSpaceIds || activeSpaceIds.has(id)));
  return {
    page: ({ spaceId, before, limit }) => {
      if (spaceId && activeSpaceIds && !activeSpaceIds.has(spaceId)) return [];
      return bunny
        .select()
        .from(table)
        .where(
          and(
            spaceScopeCondition(spaceId, activeList),
            before
              ? or(
                  lt(table.importedAtMs, before.time),
                  and(
                    eq(table.importedAtMs, before.time),
                    before.session === '' ? lt(table.assetKey, before.key) : undefined,
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(table.importedAtMs), desc(table.assetKey))
        .limit(limit + 1)
        .all()
        .filter((row) => (spaceId ? true : row.spaceId === null || isVisibleSpace(row.spaceId)))
        .map(catalogRow);
    },
    find: (assetKey) => {
      const row = bunny.select().from(table).where(eq(table.assetKey, assetKey)).get();
      if (!row) return undefined;
      if (row.spaceId && activeSpaceIds && !activeSpaceIds.has(row.spaceId)) return undefined;
      return catalogRow(row);
    },
    countsBySpace: () => {
      if (activeList && activeList.length === 0) return [];
      return bunny
        .select({ spaceId: table.spaceId, count: count() })
        .from(table)
        .where(activeList ? inArray(table.spaceId, activeList) : undefined)
        .groupBy(table.spaceId)
        .all();
    },
  };
}

export async function executeImportSpaceFile(input: {
  readonly bunnyDb: BunnyDb;
  readonly spaceId: string;
  readonly input: {
    readonly name: string;
    readonly contentBase64: string;
    readonly spaceId?: string;
  };
  readonly actor: BunnySpaceLedgerActor;
  readonly nowMs: number;
  readonly requireSpace: (spaceId: string) => void;
  readonly directoryOf: (spaceId: string) => string;
  readonly resolveArtifact: (artifactId: string) => ArtifactCatalogRow;
  readonly emitChanged: (entry: SpaceLedgerEntry) => void;
}) {
  const { name, data, category } = importContents(input.input);
  input.requireSpace(input.spaceId);
  const assetKey = randomUUID();
  const spaceDir = input.directoryOf(input.spaceId);
  const importsDir = resolveSpaceImportsDir(spaceDir);
  const workspaceDir = path.join(spaceDir, SPACE_ARTIFACTS_DIR, importsDir);
  const id = artifactId('', assetKey);
  await mkdir(workspaceDir, { recursive: true });
  const written = await writeUnderFreeName(workspaceDir, name, data);
  let ledgerEntry: SpaceLedgerEntry | undefined;
  try {
    input.bunnyDb.transaction((tx) => {
      input.bunnyDb
        .insert(bunnyArtifactLibrary)
        .values({
          id,
          assetKey,
          name: written.name,
          path: written.filePath,
          category,
          workspaceDir,
          spaceId: input.spaceId,
          importedAtMs: input.nowMs,
          updatedAtMs: input.nowMs,
        })
        .run();
      ledgerEntry = appendSpaceLedger(tx, {
        spaceId: input.spaceId,
        action: 'artifact.imported',
        actor: input.actor,
        payload: { artifactId: id, name: written.name, category },
        createdAtMs: input.nowMs,
      }).entry;
    });
  } catch (error) {
    await rm(written.filePath, { force: true });
    throw error;
  }
  if (ledgerEntry) input.emitChanged(ledgerEntry);
  return { artifact: await artifactView(input.resolveArtifact(id)) };
}
