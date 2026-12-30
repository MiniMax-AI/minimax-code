import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ConversationModelSelection } from '@mavis/conversation-contract';
import type {
  AssignmentExecutionView,
  ExecuteAssignmentReq,
} from '@mavis/protocol/local';

import { settleInBackground } from '../../../infra/async/settle.js';
import type { BunnyDb } from '../../../infra/db/bunny-store.js';
import {
  ASSIGNMENT_EXECUTOR_FEATURE,
  mapPeerTransportError,
  PEER_RUNTIME_ERROR_CODES,
  PeerRuntimeError,
  type PeerRuntimeInfo,
  type PeerRuntimeRegistry,
} from '../../peer-runtime/index.js';
import {
  createRuntimeSessionId,
  isAssignedByBunny,
  isRemoteAssignment,
  readSpaceContext,
  type AssignmentTaskRepository,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import { normalizeModelSelection } from '../../turn-system/index.js';
import { readGlobalConstraintExcerpt } from '../../working-state/index.js';
import { spaceLinkOf } from '../contracts.js';
import type {
  AssignmentAccepted,
  AssignmentOptions,
  RemoteAssignmentSendInput,
  ReserveRemoteDispatchInput,
} from '../contracts.js';
import { userUploadReceipt } from '../../../infra/conversation/ssh-user-upload.js';
import { claimFile, releaseExecutionLocation } from '../orchestration/execution-location.js';
import { assignmentSpaceBrief } from '../execution-reminder.js';
import { compensateClosedQuestions, prepareCloseQuestionsHook } from '../permission/task-preparation.js';
import { createdAssignment } from '../state/origin-routing.js';
import { USER_UPLOAD_HEADER } from '../executor/contract.js';
import { ensureCoordinatorId } from '../executor/identity.js';
import {
  dispatchPermissionMode,
  supportsPermissionSnapshot,
  type DispatchPermissionReaders,
} from '../permission/remote-mode.js';
import { coded, requireDispatchAttachmentFiles } from '../state/assignment-refusals.js';
import { assignmentEntryName, assignmentLink } from '../task-input.js';
import {
  assertSameExecutorIdentity,
  PeerEventPuller,
  type RemoteReportSignal,
} from './peer-event-puller.js';
import {
  joinRemotePosixPath,
  parseSshProjectReference,
  remoteBasename,
  remoteProjectApprovalKey,
} from './remote-path.js';
import { RemoteTaskFacts } from './remote-task-facts.js';

const SPACE_ARTIFACTS_DIR = 'artifacts';
const RETRY_INTERVAL_MS = 30_000;

export interface RemoteAssignmentCoordinatorOptions {
  readonly bunnyDb: BunnyDb;
  readonly registry: PeerRuntimeRegistry;
  readonly tasks: AssignmentTaskRepository;
  readonly worklines: AssignmentOptions['worklines'];
  readonly agents: Pick<AssignmentOptions['agents'], 'displayName'>;
  readonly permission?: DispatchPermissionReaders;
  readonly questions?: Pick<
    AssignmentOptions,
    'reviewCloseQuestionsNote' | 'closeQuestionsInTx' | 'reopenQuestionsOnFailedCreate'
  >;
  readonly onRemoteReport: (signal: RemoteReportSignal) => Promise<void> | void;
  readonly onTaskChanged?: (sessionId: string) => void;
  readonly onRemoteSlotReleased?: ConstructorParameters<
    typeof PeerEventPuller
  >[0]['onRemoteSlotReleased'];
  readonly onRemoteTurnStarted?: ConstructorParameters<
    typeof PeerEventPuller
  >[0]['onRemoteTurnStarted'];
  readonly onClosedBackgroundTasks?: ConstructorParameters<
    typeof PeerEventPuller
  >[0]['onClosedBackgroundTasks'];
  readonly deviceName?: () => string;
  readonly nowMs?: () => number;
  readonly retryIntervalMs?: number;
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}

export interface ReservedRemoteDispatch {
  readonly sessionId: string;
  readonly runtime: PeerRuntimeInfo;
  readonly remoteProjectDir: string;
  readonly reuseWorkspaceDir?: string;
  readonly spaceId: string;
  readonly spaceName?: string;
  readonly spaceGoal?: string;
  readonly input: ReserveRemoteDispatchInput['input'];
  readonly caller: SessionRecord;
  readonly instruction: string;
  readonly queued: boolean;
  readonly model?: ConversationModelSelection;
}

interface UploadedAttachments {
  readonly attachmentPaths?: string[];
  readonly userUploadReceipts?: string;
}

function uploadHeaders(receipts?: string) {
  return receipts ? { [USER_UPLOAD_HEADER]: receipts } : undefined;
}

interface PendingDispatchRecord {
  readonly runtimeId: string;
  readonly request: ExecuteAssignmentReq;
  readonly userUploadReceipts?: string;
  readonly host: string;
  readonly projectName: string;
  readonly attachments?: readonly string[];
  readonly userAttached?: readonly string[];
  readonly predecessorSessionId?: string;
  readonly closedQuestions?: Parameters<NonNullable<AssignmentOptions['reopenQuestionsOnFailedCreate']>>[0];
}

interface DispatchOutcome {
  readonly workspaceDir: string;
  readonly reused: boolean;
}

/**
 * Coordinates remote Bunny assignments on SSH hosts (plan §5.1–5.4).
 * Uses two-phase dispatch so remote RPCs and attachment uploads never run inside
 * AssignmentService's global serialize lock.
 */
export class RemoteAssignmentCoordinator {
  readonly facts: RemoteTaskFacts;
  readonly puller: PeerEventPuller;
  private readonly nowMs: () => number;
  private readonly deviceName: () => string;
  private readonly retryIntervalMs: number;
  private readonly liveTakeovers = new Set<string>();
  private readonly pendingDispatches = new Map<string, Promise<DispatchOutcome>>();
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeChanged: (() => void) | undefined;
  private closed = false;
  private resetting = false;

  constructor(private readonly options: RemoteAssignmentCoordinatorOptions) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.deviceName = options.deviceName ?? (() => os.hostname());
    this.retryIntervalMs = options.retryIntervalMs ?? RETRY_INTERVAL_MS;
    this.facts = new RemoteTaskFacts({
      registry: options.registry,
      tasks: options.tasks,
      nowMs: this.nowMs,
      logger: options.logger,
    });
    this.puller = new PeerEventPuller({
      bunnyDb: options.bunnyDb,
      registry: options.registry,
      tasks: options.tasks,
      facts: this.facts,
      onRemoteReport: options.onRemoteReport,
      onTaskChanged: options.onTaskChanged,
      onRemoteTurnStarted: options.onRemoteTurnStarted,
      onRemoteSlotReleased: options.onRemoteSlotReleased,
      onClosedBackgroundTasks: options.onClosedBackgroundTasks,
      nowMs: this.nowMs,
      logger: options.logger,
    });
  }

  start(): void {
    if (this.closed || this.unsubscribeChanged) return;
    this.puller.start();
    this.unsubscribeChanged = this.options.registry.onChanged((runtimeIds) => {
      settleInBackground(this.retryAllPending(new Set(runtimeIds)));
    });
    if (this.retryIntervalMs > 0) {
      this.retryTimer = setInterval(() => {
        settleInBackground(this.retryAllPending());
      }, this.retryIntervalMs);
      this.retryTimer.unref?.();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.puller.close();
    this.unsubscribeChanged?.();
    this.unsubscribeChanged = undefined;
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  async resolveApprovalProject(projectRef: string): Promise<string | undefined> {
    const parsed = parseSshProjectReference(projectRef);
    if (!parsed) return undefined;
    const runtimes = await this.options.registry.list();
    const target = runtimes.find((item: any) => item.runtimeId === parsed.runtimeId);
    const baseDir = target?.workspaceDir ?? '/';
    return remoteProjectApprovalKey(parsed.runtimeId, joinRemotePosixPath(baseDir, parsed.subPath));
  }

  async connectForDispatch(runtimeId: string): Promise<void> {
    await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE, {
      connectIfEnabled: true,
    });
  }

  /**
   * Phase 1 (called INSIDE AssignmentService.serialize): validates target runtime and takeover
   * boundary, writes the local ledger row (`dispatching` or `queued`) and space `.link.json`,
   * then releases the lock before any network I/O.
   */
  async reserve(params: ReserveRemoteDispatchInput): Promise<ReservedRemoteDispatch> {
    if (this.resetting) throw new Error('SSH assignment cannot start while Bunny is being reset');
    const parsed = parseSshProjectReference(params.input.project);
    if (!parsed) {
      throw new Error(`Invalid SSH project reference: ${String(params.input.project)}`);
    }
    assertSameRuntimeTakeover(params.takenOver, parsed.runtimeId);

    // 进锁后重查连接与能力；断线时直接退出，不能持锁重连。
    const runtime = await this.options.registry.require(parsed.runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
    this.facts.rememberRuntime(runtime);
    const remoteProjectDir = joinRemotePosixPath(runtime.workspaceDir, parsed.subPath);
    const reuseWorkspaceDir = await this.resolveReuseWorkspaceDir(
      params.input.reuseWorktreeOf,
      runtime.runtimeId,
    );
    const sessionId = createRuntimeSessionId();
    const now = this.nowMs();
    const runLocation = resolveRemoteRunLocation(reuseWorkspaceDir, params.input.worktree);
    const spaces = await this.options.worklines.list();
    const spaceGoal = spaces.find((s) => s.id === params.spaceId)?.goal;

    await planAttachmentTransfers(runtime.runtimeId, params.attachments, params.userAttached);
    const assignment = buildReservedRemoteAssignment(params, runtime.runtimeId, now);
    const reserved: ReservedRemoteDispatch = {
      sessionId,
      runtime,
      remoteProjectDir,
      reuseWorkspaceDir,
      spaceId: params.spaceId,
      spaceName: params.spaceName,
      spaceGoal,
      input: params.input,
      caller: params.caller,
      instruction: params.instruction,
      queued: params.queued,
      model: params.model,
    };
    const record: PendingDispatchRecord = {
      runtimeId: runtime.runtimeId,
      host: runtime.host,
      projectName: remoteBasename(remoteProjectDir),
      request: await this.buildExecuteRequest(reserved),
      ...(params.takenOver ? { predecessorSessionId: params.takenOver.sessionId } : {}),
      ...(params.attachments.length ? { attachments: [...params.attachments] } : {}),
      ...(params.userAttached?.size ? { userAttached: [...params.userAttached] } : {}),
    };
    const hook = await prepareCloseQuestionsHook(
      { ...this.options.questions, nowMs: this.nowMs },
      params.input,
      sessionId,
    );
    const taskEntry = path.join(
      this.options.worklines.directory(params.spaceId),
      SPACE_ARTIFACTS_DIR,
      assignmentEntryName(sessionId, params.input.title),
    );
    const claim = await claimFile(
      `${taskEntry}.link.json`,
      assignmentLink({
        sessionId,
        title: params.input.title,
        path: remoteProjectDir,
        runLocation,
        createdAtMs: now,
        runtimeId: runtime.runtimeId,
        host: runtime.host,
      }),
    );

    if (params.takenOver) this.liveTakeovers.add(sessionId);
    try {
      await this.options.tasks.openInSpace(
        sessionId,
        assignment,
        params.spaceId,
        {
          ...spaceLinkOf(params.input, params.spaceId, true, params.queuePosition),
          prepareRemoteDispatchInTx: (tx) => {
            hook.inTransaction?.(tx);
            return JSON.stringify({ ...record, closedQuestions: hook.receipt() });
          },
        },
      );
    } catch (error) {
      this.liveTakeovers.delete(sessionId);
      await releaseExecutionLocation(claim, this.options.logger ?? { warn: () => undefined });
      throw error;
    }

    await this.facts.applyExecutionView(
      sessionId,
      {
        sessionId,
        sessionStatus: 'idle',
        archived: false,
        title: params.input.title,
        workspaceDir: remoteProjectDir,
        state: params.queued ? 'queued' : 'running',
        pendingPermissionCount: 0,
        pendingQuestionCount: 0,
        runningBackgroundTask: false,
        closed: false,
      },
      {
        host: runtime.host,
        agentName: params.input.agent,
        projectDir: remoteProjectDir,
        projectName: remoteBasename(remoteProjectDir),
        runLocation,
        authoritative: false,
      },
    );

    return reserved;
  }

  /**
   * Phase 2 (called OUTSIDE AssignmentService.serialize): uploads local attachments, calls
   * `ExecuteAssignment`, then commits the outcome back to the local ledger.
   */
  async prepareDispatch(input: ReserveRemoteDispatchInput) {
    const reserved = await this.reserve(input);
    return {
      sessionId: reserved.sessionId,
      dispatch: () => this.dispatchReserved(reserved),
      fail: () => this.failDispatch(reserved.sessionId),
    };
  }

  async dispatchReserved(reserved: ReservedRemoteDispatch): Promise<AssignmentAccepted> {
    this.liveTakeovers.delete(reserved.sessionId);
    if (reserved.queued) {
      this.options.onTaskChanged?.(reserved.sessionId);
      return this.toAccepted(reserved, reserved.remoteProjectDir, false);
    }

    const outcome = await this.dispatchPending(reserved.sessionId);
    return this.toAccepted(reserved, outcome.workspaceDir, outcome.reused);
  }

  async sendRemote(
    input: RemoteAssignmentSendInput,
  ): Promise<{ readonly mode: string; readonly turnId?: string }> {
    input.signal?.throwIfAborted();
    const runtimeId = this.requireRemoteRuntimeId(input.assignment);
    await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE, {
      connectIfEnabled: true,
    });
    const client = await this.options.registry.client(runtimeId, { connectIfEnabled: true });
    await verifyExecutionTarget(client, this.facts, runtimeId, input);
    const uploaded = await this.uploadAttachments(
      runtimeId,
      input.attachmentPaths ?? [],
      input.userAttached,
      { signal: input.signal, expectedClient: client },
    );
    const refreshedReminder = await this.buildRefreshedReminder(input.sessionId, input.assignment);
    input.signal?.throwIfAborted();
    const send = () => client.continueAssignment(
      {
        sessionId: input.sessionId,
        content: input.content,
        delivery: input.delivery,
        idempotencyKey: input.idempotencyKey,
        ...(uploaded.attachmentPaths ? { attachmentPaths: uploaded.attachmentPaths } : {}),
        ...(refreshedReminder ? { reminder: refreshedReminder } : {}),
      },
      { signal: input.signal, headers: uploadHeaders(uploaded.userUploadReceipts) },
    );
    const resp: any = await confirmDelivery(send, runtimeId, input);
    this.options.onTaskChanged?.(input.sessionId);
    return { mode: resp.mode, ...(resp.turnId ? { turnId: resp.turnId } : {}) };
  }

  async stopRemote(sessionId: string, assignment: SessionAssignment): Promise<void> {
    const runtimeId = this.requireRemoteRuntimeId(assignment);
    await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
    const client = await this.options.registry.client(runtimeId);
    try {
      await verifyExecutionTarget(client, this.facts, runtimeId, { sessionId, assignment });
      await client.abortSession({ id: sessionId, reason: 'user_stop' });
      this.options.onTaskChanged?.(sessionId);
    } catch (error) {
      throw mapPeerTransportError(error, runtimeId);
    }
  }

  /**
   * Cancels or takes over a remote task on the SSH host. Fails immediately when offline so the
   * local ledger never prematurely marks an unstopped remote task as cancelled (plan §5.3).
   */
  async closeRemoteBeforeLedger(
    sessionId: string,
    assignment: SessionAssignment,
    state: 'cancelled' | 'taken_over',
  ): Promise<void> {
    const runtimeId = this.requireRemoteRuntimeId(assignment);
    if (assignment.dispatchState === 'dispatch_failed' && !assignment.executorId) return;
    // 首派可能已在执行端建账但尚未提交首轮，须等同一派单完成后再中断。
    const dispatch = this.pendingDispatches.get(sessionId);
    if (dispatch) {
      await Promise.allSettled([dispatch]);
      const latest = await this.options.tasks.get(sessionId);
      if (latest?.dispatchState === 'dispatch_failed' && !latest.executorId) return;
    }
    await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
    const client = await this.options.registry.client(runtimeId);
    try {
      const latest = await this.options.tasks.get(sessionId);
      await verifyExecutionTarget(client, this.facts, runtimeId, { sessionId, assignment: latest ?? assignment });
      const result = await client.closeAssignment({ sessionId, state, interrupt: true });
      if (result.closed) return;
    } catch (error) {
      throw mapPeerTransportError(error, runtimeId);
    }
    throw coded('The SSH host did not confirm task closure.', 'ASSIGNMENT_CLOSE_UNCONFIRMED');
  }

  async notifyRemoteCompleted(sessionId: string, assignment: SessionAssignment): Promise<void> {
    const runtimeId = this.requireRemoteRuntimeId(assignment);
    let closed = false;
    try {
      await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
      const client = await this.options.registry.client(runtimeId);
      await verifyExecutionTarget(client, this.facts, runtimeId, { sessionId, assignment });
      if (!(await this.isCurrentCompletion(sessionId, assignment))) return;
      const result = await client.closeAssignment({ sessionId, state: 'completed', interrupt: false });
      closed = result.closed;
    } catch {
      // Keep this completion pending only if a newer round has not reopened the ledger.
    }
    if (await this.isCurrentCompletion(sessionId, assignment)) {
      await this.options.tasks.updateRemoteState?.(sessionId, {
        dispatchState: closed ? 'dispatched' : 'close_pending',
      });
    }
  }

  private async isCurrentCompletion(
    sessionId: string,
    expected: SessionAssignment,
  ): Promise<boolean> {
    const current = await this.options.tasks.get(sessionId);
    const view = this.facts.readCachedView(sessionId, current);
    return Boolean(
      current?.completion?.state === 'completed' &&
      sameRemoteDispatch(current, expected) &&
      current.completion.at === expected.completion?.at &&
      current.completion.by === expected.completion.by &&
      !view?.identityChanged &&
      (current.completion.executorTurn === undefined ||
        (view?.turnStartedAt ?? 0) <= current.completion.executorTurn.at),
    );
  }

  /** Stop SSH work before Bunny can remove the task ledger. */
  async stopForBunnyReset(): Promise<void> {
    this.resetting = true;
    try {
      await Promise.allSettled(this.pendingDispatches.values());
      const tasks = await this.options.tasks.list({});
      for (const { sessionId, assignment } of tasks) {
        if (!isAssignedByBunny(assignment) || !isRemoteAssignment(assignment)) continue;
        if (assignment.completion && !this.isPendingRemoteClose(assignment)) continue;
        if (!assignment.pendingStart) {
          await this.closeRemoteBeforeLedger(sessionId, assignment, 'cancelled');
        }
        await this.options.tasks.close(sessionId, {
          state: 'cancelled',
          by: 'user',
          reason: 'cancelled',
          at: this.nowMs(),
        });
        this.options.onTaskChanged?.(sessionId);
      }
    } finally {
      this.resetting = false;
    }
  }

  async recover(): Promise<void> {
    if (this.closed) return;
    await this.retryAllPending();
    await this.puller.pullAllOpen();
  }

  async uploadAttachments(
    runtimeId: string,
    rawPaths: readonly string[],
    userAttached?: ReadonlySet<string>,
    options: {
      signal?: AbortSignal;
      expectedClient?: Awaited<ReturnType<PeerRuntimeRegistry['client']>>;
    } = {},
  ): Promise<UploadedAttachments> {
    const { signal, expectedClient } = options;
    const transfers = await planAttachmentTransfers(runtimeId, rawPaths, userAttached);
    if (!transfers.length) return {};
    const attachmentPaths: string[] = [];
    const receipts: string[] = [];
    for (const transfer of transfers) {
      signal?.throwIfAborted();
      if (!transfer.local) {
        attachmentPaths.push(transfer.path);
        continue;
      }
      const { remotePath, sha256 } = await this.options.registry.upload(
        runtimeId, transfer.path, signal, expectedClient,
      );
      attachmentPaths.push(remotePath);
      if (userAttached?.has(transfer.path)) {
        receipts.push(`${attachmentPaths.length - 1}:${userUploadReceipt(remotePath, sha256)}`);
      }
    }
    return {
      attachmentPaths,
      ...(receipts.length ? { userUploadReceipts: receipts.join(',') } : {}),
    };
  }

  private async resolveReuseWorkspaceDir(
    reuseWorktreeOf: string | undefined,
    targetRuntimeId: string,
  ): Promise<string | undefined> {
    const refId = reuseWorktreeOf?.trim();
    if (!refId) return undefined;
    const prior = await this.options.tasks.get(refId);
    if (!prior || prior.executorRuntimeId !== targetRuntimeId) {
      throw new PeerRuntimeError(
        PEER_RUNTIME_ERROR_CODES.TAKEOVER_CROSS_RUNTIME,
        `reuse_worktree_of must reference an SSH task on the same host (${targetRuntimeId}).`,
        { runtimeId: targetRuntimeId },
      );
    }
    const cached = this.facts.readCachedView(refId, prior);
    return cached?.workspaceDir?.trim() || undefined;
  }

  private buildSpaceBriefFields(spaceId: string | undefined, spaceGoal?: string) {
    let conventions = '';
    let contextExcerpt = '';
    if (spaceId) {
      try {
        const summary = readSpaceContext(this.options.worklines.directory(spaceId)).summary;
        const brief = assignmentSpaceBrief(summary);
        conventions = brief.conventions;
        contextExcerpt = brief.excerpt;
      } catch {
        // Space directory may be absent in isolated unit tests.
      }
    }
    let globalConstraints: readonly string[] = [];
    try {
      globalConstraints = readGlobalConstraintExcerpt(this.options.bunnyDb, this.nowMs(), spaceId);
    } catch {
      // Ledger table may be empty or uninitialized in isolated unit tests.
    }
    return {
      ...(spaceGoal ? { overallGoal: spaceGoal } : {}),
      ...(conventions ? { conventions } : {}),
      ...(contextExcerpt ? { contextExcerpt } : {}),
      ...(globalConstraints.length ? { globalConstraints: [...globalConstraints] } : {}),
    };
  }

  private async buildRefreshedReminder(
    sessionId: string,
    assignment: SessionAssignment,
  ): Promise<ExecuteAssignmentReq['reminder'] | undefined> {
    const spaceId = this.options.worklines.sessionSpace(sessionId);
    const space = spaceId
      ? (await this.options.worklines.list()).find((item: any) => item.id === spaceId)
      : undefined;
    return {
      title: this.facts.readCachedView(sessionId, assignment)?.title ?? assignment.goal ?? sessionId,
      doneWhen: [...(assignment.doneWhen ?? [])],
      ...(assignment.userWords ? { userWords: assignment.userWords } : {}),
      ...(space?.name ? { worklineName: space.name } : {}),
      ...this.buildSpaceBriefFields(spaceId, space?.goal),
    };
  }

  private async buildExecuteRequest(
    reserved: ReservedRemoteDispatch,
  ): Promise<ExecuteAssignmentReq> {
    const coordinatorId = ensureCoordinatorId(this.options.bunnyDb);
    const agentDisplayName = await this.options.agents.displayName(reserved.caller.agentName);
    return {
      sessionId: reserved.sessionId,
      coordinator: {
        coordinatorId,
        deviceName: this.deviceName(),
        sessionId: reserved.caller.sessionId,
        agentName: reserved.caller.agentName,
        agentDisplayName,
      },
      projectDir: reserved.remoteProjectDir,
      runLocation: reserved.input.worktree === true ? 'new-worktree' : 'current',
      title: reserved.input.title,
      content: reserved.instruction,
      reminder: {
        title: reserved.input.title,
        doneWhen: [...(reserved.input.doneWhen ?? [])],
        ...(reserved.input.userWords ? { userWords: reserved.input.userWords } : {}),
        ...(reserved.spaceName ? { worklineName: reserved.spaceName } : {}),
        ...this.buildSpaceBriefFields(reserved.spaceId, reserved.spaceGoal),
      },
      permissionMode: await dispatchPermissionMode(
        reserved.caller.agentName,
        reserved.runtime.features,
        this.options.permission,
      ),
      ...optionalExecuteRequestFields(reserved),
    };
  }

  /** Reserves the queue slot before scheduling work outside AssignmentService's lock. */
  async startQueued(sessionId: string): Promise<void> {
    const task = await this.options.tasks.get(sessionId);
    if (!task?.pendingStart || task.completion) return;
    if (!task.pendingRemoteDispatchJson) {
      await this.failDispatch(sessionId);
      return;
    }
    await this.options.tasks.updateRemoteState?.(sessionId, { dispatchState: 'dispatching' });
    await this.options.tasks.clearPendingStart(sessionId);
    this.options.onTaskChanged?.(sessionId);
    settleInBackground(this.retryDispatchQuietly(sessionId));
  }

  private dispatchPending(sessionId: string): Promise<DispatchOutcome> {
    const running = this.pendingDispatches.get(sessionId);
    if (running) return running;
    const dispatch = this.finishDispatch(sessionId);
    this.pendingDispatches.set(sessionId, dispatch);
    return dispatch;
  }

  private async finishDispatch(sessionId: string): Promise<DispatchOutcome> {
    try {
      return await this.performDispatch(sessionId);
    } finally {
      this.pendingDispatches.delete(sessionId);
    }
  }

  private async readDispatchToStart(sessionId: string): Promise<PendingDispatchRecord> {
    const task = await this.options.tasks.get(sessionId);
    if (
      this.closed ||
      this.resetting ||
      !task?.pendingRemoteDispatchJson ||
      task.completion ||
      task.pendingStart
    ) {
      throw new Error('SSH assignment is not ready to dispatch');
    }
    assertKnownHost(this.facts, sessionId, task);
    const pending = JSON.parse(task.pendingRemoteDispatchJson) as PendingDispatchRecord;
    if (pending.predecessorSessionId) {
      const prior = await this.options.tasks.get(pending.predecessorSessionId);
      if (prior?.completion?.successorSessionId !== sessionId) {
        throw new Error('SSH assignment is waiting for its predecessor to close');
      }
    }
    return pending;
  }

  private async performDispatch(sessionId: string): Promise<DispatchOutcome> {
    let pending = await this.readDispatchToStart(sessionId);
    if (pending.attachments?.length) {
      const uploaded = await this.uploadDispatchAttachments(
        sessionId,
        pending,
        pending.attachments,
      );
      pending = {
        runtimeId: pending.runtimeId,
        host: pending.host,
        projectName: pending.projectName,
        closedQuestions: pending.closedQuestions,
        request: { ...pending.request, attachmentPaths: uploaded.attachmentPaths },
        userUploadReceipts: uploaded.userUploadReceipts,
      };
      await this.options.tasks.updateRemoteState?.(sessionId, {
        pendingRemoteDispatchJson: JSON.stringify(pending),
      });
    }
    if (this.closed || (await this.options.tasks.get(sessionId))?.completion) {
      throw new Error('SSH assignment closed before dispatch');
    }
    return this.sendExecuteRequest(sessionId, pending);
  }

  private async uploadDispatchAttachments(
    sessionId: string,
    pending: PendingDispatchRecord,
    localPaths: readonly string[],
  ): Promise<UploadedAttachments> {
    try {
      return await this.uploadAttachments(
        pending.runtimeId,
        localPaths,
        new Set(pending.userAttached),
      );
    } catch (error) {
      if (
        isDefinitiveDispatchRejection(mapPeerTransportError(error, pending.runtimeId)) ||
        (error instanceof Error &&
          String(Reflect.get(error, 'code')).startsWith('ASSIGNMENT_ATTACHMENT_'))
      ) {
        await this.failDispatch(sessionId);
      }
      throw error;
    }
  }

  private async failDispatch(sessionId: string): Promise<void> {
    this.liveTakeovers.delete(sessionId);
    const pending = (await this.options.tasks.get(sessionId))?.pendingRemoteDispatchJson;
    const receipt = pending ? (JSON.parse(pending) as PendingDispatchRecord).closedQuestions : undefined;
    await this.options.tasks.updateRemoteState?.(sessionId, {
      dispatchState: 'dispatch_failed',
      pendingRemoteDispatchJson: null,
    });
    await compensateClosedQuestions(
      { ...this.options.questions, logger: this.options.logger ?? { warn: () => undefined } },
      sessionId,
      receipt,
    );
    await this.options.tasks.clearPendingStart(sessionId, { startFailed: true });
    this.options.onTaskChanged?.(sessionId);
    settleInBackground(
      this.options.onRemoteSlotReleased?.(sessionId, 'ended') ?? Promise.resolve(),
    );
  }

  private async requestForExecutor({
    runtimeId,
    request,
  }: PendingDispatchRecord): Promise<ExecuteAssignmentReq> {
    if (!request.permissionMode || request.permissionMode === 'default') return request;
    // The app-server can change versions while a dispatch is queued or disconnected.
    const runtime = await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
    return supportsPermissionSnapshot(runtime.features)
      ? request
      : { ...request, permissionMode: 'default' };
  }

  private async sendExecuteRequest(
    sessionId: string,
    record: PendingDispatchRecord,
  ): Promise<{ readonly workspaceDir: string; readonly reused: boolean }> {
    try {
      const client = await this.options.registry.client(record.runtimeId, {
        connectIfEnabled: true,
      });
      const request = await this.requestForExecutor(record);
      assertKnownHost(this.facts, sessionId);
      const resp: any = await client.executeAssignment(request, {
        headers: uploadHeaders(record.userUploadReceipts),
      });
      const existing = await this.options.tasks.get(sessionId);
      assertSameExecutorIdentity(existing?.executorId, resp.executorId, record.runtimeId);
      await this.options.tasks.updateRemoteState?.(sessionId, {
        executorId: resp.executorId,
        dispatchState: existing?.dispatchState === 'close_pending' ? 'close_pending' : 'dispatched',
        pendingRemoteDispatchJson: null,
      });
      const agentName = await executionAgent(client, sessionId, record.request.agentName);
      await this.facts.applyExecutionView(
        sessionId,
        {
          sessionId,
          sessionStatus: 'started',
          archived: false,
          title: record.request.title,
          workspaceDir: resp.workspaceDir,
          state: 'running',
          pendingPermissionCount: 0,
          pendingQuestionCount: 0,
          runningBackgroundTask: false,
          closed: false,
        },
        {
          host: record.host,
          agentName,
          projectDir: record.request.projectDir,
          projectName: record.projectName,
          runLocation: resp.runLocation,
          authoritative: false,
        },
      );
      this.options.onTaskChanged?.(sessionId);
      return { workspaceDir: resp.workspaceDir, reused: resp.reused };
    } catch (error) {
      const mapped = mapPeerTransportError(error, record.runtimeId);
      if (isDefinitiveDispatchRejection(mapped)) {
        await this.failDispatch(sessionId);
        throw mapped;
      }
      // Ambiguous transport/timeout failure: keep `dispatching` for idempotent retry with same session_id.
      throw new PeerRuntimeError(
        PEER_RUNTIME_ERROR_CODES.DISPATCH_UNCONFIRMED,
        `Remote assignment dispatch is unconfirmed; retrying with session ${sessionId}.`,
        { runtimeId: record.runtimeId, cause: mapped },
      );
    }
  }

  private async orphanedTakeover(sessionId: string, assignment: SessionAssignment) {
    if (!assignment.pendingRemoteDispatchJson || this.liveTakeovers.has(sessionId)) return false;
    const pending = JSON.parse(assignment.pendingRemoteDispatchJson) as PendingDispatchRecord;
    if (!pending.predecessorSessionId) return false;
    const prior = await this.options.tasks.get(pending.predecessorSessionId);
    return prior?.completion?.successorSessionId !== sessionId;
  }

  private async retryAllPending(runtimeIds?: ReadonlySet<string>): Promise<void> {
    const tasks = await this.options.tasks.list({ archived: false });
    for (const { sessionId, assignment } of tasks) {
      if (assignment.completion || !isRemoteAssignment(assignment)) continue;
      if (runtimeIds && !runtimeIds.has(assignment.executorRuntimeId!)) continue;
      // 进程退出后无法确认前驱是否被中断，不重发接管请求，撤销尚未执行的后继。
      if (await this.orphanedTakeover(sessionId, assignment)) {
        await this.failDispatch(sessionId);
        continue;
      }
      if (assignment.dispatchState !== 'dispatching' || assignment.pendingStart) continue;
      if (!assignment.pendingRemoteDispatchJson) {
        await this.failDispatch(sessionId);
        continue;
      }
      await this.retryDispatchQuietly(sessionId);
    }
    await this.replayPendingCloses(runtimeIds);
  }

  private async retryDispatchQuietly(sessionId: string): Promise<void> {
    try {
      await this.dispatchPending(sessionId);
    } catch {
      // Persisted unconfirmed dispatches are retried when the peer reconnects.
    }
  }

  private isPendingRemoteClose(
    assignment: SessionAssignment,
    runtimes?: ReadonlySet<string>,
  ): boolean {
    return (
      isRemoteAssignment(assignment) &&
      assignment.dispatchState === 'close_pending' &&
      assignment.completion?.state === 'completed' &&
      (!runtimes || runtimes.has(assignment.executorRuntimeId!))
    );
  }

  private async replayPendingCloses(filterRuntimes?: ReadonlySet<string>): Promise<void> {
    const tasks = await this.options.tasks.list({});
    for (const { sessionId, assignment } of tasks) {
      if (!this.isPendingRemoteClose(assignment, filterRuntimes)) continue;
      try {
        await this.replayClose(sessionId, assignment);
      } catch {
        // Reconnect, timer and startup recovery all defer until the host is caught up.
      }
    }
  }

  private async replayClose(sessionId: string, assignment: SessionAssignment): Promise<void> {
    const runtimeId = assignment.executorRuntimeId!;
    const { caughtUp, identityChanged, executorId } = await this.puller.pullRuntime(runtimeId);
    if (!caughtUp || identityChanged || !executorId) return;
    assertSameExecutorIdentity(assignment.executorId, executorId, runtimeId);
    const bound = { ...assignment, executorId };
    if (!assignment.executorId) {
      // A missing receipt is not proof of acceptance. Never resend a closed task.
      const client = await this.options.registry.client(runtimeId);
      await verifyExecutionTarget(client, this.facts, runtimeId, { sessionId, assignment: bound });
      if (!(await this.isCurrentCompletion(sessionId, assignment))) return;
      await this.options.tasks.updateRemoteState?.(sessionId, {
        executorId, pendingRemoteDispatchJson: null,
      });
    }
    if (await this.isCurrentCompletion(sessionId, bound)) {
      await this.notifyRemoteCompleted(sessionId, bound);
    }
  }

  private requireRemoteRuntimeId(assignment: SessionAssignment): string {
    if (!assignment.executorRuntimeId || !isRemoteAssignment(assignment)) {
      throw new Error('Assignment is not a remote SSH assignment');
    }
    return assignment.executorRuntimeId;
  }

  private toAccepted(
    reserved: ReservedRemoteDispatch,
    workspaceDir: string,
    reused: boolean,
  ): AssignmentAccepted {
    const projectName = remoteBasename(reserved.remoteProjectDir);
    const isWt = reserved.input.worktree === true || Boolean(reserved.reuseWorkspaceDir);
    const label = isWt
      ? `${projectName} · ${reserved.runtime.host}（工作树）`
      : `${projectName} · ${reserved.runtime.host}`;
    return {
      space: { id: reserved.spaceId, name: reserved.spaceName ?? reserved.spaceId },
      executionLocation: { directory: workspaceDir, label },
      sessionId: reserved.sessionId,
      title: reserved.input.title,
      projectDir: reserved.remoteProjectDir,
      projectName,
      worklineId: reserved.spaceId,
      ...(reserved.queued ? { queued: true } : {}),
      agentName: this.facts.readCachedView(reserved.sessionId)?.agentName ?? reserved.input.agent ?? 'mavis',
      status: 'accepted',
      reused,
      reportBack: reserved.input.reportBack !== false,
      run_location: {
        runtime_id: reserved.runtime.runtimeId,
        host: reserved.runtime.host,
        project_dir: reserved.remoteProjectDir,
        workspace_dir: workspaceDir,
      },
    };
  }
}

function sameRemoteDispatch(current: SessionAssignment, expected: SessionAssignment) {
  return (
    current.dispatchState === expected.dispatchState &&
    current.executorId === expected.executorId &&
    current.executorRuntimeId === expected.executorRuntimeId &&
    current.assignedAt === expected.assignedAt
  );
}

function assertSameRuntimeTakeover(
  takenOver: ReserveRemoteDispatchInput['takenOver'],
  targetRuntimeId: string,
): void {
  if (!takenOver) return;
  const origRuntime = takenOver.assignment.executorRuntimeId ?? 'local';
  if (origRuntime !== targetRuntimeId) {
    throw new PeerRuntimeError(
      PEER_RUNTIME_ERROR_CODES.TAKEOVER_CROSS_RUNTIME,
      'Cannot take over a task across different machines; cancel the original task and create a new one.',
      { runtimeId: targetRuntimeId },
    );
  }
}

function assertKnownHost(facts: RemoteTaskFacts | undefined, sessionId: string, assignment?: SessionAssignment) {
  if (facts?.isIdentityChanged(sessionId, assignment)) {
    throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.IDENTITY_CHANGED, 'SSH host identity changed', {
      ...(assignment?.executorRuntimeId ? { runtimeId: assignment.executorRuntimeId } : {}),
    });
  }
}

