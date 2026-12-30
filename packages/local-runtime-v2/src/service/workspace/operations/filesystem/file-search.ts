import { readdir, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, relative } from 'node:path';
import { git } from '../git-process.js';
import {
  clamp,
  existingRoot,
  HIDDEN_DIRS,
  optional,
  resolveHostPath,
  toRelativePath,
} from './file-access.js';

export async function searchWorkspaceFiles(
  workspace: string,
  query: string,
  limit = 50,
  includeDirectories = false,
): Promise<string[]> {
  const needle = query.trim().toLowerCase();
  if (!needle || limit <= 0) return [];
  const root = await existingRoot(workspace);
  const candidates = includeDirectories
    ? await listWorkspaceSearchCandidates(root, true)
    : ((await gitSearchCandidates(root)) ?? (await fsSearchCandidates(root))).filter(
        isSearchablePath,
      );
  const rootPath = `${root.replaceAll('\\', '/').replace(/\/$/u, '')}/`;
  const rootName = `${basename(root)}/`;
  if (includeDirectories && scorePath(rootName, needle) !== undefined) {
    candidates.push(rootPath);
  }
  return candidates
    .map((filePath) => ({
      filePath,
      score: scorePath(filePath === rootPath ? rootName : filePath, needle),
    }))
    .filter((item): item is { filePath: string; score: number } => item.score !== undefined)
    .sort((a, b) => a.score - b.score || a.filePath.localeCompare(b.filePath))
    .slice(0, clamp(limit, 1, 200, 50))
    .map((item) => item.filePath);
}

/**
 * Host-scope by design: backs the workspace picker, which must browse
 * directories before any workspace exists. Same trust model as
 * {@link previewWorkspaceFile}.
 */
