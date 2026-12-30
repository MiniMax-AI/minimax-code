import { parseProjectBoundMiniApp } from '@mavis/shared/project-bound-miniapp';
import { parseProjectIcon } from '@mavis/shared/project-icon';
import { canonicalProjectWorkspaceDir } from '../shared/workspace.js';
import { projectPrimarySessionAgentName } from '../sessions/agent-name.js';
import type { SessionRecord } from '../sessions/repo/contract.js';
import type { ProjectMetadataUpdate, ProjectRecord } from './repo/contract.js';
import type {
  CanonicalSessionProjectIdentity,
  ProjectGroupPage,
  ProjectListInput,
  ProjectReference,
  ProjectServiceOptions,
  ProjectSessionPage,
  ProjectSessionPageInput,
} from './contracts.js';
import { DEFAULT_PROJECT_KEY } from './contracts.js';
import { ProjectServiceError } from './errors.js';
import {
  hasStoredWorkspaceRoots,
  projectWorkspaceRoots,
  validateWorkspaceRoots,
} from './workspace-roots.js';

export class ProjectService {
  private readonly nowMs: () => number;

  constructor(private readonly options: ProjectServiceOptions) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  async list(input: ProjectListInput): Promise<ProjectGroupPage> {
    const page = await this.options.projects.listPage(input);
    const sessionLimit = normalizeSessionLimit(input.sessionLimit, 5);
    if (sessionLimit === 0) {
      const emptyChildren = new Map<string, readonly SessionRecord[]>();
      return {
        projects: page.projects.map((project) => ({
          project,
          sessionCount: project.sessionCount,
          sessions: [],
          childrenByParent: emptyChildren,
          hasMoreSessions: project.sessionCount > 0,
        })),
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    }
    const projectIds = page.projects.map(({ projectId }) => projectId);
    const rootsByProject = await this.options.sessions.listProjectRootPreviews(projectIds, {
      agentName: input.agentName,
      ...input.sessionFilter,
      limit: sessionLimit,
    });
    const roots = [...rootsByProject.values()].flatMap((value) => value.sessions);
    const childrenByParent = await this.options.sessions.listChildrenMany(
      roots.map(({ sessionId }) => sessionId),
      input.sessionFilter,
    );
    const projectedChildrenByParent = projectPrimaryChildren(childrenByParent, input.agentName);
    return {
      projects: page.projects.map((project) => {
        const preview = rootsByProject.get(project.projectId) ?? {
          sessions: [],
          hasMore: false,
        };
        return {
          project,
          sessionCount: project.sessionCount,
          sessions: projectPrimarySessions(preview.sessions, input.agentName),
          childrenByParent: projectedChildrenByParent,
          hasMoreSessions: preview.hasMore,
          ...(preview.nextCursor ? { nextSessionCursor: preview.nextCursor } : {}),
        };
      }),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async listSessions(
    reference: ProjectReference,
    input: ProjectSessionPageInput,
  ): Promise<ProjectSessionPage> {
    const project = await this.resolve(reference);
    const roots = await this.options.sessions.listProjectRootPage({
      projectId: project.projectId,
      agentName: input.agentName,
      ...input.filter,
      limit: input.limit,
      cursor: input.cursor,
    });
    const childrenByParent = await this.options.sessions.listChildrenMany(
      roots.sessions.map(({ sessionId }) => sessionId),
      input.filter,
    );
    return {
      ...roots,
      sessions: projectPrimarySessions(roots.sessions, input.agentName),
      childrenByParent: projectPrimaryChildren(childrenByParent, input.agentName),
    };
  }

  async updateIcon(reference: ProjectReference, extraDataJson: string): Promise<ProjectRecord> {
    return this.updateMetadata(reference, { extraDataJson });
  }

  /** Empty (after trim) restores the directory default; the folder itself never changes. */
  async updateDisplayName(reference: ProjectReference, raw: string): Promise<ProjectRecord> {
    return this.updateMetadata(reference, { displayName: raw });
  }

  /** Validates every requested field before one atomic write; absent fields stay unchanged. */
  async updateMetadata(
    reference: ProjectReference,
    input: {
      readonly displayName?: string;
      readonly extraDataJson?: string;
      readonly workspaceRoots?: readonly string[];
    },
  ): Promise<ProjectRecord> {
    const displayName =
      input.displayName === undefined ? undefined : normalizeProjectDisplayName(input.displayName);
    const extraData =
      input.extraDataJson === undefined ? undefined : parseExtraDataPatch(input.extraDataJson);
    const project = await this.resolve(reference, true);
    assertDefaultProjectFieldsAllowed(project, displayName, extraData);
    const workspaceRoots =
      input.workspaceRoots === undefined
        ? undefined
        : await replacementWorkspaceRoots(project, input.workspaceRoots);
    return requireProject(
      await this.options.projects.setMetadata(
        project.projectId,
        metadataUpdate(displayName, extraData, workspaceRoots),
        this.nowMs(),
      ),
    );
  }

  /**
   * Creates a workspace Project keyed by its primary folder. A row that only
   * exists implicitly (created by an earlier conversation and never set up by
   * the user) or was removed from the sidebar is taken over; a project the
   * user already set up is a conflict. The project is listed first.
   */
  async create(input: {
    readonly displayName: string;
    readonly workspaceDir?: string;
    readonly workspaceRoots?: readonly string[];
    readonly extraDataJson?: string;
  }): Promise<ProjectRecord> {
    const workspaceDir = createWorkspaceDir(input);
    const displayName = normalizeProjectDisplayName(input.displayName);
    // An empty string is a supplied patch, not an absent one: it must be rejected, not skipped.
    const extraData =
      input.extraDataJson === undefined ? undefined : parseExtraDataPatch(input.extraDataJson);
    const requestedRoots = input.workspaceRoots?.length ? input.workspaceRoots : [workspaceDir];
    const workspaceRoots = await validateWorkspaceRoots(
      withCanonicalPrimary(requestedRoots, workspaceDir),
      workspaceDir,
    );
    const existing = await this.options.projects.getByWorkspaceDir(workspaceDir);
    assertCreatable(existing, workspaceDir);
    const project =
      existing ??
      requireProject(await this.options.projects.ensureByWorkspaceDir(workspaceDir, this.nowMs()));
    // An Agent private workspace resolves to the default row, which owns no folder or binding.
    assertDefaultProjectFieldsAllowed(project, undefined, extraData);
    if (project.projectKind !== 'workspace') {
      throw new ProjectServiceError(
        'invalid-workspace-roots',
        'The default project has no folders',
      );
    }
    return requireProject(
      await this.options.projects.setMetadata(
        project.projectId,
        {
          // An empty name keeps the name a taken-over row already had.
          displayName: displayName ?? project.displayName,
          workspaceRoots,
          ...(extraData?.iconJson !== undefined ? { iconJson: extraData.iconJson } : {}),
          ...(extraData?.boundMiniAppJson !== undefined
            ? { boundMiniAppJson: extraData.boundMiniAppJson }
            : {}),
          ...(project.hidden ? { unhide: true as const } : {}),
          relist: true,
        },
        this.nowMs(),
      ),
    );
  }

  /**
   * Keeps a visible workspace Project in the sidebar after a task moves out of it, as if the
   * user had created it: an implicit row gets its folder list (the primary folder) stored, the
   * field CreateProject writes. Name and icon stay; set-up, hidden and default rows are left.
   */
  async keepWorkspaceProjectListed(projectId: number): Promise<void> {
    const project = await this.options.projects.getById(projectId);
    if (!project || project.hidden || project.projectKind !== 'workspace') return;
    if (hasStoredWorkspaceRoots(project)) return;
    await this.options.projects.setMetadata(
      project.projectId,
      { workspaceRoots: projectWorkspaceRoots(project) },
      this.nowMs(),
    );
  }

  async setPinned(reference: ProjectReference, pinned: boolean): Promise<ProjectRecord> {
    const project = await this.resolve(reference, true);
    return requireProject(
      await this.options.projects.setPinned(project.projectId, pinned, this.nowMs()),
    );
  }

  async setHidden(reference: ProjectReference, hidden: boolean): Promise<ProjectRecord> {
    const project = await this.resolve(reference, true);
    // The default Project is the bucket of chats that belong to no project: it
    // has no folder and no name the user chose, and hiding it would take every
    // one of those chats out of the sidebar at once. No surface can ask for
    // that, so the write is refused here instead of in each caller.
    if (hidden && project.projectKind === 'default') {
      throw new ProjectServiceError(
        'default-project-hidden',
        'The default project cannot be hidden',
      );
    }
    return requireProject(
      await this.options.projects.setHidden(project.projectId, hidden, this.nowMs()),
    );
  }

  /**
   * Places a workspace Project right below another one in the sidebar list, or first without one:
   * the user dragging it. Only its list position changes; the pinned order and the catalog,
   * ordered by activity, stay as they are.
   */
  async moveInSidebar(
    reference: ProjectReference,
    after?: ProjectReference,
  ): Promise<ProjectRecord> {
    const project = await this.resolve(reference);
    const anchor = after ? await this.resolve(after) : undefined;
    if (
      project.projectKind !== 'workspace' ||
      anchor?.projectKind === 'default' ||
      anchor?.projectId === project.projectId
    ) {
      throw new ProjectServiceError(
        'invalid-project-move',
        'Only a workspace project moves, below another workspace project',
      );
    }
    return requireProject(
      await this.options.projects.moveListed(
        project.projectId,
        anchor?.projectId ?? null,
        this.nowMs(),
      ),
    );
  }

  async putOrder(references: readonly ProjectReference[]): Promise<readonly ProjectRecord[]> {
    const records = await this.resolveOrder(references);
    await this.options.projects.putOrder(
      records.map(({ projectId }) => projectId),
      this.nowMs(),
    );
    return records;
  }

  async canonicalizeReferences(
    references: readonly ProjectReference[],
  ): Promise<readonly ProjectReference[]> {
    return (await this.lookupUnique(references)).map(canonicalProjectReference);
  }

  async resolveOrder(references: readonly ProjectReference[]): Promise<readonly ProjectRecord[]> {
    const candidates = await this.lookupUnique(references);
    const records = await Promise.all(
      candidates.map(async ({ project, workspaceDir, defaultProject }) => {
        if (project) return project;
        if (defaultProject) return this.options.projects.ensureDefault(this.nowMs());
        if (!workspaceDir) {
          throw new ProjectServiceError('project-required', 'project reference is required');
        }
        return requireProject(
          await this.options.projects.ensureByWorkspaceDir(workspaceDir, this.nowMs()),
        );
      }),
    );
    return records;
  }

  async listRecent(limit?: number): Promise<readonly ProjectRecord[]> {
    return (await this.options.projects.listRecent({ limit })).projects;
  }

  async touchRecent(reference: ProjectReference): Promise<ProjectRecord> {
    const project = await this.resolve(reference);
    return requireProject(await this.options.projects.touchRecent(project.projectId, this.nowMs()));
  }

  resolve(reference: ProjectReference, createWorkspace = false): Promise<ProjectRecord> {
    return this.resolveProject(reference, createWorkspace);
  }

  /**
   * Resolves an existing Session's Project through its persisted foreign key.
   *
   * Missing legacy associations fail closed. A present but malformed Project
   * row is corrupt data and must remain visible to the caller.
   */
  async resolveSessionProjectIdentity(
    sessionId: string,
  ): Promise<CanonicalSessionProjectIdentity | undefined> {
    const projectId = await this.options.projects.getSessionProjectId(sessionId);
    if (projectId === undefined) return undefined;
    const project = await this.options.projects.getById(projectId);
    if (!project) return undefined;
    if (project.projectKind === 'default') {
      if (project.workspaceDir !== null) {
        throw new ProjectServiceError(
          'invalid-project-row',
          'default Project must not have workspace path',
        );
      }
      return { projectKey: DEFAULT_PROJECT_KEY, projectKind: 'default' };
    }
    const workspaceDir = requireWorkspaceProjectDir(project);
    if (canonicalProjectWorkspaceDir(workspaceDir) !== workspaceDir) {
      throw new ProjectServiceError(
        'invalid-project-row',
        'workspace Project path must be canonical',
      );
    }
    return {
      projectKey: `workspace:${workspaceDir}`,
      projectKind: 'workspace',
      workspaceDir,
    };
  }

  async listRootSessionIds(
    projectId: number,
    input: ProjectSessionPageInput,
  ): Promise<readonly string[]> {
    const sessionIds: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.options.sessions.listProjectRootPage({
        projectId,
        agentName: input.agentName,
        ...input.filter,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      sessionIds.push(...page.sessions.map(({ sessionId }) => sessionId));
      cursor = page.hasMore ? page.nextCursor : undefined;
      if (page.hasMore && !cursor) {
        throw new ProjectServiceError(
          'session-cursor-missing',
          'Project Session page is missing a continuation cursor',
        );
      }
    } while (cursor);
    return sessionIds;
  }

  private async resolveProject(
    reference: ProjectReference,
    createWorkspace: boolean,
  ): Promise<ProjectRecord> {
    const { project, workspaceDir, defaultProject } = await this.lookup(reference);
    if (project) return project;
    if (createWorkspace && defaultProject) {
      return this.options.projects.ensureDefault(this.nowMs());
    }
    if (createWorkspace && workspaceDir) {
      return requireProject(
        await this.options.projects.ensureByWorkspaceDir(workspaceDir, this.nowMs()),
      );
    }
    return requireProject(undefined);
  }

  private async lookup(reference: ProjectReference): Promise<ProjectLookup> {
    if (reference.projectId !== undefined) {
      if (!Number.isSafeInteger(reference.projectId) || reference.projectId <= 0) {
        throw new ProjectServiceError('invalid-project-id', 'project_id must be positive');
      }
      return { project: requireProject(await this.options.projects.getById(reference.projectId)) };
    }
    if (reference.projectKey === DEFAULT_PROJECT_KEY) {
      return {
        project: await this.options.projects.getDefault(),
        defaultProject: true,
      };
    }
    const requestedWorkspace =
      reference.workspaceDir?.trim() || workspaceDirFromReferenceKey(reference.projectKey);
    if (!requestedWorkspace) {
      throw new ProjectServiceError('project-required', 'project reference is required');
    }
    const workspaceDir = canonicalProjectWorkspaceDir(requestedWorkspace);
    if (!workspaceDir) {
      throw new ProjectServiceError('invalid-workspace-dir', 'workspace_dir must be absolute');
    }
    return {
      project: await this.options.projects.getByWorkspaceDir(workspaceDir),
      workspaceDir,
    };
  }

  private async lookupUnique(
    references: readonly ProjectReference[],
  ): Promise<readonly ProjectLookup[]> {
    const candidates = await Promise.all(references.map((reference) => this.lookup(reference)));
    const identities = candidates.map(projectIdentity);
    if (new Set(identities).size !== identities.length) {
      throw new ProjectServiceError('duplicate-project', 'duplicate project in order');
    }
    return candidates;
  }
}

function projectPrimarySessions(
  sessions: readonly SessionRecord[],
  requestedAgentName: string | undefined,
): readonly SessionRecord[] {
  return requestedAgentName
    ? sessions.map((session) => projectPrimarySessionAgentName(session, requestedAgentName))
    : sessions;
}

function projectPrimaryChildren(
  childrenByParent: ReadonlyMap<string, readonly SessionRecord[]>,
  requestedAgentName: string | undefined,
): ReadonlyMap<string, readonly SessionRecord[]> {
  if (!requestedAgentName) return childrenByParent;
  return new Map(
    [...childrenByParent].map(([parentSessionId, children]) => [
      parentSessionId,
      projectPrimarySessions(children, requestedAgentName),
    ]),
  );
}

export function requireWorkspaceProjectDir(project: ProjectRecord): string {
  if (project.projectKind !== 'workspace' || !project.workspaceDir) {
    throw new ProjectServiceError('invalid-project-row', 'workspace Project is missing path');
  }
  return project.workspaceDir;
}

interface ProjectLookup {
  readonly project?: ProjectRecord;
  readonly workspaceDir?: string;
  readonly defaultProject?: true;
}

function projectIdentity(lookup: ProjectLookup): string {
  if (lookup.project) return `id:${String(lookup.project.projectId)}`;
  if (lookup.defaultProject) return DEFAULT_PROJECT_KEY;
  return `workspace:${String(lookup.workspaceDir)}`;
}

function canonicalProjectReference(lookup: ProjectLookup): ProjectReference {
  if (lookup.project?.projectKind === 'default' || lookup.defaultProject) {
    return { projectKey: DEFAULT_PROJECT_KEY };
  }
  const workspaceDir = lookup.project
    ? requireWorkspaceProjectDir(lookup.project)
    : lookup.workspaceDir;
  if (!workspaceDir) {
    throw new ProjectServiceError('project-required', 'project reference is required');
  }
  return { projectKey: `workspace:${workspaceDir}` };
}

/** Mirrors the Desktop project-name limit (`MAX_PROJECT_NAME_LENGTH` in the UI modals). */
export const PROJECT_DISPLAY_NAME_MAX_LENGTH = 50;
const CONTROL_CHARACTER = /\p{Cc}/u;

function normalizeProjectDisplayName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > PROJECT_DISPLAY_NAME_MAX_LENGTH) {
    throw new ProjectServiceError(
      'invalid-project-name',
      `Project name cannot exceed ${PROJECT_DISPLAY_NAME_MAX_LENGTH} characters`,
    );
  }
  if (CONTROL_CHARACTER.test(trimmed)) {
    throw new ProjectServiceError(
      'invalid-project-name',
      'Project name contains control characters',
    );
  }
  return trimmed;
}

interface ExtraDataPatch {
  readonly iconJson?: string;
  readonly boundMiniAppJson?: string;
}

/** Both metadata keys validate before anything is written, so one patch is one atomic write. */
function parseExtraDataPatch(extraDataJson: string): ExtraDataPatch {
  let patch: unknown;
  try {
    if (extraDataJson.length > 2048) throw new Error('oversized');
    patch = JSON.parse(extraDataJson);
  } catch {
    throw new ProjectServiceError('invalid-project-icon', 'Invalid project icon metadata');
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ProjectServiceError('invalid-project-icon', 'Invalid project icon metadata');
  }
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    throw new ProjectServiceError('invalid-project-icon', 'Invalid project icon metadata');
  }
  if (keys.some((key) => key !== 'projectIcon' && key !== 'boundMiniApp')) {
    throw new ProjectServiceError(
      'invalid-project-icon',
      'Only projectIcon and boundMiniApp metadata may be updated',
    );
  }
  const iconJson = parseIconPatchValue(patch);
  const boundMiniAppJson = parseBoundMiniAppPatchValue(patch);
  return {
    ...(iconJson !== undefined ? { iconJson } : {}),
    ...(boundMiniAppJson !== undefined ? { boundMiniAppJson } : {}),
  };
}

function parseIconPatchValue(patch: object): string | undefined {
  if (!Object.hasOwn(patch, 'projectIcon')) return undefined;
  const raw = (patch as { projectIcon: unknown }).projectIcon;
  const icon = parseProjectIcon(raw);
  if (raw !== null && !icon) {
    throw new ProjectServiceError('invalid-project-icon', 'Invalid project icon');
  }
  return JSON.stringify(icon);
}

function parseBoundMiniAppPatchValue(patch: object): string | undefined {
  if (!Object.hasOwn(patch, 'boundMiniApp')) return undefined;
  const raw = (patch as { boundMiniApp: unknown }).boundMiniApp;
  const value = parseProjectBoundMiniApp(raw);
  if (raw !== null && !value) {
    throw new ProjectServiceError('invalid-project-miniapp', 'Invalid project bound Mini App');
  }
  // Stored under `$.boundMiniApp`, so this is the value the parser reads back, not the patch.
  return JSON.stringify(value);
}

function metadataUpdate(
  displayName: string | null | undefined,
  extraData: ExtraDataPatch | undefined,
  workspaceRoots: readonly string[] | undefined,
): ProjectMetadataUpdate {
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    ...(extraData?.iconJson !== undefined ? { iconJson: extraData.iconJson } : {}),
    ...(extraData?.boundMiniAppJson !== undefined
      ? { boundMiniAppJson: extraData.boundMiniAppJson }
      : {}),
    ...(workspaceRoots !== undefined ? { workspaceRoots } : {}),
  };
}

