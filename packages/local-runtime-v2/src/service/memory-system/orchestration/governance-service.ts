import { isMemoryV2Enabled } from '@mavis/config';
import { logger } from '@mavis/shared/local-runtime-logging';
import { createHash } from 'node:crypto';

import type {
  AccessPolicy,
  AdHocNoteResult,
  GovernanceResult,
  GovernanceService,
  MemoryFileStore,
  MemoryStateRepository,
  MemoryV2Config,
  ModelGateway,
  ResetResult,
  RetentionResult,
  ScopeKey,
  ScopeMutationCoordinator,
  SessionMemorySource,
  SessionStateRow,
} from '../contracts.js';
import type { MemoryDiagnosticRecorder } from '../contracts/diagnostics.js';
import {
  editSummaryAndBaseline,
  fileFailure,
  noteFilePath,
  renderStateMirror,
  type SummaryEditOutcome,
} from './memory-files.js';
import {
  dropRequestLineEdit,
  insertSummaryRequestLine,
  removeEntriesBySource,
  removeLinesMatching,
} from './artifact-edit.js';
import { MIN_CONSOLIDATION_CONTEXT_WINDOW } from './consolidation-service.js';
import { computeOutputDigest, renderRulesMirror, renderSessionMirror } from './session-doc.js';

/** 整会话遗忘写入的排除原因；同时是 §2.3 资格检查的程序级挡板。 */
const USER_FORGOTTEN_REASON = 'user-forgotten';

export interface MemoryGovernanceServiceDeps {
  readonly accessPolicy: AccessPolicy;
  readonly repository: MemoryStateRepository;
  readonly fileStore: MemoryFileStore;
  readonly source: SessionMemorySource;
  readonly scopeMutation: ScopeMutationCoordinator;
  readonly config: () => MemoryV2Config;
  readonly model: ModelGateway;
  /**
   * (sessionId, turnId) 是否是已核对根身份的真实用户输入 Turn。装配期由 Turn 观察者回填，
   * 观察者依赖 Reconciler 而 Reconciler 依赖本服务，只能用这个后置注入点打破构造环。
   */
  readonly isRootInputTurn: (sessionId: string, turnId: string) => boolean;
  readonly nowMs: () => number;
  readonly diagnostics?: MemoryDiagnosticRecorder;
}

export class MemoryGovernanceService implements GovernanceService {
  constructor(private readonly deps: MemoryGovernanceServiceDeps) {}

