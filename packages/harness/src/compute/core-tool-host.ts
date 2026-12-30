/**
 * ComputeEnvironment → CoreToolHost：桌面 core 工具（@mavis/agent-tools/core-tools）的 IO 端口
 * 落到 compute 上，工具逻辑与桌面共用一份。
 *
 * - fs：每个方法入口先过 reserved 守卫（EACCES）。FileStat 表达不了 FIFO / socket / 块设备，
 *   这三项判定恒为 false；symlink 先 realpath 再校验 reserved 守卫并跟随链接。在单次工具调用期内复用
 *   invocation-fs-cache 折叠重复 stat / realpath / read，并在底层支持 readFileChunk 时一次往返
 *   同时拿回 stat + 内容前缀。
 * - rg：argv 经 process.exec 在 compute 内执行，选项语义对齐桌面 runRg（stdoutLineRegex /
 *   maxStdoutLines / maxStdoutBytes）；非流式 compute 上对带行正则的搜索在沙箱内流式截断提前停 rg；
 *   compute 截断输出时丢掉被切断的末行；落在 reserved 目录里的结果行被滤掉。
 * - homedir = workspace.home；没有 home 时 core 拒绝 `~` 路径。
 */
import { Buffer } from 'node:buffer';
import { posix, win32 } from 'node:path';

import type {
  CoreRgOptions,
  CoreRgResult,
  CoreRgRunner,
  CoreToolHost,
} from '@mavis/agent-tools/core-tools';

import {
  requireComputeProcess,
  resolveComputePath,
  type ReservedPathGuard,
} from './compute-paths.js';
import type { ComputeEnvironment, ExecResult } from './contracts.js';
import { createCachedComputeToolFs, type InvocationFsController } from './invocation-fs-cache.js';
import {
  normalizeRgMatchLine,
  powershellRgInvocation,
  RG_STREAM_CFG_ENV,
  RG_TIMEOUT_MS,
  rgCommand,
  statelessRegex,
  streamingRgCommand,
  type RgStreamFilterConfig,
} from './rg-command.js';

/** 与桌面 runRg 的 stdout 安全上限一致。 */
const MAX_RG_STDOUT_BYTES = 8 * 1024 * 1024;

export type ComputeShellFamily = 'posix' | 'powershell';

interface RgHostTarget {
  readonly env: ComputeEnvironment;
  readonly guard: ReservedPathGuard;
  readonly getShellFamily?: () => ComputeShellFamily;
}

interface PreparedRgInvocation {
  readonly command: string;
  readonly env?: Record<string, string>;
}

export function createComputeToolHost(
  env: ComputeEnvironment,
  guard: ReservedPathGuard,
  getShellFamily?: () => ComputeShellFamily,
): CoreToolHost & { readonly fsCache: InvocationFsController } {
  const { fs, controller } = createCachedComputeToolFs(env, guard);
  return {
    fs,
    runRg: createComputeRgRunner({ env, guard, getShellFamily }),
    homedir: () => env.workspace.home,
    fsCache: controller,
  };
}

function createComputeRgRunner(target: RgHostTarget): CoreRgRunner {
  return async (args, cwd, opts = {}): Promise<CoreRgResult> => {
    const result = await execRg(target, args, cwd, opts);
    const pathOf = rgLinePath(args);
    const lines = completeLines(result).filter(
      (line) => !target.guard.isReserved(resolveComputePath(cwd, pathOf(line))),
    );
    const collected = collectRgStdout(lines, opts);
    return {
      exitCode: result.exitCode,
      stdout: collected.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      stdoutTruncated: result.outputTruncated || collected.truncated,
    };
  };
}

function isWin32WorkspacePath(p: string): boolean {
  return !posix.isAbsolute(p) && win32.isAbsolute(p);
}

function reservedNegativeGlobArgs(cwd: string, reservedDirs: readonly string[]): string[] {
  const pathImpl = isWin32WorkspacePath(cwd) ? win32 : posix;
  const resolvedCwd = pathImpl.resolve(cwd);
  const out: string[] = [];
  for (const dir of reservedDirs) {
    const relRaw = pathImpl.relative(resolvedCwd, dir);
    const rel = relRaw.replaceAll('\\', '/');
    if (rel && !rel.startsWith('..') && !pathImpl.isAbsolute(relRaw)) {
      out.push(`--iglob=!/${rel}`, `--iglob=!/${rel}/**`);
    }
  }
  return out;
}

function withReservedExcludes(
  args: readonly string[],
  extraExcludes: readonly string[],
): readonly string[] {
  if (extraExcludes.length === 0) return args;
  const end = args.indexOf('--');
  if (end < 0) return [...args, ...extraExcludes];
  return [...args.slice(0, end), ...extraExcludes, ...args.slice(end)];
}

