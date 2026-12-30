import os from 'node:os';
import path from 'node:path';

import { canonicalPath, isInside, type Protects } from './canonical-paths.js';
import type { RuntimeProtectedRoot } from './protected-roots.js';

/** What the Agent reads when a direct write to a live open database/socket is denied. */
const RUNTIME_STATE_DENIAL =
  'This path is a live SQLite database or runtime socket held open by the running MiniMax Code app. ' +
  'No Session may write, move or delete it while the app is running, in any permission mode, ' +
  'because modifying open WAL/database files corrupts active state. Reading or copying it out to ' +
  'a temporary path is fine. If the user needs the live database replaced, ask them to quit ' +
  'MiniMax Code first.';

/** What the Agent reads when a write to the prompt override files is denied. */
const PROMPT_OVERRIDE_DENIAL =
  'This path holds the prompt overrides MiniMax Code reads before every Turn (including Developer ' +
  'Tools > System Prompt). No Session may write, move or delete it, in any permission mode, and ' +
  'no rule can allow it. Reading it is fine. If the user wants it changed, they edit the file ' +
  'themselves outside MiniMax Code or in Developer Tools > System Prompt.';

/** What the Agent reads when a write to the permission policy files is denied. */
const PERMISSION_POLICY_DENIAL =
  'This path holds the permission rules MiniMax Code enforces on every tool call. No Session may ' +
  'write, move or delete it, in any permission mode, and no rule can allow it. Permission rules ' +
  'are changed only by the user through approval cards, /permission or Settings.';

/** What the user and Agent read when a write to sign-in or integration credentials asks for confirmation. */
const RUNTIME_CREDENTIAL_ASK_REASON =
  'This path holds MiniMax Code sign-in or integration credentials. Static allow rules, ' +
  'auto-classification, and bypass mode cannot silently approve modifying it; explicit user ' +
  'confirmation is required.';

/** Top-level directories held open by the running daemon/process (hard deny). */
const LIVE_RUNTIME_DIRECTORIES: ReadonlySet<string> = new Set(['run']);

/** Top-level credential directories requiring explicit user confirmation (Protected-Path ask). */
const CREDENTIAL_DIRECTORIES: ReadonlySet<string> = new Set([
  'auth',
  'cli-auth',
  'mcp-oauth',
  'credentials',
]);

/** Top-level credential files requiring explicit user confirmation (Protected-Path ask). */
const CREDENTIAL_FILES: ReadonlySet<string> = new Set([
  'local-runtime.auth.json',
  'codex-auth.json',
]);

/** A SQLite database and its WAL, shared-memory and rollback journal files. */
const DATABASE_FILE = /\.(?:sqlite|db)(?:-wal|-shm|-journal)?$/i;

/** Names a top-level glob is tested against for live runtime database/socket hard-deny. */
const LIVE_STATE_NAMES: readonly string[] = [
  'v2',
  ...LIVE_RUNTIME_DIRECTORIES,
  'runtime-state.sqlite',
  'runtime-state.sqlite-wal',
  'sqlite.db',
  'sqlite.db-shm',
];

/** Names a top-level glob is tested against for credential Protected-Path ask and sandbox mandatory denyRead. */
export const CREDENTIAL_STATE_NAMES: readonly string[] = [
  ...CREDENTIAL_DIRECTORIES,
  ...CREDENTIAL_FILES,
];

/** Names a permission-file glob is tested against: the policy file, its lock and temp writes. */
const PERMISSION_POLICY_NAMES: readonly string[] = [
  'permission.json',
  'permission.json.lock',
  'permission.json.tmp',
];

/**
 * Live database and process state held open by the running app (hard `deny`):
 * - `v2/sqlite/**` (excluding pre-migration `v2/sqlite/backups/**`), plus removing/moving `v2` itself
 * - `run/**`
 * - top-level `*.sqlite*` / `*.db*` files
 *
 * Non-database directories under `v2/` (`v2/sessions`, `v2/assets`, `v2/workspaces`,
 * `v2/observability`, `v2/plugin-dev`, `v2/plugin-data`, `v2/hook-data`, etc.) and
 * `background-tasks/` are NOT locked here; they follow ordinary permission policy.
 * @internal Exported only for focused tests.
 */
export const protectsRuntimeState: Protects = (root, target) => {
  const segments = segmentsBelow(root, target);
  return segments !== undefined && protectsLiveStateSegments(segments);
};

/**
 * Credential and token directories/files under the data directory (Protected-Path `ask`).
 * @internal Exported only for focused tests.
 */