  /** 显式请求独立持久化，语义交给后续增量整理。 */
  async addAdHocNote(input: {
    readonly requestSessionId: string;
    readonly toolCallId: string;
    readonly turnId: string;
    readonly note: string;
  }): Promise<AdHocNoteResult> {
    if (typeof input.note !== 'string' || !input.note.trim() || !input.toolCallId) {
      return fileFailure(
        'invalid-arguments',
        'Provide a non-empty note and a trusted tool call identity.',
      );
    }
    const config = this.deps.config();
    const content = renderNoteDocument('user-request', input.note);
    if (Buffer.byteLength(content, 'utf8') > config.maxSessionDocBytes)
      return fileFailure('invalid-arguments', 'This request exceeds the note size limit.');
    try {
      const ctx = await this.deps.source.readContext(input.requestSessionId);
      if (ctx.status !== 'found')
        return fileFailure('store-unavailable', 'The requesting session is unavailable.');
      const resolution = this.deps.accessPolicy.resolve({
        contextAvailable: true,
        agentName: ctx.canonicalAgentName,
        projectName: ctx.projectName,
        workspaceDir: ctx.workspaceDir,
      });
      if (resolution.status !== 'resolved')
        return fileFailure('store-unavailable', 'Memory scope is unavailable.');
      const scopeKey = resolution.scopeKey;
      return await this.deps.scopeMutation.withScopeMutation(
        scopeKey,
        async () => {
          const existingScope = await this.deps.repository.getScope(scopeKey);
          const requestState = await this.deps.repository.getSessionState(
            scopeKey,
            input.requestSessionId,
          );
          const access = this.deps.accessPolicy.evaluate({
            config: { ...config, recallEnabled: isMemoryV2Enabled({ v2: config }) },
            exclusionReason: requestState?.exclusionReason,
            rootConversation: ctx.rootConversation,
            sessionCreatedAtMs: ctx.createdAtMs,
            resetAtMs: existingScope?.resetAtMs ?? 0,
          });
          if (!access.canRecall || ctx.memoryPolicy?.recallEnabled === false)
            return fileFailure('disabled', 'Memory is disabled for this session.');
          const scope = existingScope ?? (await this.deps.repository.ensureScope(scopeKey));
          const noteSessionId = `note-${createHash('sha256')
            .update(
              JSON.stringify([
                scopeKey,
                scope.resetEpoch,
                input.requestSessionId,
                input.toolCallId,
              ]),
            )
            .digest('hex')}`;
          const meta = {
            sessionId: noteSessionId,
            sourceRevision: 'ad-hoc',
            sourceDigest: sha256Base64Url(input.note),
            capturedAtMs: this.deps.nowMs(),
            agentName: resolution.annotations.agentName,
            projectName: resolution.annotations.projectName,
            workspaceDir: resolution.annotations.workspaceDir,
          };
          const mirror = renderSessionMirror(meta, content);
          const commit = await this.deps.repository.createAdHocNote({
            scopeKey,
            sessionId: noteSessionId,
            expectedResetEpoch: scope.resetEpoch,
            expectedSourceRevision: undefined,
            sessionCreatedAtMs: meta.capturedAtMs,
            sourceRevision: meta.sourceRevision,
            sourceDigest: meta.sourceDigest,
            captureContractId: 'ad-hoc-note',
            outputDigest: computeOutputDigest(mirror),
            content,
            agentName: meta.agentName,
            projectName: meta.projectName,
            workspaceDir: meta.workspaceDir,
            capturedAtMs: meta.capturedAtMs,
          });
          if (commit === 'stale-epoch')
            return fileFailure('store-unavailable', 'Memory was reset during this request.');
          if (commit === 'conflicting-call')
            return fileFailure(
              'invalid-arguments',
              'This call identity already belongs to a different or removed request.',
            );
          await this.settleNoteCommit({
            scopeKey,
            noteSessionId,
            mirror,
            commit,
            note: input.note,
            projectLabel: ctx.projectName ?? ctx.workspaceDir,
            publishSummary: this.deps.isRootInputTurn(input.requestSessionId, input.turnId),
          });
          return {
            status: 'ok',
            result: { status: 'saved', path: noteFilePath(noteSessionId) },
          } as const;
        },
        { requestWakeOnComplete: true },
      );
    } catch {
      return fileFailure(
        'store-unavailable',
        'The memory request could not be saved. Try again later.',
      );
    }
  }

  /**
   * note 落库之后的收尾：补写镜像，并把请求写进已发布摘要。两步都是 best-effort——
   * note 已经持久化，失败只发诊断事件，由协调器与后续整理收敛(§5.18)。
   */
  private async settleNoteCommit(input: {
    readonly scopeKey: ScopeKey;
    readonly noteSessionId: string;
    readonly mirror: string;
    readonly commit: 'committed' | 'unchanged';
    readonly note: string;
    readonly projectLabel: string | undefined;
    readonly publishSummary: boolean;
  }): Promise<void> {
    try {
      const stored =
        input.commit === 'unchanged'
          ? await this.deps.repository.getSessionState(input.scopeKey, input.noteSessionId)
          : undefined;
      await this.deps.fileStore.writeAdHocNoteMirror(
        input.scopeKey,
        `${input.noteSessionId}.md`,
        stored ? renderStateMirror(stored) : input.mirror,
      );
    } catch {
      /* 持久化已完成，镜像交给协调器恢复。 */
    }
    if (input.commit !== 'committed') return;
    try {
      await this.publishNoteRequest(input);
    } catch (error) {
      this.noteWarn(input.noteSessionId, 'note.summary-failed', String(error));
    }
  }

