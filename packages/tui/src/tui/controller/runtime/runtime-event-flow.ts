import type {
  TuiActiveRunControlPort,
  TuiInspectionPort,
  TuiQueuePort,
  TuiQueuedMessage,
  TuiRuntimeEvent,
  TuiRuntimeEventPort,
  TuiSessionTurnPort,
} from '../../../runtime/port.js';
import type { TuiStreamEvent } from '../../../runtime/stream-events.js';
import type { ExecResultError } from '../../../application/exec-result.js';
import { writeTuiAutomationDiagnostic } from '../../../application/automation-diagnostics.js';
import type {
  TuiQueueUpdatedEvent,
  TuiSessionCatalogEvent,
  TuiSessionLifecycleEvent,
  TuiLlmRetryEvent,
} from '../../../types/runtime-events.js';
import type { TuiRunProjection } from '../../state/run-projection.js';
import { selectActiveSessionView } from '../../state/selectors.js';
import type { TuiEffectRunner, TuiStateStore } from '../../state/store.js';
import type { TranscriptStore } from '../../transcript/store.js';
import { consumeReconciledEventStream } from './event-stream-reconciliation.js';
import type { TuiActiveRunFlow } from '../run/active-run-flow.js';
import type { TuiChatController } from '../chat-controller.js';
import type { TuiInteractionFlow } from '../interaction/interaction-flow.js';
import type { TuiRuntimeStateCoordinator } from './runtime-state-coordinator.js';
import type { TuiSessionFlow } from '../session-flow.js';
import type { TuiDelegationFlow } from '../delegation-flow.js';
import type { TuiGoalFlow } from '../product/goal-flow.js';
import type { TuiFeatureFlow } from '../product/feature-flow.js';
import { delayWithAbort } from '../support.js';
import type { TuiPromptSuggestionStore } from '../../features/composer/prompt-suggestion.js';
import {
  captureTuiIncidentBestEffort,
  noopTuiObservability,
  type TuiIncidentSink,
  type TuiObservability,
  type TuiRunLifecycleObservation,
} from '../../../observability/index.js';
import { formatTuiRuntimeFailure, resolveTuiRuntimeFailure } from './runtime-error-presentation.js';
import {
  shouldNotifyMcodeTurnComplete,
  type TuiTerminalNotificationKind,
} from '../../platform/terminal-notifications.js';
import { formatTuiActionFailure, tuiErrorDiagnostic } from '../../../user-facing-failure.js';

const EVENT_BUS_RECONNECT_BASE_DELAY_MS = 250;
const EVENT_BUS_RECONNECT_MAX_DELAY_MS = 10_000;
// One recovered process-local event-loop failure is transient; a short burst is actionable.
const INCIDENT_RECONNECT_WINDOW_MS = 30_000;
const INCIDENT_RECONNECT_FAILURE_THRESHOLD = 3;
const TERMINAL_RECONCILIATION_TIMEOUT_MS = 2_000;
const EXTENDED_TERMINAL_RECONCILIATION_TIMEOUT_MS = 30_000;
// A projected run must read as settled on two consecutive checks before the TUI clears it.
const STALE_RUN_CHECK_INTERVAL_MS = 5_000;
/** How many recently ended Turn ids are kept to refuse adopting them again. */
const ENDED_TURN_MEMORY = 32;

type AppendLocalCell = (content: string, kind?: 'final-summary' | 'warning' | 'error') => void;

type TuiRuntimeEventFlowRuntime = TuiRuntimeEventPort &
  TuiSessionTurnPort &
  Pick<TuiActiveRunControlPort, 'getActiveRun'> &
  Pick<TuiQueuePort, 'listQueuedMessages'> &
  Partial<Pick<TuiInspectionPort, 'watchSessionUsageCommits'>>;

export interface TuiRuntimeEventFlowOptions {
  readonly runtime: TuiRuntimeEventFlowRuntime;
  readonly controller: TuiChatController;
  readonly stateStore: TuiStateStore;
  readonly effectRunner: TuiEffectRunner;
  readonly stateCoordinator: TuiRuntimeStateCoordinator;
  readonly sessionFlow: Pick<TuiSessionFlow, 'reconcileRuntimeEvent'>;
  readonly delegationFlow: Pick<TuiDelegationFlow, 'handleRuntimeEvent' | 'refresh'>;
  readonly activeRunFlow: TuiActiveRunFlow;
  readonly interactionFlow: TuiInteractionFlow;
  readonly runProjection: TuiRunProjection;
  readonly releaseQueueItem: (itemId: string) => Promise<void>;
  readonly transcript: TranscriptStore;
  readonly refreshQueue: (sessionId?: string) => Promise<TuiQueuedMessage[]>;
  readonly projectQueueItem: (item: TuiQueuedMessage) => void;
  readonly restoreFailedQueueItem?: (itemId: string) => void;
  readonly onLlmRetryChanged?: (event: TuiLlmRetryEvent | undefined) => void;
  readonly onRetryAvailabilityChanged?: (sessionId: string, retryable: boolean) => void;
  readonly goalFlow?: Pick<TuiGoalFlow, 'project' | 'refresh'>;
  /** Global MCP auth events; they are not Session projections. */
  readonly mcpAuth?: Pick<TuiFeatureFlow, 'handleMcpAuthEvent'>;
  /** Next-message suggestions; re-render only when the visible Session's one changes. */
  readonly promptSuggestions?: Pick<TuiPromptSuggestionStore, 'observe'>;
  readonly updateFollowUpPanel: () => void;
  readonly onChanged: () => void;
  readonly append: AppendLocalCell;
  readonly isStopped: () => boolean;
  readonly queueEnabled: boolean;
  readonly observability?: TuiObservability;
  readonly incidentReporter?: TuiIncidentSink;
  /** Overrides `MCODE_TUI_TERMINAL_RECONCILIATION_TIMEOUT_MS`; mainly for tests. */
  readonly terminalReconciliationTimeoutMs?: number;
  /** Keeps the Runtime Turn outcome when durable-history confirmation degrades. */
  readonly keepAutomationOutcomeOnHistoryDegrade?: boolean;
  /** Interval for the stale-run safety net; `0` disables the timer. */
  readonly staleRunCheckIntervalMs?: number;
  readonly notify?: (kind: TuiTerminalNotificationKind, key: string) => void;
}

export class TuiRuntimeEventFlow {
  private abortController: AbortController | undefined;
  private terminalErrorSequence = 0;
  private task: Promise<void> | undefined;
  private usageCommitTask: Promise<void> | undefined;
  private liveTurn:
    | {
        readonly sessionId: string;
        readonly turnId: string;
        readonly controller: AbortController;
        readonly afterMsgId?: string;
        readonly startedAtMs?: number;
        readonly task: Promise<void>;
      }
    | undefined;
  private readonly llmRetryCalls = new Map<string, TuiLlmRetryEvent>();
  private readonly endedTurnIds = new Set<string>();
  /** The latest Turn content review stopped; its terminal settles as that stop. */
  private reviewStoppedTurn:
    | { readonly turnId: string; readonly variant: ContentReviewStopVariant }
    | undefined;
  private staleRunTimer: ReturnType<typeof setInterval> | undefined;
  private staleRunCheck: Promise<boolean> | undefined;
  private staleRunGeneration = 0;
  private staleRunCandidate:
    | { readonly sessionId: string; readonly turnId: string; readonly firstSeenAtMs: number }
    | undefined;
  private reportedStaleInProcessTurnId: string | undefined;

