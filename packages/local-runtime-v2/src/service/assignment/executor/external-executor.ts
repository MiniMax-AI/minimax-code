import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ConversationTurnRejectedError } from '@mavis/conversation-contract';
import type { GlobalEvent } from '@mavis/shared/global-events';

import { settleInBackground } from '../../../infra/async/settle.js';
import {
  describeDispatchAttachmentRefusals,
  dispatchAttachments,
  refusedDispatchAttachments,
} from '../../../infra/conversation/dispatch-attachments.js';
import type { BunnyDb } from '../../../infra/db/bunny-store.js';
import { formatSafetyWithdrawalDetail } from '../../coordinator-text/index.js';
import { stoppedByRestart, type SessionRecord } from '../../session-system/index.js';
import { git } from '../../workspace/index.js';
import type { AssignmentOptions } from '../contracts.js';
import {
  isDirectory,
  projectStart,
  releaseExecutionLocation,
} from '../orchestration/execution-location.js';
import { findOwningTaskSessionId } from '../boundary/session-ancestry.js';
import { verifiedUserUploads } from '../../../infra/conversation/ssh-user-upload.js';
import { admittedPermissionMode } from '../permission/remote-mode.js';
import {
  AssignmentExecutorError,
  createExternalAssignmentPurpose,
  type AckExternalAssignmentEventsInput,
  type AssignmentExecutionSnapshot,
  type AssignmentExecutorOutboxKind,
  type CloseExternalAssignmentInput,
  type CloseExternalAssignmentResult,
  type ContinueExternalAssignmentInput,
  type ContinueExternalAssignmentResult,
  type ExecuteExternalAssignmentInput,
  type ExecuteExternalAssignmentResult,
  type ExternalAssignmentTask,
  type GetExternalAssignmentExecutionResult,
  type PullExternalAssignmentEventsInput,
  type PullExternalAssignmentEventsResult,
} from './contract.js';
import {
  ExternalAssignmentTasksRepository,
  type ExternalTasksStoreGate,
} from './external-tasks.repo.js';
import { deletePeerMeta, ensureExecutorId, readPeerMeta, writePeerMeta } from './identity.js';
import { AssignmentExecutorOutbox, type OutboxRetentionOptions } from './outbox.js';

const CONTINUE_DEDUPE_META_PREFIX = 'continue_dedupe:';
const RESTART_REPORTED_META_PREFIX = 'restart_reported:';

export interface ExternalAssignmentExecutorOptions {
  readonly bunnyDb: BunnyDb;
  readonly storeGate?: ExternalTasksStoreGate;
  readonly acceptPermissionSnapshot?: boolean;
  readonly sessions: AssignmentOptions['sessions'];
  readonly records: AssignmentOptions['records'];
  readonly conversation: AssignmentOptions['conversation'];
  readonly facts: AssignmentOptions['facts'];
  readonly assets: AssignmentOptions['assets'];
  readonly events: AssignmentOptions['events'];
  readonly agents: Pick<AssignmentOptions['agents'], 'taskAgent'>;
  readonly checkModel?: AssignmentOptions['checkModel'];
  /** Returns available skill names on this SSH host for the target projectDir. */
  readonly listAvailableSkills?: (projectDir: string) => Promise<readonly string[]>;
  readonly logger: AssignmentOptions['logger'];
  readonly nowMs?: () => number;
  readonly outboxOptions?: OutboxRetentionOptions;
  readonly externalTasks?: ExternalAssignmentTasksRepository;
}

const OUTBOX_TRACKED_EVENTS: ReadonlySet<GlobalEvent['type']> = new Set([
  'session.start',
  'session.finish',
  'session.error',
  'session.abort',
  'permission.ask',
  'permission.resolved',
  'questionnaire.ask',
  'questionnaire.dismiss',
  'questionnaire.superseded',
  'questionnaire.state',
]);

const CONTINUABLE_STATES = new Set<ExternalAssignmentTask['state']>(['running', 'completed']);

/**
 * SSH-host execution endpoint for remote Bunny assignments (plan §4.5, §5.1–5.3).
 *
 * - Does not check this machine's own Bunny enable toggle; opens `bunny.sqlite` lazily on first
 *   incoming `ExecuteAssignment`.
 * - Persists external tasks in `assignment_executor_tasks` (isolated from this machine's Bunny
 *   ledger) and emits reliable, per-coordinator outbox events to `assignment_executor_outbox`.
 * - Generates and persists a stable `executor_id` in `assignment_peer_meta`.
 */
export class ExternalAssignmentExecutor {
  readonly tasks: ExternalAssignmentTasksRepository;
  readonly outbox: AssignmentExecutorOutbox;
  private readonly nowMs: () => number;
  private readonly unsubscribeEvents: () => void;
  private readonly inflightContinues = new Map<string, Promise<ContinueExternalAssignmentResult>>();
  private readonly inflightExecutes = new Map<string, Promise<ExecuteExternalAssignmentResult>>();
  private closed = false;

