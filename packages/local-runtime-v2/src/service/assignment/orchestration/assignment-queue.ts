import { HarnessError } from '../../external-harness/index.js';
import {
  dispatchAttachments,
  unreadableDispatchAttachments,
} from '../../../infra/conversation/dispatch-attachments.js';
import { settleInBackground } from '../../../infra/async/settle.js';
import { missingTaskAttachments } from '../../coordinator-text/index.js';
import {
  isRemoteAssignment,
  stoppedByRestart,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import { resolveAssignmentTaskSession } from '../boundary/index.js';
import {
  EXECUTING_ASSIGNMENT_STATES,
  MAX_ACTIVE_ASSIGNMENTS,
  WAITING_ASSIGNMENT_STATES,
  type AssignmentOptions,
  type AssignmentStallSignal,
} from '../contracts.js';

/**
 * User-wide admission of assigned tasks: how many of the user's slots are in
 * use across all task spaces, starting queued tasks (oldest first, whatever
 * their space) when a slot frees up, and recording a queued start that failed.
 *
 * Not synchronized. `AssignmentService` owns the only instance and calls it
 * only inside its `serialize()` lock, so every read-then-start runs under the
 * same lock as the writes that change the occupancy.
 */
export class AssignmentQueue {
  /** Submitted starts whose turn may not be visible in the status facts yet. */
  private readonly admitted = new Set<string>();
  /** Tasks whose turn ended, even if the status facts still report it active. */
  private readonly terminal = new Set<string>();

  constructor(
    private readonly options: AssignmentOptions,
    private readonly deps: {
      readonly require: (id: string) => Promise<SessionRecord>;
      readonly origin: (caller: SessionRecord) => Promise<unknown>;
      readonly mark: (id: string) => void;
      readonly reportFailed?: (signal: AssignmentStallSignal) => void;
    },
  ) {}

  /** Whether a new task, in any space, has to wait for a free slot. */
  async isFull(): Promise<boolean> {
    return (await this.occupied()) >= MAX_ACTIVE_ASSIGNMENTS;
  }

  /** Place a task queued now takes among all waiting tasks, across spaces (1-based). */
  async position(): Promise<number> {
    const waiting = await this.options.tasks.list({ archived: false, pendingStart: true });
    return waiting.filter(({ assignment }) => !assignment.completion).length + 1;
  }

  isAdmitted(sessionId: string) {
    return this.admitted.has(sessionId);
  }

  /** The task was closed: it no longer holds a slot. */
  closed(sessionId: string): void {
    this.admitted.delete(sessionId);
    const forget = this.options.quotaAutoResume?.forgetSession;
    if (forget) settleInBackground(Promise.resolve(forget(sessionId)));
  }

  /** The task's turn ended: it no longer holds a slot until it starts again. */
  ended(sessionId: string): void {
    this.admitted.delete(sessionId);
    this.terminal.add(sessionId);
  }

  /** A real turn started in the task. */
  turnStarted(sessionId: string): void {
    this.terminal.delete(sessionId);
  }

  /**
   * Starts the task's round carrying the files at `attachments` into its own Session.
   *
   * This takes paths rather than built attachments on purpose. `dispatchAttachments` is the
   * only thing that turns a path into an attachment, and it never emits an `assetId`:
   * registration reuses an asset whose id and path already resolve, and asset reads are
   * filtered by Session, so an inherited id would leave the task pointing at an asset it
   * cannot read. Taking paths makes that mistake impossible here rather than merely
   * discouraged.
   */
  async submit(
    session: SessionRecord,
    content: string,
    caller: SessionRecord,
    { attachments, dispatchId }: { attachments: readonly string[]; dispatchId?: string },
  ): Promise<void> {
    this.admitted.add(session.sessionId);
    this.terminal.delete(session.sessionId);
    try {
      await this.options.conversation.ingress.submit({
        sessionId: session.sessionId,
        source: 'communication',
        ...(dispatchId ? { clientRequestId: dispatchId, dedupeKey: dispatchId } : {}),
        allowQueue: true,
        message: {
          content,
          attachments: dispatchAttachments(attachments),
          origin: await this.deps.origin(caller),
        },
      });
    } catch (error) {
      this.admitted.delete(session.sessionId);
      throw error;
    }
  }

  /**
   * Resumes a restart-interrupted task via system-level turn continuation without writing a
   * synthetic user message. Releases the slot claim when continuation is rejected or throws.
   */
  async submitContinuation(
    session: SessionRecord,
  ): Promise<{ readonly accepted: boolean; readonly reason?: string }> {
    const continueTurn = this.options.continueTurn;
    if (!continueTurn) return { accepted: false, reason: 'unavailable' };
    this.admitted.add(session.sessionId);
    this.terminal.delete(session.sessionId);
    try {
      const result = await continueTurn(session.sessionId);
      if (!result.accepted) this.admitted.delete(session.sessionId);
      return result;
    } catch (error) {
      this.admitted.delete(session.sessionId);
      throw error;
    }
  }

  async startPending(): Promise<void> {
    const queued = (await this.options.tasks.list({ archived: false, pendingStart: true }))
      .filter(({ assignment }) => assignment.pendingStart && !assignment.completion)
      .sort((a, b) => a.assignment.pendingStart!.queuedAt - b.assignment.pendingStart!.queuedAt);
    for (const session of queued) {
      if (this.admitted.has(session.sessionId)) continue;
      try {
        await this.startQueued(session.sessionId);
      } catch (error) {
        try {
          await this.failPending(session.sessionId, error);
        } catch (failure) {
          this.options.logger.warn(
            { error: failure, sessionId: session.sessionId },
            'Assignment pending start failure could not be recorded',
          );
        }
      }
    }
  }

  /**
   * Auto-resumes a restart-interrupted open task via system-level turn continuation (at most once
   * per assignment `assignedAt`), respecting global concurrency slots.
   */
  async continueAfterRestart(sessionId: string): Promise<'started' | 'queued' | 'fallback'> {
    if (!this.options.continueTurn) return 'fallback';
    const assignment = await this.options.tasks.get(sessionId);
    if (!assignment || isRemoteAssignment(assignment)) return 'fallback';
    const session = await resolveAssignmentTaskSession(this.options, sessionId, assignment);
    if (!session) return 'fallback';
    if (this.excludeExternalRestart(session, assignment)) return 'fallback';
    if (this.hasQueuedRestartContinuation(session, assignment))
      return this.restoreQueuedContinuation(session);
    if (!this.isRestartContinuationEligible(session, assignment)) return 'fallback';
    if (await this.hasPendingUserGate(session)) return 'fallback';
    const nextRetries = { assignedAt: assignment.assignedAt, count: 1 };
    return (await this.isFull())
      ? this.queueRestartContinuation(sessionId, assignment, nextRetries)
      : this.startRestartContinuation(session, assignment, nextRetries);
  }

  private async restoreQueuedContinuation(session: SessionRecord): Promise<'queued' | 'fallback'> {
    if (await this.hasPendingUserGate(session)) {
      await this.options.tasks.clearPendingStart(session.sessionId);
      return 'fallback';
    }
    this.deps.mark(session.sessionId);
    return 'queued';
  }

  private hasQueuedRestartContinuation(
    session: SessionRecord,
    assignment: NonNullable<Awaited<ReturnType<AssignmentOptions['tasks']['get']>>>,
  ): boolean {
    if (session.archived || !stoppedByRestart(session)) return false;
    return !assignment.completion && assignment.pendingStart?.mode === 'continuation';
  }

  private async hasPendingUserGate(session: SessionRecord): Promise<boolean> {
    const status = await this.options.facts.status(session);
    if (status.pendingPermissionCount > 0 || status.pendingQuestionCount > 0) return true;
    return (await this.options.facts.hasPendingQuestion?.(session)) === true;
  }

  private isRestartContinuationEligible(
    session: SessionRecord,
    assignment: NonNullable<Awaited<ReturnType<AssignmentOptions['tasks']['get']>>>,
  ): boolean {
    if (session.archived || !stoppedByRestart(session)) return false;
    if (assignment.completion || assignment.pendingStart) return false;
    const spent =
      assignment.restartRetries?.assignedAt === assignment.assignedAt
        ? assignment.restartRetries.count
        : 0;
    return spent < 1;
  }

  private async queueRestartContinuation(
    sessionId: string,
    assignment: NonNullable<Awaited<ReturnType<AssignmentOptions['tasks']['get']>>>,
    restartRetries: { readonly assignedAt: number; readonly count: number },
  ): Promise<'queued' | 'fallback'> {
    const queued = await this.options.tasks.recordRestartRetry(sessionId, assignment, {
      restartRetries,
      pendingStart: { content: '', queuedAt: this.options.nowMs(), mode: 'continuation' },
    });
    if (!queued) return 'fallback';
    this.deps.mark(sessionId);
    return 'queued';
  }

  private async startRestartContinuation(
    session: SessionRecord,
    assignment: NonNullable<Awaited<ReturnType<AssignmentOptions['tasks']['get']>>>,
    restartRetries: { readonly assignedAt: number; readonly count: number },
  ): Promise<'started' | 'fallback'> {
    const recorded = await this.options.tasks.recordRestartRetry(session.sessionId, assignment, {
      restartRetries,
    });
    if (!recorded) return 'fallback';
    try {
      const result = await this.submitContinuation(session);
      if (!result.accepted) return 'fallback';
      this.deps.mark(session.sessionId);
      return 'started';
    } catch (error) {
      this.options.logger.warn(
        {
          sessionId: session.sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
        'Restart auto-continuation failed; falling back to Bunny report',
      );
      return 'fallback';
    }
  }

  /**
   * A slot is held only by work that executes: a running turn or a submitted
   * message about to start. Waiting for the user, a failed or stopped turn and
   * a finished turn under review hold none. An admitted task counts until its
   * turn starts, since its state can still read the previous turn's result.
   * Every open task counts, whatever its space, including one whose space link
   * is gone.
   */
  private async occupied(): Promise<number> {
    let count = 0;
    for (const { sessionId, assignment } of await this.options.tasks.list({ archived: false })) {
      if (assignment.completion || (assignment.pendingStart && !this.admitted.has(sessionId)))
        continue;
      if (isRemoteAssignment(assignment)) {
        // 这里持有派单锁。远端状态由事件和轮询更新，不能等 SSH 请求。
        const state =
          this.options.remote?.facts.cachedSlotState(sessionId, assignment) ?? 'running';
        if (!this.terminal.has(sessionId) && EXECUTING_ASSIGNMENT_STATES.has(state)) count++;
      } else if (await this.holdsSlot(sessionId)) count++;
    }
    return count;
  }

  private async holdsSlot(sessionId: string): Promise<boolean> {
    const admitted = this.admitted.has(sessionId);
    if (!admitted && this.terminal.has(sessionId)) return false;
    const session = await this.options.sessions.get(sessionId);
    if (!session || session.archived) return false;
    const { state } = await this.options.facts.status(session);
    return admitted
      ? !WAITING_ASSIGNMENT_STATES.has(state)
      : EXECUTING_ASSIGNMENT_STATES.has(state);
  }

  private isExternal(id: string, assignment: SessionAssignment) {
    return Boolean(assignment.external || this.options.externalHarness?.ledger.binding(id));
  }

  private excludeExternalRestart(session: SessionRecord, assignment: SessionAssignment) {
    if (!this.isExternal(session.sessionId, assignment)) return false;
    if (stoppedByRestart(session))
      this.options.externalHarness?.ledger.interrupted(session.sessionId);
    return true;
  }

  private async canStart(
    session: SessionRecord,
    assignment: SessionAssignment,
    pending: NonNullable<SessionAssignment['pendingStart']>,
  ) {
    const id = session.sessionId;
    if (!this.isExternal(id, assignment)) return true;
    const service = this.options.externalHarness;
    const { dispatchId } = pending;
    if (!dispatchId || !service || !assignment.external)
      throw new HarnessError('external_binding_missing');
    const row = service.pendingDispatch(id, dispatchId);
    if (!row) {
      this.excludeExternalRestart(session, assignment);
      await this.options.tasks.clearPendingStart(id);
      this.deps.mark(id);
      return false;
    }
    if (pending.mode === 'continuation') throw new HarnessError('cannot_retry');
    await service.checkFiles(row.pluginId, row.attachments);
    return true;
  }

  private async startQueued(id: string): Promise<void> {
    const assignment = await this.options.tasks.get(id);
    if (!assignment?.pendingStart || assignment.completion || (await this.isFull())) return;
    if (isRemoteAssignment(assignment)) {
      await this.options.remote?.startQueued(id);
      return;
    }
    const current = await this.options.sessions.get(id);
    if (!current || current.archived) return;
    const spaceId = this.options.worklines.sessionSpace(id);
    if (!(await this.canStart(current, assignment, assignment.pendingStart))) return;
    if (assignment.pendingStart.mode === 'continuation') {
      await this.startQueuedContinuation(current, spaceId);
      return;
    }
    await this.startQueuedDispatch(current, assignment);
    if (!assignment.external) await this.options.tasks.clearPendingStart(id, { spaceId });
    this.deps.mark(id);
  }

  private async startQueuedContinuation(
    current: SessionRecord,
    spaceId: string | undefined,
  ): Promise<void> {
    // Clear pendingStart BEFORE submitting continuation so a crash right after acceptance
    // cannot re-run this queued continuation on the next startup and bypass the 1-retry budget.
    await this.options.tasks.clearPendingStart(current.sessionId, spaceId ? { spaceId } : {});
    this.deps.mark(current.sessionId);
    // If the user already took over this session (no longer stoppedByRestart), drop the queued continuation.
    if (!stoppedByRestart(current)) return;
    try {
      const result = await this.submitContinuation(current);
      if (!result.accepted && result.reason !== 'active-turn') {
        await this.markQueuedContinuationFailed(
          current.sessionId,
          `Restart continuation rejected: ${result.reason ?? 'unavailable'}`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.markQueuedContinuationFailed(current.sessionId, detail);
    }
  }

  private async markQueuedContinuationFailed(id: string, detail: string): Promise<void> {
    await this.options.sessions.update(id, { status: 'error', errorMessage: detail });
    this.ended(id);
    this.deps.mark(id);
  }

  private async startQueuedDispatch(
    current: SessionRecord,
    assignment: NonNullable<Awaited<ReturnType<AssignmentOptions['tasks']['get']>>>,
  ): Promise<void> {
    const caller = await this.deps.require(
      assignment.assignerWasRoot
        ? await this.options.agents.currentRoot(assignment.assignerAgentName)
        : assignment.assignerSessionId,
    );
    const { content, attachments = [], dispatchId } = assignment.pendingStart!;
    if (assignment.external) {
      if (!dispatchId) throw new HarnessError('external_binding_missing');
      await this.submit(current, content, caller, { attachments, dispatchId });
      return;
    }
    const missing = await unreadableDispatchAttachments(attachments);
    await this.submit(current, content + missingTaskAttachments(missing), caller, {
      attachments: attachments.filter((path) => !missing.includes(path)),
    });
  }

  private async failPending(id: string, error: unknown): Promise<void> {
    const assignment = (await this.options.sessions.get(id)) && (await this.options.tasks.get(id));
    if (!assignment?.pendingStart) return;
    const detail = error instanceof Error ? error.message : String(error);
    const dispatchId = assignment.pendingStart.dispatchId;
    if (dispatchId && assignment.external) {
      const ledger = this.options.externalHarness?.ledger;
      if (ledger?.get(id, dispatchId))
        ledger.transition(dispatchId, ['pre_submit'], 'failed', {
          errorCode: error instanceof HarnessError ? error.code : 'not_admitted',
        });
    }
    await this.options.tasks.clearPendingStart(id, { startFailed: true });
    await this.options.sessions.update(id, { status: 'error', errorMessage: detail });
    this.ended(id);
    this.deps.mark(id);
    this.deps.reportFailed?.({
      sessionId: id,
      turnId: '',
      key: `${id}:pending-start:${assignment.assignedAt}:failed`,
      detail,
    });
  }
}
