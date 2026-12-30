import { stat } from 'node:fs/promises';
import { win32 } from 'node:path';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import { scheduleOffThreadWindowsProcessTreeKill } from '../../infra/process/windows-trash-probe-worker.js';
import type {
  AgentShellCandidate,
  AgentShellDetector,
  AgentShellFamily,
  ResolvedAgentShell,
} from './contracts.js';

interface DetectorOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly run?: (file: string, args: readonly string[]) => Promise<string>;
  /**
   * Identity of an executable on disk; `undefined` disables reuse. An
   * upgrade or reinstall replaces the file and changes the fingerprint.
   */
  readonly fingerprint?: (path: string) => Promise<string | undefined>;
}

/**
 * Cold PowerShell 5.1 starts behind Defender/AMSI routinely exceed 3s; a
 * probe that times out must not turn a healthy shell into a failed command.
 */
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BUFFER = 64 * 1024;
/**
 * Headroom above the worker's own execFile timeout so an ordinary hung child
 * is terminated inside the worker first; the main-thread guard only steps in
 * when synchronous CreateProcessW blocks the worker's event loop.
 */
const PROBE_WORKER_GUARD_GRACE_MS = 1_000;

const SHELL_PROBE_WORKER_SOURCE = [
  "'use strict';",
  "const { execFile, spawn } = require('node:child_process');",
  "const { win32 } = require('node:path');",
  "const { parentPort, workerData } = require('node:worker_threads');",
  'const abortView = workerData.abortBuffer ? new Int32Array(workerData.abortBuffer) : null;',
  'const isAborted = () => abortView !== null && Atomics.load(abortView, 0) !== 0;',
  'function killTree(pid) {',
  '  if (!pid || pid <= 0) return;',
  "  const root = workerData.env.SystemRoot || workerData.env.windir || 'C:\\\\Windows';",
  "  const taskkill = win32.join(root, 'System32', 'taskkill.exe');",
  '  try {',
  "    const killer = spawn(taskkill, ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });",
  "    killer.on('error', () => {});",
  '    killer.unref();',
  '  } catch {}',
  '}',
  'if (!isAborted()) {',
  '  const child = execFile(',
  '    workerData.file,',
  '    workerData.args,',
  '    {',
  '      windowsHide: true,',
  '      timeout: workerData.timeoutMs,',
  '      maxBuffer: workerData.maxBuffer,',
  "      encoding: 'utf8',",
  '      env: workerData.env,',
  '    },',
  '    (error, stdout) => {',
  '      if (isAborted()) return;',
  '      if (!error) {',
  '        parentPort?.postMessage({ ok: true, stdout });',
  '        return;',
  '      }',
  '      parentPort?.postMessage({',
  '        ok: false,',
  '        message: error.message,',
  "        code: typeof error.code === 'string' || typeof error.code === 'number' ? error.code : undefined,",
  '        killed: Boolean(error.killed),',
  "        signal: typeof error.signal === 'string' ? error.signal : undefined,",
  '      });',
  '    },',
  '  );',
  '  if (child.pid) parentPort?.postMessage({ kind: "pid", pid: child.pid });',
  '  if (isAborted()) {',
  '    killTree(child.pid);',
  '    try { child.kill(); } catch {}',
  '  }',
  '}',
].join('\n');

function cloneableEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const cloned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') cloned[key] = value;
  }
  return cloned;
}

type ShellProbeWorkerMessage =
  | { readonly kind: 'pid'; readonly pid: number }
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      readonly message?: string;
      readonly code?: string | number;
      readonly killed?: boolean;
      readonly signal?: string;
    };

/**
 * Run process probes on a worker thread's libuv loop. On Windows, uv_spawn
 * calls CreateProcessW synchronously on the calling thread; keeping it off the
 * Runtime main thread prevents slow AV / AppExecLink process creation from
 * starving health heartbeats and triggering a watchdog recycle.
 *
 * @internal Custom workerSource / guardMs are for focused unit tests.
 */
