import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { OFFICE_PREVIEW_TOO_LARGE } from '@mavis/shared/office-preview-limits';
import { isPathInside, resolveWorkspaceWritePath } from './workspace-path.js';

/**
 * Shared primitives of the workspace file service: the error type, workspace and host path
 * resolution, access-error mapping and file revisions. Reads, search and uploads build on these.
 */
export const DEFAULT_MAX_INLINE_FILE_BYTES = 10 * 1024 * 1024;

export const HIDDEN_DIRS = new Set([
  '.cache',
  '.git',
  '.next',
  '.pnpm-store',
  '.turbo',
  '.venv',
  '.worktree',
  '.worktrees',
  '__pycache__',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
]);
export class WorkspaceFileError extends Error {
  override readonly name = 'WorkspaceFileError';

  constructor(
    readonly code:
      | 'WORKSPACE_NOT_FOUND'
      | 'PATH_TRAVERSAL'
      | 'INVALID_PATH'
      | 'FILE_NOT_FOUND'
      | 'FILE_ACCESS_DENIED'
      | 'NOT_A_FILE'
      | 'NOT_A_DIRECTORY'
      | 'REVISION_CONFLICT'
      | 'INVALID_REQUEST'
      | 'FILE_TOO_LARGE'
      | 'CHUNKED_UPLOAD_UNSUPPORTED'
      | typeof OFFICE_PREVIEW_TOO_LARGE,
    message: string,
  ) {
    super(message);
  }
}

/** Canonical write identity used by the Runtime-owned file service. */
export async function resolveWorkspaceFileWritePath(
  workspace: string,
  filePath: string,
): Promise<string> {
  const root = await existingRoot(workspace);
  let target = await resolveWorkspaceWritePath(workspace, filePath);
  const links = new Set<string>();
  for (;;) {
    if (!target) throw new WorkspaceFileError('PATH_TRAVERSAL', 'Path traversal denied');
    const current = target;
    const info = await optionalFileAccess(() => lstat(current));
    if (!info?.isSymbolicLink()) return target;
    if (links.has(target) || links.size >= 40) {
      throw new WorkspaceFileError('INVALID_REQUEST', 'Too many symbolic links');
    }
    links.add(target);
    // Rename must replace the destination file, preserving the link itself.
    // Resolve missing destinations too, while keeping every parent inside the root.
    const destination = await withFileAccessErrors(() => readlink(current));
    target = await resolveWorkspaceWritePath(root, resolve(dirname(target), destination));
  }
}

export async function existingRoot(workspace: string): Promise<string> {
  if (!workspace.trim()) {
    throw new WorkspaceFileError('WORKSPACE_NOT_FOUND', 'Workspace directory is unavailable');
  }
  try {
    const root = await realpath(resolveHostPath(workspace));
    const info = await stat(root);
    if (!info.isDirectory()) throw new Error('not directory');
    return root;
  } catch (error) {
    rethrowFileAccessDenied(error);
    throw new WorkspaceFileError('WORKSPACE_NOT_FOUND', 'Workspace directory is unavailable');
  }
}

export async function existingPath(root: string, child: string): Promise<string | undefined> {
  const lexical = isAbsolute(child) ? resolveHostPath(child) : resolve(root, child);
  const lexicalInside = isPathInside(root, lexical);
  const target = await optionalFileAccess(() => realpath(lexical));
  if (target) {
    if (isPathInside(root, target)) return target;
    // A contained link resolving outside is a boundary refusal, not absence.
    throw new WorkspaceFileError('PATH_TRAVERSAL', 'Path traversal denied');
  }
  if (lexicalInside) {
    // The requested entry exists as a link whose target is missing: a broken link, not absence.
    if ((await optional(() => lstat(lexical)))?.isSymbolicLink()) {
      throw new WorkspaceFileError('INVALID_PATH', 'Symbolic link target is missing');
    }
    return undefined;
  }

  // `/tmp` and similar aliases can differ from the canonical workspace root
  // (for example `/var/...` vs `/private/var/...` on macOS). Resolve the
  // existing parent before rejecting an absolute path so an in-workspace
  // alias remains usable even when the leaf itself is missing.
  const parent = await optionalFileAccess(() => realpath(dirname(lexical)));
  if (parent && isPathInside(root, parent)) return undefined;
  throw new WorkspaceFileError('PATH_TRAVERSAL', 'Path traversal denied');
}

