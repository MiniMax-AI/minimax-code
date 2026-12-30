import { execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { HarnessError } from '../contracts.js';

// Unix 调用方必须 detached 启动，负 PID 才只覆盖本次 ACP 的进程组。
export function processTree(child: ChildProcess) {
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  let stopping: Promise<void> | undefined;
  const stop = async () => {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
      await new Promise<void>((resolve, reject) => {
        execFile(
          path.win32.join(root, 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 },
          (error) => {
            if (!error || child.exitCode !== null || child.signalCode !== null) resolve();
            else {
              child.kill('SIGKILL');
              reject(new HarnessError('unconfirmed'));
            }
          },
        );
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // macOS 对退出中的空进程组可能先返回 EPERM，Node 的 exit 通知稍后才到。
        // 仍尝试终止直接子进程，并在下方有界等待确认它已退出。
        if (code === 'EPERM' && process.platform === 'darwin') child.kill('SIGKILL');
        else if (code !== 'ESRCH') throw new HarnessError('unconfirmed');
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new HarnessError('unconfirmed')), 2000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  // 事件监听器只能发起清理，错误留给最终等待退出的调用方处理。
  let failure: unknown;
  async function terminate() {
    try {
      await stop();
    } catch (error) {
      failure = error;
    }
  }
  return {
    stop() {
      stopping ??= terminate();
    },
    async finish() {
      stopping ??= terminate();
      await stopping;
      if (failure) throw failure;
    },
  };
}
