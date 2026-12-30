import os from 'node:os';
import path from 'node:path';
import { logger } from '../../infra/logging/logger.js';
import { findProtectedDestinationDenial } from './protected-roots/runtime-state.js';
import type { LocalPermissionRuleStore } from './rules/rules.js';
import type { GlobalEventInput } from '@mavis/shared/global-events';
import type {
  LocalPermissionDecision,
  LocalPermissionRequest,
  LocalPermissionRequestWaiter,
  ChannelPermissionOutboundPort,
} from './request-contracts.js';
import { localPermissionRuleToolName } from './host-rules.js';
import { permissionReason, serializePermissionRequest } from './request-contracts.js';
import { makeId } from '../../infra/transport/host-http.js';
import {
  emitAskReplyMetric,
  emitAskShownMetric,
  emitAskWaitMetric,
  type AskMetricLabels,
} from './approval/permission-metrics.js';
import {
  findPendingLocalPermissionRequest,
  type LocalPermissionRequestInput,
} from './approval/permission-request-helpers.js';
import type { MetricsClient } from '../../infra/logging/metrics.js';
import { runUserInput, type UserInputInbox } from '../session-system/index.js';

export interface LocalPermissionApprovalServiceDeps {
  agentName: string;
  nowMs: () => number;
  permissionRules: LocalPermissionRuleStore;
  publishGlobalEvent: (event: GlobalEventInput) => void;
  channelPermissionOutbound?: ChannelPermissionOutboundPort;
  metricsClient?: MetricsClient;
  /**
   * Fallback for an ask that carries no decision mode; read at each ask so a
   * mode switch after startup labels later cards correctly.
   */
  permissionModeGetter?: () => string;
  /**
   * Where a coordinator's main conversation takes the user's decision before this service settles
   * it (event-driven spec 5.1). Read at each submission; absent, every decision takes the path it
   * always took.
   */
  userInputInbox?: () => UserInputInbox | undefined;
  resolveRequestAttribution?: (
    sessionId: string,
  ) => { readonly taskSessionId?: string; readonly bunnyMainSessionId?: string } | undefined;
}

export interface LocalPermissionApprovalHandle {
  requestId: string;
  promise: Promise<LocalPermissionDecision>;
}

/**
 * Owns the local permission ask lifecycle. Policy/checker code decides that an
 * ask is needed; this service only registers, exposes, replies to, aborts and
 * persists the resulting approval. HTTP, DesktopService and channel adapters
 * should not manipulate pending records directly.
 */
type PermissionRequestLifecycle = 'pending' | 'settling';

export class LocalPermissionApprovalService {
  private readonly pendingPermissionRequests = new Map<string, LocalPermissionRequest>();
  private readonly requestStates = new Map<string, PermissionRequestLifecycle>();
  private readonly pendingReplyOwners = new Map<string, symbol>();
  private readonly origins = new Map<string, LocalPermissionRequestInput['origin']>();
  /**
   * Metrics-only Session kind and asking layer per pending request, supplied
   * by the caller at begin. The shown, reply and wait metrics all read this one
   * entry, so one card never carries two kinds or sources; a missing label
   * reports `unknown`.
   */
  private readonly askLabels = new Map<string, AskMetricLabels>();
  /** Exact per-session user approvals granted via card click (`allowOnce` or `allowAlways`). */
  private readonly sessionUserApprovals = new Map<string, Set<string>>();

  constructor(private readonly deps: LocalPermissionApprovalServiceDeps) {}

  hasSessionUserApproval(sessionId: string, toolName: string, target: string): boolean {
    const approved = this.sessionUserApprovals.get(sessionId);
    if (!approved) return false;
    return approved.has(`${toolName}:${target}`) || approved.has(`fs:${target}`);
  }

  private recordSessionUserApprovals(
    record: LocalPermissionRequest,
    decision: LocalPermissionDecision,
  ): void {
    if ((decision !== 'allowOnce' && decision !== 'allowAlways') || !record.sessionId) return;
    const bucket = this.ensureSessionApprovalBucket(record.sessionId);
    const ruleTool = localPermissionRuleToolName(record.toolName);
    for (const [idx, item] of record.ruleContents.entries()) {
      const trimmed = readApprovedPathPattern(record, idx, item);
      if (!trimmed) continue;
      bucket.add(`${record.toolName}:${trimmed}`);
      bucket.add(`${ruleTool}:${trimmed}`);
    }
  }

