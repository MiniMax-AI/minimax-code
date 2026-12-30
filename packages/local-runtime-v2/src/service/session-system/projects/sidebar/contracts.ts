import type { SessionRecord } from '../../sessions/repo/contract.js';
import type { ProjectRecord } from '../repo/contract.js';

export interface SidebarFilter {
  types?: string[];
  statuses?: string[];
  agentNames?: string[];
  activityDays?: number;
  showBunnyCreatedSessions?: boolean;
}
export interface SidebarScope {
  unreadSessionIds?: string[];
  excludedSessionIds?: string[];
  excludedProjectIds?: number[];
}
/**
 * How the sidebar lists unpinned projects: `manual` where the user left them (dragging moves one),
 * `activity` by their latest activity, newest first.
 */
export type SidebarProjectOrder = 'manual' | 'activity';
export interface SidebarQuery {
  activeSessionId?: string;
  allProjects?: boolean;
  filter?: SidebarFilter;
  scope?: SidebarScope;
  bindingIds: readonly string[];
  cronTargetIds?: readonly string[];
  context?: string;
  cursor?: string;
  limit?: number;
  sessionLimit?: number;
  /** Order of the project list; `manual` when absent. Session pages ignore it. */
  projectOrder?: string;
}
export interface SidebarEntry {
  session: SessionRecord;
  types: string[];
  done: boolean;
}
export interface SidebarGroup {
  activeEntry?: SidebarEntry;
  project: ProjectRecord;
  entries: SidebarEntry[];
  matchedCount: number;
  hasMoreSessions: boolean;
  nextSessionCursor?: string;
}
export class SidebarQueryError extends Error {
  constructor(
    readonly key: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'SidebarQueryError';
  }
}
