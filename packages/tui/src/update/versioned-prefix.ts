import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  findBundledNpmCli,
  healRecordedNodeToolchainPath,
  isExecutableToolchainFile,
  isVersionManagerNodePath,
  stableHomebrewNodeToolchainPath,
} from './homebrew-node-path.js';
import type { McodeNpmDistTag, McodeNpmPackageName } from './install-source.js';
import {
  readMcodePrefixPackageMetadata,
  type McodePrefixPackageMetadata,
} from './prefix-update.js';

const RELEASES_DIRECTORY = 'releases';
const CURRENT_FILE = 'current';
const UPDATE_LOCK_DIRECTORY = '.mcode-update.lock';
const LAYOUT_VERSION = 2;

type McodePlatformPath = typeof path.posix | typeof path.win32;

export interface McodeVersionedPrefixActivation {
  readonly stagingPrefix: string;
  readonly activePrefix: string;
  readonly packageName: McodeNpmPackageName;
  readonly expectedVersion: string;
  readonly runtimeExecutable: string;
  readonly npmExecutable: string;
  readonly registry: string;
  readonly distTag?: McodeNpmDistTag;
}

export interface McodeVersionedPrefixReleaseOwner {
  readonly activePrefix: string;
  readonly packageName: McodeNpmPackageName;
  readonly runtimeExecutable: string;
  readonly recordedRuntimeExecutable?: string;
  readonly npmExecutable: string;
  readonly registry: string;
  readonly distTag?: McodeNpmDistTag;
}

const RELEASE_KEY_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]*$/u;

export function createMcodeVersionedPrefixStagingPrefix(
  activePrefix: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const platformPath = platformPathFor(platform);
  return platformPath.join(
    activePrefix,
    RELEASES_DIRECTORY,
    `.staging-${version}-${process.pid}-${randomUUID()}`,
  );
}

export function prepareMcodeVersionedPrefixStaging(stagingPrefix: string): void {
  mkdirSync(stagingPrefix, { recursive: true, mode: 0o700 });
}

export function acquireMcodeVersionedPrefixUpdateLock(activePrefix: string): () => void {
  const lockDirectory = path.join(activePrefix, UPDATE_LOCK_DIRECTORY);
  mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
  const claimName = `${String(process.pid)}-${randomUUID()}.claim`;
  const claimFile = path.join(lockDirectory, claimName);
  writeFileSync(claimFile, 'choosing\n', { flag: 'wx', mode: 0o600 });
  try {
    const ticket =
      Math.max(0, ...readLiveUpdateClaims(lockDirectory).map((claim) => claim.ticket ?? 0)) + 1;
    writeAtomicText(claimFile, `${String(ticket)}\n`, 0o600);
    const blocked = readLiveUpdateClaims(lockDirectory).some(
      (claim) =>
        claim.name !== claimName &&
        (claim.ticket === undefined ||
          claim.ticket < ticket ||
          (claim.ticket === ticket &&
            (claim.pid < process.pid ||
              (claim.pid === process.pid && claim.name.localeCompare(claimName) < 0)))),
    );
    if (blocked) throw new Error('Another MCode update is already running.');
  } catch (error) {
    rmSync(claimFile, { force: true });
    throw error;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    rmSync(claimFile, { force: true });
  };
}

