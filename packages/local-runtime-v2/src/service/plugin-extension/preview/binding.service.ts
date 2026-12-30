import { and, eq } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import { extensionPreviewBindings } from '../../../infra/db/schema/plugin.js';

export interface PreviewBinding {
  readonly sessionId: string;
  readonly pluginId: string;
  /** Candidate digest the last activation or reload bound. */
  readonly boundDigest: string;
  readonly updatedAtMs: number;
}

type Row = typeof extensionPreviewBindings.$inferSelect;

/**
 * The session preview record: per `(session, plugin)`, the candidate the session's preview last
 * bound. A record means the session previews the plugin (restored on resume); a record whose
 * `boundDigest` is the installed version was installed, so the installed tier merges its store
 * overlay, withdraws the preview and deletes the record. Whether the Agent may preview at all is an `extension` /
 * `preview` permission rule, not a record here. SQLite is the authority; the map only saves reads.
 */
export class PreviewBindingService {
  private readonly cache = new Map<string, PreviewBinding | null>();

  constructor(
    private readonly db: AppDb,
    private readonly nowMs: () => number = Date.now,
  ) {}

  find(sessionId: string, pluginId: string): PreviewBinding | undefined {
    const key = cacheKey(sessionId, pluginId);
    if (this.cache.has(key)) return this.cache.get(key) ?? undefined;
    return this.reload(sessionId, pluginId);
  }

  /** Binds the candidate the session's preview of the plugin activates next. */
  bind(sessionId: string, pluginId: string, digest: string): PreviewBinding {
    const now = this.nowMs();
    this.db
      .insert(extensionPreviewBindings)
      .values({
        sessionId,
        pluginId,
        boundDigest: digest,
        updatedAtMs: now,
      })
      .onConflictDoUpdate({
        target: [extensionPreviewBindings.sessionId, extensionPreviewBindings.pluginId],
        set: { boundDigest: digest, updatedAtMs: now },
      })
      .run();
    return this.reload(sessionId, pluginId) as PreviewBinding;
  }

  unbind(sessionId: string, pluginId: string): void {
    this.db.delete(extensionPreviewBindings).where(this.key(sessionId, pluginId)).run();
    this.cache.set(cacheKey(sessionId, pluginId), null);
  }

  list(): readonly PreviewBinding[] {
    return this.db.select().from(extensionPreviewBindings).all().map(toBinding);
  }

  deleteSession(sessionId: string): void {
    this.db
      .delete(extensionPreviewBindings)
      .where(eq(extensionPreviewBindings.sessionId, sessionId))
      .run();
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${sessionId}\u0000`)) this.cache.delete(key);
    }
  }

  private reload(sessionId: string, pluginId: string): PreviewBinding | undefined {
    const row = this.db
      .select()
      .from(extensionPreviewBindings)
      .where(this.key(sessionId, pluginId))
      .get();
    const binding = row ? toBinding(row) : undefined;
    this.cache.set(cacheKey(sessionId, pluginId), binding ?? null);
    return binding;
  }

  private key(sessionId: string, pluginId: string) {
    return and(
      eq(extensionPreviewBindings.sessionId, sessionId),
      eq(extensionPreviewBindings.pluginId, pluginId),
    );
  }
}

function cacheKey(sessionId: string, pluginId: string): string {
  return `${sessionId}\u0000${pluginId}`;
}

function toBinding(row: Row): PreviewBinding {
  return {
    sessionId: row.sessionId,
    pluginId: row.pluginId,
    boundDigest: row.boundDigest,
    updatedAtMs: row.updatedAtMs,
  };
}
