import { and, eq, isNull } from 'drizzle-orm';

import type { BunnyDb } from '../../../infra/db/bunny-store.js';
import { bunnySpaces, bunnySpaceSessions } from '../../../infra/db/schema/bunny-store.js';
import type { SearchSpaceLinks } from '../../session-system/index.js';

function isActiveSpace(db: BunnyDb, spaceId: string): boolean {
  return Boolean(
    db
      .select({ id: bunnySpaces.id })
      .from(bunnySpaces)
      .where(and(eq(bunnySpaces.id, spaceId), isNull(bunnySpaces.deletedAtMs)))
      .get(),
  );
}

/** The search index's Session -> active space links, read from the Bunny store's space links. */
export function createBunnyStoreSearchSpaceLinks(db: BunnyDb): SearchSpaceLinks {
  return {
    sessionSpace: (sessionId) => {
      const spaceId = db
        .select({ spaceId: bunnySpaceSessions.spaceId })
        .from(bunnySpaceSessions)
        .where(eq(bunnySpaceSessions.sessionId, sessionId))
        .get()?.spaceId;
      return spaceId && isActiveSpace(db, spaceId) ? spaceId : undefined;
    },
    spaceSessions: (spaceId) =>
      !isActiveSpace(db, spaceId)
        ? []
        : db
            .select({ sessionId: bunnySpaceSessions.sessionId })
            .from(bunnySpaceSessions)
            .where(eq(bunnySpaceSessions.spaceId, spaceId))
            .all()
            .map((row) => row.sessionId),
  };
}