export const protectsRuntimeCredentials: Protects = (root, target) => {
  const segments = segmentsBelow(root, target);
  return segments !== undefined && protectsCredentialSegments(segments);
};

function segmentsBelow(root: string, target: string): readonly string[] | undefined {
  const paths = /^[A-Za-z]:[\\/]/.test(root) ? path.win32 : path;
  const relative = paths.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) {
    return undefined;
  }
  return relative.split(/[\\/]+/).filter(Boolean);
}

function protectsLiveStateSegments(segments: readonly string[]): boolean {
  const [first, second, third] = segments;
  if (!first) return false;
  if (/[*?[]/.test(first)) {
    const pattern = globPattern(first);
    return LIVE_STATE_NAMES.some((name) => pattern.test(name));
  }
  const name = first.toLowerCase();
  if (name === 'v2') {
    // Deleting/moving `v2` itself destroys `v2/sqlite`. Below `v2/`, only `v2/sqlite/**`
    // (except `v2/sqlite/backups/**`) is live open database state.
    if (second === undefined) return true;
    if (!matchesSegment(second, 'sqlite')) return false;
    return third === undefined || matchesLiveSqliteEntry(third);
  }
  if (LIVE_RUNTIME_DIRECTORIES.has(name)) return true;
  return segments.length === 1 && DATABASE_FILE.test(name);
}

const LIVE_SQLITE_ENTRIES: readonly string[] = [
  'runtime-state.sqlite',
  'runtime-state.sqlite-wal',
  'runtime-state.sqlite-shm',
  'sqlite.db',
];

function matchesLiveSqliteEntry(segment: string): boolean {
  if (/[*?[]/.test(segment)) {
    const pattern = globPattern(segment);
    return LIVE_SQLITE_ENTRIES.some((entry) => pattern.test(entry));
  }
  return segment.toLowerCase() !== 'backups';
}

function protectsCredentialSegments(segments: readonly string[]): boolean {
  const [first] = segments;
  if (!first) return false;
  if (/[*?[]/.test(first)) {
    const pattern = globPattern(first);
    return CREDENTIAL_STATE_NAMES.some((name) => pattern.test(name));
  }
  const name = first.toLowerCase();
  if (CREDENTIAL_DIRECTORIES.has(name)) return true;
  return segments.length === 1 && (CREDENTIAL_FILES.has(name) || /\.auth\.json$/i.test(name));
}

/**
 * Hard-denied runtime state, prompt override, and permission policy roots
 * (`behavior: 'deny'`), enforced across every permission mode so an open SQLite
 * database cannot be corrupted and an Agent cannot rewrite its own system prompt
 * or permission policy.
 */
export function liveRuntimeStateProtectedRoots(
  dataDir: string,
  homeDir: string = os.homedir(),
): RuntimeProtectedRoot[] {
  return uniqueDataDirectories(dataDir, homeDir).flatMap((directory) => [
    {
      directory,
      behavior: 'deny' as const,
      protects: protectsRuntimeState,
      scripts: true,
      reason: RUNTIME_STATE_DENIAL,
    },
    {
      directory,
      behavior: 'deny' as const,
      protects: protectsPromptOverrides,
      scripts: true,
      reason: PROMPT_OVERRIDE_DENIAL,
    },
    {
      directory,
      behavior: 'deny' as const,
      protects: protectsPermissionPolicy,
      scripts: true,
      reason: PERMISSION_POLICY_DENIAL,
    },
  ]);
}

/**
 * Protected-Path `ask` roots (`behavior: 'ask'`): stored sign-in/integration
 * credentials. Static allow rules, auto-mode classification, and `bypassPermissions`
 * cannot silently approve them; explicit user confirmation is required (and
 * non-interactive `off` / `dontAsk` modes fail closed to `deny`).
 */
export function protectedRuntimeAskRoots(
  dataDir: string,
  homeDir: string = os.homedir(),
): RuntimeProtectedRoot[] {
  return uniqueDataDirectories(dataDir, homeDir).map((directory) => ({
    directory,
    behavior: 'ask' as const,
    protects: protectsRuntimeCredentials,
    scripts: true,
    reason: RUNTIME_CREDENTIAL_ASK_REASON,
  }));
}

/**
 * Complete protected-root set for the data directory and `~/.minimax`:
 * live open databases (`behavior: 'deny'`) plus Protected-Path `ask` entries.
 * @internal Exported only for focused tests.
 */
export function runtimeStateProtectedRoots(
  dataDir: string,
  homeDir: string = os.homedir(),
): RuntimeProtectedRoot[] {
  return [
    ...liveRuntimeStateProtectedRoots(dataDir, homeDir),
    ...protectedRuntimeAskRoots(dataDir, homeDir),
  ];
}

/**
 * Checks a concrete post-resolution write destination (such as an opaque `node_id`
 * `space_download` target resolved at execution time). Live databases are always
 * refused; Protected-Path `ask` targets are refused unless `allowProtectedAsk` is
 * true (e.g. `bypassPermissions` / `off` mode or already explicitly approved).
 */
export function findProtectedDestinationDenial(
  dataDir: string,
  destinationPath: string,
  homeDir: string = os.homedir(),
  options?: { readonly allowProtectedAsk?: boolean },
): string | undefined {
  const canonicalDestination = canonicalPath(path.resolve(destinationPath));
  const roots =
    options?.allowProtectedAsk === true
      ? liveRuntimeStateProtectedRoots(dataDir, homeDir)
      : runtimeStateProtectedRoots(dataDir, homeDir);
  for (const entry of roots) {
    const canonicalRoot = canonicalPath(path.resolve(entry.directory));
    const protects = entry.protects ?? isInside;
    if (protects(canonicalRoot, canonicalDestination)) {
      return entry.reason;
    }
  }
  return undefined;
}

function uniqueDataDirectories(dataDir: string, homeDir: string): string[] {
  const directories = [path.resolve(dataDir), path.resolve(homeDir, '.minimax')];
  return directories.filter(
    (directory, index) =>
      directories.findIndex((other) => path.relative(other, directory) === '') === index,
  );
}

/**
 * `internal/prompts/` below the data directory: the System Prompt override
 * and the other prompt override files the runtime reads.
 * @internal Exported only for focused tests.
 */
export const protectsPromptOverrides: Protects = (root, target) => {
  const [first, second] = segmentsBelow(root, target) ?? [];
  if (!first || !matchesSegment(first, 'internal')) return false;
  // `internal` itself holds the prompts directory: moving or deleting it removes them.
  return second === undefined || matchesSegment(second, 'prompts');
};

/**
 * Global, Agent-scoped and Session-scoped permission policy files (`permission.json`,
 * lockfiles and atomic-write temp files), plus the top-level `sessions/` directories
 * that hold Session permission restrictions. Literal `agents/` and `agents/<name>`
 * directory nodes and `sessions/<id>/workspace/**` stay with the ordinary policy.
 * @internal Exported only for focused tests.
 */
export const protectsPermissionPolicy: Protects = (root, target) => {
  const segments = segmentsBelow(root, target);
  return segments !== undefined && protectsPermissionPolicySegments(segments);
};

function protectsPermissionPolicySegments(segments: readonly string[]): boolean {
  const [first, second, third] = segments;
  if (!first) return false;
  if (segments.length === 1) {
    return matchesPermissionPolicyFile(first) || matchesSegment(first, 'sessions');
  }
  if (matchesSegment(first, 'sessions')) {
    return protectsSessionPermissionSegments(segments.length, third);
  }
  if (matchesSegment(first, 'agents')) {
    return protectsAgentPermissionSegments(segments.length, second, third);
  }
  return false;
}

function protectsSessionPermissionSegments(length: number, third: string | undefined): boolean {
  if (length === 2) return true;
  return length === 3 && third !== undefined && matchesPermissionPolicyFile(third);
}

function protectsAgentPermissionSegments(
  length: number,
  second: string | undefined,
  third: string | undefined,
): boolean {
  if (length === 2) return second !== undefined && /[*?[]/.test(second);
  return length === 3 && third !== undefined && matchesPermissionPolicyFile(third);
}

function matchesPermissionPolicyFile(segment: string): boolean {
  if (/[*?[]/.test(segment)) {
    const pattern = globPattern(segment);
    return PERMISSION_POLICY_NAMES.some((name) => pattern.test(name));
  }
  const lower = segment.toLowerCase();
  return lower === 'permission.json' || lower.startsWith('permission.json.');
}

function matchesSegment(segment: string, name: string): boolean {
  return /[*?[]/.test(segment) ? globPattern(segment).test(name) : segment.toLowerCase() === name;
}

function globPattern(segment: string): RegExp {
  const normalized = segment.replace(/\[!(?=[^\]]*\])/g, '[^');
  const body = [...normalized].map(translateGlobChar).join('');
  try {
    return new RegExp(`^${body}$`, 'i');
  } catch {
    // An unbalanced class cannot be read; treat it as matching anything.
    return /^/;
  }
}

function translateGlobChar(char: string): string {
  if (char === '*') return '.*';
  if (char === '?') return '.';
  if (char === '[' || char === ']' || char === '^') return char;
  return char.replace(/[.+^$(){}|\\]/g, '\\$&');
}
