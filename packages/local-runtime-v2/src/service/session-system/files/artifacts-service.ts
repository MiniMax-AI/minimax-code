import { setImmediate } from 'node:timers/promises';
import type { AppDb } from '../../../infra/db/client.js';
import {
  pendingArtifactSessions,
  queryArtifactCatalog,
  queryMessageDeliveries,
  type ArtifactCatalogRow,
  type CatalogVisibility,
} from './repo/artifact-catalog.js';
import type { SessionFilesService } from './service.js';

import { ArtifactCatalogError } from './library/errors.js';
import type { ArtifactLibraryService } from './library/service.js';
import { artifactView } from './library/paths.js';
import { ArtifactRoles } from './artifact-roles.js';

export { ArtifactCatalogError } from './library/errors.js';
interface ArtifactListInput {
  limit?: number;
  cursor?: string;
  retryIndex?: boolean;
  spaceId?: string;
  /** Lists what one Session delivered, across spaces; see {@link ArtifactQuery.sessionId}. */
  sessionId?: string;
}
function parseLimit(value?: number): number {
  if (value === undefined) return 50;
  if (Number.isInteger(value) && value >= 1 && value <= 200) return value;
  throw new ArtifactCatalogError('Invalid artifact limit');
}
function parseInput(input: ArtifactListInput) {
  // Without a Session filter the scope keeps its earlier shape, so issued cursors stay valid.
  const scope = JSON.stringify(
    input.sessionId ? [input.spaceId ?? '', input.sessionId] : [input.spaceId ?? ''],
  );
  return {
    spaceId: input.spaceId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    scope,
    limit: parseLimit(input.limit),
    before: decodeCursor(input.cursor, scope),
  };
}
export class SessionArtifactsService {
  private indexing?: Promise<void>;
  private readonly targetedIndexing = new Set<Promise<void>>();
  private readonly failedSessions = new Set<string>();
  private closed = false;
  /** Roles of Bunny's deliveries; the Bunny composition binds their reader. */
  readonly roles = new ArtifactRoles();
  constructor(
    private readonly db: AppDb,
    private readonly files: Pick<SessionFilesService, 'ensureSessionFilesReady'>,
    readonly library: ArtifactLibraryService,
  ) {}
  private views(rows: readonly ArtifactCatalogRow[]) {
    const role = this.roles.resolver();
    return Promise.all(
      rows.map(async (row) =>
        artifactView(row, row.sessionId ? await role(row.sessionId, row) : undefined),
      ),
    );
  }
  private async queryPage(
    facts: ReturnType<ArtifactLibraryService['catalogFacts']>,
    query: ReturnType<typeof parseInput>,
  ) {
    const { scope, limit } = query;
    const result = queryArtifactCatalog(this.db, facts, query);
    const hasMore = result.length > limit;
    const rows = result.slice(0, limit);
    const artifacts = await this.views(rows);
    const last = rows.at(-1);
    return {
      artifacts,
      hasMore,
      ...(hasMore && last ? { nextCursor: encodeCursor(scope, last) } : {}),
    };
  }
  async listForMessages(sessionId: string, messageIds: readonly string[]) {
    if (this.closed) throw new ArtifactCatalogError('Artifact catalog is closed');
    return this.views(
      queryMessageDeliveries(this.db, this.library.catalogFacts(), sessionId, messageIds),
    );
  }
  async list(input: ArtifactListInput) {
    if (this.closed) throw new ArtifactCatalogError('Artifact catalog is closed');
    const query = parseInput(input);
    if (input.retryIndex && !this.indexing) this.failedSessions.clear();
    const facts = this.library.catalogFacts();
    this.startIndexing(facts);
    const indexing = Boolean(this.indexing);
    const page = await this.queryPage(facts, query);
    return {
      ...page,
      ...this.library.summary(),
      indexing,
      indexErrorCount: this.failedSessions.size,
    };
  }
  async listSpace(input: { spaceId: string; limit?: number; cursor?: string }) {
    if (this.closed) throw new ArtifactCatalogError('Artifact catalog is closed');
    const query = parseInput(input);
    const facts = this.library.catalogFacts();
    this.startIndexing(facts);
    const pending = pendingArtifactSessions(this.db, facts, {
      facts,
      spaceId: input.spaceId,
    });
    const indexingSessionIds: string[] = [];
    const failedSessionIds: string[] = [];
    for (const id of pending) {
      if (this.failedSessions.has(id)) failedSessionIds.push(id);
      else indexingSessionIds.push(id);
    }
    const page = await this.queryPage(facts, query);
    return {
      ...page,
      indexing: indexingSessionIds.length > 0,
      indexErrorCount: failedSessionIds.length,
      indexingSessionIds,
      failedSessionIds,
    };
  }
  async waitForIndexing(sessionIds?: readonly string[]): Promise<void> {
    if (this.closed) throw new ArtifactCatalogError('Artifact catalog is closed');
    if (sessionIds === undefined) {
      await this.indexing;
    } else if (sessionIds.length > 0) {
      const run = this.indexSessionBatch(sessionIds);
      this.targetedIndexing.add(run);
      try {
        await run;
      } finally {
        this.targetedIndexing.delete(run);
      }
    }
    if (this.closed) throw new ArtifactCatalogError('Artifact catalog is closed');
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([this.indexing, ...this.targetedIndexing]);
  }
  private startIndexing(visibility: CatalogVisibility = this.library.catalogVisibility()): void {
    if (this.indexing) return;
    const pending = new Set(pendingArtifactSessions(this.db, visibility));
    for (const id of this.failedSessions) {
      if (!pending.has(id)) this.failedSessions.delete(id);
    }
    const ids = [...pending].filter((id) => !this.failedSessions.has(id));
    if (ids.length === 0) return;
    this.indexing = this.runBackgroundIndexing(ids);
  }
  private async runBackgroundIndexing(ids: readonly string[]): Promise<void> {
    try {
      await this.indexSessionBatch(ids);
    } finally {
      this.indexing = undefined;
    }
  }
  private async indexSessionBatch(sessionIds: Iterable<string>): Promise<void> {
    for (const id of new Set(sessionIds)) {
      await setImmediate();
      if (this.closed) return;
      if (this.failedSessions.has(id)) continue;
      try {
        await this.files.ensureSessionFilesReady(id);
      } catch {
        this.failedSessions.add(id);
      }
    }
  }
}
function encodeCursor(scope: string, last: ArtifactCatalogRow): string {
  return Buffer.from(
    JSON.stringify({
      scope,
      time: last.deliveredAtMs,
      session: last.sessionId,
      key: last.assetKey,
      index: last.assetIndex,
    }),
  ).toString('base64url');
}
function decodeCursor(
  cursor: string | undefined,
  scope: string,
): { time: number; session: string; key: string; index?: number } | undefined {
  if (!cursor) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (isArtifactCursor(value, scope))
      return {
        time: value.time,
        session: value.session,
        key: value.key,
        // Cursors issued before declaration order carry no index.
        ...(value.index === undefined ? {} : { index: value.index }),
      };
  } catch {
    /* Invalid cursors never restart pagination silently. */
  }
  throw new ArtifactCatalogError('Invalid artifact cursor');
}
function isArtifactCursor(
  value: unknown,
  scope: string,
): value is { time: number; session: string; key: string; index?: number } {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    row.scope === scope &&
    (row.index === undefined || Number.isSafeInteger(row.index)) &&
    Number.isSafeInteger(row.time) &&
    typeof row.session === 'string' &&
    typeof row.key === 'string' &&
    row.key.length > 0
  );
}
