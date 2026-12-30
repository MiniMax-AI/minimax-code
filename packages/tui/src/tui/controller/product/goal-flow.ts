import type { TuiGoalPort, TuiGoalResume } from '../../../runtime/port.js';
import type { TuiThreadGoalEvent } from '../../../types/runtime-events.js';
import {
  parseTuiThreadGoalCommand,
  TUI_THREAD_GOAL_COMMAND_HELP,
} from '../../../application/thread-goal-command.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import type { TuiComposerDraft, TuiComposerDraftSnapshot } from '../../features/composer/draft.js';
import {
  formatGoalCompletionReceipt,
  formatGoalResumeReport,
  formatGoalSummary,
  type TuiGoalBanner,
} from '../../features/goal/banner.js';
import type { TuiSurfaceHost } from '../../shell/surface-host.js';
import type { Editor } from '../../widgets/editor/editor.js';

export type TuiGoalCommandDisposition = 'consumed' | 'retained';

export interface TuiGoalFlowOptions {
  readonly runtime: TuiGoalPort;
  readonly currentSessionId: () => string | undefined;
  readonly ensureSessionId?: () => Promise<string | undefined>;
  readonly banner: TuiGoalBanner;
  readonly composerDraft: TuiComposerDraft;
  readonly editor: Editor;
  readonly surfaceHost: TuiSurfaceHost;
  readonly append: (content: string, kind?: 'warning' | 'error') => void;
  readonly setHint: (message: string | undefined) => void;
  readonly onChanged: () => void;
  /**
   * Attach the live view to the Goal Turn a resume started, so its output shows
   * even when the Turn's start event was missed (a reconnecting event stream).
   * Adoption is idempotent for a Turn that is already attached.
   */
  readonly adoptRuntimeTurn?: (sessionId: string, turnId: string, acceptedAtMs: number) => void;
  /** Whether a response is still in flight for the active Session. */
  readonly hasLiveRun?: () => boolean;
  /**
   * Whether that response is the Goal's own Turn. Pausing or clearing a Goal
   * stops its own running Turn (GOAL-04), so only another response keeps
   * running and gets the Esc hint, until it ends ({@link settleGoalLiveRunHint}).
   */
  readonly liveRunIsGoalTurn?: () => boolean;
}

/**
 * A resume whose Goal Turn was queued behind work already running in the
 * Session. Its report waits until that Goal Turn really starts (spec §13).
 */
interface PendingGoalResume {
  readonly sessionId: string;
  readonly goal: TuiGoalResume['goal'];
}

/** Suffix for Goal hints issued while a response is still running. */
export const TUI_GOAL_LIVE_RUN_HINT_SUFFIX =
  'The current response keeps running; press Esc to interrupt it.';

export class TuiGoalFlow {
  private refreshSequence = 0;
  private readonly announcedCompletedGoalIds = new Set<string>();
  private pendingResume: PendingGoalResume | undefined;

  constructor(private readonly options: TuiGoalFlowOptions) {}

