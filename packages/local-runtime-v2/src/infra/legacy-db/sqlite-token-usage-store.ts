import type {
  LocalTokenUsageGroupBy,
  LocalTokenUsageRow,
  LocalTokenUsageStore,
  LocalTokenUsageSummary,
} from './contracts.js';

import { withLocalRuntimeDb } from './db.js';

import { type DataDirInput, type DatabaseLike } from './database-contracts.js';

import { normalizePositiveInteger, numericOrZero } from './sqlite-persistence-values.js';

interface TokenUsageDbRow {
  id?: number;
  session_id?: string;
  agent_name?: string;
  framework_type?: string;
  turn_id?: string | null;
  model?: string | null;
  ts?: number;
  input_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_usd?: number | null;
  raw?: string | null;
}

interface TokenUsageSummaryDbRow {
  input?: number | null;
  output?: number | null;
  reasoning?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  cost?: number | null;
  turns?: number | null;
}

interface TokenUsageGroupDbRow extends TokenUsageSummaryDbRow {
  group_key?: string | null;
}

const TOKEN_USAGE_SUMMARY_SELECT = `
  COALESCE(SUM(input_tokens), 0) AS input,
  COALESCE(SUM(output_tokens), 0) AS output,
  COALESCE(SUM(reasoning_tokens), 0) AS reasoning,
  COALESCE(SUM(cache_read_tokens), 0) AS cacheRead,
  COALESCE(SUM(cache_write_tokens), 0) AS cacheWrite,
  COALESCE(SUM(cost_usd), 0) AS cost,
  COUNT(*) AS turns
`;

export class SqliteLocalTokenUsageStore implements LocalTokenUsageStore {
  constructor(private readonly dataDir: DataDirInput) {}

