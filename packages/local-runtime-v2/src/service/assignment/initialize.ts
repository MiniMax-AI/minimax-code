import { resolveAssignmentTaskSession } from './boundary/index.js';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import type { GlobalEvent } from '@mavis/shared/global-events';
import type { SessionMessagesView } from '@mavis/agent-tools/desktop';

import { settleInBackground } from '../../infra/async/settle.js';
import { usesSshDefaultModel } from './permission/task-preparation.js';
import { AssignmentService } from './orchestration/assignment.service.js';
import { observeExternalFiles } from './review-checks/external-files.js';
import { AssignmentReportService } from './orchestration/report.service.js';
import { AssignmentUpdateService } from './orchestration/update.service.js';
import { AssignmentActivityService } from './orchestration/activity.service.js';
import { AssignmentStateView } from './state/assignment-state-view.js';
import { findOwningTaskSessionId } from './boundary/session-ancestry.js';
import { AssignmentAttentionWakeService } from './report-inbox/attention-wake.service.js';
import { ClosedTaskBackgroundService } from './closed-task-background.service.js';
import type { AssignmentOptions, AssignmentStatus, AssignmentWriteReviews } from './contracts.js';
import { rememberingAssignmentReviews } from './text-review/memo-gate.js';
import { passedReads, withheldTaskMessages, type ReadMessage } from './text-review/task-read.js';
import { reviewTaskWrites } from './text-review/guarded-tasks.js';
import { isByokOutboundPair, resolveInDispatchScope } from './text-review/task-text.js';

