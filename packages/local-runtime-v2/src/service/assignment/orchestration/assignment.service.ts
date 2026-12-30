import { externalFollowUp, prepareExternal, type PrepareSendInput } from '../external/dispatch.js';
import { closeTakenOver, externalHandoff, finishHandoff } from '../external/handoff.js';
import {
  type TaskPreparation,
  validateToolModel,
  taskMessage,
  taskInstruction,
  closureReason,
} from '../task-input.js';
import path from 'node:path';
import { PEER_RUNTIME_ERROR_CODES, PeerRuntimeError } from '../../peer-runtime/index.js';
import {
  checkedAssignmentModel,
  checkComputerUseGrant,
  checkPreCreateRequirements,
  compensateClosedQuestions,
  prepareCloseQuestionsHook,
  resolveToolOverrideModel,
  saveComputerUseGrant,
  takeoverLocalOriginal,
  takeoverOriginal,
} from '../permission/task-preparation.js';
import { isManagedAssignmentSession, resolveAssignmentTaskSession } from '../boundary/index.js';
import { createRuntimeSessionId, isRemoteAssignment } from '../../session-system/index.js';
import { parseSshProjectReference } from '../remote/remote-path.js';
import { AssignmentQueue } from './assignment-queue.js';
import { AssignmentWorkspace } from './assignment-workspace.js';
import { enrichSummaryItem } from './report-assets.adapter.js';
import { heldByBackground, stopHeldRound, type OffTurnReports } from './status.service.js';
import { turnUserAttachmentPaths } from '../../../infra/conversation/dispatch-attachments.js';
import {
  assertAcceptableConclusion,
  assertBunnyAssigner,
  coded,
  refuseSend,
  stopPendingMessage,
} from '../state/assignment-refusals.js';
import { projectDirectoryOf, type ProjectTarget } from './execution-location.js';
import {
  assertTaskLimit,
  assignerSessionOf,
  cancelSpaceTasksBeforeSoftDelete,
  listAssignmentPage,
  listDispatchedTasks,
  sortTasksByDispatchOrder,
} from '../dispatched-tasks.js';
import { readReviewTarget } from '../review-target-reader.js';
import {
  buildFollowUpAssignment,
  completeRemoteAssignment,
  computeRemoteStatusFields,
  remoteDispatchAttachments,
  finishRemoteTakeover,
  requireRemoteCoordinator,
  requireRemoteSessionView,
} from '../remote/remote-assignment-helpers.js';
import type { ReviewTarget } from '../review-target.js';
import { BUNNY_AGENT_NAME } from '../../bunny/index.js';
import { ASSIGNMENT_ERROR } from '../../coordinator-text/index.js';
import {
  ASSIGNMENT_SEND_REASONS,
  isAssignedByBunny,
  type AssignmentOriginChannel,
  type AssignmentVerdict,
  type AssignmentSendReason,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import {
  acceptedWith,
  deliveredArtifacts,
  spaceLinkOf,
  type AssignmentAccepted,
  type AssignmentComputerUseGrant,
  type AssignmentCreateInput,
  type AssignmentListScope,
  type AssignmentOptions,
  type RemoteAssignmentSendInput,
  type AssignmentToolCreateInput,
  type AssignmentStatus,
  type AssignmentSummarizeInput,
  type AssignmentSummaryItem,
  type DispatchedTask,
} from '../contracts.js';
import { projectAssignmentStatus } from '../state/assignment-status-facts.js';
import { createdAssignment, makeAssignment, type TakenOver } from '../state/origin-routing.js';
import {
  prepareConclusion,
  type ConclusionPorts,
  type PreparedConclusion,
} from '../state/conclusion-facts.js';
import { AssignmentVerdictWiring } from '../verdict/verdict-wiring.js';
import * as textReview from '../text-review/task-text.js';

function validateSendReason(reason?: AssignmentSendReason): void {
  if (reason !== undefined && !ASSIGNMENT_SEND_REASONS.includes(reason))
    throw new Error('reason must be one of rework, supplement, decision');
}

export class AssignmentService {
  private readonly creates = new Map<string, Promise<AssignmentAccepted>>();
  private operation: Promise<unknown> = Promise.resolve();
  /** Only used inside `serialize()`; see {@link AssignmentQueue}. */
  private readonly queue: AssignmentQueue;
  private readonly workspace: AssignmentWorkspace;
  constructor(
    private readonly options: AssignmentOptions,
    private readonly mark: (id: string) => void = () => {},
    private readonly activity?: {
      current(id: string): Promise<AssignmentStatus['activity']>;
      stallReason(id: string): string | undefined;
      stalledAtMs?(id: string): number | undefined;
    },
    private readonly reports?: OffTurnReports & {
      /** Whether this task has a report its assigner has not received yet. */
      awaiting(id: string): boolean;
      /** Whether Bunny is about to check or is handling this task's last round. */
      reviewing(id: string): boolean;
      /** A verdict was stored: wake this task's assigner in a Turn of its own. */
      verdictRecorded(id: string, verdict: AssignmentVerdict): void;
      /** A Turn of this Session settled; reports held for a busy assigner may go out. */
      settled(id: string, turnId?: string): void;
      /** Records that a coordinator Turn consumed a mid-turn steered user message. */
      noteUserSteering?(turn: { readonly sessionId: string; readonly turnId: string }): void;
    },
  ) {
    this.workspace = new AssignmentWorkspace(this.options);
    this.queue = new AssignmentQueue(options, {
      require: (id) => this.workspace.requireSession(id),
      origin: (caller) => this.origin(caller, 'create'),
      mark: (id) => this.mark(id),
      reportFailed: (signal) => this.reports?.ended(signal, 'failed'),
    });
    this.verdictWiring = new AssignmentVerdictWiring({
      options: this.options,
      serialize: (run) => this.serialize(run),
      require: (id) => this.requireAnyTarget(id),
      requireSummaryAssignment: (task, caller) => this.requireSummaryAssignment(task, caller),
      mark: (id) => this.mark(id),
      verdictRecorded: (id, verdict) => {
        this.reports?.verdictRecorded(id, verdict);
        this.options.onVerdictRecorded?.(id, verdict);
      },
    });
  }

  private async serialize<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.operation;
    let release!: () => void;
    this.operation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  }

  /** Every verdict write and every conclusion write; see verdict/verdict-wiring.ts. */
  private readonly verdictWiring: AssignmentVerdictWiring;

  startVerdictReview(input: Parameters<AssignmentVerdictWiring['startVerdictReview']>[0]) {
    return this.verdictWiring.startVerdictReview(input);
  }
  recordVerdict(input: Parameters<AssignmentVerdictWiring['recordVerdict']>[0]) {
    return this.verdictWiring.recordVerdict(input);
  }
  recordReviewerVerdict(input: Parameters<AssignmentVerdictWiring['recordReviewerVerdict']>[0]) {
    return this.verdictWiring.recordReviewerVerdict(input);
  }
  abandonVerdictReview(input: Parameters<AssignmentVerdictWiring['abandonVerdictReview']>[0]) {
    return this.verdictWiring.abandonVerdictReview(input);
  }
  claimVerdict(input: Parameters<AssignmentVerdictWiring['claimVerdict']>[0]) {
    return this.verdictWiring.claimVerdict(input);
  }
  /** Explicit user-facing conclusions; reading a report or sending rework never calls this. */
  async summarize(input: AssignmentSummarizeInput): Promise<{ items: AssignmentSummaryItem[] }> {
    const caller = await this.workspace.requireSession(input.callerSessionId);
    if (caller.agentName !== BUNNY_AGENT_NAME) throw new Error('Only Bunny can summarize tasks');
    if (!input.items.length) throw new Error('At least one task conclusion is required');
    const ports: ConclusionPorts = {
      requireTask: (sessionId) => this.requireAnyTarget(sessionId),
      requireAssignment: (task) => this.requireSummaryAssignment(task, caller),
      conclusionBlock: (assignment) => this.verdictWiring.conclusionBlock(assignment),
      stoppedReviewBlock: (assignment, userAskedRecheck) =>
        this.verdictWiring.stoppedReviewBlock(assignment, userAskedRecheck),
      facts: this.options.facts,
    };
    const ids = new Set<string>();
    const prepared: PreparedConclusion[] = [];
    for (const item of input.items) {
      assertAcceptableConclusion(item, ids);
      ids.add(item.sessionId);
      prepared.push(await prepareConclusion(ports, item));
    }
    // Every item is validated first, so a rejected batch changes nothing.
    const running = prepared
      .filter((entry) => entry.backgroundRunning)
      .map((entry) => entry.result.sessionId);
    if (running.length > 0)
      throw coded(
        `These tasks still have background work running: ${running.join(', ')}. ` +
          'Wait for it to finish, then conclude them.',
        'ASSIGNMENT_BACKGROUND_RUNNING',
      );
    await textReview.withholdRefusedConclusions(this.options.writeReview?.summary, prepared);
    await this.verdictWiring.recordConclusions(
      prepared.map((entry) => entry.result),
      new Set(prepared.filter((entry) => entry.gated).map((entry) => entry.result.sessionId)),
      caller.sessionId,
    );
    if (this.options.remote) {
      for (const entry of prepared) {
        const sid = entry.result.sessionId;
        const assignment = await this.options.tasks.get(sid);
        if (isRemoteAssignment(assignment) && assignment?.completion?.state === 'completed') {
          await this.options.remote.notifyRemoteCompleted(sid, assignment);
        }
      }
    }
    const items = await Promise.all(
      prepared.map((entry) => enrichSummaryItem(this.options, entry)),
    );
    // No session messages or delivery receipts are mutated here.
    return { items };
  }

  private async requireSummaryAssignment(
    task: SessionRecord,
    caller: SessionRecord,
  ): Promise<SessionAssignment> {
    const assignment = await this.options.tasks.get(task.sessionId);
    if (
      !isAssignedByBunny(assignment) ||
      (assignment.assignerSessionId !== caller.sessionId &&
        (!assignment.assignerWasRoot ||
          caller.sessionId !== (await this.options.agents.currentRoot(BUNNY_AGENT_NAME))))
    )
      throw new Error('Only the assigner or its current root can summarize this task');
    return assignment;
  }

  async setCompletion(request: {
    sessionId: string;
    state: 'completed' | 'cancelled';
    by: 'assigner' | 'user';
    callerSessionId?: string;
    summary?: string;
  }): Promise<AssignmentStatus> {
    const input = await textReview.withWritableReason(this.options.writeReview, request);
    const existing = await this.options.tasks.get(input.sessionId);
    if (isRemoteAssignment(existing) && this.options.remote) {
      return this.setRemoteCompletion(input);
    }
    return this.serialize(async () => {
      const target = await this.workspace.requireSession(input.sessionId);
      const assignment = await this.closable(target.sessionId, input);
      // A queued start never ran; anything else must really stop before it is closed.
      if (input.state === 'cancelled')
        await this.cancelAssignment(target.sessionId, assignment, input.by);
      const closed = await this.options.tasks.close(target.sessionId, {
        state: input.state,
        by: input.by,
        at: this.options.nowMs(),
        reason: closureReason(input),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        // A task closed as done keeps what it delivered; a cancelled one is not a result.
        ...(input.state === 'completed'
          ? await deliveredArtifacts(this.options.assets, target.sessionId)
          : {}),
      });
      const updated = closed && (await this.options.sessions.get(target.sessionId));
      if (!closed || !updated) throw new Error('Assignment target was deleted');
      this.queue.closed(target.sessionId);
      this.mark(target.sessionId);
      await this.queue.startPending();
      return this.status(updated, closed);
    });
  }

  cancelTasksForSpaceSoftDelete(
    spaceId: string,
    actor: 'user' | 'bunny' | 'system',
    abortTimeoutMs = 5_000,
  ): Promise<readonly string[]> {
    return cancelSpaceTasksBeforeSoftDelete({
      options: this.options,
      spaceId,
      closedBy: actor === 'bunny' ? 'assigner' : 'user',
      abortTimeoutMs,
      dropQueued: (id) => this.dropQueued(id),
      stopRound: async (id, initiator) => {
        await this.stopRound(id, initiator);
      },
      serialize: (fn) => this.serialize(fn),
      onTaskClosed: (id) => {
        this.queue.closed(id);
        this.mark(id);
      },
      startPendingQueue: () => this.queue.startPending(),
    });
  }

  notifyTasksMoved(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) this.mark(sessionId);
  }

  /** Closes a task whose round went quiet with work still hanging (`reason: 'stalled'`), freeing its slot. */
  closeHung(input: { readonly sessionId: string; readonly detail: string }): Promise<void> {
    return this.serialize(async () => {
      const assignment = await this.options.tasks.get(input.sessionId);
      if (!assignment || assignment.completion) return;
      // Best effort: stop the hung round so it cannot keep working after its slot is reused.
      // A stop that itself hangs or fails must not keep the slot, so the close goes ahead.
      try {
        await this.stopRound(input.sessionId, 'assignment_stalled');
      } catch {
        // A failed stop must not keep the slot; the close goes ahead.
      }
      const closed = await this.options.tasks.close(input.sessionId, {
        state: 'completed',
        by: 'assigner',
        at: this.options.nowMs(),
        reason: 'stalled',
        summary: input.detail,
        ...(await deliveredArtifacts(this.options.assets, input.sessionId)),
      });
      if (!closed) return;
      this.queue.closed(input.sessionId);
      this.mark(input.sessionId);
      await this.queue.startPending();
    });
  }

  private async closable(
    sessionId: string,
    input: { readonly by: 'assigner' | 'user'; readonly callerSessionId?: string },
  ): Promise<SessionAssignment> {
    const assignment = await this.options.tasks.get(sessionId);
    if (!assignment) throw new Error('Session has no assignment');
    if (
      input.by === 'assigner' &&
      input.callerSessionId !== assignment.assignerSessionId &&
      input.callerSessionId !==
        (await this.options.agents.currentRoot(assignment.assignerAgentName))
    )
      throw new Error('Only the assigner or its current root can close this assignment');
    return assignment;
  }

  resolveAlertCaller(assignment: SessionAssignment): Promise<string> {
    return assignment.assignerWasRoot
      ? this.options.agents.currentRoot(assignment.assignerAgentName)
      : Promise.resolve(assignment.assignerSessionId);
  }

  /** Stops a task's round as a user stop does; `initiator` only tells telemetry who asked. */
  private stopRound(sessionId: string, initiator: string) {
    const { ingress } = this.options.conversation;
    return ingress.interruptTurn({ sessionId, reason: 'user_stop', initiator });
  }

  /** Drops waiting messages and stops the running turn before a cancellation closes the task. */
  private async cancelAssignment(
    id: string,
    assignment: SessionAssignment,
    by: 'user' | 'assigner',
  ) {
    if (!assignment.pendingStart || (assignment.external && this.queue.isAdmitted(id)))
      await this.stopForCancel(id, `assignment_cancel_by_${by}`);
    if (assignment.external) this.options.externalHarness?.ledger.cancelUnsent(id, 'cancelled');
  }

  private async stopForCancel(
    sessionId: string,
    initiator: string,
    pending: { readonly message: string; readonly code: string } = {
      message: ASSIGNMENT_ERROR.cancelPending,
      code: 'ASSIGNMENT_CANCEL_PENDING',
    },
  ): Promise<void> {
    await this.dropQueued(sessionId);
    const stopped = await this.stopRound(sessionId, initiator);
    if (stopped.status === 'abort-timeout') throw coded(pending.message, pending.code);
    // Messages queued while the turn was stopping.
    await this.dropQueued(sessionId);
  }

  /** A successor stays in its original's space unless Bunny names another. */
  private successorSpace(named: string | undefined, original: TakenOver | undefined) {
    if (named !== undefined || !original) return named;
    return this.options.worklines.sessionSpace(original.sessionId);
  }

  /**
   * Stops the original so the two tasks never run at once; a queued one never
   * ran. Caller releases the claimed location on failure.
   */
  private async stopTakenOver(original: TakenOver | undefined): Promise<void> {
    if (!original) return;
    if (!original.assignment.pendingStart)
      await this.stopForCancel(original.sessionId, 'assignment_takeover', {
        message: ASSIGNMENT_ERROR.takeoverPending,
        code: 'ASSIGNMENT_TAKEOVER_PENDING',
      });
    this.queue.closed(original.sessionId);
  }

  async stop(input: { callerSessionId: string; sessionId: string }): Promise<AssignmentStatus> {
    const existing = await this.options.tasks.get(input.sessionId);
    if (isRemoteAssignment(existing) && this.options.remote) {
      await this.requireAssigner(input.callerSessionId);
      if (!isAssignedByBunny(existing))
        throw coded(ASSIGNMENT_ERROR.stopNotOwned, 'ASSIGNMENT_NOT_OWNED');
      if (existing!.completion) throw coded(ASSIGNMENT_ERROR.stopClosed, 'ASSIGNMENT_CLOSED');
      if (existing!.pendingStart) throw coded(ASSIGNMENT_ERROR.stopQueued, 'ASSIGNMENT_QUEUED');
      await this.options.remote.stopRemote(input.sessionId, existing!);
      const session = await this.options.remote.facts.getSessionView(input.sessionId, existing!);
      if (!session) throw new Error(`Session is missing or archived: ${input.sessionId}`);
      this.mark(input.sessionId);
      return this.status(session, existing!);
    }
    return this.serialize(() => this.stopLocalTask(input));
  }

  private async stopLocalTask(input: { readonly callerSessionId: string; readonly sessionId: string }): Promise<AssignmentStatus> {
    await this.requireAssigner(input.callerSessionId);
    const target = await this.workspace.requireSession(input.sessionId);
    const assignment = await this.options.tasks.get(target.sessionId);
    assertStoppableAssignment(assignment);
    const [held, latestBeforeStop] = await Promise.all([
      heldByBackground(this.options.facts, target),
      this.options.facts.latestTurn?.(target.sessionId),
    ]);
    const { status } = await this.stopRound(target.sessionId, 'assignment_stop');
    if (status === 'abort-timeout')
      throw coded(stopPendingMessage(), 'ASSIGNMENT_STOP_PENDING');
    const ran = status !== 'not-running' && status !== 'turn-mismatch';
    if (!ran) {
      const staleStarted = target.status === 'started';
      if (!held && !staleStarted)
        throw coded(ASSIGNMENT_ERROR.stopNotRunning, 'ASSIGNMENT_NOT_RUNNING');
      const converged = await stopHeldRound(this.options, target.sessionId, this.reports, {
        ...(latestBeforeStop?.turnId ? { expectedTurnId: latestBeforeStop.turnId } : {}),
        ...(staleStarted ? { allowStaleStarted: true, requireStarted: !held } : {}),
      });
      if (!converged) throw coded(ASSIGNMENT_ERROR.stopNotRunning, 'ASSIGNMENT_NOT_RUNNING');
    }
    this.mark(target.sessionId);
    return this.status((await this.options.sessions.get(target.sessionId)) ?? target);
  }

  private async dropQueued(sessionId: string): Promise<void> {
    const ingress = this.options.conversation.ingress;
    for (const item of await ingress.listQueued(sessionId))
      if (item.status === 'queued') await ingress.cancelQueued(sessionId, item.itemId);
  }

  /**
   * The only automatic way back to open work: a real turn started in the task,
   * by the assigner, a queued message or the user typing in it. The task runs
   * again and shows so; a review in progress is superseded by the new round.
   * A closure recorded after this turn started is a later decision and is
   * kept, and a cancelled task stays closed.
   */
  private async isStaleStartTurn(sessionId: string, turnId?: string): Promise<boolean> {
    if (!turnId) return false;
    const [latest, last] = await Promise.all([this.options.facts.latestTurn?.(sessionId), this.options.facts.lastTurn(sessionId)]);
    return Boolean((latest && (latest.turnId !== turnId || latest.completedAtMs !== undefined)) || last?.turnId === turnId);
  }
  started(sessionId: string, startedAt = this.options.nowMs(), turnId?: string): Promise<void> {
    return this.serialize(async () => {
      // Inside the lock so a release queued for the previous turn cannot mark
      // the running turn terminal again.
      this.queue.turnStarted(sessionId);
      const target = await resolveAssignmentTaskSession(this.options, sessionId);
      if (!target || target.archived) return;
      const assignment = await this.options.tasks.get(sessionId);
      const closedForever =
        assignment?.completion?.state === 'cancelled' ||
        assignment?.completion?.state === 'taken_over';
      let flippedFromStopped = false;
      if (target.status === 'aborted' && assignment && !closedForever && !(await this.isStaleStartTurn(sessionId, turnId))) {
        await this.options.sessions.update(sessionId, { status: 'started', errorSource: undefined, errorMessage: undefined });
        flippedFromStopped = true;
      }
      const reopened = await this.options.tasks.reopen(sessionId, startedAt, turnId);
      if (reopened || flippedFromStopped) this.mark(sessionId);
    });
  }

  /**
   * The terminal event reaches subscribers before the Turn's end is committed,
   * so a state read for it can still see the admitted Turn; read again once
   * the Turn has settled. A coordinator that just settled takes its held reports.
   */
  turnSettled(sessionId: string, turnId?: string): void {
    this.mark(sessionId);
    this.reports?.settled(sessionId, turnId);
  }

  release(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      const assignment = await this.options.tasks.get(sessionId);
      if (!assignment || !(await resolveAssignmentTaskSession(this.options, sessionId, assignment)))
        return;
      this.queue.ended(sessionId);
      await this.queue.startPending();
    });
  }

  /**
   * The task now waits for the user's approval or answer and gives up its
   * slot. Its turn resumes after the reply without passing admission again.
   */
  waiting(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      if (!(await this.options.tasks.get(sessionId))) return;
      await this.queue.startPending();
    });
  }

  ready(): Promise<void> {
    return this.serialize(() => this.queue.startPending());
  }

  /**
   * Auto-resumes a restart-interrupted open task via system-level turn continuation (at most once
   * per assignment `assignedAt`), respecting global concurrency slots. Returns `fallback` when
   * the task is ineligible, out of retry budget, or continuation is rejected so the caller can
   * report the interruption to Bunny instead.
   */
  continueAfterRestart(sessionId: string): Promise<'started' | 'queued' | 'fallback'> {
    return this.serialize(() => this.queue.continueAfterRestart(sessionId));
  }
  async close(): Promise<void> {
    await this.operation;
  }

  /**
   * A create from `assignment_create`. Resolves an explicit temporary `model` / `effort` against
   * the enabled catalog before pre-write review and Session creation. A takeover follows
   * the same selection rules as a new task, without inheriting the previous task's model.
   */
  async createFromTool(input: AssignmentToolCreateInput): Promise<AssignmentAccepted> {
    validateToolModel(input);
    const { model: namedModel, effort: namedEffort, ...rest } = input;
    if (namedModel === undefined && namedEffort === undefined) return this.create(rest);
    const caller = await this.requireAssigner(rest.callerSessionId);
    const replayed = await this.workspace.replay(rest);
    if (replayed) return replayed;
    const resolved = await resolveToolOverrideModel(this.options, caller, {
      model: namedModel,
      effort: namedEffort,
    });
    return this.create({ ...rest, ...resolved });
  }

  resolveAssignmentProject(
    callerSessionId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ) {
    return this.workspace.resolveAssignmentProject(callerSessionId, toolName, args);
  }

  async prepareSend(input: PrepareSendInput) {
    const target = await this.requireAnyTarget(input.sessionId);
    await this.requireAssigner(input.callerSessionId);
    const task = await this.options.tasks.get(target.sessionId);
    if (!isAssignedByBunny(task)) throw new Error('Bunny can only send to its own assignments');
    validateSendReason(input.reason);
    const followUp = isRemoteAssignment(task)
      ? undefined
      : await externalFollowUp(this.options, input, task);
    // Saved before the message is admitted, so the round it starts already has the tools. A
    // send that is then rejected keeps the selection: the user granted it either way.
    if (input.computerUse) {
      if (isRemoteAssignment(task))
        throw new Error('Computer Use is unavailable for SSH assignments');
      await checkComputerUseGrant(
        this.options.computerUseGrants,
        input.computerUse,
        target.title ?? '',
        target.agentName,
      );
      await saveComputerUseGrant(this.options.computerUseGrants, target.sessionId);
    }
    const { assignment, origin, previous } = await this.assignForSend(input);
    let externalDispatchId: string | undefined;
    try {
      externalDispatchId = followUp?.reserve();
    } catch (error) {
      await this.restoreAssignment(input.sessionId, previous, assignment);
      throw error;
    }
    return {
      origin,
      ...(externalDispatchId ? { externalDispatchId } : {}),
      reportBack: true,
      title: target.title ?? '',
      projectName: target.isDefaultWorkspace
        ? 'default'
        : path.basename(projectDirectoryOf(target)),
      /** Undo this send's assignment when its message was never admitted. */
      rollback: () => {
        if (externalDispatchId) followUp?.rollback(externalDispatchId);
        return this.restoreAssignment(input.sessionId, previous, assignment);
      },
    };
  }

  /**
   * The assignment is written before delivery so a fast start and finish
   * already report to the new assigner. When delivery is then rejected, the
   * previous assignment comes back (with any report it was still owed),
   * unless something newer replaced this one in between. A closure recorded
   * meanwhile is kept.
   */
  private restoreAssignment(
    sessionId: string,
    previous: SessionAssignment | undefined,
    applied: SessionAssignment,
  ): Promise<void> {
    return this.serialize(async () => {
      if (await this.options.tasks.restore(sessionId, applied, previous)) this.mark(sessionId);
    });
  }

  async create(input: AssignmentCreateInput): Promise<AssignmentAccepted> {
    await this.requireAssigner(input.callerSessionId); // before any review or read of a reply
    const replayed = await this.workspace.replay(input); // a retried dispatch gets its task back unreviewed
    if (replayed) return replayed;
    return textReview.assertCreateInputWritable(this.options.writeReview, input, async () => {
      const key = input.requestId && JSON.stringify([input.callerSessionId, input.requestId]);
      const current = key ? this.creates.get(key) : undefined;
      if (current) return { ...(await current), reused: true };
      const operation = this.queuedCreate(input);
      if (key) this.creates.set(key, operation);
      try {
        return await operation;
      } finally {
        if (key) this.creates.delete(key);
      }
    });
  }

  /** The checked task's reply is reviewed outside the write queue, as the create's fields are. */
  private async queuedCreate(input: AssignmentCreateInput): Promise<AssignmentAccepted> {
    const { reviewOf } = input;
    if (reviewOf && this.options.worklines.isDeletedSpaceTask?.(reviewOf.sessionId)) {
      throw new Error(`Session is missing or archived: ${reviewOf.sessionId}`);
    }
    const target = reviewOf && (await readReviewTarget(this.options, { ...input, reviewOf }));
    const project = parseSshProjectReference(input.project);
    if (project) {
      if (input.executor || input.externalPrompt)
        throw new Error('External assistants require a local project');
      return this.createRemoteSession(input, target || undefined, project.runtimeId);
    }
    const connect = await prepareExternal(this.options, input, (request) => this.create(request));
    return this.serialize(() => this.createSession(input, { target, connect }));
  }

  projects() {
    return this.workspace.projects();
  }

  candidateProjectDirs(): Promise<string[]> {
    return this.workspace.candidateProjectDirs();
  }

  project(project: string): Promise<ProjectTarget> {
    return this.workspace.project(project);
  }

  /** A follow-up round for one of Bunny's tasks, written before its message is delivered. */
  private async assignForSend(send: PrepareSendInput) {
    const { callerSessionId, sessionId: targetId } = send;
    return this.serialize(async () => {
      const caller = await this.requireAssigner(callerSessionId);
      await this.requireAnyTarget(targetId);
      const current = await this.options.tasks.get(targetId);
      refuseSend(current);
      // Follow-up sends bypass admission. Preparing a send does not resume work:
      // keep its closure until the message is consumed and session.start is published.
      const assignment = buildFollowUpAssignment(
        makeAssignment(this.options.nowMs, caller, { via: 'send', reportBack: true }),
        current,
        send.originChannel,
      );
      if (
        !(await this.options.tasks.reassign(targetId, assignment, {
          ...(send.reason ? { reason: send.reason } : {}),
          ...(send.callerTurnId ? { dispatchTurnId: send.callerTurnId } : {}),
        }))
      )
        throw new Error('Assignment target was deleted');
      this.mark(targetId);
      return { assignment, origin: await this.origin(caller, 'send'), previous: current };
    });
  }

  /**
   * Open tasks come first, newest assigned first, then closed tasks by the same order, so a
   * bounded list never drops an open task for a newer closed one.
   *
   * `scope` drops tasks before their status is computed: each status is several synchronous
   * store reads, so a caller that only wants open tasks must not pay that for every closed
   * task. It applies after `limit`, so a scoped list is the unscoped one with the other tasks
   * removed.
   */
  async list(
    agentName: string,
    limit = 50,
    scope: AssignmentListScope = {},
  ): Promise<AssignmentStatus[]> {
    assertTaskLimit(limit);
    const tasks = await this.options.tasks.list({ archived: false, assignerAgentName: agentName });
    const ordered = scope.sessionId
      ? tasks.filter((task) => task.sessionId === scope.sessionId)
      : sortTasksByDispatchOrder(tasks).slice(0, limit);
    const assigned = ordered.filter(
      (task) =>
        (!scope.open || !task.assignment.completion) &&
        (scope.worklineId === undefined ||
          this.options.worklines.sessionSpace(task.sessionId) === scope.worklineId),
    );
    const statuses = await Promise.all(
      assigned.map(async ({ sessionId, assignment }) => {
        const session = await resolveAssignmentTaskSession(this.options, sessionId, assignment);
        return session && !session.archived ? this.status(session, assignment) : undefined;
      }),
    );
    return statuses.filter((status): status is AssignmentStatus => status !== undefined);
  }

  page(agentName: string, input: { limit?: number; worklineId?: string; cursor?: string }) {
    return listAssignmentPage(this.options, agentName, input, (session, assignment) =>
      this.status(session, assignment),
    );
  }

  /**
   * Review counts for `turnId`: total tasks reviewed (live `assignment.review` plus
   * `review.finished` history cleared by `closeReviewed`), and still-open reviews that
   * `finishReview` would close if this Turn finished now.
   */
  async reviewRoundCounts(
    sessionId: string,
    turnId: string,
  ): Promise<{ reviewedTaskCount: number; openReviewCount: number }> {
    const reviewed = new Set<string>();
    let openReviewCount = 0;
    for (const task of await this.options.tasks.list({ reviewSessionId: sessionId })) {
      if (task.assignment.review?.turnId !== turnId) continue;
      reviewed.add(task.sessionId);
      if (task.assignment.completion) continue;
      if (await this.closesOnTurnEnd(task.sessionId)) openReviewCount += 1;
    }
    for (const id of await this.options.tasks.reviewedTaskIds(turnId)) reviewed.add(id);
    return { reviewedTaskCount: reviewed.size, openReviewCount };
  }

  /**
   * Whether `finishReview` would close this task's review when its reviewer's Turn ends.
   * It declines a task whose own round no longer reads as completed, and a Session that is
   * gone from the main database closes nothing.
   */
  private async closesOnTurnEnd(taskSessionId: string): Promise<boolean> {
    const session = await resolveAssignmentTaskSession(this.options, taskSessionId);
    if (!session) return false;
    return (await this.options.facts.status(session)).state === 'completed';
  }

  async reviewedTaskCount(sessionId: string, turnId: string): Promise<number> {
    return (await this.reviewRoundCounts(sessionId, turnId)).reviewedTaskCount;
  }

  /** Marks a coordinator Turn as having consumed a mid-turn steered user message. */
  noteUserSteering(turn: { readonly sessionId: string; readonly turnId: string }): void {
    this.reports?.noteUserSteering?.(turn);
  }

  /** Tasks linked by the authoritative assignment graph, including parentless Sessions. */
  async assignerSessionOf(sessionId: string): Promise<string | undefined> {
    return assignerSessionOf(this.options.tasks, sessionId);
  }

  /** @see listDispatchedTasks — the read itself lives beside the other pure graph reads. */
  async listDispatched(
    assignerSessionIds: readonly string[],
    limit = 200,
  ): Promise<DispatchedTask[]> {
    return listDispatchedTasks(this.options, assignerSessionIds, limit);
  }

  /** Pass `assignment` when the caller already read it from the task graph. */
  async status(
    session: SessionRecord,
    known?: SessionAssignment | null,
  ): Promise<AssignmentStatus> {
    const assignment =
      known === undefined ? await this.options.tasks.get(session.sessionId) : (known ?? undefined);
    return projectAssignmentStatus({
      session,
      assignment,
      rawStatus: await this.options.facts.status(session, {
        closed: Boolean(assignment?.completion),
      }),
      remoteFields: computeRemoteStatusFields(this.options.remote, session, assignment),
      worklines: this.options.worklines,
      assets: this.options.assets,
      activity: this.activity,
      reports: this.reports,
      nowMs: this.options.nowMs?.() ?? Date.now(),
    });
  }

  /**
   * The gate link this dispatch would install, with every check that can refuse it already
   * run, or nothing when the gate is off or this is not a review dispatch.
   *
   * Called before the create touches the disk: a refusal after `stopTakenOver` would leave the
   * task a `takes_over` dispatch named stopped and closed, with nothing to show for it.
   */
  private async verdictLinkOf(
    input: AssignmentCreateInput,
    caller: SessionRecord,
    gateOn: boolean,
  ): Promise<
    | {
        readonly reviewOf: NonNullable<AssignmentCreateInput['reviewOf']>;
        readonly reportKey: string;
      }
    | undefined
  > {
    if (!input.reviewOf || !gateOn) return undefined;
    return {
      reviewOf: input.reviewOf,
      reportKey: await this.verdictWiring.checkVerdictReview(caller, input.reviewOf),
    };
  }

  private async createSession(input: AssignmentCreateInput, prepared: TaskPreparation) {
    // Checked before any session or workspace side effect.
    const caller = await this.requireAssigner(input.callerSessionId);
    await checkPreCreateRequirements(this.options, input);
    const existing = await this.workspace.replay(input);
    if (existing) return existing;
    const original = await takeoverLocalOriginal(this.options, input.takesOver);
    if (
      original?.assignment.external &&
      original.assignment.pendingStart &&
      this.queue.isAdmitted(original.sessionId)
    )
      throw coded(ASSIGNMENT_ERROR.takeoverPending, 'ASSIGNMENT_TAKEOVER_PENDING');
    const sessionId = createRuntimeSessionId();
    const spaceId = await this.workspace.routeSpace(this.successorSpace(input.space, original));
    const model = await checkedAssignmentModel(this.options, input, caller, sessionId);
    // Read once: the gate link and the first message's contract must agree across the awaits.
    const verdictGate = this.verdictWiring.verdictGateOn();
    const verdictLink = await this.verdictLinkOf(input, caller, verdictGate);
    const { external, instruction, attachments } = await taskMessage(
      this.options,
      input,
      prepared,
      verdictGate,
    );
    const handoff = externalHandoff(original, !!external);
    const closeHook = await prepareCloseQuestionsHook(this.options, input, sessionId);
    // Every check that can refuse the create has run: only now touch the disk.
    const location = await this.workspace.executionLocation(input, spaceId, sessionId, original);
    let session: SessionRecord | undefined;
    let locationHint: string | undefined;
    let assignment: SessionAssignment;
    try {
      external?.signal.throwIfAborted();
      await this.stopTakenOver(original);
      const queued = await this.queue.isFull();
      const created = await this.workspace.recordSession(input, sessionId, location, model);
      session = created;
      ({ session, hint: locationHint } = await this.workspace.enterSubPath(
        created,
        location.subPath,
      ));
      external?.signal.throwIfAborted();
      const dispatch = external?.bind(sessionId);
      assignment = createdAssignment(this.options.nowMs, input, queued, {
        caller,
        attachments,
        instruction,
        takenOver: original?.assignment,
        ...dispatch,
      });
      await this.admitCreatedTaskSession({
        input,
        session,
        assignment,
        spaceId,
        hasProject: Boolean(location.project),
        queued,
        verdictLink,
        original: handoff ? undefined : original,
        closeHook,
      });
      external?.signal.throwIfAborted();
      if (!queued) {
        await this.queue.submit(session, instruction, caller, {
          attachments,
          dispatchId: dispatch?.dispatchId,
        });
      }
    } catch (error) {
      await compensateClosedQuestions(this.options, sessionId, closeHook.receipt());
      await this.workspace.cleanupFailedCreate(session?.sessionId, location.claim);
      throw error;
    }
    if (handoff)
      locationHint = await finishHandoff(this.options, this.mark, handoff, {
        successorSessionId: session.sessionId,
        hint: locationHint,
      });
    this.mark(session.sessionId);
    return acceptedWith(
      await this.workspace.accepted(session, assignment, false),
      locationHint,
      attachments,
    );
  }

  private async admitCreatedTaskSession(params: {
    readonly input: AssignmentCreateInput;
    readonly session: SessionRecord;
    readonly assignment: SessionAssignment;
    readonly spaceId: string;
    readonly hasProject: boolean;
    readonly queued: boolean;
    readonly verdictLink: Awaited<ReturnType<AssignmentService['verdictLinkOf']>>;
    readonly original: TakenOver | undefined;
    readonly closeHook: Awaited<ReturnType<typeof prepareCloseQuestionsHook>>;
  }): Promise<void> {
    const {
      input,
      session,
      assignment,
      spaceId,
      hasProject,
      queued,
      verdictLink,
      original,
      closeHook,
    } = params;
    if (input.computerUse) {
      await saveComputerUseGrant(this.options.computerUseGrants, session.sessionId);
    }
    if (this.options.worklines.isActive?.(spaceId) === false)
      await this.workspace.routeSpace(spaceId);
    const queuePosition = queued ? await this.queue.position() : undefined;
    const link = spaceLinkOf(input, spaceId, hasProject, queuePosition);
    await this.options.tasks.openInSpace(session.sessionId, assignment, spaceId, {
      ...link,
      ...(closeHook.inTransaction ? { inTransaction: closeHook.inTransaction } : {}),
    });
    if (verdictLink) {
      await this.verdictWiring.linkVerdictReview(
        verdictLink.reviewOf,
        session.sessionId,
        verdictLink.reportKey,
      );
    }
    await closeTakenOver(this.options, this.mark, original, session.sessionId);
  }

  /**
   * Only Bunny's own conversations assign tasks; every task row is written for
   * one of them. Bunny's task tree has two levels: a task, even one run by the
   * Bunny agent, never assigns further work; its own sub-agents stay available.
   */
  private async requireAssigner(callerSessionId: string): Promise<SessionRecord> {
    const caller = await this.workspace.requireSession(callerSessionId);
    const isTask = await isManagedAssignmentSession(this.options, caller.sessionId);
    assertBunnyAssigner(caller, isTask, BUNNY_AGENT_NAME);
    return caller;
  }

  private async origin(caller: SessionRecord, via: 'create' | 'send') {
    return {
      assignment: {
        assignerSessionId: caller.sessionId,
        assignerAgentName: caller.agentName,
        assignerDisplayName: await this.options.agents.displayName(caller.agentName),
        via,
      },
    };
  }

  /** Sends a follow-up message to an open remote SSH task; rolls back the ledger on failure. */
  async sendRemote(input: {
    readonly expectedAlertTurn?: RemoteAssignmentSendInput['expectedAlertTurn'];
    readonly callerSessionId: string;
    readonly sessionId: string;
    readonly content: string;
    readonly delivery: 'steer' | 'queue';
    readonly idempotencyKey: string;
    readonly computerUse?: AssignmentComputerUseGrant;
    readonly reason?: AssignmentSendReason;
    readonly callerTurnId?: string;
    readonly originChannel?: AssignmentOriginChannel;
    readonly attachmentPaths?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<{ readonly mode: string; readonly turnId?: string; readonly title: string }> {
    const remote = requireRemoteCoordinator(this.options.remote);
    const prepared = await this.prepareSend({
      ...(input.computerUse ? { computerUse: input.computerUse } : {}),
      callerSessionId: input.callerSessionId,
      sessionId: input.sessionId,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.callerTurnId ? { callerTurnId: input.callerTurnId } : {}),
      ...(input.originChannel ? { originChannel: input.originChannel } : {}),
    });
    const assignment = await this.options.tasks.get(input.sessionId);
    if (!assignment) {
      await prepared.rollback();
      throw new Error(`Assignment missing: ${input.sessionId}`);
    }
    try {
      const sent = await remote.sendRemote({
        sessionId: input.sessionId,
        expectedAlertTurn: input.expectedAlertTurn,
        assignment,
        content: input.content,
        delivery: input.delivery,
        idempotencyKey: input.idempotencyKey,
        signal: input.signal,
        ...(input.attachmentPaths?.length
          ? {
              attachmentPaths: input.attachmentPaths,
              userAttached: await turnUserAttachmentPaths(input.callerTurnId, (turnId) =>
                this.options.facts.messages(input.callerSessionId, turnId),
              ),
            }
          : {}),
      });
      return { ...sent, title: prepared.title };
    } catch (error) {
      if (
        error instanceof PeerRuntimeError &&
        error.code === PEER_RUNTIME_ERROR_CODES.DISPATCH_UNCONFIRMED
      )
        throw error;
      await prepared.rollback();
      throw error;
    }
  }

  private async createRemoteSession(
    input: AssignmentCreateInput,
    target: ReviewTarget | undefined,
    runtimeId: string,
  ): Promise<AssignmentAccepted> {
    if (input.computerUse) throw new Error('Computer Use is unavailable for SSH assignments');
    const remote = requireRemoteCoordinator(this.options.remote);
    // 建连可能等待 SSH 授权。期间本机任务仍要能停止、取消和出队。
    await remote.connectForDispatch(runtimeId);
    const phase1 = await this.serialize(async () => {
      const caller = await this.requireAssigner(input.callerSessionId);
      const replayed = await this.workspace.replay(input);
      if (replayed) return { replayed } as const;
      const original = await takeoverOriginal(this.options, input.takesOver);
      if (original?.assignment.external)
        throw new Error('External assistant takeover requires a local project');
      const spaceId = await this.workspace.routeSpace(this.successorSpace(input.space, original));
      const spaces = await this.options.worklines.list();
      const spaceName = spaces.find((s) => s.id === spaceId)?.name;
      const queued = await this.queue.isFull();
      const verdictGate = this.verdictWiring.verdictGateOn();
      const verdictLink = await this.verdictLinkOf(input, caller, verdictGate);
      const instruction = taskInstruction(input, target, verdictGate);
      const files = await remoteDispatchAttachments(this.options.facts, input);
      const model = await checkedAssignmentModel(this.options, input, caller);
      const reserved = await remote.prepareDispatch({
        caller,
        input,
        spaceId,
        ...(spaceName ? { spaceName } : {}),
        instruction,
        ...files,
        queued,
        queuePosition: queued ? await this.queue.position() : undefined,
        ...(model ? { model } : {}),
        ...(original ? { takenOver: original } : {}),
      });
      if (verdictLink) {
        await this.verdictWiring.linkVerdictReview(
          verdictLink.reviewOf,
          reserved.sessionId,
          verdictLink.reportKey,
        );
      }
      if (original?.assignment.pendingStart) {
        await closeTakenOver(this.options, this.mark, original, reserved.sessionId);
        return { reserved } as const;
      }
      return { reserved, original } as const;
    });

    if (phase1.replayed) return phase1.replayed;
    const { reserved, original } = phase1;
    if (original) {
      await finishRemoteTakeover(remote, original, reserved, () =>
        this.serialize(async () => {
          await closeTakenOver(this.options, this.mark, original, reserved.sessionId);
          this.queue.closed(original.sessionId);
          await this.queue.startPending();
        }),
      );
    }
    return reserved.dispatch();
  }

  private async setRemoteCompletion(input: {
    sessionId: string;
    state: 'completed' | 'cancelled';
    by: 'assigner' | 'user';
    callerSessionId?: string;
    summary?: string;
  }): Promise<AssignmentStatus> {
    return completeRemoteAssignment(
      {
        remote: requireRemoteCoordinator(this.options.remote),
        tasks: this.options.tasks,
        assets: this.options.assets,
        nowMs: this.options.nowMs,
        serialize: (fn) => this.serialize(fn),
        closable: (id, who) => this.closable(id, who),
        onClosedInQueue: async (id) => {
          this.queue.closed(id);
          this.mark(id);
          await this.queue.startPending();
        },
        status: (session, assignment) => this.status(session, assignment),
      },
      input,
    );
  }

  private async requireAnyTarget(sessionId: string): Promise<SessionRecord> {
    const existing = await this.options.tasks.get(sessionId);
    if (isRemoteAssignment(existing) && this.options.remote) {
      return requireRemoteSessionView(this.options.remote, sessionId, existing!);
    }
    return this.workspace.requireSession(sessionId);
  }
}

function assertStoppableAssignment(assignment: SessionAssignment | undefined): void {
  if (!isAssignedByBunny(assignment))
    throw coded(ASSIGNMENT_ERROR.stopNotOwned, 'ASSIGNMENT_NOT_OWNED');
  if (assignment.completion) throw coded(ASSIGNMENT_ERROR.stopClosed, 'ASSIGNMENT_CLOSED');
  if (assignment.pendingStart) throw coded(ASSIGNMENT_ERROR.stopQueued, 'ASSIGNMENT_QUEUED');
}