  constructor(private readonly options: ExternalAssignmentExecutorOptions) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.tasks =
      options.externalTasks ??
      new ExternalAssignmentTasksRepository(options.bunnyDb, options.storeGate);
    this.outbox = new AssignmentExecutorOutbox(options.bunnyDb, {
      nowMs: this.nowMs,
      ...options.outboxOptions,
    });
    this.unsubscribeEvents = options.events.subscribe({
      next: (event) => {
        if (this.closed) return;
        if (!OUTBOX_TRACKED_EVENTS.has(event.type)) return;
        settleInBackground(this.handleEvent(event));
      },
    });
  }

  /** Ensures the Bunny store can be opened and returns this host's stable executor_id. */
  private ensureReadyExecutorId(): string {
    if (this.options.storeGate) {
      try {
        this.options.storeGate.open();
      } catch (error) {
        throw new AssignmentExecutorError(
          'ASSIGNMENT_EXECUTOR_UNAVAILABLE',
          error instanceof Error ? error.message : 'Bunny store could not be opened',
          503,
        );
      }
      if (this.options.storeGate.unavailable !== undefined) {
        throw new AssignmentExecutorError(
          'ASSIGNMENT_EXECUTOR_UNAVAILABLE',
          this.options.storeGate.unavailable,
          503,
        );
      }
    }
    this.tasks.initializeIndex();
    return ensureExecutorId(this.options.bunnyDb);
  }

  async execute(input: ExecuteExternalAssignmentInput): Promise<ExecuteExternalAssignmentResult> {
    const executorId = this.ensureReadyExecutorId();
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_INVALID_ARGUMENT',
        'session_id is required',
        400,
      );
    }

    const inflight = this.inflightExecutes.get(sessionId);
    if (inflight) {
      await inflight;
      return this.execute(input);
    }
    // Register before the first read yields so concurrent creates cannot both pass it.
    const run = this.executeOrReplay(input, sessionId, executorId);
    this.inflightExecutes.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.inflightExecutes.get(sessionId) === run) this.inflightExecutes.delete(sessionId);
    }
  }

  private async executeOrReplay(
    input: ExecuteExternalAssignmentInput,
    sessionId: string,
    executorId: string,
  ): Promise<ExecuteExternalAssignmentResult> {
    const existing = await this.tasks.get(sessionId);
    if (!existing) return this.executeNew(input, sessionId, executorId);
    if (
      existing.coordinatorId !== input.coordinator.coordinatorId ||
      existing.coordinator.sessionId !== input.coordinator.sessionId
    ) {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_INVALID_ARGUMENT',
        'Session belongs to another coordinator',
        409,
      );
    }
    if (existing.state === 'running') await this.submitInitial(sessionId);
    return {
      sessionId,
      workspaceDir: existing.workspaceDir,
      runLocation: existing.runLocation,
      reused: true,
      executorId,
    };
  }

  private async submitInitial(sessionId: string): Promise<void> {
    const pending = this.tasks.pendingInitialSubmission(sessionId);
    if (!pending) return;
    try {
      await this.options.conversation.ingress.submit(pending);
    } catch (error) {
      if (
        !(error instanceof ConversationTurnRejectedError) ||
        error.sessionId !== sessionId ||
        error.reason !== 'duplicate'
      )
        throw error;
    }
    this.tasks.confirmInitialSubmission(sessionId);
  }

  async continue(
    input: ContinueExternalAssignmentInput,
  ): Promise<ContinueExternalAssignmentResult> {
    this.ensureReadyExecutorId();
    const key = continueDedupeKey(input.sessionId, input.idempotencyKey);
    const pending = this.inflightContinues.get(key);
    if (pending) {
      const { turnId } = await pending;
      return { mode: 'duplicate', ...(turnId ? { turnId } : {}) };
    }
    const run = this.continueOnce(input, key);
    this.inflightContinues.set(key, run);
    try {
      return await run;
    } finally {
      this.inflightContinues.delete(key);
    }
  }

  private async continueOnce(
    input: ContinueExternalAssignmentInput,
    dedupeKey: string,
  ): Promise<ContinueExternalAssignmentResult> {
    const task = await this.tasks.get(input.sessionId);
    if (!task) {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_NOT_FOUND',
        `External assignment not found: ${input.sessionId}`,
        404,
      );
    }
    if (!CONTINUABLE_STATES.has(task.state)) {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_CLOSED',
        `External assignment is already closed: ${input.sessionId}`,
        409,
      );
    }

    const seen = readPeerMeta(this.options.bunnyDb, dedupeKey);
    if (seen !== undefined) {
      return { mode: 'duplicate', ...(seen ? { turnId: seen } : {}) };
    }

    const session = await this.options.sessions.get(input.sessionId);
    if (!session || session.archived) {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_NOT_FOUND',
        `External assignment session is missing or archived: ${input.sessionId}`,
        404,
      );
    }

    if (input.reminder) {
      this.tasks.updateReminder(input.sessionId, input.reminder);
    }
    const { files: filePaths, directories: dirPaths } = await partitionRemoteAttachments(
      input.attachmentPaths ?? [],
      input.userUploadReceipts,
    );
    const attachments = dispatchAttachments(filePaths);
    const content = appendDirectoryAttachmentBlock(input.content, dirPaths);
    const origin = coordinatorOrigin(task.coordinator, 'send');
    const result = await this.deliverContinuation(
      session,
      { ...input, content },
      attachments,
      origin,
    );
    writePeerMeta(this.options.bunnyDb, dedupeKey, result.turnId ?? '');
    return result;
  }

  async close(input: CloseExternalAssignmentInput): Promise<CloseExternalAssignmentResult> {
    this.ensureReadyExecutorId();
    const task = await this.tasks.get(input.sessionId);
    if (!task) {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_NOT_FOUND',
        `External assignment not found: ${input.sessionId}`,
        404,
      );
    }

    if (input.state === 'completed' && !input.interrupt) {
      const session = await this.options.sessions.get(input.sessionId);
      if (session?.status === 'started') return { closed: false, interrupted: false };
    }

    let interrupted = false;
    if (input.interrupt) {
      interrupted = await this.interruptSession(input.sessionId, input.state);
    }
    if (task.state === 'running' || (task.state === 'completed' && input.state !== 'completed')) {
      this.tasks.markClosed(input.sessionId, input.state, this.nowMs());
    }
    return { closed: true, interrupted };
  }

  async execution(sessionIds: readonly string[]): Promise<GetExternalAssignmentExecutionResult> {
    const executorId = this.ensureReadyExecutorId();
    const executions: AssignmentExecutionSnapshot[] = [];
    for (const sessionId of sessionIds) {
      const task = await this.tasks.get(sessionId);
      if (!task) continue;
      const view = await this.buildExecutionSnapshot(task);
      executions.push(view);
    }
    return { executions, executorId };
  }

  pullEvents(input: PullExternalAssignmentEventsInput): PullExternalAssignmentEventsResult {
    const executorId = this.ensureReadyExecutorId();
    const pulled = this.outbox.pull(input.coordinatorId, input.afterSeq, input.limit);
    return { ...pulled, executorId };
  }

  ackEvents(input: AckExternalAssignmentEventsInput): { readonly ok: true } {
    this.ensureReadyExecutorId();
    this.outbox.ack(input.coordinatorId, input.upToSeq);
    return { ok: true };
  }

  /** Records background tasks that finished after an external assignment was closed. */
  async recordClosedBackgroundTasks(sessionId: string, tasks: readonly object[]): Promise<boolean> {
    const task = await this.tasks.get(sessionId);
    if (!task || task.state === 'running') return false;
    this.outbox.append({
      coordinatorId: task.coordinatorId,
      sessionId: task.sessionId,
      kind: 'background_finished_after_close',
      payload: { tasks },
    });
    return true;
  }

  /**
   * Startup recovery on the SSH host: scans running external tasks (only when bunny.sqlite already
   * exists), emitting `interrupted_by_restart` when a previous turn was cut off by restart, or
   * `session_gone` when the task session was deleted or archived.
   */
  async recover(): Promise<void> {
    this.tasks.initializeIndex();
    const running = this.tasks.listRunning();
    for (const task of running) {
      await this.recoverTask(task);
    }
  }

  closeService(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeEvents();
  }

  private async executeNew(
    input: ExecuteExternalAssignmentInput,
    sessionId: string,
    executorId: string,
  ): Promise<ExecuteExternalAssignmentResult> {
    await this.validateSkills(input.projectDir, input.skills ?? []);
    await this.validateModel(input.model);

    if (!(await isDirectory(input.projectDir))) {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_INVALID_ARGUMENT',
        `Project directory does not exist: ${input.projectDir}`,
        400,
      );
    }

    const sessionBeforeRetry = await this.options.sessions.get(sessionId);
    if (sessionBeforeRetry) return this.resumeCreation(sessionBeforeRetry, input, executorId);

    const reusedDir = input.reuseWorkspaceDir?.trim();
    let start:
      | Awaited<ReturnType<typeof projectStart>>
      | {
          workspaceDir: string;
          runLocation: { readonly mode: 'existing-worktree'; readonly parentRepoDir: string };
          subPath?: undefined;
          claim: { readonly createdDirs: readonly string[] };
        };
    if (reusedDir) {
      if (!(await isDirectory(reusedDir))) {
        throw new AssignmentExecutorError(
          'ASSIGNMENT_INVALID_ARGUMENT',
          `Reuse workspace directory does not exist: ${reusedDir}`,
          400,
        );
      }
      start = {
        workspaceDir: reusedDir,
        runLocation: { mode: 'existing-worktree', parentRepoDir: input.projectDir },
        claim: { createdDirs: [] },
      };
    } else {
      const wantWorktree = input.runLocation === 'new-worktree';
      start = await projectStart(input.projectDir, wantWorktree, this.nowMs());
    }
    const agentName = await this.options.agents.taskAgent(input.agentName);
    const runLocationMode = start.runLocation?.mode ?? 'current';

    const createdSession = await this.createTaskSession(input, sessionId, agentName, start);
    const session = await this.persistAndSubmitNewTask(
      createdSession,
      input,
      runLocationMode,
      start,
    );

    return {
      sessionId: session.sessionId,
      workspaceDir: session.workspaceDir,
      runLocation: runLocationMode,
      reused: false,
      executorId,
    };
  }

  private async resumeCreation(
    session: SessionRecord,
    input: ExecuteExternalAssignmentInput,
    executorId: string,
  ): Promise<ExecuteExternalAssignmentResult> {
    const { sessionId } = session;
    const pending = readPeerMeta(this.options.bunnyDb, `create_pending:${sessionId}`);
    const intent = pending ? JSON.parse(pending) : undefined;
    if (
      session.purpose !== createExternalAssignmentPurpose(input.coordinator) ||
      intent?.fingerprint !== creationFingerprint(input)
    ) {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_INVALID_ARGUMENT',
        'Session already exists',
        409,
      );
    }
    const restored = await this.persistAndSubmitNewTask(session, input, intent.runLocation, {
      subPath: intent.subPath,
      claim: { createdDirs: [] },
      resuming: true,
    });
    return {
      sessionId,
      workspaceDir: restored.workspaceDir,
      runLocation: intent.runLocation,
      reused: true,
      executorId,
    };
  }

  private async createTaskSession(
    input: ExecuteExternalAssignmentInput,
    sessionId: string,
    agentName: string,
    start: {
      readonly workspaceDir: string;
      readonly runLocation?:
        | Awaited<ReturnType<typeof projectStart>>['runLocation']
        | { readonly mode: 'existing-worktree'; readonly parentRepoDir: string };
      readonly subPath?: string;
      readonly claim: Awaited<ReturnType<typeof projectStart>>['claim'];
    },
  ): Promise<SessionRecord> {
    try {
      // Session 和外派账本在不同数据库。中途退出时只允许原请求补齐这次创建。
      writePeerMeta(
        this.options.bunnyDb,
        `create_pending:${sessionId}`,
        JSON.stringify({
          fingerprint: creationFingerprint(input),
          runLocation: start.runLocation?.mode ?? 'current',
          subPath: start.subPath,
        }),
      );
      return await this.options.records.createSession({
        sessionId,
        agentName,
        workspaceDir: start.workspaceDir,
        projectWorkspaceDir: input.projectDir,
        ...(start.runLocation
          ? { runLocation: start.runLocation, appMode: 'coding' as const }
          : {}),
        title: input.title,
        sessionKind: 'conversation',
        parentSessionId: null,
        purpose: createExternalAssignmentPurpose(input.coordinator),
        visibility: 'visible',
        ...(input.model ? { model: input.model } : {}),
      });
    } catch (error) {
      deletePeerMeta(this.options.bunnyDb, `create_pending:${sessionId}`);
      await releaseExecutionLocation(start.claim, this.options.logger);
      throw error;
    }
  }

  private async persistAndSubmitNewTask(
    createdSession: SessionRecord,
    input: ExecuteExternalAssignmentInput,
    runLocationMode: string,
    start: {
      readonly subPath?: string;
      readonly resuming?: boolean;
      readonly claim: Awaited<ReturnType<typeof projectStart>>['claim'];
    },
  ): Promise<SessionRecord> {
    let session = createdSession;
    try {
      session = await this.applySubPath(createdSession, start.subPath);
      const permissionMode = admittedPermissionMode(
        input,
        this.options.acceptPermissionSnapshot === true,
      );
      const { files: filePaths, directories: dirPaths } = await partitionRemoteAttachments(
        input.attachmentPaths ?? [],
        input.userUploadReceipts,
      );
      this.tasks.insert(
        buildExternalTaskRecord(session, input, runLocationMode, {
          createdAtMs: this.nowMs(),
          permissionMode,
        }),
        {
          sessionId: session.sessionId,
          source: 'communication',
          // Queue dedupe ends when its row is consumed. Direct admission retains a Turn receipt.
          allowQueue: false,
          requestedTurnId: `turn_${randomUUID()}`,
          clientRequestId: `external-assignment:initial:${session.sessionId}`,
          message: {
            content: appendDirectoryAttachmentBlock(input.content, dirPaths),
            attachments: dispatchAttachments(filePaths),
            origin: coordinatorOrigin(input.coordinator, 'create'),
          },
        },
      );
    } catch (error) {
      if (!start.resuming) {
        await this.rollbackCreate(session.sessionId, start.claim);
        deletePeerMeta(this.options.bunnyDb, `create_pending:${session.sessionId}`);
      }
      throw error;
    }
    deletePeerMeta(this.options.bunnyDb, `create_pending:${session.sessionId}`);
    // After persistence, failures may follow admission. Preserve the exact request and workspace.
    await this.submitInitial(session.sessionId);
    return session;
  }

  private async validateSkills(projectDir: string, skills: readonly string[]): Promise<void> {
    const requested = skills.map((s) => s.trim()).filter(Boolean);
    if (requested.length === 0 || !this.options.listAvailableSkills) return;
    const available = [...new Set(await this.options.listAvailableSkills(projectDir))];
    const availableSet = new Set(available);
    const missing = requested.filter((skill) => !availableSet.has(skill));
    if (missing.length > 0) {
      throw new AssignmentExecutorError(
        'RUNTIME_CAPABILITY_MISSING',
        `Missing required skills on SSH host: ${missing.join(', ')}`,
        422,
        { missing, available },
      );
    }
  }

  private async validateModel(model: ExecuteExternalAssignmentInput['model']): Promise<void> {
    if (!model || !this.options.checkModel) return;
    try {
      await this.options.checkModel(model);
    } catch (error) {
      throw new AssignmentExecutorError(
        'MODEL_UNAVAILABLE',
        error instanceof Error ? error.message : 'Requested model is unavailable on this SSH host.',
        422,
      );
    }
  }

  private async applySubPath(
    session: SessionRecord,
    subPath: string | undefined,
  ): Promise<SessionRecord> {
    if (!subPath) return session;
    const candidate = path.join(session.workspaceDir, subPath);
    if (!(await isDirectory(candidate))) return session;
    const updated = await this.options.sessions.update(session.sessionId, {
      workspaceDir: candidate,
    });
    return updated ?? session;
  }

  private async rollbackCreate(
    sessionId: string,
    claim: Awaited<ReturnType<typeof projectStart>>['claim'],
  ): Promise<void> {
    this.tasks.delete(sessionId);
    try {
      await this.options.conversation.lifecycle.deleteSession(sessionId);
    } finally {
      await releaseExecutionLocation(claim, this.options.logger);
    }
  }

  private async deliverContinuation(
    session: SessionRecord,
    input: ContinueExternalAssignmentInput,
    attachments: ReturnType<typeof dispatchAttachments>,
    origin: Record<string, unknown>,
  ): Promise<ContinueExternalAssignmentResult> {
    if (input.delivery === 'steer') {
      const steered = await this.options.conversation.ingress.steer({
        sessionId: session.sessionId,
        source: 'communication',
        producerId: 'external-assignment',
        idempotencyKey: input.idempotencyKey,
        raceFallback: 'queue',
        message: { content: input.content, attachments, origin },
      });
      if (steered.mode === 'duplicate') {
        return { mode: 'duplicate', ...(steered.turnId ? { turnId: steered.turnId } : {}) };
      }
      const mode = steered.mode === 'activated' ? 'started' : steered.mode;
      return { mode, ...(steered.turnId ? { turnId: steered.turnId } : {}) };
    }
    return this.enqueueContinuation(session, input, attachments, origin);
  }

  private async enqueueContinuation(
    session: SessionRecord,
    input: ContinueExternalAssignmentInput,
    attachments: ReturnType<typeof dispatchAttachments>,
    origin: Record<string, unknown>,
  ): Promise<ContinueExternalAssignmentResult> {
    // 入队与写入回执之间可能重启，队列和已开始的轮次都要能识别同一请求。
    const requestId = continueDedupeKey(session.sessionId, input.idempotencyKey);
    const requestedTurnId = `turn_${createHash('sha256').update(requestId).digest('hex')}`;
    let submitted;
    try {
      submitted = await this.options.conversation.ingress.submit({
        sessionId: session.sessionId,
        source: 'communication',
        allowQueue: true,
        clientRequestId: requestId,
        requestedTurnId,
        message: { content: input.content, attachments, origin },
      });
    } catch (error) {
      if (
        error instanceof ConversationTurnRejectedError &&
        error.sessionId === session.sessionId &&
        error.reason === 'duplicate'
      ) {
        return { mode: 'duplicate', turnId: requestedTurnId };
      }
      throw error;
    }
    const mode = submitted.queue ? 'queued' : 'started';
    const turnId =
      typeof submitted.turnId === 'string' && submitted.turnId.length > 0
        ? submitted.turnId
        : undefined;
    return { mode, ...(turnId ? { turnId } : {}) };
  }

  private async interruptSession(sessionId: string, state: string): Promise<boolean> {
    const ingress = this.options.conversation.ingress;
    for (const item of await ingress.listQueued(sessionId)) {
      if (item.status === 'queued') {
        await ingress.cancelQueued(sessionId, item.itemId);
      }
    }
    const stopped = await ingress.interruptTurn({
      sessionId,
      reason: 'user_stop',
      initiator: `external_assignment_${state}`,
    });
    if (stopped.status === 'abort-timeout' || stopped.status === 'turn-mismatch') {
      throw new AssignmentExecutorError(
        'ASSIGNMENT_CLOSE_UNCONFIRMED',
        `Could not stop this SSH task: ${stopped.status}`,
        409,
      );
    }
    return stopped.status !== 'not-running';
  }

  private async buildExecutionSnapshot(
    task: ExternalAssignmentTask,
  ): Promise<AssignmentExecutionSnapshot> {
    const session = await this.options.sessions.get(task.sessionId);
    if (!session) {
      return {
        sessionId: task.sessionId,
        sessionStatus: 'missing',
        archived: true,
        title: task.reminder.title,
        workspaceDir: task.workspaceDir,
        state: 'stopped',
        pendingPermissionCount: 0,
        pendingQuestionCount: 0,
        runningBackgroundTask: false,
        closed: task.state !== 'running',
      };
    }
    const status = await this.options.facts.status(session);
    const runningBackgroundTask = this.options.facts.hasRunningBackgroundTask
      ? await this.options.facts.hasRunningBackgroundTask(session.sessionId)
      : false;
    const gitSummary = await readWorkspaceGitSummary(session.workspaceDir);
    return {
      sessionId: session.sessionId,
      sessionStatus: session.status,
      archived: session.archived === true,
      title: session.title ?? task.reminder.title,
      workspaceDir: session.workspaceDir,
      state: status.state,
      pendingPermissionCount: status.pendingPermissionCount,
      pendingQuestionCount: status.pendingQuestionCount,
      ...(status.waitingDetail ? { waitingDetail: status.waitingDetail } : {}),
      ...(status.turnStartedAt !== undefined ? { turnStartedAt: status.turnStartedAt } : {}),
      ...(status.turnEndedAt !== undefined ? { turnEndedAt: status.turnEndedAt } : {}),
      ...(status.errorMessage ? { error: status.errorMessage } : {}),
      runningBackgroundTask,
      closed: task.state !== 'running',
      ...gitSummary,
    };
  }

  private async recoverTask(task: ExternalAssignmentTask): Promise<void> {
    const session = await this.options.sessions.get(task.sessionId);
    if (!session || session.archived) {
      const reason = session ? 'archived' : 'deleted';
      const key = `${RESTART_REPORTED_META_PREFIX}gone:${task.sessionId}:${reason}`;
      if (readPeerMeta(this.options.bunnyDb, key)) return;
      this.outbox.append({
        coordinatorId: task.coordinatorId,
        sessionId: task.sessionId,
        kind: 'session_gone',
        payload: { reason },
      });
      writePeerMeta(this.options.bunnyDb, key, '1');
      return;
    }

    if (!stoppedByRestart(session)) return;
    const last = await this.options.facts.lastTurn(session.sessionId);
    const turnId = last?.turnId ?? 'unknown';
    const key = `${RESTART_REPORTED_META_PREFIX}${task.sessionId}:${turnId}`;
    if (readPeerMeta(this.options.bunnyDb, key)) return;
    this.outbox.append({
      coordinatorId: task.coordinatorId,
      sessionId: task.sessionId,
      ...(last?.turnId ? { turnId: last.turnId } : {}),
      kind: 'interrupted_by_restart',
      payload: { turnId },
    });
    writePeerMeta(this.options.bunnyDb, key, '1');
  }

  private async handleEvent(event: GlobalEvent): Promise<void> {
    try {
      const rawSessionId = readPayloadString(event.payload, 'sessionId');
      if (!rawSessionId) return;
      const task = await this.resolveOwningExternalTask(rawSessionId);
      if (!task) return;
      if (rawSessionId !== task.sessionId) {
        // A subagent can ask for user input, but its turn is not the task's report round.
        this.recordInteractionEvent(task, event, readPayloadString(event.payload, 'turnId'));
        return;
      }
      await this.recordEventForTask(task, event);
    } catch (error) {
      this.options.logger.warn(
        { error: error instanceof Error ? error.message : String(error), eventType: event.type },
        'External assignment outbox capture failed',
      );
    }
  }

  private async resolveOwningExternalTask(
    sessionId: string,
  ): Promise<ExternalAssignmentTask | undefined> {
    if (this.tasks.hasSync(sessionId)) {
      return this.tasks.get(sessionId);
    }
    // Subagents spawned under an external task session belong to that external task.
    const ownerId = await findOwningTaskSessionId(
      {
        sessions: this.options.sessions,
        tasks: {
          assignerOf: (id) => (this.tasks.hasSync(id) ? 'external' : undefined),
        },
      },
      sessionId,
    );
    return ownerId ? this.tasks.get(ownerId) : undefined;
  }

  private async recordEventForTask(
    task: ExternalAssignmentTask,
    event: GlobalEvent,
  ): Promise<void> {
    const turnId = readPayloadString(event.payload, 'turnId');
    if (event.type === 'session.start') {
      await this.recordStartEventForTask(task, event, turnId);
      return;
    }
    if (
      event.type === 'session.finish' ||
      event.type === 'session.error' ||
      event.type === 'session.abort'
    ) {
      await this.recordFinishedEventForTask(task, event, turnId);
      return;
    }
    this.recordInteractionEvent(task, event, turnId);
  }

  private async recordStartEventForTask(
    task: ExternalAssignmentTask,
    event: Extract<GlobalEvent, { type: 'session.start' }>,
    turnId: string | undefined,
  ): Promise<void> {
    if (event.payload.sessionId === task.sessionId && task.state === 'completed') {
      this.tasks.reopenCompleted(task.sessionId, event.timestamp);
    }
    const [startedByUser, acceptedAtMs] = await Promise.all([
      this.isTurnStartedByUser(task.sessionId, turnId),
      this.acceptedAtForTurn(task.sessionId, turnId),
    ]);
    this.emitOutbox({
      task,
      kind: 'turn_started',
      turnId,
      payload: { startedByUser, acceptedAtMs },
      atMs: event.timestamp,
    });
  }

  private async recordFinishedEventForTask(
    task: ExternalAssignmentTask,
    event: Extract<GlobalEvent, { type: 'session.finish' | 'session.error' | 'session.abort' }>,
    turnId: string | undefined,
  ): Promise<void> {
    const rawState = finishStateOf(event.type);
    const [startedByUser, safetyWithdrawal, assets] = await Promise.all([
      this.isTurnStartedByUser(task.sessionId, turnId),
      event.type === 'session.finish' && turnId
        ? this.options.facts.turnSafetyWithdrawal?.(task.sessionId, turnId)
        : undefined,
      turnId ? this.options.assets(task.sessionId, turnId) : [],
    ]);
    const state = safetyWithdrawal ? 'failed' : rawState;
    const detail = safetyWithdrawal
      ? formatSafetyWithdrawalDetail(safetyWithdrawal)
      : (readPayloadString(event.payload, 'error') ?? readPayloadString(event.payload, 'reason'));
    this.emitOutbox({
      task,
      kind: 'turn_finished',
      turnId,
      payload: {
        state,
        startedByUser,
        ...(detail ? { detail } : {}),
        ...(safetyWithdrawal ? { safetyWithdrawal } : {}),
        assets: assets.map((asset) => asset.path),
        assetRoles: assets
          .filter((asset) => asset.role)
          .map(({ path: assetPath, role }) => ({ path: assetPath, role })),
      },
      atMs: event.timestamp,
    });
  }

  private recordInteractionEvent(
    task: ExternalAssignmentTask,
    event: GlobalEvent,
    turnId: string | undefined,
  ): void {
    const entry = classifyInteractionEvent(event);
    if (!entry) return;
    this.emitOutbox({
      task,
      kind: entry.outboxKind,
      turnId,
      payload: entry.payload,
      atMs: event.timestamp,
    });
  }

  private emitOutbox(entry: {
    readonly task: ExternalAssignmentTask;
    readonly kind: AssignmentExecutorOutboxKind;
    readonly turnId?: string;
    readonly payload: Record<string, unknown>;
    readonly atMs: number;
  }): void {
    this.outbox.append({
      coordinatorId: entry.task.coordinatorId,
      sessionId: entry.task.sessionId,
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
      kind: entry.kind,
      payload: entry.payload,
      atMs: entry.atMs,
    });
  }

  private async acceptedAtForTurn(sessionId: string, turnId?: string): Promise<number | undefined> {
    if (!turnId) return undefined;
    try {
      const turn = await this.options.facts.latestTurn?.(sessionId);
      return turn?.turnId === turnId ? turn.acceptedAtMs : undefined;
    } catch {
      // A missing timing hint must not drop the lifecycle event.
      return undefined;
    }
  }

  private async isTurnStartedByUser(
    sessionId: string,
    turnId: string | undefined,
  ): Promise<boolean> {
    if (!turnId || !this.options.facts.startedByUser) return false;
    try {
      return (await this.options.facts.startedByUser(sessionId, turnId)) === true;
    } catch {
      return false;
    }
  }
}

