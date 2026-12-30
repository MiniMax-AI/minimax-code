import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { lstat, realpath, realpathSync, stat, statSync } from '../shared/physical-fs.js';

import { isSensitivePath, LOCAL_SENSITIVE_GLOB_EXCLUDES } from '@mavis/shared/sensitive-paths';

export function sensitiveExcludeArgs(): string[] {
  return LOCAL_SENSITIVE_GLOB_EXCLUDES.map((pattern) => `--iglob=${pattern}`);
}

export function isSensitiveSearchPath(path: string): boolean {
  return isSensitivePath(path);
}

export async function isSensitiveSearchRoot(
  path: string,
  realpathFn: (path: string) => Promise<string> = realpath,
): Promise<boolean> {
  if (isSensitiveSearchPath(path)) return true;
  try {
    return isSensitiveSearchPath(await resolveSearchRealpath(path, realpathFn));
  } catch {
    return false;
  }
}

/** The runtime's default private directory under `home`, when the host has one. */
export function defaultPrivateRuntimeRoot(home: string | undefined): readonly string[] {
  return home === undefined ? [] : [join(home, '.minimax')];
}

const NON_FALLBACK_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

/**
 * Physical `realpath` aligned with `@mavis/permission` `resolveCanonicalPath`:
 * when running against the local physical filesystem (`realpathFn === realpath`),
 * falls back to Node's JS `realpathSync` walk if a Windows RAM disk / virtual
 * volume fails native `uv_fs_realpath` on a healthy path.
 */
export async function resolveSearchRealpath(
  targetPath: string,
  realpathFn: (path: string) => Promise<string> = realpath,
  usePhysicalFallback: boolean = realpathFn === realpath,
): Promise<string> {
  try {
    return await realpathFn(targetPath);
  } catch (error) {
    if (!usePhysicalFallback || NON_FALLBACK_CODES.has(errorCode(error))) throw error;
    return realpathSync(targetPath);
  }
}

interface SearchBoundary {
  readonly lexical: string;
  readonly real: string;
}

interface ExcludeCandidate {
  readonly baseDir: string;
  readonly rawRel: string;
  readonly targetReal: string;
}

/**
 * ripgrep globs that prune the runtime's private directories from one search.
 *
 * - Emits both lexical and canonical relative paths so symlinked search roots
 *   and symlinked `.minimax` directories are both pruned.
 * - An unresolved private root blocks the scan unless filesystem identities
 *   establish that it and the search tree are disjoint.
 * - Uses `--glob` on case-sensitive volumes (preserving sibling `data` vs
 *   `Data` directories) and `--iglob` on case-insensitive volumes.
 */
export async function privateRuntimeExcludeArgs(
  searchRoot: string,
  privateRoots: readonly string[],
  realpathFn: (path: string) => Promise<string> = realpath,
): Promise<string[]> {
  if (privateRoots.length === 0) return [];
  const resolver = (p: string) => resolveSearchRealpath(p, realpathFn);
  const searchLexical = resolve(searchRoot);
  const searchReal = await resolveNearestBoundary(searchLexical, resolver);
  const perRoot = await Promise.all(
    privateRoots.map((root) =>
      excludesForPrivateRoot({ lexical: searchLexical, real: searchReal }, root, resolver),
    ),
  );
  return [...new Set(perRoot.flat())];
}

async function resolveNearestBoundary(
  targetPath: string,
  resolver: (path: string) => Promise<string>,
): Promise<string> {
  try {
    return await resolver(targetPath);
  } catch (error) {
    if (isMissingEntryError(error)) {
      const parent = dirname(targetPath);
      if (parent === targetPath) return targetPath;
      return join(await resolveNearestBoundary(parent, resolver), basename(targetPath));
    }
    throw new Error(
      `Cannot verify private runtime boundary for ${targetPath}: ${formatErrorMessage(error)}`,
    );
  }
}

