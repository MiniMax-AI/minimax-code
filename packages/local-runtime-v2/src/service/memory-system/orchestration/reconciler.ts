import { logger } from '@mavis/shared/local-runtime-logging';

import { checkConsolidationWindow } from './consolidation-window.js';
import {
  isUnrecoverableMemoryModelConfigError,
  MemoryModelConfigCircuitBreaker,
} from '../model-call/model-config-guard.js';
import type { MemoryDiagnosticRecorder } from '../contracts/diagnostics.js';
import type {
  CaptureAttemptRow,
  CaptureService,
  CaptureInspection,
  MemoryInspection,
  SessionCaptureCandidate,
  ConsolidationService,
  GovernanceService,
  LegacyMigrationCandidate,
  LegacyMigrationService,
  MemoryFileStore,
  MemoryStateRepository,
  MemoryV2Config,
  MemoryWakeSignal,
  ModelGateway,
  Reconciler,
  ScopeKey,
  ScopeMutationCoordinator,
  SessionMemorySource,
  SessionStateRow,
} from '../contracts.js';
import { GLOBAL_SCOPE_KEY } from '../contracts.js';
import { dropRequestLineEdit } from './artifact-edit.js';
import { editSummaryAndBaseline } from './memory-files.js';
import { computeOutputDigest, renderRulesMirror, renderSessionMirror } from './session-doc.js';

export interface MemoryReconcilerDeps {
  readonly repository: MemoryStateRepository;
  readonly fileStore: MemoryFileStore;
  readonly source: SessionMemorySource;
  readonly capture: CaptureService;
  readonly consolidation: ConsolidationService;
  readonly governance: GovernanceService;
  readonly legacyMigration: LegacyMigrationService;
  readonly model: ModelGateway;
  readonly scopeMutation: ScopeMutationCoordinator;
  readonly reportFailure?: (error: unknown) => void;
  readonly diagnostics?: MemoryDiagnosticRecorder;
  readonly config: () => MemoryV2Config;
  /** 注入时钟(§5.17 的 nowMs)。与其余服务保持一致,不在协调循环里直接读挂钟。 */
  readonly nowMs: () => number;
  /** 可选：读取当前模型/供应商配置指纹，配置变化时自动解除配置熔断。 */
  readonly modelConfigFingerprint?: (kind: 'capture' | 'consolidation') => string;
  /** 正式版上线的一次性处理（rollout.ts）：每轮读取配置之前执行，可能改写本轮配置。 */
  readonly rollout?: { beforeRound(): Promise<void> };
}

type ReconciliationWorkResult = Awaited<
  ReturnType<MemoryStateRepository['listReconciliationWork']>
>;

/** 一轮模型生成的工作项：旧记忆迁移排在历史会话抽取之前，共用并发、单轮上限与失败记账。 */
type GenerationWork =
  | { readonly kind: 'legacy'; readonly candidate: LegacyMigrationCandidate }
  | { readonly kind: 'session'; readonly candidate: SessionCaptureCandidate };

/** 一轮生成共享的失败记账快照、配置、待整理作用域与迁移计数。 */
interface GenerationRound {
  readonly attempts: ReadonlyMap<string, CaptureAttemptRow>;
  readonly config: MemoryV2Config;
  readonly capturedScopeKeys: Set<ScopeKey>;
  readonly stats: LegacyMigrationRoundStats;
}

/** 本轮旧记忆迁移的计数，写入运行日志的汇总。 */
interface LegacyMigrationRoundStats {
  pending: number;
  migrated: number;
  empty: number;
  failed: number;
  deferred: number;
  exhausted: number;
}

/** 尚未执行的抽取边界：多个 Turn 唤醒合并时取最早开始时刻、并集排除集合（§5.10）。 */
interface PendingCaptureBoundary {
  createdBeforeMs: number;
  readonly excludeSessionIds: Set<string>;
}

export class MemoryReconciler implements Reconciler {
  private readonly deps: MemoryReconcilerDeps;
  private admitting = false;
  private wakeRequested = false;
  private pendingWakeIds: string[] = [];
  private pendingBoundary: PendingCaptureBoundary | undefined;
  private legacyMigrationRequested = false;
  private drainResolve: (() => void) | undefined;
  private drainPromise: Promise<void> | undefined;
  private running = false;
  private runPromise: Promise<void> | undefined;
  /** 整理、非会话级失败与抽取环境故障的进程内退避；其余抽取失败走持久记账（§6.1）。 */
  private readonly retryAfter = new Map<string, number>();
  /** 各 scope 连续整理失败次数，决定下一次退避时长；成功或无需整理即清零。 */
  private readonly consolidationFailures = new Map<ScopeKey, number>();
  /** 模型限流后的下一次可运行时刻；到期本身不产生唤醒（§10）。 */
  private modelBlockedUntilMs = 0;
  /** 不可恢复的模型/供应商配置错误（如缺 base_url）熔断器，配置变更或显式重置后恢复。 */
  private readonly configCircuitBreaker = new MemoryModelConfigCircuitBreaker();

  constructor(deps: MemoryReconcilerDeps) {
    this.deps = deps;
  }

  /** 显式重置模型配置熔断状态。 */
  resetModelCircuitBreaker(): void {
    this.configCircuitBreaker.reset();
  }

