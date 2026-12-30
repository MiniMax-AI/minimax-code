import path from 'node:path';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  isNotNull,
  lt,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { DEFAULT_PROJECT_ORDER_INDEX, projects } from '../../../../infra/db/schema/projects.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
import { canonicalProjectWorkspaceDir } from '../../shared/workspace.js';
import { listedFirstValues } from '../../shared/project-list-position.js';
import { moveProjectInList } from './project-list-move.js';
import {
  recordProjectRemoval,
  restoreSessionAfterProjectRemoval,
} from '../../shared/project-removal.js';
import { eligible } from '../sidebar/predicate.js';
import { sessionAgentNamePredicate } from '../../sessions/repo/agent-name-predicate.js';
import { projectTaskRootPredicate } from '../../sessions/repo/filters.js';
import type {
  ProjectListOptions,
  ProjectMetadataUpdate,
  ProjectRecentOptions,
  ProjectRepository,
  ProjectRepositoryOptions,
  ProjectRecord,
} from './contract.js';
import {
  decodeProjectCursor,
  normalizeProjectLimit,
  projectPageFromRows,
  type CatalogProjectCursor,
  type ProjectPageKind,
  type RecentProjectCursor,
} from './pagination.js';

import {
  channelProjectPredicate,
  explicitWorkspaceProjectPredicate,
  projectActivityExpression,
  projectListActivityExpression,
} from './activity.js';

const projectSelection = {
  ...getTableColumns(projects),
  latestActivityAtMs: projectActivityExpression,
  sessionCount: sql<number>`${projects.sessionCount} +
    (SELECT COUNT(*) FROM ${sessions} WHERE ${channelProjectPredicate} AND ${sessions.parentSessionId} IS NULL)`,
};

