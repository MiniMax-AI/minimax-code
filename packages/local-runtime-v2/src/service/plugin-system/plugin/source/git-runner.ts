import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';

import {
  namesUserProxy,
  proxyEnvironment,
  readSystemProxy,
  type SystemProxy,
} from '../../../../infra/network/system-proxy.js';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const PROXY_CACHE_ACTIVE_MS = 15_000;
const PROXY_CACHE_EMPTY_MS = 2_000;

/**
 * Stable failure classes. Callers translate them to their own user-visible
 * codes (`PLUGIN_MARKETPLACE_*`, `GIT_REPOSITORY_*`).
 */
export type GitFailureCategory =
  | 'UNREACHABLE'
  | 'AUTH_REQUIRED'
  | 'REF_NOT_FOUND'
  | 'REPO_EMPTY'
  | 'PATH_NOT_FOUND'
  | 'TIMEOUT'
  | 'GIT_UNAVAILABLE';

export class GitCommandError extends Error {
  constructor(
    readonly category: GitFailureCategory,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'GitCommandError';
  }
}

export interface RunGitOptions {
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Written to stdin, e.g. for `cat-file --batch-check`. */
  readonly input?: string;
  /** Remote repository URL when a subcommand fetches without naming the URL in `args`. */
  readonly targetUrl?: string;
}

export interface GitOutput {
  readonly stdout: string;
  readonly stderr: string;
}