  private ensureSessionApprovalBucket(sessionId: string): Set<string> {
    const existing = this.sessionUserApprovals.get(sessionId);
    if (existing) return existing;
    if (this.sessionUserApprovals.size >= 256) {
      const oldest = this.sessionUserApprovals.keys().next().value;
      if (oldest !== undefined) this.sessionUserApprovals.delete(oldest);
    }
    const created = new Set<string>();
    this.sessionUserApprovals.set(sessionId, created);
    return created;
  }

  begin(input: LocalPermissionRequestInput, signal?: AbortSignal): LocalPermissionApprovalHandle {
    const existing = findPendingLocalPermissionRequest(this.pendingPermissionRequests, input);
    if (existing) {
      logger.info(
        {
          request_id: existing.requestId,
          session_id: input.sessionId,
          lifecycle: 'deduped',
          pending_count: this.pendingPermissionRequests.size,
        },
        'permission.lifecycle',
      );
      return { requestId: existing.requestId, promise: this.attachWaiter(existing, signal) };
    }

    const requestId = makeId('perm');
    const attribution = this.resolveAttribution(input.sessionId, input);
    const record: LocalPermissionRequest = {
      requestId,
      ...askFields(input),
      sessionId: input.sessionId,
      turnId: input.turnId,
      agentName: input.agentName || this.deps.agentName,
      toolName: input.toolName,
      ruleContents: [...input.ruleContents],
      toolDescription: input.toolDescription ?? input.toolName,
      ...ptcRequestFields(input),
      reason: input.reason,
      createdAt: this.deps.nowMs(),
      ...attribution,
      waiters: new Set<LocalPermissionRequestWaiter>(),
      resolve: (decision) => {
        if (this.claim(record)) this.settle(record, decision);
      },
      cleanup: () => {
        for (const waiter of [...record.waiters]) waiter.detach();
      },
    };
    this.pendingPermissionRequests.set(requestId, record);
    this.requestStates.set(requestId, 'pending');
    this.origins.set(requestId, input.origin);
    this.askLabels.set(requestId, askMetricLabels(input));
    const promise = this.attachWaiter(record, signal);

    // An already-aborted signal removes the record before this point.
    if (this.pendingPermissionRequests.has(requestId)) {
      this.announce(record, input.permissionMode);
    }
    logger.info(
      {
        request_id: requestId,
        session_id: record.sessionId,
        lifecycle: 'created',
        pending_count: this.pendingPermissionRequests.size,
        waiter_count: record.waiters.size,
        origin: input.origin?.platform ?? 'local',
      },
      'permission.lifecycle',
    );
    return { requestId, promise };
  }

  listPending(): ReturnType<typeof serializePermissionRequest>[] {
    return [...this.pendingPermissionRequests.values()].map((record) =>
      serializePermissionRequest({
        ...record,
        ...this.resolveAttribution(record.sessionId, record),
      }),
    );
  }

  private resolveAttribution(
    sessionId: string,
    existing: { readonly taskSessionId?: string; readonly bunnyMainSessionId?: string },
  ): { taskSessionId?: string; bunnyMainSessionId?: string } {
    const resolved = this.deps.resolveRequestAttribution?.(sessionId);
    const taskSessionId = existing.taskSessionId ?? resolved?.taskSessionId;
    const bunnyMainSessionId = resolved?.bunnyMainSessionId ?? existing.bunnyMainSessionId;
    return {
      ...(taskSessionId ? { taskSessionId } : {}),
      ...(bunnyMainSessionId ? { bunnyMainSessionId } : {}),
    };
  }