  /** ready() 只开放准入：不扫描、不建定时器，唤醒只来自 kick（§5.10）。 */
  async ready(): Promise<void> {
    this.admitting = true;
    this.event('reconciler.ready', {});
  }

  kick(signal: MemoryWakeSignal): void {
    const wakeId = this.deps.diagnostics?.event('reconciler.wake', {
      signal,
      admitted: this.admitting,
      coalesced: this.wakeRequested,
    });
    if (!this.admitting) return;
    if (wakeId) this.pendingWakeIds.push(wakeId);
    if (signal.kind === 'task-start' || signal.kind === 'manual-capture') {
      if (this.pendingBoundary) {
        this.pendingBoundary.createdBeforeMs = Math.min(
          this.pendingBoundary.createdBeforeMs,
          signal.createdBeforeMs,
        );
        if (signal.kind === 'task-start')
          this.pendingBoundary.excludeSessionIds.add(signal.triggerSessionId);
      } else {
        this.pendingBoundary = {
          createdBeforeMs: signal.createdBeforeMs,
          excludeSessionIds: new Set(signal.kind === 'task-start' ? [signal.triggerSessionId] : []),
        };
      }
    }
    if (signal.kind === 'legacy-migration') this.legacyMigrationRequested = true;
    this.wakeRequested = true;
    this.scheduleRun();
  }

  stopAdmission(): void {
    this.admitting = false;
    this.event('reconciler.stop-admission', {});
  }

