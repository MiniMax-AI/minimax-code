import { isCoordinatorAgent, type AgentCoordinationConfig } from '@mavis/shared/agent-coordination';

import type { SessionRecord } from '../../sessions/repo/contract.js';

/**
 * Coordination the bundled built-in Agents declare under `x-mavis.coordination`,
 * read once at startup. Only the built-in catalog can declare it, so a Custom or
 * Plugin Agent never appears here.
 */
export interface CoordinatorRoster {
  coordinationOf(agentName: string | null | undefined): AgentCoordinationConfig | undefined;
  /**
   * False while the built-in catalog could not be read: no Agent coordinates
   * then, though some may. Absent, the roster was read.
   */
  available?(): boolean;
  /**
   * Stops keeping the roster current: a pending retry never runs, and a read
   * still in flight changes nothing. The roster keeps what it has.
   */
  close?(): void;
}

export function createCoordinatorRoster(
  agents: Iterable<{ readonly name: string; readonly coordination?: AgentCoordinationConfig }>,
): CoordinatorRoster {
  const byName = new Map<string, AgentCoordinationConfig>();
  for (const agent of agents) if (agent.coordination) byName.set(agent.name, agent.coordination);
  return { coordinationOf: (agentName) => (agentName ? byName.get(agentName) : undefined) };
}

/** No Agent coordinates: every Session is ordinary. */
export const EMPTY_COORDINATOR_ROSTER: CoordinatorRoster = createCoordinatorRoster([]);

/**
 * The task repository's in-process index "task Session → assigner Agent". It is
 * loaded once with the repository and kept by every write the repository makes.
 * Another runtime sharing the data directory writes tasks this index never
 * sees; a check that must not miss them uses {@link storedAssignerOf}.
 */
export interface AssignmentTaskIndex {
  /** Assigner Agent of the Session's task; undefined when the Session has none. */
  assignerOf(sessionId: string): string | undefined;
  /**
   * {@link assignerOf}, and for a Session the index does not have, one read of
   * the store: another runtime sharing the data directory may have written its
   * task. A task found there joins the index. A read that fails reads as none.
   */
  storedAssignerOf(sessionId: string): string | undefined;
  /**
   * Reads every task again, after the task rows were replaced outside the
   * repository. A read that fails keeps the index as it was.
   */
  reloadAssigners(): void;
  /** False while the store was never read: a Session with a task may read as having none. */
  available(): boolean;
  /**
   * Loads an index the store never gave, at most once per retry interval;
   * whether the index is available now. Nothing is read once it is.
   */
  retryLoad(): boolean;
  /**
   * A user message of the Session carries an assigner's origin (its create or
   * send); the shared database only.
   */
  hasAssignmentMessage(sessionId: string): boolean;
}

/** A coordinator Agent's own Session, or a task Session a coordinator assigned. */
export type CoordinatorStanding = 'coordinator' | 'task';

export interface CoordinatorOwner {
  /** The Session itself, or its nearest ancestor with a standing. */
  readonly session: SessionRecord;
  readonly standing: CoordinatorStanding;
}

/**
 * The one judgement of coordinator-owned Sessions: a coordinator Agent's own
 * Sessions, the task Sessions a coordinator assigned, and the Sessions started
 * under either at any depth. Every other Session is ordinary and pays nothing
 * for it: a Session without a parent is judged from its record and the
 * in-process task index alone; only a child Session climbs its parent chain,
 * through the shared database.
 *
 * While the task index or the roster is unavailable, a Session that reads as
 * ordinary is checked for an assigner's message in the shared database: one
 * that has it, or has an ancestor with it, may be a task, and its owner is
 * unknown. Only such a Session retries the task index.
 */
export interface CoordinatorOwnership {
  readonly roster: CoordinatorRoster;
  /** From the record and the task index alone: zero reads. */
  standing(
    session: Pick<SessionRecord, 'sessionId' | 'agentName'>,
  ): CoordinatorStanding | undefined;
  /** A coordinator assigned the task on this Session: zero reads. */
  isAssignedTask(sessionId: string): boolean;
  /**
   * The Session's Agent from the shared database, read synchronously; null
   * when the Session is missing. For a judgement that has only the Session id.
   */
  agentOf?(sessionId: string): string | null;
  /**
   * The Session's coordinator-owned anchor, undefined for an ordinary Session.
   * Rejects when the owner is unknown: the parent chain cannot be read, or the
   * Session may be a task while the index or the roster is unavailable. The
   * caller decides what an unknown owner means.
   */
  owner(session: SessionRecord): Promise<CoordinatorOwner | undefined>;
}

/** What the owner judgement reads of the task index; the rest is optional for doubles. */
type OwnershipTaskIndex = Pick<AssignmentTaskIndex, 'assignerOf'> &
  Partial<Pick<AssignmentTaskIndex, 'available' | 'retryLoad' | 'hasAssignmentMessage'>>;