  async execute(rawArgs: string): Promise<TuiGoalCommandDisposition> {
    const intent = parseTuiThreadGoalCommand(rawArgs);
    if (intent.kind === 'help') {
      this.options.append(TUI_THREAD_GOAL_COMMAND_HELP);
      return 'consumed';
    }
    if (intent.kind === 'error') {
      this.options.append(intent.message, 'warning');
      return 'retained';
    }
    const captured = this.options.composerDraft.capture();

    try {
      let sessionId = this.options.currentSessionId();
      if (!sessionId && intent.kind === 'create') {
        sessionId = await this.options.ensureSessionId?.();
      }
      if (!sessionId) {
        this.options.append(
          intent.kind === 'create'
            ? "Couldn't create a Session for this Goal. Retry after the Runtime recovers."
            : 'Start or resume a Session before managing its Goal.',
          'warning',
        );
        return 'retained';
      }
      const operationSequence = ++this.refreshSequence;
      if (!this.options.runtime.isGoalEnabled()) {
        this.options.append('Thread Goal is disabled in the current Runtime.', 'warning');
        return 'retained';
      }
      const existing = await this.options.runtime.getGoal(sessionId);
      if (!this.canProjectOperation(sessionId, operationSequence)) return 'consumed';
      if (intent.kind === 'create') {
        return await this.setObjective(
          sessionId,
          intent.objective,
          intent.tokenBudget,
          existing,
          operationSequence,
          captured,
        );
      }
      if (!existing) {
        this.options.append('No Goal exists for the active Session.', 'warning');
        return 'consumed';
      }
      if (intent.kind === 'view') {
        this.options.append(formatGoalSummary(existing));
        return 'consumed';
      }
      if (intent.kind === 'budget') {
        const updated = await this.options.runtime.patchGoal(sessionId, {
          tokenBudget: intent.tokenBudget,
        });
        if (this.canProjectOperation(sessionId, operationSequence)) {
          this.options.banner.setGoal(updated);
          this.options.setHint(
            intent.tokenBudget === null ? 'Goal budget cleared.' : 'Goal budget updated.',
          );
          this.options.onChanged();
        }
        return 'consumed';
      }
      if (intent.kind === 'edit') {
        this.options.editor.setText(`/goal ${existing.objective}`);
        this.options.surfaceHost.setChatFocus(this.options.editor);
        this.options.setHint('Edit the Goal objective, then press Enter.');
        this.options.onChanged();
        return 'consumed';
      }
      if (intent.kind === 'clear') {
        // Deleting the Goal stops no Turn: a Goal Turn runs on as an ordinary one.
        const keepsRunning = Boolean(this.options.hasLiveRun?.());
        await this.options.runtime.clearGoal(sessionId);
        if (this.canProjectOperation(sessionId, operationSequence)) {
          this.options.banner.setGoal(undefined);
        }
        this.reportOperation(sessionId, withLiveRunNotice('Goal cleared.', keepsRunning));
        return 'consumed';
      }
      if (intent.kind === 'resume' && existing.status === 'budget_limited') {
        // The resume failed: report it as an error (spec §13), not a warning.
        this.options.append(
          'This Goal reached its limits. Edit it with /goal edit to set new limits and continue.',
          'error',
        );
        return 'consumed';
      }
      if (intent.kind === 'resume') {
        await this.resumeAndReport(sessionId, () =>
          this.canProjectOperation(sessionId, operationSequence),
        );
        return 'consumed';
      }
      const keepsRunning = this.responseOutlivesGoalStop();
      const updated = await this.options.runtime.patchGoal(sessionId, { status: 'paused' });
      if (this.canProjectOperation(sessionId, operationSequence)) {
        this.options.banner.setGoal(updated);
      }
      this.reportOperation(sessionId, withLiveRunNotice('Goal paused.', keepsRunning));
      return 'consumed';
    } catch (error) {
      this.appendFailure(error, intent.kind === 'resume');
      return 'retained';
    }
  }

  /**
   * Sampled before a pause: the Goal Turn it stops can still look live when
   * Runtime answers, and a queued message that starts once it stops is new
   * work, not the response the user saw running.
   */
  private responseOutlivesGoalStop(): boolean {
    return Boolean(this.options.hasLiveRun?.()) && !this.options.liveRunIsGoalTurn?.();
  }

  /**
   * `/retry` on a stopped Goal is `/goal resume` (spec §13): it resumes that
   * Goal and never starts an ordinary continuation that is not bound to it.
   */
  async resumeForRetry(): Promise<'not-applicable' | 'resumed' | 'failed'> {
    const sessionId = this.options.currentSessionId();
    if (!sessionId || !this.canResumeForRetry()) return 'not-applicable';
    const sequence = ++this.refreshSequence;
    try {
      await this.resumeAndReport(sessionId, () => this.canProjectOperation(sessionId, sequence));
      return 'resumed';
    } catch (error) {
      this.appendFailure(error, true);
      return 'failed';
    }
  }

  /** `/retry` resumes the current Session's stopped Goal (spec §13), whatever failed. */
  canResumeForRetry(): boolean {
    const goal = this.options.banner.getGoal();
    const sessionId = this.options.currentSessionId();
    return Boolean(
      goal && sessionId && goal.sessionId === sessionId && RETRY_RESUMES_GOAL.has(goal.status),
    );
  }

