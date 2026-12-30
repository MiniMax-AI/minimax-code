import { rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve, sep } from 'node:path';

import type {
  GitChangeScope,
  GitChangesBase,
  GitChangesValue,
  GitFileChangeAction,
  GitMetadataValue,
  GitMutationResult,
} from '../contracts.js';
import { configuredRemotes, isGitRepo, parsePorcelainStatus, REMOTE_GIT_ENV } from './changes.js';
import { git, type GitRunResult } from './git-process.js';
import { listWorkspaceGitWorktrees } from './worktrees.js';
import type { WorkspaceGitSnapshotManager } from '../snapshot/snapshot-manager.js';
import { isPathInside, resolveWorkspaceWritePath } from './filesystem/workspace-path.js';

type SnapshotManager = WorkspaceGitSnapshotManager<
  GitChangesBase,
  GitChangesValue,
  GitMetadataValue
>;

export async function saveWorkspaceFile(
  manager: SnapshotManager,
  workspace: string,
  filePath: string,
  content: string,
): Promise<void> {
  await manager.runMutation(workspace, 'workspace', async () => {
    const absolute = await resolveWorkspaceWritePath(workspace, filePath);
    if (!absolute) throw new Error('Path traversal denied');
    await writeFile(absolute, content, 'utf8');
  });
}

export async function checkoutBranch(
  manager: SnapshotManager,
  workspace: string,
  branch: string,
): Promise<GitMutationResult> {
  if (branch.startsWith('refs/remotes/')) {
    return manager.runMutation(workspace, 'repository', () =>
      checkoutRemoteBranch(workspace, branch),
    );
  }
  const invalid = await validateGitBranch(workspace, branch);
  if (invalid) return { success: false, error: invalid };
  return runGitMutation(manager, workspace, ['switch', '--no-guess', branch]);
}

function excludesBranch(mapping: string, source: string) {
  if (!mapping.startsWith('^')) return false;
  const [prefix = '', suffix] = mapping.slice(1).split('*');
  if (suffix === undefined) return source === prefix;
  return (
    source.startsWith(prefix) &&
    source.endsWith(suffix) &&
    source.length >= prefix.length + suffix.length
  );
}

// A single-branch clone needs the selected branch in its fetch list for @{upstream}
// and future fetches. Leave custom mappings, wildcards and exclusions untouched.
async function trackInNarrowClone(
  workspace: string,
  remote: string,
  branch: string,
  mappings: string[],
) {
  if (!mappings.length) return false;
  const upstream = await git(['rev-parse', '--verify', '--symbolic-full-name', '@{u}'], workspace);
  if (upstream.code === 0) return upstream.stdout.trim() === `refs/remotes/${remote}/${branch}`;
  for (const mapping of mappings) {
    const [source, destination] = mapping.split(':');
    const name = /^\+?refs\/heads\/([^*]+)$/u.exec(source ?? '')?.[1];
    if (!name || name === branch || destination !== `refs/remotes/${remote}/${name}`) return false;
  }
  const result = await git(['remote', 'set-branches', '--add', remote, branch], workspace);
  return result.code === 0;
}

async function checkoutTrackingBranch(
  workspace: string,
  remote: string,
  branch: string,
  ref: string,
): Promise<GitMutationResult> {
  const refspec = `+refs/heads/${branch}:${ref}`;
  const fetch = await git(
    ['fetch', '--no-tags', '--no-recurse-submodules', '--refmap=', '--', remote, refspec],
    workspace,
    { env: REMOTE_GIT_ENV, timeoutMs: 60_000 },
  );
  if (fetch.code !== 0) return { success: false, error: 'REMOTE_BRANCH_FETCH_FAILED' };

  // Git may resolve @{u} via a positive refspec even when a negative one prevents updates.
  const config = await git(['config', '--get-all', `remote.${remote}.fetch`], workspace);
  const mappings = config.stdout.split(/\r?\n/u).filter(Boolean);
  const excluded = mappings.some((mapping) => excludesBranch(mapping, `refs/heads/${branch}`));
  const args = excluded
    ? ['checkout', '--no-track', '-b', branch, ref]
    : ['-c', `remote.${remote}.fetch=${refspec}`, 'checkout', '--track', '-b', branch, ref];
  const checkout = await git(args, workspace);
  if (checkout.code !== 0) return toMutationResult(checkout);
  const tracked = !excluded && (await trackInNarrowClone(workspace, remote, branch, mappings));
  return {
    success: true,
    output: checkout.stdout,
    ...(!tracked ? { error: 'REMOTE_BRANCH_TRACKING_INCOMPLETE' } : {}),
  };
}