export class StaleAssignmentAlertError extends Error {}

type ExpectedAlertTurn = NonNullable<RemoteAssignmentSendInput['expectedAlertTurn']>;

function matchesTurn(expected: ExpectedAlertTurn, current: AssignmentExecutionView): boolean {
  const { turnStartedAt, turnEndedAt } = expected;
  return (
    (turnStartedAt !== undefined || turnEndedAt !== undefined) &&
    (turnStartedAt === undefined || turnStartedAt === Number(current.turnStartedAt)) &&
    (turnEndedAt === undefined || turnEndedAt === Number(current.turnEndedAt))
  );
}

function verifyAlertTurn(
  expected: ExpectedAlertTurn,
  current: AssignmentExecutionView | undefined,
): void {
  if (
    !current ||
    current.archived ||
    current.closed ||
    current.runningBackgroundTask ||
    (current.state !== 'failed' && !(expected.stalled && current.state === 'stopped')) ||
    !matchesTurn(expected, current)
  ) {
    throw new StaleAssignmentAlertError('The SSH task no longer matches this alert');
  }
}

export async function verifyExecutionTarget(
  client: Awaited<ReturnType<PeerRuntimeRegistry['client']>>,
  facts: RemoteTaskFacts | undefined,
  runtimeId: string,
  input: Pick<
    RemoteAssignmentSendInput,
    'sessionId' | 'assignment' | 'signal' | 'expectedAlertTurn'
  >,
): Promise<void> {
  const { sessionId, assignment } = input;
  assertKnownHost(facts, sessionId, assignment);
  const current = await client.getAssignmentExecution({ sessionIds: [sessionId] }, {
    signal: input.signal,
  });
  if (!assignment.executorId || !current.executorId) {
    throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNAVAILABLE, 'Unknown SSH executor', {
      runtimeId,
    });
  }
  if (current.executorId !== assignment.executorId) await facts?.markIdentityChanged(sessionId);
  assertSameExecutorIdentity(assignment.executorId, current.executorId, runtimeId);
  const execution = current.executions.find((view: any) => view.sessionId === sessionId);
  if (input.expectedAlertTurn) verifyAlertTurn(input.expectedAlertTurn, execution);
  if (!execution) {
    throw new Error('SSH task is missing on the executor');
  }
}