  /**
   * 把这条记忆请求写进已发布摘要的「## 记忆请求」节，并对基线中的摘要行做同样的插入(§5.18)。
   * 新开的会话读摘要即可看到用户要求；整理把它当成已有内容，归置 note 后按 prompt 规则删行。
   * 基线做同样的插入而不是抄磁盘内容，用户在上次整理后的手改才保持"相对基线的修改"身份。
   *
   * 四道前置条件各自对应一种"写了也没人看"或"写了会被误当成手改"的情况：
   * 非真实用户输入的根会话 Turn（子 agent 与纯工具链触发的保存）、记忆写入关闭、
   * 整理模型窗口不足（整理跑不起来，请求行会一直悬在摘要里）、以及还没有已发布摘要。
   * 任一不满足都只保存 note，由后续整理归置。
   */
  private async publishNoteRequest(input: {
    readonly scopeKey: ScopeKey;
    readonly noteSessionId: string;
    readonly note: string;
    readonly projectLabel: string | undefined;
    readonly publishSummary: boolean;
  }): Promise<void> {
    const { scopeKey, noteSessionId } = input;
    const blocked = await this.summaryWriteBlocker(input);
    if (blocked) return this.noteSkip(noteSessionId, blocked);
    const config = this.deps.config();

    // 召回只在已发布摘要时读摘要；还没有完成视图的用户等首次整理即可，本次保存会触发它。
    const scope = await this.deps.repository.getScope(scopeKey);
    if (scope?.consolidatedDigest === undefined)
      return this.noteSkip(noteSessionId, 'no-published-summary');

    const notePath = noteFilePath(noteSessionId);
    const outcome = await editSummaryAndBaseline(
      this.deps,
      scopeKey,
      (markdown) => {
        const inserted = insertSummaryRequestLine({
          summaryMarkdown: markdown,
          note: input.note,
          notePath,
          projectLabel: input.projectLabel,
          maxSummaryTokens: config.maxSummaryInjectionTokens,
        });
        if (inserted.status === 'inserted')
          return { status: 'changed', markdown: inserted.markdown };
        if (inserted.status === 'rejected') return inserted;
        return { status: 'unchanged' };
      },
      { requireBoth: true },
    );
    this.reportSummaryEdit(noteSessionId, outcome, {
      disk: 'note.summary-skipped',
      baseline: 'note.summary-baseline-rejected',
    });
  }

  /**
   * 摘要编辑的结果统一留痕：前置条件缺失记 info，拒绝与基线并发改写记 warn。
   * 磁盘已写而基线未同步时，这一行在整理看来是手改，按 prompt 规则 12 删除。
   */
  private reportSummaryEdit(
    noteSessionId: string,
    outcome: SummaryEditOutcome,
    rejectedEvents: { readonly disk: string; readonly baseline: string },
  ): void {
    if (outcome.status === 'ok') return;
    if (outcome.status === 'missing') return this.noteSkip(noteSessionId, outcome.reason);
    if (outcome.status === 'rejected')
      return this.noteWarn(noteSessionId, rejectedEvents[outcome.side], outcome.reason);
    this.noteWarn(noteSessionId, 'note.summary-baseline-stale', outcome.reason);
  }

  /** 摘要写入的前置条件；返回 undefined 表示可以写，否则是跳过原因。 */
  private async summaryWriteBlocker(input: {
    readonly publishSummary: boolean;
  }): Promise<string | undefined> {
    if (!input.publishSummary) return 'not-root-input-turn';
    const config = this.deps.config();
    // 保存入口按 V2 启用放行 note（召回关闭也能排队），摘要只有召回开启时才会注入新会话。
    if (!config.recallEnabled) return 'recall-disabled';
    if (!config.writeEnabled) return 'write-disabled';
    const contract = await this.deps.model.resolveContract('consolidation');
    return contract.contextWindow < MIN_CONSOLIDATION_CONTEXT_WINDOW
      ? 'model-context-too-small'
      : undefined;
  }