  /**
   * Settles the user's decision on every request it names. One submission may name several
   * requests (event-driven spec 2.5, 5.1): each request of a coordinator's main conversation is
   * written to its inbox, whose Worker then settles the whole submission once; the answer to the
   * caller stays exactly what it was. Without such a request it is settled in this same tick.
   */
  async reply(
    requestIds: readonly string[],
    decision: LocalPermissionDecision,
    fromRemoteControl = false,
  ): Promise<{ processed: string[]; skipped: string[] }> {
    const replyToken = Symbol('permission-reply');
    const ownedIds: string[] = [];
    const submissions = requestIds.flatMap((requestId) => {
      const record = this.pendingPermissionRequests.get(requestId);
      if (
        !record ||
        this.requestStates.get(requestId) !== 'pending' ||
        this.pendingReplyOwners.has(requestId)
      ) {
        return [];
      }
      this.pendingReplyOwners.set(requestId, replyToken);
      ownedIds.push(requestId);
      return [
        {
          kind: 'approval_result' as const,
          targetSessionId: record.sessionId,
          dedupeKey: `approval_result:${requestId}`,
          // The submission as made: every request it names and the decision (spec 2.4, 2.5).
          payload: { requestIds: [...requestIds], decision },
        },
      ];
    });
    try {
      return await runUserInput(this.deps.userInputInbox?.(), submissions, () =>
        this.settleReply(requestIds, decision, replyToken, fromRemoteControl),
      );
    } finally {
      for (const requestId of ownedIds) {
        if (this.pendingReplyOwners.get(requestId) === replyToken) {
          this.pendingReplyOwners.delete(requestId);
        }
      }
    }
  }

  private async settleReply(
    requestIds: readonly string[],
    decision: LocalPermissionDecision,
    replyToken: symbol,
    fromRemoteControl: boolean,
  ): Promise<{ processed: string[]; skipped: string[] }> {
    const processed: string[] = [];
    const skipped: string[] = [];
    for (const requestId of requestIds) {
      const record = this.pendingPermissionRequests.get(requestId);
      const ownsReply = this.pendingReplyOwners.get(requestId) === replyToken;
      if (!ownsReply || !record || !this.claim(record)) {
        skipped.push(requestId);
        logger.info(
          {
            request_id: requestId,
            session_id: record?.sessionId ?? 'unknown',
            decision,
            result: 'skipped',
          },
          'permission.skipped',
        );
        continue;
      }
      try {
        // A phone session approval without a concrete rule covers this request only.
        if (shouldRememberReply(record, decision, fromRemoteControl)) {
          await this.persistReplyRules(record, decision);
          this.recordSessionUserApprovals(record, decision);
        }
        emitAskReplyMetric(this.deps.metricsClient, decision, this.labelsOf(requestId));
        if (record.announced) this.emitWait(record, 'replied');
        this.settle(record, decision);
        processed.push(requestId);
        logger.info(
          {
            request_id: requestId,
            session_id: record.sessionId,
            tool_name: record.toolName,
            decision,
            decision_source: 'user_reply',
            result: 'processed',
          },
          'permission.processed',
        );
      } catch (error) {
        logger.error(
          {
            request_id: requestId,
            session_id: record.sessionId,
            lifecycle: 'persistence_failed',
            error: error instanceof Error ? error.message : String(error),
          },
          'permission.lifecycle',
        );
        this.settle(record, 'deny');
      }
    }
    return { processed, skipped };
  }

  private async persistReplyRules(
    record: LocalPermissionRequest,
    decision: LocalPermissionDecision,
  ): Promise<void> {
    let ruleContents = record.ruleContents;
    if (ruleContents.length === 0 && record.persistWholeToolRuleOnReply) ruleContents = ['*'];
    if (ruleContents.length === 0) return;
    const global = decision === 'allowAlways';
    const persistenceSource = global ? 'global' : 'session';
    const fields = {
      request_id: record.requestId,
      session_id: record.sessionId,
      source: persistenceSource,
      rule_count: ruleContents.length,
    };
    logger.info({ ...fields, lifecycle: 'rule_persist_start' }, 'permission.lifecycle');
    await this.deps.permissionRules.applyUpdate({
      type: 'addRules',
      source: persistenceSource,
      destination: global ? 'global' : record.sessionId,
      behavior: decision === 'deny' ? 'deny' : 'allow',
      rules: ruleContents.map((ruleContent, index) => ({
        tool_name:
          decision === 'deny' ? record.toolName : localPermissionRuleToolName(record.toolName),
        ...(record.ruleMatchers?.[index]
          ? { matcher: record.ruleMatchers[index] }
          : { rule_content: ruleContent }),
      })),
    });
    if (
      global &&
      record.sessionId &&
      shouldMirrorProtectedAllowAlwaysToSession(record, this.labelsOf(record.requestId))
    ) {
      await this.deps.permissionRules.applyUpdate({
        type: 'addRules',
        source: 'session',
        destination: record.sessionId,
        behavior: 'allow',
        rules: ruleContents.map((ruleContent, index) => ({
          tool_name: localPermissionRuleToolName(record.toolName),
          ...(record.ruleMatchers?.[index]
            ? { matcher: record.ruleMatchers[index] }
            : { rule_content: ruleContent }),
        })),
      });
    }
    logger.info({ ...fields, lifecycle: 'rule_persisted' }, 'permission.lifecycle');
  }

