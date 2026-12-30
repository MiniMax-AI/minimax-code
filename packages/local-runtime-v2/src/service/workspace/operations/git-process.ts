import { realpath } from 'node:fs/promises';

import {
  addGitObservation,
  startGitCommandObservation,
  finishGitCommandObservation,
  type GitReadTrace,
} from '../git-read-observation.js';
import { execFile as execFileCallback, spawn, type ExecFileException } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify, TextDecoder } from 'node:util';

import { scheduleOffThreadWindowsProcessTreeKill } from '../../../infra/process/windows-trash-probe-worker.js';
import { WorkspaceGitCommandError } from '../contracts.js';

const execFile = promisify(execFileCallback);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const WINDOWS_TREE_KILL_GRACE_MS = 6_000;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const DIFF_GIT_PREFIX = Buffer.from('diff --git ');
const DIFF_CC_PREFIX = Buffer.from('diff --cc ');
const DIFF_COMBINED_PREFIX = Buffer.from('diff --combined ');

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  stdoutBytes?: Buffer;
}

export interface GitRunOptions {
  trace?: GitReadTrace;
  signal?: AbortSignal;
  timeoutMs?: number;
  input?: string;
  /** Extra Git environment applied after inherited GIT_* variables are stripped. */
  env?: Readonly<Record<string, string>>;
}

export interface GitStreamOptions {
  signal?: AbortSignal;
  onStdout: (chunk: string) => void;
  maxStderrBytes?: number;
}

