import type { GlobalEvent } from '@mavis/shared/global-events';
import type { SessionAssignment, SessionRecord } from '../../session-system/index.js';
import type { AssignmentOptions, AssignmentStatus } from '../contracts.js';
import { findOwningTaskSessionId } from './session-ancestry.js';

export interface AssignmentUpdateOptions {
  readonly sessions: Pick<AssignmentOptions['sessions'], 'get'>;
  readonly tasks: Pick<AssignmentOptions['tasks'], 'get' | 'assignerOf'>;
  readonly status: (
    session: SessionRecord,
    assignment: SessionAssignment,
  ) => Promise<AssignmentStatus>;
  readonly events: AssignmentOptions['events'];
  readonly publish: (status: AssignmentStatus) => void;
  readonly logger: AssignmentOptions['logger'];
}

/** Recomputes an assigned session's state whenever an event can change it, and publishes it. */
export class AssignmentUpdateService {
  private readonly dirty = new Set<string>();
  private readonly unsubscribe: () => void;
  private draining: Promise<void> | undefined;
  private readonly resolving = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly options: AssignmentUpdateOptions) {
    this.unsubscribe = options.events.subscribe({
      next: (event) => {
        const sessionId = affectedSession(event);
        if (!sessionId) return;
        this.mark(sessionId);
        if (event.type === 'permission.ask' || event.type === 'permission.resolved')
          this.markOwningTask(sessionId);
      },
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    this.dirty.clear();
    await Promise.all([this.draining, ...this.resolving]);
  }

  mark(sessionId: string): void {
    if (this.closed) return;
    this.dirty.add(sessionId);
    this.draining ??= this.runDrain();
  }

  /**
   * A subagent's approval request changes the state of the task above it, which
   * counts the request; the subagent Session itself has no task to publish.
   */
  private markOwningTask(sessionId: string): void {
    const lookup: { done?: Promise<void> } = {};
    lookup.done = (async () => {
      // Registered before the first await, so close() always waits for this lookup.
      await Promise.resolve();
      try {
        const owner = await findOwningTaskSessionId(this.options, sessionId);
        if (owner && owner !== sessionId) this.mark(owner);
      } catch (error) {
        this.options.logger.warn(
          { sessionId, error: error instanceof Error ? error.message : String(error) },
          'Assignment owner lookup failed',
        );
      } finally {
        if (lookup.done) this.resolving.delete(lookup.done);
      }
    })();
    this.resolving.add(lookup.done);
  }

  private async runDrain(): Promise<void> {
    try {
      await this.drain();
    } finally {
      this.draining = undefined;
      const pending = this.dirty.values().next().value;
      if (pending !== undefined) this.mark(pending);
    }
  }

  // An event that arrives while its session is being read marks it dirty again,
  // so the last published state always reflects the latest event.
  private async drain(): Promise<void> {
    await Promise.resolve();
    for (const sessionId of this.dirty) {
      this.dirty.delete(sessionId);
      if (this.closed) return;
      try {
        await this.publishOne(sessionId);
      } catch (error) {
        this.options.logger.warn(
          { sessionId, error: error instanceof Error ? error.message : String(error) },
          'Assignment update failed',
        );
      }
    }
  }

  /** Publishes a live task's status unless it was archived or closed out meanwhile. */
  private async publishOne(sessionId: string): Promise<void> {
    // A Session without a task, such as a subagent asking for approval, has nothing to publish.
    if (this.options.tasks.assignerOf(sessionId) === undefined) return;
    const session = await this.options.sessions.get(sessionId);
    const assignment = session && (await this.options.tasks.get(sessionId));
    if (!session || !assignment || session.archived) return;
    const status = await this.options.status(session, assignment);
    const current = await this.options.sessions.get(sessionId);
    if (this.closed || !current || current.archived) return;
    if (await this.options.tasks.get(sessionId)) this.options.publish(status);
  }
}

const ASSIGNMENT_EVENTS = new Set<GlobalEvent['type']>([
  'session.start',
  'session.finish',
  'session.error',
  'session.abort',
  'session.queue.updated',
  'session.title_updated',
  'permission.ask',
  'permission.resolved',
  'questionnaire.ask',
  'questionnaire.dismiss',
  'questionnaire.superseded',
  // A v2 skip only publishes this; the task stops reading as waiting for an answer.
  'questionnaire.state',
  // Background work keeps a quiet round in progress; its start and end change the state.
  'background_task.updated',
]);
function affectedSession(event: GlobalEvent): string | undefined {
  if (!ASSIGNMENT_EVENTS.has(event.type)) return undefined;
  const id: unknown = Reflect.get(event.payload, 'sessionId');
  return typeof id === 'string' ? id : undefined;
}
