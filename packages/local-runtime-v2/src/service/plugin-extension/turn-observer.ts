import { settleInBackground } from '../../infra/async/settle.js';
import type {
  ObservedTurnFrame,
  PluginExtensionServiceOptions,
  SpawnedAgentAnswer,
} from './contracts.js';
import { answerFields } from './sdk/observe-answer.js';
import type { ProjectedObserveEvent } from './observe-projector.js';
import { TurnFrameProjector } from './observe-projector.js';
import type { ObserveEventName } from './sdk/contracts/events.js';

/**
 * Routes committed turn frames to observe events of the plugin's session. A child session
 * (subagent, task) delivers into its root session with `agentId` set to the child session id, so
 * a preview only ever sees its own session's agents. Frames of one session keep their order: they
 * all wait on the same cached route before projecting. The one exception is the `turn.complete` of
 * a child, which first asks whether a plugin spawned it; that child has no later frames to overtake.
 * It waits for the answer only while the spawner is here to receive it, and every plugin observing
 * the session then shares that delay. A frame's in-process content handle is passed to the
 * projector with `listens`, so content is read only for an event some hook of the session receives.
 */

export interface TurnObserverDeps {
  readonly sessionParent: (sessionId: string) => Promise<string | null | undefined>;
  /** Some activation anywhere registers an observe event; otherwise frames are ignored outright. */
  readonly anyObserver: () => boolean;
  /** The session runs an activation that registers an observe event. */
  readonly observes: (sessionId: string) => boolean;
  readonly observesContent: (sessionId: string) => boolean;
  /** Some live activation of the session has a hook for `event` whose matcher claims `match`. */
  readonly listens: (
    sessionId: string,
    event: ObserveEventName,
    match: Readonly<Record<string, string>>,
  ) => boolean;
  readonly dispatch: (sessionId: string, events: readonly ProjectedObserveEvent[]) => void;
  /**
   * The session's main agent finished a turn; its `turn.complete` was just dispatched. Subagent
   * and task turns never call this.
   */
  readonly onMainTurnComplete: (sessionId: string) => void;
  readonly spawnedAnswer: PluginExtensionServiceOptions['spawnedAnswer'];
  /** This plugin has an activation in the session listening to `turn.complete`. */
  readonly observesTurnComplete: (sessionId: string, pluginId: string) => boolean;
  readonly onError: (error: unknown) => void;
  readonly nowMs: () => number;
}

interface Route {
  readonly sessionId: string;
  readonly agentId?: string;
}

const MAX_PARENT_DEPTH = 8;
const MAX_CACHED_ROUTES = 512;

export class ExtensionTurnObserver {
  private readonly routes = new Map<string, Promise<Route>>();
  private readonly projector: TurnFrameProjector;

  constructor(private readonly deps: TurnObserverDeps) {
    this.projector = new TurnFrameProjector(deps.nowMs);
  }

  observe(frame: ObservedTurnFrame): void {
    try {
      if (this.deps.anyObserver()) settleInBackground(this.deliver(frame));
    } catch (error) {
      this.deps.onError(error);
    }
  }

  async observesTurnContent(sessionId: string): Promise<boolean> {
    if (!this.deps.anyObserver()) return false;
    const route = await this.routeOf(sessionId);
    return this.deps.observesContent(route.sessionId);
  }

  private async deliver(frame: ObservedTurnFrame): Promise<void> {
    try {
      await this.project(await this.routeOf(frame.sessionId), frame);
    } catch (error) {
      this.deps.onError(error);
    }
  }

  private async project(route: Route, frame: ObservedTurnFrame): Promise<void> {
    if (!this.deps.observes(route.sessionId)) return;
    const events = this.projector.project({
      frameSessionId: frame.sessionId,
      sessionId: route.sessionId,
      ...(route.agentId ? { agentId: route.agentId } : {}),
      turnId: frame.turnId,
      event: frame.event,
      onError: this.deps.onError,
      ...(frame.content
        ? {
            content: frame.content,
            listens: (event, match) => this.deps.listens(route.sessionId, event, match),
          }
        : {}),
    });
    if (events.length === 0) return;
    const completes = events.some((event) => event.event === 'turn.complete');
    this.deps.dispatch(
      route.sessionId,
      route.agentId && completes ? await this.withAnswer(route, route.agentId, events) : events,
    );
    if (completes && !route.agentId) this.deps.onMainTurnComplete(route.sessionId);
  }

  /** The projected event stays shared and answer-free; the answer is routed to its spawner. */
  private async withAnswer(
    route: Route,
    agentId: string,
    events: readonly ProjectedObserveEvent[],
  ): Promise<readonly ProjectedObserveEvent[]> {
    const owned = await this.spawnedAnswer(route, agentId);
    if (!owned) return events;
    return events.map((event) =>
      event.event === 'turn.complete'
        ? {
            ...event,
            spawner: {
              pluginId: owned.pluginId,
              fields: answerFields(owned, event.payload['status']),
            },
          }
        : event,
    );
  }

  /** A failed lookup only costs the answer; the event itself still goes out. */
  private async spawnedAnswer(
    route: Route,
    agentId: string,
  ): Promise<SpawnedAgentAnswer | undefined> {
    try {
      return await this.deps.spawnedAnswer(agentId, (pluginId) =>
        this.deps.observesTurnComplete(route.sessionId, pluginId),
      );
    } catch (error) {
      this.deps.onError(error);
      return undefined;
    }
  }

  private routeOf(sessionId: string): Promise<Route> {
    const cached = this.routes.get(sessionId);
    if (cached) return cached;
    const holder: { pending?: Promise<Route> } = {};
    const pending = this.resolve(sessionId, holder);
    holder.pending = pending;
    this.routes.set(sessionId, pending);
    if (this.routes.size > MAX_CACHED_ROUTES) {
      const oldest = this.routes.keys().next().value;
      if (oldest !== undefined) this.routes.delete(oldest);
    }
    return pending;
  }

  private async resolve(sessionId: string, holder: { pending?: Promise<Route> }): Promise<Route> {
    let root = sessionId;
    let failed = false;
    try {
      await Promise.resolve();
      for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
        const parent = await this.deps.sessionParent(root);
        if (!parent) break;
        root = parent;
      }
    } catch (error) {
      failed = true;
      this.deps.onError(error);
    }
    if (failed && this.routes.get(sessionId) === holder.pending) {
      this.routes.delete(sessionId);
    }
    return root === sessionId ? { sessionId } : { sessionId: root, agentId: sessionId };
  }
}
