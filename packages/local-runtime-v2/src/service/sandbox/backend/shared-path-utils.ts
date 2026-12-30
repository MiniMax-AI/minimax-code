import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import type { SandboxAllowedAuthBrokerEndpoint } from './types.js';

const AUTH_LEASE_SOCKET_NAME = 'mcode-auth-lease-v1.sock';
const AUTH_LEASE_CAPABILITY_NAME = 'mcode-auth-lease-v1.cap';
const BROKER_INSTANCE_DIR_RE = /^mt-[A-Za-z0-9_-]+$/;

/**
 * Resolve a path whose leaf may not exist yet by canonicalizing its deepest
 * existing ancestor directory (`realpath`) so macOS `/tmp` -> `/private/tmp`
 * symlinks cannot bypass literal Seatbelt `subpath` / `path-literal` filters.
 */
export async function canonicalizeTargetVariants(candidate: string): Promise<string[]> {
  if (!candidate || !isAbsolute(candidate)) return [];
  const lexical = resolve(candidate);
  const tail: string[] = [];
  let cursor = lexical;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = await realpath(cursor);
      const joined = tail.length > 0 ? join(real, ...tail.reverse()) : real;
      return lexical === joined ? [lexical] : [lexical, joined];
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return [lexical];
      tail.push(cursor.slice(parent === '/' ? 1 : parent.length + 1));
      cursor = parent;
    }
  }
  return [lexical];
}

export async function expandCanonicalTargetVariants(items: readonly string[]): Promise<string[]> {
  const expanded = await Promise.all(items.map((item) => canonicalizeTargetVariants(item)));
  return [...new Set(expanded.flat())];
}

export async function collectAllowedBrokerRunRoots(
  extraDataDirs: readonly (string | undefined)[],
  homeOverride?: string,
): Promise<Set<string>> {
  const home = homeOverride && isAbsolute(homeOverride) ? homeOverride : homedir();
  const rawDirs = [
    ...extraDataDirs.filter((d): d is string => Boolean(d && isAbsolute(d))),
    ...(home && isAbsolute(home) ? [join(home, '.minimax')] : []),
  ];
  const uniqueRunRoots = [...new Set(rawDirs.map((dir) => join(resolve(dir), 'run')))];
  return new Set(await expandCanonicalTargetVariants(uniqueRunRoots));
}

function isWithinAllowedBrokerRunRoot(
  brokerDir: string,
  allowedRunRoots: ReadonlySet<string>,
): boolean {
  const normalized = resolve(brokerDir);
  if (allowedRunRoots.has(normalized)) return true;
  return (
    BROKER_INSTANCE_DIR_RE.test(basename(normalized)) && allowedRunRoots.has(dirname(normalized))
  );
}

function hasValidAuthBrokerLeafShape(candidate: SandboxAllowedAuthBrokerEndpoint): boolean {
  if (!isAbsolute(candidate.socketPath) || !isAbsolute(candidate.capabilityFile)) return false;
  if (basename(candidate.socketPath) !== AUTH_LEASE_SOCKET_NAME) return false;
  if (basename(candidate.capabilityFile) !== AUTH_LEASE_CAPABILITY_NAME) return false;
  return resolve(dirname(candidate.socketPath)) === resolve(dirname(candidate.capabilityFile));
}

function isRealBrokerStatTriplet(
  dirStat: Awaited<ReturnType<typeof lstat>>,
  sockStat: Awaited<ReturnType<typeof lstat>>,
  capStat: Awaited<ReturnType<typeof lstat>>,
): boolean {
  const validDir = !dirStat.isSymbolicLink() && dirStat.isDirectory();
  const validSock = !sockStat.isSymbolicLink() && sockStat.isSocket();
  const validCap = !capStat.isSymbolicLink() && capStat.isFile();
  return validDir && validSock && validCap;
}

/**
 * Shared validation for both Desktop launcher-discovered and TUI `baseEnv`
 * `mcode-tools` OAuth Lease Broker endpoints before emitting narrow Seatbelt
 * `path-literal` / `literal` carve-outs.
 */
export async function validateAuthBrokerEndpointCandidate(
  candidate: SandboxAllowedAuthBrokerEndpoint,
  allowedRunRoots: ReadonlySet<string>,
): Promise<SandboxAllowedAuthBrokerEndpoint | undefined> {
  if (!hasValidAuthBrokerLeafShape(candidate)) return undefined;
  const brokerDir = resolve(dirname(candidate.socketPath));
  if (!isWithinAllowedBrokerRunRoot(brokerDir, allowedRunRoots)) return undefined;
  try {
    const [dirStat, sockStat, capStat, realBrokerDir] = await Promise.all([
      lstat(brokerDir),
      lstat(candidate.socketPath),
      lstat(candidate.capabilityFile),
      realpath(brokerDir),
    ]);
    if (!isRealBrokerStatTriplet(dirStat, sockStat, capStat)) return undefined;
    if (!isWithinAllowedBrokerRunRoot(realBrokerDir, allowedRunRoots)) return undefined;
    return {
      socketPath: join(realBrokerDir, AUTH_LEASE_SOCKET_NAME),
      capabilityFile: join(realBrokerDir, AUTH_LEASE_CAPABILITY_NAME),
    };
  } catch {
    return undefined;
  }
}