  constructor(private readonly options: TuiRuntimeEventFlowOptions) {}

  private captureRuntimeBridgeFailure(
    error: unknown,
    operation: string,
    context: Readonly<Record<string, string | number | boolean | undefined>> = {},
  ): void {
    captureTuiIncidentBestEffort(this.options.incidentReporter, {
      eventType: 'cli_runtime_bridge_error',
      error,
      component: 'runtime-event-flow',
      operation,
      codeLocation: 'src/tui/controller/runtime/runtime-event-flow.ts#TuiRuntimeEventFlow',
      severity: 'warning',
      impact: 'degraded',
      handled: true,
      context,
    });
  }

  private breadcrumb(
    name: string,
    details?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): void {
    try {
      this.options.incidentReporter?.breadcrumb(name, details);
    } catch {
      // Diagnostics must not affect Runtime event handling.
    }
  }

  start(): void {
    if (this.task || this.options.isStopped()) return;
    this.startStaleRunWatchdog();
    this.abortController = new AbortController();
    const busController = this.abortController;
    const task = this.consume(busController);
    this.task = task;
    const usageCommitTask = this.consumeUsageCommits(busController.signal);
    this.usageCommitTask = usageCommitTask;
    void usageCommitTask
      .finally(() => {
        if (this.usageCommitTask === usageCommitTask) this.usageCommitTask = undefined;
      })
      .catch(() => undefined);
    void task
      .finally(() => {
        if (this.task !== task) return;
        this.task = undefined;
        if (this.abortController === busController) this.abortController = undefined;
      })
      .catch(() => undefined);
  }

  stop(): void {
    this.clearLlmRetry();
    if (this.staleRunTimer) clearInterval(this.staleRunTimer);
    this.staleRunTimer = undefined;
    this.staleRunGeneration += 1;
    this.staleRunCandidate = undefined;
    this.abortController?.abort();
    this.liveTurn?.controller.abort();
    void this.task?.catch(() => undefined);
    void this.usageCommitTask?.catch(() => undefined);
    void this.liveTurn?.task.catch(() => undefined);
    this.liveTurn = undefined;
  }

  restart(): void {
    if (this.options.isStopped()) return;
    this.staleRunGeneration += 1;
    this.staleRunCandidate = undefined;
    const previousTask = this.task;
    this.abortController?.abort();
    if (this.task === previousTask) this.task = undefined;
    this.abortController = undefined;
    this.usageCommitTask = undefined;
    this.clearLlmRetry();
    void previousTask?.catch(() => undefined);
    this.start();
  }

  detachForegroundObserver(): void {
    this.liveTurn?.controller.abort();
    this.liveTurn = undefined;
    this.clearLlmRetry();
  }

  /**
   * Safety net for a run the TUI still projects after Runtime has settled it.
   *
   * Runtime is authoritative for Turn ownership. When the TUI keeps a Runtime-owned Turn
   * (adopted, recovered, or queue-started) while two consecutive reads report no running
   * Turn and no Queue handoff, the missed terminal is reconciled locally so the activity
   * line, Enter routing, and Queue admission stop treating the Session as busy. A
   * foreground in-process submission owns its own completion and is only reported.
   */
  reconcileStaleRun(): Promise<boolean> {
    if (!this.staleRunCheck) {
      const check = this.checkStaleRun()
        .catch((error: unknown) => {
          this.staleRunCandidate = undefined;
          throw error;
        })
        .finally(() => {
          if (this.staleRunCheck === check) this.staleRunCheck = undefined;
        });
      this.staleRunCheck = check;
    }
    return this.staleRunCheck;
  }

  private startStaleRunWatchdog(): void {
    const intervalMs = this.options.staleRunCheckIntervalMs ?? STALE_RUN_CHECK_INTERVAL_MS;
    if (this.staleRunTimer || intervalMs <= 0) return;
    this.staleRunTimer = setInterval(() => {
      void this.reconcileStaleRun().catch(() => undefined);
    }, intervalMs);
    this.staleRunTimer.unref?.();
  }

  private projectedRunTurnId(): string | undefined {
    return (
      this.options.controller.snapshot().activeTurnId ??
      this.options.runProjection.snapshot().latestRuntimeTurnId ??
      this.liveTurn?.turnId
    );
  }

  private staleRunOwnershipBlocksReconciliation(
    sessionId: string,
    projectedTurnId: string,
  ): boolean {
    const snapshot = this.options.controller.snapshot();
    const runProjection = this.options.runProjection.snapshot();
    return (
      this.options.isStopped() ||
      snapshot.session?.sessionId !== sessionId ||
      this.projectedRunTurnId() !== projectedTurnId ||
      Boolean(snapshot.retiringTurnId) ||
      runProjection.queueHandoffPending ||
      Boolean(runProjection.stoppingRuntimeTurnId) ||
      this.options.interactionFlow.continuesTurn(sessionId, projectedTurnId)
    );
  }

  private async checkStaleRun(): Promise<boolean> {
    const snapshot = this.options.controller.snapshot();
    const sessionId = snapshot.session?.sessionId;
    const projectedTurnId = this.projectedRunTurnId();
    if (
      !sessionId ||
      !projectedTurnId ||
      this.staleRunOwnershipBlocksReconciliation(sessionId, projectedTurnId)
    ) {
      this.staleRunCandidate = undefined;
      return false;
    }
    const generation = this.staleRunGeneration;
    const [activeRun, queued] = await Promise.all([
      this.options.runtime.getActiveRun(sessionId),
      this.options.runtime.listQueuedMessages(sessionId),
    ]);
    if (generation !== this.staleRunGeneration) return false;
    if (this.staleRunOwnershipBlocksReconciliation(sessionId, projectedTurnId)) {
      this.staleRunCandidate = undefined;
      return false;
    }
    const runtimeBusy =
      activeRun.state === 'running' ||
      activeRun.state === 'decision-blocked' ||
      queued.some((item) => item.status === 'accepted' || item.status === 'running');
    if (runtimeBusy) {
      this.staleRunCandidate = undefined;
      return false;
    }
    const nowMs = Date.now();
    const candidate = this.staleRunCandidate;
    if (candidate?.sessionId !== sessionId || candidate.turnId !== projectedTurnId) {
      this.staleRunCandidate = { sessionId, turnId: projectedTurnId, firstSeenAtMs: nowMs };
      return false;
    }
    const inProcessTurnId = this.options.controller.snapshot().activeTurnId;
    const observation = {
      sessionId,
      projectedTurnId,
      runtimeState: activeRun.state,
      queuedCount: queued.filter((item) => item.status === 'queued').length,
      stalledForMs: Math.max(0, nowMs - candidate.firstSeenAtMs),
      ...(activeRun.turnId ? { turnId: activeRun.turnId } : {}),
      ...(inProcessTurnId ? { inProcessTurnId } : {}),
    };
    if (inProcessTurnId) {
      if (this.reportedStaleInProcessTurnId !== inProcessTurnId) {
        this.reportedStaleInProcessTurnId = inProcessTurnId;
        this.recordRunLifecycle({ kind: 'stale-in-process-run', ...observation });
        this.breadcrumb('cli.run.stale_in_process', {
          runtimeState: activeRun.state,
          stalledForMs: observation.stalledForMs,
        });
      }
      return false;
    }

    this.staleRunCandidate = undefined;
    const liveTurn = this.liveTurn;
    if (liveTurn?.sessionId === sessionId && liveTurn.turnId === projectedTurnId) {
      liveTurn.controller.abort();
      void liveTurn.task.catch(() => undefined);
      this.liveTurn = undefined;
      this.options.controller.runtimeTurnSettlement.settleProjection(projectedTurnId, 'succeeded');
    }
    this.options.runProjection.reconcileRuntimeTurn(undefined);
    this.recordRunLifecycle({ kind: 'stale-run-reconciled', ...observation });
    this.breadcrumb('cli.run.stale_reconciled', {
      runtimeState: activeRun.state,
      stalledForMs: observation.stalledForMs,
    });
    this.options.onChanged();
    await this.refreshRuntimeSessionProjection(sessionId, { includeDurableHistory: true }).catch(
      () => false,
    );
    await this.options.activeRunFlow.refresh(true).catch(() => undefined);
    this.options.onChanged();
    return true;
  }

