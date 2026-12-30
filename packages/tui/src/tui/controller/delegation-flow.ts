import type {
  TuiActiveRunSnapshot,
  TuiDelegationPort,
  TuiRuntimeEvent,
  TuiSession,
  TuiSessionPort,
  TuiSessionTurnPort,
  TuiActiveRunControlPort,
  TuiMessage,
  TuiBackgroundTask,
  TuiBackgroundTaskCapability,
  TuiBunnyPort,
} from '../../runtime/port.js';
import { writeTuiAutomationDiagnostic } from '../../application/automation-diagnostics.js';
import { isActiveTuiDelegatedAgent, isTuiDelegatedSession } from '../../runtime/delegation.js';
import { TuiAgentTeamProjection, type TuiAgentTeamSnapshot } from '../agent-team/model.js';
import { TuiAgentTeamPanel } from '../agent-team/panel.js';
import { TuiBackgroundWorkPanel } from '../background-work/panel.js';
import { TuiTranscriptPanel } from '../features/transcript/panel.js';
import type { TuiFeatureScreenHandle, TuiSurfaceHost } from '../shell/surface-host.js';
import { TranscriptStore } from '../transcript/store.js';
import { TuiTurnProjection } from './projection/turn-projection.js';

const MAX_PARENT_DEPTH = 32;
const CHILD_HISTORY_LIMIT = 200;
const BACKGROUND_TASK_POLL_MS = 1_000;
/**
 * How often a settled root re-reads its delegated members. Automation holds the
 * terminal state while any of them is unsettled, so a lost lifecycle event must
 * not be able to strand the run: the snapshot is authoritative and cheap enough
 * to re-read on this cadence.
 */
const MEMBER_SETTLE_POLL_MS = 3_000;
/**
 * How long after its own settle the root still adopts a parentless branch. A
 * coordinator hands work over and reports to the user in the same breath, so the
 * dispatched Session can be created as the assigner's Turn is already settling.
 */
const DISPATCH_ADOPT_GRACE_MS = 120_000;
/**
 * How many extra reads an interaction from a still-unknown Session gets, and how
 * long to wait between them. The Runtime records a dispatched Task in its task
 * graph slightly after that Task's Session starts, so the first snapshot can miss
 * a child that is already asking the user something. A question that is dropped
 * here is dropped for good: nothing re-delivers the event, and only the current
 * Session is re-read on recovery. Bounded so an unrelated Session cannot make the
 * event loop spin.
 */
const INTERACTION_ADOPT_RETRIES = 3;
const INTERACTION_ADOPT_RETRY_MS = 400;
/** Server-side maximum for one page; a Task's deliveries are read in a single shot. */
const DELIVERED_FILES_PAGE_LIMIT = 200;
/**
 * Upper bound for holding `[V]` busy across the seam after a background Task's
 * root notification binds its delivery Turn in durable receipts and before that
 * Turn's `session.start` frame reaches the TUI.
 */
const NOTIFICATION_HANDOFF_MAX_MS = 60_000;
const OBSERVED_ROOT_TURN_MEMORY = 256;

type AgentTeamRuntime = TuiDelegationPort &
  TuiBackgroundTaskCapability &
  Pick<TuiSessionPort, 'getMessages' | 'getSession'> &
  TuiSessionTurnPort &
  Pick<TuiActiveRunControlPort, 'getActiveRun'> &
  // Only a Bunny-backed Runtime can name the files a dispatched Task delivered, or say which
  // of them are blocked on the user and which finished their round.
  Partial<Pick<TuiBunnyPort, 'listBunnyArtifacts'>>;

interface ChildWatcher {
  readonly sessionId: string;
  readonly turnId: string;
  readonly controller: AbortController;
  retiring: boolean;
  task: Promise<void>;
}

export interface TuiDelegationFlowOptions {
  readonly runtime: AgentTeamRuntime;
  readonly currentSession: () => TuiSession | undefined;
  readonly surfaceHost?: TuiSurfaceHost;
  readonly openSession?: (sessionId: string) => Promise<void>;
  readonly onAgentTeamChanged?: (snapshot: TuiAgentTeamSnapshot) => void;
  readonly onBackgroundTasksChanged?: (tasks: readonly TuiBackgroundTask[]) => void;
  /**
   * `[V]` machine status is shown: list sub-Agent Tasks and their Runtime notification facts so
   * `agentCounts()` and `backgroundTaskCount()` can wait for undelivered reports. Other TUIs
   * never read those counts and skip the notification ledger.
   */
  readonly machineStatus?: boolean;
  /**
   * Bunny as the default Agent. Only then does the flow adopt dispatched Tasks the snapshot
   * has not seen yet, keep polling after the root settles, let `/tasks` open a Task's Session
   * and list its delivered files; every other Agent keeps the previous behaviour.
   */
  readonly bunny?: boolean;
  /**
   * Synchronously project a running root Runtime Turn into `TuiRunProjection` before
   * clearing a notification handoff latch so Chrome never sees a gap while `getActiveRun`
   * is still in flight or when `session.start` was missed.
   */
  readonly adoptRuntimeTurn?: (sessionId: string, turnId: string, acceptedAtMs: number) => void;
  readonly onChanged: () => void;
  readonly onError?: (error: unknown) => void;
}