export function createOffThreadShellProbeRunner(options?: {
  readonly environment?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly guardGraceMs?: number;
  readonly workerSource?: string;
  readonly treeKillWorkerSource?: string;
  readonly createWorker?: (source: string, workerOptions: WorkerOptions) => Worker;
  readonly extraWorkerData?: Record<string, unknown>;
}): (file: string, args: readonly string[]) => Promise<string> {
  const timeoutMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS;
  const guardGraceMs = options?.guardGraceMs ?? PROBE_WORKER_GUARD_GRACE_MS;
  const workerSource = options?.workerSource ?? SHELL_PROBE_WORKER_SOURCE;
  return (file, args) =>
    new Promise<string>((resolve, reject) => {
      // Snapshot live environment per probe call so runtime PATH updates are observed.
      const env = cloneableEnv(options?.environment ?? process.env);
      const abortBuffer = new SharedArrayBuffer(4);
      const abortSignal = new Int32Array(abortBuffer);
      let settled = false;
      let childPid: number | undefined;
      let worker: Worker;
      const makeWorker = options?.createWorker ?? ((src, opts) => new Worker(src, opts));
      try {
        worker = makeWorker(workerSource, {
          eval: true,
          // Never inherit parent `--input-type=module` / `--import` / `--inspect-brk` flags.
          execArgv: [],
          workerData: {
            file,
            args: [...args],
            env,
            timeoutMs,
            maxBuffer: PROBE_MAX_BUFFER,
            abortBuffer,
            ...options?.extraWorkerData,
          },
        });
      } catch (error) {
        reject(error);
        return;
      }
      const terminateQuietly = async (): Promise<void> => {
        try {
          await worker.terminate();
        } catch {
          // Worker may have already exited.
        }
      };
      const detachTerminate = () => {
        queueMicrotask(terminateQuietly as () => void);
      };
      const finish = (outcome: () => void, terminateWorker: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(guardTimer);
        if (terminateWorker) detachTerminate();
        outcome();
      };
      const guardTimer = setTimeout(() => {
        Atomics.store(abortSignal, 0, 1);
        const knownPid = childPid;
        finish(
          () =>
            reject(
              Object.assign(new Error('Shell probe timed out'), {
                code: 'ETIMEDOUT',
                killed: true,
              }),
            ),
          knownPid !== undefined,
        );
        if (knownPid !== undefined) {
          scheduleOffThreadWindowsProcessTreeKill(
            knownPid,
            options?.treeKillWorkerSource,
            options?.createWorker,
          );
        } else {
          worker.unref();
        }
      }, timeoutMs + guardGraceMs);
      guardTimer.unref?.();

      worker.on('message', (message: ShellProbeWorkerMessage) => {
        if ('kind' in message) {
          childPid = message.pid;
          if (settled) {
            detachTerminate();
            scheduleOffThreadWindowsProcessTreeKill(
              message.pid,
              options?.treeKillWorkerSource,
              options?.createWorker,
            );
          }
          return;
        }
        if (message.ok) {
          finish(() => resolve(message.stdout), true);
          return;
        }
        const failure = Object.assign(new Error(message.message ?? 'Shell probe failed'), {
          ...(message.code !== undefined ? { code: message.code } : {}),
          ...(message.killed ? { killed: true } : {}),
          ...(message.signal !== undefined ? { signal: message.signal } : {}),
        });
        finish(() => reject(failure), true);
      });
      worker.once('error', (error) => {
        finish(() => reject(error), true);
      });
      worker.once('exit', (code) => {
        finish(
          () =>
            reject(
              Object.assign(new Error(`Shell probe worker exited (${code})`), {
                code: 'EWORKEREXIT',
              }),
            ),
          false,
        );
      });
    });
}

async function statFingerprint(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? `${info.size}:${info.mtimeMs}` : undefined;
  } catch {
    return undefined;
  }
}

function validVersion(family: AgentShellFamily, lines: readonly string[]): boolean {
  const version = lines[0]?.trim() ?? '';
  if (family === 'git-bash')
    return /^\d+\.\d+/u.test(version) && /^(?:msys|cygwin)$/u.test(lines[1]?.trim() ?? '');
  if (family === 'pwsh') return Number(version.split('.')[0]) >= 7;
  return /^5\.1(?:\.|$)/u.test(version);
}

