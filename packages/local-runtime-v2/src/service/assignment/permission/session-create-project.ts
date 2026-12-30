import path from 'node:path';

import { readSessionCreateScope } from '@mavis/agent-tools/namespaced-tools';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';

import { resolveExistingWorktreeRepository } from '../../workspace/index.js';
import {
  containingProject,
  normalizeProjectDir,
  registeredDirectory,
  workspaceProjectRank,
  type ProjectTarget,
} from '../orchestration/execution-location.js';

/** What session_create's project rules read from the assignment service. */
interface SessionCreateProjects {
  /** assignment_create's match: a registered project by name, by directory, or a directory in one. */
  project(reference: string): Promise<ProjectTarget>;
  candidateProjectDirs(): Promise<string[]>;
  /** The registered workspace projects, with the name the user gave each one. */
  projects(): Promise<readonly RegisteredProject[]>;
  resolveAssignmentProject(
    callerSessionId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<string | undefined>;
}

interface RegisteredProject {
  readonly displayName: string | null;
  readonly workspaceDir: string | null;
  readonly hidden?: boolean;
  readonly sessionCount?: number;
}

/** One registered project as the resolver indexes it, beside its comparison directory. */
interface RegisteredProjectEntry {
  /** The name project_list shows: the one the user gave it, else its folder name. */
  readonly name: string;
  /** The directory as registered, which is where a session in this project runs. */
  readonly workspaceDir: string;
  readonly rank: number;
  readonly exactDirs: Map<string, string>;
  readonly exactNames: Map<string, string>;
}

/** Registered projects keyed as the candidates and the saved approvals are. */
type RegisteredProjects = Map<string, RegisteredProjectEntry>;

const UNKNOWN_PROJECT = 'SESSION_CREATE_UNKNOWN_PROJECT';
/** How the model may name the default project: its key and the name project_list shows. */
const DEFAULT_PROJECT_REFERENCES: ReadonlySet<string> = new Set(['default', 'No project selected']);
const DEFAULT_PROJECT_REFUSAL =
  '默认项目没有目录，不能用作 project。请换一个项目，或请用户先在界面里给它加上目录。';
const DEFAULT_PROJECT_REFUSAL_EN =
  'The default project has no directory and cannot be used as project. Choose another project, or ask the user to assign a directory to it in the UI first.';

/**
 * The project a session_create `project` names: the one registered project whose
 * name, as project_list shows it, is the reference; else assignment_create's match
 * by directory name, by path or by a directory inside a project. It runs in the
 * directory the project registered, while `projectDir` stays the comparison key the
 * approvals were saved against. The default project (`is_default` in project_list)
 * has no directory, so naming it, when nothing else matched, fails like an unknown
 * project with the reason. Every miss lists the candidates by the names project_list
 * shows.
 */
export async function sessionCreateProject(
  projects: Pick<SessionCreateProjects, 'project' | 'candidateProjectDirs' | 'projects'>,
  reference: string,
): Promise<ProjectTarget> {
  const wanted = reference.trim();
  const registered = await registeredProjects(projects);
  const named = [...registered].flatMap(([dir, project]) => {
    const workspaceDir = project.exactNames.get(wanted);
    return workspaceDir ? [{ dir, workspaceDir }] : [];
  });
  const [only] = named;
  if (named.length === 1 && only)
    return {
      projectDir: only.dir,
      projectName: path.basename(only.dir),
      directory: only.workspaceDir,
    };
  try {
    return registeredDirectory(registered, await projects.project(wanted), wanted);
  } catch (error) {
    if (!(error instanceof Error) || !('candidates' in error)) throw error;
    const candidates = (await projects.candidateProjectDirs()).map((dir) => ({
      name: registered.get(dir)?.name ?? path.basename(dir),
      path: dir,
    }));
    const defaultRefusal = isBunnyEnglishLocale()
      ? DEFAULT_PROJECT_REFUSAL_EN
      : DEFAULT_PROJECT_REFUSAL;
    const refusal = DEFAULT_PROJECT_REFERENCES.has(wanted) ? defaultRefusal : error.message;
    throw unknownProject(refusal, candidates);
  }
}

/**
 * project_list's name and registered directory for each registered project, keyed
 * as the candidates are. The key stays the comparison directory, so matching,
 * de-duplication and the saved approvals are unchanged; the directory the project
 * registered is kept beside it, preferring visible active rows over empty or
 * hidden historical case-variant duplicates on Windows.
 */
async function registeredProjects(
  projects: Pick<SessionCreateProjects, 'projects'>,
): Promise<RegisteredProjects> {
  const registered: RegisteredProjects = new Map();
  for (const row of await projects.projects()) {
    const { displayName, workspaceDir } = row;
    if (!workspaceDir) continue;
    const dir = normalizeProjectDir(workspaceDir);
    const rank = workspaceProjectRank(row);
    const name = displayName || path.basename(workspaceDir);
    const resolved = path.resolve(workspaceDir);
    const current = registered.get(dir);
    if (!current || rank > current.rank) {
      registered.set(dir, {
        name,
        workspaceDir,
        rank,
        exactDirs: new Map([[resolved, workspaceDir]]),
        exactNames: new Map([[name, workspaceDir]]),
      });
    } else if (rank === current.rank) {
      if (!current.exactDirs.has(resolved)) current.exactDirs.set(resolved, workspaceDir);
      if (!current.exactNames.has(name)) current.exactNames.set(name, workspaceDir);
    }
  }
  return registered;
}

/**
 * The directory the hosted project approval asks about, read from the tool's
 * own name and its own arguments. session_create names where it works, so it
 * resolves here; every other tool keeps the assignment service's answer.
 */
export function resolveApprovalProject(
  projects: SessionCreateProjects,
  callerSessionId: string,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): Promise<string | undefined> {
  if (toolName === 'session_create') return sessionCreateScope(projects, args);
  return projects.resolveAssignmentProject(callerSessionId, toolName, args);
}

/**
 * The project a session_create names, or for a `workspace_dir` the registered
 * project containing it and otherwise that directory itself, so a directory in
 * no project is approved, never refused. An existing worktree named alone is
 * approved by the repository it belongs to. Undefined when it names none.
 */
async function sessionCreateScope(
  projects: SessionCreateProjects,
  args: object,
): Promise<string | undefined> {
  const scope = readSessionCreateScope(args);
  if (scope.kind === 'project')
    return (await sessionCreateProject(projects, scope.value)).projectDir;
  if (scope.kind === 'worktree_dir') return worktreeScope(projects, scope.value);
  if (scope.kind !== 'workspace_dir') return undefined;
  const dir = scope.value;
  if (!path.isAbsolute(dir)) throw new Error('workspace_dir must be an absolute path');
  const containing = await containingProject(await projects.candidateProjectDirs(), dir);
  return containing?.projectDir ?? normalizeProjectDir(dir);
}

/**
 * The session runs in the repository that registered the worktree, found the
 * way the create finds it when no workspace is named (read-only `git worktree
 * list`). That repository is approved as the registered project containing it,
 * else as itself; a worktree no repository claims cannot be created and is
 * approved as written.
 */
async function worktreeScope(projects: SessionCreateProjects, worktreeDir: string) {
  if (!path.isAbsolute(worktreeDir))
    throw new Error('location.worktree_dir must be an absolute path');
  const owner = await resolveExistingWorktreeRepository(worktreeDir, worktreeDir, true);
  if (owner.kind !== 'resolved') return normalizeProjectDir(worktreeDir);
  const containing = await containingProject(await projects.candidateProjectDirs(), owner.repoDir);
  return containing?.projectDir ?? normalizeProjectDir(owner.repoDir);
}

function unknownProject(message: string, candidates: unknown): Error {
  return Object.assign(new Error(message), { code: UNKNOWN_PROJECT, candidates });
}