export function activateMcodeVersionedPrefixInstall(
  requestedActivation: McodeVersionedPrefixActivation,
  platform: NodeJS.Platform = process.platform,
): string {
  const activation = withStableToolchain(requestedActivation);
  const platformPath = platformPathFor(platform);
  const releasesRoot = platformPath.join(activation.activePrefix, RELEASES_DIRECTORY);
  const stagingMetadata = readExpectedMetadata(activation.stagingPrefix, activation, platform);

  // A release is complete before it becomes visible under releases/<release-key>.
  // Launchers use paths relative to the release root so the staged directory can be renamed.
  writeVersionedReleaseLaunchers(
    activation.stagingPrefix,
    stagingMetadata,
    activation.runtimeExecutable,
    platform,
  );
  assertVersionedRelease(activation.stagingPrefix, activation, platform);

  mkdirSync(releasesRoot, { recursive: true, mode: 0o700 });
  let releaseKey = activation.expectedVersion;
  let releasePrefix = platformPath.join(releasesRoot, releaseKey);
  if (existsSync(releasePrefix)) {
    // Never select bytes that did not pass this update attempt's full staging validation.
    releaseKey = `${activation.expectedVersion}-repair-${randomUUID()}`;
    releasePrefix = platformPath.join(releasesRoot, releaseKey);
  }
  renameSync(activation.stagingPrefix, releasePrefix);
  assertVersionedRelease(releasePrefix, activation, platform);

  writeVersionedInstallReceipt(activation, platform);
  if (!versionedRootLaunchersAreValid(activation.activePrefix, platform)) {
    writeVersionedRootLaunchers(activation.activePrefix, platform);
  }
  // The pointer is the commit point and is written only after the selected release and root
  // launchers are complete.
  writeAtomicText(
    platformPath.join(activation.activePrefix, CURRENT_FILE),
    `${releaseKey}\n`,
    0o600,
  );
  return releasePrefix;
}

/** Validates an immutable release completely before moving the formal current pointer. */
export function activateMcodeVersionedPrefixRelease(
  owner: McodeVersionedPrefixReleaseOwner,
  releaseKey: string,
  platform: NodeJS.Platform = process.platform,
): string {
  assertReleaseKey(releaseKey);
  const platformPath = platformPathFor(platform);
  const releasePrefix = platformPath.join(owner.activePrefix, RELEASES_DIRECTORY, releaseKey);
  const metadata = readMcodePrefixPackageMetadata(releasePrefix, owner.packageName, platform);
  const activation = releaseActivation(owner, releasePrefix, metadata.version);
  const matchedRuntimeExecutable = assertVersionedRelease(releasePrefix, activation, platform, {
    allowLegacyLauncherTemplate: true,
    allowEmbeddedLauncherRuntimeRecovery: true,
    recordedRuntimeExecutable: owner.recordedRuntimeExecutable,
  });
  // Persist the runtime path embedded in the selected immutable launcher so a rollback to a
  // release whose pinned version-manager directory was pruned keeps `recordedNodeExecutable`
  // aligned with the launcher on disk and heals again cleanly on subsequent reads.
  const receiptActivation =
    matchedRuntimeExecutable === activation.runtimeExecutable
      ? activation
      : {
          ...activation,
          runtimeExecutable: matchedRuntimeExecutable,
          npmExecutable: resolveRollbackNpmExecutable(
            activation.npmExecutable,
            matchedRuntimeExecutable,
            platform,
          ),
        };
  if (!installReceiptMatches(receiptActivation, platform)) {
    writeVersionedInstallReceipt(receiptActivation, platform);
  }
  if (!versionedRootLaunchersAreValid(owner.activePrefix, platform)) {
    writeVersionedRootLaunchers(owner.activePrefix, platform);
  }
  writeAtomicText(platformPath.join(owner.activePrefix, CURRENT_FILE), `${releaseKey}\n`, 0o600);
  return releasePrefix;
}

export function validateMcodeVersionedPrefixRelease(
  owner: McodeVersionedPrefixReleaseOwner,
  releaseKey: string,
  platform: NodeJS.Platform = process.platform,
): void {
  assertReleaseKey(releaseKey);
  const prefix = platformPathFor(platform).join(owner.activePrefix, RELEASES_DIRECTORY, releaseKey);
  const metadata = readMcodePrefixPackageMetadata(prefix, owner.packageName, platform);
  assertVersionedRelease(prefix, releaseActivation(owner, prefix, metadata.version), platform, {
    allowLegacyLauncherTemplate: true,
    recordedRuntimeExecutable: owner.recordedRuntimeExecutable,
  });
}