  private recordRunLifecycle(observation: TuiRunLifecycleObservation): void {
    try {
      this.options.observability?.recordRunLifecycle?.(observation);
    } catch {
      // Diagnostics must not affect Runtime event handling.
    }
  }

  private recordTerminalNotOwned(
    event: TuiSessionLifecycleEvent,
    sessionId: string,
    reason: 'in-process-turn' | 'projection-mismatch',
    context: { readonly inProcessTurnId?: string; readonly projectedTurnId?: string },
  ): void {
    // Only a terminal for a Turn other than the one the TUI holds can leave it stale.
    const heldTurnId = context.inProcessTurnId ?? context.projectedTurnId;
    if (!event.turnId || event.turnId === heldTurnId) return;
    this.recordRunLifecycle({
      kind: 'terminal-not-owned',
      sessionId,
      turnId: event.turnId,
      reason,
      ...(context.inProcessTurnId ? { inProcessTurnId: context.inProcessTurnId } : {}),
      ...(context.projectedTurnId ? { projectedTurnId: context.projectedTurnId } : {}),
    });
  }

  applyActiveSessionProjection(): void {
    this.clearLlmRetry();
    const view = selectActiveSessionView(this.options.stateStore.snapshot());
    const queue = this.options.queueEnabled
      ? [...(view?.execution.queue.values() ?? [])].flatMap((item) =>
          item.runtimeItem ? [item.runtimeItem] : [],
        )
      : [];
    this.options.runProjection.replaceQueue(queue);
    const activeRun = [...(view?.execution.runs.values() ?? [])].find(
      (run) => run.status === 'running' || run.status === 'blocked',
    );
    this.options.runProjection.reconcileRuntimeTurn(activeRun?.turnId ?? activeRun?.runId);
    this.options.updateFollowUpPanel();
    this.options.interactionFlow.replaceFromActiveSession();
    this.options.onChanged();
  }

  private async consume(busController: AbortController): Promise<void> {
    let reconnectAttempt = 0;
    let disconnectedAtMs: number | undefined;
    let reconnectErrorKind: string | undefined;
    let recentStreamFailureCount = 0;
    let lastStreamFailureAtMs: number | undefined;
    const observability = this.options.observability ?? noopTuiObservability;
    const reconcileConnection = async () => {
      await this.options.delegationFlow.refresh();
      if (this.options.isStopped() || busController.signal.aborted) return;
      this.options.stateStore.dispatch({ type: 'connection/subscribed' });
      const effects = this.options.stateStore.dispatch({ type: 'connection/reconnected' });
      await this.options.effectRunner.run(effects);
      if (this.options.isStopped() || busController.signal.aborted) return;
      this.applyActiveSessionProjection();
      await this.reconcileCurrentSessionFromRuntime();
      this.options.controller.refreshStatusMetricsNow();
      await this.options.goalFlow?.refresh(this.options.controller.snapshot().session?.sessionId);
      if (this.options.isStopped() || busController.signal.aborted) return;
      if (reconnectAttempt > 0) {
        this.breadcrumb('cli.runtime.events.reconnected', { attempt: reconnectAttempt });
        observability.recordEventStream({
          state: 'reconnected',
          attempt: reconnectAttempt,
          downtimeMs: Math.max(0, Date.now() - (disconnectedAtMs ?? Date.now())),
        });
        reconnectAttempt = 0;
        disconnectedAtMs = undefined;
        reconnectErrorKind = undefined;
      } else {
        this.breadcrumb('cli.runtime.events.connected');
        observability.recordEventStream({ state: 'connected', attempt: 0 });
      }
    };
    const consumeEvent = async (event: TuiRuntimeEvent) => {
      if (this.options.isStopped() || busController.signal.aborted) return;
      await this.handle(event);
    };
    const recordStreamFailure = (error: unknown, failureKind: string): void => {
      const nowMs = Date.now();
      recentStreamFailureCount =
        lastStreamFailureAtMs !== undefined &&
        nowMs - lastStreamFailureAtMs <= INCIDENT_RECONNECT_WINDOW_MS
          ? recentStreamFailureCount + 1
          : 1;
      lastStreamFailureAtMs = nowMs;
      if (recentStreamFailureCount !== INCIDENT_RECONNECT_FAILURE_THRESHOLD) return;
      this.captureRuntimeBridgeFailure(error, 'watch-events', {
        recentFailures: recentStreamFailureCount,
        failureWindowMs: INCIDENT_RECONNECT_WINDOW_MS,
        errorKind: failureKind,
        sessionId: this.options.controller.snapshot().session?.sessionId,
      });
    };
    while (!this.options.isStopped() && !busController.signal.aborted) {
      try {
        await consumeReconciledEventStream({
          stream: this.options.runtime.watchEvents(busController.signal),
          reconcile: reconcileConnection,
          onEvent: consumeEvent,
        });
        if (this.options.isStopped() || busController.signal.aborted) return;
        reconnectAttempt += 1;
        disconnectedAtMs ??= Date.now();
        reconnectErrorKind = 'StreamEnded';
        this.breadcrumb('cli.runtime.events.disconnected', {
          attempt: reconnectAttempt,
          errorKind: reconnectErrorKind,
        });
        recordStreamFailure(
          new Error('Runtime event stream ended before the CLI stopped.'),
          reconnectErrorKind,
        );
        this.options.stateStore.dispatch({
          type: 'connection/disconnected',
          error: 'Runtime event stream ended.',
        });
        this.options.onChanged();
        observability.recordEventStream({
          state: 'disconnected',
          attempt: reconnectAttempt,
          errorKind: reconnectErrorKind,
        });
      } catch (error) {
        if (this.options.isStopped() || busController.signal.aborted) return;
        reconnectAttempt += 1;
        disconnectedAtMs ??= Date.now();
        reconnectErrorKind = errorKind(error);
        this.breadcrumb('cli.runtime.events.disconnected', {
          attempt: reconnectAttempt,
          errorKind: reconnectErrorKind,
        });
        recordStreamFailure(error, reconnectErrorKind);
        this.options.stateStore.dispatch({
          type: 'connection/disconnected',
          error: formatTuiActionFailure(error, {
            summary: 'Connection lost.',
            nextStep: 'Reconnecting…',
          }),
        });
        this.options.onChanged();
        observability.recordEventStream({
          state: 'disconnected',
          attempt: reconnectAttempt,
          errorKind: reconnectErrorKind,
        });
      }
      const retryDelayMs = eventBusReconnectDelay(reconnectAttempt);
      observability.recordEventStream({
        state: 'retry-scheduled',
        attempt: reconnectAttempt,
        retryDelayMs,
        errorKind: reconnectErrorKind,
      });
      await delayWithAbort(retryDelayMs, busController.signal);
    }
  }

