import { randomUUID } from 'node:crypto';
import { formatBunnyLink } from '@mavis/shared/bunny-links';
import { settleInBackground } from '../../../infra/async/settle.js';
import {
  resolveTurnReplyChannel,
  sameReplyChannel,
  type TurnReplyChannel,
} from '../../channel-system/index.js';
import { escapeAssignmentData } from '../../coordinator-text/index.js';
import { isAssignedByBunny, type SessionAssignment } from '../../session-system/index.js';
import type { AssignmentOptions, AssignmentStatus } from '../contracts.js';
import {
  formatBackgroundWorkCounts,
  formatBackgroundWorkSummary,
  type BackgroundWorkSummary,
} from '../boundary/phase-derivation.js';

const MAX_REMEMBERED_REQUESTS = 256;
const ATTENTION_RATE_WINDOW_MS = 60_000;
const MAX_ATTENTION_TURNS_PER_WINDOW = 3;
const RETRY_BEAT_MS = 2_000;
const BACKGROUND_ONLY_DEBOUNCE_MS = 5_000;

type Options = Pick<AssignmentOptions, 'sessions' | 'tasks' | 'conversation' | 'logger'> &
  Partial<
    Pick<AssignmentOptions, 'agents' | 'facts' | 'turnSources' | 'writeReview' | 'events' | 'nowMs'>
  > & {
    /** Optional short batching window before activating an idle coordinator Turn. */
    readonly coalesceMs?: number;
    /** Debounce window before actively waking Bunny when a task stays in `background_only`. */
    readonly backgroundDebounceMs?: number;
  };

type AttentionWaitKind = 'approval' | 'answer';

export interface TaskAttentionWakeInput {
  readonly taskSessionId: string;
  /** Session that raised the permission or questionnaire request (the task itself or a subagent under it). */
  readonly requesterSessionId?: string;
  readonly requestId: string;
  readonly waitKind: AttentionWaitKind;
  readonly browserHandoffId?: string;
  readonly detail?: string;
}

export interface TaskStallWakeInput {
  readonly taskSessionId: string;
  readonly turnId: string;
  readonly kind: 'no_progress' | 'repeated_error' | 'hung_work' | 'self_reminder_failed';
  readonly reason: string;
  readonly stalledAtMs: number;
}

export interface TaskBackgroundWakeInput {
  readonly taskSessionId: string;
  readonly summary: BackgroundWorkSummary;
  readonly enteredAtMs: number;
}

type PendingAttentionItem =
  | {
      readonly kind: 'attention';
      readonly key: string;
      readonly input: TaskAttentionWakeInput;
      readonly assignerAgentName: string;
      readonly assignerSessionId: string;
      readonly assignerWasRoot: boolean;
    }
  | {
      readonly kind: 'stall';
      readonly key: string;
      readonly input: TaskStallWakeInput;
      readonly assignerAgentName: string;
      readonly assignerSessionId: string;
      readonly assignerWasRoot: boolean;
    }
  | {
      readonly kind: 'background';
      readonly key: string;
      readonly input: TaskBackgroundWakeInput;
      readonly assignerAgentName: string;
      readonly assignerSessionId: string;
      readonly assignerWasRoot: boolean;
    };

class AttentionWakeDeferredError extends Error {
  constructor(readonly reason: 'foreign_turn_channel' | 'coordinator_busy') {
    super(`Attention wake deferred: ${reason}`);
    this.name = 'AttentionWakeDeferredError';
  }
}

const TERMINAL_EVENTS = new Set(['session.finish', 'session.error', 'session.abort']);

function isStoppedSession(session: unknown): boolean {
  if (!session || typeof session !== 'object') return false;
  const status: unknown = Reflect.get(session, 'status');
  return status === 'aborted' || status === 'interrupted';
}

function isSettledQuestionnaireState(payload: object): boolean {
  const state = Reflect.get(payload, 'state') as
    | { status?: unknown; dismissedAt?: unknown }
    | undefined;
  if (!state) return false;
  return (
    (typeof state.status === 'string' && state.status !== 'pending') ||
    typeof state.dismissedAt === 'number'
  );
}

function extractSettledRequestKey(event: {
  readonly type: string;
  readonly payload: unknown;
}): string | undefined {
  if (!event.payload || typeof event.payload !== 'object') return undefined;
  const payloadObj = event.payload as object;
  const requestId: unknown = Reflect.get(payloadObj, 'requestId');
  if (typeof requestId !== 'string' || !requestId) return undefined;
  if (event.type === 'permission.resolved') return `approval:${requestId}`;
  if (event.type === 'questionnaire.dismiss' || event.type === 'questionnaire.superseded') {
    return `answer:${requestId}`;
  }
  if (event.type === 'questionnaire.state' && isSettledQuestionnaireState(payloadObj)) {
    return `answer:${requestId}`;
  }
  return undefined;
}