function releaseActivation(
  owner: McodeVersionedPrefixReleaseOwner,
  releasePrefix: string,
  expectedVersion: string,
): McodeVersionedPrefixActivation {
  return withStableToolchain({
    stagingPrefix: releasePrefix,
    activePrefix: owner.activePrefix,
    packageName: owner.packageName,
    expectedVersion,
    runtimeExecutable: owner.runtimeExecutable,
    npmExecutable: owner.npmExecutable,
    registry: owner.registry,
    distTag: owner.distTag,
  });
}

// Launchers and the receipt outlive this process; never persist a Homebrew
// Cellar keg path that `brew upgrade` would delete.
function withStableToolchain(
  activation: McodeVersionedPrefixActivation,
): McodeVersionedPrefixActivation {
  return {
    ...activation,
    runtimeExecutable: stableHomebrewNodeToolchainPath(activation.runtimeExecutable),
    npmExecutable: stableHomebrewNodeToolchainPath(activation.npmExecutable),
  };
}

function assertReleaseKey(releaseKey: string): void {
  if (!RELEASE_KEY_PATTERN.test(releaseKey)) {
    throw new Error(`Invalid MCode release key: ${releaseKey}`);
  }
}

function readExpectedMetadata(
  prefix: string,
  activation: McodeVersionedPrefixActivation,
  platform: NodeJS.Platform,
): McodePrefixPackageMetadata {
  const metadata = readMcodePrefixPackageMetadata(prefix, activation.packageName, platform);
  if (metadata.version !== activation.expectedVersion) {
    throw new Error(
      `MCode release contains ${metadata.version}; expected ${activation.expectedVersion}.`,
    );
  }
  return metadata;
}

function assertVersionedRelease(
  releasePrefix: string,
  activation: McodeVersionedPrefixActivation,
  platform: NodeJS.Platform,
  options: {
    readonly allowLegacyLauncherTemplate?: boolean;
    readonly allowEmbeddedLauncherRuntimeRecovery?: boolean;
    readonly recordedRuntimeExecutable?: string;
  } = {},
): string {
  const metadata = readExpectedMetadata(releasePrefix, activation, platform);
  if (!isExecutableToolchainFile(activation.runtimeExecutable, platform)) {
    throw new Error('MCode versioned launcher runtime is missing.');
  }
  const candidates: {
    readonly runtimeExecutable: string;
    readonly launchers: ReadonlyMap<string, string>;
  }[] = [
    {
      runtimeExecutable: activation.runtimeExecutable,
      launchers: versionedReleaseLauncherContents(
        releasePrefix,
        metadata,
        activation.runtimeExecutable,
        platform,
        'current',
      ),
    },
  ];
  if (options.allowLegacyLauncherTemplate) {
    candidates.push({
      runtimeExecutable: activation.runtimeExecutable,
      launchers: versionedReleaseLauncherContents(
        releasePrefix,
        metadata,
        activation.runtimeExecutable,
        platform,
        'legacy-v1',
      ),
    });
  }
  const explicitRecordedRuntime = options.recordedRuntimeExecutable
    ? stableHomebrewNodeToolchainPath(options.recordedRuntimeExecutable)
    : undefined;
  const embeddedLauncherRuntime = options.allowEmbeddedLauncherRuntimeRecovery
    ? readHealedEmbeddedLauncherRuntime(releasePrefix, platform)
    : undefined;
  const recordedRuntime = embeddedLauncherRuntime ?? explicitRecordedRuntime;
  if (recordedRuntime && recordedRuntime !== activation.runtimeExecutable) {
    const recordedExists = isExecutableToolchainFile(recordedRuntime, platform);
    // When the recorded Node binary was pruned, only a version-manager v2 fallback launcher
    // can actually locate the healed same-major runtime and start; a legacy-v1 launcher without
    // fallback would exit 127 and must not be reported as runnable.
    if (recordedExists || isVersionManagerNodePath(recordedRuntime)) {
      candidates.push({
        runtimeExecutable: recordedRuntime,
        launchers: versionedReleaseLauncherContents(
          releasePrefix,
          metadata,
          recordedRuntime,
          platform,
          'current',
          { skipRuntimeExistsCheck: !recordedExists },
        ),
      });
    }
    if (options.allowLegacyLauncherTemplate && recordedExists) {
      candidates.push({
        runtimeExecutable: recordedRuntime,
        launchers: versionedReleaseLauncherContents(
          releasePrefix,
          metadata,
          recordedRuntime,
          platform,
          'legacy-v1',
        ),
      });
    }
  }
  const primary = candidates[0]!.launchers;
  const actualByFile = new Map<string, string>();
  for (const [file] of primary) {
    actualByFile.set(file, readFileSync(file, 'utf8'));
  }
  const matchedCandidate = candidates.find(({ launchers }) => {
    for (const [file, actual] of actualByFile) {
      if (launchers.get(file) !== actual) return false;
    }
    return true;
  });
  if (!matchedCandidate) {
    const invalidFile =
      [...actualByFile.entries()].find(([file, actual]) => primary.get(file) !== actual)?.[0] ??
      [...primary.keys()][0]!;
    throw new Error(`MCode release launcher is invalid: ${invalidFile}`);
  }
  return matchedCandidate.runtimeExecutable;
}
function writeVersionedReleaseLaunchers(
  releasePrefix: string,
  metadata: McodePrefixPackageMetadata,
  runtimeExecutable: string,
  platform: NodeJS.Platform,
): void {
  for (const [file, contents] of versionedReleaseLauncherContents(
    releasePrefix,
    metadata,
    runtimeExecutable,
    platform,
  )) {
    writeAtomicText(file, contents, 0o700);
  }
}