async function confirmDelivery<T>(send: () => Promise<T>, runtimeId: string, input: RemoteAssignmentSendInput): Promise<T> {
  try {
    return await send();
  } catch (error) {
    const mapped = mapPeerTransportError(error, runtimeId);
    if (isDefinitiveDispatchRejection(mapped) && mapped.status !== 408) throw mapped;
    // 已发出的请求可能已入队。只在原连接上用同一个键确认，不重传附件。
    const unconfirmed = new PeerRuntimeError(
      PEER_RUNTIME_ERROR_CODES.DISPATCH_UNCONFIRMED,
      'SSH follow-up delivery is unconfirmed',
      { runtimeId, cause: mapped },
    );
    if (input.signal?.aborted || !input.idempotencyKey) throw unconfirmed;
    try {
      return await send();
    } catch (retryError) {
      const retry = mapPeerTransportError(retryError, runtimeId);
      // 执行端先查重复请求，再校验附件。任务关闭等更早的错误仍不能证明首次请求未送达。
      if (retry.code === PEER_RUNTIME_ERROR_CODES.ATTACHMENT_REFUSED) throw retry;
      throw unconfirmed;
    }
  }
}

async function executionAgent(
  client: Awaited<ReturnType<PeerRuntimeRegistry['client']>>,
  sessionId: string,
  requested?: string,
) {
  try {
    const { session } = await client.getSession({ id: sessionId }, { signal: AbortSignal.timeout(3000) });
    if (session?.sessionId === sessionId && session.agentName) return session.agentName;
  } catch {
    // 任务已接纳，读取会话失败不能导致重派。
  }
  return requested ?? 'mavis';
}