  async append(usage: Omit<LocalTokenUsageRow, 'id'>): Promise<void> {
    this.withDb((db) => {
      db.prepare(
        `
        INSERT INTO local_runtime_token_usage (
          session_id, agent_name, framework_type, turn_id, model, ts,
          input_tokens, output_tokens, reasoning_tokens,
          cache_read_tokens, cache_write_tokens, cost_usd, raw
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        usage.sessionId,
        usage.agentName,
        usage.frameworkType,
        usage.turnId,
        usage.model,
        usage.ts,
        usage.inputTokens,
        usage.outputTokens,
        usage.reasoningTokens,
        usage.cacheReadTokens,
        usage.cacheWriteTokens,
        usage.costUsd,
        usage.raw,
      );
    });
  }

  async listBySession(sessionId: string, opts?: { limit?: number }): Promise<LocalTokenUsageRow[]> {
    return this.withDb((db) => {
      const limit = normalizePositiveInteger(opts?.limit);
      const rows =
        limit === undefined
          ? (db
              .prepare(
                `
                SELECT * FROM local_runtime_token_usage
                WHERE session_id = ?
                ORDER BY ts ASC, id ASC
              `,
              )
              .all(sessionId) as TokenUsageDbRow[])
          : (db
              .prepare(
                `
                SELECT * FROM local_runtime_token_usage
                WHERE session_id = ?
                ORDER BY ts ASC, id ASC
                LIMIT ?
              `,
              )
              .all(sessionId, limit) as TokenUsageDbRow[]);
      return rows.map(tokenUsageRowToProtocol);
    });
  }

  async listByAgent(
    agentName: string,
    opts?: { from?: number; to?: number; limit?: number; agentNames?: readonly string[] },
  ): Promise<LocalTokenUsageRow[]> {
    return this.withDb((db) => {
      const { where, params } = buildTokenUsageWhere({
        agentName,
        agentNames: opts?.agentNames,
        from: opts?.from,
        to: opts?.to,
      });
      const limit = normalizePositiveInteger(opts?.limit);
      const sql = `
        SELECT * FROM local_runtime_token_usage
        WHERE ${where.join(' AND ')}
        ORDER BY ts ASC, id ASC
        ${limit !== undefined ? 'LIMIT ?' : ''}
      `;
      const rows = db.prepare(sql).all(...params, ...(limit !== undefined ? [limit] : [])) as
        | TokenUsageDbRow[]
        | unknown[];
      return (rows as TokenUsageDbRow[]).map(tokenUsageRowToProtocol);
    });
  }

  async summarizeBySession(sessionId: string): Promise<LocalTokenUsageSummary> {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `
          SELECT ${TOKEN_USAGE_SUMMARY_SELECT}
          FROM local_runtime_token_usage
          WHERE session_id = ?
        `,
        )
        .get(sessionId) as TokenUsageSummaryDbRow | undefined;
      return tokenUsageSummaryToProtocol(row);
    });
  }

  async summarizeByAgent(
    agentName: string,
    opts?: { from?: number; to?: number; agentNames?: readonly string[] },
  ): Promise<LocalTokenUsageSummary> {
    return this.withDb((db) => {
      const { where, params } = buildTokenUsageWhere({
        agentName,
        agentNames: opts?.agentNames,
        from: opts?.from,
        to: opts?.to,
      });
      const row = db
        .prepare(
          `
          SELECT ${TOKEN_USAGE_SUMMARY_SELECT}
          FROM local_runtime_token_usage
          WHERE ${where.join(' AND ')}
        `,
        )
        .get(...params) as TokenUsageSummaryDbRow | undefined;
      return tokenUsageSummaryToProtocol(row);
    });
  }

  async summarizeGlobal(opts?: {
    from?: number;
    to?: number;
    agentNames?: readonly string[];
  }): Promise<LocalTokenUsageSummary> {
    return this.withDb((db) => {
      const { where, params } = buildTokenUsageWhere({
        agentNames: opts?.agentNames,
        from: opts?.from,
        to: opts?.to,
      });
      const row = db
        .prepare(
          `
          SELECT ${TOKEN_USAGE_SUMMARY_SELECT}
          FROM local_runtime_token_usage
          WHERE ${where.join(' AND ')}
        `,
        )
        .get(...params) as TokenUsageSummaryDbRow | undefined;
      return tokenUsageSummaryToProtocol(row);
    });
  }

  async summarizeGroupBy(
    groupBy: LocalTokenUsageGroupBy,
    opts?: {
      from?: number;
      to?: number;
      agentName?: string;
      agentNames?: readonly string[];
      sessionId?: string;
    },
  ): Promise<Array<{ key: string; summary: LocalTokenUsageSummary }>> {
    return this.withDb((db) => {
      const groupExpr = tokenUsageGroupExpression(groupBy);
      const { where, params } = buildTokenUsageWhere(opts ?? {});
      const rows = db
        .prepare(
          `
          SELECT ${groupExpr} AS group_key,
                 ${TOKEN_USAGE_SUMMARY_SELECT}
          FROM local_runtime_token_usage
          WHERE ${where.join(' AND ')}
          GROUP BY ${groupExpr}
          ORDER BY group_key ASC
        `,
        )
        .all(...params) as TokenUsageGroupDbRow[];
      return rows.map((row) => ({
        key: row.group_key ?? 'unknown',
        summary: tokenUsageSummaryToProtocol(row),
      }));
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.withDb((db) => {
      db.prepare('DELETE FROM local_runtime_token_usage WHERE session_id = ?').run(sessionId);
    });
  }

  private withDb<T>(fn: (db: DatabaseLike) => T): T {
    return withLocalRuntimeDb(this.dataDir, fn);
  }
}

function tokenUsageRowToProtocol(row: TokenUsageDbRow): LocalTokenUsageRow {
  return {
    id: numericOrZero(row.id),
    sessionId: row.session_id ?? '',
    agentName: row.agent_name ?? '',
    frameworkType: row.framework_type ?? 'pi-agent',
    turnId: row.turn_id ?? null,
    model: row.model ?? null,
    ts: numericOrZero(row.ts),
    inputTokens: numericOrZero(row.input_tokens),
    outputTokens: numericOrZero(row.output_tokens),
    reasoningTokens: numericOrZero(row.reasoning_tokens),
    cacheReadTokens: numericOrZero(row.cache_read_tokens),
    cacheWriteTokens: numericOrZero(row.cache_write_tokens),
    costUsd:
      typeof row.cost_usd === 'number' && Number.isFinite(row.cost_usd) ? row.cost_usd : null,
    raw: row.raw ?? null,
  };
}

function tokenUsageSummaryToProtocol(
  row: TokenUsageSummaryDbRow | undefined,
): LocalTokenUsageSummary {
  const inputTokens = numericOrZero(row?.input);
  const outputTokens = numericOrZero(row?.output);
  const reasoningTokens = numericOrZero(row?.reasoning);
  const cacheReadTokens = numericOrZero(row?.cacheRead);
  const cacheWriteTokens = numericOrZero(row?.cacheWrite);
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + reasoningTokens,
    costUsd: numericOrZero(row?.cost),
    turns: numericOrZero(row?.turns),
  };
}

function buildTokenUsageWhere(opts: {
  agentName?: string;
  agentNames?: readonly string[];
  sessionId?: string;
  from?: number;
  to?: number;
}): { where: string[]; params: Array<string | number> } {
  const where = ['1 = 1'];
  const params: Array<string | number> = [];
  const agentNames = normalizeAgentNames(opts.agentNames);
  if (opts.agentNames !== undefined) {
    if (agentNames.length === 0) {
      where.push('0 = 1');
    } else {
      where.push(`agent_name IN (${agentNames.map(() => '?').join(', ')})`);
      params.push(...agentNames);
    }
  } else if (opts.agentName !== undefined) {
    where.push('agent_name = ?');
    params.push(opts.agentName);
  }
  if (opts.sessionId !== undefined) {
    where.push('session_id = ?');
    params.push(opts.sessionId);
  }
  if (opts.from !== undefined) {
    where.push('ts >= ?');
    params.push(opts.from);
  }
  if (opts.to !== undefined) {
    where.push('ts <= ?');
    params.push(opts.to);
  }
  return { where, params };
}

function normalizeAgentNames(agentNames: readonly string[] | undefined): string[] {
  if (agentNames === undefined) return [];
  return [...new Set(agentNames)].filter((name) => name.length > 0);
}

function tokenUsageGroupExpression(groupBy: LocalTokenUsageGroupBy): string {
  switch (groupBy) {
    case 'agent':
      return 'agent_name';
    case 'session':
      return 'session_id';
    case 'model':
      return "COALESCE(model, 'unknown')";
    case 'day':
      return "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')";
  }
}