export class TuiDelegationFlow {
  private readonly projection = new TuiAgentTeamProjection();
  private readonly watchers = new Map<string, ChildWatcher>();
  private refreshSequence = 0;
  private stopped = false;
  private rootSessionId: string | undefined;
  private memberIds = new Set<string>();
  private refreshErrorReported = false;
  private teamScreen: TuiFeatureScreenHandle | undefined;
  private tasksScreen: TuiFeatureScreenHandle | undefined;
  private tasksScreenGeneration = 0;
  private agentTranscriptScreen: TuiFeatureScreenHandle | undefined;
  private agentTranscriptLoadingGeneration: number | undefined;
  private watcherRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private watcherRetryAttempt = 0;
  private backgroundTaskPollTimer: ReturnType<typeof setTimeout> | undefined;
  private backgroundTaskPollInFlight = false;
  private backgroundTaskTerminalPollPending = false;
  private backgroundTaskRequestSequence = 0;
  private memberSettlePollAtMs = 0;
  /** Every root Task the Runtime lists, sub-Agent Tasks included. */
  private backgroundTasks: readonly TuiBackgroundTask[] = [];
  private rootRunActive = false;
  private rootRunAdoptedByPoll = false;
  private rootLifecycleGeneration = 0;
  private rootSettledAtMs: number | undefined;
  /**
   * Request sequence a successful Task list must exceed before a settled root Turn may report
   * zero background Tasks: a command yielded just before settle may postdate the last list.
   */
  private backgroundTaskListBarrier: number | undefined;
  /** Root Turn IDs whose lifecycle (`session.start` / terminal) or active Run TUI has observed. */
  private readonly observedRootTurnIds = new Set<string>();
  /** Root Task IDs seen active or notification-pending during this live root Session view. */
  private readonly liveObservedTaskIds = new Set<string>();
  /** Settled notification delivery `turnId` already consumed per `taskId` in this root Session view. */
  private readonly settledTaskDeliveryTurns = new Map<string, string>();
  /** Admitted notification delivery `turnId` -> first observed timestamp while awaiting `session.start`. */
  private readonly pendingNotificationTurns = new Map<string, number>();

  constructor(private readonly options: TuiDelegationFlowOptions) {}

  stop(): void {
    this.stopped = true;
    this.resetProjection();
  }

  reset(): void {
    this.refreshSequence += 1;
    this.resetProjection();
  }

  /**
   * Machine-status counts for the currently selected root Session. A member is active while it
   * is queued, running or waiting, and its sub-Agent Task stays active until the Runtime reports
   * its root notification settled, so a finished child never reads as done before a parent Turn
   * has taken the report. From then on the parent Turn's own state carries the wait.
   */
  agentCounts(): {
    readonly active: number;
    readonly total: number;
    readonly waiting: number;
  } {
    const current = this.options.currentSession();
    const snapshot = this.projection.snapshot();
    if (!current || snapshot.rootSessionId !== current.sessionId) {
      return { active: 0, total: 0, waiting: 0 };
    }
    const activeKeys = new Set(
      snapshot.members
        .filter(
          (member) =>
            member.status === 'queued' ||
            member.status === 'running' ||
            member.status === 'waiting',
        )
        .map((member) => member.sessionId),
    );
    // Reported apart from `active` because a blocked member is a stall, not progress:
    // an automation driver has to tell "still working" from "needs a human".
    const waitingKeys = new Set(
      snapshot.members
        .filter((member) => member.status === 'waiting')
        .map((member) => member.sessionId),
    );
    for (const task of this.backgroundTasks) {
      if (task.kind !== 'subagent') continue;
      // A child not created yet has no member to pair with; the spawning root Turn covers it.
      if (isActiveTaskStatus(task.status) ? task.childSessionId : owesNotification(task)) {
        activeKeys.add(task.childSessionId ?? `task:${task.taskId}`);
      }
    }
    return {
      active: activeKeys.size,
      total: snapshot.summary.total,
      waiting: waitingKeys.size,
    };
  }

  /**
   * Machine-status count of the root's background Tasks (bash/workflow/custom) that are still
   * queued, running or stopping, or terminal with a root notification the Runtime has not
   * settled. Bash still owned by its foreground tool call is not counted, and sub-Agent Tasks
   * stay in `agentCounts()`.
   */
  backgroundTaskCount(): number {
    const current = this.options.currentSession();
    if (!current || this.rootSessionId !== current.sessionId) return 0;
    const unsettled = this.rootBackgroundTasks().filter(
      (task) => !task.foreground && (isActiveTaskStatus(task.status) || owesNotification(task)),
    ).length;
    return this.backgroundTaskListBarrier === undefined ? unsettled : Math.max(unsettled, 1);
  }

  /**
   * True while a finished root background/sub-Agent Task has already bound its notification
   * delivery to a newly scheduled root Turn in Runtime receipts, but TUI has not yet received
   * that Turn's `session.start` (or terminal) event. Mirrors `queueHandoffPending` so `[V]`
   * never flashes a false terminal `done` + `background=0` frame across the ~200ms seam.
   */
  hasNotificationHandoffPending(nowMs = Date.now()): boolean {
    const current = this.options.currentSession();
    if (!current || this.rootSessionId !== current.sessionId) return false;
    this.pruneExpiredNotificationHandoffs(nowMs);
    return this.pendingNotificationTurns.size > 0;
  }

  snapshot(): TuiAgentTeamSnapshot {
    return this.projection.snapshot();
  }

  /** Current canonical turn for an interaction owner in the selected Session tree. */
  ownerTurnId(sessionId: string, rootTurnId?: string): string | undefined {
    const current = this.options.currentSession();
    const snapshot = this.projection.snapshot();
    if (!current || snapshot.rootSessionId !== current.sessionId) return undefined;
    if (sessionId === current.sessionId) return rootTurnId;
    return snapshot.members.find((member) => member.sessionId === sessionId)?.turnId;
  }

  permissionResolvers(rootTurnId: () => string | undefined) {
    return {
      permissionSessionScope: (sessionId: string) => this.permissionSessionScope(sessionId),
      permissionOwnerTurnId: (sessionId: string) => this.ownerTurnId(sessionId, rootTurnId()),
    };
  }

