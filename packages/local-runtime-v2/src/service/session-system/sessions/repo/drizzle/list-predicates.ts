import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';

import { projects } from '../../../../../infra/db/schema/projects.js';
import { sessions } from '../../../../../infra/db/schema/sessions.js';
import { normalizeAbsolutePath } from '../../../shared/path-normalization.js';
import { sessionAgentNamePredicate } from '../agent-name-predicate.js';
import type { SessionCountOptions, SessionListOptions } from '../contract.js';

export function sessionListPredicate(
  options: SessionListOptions | SessionCountOptions,
): SQL | undefined {
  return and(
    eq(sessions.columnarVersion, 3),
    listAgentPredicate(options),
    listRuntimePredicate(options),
    workspacePredicate(options.workspaceDir),
    workspaceDirsPredicate(options.workspaceDirs),
    workspaceRootsPredicate(options.workspaceRoots),
    projectKeysPredicate(options.projectKeys),
    requiredWorkspacePredicate(options.requireWorkspaceDir),
    listOriginPredicate(options),
    listParentPredicate(options),
    archivedPredicate(options.archived),
    listTypePredicate(options),
    listVisibilityPredicate(options),
    includedKindsPredicate(options.includeSessionKinds),
    excludedKindsPredicate(options.excludeSessionKinds),
    startsWithPredicate(options.includePurposePrefix),
    notStartsWithPredicate(options.excludePurposePrefix),
    listSearchPredicate(options),
  );
}

function listAgentPredicate(options: SessionListOptions | SessionCountOptions): SQL | undefined {
  return sessionAgentNamePredicate(options.agentName);
}

function listRuntimePredicate(options: SessionListOptions | SessionCountOptions): SQL | undefined {
  return 'runtime' in options && options.runtime
    ? eq(sessions.runtime, options.runtime)
    : undefined;
}

/** Windows 路径不区分大小写，按小写比较。 */
const WINDOWS_PATH = /^[A-Za-z]:[\\/]|^\\\\/u;

function workspacePredicate(workspaceDir: string | undefined): SQL | undefined {
  if (workspaceDir === undefined) return undefined;
  const normalized = normalizeAbsolutePath(workspaceDir);
  if (!normalized) return sql`0`;
  return WINDOWS_PATH.test(normalized)
    ? eq(sql<string>`lower(${sessions.workspaceDir})`, normalized.toLocaleLowerCase())
    : eq(sessions.workspaceDir, normalized);
}

/** 落在其中任一工作目录；每个目录按 `workspaceDir` 同样的规则比较。空列表不限。 */
export function workspaceDirsPredicate(
  workspaceDirs: readonly string[] | undefined,
): SQL | undefined {
  return workspaceDirs?.length ? or(...workspaceDirs.map(workspacePredicate)) : undefined;
}

/** 工作目录是其中某个目录或在它之下；每个目录按 `workspaceDir` 同样的规则比较。空列表不限。 */
function workspaceRootsPredicate(roots: readonly string[] | undefined): SQL | undefined {
  return roots?.length ? or(...roots.map(workspaceRootPredicate)) : undefined;
}

/** 比较前缀而不用 LIKE，路径里的 `%`、`_` 不会被当成通配符；长度由 SQLite 按字符计。 */
function workspaceRootPredicate(root: string): SQL {
  const normalized = normalizeAbsolutePath(root);
  if (!normalized) return sql`0`;
  const windows = WINDOWS_PATH.test(normalized);
  const separator = windows ? '\\' : '/';
  const value = windows ? normalized.toLocaleLowerCase() : normalized;
  const prefix = value.endsWith(separator) ? value : `${value}${separator}`;
  const column = windows ? sql`lower(${sessions.workspaceDir})` : sql`${sessions.workspaceDir}`;
  return sql`(${column} = ${value} OR substr(${column}, 1, length(${prefix})) = ${prefix})`;
}

/**
 * 属于其中任一项目的 Session。项目 key 和侧栏、项目接口一致：默认项目是 `default`，工作区项目是
 * `workspace:<项目目录>`（worktree 已归到主仓库）。Session 和项目的对应关系是 `project_id`。
 */