export async function listFileSystemDirectories(input: {
  directory?: string;
  query?: string;
  maxdepth?: number;
  offset?: number;
  limit?: number;
  hideDotFiles?: boolean;
}): Promise<{
  entries: Array<{ relative: string; absolute: string; type: 'dir' }>;
  total: number;
}> {
  const root = resolveHostPath(input.directory ?? homedir());
  const maxDepth = clamp(input.maxdepth, 1, 10, input.query ? 8 : 1);
  const offset = clamp(input.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const limit = clamp(input.limit, 1, 200, 50);
  const needle = (input.query ?? '').toLowerCase();
  const entries: Array<{ relative: string; absolute: string; type: 'dir' }> = [];
  await walkDirectories(
    root,
    maxDepth,
    { hideDotFiles: Boolean(input.hideDotFiles ?? true) },
    async (absolute, entry, depth) => {
      // The V1 directory picker returns children of the requested directory;
      // the walk never visits the root itself.
      if (!entry.isDirectory() || depth > maxDepth) return;
      const rel = relative(root, absolute);
      if (input.hideDotFiles !== false && basename(absolute).startsWith('.')) return;
      if (
        !needle ||
        rel.toLowerCase().includes(needle) ||
        basename(absolute).toLowerCase().includes(needle)
      ) {
        entries.push({ relative: rel ? `${rel}/` : absolute, absolute, type: 'dir' });
      }
    },
  );
  entries.sort((a, b) => a.relative.localeCompare(b.relative));
  return { entries: entries.slice(offset, offset + limit), total: entries.length };
}

/** Host-scope by design: probes picker candidates. See {@link previewWorkspaceFile}. */
export async function getFileSystemGitInfo(path: string): Promise<{
  isGitWorkspace: boolean;
  isInsideWorktree: boolean;
  hasHead: boolean;
}> {
  const resolvedPath = resolveHostPath(path);
  const gitPath = join(resolvedPath, '.git');
  const info = await optional(() => stat(gitPath));
  if (!info) return { isGitWorkspace: false, isInsideWorktree: false, hasHead: false };
  const probe = await git(['rev-parse', '--is-inside-work-tree'], resolvedPath);
  const isInsideWorktree = info.isFile();
  const hasHead = (await git(['rev-parse', '--verify', 'HEAD'], resolvedPath)).code === 0;
  return {
    isGitWorkspace: probe.stdout.trim() === 'true' || info.isDirectory(),
    isInsideWorktree,
    hasHead,
  };
}

async function gitSearchCandidates(
  root: string,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  const [tracked, deleted] = await Promise.all([
    git(['ls-files', '-co', '--exclude-standard', '-z'], root, { signal }),
    git(['ls-files', '-d', '-z'], root, { signal }),
  ]);
  if (tracked.code !== 0 || deleted.code !== 0) return undefined;
  const deletedSet = new Set(deleted.stdout.split('\0').filter(Boolean));
  return Array.from(
    new Set(tracked.stdout.split('\0').filter((path) => path && !deletedSet.has(path))),
  );
}

async function searchGitChildDirectories(root: string, directory: string): Promise<string[]> {
  const entries = (await optional(() => readdir(directory, { withFileTypes: true }))) ?? [];
  if (directory !== root && entries.some((entry) => entry.name === '.git')) {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && !shouldSkipWalkEntry(entry, false))
    .map((entry) => `${toRelativePath(root, join(directory, entry.name))}/`);
}

export interface WorkspaceSearchScanOptions {
  signal?: AbortSignal;
  onBatch?: (paths: string[]) => void;
}

export async function listWorkspaceSearchCandidates(
  root: string,
  includeDirectories: boolean,
  options: WorkspaceSearchScanOptions = {},
): Promise<string[]> {
  const [gitCandidates, directories] = await Promise.all([
    (async () => {
      const paths = await gitSearchCandidates(root, options.signal);
      const files = paths?.filter(isSearchablePath);
      if (files) options.onBatch?.(files);
      return files;
    })(),
    includeDirectories
      ? (async () => {
          const repository = await git(['rev-parse', '--is-inside-work-tree'], root, options);
          return repository.code === 0 && repository.stdout.trim() === 'true'
            ? searchGitDirectoryCandidates(root, options)
            : undefined;
        })()
      : undefined,
  ]);
  // Non-Git files and directories share one walk. Git inventories still run in parallel.
  if (!gitCandidates) {
    const files = await fsSearchCandidates(root, includeDirectories && !directories, options);
    return directories ? [...files, ...directories] : files;
  }
  return [...gitCandidates, ...(directories ?? [])];
}

async function searchGitDirectoryCandidates(
  root: string,
  options: WorkspaceSearchScanOptions = {},
): Promise<string[]> {
  const result: string[] = [];
  let pending = [root];
  // Bound keyword search to six directory levels; empty-query browsing
  // remains available for navigating deeper directories.
  for (let depth = 0; depth < 6 && pending.length > 0; depth += 1) {
    options.signal?.throwIfAborted();
    const children: string[] = [];
    // Bound filesystem concurrency instead of serializing every directory's I/O.
    // Keep nested repository roots selectable without checking their descendants
    // against the parent repository's ignore rules (Git rejects submodule paths).
    for (let offset = 0; offset < pending.length; offset += 32) {
      const batches = await Promise.all(
        pending
          .slice(offset, offset + 32)
          .map((directory) => searchGitChildDirectories(root, directory)),
      );
      for (const batch of batches) children.push(...batch);
    }
    if (children.length === 0) break;
    // `./` keeps a name such as `:x` from being read as pathspec magic; output echoes it.
    const checked = await git(['check-ignore', '--stdin', '-z'], root, {
      input: children.map((path) => `./${path}\0`).join(''),
      signal: options.signal,
    });
    // Exit 1 means no matches. On failure do not expose possibly ignored directories.
    if (checked.code !== 0 && checked.code !== 1) break;
    const ignored = new Set(
      checked.stdout
        .split('\0')
        .filter(Boolean)
        .map((path) => path.replace(/^\.\//u, '')),
    );
    const visible = children.filter((path) => !ignored.has(path));
    result.push(...visible);
    options.onBatch?.(visible);
    pending = visible.map((path) => join(root, path));
  }
  return result;
}

async function fsSearchCandidates(
  root: string,
  includeDirectories = false,
  options: WorkspaceSearchScanOptions = {},
): Promise<string[]> {
  const result: string[] = [];
  await walkDirectories(
    root,
    20,
    { hideDotFiles: true, signal: options.signal },
    async (absolute, entry, depth) => {
      let candidate: string | undefined;
      if (entry.isFile()) {
        const rel = toRelativePath(root, absolute);
        if (isSearchablePath(rel)) candidate = rel;
      } else if (includeDirectories && entry.isDirectory() && depth <= 6) {
        candidate = `${toRelativePath(root, absolute)}/`;
      }
      if (candidate) {
        result.push(candidate);
        options.onBatch?.([candidate]);
      }
    },
  );
  return result;
}

/**
 * Visits descendants of `root` using Dirent types only (as V1 did). Never
 * stat each entry: inside Electron that opens user `.asar` files as archives,
 * walks into them and keeps the file locked on Windows until process exit.
 */
async function walkDirectories(
  root: string,
  maxDepth: number,
  options: { hideDotFiles: boolean; signal?: AbortSignal },
  visit: (absolute: string, entry: Dirent, depth: number) => Promise<void>,
): Promise<void> {
  let pending = [root];
  for (let depth = 0; depth < maxDepth && pending.length > 0; depth += 1) {
    const children: string[] = [];
    // Cap concurrent reads across the whole level, including wide directory trees.
    for (let offset = 0; offset < pending.length; offset += 32) {
      await Promise.all(
        pending.slice(offset, offset + 32).map(async (directory) => {
          options.signal?.throwIfAborted();
          const entries = (await optional(() => readdir(directory, { withFileTypes: true }))) ?? [];
          for (const entry of entries) {
            if (shouldSkipWalkEntry(entry, options.hideDotFiles)) continue;
            const absolute = join(directory, entry.name);
            await visit(absolute, entry, depth + 1);
            if (entry.isDirectory()) children.push(absolute);
          }
        }),
      );
    }
    pending = children;
  }
}

function shouldSkipWalkEntry(entry: Dirent, hideDotFiles: boolean): boolean {
  if (entry.isSymbolicLink() || entry.name === '.git') return true;
  if (hideDotFiles && entry.name.startsWith('.')) return true;
  return HIDDEN_DIRS.has(entry.name);
}

function isSearchablePath(filePath: string): boolean {
  return filePath
    .split(/[\\/]/u)
    .filter(Boolean)
    .every((segment) => !HIDDEN_DIRS.has(segment));
}

function scorePath(filePath: string, needle: string): number | undefined {
  const normalized = filePath.toLowerCase();
  const name = basename(normalized);
  const stem = name.slice(0, name.length - extname(name).length);
  const index = normalized.indexOf(needle);
  if (index < 0) return undefined;
  const nameIndex = name.indexOf(needle);
  const segments = normalized.split('/').filter(Boolean);
  const tie = normalized.length * 0.001;
  const depth = Math.max(0, segments.length - 1);
  if (name === needle) return tie;
  if (stem === needle) return 5 + tie;
  if (name.startsWith(needle)) return 10 + name.length + tie;
  if (nameIndex >= 0) return 20 + nameIndex + name.length + tie;
  const segment = segments.findIndex((item) => item.startsWith(needle));
  if (segment >= 0) return 40 + segment + depth + tie;
  return 80 + index + depth + tie;
}