  dismiss(requestId: string): boolean {
    const record = this.pendingPermissionRequests.get(requestId);
    if (!record || !this.claim(record)) {
      logger.info({ request_id: requestId, lifecycle: 'dismiss_skipped' }, 'permission.lifecycle');
      return false;
    }
    record.cleanup();
    if (record.announced) this.emitWait(record, 'abandoned');
    logger.info(
      { request_id: requestId, session_id: record.sessionId, lifecycle: 'dismissed' },
      'permission.lifecycle',
    );
    this.settle(record, 'deny');
    return true;
  }

  deleteSession(sessionId: string): void {
    this.abortSession(sessionId);
    this.sessionUserApprovals.delete(sessionId);
  }

  abortSession(sessionId: string): void {
    let abortedCount = 0;
    for (const record of [...this.pendingPermissionRequests.values()]) {
      if (record.sessionId !== sessionId || !this.claim(record)) continue;
      abortedCount += 1;
      record.cleanup();
      if (record.announced) this.emitWait(record, 'abandoned');
      this.settle(record, 'deny');
    }
    logger.info(
      { session_id: sessionId, lifecycle: 'session_aborted', aborted_count: abortedCount },
      'permission.lifecycle',
    );
  }

  private emitWait(record: LocalPermissionRequest, outcome: 'replied' | 'abandoned'): void {
    emitAskWaitMetric(this.deps.metricsClient, {
      waitMs: this.deps.nowMs() - record.createdAt,
      toolName: record.toolName,
      outcome,
      labels: this.labelsOf(record.requestId),
    });
  }

  private labelsOf(requestId: string): AskMetricLabels {
    return this.askLabels.get(requestId) ?? {};
  }

  private announce(record: LocalPermissionRequest, permissionMode: string | undefined): void {
    record.announced = true;
    const mode = permissionMode ?? this.deps.permissionModeGetter?.() ?? 'default';
    logger.info(
      {
        request_id: record.requestId,
        session_id: record.sessionId,
        tool_name: record.toolName,
        decision: 'ask',
        rule_count: record.ruleContents.length,
      },
      'permission.ask',
    );
    this.deps.publishGlobalEvent({
      type: 'permission.ask',
      payload: serializePermissionRequest(record),
    });
    emitAskShownMetric(this.deps.metricsClient, {
      mode,
      toolName: record.toolName,
      labels: this.labelsOf(record.requestId),
    });
    const outbound = this.deps.channelPermissionOutbound;
    const origin = this.origins.get(record.requestId);
    if (outbound) {
      logger.info(
        {
          request_id: record.requestId,
          session_id: record.sessionId,
          lifecycle: 'channel_dispatch',
        },
        'permission.lifecycle',
      );
      // Fire-and-forget so the ask never waits on IM delivery, but a rejected
      // dispatch must still be observed: otherwise it surfaces as an unhandled
      // rejection and the missing IM card leaves no trace in this lifecycle.
      const dispatch = async (): Promise<void> => {
        await this.dispatchPermissionAsk(record, origin, outbound);
      };
      queueMicrotask(dispatch as () => void);
    }
  }