/**
 * Wakes Bunny's current desktop main conversation when an open Bunny-assigned task (or a subagent
 * under it) blocks waiting for user approval or an `ask_user` answer.
 *
 * Guarantees:
 * - Resolves the coordinator's current root session when `assignerWasRoot` is set.
 * - Screens task-supplied detail text with the shared `writeReview.report` gate unless the target
 *   coordinator session runs on an unmanaged BYOK model; blocked text degrades to a detail-free wake.
 * - Drops requests resolved, answered, skipped, or superseded while the wake waited in the queue.
 * - Never joins a running IM Turn or interrupts an active coordinator Turn: items wait in a per-target
 *   queue and flush together as a standalone desktop Turn (`replyChannel = undefined`) once idle.
 * - Caps wake Turns to at most 3 per minute per coordinator session, coalescing bursts cleanly.
 */
export class AssignmentAttentionWakeService {
  private readonly wokenRequests = new Set<string>();
  private readonly settledRequests = new Set<string>();
  private readonly pendingByTarget = new Map<string, PendingAttentionItem[]>();
  private readonly deliveriesByTarget = new Map<string, number[]>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly backgroundDebounceByTask = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      summary: BackgroundWorkSummary;
      enteredAtMs: number;
    }
  >();
  private readonly backgroundNotifiedByTask = new Set<string>();
  private readonly backgroundEpisodeByTask = new Map<string, number>();
  private readonly flushing = new Set<string>();
  private readonly unsubscribeEvents?: () => void;
  private closed = false;

  constructor(private readonly options: Options) {
    if (options.events) {
      const sub = options.events.subscribe({
        next: (event) => {
          if (this.closed) return;
          const settledKey = extractSettledRequestKey(event);
          if (settledKey) {
            this.recordSettledKey(settledKey);
            return;
          }
          if (!TERMINAL_EVENTS.has(event.type)) return;
          const sessionId: unknown = Reflect.get(event.payload, 'sessionId');
          if (typeof sessionId === 'string' && this.pendingByTarget.has(sessionId)) {
            this.scheduleFlush(sessionId, 0);
          }
        },
      });
      this.unsubscribeEvents =
        typeof sub === 'function'
          ? sub
          : () => (sub as { unsubscribe?: () => void })?.unsubscribe?.();
    }
  }

  private recordSettledKey(key: string): void {
    this.settledRequests.add(key);
    if (this.settledRequests.size > MAX_REMEMBERED_REQUESTS) {
      const oldest = this.settledRequests.values().next().value;
      if (oldest !== undefined) this.settledRequests.delete(oldest);
    }
    for (const targetSessionId of [...this.pendingByTarget.keys()]) {
      this.removePendingKey(targetSessionId, key);
    }
  }

  private now(): number {
    return this.options.nowMs ? this.options.nowMs() : Date.now();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribeEvents?.();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const entry of this.backgroundDebounceByTask.values()) clearTimeout(entry.timer);
    this.backgroundDebounceByTask.clear();
    this.backgroundNotifiedByTask.clear();
    this.backgroundEpisodeByTask.clear();
    this.pendingByTarget.clear();
  }

  async notifyWaiting(input: TaskAttentionWakeInput): Promise<boolean> {
    if (this.closed) return false;
    const key = `${input.waitKind}:${input.requestId}`;
    if (this.wokenRequests.has(key) || this.settledRequests.has(key)) return false;
    const assignment = await this.options.tasks.get(input.taskSessionId);
    if (!isAssignedByBunny(assignment) || assignment.completion) return false;
    const targetSessionId = await this.resolveTargetSessionId(assignment);
    if (!targetSessionId || targetSessionId === input.taskSessionId) return false;

    this.remember(key);
    const item: PendingAttentionItem = {
      kind: 'attention',
      key,
      input,
      assignerAgentName: assignment.assignerAgentName,
      assignerSessionId: assignment.assignerSessionId,
      assignerWasRoot: assignment.assignerWasRoot === true,
    };
    this.enqueueItem(targetSessionId, item);

    const coalesceMs = this.options.coalesceMs ?? 0;
    if (coalesceMs > 0) {
      this.scheduleFlush(targetSessionId, coalesceMs);
      return true;
    }
    return this.flushTarget(targetSessionId);
  }

  private enqueueItem(targetSessionId: string, item: PendingAttentionItem): void {
    const queue = this.pendingByTarget.get(targetSessionId) ?? [];
    if (!queue.some((existing) => existing.key === item.key)) {
      queue.push(item);
      this.pendingByTarget.set(targetSessionId, queue);
    }
  }

  private scheduleFlush(targetSessionId: string, delayMs: number): void {
    if (this.closed) return;
    const existing = this.timers.get(targetSessionId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(
      () => {
        this.timers.delete(targetSessionId);
        settleInBackground(this.flushTarget(targetSessionId));
      },
      Math.max(0, delayMs),
    );
    this.timers.set(targetSessionId, timer);
  }

  private rateLimitWaitMs(targetSessionId: string, nowMs: number): number {
    const recent = (this.deliveriesByTarget.get(targetSessionId) ?? []).filter(
      (atMs) => atMs > nowMs - ATTENTION_RATE_WINDOW_MS,
    );
    this.deliveriesByTarget.set(targetSessionId, recent);
    const oldest = recent[0];
    if (recent.length < MAX_ATTENTION_TURNS_PER_WINDOW || oldest === undefined) return 0;
    return Math.max(1, oldest + ATTENTION_RATE_WINDOW_MS - nowMs);
  }

  private async resolveTargetSessionId(
    assignment: Pick<
      SessionAssignment,
      'assignerAgentName' | 'assignerSessionId' | 'assignerWasRoot'
    >,
  ): Promise<string | undefined> {
    const assigner = await this.options.sessions.get(assignment.assignerSessionId);
    if (!assigner) return undefined;
    if (assignment.assignerWasRoot && this.options.agents?.currentRoot) {
      try {
        return await this.options.agents.currentRoot(assignment.assignerAgentName);
      } catch (error) {
        this.options.logger.warn(
          { assignerSessionId: assignment.assignerSessionId, error },
          'Assignment attention wake could not resolve current root; falling back to assigner',
        );
      }
    }
    if ((assigner as { archived?: boolean }).archived === true) return undefined;
    return assignment.assignerSessionId;
  }

  private async redirectPendingToCurrentRoot(
    targetSessionId: string,
    queued: readonly PendingAttentionItem[],
    nowMs: number,
  ): Promise<{ readonly effectiveTarget: string; readonly deferred: boolean }> {
    const firstRoot = queued.find((item) => item.assignerWasRoot);
    if (!firstRoot || !this.options.agents?.currentRoot) {
      return { effectiveTarget: targetSessionId, deferred: false };
    }
    const resolved = await this.resolveTargetSessionId(firstRoot);
    if (!resolved || resolved === targetSessionId) {
      return { effectiveTarget: targetSessionId, deferred: false };
    }
    this.pendingByTarget.delete(targetSessionId);
    for (const item of queued) this.enqueueItem(resolved, item);
    this.carryDeliveries(targetSessionId, resolved);
    const movedWait = this.rateLimitWaitMs(resolved, nowMs);
    if (movedWait > 0) {
      this.scheduleFlush(resolved, movedWait);
      return { effectiveTarget: resolved, deferred: true };
    }
    return { effectiveTarget: resolved, deferred: false };
  }

  private async isItemStillWaiting(item: PendingAttentionItem): Promise<boolean> {
    if (item.kind === 'stall' || item.kind === 'background') return true;
    if (this.settledRequests.has(item.key)) return false;
    const requesterSessionId = item.input.requesterSessionId ?? item.input.taskSessionId;
    const requesterSession = await this.options.sessions.get(requesterSessionId);
    if (isStoppedSession(requesterSession)) return false;
    const checker = this.options.facts?.isAttentionRequestPending;
    if (!checker) return true;
    if (!requesterSession) return false;
    return checker({
      waitKind: item.input.waitKind,
      requestId: item.input.requestId,
      sessionId: requesterSessionId,
      agentName: (requesterSession as { agentName?: string }).agentName ?? '',
    });
  }

  private async resolveLiveBackgroundSummary(
    taskSession: unknown,
    fallback: BackgroundWorkSummary,
  ): Promise<BackgroundWorkSummary | undefined> {
    if (!this.options.facts?.status) {
      return fallback.activeCount > 0 ? fallback : undefined;
    }
    const live = await this.options.facts.status(taskSession as never);
    const liveBg = live.phaseDetail?.background;
    if (
      live.state !== 'running' ||
      live.executionPhase !== 'background_only' ||
      !liveBg ||
      liveBg.activeCount <= 0
    ) {
      return undefined;
    }
    return liveBg;
  }

  private async resolveLiveAttentionEntry(
    effectiveTarget: string,
    item: PendingAttentionItem,
  ): Promise<{ item: PendingAttentionItem; title: string; safeDetail?: string } | undefined> {
    const latestAssignment = await this.options.tasks.get(item.input.taskSessionId);
    const taskSession = await this.options.sessions.get(item.input.taskSessionId);
    if (
      !isAssignedByBunny(latestAssignment) ||
      latestAssignment.completion ||
      !isLiveTaskSession(taskSession) ||
      !(await this.isItemStillWaiting(item))
    ) {
      this.removePendingKey(effectiveTarget, item.key);
      return undefined;
    }
    const resolved = await this.resolveItemDetail(effectiveTarget, taskSession, item);
    if (!resolved) return undefined;
    const title = escapeAssignmentData(taskSession.title?.trim() || item.input.taskSessionId);
    const safeDetail = await this.sanitizeDetail(
      resolved.rawDetail,
      item.input.taskSessionId,
      effectiveTarget,
    );
    return { item: resolved.item, title, ...(safeDetail ? { safeDetail } : {}) };
  }

  private async resolveItemDetail(
    effectiveTarget: string,
    taskSession: Parameters<AssignmentOptions['facts']['status']>[0],
    item: PendingAttentionItem,
  ): Promise<{ item: PendingAttentionItem; rawDetail: string | undefined } | undefined> {
    if (item.kind !== 'background') {
      return { item, rawDetail: item.kind === 'attention' ? item.input.detail : item.input.reason };
    }
    const liveSummary = await this.resolveLiveBackgroundSummary(taskSession, item.input.summary);
    if (!liveSummary) {
      this.removePendingKey(effectiveTarget, item.key);
      this.backgroundNotifiedByTask.delete(item.input.taskSessionId);
      return undefined;
    }
    return {
      item: { ...item, input: { ...item.input, summary: liveSummary } },
      rawDetail: formatBackgroundWorkSummary(liveSummary, {
        maxItems: 5,
        maxItemLength: 80,
        maxTotalLength: 320,
      }),
    };
  }

  private async collectLiveAttentionItems(
    effectiveTarget: string,
    activeBatch: readonly PendingAttentionItem[],
  ): Promise<Array<{ item: PendingAttentionItem; title: string; safeDetail?: string }>> {
    const liveItems: Array<{ item: PendingAttentionItem; title: string; safeDetail?: string }> = [];
    for (const item of activeBatch) {
      const resolved = await this.resolveLiveAttentionEntry(effectiveTarget, item);
      if (resolved) liveItems.push(resolved);
    }
    return liveItems;
  }

  private async isTargetSessionBusy(effectiveTarget: string): Promise<boolean> {
    const targetSession = await this.options.sessions.get(effectiveTarget);
    if (
      targetSession &&
      (targetSession as { sessionId?: string }).sessionId === effectiveTarget &&
      (targetSession as { status?: string }).status === 'started'
    ) {
      if (!this.options.events) this.scheduleFlush(effectiveTarget, RETRY_BEAT_MS);
      return true;
    }
    return false;
  }

  private buildAttentionOrigin(
    liveItems: readonly { readonly item: PendingAttentionItem }[],
  ): Record<string, unknown> {
    const attention = liveItems
      .map(({ item }) => item)
      .filter((item): item is Extract<PendingAttentionItem, { kind: 'attention' }> => item.kind === 'attention');
    const stall = liveItems
      .map(({ item }) => item)
      .filter((item): item is Extract<PendingAttentionItem, { kind: 'stall' }> => item.kind === 'stall');
    const background = liveItems
      .map(({ item }) => item)
      .filter(
        (item): item is Extract<PendingAttentionItem, { kind: 'background' }> =>
          item.kind === 'background',
      );
    const toAttention = (item: Extract<PendingAttentionItem, { kind: 'attention' }>) => ({
      taskSessionId: item.input.taskSessionId,
      ...(item.input.requesterSessionId
        ? { requesterSessionId: item.input.requesterSessionId }
        : {}),
      requestId: item.input.requestId,
      waitKind: item.input.waitKind,
    });
    const toStall = (item: Extract<PendingAttentionItem, { kind: 'stall' }>) => ({
      taskSessionId: item.input.taskSessionId,
      turnId: item.input.turnId,
      kind: item.input.kind,
      stalledAtMs: item.input.stalledAtMs,
    });
    const toBackground = (item: Extract<PendingAttentionItem, { kind: 'background' }>) => ({
      taskSessionId: item.input.taskSessionId,
      activeCount: item.input.summary.activeCount,
      subagentCount: item.input.summary.subagentCount,
      managedBashCount: item.input.summary.managedBashCount,
      hasExplicitDaemon: item.input.summary.hasExplicitDaemon,
      enteredAtMs: item.input.enteredAtMs,
    });
    const origin: Record<string, unknown> = {};
    const attentionEntry = toOriginEntry(attention, toAttention);
    const stallEntry = toOriginEntry(stall, toStall);
    const backgroundEntry = toOriginEntry(background, toBackground);
    if (attentionEntry) {
      origin.assignmentAttention = attentionEntry;
    } else if (stall.length > 0) {
      // Standalone stall / self_reminder_failed wakes still classify as `attention` in harness
      // so desktop bunnyNotification fires without changing packages/harness.
      origin.assignmentAttention = toOriginEntry(stall, (item) => ({
        taskSessionId: item.input.taskSessionId,
        requestId: item.key,
        waitKind: 'stall',
      }));
    }
    if (stallEntry) origin.assignmentStall = stallEntry;
    if (backgroundEntry) origin.assignmentBackground = backgroundEntry;
    return origin;
  }

  private async deliverAttentionBatch(
    effectiveTarget: string,
    liveItems: readonly {
      readonly item: PendingAttentionItem;
      readonly title: string;
      readonly safeDetail?: string;
    }[],
  ): Promise<boolean> {
    const content = this.buildBatchContent(liveItems);
    const batchId = liveItems.map(({ item }) => item.key).join(',');
    const { producerId, keyPrefix, turnPrefix } = resolveBatchDeliveryMeta(liveItems);
    try {
      const outcome = await this.options.conversation.ingress.steer({
        sessionId: effectiveTarget,
        source: 'communication',
        producerId,
        idempotencyKey: `${keyPrefix}:${batchId}`,
        requestedTurnId: `turn_${turnPrefix}_${randomUUID()}`,
        preDelivery: {
          accept: async (admission) => {
            if (admission.mode !== 'steered') return;
            if (await this.isForeignActiveTurn(effectiveTarget, admission.turnId)) {
              throw new AttentionWakeDeferredError('foreign_turn_channel');
            }
            // Never interrupt an active coordinator Turn; wait until it settles.
            throw new AttentionWakeDeferredError('coordinator_busy');
          },
        },
        message: {
          content,
          attachments: [],
          hideUserMessage: true,
          origin: this.buildAttentionOrigin(liveItems),
        },
      });

      for (const { item } of liveItems) this.removePendingKey(effectiveTarget, item.key);
      const deliveredAt = this.now();
      this.deliveriesByTarget.set(effectiveTarget, [
        ...(this.deliveriesByTarget.get(effectiveTarget) ?? []),
        deliveredAt,
      ]);
      await this.observeCompletion(
        liveItems.map(({ item }) => item),
        outcome,
      );
      if ((this.pendingByTarget.get(effectiveTarget)?.length ?? 0) > 0) {
        this.scheduleFlush(effectiveTarget, 0);
      }
      return true;
    } catch (error) {
      return this.handleDeliveryFailure(effectiveTarget, liveItems, error);
    }
  }

  private handleDeliveryFailure(
    effectiveTarget: string,
    liveItems: readonly { readonly item: PendingAttentionItem }[],
    error: unknown,
  ): boolean {
    if (error instanceof AttentionWakeDeferredError) {
      if (!this.options.events) this.scheduleFlush(effectiveTarget, RETRY_BEAT_MS);
      return true;
    }
    for (const { item } of liveItems) {
      this.removePendingKey(effectiveTarget, item.key);
      this.wokenRequests.delete(item.key);
    }
    this.options.logger.warn(
      {
        error,
        targetSessionId: effectiveTarget,
        requestIds: liveItems.map(({ item }) => (item.kind === 'attention' ? item.input.requestId : item.key)),
      },
      'Assignment attention wake failed',
    );
    return false;
  }

  private async flushTarget(targetSessionId: string): Promise<boolean> {
    if (this.closed) return false;
    if (this.flushing.has(targetSessionId)) return true;
    const queued = this.pendingByTarget.get(targetSessionId);
    if (!queued || queued.length === 0) {
      this.pendingByTarget.delete(targetSessionId);
      return false;
    }

    this.flushing.add(targetSessionId);
    try {
      const nowMs = this.now();
      const waitMs = this.rateLimitWaitMs(targetSessionId, nowMs);
      if (waitMs > 0) {
        this.scheduleFlush(targetSessionId, waitMs);
        return true;
      }

      const { effectiveTarget, deferred } = await this.redirectPendingToCurrentRoot(
        targetSessionId,
        queued,
        nowMs,
      );
      if (deferred) return true;

      const activeBatch = [...(this.pendingByTarget.get(effectiveTarget) ?? [])];
      const liveItems = await this.collectLiveAttentionItems(effectiveTarget, activeBatch);
      if (liveItems.length === 0) return false;

      if (await this.isTargetSessionBusy(effectiveTarget)) return true;
      return await this.deliverAttentionBatch(effectiveTarget, liveItems);
    } finally {
      this.flushing.delete(targetSessionId);
    }
  }

  private carryDeliveries(fromTarget: string, toTarget: string): void {
    if (!this.deliveriesByTarget.has(toTarget)) {
      const existing = this.deliveriesByTarget.get(fromTarget);
      if (existing) this.deliveriesByTarget.set(toTarget, [...existing]);
    }
  }

  private removePendingKey(targetSessionId: string, key: string): void {
    const queue = this.pendingByTarget.get(targetSessionId);
    if (!queue) return;
    const filtered = queue.filter((entry) => entry.key !== key);
    if (filtered.length === 0) this.pendingByTarget.delete(targetSessionId);
    else this.pendingByTarget.set(targetSessionId, filtered);
  }

  private async isForeignActiveTurn(targetSessionId: string, turnId: string): Promise<boolean> {
    const turnSources = this.options.turnSources;
    if (!turnSources) return false;
    let active: TurnReplyChannel | undefined;
    try {
      active = resolveTurnReplyChannel(
        await turnSources.resolveTurnSource(targetSessionId, turnId),
      );
    } catch (error) {
      this.options.logger.warn(
        {
          error: error instanceof Error ? error.message : String(error),
          sessionId: targetSessionId,
          turnId,
        },
        'Assignment attention wake could not read running Turn source',
      );
      return false;
    }
    if (sameReplyChannel(active, undefined)) return false;
    this.options.logger.warn(
      {
        sessionId: targetSessionId,
        turnId,
        reason: 'foreign_turn_channel',
        activePlatform: active?.platform,
      },
      'Assignment attention wake held: running Turn belongs to an IM chat',
    );
    return true;
  }

  private async sanitizeDetail(
    detail: string | undefined,
    taskSessionId: string,
    targetSessionId: string,
  ): Promise<string | undefined> {
    const trimmed = detail?.trim();
    if (!trimmed) return undefined;
    const escaped = escapeAssignmentData(trimmed);
    const reviews = this.options.writeReview;
    if (!reviews?.report) return escaped;
    try {
      const byokReceiver = (await reviews.isByokSession?.(targetSessionId)) === true;
      if (byokReceiver) return escaped;
      const verdict = await reviews.report.check(trimmed);
      if (verdict.kind === 'block') return undefined;
      return escaped;
    } catch (error) {
      this.options.logger.warn(
        {
          error: error instanceof Error ? error.message : String(error),
          taskSessionId,
          targetSessionId,
        },
        'Assignment attention detail review failed; omitting raw detail text',
      );
      return undefined;
    }
  }

  /**
   * Observes a task's latest projected status and debounces active wake when the task enters
   * `background_only` (LLM stream finished while tracked background tasks are still running).
   */
  observeTaskStatus(status: AssignmentStatus): void {
    const taskSessionId = status.session.sessionId;
    const summary = this.closed ? undefined : activeBackgroundOnlySummary(status);
    if (!summary) {
      this.cancelBackgroundOnly(taskSessionId, { resetNotified: true });
      return;
    }
    if (this.backgroundNotifiedByTask.has(taskSessionId)) return;
    const existing = this.backgroundDebounceByTask.get(taskSessionId);
    if (existing) {
      existing.summary = summary;
      return;
    }
    const enteredAtMs = status.phaseDetail?.enteredAtMs ?? this.now();
    const delayMs = this.options.backgroundDebounceMs ?? BACKGROUND_ONLY_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      const current = this.backgroundDebounceByTask.get(taskSessionId);
      if (!current || current.timer !== timer) return;
      this.backgroundDebounceByTask.delete(taskSessionId);
      settleInBackground(
        this.notifyBackgroundOnly({
          taskSessionId,
          summary: current.summary,
          enteredAtMs: current.enteredAtMs,
        }),
      );
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.backgroundDebounceByTask.set(taskSessionId, { timer, summary, enteredAtMs });
  }

  /** Cancels any pending 5s debounce timer or queued background_only wake for a task. */
  cancelBackgroundOnly(taskSessionId: string, opts?: { readonly resetNotified?: boolean }): void {
    const pending = this.backgroundDebounceByTask.get(taskSessionId);
    if (pending) {
      clearTimeout(pending.timer);
      this.backgroundDebounceByTask.delete(taskSessionId);
    }
    if (opts?.resetNotified !== false && this.backgroundNotifiedByTask.delete(taskSessionId)) {
      this.backgroundEpisodeByTask.set(
        taskSessionId,
        (this.backgroundEpisodeByTask.get(taskSessionId) ?? 0) + 1,
      );
    }
    for (const [targetSessionId, queue] of [...this.pendingByTarget.entries()]) {
      const filtered = queue.filter(
        (entry) => !(entry.kind === 'background' && entry.input.taskSessionId === taskSessionId),
      );
      if (filtered.length === 0) this.pendingByTarget.delete(targetSessionId);
      else if (filtered.length !== queue.length) this.pendingByTarget.set(targetSessionId, filtered);
    }
  }

  /** Cancels any queued live stall wake for a task once output resumes, keeping independent events. */
  cancelStall(taskSessionId: string): void {
    for (const [targetSessionId, queue] of [...this.pendingByTarget.entries()]) {
      const filtered = queue.filter(
        (entry) =>
          !(
            entry.kind === 'stall' &&
            entry.input.taskSessionId === taskSessionId &&
            entry.input.kind !== 'self_reminder_failed'
          ),
      );
      if (filtered.length === 0) this.pendingByTarget.delete(targetSessionId);
      else if (filtered.length !== queue.length) this.pendingByTarget.set(targetSessionId, filtered);
    }
  }

  private async resolveBackgroundWakeCandidate(input: TaskBackgroundWakeInput): Promise<
    | {
        readonly assignment: SessionAssignment;
        readonly targetSessionId: string;
        readonly liveSummary: BackgroundWorkSummary;
      }
    | undefined
  > {
    if (this.closed || this.backgroundNotifiedByTask.has(input.taskSessionId)) return undefined;
    const assignment = await this.options.tasks.get(input.taskSessionId);
    if (!isAssignedByBunny(assignment) || assignment.completion) return undefined;
    const taskSession = await this.options.sessions.get(input.taskSessionId);
    if (!isLiveTaskSession(taskSession)) return undefined;
    const liveSummary = await this.resolveLiveBackgroundSummary(taskSession, input.summary);
    if (!liveSummary) return undefined;
    const targetSessionId = await this.resolveTargetSessionId(assignment);
    if (!targetSessionId || targetSessionId === input.taskSessionId) return undefined;
    return { assignment, targetSessionId, liveSummary };
  }

  async notifyBackgroundOnly(input: TaskBackgroundWakeInput): Promise<boolean> {
    const candidate = await this.resolveBackgroundWakeCandidate(input);
    if (!candidate) return false;
    const episode = this.backgroundEpisodeByTask.get(input.taskSessionId) ?? 0;
    const key = `background:${input.taskSessionId}:${input.enteredAtMs}:${episode}`;
    if (this.wokenRequests.has(key)) return false;
    this.remember(key);
    this.backgroundNotifiedByTask.add(input.taskSessionId);
    this.enqueueItem(candidate.targetSessionId, {
      kind: 'background',
      key,
      input: { ...input, summary: candidate.liveSummary },
      assignerAgentName: candidate.assignment.assignerAgentName,
      assignerSessionId: candidate.assignment.assignerSessionId,
      assignerWasRoot: candidate.assignment.assignerWasRoot === true,
    });
    return this.dispatchOrScheduleTarget(candidate.targetSessionId);
  }

  private dispatchOrScheduleTarget(targetSessionId: string): Promise<boolean> | boolean {
    const coalesceMs = this.options.coalesceMs ?? 0;
    if (coalesceMs > 0) {
      this.scheduleFlush(targetSessionId, coalesceMs);
      return true;
    }
    return this.flushTarget(targetSessionId);
  }

  async notifyStalled(input: TaskStallWakeInput): Promise<boolean> {
    if (this.closed) return false;
    const key = `stall:${input.taskSessionId}:${input.turnId}:${input.stalledAtMs}`;
    if (this.wokenRequests.has(key)) return false;
    const assignment = await this.options.tasks.get(input.taskSessionId);
    if (!isAssignedByBunny(assignment) || assignment.completion) return false;
    const targetSessionId = await this.resolveTargetSessionId(assignment);
    if (!targetSessionId || targetSessionId === input.taskSessionId) return false;
    const taskSession = await this.options.sessions.get(input.taskSessionId);
    if (isStoppedSession(taskSession)) return false;

    this.remember(key);
    this.enqueueItem(targetSessionId, {
      kind: 'stall',
      key,
      input,
      assignerAgentName: assignment.assignerAgentName,
      assignerSessionId: assignment.assignerSessionId,
      assignerWasRoot: assignment.assignerWasRoot === true,
    });

    const coalesceMs = this.options.coalesceMs ?? 0;
    if (coalesceMs > 0) {
      this.scheduleFlush(targetSessionId, coalesceMs);
      return true;
    }
    return this.flushTarget(targetSessionId);
  }

  private buildBatchContent(
    items: readonly {
      readonly item: PendingAttentionItem;
      readonly title: string;
      readonly safeDetail?: string;
    }[],
  ): string {
    return items
      .map(({ item, title, safeDetail }) => {
        const link = formatBunnyLink({ kind: 'task', id: item.input.taskSessionId });
        if (item.kind === 'background') {
          const detailText =
            safeDetail ??
            formatBackgroundWorkCounts(item.input.summary) ??
            `${item.input.summary.activeCount} 个后台任务`;
          return [
            `<task-background task_session_id="${escapeAssignmentData(item.input.taskSessionId)}" active_count="${item.input.summary.activeCount}">`,
            `任务「${title}」（${link}）的对话流已结束，但仍有后台任务在继续运行（属于正常后台运行中的进展同步，既未完成结案，也非卡死或等待人工审批）。`,
            `当前在跑后台任务：${detailText}`,
            '请通过 send_to_user 简短告知用户当前正在等待哪些具体后台任务；不要提前结案，不要误判为审批或停滞，也不要向任务发消息催促或打断后台执行。',
            '</task-background>',
          ].join('\n');
        }
        if (item.kind === 'stall') {
          const reasonLine = safeDetail ? `\n停滞原因：${safeDetail}` : '';
          return [
            `<task-stalled task_session_id="${escapeAssignmentData(item.input.taskSessionId)}" kind="${item.input.kind}">`,
            `任务「${title}」（${link}）已进入停滞或异常等待状态。${reasonLine}`,
            '请核查该任务是否卡死、需要人工介入或停止重派，并通过 send_to_user 向用户同步进展。',
            '</task-stalled>',
          ].join('\n');
        }
        const { input } = item;
        const actionText = describeAttentionAction(input);
        const detailLine = safeDetail ? `\n待处理内容：${safeDetail}` : '';
        const isSubagent = Boolean(
          input.requesterSessionId && input.requesterSessionId !== input.taskSessionId,
        );
        const requesterAttr = isSubagent
          ? ` requester_session_id="${escapeAssignmentData(input.requesterSessionId!)}"`
          : '';
        const subjectText = isSubagent
          ? `任务「${title}」（${link}）的子代理`
          : `任务「${title}」（${link}）`;
        return [
          `<task-attention task_session_id="${escapeAssignmentData(input.taskSessionId)}"${requesterAttr} wait_kind="${input.waitKind}">`,
          `${subjectText}已进入「等你处理」（${actionText}）。${detailLine}`,
          '请通过 send_to_user 简短提醒用户前往该任务链接处理，不要替用户批准或作答。',
          '</task-attention>',
        ].join('\n');
      })
      .join('\n\n');
  }

  private extractCompletionPromise(outcome: unknown): Promise<unknown> | undefined {
    if (!outcome || typeof outcome !== 'object' || !('completion' in outcome)) return undefined;
    return (outcome as { completion?: Promise<unknown> }).completion;
  }

  private isFailedTurnResult(result: unknown): result is { readonly status: string } {
    return (
      Boolean(result) &&
      typeof result === 'object' &&
      'status' in (result as object) &&
      (result as { status?: unknown }).status === 'failed'
    );
  }

  private releaseWakeItems(items: readonly PendingAttentionItem[]): void {
    for (const item of items) {
      this.wokenRequests.delete(item.key);
      if (item.kind === 'background') {
        this.backgroundNotifiedByTask.delete(item.input.taskSessionId);
      }
    }
  }

  private async observeCompletion(
    items: readonly PendingAttentionItem[],
    outcome: unknown,
  ): Promise<void> {
    const completion = this.extractCompletionPromise(outcome);
    if (completion === undefined) return;
    try {
      const result = await completion;
      if (this.isFailedTurnResult(result)) {
        this.releaseWakeItems(items);
        this.options.logger.warn(
          {
            requestIds: items.map((item) => (item.kind === 'attention' ? item.input.requestId : item.key)),
            status: result.status,
          },
          'Assignment attention wake turn failed',
        );
      }
    } catch (error: unknown) {
      this.releaseWakeItems(items);
      this.options.logger.warn(
        { error, requestIds: items.map((item) => (item.kind === 'attention' ? item.input.requestId : item.key)) },
        'Assignment attention wake completion rejected',
      );
    }
  }

  private remember(key: string): void {
    this.wokenRequests.add(key);
    if (this.wokenRequests.size > MAX_REMEMBERED_REQUESTS) {
      const oldest = this.wokenRequests.values().next().value;
      if (oldest !== undefined) this.wokenRequests.delete(oldest);
    }
  }
}