// Ordered: the first matching class wins. Messages are stable because every
// command runs with LC_ALL=C.
const FAILURE_PATTERNS: readonly (readonly [GitFailureCategory, RegExp])[] = [
  ['REPO_EMPTY', /empty repository|remote HEAD refers to nonexistent ref/iu],
  [
    'AUTH_REQUIRED',
    /could not read (?:username|password)|terminal prompts disabled|authentication (?:failed|required)|permission denied \(|host key verification failed|returned error: 40[13]\b|access denied|invalid (?:username or password|credentials)/iu,
  ],
  [
    'REF_NOT_FOUND',
    /remote branch .+ not found|couldn't find remote ref|not our ref|unadvertised object|unknown revision|bad revision|invalid reference|did not match any|no such ref|reference is not a tree|not a valid object name/iu,
  ],
  ['PATH_NOT_FOUND', /does not exist in '|exists on disk, but not in/iu],
];

let cachedProxy: { value: SystemProxy; checkedAt: number } | undefined;
let resolvingProxy: Promise<SystemProxy> | undefined;
let systemProxyReader: () => Promise<SystemProxy> = () => readSystemProxy();

/** @internal Test seam for verifying system proxy propagation across partial-clone subcommands. */
export function setGitSystemProxyReaderForTest(reader?: () => Promise<SystemProxy>): void {
  systemProxyReader = reader ?? (() => readSystemProxy());
  cachedProxy = undefined;
  resolvingProxy = undefined;
}

async function cachedSystemProxy(): Promise<SystemProxy> {
  const now = Date.now();
  const ttl = cachedProxy?.value.url ? PROXY_CACHE_ACTIVE_MS : PROXY_CACHE_EMPTY_MS;
  if (cachedProxy && now - cachedProxy.checkedAt < ttl) return cachedProxy.value;
  resolvingProxy ??= (async () => {
    try {
      const value = await systemProxyReader();
      cachedProxy = { value, checkedAt: Date.now() };
      return value;
    } finally {
      resolvingProxy = undefined;
    }
  })();
  return resolvingProxy;
}

/**
 * The only way plugin code starts git. Every command is non-interactive:
 * a missing credential fails instead of prompting on a terminal, a GUI
 * credential manager, or an SSH passphrase dialog.
 *
 * System proxy resolution runs for every subcommand (backed by a short TTL
 * cache) so partial-clone follow-up commands (`sparse-checkout`, `checkout`)
 * that implicitly fetch missing blobs from the promisor remote share the same
 * proxy environment as `clone`.
 */
export async function runGit(
  args: readonly string[],
  options: RunGitOptions = {},
): Promise<GitOutput> {
  const subcommand = subcommandOf(args);
  const systemProxy = !namesUserProxy(process.env) ? await cachedSystemProxy() : undefined;
  const targetUrl = options.targetUrl ?? args.find((arg) => /^https?:\/\//iu.test(arg));
  const pending = execFileAsync('git', [...args], {
    cwd: options.cwd,
    env: gitCommandEnvironment(process.env, systemProxy, targetUrl),
    signal: options.signal,
    timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: MAX_OUTPUT_BYTES,
    encoding: 'utf8',
  });
  if (options.input !== undefined) pending.child?.stdin?.end(options.input);
  try {
    const { stdout, stderr } = await pending;
    return { stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    // Caller cancellation stays an abort; only git's own failures are classified.
    if (options.signal?.aborted) throw error;
    throw classifyGitFailure(subcommand, error, await isMissingDirectory(options.cwd));
  }
}

function withDotlessLocalBypass(
  base: NodeJS.ProcessEnv,
  systemProxy: SystemProxy | undefined,
  targetUrl: string | undefined,
): SystemProxy | undefined {
  if (!systemProxy || !targetUrl || namesUserProxy(base)) return systemProxy;
  if (!systemProxy.bypass.some((item) => item.trim().toLowerCase() === '<local>')) {
    return systemProxy;
  }
  try {
    const hostname = new URL(targetUrl).hostname;
    if (!hostname || hostname.includes('.') || hostname.includes(':')) return systemProxy;
    return { ...systemProxy, bypass: [...systemProxy.bypass, hostname] };
  } catch {
    return systemProxy;
  }
}

/**
 * The user's own git configuration (`url.<base>.insteadOf`, credential
 * helpers, `GIT_SSH_COMMAND`) is trusted and kept: it is how they reach their
 * hosts, and pinning transports here would break an https-to-ssh rewrite.
 * When the process environment carries no user proxy, macOS/Windows system
 * proxy settings are supplied so GUI-launched Desktop builds can reach GitHub.
 *
 * @internal Exported for focused environment tests.
 */
export function gitCommandEnvironment(
  base: NodeJS.ProcessEnv,
  systemProxy?: SystemProxy,
  targetUrl?: string,
): NodeJS.ProcessEnv {
  const effectiveProxy = withDotlessLocalBypass(base, systemProxy, targetUrl);
  const withProxy = effectiveProxy ? proxyEnvironment(base, effectiveProxy) : base;
  const env: NodeJS.ProcessEnv = {
    ...withProxy,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    // Empty, not unset: git then skips core.askPass and SSH_ASKPASS, so an
    // inherited GUI askpass program cannot open a credential dialog.
    GIT_ASKPASS: '',
    // Plugin packages never need LFS payloads; skipping avoids a second download path.
    GIT_LFS_SKIP_SMUDGE: '1',
    LC_ALL: 'C',
  };
  // libcurl ignores uppercase HTTP_PROXY for http:// targets (CVE-2016-5385); mirror lowercase.
  if (withProxy.HTTP_PROXY && !withProxy.http_proxy) env.http_proxy = withProxy.HTTP_PROXY;
  if (withProxy.HTTPS_PROXY && !withProxy.https_proxy) env.https_proxy = withProxy.HTTPS_PROXY;
  // Respect an explicit user SSH command (custom keys, jump hosts).
  if (!base.GIT_SSH_COMMAND && !base.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return env;
}

function classifyGitFailure(command: string, error: unknown, cwdMissing: boolean): GitCommandError {
  const details = isRecord(error) ? error : {};
  if (details.code === 'ENOENT') {
    // Node reports a missing working directory as ENOENT of the executable.
    return cwdMissing
      ? new GitCommandError('PATH_NOT_FOUND', 'git working directory is missing', { cause: error })
      : new GitCommandError('GIT_UNAVAILABLE', 'git executable was not found', { cause: error });
  }
  if (details.killed === true) {
    return new GitCommandError('TIMEOUT', `git ${command} timed out`, { cause: error });
  }
  const stderr = typeof details.stderr === 'string' ? details.stderr : '';
  const category = FAILURE_PATTERNS.find(([, pattern]) => pattern.test(stderr))?.[0];
  // The message never repeats stderr: it may contain repository paths.
  return new GitCommandError(category ?? 'UNREACHABLE', `git ${command} failed`, {
    cause: error,
  });
}

function subcommandOf(args: readonly string[]): string {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '-C' || arg === '-c') index += 1;
    else if (!arg.startsWith('-')) return arg;
  }
  return 'command';
}

async function isMissingDirectory(directory: string | undefined): Promise<boolean> {
  if (!directory) return false;
  try {
    return !(await stat(directory)).isDirectory();
  } catch {
    return true;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
