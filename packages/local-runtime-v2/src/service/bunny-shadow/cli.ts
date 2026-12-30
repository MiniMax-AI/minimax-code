/**
 * Finds and runs scripts/bunny-shadow/shadow.mjs: from a source checkout, or from inside app.asar
 * in a packaged dev/test build. Without it the service answers 501.
 */
import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ShadowCli } from './contracts.js';

const SCRIPT = join('scripts', 'bunny-shadow', 'shadow.mjs');
/** src/service/bunny-shadow and dist/service/bunny-shadow are three levels under the package. */
const MAX_PARENT_HOPS = 6;
const RUN_JSON_TIMEOUT_MS = 10 * 60 * 1000;
const STDERR_TAIL = 2000;

/** MAVIS_BUNNY_SHADOW_SCRIPT first, then the nearest package directory above this module. */
export function resolveShadowScript(
  env: NodeJS.ProcessEnv = process.env,
  from: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const pinned = env.MAVIS_BUNNY_SHADOW_SCRIPT?.trim();
  if (pinned) return existsSync(pinned) ? resolve(pinned) : undefined;
  let dir = from;
  for (let hop = 0; hop < MAX_PARENT_HOPS; hop += 1) {
    const candidate = join(dir, SCRIPT);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** The first `node` executable on PATH, or undefined. */
function nodeOnPath(env: NodeJS.ProcessEnv): string | undefined {
  const names = process.platform === 'win32' ? ['node.exe', 'node.cmd'] : ['node'];
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/** True when the path lies inside an Electron archive such as resources/app.asar. */
function insideAsar(path: string): boolean {
  return path.split(/[\\/]/).some((part) => part.toLowerCase().endsWith('.asar'));
}

/**
 * Node to run the script with: an override; under Electron, this Electron as Node when the script
 * sits in app.asar (only Electron reads the archive, and the packaged native modules are built
 * for it), else the `node` on PATH, because a source checkout's native modules (better-sqlite3)
 * are built for that Node and fail to load in Electron; otherwise this process.
 *
 * @internal Exported only for focused tests.
 */
export function nodeCommand(
  env: NodeJS.ProcessEnv,
  isElectron: boolean = Boolean(process.versions.electron),
  script = '',
): {
  readonly command: string;
  readonly env: Record<string, string>;
} {
  const override = env.MAVIS_BUNNY_SHADOW_NODE?.trim();
  if (override) return { command: override, env: {} };
  if (!isElectron) return { command: process.execPath, env: {} };
  if (insideAsar(script)) return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  const node = nodeOnPath(env);
  if (node) return { command: node, env: {} };
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

function lastJsonLine(stdout: string): unknown {
  const line = stdout
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) throw new Error('shadow.mjs printed no result');
  return JSON.parse(line);
}

export function createShadowCli(
  script: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): ShadowCli {
  const node = nodeCommand(baseEnv, Boolean(process.versions.electron), script);
  const envFor = (extra?: Readonly<Record<string, string>>) => ({
    ...baseEnv,
    ...node.env,
    ...extra,
  });
  return {
    runJson: (args, env) =>
      new Promise((done, fail) => {
        const child = spawn(node.command, [script, ...args], {
          env: envFor(env),
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: RUN_JSON_TIMEOUT_MS,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', fail);
        child.on('close', (code) => {
          if (code !== 0) {
            fail(new Error(stderr.trim().slice(-STDERR_TAIL) || `shadow.mjs exited with ${code}`));
            return;
          }
          try {
            done(lastJsonLine(stdout));
          } catch (error) {
            fail(error);
          }
        });
      }),
    spawnDetached: (args, logFile, options) => {
      const fd = openSync(logFile, 'a');
      try {
        const child = spawn(node.command, [script, ...args], {
          env: envFor(options?.env),
          stdio: ['ignore', fd, fd],
          detached: true,
        });
        child.on('exit', () => options?.onExit?.());
        child.on('error', () => options?.onExit?.());
        child.unref();
      } finally {
        closeSync(fd);
      }
    },
  };
}
