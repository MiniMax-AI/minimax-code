import { isGoalVerifierTaskPurpose } from '@mavis/shared/goal-verifier-purpose';
import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';

const LOCAL_DIRECT_TASK_PURPOSE_PREFIXES = ['local-task:', 'local-background-task:'] as const;

export function isLocalDirectTaskPurpose(purpose: string | undefined): boolean {
  return LOCAL_DIRECT_TASK_PURPOSE_PREFIXES.some((prefix) => purpose?.startsWith(prefix));
}

/** @internal Exported only for focused tests. */
export function isLocalTaskWorkerPurpose(purpose: string | undefined): boolean {
  return isLocalDirectTaskPurpose(purpose) || purpose?.startsWith('team-plan:') === true;
}

export function isLocalChildWorkerSession(
  session: Pick<
    LocalSessionRecord,
    'sessionType' | 'parentSessionId' | 'visibility' | 'sessionKind' | 'purpose'
  >,
): boolean {
  if (!session.parentSessionId) return false;
  if (session.sessionKind === 'task') return true;
  if (session.sessionType !== 'branch' || session.visibility !== 'hidden') return false;
  // Existing Team workers may already carry the persisted 'conversation' default.
  // Match Session System's durable Task-purpose fallback; kind-less compatibility
  // callers additionally retain the old structural policy.
  return session.sessionKind === undefined || isLocalTaskWorkerPurpose(session.purpose?.trim());
}

/**
 * Child Sessions whose Turns the parent timeline records as Subagent executions:
 * delegated workers (Task, background Task, code review, Team). An allowlist, so a new
 * kind of parented Session (like peek and cron before it) stays out until it opts in.
 * Goal verification is an internal check the Subagent panel hides, so it writes no
 * parent execution rows either.
 */
export function isSubagentExecutionChild(
  session: Pick<
    LocalSessionRecord,
    'sessionType' | 'parentSessionId' | 'visibility' | 'sessionKind' | 'purpose'
  >,
): boolean {
  return isLocalChildWorkerSession(session) && !isGoalVerifierTaskPurpose(session.purpose);
}

/**
 * Default sidebar tree projection.
 *
 * Task workers remain hidden from flat/search/project projections, but their
 * known purpose makes them durable sidebar children after refresh. Other
 * hidden children and top-level/system sessions stay out of this projection.
 */
export function isLocalSidebarTreeSession(
  session: Pick<
    LocalSessionRecord,
    'sessionType' | 'parentSessionId' | 'visibility' | 'sessionKind' | 'purpose'
  >,
): boolean {
  return (
    session.visibility !== 'hidden' ||
    (isLocalChildWorkerSession(session) && isLocalTaskWorkerPurpose(session.purpose))
  );
}

/**
 * Resolves the model a Turn of this Session would run when no Agent- or
 * task-level override applies: an explicit Session selection wins, and an
 * ordinary conversation (`sessionKind` absent or `'conversation'`) falls back
 * to `defaultModel`. Channel, task, cron and peek Sessions take their model
 * from the bound Agent or task definition instead of the Session record.
 */
export function resolveConversationSessionModel(
  record: {
    readonly effectiveModel?: string | null;
    readonly sessionKind?: string | null;
  },
  defaultModel?: string | (() => string | undefined),
): {
  readonly modelName?: string;
  readonly modelSource?: 'session' | 'config-default';
} {
  if ((record.sessionKind ?? 'conversation') !== 'conversation') return {};
  const selected = record.effectiveModel?.trim();
  if (selected) return { modelName: selected, modelSource: 'session' };
  const rawDefault = typeof defaultModel === 'function' ? defaultModel() : defaultModel;
  const fallback = rawDefault?.trim();
  return fallback ? { modelName: fallback, modelSource: 'config-default' } : {};
}