async function checkoutRemoteBranch(workspace: string, ref: string): Promise<GitMutationResult> {
  const remotes = await configuredRemotes(workspace);
  const remote = remotes?.find((name) => ref.startsWith(`refs/remotes/${name}/`));
  if (!remote || /^-|=/u.test(remote)) {
    return { success: false, error: 'Remote not found' };
  }
  const branch = ref.slice(`refs/remotes/${remote}/`.length);
  const invalid = await validateGitBranch(workspace, branch);
  if (invalid || branch === 'HEAD') return { success: false, error: 'Invalid remote branch' };
  const local = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], workspace);
  if (local.code === 1) return checkoutTrackingBranch(workspace, remote, branch, ref);
  if (local.code !== 0) return toMutationResult(local);

  const result = await listWorkspaceGitWorktrees(workspace);
  if (!result.success || !result.worktrees) return { success: false, error: result.error };
  if (result.worktrees.some((tree) => tree.branch === branch && !tree.isMain)) {
    return { success: false, error: 'BRANCH_IN_WORKTREE', output: branch };
  }
  return toMutationResult(await git(['switch', '--no-guess', branch], workspace));
}

export async function createBranch(
  manager: SnapshotManager,
  workspace: string,
  branch: string,
): Promise<GitMutationResult> {
  const invalid = await validateGitBranch(workspace, branch);
  if (invalid) return { success: false, error: invalid };
  return runGitMutation(manager, workspace, ['checkout', '-b', branch]);
}

export async function commit(
  manager: SnapshotManager,
  workspace: string,
  message: string,
  includeUnstaged = true,
): Promise<GitMutationResult> {
  return manager.runMutation(workspace, 'repository', async () => {
    if (includeUnstaged) {
      const add = await git(['add', '--all'], workspace);
      if (add.code !== 0) return toMutationResult(add);
    }
    return toMutationResult(await git(['commit', '-m', message], workspace));
  });
}

export async function commitAndPush(
  manager: SnapshotManager,
  workspace: string,
  message: string,
  includeUnstaged = true,
): Promise<{
  success: boolean;
  commit: GitMutationResult;
  push?: GitMutationResult;
}> {
  return manager.runMutation(workspace, 'repository', async () => {
    if (includeUnstaged) {
      const add = await git(['add', '--all'], workspace);
      if (add.code !== 0) {
        const commitResult = toMutationResult(add);
        return { success: false, commit: commitResult };
      }
    }
    const commitResult = toMutationResult(await git(['commit', '-m', message], workspace));
    if (!commitResult.success) return { success: false, commit: commitResult };
    const pushResult = toMutationResult(await pushWorkspace(workspace));
    return { success: pushResult.success, commit: commitResult, push: pushResult };
  });
}

export async function push(
  manager: SnapshotManager,
  workspace: string,
): Promise<GitMutationResult> {
  return manager.runMutation(workspace, 'repository', async () =>
    toMutationResult(await pushWorkspace(workspace)),
  );
}

export async function applyFileChangeAction(
  manager: SnapshotManager,
  workspace: string,
  options: {
    action: GitFileChangeAction;
    paths: string[];
    scope?: GitChangeScope;
  },
): Promise<GitMutationResult> {
  const { action, paths, scope = 'all' } = options;
  if (!(await isGitRepo(workspace))) return { success: false, error: 'Not a git repository' };
  let normalizedPaths: string[];
  try {
    normalizedPaths = normalizeGitActionPaths(resolve(workspace), paths);
  } catch (error) {
    return { success: false, error: describeError(error) };
  }
  if (normalizedPaths.length === 0) return { success: false, error: 'No paths provided' };
  return manager.runMutation(workspace, 'repository', async () => {
    if (action === 'stage') {
      return toMutationResult(await git(['add', '--', ...normalizedPaths], workspace));
    }
    if (action === 'unstage') {
      return toMutationResult(
        await git(['restore', '--staged', '--', ...normalizedPaths], workspace),
      );
    }
    if (scope === 'staged') {
      return {
        success: false,
        error: 'Staged changes cannot be discarded directly. Unstage them first.',
      };
    }
    return discardGitPaths(workspace, normalizedPaths);
  });
}

