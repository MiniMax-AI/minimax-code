import { parseTurnSafetyWithdrawal } from '@mavis/harness';
import { eq, lte } from 'drizzle-orm';
import type {
  AssignmentExecutionView,
  AssignmentExecutorEvent,
} from '@mavis/protocol/local';

import { settleInBackground } from '../../../infra/async/settle.js';
import type { BunnyDb } from '../../../infra/db/bunny-store.js';
import { assignmentPeerCursors, assignmentPeerSeen } from '../../../infra/db/schema/bunny-store.js';
import {
  formatSafetyWithdrawalDetail,
  resolveRoundInterruptedByRestart,
} from '../../coordinator-text/index.js';
import {
  ASSIGNMENT_EXECUTOR_FEATURE,
  PEER_RUNTIME_ERROR_CODES,
  PeerRuntimeError,
  type PeerRuntimeRegistry,
} from '../../peer-runtime/index.js';
import {
  isRemoteAssignment,
  type AssignmentTaskRepository,
  type SessionAssignment,
} from '../../session-system/index.js';
import type { AssignmentReportState, FinishedBackgroundTask } from '../contracts.js';
import { ensureCoordinatorId } from '../executor/identity.js';
import type { RemoteTaskFacts } from './remote-task-facts.js';
import {
  buildGapOutcomeGuard,
  confirmsFinish,
  incrementGapFailureCount,
  eventDedupeKey,
  hasUnconfirmedStart,
  isFinishedBackgroundTask,
  isInteractionEvent,
  isOpenExecution,
  isPermanentTaskReadError,
  isRemoteTurnFinishSuperseded,
  isSnapshotConfirmedByGapIsolation,
  ownsEvent,
  pageProgress,
  parsePayload,
  pendingFor,
  pullPageCursor,
  readAssetRoles,
  toReportState,
  type PendingSession as GenericPendingSession,
  type PendingSessions as GenericPendingSessions,
  type RemoteTurnFinishRef,
} from './turn-history.js';

const SEEN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PULL_BATCH_LIMIT = 100;
const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_MAX_GAP_TASK_FAILURES = 3;

export interface RemoteReportSignal {
  readonly sessionId: string;
  readonly turnId: string;
  readonly state: AssignmentReportState;
  readonly key: string;
  readonly detail?: string;
  readonly interrupted?: true;
}

type PendingSession = GenericPendingSession<RemoteReportSignal>;
type PendingSessions = GenericPendingSessions<RemoteReportSignal>;

export interface PeerEventPullerOptions {
  readonly bunnyDb: BunnyDb;
  readonly registry: PeerRuntimeRegistry;
  readonly tasks: Pick<AssignmentTaskRepository, 'get' | 'list' | 'updateRemoteState'>;
  readonly facts: RemoteTaskFacts;
  readonly onRemoteReport: (signal: RemoteReportSignal) => Promise<void> | void;
  readonly onRemoteSlotReleased?: (sessionId: string, state: 'waiting' | 'ended') => Promise<void>;
  readonly onRemoteTurnStarted?: (
    sessionId: string,
    startedAtMs: number,
    turnId?: string,
  ) => Promise<void>;
  readonly onTaskChanged?: (sessionId: string) => void;
  readonly onClosedBackgroundTasks?: (
    sessionId: string,
    tasks: readonly FinishedBackgroundTask[],
  ) => Promise<void> | void;
  readonly pollIntervalMs?: number;
  readonly maxGapTaskFailures?: number;
  readonly nowMs?: () => number;
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}

export interface PullRuntimeResult {
  readonly processed: number;
  readonly reconciled: number;
  readonly identityChanged: boolean;
  readonly caughtUp: boolean;
  readonly executorId?: string;
}

/**
 * Pulls outbox events from SSH executors per host, deduplicates via `assignment_peer_seen`,
 * persists cursors in `assignment_peer_cursors` before Acking, and reconciles via
 * `GetAssignmentExecution` whenever `gap = true` (plan §5.2).
 */
