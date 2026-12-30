import type { TurnSafetyWithdrawal } from '@mavis/harness';
import { RUNTIME_FEATURE_ASSIGNMENT_TASK_QUESTIONS } from '@mavis/shared/desktop-runtime';
import type { AssignmentExecutionView } from '@mavis/protocol/local';

import {
  isRemoteAssignment,
  type AssignmentTaskRepository,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import {
  PEER_RUNTIME_ERROR_CODES,
  PeerRuntimeError,
  type PeerRuntimeInfo,
  type PeerRuntimeRegistry,
} from '../../peer-runtime/index.js';
import {
  taskArtifactsByKey,
  USER_TYPED_SOURCES,
  type AssignmentAsset,
  type AssignmentOptions,
  type AssignmentState,
} from '../contracts.js';
import {
  computeRemoteTurnOutcome,
  deliveredFiles,
  isEarlierOutcome,
  isExecutorIdentityMismatch,
  isRemoteTurnFinishSuperseded,
  isSnapshotConfirmedByGapIsolation,
  latestCompletedTurn,
  optionalViewExtras,
  readRecordedAbnormalRoundDetail,
  readTurnMessages,
  resolveRemoteState,
  shouldDeferMissingRemoteSnapshot,
  snapshotIsOlder,
  toStatusFacts,
  toSyntheticSessionRecord,
  toTerminalTurnState,
  type CachedRemoteExecutionView,
  type QuestionEvent,
  type RemoteTurnFinishRef,
} from './turn-history.js';

const REMOTE_VIEW_REFRESH_MS = 15_000;
const PENDING_SNAPSHOT_TIMEOUT_MS = 3_000;

// 启动恢复可能在用户作答后才补发请求。仅保留最近的关闭记录，限制每个任务的缓存大小。
const CLOSED_REQUEST_LIMIT = 512;

interface RemoteTaskFactsOptions {
  readonly registry: PeerRuntimeRegistry;
  readonly tasks: Pick<AssignmentTaskRepository, 'get' | 'updateRemoteState'> &
    Partial<Pick<AssignmentTaskRepository, 'listEvents'>>;
  readonly nowMs?: () => number;
  readonly refreshIntervalMs?: number;
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}

export class RemoteTaskFacts {
  private readonly nowMs: () => number;
  private readonly refreshIntervalMs: number;
  private readonly lastFetch = new Map<string, {
    at: number; base?: CachedRemoteExecutionView; offline?: CachedRemoteExecutionView;
  }>();
  private readonly refreshes = new Map<string, Promise<CachedRemoteExecutionView | undefined>>();
  private readonly views = new Map<string, CachedRemoteExecutionView>();
  private readonly userStartedTurns = new Set<string>();
  private readonly runtimeMeta = new Map<string, PeerRuntimeInfo>();
  private readonly identityChangedSessions = new Set<string>();
  private readonly gapProtectedSessions = new Set<string>();
  private readonly runtimeGapProtections = new Map<string, number>();

  constructor(private readonly options: RemoteTaskFactsOptions) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.refreshIntervalMs = options.refreshIntervalMs ?? REMOTE_VIEW_REFRESH_MS;
  }

  rememberRuntime(info: PeerRuntimeInfo): void { this.runtimeMeta.set(info.runtimeId, info); }
  getRuntimeMeta(runtimeId: string): PeerRuntimeInfo | undefined { return this.runtimeMeta.get(runtimeId); }
  setGapProtected(sessionId: string, active: boolean): void {
    if (active) this.gapProtectedSessions.add(sessionId);
    else this.gapProtectedSessions.delete(sessionId);
  }

  setRuntimeGapProtected(runtimeId: string, active: boolean): void {
    const next = (this.runtimeGapProtections.get(runtimeId) ?? 0) + (active ? 1 : -1);
    if (next > 0) this.runtimeGapProtections.set(runtimeId, next);
    else this.runtimeGapProtections.delete(runtimeId);
  }

  isIdentityChanged(sessionId: string, assignment?: SessionAssignment): boolean {
    return this.identityChangedSessions.has(sessionId) || this.readCachedView(sessionId, assignment)?.identityChanged === true;
  }

  async markIdentityChanged(sessionId: string): Promise<void> {
    this.identityChangedSessions.add(sessionId);
    await this.loadCachedView(sessionId);
    const current = this.views.get(sessionId);
    const next: CachedRemoteExecutionView = {
      ...(current ?? fallbackView(sessionId)),
      identityChanged: true,
      waitingDetail: '开发机已更换',
    };
    this.views.set(sessionId, next);
    await this.persistView(sessionId, next);
  }

  async applyExecutionView(
    sessionId: string,
    view: AssignmentExecutionView | CachedRemoteExecutionView,
    extra?: DispatchInfo & {
      readonly authoritative?: boolean;
      readonly runtimeId?: string;
    },
  ): Promise<CachedRemoteExecutionView> {
    // 快照通过 canApplySnapshot 后，有缓存时不能再让出执行权，避免覆盖刚到的事件。
    if (!this.views.has(sessionId)) await this.loadCachedView(sessionId);
    const previous = this.views.get(sessionId);
    // 首派回执只确认执行位置。等待 HTTP 期间，执行端可能已经发布开始、等待或结束事件。
    if (extra?.authoritative === false && hasExecutionFacts(previous)) {
      const merged = {
        ...previous,
        workspaceDir: view.workspaceDir,
        ...dispatchInfo(extra, previous),
      };
      this.views.set(sessionId, merged);
      await this.persistView(sessionId, merged);
      return merged;
    }
    const snapshot = normalizeExecutionView(view, previous, extra);
    const runtime = extra?.runtimeId ? this.runtimeMeta.get(extra.runtimeId) : undefined;
    const normalized = runtime?.features.includes(RUNTIME_FEATURE_ASSIGNMENT_TASK_QUESTIONS)
      ? snapshot
      : retainQuestionEvents(snapshot, previous);
    this.views.set(sessionId, normalized);
    if (extra?.authoritative !== false) {
      this.lastFetch.set(sessionId, { at: this.nowMs() });
    }
    await this.persistView(sessionId, normalized);
    return normalized;
  }

  private async saveInteraction(sessionId: string, next: CachedRemoteExecutionView) {
    // Old executors cannot reconstruct child questions after the peer acknowledges the event.
    await this.options.tasks.updateRemoteState?.(sessionId, { executorViewJson: JSON.stringify(next) });
    this.views.set(sessionId, next);
  }

  private isIgnoredNeedsUser(
    base: CachedRemoteExecutionView,
    kind: 'permission' | 'questionnaire',
    requestId: string,
  ): boolean {
    if (base.gapIsolatedAt !== undefined) return true;
    const events = kind === 'questionnaire' ? base.questionEvents : base.permissionEvents;
    return Boolean(wasHandled(base, kind, requestId, events));
  }

  async applyNeedsUser(
    sessionId: string,
    kind: 'permission' | 'questionnaire',
    summary?: string,
    request: QuestionEvent = { id: '', atMs: 0 },
  ): Promise<void> {
    await this.loadCachedView(sessionId);
    const base = this.views.get(sessionId) ?? fallbackView(sessionId);
    if (this.isIgnoredNeedsUser(base, kind, request.id)) return;
    const question = kind === 'questionnaire';
    const next: CachedRemoteExecutionView = {
      ...base,
      pendingPermissionCount:
        kind === 'permission'
          ? Math.max(1, base.pendingPermissionCount + 1)
          : base.pendingPermissionCount,
      ...(question
        ? {
            pendingQuestionCount: Math.max(1, base.pendingQuestionCount + 1),
            questionEvents: [...(base.questionEvents ?? []), request],
          }
        : { permissionEvents: [...(base.permissionEvents ?? []), request] }),
      // 旧端问卷事件缺少 responseMode 和 owner 状态，不能据此释放主任务运行槽。
      state: kind === 'permission' ? 'waiting_approval' : base.state,
      ...(summary ? { waitingDetail: summary } : {}),
    };
    await this.saveInteraction(sessionId, next);
  }

  async clearNeedsUser(
    sessionId: string,
    kind: 'permission' | 'questionnaire',
    requestId = '',
  ): Promise<void> {
    await this.loadCachedView(sessionId);
    const base = this.views.get(sessionId) ?? fallbackView(sessionId);
    const key = requestId && `${kind}:${requestId}`;
    if (key && base.clearedRequests?.includes(key)) return;
    const next: CachedRemoteExecutionView = {
      ...base,
      ...clearedInteraction(base, kind, requestId),
      clearedRequests: key
        ? [...(base.clearedRequests ?? []), key].slice(-CLOSED_REQUEST_LIMIT)
        : base.clearedRequests,
    };
    await this.saveInteraction(sessionId, next);
  }

  async recordTurnStart(
    sessionId: string,
    publishedAt: number,
    acceptedAt?: number,
    { turnId, startedByUser }: { turnId?: string; startedByUser?: boolean } = {},
  ): Promise<boolean | { previousEnd: number }> {
    await this.loadCachedView(sessionId);
    const base = this.views.get(sessionId) ?? fallbackView(sessionId);
    if (publishedAt < Math.max(base.turnStartedAt ?? 0, base.turnEndedAt ?? 0)) return false;
    const admission = validAdmission(acceptedAt, publishedAt);
    const decision = checkTurnStart(base, admission, turnId);
    if (decision !== true) return decision;
    const next: CachedRemoteExecutionView = {
      ...base,
      sessionStatus: 'started',
      ...(startedByUser && turnId ? { userStartedTurnId: turnId } : {}),
      ...startedTurnState(base, publishedAt, admission, turnId || undefined),
    };
    this.views.set(sessionId, next);
    this.lastFetch.delete(sessionId);
    await this.persistView(sessionId, next);
    return true;
  }

  async recordTurnOutcome(input: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly startedByUser: boolean;
    readonly assets: readonly string[] | undefined;
    readonly assetRoles?: readonly AssignmentAsset[];
    readonly state?: string;
    readonly detail?: string;
    readonly safetyWithdrawal?: TurnSafetyWithdrawal;
    readonly endedAt: number;
    readonly pendingReopen?: boolean;
  }): Promise<'ended' | 'stale' | 'unconfirmed'> {
    const userTurn = input.startedByUser && input.turnId;
    if (userTurn) this.userStartedTurns.add(turnKey(input.sessionId, userTurn));
    await this.loadCachedView(input.sessionId);
    const base = this.views.get(input.sessionId) ?? fallbackView(input.sessionId);
    const unconfirmed = input.pendingReopen || needsTurnSnapshot(base, input.turnId, input.endedAt);
    const outcome = unconfirmed
      ? {}
      : computeRemoteTurnOutcome({
          activeTurnId: base.activeTurnId,
          isEarlierOutcome: isEarlierOutcome(base, input.endedAt),
          state: input.state,
          turnId: input.turnId,
          endedAt: input.endedAt,
          detail: input.detail,
          safetyWithdrawal: input.safetyWithdrawal,
        });
    const next: CachedRemoteExecutionView = {
      ...base,
      ...(userTurn ? { userStartedTurnId: userTurn } : {}),
      ...mergeTurnDelivery(base, input),
      ...outcome,
    };
    this.views.set(input.sessionId, next);
    if (input.state) this.lastFetch.delete(input.sessionId);
    // Persist the delivered paths before the puller acknowledges the remote event.
    await this.options.tasks.updateRemoteState?.(input.sessionId, {
      executorViewJson: JSON.stringify(next),
    });
    if (unconfirmed) return 'unconfirmed';
    return outcome.state === undefined ? 'stale' : 'ended';
  }

  private isGapLossOutcomeSuperseded(
    current: CachedRemoteExecutionView | undefined,
    input: {
      readonly expectedTurn?: RemoteTurnFinishRef;
      readonly hasExpectedView?: boolean;
      readonly expectedView?: CachedRemoteExecutionView;
    },
  ): boolean {
    if (input.expectedTurn) {
      return isRemoteTurnFinishSuperseded(current, input.expectedTurn, input.expectedView);
    }
    if (!input.hasExpectedView && input.expectedView === undefined) return false;
    return Boolean(current && current !== input.expectedView && current.sessionStatus !== 'missing');
  }

  async recordGapLossOutcome(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly detail: string;
    readonly endedAt: number;
    readonly expectedTurn?: RemoteTurnFinishRef;
    readonly hasExpectedView?: boolean;
    readonly expectedView?: CachedRemoteExecutionView;
  }): Promise<boolean> {
    await this.loadCachedView(input.sessionId);
    const current = this.views.get(input.sessionId);
    if (this.isGapLossOutcomeSuperseded(current, input)) return false;
    const base = current ?? fallbackView(input.sessionId);
    const next: CachedRemoteExecutionView = {
      ...base,
      archived: false,
      sessionStatus: 'idle',
      state: 'failed',
      error: input.detail,
      activeTurnId: undefined,
      unconfirmedTurnStartAt: undefined,
      gapIsolatedAt: input.endedAt,
      lastCompletedTurn: {
        turnId: input.turnId,
        state: 'failed',
        endedAt: base.turnEndedAt ?? 0,
        detail: input.detail,
      },
      pendingPermissionCount: 0,
      pendingQuestionCount: 0,
      runningBackgroundTask: false,
      waitingDetail: undefined,
      questionEvents: undefined,
      permissionEvents: undefined,
    };
    // Match recordTurnOutcome: fail loudly on persistence error so the puller never ACKs before persisting.
    await this.options.tasks.updateRemoteState?.(input.sessionId, {
      executorViewJson: JSON.stringify(next),
    });
    this.views.set(input.sessionId, next);
    this.lastFetch.delete(input.sessionId);
    return true;
  }

  async markSessionGone(sessionId: string, reason: 'deleted' | 'archived'): Promise<void> {
    await this.loadCachedView(sessionId);
    const base = this.views.get(sessionId) ?? fallbackView(sessionId);
    const next: CachedRemoteExecutionView = {
      ...base,
      archived: true,
      questionEvents: undefined,
      permissionEvents: undefined,
      sessionStatus: reason === 'deleted' ? 'missing' : 'idle',
      state: 'stopped',
    };
    this.views.set(sessionId, next);
    await this.persistView(sessionId, next);
  }

  /** Builds a synthetic SessionRecord view for a remote task so existing read paths work unchanged. */
  async getSessionView(
    sessionId: string,
    known?: SessionAssignment,
  ): Promise<SessionRecord | undefined> {
    const assignment = known ?? (await this.options.tasks.get(sessionId));
    if (!isRemoteAssignment(assignment)) return undefined;
    const view = this.readCachedView(sessionId, assignment);
    return toSyntheticSessionRecord(sessionId, assignment!, view);
  }

  cachedSlotState(sessionId: string, assignment: SessionAssignment): AssignmentState {
    const view = this.readCachedView(sessionId, assignment);
    return view?.archived ? 'stopped' : resolveRemoteState(view, assignment);
  }

  private canAutoRefreshRemoteView(id: string, a?: SessionAssignment): a is SessionAssignment {
    return Boolean(
      a && isRemoteAssignment(a) && !this.identityChangedSessions.has(id) && !a.completion && this.shouldRefresh(id),
    );
  }

  private readCompletedAbnormalDetail(id: string, turnId?: string, state?: string) {
    return state === 'completed'
      ? readRecordedAbnormalRoundDetail(this.options.tasks, id, turnId)
      : Promise.resolve(undefined);
  }

  async status(
    session: SessionRecord,
    known?: SessionAssignment,
  ): Promise<Awaited<ReturnType<AssignmentOptions['facts']['status']>>> {
    const assignment = known ?? (await this.options.tasks.get(session.sessionId));
    let view = this.readCachedView(session.sessionId, assignment);
    if (this.canAutoRefreshRemoteView(session.sessionId, assignment)) {
      view = await this.refreshRemoteView(session.sessionId, assignment, view);
    }
    const pendingRefresh = this.refreshes.get(session.sessionId);
    if (pendingRefresh) view = await pendingRefresh;
    const last = this.lastFetch.get(session.sessionId);
    const activeView = last?.offline && last.base === view ? last.offline : view;
    const abnormalDetail = await this.readCompletedAbnormalDetail(
      session.sessionId,
      activeView?.lastCompletedTurn?.turnId,
      activeView?.state,
    );
    return toStatusFacts(activeView, assignment, abnormalDetail);
  }

  async lastTurn(sessionId: string) {
    const assignment = await this.options.tasks.get(sessionId);
    const view = this.readCachedView(sessionId, assignment);
    if (!view || view.sessionStatus === 'started') return undefined;
    if (view.lastCompletedTurn) {
      const { turnId, state, detail } = view.lastCompletedTurn;
      const abnormalDetail = await this.readCompletedAbnormalDetail(sessionId, turnId, state);
      if (abnormalDetail) return { turnId, state: 'failed' as const, detail: abnormalDetail };
      return { turnId, state, ...(detail ? { detail } : {}) };
    }
    if (view.turnEndedAt === undefined) return undefined;
    const state = toTerminalTurnState(view.state);
    return { turnId: `remote-${view.turnEndedAt}`, state };
  }

  async turnSafetyWithdrawal(
    sessionId: string,
    turnId: string,
  ): Promise<TurnSafetyWithdrawal | undefined> {
    const assignment = await this.options.tasks.get(sessionId);
    const view = this.readCachedView(sessionId, assignment);
    const last = view?.lastCompletedTurn;
    return last?.turnId === turnId ? last.safetyWithdrawal : undefined;
  }

  async messages(
    sessionId: string,
    turnId: string,
  ): Promise<Awaited<ReturnType<AssignmentOptions['facts']['messages']>>> {
    if (turnId.startsWith('gap-lost:')) return [];
    const assignment = await this.options.tasks.get(sessionId);
    if (!assignment?.executorRuntimeId || !isRemoteAssignment(assignment)) return [];
    if (this.isIdentityChanged(sessionId, assignment)) return [];
    try {
      const client = await this.options.registry.client(assignment.executorRuntimeId);
      const history = await readTurnMessages(client, sessionId, turnId);
      return history.map((message: any) => ({ ...message }) as Record<string, unknown>);
    } catch (error) {
      this.options.logger?.warn(
        { sessionId, error: error instanceof Error ? error.message : String(error) },
        'Remote task messages fetch failed',
      );
      // 读取失败不能提交空报告，否则游标推进后该轮正文将永久丢失。
      throw error;
    }
  }

  async recoverGapTurn(view: AssignmentExecutionView): Promise<string | undefined> {
    const res = await this.recoverGapTurnStatus(view);
    return res.status === 'recovered' ? res.turnId : undefined;
  }

  async recoverGapTurnStatus(
    view: AssignmentExecutionView,
  ): Promise<
    { readonly status: 'recovered'; readonly turnId: string } | { readonly status: 'cache_advanced' | 'unrecoverable' }
  > {
    const { sessionId } = view;
    const cached = this.views.get(sessionId);
    if (!cached) return { status: 'unrecoverable' };
    if (cached.lastCompletedTurn) return { status: 'recovered', turnId: cached.lastCompletedTurn.turnId };
    const endedAt = view.turnEndedAt ?? view.turnStartedAt;
    if (endedAt === undefined) return { status: 'unrecoverable' };
    const runtimeId = (await this.options.tasks.get(sessionId))?.executorRuntimeId;
    if (!runtimeId || this.identityChangedSessions.has(sessionId)) return { status: 'unrecoverable' };
    const client = await this.options.registry.client(runtimeId);
    const messages = await readTurnMessages(client, sessionId, view);
    if (this.views.get(sessionId) !== cached) return { status: 'cache_advanced' };
    const turnId = messages[0]?.turnId;
    if (!turnId) return { status: 'unrecoverable' };
    const assets = messages.flatMap(deliveredFiles);
    const startedByUser = isUserTurn(cached, turnId, messages);
    await this.recordTurnOutcome({
      sessionId,
      turnId,
      state: view.state,
      ...(view.error ? { detail: view.error } : {}),
      startedByUser,
      endedAt: Number(endedAt),
      assets: assets.map((asset: any) => asset.path),
      assetRoles: assets,
    });
    return { status: 'recovered', turnId };
  }

  async startedByUser(sessionId: string, turnId: string): Promise<boolean> {
    await this.loadCachedView(sessionId);
    return this.views.get(sessionId)?.userStartedTurnId === turnId ||
      this.userStartedTurns.has(turnKey(sessionId, turnId));
  }

  async hasRunningBackgroundTask(sessionId: string): Promise<boolean> {
    return this.views.get(sessionId)?.runningBackgroundTask === true;
  }

  async assets(
    sessionId: string,
    turnId?: string,
    known?: SessionAssignment,
  ): Promise<readonly AssignmentAsset[]> {
    const assignment = known ?? (await this.options.tasks.get(sessionId));
    const view = this.readCachedView(sessionId, assignment);
    const scope = {
      workspaceDir: view?.workspaceDir,
      executorRuntimeId: assignment?.executorRuntimeId,
    };
    if (turnId) {
      return assetsWithRoles(
        assetsForTurn(view?.assetPathsByTurnId, turnId),
        assetsForTurn(view?.assetRolesByTurnId, turnId),
        scope,
      );
    }
    const paths = new Set([
      ...(view?.deliveredAssetPaths ?? []),
      ...(assignment?.completion?.artifacts ?? []),
    ]);
    return assetsWithRoles([...paths], view?.assetRoles ?? [], scope);
  }

  readCachedView(
    sessionId: string,
    assignment?: SessionAssignment,
  ): CachedRemoteExecutionView | undefined {
    const inMemory = this.views.get(sessionId);
    if (inMemory) return inMemory;
    if (!assignment?.executorViewJson) return undefined;
    try {
      const parsed = readStoredView(assignment.executorViewJson);
      if (!parsed) return undefined;
      this.views.set(sessionId, parsed);
      if (parsed.identityChanged) this.identityChangedSessions.add(sessionId);
      return parsed;
    } catch {
      return undefined;
    }
  }

  private async loadCachedView(sessionId: string): Promise<void> {
    if (!this.views.has(sessionId)) {
      this.readCachedView(sessionId, await this.options.tasks.get(sessionId));
    }
  }

  private shouldRefresh(sessionId: string): boolean {
    const last = this.lastFetch.get(sessionId);
    return last === undefined || this.nowMs() - last.at >= this.refreshIntervalMs;
  }

  classifySnapshot(
    view: AssignmentExecutionView,
    base: CachedRemoteExecutionView | undefined,
  ): 'apply' | 'identity_changed' | 'stale' | 'cache_advanced' {
    if (this.identityChangedSessions.has(view.sessionId)) return 'identity_changed';
    const current = this.views.get(view.sessionId);
    if (snapshotIsOlder(view, current)) return 'stale';
    return current === base ? 'apply' : 'cache_advanced';
  }

  canApplySnapshot(
    view: AssignmentExecutionView,
    base: CachedRemoteExecutionView | undefined,
  ): boolean {
    return this.classifySnapshot(view, base) === 'apply';
  }

  private async reconcileNeedsUserEntry(
    sessionId: string,
    view: AssignmentExecutionView | undefined,
    base: CachedRemoteExecutionView | undefined,
    runtimeId?: string,
  ): Promise<boolean> {
    if (!view) {
      return Boolean(base?.gapIsolatedAt !== undefined && this.views.get(sessionId) === base);
    }
    const alignment = this.classifySnapshot(view, base);
    if (alignment === 'apply') {
      await this.applyExecutionView(sessionId, view, { runtimeId });
      return true;
    }
    return Boolean(
      alignment === 'stale' &&
        base &&
        this.views.get(sessionId) === base &&
        isSnapshotConfirmedByGapIsolation(view, base),
    );
  }

  async reconcileNeedsUserBatch(
    client: Pick<Awaited<ReturnType<PeerRuntimeRegistry['client']>>, 'getAssignmentExecution'>,
    executorId: string,
    sessionIds: readonly string[],
    runtimeId?: string,
  ): Promise<Set<string>> {
    const confirmed = new Set<string>();
    const previous = new Map(sessionIds.map((id) => [id, this.views.get(id)]));
    // Do not wait for pre-event polls: their captured views are obsolete. A single bounded
    // batch calibrates the whole page, and late responses cannot mutate the cache.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const batch = (async () => {
      try {
        const response = await Promise.race([
          client.getAssignmentExecution({ sessionIds: [...sessionIds] }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Pending request snapshot timed out')),
              PENDING_SNAPSHOT_TIMEOUT_MS,
            );
          }),
        ]);
        const views = new Map<string, any>(response.executions.map((view: any) => [view.sessionId, view]));
        for (const sessionId of sessionIds) {
          if (response.executorId && response.executorId !== executorId) {
            await this.markIdentityChanged(sessionId);
            continue;
          }
          const ok = await this.reconcileNeedsUserEntry(
            sessionId,
            views.get(sessionId),
            previous.get(sessionId),
            runtimeId,
          );
          if (ok) confirmed.add(sessionId);
        }
      } catch (error) {
        this.options.logger?.warn(
          { error },
          'Remote pending request snapshot failed; retaining event state',
        );
      } finally {
        clearTimeout(timer);
        for (const sessionId of sessionIds) this.lastFetch.set(sessionId, { at: this.nowMs() });
      }
    })();
    const refreshes = sessionIds.map((sessionId) => {
      const refresh = (async () => {
        await batch;
        return this.views.get(sessionId);
      })();
      this.refreshes.set(sessionId, refresh);
      return { sessionId, refresh };
    });
    try {
      await batch;
      return confirmed;
    } finally {
      for (const { sessionId, refresh } of refreshes) {
        if (this.refreshes.get(sessionId) === refresh) this.refreshes.delete(sessionId);
      }
    }
  }

  private async refreshRemoteView(
    sessionId: string,
    assignment: SessionAssignment,
    fallback: CachedRemoteExecutionView | undefined,
  ): Promise<CachedRemoteExecutionView | undefined> {
    const existing = this.refreshes.get(sessionId);
    if (existing) return existing;
    const refresh = this.fetchRemoteView(sessionId, assignment, fallback);
    this.refreshes.set(sessionId, refresh);
    try {
      return await refresh;
    } finally {
      if (this.refreshes.get(sessionId) === refresh) this.refreshes.delete(sessionId);
    }
  }

  private async fetchRemoteView(
    sessionId: string,
    assignment: SessionAssignment,
    fallback: CachedRemoteExecutionView | undefined,
  ): Promise<CachedRemoteExecutionView | undefined> {
    const runtimeId = assignment.executorRuntimeId!;
    try {
      const client = await this.options.registry.client(runtimeId);
      const resp: any = await client.getAssignmentExecution({ sessionIds: [sessionId] });
      if (isExecutorIdentityMismatch(assignment.executorId, resp.executorId)) {
        await this.markIdentityChanged(sessionId);
        return this.views.get(sessionId);
      }
      // Events or a newer snapshot received during this RPC take precedence.
      const match = resp.executions.find((item: any) => (item.sessionId ?? "") === sessionId);
      const gapProtected = this.gapProtectedSessions.has(sessionId) || this.runtimeGapProtections.has(runtimeId);
      if (match && !shouldDeferMissingRemoteSnapshot(match, fallback, gapProtected) && this.canApplySnapshot(match, fallback)) {
        return await this.applyExecutionView(sessionId, match, { runtimeId });
      }
      if (!match) this.lastFetch.set(sessionId, { at: this.nowMs() });
      return this.views.get(sessionId);
    } catch (error) {
      if (this.views.get(sessionId) !== fallback) return this.views.get(sessionId);
      const offline = buildOfflineFallbackView(sessionId, fallback, error);
      this.lastFetch.set(sessionId, { at: this.nowMs(), ...(fallback ? { base: fallback } : {}), offline });
      return offline;
    }
  }

  private async persistView(sessionId: string, view: CachedRemoteExecutionView): Promise<void> {
    try {
      await this.options.tasks.updateRemoteState?.(sessionId, {
        executorViewJson: JSON.stringify(view),
      });
    } catch {
      // Best-effort cache write; in-memory view remains authoritative.
    }
  }
}