function buildGitExecOptions(workspace: string, options: GitRunOptions) {
  return {
    cwd: resolve(workspace),
    encoding: 'buffer' as const,
    env: gitEnv(options.env),
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
    ...(options.timeoutMs !== undefined && options.timeoutMs > 0
      ? { timeout: options.timeoutMs }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

function isGitCommandTimeoutFailure(
  error: Pick<ExecFileException, 'killed' | 'code'>,
  timeoutMs: number | undefined,
): boolean {
  return Boolean(
    error.killed &&
    timeoutMs !== undefined &&
    timeoutMs > 0 &&
    error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  );
}

function formatGitFailureStderr(
  err: ExecFileException & { stderr?: string | Buffer },
  timedOut: boolean,
  timeoutMs: number | undefined,
): string {
  const rawStderr = bufferToString(err.stderr);
  if (!timedOut) return rawStderr || err.message;
  const timeoutMessage = `Git command timed out after ${timeoutMs}ms`;
  const trimmed = rawStderr.trim();
  return trimmed ? `${timeoutMessage}: ${trimmed}` : timeoutMessage;
}

function buildGitFailureResult(error: unknown, options: GitRunOptions): GitRunResult {
  const err = error as ExecFileException & { stdout?: string | Buffer; stderr?: string | Buffer };
  const timedOut = isGitCommandTimeoutFailure(err, options.timeoutMs);
  const stdoutBytes = Buffer.isBuffer(err.stdout) ? err.stdout : undefined;
  return {
    code: typeof err.code === 'number' ? err.code : 1,
    stdout: bufferToString(err.stdout),
    stderr: formatGitFailureStderr(err, timedOut, options.timeoutMs),
    ...(timedOut ? { timedOut: true } : {}),
    ...(stdoutBytes ? { stdoutBytes } : {}),
  };
}

export async function git(
  args: string[],
  workspace: string,
  options: GitRunOptions = {},
): Promise<GitRunResult> {
  if (options.signal?.aborted) throw abortError();
  const started = startGitCommandObservation(options.trace);
  try {
    if (
      process.platform === 'win32' &&
      args[0] === 'status' &&
      args.includes('--untracked-files=all') &&
      options.timeoutMs !== undefined &&
      options.timeoutMs > 0
    ) {
      return toGitRunSuccess(await runWindowsStatus(args, workspace, options, options.timeoutMs));
    }
    const pending = execFile('git', gitCommandArgs(args), buildGitExecOptions(workspace, options));
    if (options.input !== undefined) {
      // An early Git exit can close stdin before all revisions are written.
      // execFile's completion reports the process failure to the caller.
      pending.child.stdin?.on('error', () => {});
      pending.child.stdin?.end(options.input);
    }
    return toGitRunSuccess(await pending);
  } catch (error) {
    if (isAbortFailure(error, options.signal)) throw abortError();
    addGitObservation(options.trace, 'nonzero_exit_count');
    return buildGitFailureResult(error, options);
  } finally {
    finishGitCommandObservation(options.trace, args, started);
  }
}

// Git for Windows can start another git.exe behind the launcher. execFile's
// built-in timeout, abort and maxBuffer kill the launcher before its descendants
// can be identified. Keep it alive until the tree kill has been dispatched.
function runWindowsStatus(
  args: string[],
  workspace: string,
  options: GitRunOptions,
  timeoutMs: number,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn('git', gitCommandArgs(args), {
      cwd: resolve(workspace),
      env: gitEnv(options.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let failure: Error | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(fallback);
      options.signal?.removeEventListener('abort', onAbort);
      const output = { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
      if (failure || error || code !== 0) {
        const cause = failure ?? error ?? Object.assign(new Error('Git status failed'), { code });
        reject(Object.assign(cause, output));
      } else {
        resolveResult(output);
      }
    };
    const stop = (reason: Error) => {
      if (settled || failure) return;
      failure = reason;
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        scheduleOffThreadWindowsProcessTreeKill(child.pid);
      }
      // The worker allows taskkill five seconds. Bound the wait even if the
      // worker fails to start or a descendant holds an inherited pipe open.
      fallback = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      }, WINDOWS_TREE_KILL_GRACE_MS);
      fallback.unref();
    };
    const onAbort = () => stop(abortError());
    const timeout = setTimeout(
      () => stop(Object.assign(new Error('Git status timed out'), { killed: true })),
      timeoutMs,
    );
    timeout.unref();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const collect = (stream: typeof child.stdout, chunks: Buffer[]) => {
      let size = 0;
      stream.on('data', (chunk: Buffer) => {
        if (failure || settled) return;
        size += chunk.length;
        if (size > GIT_MAX_BUFFER) {
          stop(
            Object.assign(new Error('Git status maxBuffer exceeded'), {
              code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            }),
          );
          return;
        }
        chunks.push(chunk);
      });
      stream.on('error', stop);
    };
    // Resource exhaustion can leave both pipes unset before the asynchronous
    // spawn error. Always handle the process events, even without stdio.
    child.once('error', (error) => finish(null, error));
    child.once('close', (code) => finish(code));
    if (child.stdout) collect(child.stdout, stdout);
    if (child.stderr) collect(child.stderr, stderr);
  });
}

/**
 * Runs Git without buffering stdout. Review search and untracked enumeration
 * use this path so repository-sized output never crosses execFile.maxBuffer.
 */
export async function gitStream(
  args: string[],
  workspace: string,
  options: GitStreamOptions,
): Promise<Omit<GitRunResult, 'stdout'>> {
  if (options.signal?.aborted) throw abortError();
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', gitCommandArgs(args), {
      cwd: resolve(workspace),
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutDecoder = new TextDecoder();
    const stderrDecoder = new TextDecoder();
    const stderrLimit = options.maxStderrBytes ?? 64 * 1024;
    let stderr = '';
    let settled = false;

    const cleanup = () => options.signal?.removeEventListener('abort', onAbort);
    const finishError = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      child.kill();
      finishError(abortError());
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      const text = stdoutDecoder.decode(chunk, { stream: true });
      if (text) options.onStdout(text);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length >= stderrLimit) return;
      stderr += stderrDecoder.decode(chunk, { stream: true });
      if (stderr.length > stderrLimit) stderr = stderr.slice(0, stderrLimit);
    });
    child.on('error', finishError);
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const tail = stdoutDecoder.decode();
      if (tail) options.onStdout(tail);
      stderr += stderrDecoder.decode();
      resolvePromise({ code: code ?? 1, stderr });
    });
  });
}

export function requireGitSuccess(
  result: GitRunResult,
  operation: 'diff' | 'ls-files',
): GitRunResult {
  if (result.code !== 0) {
    throw new WorkspaceGitCommandError(
      operation,
      result.code,
      (result.stderr || result.stdout).trim(),
    );
  }
  return result;
}

