import { createHmac, randomBytes } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { resolveMcodeToolsHostBinDir } from '../../infra/process/mcode-tools-host-bin.js';
import { CREDENTIAL_STATE_NAMES } from '../permission/index.js';
import type {
  SandboxAllowedAuthBrokerEndpoint,
  SandboxEffectivePolicy,
  SandboxPolicyPathRoot,
} from './backend/types.js';
import { SandboxError } from './sandbox-errors.js';
import {
  canonicalizeTargetVariants,
  collectAllowedBrokerRunRoots,
  validateAuthBrokerEndpointCandidate,
} from './backend/shared-path-utils.js';

const TEMP_MARKER = '.mcode-sandbox-owner.json';
const TEMP_MARKER_SCHEMA_VERSION = 1;
const INSTANCE_DIRECTORY_PATTERN = /^runtime-[a-f0-9]{32}$/;
const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1_000;
const TUI_BROKER_ENDPOINT_ENV = '__MAVIS_MCODE_TOOLS_BROKER_ENDPOINT';
const TUI_BROKER_CAPABILITY_ENV = '__MAVIS_MCODE_TOOLS_BROKER_CAPABILITY_FILE';

export interface SandboxInvocationContextInput {
  readonly workspaceRoot: string;
  /** Additional Project folders exposed with the same scope as `workspaceRoot`. */
  readonly workspaceRoots?: readonly string[];
  readonly cwd: string;
  readonly sessionTempDir: string;
  readonly runtimeTempInstanceDir: string;
  readonly sandboxTempRoot: string;
  readonly policy: SandboxEffectivePolicy;
  /** Host runtime data directory (`<activeDataDir>`), used to shield `auth/` and `run/`. */
  readonly dataDir?: string;
}

export interface ResolvedSandboxInvocationContext {
  readonly workspaceRealPath: string;
  readonly cwdRealPath: string;
  readonly gitDirRealPath?: string;
  readonly commonDirRealPath?: string;
  readonly sessionTempRealPath: string;
  readonly sandboxTempDir: string;
  readonly filesystem: {
    readonly allowRead: readonly string[];
    readonly allowWrite: readonly string[];
    readonly unlinkAllowOnly: readonly string[];
    readonly denyRead: readonly string[];
    readonly denyWrite: readonly string[];
    readonly allowGitConfig?: boolean;
    readonly protectedUnixSocketRoots?: readonly string[];
    readonly protectedUnlinkLiterals?: readonly string[];
    readonly allowedAuthBrokerEndpoints?: readonly SandboxAllowedAuthBrokerEndpoint[];
  };
  readonly git: { readonly safeDirectories: readonly string[] };
}

function absoluteOrUndefined(candidate: string | undefined): string | undefined {
  return candidate && isAbsolute(candidate) ? candidate : undefined;
}

function collectRawHostCredentialAndSocketTargets(dataDir: string | undefined): {
  readonly credentialDenyReads: readonly string[];
  readonly hostConfigDenyWrites: readonly string[];
  readonly socketRoots: readonly string[];
} {
  const home = absoluteOrUndefined(homedir());
  const dataDirs = dedupe([
    absoluteOrUndefined(dataDir),
    absoluteOrUndefined(process.env.MINIMAX_DATA_DIR),
    home ? join(home, '.minimax') : undefined,
  ]);
  const browserHomes = dedupe([
    absoluteOrUndefined(process.env.MCODE_BROWSER_HOME),
    home ? join(home, '.local', 'share', 'mcode-browser') : undefined,
  ]);

  const credentialDenyReads: string[] = [];
  const hostConfigDenyWrites: string[] = [];
  const socketRoots: string[] = [];

  for (const dir of dataDirs) {
    for (const sub of CREDENTIAL_STATE_NAMES) {
      credentialDenyReads.push(join(dir, sub));
    }
    const runPath = join(dir, 'run');
    credentialDenyReads.push(runPath);
    socketRoots.push(runPath);
    for (const cfgName of ['permission.json', 'hooks.json', 'mcp.json']) {
      hostConfigDenyWrites.push(join(dir, cfgName));
    }
  }
  for (const bHome of browserHomes) {
    credentialDenyReads.push(bHome);
    socketRoots.push(bHome);
  }
  return { credentialDenyReads, hostConfigDenyWrites, socketRoots };
}

/**
 * Canonicalizes each host protection target before testing containment against
 * `realpath`-resolved `workspaceRoots`. A target is exempted only when one of
 * its canonical variants is equal to or an ancestor of a workspace root
 * (e.g. a workspace nested under a symlinked `<dataDir>/auth/repo`); when a
 * workspace is an ancestor such as `$HOME`, host credential/socket/config
 * subdirectories remain protected.
 */