function buildExternalTaskRecord(
  session: SessionRecord,
  input: ExecuteExternalAssignmentInput,
  runLocationMode: string,
  { createdAtMs, permissionMode }: { createdAtMs: number; permissionMode?: string },
): ExternalAssignmentTask {
  return {
    sessionId: session.sessionId,
    coordinatorId: input.coordinator.coordinatorId,
    coordinator: {
      ...input.coordinator,
      permissionSnapshotVersion: permissionMode ? 1 : undefined,
    },
    projectDir: input.projectDir,
    workspaceDir: session.workspaceDir,
    runLocation: runLocationMode,
    ...(permissionMode ? { permissionMode } : {}),
    reminder: input.reminder,
    skills: [...(input.skills ?? [])],
    state: 'running',
    createdAtMs,
  };
}

function classifyInteractionEvent(event: GlobalEvent):
  | {
      readonly outboxKind: 'needs_user' | 'needs_user_cleared';
      readonly payload: {
        readonly kind: string;
        readonly requestId: string;
        readonly summary: string;
      };
    }
  | undefined {
  const requestId =
    readPayloadString(event.payload, 'requestId') ?? readPayloadString(event.payload, 'id') ?? '';
  if (event.type === 'permission.ask' || event.type === 'questionnaire.ask') {
    const kind = event.type === 'permission.ask' ? 'permission' : 'questionnaire';
    const summary = readInteractionSummary(event.payload);
    return { outboxKind: 'needs_user', payload: { kind, requestId, summary } };
  }
  if (isClearedInteractionEvent(event)) {
    const kind = event.type === 'permission.resolved' ? 'permission' : 'questionnaire';
    return { outboxKind: 'needs_user_cleared', payload: { kind, requestId, summary: '' } };
  }
  return undefined;
}

