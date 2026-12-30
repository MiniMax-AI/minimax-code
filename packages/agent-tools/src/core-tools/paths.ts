/**
 * Lexical path helpers of the core tools, moved unchanged from the desktop
 * tools (local-pi-tools / local-rg-runner). The one host fact they need — the
 * home directory behind a leading `~` — comes from the host instead of
 * `os.homedir()`, so a host without a home rejects such paths explicitly.
 */

import * as nodePath from 'node:path';
import { isAbsolute, join, posix, resolve as resolvePath, win32 } from 'node:path';

import type { ToolResult } from '@mavis/agent-core/tools';

import type { CoreToolHost } from './ports.js';

const WIN32_PI_BRIDGE_PREFIX = '/__mavis_win32__/';

export function isWin32Workspace(workspaceRoot: string): boolean {
  return !posix.isAbsolute(workspaceRoot) && win32.isAbsolute(workspaceRoot);
}

export function workspacePathImpl(workspaceRoot: string): typeof posix {
  return isWin32Workspace(workspaceRoot) ? win32 : nodePath;
}

/**
 * Pi's vendored file tools call host `node:path.resolve`, which treats Win32
 * paths (`C:\...` / `\\server\share\...`) as relative when CHS runs on Linux.
 * Wrapping Win32 paths into a synthetic POSIX absolute prefix across Pi's
 * boundary and unwrapping inside custom operations preserves Pi's queue/diff/
 * truncation logic while keeping physical/remote paths in native Win32 form.
 */
export function toPiBridgePath(pathInput: string, workspaceRoot: string): string {
  if (process.platform === 'win32' || !isWin32Workspace(workspaceRoot)) {
    return pathInput;
  }
  const resolved = win32.isAbsolute(pathInput)
    ? win32.normalize(pathInput)
    : win32.resolve(workspaceRoot, pathInput);
  if (resolved.startsWith('\\\\')) {
    return `${WIN32_PI_BRIDGE_PREFIX}__unc__/${resolved.slice(2).replaceAll('\\', '/')}`;
  }
  const slash = resolved.replaceAll('\\', '/').replace(/\/+$/, '');
  return `${WIN32_PI_BRIDGE_PREFIX}${slash}`;
}

export function fromPiBridgePath(piPath: string): string {
  if (!piPath.startsWith(WIN32_PI_BRIDGE_PREFIX)) {
    return piPath;
  }
  const rest = piPath.slice(WIN32_PI_BRIDGE_PREFIX.length);
  if (rest.startsWith('__unc__/')) {
    return win32.normalize(`\\\\${rest.slice('__unc__/'.length).replaceAll('/', '\\')}`);
  }
  if (/^[A-Za-z]:$/.test(rest)) {
    return `${rest}\\`;
  }
  return win32.normalize(rest);
}

export function restorePiBridgePathText(
  text: string,
  bridgedPath: string,
  displayPath: string,
): string {
  if (bridgedPath === displayPath || !text.includes(bridgedPath)) {
    return text;
  }
  return text.replaceAll(bridgedPath, displayPath);
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

type HomeSource = Pick<CoreToolHost, 'homedir'>;

function missingHomeError(path: string): Error {
  return new Error(
    `Cannot expand "~" in ${path}: this environment has no home directory. Use an absolute or workspace-relative path.`,
  );
}

function requireHome(host: HomeSource, path: string): string {
  const home = host.homedir();
  if (home === undefined) throw missingHomeError(path);
  return home;
}

/**
 * Expands a leading `~` / `~/` the way Pi's `normalizePath` does for its file
 * tools (unicode spaces and a leading `@` normalized first), but against the
 * given home instead of the process's. Other inputs are returned untouched so
 * Pi still applies its own normalization to them.
 */
export function expandHomePath(input: string, home: string | undefined): string {
  let normalized = input.replace(UNICODE_SPACES, ' ');
  if (normalized.startsWith('@')) normalized = normalized.slice(1);
  const winHome = home !== undefined && isWin32Workspace(home);
  const isTilde =
    normalized === '~' ||
    normalized.startsWith('~/') ||
    ((process.platform === 'win32' || winHome) && normalized.startsWith('~\\'));
  if (!isTilde) return input;
  if (home === undefined) throw missingHomeError(input);
  if (normalized === '~') return home;
  return (winHome ? win32.join : join)(home, normalized.slice(2));
}

/**
 * Lexical normalization for capture hints and read dispatch, aligned with
 * Pi's `resolveToCwd` input. It is not the read-before-write key: the
 * read ledger (file-read-ledger.ts) deliberately keys by realpath, so symlink
 * aliases of one file share a read record; the version check still catches
 * any change made through either alias.
 */
export function normalizeLocalExistingPath(
  absolutePath: string,
  resolveAbsolutePath: (path: string) => string = resolvePath,
): string {
  return resolveAbsolutePath(absolutePath);
}

/**
 * Best-effort absolute path used to pre-detect read dispatch extensions and
 * to look up write captures. Mirrors the common pieces of pi's
 * `normalizePath` (tilde expansion + absolute pass-through) without pulling
 * pi's private path-utils.
 */
export function resolveCandidatePath(
  input: string,
  workspaceRoot: string,
  host: HomeSource,
): string {
  const useWin32 = isWin32Workspace(workspaceRoot);
  const pathImpl = useWin32 ? win32 : { isAbsolute, resolve: resolvePath };
  let path = input;
  if (path === '~') {
    return normalizeLocalExistingPath(requireHome(host, input), pathImpl.resolve);
  }
  if (
    path.startsWith('~/') ||
    ((process.platform === 'win32' || useWin32) && path.startsWith('~\\'))
  ) {
    path = pathImpl.resolve(requireHome(host, input), path.slice(2));
  }
  return normalizeLocalExistingPath(
    pathImpl.isAbsolute(path) ? path : pathImpl.resolve(workspaceRoot, path),
    pathImpl.resolve,
  );
}

export function resolveSearchRoot(workspaceRoot: string, inputPath?: string): string {
  const pathImpl = isWin32Workspace(workspaceRoot) ? win32 : { isAbsolute, resolve: resolvePath };
  if (!inputPath?.trim()) return pathImpl.resolve(workspaceRoot);
  return pathImpl.isAbsolute(inputPath)
    ? pathImpl.resolve(inputPath)
    : pathImpl.resolve(workspaceRoot, inputPath);
}

/** rg working directory + positional search path for one grep invocation. */
export interface GrepTarget {
  cwd: string;
  searchPath: string;
}

export function isConnectorAvailabilityError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === 'ECONNECTOR_OFFLINE' ||
    code === 'ECONNECTOR_NOT_FOUND' ||
    code === 'ECONNECTOR_TIMEOUT'
  );
}

export function textResult(toolName: string, text: string): ToolResult {
  return {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
  };
}