async function expandUnexemptedHostTargets(
  targets: readonly string[],
  workspaceRoots: readonly string[],
): Promise<string[]> {
  const expandedGroups = await Promise.all(targets.map((p) => canonicalizeTargetVariants(p)));
  const protectedVariants: string[] = [];
  for (const variants of expandedGroups) {
    const enclosesWorkspace = variants.some((variant) =>
      workspaceRoots.some((ws) => isSameOrWithinDirectory(ws, variant)),
    );
    if (!enclosesWorkspace) {
      protectedVariants.push(...variants);
    }
  }
  return dedupe(protectedVariants);
}

function isSameOrWithinDirectory(candidateChild: string, parentDir: string): boolean {
  const comparable = (p: string) => {
    const abs = resolve(p);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  };
  const child = comparable(candidateChild);
  const parent = comparable(parentDir);
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

async function inspectWorkspaceDotGitProtections(
  ws: string,
  allowGitConfig: boolean,
): Promise<{ readonly denyWrites: readonly string[]; readonly unlinkLiterals: readonly string[] }> {
  const dotGit = join(ws, '.git');
  const denyWrites: string[] = [join(ws, '.mcp.json')];
  const unlinkLiterals: string[] = [];
  try {
    const st = await lstat(dotGit);
    if (st.isDirectory()) {
      // Only a real repository `.git/` directory is pinned against unlink; a linked
      // worktree `.git` gitfile must remain removable by `git worktree remove`
      // (trailing regex rules still deny creating or modifying any `.git/hooks/*`).
      unlinkLiterals.push(dotGit);
      const hooksDir = join(dotGit, 'hooks');
      denyWrites.push(hooksDir);
      unlinkLiterals.push(hooksDir);
      if (!allowGitConfig) denyWrites.push(join(dotGit, 'config'));
    }
  } catch {
    if (!allowGitConfig) denyWrites.push(join(dotGit, 'config'));
  }
  return { denyWrites, unlinkLiterals };
}

function isLinkedWorktreeAdminDir(metaDir: string, commonDirSet: ReadonlySet<string>): boolean {
  if (commonDirSet.has(metaDir)) return false;
  return [...commonDirSet].some((commonDir) =>
    isSameOrWithinDirectory(metaDir, join(commonDir, 'worktrees')),
  );
}

function unquotePosixSingleQuoted(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith("'") || !trimmed.endsWith("'")) return undefined;
  return trimmed.slice(1, -1).replaceAll("'\\''", "'");
}

/**
 * Parses the POSIX `export MCODE_AUTH_BROKER_*` lines emitted by
 * `renderPosixLauncher` (`packages/mcode-tools-host/src/resource.ts`).
 * Kept dependency-free so `@mavis/local-runtime-v2` does not pull desktop-only
 * host packages into cloud-compute-runtime Docker contexts; format mismatch fails closed.
 */
function parseLauncherBrokerCoordinates(
  contents: string,
): SandboxAllowedAuthBrokerEndpoint | undefined {
  let socketPath: string | undefined;
  let capabilityFile: string | undefined;
  for (const line of contents.split(/\r?\n/u)) {
    if (line.startsWith('export MCODE_AUTH_BROKER_ENDPOINT=')) {
      socketPath = unquotePosixSingleQuoted(
        line.slice('export MCODE_AUTH_BROKER_ENDPOINT='.length),
      );
    } else if (line.startsWith('export MCODE_AUTH_BROKER_CAPABILITY_FILE=')) {
      capabilityFile = unquotePosixSingleQuoted(
        line.slice('export MCODE_AUTH_BROKER_CAPABILITY_FILE='.length),
      );
    }
  }
  return socketPath && capabilityFile ? { socketPath, capabilityFile } : undefined;
}

function selectActiveLauncherDir(
  absDataDir: string | undefined,
  hasTuiBrokerEnv: boolean,
): string | undefined {
  if (!absDataDir) return undefined;
  const hostBinDir = resolveMcodeToolsHostBinDir(absDataDir, process.env);
  if (hostBinDir) return hostBinDir;
  return hasTuiBrokerEnv ? undefined : join(absDataDir, 'bin');
}

async function readLauncherCandidate(
  launcherPath: string,
): Promise<SandboxAllowedAuthBrokerEndpoint | undefined> {
  try {
    const st = await lstat(launcherPath);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    return parseLauncherBrokerCoordinates(await readFile(launcherPath, 'utf8'));
  } catch {
    return undefined;
  }
}

async function collectRawBrokerCandidates(
  dataDir: string | undefined,
): Promise<SandboxAllowedAuthBrokerEndpoint[]> {
  const candidates: SandboxAllowedAuthBrokerEndpoint[] = [];
  const tuiEndpoint = process.env[TUI_BROKER_ENDPOINT_ENV]?.trim();
  const tuiCapability = process.env[TUI_BROKER_CAPABILITY_ENV]?.trim();
  if (tuiEndpoint && tuiCapability) {
    candidates.push({ socketPath: tuiEndpoint, capabilityFile: tuiCapability });
  }
  const launcherDir = selectActiveLauncherDir(absoluteOrUndefined(dataDir), Boolean(tuiEndpoint));
  if (!launcherDir) return candidates;
  const parsedList = await Promise.all(
    (['mcode-tools-cn', 'mcode-tools-global'] as const).map((name) =>
      readLauncherCandidate(join(launcherDir, name)),
    ),
  );
  for (const parsed of parsedList) {
    if (parsed) candidates.push(parsed);
  }
  return candidates;
}