/** The default Project owns no folder, so a Mini App bound to it opens outside every workspace. */
function assertDefaultProjectFieldsAllowed(
  project: ProjectRecord,
  displayName: string | null | undefined,
  extraData: ExtraDataPatch | undefined,
): void {
  if (project.projectKind !== 'default') return;
  if (displayName !== undefined) {
    throw new ProjectServiceError(
      'default-project-name',
      'The default project name cannot be changed',
    );
  }
  if (extraData?.boundMiniAppJson !== undefined) {
    throw new ProjectServiceError(
      'default-project-miniapp',
      'The default project cannot bind a Mini App',
    );
  }
}

function requireProject(project: ProjectRecord | undefined): ProjectRecord {
  if (!project) throw new ProjectServiceError('project-not-found', 'project not found');
  return project;
}

/** Set up by the user through CreateProject / a folder edit. */
function isUserProject(project: ProjectRecord): boolean {
  return hasStoredWorkspaceRoots(project);
}

function createWorkspaceDir(input: {
  readonly workspaceDir?: string;
  readonly workspaceRoots?: readonly string[];
}): string {
  const workspaceDir = canonicalProjectWorkspaceDir(
    input.workspaceDir?.trim() || input.workspaceRoots?.[0],
  );
  if (!workspaceDir) {
    throw new ProjectServiceError('invalid-workspace-dir', 'workspace_dir must be absolute');
  }
  return workspaceDir;
}