function toOriginEntry<T, R extends Record<string, unknown>>(
  items: readonly T[],
  map: (item: T) => R,
): Record<string, unknown> | undefined {
  if (items.length === 0) return undefined;
  const first = map(items[0]!);
  return items.length === 1 ? first : { ...first, items: items.map(map) };
}

function describeAttentionAction(input: TaskAttentionWakeInput): string {
  if (input.waitKind === 'approval') return '等待你批准工具权限';
  if (input.browserHandoffId) return '等待你在浏览器中完成接管操作';
  return '等待你回答问题';
}

function isLiveTaskSession(
  taskSession: Parameters<AssignmentOptions['facts']['status']>[0] | undefined,
): taskSession is Parameters<AssignmentOptions['facts']['status']>[0] {
  return Boolean(
    taskSession &&
      (taskSession as { archived?: boolean }).archived !== true &&
      !isStoppedSession(taskSession),
  );
}

function activeBackgroundOnlySummary(status: AssignmentStatus): BackgroundWorkSummary | undefined {
  const summary = status.phaseDetail?.background;
  if (!isAssignedByBunny(status.assignment) || status.assignment.completion) return undefined;
  if (status.state !== 'running' || status.stalled || status.executionPhase !== 'background_only') {
    return undefined;
  }
  return summary && summary.activeCount > 0 ? summary : undefined;
}

function resolveBatchDeliveryMeta(
  liveItems: readonly { readonly item: PendingAttentionItem }[],
): { readonly producerId: string; readonly keyPrefix: string; readonly turnPrefix: string } {
  if (liveItems.every(({ item }) => item.kind === 'stall')) {
    return {
      producerId: 'assignment-stall-wake',
      keyPrefix: 'assignment-stall',
      turnPrefix: 'assignment_stall',
    };
  }
  if (liveItems.every(({ item }) => item.kind === 'background')) {
    return {
      producerId: 'assignment-background-wake',
      keyPrefix: 'assignment-background',
      turnPrefix: 'assignment_background',
    };
  }
  return {
    producerId: 'assignment-attention-wake',
    keyPrefix: 'assignment-attention',
    turnPrefix: 'assignment_attention',
  };
}