async function resolveActiveMcodeToolsBrokerEndpoints(
  dataDir: string | undefined,
): Promise<readonly SandboxAllowedAuthBrokerEndpoint[]> {
  if (process.platform === 'win32') return [];
  const expandedRunRoots = await collectAllowedBrokerRunRoots([
    dataDir,
    process.env.MINIMAX_DATA_DIR,
  ]);
  if (expandedRunRoots.size === 0) return [];
  const candidates = await collectRawBrokerCandidates(dataDir);
  const seen = new Set<string>();
  const validated: SandboxAllowedAuthBrokerEndpoint[] = [];
  for (const cand of candidates) {
    const ok = await validateAuthBrokerEndpointCandidate(cand, expandedRunRoots);
    if (!ok) continue;
    const key = `${ok.socketPath}\0${ok.capabilityFile}`;
    if (!seen.has(key)) {
      seen.add(key);
      validated.push(ok);
    }
  }
  return validated;
}

async function resolveMandatoryHostProtections(input: {
  readonly dataDir?: string;
  readonly workspaceRoots: readonly string[];
  readonly gitDirs: readonly string[];
  readonly commonDirs: readonly string[];
  readonly allowGitConfig: boolean;
}): Promise<{
  readonly denyRead: readonly string[];
  readonly denyWrite: readonly string[];
  readonly protectedUnixSocketRoots: readonly string[];
  readonly protectedUnlinkLiterals: readonly string[];
  readonly allowedAuthBrokerEndpoints: readonly SandboxAllowedAuthBrokerEndpoint[];
}> {
  const expandAll = async (items: readonly string[]) =>
    dedupe((await Promise.all(items.map((p) => canonicalizeTargetVariants(p)))).flat());

  const hostTargets = collectRawHostCredentialAndSocketTargets(input.dataDir);
  const [
    wsProtections,
    allowedAuthBrokerEndpoints,
    mandatoryDenyRead,
    hostConfigDenyWrite,
    protectedUnixSocketRoots,
  ] = await Promise.all([
    Promise.all(
      input.workspaceRoots.map((ws) => inspectWorkspaceDotGitProtections(ws, input.allowGitConfig)),
    ),
    resolveActiveMcodeToolsBrokerEndpoints(input.dataDir),
    expandUnexemptedHostTargets(hostTargets.credentialDenyReads, input.workspaceRoots),
    expandUnexemptedHostTargets(hostTargets.hostConfigDenyWrites, input.workspaceRoots),
    expandUnexemptedHostTargets(hostTargets.socketRoots, input.workspaceRoots),
  ]);
  const rawRepoDenyWrites = wsProtections.flatMap((entry) => entry.denyWrites);
  const rawUnlinkLiterals = wsProtections.flatMap((entry) => entry.unlinkLiterals);

  const commonDirSet = new Set(input.commonDirs);
  for (const metaDir of dedupe([...input.gitDirs, ...input.commonDirs])) {
    if (isLinkedWorktreeAdminDir(metaDir, commonDirSet)) {
      // Per-worktree `<commonDir>/worktrees/<name>` metadata must remain removable
      // when `git worktree remove` cleans up a linked worktree; shared hooks live
      // under `commonDir/hooks` and remain protected below.
      if (!input.allowGitConfig) {
        rawRepoDenyWrites.push(join(metaDir, 'config'), join(metaDir, 'config.worktree'));
      }
      continue;
    }
    const hooksDir = join(metaDir, 'hooks');
    rawUnlinkLiterals.push(metaDir, hooksDir);
    rawRepoDenyWrites.push(hooksDir);
    if (!input.allowGitConfig) rawRepoDenyWrites.push(join(metaDir, 'config'));
  }

  return {
    denyRead: mandatoryDenyRead,
    denyWrite: dedupe([
      ...mandatoryDenyRead,
      ...hostConfigDenyWrite,
      ...(await expandAll(rawRepoDenyWrites)),
    ]),
    protectedUnixSocketRoots,
    protectedUnlinkLiterals: await expandAll(rawUnlinkLiterals),
    allowedAuthBrokerEndpoints,
  };
}