  /** 前置条件不满足：note 已保存，摘要这条通道本次不写。属于预期状态，记 info 不告警。 */
  private noteSkip(noteSessionId: string, reason: string): void {
    this.event('note.summary-skipped', { noteSessionId, reason });
    logger.info({ noteSessionId, reason }, '[memory-v2] note summary write skipped');
  }

  /** 写摘要这条通道确实失败了：note 仍在，摘要没拿到这一行。只记身份与原因，不记正文。 */
  private noteWarn(noteSessionId: string, event: string, reason: string): void {
    this.event(event, { noteSessionId, reason });
    logger.warn({ noteSessionId, event, reason }, '[memory-v2] note summary write failed');
  }

  /**
   * 删除会话的文档镜像。note-* 还要顺带撤掉摘要里指向它的请求行——遗忘、排除、留存清理与
   * 会话删除都经过这里，note 消失后摘要不会留下一条指向已删文件的请求(§5.18)。
   */
  private async deleteDocumentMirror(scopeKey: ScopeKey, sessionId: string): Promise<void> {
    if (sessionId.startsWith('note-')) {
      await this.deps.fileStore.deleteAdHocNoteMirror(scopeKey, `${sessionId}.md`);
      await this.dropSummaryRequestLines(scopeKey, sessionId);
    }
    await this.deps.fileStore.deleteSessionMemory(scopeKey, sessionId);
  }

  /**
   * 磁盘摘要与基线摘要各删一次同一个 note 的请求行。best-effort：失败只留痕，不打断调用方
   * 后续的清理步骤；没删掉的行由下一轮整理按规则 12「note 已被移除」删除。
   */
  private async dropSummaryRequestLines(scopeKey: ScopeKey, noteSessionId: string): Promise<void> {
    try {
      const outcome = await editSummaryAndBaseline(this.deps, scopeKey, (markdown) =>
        dropRequestLineEdit(markdown, noteSessionId),
      );
      this.reportSummaryEdit(noteSessionId, outcome, {
        disk: 'note.summary-cleanup-rejected',
        baseline: 'note.summary-cleanup-rejected',
      });
    } catch (error) {
      this.noteWarn(noteSessionId, 'note.summary-cleanup-failed', String(error));
    }
  }

