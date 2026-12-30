/**
 * Which program a turn ran on. Resolved once per process, in order: an explicit
 * `MAVIS_BUILD_COMMIT`, a test package's `dist/test-build-info.json` (written by
 * apps/electron/scripts/test-branch-build.mjs), then `git rev-parse HEAD` of the checkout the
 * runtime was loaded from (dev). A dev checkout also reports whether tracked files differ from HEAD.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import type { BuildRecord } from './contracts.js';

const run = promisify(execFile);
const SEARCH_DEPTH = 10;
const GIT_TIMEOUT_MS = 15_000;
const COMMIT = /^[0-9a-f]{7,40}$/iu;

export type BuildInfo = Omit<BuildRecord, 'kind' | 'atMs'>;

export interface BuildInfoInput {
  readonly env: NodeJS.ProcessEnv;
  /** Directory of the loaded runtime module; the search for build info walks up from it. */
  readonly moduleDir: string;
  readonly buildId: string;
  readonly git?: (cwd: string, args: readonly string[]) => Promise<string>;
}

async function defaultGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

function ancestors(start: string): string[] {
  const out: string[] = [];
  let dir = start;
  for (let i = 0; i < SEARCH_DEPTH; i += 1) {
    out.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

type TestBuildInfo = { commit: string; branch?: string };

function readBuildInfoFile(file: string): TestBuildInfo | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { commit?: unknown; branch?: unknown };
    if (typeof value.commit !== 'string' || !COMMIT.test(value.commit)) return undefined;
    return {
      commit: value.commit,
      ...(typeof value.branch === 'string' ? { branch: value.branch } : {}),
    };
  } catch {
    // Unreadable build info: keep looking.
    return undefined;
  }
}

function readTestBuildInfo(dirs: readonly string[]): TestBuildInfo | undefined {
  for (const dir of dirs) {
    const found =
      readBuildInfoFile(join(dir, 'dist', 'test-build-info.json')) ??
      readBuildInfoFile(join(dir, '.test-build-info.json'));
    if (found) return found;
  }
  return undefined;
}

async function tryGit(
  git: NonNullable<BuildInfoInput['git']>,
  cwd: string,
  args: readonly string[],
): Promise<string | undefined> {
  try {
    return await git(cwd, args);
  } catch {
    return undefined;
  }
}

/** HEAD of a dev checkout, its branch, and whether tracked files differ from it. */
async function gitBuildInfo(
  checkout: string,
  git: NonNullable<BuildInfoInput['git']>,
): Promise<Pick<BuildInfo, 'commit' | 'branch' | 'dirty'> | undefined> {
  const commit = (await tryGit(git, checkout, ['rev-parse', 'HEAD']))?.trim();
  if (!commit || !COMMIT.test(commit)) return undefined;
  const branch = (await tryGit(git, checkout, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim();
  const status = await tryGit(git, checkout, ['status', '--porcelain', '--untracked-files=no']);
  return {
    commit,
    ...(branch && branch !== 'HEAD' ? { branch } : {}),
    ...(status !== undefined ? { dirty: status.trim().length > 0 } : {}),
  };
}

function moduleMtime(dir: string): number | undefined {
  try {
    return Math.round(statSync(dir).mtimeMs);
  } catch {
    return undefined;
  }
}

export async function resolveBuildInfo(input: BuildInfoInput): Promise<BuildInfo> {
  const mtimeMs = moduleMtime(input.moduleDir);
  const base = {
    buildId: input.buildId,
    pid: process.pid,
    ...(mtimeMs !== undefined ? { moduleMtimeMs: mtimeMs } : {}),
  };
  const pinned = input.env.MAVIS_BUILD_COMMIT?.trim();
  if (pinned && COMMIT.test(pinned)) return { ...base, commit: pinned, source: 'env' };
  const dirs = ancestors(input.moduleDir);
  const testBuild = readTestBuildInfo(dirs);
  if (testBuild) return { ...base, ...testBuild, source: 'test-build-info' };
  const checkout = dirs.find((dir) => existsSync(join(dir, '.git')));
  if (!checkout) return { ...base, source: 'unknown' };
  const fromGit = await gitBuildInfo(checkout, input.git ?? defaultGit);
  return fromGit ? { ...base, ...fromGit, source: 'git' } : { ...base, source: 'unknown' };
}