export function routeAssignmentFacts(deps: {
  readonly local: AssignmentOptions['facts'];
  readonly remote: RemoteTaskFacts;
  readonly tasks: Pick<AssignmentTaskRepository, 'get'>;
}): AssignmentOptions['facts'] {
  const isRemote = async (sessionId: string) => {
    const task = await deps.tasks.get(sessionId);
    return isRemoteAssignment(task) ? task : undefined;
  };
  return {
    ...deps.local,
    async hasUndeliveredBackgroundTask(sessionId) {
      if (await isRemote(sessionId)) return false;
      return deps.local.hasUndeliveredBackgroundTask?.(sessionId) ?? false;
    },
    async status(session, read) {
      const remoteTask = await isRemote(session.sessionId);
      if (remoteTask) return deps.remote.status(session, remoteTask);
      return deps.local.status(session, read);
    },
    async hasPendingQuestion(session) {
      if (await isRemote(session.sessionId)) return false;
      return deps.local.hasPendingQuestion?.(session) ?? false;
    },
    async listBlockingQuestions(session) {
      if (await isRemote(session.sessionId)) return [];
      return deps.local.listBlockingQuestions?.(session) ?? [];
    },
    async listPendingSelfReminders(sessionId) {
      if (await isRemote(sessionId)) return [];
      return deps.local.listPendingSelfReminders?.(sessionId) ?? [];
    },
    async latestTurn(sessionId) {
      if (await isRemote(sessionId)) return undefined;
      return deps.local.latestTurn?.(sessionId);
    },
    async lastTurn(sessionId) {
      if (await isRemote(sessionId)) return deps.remote.lastTurn(sessionId);
      return deps.local.lastTurn(sessionId);
    },
    async turnSafetyWithdrawal(sessionId, turnId) {
      if (await isRemote(sessionId)) return deps.remote.turnSafetyWithdrawal(sessionId, turnId);
      return deps.local.turnSafetyWithdrawal?.(sessionId, turnId);
    },
    async messages(sessionId, turnId) {
      if (await isRemote(sessionId)) return deps.remote.messages(sessionId, turnId);
      return deps.local.messages(sessionId, turnId);
    },
    async startedByUser(sessionId, turnId) {
      if (await isRemote(sessionId)) return deps.remote.startedByUser(sessionId, turnId);
      return deps.local.startedByUser ? deps.local.startedByUser(sessionId, turnId) : false;
    },
    async hasRunningBackgroundTask(sessionId) {
      if (await isRemote(sessionId)) return deps.remote.hasRunningBackgroundTask(sessionId);
      return deps.local.hasRunningBackgroundTask
        ? deps.local.hasRunningBackgroundTask(sessionId)
        : false;
    },
  };
}