  /**
   * Resume and say what really happened (spec §6, §13): `Goal resumed.` once a
   * Goal Turn started, the wait text when the Goal waits, and where the Goal is
   * when it was not resumed. A failed resume rejects and is reported by the
   * caller.
   *
   * A Goal Turn queued behind work already running in the Session has not
   * started yet: its report waits for the Goal events that show it start (see
   * {@link settlePendingResume}). The resume itself publishes Goal events that
   * can arrive before its answer, so the latest one and the answer's own Goal
   * are settled at once in case the Goal Turn already began, waits or stopped.
   */
  private async resumeAndReport(sessionId: string, canProject: () => boolean): Promise<void> {
    if (typeof this.options.runtime.resumeGoal !== 'function') {
      const updated = await this.options.runtime.patchGoal(sessionId, { status: 'active' });
      if (canProject()) this.options.banner.setGoal(updated);
      this.reportOperation(sessionId, 'Goal resumed.');
      return;
    }
    const resumed = await this.options.runtime.resumeGoal(sessionId);
    if (this.options.currentSessionId() !== sessionId) return;
    const latest = this.options.banner.getGoal();
    if (canProject()) {
      this.options.banner.setGoal(resumed.goal.status === 'complete' ? undefined : resumed.goal);
    }
    if (resumed.outcome === 'queued' && hasRequestAccounting(resumed.goal)) {
      // What happened to the Goal may already be known: its events can arrive
      // before this answer, and the answer's Goal is read after the hand-off.
      // Settle from both at once; one older than the resume is ignored.
      this.pendingResume = { sessionId, goal: resumed.goal };
      if (latest?.goalId === resumed.goal.goalId) this.settlePendingResume(latest);
      this.settlePendingResume(resumed.goal);
      this.options.onChanged();
      return;
    }
    this.pendingResume = undefined;
    this.options.append(
      formatGoalResumeReport(resumed),
      resumed.outcome === 'not_resumed' ? 'warning' : undefined,
    );
    if (resumed.outcome === 'started' && resumed.turnId) {
      this.options.adoptRuntimeTurn?.(sessionId, resumed.turnId, Date.now());
    }
    this.options.onChanged();
  }

  /**
   * Finish the report of a queued resume from a newer state of its Goal. A
   * Goal Turn reserves its first request before anything else happens to the
   * Goal, and request counts move only for Goal main execution, so their
   * growth since the resume means the Goal Turn started; its output already
   * reaches the live view through the Session's own events. Before that, a
   * wait reports its text, a stop reports where the Goal is, and an edit or
   * another Goal ends the report silently.
   */
  private settlePendingResume(goal: TuiGoalResume['goal']): void {
    const pending = this.pendingResume;
    if (!pending || goal.sessionId !== pending.sessionId) return;
    if (goal.goalId !== pending.goal.goalId) {
      this.pendingResume = undefined;
      return;
    }
    if (goal.updatedAt < pending.goal.updatedAt) return;
    if (goalTurnStarted(pending.goal, goal)) {
      this.pendingResume = undefined;
      this.options.append(formatGoalResumeReport({ goal, outcome: 'started' }));
      return;
    }
    if (goal.status !== 'active') {
      this.pendingResume = undefined;
      this.options.append(formatGoalResumeReport({ goal, outcome: 'not_resumed' }), 'warning');
      return;
    }
    if (goal.updatedAt > pending.goal.updatedAt) {
      this.pendingResume = undefined;
      return;
    }
    if (goal.executionWait) {
      this.pendingResume = undefined;
      this.options.append(formatGoalResumeReport({ goal, outcome: 'waiting' }));
    }
  }

  async refresh(sessionId = this.options.currentSessionId()): Promise<void> {
    const sequence = ++this.refreshSequence;
    if (!sessionId) {
      this.options.banner.setGoal(undefined);
      return;
    }
    try {
      if (!this.options.runtime.isGoalEnabled()) {
        if (sequence === this.refreshSequence) this.options.banner.setGoal(undefined);
        return;
      }
      const goal = await this.options.runtime.getGoal(sessionId);
      if (sequence === this.refreshSequence && this.options.currentSessionId() === sessionId) {
        this.options.banner.setGoal(goal?.status === 'complete' ? undefined : goal);
        this.options.onChanged();
      }
    } catch {
      if (sequence === this.refreshSequence && this.options.currentSessionId() === sessionId) {
        this.options.banner.setGoal(undefined);
      }
    }
  }

  reset(): void {
    this.refreshSequence += 1;
    this.pendingResume = undefined;
    this.options.banner.setGoal(undefined);
  }

  project(event: TuiThreadGoalEvent): void {
    if (event.sessionId !== this.options.currentSessionId()) return;
    this.refreshSequence += 1;
    if (event.type === 'thread_goal.updated') {
      this.settlePendingResume(event.goal);
      if (event.goal.status === 'complete') {
        this.options.banner.setGoal(undefined);
        if (!this.announcedCompletedGoalIds.has(event.goal.goalId)) {
          this.announcedCompletedGoalIds.add(event.goal.goalId);
          this.options.append(formatGoalCompletionReceipt(event.goal));
        }
      } else {
        this.options.banner.setGoal(event.goal);
      }
    } else if (
      !this.options.banner.getGoal() ||
      this.options.banner.getGoal()?.goalId === event.goalId
    ) {
      if (this.pendingResume?.goal.goalId === event.goalId) this.pendingResume = undefined;
      this.options.banner.setGoal(undefined);
    }
    this.options.onChanged();
  }