export function createProjectRepository(options: ProjectRepositoryOptions): ProjectRepository {
  return new DrizzleProjectRepository(options);
}
class DrizzleProjectRepository implements ProjectRepository {
  constructor(private readonly options: ProjectRepositoryOptions) {}
  private async privateRoots(): Promise<readonly string[]> {
    return (await this.options.privateWorkspaceRoots?.())?.map((root) => path.resolve(root)) ?? [];
  }
  private async isPrivateDirectory(dir: string): Promise<boolean> {
    const resolved = path.resolve(dir);
    return (await this.privateRoots()).some(
      (root) => resolved === root || resolved.startsWith(root + path.sep),
    );
  }
  private async userProjectPredicate() {
    const roots = (await this.privateRoots()).map((root) => root.replaceAll('\\', '/'));
    if (roots.length === 0) return undefined;
    return and(
      ...roots.map(
        (root) =>
          sql`(${projects.workspaceDir} IS NULL OR (replace(${projects.workspaceDir}, char(92), '/') <> ${root} AND substr(replace(${projects.workspaceDir}, char(92), '/'), 1, ${root.length + 1}) <> ${`${root}/`}))`,
      ),
    );
  }
  async getById(projectId: number) {
    return decode(
      this.options.db
        .select(projectSelection)
        .from(projects)
        .where(eq(projects.projectId, projectId))
        .get(),
    );
  }
  async getSessionProjectId(sessionId: string) {
    return (
      this.options.db
        .select({ projectId: sessions.projectId })
        .from(sessions)
        .where(eq(sessions.sessionId, sessionId))
        .get()?.projectId ?? undefined
    );
  }
  /**
   * Reads the Project a directory keys, including one under a private workspace root.
   *
   * The private rule governs creation (`ensureByWorkspaceDir`) and the lists
   * (`userProjectPredicate`), not this read. A row that exists is the Project the sidebar
   * shows and offers 「移除项目」/「置顶」/改名 on, and those writes are keyed by directory:
   * pretending the row is absent sends them to the default Project instead of the named one.
   */
  async getByWorkspaceDir(workspaceDir: string) {
    const canonical = canonicalProjectWorkspaceDir(workspaceDir);
    return canonical
      ? decode(
          this.options.db
            .select(projectSelection)
            .from(projects)
            .where(eq(projects.workspaceDir, canonical))
            .get(),
        )
      : undefined;
  }
  async getDefault() {
    return decode(
      this.options.db
        .select(projectSelection)
        .from(projects)
        .where(eq(projects.projectKind, 'default'))
        .get(),
    );
  }
  async ensureByWorkspaceDir(workspaceDir: string, nowMs: number) {
    const canonical = canonicalProjectWorkspaceDir(workspaceDir);
    if (!canonical) return undefined;
    if (await this.isPrivateDirectory(canonical)) return this.ensureDefault(nowMs);
    this.options.db
      .insert(projects)
      .values({
        projectKind: 'workspace',
        workspaceDir: canonical,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      })
      .onConflictDoNothing()
      .run();
    return this.getByWorkspaceDir(canonical);
  }
  async ensureDefault(nowMs: number) {
    this.options.db
      .insert(projects)
      .values({
        projectKind: 'default',
        workspaceDir: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      })
      .onConflictDoNothing()
      .run();
    const value = await this.getDefault();
    if (!value) throw new Error('Default Project was not created');
    return value;
  }
  async listPage(options: ProjectListOptions) {
    const userProjects = await this.userProjectPredicate();
    const includeHiddenProjects =
      options.includeHiddenProjects === true || options.includeHidden === true;
    const kind: ProjectPageKind = includeHiddenProjects ? 'catalog-all' : 'catalog-visible';
    const cursor = decodeProjectCursor(options.cursor, kind);
    const limit = normalizeProjectLimit(options.limit);
    const counts = this.options.db
      .select({
        projectId: sessions.projectId,
        total: sql<number>`count(*)`.as('total'),
      })
      .from(sessions)
      .where(projectRootPredicate(options))
      .groupBy(sessions.projectId)
      .as('project_root_counts');
    const values = this.options.db
      .select({
        project: projects,
        filteredSessionCount: sql<number>`coalesce(${counts.total}, 0)`,
        listActivityAtMs: projectListActivityExpression,
      })
      .from(projects)
      .leftJoin(counts, eq(counts.projectId, projects.projectId))
      .where(
        and(
          userProjects,
          includeHiddenProjects ? undefined : eq(projects.hidden, 0),
          projectSessionCountPredicate(options, counts.total),
          cursor?.kind === 'catalog-visible' || cursor?.kind === 'catalog-all'
            ? catalogCursorPredicate(cursor)
            : undefined,
        ),
      )
      .orderBy(
        desc(projects.pinned),
        asc(projects.orderIndex),
        desc(projectListActivityExpression),
        asc(projects.projectId),
      )
      .limit(limit + 1)
      .all()
      .map(({ project, filteredSessionCount, listActivityAtMs }) => ({
        ...requiredDecode(project),
        sessionCount: Number(filteredSessionCount),
        latestActivityAtMs: listActivityAtMs,
      }));
    return projectPageFromRows(values, limit, kind);
  }
  async listRecent(options: ProjectRecentOptions) {
    const userProjects = await this.userProjectPredicate();
    const cursor = decodeProjectCursor(options.cursor, 'recent');
    const limit = normalizeProjectLimit(options.limit);
    const values = this.options.db
      .select(projectSelection)
      .from(projects)
      .where(
        and(
          userProjects,
          isNotNull(projects.recentAtMs),
          cursor?.kind === 'recent' ? recentCursorPredicate(cursor) : undefined,
        ),
      )
      .orderBy(desc(projects.recentAtMs), asc(projects.projectId))
      .limit(limit + 1)
      .all()
      .map(requiredDecode);
    return projectPageFromRows(values, limit, 'recent');
  }
  async setIcon(projectId: number, iconJson: string, nowMs: number) {
    return this.setMetadata(projectId, { iconJson }, nowMs);
  }
  async setDisplayName(projectId: number, displayName: string | null, nowMs: number) {
    return this.setMetadata(projectId, { displayName }, nowMs);
  }
  async setMetadata(projectId: number, metadata: ProjectMetadataUpdate, nowMs: number) {
    // Metadata and any legacy removal boundary are committed together;
    // updatedAt advances once and other metadata remains unchanged.
    const { displayName, iconJson, boundMiniAppJson, workspaceRoots, unhide, relist } = metadata;
    if (
      displayName === undefined &&
      iconJson === undefined &&
      boundMiniAppJson === undefined &&
      workspaceRoots === undefined &&
      !unhide &&
      !relist
    ) {
      return this.getById(projectId);
    }
    const extraDataPaths: SQL[] = [];
    if (iconJson !== undefined) extraDataPaths.push(sql`'$.projectIcon', json(${iconJson})`);
    if (workspaceRoots !== undefined) {
      extraDataPaths.push(sql`'$.workspaceRoots', json(${JSON.stringify(workspaceRoots)})`);
    }
    if (boundMiniAppJson !== undefined) {
      extraDataPaths.push(sql`'$.boundMiniApp', json(${boundMiniAppJson})`);
    }
    this.options.db.transaction(
      (tx) => {
        if (unhide) {
          const project = tx.select().from(projects).where(eq(projects.projectId, projectId)).get();
          if (project?.hidden && !JSON.parse(project.extraDataJson).sidebarRemoval) {
            recordProjectRemoval(tx, project, project.updatedAtMs);
          }
        }
        tx.update(projects)
          .set({
            ...(extraDataPaths.length > 0
              ? {
                  extraDataJson: sql`json_set(${projects.extraDataJson}, ${sql.join(extraDataPaths, sql`, `)})`,
                }
              : {}),
            ...(displayName !== undefined ? { displayName } : {}),
            ...(relist || unhide ? listedFirstValues(tx, nowMs, { unhide }) : {}),
            updatedAtMs: sql`max(${projects.updatedAtMs} + 1, ${nowMs})`,
          })
          .where(eq(projects.projectId, projectId))
          .run();
      },
      { behavior: 'immediate' },
    );
    return this.getById(projectId);
  }
  async setPinned(projectId: number, pinned: boolean, nowMs: number) {
    return this.update(projectId, {
      pinned: pinned ? 1 : 0,
      ...(pinned ? {} : { orderIndex: DEFAULT_PROJECT_ORDER_INDEX }),
      updatedAtMs: nowMs,
    });
  }
  async setHidden(projectId: number, hidden: boolean, nowMs: number) {
    this.options.db.transaction(
      (tx) => {
        const project = tx
          .select({ projectId: projects.projectId, hidden: projects.hidden })
          .from(projects)
          .where(eq(projects.projectId, projectId))
          .get();
        if (!project) return;
        if (hidden) recordProjectRemoval(tx, project, nowMs);
        tx.update(projects)
          .set({
            // A removed project that is shown again is listed first, like a new one.
            ...(!hidden && project.hidden
              ? listedFirstValues(tx, nowMs, { unhide: true })
              : { hidden: hidden ? 1 : 0 }),
            updatedAtMs: nowMs,
          })
          .where(eq(projects.projectId, projectId))
          .run();
      },
      { behavior: 'immediate' },
    );
    return this.getById(projectId);
  }
  async restoreSessionAfterRemoval(sessionId: string, nowMs: number) {
    return this.options.db.transaction(
      (tx) =>
        restoreSessionAfterProjectRemoval(tx, sessionId, nowMs, () =>
          Boolean(
            tx
              .select({ id: sessions.sessionId })
              .from(sessions)
              .innerJoin(projects, eq(sessions.projectId, projects.projectId))
              .where(and(eq(sessions.sessionId, sessionId), eligible(true)))
              .get(),
          ),
        ),
      { behavior: 'immediate' },
    );
  }
  async putOrder(projectIds: readonly number[], nowMs: number) {
    this.options.db.transaction(
      (tx) =>
        projectIds.forEach((projectId, orderIndex) => {
          tx.update(projects)
            .set({ pinned: 1, orderIndex, updatedAtMs: nowMs })
            .where(eq(projects.projectId, projectId))
            .run();
        }),
      { behavior: 'immediate' },
    );
  }
  async moveListed(projectId: number, afterProjectId: number | null, nowMs: number) {
    this.options.db.transaction((tx) => moveProjectInList(tx, projectId, afterProjectId, nowMs), {
      behavior: 'immediate',
    });
    return this.getById(projectId);
  }
  async touchRecent(projectId: number, nowMs: number) {
    return this.update(projectId, { recentAtMs: nowMs, updatedAtMs: nowMs });
  }
  private async update(projectId: number, fields: Partial<typeof projects.$inferInsert>) {
    this.options.db.update(projects).set(fields).where(eq(projects.projectId, projectId)).run();
    return this.getById(projectId);
  }
}

