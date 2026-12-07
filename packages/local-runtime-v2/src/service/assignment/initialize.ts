import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import type { GlobalEvent } from '@mavis/shared/global-events';
import type { SessionMessagesView } from '@mavis/agent-tools/desktop';

import { settleInBackground } from '../../infra/async/settle.js';
import { AssignmentService } from './orchestration/assignment.service.js';
import { AssignmentReportService } from './orchestration/report.service.js';
import { AssignmentUpdateService } from './orchestration/update.service.js';
import { AssignmentActivityService } from './orchestration/activity.service.js';
import { AssignmentStateView } from './state/assignment-state-view.js';
import { findOwningTaskSessionId } from './orchestration/session-ancestry.js';
import { ClosedTaskBackgroundService } from './closed-task-background.service.js';
import type { AssignmentOptions, AssignmentStatus } from './contracts.js';
import { rememberingAssignmentReviews } from './text-review/memo-gate.js';
import { passedReads, withheldTaskMessages, type ReadMessage } from './text-review/task-read.js';
import { reviewTaskWrites } from './text-review/guarded-tasks.js';

export function initializeAssignments(
  input: AssignmentOptions,
  publishUpdate: (status: AssignmentStatus) => void,
) {
  // Every assignment service sees only coordinator-owned work, and writes its tasks through the
  // write review: one gate per kind of write, each shared so a text reviewed by a service is not
  // reviewed again.
  const reviews = input.writeReview && rememberingAssignmentReviews(input.writeReview);
  const writeReview = reviews?.writes;
  const readReview = reviews && { ...reviews.taskRead, passed: passedReads() };
  const options: AssignmentOptions = {
    ...input,
    events: coordinatorEvents(input),
    ...(writeReview ? { writeReview, tasks: reviewTaskWrites(input.tasks, writeReview) } : {}),
  };
  let updates: AssignmentUpdateService;
  let service: AssignmentService;
  const closedTaskBackground = new ClosedTaskBackgroundService(options);
  // Every task change refreshes its live status.
  const changed = (id: string): void => {
    updates.mark(id);
  };
  const reports = new AssignmentReportService(options, changed);
  // `service` is built below; the callback only runs once a round is observed hanging.
  const activity = new AssignmentActivityService(options, changed, (close) =>
    service.closeHung(close),
  );
  // Bunny's materialized task state (spec 9.6), fed by the same projections `assignment.updated` carries.
  const stateView = new AssignmentStateView({
    sessions: options.sessions,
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
  updates = new AssignmentUpdateService({
    sessions: options.sessions,
    tasks: options.tasks,
    status: (session, assignment) => service.status(session, assignment),
    events: options.events,
    publish: (status) => {
      stateView.observe(status);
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
  const unsubscribe = options.events.subscribe({
    next: (event) => {
      if (event.type === 'session.start')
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
      if (
        event.type === 'session.finish' ||
        event.type === 'session.error' ||
        event.type === 'session.abort'
      )
        release(event.payload.sessionId, (id) => service.release(id));
      if (event.type === 'questionnaire.ask' && options.tasks.assignerOf(event.payload.sessionId))
        release(event.payload.sessionId, (id) => service.waiting(id));
      // A subagent waiting for approval blocks the task above it, which then gives up its slot.
      if (event.type === 'permission.ask')
        release(event.payload.sessionId, async (id) => {
          const owner = await findOwningTaskSessionId(options, id);
          if (owner) await service.waiting(owner);
        });
    },
  });
  return {
    service,
    stateView,
    /** Where background results of a closed Bunny task go instead of its Session (6.1). */
    closedTaskBackground,
    /**
     * A page of a task Session, or of a Session under it, as the coordinator reads it: every
     * message whose returned fields the write review refuses is withheld, and one an earlier read
     * let through unchanged is not reviewed again.
     */
    screenTaskMessages: <M extends ReadMessage>(
      taskId: string,
      messages: readonly M[],
      view?: SessionMessagesView,
    ) => withheldTaskMessages(readReview, taskId, messages, view),
    /**
     * Startup recovery, never readiness: submits work queued before the last
     * shutdown and redelivers reports the previous process left undelivered.
     */
    recover: async (signal?: AbortSignal) => {
      if (signal?.aborted) return;
      stateView.rebuild();
      await service.ready();
      if (signal?.aborted) return;
      await reports.ready();
    },
    close: async () => {
      unsubscribe();
      await Promise.all([
        activity.close(),
        reports.close(),
        updates.close(),
        service.close(),
        closedTaskBackground.close(),
        releasing,
      ]);
    },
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
]);

/**
 * The events of coordinator-owned work, judged without a read: a coordinator
 * Agent's own Sessions (by the roster) and the Sessions holding a task (by the
 * task index). Approval and question events pass for every Session; their
 * handlers find the task in the index before they read the store.
 */
function coordinatorEvents(options: AssignmentOptions): AssignmentOptions['events'] {
  const owned = (event: GlobalEvent): boolean => {
    if (REQUEST_EVENTS.has(event.type)) return true;
    const sessionId: unknown = Reflect.get(event.payload, 'sessionId');
    if (typeof sessionId !== 'string') return false;
    if (options.tasks.assignerOf(sessionId) !== undefined) return true;
    const agentName: unknown = Reflect.get(event.payload, 'agentName');
    return (
      typeof agentName === 'string' &&
      isCoordinatorAgent(options.coordinators.coordinationOf(agentName))
    );
  };
  return {
    subscribe: (subscriber) =>
      options.events.subscribe({
        next: (event) => {
          if (owned(event)) subscriber.next(event);
        },
      }),
  };
}
