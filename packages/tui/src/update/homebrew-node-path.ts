import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { supportsTuiNodeVersion } from '../build-info.js';
import { compareMcodeVersions } from './release.js';

export type NodeToolchainProbeCache = Map<string, ProbedNodeToolchain | null>;

// Homebrew installs every Node formula into a versioned keg
// (<prefix>/Cellar/<formula>/<version>/...) that `brew upgrade` deletes, while the
// formula-managed <prefix>/opt/<formula> symlink always tracks the installed keg.
// The prefix differs per platform and user (/opt/homebrew, /usr/local,
// /home/linuxbrew/.linuxbrew, ~/.linuxbrew, custom prefixes), so it is derived
// from the Cellar segment instead of being listed.
const HOMEBREW_NODE_KEG_PATH =
  /^(?<prefix>\/.+?)\/Cellar\/(?<formula>node(?:@\d+(?:\.\d+)*)?)\/[^/]+\/(?<tail>.+)$/u;
const HOMEBREW_NODE_OPT_PATH = /^\/.+?\/opt\/node(?:@\d+(?:\.\d+)*)?\/.+$/u;
const VERSION_MANAGER_NODE_BIN_PATH =
  /^(?<root>\/.+?)\/(?<dir>installs\/node(?:js)?|versions\/node|node-versions|tools\/image\/node)\/(?<version>[^/]+)\/(?<tail>(?:installation\/)?bin\/[^/]+)$/u;
const VERSION_MANAGER_INSTALL_PATH =
  /^(?<root>\/.+?)\/(?<dir>installs\/node(?:js)?|versions\/node|node-versions|tools\/image\/node)\/(?<version>[^/]+)\/(?<instPrefix>installation\/)?(?<entry>bin\/[^/]+|(?:(?:lib|lib64)\/)?node_modules\/npm\/bin\/npm-cli\.js)$/u;
const VERSION_MANAGER_SHIM_PATH =
  /^(?<root>\/.+?)\/(?<shimDir>shims|(?:mise|asdf|nvm|fnm|\.volta)\/bin)\/(?<command>node|npm)$/u;
const VERSION_SEGMENT_PATTERN = /^v?(?<core>\d+\.\d+\.\d+)$/u;

export function isVersionManagerNodePath(file: string): boolean {
  return VERSION_MANAGER_NODE_BIN_PATH.test(file);
}

