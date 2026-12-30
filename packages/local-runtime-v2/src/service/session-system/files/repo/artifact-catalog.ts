import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  ne,
  notExists,
  exists,
  or,
  sql,
} from 'drizzle-orm';
import type { AppDb } from '../../../../infra/db/client.js';
import { SESSION_ASSET_INDEX_VERSION } from '../index-policy.js';
import {
  messageRows,
  newerSessionAssets,
  sessionAssetIndexState,
  sessionAssets,
} from '../../../../infra/db/schema/messages.js';
import { sessions, sessionSideChats } from '../../../../infra/db/schema/sessions.js';
import { assignedByBunnyCondition } from '../../assignment-tasks/repo/assigned-by-bunny.js';

export const ARTIFACT_EXTENSIONS = {
  document: ['md', 'txt', 'pdf', 'doc', 'docx', 'ppt', 'pptx', 'rtf'],
  webpage: ['html', 'htm'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'],
  spreadsheet: ['csv', 'tsv', 'xls', 'xlsx'],
} as const;
export type ArtifactCategory = keyof typeof ARTIFACT_EXTENSIONS | 'other';
export interface ArtifactQuery {
  limit: number;
  spaceId?: string;
  /**
   * Narrows the page to one Session's deliveries. Imported files belong to no
   * Session, so a session-scoped page lists deliveries only.
   */
  sessionId?: string;
  /**
   * Where the previous page ended. `index` is the declaration position inside its message;
   * cursors issued before it existed carry none and keep the old key order inside one time.
   */
  before?: { time: number; session: string; key: string; index?: number };
}
const localPath = sql<string>`replace(${sessionAssets.path}, char(92), '/')`;
const name = sql<string>`coalesce(nullif(trim(${sessionAssets.name}), ''), substr(${localPath}, length(rtrim(${localPath}, replace(${localPath}, '/', ''))) + 1))`;
const category = sql<ArtifactCategory>`case ${sql.join(
  Object.entries(ARTIFACT_EXTENSIONS).map(
    ([kind, extensions]) =>
      sql`when ${or(...extensions.map((ext) => sql`lower(${sessionAssets.path}) like ${`%.${ext}`}`))} then ${kind}`,
  ),
  sql` `,
)} else 'other' end`;
/**
 * Sessions whose task Bunny assigned. Tasks live in the Bunny store, a different SQLite file, so
 * callers read the ids there and hand them over, like {@link SpaceLinks}.
 */
type BunnyAssignedSessions = readonly string[];
/**
 * Agents whose root conversation delivers into the library: those roots stay listed although
 * hidden, and their files count as external delivery. The library's owner registers them.
 */
export type LibraryRootAgents = readonly string[];
/** Which sessions the catalog lists; both lists are handed over by the library's caller. */
export interface CatalogVisibility {
  readonly assigned: BunnyAssignedSessions;
  readonly rootAgents: LibraryRootAgents;
  /** Dispatched task sessions belonging to soft-deleted spaces (excluded even when visible). */
  readonly excludedSessions?: readonly string[];
}
function libraryRootAgentCondition(rootAgents: LibraryRootAgents) {
  return sql`${sessions.agentName} in (select value from json_each(${JSON.stringify(rootAgents)}))`;
}
function visibleSessions(db: AppDb, { assigned, rootAgents, excludedSessions }: CatalogVisibility) {
  return and(
    eq(sessions.columnarVersion, 3),
    sql`coalesce(${sessions.purpose}, '') <> 'bunny-initialized'`,
    excludedSessions && excludedSessions.length > 0
      ? sql`${sessions.sessionId} not in (select value from json_each(${JSON.stringify(excludedSessions)}))`
      : undefined,
    or(
      ne(sessions.visibility, 'hidden'),
      assignedByBunnyCondition(assigned),
      and(
        libraryRootAgentCondition(rootAgents),
        eq(sessions.sessionType, 'root'),
        eq(sessions.runtime, 'pi-agent'),
      ),
    ),
    inArray(sessions.sessionKind, ['conversation', 'task', 'cron']),
    notExists(
      db
        .select({ id: sessionSideChats.sideSessionId })
        .from(sessionSideChats)
        .where(eq(sessionSideChats.sideSessionId, sessions.sessionId)),
    ),
  );
}
function latestAssets(db: AppDb, visibility: CatalogVisibility) {
  return and(
    visibleSessions(db, visibility),
    notExists(
      db
        .select({ id: newerSessionAssets.id })
        .from(newerSessionAssets)
        .where(
          and(
            eq(newerSessionAssets.sessionId, sessionAssets.sessionId),
            eq(newerSessionAssets.assetKey, sessionAssets.assetKey),
            or(
              gt(newerSessionAssets.messageCreatedAtMs, sessionAssets.messageCreatedAtMs),
              and(
                eq(newerSessionAssets.messageCreatedAtMs, sessionAssets.messageCreatedAtMs),
                gt(newerSessionAssets.id, sessionAssets.id),
              ),
            ),
          ),
        ),
    ),
  );
}
/**
 * Session → space links. They live in the Bunny store, a different SQLite file, so callers read
 * them there and hand them over; the catalog query matches them with `json_each` instead of a
 * join. No transaction spans both databases.
 */
type SpaceLinks = ReadonlyMap<string, string>;

/** One catalog entry: a session delivery or a file the user imported into a space. */
export interface ArtifactCatalogRow {
  readonly assetKey: string;
  readonly name: string;
  readonly category: ArtifactCategory;
  readonly path: string;
  /** Empty for an imported file, which belongs to no session. */
  readonly sessionId: string;
  readonly sessionTitle: string | null;
  readonly sessionArchived: number;
  readonly workspaceDir: string | null;
  readonly messageId: string;
  readonly deliveredAtMs: number;
  readonly spaceId: string | null;
  readonly updatedAtMs: number;
  readonly origin: string;
  readonly sourceAvailable: number;
  readonly externalDelivery: number;
  /** Position in its message's declarations; 0 for an imported file. */
  readonly assetIndex: number;
  /** The delivered item as indexed, with its declared role; null for an imported file. */
  readonly dataJson: string | null;
}

/**
 * Files the user imported into a space. They live in the Bunny store, so the library reads them
 * there; the catalog orders them with the session deliveries it reads here.
 */
export interface ImportedArtifacts {
  /** A page in catalog order (newest first, then asset key), at most `limit + 1` rows. */
  page(input: ArtifactQuery): readonly ArtifactCatalogRow[];
  find(assetKey: string): ArtifactCatalogRow | undefined;
  countsBySpace(): readonly { readonly spaceId: string | null; readonly count: number }[];
}

/** What catalog queries need from the Bunny store, read there before each query. */
export interface BunnyCatalogFacts extends CatalogVisibility {
  readonly links: SpaceLinks;
  readonly imports: ImportedArtifacts;
  /**
   * The space the library's own root chats deliver into, which are never linked to one: the
   * space older versions created as Bunny's default, while it still exists. Absent otherwise.
   */
  readonly rootSpaceId?: string;
}

function linksJson(links: SpaceLinks): string {
  return JSON.stringify(Object.fromEntries(links));
}

/**
 * Which deliveries a query reads. It only narrows the sessions scanned; callers still filter the
 * derived columns, so a scope never changes the result, only how much the query reads.
 */
interface DeliveryScope {
  readonly spaceId?: string;
  readonly sessionId?: string;
}

/**
 * Sessions whose deliveries can land in `spaceId`, or undefined when every session can. Only the
 * root space also takes the library's own unlinked root chats; any other space takes exactly the
 * sessions linked to it.
 */
function spaceSessions(
  links: SpaceLinks,
  rootSpaceId: string | undefined,
  spaceId: string,
): string[] | undefined {
  if (spaceId === rootSpaceId) return undefined;
  return [...links].filter(([, linked]) => linked === spaceId).map(([sessionId]) => sessionId);
}

function deliveryScopeCondition({ links, rootSpaceId }: BunnyCatalogFacts, scope: DeliveryScope) {
  const inSpace = scope.spaceId ? spaceSessions(links, rootSpaceId, scope.spaceId) : undefined;
  return and(
    scope.sessionId ? eq(sessionAssets.sessionId, scope.sessionId) : undefined,
    inSpace
      ? sql`${sessionAssets.sessionId} in (select value from json_each(${JSON.stringify(inSpace)}))`
      : undefined,
  );
}

/** Whether a session is one of the library's own root chats, which deliver to `rootSpaceId`. */
function libraryRootCondition(rootAgents: LibraryRootAgents) {
  return and(
    libraryRootAgentCondition(rootAgents),
    eq(sessions.sessionType, 'root'),
    eq(sessions.runtime, 'pi-agent'),
  );
}

/** Session deliveries, the latest occurrence of each asset of each listed session. */
function sessionDeliveries(db: AppDb, facts: BunnyCatalogFacts, scope: DeliveryScope = {}) {
  const { links, rootSpaceId, ...visibility } = facts;
  const linked = sql<
    string | null
  >`(select value from json_each(${linksJson(links)}) where key = ${sessionAssets.sessionId})`;
  // The library's own root chats are never linked to a space: their deliveries go to
  // `rootSpaceId` when there is one, else to none.
  const linkedSpace =
    rootSpaceId === undefined
      ? linked
      : sql<string | null>`coalesce(${linked}, case when ${libraryRootCondition(
          visibility.rootAgents,
        )} then ${rootSpaceId} end)`;
  const source = db
    .select({
      assetKey: sessionAssets.assetKey,
      name: name.as('name'),
      category: category.as('category'),
      path: sessionAssets.path,
      sessionId: sessionAssets.sessionId,
      sessionTitle: sessions.title,
      sessionArchived: sessions.archived,
      workspaceDir: sessions.workspaceDir,
      messageId: sessionAssets.messageId,
      assetIndex: sessionAssets.assetIndex,
      dataJson: sessionAssets.dataJson,
      deliveredAtMs: sessionAssets.messageCreatedAtMs,
      spaceId: linkedSpace.as('space_id'),
      updatedAtMs: sql<number>`${sessionAssets.messageCreatedAtMs}`.as('updated_at_ms'),
      origin: sql<string>`'session'`.as('origin'),
      sourceAvailable: sql<number>`1`.as('source_available'),
      externalDelivery:
        sql<number>`case when ${libraryRootAgentCondition(visibility.rootAgents)} and ${sessions.sessionType} = 'root' or ${assignedByBunnyCondition(visibility.assigned)} then 1 else 0 end`.as(
          'external_delivery',
        ),
    })
    .from(sessionAssets)
    .innerJoin(sessions, eq(sessions.sessionId, sessionAssets.sessionId))
    .where(and(deliveryScopeCondition(facts, scope), latestAssets(db, visibility)));
  return source.as('catalog');
}

export function queryMessageDeliveries(
  db: AppDb,
  facts: BunnyCatalogFacts,
  sessionId: string,
  messageIds: readonly string[],
): ArtifactCatalogRow[] {
  const catalog = sessionDeliveries(db, facts, { sessionId });
  return db
    .select()
    .from(catalog)
    .where(
      sql`${catalog.messageId} in (select value from json_each(${JSON.stringify(messageIds)}))`,
    )
    .all();
}

/** An imported file has no session: its ID pairs an empty session ID with its asset key. */
export function findArtifactCatalogRow(
  db: AppDb,
  facts: BunnyCatalogFacts,
  sessionId: string,
  assetKey: string,
): ArtifactCatalogRow | undefined {
  if (sessionId === '') return facts.imports.find(assetKey);
  const catalog = sessionDeliveries(db, facts, { sessionId });
  return db
    .select()
    .from(catalog)
    .where(and(eq(catalog.sessionId, sessionId), eq(catalog.assetKey, assetKey)))
    .get();
}
/**
 * One page, newest first: delivery time, then session ID, both descending, then the order the
 * message declared its files in, then asset key descending. The
 * session deliveries and the imported files are each read in that order and merged; an imported
 * file's empty session ID puts it after the deliveries of the same time.
 */
export function queryArtifactCatalog(
  db: AppDb,
  facts: BunnyCatalogFacts,
  input: ArtifactQuery,
): ArtifactCatalogRow[] {
  const catalog = sessionDeliveries(db, facts, input);
  const deliveries = querySessionDeliveries(db, catalog, input);
  // An imported file belongs to no Session, so a session-scoped page lists deliveries only.
  const imports = input.sessionId ? [] : facts.imports.page(input);
  return mergeCatalogPage(deliveries, imports, input.limit);
}

/** Deliveries of the queried scope, in catalog order, at most `limit + 1` rows. */
function querySessionDeliveries(
  db: AppDb,
  catalog: ReturnType<typeof sessionDeliveries>,
  input: ArtifactQuery,
): ArtifactCatalogRow[] {
  const before = input.before;
  return db
    .select()
    .from(catalog)
    .where(
      and(
        input.spaceId ? eq(catalog.spaceId, input.spaceId) : undefined,
        input.sessionId ? eq(catalog.sessionId, input.sessionId) : undefined,
        before
          ? or(
              lt(catalog.deliveredAtMs, before.time),
              and(
                eq(catalog.deliveredAtMs, before.time),
                or(
                  lt(catalog.sessionId, before.session),
                  and(eq(catalog.sessionId, before.session), afterInSession(catalog, before)),
                ),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(
      desc(catalog.deliveredAtMs),
      desc(catalog.sessionId),
      asc(catalog.assetIndex),
      desc(catalog.assetKey),
    )
    .limit(input.limit + 1)
    .all();
}

/** Rows of the cursor's session and time that come after it in declaration order. */
function afterInSession(
  catalog: ReturnType<typeof sessionDeliveries>,
  before: NonNullable<ArtifactQuery['before']>,
) {
  if (before.index === undefined) return lt(catalog.assetKey, before.key);
  return or(
    gt(catalog.assetIndex, before.index),
    and(eq(catalog.assetIndex, before.index), lt(catalog.assetKey, before.key)),
  );
}

/** Interleaves two ordered runs into one page; equal times put the delivery first. */
function mergeCatalogPage(
  deliveries: readonly ArtifactCatalogRow[],
  imports: readonly ArtifactCatalogRow[],
  limit: number,
): ArtifactCatalogRow[] {
  const page: ArtifactCatalogRow[] = [];
  let delivery = 0;
  let imported = 0;
  while (page.length < limit + 1) {
    const next = deliveries[delivery];
    const file = imports[imported];
    if (!next && !file) break;
    if (next && (!file || next.deliveredAtMs >= file.deliveredAtMs)) {
      page.push(next);
      delivery += 1;
    } else if (file) {
      page.push(file);
      imported += 1;
    }
  }
  return page;
}

/**
 * Delivery counts per space. Counted per session and mapped to spaces here, the same mapping
 * {@link sessionDeliveries} derives per row, so the query never matches the links per asset.
 */
export function spaceArtifactCounts(
  db: AppDb,
  facts: BunnyCatalogFacts,
): { spaceId: string | null; count: number }[] {
  const { links, rootSpaceId, ...visibility } = facts;
  const counts = new Map<string | null, number>();
  const add = (row: { readonly spaceId: string | null; readonly count: number }) =>
    counts.set(row.spaceId, (counts.get(row.spaceId) ?? 0) + row.count);
  db.select({
    sessionId: sessionAssets.sessionId,
    libraryRoot: sql<number>`max(case when ${libraryRootCondition(visibility.rootAgents)} then 1 else 0 end)`,
    count: count(),
  })
    .from(sessionAssets)
    .innerJoin(sessions, eq(sessions.sessionId, sessionAssets.sessionId))
    .where(latestAssets(db, visibility))
    .groupBy(sessionAssets.sessionId)
    .all()
    .forEach((row) =>
      add({
        spaceId:
          links.get(row.sessionId) ??
          (rootSpaceId !== undefined && row.libraryRoot ? rootSpaceId : null),
        count: row.count,
      }),
    );
  facts.imports.countsBySpace().forEach(add);
  return [...counts].map(([spaceId, total]) => ({ spaceId, count: total }));
}
/**
 * Source chats of a space: the sessions of its artifacts, plus the sessions linked to it in the
 * Bunny store (`linked`). A linked session that is gone or hidden stays listed as unavailable.
 */
export function spaceSourceSessions(
  db: AppDb,
  spaceId: string,
  input: BunnyCatalogFacts & { readonly linked: readonly string[] },
) {
  const assignedSet = new Set(input.assigned);
  const ordinaryLinked = input.linked.filter((id) => !assignedSet.has(id));
  const catalog = sessionDeliveries(db, input, { spaceId });
  const sources = db
    .select({
      id: catalog.sessionId,
      title: catalog.sessionTitle,
      workspaceDir: catalog.workspaceDir,
      available: catalog.sourceAvailable,
    })
    .from(catalog)
    .where(and(eq(catalog.spaceId, spaceId), ne(catalog.sessionId, '')))
    .groupBy(catalog.sessionId)
    .all()
    .filter((row) => !assignedSet.has(row.id));
  const found = new Map(
    (ordinaryLinked.length === 0
      ? []
      : db
          .select({
            id: sessions.sessionId,
            title: sessions.title,
            workspaceDir: sessions.workspaceDir,
          })
          .from(sessions)
          .where(
            and(
              sql`${sessions.sessionId} in (select value from json_each(${JSON.stringify(ordinaryLinked)}))`,
              visibleSessions(db, input),
            ),
          )
          .all()
    ).map((row) => [row.id, row]),
  );
  const linked = ordinaryLinked.map((id) => {
    const row = found.get(id);
    return {
      id,
      title: row?.title ?? null,
      workspaceDir: row?.workspaceDir ?? null,
      available: row ? id : null,
    };
  });
  return [
    ...new Map(
      [
        ...sources.map((row) => ({ ...row, available: Boolean(row.available) })),
        ...linked.map((row) => ({ ...row, available: Boolean(row.available) })),
      ].map((row) => [
        row.id,
        { ...row, title: row.title ?? '', workspaceDir: row.workspaceDir ?? '' },
      ]),
    ).values(),
  ];
}

function spacePendingSessionCondition(facts: BunnyCatalogFacts, spaceId: string) {
  const linkedToSpace: string[] = [];
  const linkedElsewhere: string[] = [];
  for (const [sessionId, linked] of facts.links) {
    if (linked === spaceId) linkedToSpace.push(sessionId);
    else linkedElsewhere.push(sessionId);
  }
  const inLinked =
    linkedToSpace.length > 0
      ? sql`${sessions.sessionId} in (select value from json_each(${JSON.stringify(linkedToSpace)}))`
      : undefined;
  if (facts.rootSpaceId !== spaceId) {
    return inLinked ?? sql`0`;
  }
  const unlinkedRoot = and(
    libraryRootCondition(facts.rootAgents),
    linkedElsewhere.length > 0
      ? sql`${sessions.sessionId} not in (select value from json_each(${JSON.stringify(linkedElsewhere)}))`
      : undefined,
  );
  return inLinked ? or(inLinked, unlinkedRoot) : unlinkedRoot;
}

export function pendingArtifactSessions(
  db: AppDb,
  visibility: CatalogVisibility,
  space?: { readonly facts: BunnyCatalogFacts; readonly spaceId: string },
): string[] {
  return db
    .select({ sessionId: sessions.sessionId })
    .from(sessions)
    .leftJoin(sessionAssetIndexState, eq(sessionAssetIndexState.sessionId, sessions.sessionId))
    .where(
      and(
        visibleSessions(db, visibility),
        space ? spacePendingSessionCondition(space.facts, space.spaceId) : undefined,
        or(
          isNull(sessionAssetIndexState.sessionId),
          ne(sessionAssetIndexState.status, 'ready'),
          ne(sessionAssetIndexState.indexVersion, SESSION_ASSET_INDEX_VERSION),
          exists(
            db
              .select({ id: messageRows.id })
              .from(messageRows)
              .where(
                and(
                  eq(messageRows.sessionId, sessions.sessionId),
                  gt(messageRows.id, sessionAssetIndexState.indexedThroughMessageRowId),
                ),
              )
              .limit(1),
          ),
        ),
      ),
    )
    .orderBy(desc(sessions.updatedAtMs))
    .all()
    .map((row) => row.sessionId);
}