function buildReservedRemoteAssignment(
  params: ReserveRemoteDispatchInput,
  runtimeId: string,
  now: number,
): SessionAssignment {
  return {
    ...createdAssignment(() => now, params.input, params.queued, {
      caller: params.caller,
      attachments: params.attachments,
      instruction: params.instruction,
      takenOver: params.takenOver?.assignment,
    }),
    executorRuntimeId: runtimeId,
    dispatchState: params.queued ? 'queued' : 'dispatching',
  };
}

function isDefinitiveDispatchRejection(error: PeerRuntimeError): boolean {
  return (
    error.code === PEER_RUNTIME_ERROR_CODES.OUTDATED ||
    error.code === PEER_RUNTIME_ERROR_CODES.CAPABILITY_MISSING ||
    error.code === PEER_RUNTIME_ERROR_CODES.MODEL_UNAVAILABLE ||
    error.code === PEER_RUNTIME_ERROR_CODES.IDENTITY_CHANGED ||
    error.code === PEER_RUNTIME_ERROR_CODES.TAKEOVER_CROSS_RUNTIME ||
    (error.status !== undefined && error.status >= 400 && error.status < 500)
  );
}

async function planAttachmentTransfers(
  runtimeId: string,
  rawPaths: readonly string[],
  userAttached?: ReadonlySet<string>,
): Promise<Array<{ path: string; local: boolean }>> {
  const transfers: Array<{ path: string; local: boolean }> = [];
  const sameHostPrefix = `${runtimeId}:`;
  for (const candidate of new Set(rawPaths.map((raw) => raw.trim()).filter(Boolean))) {
    const remotePath = candidate.startsWith(sameHostPrefix)
      ? candidate.slice(sameHostPrefix.length)
      : undefined;
    if (remotePath?.startsWith('/') && !remotePath.includes('\0')) {
      transfers.push({ path: remotePath, local: false });
      continue;
    }
    if (candidate.startsWith('ssh-project:')) {
      throw coded(
        'Attachment belongs to another SSH project or has an invalid path.',
        'ASSIGNMENT_ATTACHMENT_REFUSED',
      );
    }
    // A bare absolute POSIX path may already be on the selected host.
    const missingLocally =
      candidate.startsWith('/') &&
      !candidate.includes('\0') &&
      (await isMissingLocalAttachment(candidate));
    transfers.push({ path: candidate, local: !missingLocally });
  }
  await requireDispatchAttachmentFiles(
    transfers.filter((transfer) => transfer.local).map((transfer) => transfer.path),
    userAttached,
  );
  return transfers;
}

async function isMissingLocalAttachment(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return false;
  } catch (error) {
    return error instanceof Error && Reflect.get(error, 'code') === 'ENOENT';
  }
}

function resolveRemoteRunLocation(
  reuseWorkspaceDir: string | undefined,
  worktree: boolean | undefined,
): 'existing-worktree' | 'new-worktree' | 'current' {
  if (reuseWorkspaceDir) return 'existing-worktree';
  return worktree === true ? 'new-worktree' : 'current';
}

function optionalExecuteRequestFields(
  reserved: ReservedRemoteDispatch,
): Partial<ExecuteAssignmentReq> {
  return {
    ...(reserved.input.agent ? { agentName: reserved.input.agent } : {}),
    ...(reserved.model ? { model: normalizeModelSelection(reserved.model) } : {}),
    ...(reserved.input.skills?.length ? { skills: [...reserved.input.skills] } : {}),
    ...(reserved.reuseWorkspaceDir ? { reuseWorkspaceDir: reserved.reuseWorkspaceDir } : {}),
  };
}