function unixVersionedReleaseLauncherScript(
  runtimeExecutable: string,
  relativeEntry: string,
  templateVersion: 'current' | 'legacy-v1',
): string {
  const quotedNode = quoteShell(runtimeExecutable);
  const escapedEntry = escapeDoubleQuoted(relativeEntry);
  // Keep dedicated managed runtimes (`<prefix>/runtime/...`), Homebrew `opt/<formula>`,
  // and system Node installations on the original launcher byte-for-byte so older CLIs
  // can continue validating upgraded dedicated app-server releases.
  if (templateVersion === 'legacy-v1' || !isVersionManagerNodePath(runtimeExecutable)) {
    return `#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nnode=${quotedNode}\nif [ ! -x "$node" ]; then\n  printf "%s\\n" "MCode: Node runtime is missing: $node" "MCode: a system upgrade such as brew upgrade may have removed it." "MCode: re-run the MCode installer to repair this installation." >&2\n  exit 127\nfi\nexec "$node" "$root/${escapedEntry}" "$@"\n`;
  }
  return `#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nnode=${quotedNode}\nif [ ! -x "$node" ]; then\n  missing_node=$node\n  fallback_node=""\n  best_pref=-1\n  best_maj=-1\n  best_min=-1\n  best_pat=-1\n  major=""\n  pick_node() {\n    cand_ver=\${1#v}\n    cand_bin=$2\n    require_major=\${3:-1}\n    [ -x "$cand_bin" ] || return 0\n    case "$cand_ver" in ""|*[!0-9.]*|.*|*..*|*.) return 0 ;; esac\n    cand_maj=\${cand_ver%%.*}\n    cand_rest=\${cand_ver#*.}\n    if [ "$cand_rest" = "$cand_ver" ]; then\n      cand_min=0\n      cand_pat=0\n    else\n      cand_min=\${cand_rest%%.*}\n      if [ "\${cand_rest#*.}" = "$cand_rest" ]; then\n        cand_pat=0\n      else\n        cand_pat=\${cand_rest#*.}\n        cand_pat=\${cand_pat%%.*}\n      fi\n    fi\n    case "$cand_maj:$cand_min:$cand_pat" in *[!0-9:]*) return 0 ;; esac\n    if { [ "$cand_maj" -eq 22 ] && [ "$cand_min" -ge 19 ]; } || { [ "$cand_maj" -ge 24 ] && [ "$cand_maj" -le 26 ]; }; then\n      if [ "$require_major" = "1" ] && [ -n "$major" ] && [ "$cand_maj" != "$major" ]; then return 0; fi\n      if [ "$cand_maj" = "$major" ]; then cand_pref=1; else cand_pref=0; fi\n      is_better=0\n      if [ "$cand_pref" -gt "$best_pref" ]; then is_better=1\n      elif [ "$cand_pref" -eq "$best_pref" ]; then\n        if [ "$cand_maj" -gt "$best_maj" ]; then is_better=1\n        elif [ "$cand_maj" -eq "$best_maj" ]; then\n          if [ "$cand_min" -gt "$best_min" ]; then is_better=1\n          elif [ "$cand_min" -eq "$best_min" ] && [ "$cand_pat" -gt "$best_pat" ]; then is_better=1\n          fi\n        fi\n      fi\n      if [ "$is_better" -eq 1 ]; then\n        best_pref=$cand_pref\n        best_maj=$cand_maj\n        best_min=$cand_min\n        best_pat=$cand_pat\n        fallback_node=$cand_bin\n      fi\n    fi\n  }\n  probe_node() {\n    [ -z "$fallback_node" ] && [ -x "$1" ] || return 0\n    probed_ver=$("$1" -p "process.versions.node" 2>/dev/null || true)\n    [ -n "$probed_ver" ] && pick_node "$probed_ver" "$1" 1 || true\n  }\n  case "$missing_node" in\n    */installs/node/*/bin/node|*/installs/nodejs/*/bin/node)\n      installs_dir=\${missing_node%/bin/node}\n      version_seg=\${installs_dir##*/}\n      installs_dir=\${installs_dir%/*}\n      manager_root=\${installs_dir%/installs/*}\n      major=\${version_seg#v}\n      major=\${major%%.*}\n      for candidate in "$installs_dir"/*/bin/node; do\n        cand_dir=\${candidate%/bin/node}\n        pick_node "\${cand_dir##*/}" "$candidate"\n      done\n      for candidate in "$installs_dir/$major/bin/node" "$installs_dir/v$major/bin/node" "$manager_root/shims/node"; do\n        probe_node "$candidate"\n      done\n      ;;\n    */versions/node/*/bin/node)\n      versions_dir=\${missing_node%/bin/node}\n      version_seg=\${versions_dir##*/}\n      versions_dir=\${versions_dir%/*}\n      manager_root=\${versions_dir%/versions/node}\n      major=\${version_seg#v}\n      major=\${major%%.*}\n      for candidate in "$versions_dir"/*/bin/node; do\n        cand_dir=\${candidate%/bin/node}\n        pick_node "\${cand_dir##*/}" "$candidate"\n      done\n      for candidate in "$manager_root/current/bin/node" "$manager_root/default/bin/node" "$manager_root/shims/node" "$manager_root/bin/node"; do\n        probe_node "$candidate"\n      done\n      ;;\n    */node-versions/*/installation/bin/node)\n      versions_dir=\${missing_node%/installation/bin/node}\n      version_seg=\${versions_dir##*/}\n      versions_dir=\${versions_dir%/*}\n      major=\${version_seg#v}\n      major=\${major%%.*}\n      for candidate in "$versions_dir"/*/installation/bin/node; do\n        cand_dir=\${candidate%/installation/bin/node}\n        pick_node "\${cand_dir##*/}" "$candidate"\n      done\n      ;;\n    */tools/image/node/*/bin/node)\n      images_dir=\${missing_node%/bin/node}\n      version_seg=\${images_dir##*/}\n      images_dir=\${images_dir%/*}\n      manager_root=\${images_dir%/tools/image/node}\n      major=\${version_seg#v}\n      major=\${major%%.*}\n      for candidate in "$images_dir"/*/bin/node; do\n        cand_dir=\${candidate%/bin/node}\n        pick_node "\${cand_dir##*/}" "$candidate"\n      done\n      probe_node "$manager_root/bin/node"\n      ;;\n  esac\n  if [ -n "$fallback_node" ]; then\n    node=$fallback_node\n  else\n    printf "%s\\n" "MCode: Node runtime is missing: $missing_node" "MCode: a system upgrade such as brew upgrade may have removed it." "MCode: re-run the MCode installer to repair this installation." >&2\n    exit 127\n  fi\nfi\nexec "$node" "$root/${escapedEntry}" "$@"\n`;
}