export async function resolveSandboxInvocationContext(
  input: SandboxInvocationContextInput,
): Promise<ResolvedSandboxInvocationContext> {
  const workspaceRealPath = await existingDirectory(input.workspaceRoot, 'workspaceRoot');
  const additionalRoots = await existingAdditionalRoots(
    input.workspaceRoots,
    input.workspaceRoot,
    workspaceRealPath,
  );
  const workspaceRoots = [workspaceRealPath, ...additionalRoots];
  const cwdRealPath = await existingDirectory(input.cwd, 'cwd');

  const sandboxTempRootRealPath = await existingDirectory(input.sandboxTempRoot, 'sandboxTempRoot');
  const runtimeTempInstanceRealPath = await existingDirectory(
    input.runtimeTempInstanceDir,
    'runtimeTempInstanceDir',
  );
  assertDirectChild(runtimeTempInstanceRealPath, sandboxTempRootRealPath, 'runtimeTempInstanceDir');
  const sessionTempRealPath = await existingDirectory(input.sessionTempDir, 'sessionTempDir');
  assertDirectChild(sessionTempRealPath, runtimeTempInstanceRealPath, 'sessionTempDir');

  const git = await resolveGitMetadata(workspaceRealPath);
  const linked = await linkedGitMetadataForRoots(workspaceRealPath, additionalRoots, cwdRealPath);
  const allGitDirs = dedupe([
    ...(git.gitDirRealPath ? [git.gitDirRealPath] : []),
    ...linked.gitDirs,
  ]);
  const allCommonDirs = dedupe([
    ...(git.commonDirRealPath ? [git.commonDirRealPath] : []),
    ...linked.commonDirs,
  ]);
  const allowGitConfig =
    input.policy.filesystem.allowGitConfig ?? input.policy.filesystem.mode !== 'read_only';
  const mandatory = await resolveMandatoryHostProtections({
    dataDir: input.dataDir,
    workspaceRoots,
    gitDirs: allGitDirs,
    commonDirs: allCommonDirs,
    allowGitConfig,
  });
  const surface = dedupe([
    ...workspaceRoots,
    git.gitDirRealPath,
    git.commonDirRealPath,
    ...linked.gitDirs,
    ...linked.commonDirs,
    sessionTempRealPath,
  ]);
  const scopePaths = (scopes: readonly SandboxPolicyPathRoot[]) =>
    dedupe(
      scopes.flatMap((scope) => {
        switch (scope) {
          case 'workspace':
            return workspaceRoots;
          case 'git-dir':
            return allGitDirs;
          case 'common-dir':
            return allCommonDirs;
          case 'session-temp':
            return [sessionTempRealPath];
          case 'trash':
            return resolvePlatformTrashRoots();
          case 'host-root':
            return ['/'];
        }
        const unreachable: never = scope;
        return unreachable;
      }),
    );

  return {
    workspaceRealPath,
    cwdRealPath,
    ...(git.gitDirRealPath ? { gitDirRealPath: git.gitDirRealPath } : {}),
    ...(git.commonDirRealPath ? { commonDirRealPath: git.commonDirRealPath } : {}),
    sessionTempRealPath,
    sandboxTempDir: sessionTempRealPath,
    filesystem: {
      allowRead: surface,
      allowWrite: scopePaths(input.policy.filesystem.allowWrite),
      unlinkAllowOnly: scopePaths(input.policy.filesystem.unlinkAllowOnly),
      denyRead: dedupe([...input.policy.filesystem.denyRead, ...mandatory.denyRead]),
      denyWrite: dedupe([...input.policy.filesystem.denyWrite, ...mandatory.denyWrite]),
      allowGitConfig,
      protectedUnixSocketRoots: mandatory.protectedUnixSocketRoots,
      protectedUnlinkLiterals: mandatory.protectedUnlinkLiterals,
      ...(mandatory.allowedAuthBrokerEndpoints.length > 0
        ? { allowedAuthBrokerEndpoints: mandatory.allowedAuthBrokerEndpoints }
        : {}),
    },
    git: {
      safeDirectories: dedupe([
        ...workspaceRoots,
        ...allGitDirs,
        ...allCommonDirs,
        ...linked.worktreeRoots,
      ]),
    },
  };
}

/**
 * Additional folders are best-effort: one removed while the Turn runs is
 * skipped so the primary workspace keeps working; invalid input still fails.
 *
 * A folder that sits inside or contains the primary workspace or another
 * folder is skipped, both by its stored path and by its real path. Otherwise
 * the agent could replace a nested folder with a symlink from inside its
 * writable parent and have the next Turn grant the link target.
 */
async function existingAdditionalRoots(
  roots: readonly string[] | undefined,
  workspaceRoot: string,
  workspaceRealPath: string,
): Promise<string[]> {
  const accepted: string[] = [workspaceRoot, workspaceRealPath];
  const resolved: string[] = [workspaceRealPath];
  const result: string[] = [];
  for (const root of roots ?? []) {
    assertValidAdditionalRoot(root);
    if (accepted.some((other) => pathsOverlap(root, other))) continue;
    try {
      const canonical = await realpath(root);
      if (!(await stat(canonical)).isDirectory()) continue;
      if (resolved.some((other) => pathsOverlap(canonical, other))) continue;
      accepted.push(root);
      resolved.push(canonical);
      result.push(canonical);
    } catch {
      // Missing or unreadable folder: not exposed for this invocation.
    }
  }
  return result;
}

