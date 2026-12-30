import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DatabaseClient } from '../../src/infra/db/client.js';
import { initializeDatabase } from '../../src/infra/db/initialize.js';
import { DEFAULT_PROJECT_ORDER_INDEX } from '../../src/infra/db/schema/projects.js';
import { createProjectRepository } from '../../src/service/session-system/projects/repo/drizzle.js';
import { SidebarQueryService } from '../../src/service/session-system/projects/sidebar/query.js';
import { projectSessionFilter } from '../../src/service/session-system/sessions/query/tree-query-policy.js';
import {
  latestProjectId,
  relistReturningProject,
} from '../../src/service/session-system/sessions/repo/drizzle/project-relist.js';

interface QueryPlanNode {
  readonly id: number;
  readonly parent: number;
  readonly detail: string;
}

interface CapturedQuery {
  readonly op: 'all' | 'get';
  readonly sql: string;
  readonly params: readonly unknown[];
}

let dataDir = '';
let database: DatabaseClient;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'project-list-query-plan-'));
  database = new DatabaseClient({ dataDir });
  await initializeDatabase({ database, dataDir });
  seedCorpus(database);
});

afterAll(async () => {
  database.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('Project list and sidebar SQL aggregation plans', () => {
  it('aggregates sidebar project counts and eligibility without per-project root session scans', () => {
    const sidebar = new SidebarQueryService(database.db, () => 50_000);

    const unfilteredCapture = capturePreparedQueries(() => {
      const first = sidebar.projects({ limit: 2, sessionLimit: 2 });
      const second = sidebar.projects({
        limit: 2,
        sessionLimit: 2,
        cursor: first.nextCursor,
        context: first.context,
      });
      return { first, second };
    });

    const { first, second } = unfilteredCapture.result;
    // Unpinned visible projects ordered by listed_at_ms DESC: 5 (15_000), 4 (14_000, archived-only),
    // plus the extra default project (1) appended on page 1; page 2 has 6 (13_500, explicit empty) and 3 (11_500).
    expect(first.hasMore).toBe(true);
    expect(first.groups.map((g) => ({ id: g.project.projectId, count: g.matchedCount }))).toEqual([
      { id: 5, count: 1 },
      { id: 4, count: 0 },
      { id: 1, count: 1 },
    ]);
    expect(second.groups.map((g) => ({ id: g.project.projectId, count: g.matchedCount }))).toEqual([
      { id: 6, count: 0 },
      { id: 3, count: 1 },
    ]);

    const mainProjectListQueries = unfilteredCapture.queries.filter(
      (q) =>
        q.op !== 'get' &&
        q.sql.includes('from "local_runtime_projects"') &&
        q.sql.includes('limit ?'),
    );
    expect(mainProjectListQueries.length).toBeGreaterThanOrEqual(2);
    for (const query of mainProjectListQueries) {
      assertNoUnindexedCorrelatedSessionScan(query);
    }

    const filteredCapture = capturePreparedQueries(() =>
      sidebar.projects({
        limit: 4,
        sessionLimit: 2,
        filter: { statuses: ['done'] },
      }),
    );
    expect(
      filteredCapture.result.groups.map((g) => ({
        id: g.project.projectId,
        count: g.matchedCount,
      })),
    ).toEqual([
      { id: 3, count: 1 },
      { id: 1, count: 1 },
    ]);
    const filteredMainQueries = filteredCapture.queries.filter(
      (q) =>
        q.op !== 'get' &&
        q.sql.includes('from "local_runtime_projects"') &&
        q.sql.includes('limit ?'),
    );
    expect(filteredMainQueries.length).toBeGreaterThanOrEqual(1);
    for (const query of filteredMainQueries) {
      assertNoUnindexedCorrelatedSessionScan(query);
    }
  });

  it.each([
    ['active project roots', projectSessionFilter({}), [2, 5, 6, 3, 1]],
    [
      'active and archived project roots',
      projectSessionFilter({ includeArchived: true }),
      [2, 5, 4, 6, 3, 1],
    ],
  ] as const)(
    'aggregates DrizzleProjectRepository.listPage (%s) root counts once without per-project session scans',
    async (_label, sessionFilter, expectedIds) => {
      const repository = createProjectRepository({ db: database.db });
      const captured = await capturePreparedQueriesAsync(async () => {
        const first = await repository.listPage({
          sessionFilter,
          includeHiddenProjects: false,
          limit: 2,
        });
        const second = await repository.listPage({
          sessionFilter,
          includeHiddenProjects: false,
          limit: 10,
          cursor: first.nextCursor,
        });
        return [...first.projects, ...second.projects];
      });

      expect(captured.result.map((p) => p.projectId)).toEqual(expectedIds);
      expect(captured.queries).toHaveLength(2);
      for (const query of captured.queries) {
        assertNoUnindexedCorrelatedSessionScan(query);
      }
    },
  );

  it('scopes single-project relist checks to the target project id with LIMIT 1', () => {
    const raw = database.rawDb;
    const beforeMax = latestProjectId(database.db);
    // Project 8 previously had no eligible sidebar sessions; adding one relists it to the top.
    raw
      .prepare(
        `INSERT INTO local_runtime_sessions(
          session_id, record_json, updated_at_ms, columnar_version, agent_name, runtime,
          session_type, status, archived, visibility, session_kind, purpose, purpose_kind,
          origin_cron_id, parent_session_id, workspace_dir, project_workspace_dir,
          is_default_workspace, title, created_at_ms, extra_data_json, project_id
        ) VALUES (
          's-relist-8', '{}', 30000, 3, 'mavis', 'pi-agent',
          'branch', 'idle', 0, 'visible', 'conversation', NULL, '',
          NULL, NULL, '/work/8', '/work/8', 0, 'Relist 8', 30000, '{}', 8
        )`,
      )
      .run();

    const captured = capturePreparedQueries(() =>
      relistReturningProject(database.db, {
        sessionId: 's-relist-8',
        lastProjectId: beforeMax,
        nowMs: 40_000,
      }),
    );

    const relistedRow = raw
      .prepare('SELECT listed_at_ms FROM local_runtime_projects WHERE project_id = 8')
      .get() as { listed_at_ms: number | null };
    expect(relistedRow.listed_at_ms).toBe(40_000);

    const existenceProbe = captured.queries.find(
      (q) =>
        q.sql.toLowerCase().includes('from "local_runtime_projects"') &&
        q.sql.includes('"local_runtime_sessions"'),
    );
    expect(existenceProbe).toBeDefined();
    expect(existenceProbe?.sql).toContain(
      'exists (select 1 from "local_runtime_sessions"',
    );
    expect(existenceProbe?.sql).toContain('"local_runtime_projects"."project_id" = ?');
    expect(existenceProbe?.sql.toLowerCase()).toContain('limit ?');
    assertNoUnindexedCorrelatedSessionScan(existenceProbe!);
  });
});

function explainNodes(sqlText: string, params: readonly unknown[]): readonly QueryPlanNode[] {
  return database.rawDb
    .prepare(`EXPLAIN QUERY PLAN ${sqlText}`)
    .all(...params)
    .flatMap((row) =>
      typeof row === 'object' &&
      row !== null &&
      'id' in row &&
      'parent' in row &&
      'detail' in row &&
      typeof row.id === 'number' &&
      typeof row.parent === 'number' &&
      typeof row.detail === 'string'
        ? [{ id: row.id, parent: row.parent, detail: row.detail }]
        : [],
    );
}

function assertNoUnindexedCorrelatedSessionScan(query: CapturedQuery): void {
  const nodes = explainNodes(query.sql, query.params);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const hasCorrelatedAncestor = (parentId: number): boolean => {
    let cursorId = parentId;
    while (cursorId !== 0) {
      const ancestor = byId.get(cursorId);
      if (!ancestor) break;
      if (/\bCORRELATED\b/u.test(ancestor.detail)) return true;
      cursorId = ancestor.parent;
    }
    return false;
  };
  const correlatedSessionReads = nodes.filter(
    (node) =>
      /\b(?:SCAN|SEARCH)\s+local_runtime_sessions\b/u.test(node.detail) &&
      hasCorrelatedAncestor(node.parent),
  );
  for (const node of correlatedSessionReads) {
    expect(node.detail).toMatch(
      /^SEARCH local_runtime_sessions USING (?:COVERING )?INDEX \S+ \((?:project_id|session_id)=/u,
    );
  }
}

function wrapStatementForCapture(
  statement: ReturnType<DatabaseClient['rawDb']['prepare']>,
  sqlText: string,
  queries: CapturedQuery[],
) {
  const originalAll = statement.all.bind(statement);
  const originalGet = statement.get.bind(statement);
  statement.all = (...params: unknown[]) => {
    queries.push({ op: 'all', sql: sqlText, params });
    return originalAll(...params);
  };
  statement.get = (...params: unknown[]) => {
    queries.push({ op: 'get', sql: sqlText, params });
    return originalGet(...params);
  };
  return statement;
}

function capturePreparedQueries<T>(run: () => T): {
  readonly result: T;
  readonly queries: readonly CapturedQuery[];
} {
  const queries: CapturedQuery[] = [];
  const originalPrepare = database.rawDb.prepare.bind(database.rawDb);
  database.rawDb.prepare = ((sqlText: string) =>
    wrapStatementForCapture(
      originalPrepare(sqlText),
      sqlText,
      queries,
    )) as typeof database.rawDb.prepare;
  try {
    return { result: run(), queries };
  } finally {
    database.rawDb.prepare = originalPrepare;
  }
}

async function capturePreparedQueriesAsync<T>(run: () => Promise<T>): Promise<{
  readonly result: T;
  readonly queries: readonly CapturedQuery[];
}> {
  const queries: CapturedQuery[] = [];
  const originalPrepare = database.rawDb.prepare.bind(database.rawDb);
  database.rawDb.prepare = ((sqlText: string) =>
    wrapStatementForCapture(
      originalPrepare(sqlText),
      sqlText,
      queries,
    )) as typeof database.rawDb.prepare;
  try {
    return { result: await run(), queries };
  } finally {
    database.rawDb.prepare = originalPrepare;
  }
}

function seedCorpus(client: DatabaseClient): void {
  const raw = client.rawDb;
  const insertProject = raw.prepare(`
    INSERT INTO local_runtime_projects(
      project_id, project_kind, workspace_dir, pinned, hidden, order_index,
      latest_activity_at_ms, session_count, extra_data_json, created_at_ms, updated_at_ms, listed_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertSession = raw.prepare(`
    INSERT INTO local_runtime_sessions(
      session_id, record_json, updated_at_ms, columnar_version, agent_name, runtime,
      session_type, status, archived, visibility, session_kind, purpose, purpose_kind,
      origin_cron_id, parent_session_id, workspace_dir, project_workspace_dir,
      is_default_workspace, title, created_at_ms, extra_data_json, project_id
    ) VALUES (?, ?, ?, 3, 'mavis', 'pi-agent', ?, 'idle', ?, ?, ?, NULL, '', NULL, ?, ?, ?, ?, ?, ?, '{}', ?)
  `);
  const assignProject = raw.prepare(
    'UPDATE local_runtime_sessions SET project_id = ? WHERE session_id = ?',
  );
  const insertAgentState = raw.prepare(`
    INSERT INTO local_runtime_session_agent_state(
      session_id, turn_id, turn_sequence, runtime_seq, event_id, terminal_outcome, updated_at_ms
    ) VALUES (?, 'turn-1', 1, 1, 'evt-1', 'completed', ?)
  `);

  raw
    .transaction(() => {
      insertProject.run(
        1,
        'default',
        null,
        0,
        0,
        DEFAULT_PROJECT_ORDER_INDEX,
        10_000,
        1,
        '{}',
        9_000,
        10_000,
        10_000,
      );
      insertProject.run(
        2,
        'workspace',
        '/work/2',
        1,
        0,
        0,
        12_000,
        1,
        '{}',
        11_000,
        12_000,
        12_000,
      );
      insertProject.run(
        3,
        'workspace',
        '/work/3',
        0,
        0,
        DEFAULT_PROJECT_ORDER_INDEX,
        11_500,
        1,
        '{}',
        11_000,
        11_500,
        11_500,
      );
      insertProject.run(
        4,
        'workspace',
        '/work/4',
        0,
        0,
        DEFAULT_PROJECT_ORDER_INDEX,
        14_000,
        0,
        '{}',
        14_000,
        14_000,
        14_000,
      );
      insertProject.run(
        5,
        'workspace',
        '/work/5',
        0,
        0,
        DEFAULT_PROJECT_ORDER_INDEX,
        15_000,
        1,
        '{}',
        15_000,
        15_000,
        15_000,
      );
      insertProject.run(
        6,
        'workspace',
        '/work/6',
        0,
        0,
        DEFAULT_PROJECT_ORDER_INDEX,
        0,
        0,
        JSON.stringify({ workspaceRoots: ['/work/6'] }),
        13_500,
        13_500,
        13_500,
      );
      insertProject.run(
        7,
        'workspace',
        '/work/7',
        0,
        1,
        DEFAULT_PROJECT_ORDER_INDEX,
        19_000,
        1,
        '{}',
        19_000,
        19_000,
        19_000,
      );
      insertProject.run(
        8,
        'workspace',
        '/work/8',
        0,
        0,
        DEFAULT_PROJECT_ORDER_INDEX,
        0,
        0,
        '{}',
        8_000,
        8_000,
        8_000,
      );

      const rows: Array<
        [string, number, string, number, string, string, string | null, string, number]
      > = [
        ['s-def-1', 10_000, 'branch', 0, 'visible', 'conversation', null, '/Users/default', 1],
        ['s-p2-1', 12_000, 'branch', 0, 'visible', 'conversation', null, '/work/2', 2],
        ['s-p2-ch', 12_500, 'branch', 0, 'visible', 'channel', null, '/work/2', 2],
        ['s-p3-1', 11_500, 'branch', 0, 'visible', 'conversation', null, '/work/3', 3],
        ['s-p3-cron', 11_600, 'root', 0, 'visible', 'cron', null, '/work/3', 3],
        ['s-p4-arch', 14_000, 'branch', 1, 'visible', 'conversation', null, '/work/4', 4],
        ['s-p5-1', 15_000, 'branch', 0, 'visible', 'conversation', null, '/work/5', 5],
        ['s-p5-child', 15_100, 'branch', 0, 'visible', 'task', 's-p5-1', '/work/5', 5],
        ['s-p7-hid', 19_000, 'branch', 0, 'visible', 'conversation', null, '/work/7', 7],
      ];

      for (const [id, ts, sType, archived, vis, kind, parentId, ws, pid] of rows) {
        const isDef = pid === 1 ? 1 : 0;
        const rec = JSON.stringify({
          sessionId: id,
          agentName: 'mavis',
          runtime: 'pi-agent',
          sessionType: sType,
          status: 'idle',
          archived: Boolean(archived),
          visibility: vis,
          sessionKind: kind,
          workspaceDir: ws,
          projectWorkspaceDir: isDef ? undefined : ws,
          isDefaultWorkspace: Boolean(isDef),
          title: id,
          createdAtMs: ts,
          updatedAtMs: ts,
        });
        insertSession.run(
          id,
          rec,
          ts,
          sType,
          archived,
          vis,
          kind,
          parentId,
          ws,
          isDef ? null : ws,
          isDef,
          id,
          ts,
          pid,
        );
        assignProject.run(pid, id);
      }

      insertAgentState.run('s-def-1', 10_000);
      insertAgentState.run('s-p2-1', 12_000);
      insertAgentState.run('s-p3-1', 11_500);
    })
    .immediate();
}