  async refresh(): Promise<void> {
    const current = this.options.currentSession();
    if (this.stopped || !current) return;
    const sequence = ++this.refreshSequence;
    let rootSessionId: string;
    let snapshot;
    try {
      rootSessionId = await this.resolveRootSessionId(current);
      snapshot = await this.options.runtime.getDelegationSnapshot(rootSessionId);
      this.refreshErrorReported = false;
    } catch (error) {
      this.reportRefreshError(error);
      return;
    }
    if (!this.isCurrent(sequence, current.sessionId)) return;

    const activeRuns = new Map<string, TuiActiveRunSnapshot>();
    const durableSuccessfulTurns = new Map<string, string>();
    let activeRunInspectionFailed = false;
    await Promise.all(
      snapshot.members.filter(isActiveTuiDelegatedAgent).map(async (member) => {
        let activeRun: TuiActiveRunSnapshot;
        let activeRunInspected = true;
        try {
          activeRun = await this.options.runtime.getActiveRun(member.sessionId);
        } catch {
          activeRunInspectionFailed = true;
          activeRunInspected = false;
          activeRun = {
            schemaVersion: 1,
            sessionId: member.sessionId,
            state: member.status === 'running' ? 'running' : 'idle',
            actions: { steer: false },
          };
        }
        activeRuns.set(member.sessionId, activeRun);
        if (!activeRunInspected || activeRun.state !== 'idle' || member.status !== 'queued') return;
        try {
          // Runtime V2 persists the final assistant message before a successful terminal
          // returns the Session to idle. Together those existing facts recover cold TUI state
          // without treating a newly queued idle child as completed.
          const terminalTurnId = latestSuccessfulTurnId(
            await this.options.runtime.getMessages(member.sessionId, CHILD_HISTORY_LIMIT),
          );
          if (terminalTurnId) durableSuccessfulTurns.set(member.sessionId, terminalTurnId);
        } catch {
          activeRunInspectionFailed = true;
        }
      }),
    );
    if (!this.isCurrent(sequence, current.sessionId)) return;

    if (this.rootSessionId !== rootSessionId) {
      this.backgroundTasks = [];
      this.clearNotificationHandoffTracking();
    }
    this.rootSessionId = rootSessionId;
    this.memberIds = new Set(snapshot.members.map((member) => member.sessionId));
    const nowMs = Date.now();
    this.projection.replace(rootSessionId, snapshot.members, activeRuns, nowMs);
    for (const [sessionId, turnId] of durableSuccessfulTurns) {
      this.projection.markDone(sessionId, turnId, nowMs);
    }
    this.publishProjection();
    this.reconcileWatchers(activeRuns, current.sessionId);
    if (activeRunInspectionFailed) this.scheduleTeamRefreshRetry(current.sessionId);

    const [rootRun, backgroundTasksChanged] = await Promise.all([
      this.options.runtime.getActiveRun(rootSessionId).catch(() => undefined),
      this.refreshBackgroundTasks(rootSessionId, current.sessionId),
    ]);
    if (!this.isCurrent(sequence, current.sessionId)) return;
    this.rootLifecycleGeneration += 1;
    this.rootRunActive = rootRun?.state === 'running' || rootRun?.state === 'decision-blocked';
    let handoffCleared = false;
    if (rootRun?.turnId && this.rootRunActive) {
      if (this.pendingNotificationTurns.has(rootRun.turnId)) {
        this.options.adoptRuntimeTurn?.(rootSessionId, rootRun.turnId, Date.now());
      }
      handoffCleared = this.recordObservedRootTurn(rootRun.turnId);
    }
    this.rootRunAdoptedByPoll = this.rootRunActive && handoffCleared;
    if (backgroundTasksChanged) this.publishProjection();
    else if (handoffCleared) this.options.onChanged();
    this.scheduleBackgroundTaskPoll(current.sessionId);
  }

  async showTeam(): Promise<void> {
    if (this.stopped || !this.options.surfaceHost || !this.options.openSession) return;
    await this.refresh();
    if (this.stopped || this.teamScreen?.isActive()) return;
    let handle: TuiFeatureScreenHandle | undefined;
    const panel = new TuiAgentTeamPanel({
      snapshot: () => this.projection.snapshot(),
      activeSessionId: () => this.options.currentSession()?.sessionId,
      onSelect: async (sessionId) => {
        await this.options.openSession?.(sessionId);
        if (handle?.close()) this.teamScreen = undefined;
      },
      onCancel: () => {
        if (handle?.close()) this.teamScreen = undefined;
      },
      requestRender: this.options.onChanged,
    });
    handle = this.options.surfaceHost.pushFeature({ screen: panel, focus: panel });
    this.teamScreen = handle;
  }

  async showTasks(): Promise<void> {
    if (this.stopped || !this.options.surfaceHost) return;
    await this.refresh();
    if (this.stopped || this.tasksScreen?.isActive()) return;
    const screenGeneration = ++this.tasksScreenGeneration;
    const listBunnyArtifacts = this.options.bunny
      ? this.options.runtime.listBunnyArtifacts
      : undefined;
    let handle: TuiFeatureScreenHandle | undefined;
    const panel = new TuiBackgroundWorkPanel({
      agentTeam: () => this.projection.snapshot(),
      backgroundTasks: () => this.rootBackgroundTasks(),
      activeSessionId: () => this.options.currentSession()?.sessionId,
      onOpenAgent: (sessionId) => this.openAgentTranscript(sessionId, screenGeneration),
      ...(this.options.bunny && this.options.openSession
        ? {
            onEnterSession: async (sessionId: string) => {
              await this.options.openSession?.(sessionId);
              // The Session layer refuses to switch during a live Run and redirects an
              // internal sub-Agent to its parent; in both cases the panel is still the
              // surface the user is looking at, so only close it on a real handover.
              if (this.options.currentSession()?.sessionId !== sessionId) return;
              if (handle?.close()) {
                this.tasksScreen = undefined;
                if (this.tasksScreenGeneration === screenGeneration) {
                  this.tasksScreenGeneration += 1;
                }
              }
            },
          }
        : {}),
      // Without Bunny's library the panel does not advertise the entry.
      ...(listBunnyArtifacts
        ? {
            loadDeliveredFiles: (sessionId: string) =>
              listBunnyArtifacts.call(this.options.runtime, {
                sessionId,
                limit: DELIVERED_FILES_PAGE_LIMIT,
              }),
          }
        : {}),
      onCancel: () => {
        if (handle?.close()) {
          this.tasksScreen = undefined;
          if (this.tasksScreenGeneration === screenGeneration) this.tasksScreenGeneration += 1;
        }
      },
      requestRender: this.options.onChanged,
    });
    handle = this.options.surfaceHost.pushFeature({ screen: panel, focus: panel });
    this.tasksScreen = handle;
  }

