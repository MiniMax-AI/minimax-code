import { eq, inArray } from 'drizzle-orm';

import type { BunnyDb, BunnyTx } from '../../../../infra/db/bunny-store.js';
import {
  bunnyArtifactLibrary,
  bunnySpaceLedger,
  bunnySpaces,
  bunnySpaceSessions,
} from '../../../../infra/db/schema/bunny-store.js';
import {
  deleteSpaceBriefDigestedSeq,
  deleteSpaceContextActivityAt,
} from './atomic-ops/space-ledger.js';

/** Rows per insert statement, well below SQLite's bound-variable limit. */
const CHUNK = 100;

type ImportRow = typeof bunnyArtifactLibrary.$inferSelect;

/**
 * The library's part of resetting the coordinator's work, all in the Bunny store: spaces,
 * their Session links and the imported files. Every write joins the caller's Bunny-store
 * transaction.
 */
export interface LibraryReset {
  /** Every space row as stored. */
  spaces(): { id: string; name: string }[];
  /** Session links, of one space or of all. */
  links(spaceId?: string): { sessionId: string; spaceId: string }[];
  /** Imported files that belong to these spaces. */
  imports(spaceIds: readonly string[]): ImportRow[];
  /** Removes every space and Session link, and the imported files of `spaceIds`. */
  clear(tx: BunnyTx, spaceIds: readonly string[]): void;
  /** Puts back imported files a backup recorded; a row with the same key that exists now is kept. */
  restoreImports(tx: BunnyTx, rows: readonly ImportRow[] | undefined): void;
  /**
   * Removes one space with its Session links, or every space when `spaceId` is absent. The
   * imported files keep their rows and fall back to no space.
   */
  detach(tx: BunnyTx, spaceId?: string): void;
}

export function createLibraryReset(bunny: BunnyDb): LibraryReset {
  return {
    spaces: () =>
      bunny
        .select()
        .from(bunnySpaces)
        .all()
        .map((space) => ({ id: space.id, name: space.name })),
    links: (spaceId) =>
      bunny
        .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
        .from(bunnySpaceSessions)
        .where(spaceId === undefined ? undefined : eq(bunnySpaceSessions.spaceId, spaceId))
        .all(),
    imports: (spaceIds) =>
      bunny
        .select()
        .from(bunnyArtifactLibrary)
        .where(inArray(bunnyArtifactLibrary.spaceId, [...spaceIds]))
        .all(),
    clear: (tx, spaceIds) => {
      deleteSpaceBriefDigestedSeq(tx);
      deleteSpaceContextActivityAt(tx);
      tx.delete(bunnySpaceLedger).run();
      tx.delete(bunnySpaceSessions).run();
      tx.delete(bunnySpaces).run();
      tx.delete(bunnyArtifactLibrary)
        .where(inArray(bunnyArtifactLibrary.spaceId, [...spaceIds]))
        .run();
    },
    restoreImports: (tx, rows = []) => {
      for (let start = 0; start < rows.length; start += CHUNK)
        tx.insert(bunnyArtifactLibrary)
          .values(rows.slice(start, start + CHUNK))
          .onConflictDoNothing()
          .run();
    },
    detach: (tx, spaceId) => {
      if (spaceId === undefined) {
        deleteSpaceBriefDigestedSeq(tx);
        deleteSpaceContextActivityAt(tx);
        tx.delete(bunnySpaceLedger).run();
        tx.delete(bunnySpaceSessions).run();
        tx.delete(bunnySpaces).run();
        tx.update(bunnyArtifactLibrary).set({ spaceId: null }).run();
        return;
      }
      deleteSpaceBriefDigestedSeq(tx, spaceId);
      deleteSpaceContextActivityAt(tx, spaceId);
      tx.delete(bunnySpaceLedger).where(eq(bunnySpaceLedger.spaceId, spaceId)).run();
      tx.delete(bunnySpaceSessions).where(eq(bunnySpaceSessions.spaceId, spaceId)).run();
      tx.delete(bunnySpaces).where(eq(bunnySpaces.id, spaceId)).run();
      tx.update(bunnyArtifactLibrary)
        .set({ spaceId: null })
        .where(eq(bunnyArtifactLibrary.spaceId, spaceId))
        .run();
    },
  };
}