  async drain(signal: AbortSignal): Promise<void> {
    if (!this.running && !this.wakeRequested) return;
    if (signal.aborted) return;

    if (this.drainPromise) {
      await this.drainPromise;
      return;
    }

    this.drainPromise = new Promise<void>((resolve) => {
      this.drainResolve = resolve;
    });

    const onAbort = () => {
      this.drainResolve?.();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    await this.drainPromise;
    signal.removeEventListener('abort', onAbort);
    this.drainPromise = undefined;
    this.drainResolve = undefined;
  }

  private scheduleRun(): void {
    if (this.running) return;
    this.running = true;
    this.runPromise = this.runLoopWithRelease();
  }

  /** 用 try/finally 而非 Promise.finally：仓库规则要求 async/await 形态。 */
  private async runLoopWithRelease(): Promise<void> {
    try {
      await this.runLoop();
    } finally {
      this.running = false;
      if (this.drainResolve && !this.wakeRequested) {
        this.drainResolve();
      }
    }
  }

  private async runLoop(): Promise<void> {
    while (this.wakeRequested) {
      this.wakeRequested = false;
      // 正在执行的一轮冻结自己的边界，后到信号归下一轮(§5.10)。
      const boundary = this.pendingBoundary;
      const wakeIds = this.pendingWakeIds;
      const legacyMigration = this.legacyMigrationRequested;
      this.pendingBoundary = undefined;
      this.pendingWakeIds = [];
      this.legacyMigrationRequested = false;
      try {
        if (this.deps.diagnostics)
          await this.deps.diagnostics.run(
            'reconciler.round',
            { wakeIds, boundary, legacyMigration, config: this.deps.config() },
            () => this.runOneRound(boundary, legacyMigration),
            true,
          );
        else await this.runOneRound(boundary, legacyMigration);
      } catch (error) {
        this.reportFailure(error);
      }
    }
  }

  /** One round: the fixed sequence from §5.10. */
  private async runOneRound(
    boundary: PendingCaptureBoundary | undefined,
    legacyMigration: boolean,
  ): Promise<void> {
    // 没有接入时不多等一拍：轮内唤醒合并依赖本轮同步读取配置的时序。
    if (this.deps.rollout) await this.deps.rollout.beforeRound();
    const config = this.deps.config();
    if (!config.writeEnabled) {
      this.event('reconciler.skipped', { reason: 'generation-disabled' });
      // 关闭写入后不会再整理，草稿也不会续跑；草稿里有会话记忆正文的副本，不留在磁盘上。
      await this.cleanCheckpoints(() => this.deps.consolidation.discardCheckpoints());
      return;
    }

    const work = await this.deps.repository.listReconciliationWork(this.deps.nowMs());

    // Step 2: 清理临时文件、孤儿目录，并把镜像补物化到与 DB 一致(§6.4)。
    await this.cleanupOrphanScopeDirs();
    await this.maintainFiles(work, config);
    // 额度检查之前删掉已经不能续跑的整理草稿：遗忘或 Reset 之后，草稿里的旧内容不该因为额度不足
    // 跳过整理而一直留在磁盘上。
    await this.cleanCheckpoints(() => this.deps.consolidation.dropStaleCheckpoints());

    // Step 3/4: 按阶段实际通道检查额度；后续每项新任务再次准入，在途任务继续完成。
    // 任务唤醒同时推进旧记忆迁移；引导刚选择迁移时的专用唤醒只迁移，不扫描历史会话。
    const capturedScopeKeys = new Set<ScopeKey>();
    if (boundary || legacyMigration) {
      const captureFingerprint = this.modelConfigFingerprint('capture', config);
      if (await this.modelTasksAllowed('capture', config, captureFingerprint)) {
        await this.captureCandidates(config, boundary, capturedScopeKeys, captureFingerprint);
      }
    }

    // Step 5: 整理独立准入，允许 capture 与 consolidation 使用不同通道。
    // 空选集清理（例如遗忘最后一个来源）不调用模型，配置熔断时仍需清除旧摘要，但不绕过时间窗等调度限制。
    if (await this.modelTasksAllowed('consolidation', config)) {
      await this.consolidateScopes(work, capturedScopeKeys);
    } else if (
      this.configCircuitBreaker.isTripped(this.modelConfigFingerprint('consolidation', config))
    ) {
      await this.clearEmptyScopes(work, capturedScopeKeys);
    }

    await this.deps.governance.applyRetention({
      nowMs: this.deps.nowMs(),
      retentionDays: config.retentionDays,
      limit: 100,
    });

    await this.cleanupResetFiles(work);
    // Step 8 由 runLoop 检查执行期间收到的新 wake。
  }

  private modelConfigFingerprint(
    kind: 'capture' | 'consolidation',
    config: MemoryV2Config,
  ): string {
    if (this.deps.modelConfigFingerprint) return this.deps.modelConfigFingerprint(kind);
    return config.consolidationModel ?? config.captureModel ?? '';
  }

  private async modelTasksAllowed(
    kind: 'capture' | 'consolidation',
    config: MemoryV2Config,
    precomputedFingerprint?: string,
  ): Promise<boolean> {
    if (!this.modelSchedulingAllowed(kind, config)) return false;
    const fingerprint = precomputedFingerprint ?? this.modelConfigFingerprint(kind, config);
    if (this.configCircuitBreaker.isTripped(fingerprint)) {
      this.event('model.skipped', { kind, reason: 'model-config-invalid' });
      return false;
    }
    try {
      const quota = await this.deps.model.readQuota(kind);
      this.configCircuitBreaker.recordSuccess(fingerprint);
      const allowed =
        quota.status !== 'available' ||
        ![quota.fiveHour, quota.weekly].some(
          (remaining) =>
            typeof remaining === 'number' && remaining < config.minModelQuotaRemainingPercent,
        );
      this.event('model.quota', {
        kind,
        quota,
        minimumPercent: config.minModelQuotaRemainingPercent,
        allowed,
      });
      if (!allowed) {
        this.event('model.skipped', { kind, reason: 'subscription-quota-low' });
        return false;
      }
    } catch (error) {
      if (this.tripOnConfigError(kind, fingerprint, error)) return false;
      this.event('model.quota', { kind, reason: 'quota-unavailable', allowed: true });
    }
    return true;
  }

  private modelSchedulingAllowed(
    kind: 'capture' | 'consolidation',
    config: MemoryV2Config,
  ): boolean {
    if (kind === 'consolidation') {
      const window = checkConsolidationWindow(config.consolidationCron, this.deps.nowMs());
      if (window !== 'allowed') {
        this.event('model.skipped', { kind, reason: `consolidation-${window}` });
        return false;
      }
    }
    if (this.deps.nowMs() < this.modelBlockedUntilMs) {
      this.event('model.skipped', {
        kind,
        reason: 'model-backoff',
        retryAtMs: this.modelBlockedUntilMs,
      });
      return false;
    }
    return true;
  }

  /** `scopes/` 层级下非 global 的目录都是孤儿，直接删除(§6.4)。 */
  private async cleanupOrphanScopeDirs(): Promise<void> {
    try {
      const dirs = await this.deps.fileStore.listScopeDirs();
      for (const dir of dirs) {
        if (dir === GLOBAL_SCOPE_KEY) continue;
        await this.deps.fileStore.deleteScopeDir(dir);
      }
    } catch (error) {
      this.reportFailure(error);
    }
  }

  private async maintainFiles(
    work: ReconciliationWorkResult,
    config: MemoryV2Config,
  ): Promise<void> {
    for (const scopeKey of work.activeScopes) {
      await this.deps.scopeMutation.withScopeMutation(scopeKey, async () => {
        await this.deps.fileStore.cleanupTemps(scopeKey);
        await this.cleanupSessionFiles(scopeKey);
        await this.rematerializeMirrors(scopeKey, config);
      });
    }
  }

  /** 删除没有状态行或来源会话已删除的镜像；来源删除同时清状态行。 */
  private async cleanupSessionFiles(scopeKey: ScopeKey): Promise<void> {
    const files = await this.deps.fileStore.listSessionMemoryFiles(scopeKey);
    for (const sessionId of files) {
      const state = await this.deps.repository.getSessionState(scopeKey, sessionId);
      if (!state) {
        await this.deps.fileStore.deleteSessionMemory(scopeKey, sessionId);
        await this.deps.fileStore.deleteSessionRules(scopeKey, sessionId);
      } else if (
        // legacy-* 与 note-*（§5.18 变更单）没有来源会话，不做存在性检查。
        !sessionId.startsWith('legacy-') &&
        !sessionId.startsWith('note-') &&
        (await this.deps.source.readContext(sessionId)).status === 'not-found'
      ) {
        await this.deps.repository.deleteSessionState({ scopeKey, sessionId });
        await this.deps.fileStore.deleteSessionMemory(scopeKey, sessionId);
        await this.deps.fileStore.deleteSessionRules(scopeKey, sessionId);
      }
    }
  }

  /** 镜像缺失或与 output_digest 不符时从 DB 免模型重物化(§6.4)。 */
  private async rematerializeMirrors(scopeKey: ScopeKey, config: MemoryV2Config): Promise<void> {
    const scope = await this.deps.repository.getScope(scopeKey);
    if (!scope) return;
    const states = await this.deps.repository.selectCurrentSessions({
      scopeKey,
      createdAfterMs: scope.resetAtMs,
      maxSessions: config.maxSelectedSessions,
    });
    const notes = await this.deps.repository.listAdHocNotes(scopeKey);
    const noteNames = new Set(notes.map((note) => `${note.sessionId}.md`));
    for (const filename of await this.deps.fileStore.listAdHocNoteFiles(scopeKey)) {
      if (noteNames.has(filename)) continue;
      await this.deps.fileStore.deleteAdHocNoteMirror(scopeKey, filename);
      await this.dropOrphanRequestLines(scopeKey, filename.replace(/\.md$/u, ''));
    }
    for (const note of notes) {
      const mirror = renderSessionMirror(note, note.content ?? '');
      if (
        (await this.deps.fileStore.readAdHocNoteMirror(scopeKey, `${note.sessionId}.md`)) !== mirror
      ) {
        await this.deps.fileStore.writeAdHocNoteMirror(scopeKey, `${note.sessionId}.md`, mirror);
      }
      // 新位置完整写入后才移除旧投影，DB 文档始终保持不变。
      await this.deps.fileStore.deleteSessionMemory(scopeKey, note.sessionId);
      await this.deps.fileStore.deleteSessionRules(scopeKey, note.sessionId);
    }
    for (const state of states) {
      await this.rematerializeOne(scopeKey, state);
    }
  }

  /**
   * 孤儿 note 镜像（DB 已无该 note，治理删镜像前中断）连带撤掉摘要里的请求行，与
   * GovernanceService 删除 note 镜像时一致(§5.18)。失败只留痕，留下的行由整理按规则 12 删除。
   */
  private async dropOrphanRequestLines(scopeKey: ScopeKey, noteSessionId: string): Promise<void> {
    try {
      const outcome = await editSummaryAndBaseline(this.deps, scopeKey, (markdown) =>
        dropRequestLineEdit(markdown, noteSessionId),
      );
      if (outcome.status !== 'ok')
        logger.warn(
          {
            noteSessionId,
            outcome: outcome.status,
            reason: 'reason' in outcome ? outcome.reason : undefined,
          },
          '[memory-v2] orphan note request line cleanup incomplete',
        );
    } catch (error) {
      logger.warn(
        { noteSessionId, error: String(error) },
        '[memory-v2] orphan note request line cleanup failed',
      );
    }
  }

  private async rematerializeOne(scopeKey: ScopeKey, state: SessionStateRow): Promise<void> {
    if (state.content !== undefined) {
      const expected = renderSessionMirror(
        {
          sessionId: state.sessionId,
          sourceRevision: state.sourceRevision,
          sourceDigest: state.sourceDigest,
          capturedAtMs: state.capturedAtMs,
          agentName: state.agentName,
          projectName: state.projectName,
          workspaceDir: state.workspaceDir,
        },
        state.content,
      );
      if (computeOutputDigest(expected) === state.outputDigest) {
        const current = await this.deps.fileStore.readSessionMemory(scopeKey, state.sessionId);
        if (current !== expected) {
          await this.deps.fileStore.writeSessionMemory(scopeKey, state.sessionId, expected);
        }
      }
    }
    if (state.forgetRules !== undefined) {
      const expectedRules = renderRulesMirror({
        sessionId: state.sessionId,
        updatedAtMs: state.updatedAtMs,
        rules: state.forgetRules,
      });
      const currentRules = await this.deps.fileStore.readSessionRules(scopeKey, state.sessionId);
      if (currentRules !== expectedRules) {
        await this.deps.fileStore.writeSessionRules(scopeKey, state.sessionId, expectedRules);
      }
    }
  }

  async inspectCaptures(
    createdBeforeMs: number,
    inspect: (candidate: SessionCaptureCandidate) => Promise<CaptureInspection>,
  ): Promise<MemoryInspection['captures']> {
    const config = this.deps.config();
    const attempts = await this.loadAttempts();
    const captures: Array<MemoryInspection['captures'][number]> = [];
    for await (const candidate of this.candidates(config, {
      createdBeforeMs,
      excludeSessionIds: new Set(),
    })) {
      const attempt = attempts.get(candidate.sessionId);
      captures.push({
        ...candidate,
        inspection:
          attempt && this.isBackedOff(attempts, candidate, config.maxCaptureAttemptsPerRevision)
            ? { status: 'backoff', attempt }
            : await inspect(candidate),
      });
    }
    return captures;
  }

  private async *candidates(
    config: MemoryV2Config,
    boundary: PendingCaptureBoundary,
    shouldStop?: () => boolean,
  ) {
    let cursor: string | undefined;
    do {
      if (shouldStop?.()) break;
      const page = await this.deps.source.listCaptureCandidates({
        createdBeforeMs: boundary.createdBeforeMs,
        excludeSessionIds: [...boundary.excludeSessionIds],
        idleForMs: config.eligibleSessionIdleMs,
        maxAgeDays: config.eligibleSessionMaxAgeDays,
        limit: 50,
        cursor,
      });
      yield* page.candidates;
      cursor = page.nextCursor;
    } while (cursor);
  }

  /** 本轮的生成工作：先列出待迁移旧文件，再按边界分页列出历史会话候选。 */
  private async *generationWork(
    config: MemoryV2Config,
    boundary: PendingCaptureBoundary | undefined,
    stats: LegacyMigrationRoundStats,
  ): AsyncGenerator<GenerationWork> {
    let legacy: readonly LegacyMigrationCandidate[] = [];
    try {
      legacy = await this.deps.legacyMigration.listPending();
    } catch (error) {
      this.reportFailure(error);
    }
    stats.pending = legacy.length;
    for (const candidate of legacy) yield { kind: 'legacy', candidate };
    if (boundary) {
      for await (const candidate of this.candidates(config, boundary, () =>
        this.captureLoopBlocked(config),
      )) {
        yield { kind: 'session', candidate };
      }
    }
  }

  private async captureCandidates(
    config: MemoryV2Config,
    boundary: PendingCaptureBoundary | undefined,
    capturedScopeKeys: Set<ScopeKey>,
    roundFingerprint: string,
  ): Promise<void> {
    const round: GenerationRound = {
      attempts: await this.loadAttempts(),
      config,
      capturedScopeKeys,
      stats: { pending: 0, migrated: 0, empty: 0, failed: 0, deferred: 0, exhausted: 0 },
    };
    const work = this.generationWork(config, boundary, round.stats);
    const seen = new Set<string>();
    const inFlight = new Map<string, Promise<void>>();
    let modelCaptures = 0;
    const runWork = async (item: GenerationWork, fingerprint: string): Promise<void> => {
      if (await this.runGenerationWork(item, round, fingerprint)) modelCaptures += 1;
      inFlight.delete(item.candidate.sessionId);
    };
    try {
      while (modelCaptures < config.maxCaptureSessionsPerWake) {
        if (this.captureLoopBlocked(round.config)) break;
        // 在途任务先占一个模型额度；无模型的返回释放额度后再继续领取。
        if (
          inFlight.size >= config.maxCaptureConcurrency ||
          modelCaptures + inFlight.size >= config.maxCaptureSessionsPerWake
        ) {
          await Promise.race(inFlight.values());
          continue;
        }
        const next = await work.next();
        if (next.done) break;
        const item = next.value;
        if (seen.has(item.candidate.sessionId)) continue;
        seen.add(item.candidate.sessionId);
        if (await this.skipBackedOff(item, round)) continue;
        const dispatchFingerprint = await this.captureDispatchAllowed(roundFingerprint);
        if (dispatchFingerprint === undefined) break;
        inFlight.set(item.candidate.sessionId, runWork(item, dispatchFingerprint));
      }
    } finally {
      // 候选分页或单个任务失败时，也必须等待已启动的全部任务结束。
      await Promise.allSettled(inFlight.values());
      await work.return(undefined);
    }
    if (round.stats.pending > 0) {
      logger.info({ ...round.stats }, '[memory-v2] legacy migration round');
    }
    this.event('capture.batch-stopped', {
      modelCaptures,
      maximum: config.maxCaptureSessionsPerWake,
      concurrency: config.maxCaptureConcurrency,
      modelBlockedUntilMs: this.modelBlockedUntilMs,
    });
  }

  private captureLoopBlocked(config: MemoryV2Config): boolean {
    return (
      this.deps.nowMs() < this.modelBlockedUntilMs ||
      (this.configCircuitBreaker.hasTrippedState() &&
        this.configCircuitBreaker.isTripped(this.modelConfigFingerprint('capture', config)))
    );
  }

  /** 执行一项生成工作，返回是否消耗了本轮模型额度；抛错按存储故障记一次失败。 */
  private async runGenerationWork(
    item: GenerationWork,
    round: GenerationRound,
    fingerprint: string,
  ): Promise<boolean> {
    try {
      return item.kind === 'legacy'
        ? await this.migrateCandidate(item.candidate, round)
        : await this.captureCandidate(item.candidate, round.config, round.capturedScopeKeys);
    } catch (error) {
      if (this.tripOnConfigError('capture', fingerprint, error)) return true;
      this.reportFailure(error);
      await this.recordFailure(item.candidate, 'store-unavailable', round.config);
      return true;
    }
  }

  /** 退避期内或同一修订已耗尽重试次数的工作项不再领取。 */
  private async skipBackedOff(item: GenerationWork, round: GenerationRound): Promise<boolean> {
    if (!this.isBackedOff(round.attempts, item.candidate, attemptLimit(item, round.config))) {
      return false;
    }
    if (item.kind === 'legacy') {
      round.stats.exhausted += 1;
      // 放弃登记曾经失败时在这里补做，否则该文件一直算待迁，迁移无法收尾。
      if (legacyExhausted(round.attempts.get(item.candidate.sessionId), item.candidate)) {
        await this.deps.legacyMigration.abandon(item.candidate);
      }
    }
    this.event('capture.skipped', {
      candidate: item.kind === 'legacy' ? legacyRef(item.candidate) : item.candidate,
      reason: 'capture-backoff-or-exhausted',
      attempt: round.attempts.get(item.candidate.sessionId),
    });
    return true;
  }

  /** Recheck synchronously at dispatch after quota I/O and queued continuations. */
  private async captureDispatchAllowed(cachedFingerprint?: string): Promise<string | undefined> {
    const config = this.deps.config();
    // 写入开关在本轮开始后被关闭时，不再领取新的抽取或迁移任务。
    if (!config.writeEnabled) return undefined;
    const fingerprint =
      cachedFingerprint !== undefined && !this.configCircuitBreaker.hasTrippedState()
        ? cachedFingerprint
        : this.modelConfigFingerprint('capture', config);
    if (
      !(await this.modelTasksAllowed('capture', config, fingerprint)) ||
      !this.modelSchedulingAllowed('capture', config)
    ) {
      return undefined;
    }
    return fingerprint;
  }

  /**
   * 迁移单个旧文件，返回是否消耗了本轮模型额度。环境故障不计次，停止本批模型任务并在下次唤醒继续；
   * 其余失败按文件内容计次，满 LEGACY_MIGRATION_MAX_ATTEMPTS 次后停止，内容变化才再试。
   */
  private async migrateCandidate(
    candidate: LegacyMigrationCandidate,
    round: GenerationRound,
  ): Promise<boolean> {
    const { attempts, config, capturedScopeKeys, stats } = round;
    const ref = legacyRef(candidate);
    const result = await this.deps.legacyMigration.migrate(candidate);
    switch (result.status) {
      case 'migrated':
      case 'empty':
        if (result.status === 'migrated') capturedScopeKeys.add(GLOBAL_SCOPE_KEY);
        stats[result.status] += 1;
        logger.info(
          { ...ref, result: result.status },
          '[memory-v2] legacy migration file completed',
        );
        return true;
      case 'stale-input':
        stats.deferred += 1;
        logger.info(
          { ...ref, reason: 'stale-input' },
          '[memory-v2] legacy migration file deferred',
        );
        return true;
      case 'deferred': {
        if (!countsTowardCaptureAttempts(result.reason)) {
          stats.deferred += 1;
          this.blockModelAfterEnvironmentFailure(candidate, config);
          logger.info(
            { ...ref, reason: result.reason },
            '[memory-v2] legacy migration file deferred',
          );
          return true;
        }
        const previous = attempts.get(candidate.sessionId);
        const attempt =
          (previous?.sourceRevision === candidate.sourceRevision ? previous.attempts : 0) + 1;
        stats.failed += 1;
        await this.recordFailure(candidate, result.reason, config);
        logger.warn(
          { ...ref, reason: result.reason, attempt, maxAttempts: LEGACY_MIGRATION_MAX_ATTEMPTS },
          attempt >= LEGACY_MIGRATION_MAX_ATTEMPTS
            ? '[memory-v2] legacy migration file gave up'
            : '[memory-v2] legacy migration file failed',
        );
        // 放弃是终态：登记后不再算待迁，其余文件处理完毕即可收尾。
        if (attempt >= LEGACY_MIGRATION_MAX_ATTEMPTS) {
          await this.deps.legacyMigration.abandon(candidate);
        }
        return true;
      }
    }
  }

  private async loadAttempts(): Promise<ReadonlyMap<string, CaptureAttemptRow>> {
    const rows = await this.deps.repository.listCaptureAttempts(GLOBAL_SCOPE_KEY);
    return new Map(rows.map((row) => [row.sessionId, row]));
  }

  /** 失败记账过滤：退避期内跳过；同 revision 耗尽转 retry-exhausted 终态(§2.3)。 */
  private isBackedOff(
    attempts: ReadonlyMap<string, CaptureAttemptRow>,
    candidate: { readonly sessionId: string; readonly sourceRevision: string },
    maxAttempts: number,
  ): boolean {
    if ((this.retryAfter.get(captureHoldKey(candidate)) ?? 0) > this.deps.nowMs()) return true;
    const attempt = attempts.get(candidate.sessionId);
    if (!attempt) return false;
    if (attempt.sourceRevision !== candidate.sourceRevision) return false;
    // 旧版本把环境故障也记入次数；最后一次失败是环境故障的历史行不判耗尽，让会话恢复抽取。
    if (attempt.attempts >= maxAttempts && countsTowardCaptureAttempts(attempt.lastReason)) {
      return true;
    }
    return attempt.retryAtMs > this.deps.nowMs();
  }

  /** 返回本次是否消耗了模型抽取额度。 */
  private async captureCandidate(
    candidate: Parameters<CaptureService['capture']>[0],
    config: MemoryV2Config,
    capturedScopeKeys: Set<ScopeKey>,
  ): Promise<boolean> {
    const result = await this.deps.capture.capture(candidate);
    switch (result.status) {
      case 'unchanged':
      case 'ineligible':
        return false;
      case 'stale-input':
        return true;
      case 'deferred': {
        if (countsTowardCaptureAttempts(result.reason)) {
          await this.recordFailure(candidate, result.reason, config);
          return true;
        }
        const retryAtMs = this.blockModelAfterEnvironmentFailure(candidate, config);
        this.event('capture.held', { candidate, reason: result.reason, retryAtMs });
        return true;
      }
      case 'updated':
        capturedScopeKeys.add(GLOBAL_SCOPE_KEY);
        return true;
    }
  }

  /**
   * 环境故障与内容无关：停止本批模型任务，不消耗重试次数；进程内退避避免同一项在后续唤醒中
   * 反复占住队首(§10)。
   */
  private blockModelAfterEnvironmentFailure(
    candidate: { readonly sessionId: string; readonly sourceRevision: string },
    config: MemoryV2Config,
  ): number {
    this.modelBlockedUntilMs = this.deps.nowMs() + 60_000;
    const retryAtMs = this.deps.nowMs() + config.captureFailureBackoffMs;
    this.holdUntil(captureHoldKey(candidate), retryAtMs);
    return retryAtMs;
  }

  private async recordFailure(
    candidate: { readonly sessionId: string; readonly sourceRevision: string },
    reason: string,
    config: MemoryV2Config,
  ): Promise<void> {
    try {
      await this.deps.repository.recordCaptureFailure({
        scopeKey: GLOBAL_SCOPE_KEY,
        sessionId: candidate.sessionId,
        sourceRevision: candidate.sourceRevision,
        reason,
        retryAtMs: this.deps.nowMs() + config.captureFailureBackoffMs,
        nowMs: this.deps.nowMs(),
      });
    } catch (error) {
      this.reportFailure(error);
    }
  }

  private async clearEmptyScopes(
    work: ReconciliationWorkResult,
    capturedScopeKeys: ReadonlySet<ScopeKey>,
  ): Promise<void> {
    const governanceScopes = new Set(work.scopesNeedingGovernance);
    const scopes = new Set([...work.activeScopes, ...governanceScopes, ...capturedScopeKeys]);
    for (const scopeKey of scopes) {
      try {
        const scope = await this.deps.repository.getScope(scopeKey);
        if (!scope || scope.consolidatedDigest === undefined) continue;
        const sessions = await this.deps.repository.selectCurrentSessions({
          scopeKey,
          createdAfterMs: scope.resetAtMs,
          maxSessions: 1,
        });
        if (sessions.length > 0) continue;
        if ((await this.deps.repository.listAdHocNotes(scopeKey)).length > 0) continue;
        const result = await this.deps.consolidation.rebuild(scopeKey, {
          reason: governanceScopes.has(scopeKey) ? 'governance' : 'routine',
        });
        this.handleConsolidationResult(scopeKey, result);
      } catch (error) {
        if (!isUnrecoverableMemoryModelConfigError(error)) this.reportFailure(error);
      }
    }
  }

  private async consolidateScopes(
    work: ReconciliationWorkResult,
    capturedScopeKeys: ReadonlySet<ScopeKey>,
  ): Promise<void> {
    // 治理产生的待整理绕过成功冷却；常规刷新受冷却约束(§5.6)。
    const governanceScopes = new Set(work.scopesNeedingGovernance);
    const scopes = new Set([...work.activeScopes, ...governanceScopes, ...capturedScopeKeys]);
    for (const scopeKey of scopes) {
      const key = `scope:${scopeKey}`;
      if ((this.retryAfter.get(key) ?? 0) > this.deps.nowMs()) {
        this.event('consolidation.skipped', {
          scopeKey,
          reason: 'retry-backoff',
          retryAtMs: this.retryAfter.get(key),
        });
        continue;
      }
      // Recheck synchronously at dispatch after quota I/O and queued continuations.
      if (
        !(await this.modelTasksAllowed('consolidation', this.deps.config())) ||
        !this.modelSchedulingAllowed('consolidation', this.deps.config())
      ) {
        break;
      }
      const fingerprint = this.modelConfigFingerprint('consolidation', this.deps.config());
      try {
        const result = await this.deps.consolidation.rebuild(scopeKey, {
          reason: governanceScopes.has(scopeKey) ? 'governance' : 'routine',
        });
        this.handleConsolidationResult(scopeKey, result);
      } catch (error) {
        if (this.tripOnConfigError('consolidation', fingerprint, error)) break;
        this.deferConsolidation(scopeKey, error);
      }
    }
  }

  private handleConsolidationResult(
    scopeKey: ScopeKey,
    result: Awaited<ReturnType<ConsolidationService['rebuild']>>,
  ): void {
    if (result.status === 'deferred') {
      this.deferConsolidation(scopeKey, result.reason);
      return;
    }
    this.consolidationFailures.delete(scopeKey);
    if (result.status === 'skipped') {
      // 窗口不足是环境事实而非本轮失败：不进失败退避，只发诊断事件与 warn，下一次唤醒再试。
      this.event('consolidation.skipped', {
        scopeKey,
        reason: result.reason,
        contextWindow: result.contextWindow,
      });
      logger.warn(
        { scopeKey, reason: result.reason, contextWindow: result.contextWindow },
        '[memory-v2] consolidation skipped: model context window too small',
      );
    }
  }

  private tripOnConfigError(
    kind: 'capture' | 'consolidation',
    capturedFingerprint: string,
    error: unknown,
  ): boolean {
    if (!isUnrecoverableMemoryModelConfigError(error)) return false;
    const currentFingerprint = this.modelConfigFingerprint(kind, this.deps.config());
    if (this.configCircuitBreaker.trip(capturedFingerprint, error, currentFingerprint)) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        { kind, message },
        '[memory-v2] memory model configuration is invalid; pausing memory model tasks until config changes',
      );
      this.reportFailure(error);
    }
    this.event('model.skipped', { kind, reason: 'model-config-invalid' });
    return true;
  }

  /** 整理草稿的清理只删文件、不调用模型；失败只上报，不打断本轮。 */
  private async cleanCheckpoints(clean: () => Promise<void>): Promise<void> {
    try {
      await clean();
    } catch (error) {
      this.reportFailure(error);
    }
  }

  private async cleanupResetFiles(work: ReconciliationWorkResult): Promise<void> {
    for (const scopeKey of work.scopesNeedingFileCleanup) {
      try {
        await this.deps.scopeMutation.withScopeMutation(scopeKey, async () => {
          const scope = await this.deps.repository.getScope(scopeKey);
          if (!scope || scope.resetAtMs === 0 || scope.consolidatedDigest !== undefined) return;
          const sessions = await this.deps.repository.selectCurrentSessions({
            scopeKey,
            createdAfterMs: scope.resetAtMs,
            maxSessions: 1,
          });
          if (sessions.length === 0) await this.deps.fileStore.deleteScopeFiles(scopeKey);
        });
      } catch {
        // 下轮继续重试。
      }
    }
  }

  /**
   * 整理失败的进程内退避：一次失败的整理常耗费上百万 token，成功冷却又只从成功时刻起算，
   * 固定 60 秒退避会让失败在每次唤醒时重演。退避从 15 分钟起逐次翻倍，上限取成功冷却时长；
   * 任一非 deferred 结果清零计数。
   */
  private deferConsolidation(scopeKey: ScopeKey, error: unknown): void {
    const failures = (this.consolidationFailures.get(scopeKey) ?? 0) + 1;
    this.consolidationFailures.set(scopeKey, failures);
    const ceilingMs = Math.max(
      this.deps.config().publicationCooldownMs,
      CONSOLIDATION_FAILURE_BASE_BACKOFF_MS,
    );
    const delayMs = Math.min(
      CONSOLIDATION_FAILURE_BASE_BACKOFF_MS * 2 ** (failures - 1),
      ceilingMs,
    );
    this.holdUntil(`scope:${scopeKey}`, this.deps.nowMs() + delayMs);
    this.reportFailure(error);
  }

  /** 登记进程内退避；按插入顺序淘汰最旧条目，长时间运行也不会无界增长。 */
  private holdUntil(key: string, retryAtMs: number): void {
    this.retryAfter.delete(key);
    this.retryAfter.set(key, retryAtMs);
    if (this.retryAfter.size > 4096) {
      const oldest = this.retryAfter.keys().next().value;
      if (oldest !== undefined) this.retryAfter.delete(oldest);
    }
  }

  private event(event: string, payload: unknown): void {
    this.deps.diagnostics?.event(event, payload);
  }

  private reportFailure(error: unknown): void {
    this.event('reconciler.failed', { error });
    try {
      this.deps.reportFailure?.(error);
    } catch {
      /* 上报失败不影响后台恢复。 */
    }
  }
}

