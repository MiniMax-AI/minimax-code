import {
  assignmentEntryName,
  taskInstruction,
  assignmentLink,
  closureReason,
  validateCreateInput,
} from '../task-input.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ConversationModelSelection } from '@mavis/conversation-contract';
import {
  checkedAssignmentModel,
  checkComputerUseGrant,
  saveComputerUseGrant,
} from '../permission/task-preparation.js';
import { createBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import { AssignmentQueue } from './assignment-queue.js';
import { heldByBackground, stopHeldRound, type OffTurnReports } from './status.service.js';
import { taskAttachmentPaths } from '../../../infra/conversation/dispatch-attachments.js';
import {
  assertAcceptableConclusion,
  assertBunnyAssigner,
  coded,
  refuseSend,
  requireReadableAttachments,
} from '../state/assignment-refusals.js';
import {
  claimDirectory,
  claimFile,
  containingProject,
  defaultProjectOf,
  executionLocationLabel,
  isDirectory,
  mergeClaims,
  normalizeProjectDir,
  projectByName,
  projectDirectoryOf,
  projectStart,
  releaseExecutionLocation,
  type ProjectTarget,
} from './execution-location.js';
import {
  assertTaskLimit,
  assignerSessionOf,
  listAssignmentPage,
  listDispatchedTasks,
  sortTasksByDispatchOrder,
} from '../dispatched-tasks.js';
import { readReviewTarget } from '../review-target-reader.js';
import type { ReviewTarget } from '../review-target.js';
import { BUNNY_AGENT_NAME } from '../../bunny/index.js';
import {
  ASSIGNMENT_ERROR,
  assignmentSpaceNotFound,
  assignmentSpaceRequired,
  takeoverClosed,
  worktreeSubPathMissing,
} from '../../coordinator-text/index.js';
import {
  ASSIGNMENT_SEND_REASONS,
  isAssignedByBunny,
  SPACE_ARTIFACTS_DIR,
  type AssignmentOriginChannel,
  type AssignmentVerdict,
  type AssignmentSendReason,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import {
  acceptedWith,
  deliverableCount,
  deliveredArtifacts,
  spaceLinkOf,
  type AssignmentAccepted,
  type AssignmentComputerUseGrant,
  type AssignmentCreateInput,
  type AssignmentOptions,
  type AssignmentStatus,
  type AssignmentSummarizeInput,
  type AssignmentSummaryItem,
  type DispatchedTask,
} from '../contracts.js';
import { endedOpenRound, reviewFailed, stalled } from '../state/assignment-status-facts.js';
import { followUpOrigin, type TakenOver } from '../state/origin-routing.js';
import { verdictStatus } from '../verdict/verdict-gate.js';
import {
  prepareConclusion,
  type ConclusionPorts,
  type PreparedConclusion,
} from '../state/conclusion-facts.js';
import { AssignmentVerdictWiring } from '../verdict/verdict-wiring.js';
import * as textReview from '../text-review/task-text.js';

export class AssignmentService {
  private readonly creates = new Map<string, Promise<AssignmentAccepted>>();
  private operation: Promise<unknown> = Promise.resolve();
  /** Only used inside `serialize()`; see {@link AssignmentQueue}. */
  private readonly queue: AssignmentQueue;
  constructor(
    private readonly options: AssignmentOptions,
    private readonly mark: (id: string) => void = () => {},
    private readonly activity?: {
      current(id: string): Promise<AssignmentStatus['activity']>;
      stallReason(id: string): string | undefined;
    },
    private readonly reports?: OffTurnReports & {
      /** Whether this task has a report its assigner has not received yet. */
      awaiting(id: string): boolean;
      /** Whether Bunny is about to check or is handling this task's last round. */
      reviewing(id: string): boolean;
      /** A verdict was stored: wake this task's assigner in a Turn of its own. */
      verdictRecorded(id: string, verdict: AssignmentVerdict): void;
      /** A Turn of this Session settled; reports held for a busy assigner may go out. */
      settled(id: string): void;
    },
  ) {
    this.queue = new AssignmentQueue(options, {
      require: (id) => this.require(id),
      origin: (caller) => this.origin(caller, 'create'),
      mark: (id) => this.mark(id),
      reportFailed: (signal) => this.reports?.ended(signal, 'failed'),
    });
    this.verdictWiring = new AssignmentVerdictWiring({
      options: this.options,
      serialize: (run) => this.serialize(run),
      require: (id) => this.require(id),
      requireSummaryAssignment: (task, caller) => this.requireSummaryAssignment(task, caller),
      mark: (id) => this.mark(id),
      verdictRecorded: (id, verdict) => this.reports?.verdictRecorded(id, verdict),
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

  /** @see AssignmentVerdictWiring.startVerdictReview */
  startVerdictReview(input: Parameters<AssignmentVerdictWiring['startVerdictReview']>[0]) {
    return this.verdictWiring.startVerdictReview(input);
  }
  /** @see AssignmentVerdictWiring.recordVerdict */
  recordVerdict(input: Parameters<AssignmentVerdictWiring['recordVerdict']>[0]) {
    return this.verdictWiring.recordVerdict(input);
  }
  /** @see AssignmentVerdictWiring.recordReviewerVerdict */
  recordReviewerVerdict(input: Parameters<AssignmentVerdictWiring['recordReviewerVerdict']>[0]) {
    return this.verdictWiring.recordReviewerVerdict(input);
  }
  /** @see AssignmentVerdictWiring.abandonVerdictReview */
  abandonVerdictReview(input: Parameters<AssignmentVerdictWiring['abandonVerdictReview']>[0]) {
    return this.verdictWiring.abandonVerdictReview(input);
  }
  /** @see AssignmentVerdictWiring.claimVerdict */
  claimVerdict(input: Parameters<AssignmentVerdictWiring['claimVerdict']>[0]) {
    return this.verdictWiring.claimVerdict(input);
  }
  /** Explicit user-facing conclusions; reading a report or sending rework never calls this. */
  async summarize(input: AssignmentSummarizeInput): Promise<{ items: AssignmentSummaryItem[] }> {
    const caller = await this.require(input.callerSessionId);
    if (caller.agentName !== BUNNY_AGENT_NAME) throw new Error('Only Bunny can summarize tasks');
    if (!input.items.length) throw new Error('At least one task conclusion is required');
    const ports: ConclusionPorts = {
      requireTask: (sessionId) => this.require(sessionId),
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
    // No session messages or delivery receipts are mutated here.
    return { items: prepared.map((entry) => entry.summaryItem) };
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
    return this.serialize(async () => {
      const target = await this.require(input.sessionId);
      const assignment = await this.closable(target.sessionId, input);
      // A queued start never ran; anything else must really stop before it is closed.
      if (input.state === 'cancelled' && !assignment.pendingStart)
        await this.stopForCancel(target.sessionId, `assignment_cancel_by_${input.by}`);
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

  /** Stops a task's round as a user stop does; `initiator` only tells telemetry who asked. */
  private stopRound(sessionId: string, initiator: string) {
    const { ingress } = this.options.conversation;
    return ingress.interruptTurn({ sessionId, reason: 'user_stop', initiator });
  }

  /** Drops waiting messages and stops the running turn before a cancellation closes the task. */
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

  /**
   * The task a new one takes over (R5.4): one of Bunny's tasks that is still
   * open. Checked before anything is stopped or created.
   */
  private async takeoverOriginal(sessionId: string | undefined): Promise<TakenOver | undefined> {
    if (sessionId === undefined) return undefined;
    const session = await this.options.sessions.get(sessionId);
    const assignment =
      session && !session.archived ? await this.options.tasks.get(sessionId) : undefined;
    if (!isAssignedByBunny(assignment))
      throw coded(ASSIGNMENT_ERROR.takeoverNotOwned, 'ASSIGNMENT_TAKEOVER_NOT_OWNED');
    if (assignment.completion)
      throw coded(takeoverClosed(assignment.completion.state), 'ASSIGNMENT_TAKEOVER_CLOSED');
    return { sessionId, assignment };
  }

  /** A successor stays in its original's space unless Bunny names another. */
  private successorSpace(named: string | undefined, original: TakenOver | undefined) {
    if (named !== undefined || !original) return named;
    return this.options.worklines.sessionSpace(original.sessionId);
  }

  /**
   * Stops the original so the two tasks never run at once; a queued one never
   * ran. When it cannot stop yet, nothing is created and the claimed location
   * is given back.
   */
  private async stopTakenOver(
    original: TakenOver | undefined,
    claim: Parameters<typeof releaseExecutionLocation>[0],
  ): Promise<void> {
    if (!original) return;
    try {
      if (!original.assignment.pendingStart)
        await this.stopForCancel(original.sessionId, 'assignment_takeover', {
          message: ASSIGNMENT_ERROR.takeoverPending,
          code: 'ASSIGNMENT_TAKEOVER_PENDING',
        });
    } catch (error) {
      await releaseExecutionLocation(claim, this.options.logger);
      throw error;
    }
    this.queue.closed(original.sessionId);
  }

  private async closeTakenOver(
    original: TakenOver | undefined,
    successorSessionId: string,
  ): Promise<void> {
    if (!original) return;
    const closed = await this.options.tasks.close(original.sessionId, {
      state: 'taken_over',
      by: 'assigner',
      at: this.options.nowMs(),
      reason: 'taken_over',
      successorSessionId,
    });
    if (!closed) throw new Error(`Assignment target was deleted: ${original.sessionId}`);
    this.mark(original.sessionId);
  }

  /** Stops a task's running round, or the background work alone keeping it running (R5.6). */
  stop(input: { callerSessionId: string; sessionId: string }): Promise<AssignmentStatus> {
    return this.serialize(async () => {
      await this.requireAssigner(input.callerSessionId);
      const target = await this.require(input.sessionId);
      const assignment = await this.options.tasks.get(target.sessionId);
      if (!isAssignedByBunny(assignment))
        throw coded(ASSIGNMENT_ERROR.stopNotOwned, 'ASSIGNMENT_NOT_OWNED');
      if (assignment.completion) throw coded(ASSIGNMENT_ERROR.stopClosed, 'ASSIGNMENT_CLOSED');
      if (assignment.pendingStart) throw coded(ASSIGNMENT_ERROR.stopQueued, 'ASSIGNMENT_QUEUED');
      const held = await heldByBackground(this.options.facts, target);
      const { status } = await this.stopRound(target.sessionId, 'assignment_stop');
      const ran = status !== 'not-running' && status !== 'turn-mismatch';
      if (!ran && !held) throw coded(ASSIGNMENT_ERROR.stopNotRunning, 'ASSIGNMENT_NOT_RUNNING');
      if (!ran) await stopHeldRound(this.options, target.sessionId, this.reports);
      this.mark(target.sessionId);
      return this.status((await this.options.sessions.get(target.sessionId)) ?? target);
    });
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
  started(sessionId: string, startedAt = this.options.nowMs(), turnId?: string): Promise<void> {
    return this.serialize(async () => {
      // Inside the lock so a release queued for the previous turn cannot mark
      // the running turn terminal again.
      this.queue.turnStarted(sessionId);
      const target = await this.options.sessions.get(sessionId);
      if (!target || target.archived) return;
      if (await this.options.tasks.reopen(sessionId, startedAt, turnId)) this.mark(sessionId);
    });
  }

  /**
   * The terminal event reaches subscribers before the Turn's end is committed,
   * so a state read for it can still see the admitted Turn; read again once
   * the Turn has settled. A coordinator that just settled takes its held reports.
   */
  turnSettled(sessionId: string): void {
    this.mark(sessionId);
    this.reports?.settled(sessionId);
  }

  release(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      if (
        !(await this.options.sessions.get(sessionId)) ||
        !(await this.options.tasks.get(sessionId))
      )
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
  async close(): Promise<void> {
    await this.operation;
  }

  /**
   * A create from `assignment_create`. The tool names no model: the task runs on the
   * assigner's task model rule (Bunny's saved task model). A model a stale caller still
   * sends is dropped here, never forwarded.
   */
  createFromTool(input: Omit<AssignmentCreateInput, 'model'>): Promise<AssignmentAccepted> {
    const rest: AssignmentCreateInput = { ...input };
    delete (rest as { model?: unknown }).model;
    return this.create(rest);
  }

  /** The project an assignment tool dispatches into, by its own name and arguments. */
  async resolveAssignmentProject(
    callerSessionId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<string | undefined> {
    if (toolName === 'assignment_create') {
      const project = Reflect.get(args, 'project');
      if (project !== undefined && typeof project !== 'string') throw new Error('Invalid project');
      return (await this.executionProject(project))?.projectDir ?? 'default';
    }
    return toolName === 'assignment_send' ? this.sendProject(callerSessionId, args) : undefined;
  }

  private async sendProject(callerSessionId: string, args: object): Promise<string | undefined> {
    const id = Reflect.get(args, 'session_id');
    if (id === 'me' || id === callerSessionId) return undefined;
    if (typeof id !== 'string') throw new Error('session_id is required');
    const target = await this.require(id);
    if (target.isDefaultWorkspace) return 'default';
    if (target.projectWorkspaceDir) return target.projectWorkspaceDir;
    const dir = target.runLocation?.parentRepoDir ?? target.workspaceDir;
    // The same scope its create was approved under: the project containing the task.
    return (await containingProject(await this.candidateProjectDirs(), dir))?.projectDir ?? dir;
  }

  async prepareSend(input: {
    callerSessionId: string;
    sessionId: string;
    reason?: AssignmentSendReason;
    /** The assigner's Turn that sent this round; recorded in task history only. */
    callerTurnId?: string;
    /** Sent from an IM turn: later report-backs answer in that chat. */
    originChannel?: AssignmentOriginChannel;
    /** The user granted the task Computer Use in this send; see `AssignmentCreateInput`. */
    computerUse?: AssignmentComputerUseGrant;
  }) {
    const target = await this.require(input.sessionId);
    await this.requireAssigner(input.callerSessionId);
    if (!isAssignedByBunny(await this.options.tasks.get(target.sessionId)))
      throw new Error('Bunny can only send to its own assignments');
    if (input.reason !== undefined && !ASSIGNMENT_SEND_REASONS.includes(input.reason))
      throw new Error('reason must be one of rework, supplement, decision');
    // Saved before the message is admitted, so the round it starts already has the tools. A
    // send that is then rejected keeps the selection: the user granted it either way.
    if (input.computerUse) {
      await checkComputerUseGrant(
        this.options.computerUseGrants,
        input.computerUse,
        target.title ?? '',
        target.agentName,
      );
      await saveComputerUseGrant(this.options.computerUseGrants, target.sessionId);
    }
    const { assignment, origin, previous } = await this.assign(
      input.callerSessionId,
      input.sessionId,
      {
        reportBack: true,
        reason: input.reason,
        ...(input.callerTurnId ? { callerTurnId: input.callerTurnId } : {}),
        ...(input.originChannel ? { originChannel: input.originChannel } : {}),
      },
    );
    return {
      origin,
      reportBack: true,
      title: target.title ?? '',
      projectName: target.isDefaultWorkspace
        ? 'default'
        : path.basename(projectDirectoryOf(target)),
      /** Undo this send's assignment when its message was never admitted. */
      rollback: () => this.restoreAssignment(input.sessionId, previous, assignment),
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
    const replayed = await this.replay(input); // a retried dispatch gets its task back unreviewed
    if (replayed) return replayed;
    await textReview.assertCreateInputWritable(this.options.writeReview, input);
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
  }

  /** The checked task's reply is reviewed outside the write queue, as the create's fields are. */
  private async queuedCreate(input: AssignmentCreateInput): Promise<AssignmentAccepted> {
    const { reviewOf } = input;
    const target = reviewOf && (await readReviewTarget(this.options, { ...input, reviewOf }));
    return this.serialize(() => this.createSession(input, target));
  }

  async projects() {
    const projects = [];
    let cursor: string | undefined;
    do {
      const page = await this.options.projects.listPage({
        includeHiddenProjects: true,
        // A project the user registered before opening any conversation in it is still theirs.
        includeEmptyProjects: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      projects.push(
        ...page.projects.filter((item) => item.projectKind === 'workspace' && item.workspaceDir),
      );
      cursor = page.hasMore ? page.nextCursor : undefined;
      if (page.hasMore && !cursor)
        throw new Error('Project pagination is missing its continuation cursor');
    } while (cursor);
    return projects;
  }

  /**
   * Registered workspace projects plus the projects linked to spaces. A space's
   * linked project is a project the user chose, even before any session opened it.
   */
  async candidateProjectDirs(): Promise<string[]> {
    const registered = (await this.projects()).flatMap((item) =>
      item.workspaceDir ? [normalizeProjectDir(item.workspaceDir)] : [],
    );
    const linked = (await this.options.worklines.list())
      .flatMap((item) => item.projects ?? [])
      .filter((dir) => path.isAbsolute(dir))
      .map((dir) => normalizeProjectDir(dir));
    return [...new Set([...registered, ...linked])];
  }

  async project(project: string): Promise<ProjectTarget> {
    const dirs = await this.candidateProjectDirs();
    const target = path.isAbsolute(project)
      ? await containingProject(dirs, project)
      : projectByName(dirs, project);
    if (!target) {
      throw Object.assign(
        new Error(
          path.isAbsolute(project)
            ? ASSIGNMENT_ERROR.projectPathNotFound
            : ASSIGNMENT_ERROR.projectNotMatched,
        ),
        {
          code: 'ASSIGNMENT_PROJECT_NOT_FOUND',
          candidates: dirs.map((dir) => ({ name: path.basename(dir), path: dir })),
        },
      );
    }
    return target;
  }

  /** A follow-up round for one of Bunny's tasks, written before its message is delivered. */
  private async assign(
    callerSessionId: string,
    targetId: string,
    send: {
      readonly reportBack: boolean;
      readonly reason?: AssignmentSendReason;
      readonly callerTurnId?: string;
      readonly originChannel?: AssignmentOriginChannel;
    },
  ): Promise<{
    assignment: SessionAssignment;
    origin: unknown;
    previous: SessionAssignment | undefined;
  }> {
    return this.serialize(async () => {
      const caller = await this.requireAssigner(callerSessionId);
      await this.require(targetId);
      const current = await this.options.tasks.get(targetId);
      refuseSend(current);
      // Follow-up sends bypass admission. Preparing a send does not resume work:
      // keep its closure until the message is consumed and session.start is published.
      const assignment = {
        ...this.makeAssignment(caller, { via: 'send', reportBack: send.reportBack }),
        ...(current?.goal ? { goal: current.goal } : {}),
        ...(current?.doneWhen ? { doneWhen: current.doneWhen } : {}),
        ...(current?.userWords ? { userWords: current.userWords } : {}),
        ...followUpOrigin(send.originChannel, current),
        // What a task reviews is part of what it is: a follow-up round keeps it.
        ...(current?.reviewOf ? { reviewOf: { ...current.reviewOf } } : {}),
        ...(current?.completion ? { completion: current.completion } : {}),
        ...(current?.requestId
          ? {
              requestId: current.requestId,
              requestAssignerSessionId: current.requestAssignerSessionId,
            }
          : {}),
      };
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
   */
  async list(agentName: string, limit = 50): Promise<AssignmentStatus[]> {
    assertTaskLimit(limit);
    const assigned = sortTasksByDispatchOrder(
      await this.options.tasks.list({ archived: false, assignerAgentName: agentName }),
    ).slice(0, limit);
    const statuses = await Promise.all(
      assigned.map(async ({ sessionId, assignment }) => {
        const session = await this.options.sessions.get(sessionId);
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
    const session = await this.options.sessions.get(taskSessionId);
    if (!session) return false;
    return (await this.options.facts.status(session)).state === 'completed';
  }

  async reviewedTaskCount(sessionId: string, turnId: string): Promise<number> {
    return (await this.reviewRoundCounts(sessionId, turnId)).reviewedTaskCount;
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
    const status = await this.options.facts.status(session);
    return {
      ...status,
      session,
      ...(assignment ? { assignment } : {}),
      worklineId: this.options.worklines.sessionSpace(session.sessionId),
      artifactCount: await deliverableCount(this.options.assets, session.sessionId, assignment),
      projectName: executionLocationLabel(session),
      ...(assignment?.pendingStart ? { state: 'queued' as const } : {}),
      ...reviewFailed(status.state, assignment),
      ...this.reportPending(session.sessionId, status.state, assignment),
      ...this.reviewing(session.sessionId, status.state, assignment),
      ...verdictStatus(assignment),
      ...(!assignment?.pendingStart && status.state === 'running'
        ? {
            activity: await this.activity?.current(session.sessionId),
            // A question waiting for the user is never a stall.
            ...(status.pendingQuestionCount
              ? {}
              : stalled(this.activity?.stallReason(session.sessionId))),
          }
        : {}),
    };
  }

  /** The round is over but its report has not reached the assigner yet. */
  private reportPending(
    sessionId: string,
    state: AssignmentStatus['state'],
    assignment: SessionAssignment | undefined,
  ): { reportPending?: true } {
    const failedBunnyRound =
      state === 'failed' && isAssignedByBunny(assignment) && !assignment.pendingStart;
    if (assignment?.completion || (state !== 'completed' && !failedBunnyRound)) return {};
    return this.reports?.awaiting(sessionId) ? { reportPending: true } : {};
  }

  /**
   * Bunny is still checking the round that finished or failed (the status
   * table's 核对中): its report is on the way, a review of the finished round is
   * open, or Bunny's Turn handles the failed round's error. Never once the task
   * is closed, queued, or its review gave up.
   */
  private reviewing(
    sessionId: string,
    state: AssignmentStatus['state'],
    assignment: SessionAssignment | undefined,
  ): { reviewing?: true } {
    if (!endedOpenRound(state, assignment)) return {};
    // A finished round's review is on the task; one that gave up reads as review_failed.
    if (state === 'completed' && (assignment.review || assignment.reviewError))
      return assignment.review ? { reviewing: true } : {};
    return this.reports?.reviewing(sessionId) ? { reviewing: true } : {};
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

  private async createSession(input: AssignmentCreateInput, target?: ReviewTarget) {
    // Checked before any session or workspace side effect.
    const caller = await this.requireAssigner(input.callerSessionId);
    if (input.computerUse)
      await checkComputerUseGrant(
        this.options.computerUseGrants,
        input.computerUse,
        input.title,
        await this.options.agents.taskAgent(input.agent),
      );
    await requireReadableAttachments(input.attachments, input.callerTurnId, (turnId) =>
      this.options.facts.messages(input.callerSessionId, turnId),
    );
    const existing = await this.replay(input);
    if (existing) return existing;
    const original = await this.takeoverOriginal(input.takesOver);
    const sessionId = `mvs_${randomUUID().replaceAll('-', '')}`;
    const spaceId = await this.routeSpace(this.successorSpace(input.space, original));
    const model = await checkedAssignmentModel(this.options, input, caller);
    // A dispatched review that the gate would refuse is refused here, with the other checks:
    // by this point a `takes_over` dispatch has not stopped anything yet, so a checked task
    // with no finished round fails the create instead of leaving the user with a failed
    // dispatch and a task that is no longer running.
    // Read once: the gate link and the first message's contract must agree across the awaits.
    const verdictGate = this.verdictWiring.verdictGateOn();
    const verdictLink = await this.verdictLinkOf(input, caller, verdictGate);
    const attachments = await taskAttachmentPaths(input.attachments, input.callerTurnId, (turnId) =>
      this.options.facts.messages(input.callerSessionId, turnId),
    );
    // Every check that can refuse the create has run: only now touch the disk.
    const location = await this.executionLocation(input, spaceId, sessionId);
    await this.stopTakenOver(original, location.claim);
    const queued = await this.queue.isFull();
    const instruction = taskInstruction(input, target, verdictGate);
    const assignment = this.createdAssignment(caller, input, queued, {
      attachments,
      instruction,
      takenOver: original?.assignment,
    });
    const created = await this.recordSession(input, sessionId, location, model);
    let session = created;
    let locationHint: string | undefined;
    try {
      ({ session, hint: locationHint } = await this.enterSubPath(created, location.subPath));
      // Before the first message (or the queued start) so the task's first Turn has the tools.
      // A refused grant fails the create and removes the task, like any other failure here.
      if (input.computerUse)
        await saveComputerUseGrant(this.options.computerUseGrants, session.sessionId);
      const queuePosition = queued ? await this.queue.position() : undefined;
      const link = spaceLinkOf(input, spaceId, Boolean(location.project), queuePosition);
      // Task and space link commit together: no task is ever left without its space.
      await this.options.tasks.openInSpace(session.sessionId, assignment, spaceId, link);
      // A dispatched review gates the task it checks, before anything can conclude it. Every
      // check that could refuse it ran above, before the disk was touched.
      if (verdictLink)
        await this.verdictWiring.linkVerdictReview(
          verdictLink.reviewOf,
          session.sessionId,
          verdictLink.reportKey,
        );
      // The original closes before its successor starts, so the two never run at once.
      await this.closeTakenOver(original, session.sessionId);
      // A queued task starts from `pendingStart`, which keeps these files for it.
      if (!queued) await this.queue.submit(session, instruction, caller, attachments);
    } catch (error) {
      // An unadmitted fresh conversation must not become a successful request-id replay.
      try {
        await this.options.conversation.lifecycle.deleteSession(session.sessionId);
      } finally {
        await releaseExecutionLocation(location.claim, this.options.logger);
      }
      throw error;
    }
    this.mark(session.sessionId);
    return acceptedWith(await this.accepted(session, assignment, false), locationHint, attachments);
  }

  private createdAssignment(
    caller: SessionRecord,
    input: AssignmentCreateInput,
    queued: boolean,
    start: {
      readonly attachments: readonly string[];
      readonly instruction: string;
      /** The task this one takes over; its successor answers in the same chat. */
      readonly takenOver: SessionAssignment | undefined;
    },
  ): SessionAssignment {
    const { attachments, instruction, takenOver } = start;
    return {
      ...this.makeAssignment(caller, {
        via: 'create',
        reportBack: input.reportBack !== false,
        requestId: input.requestId,
      }),
      goal: input.content,
      doneWhen: input.doneWhen,
      userWords: input.userWords,
      // A takeover is dispatched from the original's report Turn, which has no chat of its
      // own: like a desktop send, it keeps the chat the work answers in.
      ...followUpOrigin(input.originChannel, takenOver),
      ...(input.reviewOf ? { reviewOf: { ...input.reviewOf } } : {}),
      ...(queued
        ? {
            pendingStart: {
              content: instruction,
              queuedAt: this.options.nowMs(),
              ...(attachments.length ? { attachments: [...attachments] } : {}),
            },
          }
        : {}),
    };
  }

  /** Creates the task conversation; a failed create gives back what this call put on disk. */
  private async recordSession(
    input: AssignmentCreateInput,
    sessionId: string,
    location: Awaited<ReturnType<AssignmentService['executionLocation']>>,
    model: ConversationModelSelection | undefined,
  ): Promise<SessionRecord> {
    const { project, workspaceDir, runLocation } = location;
    try {
      return await this.options.records.createSession({
        sessionId,
        agentName: await this.options.agents.taskAgent(input.agent),
        workspaceDir,
        // The space directory is allocated here, not by the caller: keep its identity.
        isDefaultWorkspace: !project,
        preserveDefaultWorkspaceIdentity: true,
        // The task may run in a directory inside the Project: record the Project itself so
        // that directory is never registered as a Project of its own.
        ...(project ? { projectWorkspaceDir: project.projectDir } : {}),
        ...(runLocation ? { runLocation, appMode: 'coding' as const } : {}),
        title: input.title,
        sessionKind: 'conversation',
        parentSessionId: null,
        // The task graph owns the assigner link; a Session-only reader (the TUI's
        // delegation view) has no other way back to the coordinator that owns this
        // task, so the dispatch records it on the Session record too.
        purpose: createBunnyAssignmentPurpose(input.callerSessionId),
        visibility: project ? 'visible' : 'hidden',
        ...(model ? { model } : {}),
      });
    } catch (error) {
      await releaseExecutionLocation(location.claim, this.options.logger);
      throw error;
    }
  }

  /**
   * Every task names its space (id or exact name), which must exist; a successor that names none
   * keeps its original's. The space the user has open never decides it (R3.6).
   */
  private async routeSpace(named: string | undefined): Promise<string> {
    const spaces = await this.options.worklines.list();
    const wanted = named?.trim();
    if (!wanted)
      throw Object.assign(new Error(assignmentSpaceRequired(spaces)), {
        code: 'ASSIGNMENT_SPACE_REQUIRED',
      });
    const match =
      spaces.find((item) => item.id === wanted) ?? spaces.find((item) => item.name === wanted);
    if (!match)
      throw Object.assign(new Error(assignmentSpaceNotFound(wanted, spaces)), {
        code: 'ASSIGNMENT_INVALID_SPACE',
      });
    return match.id;
  }

  /**
   * Where a new task runs. A task that names a project works in the project and leaves
   * `artifacts/<sid8>-<slug>.link.json` pointing at it; a task that names none works in the
   * directory this Runtime was started in, and only a Runtime without a working directory of
   * its own falls back to `artifacts/<sid8>-<slug>/` of its space. The claim lists what this
   * call created, for a failed create to give back.
   */
  private async executionLocation(
    input: AssignmentCreateInput,
    spaceId: string,
    sessionId: string,
  ) {
    const project = await this.executionProject(input.project);
    if (!project && input.worktree === true) throw new Error('A worktree requires a Git project');
    const taskEntry = path.join(
      this.options.worklines.directory(spaceId),
      SPACE_ARTIFACTS_DIR,
      assignmentEntryName(sessionId, input.title),
    );
    if (!project) {
      const claim = { createdDirs: await claimDirectory(taskEntry) };
      return {
        project,
        workspaceDir: taskEntry,
        runLocation: undefined,
        subPath: undefined,
        claim,
      };
    }
    const start = await projectStart(
      project.directory,
      input.worktree === true,
      this.options.nowMs(),
    );
    const link = await claimFile(
      `${taskEntry}.link.json`,
      assignmentLink({
        sessionId,
        title: input.title,
        path: project.directory,
        runLocation: start.runLocation?.mode ?? 'current',
        createdAtMs: this.options.nowMs(),
      }),
    );
    return { project, ...start, claim: mergeClaims(start.claim, link) };
  }

  private executionProject(reference: string | undefined): Promise<ProjectTarget | undefined> {
    const normalized = reference?.trim();
    if (normalized === 'default') return Promise.resolve(undefined);
    return normalized === undefined ? this.defaultProject() : this.project(normalized);
  }

  private defaultProject(): Promise<ProjectTarget | undefined> {
    return defaultProjectOf(
      this.options.workingDirectory?.(),
      this.options.internalDirectories?.(),
    );
  }

  /**
   * A worktree is made at the repository root; a task asked to run in a directory
   * inside the repository then starts at the same directory inside its worktree.
   * The project and the worktree stay recorded under the repository root. The
   * worktree checks out HEAD, so a directory that exists only in uncommitted work
   * is absent there: the task then starts at the worktree root and is told why.
   */
  private async enterSubPath(
    session: SessionRecord,
    subPath: string | undefined,
  ): Promise<{ session: SessionRecord; hint?: string }> {
    if (!subPath) return { session };
    const dir = path.join(session.workspaceDir, subPath);
    if (!(await isDirectory(dir))) return { session, hint: worktreeSubPathMissing(subPath) };
    const updated = await this.options.sessions.update(session.sessionId, { workspaceDir: dir });
    if (!updated) throw new Error('Assignment target was deleted');
    return { session: updated };
  }

  private async replay(input: AssignmentCreateInput): Promise<AssignmentAccepted | undefined> {
    validateCreateInput(input); // a malformed retry is refused, not replayed
    if (!input.requestId) return undefined;
    const [task] = await this.options.tasks.list({
      request: { assignerSessionId: input.callerSessionId, requestId: input.requestId },
    });
    const session = task && (await this.options.sessions.get(task.sessionId));
    return session ? this.accepted(session, task.assignment, true) : undefined;
  }

  private async accepted(
    session: SessionRecord,
    assignment: SessionAssignment,
    reused: boolean,
  ): Promise<AssignmentAccepted> {
    const id = this.options.worklines.sessionSpace(session.sessionId);
    const space = id && (await this.options.worklines.list()).find((item) => item.id === id);
    const label = executionLocationLabel(session);
    return {
      // A task whose space was deleted since it was dispatched belongs to none.
      ...(id ? { space: { id, name: space ? space.name : id } } : {}),
      executionLocation: { directory: session.workspaceDir, label },
      sessionId: session.sessionId,
      title: session.title ?? '',
      projectDir: projectDirectoryOf(session),
      projectName: session.isDefaultWorkspace
        ? 'default'
        : path.basename(projectDirectoryOf(session)),
      worklineId: this.options.worklines.sessionSpace(session.sessionId),
      ...(assignment.pendingStart ? { queued: true } : {}),
      agentName: session.agentName,
      status: 'accepted',
      reused,
      reportBack: assignment.reportBack === true,
    };
  }

  /**
   * Only Bunny's own conversations assign tasks; every task row is written for
   * one of them. Bunny's task tree has two levels: a task, even one run by the
   * Bunny agent, never assigns further work; its own sub-agents stay available.
   */
  private async requireAssigner(callerSessionId: string): Promise<SessionRecord> {
    const caller = await this.require(callerSessionId);
    const isTask = (await this.options.tasks.get(caller.sessionId)) !== undefined;
    assertBunnyAssigner(caller, isTask, BUNNY_AGENT_NAME);
    return caller;
  }

  /** The assigner facts of a new round; the caller is a checked Bunny conversation. */
  private makeAssignment(
    caller: SessionRecord,
    input: { via: 'create' | 'send'; reportBack: boolean; requestId?: string },
  ): SessionAssignment {
    const { via, reportBack, requestId } = input;
    return {
      assignerSessionId: caller.sessionId,
      assignerAgentName: caller.agentName,
      assignerWasRoot: caller.sessionType === 'root',
      reportBack,
      assignedAt: this.options.nowMs(),
      via,
      depth: 1,
      ...(requestId ? { requestId, requestAssignerSessionId: caller.sessionId } : {}),
    };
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

  private async require(id: string): Promise<SessionRecord> {
    const session = await this.options.sessions.get(id);
    if (!session || session.archived) throw new Error(`Session is missing or archived: ${id}`);
    return session;
  }
}
