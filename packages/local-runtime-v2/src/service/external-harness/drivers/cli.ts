import { execFile, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  HarnessError,
  type DriverResult,
  type ExternalTurn,
  type HarnessOptions,
} from '../contracts.js';
import {
  assistantFor,
  driverEnvironment,
  localCommand,
  verifiedPlugin,
  type BuiltinAssistant,
  type Command,
} from './catalog.js';

import { classifyDriverFailure } from './errors.js';
import { processTree } from './process.js';

const run = promisify(execFile);
type Cli = Extract<BuiltinAssistant, { driver: 'cli-stream' }>;

const helpFlags = {
  zcode: ['--prompt', '--json', '--mode', 'guarded', '--resume', '--attach'],
  workbuddy: ['--print', '--output-format', '--permission-mode', '--resume'],
  'claude-code': ['--print', '--output-format', '--permission-mode', '--resume'],
  'grok-build': ['--single', '--prompt-json', '--permission-mode', '--output-format', '--resume'],
  opencode: ['acp'],
};

// grok 也可能是另一个同名项目。确认命令支持对应协议，再交给它任务内容。
async function checkCommand(spec: BuiltinAssistant, command: Command) {
  const opts = {
    cwd: tmpdir(),
    env: driverEnvironment(command),
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 256 * 1024,
  };
  let help: string;
  try {
    const { stdout, stderr } = await run(command.file, [...command.args, '--help'], opts);
    help = stdout + stderr;
  } catch {
    throw new HarnessError('cli_start_failed');
  }
  if (!helpFlags[spec.harnessId].every((flag) => help.includes(flag)))
    throw new HarnessError('driver_mismatch');
  if (spec.harnessId === 'claude-code') {
    let stdout: string;
    try {
      stdout = (await run(command.file, [...command.args, 'auth', 'status', '--json'], opts))
        .stdout;
    } catch (error) {
      throw failedAuthStatus(error);
    }
    const authenticated = loggedIn(stdout);
    if (authenticated === undefined) throw new HarnessError('cli_start_failed');
    if (!authenticated) throw new HarnessError('cli_login');
    return 'ready';
  }
  // 其余工具没有统一的非交互账号查询。检查命令不会向模型发测试消息。
  return 'unchecked';
}

function failedAuthStatus(error: unknown) {
  const detail = error as { stdout?: string; stderr?: string; killed?: boolean };
  if (detail?.killed) return new HarnessError('cli_start_failed');
  // 状态命令可能以非零退出码返回有效的未登录 JSON。仅凭退出码无法判断登录状态。
  if (loggedIn(detail?.stdout ?? '') === false) return new HarnessError('cli_login');
  return failure(detail?.stderr ?? '', 'cli_start_failed');
}

function loggedIn(stdout: string): boolean | undefined {
  try {
    return z.object({ loggedIn: z.boolean() }).safeParse(JSON.parse(stdout)).data?.loggedIn;
  } catch {
    return undefined;
  }
}

export async function probeLocal(spec: BuiltinAssistant) {
  const command = await localCommand(spec);
  if (!command) throw new HarnessError('cli_missing');
  return checkCommand(spec, command);
}

const sessionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/);
const zcodeReply = z.object({ sessionId, response: z.string() });
const grokReply = z.object({ sessionId, text: z.string(), stopReason: z.string() });
const printReply = z.object({
  type: z.literal('result'),
  subtype: z.literal('success'),
  is_error: z.literal(false),
  session_id: sessionId,
  result: z.string(),
});

function failure(text: string, fallback = 'provider_error') {
  const classified = classifyDriverFailure(text);
  if (classified) return new HarnessError(classified);
  if (/session (?:not found|does not exist)|no conversation found|找不到会话/i.test(text))
    return new HarnessError('session_not_found');
  return new HarnessError(fallback);
}

// 只取协议的最终答复，工具输出、账号信息和内部日志不进入 Bunny。
// WorkBuddy 未登录时也可能以 0 退出，只在 stderr 中提示登录，或者在 JSON 里标记 is_error。
function readReply(spec: Cli, stdout: string, stderr: string) {
  if (!stdout.trim()) throw failure(stderr, 'unconfirmed');
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch {
    throw new HarnessError('unconfirmed');
  }
  if (spec.harnessId === 'zcode') {
    const result = zcodeReply.safeParse(reply);
    if (!result.success) throw failure(stdout);
    return { id: result.data.sessionId, text: result.data.response, done: true };
  }
  if (spec.harnessId === 'grok-build') {
    const result = grokReply.safeParse(reply);
    if (!result.success) throw failure(stdout);
    return {
      id: result.data.sessionId,
      text: result.data.text,
      done: result.data.stopReason === 'end_turn',
    };
  }
  const result = printReply.safeParse(reply);
  if (!result.success) throw failure(stdout);
  return { id: result.data.session_id, text: result.data.result, done: true };
}