  private async consumeUsageCommits(signal: AbortSignal): Promise<void> {
    const watchSessionUsageCommits = this.options.runtime.watchSessionUsageCommits;
    if (!watchSessionUsageCommits) return;
    for await (const sessionId of watchSessionUsageCommits.call(this.options.runtime, signal)) {
      if (this.options.isStopped() || signal.aborted) return;
      if (this.options.controller.snapshot().session?.sessionId !== sessionId) continue;
      this.options.controller.refreshSessionUsageNow(sessionId);
    }
  }

  private async handle(event: TuiRuntimeEvent): Promise<void> {
    if (
      (event.type === 'session.finish' ||
        event.type === 'session.error' ||
        event.type === 'session.abort') &&
      event.turnId
    ) {
      this.rememberEndedTurn(event.turnId);
    } else if (event.type === 'session.start' && event.turnId) {
      this.endedTurnIds.delete(event.turnId);
    }
    if (event.type === 'mcp.auth_updated' || event.type === 'mcp.auth_required') {
      this.options.mcpAuth?.handleMcpAuthEvent(event);
      return;
    }
    if (event.type === 'turn.prompt_suggestion.generated') {
      if (
        this.options.promptSuggestions?.observe(event) &&
        event.sessionId === this.options.controller.snapshot().session?.sessionId
      ) {
        this.options.onChanged();
      }
      return;
    }
    this.options.promptSuggestions?.observe(event);
    await this.options.delegationFlow.handleRuntimeEvent(event);
    if (isSessionCatalogEvent(event) || event.type === 'rotation.completed') {
      await this.options.sessionFlow.reconcileRuntimeEvent(event);
      this.options.onChanged();
      return;
    }
    const currentSessionId = this.options.controller.snapshot().session?.sessionId;
    const matchesCurrentSession = Boolean(currentSessionId) && event.sessionId === currentSessionId;
    if (event.type === 'session.start' && event.turnId && event.timestampMs !== undefined) {
      // Also for hidden Sessions (e.g. the main Session behind a side view), so
      // switching back later shows the true elapsed time.
      this.options.controller.recordTurnStart(event.turnId, event.timestampMs);
    }
    let liveTurnDurationMs: number | undefined;
    const sessionScopedResult = this.handleSessionScopedEvent(event, matchesCurrentSession);
    if (sessionScopedResult === true) return;
    if (sessionScopedResult && (await sessionScopedResult)) return;
    const activeRunRefresh = this.refreshActiveRunForEvent(
      event,
      currentSessionId,
      matchesCurrentSession,
    );
    if (activeRunRefresh) await activeRunRefresh;
    if (this.options.controller.snapshot().session?.sessionId !== currentSessionId) {
      this.options.stateCoordinator.project(event);
      return;
    }
    if (
      matchesCurrentSession &&
      currentSessionId &&
      event.type === 'session.start' &&
      event.turnId &&
      (this.options.controller.snapshot().activeTurnId !== event.turnId ||
        event.runSource === 'queued-drain')
    ) {
      this.startLiveTurn(
        currentSessionId,
        event.turnId,
        event.timestampMs,
        this.options.controller.latestDurableMessageId(),
      );
    }
    if (
      matchesCurrentSession &&
      (event.type === 'session.finish' ||
        event.type === 'session.error' ||
        event.type === 'session.abort')
    ) {
      liveTurnDurationMs = await this.settleLiveTurn(event);
    }
    const interactionHandled = currentSessionId
      ? await this.options.interactionFlow.handleRuntimeEvent(event, currentSessionId)
      : false;
    if (!interactionHandled || !isInteractionProjectionEvent(event)) {
      this.options.stateCoordinator.project(event);
    }
    if (this.options.controller.snapshot().session?.sessionId !== currentSessionId) return;
    if (!currentSessionId || !matchesCurrentSession) return;
    if (interactionHandled && isInteractionProjectionEvent(event)) {
      await this.options.activeRunFlow.refresh(true);
      return;
    }
    if (event.type === 'session.queue.updated') {
      if (!this.options.queueEnabled) return;
      await this.handleQueueUpdated(event, currentSessionId);
      return;
    }
    if (event.type === 'session.start' && event.runSource === 'queued-drain') {
      this.handleQueuedDrainStarted(event);
      return;
    }
    if (
      event.type === 'session.finish' ||
      event.type === 'session.error' ||
      event.type === 'session.abort'
    ) {
      await this.handleRuntimeTurnFinished(
        event,
        currentSessionId,
        liveTurnDurationMs,
        interactionHandled,
      );
      await this.notifyTerminalEvent(event, currentSessionId);
    }
  }

  private handleSessionScopedEvent(
    event: TuiRuntimeEvent,
    matchesCurrentSession: boolean,
  ): boolean | Promise<boolean> {
    if (
      event.sessionId &&
      (event.type === 'session.finish' ||
        event.type === 'session.error' ||
        event.type === 'session.abort')
    ) {
      this.options.onRetryAvailabilityChanged?.(
        event.sessionId,
        event.type === 'session.error'
          ? resolveTuiRuntimeFailure(event.error, event.errorCode, {
              errorSource: event.errorSource,
              errorDetail: event.errorDetail,
              errorProviderId: event.errorProviderId,
            }).retryable
          : false,
      );
    }
    if (event.type === 'thread_goal.updated' || event.type === 'thread_goal.cleared') {
      if (matchesCurrentSession) this.options.goalFlow?.project(event);
      return true;
    }
    if (
      !matchesCurrentSession &&
      this.options.queueEnabled &&
      event.type === 'session.queue.updated'
    ) {
      return this.reconcileQueueOwnership(event, false).then(() => false);
    }
    if (matchesCurrentSession && event.type === 'session.llm_retry') {
      this.applyLlmRetry(event);
      this.options.onChanged();
      return true;
    }
    if (matchesCurrentSession && event.type === 'content.retry.exceeded') {
      const turnId = event.turnId ?? this.liveTurn?.turnId;
      if (turnId) this.reviewStoppedTurn = { turnId, variant: event.variant };
      this.options.append(contentReviewStopNotice(event.variant), 'warning');
      this.options.onChanged();
      return true;
    }
    if (matchesCurrentSession && event.type === 'message.rewind') {
      // A withdrawn Runtime-owned Turn leaves history; drop its live cells first
      // so the withdrawal notice stays beside the Turn before it.
      const withdrawnTurnId = this.reviewStoppedTurn?.turnId;
      return (
        withdrawnTurnId
          ? this.options.controller.reconcileOwnerHistory(true, withdrawnTurnId)
          : this.options.controller.reconcileOwnerHistory(true)
      ).then(() => {
        this.options.onChanged();
        return true;
      });
    }
    if (matchesCurrentSession && isCompactionEvent(event)) {
      if (event.type === 'session.compaction.completed') {
        this.options.controller.resetActiveTurnOutputRate?.();
      }
      return this.options.controller.reconcileOwnerHistory(false).then(() => {
        this.options.onChanged();
        return true;
      });
    }
    return false;
  }

  private refreshActiveRunForEvent(
    event: TuiRuntimeEvent,
    currentSessionId: string | undefined,
    matchesCurrentSession: boolean,
  ): Promise<void> | undefined {
    if (
      !matchesCurrentSession ||
      (event.type !== 'session.start' &&
        event.type !== 'session.finish' &&
        event.type !== 'session.error' &&
        event.type !== 'session.abort' &&
        event.type !== 'session.active_run.action')
    ) {
      return;
    }
    if (
      event.type === 'session.finish' ||
      event.type === 'session.error' ||
      event.type === 'session.abort'
    ) {
      this.clearLlmRetry();
    }
    return this.options.activeRunFlow.refresh(true).then(async () => {
      if (
        event.type === 'session.start' &&
        event.runSource === 'queued-drain' &&
        currentSessionId
      ) {
        await this.options.controller
          .refreshSessionMetadata(currentSessionId)
          .catch(() => undefined);
      }
    });
  }

