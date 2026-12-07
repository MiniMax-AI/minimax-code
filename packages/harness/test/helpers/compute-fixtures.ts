import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import { posix } from 'node:path';

import type {
  ComputeCapabilities,
  ComputeEnvironment,
  ComputeFileSystem,
  ComputeProcess,
  ComputeTransfer,
  ExecOptions,
  ExecResult,
  FileStat,
} from '../../src/compute/contracts.js';

export const FAKE_ROOT = '/workspace';

export interface FakeExecCall {
  readonly command: string;
  readonly opts: ExecOptions;
}

export interface FakeComputeOptions {
  readonly files?: Record<string, string | Uint8Array>;
  readonly exec?: (call: FakeExecCall) => Partial<ExecResult> | Promise<Partial<ExecResult>>;
  readonly capabilities?: Partial<ComputeCapabilities>;
  readonly withFs?: boolean;
  readonly withProcess?: boolean;
  readonly transfer?: ComputeTransfer;
  readonly home?: string;
  readonly spawnBackground?: ComputeProcess['spawnBackground'];
}

export interface FakeCompute extends ComputeEnvironment {
  readonly files: Map<string, Uint8Array>;
  readonly dirs: Set<string>;
  readonly execCalls: FakeExecCall[];
  readonly fsCalls: string[];
}

export function execResult(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    outputTruncated: false,
    durationMs: 1,
    ...overrides,
  };
}

function missing(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
}

function createFakeFs(files: Map<string, Uint8Array>, dirs: Set<string>, calls: string[]) {
  const isDir = (path: string) =>
    dirs.has(path) || [...files.keys()].some((file) => file.startsWith(`${path}/`));
  const statOf = (path: string): FileStat | null => {
    const file = files.get(path);
    if (file) return { path, type: 'file', size: file.byteLength, mtimeMs: 0 };
    return isDir(path) ? { path, type: 'dir', size: 0, mtimeMs: 0 } : null;
  };
  const children = (path: string): FileStat[] => {
    const names = new Set<string>();
    for (const entry of [...files.keys(), ...dirs]) {
      if (!entry.startsWith(`${path}/`)) continue;
      names.add(entry.slice(path.length + 1).split('/')[0] ?? '');
    }
    return [...names].sort().flatMap((name) => statOf(posix.join(path, name)) ?? []);
  };
  const fs: ComputeFileSystem = {
    stat: (path) => {
      calls.push(`stat ${path}`);
      return Promise.resolve(statOf(path));
    },
    readFile: (path, opts) => {
      calls.push(`readFile ${path} ${opts?.range?.offset ?? 0}+${opts?.range?.length ?? '*'}`);
      const file = files.get(path);
      if (!file) return Promise.reject(missing(path));
      const start = opts?.range?.offset ?? 0;
      const end = opts?.range?.length === undefined ? undefined : start + opts.range.length;
      return Promise.resolve(file.subarray(start, end));
    },
    writeFile: (path, data, opts) => {
      calls.push(`writeFile ${path}${opts?.mkdirp ? ' mkdirp' : ''}`);
      if (!opts?.mkdirp && !isDir(posix.dirname(path))) return Promise.reject(missing(path));
      files.set(path, data);
      return Promise.resolve({ path, type: 'file', size: data.byteLength, mtimeMs: 0 });
    },
    readdir: (path) => {
      calls.push(`readdir ${path}`);
      if (!isDir(path)) return Promise.reject(missing(path));
      return Promise.resolve({ entries: children(path), truncated: false });
    },
    mkdir: (path) => {
      calls.push(`mkdir ${path}`);
      dirs.add(path);
      return Promise.resolve();
    },
    rename: (from, to) => {
      const file = files.get(from);
      if (!file) return Promise.reject(missing(from));
      files.delete(from);
      files.set(to, file);
      return Promise.resolve();
    },
    realpath: (path) => Promise.resolve(path),
    remove: (path) => {
      files.delete(path);
      return Promise.resolve();
    },
    digest: (paths) => Promise.resolve(paths.map((path) => ({ path }))),
  };
  return fs;
}

