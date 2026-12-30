import { realpath } from 'node:fs/promises';

import { isAbsolute, posix, relative, resolve, sep } from 'node:path';

import { resolvePath } from './path-utils.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

export const TEXT_EXTENSIONS = new Set([
  '.css',
  '.csv',
  '.html',
  '.js',
  '.json',
  '.jsonl',
  '.jsx',
  '.log',
  '.md',
  '.mdx',
  '.mjs',
  '.scss',
  '.sh',
  '.ts',
  '.tsx',
  '.txt',
  '.xml',
  '.yaml',
  '.yml',
]);

export const BINARY_EXTENSIONS = new Set([
  '.7z',
  '.aac',
  '.avif',
  '.bin',
  '.bmp',
  '.db',
  '.doc',
  '.docx',
  '.dylib',
  '.exe',
  '.flac',
  '.gz',
  '.key',
  '.m4a',
  '.mkv',
  '.mov',
  '.mp3',
  '.mp4',
  '.ogg',
  '.pdf',
  '.png',
  '.ppt',
  '.pptx',
  '.so',
  '.sqlite',
  '.tar',
  '.wasm',
  '.wav',
  '.webm',
  '.webp',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.zip',
]);

export type GitChangeScope = 'staged' | 'unstaged' | 'all';

export type ScopedGitChangeScope = Exclude<GitChangeScope, 'all'>;

export interface GitChangedFile {
  path: string;
  originalPath?: string;
  status: 'added' | 'deleted' | 'modified';
  additions: number;
  deletions: number;
  changeScope?: ScopedGitChangeScope;
}

export interface GitChangesInfo {
  isGitRepo: boolean;
  changedFiles: number;
  stagedFiles: number;
  unstagedFiles: number;
  untrackedFiles: number;
  insertions: number;
  deletions: number;
  hasHead: boolean;
  files: GitChangedFile[];
  lineStatsStatus?: 'ready' | 'partial' | 'skipped';
  error?: string;
}

export interface GitChangesBase {
  changes: GitChangesInfo;
  untrackedPaths: Set<string>;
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

export function gitDiffScopes(scope: GitChangeScope): ScopedGitChangeScope[] {
  return scope === 'staged' || scope === 'unstaged' ? [scope] : ['staged', 'unstaged'];
}

export async function resolveWorkspacePath(
  workspace: string,
  child: string,
): Promise<string | undefined> {
  const root = resolveWorkspace(workspace);
  const target = resolveInside(root, child);
  if (!target) return undefined;
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
    return isPathInside(realRoot, realTarget) ? realTarget : undefined;
  } catch {
    return undefined;
  }
}

export function resolveWorkspace(workspace: string): string {
  return resolvePath(workspace);
}

export function resolveInside(root: string, child: string): string | undefined {
  const target = isAbsolute(child) ? resolve(child) : resolve(root, child);
  return isPathInside(root, target) ? target : undefined;
}

export function isPathInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function requiredQuery(url: URL, key: string): string | Response {
  const value = url.searchParams.get(key);
  return value || json({ error: `${key} is required` }, { status: 400 });
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const data = (await request.json()) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readString(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function publicJsonReplacer(key: string, value: unknown): unknown {
  if (key === 'stack') return undefined;
  if (value instanceof Error) return { name: value.name, message: value.message };
  return value;
}

export function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data, publicJsonReplacer), {
    status: init?.status ?? 200,
    statusText: init?.statusText,
    headers: { ...JSON_HEADERS, ...(init?.headers ?? {}) },
  });
}

export function notFound(pathname: string): Response {
  return json({ error: `Local runtime route not found: ${pathname}` }, { status: 404 });
}