  private async openAgentTranscript(sessionId: string, screenGeneration: number): Promise<void> {
    if (
      this.stopped ||
      !this.options.surfaceHost ||
      screenGeneration !== this.tasksScreenGeneration ||
      !this.tasksScreen?.isActive() ||
      this.agentTranscriptScreen?.isActive() ||
      this.agentTranscriptLoadingGeneration === screenGeneration
    ) {
      return;
    }
    this.agentTranscriptLoadingGeneration = screenGeneration;
    try {
      const messages = await this.options.runtime.getMessages(sessionId, CHILD_HISTORY_LIMIT);
      if (
        this.stopped ||
        screenGeneration !== this.tasksScreenGeneration ||
        !this.tasksScreen?.isActive() ||
        !this.memberIds.has(sessionId)
      ) {
        return;
      }
      const transcript = new TranscriptStore();
      const projection = new TuiTurnProjection({
        transcript,
        now: () => Date.now(),
        onChange: () => undefined,
      });
      projection.hydrateHistory(messages);

      let handle: TuiFeatureScreenHandle | undefined;
      const panel = new TuiTranscriptPanel({
        source: transcript,
        onCancel: () => {
          if (handle?.close()) this.agentTranscriptScreen = undefined;
        },
        requestRender: this.options.onChanged,
        exportMetadata: {
          sessionId,
          title: this.projection.snapshot().members.find((member) => member.sessionId === sessionId)
            ?.agentName,
          exportedAtMs: Date.now(),
        },
      });
      handle = this.options.surfaceHost.pushFeature({ screen: panel, focus: panel });
      this.agentTranscriptScreen = handle;
    } catch (error) {
      this.options.onError?.(error);
    } finally {
      if (this.agentTranscriptLoadingGeneration === screenGeneration) {
        this.agentTranscriptLoadingGeneration = undefined;
      }
    }
  }

  permissionSessionScope(activeSessionId: string): ReadonlySet<string> {
    const scope = new Set<string>([activeSessionId]);
    if (this.options.currentSession()?.sessionId !== activeSessionId) return scope;
    const snapshot = this.projection.snapshot();
    if (!snapshot.rootSessionId) return scope;
    const childrenByParent = new Map<string, string[]>();
    for (const member of snapshot.members) {
      const children = childrenByParent.get(member.parentSessionId) ?? [];
      children.push(member.sessionId);
      childrenByParent.set(member.parentSessionId, children);
    }
    const stack = [activeSessionId];
    while (stack.length > 0) {
      const parentSessionId = stack.pop();
      if (!parentSessionId) continue;
      for (const childSessionId of childrenByParent.get(parentSessionId) ?? []) {
        if (scope.has(childSessionId)) continue;
        scope.add(childSessionId);
        stack.push(childSessionId);
      }
    }
    return scope;
  }