/** 内存版 ComputeEnvironment：文件按绝对路径存放，目录由文件前缀和 mkdir 推出。 */
export function createFakeCompute(options: FakeComputeOptions = {}): FakeCompute {
  const files = new Map<string, Uint8Array>();
  for (const [path, content] of Object.entries(options.files ?? {})) {
    files.set(
      posix.resolve(FAKE_ROOT, path),
      typeof content === 'string' ? Buffer.from(content) : content,
    );
  }
  const dirs = new Set<string>([FAKE_ROOT]);
  const execCalls: FakeExecCall[] = [];
  const fsCalls: string[] = [];
  const computeProcess: ComputeProcess = {
    exec: async (command, opts) => {
      const call = { command, opts };
      execCalls.push(call);
      const result = execResult(await options.exec?.(call));
      if (result.stdout) opts.onData?.(Buffer.from(result.stdout), 'stdout');
      if (result.stderr) opts.onData?.(Buffer.from(result.stderr), 'stderr');
      return result;
    },
    ...(options.spawnBackground ? { spawnBackground: options.spawnBackground } : {}),
  };
  return {
    kind: 'cloud-sandbox',
    id: 'env-owner-1',
    capabilities: {
      fileSystem: true,
      shell: true,
      backgroundProcess: false,
      streamingOutput: false,
      transfer: options.transfer !== undefined,
      network: 'unrestricted',
      gui: false,
      separatesOutputStreams: true,
      ...options.capabilities,
    },
    workspace: {
      root: FAKE_ROOT,
      stateDir: `${FAKE_ROOT}/.mavis`,
      ...(options.home === undefined ? {} : { home: options.home }),
    },
    ...(options.withFs === false ? {} : { fs: createFakeFs(files, dirs, fsCalls) }),
    ...(options.withProcess === false ? {} : { process: computeProcess }),
    ...(options.transfer ? { transfer: options.transfer } : {}),
    onInvocationEnd: () => Promise.resolve(),
    files,
    dirs,
    execCalls,
    fsCalls,
  };
}

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown }).code === 'ENOENT';
}

async function diskStat(path: string): Promise<FileStat | null> {
  try {
    const stat = await nodeFs.lstat(path);
    const type = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'dir' : 'file';
    return { path, type, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function createDiskFs(): ComputeFileSystem {
  return {
    stat: diskStat,
    readFile: async (path, opts) => {
      const data = await nodeFs.readFile(path);
      const start = opts?.range?.offset ?? 0;
      const end = opts?.range?.length === undefined ? undefined : start + opts.range.length;
      return data.subarray(start, end);
    },
    writeFile: async (path, data, opts) => {
      if (opts?.mkdirp) await nodeFs.mkdir(posix.dirname(path), { recursive: true });
      await nodeFs.writeFile(path, data);
      return (await diskStat(path)) as FileStat;
    },
    readdir: async (path) => {
      const names = await nodeFs.readdir(path);
      const entries = await Promise.all(names.map((name) => diskStat(posix.join(path, name))));
      return {
        entries: entries.filter((entry): entry is FileStat => entry !== null),
        truncated: false,
      };
    },
    mkdir: async (path, opts) => {
      await nodeFs.mkdir(path, { recursive: opts?.recursive ?? false });
    },
    rename: (from, to) => nodeFs.rename(from, to),
    realpath: (path) => nodeFs.realpath(path),
    remove: (path, opts) => nodeFs.rm(path, { recursive: opts?.recursive ?? false, force: true }),
    digest: (paths) => Promise.resolve(paths.map((path) => ({ path }))),
  };
}

/** `/bin/sh -c` 在本机执行；与 cloud-sandbox 一样在命令结束后一次性回调 onData。 */
function diskExec(command: string, opts: ExecOptions): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: opts.cwd,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, opts.timeoutMs)
      : undefined;
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(stdout);
      const err = Buffer.concat(stderr);
      if (out.byteLength > 0) opts.onData?.(out, 'stdout');
      if (err.byteLength > 0) opts.onData?.(err, 'stderr');
      resolve({
        exitCode: timedOut ? null : code,
        stdout: out.toString('utf8'),
        stderr: err.toString('utf8'),
        timedOut,
        outputTruncated: false,
        durationMs: Date.now() - started,
      });
    });
  });
}

/** 落在本机目录上的 ComputeEnvironment：parity 测试用它和桌面工具跑同一份文件。 */
export function createLocalDiskCompute(
  root: string,
  options: { readonly home?: string } = {},
): ComputeEnvironment {
  return {
    kind: 'cloud-sandbox',
    id: 'disk-compute',
    capabilities: {
      fileSystem: true,
      shell: true,
      backgroundProcess: false,
      streamingOutput: false,
      transfer: false,
      network: 'unrestricted',
      gui: false,
      separatesOutputStreams: true,
    },
    workspace: {
      root,
      stateDir: `${root}/.mavis`,
      ...(options.home === undefined ? {} : { home: options.home }),
    },
    fs: createDiskFs(),
    process: { exec: diskExec },
    onInvocationEnd: () => Promise.resolve(),
  };
}
