import type { LocalSessionRecord } from '../conversation/session-record.js';
import { projectDisplayName, workspaceDirFromProjectKey } from './project-canonical-workspace.js';
import type { LocalProjectUserState } from './project-store.js';

/**
 * Internal aggregate used by `LocalProjectService` to accumulate every session
 * that maps into the same project key plus the persisted user state (pinned /
 * hidden / recentAt / orderIndex). Not exported from the package barrel.
 */
export interface ProjectAggregate {
  key: string;
  workspaceDir?: string;
  latestActivityAt?: number;
  sessions: LocalSessionRecord[];
  allSessions: LocalSessionRecord[];
  state?: LocalProjectUserState;
}

export function aggregateFromKey(key: string, state?: LocalProjectUserState): ProjectAggregate {
  const workspaceDir = workspaceDirFromProjectKey(key);
  return {
    key,
    workspaceDir,
    sessions: [],
    allSessions: [],
    state,
  };
}

export function rootTaskSessions(sessions: LocalSessionRecord[]): LocalSessionRecord[] {
  return sessions.filter((session) => !session.parentSessionId && session.sessionType === 'branch');
}

export function groupChildren(sessions: LocalSessionRecord[]): Map<string, LocalSessionRecord[]> {
  const children = new Map<string, LocalSessionRecord[]>();
  for (const session of sessions) {
    const parent = session.parentSessionId;
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(session);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort(compareSessions);
  return children;
}

export function compareProjects(left: ProjectAggregate, right: ProjectAggregate): number {
  const leftPinned = left.state?.pinned === true;
  const rightPinned = right.state?.pinned === true;
  if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
  if (leftPinned) {
    const order =
      (left.state?.orderIndex ?? Number.MAX_SAFE_INTEGER) -
      (right.state?.orderIndex ?? Number.MAX_SAFE_INTEGER);
    if (order !== 0) return order;
  }
  const activity = (right.latestActivityAt ?? 0) - (left.latestActivityAt ?? 0);
  if (activity !== 0) return activity;
  return projectDisplayName(left.workspaceDir).localeCompare(
    projectDisplayName(right.workspaceDir),
  );
}

export function compareSessions(left: LocalSessionRecord, right: LocalSessionRecord): number {
  return (
    right.updatedAtMs - left.updatedAtMs ||
    right.createdAtMs - left.createdAtMs ||
    left.sessionId.localeCompare(right.sessionId)
  );
}

/**
 * Slice `items` by an opaque string cursor and a page `limit`. `getCursor`
 * defaults to reading `ProjectAggregate.key` because that is the callsite in
 * `listProjects`; `listProjectSessions` passes a `session.sessionId` extractor
 * instead. Consumers get the next cursor only when the tail was truncated.
 */
export function paginate<T>(
  items: T[],
  cursor: string | undefined,
  limit: number,
  getCursor: (item: T) => string = (item) => (item as ProjectAggregate).key,
): { items: T[]; hasMore: boolean; nextCursor?: string } {
  let result = items;
  if (cursor) {
    const cursorIndex = result.findIndex((item) => getCursor(item) === cursor);
    if (cursorIndex >= 0) result = result.slice(cursorIndex + 1);
  }
  const page = result.slice(0, limit);
  return {
    items: page,
    hasMore: result.length > limit,
    nextCursor: result.length > limit ? getCursor(page[page.length - 1] as T) : undefined,
  };
}

export function normalizePositiveInteger(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(1, Math.floor(value));
}