/** Routes delivered assets lookup by task execution location (plan §6 P2 #9). */
export function routeAssignmentAssets(deps: {
  readonly local: AssignmentOptions['assets'];
  readonly remote: RemoteTaskFacts;
  readonly tasks: Pick<AssignmentTaskRepository, 'get'>;
}): AssignmentOptions['assets'] {
  return async (sessionId, turnId) => {
    const task = await deps.tasks.get(sessionId);
    if (isRemoteAssignment(task)) return deps.remote.assets(sessionId, turnId, task);
    return deps.local(sessionId, turnId);
  };
}

function assetsForTurn<T>(
  items: Readonly<Record<string, readonly T[]>> | undefined,
  turnId: string,
): readonly T[] {
  return items && Object.hasOwn(items, turnId) ? (items[turnId] ?? []) : [];
}

function assetsWithRoles(
  paths: readonly string[],
  roles: readonly AssignmentAsset[],
  scope: Parameters<typeof taskArtifactsByKey>[1],
) {
  const indexed = taskArtifactsByKey(roles, scope);
  const delivered = taskArtifactsByKey(
    paths.map((path) => ({ path })),
    scope,
  );
  return [...delivered].map(([key, asset]) => {
    const role = indexed.get(key)?.role;
    return role ? { path: asset.path, role } : asset;
  });
}

