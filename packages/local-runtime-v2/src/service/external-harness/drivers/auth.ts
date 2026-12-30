import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Assistant, Command } from './catalog.js';
import { commandForFile, driverEnvironment } from './catalog.js';
import { HarnessError } from '../contracts.js';
import { classifyDriverFailure } from './errors.js';

const run = promisify(execFile);

export function authCommand(command: Command, kind: string) {
  return kind === 'terminal' && command.codexPath ? commandForFile(command.codexPath) : command;
}

export async function authStatus(
  assistant: Exclude<Assistant, { builtin: true }>,
  command: Command,
  verify: boolean,
) {
  const login = assistant.manifest?.driver.preferred.login;
  if (!login) return 'unchecked';
  const cli = await authCommand(command, login.kind);
  if (!cli) return 'unavailable';
  try {
    await run(cli.file, [...cli.args, ...login.status, ...(verify ? (login.verify ?? []) : [])], {
      env: driverEnvironment(command),
      timeout: verify ? 15000 : 4500,
      windowsHide: true,
      maxBuffer: 65536,
    });
    return 'ready';
  } catch (error) {
    return failedAuthStatus(error);
  }
}

function failedAuthStatus(error: unknown) {
  const detail = error as { stdout?: string; stderr?: string; killed?: boolean };
  if (detail?.killed) return 'unavailable';
  const reason = classifyDriverFailure(`${detail?.stdout ?? ''} ${detail?.stderr ?? ''}`);
  if (reason === 'cli_login') return 'needs_auth';
  if (reason) throw new HarnessError(reason);
  return 'unavailable';
}

/** 二维码只从 CLI 本次写入的临时图片读取，不保存登录令牌或终端输出。 */
export class QrLogin {
  private process?: ChildProcess;

  close() {
    this.process?.kill();
    this.process = undefined;
  }

  async start(command: Command, args: string[], signal: AbortSignal): Promise<string> {
    this.close();
    const started = Date.now();
    const root = await realpath(tmpdir());
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = spawn(command.file, [...command.args, ...args], {
        env: driverEnvironment(command),
        cwd: root,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 180_000,
      });
      this.process = child;
      let output = '';
      let reading: Promise<void> | undefined;
      const fail = (reason: unknown = new HarnessError('login_failed')) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        child.kill();
        reject(reason);
      };
      const abort = () => fail(signal.reason);
      const timer = setTimeout(fail, 25_000);
      const read = async (file: string) => {
        try {
          const canonical = await realpath(file);
          if (!canonical.startsWith(root + path.sep)) throw new HarnessError('login_failed');
          const image = await stat(canonical);
          if (!image.isFile() || image.size > 1024 * 1024 || image.mtimeMs < started - 1000)
            throw new HarnessError('login_failed');
          const bytes = await readFile(canonical);
          if (bytes.readUInt32BE(0) !== 0x89504e47) throw new HarnessError('login_failed');
          clearTimeout(timer);
          if (this.process !== child) throw new HarnessError('login_failed');
          resolve(bytes.toString('base64'));
        } catch {
          fail();
        }
      };
      const parse = (chunk: Buffer) => {
        if (reading) return;
        output = (output + chunk.toString('utf8')).slice(-16_384);
        const file = output.match(/(?:[A-Za-z]:[\\/]|\/)[^\r\n"'<>]*?\.png/i)?.[0];
        if (!file) return;
        reading = read(file);
      };
      child.stdout.on('data', parse);
      child.stderr.on('data', parse);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      child.once('error', () => fail());
      child.once('close', () => {
        signal.removeEventListener('abort', abort);
        if (this.process === child) this.process = undefined;
        if (!reading) fail();
      });
    });
  }
}