  private async setObjective(
    sessionId: string,
    objective: string,
    tokenBudget: number | null | undefined,
    existing: Awaited<ReturnType<TuiGoalPort['getGoal']>>,
    operationSequence: number,
    captured: TuiComposerDraftSnapshot,
  ): Promise<TuiGoalCommandDisposition> {
    if (existing && existing.status !== 'complete') {
      if (captured.attachments.length > 0) {
        this.options.append(
          'Goal kickoff attachments are immutable. Remove the attachments to edit this Goal, or clear it and start a new Goal.',
          'warning',
        );
        return 'retained';
      }
      const updated = await this.options.runtime.patchGoal(sessionId, {
        objective,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      });
      if (this.canProjectOperation(sessionId, operationSequence)) {
        this.options.banner.setGoal(updated);
        this.options.setHint('Goal objective updated.');
        this.options.onChanged();
      }
      return 'consumed';
    }

    let reserved: TuiComposerDraftSnapshot | undefined;
    try {
      reserved = captured;
      this.options.composerDraft.reserveSubmission(captured);
      const created = await this.options.runtime.createGoal({
        sessionId,
        objective,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
        ...(captured.attachments.length > 0 ? { attachments: captured.attachments } : {}),
      });
      if (this.canProjectOperation(sessionId, operationSequence)) {
        this.options.banner.setGoal(created);
        this.options.setHint('Goal started.');
        this.options.onChanged();
      }
      await this.options.composerDraft.completeSubmission(reserved).catch((error: unknown) => {
        this.options.append(
          formatTuiActionFailure(error, {
            summary: "Couldn't clean up the submitted Goal attachments.",
            nextStep: 'The Goal was still created.',
          }),
          'warning',
        );
      });
      return 'consumed';
    } catch (error) {
      if (reserved) this.options.composerDraft.restoreSubmission(reserved);
      throw error;
    }
  }

  private canProjectOperation(sessionId: string, sequence: number): boolean {
    return sequence === this.refreshSequence && this.options.currentSessionId() === sessionId;
  }

  /**
   * Confirm a pause or clear the user asked for. Both stop the running Goal
   * Turn before Runtime answers, so the Goal events of that stop arrive first
   * and advance the refresh sequence; only a Session switch drops the report.
   */
  private reportOperation(sessionId: string, hint: string): void {
    if (this.options.currentSessionId() !== sessionId) return;
    this.options.setHint(hint);
    this.options.onChanged();
  }

  private appendFailure(error: unknown, resuming = false): void {
    this.options.append(
      formatTuiActionFailure(error, {
        summary: resuming ? "Couldn't resume the Goal." : "Couldn't update the Goal.",
        nextStep: 'Retry /goal after the Runtime recovers.',
        preservation: 'Your draft is preserved.',
      }),
      'error',
    );
  }
}

function hasRequestAccounting(goal: TuiGoalResume['goal']): boolean {
  return goal.accountingVersion === 2;
}

/**
 * Whether the Goal's main execution reserved or counted a request since the
 * resume: only a Goal Turn started after it can do that.
 */
function goalTurnStarted(resumed: TuiGoalResume['goal'], now: TuiGoalResume['goal']): boolean {
  if (!hasRequestAccounting(now)) return false;
  const counted = (goal: TuiGoalResume['goal']) => goal.requestsUsed ?? 0;
  const reserved = (goal: TuiGoalResume['goal']) => goal.reservedRequests ?? 0;
  return counted(now) > counted(resumed) || reserved(now) > reserved(resumed);
}

/** Goal states `/retry` resumes instead of retrying the last message. */
const RETRY_RESUMES_GOAL: ReadonlySet<string> = new Set(['paused', 'usage_limited', 'blocked']);

function withLiveRunNotice(message: string, keepsRunning: boolean): string {
  return keepsRunning ? `${message} ${TUI_GOAL_LIVE_RUN_HINT_SUFFIX}` : message;
}

/**
 * A Goal hint that said a response keeps running, once no response is live:
 * the Goal part stays, the Esc advice goes. Undefined for any other hint.
 */
export function settleGoalLiveRunHint(hint: string | undefined): string | undefined {
  const notice = ` ${TUI_GOAL_LIVE_RUN_HINT_SUFFIX}`;
  return hint?.endsWith(notice) ? hint.slice(0, -notice.length) : undefined;
}
