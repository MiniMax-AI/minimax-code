import { parseBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import type {
  TuiDelegatedAgent,
  TuiDelegatedAgentStatus,
  TuiDelegatedWaitingReason,
  TuiSession,
} from './port.js';

const WORKER_PURPOSE_PREFIXES = ['local-task:', 'local-background-task:', 'team-plan:'] as const;
const BUILTIN_SUBAGENT_NAMES = new Set(['explore', 'worker', 'verifier']);

export function hasTuiDelegatedSessionIdentity(session: TuiSession): boolean {
  const purpose = session.purpose?.trim().toLocaleLowerCase();
  if (purpose?.startsWith('peek_') || purpose?.startsWith('peek:')) return false;
  if (purpose && WORKER_PURPOSE_PREFIXES.some((prefix) => purpose.startsWith(prefix))) return true;
  if (session.sessionKind?.trim().toLocaleLowerCase() === 'task') return true;
  return isTuiBuiltinSubagentSession(session);
}

export function isTuiDelegatedSession(
  session: TuiSession,
): session is TuiSession & { parentSessionId: string } {
  if (session.sessionType !== 'branch' || !session.parentSessionId) {
    return false;
  }
  return hasTuiDelegatedSessionIdentity(session);
}

/** Task Session id -> coordinator Session id from the Runtime assignment graph. */
export type TuiDispatchedTaskAssigners = ReadonlyMap<string, string>;

/**
 * Resolves the parent or coordinator Session for a delegated member.
 * Bunny tasks carry no `parentSessionId` (to avoid desktop sidebar clutter), so their
 * assigner comes from the Runtime task graph or the `bunny-assignment:` purpose fallback.
 */
export function tuiDelegatedParentSessionId(
  session: TuiSession,
  assigners?: TuiDispatchedTaskAssigners,
): string | undefined {
  if (session.sessionType !== 'branch') return undefined;
  const dispatched = assigners?.get(session.sessionId);
  if (dispatched) return dispatched;
  const assigner = parseBunnyAssignmentPurpose(session.purpose);
  if (assigner) return assigner;
  return session.parentSessionId && hasTuiDelegatedSessionIdentity(session)
    ? session.parentSessionId
    : undefined;
}

/** Resolves the target Session for `/parent`: real parent, purpose marker, or task-graph assigner. */
export function tuiParentSessionId(
  session:
    | Pick<TuiSession, 'parentSessionId' | 'purpose' | 'dispatchedAssignerSessionId'>
    | undefined,
): string | undefined {
  return (
    session?.parentSessionId ??
    parseBunnyAssignmentPurpose(session?.purpose) ??
    session?.dispatchedAssignerSessionId
  );
}

export function isTuiBuiltinSubagentSession(session: TuiSession): boolean {
  const agentName = session.agentName?.trim().toLocaleLowerCase();
  return agentName !== undefined && BUILTIN_SUBAGENT_NAMES.has(agentName);
}

export function isTuiInternalSubagentSession(session: TuiSession): boolean {
  return hasTuiDelegatedSessionIdentity(session) || isTuiBuiltinSubagentSession(session);
}

export interface TuiDelegatedSessionMember {
  readonly session: TuiSession;
  readonly parentSessionId: string;
  /** True for a task Bunny dispatched, whose Session carries no parent link. */
  readonly bunnyAssignment: boolean;
}

export function collectTuiDelegatedSessions(
  sessions: readonly TuiSession[],
  rootSessionId: string,
  assigners?: TuiDispatchedTaskAssigners,
): TuiDelegatedSessionMember[] {
  const collected: TuiDelegatedSessionMember[] = [];
  const collectedIds = new Set<string>();
  const parentIds = new Set([rootSessionId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const session of sessions) {
      if (collectedIds.has(session.sessionId)) continue;
      const parentSessionId = tuiDelegatedParentSessionId(session, assigners);
      if (!parentSessionId || !parentIds.has(parentSessionId)) continue;
      collected.push({
        session,
        parentSessionId,
        bunnyAssignment:
          assigners?.get(session.sessionId) !== undefined ||
          parseBunnyAssignmentPurpose(session.purpose) !== undefined,
      });
      collectedIds.add(session.sessionId);
      parentIds.add(session.sessionId);
      changed = true;
    }
  }
  return collected;
}

export function toTuiDelegatedAgent(
  member: TuiDelegatedSessionMember,
  waitingReason?: TuiDelegatedWaitingReason,
): TuiDelegatedAgent {
  const { session, parentSessionId, bunnyAssignment } = member;
  const status = bunnyAssignment
    ? normalizeAssignmentAgentStatus(session)
    : normalizeDelegatedAgentStatus(session.status);
  const waiting =
    waitingReason && !session.assignmentCompletionState && isIdleTuiDelegatedAgentStatus(status);
  return {
    sessionId: session.sessionId,
    parentSessionId,
    ...(session.agentName ? { agentName: session.agentName } : {}),
    ...(session.title ? { task: session.title } : {}),
    // A blocked Session is idle at the Runtime, so an observed decision outranks the
    // status derived from it. A failed or stopped Session keeps its outcome.
    status: waiting ? 'waiting' : status,
    ...(waiting ? { waitingReason } : {}),
    ...timestamp('createdAtMs', session.createdAt),
    ...timestamp('updatedAtMs', session.updatedAt),
    ...(session.errorMessage ? { errorMessage: session.errorMessage } : {}),
  };
}

/**
 * Whether a derived status is one an idle Session produces, and therefore one that
 * a pending user decision may still overturn. `queued` is what a dispatched task
 * reports before its first round and after its last; `completed` is what a settled
 * sub-Agent Task reports.
 */
export function isIdleTuiDelegatedAgentStatus(status: TuiDelegatedAgentStatus): boolean {
  return status === 'queued' || status === 'completed' || status === 'unknown';
}

/**
 * A dispatched task sits at `idle` both before its first round and after its
 * last one. Reporting `queued` hands both to the caller's durable-turn check,
 * which is what tells a task still waiting for a free slot apart from one that
 * already finished; reporting `completed` here would hide the waiting one.
 */
function normalizeAssignmentAgentStatus(session: TuiSession): TuiDelegatedAgentStatus {
  if (session.assignmentCompletionState) return session.assignmentCompletionState;
  const status = session.status;
  return status?.trim().toLocaleLowerCase() === 'idle'
    ? 'queued'
    : normalizeDelegatedAgentStatus(status);
}

export function isActiveTuiDelegatedAgent(agent: TuiDelegatedAgent): boolean {
  return agent.status === 'queued' || agent.status === 'running' || agent.status === 'waiting';
}

function normalizeDelegatedAgentStatus(status: string | undefined): TuiDelegatedAgentStatus {
  const normalized = status?.trim().toLocaleLowerCase().replaceAll('-', '_');
  if (!normalized) return 'unknown';
  if (normalized === 'queued' || normalized === 'pending' || normalized === 'created') {
    return 'queued';
  }
  if (
    normalized === 'running' ||
    normalized === 'started' ||
    normalized === 'active' ||
    normalized === 'busy' ||
    normalized === 'processing' ||
    normalized === 'in_progress'
  ) {
    return 'running';
  }
  if (
    normalized === 'finished' ||
    normalized === 'completed' ||
    normalized === 'succeeded' ||
    normalized === 'success'
  ) {
    return 'completed';
  }
  if (normalized === 'idle') return 'completed';
  if (normalized === 'error' || normalized === 'failed' || normalized === 'lost') return 'failed';
  if (
    normalized === 'aborted' ||
    normalized === 'interrupted' ||
    normalized === 'cancelled' ||
    normalized === 'canceled' ||
    normalized === 'stopped'
  ) {
    return 'stopped';
  }
  return 'unknown';
}

function timestamp(
  key: 'createdAtMs' | 'updatedAtMs',
  value: number | string | undefined,
): { createdAtMs?: number; updatedAtMs?: number } {
  if (typeof value === 'number' && Number.isFinite(value)) return { [key]: value };
  if (typeof value !== 'string') return {};
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return { [key]: numeric };
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? { [key]: parsed } : {};
}