  adoptRuntimeTurn(sessionId: string, turnId: string, timestampMs: number): void {
    if (
      this.options.isStopped() ||
      this.options.controller.snapshot().session?.sessionId !== sessionId ||
      this.options.controller.snapshot().activeTurnId === turnId ||
      this.endedTurnIds.has(turnId)
    ) {
      return;
    }
    this.recordRunLifecycle({
      kind: 'runtime-turn-adopted',
      sessionId,
      turnId,
      ...(this.options.runProjection.snapshot().latestRuntimeTurnId
        ? { projectedTurnId: this.options.runProjection.snapshot().latestRuntimeTurnId }
        : {}),
    });
    this.startLiveTurn(
      sessionId,
      turnId,
      timestampMs,
      this.options.controller.latestDurableMessageId(),
    );
  }

  private startLiveTurn(
    sessionId: string,
    turnId: string,
    timestampMs: number | undefined,
    afterMsgId?: string,
  ): void {
    const previousLiveTurn = this.liveTurn;
    const isSameTurn =
      previousLiveTurn?.sessionId === sessionId && previousLiveTurn.turnId === turnId;
    if (isSameTurn) return;
    previousLiveTurn?.controller.abort();
    void previousLiveTurn?.task.catch(() => undefined);

    const controller = new AbortController();
    // Re-adopting a Turn after a projection switch passes the adoption time;
    // keep the earliest observed start so the visible timer does not reset.
    const startedAtMs =
      timestampMs === undefined
        ? this.options.controller.turnStartedAtMs(turnId)
        : this.options.controller.recordTurnStart(turnId, timestampMs);
    if (!isSameTurn) {
      this.options.controller.beginRuntimeTurn(turnId, startedAtMs ?? Date.now());
      this.options.runProjection.markRecoveredTurn(turnId);
    }
    const liveTurn = {
      sessionId,
      turnId,
      controller,
      afterMsgId,
      startedAtMs,
      task: Promise.resolve(),
    };
    // The stream can end before the lifecycle terminal event supplies the end time.
    // Retain the turn until that event settles its projection.
    const task = this.consumeLiveTurn(liveTurn).catch(() => undefined);
    this.liveTurn = { ...liveTurn, task };
    this.options.onChanged();
  }