function mergeTurnDelivery(
  base: CachedRemoteExecutionView,
  delivery: {
    readonly turnId?: string;
    readonly assets: readonly string[] | undefined;
    readonly assetRoles?: readonly AssignmentAsset[];
  },
) {
  if (!delivery.assets) return {};
  const roles = new Map((base.assetRoles ?? []).map((asset: any) => [asset.path, asset]));
  const incomingRoles = delivery.assetRoles ?? [];
  for (const asset of incomingRoles.filter((entry) => entry.role)) {
    // 展示顺序保存在 deliveredAssetPaths；角色列表保留声明顺序，供工作区就绪后合并别名。
    roles.delete(asset.path);
    roles.set(asset.path, asset);
  }
  return {
    deliveredAssetPaths: [...new Set([...(base.deliveredAssetPaths ?? []), ...delivery.assets])],
    assetRoles: [...roles.values()],
    ...(delivery.turnId
      ? {
          assetPathsByTurnId: { ...base.assetPathsByTurnId, [delivery.turnId]: delivery.assets },
          assetRolesByTurnId: {
            ...base.assetRolesByTurnId,
            [delivery.turnId]: incomingRoles,
          },
        }
      : {}),
  };
}

function isUserTurn(
  view: CachedRemoteExecutionView,
  turnId: string,
  messages: Awaited<ReturnType<typeof readTurnMessages>>,
) {
  return view.userStartedTurnId === turnId || messages.some(
    (msg: any) => msg.role === 'user' && USER_TYPED_SOURCES.has(msg.source ?? ''),
  );
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}:${turnId}`;
}

function fallbackView(sessionId: string): CachedRemoteExecutionView {
  return {
    sessionId,
    sessionStatus: 'idle',
    archived: false,
    title: '',
    workspaceDir: '',
    state: 'running',
    pendingPermissionCount: 0,
    pendingQuestionCount: 0,
    runningBackgroundTask: false,
    closed: false,
  };
}

function buildOfflineFallbackView(
  sessionId: string,
  previous: CachedRemoteExecutionView | undefined,
  error: unknown,
): CachedRemoteExecutionView {
  const base = previous ?? fallbackView(sessionId);
  const detail =
    error instanceof PeerRuntimeError && error.code === PEER_RUNTIME_ERROR_CODES.OUTDATED
      ? '开发机上的 MCode 升级后可用'
      : '开发机未连接';
  return { ...base, waitingDetail: detail };
}

function pendingState(permissions: number, questions: number, state: string): AssignmentState {
  if (permissions > 0) return 'waiting_approval';
  return questions > 0 && state === 'waiting_answer' ? 'waiting_answer' : 'running';
}

function hasRealCompletedTurn(base: CachedRemoteExecutionView, turnId: string | undefined): boolean {
  const lastTurnId = base.lastCompletedTurn?.turnId;
  return Boolean(turnId && lastTurnId && !lastTurnId.startsWith('gap-lost:'));
}

function checkTurnStart(
  base: CachedRemoteExecutionView,
  admission: number | undefined,
  turnId: string | undefined,
): boolean | { previousEnd: number } {
  if (beforeKnownAdmission(admission, base)) return false;
  if (turnId && turnId === base.lastCompletedTurn?.turnId) return false;
  if (base.turnEndedAt === undefined) {
    return base.gapIsolatedAt === undefined || admission !== undefined
      ? true
      : { previousEnd: base.turnStartedAt ?? 0 };
  }
  if (admission !== undefined) return admission > base.turnEndedAt;
  // 轮询终态或合成 gap-lost 轮次均不能证明真实换轮，等当页快照确认后再重开。
  return hasRealCompletedTurn(base, turnId) ? true : { previousEnd: base.turnEndedAt };
}

function needsTurnSnapshot(
  base: CachedRemoteExecutionView,
  turnId: string | undefined,
  endedAt: number,
) {
  return (
    base.unconfirmedTurnStartAt !== undefined &&
    endedAt < base.unconfirmedTurnStartAt &&
    !(turnId && base.activeTurnId) &&
    !isEarlierOutcome(base, endedAt)
  );
}

function uncertainStart(
  base: CachedRemoteExecutionView,
  admission: number | undefined,
  turnId: string | undefined,
) {
  return (
    admission === undefined &&
    base.turnEndedAt === undefined &&
    !(turnId && turnId === base.activeTurnId)
  );
}

function startedTurnState(
  base: CachedRemoteExecutionView,
  publishedAt: number,
  admission: number | undefined,
  turnId: string | undefined,
) {
  const changed = base.turnEndedAt !== undefined || isLaterTurn(base, admission, turnId);
  const previousStart = changed ? undefined : base.turnStartedAt;
  return {
    ...startInteractionState(base, changed, admission),
    activeTurnId: turnId,
    unconfirmedTurnStartAt: uncertainStart(base, admission, turnId) ? publishedAt : undefined,
    previousTurnEndedAt: base.turnEndedAt ?? base.previousTurnEndedAt,
    turnStartedAt: admission ?? previousStart ?? publishedAt,
    turnAcceptedAtFloor: admission ?? base.turnAcceptedAtFloor,
    turnEndedAt: undefined,
    gapIsolatedAt: undefined,
    lastCompletedTurn: undefined,
    ...(changed ? { error: undefined } : {}),
  };
}

function validAdmission(value: number | undefined, publishedAt: number) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= publishedAt
    ? value
    : undefined;
}

function beforeKnownAdmission(start: number | undefined, current: CachedRemoteExecutionView) {
  return start !== undefined && start > 0 && start < (current.turnAcceptedAtFloor ?? 0);
}

function readStoredView(json: string): CachedRemoteExecutionView | undefined {
  const parsed = JSON.parse(json) as CachedRemoteExecutionView & { questionEventIds?: string[] };
  if (!parsed || typeof parsed !== 'object') return undefined;
  const { questionEventIds, ...view } = parsed;
  // 旧缓存只有 ID。可保留到同轮校准，但无法证明它来自后续轮次。
  if (!view.questionEvents && Array.isArray(questionEventIds)) {
    return { ...view, questionEvents: questionEventIds.map((id) => ({ id, atMs: 0 })) };
  }
  return view;
}

function hasExecutionFacts(
  view: CachedRemoteExecutionView | undefined,
): view is CachedRemoteExecutionView {
  if (!view) return false;
  return Boolean(
    view.sessionStatus !== 'idle' ||
    view.turnEndedAt !== undefined ||
    view.gapIsolatedAt !== undefined ||
    view.archived ||
    view.closed ||
    view.identityChanged ||
    view.pendingQuestionCount > 0 ||
    view.pendingPermissionCount > 0 ||
    view.clearedRequests?.length,
  );
}

function wasHandled(
  base: CachedRemoteExecutionView,
  kind: string,
  requestId: string,
  events?: readonly QuestionEvent[],
) {
  return (
    requestId &&
    (base.clearedRequests?.includes(`${kind}:${requestId}`) ||
      events?.some(({ id }) => id === requestId))
  );
}

function clearedInteraction(base: CachedRemoteExecutionView, kind: string, requestId: string) {
  const permission = kind === 'permission';
  const permissionEvents = permission
    ? removeQuestionEvent(base.permissionEvents, requestId)
    : base.permissionEvents;
  const questionEvents = permission
    ? base.questionEvents
    : removeQuestionEvent(base.questionEvents, requestId);
  const pendingPermissionCount = permission
    ? Math.max(permissionEvents?.length ?? 0, base.pendingPermissionCount - 1)
    : base.pendingPermissionCount;
  const pendingQuestionCount = permission
    ? base.pendingQuestionCount
    : Math.max(questionEvents?.length ?? 0, base.pendingQuestionCount - 1);
  const state =
    base.turnEndedAt === undefined && base.gapIsolatedAt === undefined
      ? pendingState(pendingPermissionCount, pendingQuestionCount, base.state)
      : base.state;
  return {
    permissionEvents,
    questionEvents,
    pendingPermissionCount,
    pendingQuestionCount,
    state,
    waitingDetail: state === base.state ? base.waitingDetail : undefined,
  };
}

function removeQuestionEvent(events: readonly QuestionEvent[] | undefined, requestId: string) {
  if (!events) return undefined;
  const index = events.findIndex(({ id }) => id === requestId);
  return events.filter((_, i) => i !== index);
}

function interactionsSince(base: CachedRemoteExecutionView, nextStart: number) {
  // 读取主轮次信息可能慢于子问卷入队。按执行端时间划分，不能按入队顺序清空。
  const questionEvents = base.questionEvents?.filter(({ atMs }) => atMs >= nextStart);
  const permissionEvents = base.permissionEvents?.filter(({ atMs }) => atMs >= nextStart);
  const pendingPermissionCount = permissionEvents?.length ?? 0;
  return {
    state: pendingPermissionCount ? 'waiting_approval' : 'running',
    pendingInteractionSplit: false,
    permissionEvents,
    pendingPermissionCount,
    pendingQuestionCount: questionEvents?.length ?? 0,
    questionEvents,
    waitingDetail: undefined,
  };
}

function startInteractionState(
  base: CachedRemoteExecutionView,
  changed: boolean,
  nextStart?: number,
) {
  if (changed && nextStart !== undefined) {
    return interactionsSince(base, nextStart);
  }
  const state = pendingState(base.pendingPermissionCount, base.pendingQuestionCount, base.state);
  return {
    state,
    pendingInteractionSplit: nextStart === undefined && (changed || base.pendingInteractionSplit),
    waitingDetail: state === base.state ? base.waitingDetail : undefined,
  };
}

function isLaterTurn(
  previous: CachedRemoteExecutionView,
  startedAt?: number,
  turnId?: string,
): boolean {
  // 旧端补充输入也会发开始事件。发布时间不能证明换轮，需比对轮次 ID 或入库时间。
  if (turnId && previous.activeTurnId && turnId !== previous.activeTurnId) return true;
  const previousStart = previous.turnAcceptedAtFloor ?? previous.turnStartedAt;
  return previousStart !== undefined && (startedAt ?? 0) > previousStart;
}

function retainQuestionEvents(
  snapshot: CachedRemoteExecutionView,
  previous?: CachedRemoteExecutionView,
): CachedRemoteExecutionView {
  if (!previous?.questionEvents?.length || snapshot.closed || snapshot.archived) return snapshot;
  if (!['running', 'waiting_answer', 'waiting_approval'].includes(snapshot.state)) return snapshot;
  // 子 Agent 的轮次 ID 与主任务不同。按执行端事件时间切分，保留新轮已收到的问卷。
  const start = snapshot.turnStartedAt;
  const events =
    start !== undefined && (previous.pendingInteractionSplit || isLaterTurn(previous, start))
      ? previous.questionEvents.filter(({ atMs }) => atMs >= start)
      : previous.questionEvents;
  if (!events.length) return snapshot;
  // Old hosts can see a parent's question in both sources and a child's in events alone.
  // The outstanding event IDs are a lower bound, not a delta to add to the root count.
  // 未回答的异步问卷也计数；是否阻塞由执行端主任务状态决定。
  return {
    ...snapshot,
    questionEvents: events,
    pendingQuestionCount: Math.max(snapshot.pendingQuestionCount, events.length),
  };
}

type DispatchInfo = Pick<CachedRemoteExecutionView, 'host' | 'agentName' | 'projectName' | 'projectDir' | 'runLocation'>;

function dispatchInfo(next?: DispatchInfo, previous?: DispatchInfo): DispatchInfo {
  return {
    host: next?.host ?? previous?.host,
    agentName: next?.agentName ?? previous?.agentName,
    projectName: next?.projectName ?? previous?.projectName,
    projectDir: next?.projectDir ?? previous?.projectDir,
    runLocation: next?.runLocation ?? previous?.runLocation,
  };
}

function normalizeExecutionView(
  view: AssignmentExecutionView | CachedRemoteExecutionView,
  existing: CachedRemoteExecutionView | undefined,
  extra?: DispatchInfo,
): CachedRemoteExecutionView {
  const completedTurn = latestCompletedTurn(view, existing?.lastCompletedTurn);
  return {
    sessionId: view.sessionId,
    ...dispatchInfo(extra, existing),
    userStartedTurnId: existing?.userStartedTurnId,
    sessionStatus: view.sessionStatus,
    archived: view.archived,
    title: view.title,
    workspaceDir: view.workspaceDir,
    state: view.state,
    pendingPermissionCount: view.pendingPermissionCount,
    pendingQuestionCount: view.pendingQuestionCount,
    runningBackgroundTask: view.runningBackgroundTask,
    closed: view.closed,
    clearedRequests: existing?.clearedRequests,
    ...optionalViewExtras(view),
    ...snapshotTurnIdentity(view, existing),
    ...(existing?.deliveredAssetPaths ? { deliveredAssetPaths: existing.deliveredAssetPaths } : {}),
    assetPathsByTurnId: existing?.assetPathsByTurnId,
    assetRoles: existing?.assetRoles,
    assetRolesByTurnId: existing?.assetRolesByTurnId,
    ...(completedTurn ? { lastCompletedTurn: completedTurn } : {}),
  };
}

function snapshotTurnIdentity(
  view: AssignmentExecutionView | CachedRemoteExecutionView,
  existing: CachedRemoteExecutionView | undefined,
) {
  if (!existing || view.turnEndedAt !== undefined) return {};
  // 快照没有轮次 ID。只有已确认换轮才丢弃从开始事件得到的身份。
  return {
    activeTurnId:
      isLaterTurn(existing, Number(view.turnStartedAt)) &&
      Number(view.turnStartedAt) > (existing.unconfirmedTurnStartAt ?? 0)
        ? undefined
        : existing.activeTurnId,
    previousTurnEndedAt: existing.turnEndedAt ?? existing.previousTurnEndedAt,
    pendingInteractionSplit: view.turnStartedAt === undefined && existing.pendingInteractionSplit,
    // 缺少开始时间的旧端快照仍不能消除轮次歧义。
    unconfirmedTurnStartAt:
      view.turnStartedAt === undefined ? existing.unconfirmedTurnStartAt : undefined,
    ...(view.turnStartedAt === undefined
      ? { turnAcceptedAtFloor: existing.turnAcceptedAtFloor }
      : {}),
  };
}