/** The primary folder may arrive as a worktree path that keys to its repository. */
function withCanonicalPrimary(roots: readonly string[], primary: string): readonly string[] {
  const [first, ...rest] = roots;
  return first !== undefined && canonicalProjectWorkspaceDir(first) === primary
    ? [primary, ...rest]
    : roots;
}

/** A visible project the user already set up owns its primary folder. */
function assertCreatable(existing: ProjectRecord | undefined, workspaceDir: string): void {
  if (!existing || existing.hidden || !isUserProject(existing)) return;
  throw new ProjectServiceError(
    'project-conflict',
    `This folder is already the project ${existing.displayName ?? projectFolderName(workspaceDir)}`,
  );
}

/**
 * The primary folder is the project key and stays locked; only the additional
 * folders can be added or removed.
 */
async function replacementWorkspaceRoots(
  project: ProjectRecord,
  requested: readonly string[],
): Promise<string[]> {
  if (project.projectKind !== 'workspace') {
    throw new ProjectServiceError('invalid-workspace-roots', 'The default project has no folders');
  }
  const primary = requireWorkspaceProjectDir(project);
  return validateWorkspaceRoots(
    withCanonicalPrimary(requested, primary),
    primary,
    projectWorkspaceRoots(project),
  );
}

function projectFolderName(workspaceDir: string): string {
  return (
    workspaceDir
      .split(/[\\/]+/u)
      .filter(Boolean)
      .at(-1) ?? workspaceDir
  );
}

function normalizeSessionLimit(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const normalized = Math.floor(value as number);
  if (normalized === 0) return 0;
  return normalized > 0 ? Math.min(normalized, 200) : fallback;
}

function workspaceDirFromReferenceKey(projectKey: string | undefined): string | undefined {
  if (!projectKey?.startsWith('workspace:')) return undefined;
  return projectKey.slice('workspace:'.length).trim() || undefined;
}