export class PeerEventPuller {
  private readonly nowMs: () => number;
  private readonly pollIntervalMs: number;
  private readonly maxGapTaskFailures: number;
  /** Serializes pulls per host key so multiple projects on one SSH host never race. */
  private readonly hostQueues = new Map<string, Promise<unknown>>();
  // 同一份已应用视图在缺口重试时只唤醒一次。新快照和重启后的视图可以重新触发调度。
  private readonly notifiedWaits = new WeakSet<object>();
  /** Consecutive per-task/turn gap reconciliation failures so one lost task cannot stall an entire host. */
  private readonly gapFailureCounts = new Map<string, Map<string, number>>();
  /** Tasks already isolated within an uncommitted page/gap per executor (sessionId -> gapIsolatedAt). */
  private readonly isolatedGapTasks = new Map<string, Map<string, number>>();
  /** Tasks whose gap reconciliation page has not finished yet (keeps normal refresh from archiving missing snapshots). */
  private readonly unfinishedGapTasks = new Map<string, Set<string>>();
  private readonly reconnectProtections = new Map<string, number>();
  private unsubscribeChanged: (() => void) | undefined;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(private readonly options: PeerEventPullerOptions) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxGapTaskFailures = Math.max(1, options.maxGapTaskFailures ?? DEFAULT_MAX_GAP_TASK_FAILURES);
  }

  start(): void {
    if (this.closed || this.unsubscribeChanged) return;
    this.unsubscribeChanged = this.options.registry.onChanged((runtimeIds: any) => {
      settleInBackground(this.refreshConnections(runtimeIds));
    });
    if (this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        settleInBackground(this.pullAllOpen());
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeChanged?.();
    this.unsubscribeChanged = undefined;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Pulls SSH runtimes with active tasks or retained late results. */
  async pullAllOpen(): Promise<void> {
    if (this.closed) return;
    const tasks = await this.options.tasks.list({ archived: false });
    const runtimeIds = new Set<string>();
    for (const { assignment } of tasks) {
      if (this.isTracked(assignment) && assignment.executorRuntimeId) {
        runtimeIds.add(assignment.executorRuntimeId);
      }
    }
    await Promise.all([...runtimeIds].map((id) => this.pullRuntimeSafe(id)));
  }

  /** Pulls one SSH runtime serialized by its host key. */
  async pullRuntime(runtimeId: string): Promise<PullRuntimeResult> {
    const info = await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
    this.options.facts.rememberRuntime(info);
    const hostKey = info.host;
    const prev = this.hostQueues.get(hostKey);
    const run = async (selfRef: {
      promise?: Promise<PullRuntimeResult>;
    }): Promise<PullRuntimeResult> => {
      if (prev) {
        try {
          await prev;
        } catch {
          // Previous host pull failure never blocks the next pull.
        }
      }
      try {
        return await this.runPull(runtimeId);
      } finally {
        if (selfRef.promise && this.hostQueues.get(hostKey) === selfRef.promise) {
          this.hostQueues.delete(hostKey);
        }
      }
    };
    const ref: { promise?: Promise<PullRuntimeResult> } = {};
    const next = run(ref);
    ref.promise = next;
    this.hostQueues.set(hostKey, next);
    return next;
  }

  private async refreshConnections(runtimeIds: readonly string[]): Promise<void> {
    const { registry, facts, tasks, onTaskChanged } = this.options;
    const previous = new Map(runtimeIds.map((id) => [id, facts.getRuntimeMeta(id)]));
    const peers = await registry.list();
    if (this.closed) return;
    const changed = new Set<string>();
    for (const [id, prior] of previous) {
      if (facts.getRuntimeMeta(id) !== prior) continue;
      const peer = peers.find((item: any) => item.runtimeId === id);
      if (peer) facts.rememberRuntime(peer);
      else if (prior) facts.rememberRuntime({ ...prior, connected: false, state: 'disconnected' });
      if (peer !== prior) changed.add(id);
      if (peer?.connected) this.beginReconnectPull(id);
    }
    if (!changed.size) return;
    const assignments = await tasks.list({ archived: false });
    assignments.forEach(({ sessionId, assignment }) => {
      if (changed.has(assignment.executorRuntimeId ?? '')) onTaskChanged?.(sessionId);
    });
  }

  private beginReconnectPull(runtimeId: string): void {
    const next = (this.reconnectProtections.get(runtimeId) ?? 0) + 1;
    this.reconnectProtections.set(runtimeId, next);
    if (next === 1) this.options.facts.setRuntimeGapProtected(runtimeId, true);
    settleInBackground(this.pullRuntimeForReconnect(runtimeId));
  }

  private async pullRuntimeForReconnect(runtimeId: string): Promise<void> {
    try {
      await this.pullRuntimeSafe(runtimeId);
    } finally {
      const remaining = (this.reconnectProtections.get(runtimeId) ?? 1) - 1;
      if (remaining > 0) this.reconnectProtections.set(runtimeId, remaining);
      else {
        this.reconnectProtections.delete(runtimeId);
        this.options.facts.setRuntimeGapProtected(runtimeId, false);
      }
    }
  }

  private async pullRuntimeSafe(runtimeId: string): Promise<void> {
    try {
      await this.pullRuntime(runtimeId);
    } catch (error) {
      this.options.logger?.warn(
        { runtimeId, error: error instanceof Error ? error.message : String(error) },
        'SSH peer event pull failed',
      );
    }
  }

  private async runPull(runtimeId: string): Promise<PullRuntimeResult> {
    if (this.closed)
      return { processed: 0, reconciled: 0, identityChanged: false, caughtUp: false };
    const info = await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
    this.options.facts.rememberRuntime(info);
    const tracked = await this.trackedTasksForRuntime(runtimeId);
    const openForRuntime = tracked.filter(({ assignment }) => !assignment.completion);
    if (tracked.length === 0) {
      return { processed: 0, reconciled: 0, identityChanged: false, caughtUp: false };
    }

    const expected = openForRuntime.find((task) => task.assignment.executorId);
    const last = expected ?? tracked.find((task) => task.assignment.executorId);
    const client = await this.options.registry.client(runtimeId);
    return this.consumePages(runtimeId, client, openForRuntime, last?.assignment.executorId);
  }

  private async consumePages(
    runtimeId: string,
    client: Awaited<ReturnType<PeerRuntimeRegistry['client']>>,
    openForRuntime: readonly {
      readonly sessionId: string;
      readonly assignment: SessionAssignment;
    }[],
    expectedExecutorId?: string,
  ): Promise<PullRuntimeResult> {
    const coordinatorId = ensureCoordinatorId(this.options.bunnyDb);
    let cursor = expectedExecutorId ? this.readCursor(expectedExecutorId) : 0;
    let executorId = expectedExecutorId;
    let processed = 0;
    let reconciled = 0;
    // A busy executor cannot hold this host's poll forever. The next poll resumes at the
    // committed page. Read one extra page when a full page ends at the current watermark.
    for (let page = 0; page < 20 && !this.closed; page += 1) {
      const pulled = await client.pullAssignmentEvents({
        coordinatorId,
        afterSeq: cursor,
        limit: PULL_BATCH_LIMIT,
      });
      if (executorId && pulled.executorId !== executorId) {
        await this.handleIdentityMismatch(openForRuntime);
        return { processed, reconciled, identityChanged: true, caughtUp: false };
      }
      const currentExecutorId: string = pulled.executorId ?? "";
      executorId = currentExecutorId;
      const pendingEvents = pulled.events.filter((event: any) => Number(event.seq) > cursor);
      const events = await this.boundEvents(runtimeId, pendingEvents);
      const blocked = events.length !== pendingEvents.length;
      const pageResult = await this.applyPage(
        client,
        { runtimeId, executorId: currentExecutorId },
        events,
        Boolean(pulled.gap),
      );
      processed += pageResult.processed;
      reconciled += pageResult.reconciled;
      if (!pageResult.caughtUp) {
        return { processed, reconciled, identityChanged: false, caughtUp: false, executorId };
      }
      cursor = pullPageCursor(events, { ...pulled, gap: blocked ? false : pulled.gap }, cursor);
      this.recordSeen(currentExecutorId, events, cursor);
      await this.ackBestEffort(client, coordinatorId, cursor);
      const status = pageProgress({
        blocked,
        count: pendingEvents.length,
        cursor,
        lastSeq: Number(pulled.lastSeq),
        batchLimit: PULL_BATCH_LIMIT,
      });
      if (status !== 'more') {
        return {
          processed,
          reconciled,
          identityChanged: false,
          caughtUp: status === 'done',
          executorId,
        };
      }
    }
    return { processed, reconciled, identityChanged: false, caughtUp: false, executorId };
  }

  private async boundEvents(runtimeId: string, events: AssignmentExecutorEvent[]) {
    // 同主机的其他项目可能已经开始执行，尚未登记执行端时不得越过该项目的事件确认后续序号。
    for (const [index, event] of events.entries()) {
      const owner = await this.options.tasks.get(event.sessionId);
      if (
        owner &&
        isRemoteAssignment(owner) &&
        !owner.executorId &&
        owner.executorRuntimeId !== runtimeId
      ) {
        return events.slice(0, index);
      }
    }
    return events;
  }

  private async listGapTasks(runtimeId: string, executorId: string) {
    const tasks = await this.options.tasks.list({ archived: false });
    return tasks.filter(
      ({ assignment }) =>
        this.isTracked(assignment) &&
        (assignment.executorId === executorId ||
          (!assignment.executorId && assignment.executorRuntimeId === runtimeId)),
    );
  }

  private async prepareGapTasks(runtimeId: string, executorId: string, gap: boolean) {
    if (!gap) return undefined;
    const gapTasks = await this.listGapTasks(runtimeId, executorId);
    for (const { sessionId } of gapTasks) this.markGapProtected(executorId, sessionId, true);
    return gapTasks;
  }

  private finishGapPage(executorId: string, gapCaughtUp: boolean): void {
    if (!gapCaughtUp) return;
    this.isolatedGapTasks.delete(executorId);
    this.clearFinishedGapProtection(executorId);
  }

  private async applyPage(
    client: Awaited<ReturnType<PeerRuntimeRegistry['client']>>,
    peer: { runtimeId: string; executorId: string },
    events: readonly AssignmentExecutorEvent[],
    gap: boolean,
  ) {
    const { runtimeId, executorId } = peer;
    if (gap && (await this.hasUnboundSibling(runtimeId))) {
      return { processed: 0, reconciled: 0, caughtUp: false };
    }
    let processed: number;
    let reconciled = 0;
    let gapCaughtUp = true;
    const pendingSessions: PendingSessions = new Map();
    const appliedInteractions: AssignmentExecutorEvent[] = [];
    try {
      const gapTasks = await this.prepareGapTasks(runtimeId, executorId, gap);
      processed = await this.applyPulledEvents(runtimeId, executorId, events, {
        sessions: pendingSessions,
        events: appliedInteractions,
        inGapPage: gap,
      });
      let confirmed: ReadonlySet<string> | undefined;
      if (gapTasks) {
        const gapResult = await this.reconcileGap(client, { runtimeId, executorId }, gapTasks, pendingSessions);
        reconciled = gapResult.reconciled;
        gapCaughtUp = gapResult.caughtUp;
      } else if (pendingSessions.size) {
        confirmed = await this.options.facts.reconcileNeedsUserBatch(
          client,
          executorId,
          [...pendingSessions.keys()],
          runtimeId,
        );
      }
      if (hasUnconfirmedStart(pendingSessions, confirmed)) {
        this.recordSeen(executorId, appliedInteractions);
        return { processed, reconciled, caughtUp: false };
      }
      await this.settlePage(pendingSessions, executorId);
    } catch (error) {
      // Preserve only completed deltas. The failed page still needs its snapshot and ACK.
      this.recordSeen(executorId, appliedInteractions);
      throw error;
    } finally {
      // Applied interactions are already visible in the store, even when the page must retry.
      this.notifyTasks(pendingSessions, appliedInteractions);
    }
    this.finishGapPage(executorId, gapCaughtUp);
    if (!gapCaughtUp) this.recordSeen(executorId, events);
    return { processed, reconciled, caughtUp: gapCaughtUp };
  }

  private async hasUnboundSibling(runtimeId: string): Promise<boolean> {
    const tasks = await this.options.tasks.list({ archived: false });
    const siblings = tasks.filter(
      ({ assignment }) =>
        this.isTracked(assignment) &&
        !assignment.executorId &&
        assignment.executorRuntimeId !== runtimeId,
    );
    if (!siblings.length) return false;
    const { facts, registry } = this.options;
    for (const peer of await registry.list()) facts.rememberRuntime(peer);
    const host = facts.getRuntimeMeta(runtimeId)?.host;
    return siblings.some(({ assignment }) => {
      const siblingHost = facts.getRuntimeMeta(assignment.executorRuntimeId!)?.host;
      return !host || !siblingHost || siblingHost === host;
    });
  }

  private async trackedTasksForRuntime(
    runtimeId: string,
  ): Promise<Array<{ readonly sessionId: string; readonly assignment: SessionAssignment }>> {
    const all = await this.options.tasks.list({ archived: false });
    return all.filter(
      ({ assignment }) => assignment.executorRuntimeId === runtimeId && this.isTracked(assignment),
    );
  }

  private isTracked(assignment: SessionAssignment): boolean {
    // 本机排队和明确被拒的首派没有远端任务。回执未确认的派单仍须等待绑定。
    return (
      isRemoteAssignment(assignment) &&
      assignment.dispatchState !== 'queued' &&
      (assignment.dispatchState !== 'dispatch_failed' || !!assignment.executorId) &&
      (assignment.dispatchState === 'close_pending' ||
        !assignment.completion ||
        this.nowMs() - assignment.completion.at < SEEN_RETENTION_MS)
    );
  }

  private async handleIdentityMismatch(
    openTasks: readonly { readonly sessionId: string }[],
  ): Promise<void> {
    for (const task of openTasks) {
      await this.options.facts.markIdentityChanged(task.sessionId);
      this.options.onTaskChanged?.(task.sessionId);
    }
  }

  private async applyPulledEvents(
    runtimeId: string,
    executorId: string,
    events: readonly AssignmentExecutorEvent[],
    interactions: {
      sessions: PendingSessions;
      events: AssignmentExecutorEvent[];
      readonly inGapPage: boolean;
    },
  ): Promise<number> {
    let count = 0;
    for (const event of events) {
      const assignment = await this.options.tasks.get(event.sessionId);
      if (!ownsEvent(assignment, runtimeId, executorId, event)) continue;
      if (this.hasSeen(eventDedupeKey(executorId, event))) {
        // 已应用的交互不再计数，但失败页还未按最终状态唤醒队列。
        if (isInteractionEvent(event) && !interactions.sessions.has(event.sessionId)) {
          this.options.facts.readCachedView(event.sessionId, assignment);
          pendingFor(interactions.sessions, event.sessionId);
        }
        continue;
      }
      const outcome = await this.dispatchEvent(
        event,
        executorId,
        interactions.sessions,
        interactions.inGapPage,
      );
      if (isInteractionEvent(event) || outcome === 'isolated') {
        interactions.events.push(event);
      }
      count += 1;
    }
    return count;
  }

  private async dispatchEvent(
    event: AssignmentExecutorEvent,
    executorId: string,
    pending: PendingSessions,
    inGapPage: boolean,
  ): Promise<'isolated' | void> {
    const payload = parsePayload(event.payloadJson);
    if (event.kind === 'turn_started') {
      await this.handleTurnStarted(event, executorId, payload, pending);
      return;
    }
    if (event.kind === 'turn_finished' || event.kind === 'interrupted_by_restart') {
      return this.handleTurnFinished(event, executorId, payload, { pending, inGapPage });
    }
    if (isInteractionEvent(event)) {
      await this.handleNeedsUserEvent(event, payload);
      pendingFor(pending, event.sessionId);
      return;
    }
    await this.handleLifecycleEvent(event, payload);
  }

  private async handleNeedsUserEvent(
    event: AssignmentExecutorEvent,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const kind = payload.kind === 'permission' ? 'permission' : 'questionnaire';
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : undefined;
    if (event.kind === 'needs_user') {
      const summary = typeof payload.summary === 'string' ? payload.summary : undefined;
      await this.options.facts.applyNeedsUser(event.sessionId, kind, summary, {
        id: requestId ?? '',
        atMs: Number(event.atMs),
      });
    } else {
      await this.options.facts.clearNeedsUser(event.sessionId, kind, requestId);
    }
  }

  private async handleLifecycleEvent(
    event: AssignmentExecutorEvent,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (event.kind === 'background_finished_after_close') {
      const tasks = Array.isArray(payload.tasks)
        ? payload.tasks.filter(isFinishedBackgroundTask)
        : [];
      if (tasks.length) await this.options.onClosedBackgroundTasks?.(event.sessionId, tasks);
      this.options.onTaskChanged?.(event.sessionId);
      return;
    }
    if (event.kind === 'session_gone') {
      await this.options.facts.markSessionGone(
        event.sessionId,
        payload.reason === 'deleted' ? 'deleted' : 'archived',
      );
      this.options.onTaskChanged?.(event.sessionId);
    }
  }

  private async interruptedTurnId(event: AssignmentExecutorEvent): Promise<string> {
    const task = await this.options.tasks.get(event.sessionId);
    const view = this.options.facts.readCachedView(event.sessionId, task);
    const last = view?.lastCompletedTurn;
    if (last?.endedAt === Number(event.atMs)) return last.turnId;
    return view?.activeTurnId ?? 'restart';
  }

  private async interruptedFinishSignal(event: AssignmentExecutorEvent, payload: Record<string, unknown>): Promise<RemoteReportSignal> {
    const id = event.turnId || (typeof payload.turnId === 'string' && payload.turnId);
    const turnId = id && id !== 'unknown' ? id : await this.interruptedTurnId(event);
    return { sessionId: event.sessionId, turnId, state: 'failed', key: `${event.sessionId}:${turnId}:interrupted`, detail: resolveRoundInterruptedByRestart(), interrupted: true };
  }

  private async finishSignal(event: AssignmentExecutorEvent, payload: Record<string, unknown>): Promise<RemoteReportSignal> {
    if (event.kind === 'interrupted_by_restart') return await this.interruptedFinishSignal(event, payload);
    const turnId = event.turnId ?? '';
    const safetyWithdrawal = parseTurnSafetyWithdrawal(payload.safetyWithdrawal);
    const state = safetyWithdrawal ? 'failed' : toReportState(payload.state);
    const payloadDetail = typeof payload.detail === 'string' && payload.detail ? payload.detail : undefined;
    const detail = payloadDetail ?? (safetyWithdrawal ? formatSafetyWithdrawalDetail(safetyWithdrawal) : undefined);
    return { sessionId: event.sessionId, turnId, state, key: `${event.sessionId}:${turnId}:${state}`, ...(detail ? { detail } : {}) };
  }

  private isFinishIsolationBlocked(
    sessionId: string,
    guard?: {
      readonly allowSessionIsolation: boolean;
      readonly expectedTurn: RemoteTurnFinishRef;
      readonly expectedView?: ReturnType<RemoteTaskFacts['readCachedView']>;
    },
  ): boolean {
    if (!guard) return false;
    if (!guard.allowSessionIsolation) return true;
    return isRemoteTurnFinishSuperseded(
      this.options.facts.readCachedView(sessionId),
      guard.expectedTurn,
      guard.expectedView,
    );
  }

  private hasGapFailures(sessionId: string): boolean {
    return (this.gapFailureCounts.get(sessionId)?.size ?? 0) > 0;
  }

  private clearGapFailure(sessionId: string, failureKey?: string): void {
    if (!failureKey) {
      this.gapFailureCounts.delete(sessionId);
      return;
    }
    const perKey = this.gapFailureCounts.get(sessionId);
    if (!perKey) return;
    perKey.delete(failureKey);
    if (perKey.size === 0) this.gapFailureCounts.delete(sessionId);
  }

  private clearTurnFailureState(
    executorId: string,
    sessionId: string,
    failureKey?: string,
    inGapPage?: boolean,
  ): void {
    this.clearGapFailure(sessionId, failureKey);
    if (!inGapPage && !this.hasGapFailures(sessionId)) {
      this.markGapProtected(executorId, sessionId, false);
    }
  }

  private protectOrdinaryReport(
    executorId: string,
    sessionId: string,
    guard?: { readonly allowSessionIsolation: boolean; readonly inGapPage?: boolean },
  ): boolean {
    if (guard?.inGapPage || !guard?.allowSessionIsolation || this.hasGapFailures(sessionId)) return false;
    this.markGapProtected(executorId, sessionId, true);
    return true;
  }

  private async reportRemoteTurnOrIsolate(
    signal: RemoteReportSignal,
    executorId: string,
    pending: PendingSessions,
    guard?: {
      readonly allowSessionIsolation: boolean; readonly expectedTurn: RemoteTurnFinishRef;
      readonly expectedView?: ReturnType<RemoteTaskFacts['readCachedView']>;
      readonly inGapPage?: boolean; readonly failureKey?: string;
    },
  ): Promise<'reported' | 'isolated' | 'blocked'> {
    const preProtected = this.protectOrdinaryReport(executorId, signal.sessionId, guard);
    try {
      await this.options.onRemoteReport(signal);
      this.clearTurnFailureState(executorId, signal.sessionId, guard?.failureKey, guard?.inGapPage);
      return 'reported';
    } catch (error) {
      if (!isPermanentTaskReadError(error)) {
        if (preProtected) this.markGapProtected(executorId, signal.sessionId, false);
        throw error;
      }
      if (this.isFinishIsolationBlocked(signal.sessionId, guard)) {
        this.clearTurnFailureState(executorId, signal.sessionId, guard?.failureKey, guard?.inGapPage);
        return 'blocked';
      }
      const isolated = await this.recordGapTaskFailure({
        sessionId: signal.sessionId,
        executorId,
        pendingSessions: pending,
        detail: error instanceof Error ? error.message : String(error),
        failureKey: guard?.failureKey,
        guard: guard ? { expectedTurn: guard.expectedTurn, expectedView: guard.expectedView } : undefined,
      });
      if (isolated) return 'isolated';
      if (!this.isFinishIsolationBlocked(signal.sessionId, guard)) throw error;
      this.clearTurnFailureState(executorId, signal.sessionId, guard?.failureKey, guard?.inGapPage);
      return 'blocked';
    }
  }

  private async handleTurnFinished(
    event: AssignmentExecutorEvent,
    executorId: string,
    payload: Record<string, unknown>,
    ctx: { readonly pending: PendingSessions; readonly inGapPage: boolean },
  ): Promise<'isolated' | void> {
    const { pending, inGapPage } = ctx;
    const signal = await this.finishSignal(event, payload);
    const { sessionId, turnId, state, detail, interrupted } = signal;
    const safetyWithdrawal = parseTurnSafetyWithdrawal(payload.safetyWithdrawal);
    const endedAt = Number(event.atMs);
    const assets = Array.isArray(payload.assets)
      ? payload.assets.filter((item): item is string => typeof item === 'string')
      : [];
    const outcome = await this.options.facts.recordTurnOutcome({
      sessionId,
      turnId,
      startedByUser: payload.startedByUser === true,
      assets: interrupted ? undefined : assets,
      assetRoles: readAssetRoles(payload.assetRoles),
      pendingReopen: !!pending.get(sessionId)?.start,
      state,
      ...(detail ? { detail } : {}),
      ...(safetyWithdrawal ? { safetyWithdrawal } : {}),
      endedAt,
    });
    if (outcome === 'unconfirmed') {
      pendingFor(pending, sessionId).finishes.push({ signal, endedAt });
      return;
    }
    const expectedView = this.options.facts.readCachedView(sessionId);
    const expectedTurn: RemoteTurnFinishRef = {
      turnId,
      endedAt,
      hadEndedView: expectedView?.turnEndedAt !== undefined,
    };
    if (outcome === 'ended') await this.options.onRemoteSlotReleased?.(sessionId, 'ended');
    const reportOutcome = await this.reportRemoteTurnOrIsolate(signal, executorId, pending, {
      allowSessionIsolation: outcome !== 'stale' || !isRemoteTurnFinishSuperseded(expectedView, expectedTurn),
      expectedTurn,
      expectedView,
      inGapPage,
      failureKey: signal.key,
    });
    if (reportOutcome === 'reported') {
      this.options.onTaskChanged?.(sessionId);
      return;
    }
    if (reportOutcome === 'isolated') return 'isolated';
  }

  private async settlePage(pending: PendingSessions, executorId: string): Promise<void> {
    for (const [sessionId, entry] of pending) {
      await this.settlePending(sessionId, entry, executorId, pending);
    }
  }

  private async settlePending(sessionId: string, entry: PendingSession, executorId: string, pending: PendingSessions): Promise<boolean> {
    const { finishes, start } = entry;
    const view = this.options.facts.readCachedView(sessionId);
    const matched = finishes.some((finish) => confirmsFinish(view, finish, start?.previousEnd));
    if (!this.options.facts.isIdentityChanged(sessionId)) {
      if (start) await this.confirmReopen(start, view, executorId);
      if (matched) await this.options.onRemoteSlotReleased?.(sessionId, 'ended');
      else await this.notifyWaiting(sessionId);
    }
    let reported = false;
    const ctx = { matched, view, previousEnd: start?.previousEnd, executorId, pending };
    for (const finish of finishes) {
      if (await this.settlePendingFinish(sessionId, finish, ctx)) reported = true;
    }
    return reported;
  }

  private async settlePendingFinish(
    sessionId: string,
    finish: PendingSession['finishes'][number],
    ctx: { readonly matched: boolean; readonly view: ReturnType<RemoteTaskFacts['readCachedView']>; readonly previousEnd: number | undefined; readonly executorId: string; readonly pending: PendingSessions },
  ): Promise<boolean> {
    const { matched, view, previousEnd, executorId, pending } = ctx;
    if (finish.signal.interrupted && !matched && view?.sessionStatus === 'started' && (!view.activeTurnId || view.activeTurnId === finish.signal.turnId)) {
      throw new Error('Remote restart interruption is not confirmed');
    }
    const expectedView = this.options.facts.readCachedView(sessionId);
    const confirmed = confirmsFinish(expectedView, finish, previousEnd);
    const endedAt = confirmed && expectedView?.turnEndedAt !== undefined ? Math.max(finish.endedAt, expectedView.turnEndedAt) : finish.endedAt;
    const expectedTurn: RemoteTurnFinishRef = { turnId: finish.signal.turnId, endedAt, hadEndedView: expectedView?.turnEndedAt !== undefined };
    const outcome = await this.reportRemoteTurnOrIsolate(finish.signal, executorId, pending, {
      allowSessionIsolation: !isRemoteTurnFinishSuperseded(expectedView, expectedTurn), expectedTurn, expectedView, failureKey: finish.signal.key,
    });
    return confirmed && outcome !== 'blocked';
  }

  private async notifyWaiting(sessionId: string): Promise<void> {
    const view = this.options.facts.readCachedView(sessionId);
    if (view?.state !== 'waiting_answer' && view?.state !== 'waiting_approval') return;
    if (this.options.facts.isIdentityChanged(sessionId) || this.notifiedWaits.has(view)) return;
    await this.options.onRemoteSlotReleased?.(sessionId, 'waiting');
    this.notifiedWaits.add(view);
  }

  private notifyTasks(pending: PendingSessions, applied: readonly AssignmentExecutorEvent[]): void {
    const changed = new Set(applied.map((event: any) => event.sessionId));
    for (const [sessionId, { finishes, start }] of pending) {
      if (changed.has(sessionId) || finishes.length || start)
        this.options.onTaskChanged?.(sessionId);
    }
  }

  private async confirmReopen(
    { event, previousEnd }: NonNullable<PendingSession['start']>,
    view: ReturnType<RemoteTaskFacts['readCachedView']>,
    executorId: string,
  ) {
    if (!view || !isOpenExecution(view)) return;
    const start = view.turnStartedAt;
    const at = Number(event.atMs);
    if (start === undefined || start <= previousEnd || start > at) return;
    // 快照可能已是新轮终态，重开账本时不能把执行视图反写成运行中。
    if (view.turnEndedAt === undefined) {
      if (view.sessionStatus !== 'started') return;
      const result = await this.options.facts.recordTurnStart(
        event.sessionId,
        at,
        start,
        { turnId: event.turnId, startedByUser: parsePayload(event.payloadJson).startedByUser === true },
      );
      if (result !== true) return;
    } else if (view.turnEndedAt < start) return;
    this.isolatedGapTasks.get(executorId)?.delete(event.sessionId);
    await this.options.onRemoteTurnStarted?.(event.sessionId, start, event.turnId);
  }

  private async handleTurnStarted(
    event: AssignmentExecutorEvent,
    executorId: string,
    payload: Record<string, unknown>,
    pending: PendingSessions,
  ) {
    const { sessionId, turnId } = event;
    const publishedAt = Number(event.atMs);
    const acceptedAt = typeof payload.acceptedAtMs === 'number' ? payload.acceptedAtMs : undefined;
    const result = await this.options.facts.recordTurnStart(
      sessionId,
      publishedAt,
      acceptedAt,
      { turnId, startedByUser: payload.startedByUser === true },
    );
    if (typeof result === 'object') {
      pendingFor(pending, sessionId).start = { event, previousEnd: result.previousEnd };
      return;
    }
    if (result) {
      this.isolatedGapTasks.get(executorId)?.delete(sessionId);
      const prior = pending.get(sessionId);
      if (prior) prior.start = undefined;
      const startedAt = this.options.facts.readCachedView(sessionId)?.turnStartedAt ?? publishedAt;
      await this.options.onRemoteTurnStarted?.(sessionId, startedAt, turnId);
    }
    this.options.onTaskChanged?.(sessionId);
  }

  private markGapProtected(executorId: string, sessionId: string, active: boolean): void {
    let set = this.unfinishedGapTasks.get(executorId);
    if (active) {
      if (!set) this.unfinishedGapTasks.set(executorId, (set = new Set()));
      set.add(sessionId);
    } else if (set) {
      set.delete(sessionId);
      if (set.size === 0) this.unfinishedGapTasks.delete(executorId);
    }
    this.options.facts.setGapProtected(sessionId, active || this.hasGapFailures(sessionId));
  }

  private clearFinishedGapProtection(executorId: string): void {
    const set = this.unfinishedGapTasks.get(executorId);
    if (!set) return;
    for (const sessionId of [...set]) {
      if (!this.hasGapFailures(sessionId)) this.markGapProtected(executorId, sessionId, false);
    }
  }

  private async reconcileGap(
    client: Awaited<ReturnType<PeerRuntimeRegistry['client']>>,
    peer: { runtimeId: string; executorId: string },
    openTasks: readonly { readonly sessionId: string; readonly assignment: SessionAssignment }[],
    pendingSessions: PendingSessions,
  ): Promise<{ reconciled: number; caughtUp: boolean }> {
    const { runtimeId, executorId } = peer;
    for (const { sessionId } of openTasks) this.markGapProtected(executorId, sessionId, true);
    const baseline = new Map(
      openTasks.map(({ sessionId, assignment }) => [
        sessionId,
        this.options.facts.readCachedView(sessionId, assignment),
      ]),
    );
    let resp;
    try {
      resp = await client.getAssignmentExecution({ sessionIds: [...baseline.keys()] });
    } catch (error) {
      // 等待状态已经可见。即使快照持续不可用，也不能让它占住排队任务的槽位。
      for (const sessionId of pendingSessions.keys()) await this.notifyWaiting(sessionId);
      throw error;
    }
    if (resp.executorId && resp.executorId !== executorId) {
      await this.handleIdentityMismatch(openTasks);
      for (const task of openTasks) {
        pendingSessions.delete(task.sessionId);
        this.markGapProtected(executorId, task.sessionId, false);
      }
      assertSameExecutorIdentity(executorId, resp.executorId, runtimeId);
    }
    const returnedViews = new Map<string, any>(resp.executions.map((view: any) => [view.sessionId, view]));
    let reconciled = 0;
    let completed = 0;
    for (const task of openTasks) {
      const outcome = await this.reconcileGapTask(
        task,
        peer,
        { view: returnedViews.get(task.sessionId), cached: baseline.get(task.sessionId) },
        pendingSessions,
      );
      if (outcome === 'applied') reconciled += 1;
      if (outcome !== 'retry') completed += 1;
    }
    return { reconciled, caughtUp: completed === openTasks.length };
  }

  private async failGapTask(input: {
    readonly sessionId: string; readonly executorId: string; readonly pendingSessions: PendingSessions;
    readonly detail: string; readonly failureKey?: string;
    readonly guard?: {
      readonly expectedTurn?: RemoteTurnFinishRef; readonly hasExpectedView?: boolean;
      readonly expectedView?: ReturnType<RemoteTaskFacts['readCachedView']>;
    };
  }): Promise<'applied' | 'retry'> {
    const isolatedAt = this.isolatedGapTasks.get(input.executorId)?.get(input.sessionId);
    if (isolatedAt !== undefined) {
      const current = this.options.facts.readCachedView(input.sessionId);
      if (current?.gapIsolatedAt === isolatedAt && current.state === 'failed') {
        const entry = input.pendingSessions.get(input.sessionId);
        if (entry && (!input.guard?.hasExpectedView || current === input.guard.expectedView)) entry.start = undefined;
        return 'applied';
      }
      this.isolatedGapTasks.get(input.executorId)?.delete(input.sessionId);
    }
    const isolated = await this.recordGapTaskFailure(input);
    return isolated ? 'applied' : 'retry';
  }

  private async handleMissingGapTask(
    task: { readonly sessionId: string; readonly assignment: SessionAssignment },
    executorId: string,
    cached: AssignmentExecutionView | undefined,
    pendingSessions: PendingSessions,
  ): Promise<'applied' | 'skipped' | 'retry'> {
    const { sessionId, assignment } = task;
    const settled = Boolean(assignment.completion || cached?.archived);
    if ((assignment.dispatchState === 'dispatching' && !assignment.executorId) || settled) {
      const entry = settled ? pendingSessions.get(sessionId) : undefined;
      if (entry) entry.start = undefined;
      this.clearGapFailure(sessionId);
      this.markGapProtected(executorId, sessionId, false);
      return 'skipped';
    }
    const current = this.options.facts.readCachedView(sessionId);
    if (current && current !== cached && current.sessionStatus !== 'missing') return 'retry';
    return this.failGapTask({
      sessionId,
      executorId,
      pendingSessions,
      detail: 'Remote task session is no longer present on the executor during gap reconciliation',
      guard: { hasExpectedView: true, expectedView: cached },
    });
  }

  private consumeGapIsolatedStart(
    sessionId: string,
    view: AssignmentExecutionView,
    cached: AssignmentExecutionView | undefined,
    pendingSessions: PendingSessions,
  ): void {
    const current = this.options.facts.readCachedView(sessionId);
    if (!cached || current !== cached || !isSnapshotConfirmedByGapIsolation(view, cached)) return;
    const entry = pendingSessions.get(sessionId);
    if (entry) entry.start = undefined;
  }

  private async reconcileGapTask(
    task: { readonly sessionId: string; readonly assignment: SessionAssignment },
    peer: { readonly runtimeId: string; readonly executorId: string },
    snapshots: { readonly view: AssignmentExecutionView | undefined; readonly cached: AssignmentExecutionView | undefined },
    pendingSessions: PendingSessions,
  ): Promise<'applied' | 'skipped' | 'retry'> {
    const { sessionId, assignment } = task;
    const { view, cached } = snapshots;
    if (!view || view.sessionStatus === 'missing') {
      return this.handleMissingGapTask(task, peer.executorId, cached, pendingSessions);
    }
    const alignment = this.options.facts.classifySnapshot(view, cached);
    if (alignment === 'cache_advanced') return 'retry';
    if (alignment !== 'apply') {
      if (alignment === 'identity_changed') pendingSessions.delete(sessionId);
      else if (alignment === 'stale') this.consumeGapIsolatedStart(sessionId, view, cached, pendingSessions);
      if (!pendingSessions.get(sessionId)?.finishes.length) {
        this.clearGapFailure(sessionId);
        this.markGapProtected(peer.executorId, sessionId, false);
      }
      return 'skipped';
    }
    await this.applyGapView(view, peer.runtimeId, assignment, pendingSessions.get(sessionId));
    const reported = await this.settlePending(
      sessionId,
      pendingSessions.get(sessionId) ?? { finishes: [] },
      peer.executorId,
      pendingSessions,
    );
    pendingSessions.delete(sessionId);
    this.options.onTaskChanged?.(sessionId);
    return this.finishGapTaskOutcome(sessionId, peer.executorId, view, {
      reported,
      completed: Boolean(assignment.completion),
      pendingSessions,
    });
  }

  private async finishGapTaskOutcome(
    sessionId: string,
    executorId: string,
    view: AssignmentExecutionView,
    ctx: { readonly reported: boolean; readonly completed?: boolean; readonly pendingSessions: PendingSessions },
  ): Promise<'applied' | 'retry'> {
    const expectedView = this.options.facts.readCachedView(sessionId);
    const { expectedTurn, failureKey } = buildGapOutcomeGuard(view, expectedView);
    const guard = { expectedTurn, expectedView };
    let outcome: 'reported' | 'cache_advanced' | 'unrecoverable' = 'unrecoverable';
    try {
      outcome = await this.reportGapOutcome(view, ctx.reported || Boolean(ctx.completed && !isOpenExecution(view)));
    } catch (error) {
      if (!isPermanentTaskReadError(error)) throw error;
      return this.failGapTask({
        sessionId,
        executorId,
        pendingSessions: ctx.pendingSessions,
        detail: error instanceof Error ? error.message : String(error),
        failureKey,
        guard,
      });
    }
    if (outcome === 'cache_advanced') return 'retry';
    if (outcome === 'unrecoverable') {
      return this.failGapTask({
        sessionId,
        executorId,
        pendingSessions: ctx.pendingSessions,
        detail: 'Remote task turn history could not be reconciled after gap',
        failureKey,
        guard,
      });
    }
    this.clearGapFailure(sessionId);
    this.markGapProtected(executorId, sessionId, false);
    this.isolatedGapTasks.get(executorId)?.delete(sessionId);
    return 'applied';
  }

  private async recordGapTaskFailure(input: {
    readonly sessionId: string; readonly executorId: string; readonly pendingSessions: PendingSessions;
    readonly detail: string; readonly failureKey?: string;
    readonly guard?: {
      readonly expectedTurn?: RemoteTurnFinishRef; readonly hasExpectedView?: boolean;
      readonly expectedView?: ReturnType<RemoteTaskFacts['readCachedView']>;
    };
  }): Promise<boolean> {
    const { sessionId, executorId, pendingSessions, detail, guard } = input;
    const key = input.failureKey ?? 'gap';
    const { perKey, failures } = incrementGapFailureCount(this.gapFailureCounts, sessionId, key);
    if (failures < this.maxGapTaskFailures) {
      perKey.set(key, failures);
      this.markGapProtected(executorId, sessionId, true);
      return false;
    }
    this.options.logger?.warn(
      { sessionId, executorId, failures, detail },
      'Isolating unrecoverable remote task after bounded gap reconciliation failures',
    );
    const endedAt = this.nowMs();
    const turnId = `gap-lost:${endedAt}`;
    const persisted = await this.options.facts.recordGapLossOutcome({ sessionId, turnId, detail, endedAt, ...guard });
    if (!persisted) return false;
    this.clearGapFailure(sessionId);
    this.markGapProtected(executorId, sessionId, false);
    pendingSessions.delete(sessionId);
    await this.options.onRemoteSlotReleased?.(sessionId, 'ended');
    await this.options.onRemoteReport({
      sessionId, turnId, state: 'failed', key: `${sessionId}:${turnId}:failed`, detail, interrupted: true,
    });
    let isolated = this.isolatedGapTasks.get(executorId);
    if (!isolated) this.isolatedGapTasks.set(executorId, (isolated = new Map()));
    isolated.set(sessionId, endedAt);
    this.options.onTaskChanged?.(sessionId);
    return true;
  }

  private async applyGapView(
    view: AssignmentExecutionView,
    runtimeId: string,
    assignment: SessionAssignment | undefined,
    pending: PendingSession | undefined,
  ) {
    const previous = this.options.facts.readCachedView(view.sessionId, assignment);
    await this.options.facts.applyExecutionView(view.sessionId, view, {
      runtimeId: assignment?.executorRuntimeId ?? runtimeId,
    });
    if (pending?.start || !isOpenExecution(view)) return;
    const completion = assignment?.completion;
    if (completion?.state !== 'completed') return;
    // 旧账本没有结案轮次时，只能与覆盖前的执行端快照比较。无基准时不猜测换轮。
    const boundary =
      completion.executorTurn?.at ??
      previous?.turnEndedAt ??
      previous?.turnAcceptedAtFloor ??
      previous?.turnStartedAt;
    const startedAt = Number(view.turnStartedAt);
    if (boundary !== undefined && startedAt > boundary) {
      await this.options.onRemoteTurnStarted?.(view.sessionId, startedAt);
    }
  }

  private async reportGapOutcome(
    view: AssignmentExecutionView,
    reported: boolean,
  ): Promise<'reported' | 'cache_advanced' | 'unrecoverable'> {
    if (reported) return 'reported';
    if (view.state !== 'completed' && view.state !== 'failed' && view.state !== 'stopped')
      return 'reported';
    const prior = this.options.facts.readCachedView(view.sessionId)?.lastCompletedTurn;
    const recovered = await this.options.facts.recoverGapTurnStatus(view);
    if (recovered.status !== 'recovered') return recovered.status;
    const { turnId } = recovered;
    if (prior?.turnId !== turnId) await this.options.onRemoteSlotReleased?.(view.sessionId, 'ended');
    await this.options.onRemoteReport({
      sessionId: view.sessionId,
      turnId,
      state: view.state,
      key: `${view.sessionId}:${turnId}:${view.state}`,
      ...(view.error ? { detail: view.error } : {}),
    });
    return 'reported';
  }

  private recordSeen(
    executorId: string,
    events: readonly AssignmentExecutorEvent[],
    nextCursor?: number,
  ): void {
    if (nextCursor === undefined && !events.length) return;
    const now = this.nowMs();
    this.options.bunnyDb.transaction(() => {
      for (const event of events) {
        this.options.bunnyDb
          .insert(assignmentPeerSeen)
          .values({ dedupeKey: eventDedupeKey(executorId, event), atMs: now })
          .onConflictDoNothing({ target: assignmentPeerSeen.dedupeKey })
          .run();
      }
      this.options.bunnyDb
        .delete(assignmentPeerSeen)
        .where(lte(assignmentPeerSeen.atMs, now - SEEN_RETENTION_MS))
        .run();
      if (nextCursor === undefined) return;
      this.options.bunnyDb
        .insert(assignmentPeerCursors)
        .values({ executorId, afterSeq: nextCursor, updatedAtMs: now })
        .onConflictDoUpdate({
          target: assignmentPeerCursors.executorId,
          set: { afterSeq: nextCursor, updatedAtMs: now },
        })
        .run();
    });
  }

  private async ackBestEffort(client: Awaited<ReturnType<PeerRuntimeRegistry['client']>>, coordinatorId: string, upToSeq: number): Promise<void> {
    if (upToSeq <= 0) return;
    try {
      await client.ackAssignmentEvents({ coordinatorId, upToSeq });
    } catch (error) {
      this.options.logger?.warn({ error: error instanceof Error ? error.message : String(error), upToSeq }, 'SSH peer event ack failed; will dedupe on retry');
    }
  }

  private readCursor(executorId: string): number {
    return this.options.bunnyDb.select({ afterSeq: assignmentPeerCursors.afterSeq }).from(assignmentPeerCursors).where(eq(assignmentPeerCursors.executorId, executorId)).get()?.afterSeq ?? 0;
  }

  private hasSeen(dedupeKey: string): boolean {
    return this.options.bunnyDb.select({ dedupeKey: assignmentPeerSeen.dedupeKey }).from(assignmentPeerSeen).where(eq(assignmentPeerSeen.dedupeKey, dedupeKey)).get() !== undefined;
  }
}

export function assertSameExecutorIdentity(
  expected: string | undefined,
  actual: string | undefined,
  runtimeId: string,
): void {
  if (expected && actual && expected !== actual) {
    throw new PeerRuntimeError(
      PEER_RUNTIME_ERROR_CODES.IDENTITY_CHANGED,
      'SSH host identity changed; refusing further remote assignment requests.',
      { runtimeId },
    );
  }
}