  async handleRuntimeEvent(event: TuiRuntimeEvent): Promise<void> {
    const current = this.options.currentSession();
    if (this.stopped || !current) return;
    // A newly created Session becomes current before its first Runtime lifecycle event,
    // but it does not pass through SessionFlow activation (which normally calls refresh()).
    // Adopt that root lazily so the first Turn starts background-task polling without
    // requiring the user to open /tasks first.
    if (
      !this.rootSessionId &&
      event.sessionId === current.sessionId &&
      !isTuiDelegatedSession(current) &&
      isSessionLifecycleEvent(event)
    ) {
      this.rootSessionId = current.sessionId;
    }
    const rootSessionId = this.rootSessionId;
    if (rootSessionId && event.sessionId === rootSessionId) {
      if (event.type === 'session.start') {
        this.rootLifecycleGeneration += 1;
        this.rootRunActive = true;
        this.rootRunAdoptedByPoll = false;
        this.rootSettledAtMs = undefined;
        let handoffCleared = false;
        if (event.turnId) {
          if (this.pendingNotificationTurns.has(event.turnId)) {
            this.options.adoptRuntimeTurn?.(
              rootSessionId,
              event.turnId,
              event.timestampMs ?? Date.now(),
            );
          }
          handoffCleared = this.recordObservedRootTurn(event.turnId);
        }
        if (handoffCleared) this.options.onChanged();
      }
      if (
        event.type === 'session.finish' ||
        event.type === 'session.error' ||
        event.type === 'session.abort'
      ) {
        this.rootLifecycleGeneration += 1;
        if (event.turnId) this.recordObservedRootTurn(event.turnId);
        this.rootRunActive = false;
        this.rootRunAdoptedByPoll = false;
        this.rootSettledAtMs = Date.now();
        this.backgroundTaskTerminalPollPending = true;
        if (this.options.runtime.listBackgroundTasks) {
          this.backgroundTaskListBarrier = this.backgroundTaskRequestSequence;
        }
      }
      this.scheduleBackgroundTaskPoll(current.sessionId);
    }
    if (event.type === 'session.created' && event.sessionType === 'branch') {
      // Parentless branches created while the root runs or within its settle grace window may be Bunny tasks.
      const knownParent =
        event.parentSessionId === current.sessionId ||
        event.parentSessionId === this.rootSessionId ||
        (event.parentSessionId !== undefined && this.memberIds.has(event.parentSessionId));
      if (
        (event.sessionKind === 'task' && knownParent) ||
        (this.options.bunny &&
          event.sessionKind !== 'task' &&
          (this.rootRunActive ||
            (event.parentSessionId === undefined && this.withinDispatchAdoptGrace())))
      ) {
        await this.refresh();
        return;
      }
    }
    if (!event.sessionId) return;
    if (!this.memberIds.has(event.sessionId)) {
      // A dispatched task joins the snapshot only on the next refresh, so its first
      // approval request would read as an unknown Session and be dropped. Refresh
      // and re-check rather than discard the interaction.
      if (
        this.options.bunny &&
        (event.type === 'permission.ask' || event.type === 'questionnaire.ask')
      ) {
        await this.refresh();
        // Waiting is only worth it for a question, and only for a Session that could
        // still join. The root's own decisions are never members, and a dropped approval
        // is still recoverable because `listPendingPermissions()` is re-read by scope on
        // activation. A question has no such list and nothing re-delivers its event, so
        // losing it strands the Task on a question nobody can answer.
        const adoptable =
          event.type === 'questionnaire.ask' &&
          event.sessionId !== current.sessionId &&
          event.sessionId !== this.rootSessionId;
        for (
          let attempt = 0;
          adoptable && attempt < INTERACTION_ADOPT_RETRIES && !this.memberIds.has(event.sessionId);
          attempt += 1
        ) {
          if (await this.waitBeforeInteractionAdoptRetry()) return;
          await this.refresh();
        }
      }
      if (!this.memberIds.has(event.sessionId)) return;
    }
    if (event.type === 'permission.ask') {
      this.projection.markWaiting(event.sessionId, 'Waiting for approval', event.timestampMs);
      this.publishProjection();
      return;
    }
    if (event.type === 'questionnaire.ask') {
      this.projection.markWaiting(event.sessionId, 'Waiting for answers', event.timestampMs);
      this.publishProjection();
      return;
    }
    if (event.type === 'session.finish') {
      if (this.projection.markDone(event.sessionId, event.turnId, event.timestampMs)) {
        this.publishProjection();
      }
      await this.refresh();
      return;
    }
    if (
      event.type === 'session.start' ||
      event.type === 'session.error' ||
      event.type === 'session.abort' ||
      event.type === 'session.active_run.action' ||
      event.type === 'permission.resolved' ||
      event.type === 'questionnaire.dismiss' ||
      event.type === 'questionnaire.superseded'
    ) {
      await this.refresh();
    }
  }

  private withinDispatchAdoptGrace(): boolean {
    return (
      this.rootSettledAtMs !== undefined &&
      Date.now() - this.rootSettledAtMs <= DISPATCH_ADOPT_GRACE_MS
    );
  }

  private reconcileWatchers(
    activeRuns: ReadonlyMap<string, TuiActiveRunSnapshot>,
    ownerSessionId: string,
  ): void {
    for (const [sessionId, watcher] of this.watchers) {
      const run = activeRuns.get(sessionId);
      if (
        !run?.turnId ||
        run.turnId !== watcher.turnId ||
        run.state === 'terminal' ||
        watcher.retiring
      ) {
        this.abortWatcher(watcher);
        this.watchers.delete(sessionId);
      }
    }
    for (const [sessionId, run] of activeRuns) {
      if (!run.turnId || (run.state !== 'running' && run.state !== 'decision-blocked')) continue;
      const existing = this.watchers.get(sessionId);
      if (existing?.turnId === run.turnId && !existing.retiring) continue;
      if (existing) this.abortWatcher(existing);
      const controller = new AbortController();
      const watcher: ChildWatcher = {
        sessionId,
        turnId: run.turnId,
        controller,
        retiring: false,
        task: Promise.resolve(),
      };
      watcher.task = this.consumeChildTurn(watcher, ownerSessionId).finally(() => {
        if (this.watchers.get(sessionId) === watcher) this.watchers.delete(sessionId);
      });
      this.watchers.set(sessionId, watcher);
    }
  }

  private async consumeChildTurn(watcher: ChildWatcher, ownerSessionId: string): Promise<void> {
    let afterMsgId: string | undefined;
    try {
      const messages = await this.options.runtime.getMessages(
        watcher.sessionId,
        CHILD_HISTORY_LIMIT,
      );
      if (!this.isWatcherCurrent(watcher, ownerSessionId)) return;
      this.projection.hydrateMessages(watcher.sessionId, watcher.turnId, messages, Date.now());
      afterMsgId = [...messages].reverse().find((message) => message.id)?.id;
      this.publishProjection();
    } catch {
      afterMsgId = undefined;
    }

    while (this.isWatcherCurrent(watcher, ownerSessionId)) {
      let resyncRequired = false;
      try {
        const stream = afterMsgId
          ? this.options.runtime.watchSessionTurn(
              watcher.sessionId,
              watcher.turnId,
              watcher.controller.signal,
              { afterMsgId },
            )
          : this.options.runtime.watchSessionTurn(
              watcher.sessionId,
              watcher.turnId,
              watcher.controller.signal,
            );
        for await (const event of stream) {
          if (!this.isWatcherCurrent(watcher, ownerSessionId)) return;
          if (event.type === 'resync-required') {
            resyncRequired = true;
            break;
          }
          this.projection.applyStreamEvent(watcher.sessionId, watcher.turnId, event, Date.now());
          this.publishProjection();
        }
      } catch {
        await this.scheduleWatcherRetry(watcher, ownerSessionId);
        return;
      }
      if (!resyncRequired) {
        await this.scheduleWatcherRetry(watcher, ownerSessionId);
        return;
      }
      try {
        const messages = await this.options.runtime.getMessages(
          watcher.sessionId,
          CHILD_HISTORY_LIMIT,
        );
        if (!this.isWatcherCurrent(watcher, ownerSessionId)) return;
        this.projection.hydrateMessages(watcher.sessionId, watcher.turnId, messages, Date.now());
        this.publishProjection();
      } catch {
        await this.scheduleWatcherRetry(watcher, ownerSessionId);
        return;
      }
      afterMsgId = undefined;
    }
  }