  private async consumeLiveTurn(liveTurn: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly controller: AbortController;
    readonly afterMsgId?: string;
    readonly startedAtMs?: number;
  }): Promise<void> {
    let afterMsgId = liveTurn.afterMsgId;
    let afterCursor: string | undefined;
    let reconnectAttempt = 0;
    while (!liveTurn.controller.signal.aborted) {
      let overflowed = false;
      let receivedEvent = false;
      try {
        const resumeOptions = afterCursor
          ? { afterCursor }
          : afterMsgId
            ? { afterMsgId }
            : undefined;
        const stream = resumeOptions
          ? this.options.runtime.watchSessionTurn(
              liveTurn.sessionId,
              liveTurn.turnId,
              liveTurn.controller.signal,
              resumeOptions,
            )
          : this.options.runtime.watchSessionTurn(
              liveTurn.sessionId,
              liveTurn.turnId,
              liveTurn.controller.signal,
            );
        for await (const event of stream) {
          if (
            liveTurn.controller.signal.aborted ||
            this.options.controller.snapshot().session?.sessionId !== liveTurn.sessionId
          ) {
            return;
          }
          if (event.type === 'resync-required') {
            overflowed = true;
            break;
          }
          receivedEvent = true;
          if (event.cursor) afterCursor = event.cursor;
          // A failure is shown once: the Turn's own error cell here, then the
          // terminal event's error cell or automation result (handleRuntimeTurnFinished).
          this.options.controller.applyRuntimeTurnEvent(liveTurn.turnId, event);
          this.options.controller.runtimeTurnSettlement.observe(liveTurn.turnId, event);
          if (isSessionTurnTerminal(event)) return;
        }
      } catch {
        if (liveTurn.controller.signal.aborted) return;
      }

      if (overflowed) {
        try {
          await this.options.controller.reconcileOwnerHistory(false);
        } catch (error) {
          this.options.append(
            formatTuiActionFailure(error, {
              summary: "Couldn't recover the live response view.",
              nextStep: 'Reopen the session to load its saved messages.',
            }),
            'warning',
          );
          return;
        }
        if (this.options.controller.snapshot().session?.sessionId !== liveTurn.sessionId) return;
        this.options.onChanged();
        afterCursor = undefined;
        afterMsgId = undefined;
        reconnectAttempt = 0;
        continue;
      }
      if (liveTurn.controller.signal.aborted) return;
      afterMsgId = this.options.controller.latestDurableMessageId() ?? afterMsgId;
      reconnectAttempt = receivedEvent ? 0 : reconnectAttempt + 1;
      await delayWithAbort(
        eventBusReconnectDelay(reconnectAttempt + 1),
        liveTurn.controller.signal,
      );
    }
  }

  private rememberEndedTurn(turnId: string): void {
    this.endedTurnIds.delete(turnId);
    this.endedTurnIds.add(turnId);
    if (this.endedTurnIds.size <= ENDED_TURN_MEMORY) return;
    const oldest = this.endedTurnIds.values().next().value;
    if (oldest !== undefined) this.endedTurnIds.delete(oldest);
  }

  private async settleLiveTurn(event: TuiSessionLifecycleEvent): Promise<number | undefined> {
    const liveTurn = this.liveTurn;
    if (!liveTurn || !event.turnId || liveTurn.turnId !== event.turnId) return undefined;
    liveTurn.controller.abort();
    await liveTurn.task;
    if (this.options.controller.snapshot().session?.sessionId !== liveTurn.sessionId) {
      return undefined;
    }
    if (
      this.liveTurn &&
      (this.liveTurn.sessionId !== liveTurn.sessionId || this.liveTurn.turnId !== liveTurn.turnId)
    ) {
      return undefined;
    }
    // An interaction can keep the user-visible turn open after Runtime stops.
    const durationMs =
      liveTurn.startedAtMs === undefined
        ? undefined
        : Math.max(0, event.timestampMs - liveTurn.startedAtMs);
    const settledDurationMs = this.options.interactionFlow.continuesTurn(
      liveTurn.sessionId,
      liveTurn.turnId,
    )
      ? undefined
      : durationMs;
    this.options.controller.runtimeTurnSettlement.settleProjection(
      liveTurn.turnId,
      terminalTurnStatus(event),
      settledDurationMs,
    );
    this.liveTurn = undefined;
    return settledDurationMs;
  }

  private async handleQueueUpdated(event: TuiQueueUpdatedEvent, sessionId: string): Promise<void> {
    const { itemId, status, queuedCount } = event;
    // Runtime acknowledges an accepted Queue item after assigning its Turn but
    // may publish `session.start` slightly later. Preserve busy ownership across
    // that seam so automation cannot observe the previous terminal in between.
    if (status === 'accepted') this.options.runProjection.markQueueHandoffPending();
    if (queuedCount !== undefined) this.options.runProjection.setQueuedCount(queuedCount);
    if (await this.reconcileQueueOwnership(event, true)) {
      this.options.onChanged();
      return;
    }
    if (itemId && status) {
      const existing = this.options.transcript.get(`queue:${itemId}`);
      const cached = this.options.runProjection.findQueueItem(itemId);
      if (cached || existing) {
        const item: TuiQueuedMessage = {
          ...(cached ?? {
            itemId,
            sessionId,
            ...(existing?.content ? { content: existing.content } : {}),
          }),
          status,
          ...queueFailureReason(event),
        };
        this.options.runProjection.updateQueueItem(item);
        this.options.projectQueueItem(item);
      } else if (status === 'queued') {
        await this.options.refreshQueue(sessionId);
      }
    } else {
      await this.options.refreshQueue(sessionId);
    }
    this.options.onChanged();
  }

  private async reconcileQueueOwnership(
    event: TuiQueueUpdatedEvent,
    restoreToComposer: boolean,
  ): Promise<boolean> {
    const { itemId, status } = event;
    if (!itemId || !status) return false;
    if (status === 'admission-rejected') {
      const failedReason =
        queueFailureReason(event).failedReason ?? 'Message was not added to the Queue. Retry.';
      if (restoreToComposer) this.options.restoreFailedQueueItem?.(itemId);
      await this.options.releaseQueueItem(itemId);
      if (restoreToComposer) this.options.append(failedReason, 'error');
      return true;
    }
    if (status !== 'queued' && status !== 'running') {
      await this.options.releaseQueueItem(itemId);
    }
    return false;
  }

  private applyLlmRetry(event: TuiLlmRetryEvent): void {
    if (event.status === 'waiting') {
      this.llmRetryCalls.delete(event.callId);
      this.llmRetryCalls.set(event.callId, event);
    } else this.llmRetryCalls.delete(event.callId);
    this.options.onLlmRetryChanged?.([...this.llmRetryCalls.values()].at(-1));
  }

  private clearLlmRetry(): void {
    if (this.llmRetryCalls.size === 0) return;
    this.llmRetryCalls.clear();
    this.options.onLlmRetryChanged?.(undefined);
  }

  private handleQueuedDrainStarted(event: TuiSessionLifecycleEvent): void {
    this.options.runProjection.markQueueTurnStarted(event.turnId);
    if (event.sessionId) {
      this.recordRunLifecycle({
        kind: 'queue-turn-started',
        sessionId: event.sessionId,
        ...(event.turnId ? { turnId: event.turnId } : {}),
        queuedCount: event.queueItemIds.length,
      });
    }
    for (const itemId of event.queueItemIds) {
      const cached = this.options.runProjection.findQueueItem(itemId);
      if (!cached) continue;
      const running: TuiQueuedMessage = { ...cached, status: 'running' };
      this.options.runProjection.updateQueueItem(running);
      this.options.projectQueueItem(running);
    }
    this.options.onChanged();
  }

  private async handleRuntimeTurnFinished(
    event: TuiSessionLifecycleEvent,
    sessionId: string,
    liveTurnDurationMs?: number,
    interactionHandled = false,
  ): Promise<boolean> {
    const reviewStop =
      event.type === 'session.finish' && event.turnId === this.reviewStoppedTurn?.turnId
        ? this.reviewStoppedTurn
        : undefined;
    if (event.turnId === this.reviewStoppedTurn?.turnId) this.reviewStoppedTurn = undefined;
    const inProcessTurnId = this.options.controller.snapshot().activeTurnId;
    if (inProcessTurnId) {
      this.recordTerminalNotOwned(event, sessionId, 'in-process-turn', { inProcessTurnId });
      return false;
    }

    const activeRun = this.options.activeRunFlow.currentSnapshot();
    const activeRuntimeTurnId =
      activeRun?.sessionId === sessionId &&
      (activeRun.state === 'running' || activeRun.state === 'decision-blocked')
        ? activeRun.turnId
        : undefined;
    if (activeRuntimeTurnId && event.turnId && activeRuntimeTurnId !== event.turnId) {
      this.options.runProjection.reconcileRuntimeTurn(activeRuntimeTurnId);
      this.options.onChanged();
      return false;
    }

    const projectedTurnId = this.options.runProjection.snapshot().latestRuntimeTurnId;
    const eventMatchesProjection =
      !projectedTurnId ||
      !event.turnId ||
      projectedTurnId === event.turnId ||
      projectedTurnId.startsWith('session:');
    if (!eventMatchesProjection) {
      this.recordTerminalNotOwned(event, sessionId, 'projection-mismatch', { projectedTurnId });
      return false;
    }

    // Late or background terminal events cannot settle the foreground turn.
    const ownsTerminal = Boolean(
      event.turnId && (projectedTurnId === event.turnId || projectedTurnId?.startsWith('session:')),
    );
    const runtimeSettlement = this.options.controller.runtimeTurnSettlement;
    const automationResultEnabled = runtimeSettlement.enabled();
    // A Turn stopped by content review has no answer; its notice is already shown.
    const settledStatus = reviewStop ? 'failed' : terminalTurnStatus(event);
    const projectedContinuationPending =
      event.type === 'session.finish' &&
      event.turnId !== undefined &&
      this.options.interactionFlow.continuesTurn(sessionId, event.turnId) &&
      !interactionHandled;
    const deferredSettlement =
      ownsTerminal && event.turnId && automationResultEnabled
        ? runtimeSettlement.prepare(sessionId, event.turnId, settledStatus, event.silent === true)
        : undefined;
    const continuationPending =
      projectedContinuationPending ||
      Boolean(
        deferredSettlement &&
          (await runtimeSettlement.requiresQuestionnaireContinuation(deferredSettlement)),
      );
    if (ownsTerminal && event.turnId && !automationResultEnabled) {
      await runtimeSettlement.settle(sessionId, event.turnId, settledStatus, liveTurnDurationMs);
    }

    this.options.runProjection.reconcileRuntimeTurn();
    const keepOutcomeOnHistoryDegrade = this.options.keepAutomationOutcomeOnHistoryDegrade === true;
    const terminalReconciliationTimeoutMs =
      this.options.terminalReconciliationTimeoutMs ??
      resolveTerminalReconciliationTimeoutMs(keepOutcomeOnHistoryDegrade);
    const requiresDurableAutomationAnswer =
      deferredSettlement?.status === 'succeeded' && !continuationPending;
    // Capture answer before refresh when degraded history keeps the outcome.
    if (requiresDurableAutomationAnswer && keepOutcomeOnHistoryDegrade && event.turnId) {
      runtimeSettlement.captureTurnAnswer(event.turnId);
    }
    let automationHistoryDegraded: ExecResultError | undefined;
    if (requiresDurableAutomationAnswer) {
      const historyOutcome = await settleWithin(
        this.options.controller.reconcileOwnerHistory(false),
        terminalReconciliationTimeoutMs,
      );
      automationHistoryDegraded = automationHistoryReconciliationError(historyOutcome);
      if (automationHistoryDegraded && keepOutcomeOnHistoryDegrade) {
        this.reportDurableHistoryDegraded(
          automationHistoryDegraded,
          event,
          terminalReconciliationTimeoutMs,
        );
      } else if (automationHistoryDegraded) {
        this.options.append(
          `${automationHistoryDegraded.message} Reopen the Session to retry synchronization.`,
          'error',
        );
      }
    }
    const reconciliation = this.refreshRuntimeSessionProjection(sessionId, {
      includeDurableHistory: !requiresDurableAutomationAnswer,
    });
    const outcome = await settleWithin(reconciliation, terminalReconciliationTimeoutMs);
    if (outcome.status === 'timeout') {
      if (!deferredSettlement) this.appendTerminalError(event);
      this.options.append(
        'Runtime state refresh timed out after the response stopped. Reopen the Session to retry synchronization.',
        'error',
      );
      if (!deferredSettlement) return false;
    } else if (outcome.status === 'failed') {
      if (!deferredSettlement) this.appendTerminalError(event);
      this.options.append(
        formatTuiActionFailure(outcome.error, {
          summary: "Couldn't refresh the saved response state.",
          nextStep: 'Reopen the session to retry.',
          preservation: 'Your prompt is preserved.',
        }),
        'error',
      );
      if (!deferredSettlement) return false;
    }
    if (deferredSettlement && !continuationPending) {
      if (reviewStop) {
        await runtimeSettlement.publish(
          deferredSettlement,
          liveTurnDurationMs,
          contentReviewStopError(reviewStop.variant),
          true,
        );
        return true;
      }
      // When configured, a degraded confirmation is reported rather than downgrading a delivered
      // answer to `failed` made automation drivers discard finished work as a step failure.
      const historyFailure = keepOutcomeOnHistoryDegrade ? undefined : automationHistoryDegraded;
      await runtimeSettlement.publish(
        historyFailure ? { ...deferredSettlement, status: 'failed' } : deferredSettlement,
        liveTurnDurationMs,
        historyFailure ?? automationTerminalError(event),
      );
      return true;
    }
    if (!deferredSettlement || continuationPending) this.appendTerminalError(event);
    return ownsTerminal && !automationResultEnabled;
  }

  private reportDurableHistoryDegraded(
    error: ExecResultError,
    event: TuiSessionLifecycleEvent,
    timeoutMs: number,
  ): void {
    this.options.append(`${error.message} Reopen the Session to retry synchronization.`, 'error');
    this.breadcrumb('cli.automation.durable_history_degraded', {
      ...(error.code ? { code: error.code } : {}),
      timeoutMs,
      sessionId: event.sessionId,
      ...(event.turnId ? { turnId: event.turnId } : {}),
    });
    const message =
      '[mcode-tui] automation result: durable history confirmation degraded; ' +
      `keeping the settled turn outcome (code=${error.code ?? 'unknown'}, timeoutMs=${timeoutMs}, ` +
      `session=${event.sessionId}, turn=${event.turnId ?? 'none'})`;
    writeTuiAutomationDiagnostic(message);
  }

  /**
   * Records a terminal `session.error` as a transcript cell that carries the failed turn id.
   *
   * The Chat snapshot's `status: 'error'` is transient because durable history reconciliation
   * resets it to `idle`. This ephemeral cell preserves the human-visible failed frame across that
   * reconciliation. The `[V]` protocol does not consume this cell; it uses the canonical
   * `lastSettledTurn` published by `TuiRuntimeTurnSettlement` after result delivery.
   */
  private appendTerminalError(event: TuiSessionLifecycleEvent): void {
    if (event.type !== 'session.error') return;
    const content = formatTuiRuntimeFailure(event.error, event.errorCode, {
      errorSource: event.errorSource,
      errorDetail: event.errorDetail,
      errorProviderId: event.errorProviderId,
    });
    if (!event.turnId) {
      this.options.append(content, 'error');
      return;
    }
    if (this.options.isStopped()) return;
    const now = Date.now();
    this.terminalErrorSequence += 1;
    this.options.transcript.upsert({
      id: `terminal-error:${event.turnId}:${String(this.terminalErrorSequence)}`,
      kind: 'error',
      status: 'failed',
      content,
      turnId: event.turnId,
      ephemeral: true,
      createdAtMs: now,
      updatedAtMs: now,
    });
    this.options.onChanged();
  }

  private async notifyTerminalEvent(
    event: TuiSessionLifecycleEvent,
    sessionId: string,
  ): Promise<void> {
    if (
      !this.options.notify ||
      !event.turnId ||
      this.options.isStopped() ||
      this.options.controller.snapshot().session?.sessionId !== sessionId ||
      (event.type !== 'session.finish' && event.type !== 'session.error')
    )
      return;
    // A failed Turn still needs attention when another message remains queued.
    if (event.type === 'session.error') {
      this.options.notify('turn-failed', `turn-failed:${sessionId}:${event.turnId}`);
      return;
    }
    const [activeRun, queue] = await Promise.allSettled([
      this.options.runtime.getActiveRun(sessionId),
      this.options.queueEnabled
        ? this.options.runtime.listQueuedMessages(sessionId)
        : Promise.resolve([]),
    ]);
    if (
      activeRun.status === 'rejected' ||
      queue.status === 'rejected' ||
      this.options.isStopped() ||
      this.options.controller.snapshot().session?.sessionId !== sessionId
    ) {
      return;
    }
    const hasActiveRun = Boolean(
      this.options.controller.snapshot().activeTurnId ||
      (activeRun.value.sessionId === sessionId &&
        (activeRun.value.state === 'running' || activeRun.value.state === 'decision-blocked')),
    );
    const queuedCount = queue.value.filter(
      (item) => item.status === 'queued' || item.status === 'running',
    ).length;
    if (!shouldNotifyMcodeTurnComplete({ queuedCount, hasActiveRun })) return;
    this.options.notify('turn-complete', `turn-complete:${sessionId}:${event.turnId}`);
  }

  private async reconcileCurrentSessionFromRuntime(): Promise<boolean> {
    const initial = this.options.controller.snapshot();
    const sessionId = initial.session?.sessionId;
    if (!sessionId) return false;

    await this.options.activeRunFlow.refresh(true);
    const current = this.options.controller.snapshot();
    if (current.session?.sessionId !== sessionId || current.activeTurnId) return false;

    const activeRun = this.options.activeRunFlow.currentSnapshot();
    let activeTurnId: string | undefined;
    if (activeRun?.sessionId === sessionId) {
      const turnId =
        activeRun.state === 'running' || activeRun.state === 'decision-blocked'
          ? (activeRun.turnId ?? `session:${sessionId}`)
          : undefined;
      this.options.runProjection.reconcileRuntimeTurn(turnId);
      activeTurnId = turnId?.startsWith('session:') ? undefined : turnId;
    }
    const reconciled = await this.refreshRuntimeSessionProjection(sessionId);
    if (
      activeTurnId &&
      this.options.controller.snapshot().session?.sessionId === sessionId &&
      !this.options.controller.snapshot().activeTurnId
    ) {
      this.startLiveTurn(
        sessionId,
        activeTurnId,
        undefined,
        this.options.controller.latestDurableMessageId(),
      );
    }
    return reconciled;
  }

  private async refreshRuntimeSessionProjection(
    sessionId: string,
    options: { includeDurableHistory?: boolean } = {},
  ): Promise<boolean> {
    const incompleteParts: string[] = [];
    const refreshFailures: Array<{ readonly part: string; readonly error: unknown }> = [];
    let reconciled = false;

    if (
      options.includeDurableHistory &&
      this.options.controller.snapshot().session?.sessionId === sessionId
    ) {
      try {
        const refreshed = await this.options.controller.reconcileOwnerHistory(false);
        reconciled ||= refreshed;
      } catch (error) {
        refreshFailures.push({ part: 'history', error });
        incompleteParts.push(`History: ${tuiErrorDiagnostic(error)}`);
      }
    }

    if (this.options.queueEnabled) {
      try {
        await this.options.refreshQueue(sessionId);
        reconciled = true;
      } catch (error) {
        refreshFailures.push({ part: 'queue', error });
        incompleteParts.push(`Queue: ${tuiErrorDiagnostic(error)}`);
      }
    }

    try {
      await this.options.controller.refreshSessionMetadata(sessionId);
      reconciled = true;
    } catch (error) {
      refreshFailures.push({ part: 'session-metadata', error });
      incompleteParts.push(`Session metadata: ${tuiErrorDiagnostic(error)}`);
    }

    if (incompleteParts.length > 0) {
      const failedParts = refreshFailures.map(({ part }) => part).join(',');
      this.captureRuntimeBridgeFailure(
        new AggregateError(
          refreshFailures.map(({ error }) => error),
          `Runtime session refresh failed for ${failedParts}.`,
        ),
        'refresh-session-projection',
        {
          sessionId,
          failedPartCount: refreshFailures.length,
          failedParts,
        },
      );
      this.options.append(
        `Couldn't fully refresh this session (${incompleteParts.join('; ')}). Reopen the session to retry.`,
        'warning',
      );
    }
    this.options.onChanged();
    return reconciled;
  }
}