function probeFailureReason(error: unknown): string {
  const failure = error as NodeJS.ErrnoException & { killed?: boolean };
  // execFile kills the child on maxBuffer overflow too; that is not a timeout.
  if (failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'probe-failed';
  if (failure?.code === 'ETIMEDOUT' || failure?.killed) return 'probe-timed-out';
  if (failure?.code === 'EACCES' || failure?.code === 'EPERM') return 'probe-access-denied';
  if (failure?.code === 'ENOENT') return 'not-installed';
  return 'probe-failed';
}

/** Fixed probes only. User commands never enter discovery or version detection. */
export function createWindowsShellDetector(options: DetectorOptions = {}): AgentShellDetector {
  const env = options.environment ?? process.env;
  const run = options.run ?? createOffThreadShellProbeRunner({ environment: env });
  const fingerprint = options.fingerprint ?? statFingerprint;
  const root = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  const where = async (name: string): Promise<string[]> => {
    try {
      return (await run(win32.join(root, 'System32', 'where.exe'), [name]))
        .split(/\r?\n/u)
        .map((path) => path.trim())
        .filter((path) => win32.isAbsolute(path))
        .slice(0, 8);
    } catch {
      return [];
    }
  };
  const gitFor = (bashPath: string) => win32.join(win32.dirname(bashPath), '..', 'cmd', 'git.exe');
  const spawnProbe = async (
    family: AgentShellFamily,
    executablePath: string,
  ): Promise<AgentShellCandidate> => {
    try {
      if (family === 'git-bash') {
        const git = gitFor(executablePath);
        if (!/^git version \d+\..*\.windows\./u.test((await run(git, ['--version'])).trim())) {
          return { family, available: false, reason: 'not-git-for-windows' };
        }
      }
      const output = await run(
        executablePath,
        family === 'git-bash'
          ? ['--noprofile', '--norc', '-c', 'printf "%s\\n%s\\n" "$BASH_VERSION" "$OSTYPE"']
          : ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
      );
      const lines = output.trim().split(/\r?\n/u);
      const version = lines[0]?.trim() ?? '';
      if (!validVersion(family, lines))
        return { family, available: false, reason: 'unexpected-shell-version' };
      return { family, available: true, executablePath, version };
    } catch (error) {
      return { family, available: false, reason: probeFailureReason(error) };
    }
  };
  /**
   * Successful probes keyed by family + path and the on-disk identity of every
   * probed binary. Commands run once per tool call, so re-spawning a shell
   * before each one only adds latency and a timeout window; an unchanged file
   * cannot change its version. Failures are never cached so recovery is
   * immediate, and concurrent first probes share one child process.
   */
  const verified = new Map<
    string,
    { readonly identity: string; readonly candidate: AgentShellCandidate }
  >();
  const inflight = new Map<string, Promise<AgentShellCandidate>>();
  const probe = async (
    family: AgentShellFamily,
    executablePath: string,
  ): Promise<AgentShellCandidate> => {
    // File metadata only controls cache reuse. Fixed process probes decide availability,
    // including Windows execution aliases whose filesystem checks may disagree.
    const key = `${family}\u0000${executablePath.toLowerCase()}`;
    const parts = await Promise.all(
      (family === 'git-bash' ? [executablePath, gitFor(executablePath)] : [executablePath]).map(
        (path) => fingerprint(path),
      ),
    );
    const identity = parts.every(Boolean) ? parts.join('|') : undefined;
    // The cache key folds case, so echo this request's spelling back: callers
    // compare the returned path strictly against their persisted binding.
    const asRequested = (candidate: AgentShellCandidate): AgentShellCandidate =>
      candidate.available ? { ...candidate, executablePath } : candidate;
    const cached = verified.get(key);
    if (identity && cached?.identity === identity) return asRequested(cached.candidate);
    const flightKey = `${key}\u0000${identity ?? ''}`;
    let pending = inflight.get(flightKey);
    if (!pending) {
      pending = (async () => {
        try {
          return await spawnProbe(family, executablePath);
        } finally {
          inflight.delete(flightKey);
        }
      })();
      inflight.set(flightKey, pending);
    }
    const candidate = await pending;
    if (identity && candidate.available) verified.set(key, { identity, candidate });
    else verified.delete(key);
    return asRequested(candidate);
  };
  const first = async (family: AgentShellFamily, paths: readonly (string | undefined)[]) => {
    let failure: AgentShellCandidate = { family, available: false, reason: 'not-installed' };
    const seen = new Set<string>();
    for (const path of paths) {
      if (!path || seen.has(path.toLowerCase())) continue;
      seen.add(path.toLowerCase());
      const candidate = await probe(family, path);
      if (candidate.available) return candidate;
      if (candidate.reason !== 'not-installed') failure = candidate;
    }
    return failure;
  };
  return {
    async detect() {
      const [pwshPaths, gitPaths] = await Promise.all([where('pwsh.exe'), where('git.exe')]);
      const gitBashPaths = gitPaths.map((path) => {
        const directory = win32.dirname(path);
        if (win32.basename(directory).toLowerCase() === 'cmd')
          return win32.join(directory, '..', 'bin', 'bash.exe');
        if (/[\\/]Git[\\/]/iu.test(path)) return win32.join(directory, 'bash.exe');
        return undefined;
      });
      return Promise.all([
        first('pwsh', [
          ...pwshPaths,
          env.ProgramFiles && win32.join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
        ]),
        first('windows-powershell', [
          win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ]),
        first('git-bash', [
          ...[env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)']].map(
            (path) => path && win32.join(path, 'Git', 'bin', 'bash.exe'),
          ),
          env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'),
          ...gitBashPaths,
        ]),
      ]);
    },
    validate: (shell: ResolvedAgentShell) => probe(shell.family, shell.executablePath),
  };
}
