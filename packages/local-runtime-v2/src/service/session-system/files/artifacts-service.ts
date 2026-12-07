import { setImmediate } from 'node:timers/promises';
import type { AppDb } from '../../../infra/db/client.js';
import { pendingArtifactSessions, queryArtifactCatalog } from './repo/artifact-catalog.js';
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
  private readonly failedSessions = new Set<string>();
  private closed = false;
  /** Roles of Bunny's deliveries; the Bunny composition binds their reader. */
  readonly roles = new ArtifactRoles();
  constructor(
    private readonly db: AppDb,
    private readonly files: Pick<SessionFilesService, 'ensureSessionFilesReady'>,
    readonly library: ArtifactLibraryService,
  ) {}
  async list(input: ArtifactListInput) {
    if (this.closed) throw new ArtifactCatalogError('Artifact catalog is closed');
    const query = parseInput(input);
    if (input.retryIndex && !this.indexing) this.failedSessions.clear();
    this.startIndexing();
    const indexing = Boolean(this.indexing);
    const { scope, limit } = query;
    const result = queryArtifactCatalog(this.db, this.library.catalogFacts(), query);
    const hasMore = result.length > limit;
    const rows = result.slice(0, limit);
    const role = this.roles.resolver();
    const artifacts = await Promise.all(
      rows.map(async (row) =>
        artifactView(row, row.sessionId ? await role(row.sessionId, row) : undefined),
      ),
    );
    const last = rows.at(-1);
    return {
      artifacts,
      ...this.library.summary(),
      hasMore,
      ...(hasMore && last
        ? {
            nextCursor: Buffer.from(
              JSON.stringify({
                scope,
                time: last.deliveredAtMs,
                session: last.sessionId,
                key: last.assetKey,
                index: last.assetIndex,
              }),
            ).toString('base64url'),
          }
        : {}),
      indexing,
      indexErrorCount: this.failedSessions.size,
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.indexing;
  }
  private startIndexing(): void {
    if (this.indexing) return;
    const pending = new Set(pendingArtifactSessions(this.db, this.library.catalogVisibility()));
    for (const id of this.failedSessions) {
      if (!pending.has(id)) this.failedSessions.delete(id);
    }
    const ids = [...pending].filter((id) => !this.failedSessions.has(id));
    if (ids.length === 0) return;
    this.indexing = this.indexSessions(ids);
  }
  private async indexSessions(ids: string[]): Promise<void> {
    try {
      for (const id of ids) {
        await setImmediate();
        if (this.closed) return;
        try {
          await this.files.ensureSessionFilesReady(id);
        } catch {
          this.failedSessions.add(id);
        }
      }
    } finally {
      this.indexing = undefined;
    }
  }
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