export function initializeAssignments(
  input: AssignmentOptions,
  publishUpdate: (status: AssignmentStatus) => void,
) {
  // Every assignment service sees only coordinator-owned work, and writes its tasks through the
  // write review: one gate per kind of write, each shared so a text reviewed by a service is not
  // reviewed again.
  const reviews = input.writeReview && rememberingAssignmentReviews(input.writeReview);
  const writeReview = reviews?.writes && withAssignmentByokContext(reviews.writes, input);
  const readReview = reviews && { ...reviews.taskRead, passed: passedReads() };
  const files = observeExternalFiles(input);
  if (input.externalHarness) input.externalHarness.observeWorkdir = files.begin;
  const options: AssignmentOptions = {
    ...input,
    externalChanges: files.get,
    events: coordinatorEvents(input),
    ...(writeReview ? { writeReview, tasks: reviewTaskWrites(input.tasks, writeReview) } : {}),
  };
  let updates: AssignmentUpdateService;
  let service: AssignmentService;
  const attentionWake = new AssignmentAttentionWakeService(options);
  const closedTaskBackground = new ClosedTaskBackgroundService(options);
  // Every task change refreshes its live status.
  const changed = (id: string): void => {
    updates.mark(id);
  };
  const reports = new AssignmentReportService(options, changed);
  const unsubscribeReminderCancelledRecheck = options.facts.onSelfReminderCancelled?.((event) => {
    changed(event.sessionId);
    reports.recheckHeld(event.sessionId);
  });
  // `service` is built below; the callback only runs once a round is observed hanging.
  const activity = new AssignmentActivityService(
    options,
    changed,
    (close) => service.closeHung(close),
    {
      onStall: (stall) => {
        attentionWake.cancelBackgroundOnly(stall.sessionId);
        settleInBackground(
          attentionWake.notifyStalled({
            taskSessionId: stall.sessionId,
            turnId: stall.turnId,
            kind: stall.kind,
            reason: stall.reason,
            stalledAtMs: stall.stalledAtMs,
          }),
        );
      },
      onStallCleared: (sessionId) => {
        attentionWake.cancelStall(sessionId);
      },
    },
  );
  // Bunny's materialized task state (spec 9.6), fed by the same projections `assignment.updated` carries.
  const stateView = new AssignmentStateView({
    sessions: { get: (id, assignment) => resolveAssignmentTaskSession(options, id, assignment) },
    tasks: options.tasks,
    status: (session, assignment) => service.status(session, assignment),
    nowMs: options.nowMs,
  });
  service = new AssignmentService(options, changed, activity, reports);
  // The verdict writes live on the assignment service; the report service only reports rounds.
  reports.bindVerdictPort({
    record: (review) => service.recordReviewerVerdict(review),
    abandon: (release) => service.abandonVerdictReview(release),
  });
  reports.bindRestartContinuation((id) => service.continueAfterRestart(id));
  updates = new AssignmentUpdateService({
    sessions: options.sessions,
    tasks: options.tasks,
    ...(options.remote ? { remote: options.remote } : {}),
    status: (session, assignment) => service.status(session, assignment),
    events: options.events,
    publish: (status) => {
      if (options.worklines.isDeletedSpaceTask?.(status.session.sessionId)) {
        attentionWake.cancelBackgroundOnly(status.session.sessionId);
        return;
      }
      stateView.observe(status);
      attentionWake.observeTaskStatus(status);
      publishUpdate(status);
    },
    logger: options.logger,
  });
  let releasing: Promise<void> | undefined;
  const release = (id: string, run: (id: string) => Promise<void>): void => {
    releasing = (async () => {
      try {
        await run(id);
      } catch (error) {
        options.logger.warn({ error }, 'Assignment queue release failed');
      }
    })();
  };
  const unsubscribe = subscribeAssignmentEvents({
    options,
    rawEvents: input.events,
    service,
    attentionWake,
    release,
  });
  return {
    service,
    stateView,
    observedFailure: (sessionId: string) => reports.observedFailure(sessionId),
    notifyStalled: (stallInput: Parameters<AssignmentAttentionWakeService['notifyStalled']>[0]) =>
      attentionWake.notifyStalled(stallInput),
    runReportBackstop: () => reports.runBackstopNow(),
    ingestRemote: (signal: Parameters<AssignmentReportService['ingestRemote']>[0]) =>
      reports.ingestRemote(signal),
    remoteSlotReleased: (sessionId: string, state: 'waiting' | 'ended') =>
      state === 'waiting' ? service.waiting(sessionId) : service.release(sessionId),
    remoteTurnStarted: (sessionId: string, startedAtMs: number, turnId?: string) =>
      service.started(sessionId, startedAtMs, turnId),
    mark: changed,
    recheckHeld: (sessionId: string) => reports.recheckHeld(sessionId),
    /** Where background results of a closed Bunny task go instead of its Session (6.1). */
    closedTaskBackground,
    /**
     * A page of a task Session, or of a Session under it, as the coordinator reads it: every
     * message whose returned fields the write review refuses is withheld, and one an earlier read
     * let through unchanged is not reviewed again.
     */
    screenTaskMessages: async <M extends ReadMessage>(
      taskId: string,
      messages: readonly M[],
      view?: SessionMessagesView,
      callerSessionId?: string,
    ): Promise<readonly M[]> => {
      let byokCaller = false;
      if (callerSessionId !== undefined) {
        try {
          byokCaller = (await writeReview?.isByokSession?.(callerSessionId)) === true;
        } catch {
          byokCaller = false;
        }
      }
      if (byokCaller) return messages;
      return withheldTaskMessages(readReview, taskId, messages, view);
    },
    /**
     * Startup recovery, never readiness: submits work queued before the last
     * shutdown, then recovers Bunny's inbox, which redelivers the wakes the previous
     * process left undelivered.
     */
    recover: async (signal?: AbortSignal) => {
      if (signal?.aborted) return;
      stateView.rebuild();
      await service.ready();
      if (signal?.aborted) return;
      await reports.ready();
      if (signal?.aborted) return;
      // The inbox's one startup scan: claims of the last process go back, the wakes it left
      // unwritten are written, and every event left open is taken up (event-driven spec 2.15).
      await options.inbox.recover(signal);
    },
    close: async () => {
      unsubscribe();
      unsubscribeReminderCancelledRecheck?.();
      if (input.externalHarness?.observeWorkdir === files.begin)
        input.externalHarness.observeWorkdir = undefined;
      await Promise.all([
        activity.close(),
        reports.close(),
        updates.close(),
        service.close(),
        await closedTaskBackground.close(),
        await attentionWake.close(),
        await releasing,
      ]);
    },
  };
}