function versionedReleaseLauncherContents(
  releasePrefix: string,
  metadata: McodePrefixPackageMetadata,
  runtimeExecutable: string,
  platform: NodeJS.Platform,
  templateVersion: 'current' | 'legacy-v1' = 'current',
  options: { readonly skipRuntimeExistsCheck?: boolean } = {},
): ReadonlyMap<string, string> {
  const platformPath = platformPathFor(platform);
  const launchers = new Map<string, string>();
  if (!options.skipRuntimeExistsCheck && !isExecutableToolchainFile(runtimeExecutable, platform)) {
    throw new Error('MCode versioned launcher runtime is missing.');
  }
  for (const command of versionedCommands(metadata)) {
    if (!command.binEntry) {
      throw new Error(`MCode versioned ${command.name} package entry is missing.`);
    }
    const entryFile = platformPath.join(metadata.packageRoot, ...command.binEntry.split('/'));
    const relativeEntry = platformPath.relative(releasePrefix, entryFile);
    if (
      !relativeEntry ||
      relativeEntry.startsWith('..') ||
      platformPath.isAbsolute(relativeEntry) ||
      !existsSync(entryFile)
    ) {
      throw new Error(`MCode versioned ${command.name} launcher path is invalid.`);
    }

    if (platform === 'win32') {
      launchers.set(
        platformPath.join(releasePrefix, `${command.releaseLauncher}.cmd`),
        `@ECHO off\r\n"${escapeBatch(runtimeExecutable)}" "%~dp0${escapeBatch(relativeEntry)}" %*\r\nEXIT /B %ERRORLEVEL%\r\n`,
      );
      launchers.set(
        platformPath.join(releasePrefix, `${command.releaseLauncher}.ps1`),
        `#!/usr/bin/env pwsh\r\n& '${escapePowerShell(runtimeExecutable)}' (Join-Path $PSScriptRoot '${escapePowerShell(relativeEntry)}') @args\r\nexit $LASTEXITCODE\r\n`,
      );
      continue;
    }

    launchers.set(
      platformPath.join(releasePrefix, command.releaseLauncher),
      unixVersionedReleaseLauncherScript(runtimeExecutable, relativeEntry, templateVersion),
    );
  }
  return launchers;
}