  private async scheduleWatcherRetry(watcher: ChildWatcher, ownerSessionId: string): Promise<void> {
    watcher.retiring = true;
    if (!this.isWatcherOwned(watcher, ownerSessionId)) return;
    let activeRun: TuiActiveRunSnapshot;
    try {
      activeRun = await this.options.runtime.getActiveRun(watcher.sessionId);
    } catch {
      this.scheduleTeamRefreshRetry(ownerSessionId);
      return;
    }
    if (
      !this.isWatcherOwned(watcher, ownerSessionId) ||
      activeRun.turnId !== watcher.turnId ||
      (activeRun.state !== 'running' && activeRun.state !== 'decision-blocked')
    ) {
      return;
    }
    this.scheduleTeamRefreshRetry(ownerSessionId);
  }

  private scheduleTeamRefreshRetry(ownerSessionId: string): void {
    if (
      this.watcherRetryTimer ||
      this.stopped ||
      this.options.currentSession()?.sessionId !== ownerSessionId
    ) {
      return;
    }
    const delayMs = Math.min(250 * 2 ** this.watcherRetryAttempt, 4_000);
    this.watcherRetryAttempt += 1;
    this.watcherRetryTimer = setTimeout(() => {
      this.watcherRetryTimer = undefined;
      if (this.stopped || this.options.currentSession()?.sessionId !== ownerSessionId) return;
      void this.refresh().finally(() => {
        if (this.refreshErrorReported) this.scheduleTeamRefreshRetry(ownerSessionId);
      });
    }, delayMs);
    this.watcherRetryTimer.unref?.();
  }

  private clearWatcherRetry(): void {
    this.watcherRetryAttempt = 0;
    if (this.watcherRetryTimer) clearTimeout(this.watcherRetryTimer);
    this.watcherRetryTimer = undefined;
  }

