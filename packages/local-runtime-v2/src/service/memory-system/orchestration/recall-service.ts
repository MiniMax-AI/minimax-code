import { isMemoryV2Enabled } from '@mavis/config';
import type {
  AccessPolicy,
  MemoryFileStore,
  MemoryListResult,
  MemoryListedSession,
  MemoryReadResult,
  MemoryScopeRow,
  MemoryScopeStatusResult,
  MemoryFileSearchInput,
  MemoryFileSearchOutput,
  MemoryFileReadInput,
  MemoryFileReadOutput,
  MemoryFileResult,
  MemoryStateRepository,
  MemorySummaryResult,
  MemoryUsageResult,
  MemoryV2Config,
  RecallService,
  ScopeKey,
  ScopeMutationCoordinator,
  SessionMemorySource,
  SessionStateRow,
} from '../contracts.js';
import {
  fileFailure,
  isMemoryPath,
  noteFilePath,
  readFileWindow,
  renderStateMirror,
  searchFiles,
} from './memory-files.js';
import { extractDocTitle, renderRulesMirror, renderSessionMirror } from './session-doc.js';

type CursorState = { readonly d: string; readonly s: string };

function encodeCursor(digest: string, sessionId: string): string {
  return Buffer.from(JSON.stringify({ d: digest, s: sessionId })).toString('base64url');
}

function decodeCursor(cursor: string): CursorState | undefined {
  try {
    const obj = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8'));
    if (typeof obj.d === 'string' && typeof obj.s === 'string') return obj;
    return undefined;
  } catch {
    return undefined;
  }
}

export interface MemoryRecallServiceDeps {
  readonly accessPolicy: AccessPolicy;
  readonly repository: MemoryStateRepository;
  readonly fileStore: MemoryFileStore;
  readonly source: SessionMemorySource;
  readonly scopeMutation: ScopeMutationCoordinator;
  readonly config: () => MemoryV2Config;
}

type ScopeResolutionResult =
  | ({ readonly status: 'ok'; readonly scope: MemoryScopeRow } & { readonly scopeKey: ScopeKey })
  | { readonly status: 'scope-unresolved' }
  | { readonly status: 'disabled' }
  | { readonly status: 'empty' }
  | { readonly status: 'unavailable'; readonly reason: 'store-unavailable' };

export class MemoryRecallService implements RecallService {
  constructor(private readonly deps: MemoryRecallServiceDeps) {}