function readInteractionSummary(payload: unknown): string {
  return (
    readPayloadString(payload, 'reason') ??
    readPayloadString(payload, 'toolName') ??
    readPayloadString(payload, 'title') ??
    ''
  );
}

function isClearedInteractionEvent(event: GlobalEvent): boolean {
  return (
    event.type === 'permission.resolved' ||
    event.type === 'questionnaire.dismiss' ||
    event.type === 'questionnaire.superseded' ||
    isQuestionnaireClearedState(event)
  );
}

function creationFingerprint(input: ExecuteExternalAssignmentInput): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function continueDedupeKey(sessionId: string, idempotencyKey: string): string {
  return `${CONTINUE_DEDUPE_META_PREFIX}${sessionId}:${idempotencyKey}`;
}

function coordinatorOrigin(
  coordinator: ExternalAssignmentTask['coordinator'],
  via: 'create' | 'send',
): Record<string, unknown> {
  return {
    assignment: {
      assignerSessionId: coordinator.sessionId,
      assignerAgentName: coordinator.agentName,
      assignerDisplayName: coordinator.agentDisplayName,
      coordinatorId: coordinator.coordinatorId,
      deviceName: coordinator.deviceName,
      via,
    },
  };
}

function finishStateOf(
  type: 'session.finish' | 'session.error' | 'session.abort',
): 'completed' | 'failed' | 'stopped' {
  if (type === 'session.finish') return 'completed';
  if (type === 'session.error') return 'failed';
  return 'stopped';
}