const CONSOLIDATION_FAILURE_BASE_BACKOFF_MS = 15 * 60 * 1000;
/** 旧记忆是一次性迁移，失败代价只是多等几轮唤醒，给比会话抽取更宽的重试次数。 */
const LEGACY_MIGRATION_MAX_ATTEMPTS = 5;

function attemptLimit(item: GenerationWork, config: MemoryV2Config): number {
  return item.kind === 'legacy'
    ? LEGACY_MIGRATION_MAX_ATTEMPTS
    : config.maxCaptureAttemptsPerRevision;
}

/** 同一内容已用尽重试次数（不含早期版本计入的环境故障）。 */
function legacyExhausted(
  attempt: CaptureAttemptRow | undefined,
  candidate: LegacyMigrationCandidate,
): boolean {
  return (
    attempt !== undefined &&
    attempt.sourceRevision === candidate.sourceRevision &&
    attempt.attempts >= LEGACY_MIGRATION_MAX_ATTEMPTS &&
    countsTowardCaptureAttempts(attempt.lastReason)
  );
}

/** 日志与诊断只记录迁移文件的身份，不含正文。 */
function legacyRef(candidate: LegacyMigrationCandidate) {
  return {
    sessionId: candidate.sessionId,
    sourceFile: candidate.sourceFile,
    sourceRevision: candidate.sourceRevision,
  };
}

/** 只有可归因于会话本身的失败计入重试次数；环境故障换个时间重发就可能成功(§10)。 */
function countsTowardCaptureAttempts(reason: string | undefined): boolean {
  return reason !== 'model-unavailable';
}

/** 环境故障的会话退避键；绑定 revision，会话更新后立即重新入场。 */
function captureHoldKey(candidate: {
  readonly sessionId: string;
  readonly sourceRevision: string;
}): string {
  return `capture:${candidate.sessionId}:${candidate.sourceRevision}`;
}