  private async dispatchPermissionAsk(
    record: LocalPermissionRequest,
    origin: LocalPermissionRequestInput['origin'],
    outbound: ChannelPermissionOutboundPort,
  ): Promise<void> {
    try {
      await outbound.onPermissionAsk({
        isPending: () => this.pendingPermissionRequests.has(record.requestId),
        requestId: record.requestId,
        sessionId: record.sessionId,
        agentName: record.agentName,
        turnId: record.turnId,
        ...(origin ? { origin } : {}),
        request: {
          requestId: record.requestId,
          sessionId: record.sessionId,
          agentName: record.agentName,
          toolName: record.toolName,
          ...channelToolDescription(record),
          ...(record.toolInput ? { toolInput: record.toolInput } : {}),
          reason: permissionReason(record),
          ruleContents: record.ruleContents,
          createdAt: record.createdAt,
        },
      });
    } catch (error: unknown) {
      logger.warn(
        {
          request_id: record.requestId,
          session_id: record.sessionId,
          lifecycle: 'channel_dispatch_failed',
          error: error instanceof Error ? error.message : String(error),
        },
        'permission.lifecycle',
      );
    }
  }

  private claim(record: LocalPermissionRequest): boolean {
    if (this.requestStates.get(record.requestId) !== 'pending') return false;
    this.requestStates.set(record.requestId, 'settling');
    return true;
  }

  private settle(record: LocalPermissionRequest, decision: LocalPermissionDecision): void {
    if (this.requestStates.get(record.requestId) !== 'settling') return;
    this.requestStates.delete(record.requestId);
    this.pendingPermissionRequests.delete(record.requestId);
    this.origins.delete(record.requestId);
    this.askLabels.delete(record.requestId);
    for (const waiter of [...record.waiters]) waiter.settle(decision);
    logger.info(
      { request_id: record.requestId, session_id: record.sessionId, decision },
      'permission.resolved',
    );
    this.deps.publishGlobalEvent({
      type: 'permission.resolved',
      payload: { requestId: record.requestId, sessionId: record.sessionId, decision },
    });
    try {
      this.deps.channelPermissionOutbound?.onPermissionResolved?.(record.requestId);
    } catch (error) {
      logger.warn({ requestId: record.requestId, error }, 'Channel permission cleanup failed');
    }
  }