  async forgetContent(input: {
    readonly requestSessionId: string;
    readonly sourceSessionId?: string;
    readonly targetText: string;
  }): Promise<GovernanceResult> {
    const targetText = input.targetText.trim();
    if (targetText.length === 0) return { status: 'content-not-found' };
    try {
      const scopeKey = await this.resolveScopeKey(input.requestSessionId);
      if (!scopeKey) return { status: 'scope-unresolved' };

      return await this.deps.scopeMutation.withScopeMutation(
        scopeKey,
        async () => {
          const scope = await this.deps.repository.getScope(scopeKey);
          if (!scope) return { status: 'scope-unresolved' as const };
          const now = this.deps.nowMs();
          let hit = false;

          // 1) 有来源会话时：编辑 content 并追加遗忘规则，两者同一事务(§5.8)。
          if (input.sourceSessionId !== undefined) {
            hit = await this.forgetInSessionDoc({
              scopeKey,
              resetEpoch: scope.resetEpoch,
              sessionId: input.sourceSessionId,
              targetText,
              now,
            });
          }

          // 2) 程序直编两份视图，立即移除逐字目标(§5.8)。
          hit = (await this.editArtifact(scopeKey, 'index', targetText)) || hit;
          hit = (await this.editArtifact(scopeKey, 'summary', targetText)) || hit;

          if (!hit) return { status: 'content-not-found' as const };
          return { status: 'accepted-for-rebuild' as const, scopeKey };
        },
        { requestWakeOnComplete: true },
      );
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  /**
   * 编辑来源会话文档并追加遗忘规则，两者同一事务；返回是否落实了本次遗忘。
   * 提供 sourceSessionId 时无论正文是否命中都追加规则——遗忘意图本身值得记录(§5.8)。
   */
  private async forgetInSessionDoc(edit: {
    readonly scopeKey: ScopeKey;
    readonly resetEpoch: number;
    readonly sessionId: string;
    readonly targetText: string;
    readonly now: number;
  }): Promise<boolean> {
    const state = await this.deps.repository.getSessionState(edit.scopeKey, edit.sessionId);
    if (!state) return false;
    const newContent = contentAfterRemoval(state.content, edit.targetText);
    const mirror =
      newContent === undefined ? undefined : renderSessionMirror(mirrorMeta(state), newContent);
    const rule = renderForgetRule(edit.targetText, edit.now);
    const commit = await this.deps.repository.applyContentEdit({
      scopeKey: edit.scopeKey,
      sessionId: edit.sessionId,
      expectedResetEpoch: edit.resetEpoch,
      expectedOutputDigest: state.outputDigest,
      newContent,
      newOutputDigest: computeOutputDigest(mirror),
      appendForgetRule: rule,
      exclusionReason: undefined,
      updatedAtMs: edit.now,
    });
    if (commit !== 'committed') return false;
    await this.materializeSession(edit.scopeKey, edit.sessionId, mirror, {
      ...state,
      forgetRules: appendRule(state.forgetRules, rule),
      updatedAtMs: edit.now,
    });
    return true;
  }

  async forgetSession(input: {
    readonly requestSessionId: string;
    readonly sourceSessionId: string;
  }): Promise<GovernanceResult> {
    try {
      const scopeKey = await this.resolveScopeKey(input.requestSessionId);
      if (!scopeKey) return { status: 'scope-unresolved' };

      return await this.deps.scopeMutation.withScopeMutation(
        scopeKey,
        async () => {
          const scope = await this.deps.repository.getScope(scopeKey);
          if (!scope) return { status: 'scope-unresolved' as const };
          const now = this.deps.nowMs();
          const rule = renderForgetSessionRule(now);

          const state = await this.deps.repository.getSessionState(scopeKey, input.sourceSessionId);
          if (state) {
            // 清空文档 + 追加规则 + 程序级排除，同一事务(§5.8)。
            await this.deps.repository.applyContentEdit({
              scopeKey,
              sessionId: input.sourceSessionId,
              expectedResetEpoch: scope.resetEpoch,
              expectedOutputDigest: state.outputDigest,
              newContent: undefined,
              newOutputDigest: computeOutputDigest(undefined),
              appendForgetRule: rule,
              exclusionReason: USER_FORGOTTEN_REASON,
              updatedAtMs: now,
            });
          } else {
            // 无状态行时插入排除桩，防止后续抽取(§5.12)。
            await this.deps.repository.excludeSession({
              scopeKey,
              sessionId: input.sourceSessionId,
              expectedSourceRevision: undefined,
              reason: USER_FORGOTTEN_REASON,
              updatedAtMs: now,
            });
          }

          // 直编索引：删除来源标注为该会话的条目；摘要留待重建收敛(§5.8)。
          const index = await this.deps.fileStore.readMemoryIndex(scopeKey);
          if (index !== undefined) {
            const edited = removeEntriesBySource(index, new Set([input.sourceSessionId]));
            if (edited.removed > 0) {
              await this.deps.fileStore.writeMemoryIndex(scopeKey, edited.markdown);
            }
          }

          try {
            await this.deleteDocumentMirror(scopeKey, input.sourceSessionId);
            const updated = await this.deps.repository.getSessionState(
              scopeKey,
              input.sourceSessionId,
            );
            if (updated?.forgetRules !== undefined) {
              await this.deps.fileStore.writeSessionRules(
                scopeKey,
                input.sourceSessionId,
                renderRulesMirror({
                  sessionId: input.sourceSessionId,
                  updatedAtMs: updated.updatedAtMs,
                  rules: updated.forgetRules,
                }),
              );
            }
          } catch {
            // 镜像收敛由 Reconciler 兜底(§6.4)。
          }

          return { status: 'accepted-for-rebuild' as const, scopeKey };
        },
        { requestWakeOnComplete: true },
      );
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  async resetScope(input: {
    readonly requestSessionId: string;
    readonly confirmed: true;
  }): Promise<ResetResult> {
    try {
      const scopeKey = await this.resolveScopeKey(input.requestSessionId);
      if (!scopeKey) return { status: 'scope-unresolved' };
      return await this.resetScopeByKey(scopeKey, {
        deleteLegacySnapshot: true,
        requestWakeOnComplete: true,
      });
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  /**
   * 在作用域互斥区内 Reset 指定作用域：建行、推进纪元并清空状态，再删除作用域文件。存储失败时抛错，
   * 由调用方决定如何报告。用户发起的 Reset 与静默引导共用这一段，差别都在参数上：
   * - `deleteLegacySnapshot`：同时删除旧记忆迁移用的用户资料副本。用户 Reset 传 true；静默引导随后
   *   要迁移旧记忆，传 false。
   * - `requestWakeOnComplete`：提交后申请一轮维护协调。静默引导本身在协调轮次中执行，传 false。
   */
  async resetScopeByKey(
    scopeKey: ScopeKey,
    options: { readonly deleteLegacySnapshot: boolean; readonly requestWakeOnComplete: boolean },
  ): Promise<Extract<ResetResult, { status: 'reset' }>> {
    return this.deps.scopeMutation.withScopeMutation(
      scopeKey,
      async () => {
        await this.deps.repository.ensureScope(scopeKey);
        const resetRow = await this.deps.repository.resetScope({
          scopeKey,
          requestedAtMs: this.deps.nowMs(),
        });
        let filesDeleted = false;
        try {
          await this.deps.fileStore.deleteScopeFiles(scopeKey);
          filesDeleted = true;
        } catch {
          // 清空纪元已经提交，文件清理由下一次协调唤醒重试。
        }
        if (options.deleteLegacySnapshot) await this.deleteLegacyUserSnapshot();
        return {
          status: 'reset' as const,
          scopeKey: resetRow.scopeKey,
          resetEpoch: resetRow.resetEpoch,
          filesDeleted,
        };
      },
      { requestWakeOnComplete: options.requestWakeOnComplete },
    );
  }

  /** Reset 即清空：旧记忆迁移随纪元变化停止，用户资料的迁移副本一并删除。 */
  private async deleteLegacyUserSnapshot(): Promise<void> {
    try {
      await this.deps.fileStore.deleteLegacyUserSnapshot();
    } catch {
      // 副本不参与召回，删除失败不影响 Reset 结果。
    }
  }

  async excludeSession(input: {
    readonly requestSessionId: string;
    readonly reason: string;
  }): Promise<GovernanceResult> {
    try {
      const scopeKey = await this.resolveScopeKey(input.requestSessionId);
      if (!scopeKey) return { status: 'scope-unresolved' };
      const scope = await this.deps.repository.getScope(scopeKey);
      if (!scope) return { status: 'scope-unresolved' };

      return await this.deps.scopeMutation.withScopeMutation(
        scopeKey,
        async () => {
          const state = await this.deps.repository.getSessionState(
            scopeKey,
            input.requestSessionId,
          );

          const now = this.deps.nowMs();
          const result = await this.deps.repository.excludeSession({
            scopeKey,
            sessionId: input.requestSessionId,
            expectedSourceRevision: state?.sourceRevision,
            reason: input.reason,
            updatedAtMs: now,
          });

          if (result === 'stale-input') return { status: 'unchanged' as const };

          try {
            await this.deleteDocumentMirror(scopeKey, input.requestSessionId);
          } catch {
            // Best-effort file deletion
          }

          return { status: 'accepted-for-rebuild' as const, scopeKey };
        },
        { requestWakeOnComplete: true },
      );
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  async onSessionDeleted(input: { readonly requestSessionId: string }): Promise<GovernanceResult> {
    try {
      const scopeKey = await this.resolveScopeKey(input.requestSessionId);
      if (!scopeKey) return { status: 'scope-unresolved' };
      const scope = await this.deps.repository.getScope(scopeKey);
      if (!scope) return { status: 'unchanged' };

      return await this.deps.scopeMutation.withScopeMutation(
        scopeKey,
        async () => {
          const result = await this.deps.repository.deleteSessionState({
            scopeKey,
            sessionId: input.requestSessionId,
          });

          try {
            await this.deleteDocumentMirror(scopeKey, input.requestSessionId);
            await this.deps.fileStore.deleteSessionRules(scopeKey, input.requestSessionId);
          } catch {
            // Best-effort
          }

          if (result === 'unchanged') return { status: 'unchanged' as const };
          return { status: 'accepted-for-rebuild' as const, scopeKey };
        },
        { requestWakeOnComplete: true },
      );
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  async applyRetention(input: {
    readonly nowMs: number;
    readonly retentionDays: number;
    readonly limit: number;
  }): Promise<RetentionResult> {
    try {
      const expired = await this.deps.repository.listExpiredSessionCandidates({
        nowMs: input.nowMs,
        retentionDays: input.retentionDays,
        limit: input.limit,
      });
      // §5.18 生命周期豁免：ad-hoc note 是长期变更单，仅 Reset 清除。
      const candidates = expired.filter((c) => !c.sessionId.startsWith('note-'));

      if (candidates.length === 0) {
        return { status: 'completed', prunedSessions: [], affectedScopeKeys: [] };
      }

      const byScope = new Map<ScopeKey, string[]>();
      for (const c of candidates) {
        let list = byScope.get(c.scopeKey);
        if (!list) {
          list = [];
          byScope.set(c.scopeKey, list);
        }
        list.push(c.sessionId);
      }

      const cutoffMs = input.nowMs - input.retentionDays * 24 * 60 * 60 * 1000;
      const allPruned: { readonly scopeKey: ScopeKey; readonly sessionId: string }[] = [];
      const affectedScopes: ScopeKey[] = [];

      for (const [scopeKey, sessionIds] of byScope) {
        await this.deps.scopeMutation.withScopeMutation(
          scopeKey,
          async () => {
            const pruneResult = await this.deps.repository.pruneExpired({
              scopeKey,
              sessionIds,
              cutoffAtMs: cutoffMs,
            });

            for (const sid of pruneResult.prunedSessionIds) {
              try {
                await this.deleteDocumentMirror(scopeKey, sid);
                await this.deps.fileStore.deleteSessionRules(scopeKey, sid);
              } catch {
                // Best-effort
              }
              allPruned.push({ scopeKey, sessionId: sid });
            }

            if (pruneResult.prunedSessionIds.length > 0) {
              affectedScopes.push(scopeKey);
            }
          },
          { requestWakeOnComplete: true },
        );
      }

      return {
        status: 'completed',
        prunedSessions: allPruned,
        affectedScopeKeys: affectedScopes,
      };
    } catch {
      return { status: 'unavailable', reason: 'store-unavailable' };
    }
  }

  private async resolveScopeKey(requestSessionId: string): Promise<ScopeKey | undefined> {
    const ctx = await this.deps.source.readContext(requestSessionId);
    const resolution = this.deps.accessPolicy.resolve({
      contextAvailable: ctx.status === 'found',
      agentName: ctx.status === 'found' ? ctx.canonicalAgentName : undefined,
      projectName: ctx.status === 'found' ? ctx.projectName : undefined,
      workspaceDir: ctx.status === 'found' ? ctx.workspaceDir : undefined,
    });
    return resolution.status === 'resolved' ? resolution.scopeKey : undefined;
  }

  /** 视图直编：命中行删除，temp + rename 完整替换；摘要首行 v2 始终保留(§5.8)。 */
  private async editArtifact(
    scopeKey: ScopeKey,
    kind: 'index' | 'summary',
    targetText: string,
  ): Promise<boolean> {
    const current =
      kind === 'index'
        ? await this.deps.fileStore.readMemoryIndex(scopeKey)
        : await this.deps.fileStore.readMemorySummary(scopeKey);
    if (current === undefined) return false;

    let head = '';
    let body = current;
    if (kind === 'summary') {
      const newline = current.indexOf('\n');
      head = newline === -1 ? current : current.slice(0, newline + 1);
      body = newline === -1 ? '' : current.slice(newline + 1);
    }
    const edited = removeLinesMatching(body, targetText);
    if (edited.removed === 0) return false;

    await this.deps.repository.markGovernanceChange(scopeKey);
    const next = `${head}${edited.markdown}`;
    if (kind === 'index') await this.deps.fileStore.writeMemoryIndex(scopeKey, next);
    else await this.deps.fileStore.writeMemorySummary(scopeKey, next);
    return true;
  }

  private event(event: string, payload: unknown): void {
    this.deps.diagnostics?.event(event, payload);
  }

  private async materializeSession(
    scopeKey: ScopeKey,
    sessionId: string,
    mirror: string | undefined,
    state: Pick<SessionStateRow, 'forgetRules' | 'updatedAtMs'>,
  ): Promise<void> {
    try {
      if (mirror === undefined) {
        await this.deleteDocumentMirror(scopeKey, sessionId);
      } else if (sessionId.startsWith('note-'))
        await this.deps.fileStore.writeAdHocNoteMirror(scopeKey, `${sessionId}.md`, mirror);
      else await this.deps.fileStore.writeSessionMemory(scopeKey, sessionId, mirror);
      if (state.forgetRules !== undefined) {
        await this.deps.fileStore.writeSessionRules(
          scopeKey,
          sessionId,
          renderRulesMirror({
            sessionId,
            updatedAtMs: state.updatedAtMs,
            rules: state.forgetRules,
          }),
        );
      }
    } catch {
      // 镜像收敛由 Reconciler 兜底(§6.4)。
    }
  }
}

/** 直编后的正文：未命中保持原文，命中后空文档折叠为 undefined（§5.8）。 */
function contentAfterRemoval(content: string | undefined, targetText: string): string | undefined {
  if (content === undefined) return undefined;
  const edited = removeLinesMatching(content, targetText);
  return edited.removed > 0 ? emptyToUndefined(edited.markdown) : content;
}

/** §5.18：信封由程序拼装——标题 + 固定小节包住原文引用，满足 §6.2 骨架校验。 */
function renderNoteDocument(slug: string, note: string): string {
  const quoted = note
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return `# ${slug}\n\n## 事实与决策\n\n${quoted}`;
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function mirrorMeta(state: SessionStateRow) {
  return {
    sessionId: state.sessionId,
    sourceRevision: state.sourceRevision,
    sourceDigest: state.sourceDigest,
    capturedAtMs: state.capturedAtMs,
    agentName: state.agentName,
    projectName: state.projectName,
    workspaceDir: state.workspaceDir,
  };
}

function renderForgetRule(targetText: string, nowMs: number): string {
  const date = new Date(nowMs).toISOString().slice(0, 10);
  const quoted = targetText
    .split('\n')
    .map((line) => `  > ${line}`)
    .join('\n');
  return `- 用户于 ${date} 要求忘记以下内容，重抽本会话时不得再生成相同或近似的记忆：\n${quoted}`;
}

function renderForgetSessionRule(nowMs: number): string {
  const date = new Date(nowMs).toISOString().slice(0, 10);
  return `- 用户于 ${date} 要求忘记整个会话：本会话不得再产生任何记忆。`;
}

function appendRule(existing: string | undefined, rule: string): string {
  return existing === undefined ? rule : `${existing}\n${rule}`;
}

function emptyToUndefined(markdown: string): string | undefined {
  return markdown.trim().length === 0 ? undefined : markdown;
}