function isQuestionnaireClearedState(event: GlobalEvent): boolean {
  if (event.type !== 'questionnaire.state') return false;
  const state = event.payload.state;
  return (
    state.status === 'answered' || state.status === 'dismissed' || state.dismissedAt !== undefined
  );
}

function readPayloadString(payload: unknown, key: string): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function partitionRemoteAttachments(
  paths: readonly string[],
  receipts?: string,
): Promise<{ readonly files: string[]; readonly directories: string[] }> {
  const files: string[] = [];
  const directories: string[] = [];
  for (const raw of paths) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    if (await isDirectory(trimmed)) {
      directories.push(trimmed);
    } else {
      files.push(trimmed);
    }
  }
  const userAttached = await verifiedUserUploads(paths, receipts);
  const refused = await refusedDispatchAttachments(files, { userAttached });
  if (refused.length) {
    throw new AssignmentExecutorError(
      'ASSIGNMENT_ATTACHMENT_REFUSED',
      describeDispatchAttachmentRefusals(refused),
      400,
    );
  }
  return { files, directories };
}

function appendDirectoryAttachmentBlock(content: string, directories: readonly string[]): string {
  if (directories.length === 0) return content;
  const lines = directories.map((dir) => `<directory>${dir}</directory>`).join('\n');
  return `${content}\n\n${lines}`;
}

