import { spawn, type SpawnOptions } from 'node:child_process';

export interface CommandResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the command could not be started. */
  readonly error?: Error;
}

export interface RunCommandOptions extends Omit<SpawnOptions, 'stdio'> {
  /** Text written to stdin before it is closed. */
  readonly input?: string;
}

/**
 * Runs a command without blocking the Vitest worker and resolves with what spawnSync returns
 * (status, signal, stdout, stderr, and error when the command could not start). Runtime tests may
 * not use spawnSync, execSync or execFileSync: they freeze the worker's event loop and timers for
 * as long as the child runs.
 */
export function runCommand(
  command: string,
  args: readonly string[] = [],
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const { input, ...spawnOptions } = options;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const child = spawn(command, [...args], { ...spawnOptions, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    // A child that exits without reading stdin must not turn into an unhandled EPIPE.
    child.stdin?.on('error', () => undefined);
    child.on('error', (error) => finish({ status: null, signal: null, stdout, stderr, error }));
    child.on('close', (status, signal) => finish({ status, signal, stdout, stderr }));
    child.stdin?.end(input);
  });
}

/** Like execFileSync: resolves with stdout and rejects with stderr when the command fails. */
export async function runCommandOrThrow(
  command: string,
  args: readonly string[] = [],
  options: RunCommandOptions = {},
): Promise<string> {
  const result = await runCommand(command, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const how = result.status === null ? `signal ${result.signal}` : `status ${result.status}`;
    throw new Error(`${command} ${args.join(' ')} failed with ${how}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}