  private attachWaiter(
    record: LocalPermissionRequest,
    signal?: AbortSignal,
  ): Promise<LocalPermissionDecision> {
    return new Promise((resolve) => {
      let settled = false;
      const detach = () => signal?.removeEventListener('abort', onAbort);
      const waiter: LocalPermissionRequestWaiter = {
        settle: (decision) => {
          if (settled) return;
          settled = true;
          detach();
          record.waiters.delete(waiter);
          resolve(decision);
        },
        detach,
      };
      const onAbort = () => {
        waiter.settle('deny');
        if (record.waiters.size === 0 && this.pendingPermissionRequests.has(record.requestId)) {
          if (record.announced) this.emitWait(record, 'abandoned');
          record.resolve('deny');
        }
      };
      record.waiters.add(waiter);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

function shouldRememberReply(
  record: LocalPermissionRequest,
  decision: LocalPermissionDecision,
  fromRemoteControl: boolean,
): boolean {
  if (!fromRemoteControl || decision !== 'allowOnce') return true;
  if (!record.sessionId.trim() || !record.toolName.trim() || !record.ruleContents.length)
    return false;
  return record.ruleContents.every((content, index) => {
    const matcher = record.ruleMatchers?.[index];
    if (matcher?.kind === 'tool') return false;
    const pattern = (matcher?.pattern ?? content).trim();
    return pattern.length > 0 && pattern !== '*';
  });
}

function readApprovedPathPattern(
  record: LocalPermissionRequest,
  index: number,
  fallback: string,
): string | undefined {
  const matcher = record.ruleMatchers?.[index];
  const raw = matcher?.kind === 'path' ? matcher.pattern : fallback;
  const trimmed = raw?.trim();
  return trimmed && trimmed !== '*' ? trimmed : undefined;
}

function shouldMirrorProtectedAllowAlwaysToSession(
  record: LocalPermissionRequest,
  labels: AskMetricLabels,
): boolean {
  return (
    hasExactProtectedPathMatcher(record) || hasExactProtectedBashCommandMatcher(record, labels)
  );
}

function hasExactProtectedBashCommandMatcher(
  record: LocalPermissionRequest,
  labels: AskMetricLabels,
): boolean {
  if (record.toolName !== 'bash' || labels.source !== 'local_policy') return false;
  if (record.ruleContents.length === 0) return false;
  return record.ruleContents.every((content, idx) => {
    const matcher = record.ruleMatchers?.[idx];
    if (matcher && matcher.kind !== 'command') return false;
    const pattern = (matcher?.kind === 'command' ? matcher.pattern : content).trim();
    return Boolean(pattern) && pattern !== '*' && !pattern.endsWith('*');
  });
}

function hasExactProtectedPathMatcher(record: LocalPermissionRequest): boolean {
  const homeRoot = path.join(os.homedir(), '.minimax');
  for (const [idx, item] of record.ruleContents.entries()) {
    const pattern = readApprovedPathPattern(record, idx, item);
    if (!pattern || /[*?]/.test(pattern)) continue;
    const matcher = record.ruleMatchers?.[idx];
    const isPathRule = matcher?.kind === 'path' || path.isAbsolute(pattern);
    if (!isPathRule) continue;
    const inferredRoot = inferProtectedDataRoot(pattern) ?? homeRoot;
    const hitsAskRoot = Boolean(
      findProtectedDestinationDenial(inferredRoot, pattern, undefined, {
        allowProtectedAsk: false,
      }),
    );
    if (hitsAskRoot) return true;
  }
  return false;
}

function inferProtectedDataRoot(exactPath: string): string | undefined {
  const resolved = path.resolve(exactPath);
  const base = path.basename(resolved).toLowerCase();
  if (base === 'permission.json' || base.startsWith('permission.json.')) {
    const parent = path.dirname(resolved);
    const grand = path.basename(path.dirname(parent)).toLowerCase();
    if (grand === 'agents' || grand === 'sessions') return path.dirname(path.dirname(parent));
    return parent;
  }
  const normalized = resolved.replaceAll('\\', '/');
  for (const marker of [
    '/internal/prompts/',
    '/auth/',
    '/cli-auth/',
    '/mcp-oauth/',
    '/credentials/',
  ]) {
    const idx = normalized.toLowerCase().indexOf(marker);
    if (idx > 0) return resolved.slice(0, idx);
  }
  if (
    base === 'local-runtime.auth.json' ||
    base === 'codex-auth.json' ||
    base.endsWith('.auth.json')
  ) {
    return path.dirname(resolved);
  }
  return undefined;
}

function cloneRuleMatcher<T extends NonNullable<LocalPermissionRequest['ruleMatchers']>[number]>(
  matcher: T,
): T {
  return {
    ...matcher,
    ...(matcher.kind === 'path' && matcher.actions ? { actions: [...matcher.actions] } : {}),
  } as T;
}

function askMetricLabels(input: LocalPermissionRequestInput): AskMetricLabels {
  return {
    ...(input.sessionKind ? { sessionKind: input.sessionKind } : {}),
    ...(input.askSource ? { source: input.askSource } : {}),
  };
}

/** Optional fields of an ask, present only when the caller supplied them. */
function askFields(
  input: LocalPermissionRequestInput,
): Pick<
  LocalPermissionRequest,
  'requester' | 'ruleMatchers' | 'persistWholeToolRuleOnReply' | 'toolInput'
> {
  return {
    ...(input.requester !== undefined ? { requester: input.requester } : {}),
    ...(input.ruleMatchers ? { ruleMatchers: input.ruleMatchers.map(cloneRuleMatcher) } : {}),
    ...(input.persistWholeToolRuleOnReply
      ? { persistWholeToolRuleOnReply: input.persistWholeToolRuleOnReply }
      : {}),
    ...(input.toolInput ? { toolInput: input.toolInput } : {}),
  };
}

/** Fields present only when the ask comes from a trusted PTC child call. */
function ptcRequestFields(
  input: LocalPermissionRequestInput,
): Pick<LocalPermissionRequest, 'parentToolCallId' | 'parentToolDescription' | 'stopPtcOnDeny'> {
  return {
    ...(input.parentToolCallId ? { parentToolCallId: input.parentToolCallId } : {}),
    ...(input.parentToolDescription ? { parentToolDescription: input.parentToolDescription } : {}),
    ...(input.stopPtcOnDeny ? { stopPtcOnDeny: true } : {}),
  };
}

/** A PTC child ask names its run_code program on the channel card. */
function channelToolDescription(record: LocalPermissionRequest): { toolDescription?: string } {
  if (record.parentToolDescription) {
    return { toolDescription: `PTC: ${record.parentToolDescription}` };
  }
  return record.toolDescription ? { toolDescription: record.toolDescription } : {};
}