function assertValidAdditionalRoot(root: string): void {
  if (!isAbsolute(root) || root.includes('\0') || root.includes('\n') || root.includes('\r')) {
    throw workspaceError(`Invalid workspaceRoots: ${root}`, 'workspaceRoots');
  }
}

/** Same path, or one path is an ancestor of the other. */
function pathsOverlap(left: string, right: string): boolean {
  return isSameOrWithinDirectory(left, right) || isSameOrWithinDirectory(right, left);
}

/** Git metadata of every additional root joins the linked set of the primary workspace. */
async function linkedGitMetadataForRoots(
  workspaceRealPath: string,
  additionalRoots: readonly string[],
  cwdRealPath: string,
): Promise<Awaited<ReturnType<typeof discoverLinkedGitMetadata>>> {
  const primary = await discoverLinkedGitMetadata(workspaceRealPath, cwdRealPath);
  if (additionalRoots.length === 0) return primary;
  // An additional folder's own gitfile goes through the same `.git`-segment
  // constraint as nested worktrees: the folder is user-chosen but its gitfile is
  // agent-writable, so it must not point the git scopes at an arbitrary directory.
  // Broken or offline metadata only skips that folder.
  const own = await Promise.all(
    additionalRoots.map(async (root): Promise<ResolvedGitMetadata> => {
      const resolved = await resolveLinkedGitMetadataAt(root, root);
      return {
        ...(resolved?.gitDir ? { gitDirRealPath: resolved.gitDir } : {}),
        ...(resolved?.commonDir ? { commonDirRealPath: resolved.commonDir } : {}),
      };
    }),
  );
  const linked = await Promise.all(
    additionalRoots.map((root) => discoverLinkedGitMetadata(root, cwdRealPath)),
  );
  const present = (values: readonly (string | undefined)[]) =>
    values.filter((value): value is string => value !== undefined);
  return {
    ...primary,
    gitDirs: dedupe([
      ...primary.gitDirs,
      ...present(own.map((metadata) => metadata.gitDirRealPath)),
      ...linked.flatMap((metadata) => metadata.gitDirs),
    ]),
    commonDirs: dedupe([
      ...primary.commonDirs,
      ...present(own.map((metadata) => metadata.commonDirRealPath)),
      ...linked.flatMap((metadata) => metadata.commonDirs),
    ]),
    worktreeRoots: dedupe([...primary.worktreeRoots, ...linked.flatMap((m) => m.worktreeRoots)]),
  };
}

interface ResolvedGitMetadata {
  readonly gitDirRealPath?: string;
  readonly commonDirRealPath?: string;
}

/**
 * Platform recoverable-delete destinations, mirroring the `mavis-trash` script
 * exactly (see `packages/local-runtime-v2/src/infra/process/trash-script.ts`):
 * macOS moves into `~/.Trash`, POSIX/XDG into `$XDG_DATA_HOME/Trash` with
 * `$HOME/.local/share` as the spec default.
 *
 * Resolved lexically rather than through `realpath`: on Linux the directory is
 * created lazily by the script, so requiring it to exist up front would fail an
 * otherwise valid invocation.
 */
function resolvePlatformTrashRoots(): readonly string[] {
  const home = homedir();
  if (!home || !isAbsolute(home)) return [];
  if (process.platform === 'darwin') return [join(home, '.Trash')];
  const xdgDataHome = process.env.XDG_DATA_HOME;
  const dataHome =
    xdgDataHome && isAbsolute(xdgDataHome) ? xdgDataHome : join(home, '.local', 'share');
  return [join(dataHome, 'Trash')];
}

async function resolveGitMetadata(workspaceRealPath: string): Promise<ResolvedGitMetadata> {
  const gitDirCandidate = await resolveGitDirCandidate(workspaceRealPath);
  if (!gitDirCandidate) return {};
  const gitDirRealPath = await existingDirectory(gitDirCandidate, 'gitDir');
  const commonDirRealPath = await resolveCommonGitDir(gitDirRealPath);
  return {
    gitDirRealPath,
    ...(commonDirRealPath ? { commonDirRealPath } : {}),
  };
}

async function resolveGitDirCandidate(workspaceRealPath: string): Promise<string | undefined> {
  const dotGit = join(workspaceRealPath, '.git');
  let dotGitStat;
  try {
    dotGitStat = await stat(dotGit);
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return undefined;
    throw workspaceError(`Unable to inspect workspace Git metadata: ${dotGit}`, 'gitDir');
  }

  if (dotGitStat.isDirectory()) {
    return dotGit;
  }
  if (dotGitStat.isFile()) {
    const gitFile = await readSingleLine(dotGit, 'gitfile');
    const match = /^gitdir: (.+)$/.exec(gitFile);
    if (!match?.[1]) throw workspaceError(`Invalid workspace gitfile: ${dotGit}`, 'gitDir');
    return isAbsolute(match[1]) ? match[1] : resolve(workspaceRealPath, match[1]);
  }
  throw workspaceError(`Workspace .git is neither a directory nor a gitfile: ${dotGit}`, 'gitDir');
}