const DEFAULT_PROJECT_SESSION_FILTER = {
  archived: false,
  includeHidden: false,
  excludeInternalTreeSessions: true,
} as const;

function projectRootPredicate(options: ProjectListOptions): SQL | undefined {
  return and(
    eq(sessions.columnarVersion, 3),
    isNotNull(sessions.projectId),
    sessionAgentNamePredicate(options.agentName),
    projectTaskRootPredicate(options.sessionFilter ?? DEFAULT_PROJECT_SESSION_FILTER),
  );
}

/** Undefined when empty projects are listed too. */
function projectSessionCountPredicate(
  options: ProjectListOptions,
  sessionCountExpression: Parameters<typeof gt>[0],
) {
  if (options.includeEmptyProjects === true) return undefined;
  return hasSessionFilter(options)
    ? gt(sessionCountExpression, 0)
    : or(gt(sessionCountExpression, 0), explicitWorkspaceProjectPredicate);
}

/** Agent or purpose scoping lists only projects that have matching conversations. */
function hasSessionFilter(options: ProjectListOptions): boolean {
  const filter = options.sessionFilter;
  return Boolean(
    options.agentName ||
    filter?.archived === true ||
    filter?.includeSessionKinds?.length ||
    filter?.excludeSessionKinds?.length ||
    filter?.includePurposePrefix ||
    filter?.excludePurposePrefix,
  );
}