/**
 * Commands whose arguments after `--` are workspace file paths. Those are file names, never
 * pathspec globs or magic: on POSIX hosts `\`, `*`, `[` and a leading `:` are legal name
 * characters, and a glob match would read or change another file. Each path gets the
 * `:(literal)` magic rather than `--literal-pathspecs`, which Git exports to hooks, filters and
 * fsmonitor as `GIT_LITERAL_PATHSPECS=1` and would break their own globs.
 */
const PATHSPEC_COMMANDS = new Set([
  'add',
  'diff',
  'diff-files',
  'diff-index',
  'diff-tree',
  'grep',
  'log',
  'ls-files',
  'restore',
  'rev-list',
  'show',
  'status',
]);

/**
 * A workspace path as a pathspec that matches only that file or directory. An empty path stays
 * empty so Git rejects it; `:(literal)` alone would match the whole working tree.
 */
function literalPathspec(filePath: string): string {
  return filePath ? `:(literal)${filePath}` : filePath;
}

function gitCommandArgs(args: string[]): string[] {
  const separator = PATHSPEC_COMMANDS.has(args[0] ?? '') ? args.indexOf('--') : -1;
  const command =
    separator < 0
      ? args
      : [...args.slice(0, separator + 1), ...args.slice(separator + 1).map(literalPathspec)];
  return ['-c', 'core.quotePath=false', '--no-optional-locks', ...command];
}

function gitEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return extra ? { ...env, ...extra } : env;
}

export function abortError(): Error {
  const error = new Error('Git operation aborted');
  error.name = 'AbortError';
  return error;
}

export function isAbortFailure(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
}

function toGitRunSuccess(result: {
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}): GitRunResult {
  const stdoutBytes = Buffer.isBuffer(result.stdout)
    ? result.stdout
    : Buffer.from(String(result.stdout ?? ''), 'utf-8');
  return {
    code: 0,
    stdout: stdoutBytes.toString('utf-8'),
    stderr: bufferToString(result.stderr),
    stdoutBytes,
  };
}

function bufferToString(value: string | Buffer | undefined): string {
  return Buffer.isBuffer(value) ? value.toString('utf-8') : String(value ?? '');
}

export function isValidUtf8Bytes(bytes: Uint8Array | undefined): boolean {
  if (!bytes) return true;
  try {
    FATAL_UTF8_DECODER.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function isDiffHeaderAt(bytes: Buffer, offset: number, allowCombined: boolean): boolean {
  if (bytes.subarray(offset, offset + DIFF_GIT_PREFIX.length).equals(DIFF_GIT_PREFIX)) return true;
  if (!allowCombined) return false;
  return (
    bytes.subarray(offset, offset + DIFF_CC_PREFIX.length).equals(DIFF_CC_PREFIX) ||
    bytes.subarray(offset, offset + DIFF_COMBINED_PREFIX.length).equals(DIFF_COMBINED_PREFIX)
  );
}

export function splitGitDiffBuffers(bytes: Buffer, allowCombined = false): Buffer[] {
  if (bytes.length === 0) return [];
  const starts: number[] = [];
  if (isDiffHeaderAt(bytes, 0, allowCombined)) starts.push(0);
  let newline = bytes.indexOf(0x0a);
  while (newline >= 0) {
    const next = newline + 1;
    if (next < bytes.length && isDiffHeaderAt(bytes, next, allowCombined)) {
      starts.push(next);
    }
    newline = bytes.indexOf(0x0a, next);
  }
  if (starts.length === 0) return [];
  return starts.map((start, index) => bytes.subarray(start, starts[index + 1] ?? bytes.length));
}

export async function gitRoot(workspace: string): Promise<string | undefined> {
  const result = await git(['rev-parse', '--show-toplevel'], workspace);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

export async function gitCommonDir(
  workspace: string,
  options: Pick<GitRunOptions, 'signal'> = {},
): Promise<string | undefined> {
  const result = await git(['rev-parse', '--git-common-dir'], workspace, options);
  if (result.code !== 0 || !result.stdout.trim()) return undefined;
  const commonDir = resolve(workspace, result.stdout.trim());
  try {
    return await realpath(commonDir);
  } catch {
    return commonDir;
  }
}