async function runGitMutation(
  manager: SnapshotManager,
  workspace: string,
  args: string[],
): Promise<GitMutationResult> {
  return manager.runMutation(workspace, 'repository', async () =>
    toMutationResult(await git(args, workspace)),
  );
}

async function discardGitPaths(workspace: string, paths: string[]): Promise<GitMutationResult> {
  const status = await git(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...paths],
    workspace,
  );
  if (status.code !== 0) return toMutationResult(status);
  const untrackedPaths = parsePorcelainStatus(status.stdout).untrackedPaths;
  const trackedPaths = paths.filter((filePath) => !untrackedPaths.has(filePath));
  if (trackedPaths.length > 0) {
    const result = await git(['restore', '--worktree', '--', ...trackedPaths], workspace);
    if (result.code !== 0) return toMutationResult(result);
  }
  await Promise.all(
    Array.from(untrackedPaths, async (filePath) => {
      const absolutePath = resolve(workspace, ...filePath.split('/'));
      if (isPathInside(resolve(workspace), absolutePath)) {
        await rm(absolutePath, { recursive: true, force: true });
      }
    }),
  );
  return { success: true };
}

function normalizeGitActionPaths(workspaceRoot: string, paths: string[]): string[] {
  const normalizedPaths = new Set<string>();
  for (const filePath of paths) {
    const normalized = normalizeGitActionPath(filePath);
    const absolutePath = resolve(join(workspaceRoot, ...normalized.split('/')));
    if (!isPathInside(workspaceRoot, absolutePath)) {
      throw new Error(`Path is outside workspace: ${filePath}`);
    }
    normalizedPaths.add(normalized);
  }
  return Array.from(normalizedPaths);
}

function isUnusableGitPath(filePath: string): boolean {
  return (
    !filePath.trim() ||
    filePath.includes('\0') ||
    isAbsolute(filePath) ||
    /^[a-zA-Z]:[\\/]/u.test(filePath)
  );
}

/**
 * Converts a workspace-relative path into a Git pathspec. Backslash is a path
 * separator only on Windows; on POSIX hosts (including SSH remotes) it is a
 * legal file-name character and must stay literal so the action does not hit a
 * different file. Surrounding spaces are part of a POSIX file name; Windows
 * keeps its previous trimming.
 */
export function normalizeGitActionPath(filePath: string, pathSeparator: string = sep): string {
  // Trim before the checks so a padded absolute path cannot pass them on Windows.
  const candidate = pathSeparator === '\\' ? filePath.trim() : filePath;
  if (isUnusableGitPath(candidate)) throw new Error(`Invalid git path: ${filePath}`);
  const portable = pathSeparator === '\\' ? candidate.replace(/\\/gu, '/') : candidate;
  const normalized = posix.normalize(portable);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Invalid git path: ${filePath}`);
  }
  return normalized;
}

async function validateGitBranch(workspace: string, branch: string): Promise<string | undefined> {
  if (branch.startsWith('-') || branch.startsWith('@') || branch.includes('\0')) {
    return `Invalid git branch name: ${branch}`;
  }
  const check = await git(['check-ref-format', `refs/heads/${branch}`], workspace);
  return check.code === 0 ? undefined : `Invalid git branch name: ${check.stderr || check.stdout}`;
}

async function pushWorkspace(workspace: string): Promise<GitRunResult> {
  const result = await git(['push'], workspace);
  if (result.code !== 0 && /no upstream branch|set-upstream|--set-upstream/i.test(result.stderr)) {
    return git(['push', '-u', 'origin', 'HEAD'], workspace);
  }
  return result;
}

function toMutationResult(result: GitRunResult): GitMutationResult {
  return result.code === 0
    ? { success: true, output: result.stdout || result.stderr }
    : { success: false, error: result.stderr || result.stdout };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