  /** Resolves true when the flow stopped while waiting, so the caller gives up. */
  private waitBeforeInteractionAdoptRetry(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.stopped), INTERACTION_ADOPT_RETRY_MS);
      timer.unref?.();
    });
  }

  private publishProjection(): void {
    this.options.onAgentTeamChanged?.(this.projection.snapshot());
    this.options.onBackgroundTasksChanged?.(this.rootBackgroundTasks());
    this.options.onChanged();
  }

  /** Human surfaces list sub-Agents as Agent Team members, not as Tasks. */
  private rootBackgroundTasks(): readonly TuiBackgroundTask[] {
    return this.backgroundTasks.filter((task) => task.kind !== 'subagent');
  }

  private async refreshBackgroundTasks(
    rootSessionId: string,
    ownerSessionId: string,
  ): Promise<boolean> {
    const list = this.options.runtime.listBackgroundTasks;
    if (!list) return false;
    const requestSequence = ++this.backgroundTaskRequestSequence;
    let tasks: readonly TuiBackgroundTask[];
    try {
      tasks = await (this.options.machineStatus
        ? list.call(this.options.runtime, rootSessionId, { machineStatus: true })
        : list.call(this.options.runtime, rootSessionId));
    } catch {
      return false;
    }
    if (
      this.stopped ||
      requestSequence !== this.backgroundTaskRequestSequence ||
      this.rootSessionId !== rootSessionId ||
      this.options.currentSession()?.sessionId !== ownerSessionId
    ) {
      return false;
    }
    const barrierCleared =
      this.backgroundTaskListBarrier !== undefined &&
      requestSequence > this.backgroundTaskListBarrier;
    if (barrierCleared) this.backgroundTaskListBarrier = undefined;
    const handoffChanged = this.reconcileNotificationHandoffs(tasks);
    if (sameBackgroundTasks(this.backgroundTasks, tasks)) {
      // Unchanged Tasks only need the status line to drop its settle barrier or handoff change.
      if (barrierCleared || handoffChanged) this.options.onChanged();
      return false;
    }
    this.backgroundTasks = tasks.map((task) => ({ ...task }));
    return true;
  }

  private scheduleBackgroundTaskPoll(ownerSessionId: string): void {
    if (
      this.backgroundTaskPollTimer ||
      this.backgroundTaskPollInFlight ||
      this.stopped ||
      !this.rootSessionId ||
      this.options.currentSession()?.sessionId !== ownerSessionId ||
      (!this.rootRunActive &&
        !hasPendingBackgroundTaskAttention(this.backgroundTasks) &&
        !this.hasNotificationHandoffPending() &&
        !this.backgroundTaskTerminalPollPending &&
        this.backgroundTaskListBarrier === undefined &&
        (!this.options.bunny || this.agentCounts().active === 0)) ||
      !this.options.runtime.listBackgroundTasks
    ) {
      return;
    }
    this.backgroundTaskPollTimer = setTimeout(() => {
      this.backgroundTaskPollTimer = undefined;
      void this.pollBackgroundTasks(ownerSessionId);
    }, BACKGROUND_TASK_POLL_MS);
    this.backgroundTaskPollTimer.unref?.();
  }

  private async pollBackgroundTasks(ownerSessionId: string): Promise<void> {
    const rootSessionId = this.rootSessionId;
    if (!rootSessionId || this.backgroundTaskPollInFlight || this.stopped) return;
    this.backgroundTaskPollInFlight = true;
    this.backgroundTaskTerminalPollPending = false;
    try {
      // A dispatched member can settle without a lifecycle event reaching us, and the
      // root Turn is already over, so nothing else would re-read the snapshot.
      if (
        this.options.bunny &&
        this.agentCounts().active > 0 &&
        Date.now() - this.memberSettlePollAtMs >= MEMBER_SETTLE_POLL_MS
      ) {
        this.memberSettlePollAtMs = Date.now();
        await this.refresh();
        return;
      }
      const hadPendingBeforePoll = this.pendingNotificationTurns.size > 0;
      const activePendingHandoff = this.hasNotificationHandoffPending();
      const shouldInspectRootRun = activePendingHandoff || this.rootRunAdoptedByPoll;
      const lifecycleGenBeforePoll = this.rootLifecycleGeneration;
      const [rootRun, backgroundTasksChanged] = await Promise.all([
        shouldInspectRootRun
          ? this.options.runtime.getActiveRun(rootSessionId).catch(() => undefined)
          : Promise.resolve(undefined),
        this.refreshBackgroundTasks(rootSessionId, ownerSessionId),
      ]);
      let handoffClearedByActiveRun = false;
      let adoptedRunSettledByPoll = false;
      if (rootRun !== undefined && this.rootLifecycleGeneration === lifecycleGenBeforePoll) {
        const rootRunRunning = rootRun.state === 'running' || rootRun.state === 'decision-blocked';
        if (rootRunRunning) {
          if (!this.rootRunActive) this.rootRunAdoptedByPoll = true;
          this.rootRunActive = true;
          if (rootRun.turnId) {
            if (this.pendingNotificationTurns.has(rootRun.turnId)) {
              this.options.adoptRuntimeTurn?.(rootSessionId, rootRun.turnId, Date.now());
            }
            handoffClearedByActiveRun = this.recordObservedRootTurn(rootRun.turnId);
          }
        } else if (this.rootRunAdoptedByPoll) {
          // Self-heal when a poll-adopted delivery Turn later finishes while its terminal
          // lifecycle event was also missed so 1s polling does not stay pinned open.
          this.rootRunAdoptedByPoll = false;
          this.rootRunActive = false;
          this.rootSettledAtMs = Date.now();
          if (rootRun.turnId) this.recordObservedRootTurn(rootRun.turnId);
          adoptedRunSettledByPoll = true;
        }
      }
      const handoffExpired = hadPendingBeforePoll && !this.hasNotificationHandoffPending();
      if (backgroundTasksChanged) this.publishProjection();
      else if (handoffClearedByActiveRun || handoffExpired || adoptedRunSettledByPoll) {
        this.options.onChanged();
      }
    } finally {
      this.backgroundTaskPollInFlight = false;
      this.scheduleBackgroundTaskPoll(ownerSessionId);
    }
  }

  private clearBackgroundTaskPoll(): void {
    if (this.backgroundTaskPollTimer) clearTimeout(this.backgroundTaskPollTimer);
    this.backgroundTaskPollTimer = undefined;
    this.backgroundTaskPollInFlight = false;
    this.backgroundTaskTerminalPollPending = false;
    this.backgroundTaskRequestSequence += 1;
  }

  private async resolveRootSessionId(current: TuiSession): Promise<string> {
    let session = current;
    for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
      if (!isTuiDelegatedSession(session)) return session.sessionId;
      session = await this.options.runtime.getSession(session.parentSessionId);
    }
    return session.sessionId;
  }

  private isCurrent(sequence: number, ownerSessionId: string): boolean {
    return (
      !this.stopped &&
      sequence === this.refreshSequence &&
      this.options.currentSession()?.sessionId === ownerSessionId
    );
  }

  private isWatcherCurrent(watcher: ChildWatcher, ownerSessionId: string): boolean {
    return (
      !watcher.retiring &&
      !watcher.controller.signal.aborted &&
      this.isWatcherOwned(watcher, ownerSessionId)
    );
  }

  private isWatcherOwned(watcher: ChildWatcher, ownerSessionId: string): boolean {
    return (
      !watcher.controller.signal.aborted &&
      this.watchers.get(watcher.sessionId) === watcher &&
      !this.stopped &&
      this.options.currentSession()?.sessionId === ownerSessionId
    );
  }

  private abortWatcher(watcher: ChildWatcher): void {
    watcher.controller.abort();
  }

  private resetProjection(): void {
    for (const watcher of this.watchers.values()) this.abortWatcher(watcher);
    this.watchers.clear();
    this.projection.reset();
    this.rootSessionId = undefined;
    this.memberIds = new Set();
    this.backgroundTasks = [];
    this.rootRunActive = false;
    this.rootRunAdoptedByPoll = false;
    this.rootLifecycleGeneration += 1;
    this.rootSettledAtMs = undefined;
    this.backgroundTaskListBarrier = undefined;
    this.clearNotificationHandoffTracking();
    this.clearWatcherRetry();
    this.clearBackgroundTaskPoll();
    this.options.onAgentTeamChanged?.(this.projection.snapshot());
    this.options.onBackgroundTasksChanged?.([]);
    this.tasksScreenGeneration += 1;
    if (this.teamScreen?.close()) this.teamScreen = undefined;
    if (this.tasksScreen?.close()) this.tasksScreen = undefined;
    if (this.agentTranscriptScreen?.close()) this.agentTranscriptScreen = undefined;
    this.agentTranscriptLoadingGeneration = undefined;
  }

  private reportRefreshError(error: unknown): void {
    if (this.refreshErrorReported) return;
    this.refreshErrorReported = true;
    this.options.onError?.(error);
  }

  private clearNotificationHandoffTracking(): void {
    this.observedRootTurnIds.clear();
    this.liveObservedTaskIds.clear();
    this.settledTaskDeliveryTurns.clear();
    this.pendingNotificationTurns.clear();
  }

  private rememberObservedRootTurn(turnId: string): void {
    this.observedRootTurnIds.add(turnId);
    if (this.observedRootTurnIds.size > OBSERVED_ROOT_TURN_MEMORY) {
      const oldest = this.observedRootTurnIds.values().next().value;
      if (oldest !== undefined) this.observedRootTurnIds.delete(oldest);
    }
  }

  private recordObservedRootTurn(turnId: string): boolean {
    const cleared = this.pendingNotificationTurns.delete(turnId);
    this.rememberObservedRootTurn(turnId);
    return cleared;
  }

  private pruneExpiredNotificationHandoffs(nowMs: number): boolean {
    let changed = false;
    for (const [turnId, sinceMs] of this.pendingNotificationTurns) {
      if (nowMs - sinceMs >= NOTIFICATION_HANDOFF_MAX_MS) {
        this.pendingNotificationTurns.delete(turnId);
        // Record the expired delivery Turn so late sibling Task rows bound to the same Turn skip it.
        this.rememberObservedRootTurn(turnId);
        if (this.options.machineStatus) {
          writeTuiAutomationDiagnostic(
            `[mcode-tui] automation status: notification handoff expired without Turn start ` +
              `after ${nowMs - sinceMs}ms (limit ${NOTIFICATION_HANDOFF_MAX_MS}ms, ` +
              `session=${this.rootSessionId ?? 'none'}, deliveryTurn=${turnId})`,
          );
        }
        changed = true;
      }
    }
    return changed;
  }

  private reconcileNotificationHandoffs(nextTasks: readonly TuiBackgroundTask[]): boolean {
    const nowMs = Date.now();
    let changed = this.pruneExpiredNotificationHandoffs(nowMs);
    const knownBefore = new Set(this.backgroundTasks.map((task) => task.taskId));
    const liveSessionObserved = this.rootRunActive || this.rootSettledAtMs !== undefined;
    for (const task of this.backgroundTasks) {
      if (isActiveTaskStatus(task.status) || owesNotification(task)) {
        this.liveObservedTaskIds.add(task.taskId);
        this.settledTaskDeliveryTurns.delete(task.taskId);
      }
    }
    for (const task of nextTasks) {
      if (isActiveTaskStatus(task.status) || owesNotification(task)) {
        this.liveObservedTaskIds.add(task.taskId);
        this.settledTaskDeliveryTurns.delete(task.taskId);
        continue;
      }
      const deliveryTurnId =
        task.notification?.state === 'settled' ? task.notification.turnId : undefined;
      if (!deliveryTurnId) continue;
      const previousSettledTurnId = this.settledTaskDeliveryTurns.get(task.taskId);
      if (previousSettledTurnId === deliveryTurnId) continue;
      // Cold-attached history rows already settled before TUI observed any live root activity
      // or saw the Task active/pending must not hold the status line open; if Runtime later
      // rebinds an already-seen settled Task to a different `deliveryTurnId` during a live
      // Session, treat that rebind as a live transition too.
      const transitionedLive =
        this.liveObservedTaskIds.has(task.taskId) ||
        (liveSessionObserved &&
          (previousSettledTurnId !== undefined || !knownBefore.has(task.taskId)));
      // Consume this `(taskId, deliveryTurnId)` pair permanently for the current root Session
      // view so FIFO eviction from `observedRootTurnIds` after 256 later root Turns can never
      // re-arm an already delivered or expired Task row.
      this.settledTaskDeliveryTurns.set(task.taskId, deliveryTurnId);
      this.liveObservedTaskIds.delete(task.taskId);
      if (!transitionedLive || this.observedRootTurnIds.has(deliveryTurnId)) continue;
      if (!this.pendingNotificationTurns.has(deliveryTurnId)) {
        this.pendingNotificationTurns.set(deliveryTurnId, nowMs);
        changed = true;
      }
    }
    return changed;
  }
}