function requestArgs(spec: Cli, turn: ExternalTurn) {
  const {
    binding: { externalThreadId: id },
    request,
    cwd,
    prompt,
  } = turn;
  if (id && !sessionId.safeParse(id).success) throw new HarnessError('session_not_found');
  const resume = id ? ['--resume', id] : [];
  const text = prompt.startsWith('-') ? ` ${prompt}` : prompt;
  if (spec.harnessId === 'zcode') {
    const files = request.attachments.flatMap((file) => ['--attach', file]);
    // ZCode 的单轮命令默认自动放行工具，显式使用 guarded。
    return { args: ['--json', '--mode', 'guarded', '--cwd', cwd, ...files, ...resume, '-p', text] };
  }
  if (request.attachments.length) throw new HarnessError('attachments_unsupported');
  if (spec.harnessId === 'grok-build') {
    return {
      args: ['--output-format', 'json', '--permission-mode', 'defaultMode', ...resume, '-p', text],
    };
  }
  return {
    args: ['--output-format', 'json', '--permission-mode', 'default', ...resume, '-p'],
    stdin: prompt,
  };
}

async function execute(command: Command, spec: Cli, turn: ExternalTurn) {
  const { signal } = turn;
  const { args, stdin } = requestArgs(spec, turn);
  signal.throwIfAborted();
  const child = spawn(command.file, [...command.args, ...args], {
    cwd: turn.cwd,
    env: driverEnvironment(command),
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const tree = processTree(child);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let cancel: () => void;
  const result = new Promise<number | null>((resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    const collect = (chunks: Buffer[]) => {
      let size = 0;
      return (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) reject(new HarnessError('unconfirmed'));
        else chunks.push(chunk);
      };
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.once('error', (error: NodeJS.ErrnoException) => {
      reject(
        new HarnessError(
          error.code === 'ENOENT' || error.code === 'EACCES' ? 'cli_missing' : 'unconfirmed',
        ),
      );
    });
    // 派生进程可能继承输出管道，异常退出不能等管道关闭后才清理。
    child.once('exit', (code) => {
      if (code !== 0) tree.stop();
    });
    child.once('close', resolve);
    child.stdin.on('error', () => {}).end(stdin);
  });
  try {
    const code = await result;
    signal.throwIfAborted();
    if (code === null) throw new HarnessError('unconfirmed');
    const output = {
      stdout: Buffer.concat(stdout).toString(),
      stderr: Buffer.concat(stderr).toString(),
    };
    if (code !== 0) throw failure(`${output.stderr} ${output.stdout}`);
    return output;
  } finally {
    signal.removeEventListener('abort', cancel!);
    await tree.finish();
  }
}

export async function runCli(options: HarnessOptions, turn: ExternalTurn): Promise<DriverResult> {
  const { binding, signal } = turn;
  const spec = assistantFor(options, binding.pluginId);
  if (
    spec.driver !== 'cli-stream' ||
    spec.version !== binding.pinnedDriverVersion ||
    spec.harnessId !== binding.harnessId
  )
    throw new HarnessError('driver_mismatch');
  verifiedPlugin(options, spec);
  const command = await localCommand(spec);
  if (!command) throw new HarnessError('cli_missing');
  if (spec.harnessId === 'grok-build') await checkCommand(spec, command);
  const { stdout, stderr } = await execute(command, spec, turn);
  signal.throwIfAborted();
  const reply = readReply(spec, stdout, stderr);
  if (!binding.externalThreadId) turn.thread(reply.id);
  else if (binding.externalThreadId !== reply.id) throw new HarnessError('session_not_found');
  turn.accepted(reply.id);
  if (!reply.text.trim()) return { phase: 'unconfirmed', reason: 'empty_reply' };
  await turn.text(reply.text);
  return { phase: reply.done ? 'completed' : 'unconfirmed' };
}