function catalogCursorPredicate(cursor: CatalogProjectCursor): SQL | undefined {
  const pinned = cursor.pinned ? 1 : 0;
  return or(
    lt(projects.pinned, pinned),
    and(eq(projects.pinned, pinned), gt(projects.orderIndex, cursor.orderIndex)),
    and(
      eq(projects.pinned, pinned),
      eq(projects.orderIndex, cursor.orderIndex),
      lt(projectListActivityExpression, cursor.latestActivityAtMs),
    ),
    and(
      eq(projects.pinned, pinned),
      eq(projects.orderIndex, cursor.orderIndex),
      eq(projectListActivityExpression, cursor.latestActivityAtMs),
      gt(projects.projectId, cursor.projectId),
    ),
  );
}

function recentCursorPredicate(cursor: RecentProjectCursor): SQL | undefined {
  return or(
    lt(projects.recentAtMs, cursor.recentAtMs),
    and(eq(projects.recentAtMs, cursor.recentAtMs), gt(projects.projectId, cursor.projectId)),
  );
}
function decode(row: typeof projects.$inferSelect | undefined): ProjectRecord | undefined {
  return row ? requiredDecode(row) : undefined;
}
function requiredDecode(row: typeof projects.$inferSelect): ProjectRecord {
  return {
    ...row,
    projectKind: row.projectKind === 'default' ? 'default' : 'workspace',
    pinned: row.pinned === 1,
    hidden: row.hidden === 1,
  };
}