export function projectKeysPredicate(projectKeys: readonly string[] | undefined): SQL | undefined {
  if (!projectKeys?.length) return undefined;
  // 一元加号让它不参与选索引：从项目索引反查会话的话，最近更新顺序得临时排序。
  return sql`+${sessions.projectId} IN (SELECT ${projects.projectId} FROM ${projects}
    WHERE ${projectKeySql()} IN (SELECT value FROM json_each(${JSON.stringify(projectKeys)})))`;
}

/** 项目行的 key：`default` 或 `workspace:<项目目录>`。 */
export function projectKeySql(): SQL<string> {
  return sql<string>`CASE WHEN ${projects.projectKind} = 'default' THEN 'default'
    ELSE 'workspace:' || ${projects.workspaceDir} END`;
}

function requiredWorkspacePredicate(required: boolean | undefined): SQL | undefined {
  return required ? isNotNull(sessions.workspaceDir) : undefined;
}

function listParentPredicate(options: SessionListOptions | SessionCountOptions): SQL | undefined {
  if (!('parentSessionId' in options) || options.parentSessionId === undefined) return undefined;
  return options.parentSessionId === null
    ? isNull(sessions.parentSessionId)
    : eq(sessions.parentSessionId, options.parentSessionId);
}

function listOriginPredicate(options: SessionListOptions | SessionCountOptions): SQL | undefined {
  if (!('originCronId' in options) || options.originCronId === undefined) return undefined;
  if (options.originCronId === null) return isNull(sessions.originCronId);
  return options.originCronId ? eq(sessions.originCronId, options.originCronId) : undefined;
}

function archivedPredicate(archived: boolean | undefined): SQL | undefined {
  return archived === undefined ? undefined : eq(sessions.archived, archived ? 1 : 0);
}

function listTypePredicate(options: SessionListOptions | SessionCountOptions): SQL | undefined {
  return options.sessionType ? eq(sessions.sessionType, options.sessionType) : undefined;
}

function listVisibilityPredicate(
  options: SessionListOptions | SessionCountOptions,
): SQL | undefined {
  return options.includeHidden === false ? ne(sessions.visibility, 'hidden') : undefined;
}

function includedKindsPredicate(kinds: SessionListOptions['includeSessionKinds']): SQL | undefined {
  return kinds?.length ? inArray(sessions.sessionKind, [...kinds]) : undefined;
}

function excludedKindsPredicate(kinds: SessionListOptions['excludeSessionKinds']): SQL | undefined {
  return kinds?.length ? notInArray(sessions.sessionKind, [...kinds]) : undefined;
}

function listSearchPredicate(options: SessionListOptions | SessionCountOptions): SQL | undefined {
  const search = 'search' in options ? options.search?.trim().toLocaleLowerCase() : undefined;
  return search ? sessionSubstringPredicate(search) : undefined;
}

function startsWithPredicate(prefix: string | undefined): SQL | undefined {
  return prefix ? sql`substr(${sessions.purpose}, 1, ${prefix.length}) = ${prefix}` : undefined;
}

function notStartsWithPredicate(prefix: string | undefined): SQL | undefined {
  return prefix
    ? or(
        isNull(sessions.purpose),
        sql`substr(${sessions.purpose}, 1, ${prefix.length}) <> ${prefix}`,
      )
    : undefined;
}

function sessionSubstringPredicate(search: string): SQL {
  const value = `%${search}%`;
  return sql`(
    lower(${sessions.sessionId}) LIKE ${value}
    OR lower(coalesce(${sessions.agentName}, '')) LIKE ${value}
    OR lower(coalesce(${sessions.title}, '')) LIKE ${value}
    OR lower(coalesce(${sessions.workspaceDir}, '')) LIKE ${value}
    OR lower(coalesce(${sessions.purpose}, '')) LIKE ${value}
    OR lower(coalesce(${sessions.status}, '')) LIKE ${value}
    OR lower(coalesce(${sessions.sessionType}, '')) LIKE ${value}
  )`;
}