export function createCoordinatorOwnership(options: {
  readonly roster: CoordinatorRoster;
  readonly tasks: OwnershipTaskIndex;
  readonly sessions: { get(sessionId: string): Promise<SessionRecord | undefined> };
  readonly agentOf?: (sessionId: string) => string | null;
}): CoordinatorOwnership {
  const { roster, tasks, sessions } = options;
  const get = (id: string) => sessions.get(id);
  const coordinates = (agentName: string | undefined) =>
    isCoordinatorAgent(roster.coordinationOf(agentName));
  const isAssignedTask = (sessionId: string) => coordinates(tasks.assignerOf(sessionId));
  const standing = (
    session: Pick<SessionRecord, 'sessionId' | 'agentName'>,
  ): CoordinatorStanding | undefined => {
    if (coordinates(session.agentName)) return 'coordinator';
    return isAssignedTask(session.sessionId) ? 'task' : undefined;
  };
  const anchor = async (session: SessionRecord): Promise<CoordinatorOwner | undefined> => {
    const own = standing(session);
    if (own) return { session, standing: own };
    if (!session.parentSessionId) return undefined;
    const ancestor = await findSessionAncestor(get, session.parentSessionId, (candidate) =>
      Boolean(standing(candidate)),
    );
    const found = ancestor && standing(ancestor);
    return ancestor && found ? { session: ancestor, standing: found } : undefined;
  };
  /**
   * How many of the roster and the task index are readable. Neither becomes
   * unreadable again once read, so a change means one of them recovered.
   */
  const readable = () =>
    (roster.available?.() === false ? 0 : 1) + (tasks.available?.() === false ? 0 : 1);
  const degraded = () => readable() < 2;
  const marked = (session: SessionRecord) =>
    tasks.hasAssignmentMessage?.(session.sessionId) === true;
  /**
   * A judgement made before the roster or the index recovered is made again:
   * "no owner" read while either was unavailable proves nothing once it is
   * readable. Each recovery happens once, so this repeats at most twice.
   */
  const owner = async (session: SessionRecord): Promise<CoordinatorOwner | undefined> => {
    const seen = readable();
    const found = await anchor(session);
    if (found) return found;
    if (readable() !== seen) return owner(session);
    if (!degraded()) return undefined;
    const mayBeTask =
      marked(session) ||
      (session.parentSessionId
        ? (await findSessionAncestor(get, session.parentSessionId, marked)) !== undefined
        : false);
    if (readable() !== seen) return owner(session);
    if (!mayBeTask) return undefined;
    tasks.retryLoad?.();
    if (readable() !== seen) return owner(session);
    throw new Error(
      `Coordinator ownership is unknown while it cannot be read: ${session.sessionId}`,
    );
  };
  return {
    roster,
    standing,
    isAssignedTask,
    ...(options.agentOf ? { agentOf: options.agentOf } : {}),
    owner,
  };
}

/**
 * Whether the Session's own Agent is a trusted built-in coordinator.
 *
 * Read from the built-in roster through `coordinatorOwnership.standing`, which
 * is the same list the harness tool authority reads (`isTrustedCoordinator`):
 * only the bundled built-in catalog can declare coordination, so both sides
 * answer from one source.
 *
 * A Session that cannot be read is an ordinary Session: the caller keeps the
 * ordinary wording rather than claiming a coordination it could not verify.
 */
export async function sessionIsCoordinator(
  system: {
    readonly coordinatorOwnership: Pick<CoordinatorOwnership, 'standing'>;
    readonly sessions: {
      readonly repository: {
        get(sessionId: string): Promise<Pick<SessionRecord, 'sessionId' | 'agentName'> | undefined>;
      };
    };
  },
  sessionId: string,
): Promise<boolean> {
  try {
    const session = await system.sessions.repository.get(sessionId);
    if (!session) return false;
    return system.coordinatorOwnership.standing(session) === 'coordinator';
  } catch {
    return false;
  }
}

/** How many parent links a lookup climbs, far beyond real subagent nesting. */
const MAX_SESSION_ANCESTRY_DEPTH = 32;

/**
 * The nearest Session on the parent chain that `matches`, the starting Session
 * included. Subagents run in child Sessions whose parent is the calling Session,
 * so a task's subagents at any depth reach the task this way. A missing Session,
 * a cycle or the depth limit ends the walk without a match.
 */
export async function findSessionAncestor<
  S extends Pick<SessionRecord, 'parentSessionId'> = SessionRecord,
>(
  get: (sessionId: string) => Promise<S | undefined>,
  sessionId: string | null | undefined,
  matches: (session: S) => boolean | Promise<boolean>,
): Promise<S | undefined> {
  const visited = new Set<string>();
  let id = sessionId;
  for (let depth = 0; id && depth <= MAX_SESSION_ANCESTRY_DEPTH; depth++) {
    if (visited.has(id)) return undefined;
    visited.add(id);
    const session = await get(id);
    if (!session) return undefined;
    if (await matches(session)) return session;
    id = session.parentSessionId;
  }
  return undefined;
}