function eventBusReconnectDelay(attempt: number): number {
  return Math.min(
    EVENT_BUS_RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1),
    EVENT_BUS_RECONNECT_MAX_DELAY_MS,
  );
}

function queueFailureReason(event: TuiQueueUpdatedEvent): Pick<TuiQueuedMessage, 'failedReason'> {
  const failedReason =
    event.status === 'admission-rejected'
      ? formatQueueFailure(
          'Message was not added to the Queue',
          event.failedReason ?? event.admissionReason ?? event.reason,
          'Wait for the current response or retry.',
        )
      : event.status === 'failed'
        ? formatQueueFailure(
            'Message failed before it could start',
            event.failedReason ?? event.reason,
            'Retry from the Queue.',
          )
        : undefined;
  return failedReason ? { failedReason } : {};
}

function formatQueueFailure(summary: string, reason: string | undefined, nextStep: string): string {
  return reason
    ? `${summary}: ${tuiErrorDiagnostic(reason)}. ${nextStep}`
    : `${summary}. ${nextStep}`;
}

type ContentReviewStopVariant = 'content' | 'network' | 'auth' | 'reply';

function contentReviewStopNotice(variant: ContentReviewStopVariant): string {
  if (variant === 'auth') return 'Content review authentication expired. Run /login, then retry.';
  if (variant === 'reply') {
    return "This reply may involve content we can't help with. Try a different topic.";
  }
  if (variant === 'network') {
    return 'Content review did not return a usable result, so this response stopped. Unreviewed output was withheld. Retry; if this persists, use /feedback to report the review failure.';
  }
  return 'Content review withdrew this response. Rephrase your request, then retry.';
}