/**
 * Large files carry a stat revision: size, nanosecond modification and change times, device and
 * inode. The change time cannot be set back by `utimes`, so an in-place edit that restores the
 * modification time still changes the revision. Callers compare it as an opaque `stat:` string;
 * a revision in the earlier `stat:size:mtimeMs:ino` form never matches and asks for a fresh read.
 */
export function statRevision(info: BigIntStats): string {
  return `stat:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.dev}:${info.ino}`;
}

export async function revisionForPath(path: string): Promise<string> {
  const info = await withFileAccessErrors(() => stat(path, { bigint: true }));
  if (!info.isFile() || info.size > BigInt(DEFAULT_MAX_INLINE_FILE_BYTES)) {
    return statRevision(info);
  }
  // Failure is not evidence of empty content. Tree projection may omit an
  // inaccessible/deleted entry; direct metadata and save callers see the error.
  const bytes = await withFileAccessErrors(() => readFile(path));
  return digest(bytes);
}

export function digest(value: string | Buffer): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

export function clamp(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function nonNegativeInteger(value: number | undefined, name: string): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0)
    throw new WorkspaceFileError('INVALID_REQUEST', `${name} must be a non-negative integer`);
  return value;
}

export function toRelativePath(root: string, path: string): string {
  // Split on the platform separator only: on POSIX a backslash is part of a file name.
  const value = relative(root, path).split(sep).join('/');
  return value || '.';
}

export function decodeBase64Content(
  value: string,
  encoding: string | undefined,
  explicit = false,
): Buffer {
  if (explicit && encoding !== undefined && encoding !== 'base64') {
    throw new WorkspaceFileError('INVALID_REQUEST', 'contentBase64 requires base64 encoding');
  }
  if (!isValidBase64(value)) {
    throw new WorkspaceFileError('INVALID_REQUEST', 'Invalid base64 content');
  }
  return Buffer.from(value, 'base64');
}

function isValidBase64(value: string): boolean {
  if (value.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) return false;
  const decoded = Buffer.from(value, 'base64').toString('base64');
  return decoded === value || (value.indexOf('=') < 0 && decoded.replace(/=+$/u, '') === value);
}

export async function optional<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try {
    return await operation();
  } catch {
    return undefined;
  }
}

function rethrowFileAccessDenied(error: unknown): void {
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === 'EACCES' || error.code === 'EPERM')
  ) {
    throw new WorkspaceFileError(
      'FILE_ACCESS_DENIED',
      'Permission denied while accessing workspace file',
    );
  }
}

export async function withFileAccessErrors<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    rethrowFileAccessDenied(error);
    throw error;
  }
}

// Requested paths must distinguish denied access from absence. Tree/search
// traversal and best-effort cleanup deliberately retain optional() semantics.
export async function optionalFileAccess<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    rethrowFileAccessDenied(error);
    // A symbolic link loop is a permanently invalid path, not a missing file.
    if ((error as NodeJS.ErrnoException | null)?.code === 'ELOOP')
      throw new WorkspaceFileError('INVALID_PATH', 'Symbolic link loop in workspace path');
    return undefined;
  }
}

export function resolveHostPath(input: string): string {
  let value = input.startsWith('~') ? join(homedir(), input.slice(1)) : input;
  // Keep parity with the V1 path utility for Git Bash callers on Windows.
  // `path.resolve('/c/Users/...')` otherwise treats `c` as a directory on the
  // current drive instead of the requested Windows drive.
  if (process.platform === 'win32') {
    const msysMatch = value.match(/^\/([a-zA-Z])(\/.*)?$/u);
    if (msysMatch) {
      const drive = (msysMatch[1] ?? '').toUpperCase();
      const rest = msysMatch[2]?.replace(/\//g, '\\') ?? '\\';
      value = `${drive}:${rest}`;
    }
  }
  return resolve(value);
}