function prepareRgInvocation(
  target: RgHostTarget,
  args: readonly string[],
  cwd: string,
  opts: CoreRgOptions,
): PreparedRgInvocation {
  if (target.getShellFamily?.() === 'powershell') {
    const effectiveArgs = withReservedExcludes(
      args,
      reservedNegativeGlobArgs(cwd, target.guard.reservedDirs),
    );
    return powershellRgInvocation(effectiveArgs);
  }
  if (
    target.env.capabilities.streamingOutput ||
    !opts.stdoutLineRegex ||
    isWin32WorkspacePath(cwd)
  ) {
    return { command: rgCommand(args) };
  }
  const effectiveArgs = withReservedExcludes(
    args,
    reservedNegativeGlobArgs(cwd, target.guard.reservedDirs),
  );
  const cfg: RgStreamFilterConfig = {
    args: effectiveArgs,
    reSrc: opts.stdoutLineRegex.source,
    reFlags: opts.stdoutLineRegex.flags,
    maxLines: opts.maxStdoutLines ?? null,
    maxBytes: opts.maxStdoutBytes ?? MAX_RG_STDOUT_BYTES,
  };
  return {
    command: streamingRgCommand(effectiveArgs),
    env: { [RG_STREAM_CFG_ENV]: JSON.stringify(cfg) },
  };
}

/** 取消统一报 `Operation aborted`，与桌面 runRg 一致。 */
async function execRg(
  target: RgHostTarget,
  args: readonly string[],
  cwd: string,
  opts: CoreRgOptions,
): Promise<ExecResult> {
  const { signal } = opts;
  if (signal?.aborted) throw new Error('Operation aborted');
  const prepared = prepareRgInvocation(target, args, cwd, opts);
  let result: ExecResult;
  try {
    result = await requireComputeProcess(target.env).exec(prepared.command, {
      cwd,
      timeoutMs: opts.timeoutMs ?? RG_TIMEOUT_MS,
      ...(prepared.env ? { env: prepared.env } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw new Error('Operation aborted');
    throw error;
  }
  if (signal?.aborted) throw new Error('Operation aborted');
  return result;
}

function rgOptionFlags(args: readonly string[]): readonly string[] {
  const end = args.indexOf('--');
  return end < 0 ? args : args.slice(0, end);
}

/**
 * 结果行里的路径：`--null` 为 NUL 之前（content 模式），`--count-matches` 为最后一个 `:`
 * 之前，其余整行即路径。只看 `--` 之前的选项，pattern 本身可能长得像选项。
 */
function rgLinePath(args: readonly string[]): (line: string) => string {
  const flags = rgOptionFlags(args);
  if (flags.includes('--null')) return (line) => line.slice(0, Math.max(0, line.indexOf('\0')));
  if (flags.includes('--count-matches')) {
    return (line) => line.slice(0, Math.max(0, line.lastIndexOf(':')));
  }
  return (line) => line;
}

/** compute 截断时末行可能被切断，丢到最后一个换行为止。 */
function completeLines(result: ExecResult): string[] {
  const stdout = result.outputTruncated
    ? result.stdout.slice(0, result.stdout.lastIndexOf('\n') + 1)
    : result.stdout;
  const lines = stdout.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** 桌面 runRg 的行筛选与上限：regex 作用于去掉 `\r`、`\` 换成 `/` 的行；行数上限只在有 regex 时生效。 */
function collectRgStdout(
  lines: readonly string[],
  opts: CoreRgOptions,
): { readonly stdout: string; readonly truncated: boolean } {
  const regex = opts.stdoutLineRegex ? statelessRegex(opts.stdoutLineRegex) : undefined;
  const matched = regex ? lines.filter((line) => regex.test(normalizeRgMatchLine(line))) : lines;
  const maxLines = opts.maxStdoutLines;
  const lineLimited = regex !== undefined && maxLines !== undefined && matched.length >= maxLines;
  const selected = lineLimited ? matched.slice(0, maxLines) : matched;
  const cap = opts.maxStdoutBytes ?? MAX_RG_STDOUT_BYTES;
  let bytes = 0;
  const kept: string[] = [];
  for (const line of selected) {
    bytes += Buffer.byteLength(line, 'utf8') + 1;
    if (bytes > cap) return { stdout: joinLines(kept), truncated: true };
    kept.push(line);
  }
  return { stdout: joinLines(kept), truncated: lineLimited };
}

function joinLines(lines: readonly string[]): string {
  return lines.map((line) => `${line}\n`).join('');
}
