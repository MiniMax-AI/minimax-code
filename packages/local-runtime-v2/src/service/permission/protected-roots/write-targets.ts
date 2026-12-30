import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractApplyPatchIntents } from '@mavis/permission';

import { bashWritesInside } from './bash-write-targets.js';
import { canonicalPath, type Protects } from './canonical-paths.js';

/** The directories a Session's relative write targets resolve from. */
export interface ProtectedRootSession {
  readonly workspaceDir?: string;
  readonly runLocation?: { readonly resolvedDir?: string };
}

export interface ProtectedRootRequest {
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  /** Exact files the turn's execution owner hands the Session to write, such as its Plan document. */
  readonly trustedExactWritePaths?: readonly string[];
}

export type ProtectedWriteTargetAction = 'write' | 'delete';

export interface ProtectedFileWriteTarget {
  readonly path: string;
  readonly action: ProtectedWriteTargetAction;
}

const DIRECT_PATH_WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'append']);
const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  ...DIRECT_PATH_WRITE_TOOLS,
  'apply_patch',
  'space_download',
]);

/** File write tools and bash are the only tools that write paths directly. */
export function writesPaths(toolName: string): boolean {
  return FILE_WRITE_TOOLS.has(toolName) || toolName === 'bash';
}

function resolveCandidateTargets(target: string, bases: readonly string[]): string[] {
  if (path.isAbsolute(target)) return [target];
  return bases.length > 0
    ? bases.map((base) => path.resolve(base, target))
    : [path.resolve(target)];
}

/**
 * Every canonical target path an explicit file-write tool touches, or `undefined`
 * for `bash` / unparseable payloads. Used to ensure a session approval for one
 * protected file never waives checks on other files in the same multi-target call.
 */
export function resolveAllRequestWriteTargets(
  session: ProtectedRootSession | undefined,
  request: ProtectedRootRequest,
): string[] | undefined {
  if (!FILE_WRITE_TOOLS.has(request.toolName)) return undefined;
  const rawTargets = extractFileWriteTargets(request);
  if (rawTargets.length === 0) return undefined;
  const bases = [session?.workspaceDir, session?.runLocation?.resolvedDir].filter(
    (base): base is string => Boolean(base),
  );
  const homeDir = os.homedir();
  const resolved: string[] = [];
  for (const rawTarget of rawTargets) {
    const target = expandTildeTarget(rawTarget.path, homeDir);
    if (!target) return undefined;
    for (const candidate of resolveCandidateTargets(target, bases)) {
      const canonical = canonicalPath(path.resolve(candidate));
      if (!resolved.includes(canonical)) resolved.push(canonical);
    }
  }
  return resolved;
}

/** Resolved canonical target paths and actions of an explicit file-write tool that land inside `protects`. */
export function resolveProtectedWriteTargetsInside(
  directory: string,
  session: ProtectedRootSession | undefined,
  request: ProtectedRootRequest,
  protects: Protects,
): ProtectedFileWriteTarget[] {
  if (!FILE_WRITE_TOOLS.has(request.toolName)) return [];
  const bases = [session?.workspaceDir, session?.runLocation?.resolvedDir].filter(
    (base): base is string => Boolean(base),
  );
  const root = canonicalPath(path.resolve(directory));
  const homeDir = os.homedir();
  const matched: ProtectedFileWriteTarget[] = [];
  for (const rawTarget of extractFileWriteTargets(request)) {
    const target = expandTildeTarget(rawTarget.path, homeDir);
    if (!target) continue;
    for (const candidate of resolveCandidateTargets(target, bases)) {
      const canonical = canonicalPath(path.resolve(candidate));
      if (!protects(root, canonical)) continue;
      const already = matched.some(
        (entry) => entry.path === canonical && entry.action === rawTarget.action,
      );
      if (!already) matched.push({ path: canonical, action: rawTarget.action });
    }
  }
  return matched;
}

/** Whether a file write tool or a bash command writes a target `protects` covers inside `directory`. */
export function writesInside(
  directory: string,
  session: ProtectedRootSession | undefined,
  request: ProtectedRootRequest,
  protects: Protects,
): boolean {
  const isFileWrite = FILE_WRITE_TOOLS.has(request.toolName);
  if (!isFileWrite && request.toolName !== 'bash') return false;
  if (isFileWrite) {
    return resolveProtectedWriteTargetsInside(directory, session, request, protects).length > 0;
  }
  const bases = [session?.workspaceDir, session?.runLocation?.resolvedDir].filter(
    (base): base is string => Boolean(base),
  );
  const root = canonicalPath(path.resolve(directory));
  return bashWritesInside(root, bases, request.toolInput, protects);
}

function extractFileWriteTargets(request: ProtectedRootRequest): ProtectedFileWriteTarget[] {
  if (DIRECT_PATH_WRITE_TOOLS.has(request.toolName)) {
    return ['path', 'file_path', 'filePath'].flatMap((field) => {
      const target = request.toolInput[field];
      return typeof target === 'string' && target.trim()
        ? [{ path: target, action: 'write' as const }]
        : [];
    });
  }
  if (request.toolName === 'apply_patch') {
    return extractApplyPatchIntents(request.toolInput)
      .map((intent) => ({
        path: intent.path.trim(),
        action: intent.action === 'delete' ? ('delete' as const) : ('write' as const),
      }))
      .filter((entry) => Boolean(entry.path));
  }
  if (request.toolName === 'space_download') {
    return extractSpaceDownloadTargets(request.toolInput).map((target) => ({
      path: target,
      action: 'write' as const,
    }));
  }
  return [];
}

function extractSpaceDownloadTargets(toolInput: Readonly<Record<string, unknown>>): string[] {
  const localPath = toolInput.local_path;
  if (typeof localPath !== 'string') return [];
  const stripped = stripFileUri(localPath).trim();
  if (!stripped) return [];
  const targets = [stripped];
  const remotePath = [toolInput.space_path, toolInput.path].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  if (remotePath) {
    const leaf = path.posix.basename(remotePath.trim().replace(/\/+$/, ''));
    if (leaf && leaf !== '.' && leaf !== '..') {
      targets.push(`${stripped.replace(/[\\/]+$/, '')}/${leaf}`);
    }
  }
  return targets;
}

function expandTildeTarget(target: string, homeDir: string): string {
  const trimmed = target.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function stripFileUri(value: string): string {
  if (!value.startsWith('file://')) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return value.slice('file://'.length);
  }
}
