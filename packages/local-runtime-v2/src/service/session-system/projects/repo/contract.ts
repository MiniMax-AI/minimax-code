import type { AppDb } from '../../../../infra/db/client.js';
import type { SessionTreeFilter } from '../../sessions/repo/contract.js';

export interface ProjectRecord {
  readonly projectId: number;
  readonly projectKind: 'default' | 'workspace';
  readonly workspaceDir: string | null;
  readonly pinned: boolean;
  readonly hidden: boolean;
  readonly orderIndex: number;
  readonly recentAtMs: number | null;
  readonly latestActivityAtMs: number;
  readonly sessionCount: number;
  readonly extraDataJson: string;
  /** User-chosen name; null means the directory basename is shown. */
  readonly displayName: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ProjectPage {
  readonly projects: readonly ProjectRecord[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}
export interface ProjectListOptions {
  readonly agentName?: string;
  readonly sessionFilter?: SessionTreeFilter;
  readonly includeHiddenProjects?: boolean;
  readonly includeHidden?: boolean;
  /**
   * Also list Projects without any matching root Session, such as one the user
   * registered in the UI before opening a conversation there. The sidebar
   * catalog leaves this off; callers choosing where work can run turn it on.
   */
  readonly includeEmptyProjects?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
}
export interface ProjectRecentOptions {
  readonly limit?: number;
  readonly cursor?: string;
}
export const PROJECT_REPOSITORY_CAPABILITIES = [
  'getById',
  'getSessionProjectId',
  'getByWorkspaceDir',
  'getDefault',
  'ensureByWorkspaceDir',
  'ensureDefault',
  'listPage',
  'listRecent',
  'setIcon',
  'setDisplayName',
  'setMetadata',
  'setPinned',
  'setHidden',
  'restoreSessionAfterRemoval',
  'putOrder',
  'moveListed',
  'touchRecent',
] as const;
export interface ProjectRepository {
  getById(projectId: number): Promise<ProjectRecord | undefined>;
  getSessionProjectId(sessionId: string): Promise<number | undefined>;
  getByWorkspaceDir(workspaceDir: string): Promise<ProjectRecord | undefined>;
  getDefault(): Promise<ProjectRecord | undefined>;
  ensureByWorkspaceDir(workspaceDir: string, nowMs: number): Promise<ProjectRecord | undefined>;
  ensureDefault(nowMs: number): Promise<ProjectRecord>;
  listPage(options: ProjectListOptions): Promise<ProjectPage>;
  listRecent(options: ProjectRecentOptions): Promise<ProjectPage>;
  setIcon(projectId: number, iconJson: string, nowMs: number): Promise<ProjectRecord | undefined>;
  setDisplayName(
    projectId: number,
    displayName: string | null,
    nowMs: number,
  ): Promise<ProjectRecord | undefined>;
  /** Writes name, icon and folders in one statement so none overwrites another. */
  setMetadata(
    projectId: number,
    metadata: ProjectMetadataUpdate,
    nowMs: number,
  ): Promise<ProjectRecord | undefined>;
  setPinned(projectId: number, pinned: boolean, nowMs: number): Promise<ProjectRecord | undefined>;
  setHidden(projectId: number, hidden: boolean, nowMs: number): Promise<ProjectRecord | undefined>;
  /**
   * Lists one task again although its project was removed from the sidebar
   * before it was created, e.g. after the user unpins it. Other old tasks stay
   * removed. Resolves whether the task had been hidden by a removal.
   */
  restoreSessionAfterRemoval(sessionId: string, nowMs: number): Promise<boolean>;
  putOrder(projectIds: readonly number[], nowMs: number): Promise<void>;
  /**
   * Lists a project right below another one in the sidebar, or first without one; only its
   * position changes (see `moveProjectInList`).
   */
  moveListed(
    projectId: number,
    afterProjectId: number | null,
    nowMs: number,
  ): Promise<ProjectRecord | undefined>;
  touchRecent(projectId: number, nowMs: number): Promise<ProjectRecord | undefined>;
}
export interface ProjectMetadataUpdate {
  /** Absent leaves the name unchanged; null restores the directory default. */
  readonly displayName?: string | null;
  /** Absent leaves the icon unchanged; otherwise the JSON of the icon or null. */
  readonly iconJson?: string;
  /** Absent leaves the bound Mini App unchanged; otherwise the JSON of the binding or null. */
  readonly boundMiniAppJson?: string;
  /** Absent leaves the folders unchanged; otherwise the complete list, primary first. */
  readonly workspaceRoots?: readonly string[];
  /** Shows a hidden project again in the same statement; hiding goes through setHidden. */
  readonly unhide?: true;
  /** Lists the project first, as a newly created one; a project shown again always is. */
  readonly relist?: true;
}
export interface ProjectRepositoryOptions {
  readonly db: AppDb;
  /**
   * Directories whose work never becomes a user Project (an Agent's private home): a workspace
   * inside one maps to the default Project and Projects there stay out of the lists.
   *
   * Creation and listing only. `getByWorkspaceDir` still reads a row that already exists under
   * such a root, so removing, pinning or renaming it reaches that row instead of the default
   * Project.
   */
  readonly privateWorkspaceRoots?: () => Promise<readonly string[]>;
}