function withAssignmentByokContext(
  writes: AssignmentWriteReviews,
  input: AssignmentOptions,
): AssignmentWriteReviews {
  const customDispatch = writes.isByokDispatch;
  let isByokDispatch: AssignmentWriteReviews['isByokDispatch'];
  if (customDispatch) {
    isByokDispatch = async (dispatch) =>
      (
        await resolveInDispatchScope(async () => {
          try {
            return {
              modelResolved: false,
              byok: (await customDispatch(dispatch)) === true,
            };
          } catch {
            return { modelResolved: false, byok: false };
          }
        })
      ).byok;
  } else if (writes.isByokSession && writes.isByokModel) {
    isByokDispatch = async (dispatch) =>
      (
        await resolveInDispatchScope(async () => {
          let model = dispatch.model;
          let modelResolved = false;
          const byok = await isByokOutboundPair(writes, dispatch.callerSessionId, async () => {
            try {
              const caller =
                dispatch.callerSessionId && (await input.sessions.get(dispatch.callerSessionId));
              if (!caller) return false;
              model = input.taskModel
                ? await input.taskModel(caller.agentName, dispatch.model)
                : dispatch.model;
              modelResolved = true;
              if (usesSshDefaultModel(dispatch, model)) {
                model = undefined;
                return false;
              }
              return (await writes.isByokModel?.(model)) === true;
            } catch {
              modelResolved = false;
              return false;
            }
          });
          return { model, modelResolved, byok };
        })
      ).byok;
  }
  return {
    ...writes,
    currentRoot: writes.currentRoot ?? ((agentName) => input.agents.currentRoot(agentName)),
    ...(isByokDispatch ? { isByokDispatch } : {}),
  };
}

/** Approval and question events: a subagent's request belongs to the task above it. */
const REQUEST_EVENTS: ReadonlySet<GlobalEvent['type']> = new Set([
  'permission.ask',
  'permission.resolved',
  'questionnaire.ask',
  'questionnaire.dismiss',
  'questionnaire.superseded',
  // A v2 skip publishes only this (`dismissedAt` set); it moves held reports on.
  'questionnaire.state',
  'quota.auto_resume.updated',
  'background_task.updated',
]);

/**
 * The events of coordinator-owned work, judged without a read: a coordinator
 * Agent's own Sessions (by the roster) and the Sessions holding a task (by the
 * task index). Approval and question events pass for every Session; their
 * handlers find the task in the index before they read the store.
 */
function isCoordinatorOwnedEvent(options: AssignmentOptions, event: GlobalEvent): boolean {
  if (REQUEST_EVENTS.has(event.type)) return true;
  const sessionId: unknown = Reflect.get(event.payload, 'sessionId');
  if (typeof sessionId !== 'string') return false;
  if (options.tasks.assignerOf(sessionId) !== undefined) return true;
  const agentName: unknown = Reflect.get(event.payload, 'agentName');
  return (
    typeof agentName === 'string' &&
    isCoordinatorAgent(options.coordinators.coordinationOf(agentName))
  );
}

function coordinatorEvents(options: AssignmentOptions): AssignmentOptions['events'] {
  return {
    subscribe: (subscriber) =>
      options.events.subscribe({
        next: (event) => {
          if (isCoordinatorOwnedEvent(options, event)) subscriber.next(event);
        },
      }),
  };
}

function extractQuestionDetail(request: unknown): string | undefined {
  const req = request as { title?: string; steps?: { question?: string }[] } | undefined;
  return req?.title ?? req?.steps?.[0]?.question;
}

interface EventSubscriptionDeps {
  readonly options: AssignmentOptions;
  readonly rawEvents: AssignmentOptions['events'];
  readonly service: AssignmentService;
  readonly attentionWake: AssignmentAttentionWakeService;
  readonly release: (id: string, run: (id: string) => Promise<void>) => void;
}