function isSessionLifecycleEvent(
  event: TuiRuntimeEvent,
): event is Extract<
  TuiRuntimeEvent,
  { readonly type: 'session.start' | 'session.finish' | 'session.error' | 'session.abort' }
> {
  return (
    event.type === 'session.start' ||
    event.type === 'session.finish' ||
    event.type === 'session.error' ||
    event.type === 'session.abort'
  );
}

function latestSuccessfulTurnId(messages: readonly TuiMessage[]): string | undefined {
  const latestTurnId = [...messages].reverse().find((message) => message.turnId)?.turnId;
  if (!latestTurnId) return undefined;
  return messages.some(
    (message) =>
      message.turnId === latestTurnId &&
      message.role === 'assistant' &&
      message.finishReason?.toLocaleLowerCase() === 'stop',
  )
    ? latestTurnId
    : undefined;
}

function sameBackgroundTasks(
  left: readonly TuiBackgroundTask[],
  right: readonly TuiBackgroundTask[],
): boolean {
  return (
    left.length === right.length &&
    left.every((task, index) => {
      const candidate = right[index];
      return (
        candidate !== undefined &&
        task.taskId === candidate.taskId &&
        task.kind === candidate.kind &&
        task.status === candidate.status &&
        task.description === candidate.description &&
        task.command === candidate.command &&
        task.updatedAtMs === candidate.updatedAtMs &&
        task.deliveredAtMs === candidate.deliveredAtMs &&
        task.lastError === candidate.lastError &&
        task.foreground === candidate.foreground &&
        task.childSessionId === candidate.childSessionId &&
        task.notification?.state === candidate.notification?.state &&
        task.notification?.turnId === candidate.notification?.turnId
      );
    })
  );
}

function hasPendingBackgroundTaskAttention(tasks: readonly TuiBackgroundTask[]): boolean {
  return tasks.some(
    (task) =>
      isActiveTaskStatus(task.status) ||
      (task.notification ? owesNotification(task) : task.deliveredAtMs === undefined),
  );
}

function isActiveTaskStatus(status: TuiBackgroundTask['status']): boolean {
  return status === 'queued' || status === 'running' || status === 'stopping';
}

/** Terminal Task whose root notification is not settled yet. */
function owesNotification(task: TuiBackgroundTask): boolean {
  return task.notification?.state === 'pending';
}