  async loadSummaryForNewTurn(requestSessionId: string): Promise<MemorySummaryResult> {
    try {
      const resolved = await this.resolveScope(requestSessionId);
      if (resolved.status !== 'ok') return resolved;

      const config = this.deps.config();
      if (!config.recallEnabled) return { status: 'disabled' };

      const scope = resolved.scope;
      if (!scope.consolidatedDigest) return { status: 'empty' };

      const markdown = await this.deps.fileStore.readMemorySummary(scope.scopeKey);
      if (!markdown) return { status: 'empty' };

      const firstLine = markdown.split('\n')[0]?.trim();
      if (firstLine !== 'v2') return { status: 'empty' };

      // 长度限制由生成阶段负责，读取侧返回当前完整正文。
      return { status: 'ready', markdown };
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  async getScopeStatus(requestSessionId: string): Promise<MemoryScopeStatusResult> {
    try {
      const ctx = await this.deps.source.readContext(requestSessionId);
      const resolution = this.deps.accessPolicy.resolve({
        contextAvailable: ctx.status === 'found',
        agentName: ctx.status === 'found' ? ctx.canonicalAgentName : undefined,
        projectName: ctx.status === 'found' ? ctx.projectName : undefined,
        workspaceDir: ctx.status === 'found' ? ctx.workspaceDir : undefined,
      });
      if (resolution.status === 'scope-unresolved' || ctx.status !== 'found') {
        return { status: 'scope-unresolved' };
      }

      const scope = await this.deps.repository.getScope(resolution.scopeKey);
      if (!scope) return { status: 'scope-unresolved' };

      const config = this.deps.config();
      const access = this.deps.accessPolicy.evaluate({
        config,
        exclusionReason: undefined,
        rootConversation: ctx.rootConversation,
        sessionCreatedAtMs: ctx.createdAtMs,
        resetAtMs: scope.resetAtMs,
      });

      const work = await this.deps.repository.listReconciliationWork(Date.now());
      const rebuildPending = work.scopesNeedingConsolidation.includes(scope.scopeKey);

      return {
        status: 'ok',
        access,
        rebuildPending,
        resetEpoch: scope.resetEpoch,
        lastConsolidatedAtMs: scope.lastConsolidatedAtMs ?? undefined,
      };
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  async canRecall(requestSessionId: string): Promise<boolean> {
    try {
      const result = await this.resolveScope(requestSessionId);
      return result.status === 'ok' || result.status === 'empty';
    } catch {
      return false;
    }
  }

  async canSubmitNote(requestSessionId: string): Promise<boolean> {
    try {
      if (!isMemoryV2Enabled({ v2: this.deps.config() })) return false;
      const result = await this.resolveScope(requestSessionId, 'note');
      return result.status === 'ok' || result.status === 'empty';
    } catch {
      return false;
    }
  }

  async search(
    input: MemoryFileSearchInput & { readonly requestSessionId: string },
  ): Promise<MemoryFileResult<MemoryFileSearchOutput>> {
    if (typeof input.query !== 'string' || !input.query.trim())
      return fileFailure('invalid-arguments', 'Provide a non-empty query.');
    const path = input.path ?? '';
    if (!isMemoryPath(path, true))
      return fileFailure('invalid-path', 'Use a relative memory path.');
    return this.withFiles(input.requestSessionId, (files) => {
      const selected = new Map(
        [...files].filter(([name]) => path === '' || name === path || name.startsWith(`${path}/`)),
      );
      if (path && selected.size === 0 && !MEMORY_DIRECTORIES.has(path))
        return fileFailure('not-found', 'No readable memory exists at this path.');
      return { status: 'ok', result: searchFiles(selected, input.query) };
    });
  }

  async read(
    input: MemoryFileReadInput & { readonly requestSessionId: string },
  ): Promise<MemoryFileResult<MemoryFileReadOutput>> {
    if (!isMemoryPath(input.path) || MEMORY_DIRECTORIES.has(input.path))
      return fileFailure('invalid-path', 'Choose a relative file path returned by search.');
    return this.withFiles(input.requestSessionId, (files) => {
      const content = files.get(input.path);
      return content === undefined
        ? fileFailure('not-found', 'This memory file is no longer available.')
        : readFileWindow(input.path, content, input.line_offset);
    });
  }

  private async withFiles<T>(
    requestSessionId: string,
    read: (files: ReadonlyMap<string, string>) => MemoryFileResult<T>,
  ): Promise<MemoryFileResult<T>> {
    try {
      const resolved = await this.resolveScope(requestSessionId);
      if (resolved.status === 'empty') return read(new Map());
      if (resolved.status !== 'ok')
        return fileFailure(
          resolved.status === 'disabled' ? 'disabled' : 'store-unavailable',
          'Memory access is unavailable for this session.',
        );
      return await this.deps.scopeMutation.withScopeMutation(resolved.scopeKey, async () => {
        const current = await this.resolveScope(requestSessionId);
        if (current.status !== 'ok')
          return fileFailure(
            current.status === 'disabled' ? 'disabled' : 'store-unavailable',
            'Memory access changed.',
          );
        return read(await this.fileCatalog(current.scope));
      });
    } catch {
      return fileFailure('store-unavailable', 'Memory could not be read. Try again later.');
    }
  }

  private async fileCatalog(scope: MemoryScopeRow): Promise<ReadonlyMap<string, string>> {
    const files = new Map<string, string>();
    const rows = await this.deps.repository.selectCurrentSessions({
      scopeKey: scope.scopeKey,
      createdAfterMs: scope.resetAtMs,
      maxSessions: this.deps.config().maxSelectedSessions,
    });
    for (const row of rows) {
      files.set(`sessions/${row.sessionId}.md`, renderStateMirror(row));
      if (row.forgetRules !== undefined)
        files.set(
          `sessions/${row.sessionId}.rules.md`,
          renderRulesMirror({
            sessionId: row.sessionId,
            updatedAtMs: row.updatedAtMs,
            rules: row.forgetRules,
          }),
        );
    }
    for (const note of await this.deps.repository.listAdHocNotes(scope.scopeKey))
      files.set(noteFilePath(note.sessionId), renderStateMirror(note));
    if (scope.consolidatedDigest) {
      // 发布文件损坏不影响 DB 中普通文档与请求的可读性。
      try {
        const index = await this.deps.fileStore.readMemoryIndex(scope.scopeKey);
        if (index?.trim()) files.set('MEMORY.md', index);
      } catch {
        /* 文件由后台恢复。 */
      }
      try {
        const summary = await this.deps.fileStore.readMemorySummary(scope.scopeKey);
        if (summary?.split('\n')[0]?.trim() === 'v2') files.set('memory_summary.md', summary);
      } catch {
        /* 文件由后台恢复。 */
      }
    }
    return new Map([...files].sort(([a], [b]) => comparePaths(a, b)));
  }

  async readSessionMemory(input: {
    readonly requestSessionId: string;
    readonly sessionId: string;
  }): Promise<MemoryReadResult> {
    try {
      const resolved = await this.resolveScope(input.requestSessionId, 'manage');
      // 尚未建立 scope 行等价于该 Session 没有可读记忆；MemoryReadResult 用 not-found
      // 表达这一分支,没有 empty。
      if (resolved.status === 'empty') return { status: 'not-found' };
      if (resolved.status !== 'ok') return resolved;

      const scope = resolved.scope;

      const state = await this.deps.repository.getSessionState(scope.scopeKey, input.sessionId);
      if (!state || state.exclusionReason || state.content === undefined) {
        return { status: 'not-found' };
      }

      // 详情从 content 拼装（§5.7），与镜像字节一致，不依赖镜像文件在场。
      return {
        status: 'ok',
        markdown: renderMirror(state),
        ...(state.forgetRules !== undefined
          ? {
              rulesMarkdown: renderRulesMirror({
                sessionId: state.sessionId,
                updatedAtMs: state.updatedAtMs,
                rules: state.forgetRules,
              }),
            }
          : {}),
        outputDigest: state.outputDigest,
      };
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  async listSessionMemories(input: {
    readonly requestSessionId: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<MemoryListResult> {
    try {
      const resolved = await this.resolveScope(input.requestSessionId, 'manage');
      if (resolved.status !== 'ok') return mapListResolution(resolved);

      const scope = resolved.scope;
      const pageRevision = scope.consolidatedDigest ?? `epoch:${scope.resetEpoch}`;

      const cursorState = input.cursor ? decodeCursor(input.cursor) : undefined;
      if (input.cursor && cursorState?.d !== pageRevision) {
        // 整理完成后游标失效：返回空页，前端重新从首页拉取(§5.7)。
        return { status: 'ok', sessions: [], nextCursor: undefined };
      }

      const config = this.deps.config();
      const rows = await this.deps.repository.selectCurrentSessions({
        scopeKey: scope.scopeKey,
        createdAfterMs: scope.resetAtMs,
        maxSessions: config.maxSelectedSessions,
      });
      const limit = Math.max(1, Math.min(input.limit ?? 50, 200));
      const notes = await this.deps.repository.listAdHocNotes(scope.scopeKey);
      const { page, hasMore } = paginateSelection([...notes, ...rows], cursorState, limit);
      const last = page[page.length - 1];

      return {
        status: 'ok',
        sessions: page.map(toListedSession),
        nextCursor: hasMore && last ? encodeCursor(pageRevision, last.sessionId) : undefined,
      };
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  async recordUsage(input: {
    readonly requestSessionId: string;
    readonly sourceSessionIds: readonly string[];
    readonly usedAtMs: number;
  }): Promise<MemoryUsageResult> {
    try {
      const resolved = await this.resolveScope(input.requestSessionId);
      if (resolved.status === 'scope-unresolved') return { status: 'scope-unresolved' };
      if (resolved.status === 'empty' || resolved.status === 'disabled') {
        return { status: 'updated' };
      }
      if (resolved.status !== 'ok') {
        return { status: 'unavailable', reason: 'store-unavailable' };
      }

      const scope = resolved.scope;
      // 存在且同 scope 的行推进，其余忽略并计数上报(§5.7 引用协议)。
      await this.deps.scopeMutation.withScopeMutation(scope.scopeKey, async () => {
        await this.deps.repository.recordUsage({
          scopeKey: scope.scopeKey,
          sourceSessionIds: input.sourceSessionIds,
          usedAtMs: input.usedAtMs,
        });
      });

      return { status: 'updated' };
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  private async resolveScope(
    requestSessionId: string,
    mode: 'recall' | 'manage' | 'note' = 'recall',
  ): Promise<ScopeResolutionResult> {
    const ctx = await this.deps.source.readContext(requestSessionId);
    if (ctx.status !== 'found') return { status: 'scope-unresolved' };
    const resolution = this.deps.accessPolicy.resolve({
      contextAvailable: true,
      agentName: ctx.canonicalAgentName,
      projectName: ctx.projectName,
      workspaceDir: ctx.workspaceDir,
    });
    if (resolution.status === 'scope-unresolved') {
      return { status: 'scope-unresolved' };
    }

    const scope = await this.deps.repository.getScope(resolution.scopeKey);
    if (mode !== 'manage') {
      const state = scope
        ? await this.deps.repository.getSessionState(scope.scopeKey, requestSessionId)
        : undefined;
      const access = this.deps.accessPolicy.evaluate({
        config:
          mode === 'note' ? { ...this.deps.config(), recallEnabled: true } : this.deps.config(),
        exclusionReason: state?.exclusionReason,
        rootConversation: ctx.rootConversation,
        sessionCreatedAtMs: ctx.createdAtMs,
        resetAtMs: scope?.resetAtMs ?? 0,
      });
      if (!access.canRecall || ctx.memoryPolicy?.recallEnabled === false)
        return { status: 'disabled' };
    }
    if (!scope) return { status: 'empty' };
    return { status: 'ok', scope, scopeKey: scope.scopeKey };
  }
}

const MEMORY_DIRECTORIES = new Set([
  'sessions',
  'extensions',
  'extensions/ad_hoc',
  'extensions/ad_hoc/notes',
]);

function mapListResolution(
  resolved: Exclude<ScopeResolutionResult, { readonly status: 'ok' }>,
): MemoryListResult {
  switch (resolved.status) {
    case 'scope-unresolved':
      return { status: 'scope-unresolved' };
    case 'disabled':
    case 'empty':
      return { status: 'empty' };
    case 'unavailable':
      return resolved;
  }
}

function renderMirror(state: SessionStateRow): string {
  return renderSessionMirror(
    {
      sessionId: state.sessionId,
      sourceRevision: state.sourceRevision,
      sourceDigest: state.sourceDigest,
      capturedAtMs: state.capturedAtMs,
      agentName: state.agentName,
      projectName: state.projectName,
      workspaceDir: state.workspaceDir,
    },
    state.content ?? '',
  );
}

/** 基于选集顺序的游标分页；游标已在调用方按 consolidatedDigest 校验过（§5.7）。 */
function paginateSelection(
  rows: readonly SessionStateRow[],
  cursorState: CursorState | undefined,
  limit: number,
): { readonly page: readonly SessionStateRow[]; readonly hasMore: boolean } {
  let startIndex = 0;
  if (cursorState) {
    const at = rows.findIndex((row) => row.sessionId === cursorState.s);
    startIndex = at === -1 ? rows.length : at + 1;
  }
  return {
    page: rows.slice(startIndex, startIndex + limit),
    hasMore: startIndex + limit < rows.length,
  };
}

function toListedSession(state: SessionStateRow): MemoryListedSession {
  return {
    sourceSessionId: state.sessionId,
    title: extractDocTitle(state.content ?? ''),
    byteSize: Buffer.byteLength(state.content ?? '', 'utf8'),
    hasForgetRules: state.forgetRules !== undefined,
    capturedAtMs: state.capturedAtMs,
    lastUsedAtMs: state.lastUsedAtMs ?? undefined,
  };
}

function comparePaths(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