async function excludesForPrivateRoot(
  search: SearchBoundary,
  privateRoot: string,
  resolver: (path: string) => Promise<string>,
): Promise<string[]> {
  const rootLexical = resolve(privateRoot);
  let rootReal: string;
  try {
    rootReal = await resolver(rootLexical);
  } catch (error) {
    if (isMissingEntryError(error)) return [];
    if (await isSeparateLocalDirectory(search.real, rootLexical, resolver)) return [];
    throw new Error(
      `Cannot verify private runtime boundary for ${rootLexical}: ${formatErrorMessage(error)}`,
    );
  }
  const candidates: ExcludeCandidate[] = [];
  const lexicalRel = strictRelativePath(search.lexical, rootLexical);
  if (lexicalRel !== undefined) {
    candidates.push({ baseDir: search.lexical, rawRel: lexicalRel, targetReal: rootReal });
  }
  const realRel = strictRelativePath(search.real, rootReal);
  if (realRel !== undefined) {
    candidates.push({ baseDir: search.real, rawRel: realRel, targetReal: rootReal });
  }
  const args = await Promise.all(
    candidates.map(async (candidate) => {
      const flag = (await isCaseInsensitivePath(candidate, resolver)) ? '--iglob' : '--glob';
      const escaped = candidate.rawRel.split(sep).map(escapeGlobLiteral).join('/');
      return [`${flag}=!/${escaped}`, `${flag}=!/${escaped}/**`];
    }),
  );
  return args.flat();
}

// Only local hosts configure private roots. On a realpath error, a plain
// directory still has a filesystem identity and a resolvable physical parent.
// Compare both ancestor chains: either directory could contain the other.
async function isSeparateLocalDirectory(
  searchReal: string,
  privateRoot: string,
  resolver: (path: string) => Promise<string>,
): Promise<boolean> {
  try {
    const entry = await lstat(privateRoot, { bigint: true });
    if (!entry.isDirectory() || dirname(privateRoot) === privateRoot) return false;
    const parentReal = await resolver(dirname(privateRoot));
    const searchEntry = await stat(searchReal, { bigint: true });
    return (
      (await outsideAncestors(searchReal, entry)) &&
      (await outsideAncestors(parentReal, searchEntry))
    );
  } catch {
    return false;
  }
}

async function outsideAncestors(start: string, entry: BigIntStats): Promise<boolean> {
  if (entry.ino === 0n) return false;
  let current = start;
  for (;;) {
    const ancestor = await stat(current, { bigint: true });
    if (ancestor.ino === 0n || (ancestor.dev === entry.dev && ancestor.ino === entry.ino))
      return false;
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

async function isCaseInsensitivePath(
  candidate: ExcludeCandidate,
  resolver: (path: string) => Promise<string>,
): Promise<boolean> {
  const flippedRel = flipAsciiCase(candidate.rawRel);
  if (flippedRel === candidate.rawRel) return false;
  const flippedPath = resolve(candidate.baseDir, flippedRel);
  try {
    const flippedReal = await resolver(flippedPath);
    if (flippedReal === candidate.targetReal) return true;
    return (
      flippedReal.toLowerCase() === candidate.targetReal.toLowerCase() &&
      isSamePhysicalInode(flippedPath, candidate.targetReal)
    );
  } catch {
    return false;
  }
}

function isSamePhysicalInode(leftPath: string, rightPath: string): boolean {
  try {
    const left = statSync(leftPath, { bigint: true });
    const right = statSync(rightPath, { bigint: true });
    return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function flipAsciiCase(value: string): string {
  return value.replace(/[A-Za-z]/gu, (ch) =>
    ch >= 'a' && ch <= 'z' ? ch.toUpperCase() : ch.toLowerCase(),
  );
}

function strictRelativePath(base: string, target: string): string | undefined {
  const rel = relative(base, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined;
  }
  return rel;
}

function escapeGlobLiteral(segment: string): string {
  return segment.replace(/[\\*?[\]{}]/gu, (character) => `\\${character}`);
}

function errorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

function isMissingEntryError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