function parseGitBranchHeader(header: string): {
  readonly gitBranch?: string;
  readonly gitAheadCount?: number;
} {
  if (!header.startsWith('## ')) return {};
  const rest = header.slice(3).trim();
  const branchPart = rest.split('...')[0]?.split(' ')[0]?.trim();
  const gitBranch = branchPart && branchPart !== 'HEAD' ? branchPart : undefined;
  const aheadMatch = /\[ahead\s+(\d+)/u.exec(rest);
  const gitAheadCount = aheadMatch?.[1] ? Number(aheadMatch[1]) : undefined;
  return {
    ...(gitBranch ? { gitBranch } : {}),
    ...(gitAheadCount !== undefined ? { gitAheadCount } : {}),
  };
}

async function readWorkspaceGitSummary(workspaceDir: string): Promise<{
  readonly gitBranch?: string;
  readonly gitAheadCount?: number;
  readonly gitDirtyCount?: number;
}> {
  if (!workspaceDir) return {};
  try {
    const res = await git(['status', '--porcelain=v1', '--branch'], workspaceDir);
    if (res.code !== 0) return {};
    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    const header = lines[0] ?? '';
    const gitDirtyCount = Math.max(0, lines.length - (header.startsWith('## ') ? 1 : 0));
    return { ...parseGitBranchHeader(header), gitDirtyCount };
  } catch {
    return {};
  }
}