async function resolveCommonGitDir(gitDirRealPath: string): Promise<string | undefined> {
  const commonDirFile = join(gitDirRealPath, 'commondir');
  try {
    await access(commonDirFile, constants.F_OK);
    const commonDirValue = await readSingleLine(commonDirFile, 'commondir');
    const candidate = isAbsolute(commonDirValue)
      ? commonDirValue
      : resolve(gitDirRealPath, commonDirValue);
    return await existingDirectory(candidate, 'commonDir');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return undefined;
    throw error;
  }
}

const LINKED_GIT_DISCOVERY_MAX_DEPTH = 6;
const LINKED_GIT_DISCOVERY_MAX_DIRECTORIES = 2048;
const LINKED_GIT_DISCOVERY_SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

interface DiscoveredLinkedGitMetadata {
  /** External (outside-workspace) gitdirs of linked worktrees found in the workspace. */
  readonly gitDirs: readonly string[];
  /** External commondirs those gitdirs point at (the main repository's `.git`). */
  readonly commonDirs: readonly string[];
  /** Worktree roots whose metadata resolved, for git `safe.directory` injection. */
  readonly worktreeRoots: readonly string[];
}

/**
 * Find linked worktrees nested inside the workspace (gitfile-style `.git`
 * entries) and resolve their external git metadata, so the `git-dir` /
 * `common-dir` scopes and the read surface cover them the same way they cover
 * the workspace root repository. Without this, a worktree checked out under
 * the workspace fails every index/ref lock-rename-unlink sequence in
 * `workspace_write` and `delete_guard` because its real metadata lives
 * outside every allowed root.
 *
 * Deliberately best-effort and bounded: a breadth-first scan (shallow
 * worktrees win) with hard depth and directory-count caps, never following
 * symlinks and never descending into `.git` or `node_modules`. Any error on a
 * candidate skips only that candidate — discovery must never fail-close the
 * whole bash invocation the way the workspace-root resolution legitimately
 * does. Resolved paths are only admitted when every metadata directory keeps
 * a `.git` path segment (covers `repo.git` bare naming), which caps how far a
 * crafted gitfile can widen the surface; results inside the workspace are
 * dropped because the workspace scope already covers them.
 *
 * The cwd is treated as one extra candidate when it differs from the
 * workspace root, covering invocations whose cwd is a worktree that the
 * bounded scan did not reach.
 */
async function discoverLinkedGitMetadata(
  workspaceRealPath: string,
  cwdRealPath: string,
): Promise<DiscoveredLinkedGitMetadata> {
  const candidates = await scanForGitfileWorktrees(workspaceRealPath);
  if (cwdRealPath !== workspaceRealPath && !candidates.includes(cwdRealPath)) {
    candidates.push(cwdRealPath);
  }

  const gitDirs: (string | undefined)[] = [];
  const commonDirs: (string | undefined)[] = [];
  const worktreeRoots: (string | undefined)[] = [];
  for (const worktreeRoot of candidates) {
    const resolved = await resolveLinkedGitMetadataAt(worktreeRoot, workspaceRealPath);
    if (!resolved) continue;
    gitDirs.push(resolved.gitDir);
    commonDirs.push(resolved.commonDir);
    worktreeRoots.push(worktreeRoot);
  }
  return {
    gitDirs: dedupe(gitDirs),
    commonDirs: dedupe(commonDirs),
    worktreeRoots: dedupe(worktreeRoots),
  };
}

/** Bounded breadth-first scan for directories that carry a `.git` gitfile. */
async function scanForGitfileWorktrees(workspaceRealPath: string): Promise<string[]> {
  const candidates: string[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: workspaceRealPath, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < LINKED_GIT_DISCOVERY_MAX_DIRECTORIES) {
    const next = queue.shift();
    if (!next) break;
    visited += 1;
    let entries;
    try {
      entries = await readdir(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git' && entry.isFile()) {
        candidates.push(next.dir);
      } else if (shouldDescendIntoDirectory(entry, next.depth)) {
        queue.push({ dir: join(next.dir, entry.name), depth: next.depth + 1 });
      }
    }
  }
  return candidates;
}

function shouldDescendIntoDirectory(entry: Dirent, depth: number): boolean {
  return (
    entry.isDirectory() &&
    !LINKED_GIT_DISCOVERY_SKIPPED_DIRECTORIES.has(entry.name) &&
    depth < LINKED_GIT_DISCOVERY_MAX_DEPTH
  );
}