function writeVersionedRootLaunchers(activePrefix: string, platform: NodeJS.Platform): void {
  for (const [file, contents] of versionedRootLauncherContents(activePrefix, platform)) {
    writeAtomicText(file, contents, 0o700);
  }
}

function versionedRootLaunchersAreValid(activePrefix: string, platform: NodeJS.Platform): boolean {
  try {
    for (const [file, contents] of versionedRootLauncherContents(activePrefix, platform)) {
      if (readFileSync(file, 'utf8') !== contents) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function versionedRootLauncherContents(
  activePrefix: string,
  platform: NodeJS.Platform,
): ReadonlyMap<string, string> {
  const platformPath = platformPathFor(platform);
  const launchers = new Map<string, string>();
  if (platform === 'win32') {
    for (const command of versionedCommands()) {
      launchers.set(
        platformPath.join(activePrefix, `${command.name}.cmd`),
        `@ECHO off\r\nSETLOCAL\r\nSET /P MCODE_RELEASE=<"%~dp0current"\r\nECHO(%MCODE_RELEASE%| %SystemRoot%\\System32\\findstr.exe /R /X "[0-9A-Za-z][0-9A-Za-z._-]*" >NUL || EXIT /B 1\r\nCALL "%~dp0releases\\%MCODE_RELEASE%\\${command.releaseLauncher}.cmd" %*\r\nEXIT /B %ERRORLEVEL%\r\n`,
      );
      launchers.set(
        platformPath.join(activePrefix, `${command.name}.ps1`),
        `#!/usr/bin/env pwsh\r\n$release = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'current') -Raw).Trim()\r\nif ($release -notmatch '^[0-9A-Za-z][0-9A-Za-z._-]*$') { throw 'Invalid MCode current release pointer.' }\r\n& (Join-Path $PSScriptRoot "releases\\$release\\${command.releaseLauncher}.ps1") @args\r\nexit $LASTEXITCODE\r\n`,
      );
    }
    return launchers;
  }
  for (const command of versionedCommands()) {
    launchers.set(
      platformPath.join(activePrefix, 'bin', command.name),
      `#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)\nrelease=$(tr -d "\\r\\n" < "$root/current")\ncase "$release" in ""|*[!0-9A-Za-z._-]*) echo "Invalid MCode current release pointer." >&2; exit 1;; esac\nexec "$root/releases/$release/${command.releaseLauncher}" "$@"\n`,
    );
  }
  return launchers;
}

interface McodeVersionedCommand {
  readonly name: 'mcode' | 'mcode-tools';
  readonly releaseLauncher: '.mcode-launcher' | '.mcode-tools-launcher';
  readonly binEntry?: string;
}

function versionedCommands(
  metadata?: McodePrefixPackageMetadata,
): readonly McodeVersionedCommand[] {
  return [
    {
      name: 'mcode',
      releaseLauncher: '.mcode-launcher',
      ...(metadata ? { binEntry: metadata.binEntry } : {}),
    },
    {
      name: 'mcode-tools',
      releaseLauncher: '.mcode-tools-launcher',
      ...(metadata ? { binEntry: metadata.mcodeToolsBinEntry } : {}),
    },
  ];
}

/** Whether the active prefix already records exactly this activation's ownership and toolchain. */
function installReceiptMatches(
  activation: McodeVersionedPrefixActivation,
  platform: NodeJS.Platform,
): boolean {
  const platformPath = platformPathFor(platform);
  try {
    const receipt = JSON.parse(
      readFileSync(platformPath.join(activation.activePrefix, 'install.json'), 'utf8'),
    ) as Record<string, unknown>;
    return (
      receipt.schemaVersion === 2 &&
      receipt.product === 'minimax-code' &&
      receipt.packageName === activation.packageName &&
      receipt.registry === new URL(activation.registry).href &&
      receipt.distTag === (activation.distTag ?? 'latest') &&
      receipt.npmExecutable === activation.npmExecutable &&
      receipt.nodeExecutable === activation.runtimeExecutable &&
      receipt.prefix === activation.activePrefix
    );
  } catch {
    return false;
  }
}

function writeVersionedInstallReceipt(
  activation: McodeVersionedPrefixActivation,
  platform: NodeJS.Platform,
): void {
  const platformPath = platformPathFor(platform);
  const receipt = {
    schemaVersion: 2,
    product: 'minimax-code',
    updateOwner: 'npm-prefix',
    packageManager: 'npm',
    packageName: activation.packageName,
    registry: new URL(activation.registry).href,
    distTag: 'latest',
    npmExecutable: activation.npmExecutable,
    nodeExecutable: activation.runtimeExecutable,
    prefix: activation.activePrefix,
    layoutVersion: LAYOUT_VERSION,
    releasesDirectory: RELEASES_DIRECTORY,
    currentFile: CURRENT_FILE,
  };
  writeAtomicText(
    platformPath.join(activation.activePrefix, 'install.json'),
    `${JSON.stringify(receipt, null, 2)}\n`,
    0o600,
  );
}

function writeAtomicText(file: string, contents: string, mode: number): void {
  const temporaryFile = `${file}.tmp-${process.pid}-${randomUUID()}`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporaryFile, contents, { mode });
    chmodSync(temporaryFile, mode);
    renameSync(temporaryFile, file);
  } catch (error) {
    rmSync(temporaryFile, { force: true });
    throw error;
  }
}

function readLiveUpdateClaims(
  lockDirectory: string,
): readonly { readonly name: string; readonly pid: number; readonly ticket?: number }[] {
  const claims: { name: string; pid: number; ticket?: number }[] = [];
  for (const name of readdirSync(lockDirectory)) {
    const match = /^(\d+)-.+\.claim$/u.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !isProcessAlive(pid)) continue;
    try {
      const rawTicket = readFileSync(path.join(lockDirectory, name), 'utf8').trim();
      const ticket = /^\d+$/u.test(rawTicket) ? Number(rawTicket) : undefined;
      claims.push({ name, pid, ...(ticket && Number.isSafeInteger(ticket) ? { ticket } : {}) });
    } catch {
      // A claim that disappeared was released before this snapshot completed.
    }
  }
  return claims;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function resolveRollbackNpmExecutable(
  currentNpmExecutable: string,
  matchedRuntimeExecutable: string,
  platform: NodeJS.Platform,
): string {
  if (platform === 'win32' || !isVersionManagerNodePath(matchedRuntimeExecutable)) {
    return currentNpmExecutable;
  }
  const healedRuntime = healRecordedNodeToolchainPath(matchedRuntimeExecutable);
  if (!isExecutableToolchainFile(healedRuntime, platform)) return currentNpmExecutable;
  const binDir = path.dirname(healedRuntime);
  const adjacentNpm = path.join(binDir, 'npm');
  if (isExecutableToolchainFile(adjacentNpm, platform) && findBundledNpmCli(binDir)) {
    return stableHomebrewNodeToolchainPath(adjacentNpm);
  }
  const bundledCli = findBundledNpmCli(binDir);
  return bundledCli ? stableHomebrewNodeToolchainPath(bundledCli) : currentNpmExecutable;
}

function readHealedEmbeddedLauncherRuntime(
  releasePrefix: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === 'win32') return undefined;
  try {
    const launcher = readFileSync(
      platformPathFor(platform).join(releasePrefix, '.mcode-launcher'),
      'utf8',
    );
    const match = /^node='((?:[^']|'"'"')*)'$/mu.exec(launcher);
    if (!match?.[1]) return undefined;
    const embedded = match[1].replaceAll(`'"'"'`, "'");
    if (!isVersionManagerNodePath(embedded)) return undefined;
    const healed = healRecordedNodeToolchainPath(embedded);
    return isExecutableToolchainFile(healed, platform) ? embedded : undefined;
  } catch {
    return undefined;
  }
}
function platformPathFor(platform: NodeJS.Platform): McodePlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function escapeDoubleQuoted(value: string): string {
  return value
    .replaceAll('\\', '/')
    .replaceAll('"', '\\"')
    .replaceAll('$', '\\$')
    .replaceAll('`', '\\`');
}

function escapeBatch(value: string): string {
  return value.replaceAll('%', '%%');
}

function escapePowerShell(value: string): string {
  return value.replaceAll("'", "''");
}