export function isExecutableToolchainFile(
  file: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locates the `npm-cli.js` bundled next to a Node/npm `bin` directory across
 * Unix (`../lib/node_modules`, `../lib64/node_modules`) and Windows (`node_modules`) layouts.
 */
export function findBundledNpmCli(binDirectory: string): string | undefined {
  return [
    path.join(binDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(binDirectory, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(binDirectory, '..', 'lib64', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find((candidate) => {
    try {
      return existsSync(candidate) && statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Maps a Node toolchain path (node, npm, ...) to the stable Homebrew
 * `opt/<formula>` path when it lives in, or resolves into, a versioned Cellar
 * keg. Every path that outlives the current process (release launchers and the
 * install receipt) must go through this so that `brew upgrade` cannot strand it.
 *
 * - A live path is replaced only when the opt path resolves to the same file.
 * - A recorded keg path that `brew upgrade` already removed heals to the same
 *   formula's opt path, which is the keg's successor.
 * - Everything else (version managers, managed runtimes, Windows) is unchanged.
 */
export function stableHomebrewNodeToolchainPath(file: string): string {
  // Already the formula-managed path; keep how the caller spelled its prefix.
  if (HOMEBREW_NODE_OPT_PATH.test(file)) return file;
  const target = resolveFile(file);
  if (target === undefined) {
    const candidate = homebrewOptPath(file);
    return candidate && isExecutableFile(candidate) ? candidate : file;
  }
  // Resolve the directory first so npm keeps its command name instead of
  // turning into npm-cli.js; fully resolve only when the command name survives.
  const resolvedDirectory = resolveDirectory(file);
  const sources = [file, resolvedDirectory];
  if (path.basename(target) === path.basename(file)) sources.push(target);
  for (const source of sources) {
    const candidate = source === undefined ? undefined : homebrewOptPath(source, file);
    if (!candidate) continue;
    if (resolveFile(candidate) === target) return candidate;
  }
  return file;
}

/** The running Node, mapped to its stable Homebrew path when applicable. */
export function stableProcessNodeExecutable(): string {
  return stableHomebrewNodeToolchainPath(process.execPath);
}

/**
 * Heals a recorded Node toolchain path (node, npm, or bundled npm-cli.js) after
 * `brew upgrade` or a version-manager upgrade/prune (mise, asdf, nvm, fnm, volta)
 * deleted the versioned directory recorded in `install.json`, or when `install.json`
 * directly recorded a script-based manager `shims/npm` that lacks an adjacent
 * `npm-cli.js`.
 *
 * Never returns a dynamic `shims/node` path for persistence: probing a shim
 * resolves directly to the concrete versioned `bin/node` binary (`process.execPath`)
 * so subsequent launches stay pinned to a fixed Node major ABI even if the user
 * later switches directory-local `.tool-versions` / `.nvmrc` to an older Node.
 */
export function healRecordedNodeToolchainPath(
  file: string,
  companionNodeExecutable?: string,
  probeCache: NodeToolchainProbeCache = new Map(),
): string {
  const homebrewStable = stableHomebrewNodeToolchainPath(file);
  const shimGroups = VERSION_MANAGER_SHIM_PATH.exec(homebrewStable)?.groups;
  const isLiveManagerShim =
    shimGroups !== undefined &&
    isExecutableFile(homebrewStable) &&
    (shimGroups.command === 'node' || !hasBindableNpmCli(homebrewStable));

  if (!isLiveManagerShim) {
    if (homebrewStable !== file) return homebrewStable;
    if (path.posix.basename(homebrewStable) === 'npm-cli.js') {
      if (isRegularFile(homebrewStable)) return homebrewStable;
    } else if (isExecutableFile(homebrewStable)) {
      return homebrewStable;
    }
  }

  const companionMajor = companionNodeExecutable
    ? extractVersionManagerMajor(companionNodeExecutable)
    : undefined;

  if (shimGroups?.root && shimGroups.shimDir && shimGroups.command) {
    if (shimGroups.command === 'npm' && companionNodeExecutable) {
      const fromCompanion = resolveBindableNpmFromCompanionNode(
        companionNodeExecutable,
        probeCache,
      );
      if (fromCompanion) return fromCompanion;
    }
    const shimBase = `${shimGroups.root}/${shimGroups.shimDir}`;
    const healed = healAliasOrShimCandidate(
      `${shimBase}/${shimGroups.command}`,
      `${shimBase}/node`,
      shimGroups.command,
      companionMajor,
      probeCache,
    );
    return healed ?? homebrewStable;
  }

  const groups = VERSION_MANAGER_INSTALL_PATH.exec(file)?.groups;
  if (!groups?.root || !groups.dir || !groups.version || !groups.entry) {
    return file;
  }
  const major = /^v?(?<major>\d+)\./u.exec(groups.version)?.groups?.major ?? companionMajor;
  const versionsRoot = `${groups.root}/${groups.dir}`;
  const instPrefix = groups.instPrefix ?? '';
  const isNpmCliEntry = path.posix.basename(groups.entry) === 'npm-cli.js';
  const commandName = isNpmCliEntry ? 'npm' : path.posix.basename(groups.entry);
  const binTail = `${instPrefix}bin/${commandName}`;

  if (commandName === 'npm' && companionNodeExecutable) {
    const fromCompanion = resolveBindableNpmFromCompanionNode(companionNodeExecutable, probeCache);
    if (fromCompanion) return fromCompanion;
  }

  for (const versionDir of supportedInstalledVersionDirs(versionsRoot, major)) {
    const binCandidate = `${versionDir}/${binTail}`;
    if (commandName === 'npm') {
      if (isExecutableFile(binCandidate)) return binCandidate;
      const bundledCli = findBundledNpmCli(`${versionDir}/${instPrefix}bin`);
      if (bundledCli) return bundledCli;
      continue;
    }
    if (isExecutableFile(binCandidate)) return binCandidate;
  }

  const aliasDirs = [
    ...(major ? [`${versionsRoot}/${major}`, `${versionsRoot}/v${major}`] : []),
    `${versionsRoot}/current`,
    `${versionsRoot}/default`,
  ];
  for (const aliasDir of aliasDirs) {
    const healed = healAliasOrShimCandidate(
      `${aliasDir}/${binTail}`,
      `${aliasDir}/${instPrefix}bin/node`,
      commandName,
      major,
      probeCache,
    );
    if (healed) return healed;
  }

  for (const shimDir of [`${groups.root}/shims`, `${groups.root}/bin`]) {
    const healed = healAliasOrShimCandidate(
      `${shimDir}/${commandName}`,
      `${shimDir}/node`,
      commandName,
      major,
      probeCache,
    );
    if (healed) return healed;
  }

  return file;
}

function extractVersionManagerMajor(nodeFile: string): string | undefined {
  const version = VERSION_MANAGER_INSTALL_PATH.exec(nodeFile)?.groups?.version;
  return version ? /^v?(?<major>\d+)\./u.exec(version)?.groups?.major : undefined;
}

function resolveBindableNpmFromCompanionNode(
  companionNodeExecutable: string,
  probeCache: NodeToolchainProbeCache,
): string | undefined {
  if (!VERSION_MANAGER_INSTALL_PATH.test(companionNodeExecutable)) return undefined;
  const healedNode = isExecutableFile(companionNodeExecutable)
    ? companionNodeExecutable
    : healRecordedNodeToolchainPath(companionNodeExecutable, undefined, probeCache);
  if (!isExecutableFile(healedNode)) return undefined;
  return findBindableNpmInBinDir(path.dirname(healedNode));
}

function findBindableNpmInBinDir(binDir: string): string | undefined {
  const adjacentNpm = path.join(binDir, 'npm');
  if (isExecutableFile(adjacentNpm) && hasBindableNpmCli(adjacentNpm)) {
    return stableHomebrewNodeToolchainPath(adjacentNpm);
  }
  const npmCli = findBundledNpmCli(binDir);
  return npmCli ? stableHomebrewNodeToolchainPath(npmCli) : undefined;
}

function supportedInstalledVersionDirs(
  versionsRoot: string,
  preferredMajor: string | undefined,
): string[] {
  if (!preferredMajor) return [];
  try {
    return readdirSync(versionsRoot)
      .flatMap((entry) => {
        const core = VERSION_SEGMENT_PATTERN.exec(entry)?.groups?.core;
        if (!core || !supportsTuiNodeVersion(core)) return [];
        if (core.split('.')[0] !== preferredMajor) return [];
        return [{ entry, core }];
      })
      .sort(
        (left, right) =>
          compareMcodeVersions(right.core, left.core) || right.entry.localeCompare(left.entry),
      )
      .map(({ entry }) => `${versionsRoot}/${entry}`);
  } catch {
    return [];
  }
}

function healAliasOrShimCandidate(
  candidate: string,
  siblingNode: string,
  commandName: string,
  requiredMajor: string | undefined,
  probeCache: NodeToolchainProbeCache,
): string | undefined {
  if (commandName === 'npm') {
    if (isExecutableFile(candidate) && hasBindableNpmCli(candidate)) {
      if (
        !isExecutableFile(siblingNode) ||
        probeNodeToolchain(siblingNode, requiredMajor, probeCache) !== undefined
      ) {
        return stableHomebrewNodeToolchainPath(candidate);
      }
    }
    const probed = probeNodeToolchain(siblingNode, requiredMajor, probeCache);
    return probed ? findBindableNpmInBinDir(probed.binDir) : undefined;
  }

  if (!isExecutableFile(candidate)) return undefined;
  if (commandName === 'node') {
    const probed = probeNodeToolchain(candidate, requiredMajor, probeCache);
    if (!probed) return undefined;
    return stableHomebrewNodeToolchainPath(probed.execPath);
  }

  return candidate;
}

export interface ProbedNodeToolchain {
  readonly version: string;
  readonly execPath: string;
  readonly binDir: string;
}

function probeNodeToolchain(
  nodeCandidate: string,
  requiredMajor: string | undefined,
  probeCache: NodeToolchainProbeCache,
): ProbedNodeToolchain | undefined {
  const cacheKey = `${nodeCandidate}\0${requiredMajor ?? ''}`;
  if (probeCache.has(cacheKey)) {
    return probeCache.get(cacheKey) ?? undefined;
  }
  if (!isExecutableFile(nodeCandidate)) {
    probeCache.set(cacheKey, null);
    return undefined;
  }
  try {
    const output = execFileSync(
      nodeCandidate,
      [
        '-e',
        'process.stdout.write(JSON.stringify({ version: process.versions.node, execPath: process.execPath }));',
      ],
      {
        encoding: 'utf8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        env: process.env,
      },
    );
    const parsed = JSON.parse(output.trim()) as {
      version?: unknown;
      execPath?: unknown;
    };
    if (
      typeof parsed.version !== 'string' ||
      !supportsTuiNodeVersion(parsed.version) ||
      typeof parsed.execPath !== 'string' ||
      !path.isAbsolute(parsed.execPath) ||
      !isExecutableFile(parsed.execPath)
    ) {
      probeCache.set(cacheKey, null);
      return undefined;
    }
    if (requiredMajor !== undefined && parsed.version.split('.')[0] !== requiredMajor) {
      probeCache.set(cacheKey, null);
      return undefined;
    }
    const execBinDir = path.dirname(parsed.execPath);
    const resolvedExecPath = resolveFile(parsed.execPath) ?? parsed.execPath;
    // Require `execBinDir/node` to resolve to this exact probed runtime so `PATH` prepending
    // during `npm install` lifecycle scripts (`node ./verify-native-install.mjs`) can never
    // invoke a different `node` binary in the same directory.
    const sameDirNamedNode = path.join(execBinDir, 'node');
    if (
      !isExecutableFile(sameDirNamedNode) ||
      (resolveFile(sameDirNamedNode) ?? sameDirNamedNode) !== resolvedExecPath
    ) {
      probeCache.set(cacheKey, null);
      return undefined;
    }
    const result: ProbedNodeToolchain = {
      version: parsed.version,
      execPath: parsed.execPath,
      binDir: execBinDir,
    };
    probeCache.set(cacheKey, result);
    return result;
  } catch {
    probeCache.set(cacheKey, null);
    return undefined;
  }
}

function hasBindableNpmCli(npmExecutable: string): boolean {
  const resolved = resolveFile(npmExecutable);
  if (!resolved) return false;
  if (path.basename(resolved) === 'npm-cli.js') return isRegularFile(resolved);
  return findBundledNpmCli(path.dirname(resolved)) !== undefined;
}

function homebrewOptPath(source: string, original = source): string | undefined {
  const groups = HOMEBREW_NODE_KEG_PATH.exec(source)?.groups;
  if (!groups?.prefix || !groups.formula || !groups.tail) return undefined;
  const prefix = lexicalAncestor(original, groups.prefix) ?? groups.prefix;
  return `${prefix}/opt/${groups.formula}/${groups.tail}`;
}

// Prefer the caller's spelling of the Homebrew prefix when it reaches the
// resolved prefix through a symlinked ancestor (/var -> /private/var on macOS,
// /home -> /var/home on image-based Linux).
function lexicalAncestor(file: string, resolvedPrefix: string): string | undefined {
  for (let current = path.dirname(file); ; current = path.dirname(current)) {
    if (current === resolvedPrefix || resolveDirectoryPath(current) === resolvedPrefix) {
      return current;
    }
    if (path.dirname(current) === current) return undefined;
  }
}

function resolveDirectoryPath(directory: string): string | undefined {
  try {
    return realpathSync(directory);
  } catch {
    return undefined;
  }
}

function resolveFile(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

function resolveDirectory(file: string): string | undefined {
  try {
    return path.join(realpathSync(path.dirname(file)), path.basename(file));
  } catch {
    return undefined;
  }
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(file: string): boolean {
  return isExecutableToolchainFile(file);
}