function contentReviewStopError(variant: ContentReviewStopVariant): ExecResultError {
  if (variant === 'reply') {
    // Only the final reply was withdrawn; retrying verbatim is unlikely to succeed.
    return {
      category: 'runtime',
      code: 'CONTENT_REPLY_WITHDRAWN',
      message: contentReviewStopNotice(variant),
      retryable: false,
    };
  }
  return {
    category: 'runtime',
    code:
      variant === 'auth'
        ? 'CONTENT_REVIEW_AUTH_EXPIRED'
        : variant === 'network'
          ? 'CONTENT_REVIEW_UNAVAILABLE'
          : 'CONTENT_WITHDRAWN',
    message: contentReviewStopNotice(variant),
    retryable: true,
  };
}

function terminalTurnStatus(event: TuiSessionLifecycleEvent): 'succeeded' | 'failed' | 'cancelled' {
  if (event.type === 'session.finish') return 'succeeded';
  return event.type === 'session.abort' ? 'cancelled' : 'failed';
}

function automationTerminalError(event: TuiSessionLifecycleEvent): ExecResultError | undefined {
  if (event.type !== 'session.error') return undefined;
  const failure = resolveTuiRuntimeFailure(event.error, event.errorCode, {
    errorSource: event.errorSource,
    errorDetail: event.errorDetail,
    errorProviderId: event.errorProviderId,
  });
  return {
    category: 'runtime',
    ...(event.errorCode !== undefined ? { code: String(event.errorCode) } : {}),
    message: failure.content,
    retryable: failure.retryable,
  };
}

function isSessionTurnTerminal(event: TuiStreamEvent): boolean {
  if (event.type === 'done' || event.type === 'error') return true;
  return (
    event.type === 'session-status' &&
    (event.status === 'finished' ||
      event.status === 'error' ||
      event.status === 'aborted' ||
      event.status === 'interrupted')
  );
}

function isInteractionProjectionEvent(event: TuiRuntimeEvent): boolean {
  return (
    event.type === 'permission.ask' ||
    event.type === 'permission.resolved' ||
    event.type === 'questionnaire.ask' ||
    event.type === 'questionnaire.dismiss' ||
    event.type === 'questionnaire.superseded'
  );
}

function isSessionCatalogEvent(event: TuiRuntimeEvent): event is TuiSessionCatalogEvent {
  return (
    event.type === 'session.created' ||
    event.type === 'session.deleted' ||
    event.type === 'session.title_updated' ||
    event.type === 'session.pinned_updated'
  );
}

function isCompactionEvent(event: TuiRuntimeEvent): boolean {
  return (
    event.type === 'session.compaction.started' ||
    event.type === 'session.compaction.completed' ||
    event.type === 'session.compaction.failed'
  );
}

function errorKind(error: unknown): string {
  if (error instanceof Error && error.name) return error.name;
  return typeof error;
}

type TimedSettlement<T> =
  | { readonly status: 'settled'; readonly value: T }
  | { readonly status: 'failed'; readonly error: unknown }
  | { readonly status: 'timeout' };

/** An explicit option wins; otherwise `MCODE_TUI_TERMINAL_RECONCILIATION_TIMEOUT_MS`, else the default. */
function resolveTerminalReconciliationTimeoutMs(extended: boolean): number {
  const raw = process.env.MCODE_TUI_TERMINAL_RECONCILIATION_TIMEOUT_MS;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  return extended ? EXTENDED_TERMINAL_RECONCILIATION_TIMEOUT_MS : TERMINAL_RECONCILIATION_TIMEOUT_MS;
}

function automationHistoryReconciliationError(
  outcome: TimedSettlement<boolean>,
): ExecResultError | undefined {
  if (outcome.status === 'timeout') {
    return {
      category: 'runtime',
      code: 'AUTOMATION_HISTORY_RECONCILIATION_TIMEOUT',
      message: 'Timed out before the final saved response could be confirmed.',
      retryable: true,
    };
  }
  if (outcome.status === 'failed' || !outcome.value) {
    return {
      category: 'runtime',
      code: 'AUTOMATION_HISTORY_RECONCILIATION_FAILED',
      message: 'Could not confirm the final saved response.',
      retryable: true,
    };
  }
  return undefined;
}

async function settleWithin<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<TimedSettlement<T>> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race<TimedSettlement<T>>([
    operation.then(
      (value) => ({ status: 'settled' as const, value }),
      (error: unknown) => ({ status: 'failed' as const, error }),
    ),
    new Promise<TimedSettlement<T>>((resolve) => {
      timeout = setTimeout(() => resolve({ status: 'timeout' }), Math.max(0, timeoutMs));
      timeout.unref?.();
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  return outcome;
}