async function resolveLinkedGitMetadataAt(
  worktreeRoot: string,
  workspaceRealPath: string,
): Promise<{ gitDir?: string; commonDir?: string } | undefined> {
  try {
    const resolved = await resolveGitfileMetadata(worktreeRoot);
    if (!resolved) return undefined;
    const external = (path: string | undefined) =>
      path && !isInsideWorkspace(path, workspaceRealPath) ? path : undefined;
    const externalGitDir = external(resolved.gitDir);
    const externalCommonDir = external(resolved.commonDir);
    if (!externalGitDir && !externalCommonDir) return undefined;
    return {
      ...(externalGitDir ? { gitDir: externalGitDir } : {}),
      ...(externalCommonDir ? { commonDir: externalCommonDir } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Parse a worktree gitfile into `.git`-segment-constrained metadata directories. */
async function resolveGitfileMetadata(
  worktreeRoot: string,
): Promise<{ gitDir: string; commonDir?: string } | undefined> {
  const dotGit = join(worktreeRoot, '.git');
  if (!(await stat(dotGit)).isFile()) return undefined;
  const gitFile = await readSingleLine(dotGit, 'gitfile');
  const match = /^gitdir: (.+)$/.exec(gitFile);
  if (!match?.[1]) return undefined;
  const candidate = isAbsolute(match[1]) ? match[1] : resolve(worktreeRoot, match[1]);
  const gitDir = await existingDirectory(candidate, 'gitDir');
  if (!hasGitPathSegment(gitDir)) return undefined;
  const commonDir = await resolveCommonGitDir(gitDir);
  if (commonDir && !hasGitPathSegment(commonDir)) return undefined;
  return { gitDir, ...(commonDir ? { commonDir } : {}) };
}

function hasGitPathSegment(path: string): boolean {
  return path.split(sep).some((segment) => segment.endsWith('.git'));
}

function isInsideWorkspace(path: string, workspaceRealPath: string): boolean {
  return path === workspaceRealPath || path.startsWith(workspaceRealPath + sep);
}

async function readSingleLine(path: string, kind: string): Promise<string> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch {
    throw workspaceError(`Unable to read ${kind}: ${path}`, kind);
  }
  if (content.includes('\0')) throw workspaceError(`Invalid ${kind}: ${path}`, kind);
  let value = content;
  if (value.endsWith('\r\n')) value = value.slice(0, -2);
  else if (value.endsWith('\n')) value = value.slice(0, -1);
  if (!value || value.includes('\n') || value.includes('\r')) {
    throw workspaceError(`Invalid ${kind}: ${path}`, kind);
  }
  return value;
}

async function existingDirectory(path: string, field: string): Promise<string> {
  if (!isAbsolute(path) || path.includes('\0') || path.includes('\n') || path.includes('\r')) {
    throw workspaceError(`Invalid ${field}: ${path}`, field);
  }
  try {
    const canonical = await realpath(path);
    if (!(await stat(canonical)).isDirectory()) {
      throw workspaceError(`${field} is not a directory: ${canonical}`, field);
    }
    return canonical;
  } catch (error) {
    if (error instanceof SandboxError) throw error;
    throw workspaceError(`Unable to resolve ${field}: ${path}`, field);
  }
}

function assertDirectChild(candidate: string, parent: string, field: string): void {
  if (dirname(candidate) !== parent) {
    throw workspaceError(
      `${field} is outside its owner root: ${candidate} not in ${parent}`,
      field,
    );
  }
}

function dedupe(values: readonly (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

/**
 * Always name the offending path. A bare `Invalid commondir` cannot be acted
 * on: the reader cannot tell whether the bad path is their repository's
 * `commondir` file or the resolver's own temp directory.
 */
function workspaceError(message: string, fieldPath?: string): SandboxError {
  return new SandboxError('SANDBOX_WORKSPACE_INVALID', 'invocation', message, fieldPath);
}

/** True when `error` is a Node system error carrying `code`. */
export function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export interface SandboxSessionTempManagerOptions {
  readonly totalRoot?: string;
  readonly now?: () => number;
  readonly pidIsAlive?: (pid: number) => boolean;
  readonly orphanGraceMs?: number;
}

export class SandboxSessionTempManager {
  readonly #instanceId = randomBytes(16).toString('hex');
  readonly #sessionKey = randomBytes(32);
  readonly #now: () => number;
  readonly #pidIsAlive: (pid: number) => boolean;
  readonly #orphanGraceMs: number;
  readonly #requestedRoot: string;
  #totalRootRealPath?: string;
  #instanceRealPath?: string;

  constructor(options: SandboxSessionTempManagerOptions = {}) {
    this.#requestedRoot = options.totalRoot ?? join(tmpdir(), 'mcode-sandbox');
    this.#now = options.now ?? Date.now;
    this.#pidIsAlive = options.pidIsAlive ?? defaultPidIsAlive;
    this.#orphanGraceMs = options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
  }

  get totalRoot(): string {
    if (!this.#totalRootRealPath) throw new Error('Sandbox temp manager is not initialized');
    return this.#totalRootRealPath;
  }

  get instanceDir(): string {
    if (!this.#instanceRealPath) throw new Error('Sandbox temp manager is not initialized');
    return this.#instanceRealPath;
  }

  async initialize(): Promise<void> {
    if (this.#instanceRealPath) return;
    if (!isAbsolute(this.#requestedRoot)) {
      throw workspaceError(`Invalid sandbox temp root: ${this.#requestedRoot}`, 'sandboxTempRoot');
    }
    await mkdir(this.#requestedRoot, { recursive: true, mode: 0o700 });
    await chmod(this.#requestedRoot, 0o700);
    const root = await realpath(this.#requestedRoot);
    await this.#cleanupOrphans(root);
    const instance = join(root, `runtime-${this.#instanceId}`);
    await mkdir(instance, { mode: 0o700 });
    try {
      await writeFile(
        join(instance, TEMP_MARKER),
        `${JSON.stringify({
          schemaVersion: TEMP_MARKER_SCHEMA_VERSION,
          pid: process.pid,
          instanceId: this.#instanceId,
          createdAt: this.#now(),
        })}\n`,
        { mode: 0o600, flag: 'wx' },
      );
      const instanceRealPath = await realpath(instance);
      assertDirectChild(instanceRealPath, root, 'runtime temp instance');
      this.#totalRootRealPath = root;
      this.#instanceRealPath = instanceRealPath;
    } catch (error) {
      // mkdir is not recursive, so this call is the one that created the
      // directory. Leaving it behind would make every later initialize() fail
      // with EEXIST, so one transient failure (ENOSPC, EIO) would disable the
      // temp directory for the rest of the process even after the disk
      // recovers; with no owner marker inside, the orphan sweep a later
      // initialize() runs never removes it either. Removing it can only ever
      // remove what this call created.
      try {
        await removeValidatedInstanceDirectory(instance, root);
      } catch {
        // A failed removal must not hide the original error.
      }
      throw error;
    }
  }

  async sessionDir(sessionId: string): Promise<string> {
    if (!sessionId || sessionId.includes('\0')) throw workspaceError('Invalid session identity');
    const instance = this.instanceDir;
    const hash = createHmac('sha256', this.#sessionKey)
      .update(sessionId)
      .digest('hex')
      .slice(0, 32);
    const target = join(instance, `session-${hash}`);
    await mkdir(target, { recursive: true, mode: 0o700 });
    await chmod(target, 0o700);
    const canonical = await realpath(target);
    assertDirectChild(canonical, instance, 'session temp');
    return canonical;
  }

  async close(): Promise<void> {
    const instance = this.#instanceRealPath;
    const root = this.#totalRootRealPath;
    this.#instanceRealPath = undefined;
    if (!instance || !root) return;
    await removeValidatedInstanceDirectory(instance, root);
  }

  async #cleanupOrphans(root: string): Promise<void> {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!INSTANCE_DIRECTORY_PATTERN.test(entry.name) || !entry.isDirectory()) continue;
      const candidate = join(root, entry.name);
      const orphan = await this.#expiredOrphan(candidate, entry.name, root);
      if (orphan) await removeValidatedInstanceDirectory(orphan, root);
    }
  }

  async #expiredOrphan(
    candidate: string,
    entryName: string,
    root: string,
  ): Promise<string | undefined> {
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    const canonical = await realpath(candidate);
    if (dirname(canonical) !== root) return undefined;
    const marker = await readOwnerMarker(join(canonical, TEMP_MARKER));
    if (!marker || marker.instanceId !== entryName.slice('runtime-'.length)) return undefined;
    if (this.#pidIsAlive(marker.pid)) return undefined;
    if (this.#now() - marker.createdAt < this.#orphanGraceMs) return undefined;
    return canonical;
  }
}

interface TempOwnerMarker {
  readonly schemaVersion: number;
  readonly pid: number;
  readonly instanceId: string;
  readonly createdAt: number;
}

async function readOwnerMarker(path: string): Promise<TempOwnerMarker | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as Partial<TempOwnerMarker>;
    if (
      value.schemaVersion !== TEMP_MARKER_SCHEMA_VERSION ||
      !Number.isSafeInteger(value.pid) ||
      typeof value.instanceId !== 'string' ||
      !/^[a-f0-9]{32}$/.test(value.instanceId) ||
      !Number.isSafeInteger(value.createdAt)
    ) {
      return undefined;
    }
    return value as TempOwnerMarker;
  } catch {
    return undefined;
  }
}

async function removeValidatedInstanceDirectory(candidate: string, root: string): Promise<void> {
  if (
    !isAbsolute(candidate) ||
    dirname(candidate) !== root ||
    !INSTANCE_DIRECTORY_PATTERN.test(candidate.slice(root.length + 1))
  ) {
    throw workspaceError(
      `Refusing unsafe sandbox temp cleanup: ${candidate} is not a direct instance dir of ${root}`,
      'sandboxTempInstance',
    );
  }
  const info = await lstat(candidate);
  if (info.isSymbolicLink() || !info.isDirectory() || (await realpath(candidate)) !== candidate) {
    throw workspaceError(
      `Refusing unsafe sandbox temp cleanup: ${candidate} is a symlink or not a real directory`,
      'sandboxTempInstance',
    );
  }
  await rm(candidate, { recursive: true, force: false });
}

function defaultPidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isNodeError(error, 'ESRCH');
  }
}