function subscribeAssignmentEvents(deps: EventSubscriptionDeps) {
  const { options, rawEvents, service, attentionWake, release } = deps;
  return rawEvents.subscribe({
    next: (event) => {
      const owned = isCoordinatorOwnedEvent(options, event);
      if (event.type === 'session.finish' || event.type === 'session.error') {
        const turnId = event.payload.turnId;
        release(event.payload.sessionId, async (id) => {
          if (owned) await service.release(id);
          await handleSessionFinishQuestions(deps, id, turnId);
        });
        return;
      }
      if (!owned) return;
      if (event.type === 'session.start') {
        settleInBackground(
          (async () => {
            try {
              await service.started(event.payload.sessionId, event.timestamp, event.payload.turnId);
            } catch (error) {
              options.logger.warn(
                { error, sessionId: event.payload.sessionId },
                'Assignment resume failed',
              );
            }
          })(),
        );
        return;
      }
      if (event.type === 'session.abort') {
        release(event.payload.sessionId, (id) => service.release(id));
        return;
      }
      if (event.type === 'questionnaire.ask') {
        release(event.payload.sessionId, (id) => handleQuestionnaireAsk(deps, id, event.payload));
        return;
      }
      // A subagent waiting for approval blocks the task above it, which then gives up its slot.
      if (event.type === 'permission.ask') {
        release(event.payload.sessionId, async (id) => {
          const owner = await findOwningTaskSessionId(options, id);
          if (!owner) return;
          await service.waiting(owner);
          attentionWake.cancelBackgroundOnly(owner);
          const detail = [event.payload.toolName, event.payload.reason]
            .filter(Boolean)
            .join(': ');
          await attentionWake.notifyWaiting({
            taskSessionId: owner,
            requesterSessionId: id,
            requestId: event.payload.requestId,
            waitKind: 'approval',
            ...(detail ? { detail } : {}),
          });
        });
      }
    },
  });
}

async function handleQuestionnaireAsk(
  deps: EventSubscriptionDeps,
  id: string,
  payload: Extract<GlobalEvent, { type: 'questionnaire.ask' }>['payload'],
): Promise<void> {
  const { options, service, attentionWake } = deps;
  const reqObj = payload.request as
    | { browserHandoffId?: string; hasBrowserHandoff?: boolean; mode?: string; responseMode?: string }
    | undefined;
  const browserHandoffId =
    reqObj?.browserHandoffId ?? (reqObj?.hasBrowserHandoff ? 'bound' : undefined);
  if (
    reqObj?.mode === 'plugin-preparation' ||
    (reqObj?.responseMode === 'async' && !browserHandoffId)
  ) {
    return;
  }
  const owner = await findOwningTaskSessionId(options, id);
  if (!owner) return;
  await service.waiting(owner);
  if (payload.deliveryReason === 'recovery') return;
  attentionWake.cancelBackgroundOnly(owner);
  const detail = extractQuestionDetail(payload.request);
  await attentionWake.notifyWaiting({
    taskSessionId: owner,
    requesterSessionId: id,
    requestId: payload.requestId,
    waitKind: 'answer',
    ...(detail ? { detail } : {}),
    ...(browserHandoffId ? { browserHandoffId } : {}),
  });
}

async function resolveFinishedQuestionStatus(
  options: AssignmentOptions,
  sessionId: string,
  currentStatus: string,
  finishedTurnId?: string,
): Promise<'idle' | 'finished' | undefined> {
  if (currentStatus === 'aborted' || currentStatus === 'interrupted') return undefined;
  if (currentStatus !== 'started') return 'idle';
  const latest = await options.facts.latestTurn?.(sessionId);
  if (latest?.turnId && finishedTurnId && latest.turnId !== finishedTurnId) return undefined;
  return 'finished';
}

async function handleSessionFinishQuestions(
  deps: EventSubscriptionDeps,
  id: string,
  finishedTurnId?: string,
): Promise<void> {
  const { options, service, attentionWake } = deps;
  if (!options.facts.listBlockingQuestions) return;
  const owner = await findOwningTaskSessionId(options, id);
  if (!owner) return;
  const requester = await options.sessions.get(id);
  if (!requester) return;
  const status = await resolveFinishedQuestionStatus(options, id, requester.status, finishedTurnId);
  if (!status) return;
  const questions = (
    await options.facts.listBlockingQuestions({
      sessionId: requester.sessionId,
      agentName: requester.agentName,
      status,
    })
  ).filter((q) => !q.browserHandoffId);
  if (!questions.length) return;
  await service.waiting(owner);
  attentionWake.cancelBackgroundOnly(owner);
  for (const question of questions) {
    await attentionWake.notifyWaiting({
      taskSessionId: owner,
      requesterSessionId: id,
      requestId: question.requestId,
      waitKind: 'answer',
      ...(question.detail ? { detail: question.detail } : {}),
    });
  }
}
