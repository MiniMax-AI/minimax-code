/**
 * Seed the `mavis-trash` script into `<dataDir>/bin/`. Called once during
 * `LocalRuntimeApiHost` startup so the bash-permission `rm → mavis-trash`
 * rewrite has an actual executable to spawn.
 *
 * Ported from the retired daemon package (`packages/daemon/src/server.ts:
 * ensureTrashScript`, deleted by commit 99ccaca02 "chore(local-runtime):
 * retire daemon package"). The pi-agent refactor dropped this seeding
 * step, leaving the rewrite target missing so agent `rm` invocations
 * failed with `mavis-trash: No such file or directory` and the model
 * fell back to `/bin/rm` — hard-deleting the user's files.
 *
 * - macOS / Linux: seeds a POSIX bash script at `mavis-trash` (0o755).
 * - Windows: seeds this runtime's own Node.js script plus CMD and Git Bash
 *   launchers (`mavis-trash-<runtime id>.*`). Launchers embed the runtime
 *   executable, and Desktop and the npm CLI share one data directory, so a
 *   shared name would let each runtime overwrite the other's trusted launcher.
 *   The shared `mavis-trash.js/.cmd` set is seeded for manual use on PATH
 *   only when missing or abandoned, so a not-yet-upgraded runtime that still
 *   trusts it keeps working; the permission pipeline never trusts it.
 *
 * Idempotent: only rewrites when the on-disk content differs from the
 * bundled string (so restarts don't churn the file mtime).
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { isRuntimeMavisTrashProgramName } from '@mavis/permission';

import { TRASH_SCRIPT_CONTENT } from './trash-script.js';
import {
  buildTrashBashLauncherContent,
  buildTrashCmdLauncherContent,
  buildWindowsTrashRuntimeFiles,
  TRASH_SCRIPT_WIN_CONTENT,
  WINDOWS_TRASH_RUNTIME_FILES,
} from './trash-script-win.js';
import {
  abortPendingTrashRuntimeProbesSync,
  cancelPendingTrashRuntimeProbes,
  classifyTrashProbeFailure,
  normalizeTrashDataDirKey,
  probeOutputDiagnostics,
  readErrorString,
  readNodeErrorDiagnostics,
  runSingleFlightWindowsTrashProbe,
  runWithTrashShutdownTracking,
  scheduleWindowsStartupTrashProbe,
  type WindowsTrashProbeDiagnostics,
  type WindowsTrashProbeResult,
  type WindowsTrashProbeWorkerOptions,
} from './windows-trash-probe-worker.js';

export {
  abortPendingTrashRuntimeProbesSync,
  cancelPendingTrashRuntimeProbes,
  runWithTrashShutdownTracking,
};

export function ensureTrashScript(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  runtimeExecutable: string = process.execPath,
): void {
  const binDir = path.join(dataDir, 'bin');
  mkdirSync(binDir, { recursive: true });

  const isWin = platform === 'win32';

  if (isWin) {
    const runtimeFiles = buildWindowsTrashRuntimeFiles(runtimeExecutable);
    for (const file of [runtimeFiles.script, runtimeFiles.cmdLauncher, runtimeFiles.bashLauncher]) {
      seedFileIfChanged(path.join(binDir, file.name), file.content);
    }
    seedSharedWindowsTrashFiles(binDir, runtimeExecutable);
    pruneUninstalledRuntimeTrashFiles(binDir, runtimeFiles.bashLauncher.name);
  } else {
    seedFileIfChanged(path.join(binDir, 'mavis-trash'), TRASH_SCRIPT_CONTENT, 0o755);
  }
  // Any change to the on-disk launcher invalidates the previous probe cache;
  // otherwise a stale cached "available: true" could survive an overwrite.
  clearTrashRuntimeCache();
}

/**
 * Cache of the last `inspectTrashRuntime` verdict keyed by dataDir plus the
 * SHA-256 of the launcher pair contents. The permission facade calls
 * `inspectTrashRuntime` on every delete-like permission decision; without
 * a cache each call reads both files and (on Windows) spawns cmd.exe with
 * a 5 s timeout — the hot-path performance concern flagged during MR review.
 *
 * The cache key is the content hash, NOT mtime, so a tamper that overwrites
 * the launcher while restoring its original mtime (`utimes` /
 * `touch -r other-file`) cannot reuse the previous "available: true"
 * verdict for a replaced launcher. The trade-off is that every call still
 * reads both files, but skips the expensive cmd.exe spawn probe when the
 * bytes are identical to what we last saw.
 */
type TrashRuntimeCacheEntry = {
  readonly scriptHash: string;
  readonly launcherHash: string;
  readonly verdict: TrashRuntimeStatus;
};
const trashRuntimeCache = new Map<string, TrashRuntimeCacheEntry>();
let trashRuntimeCacheGeneration = 0;

export type TrashRuntimeStatus =
  | { readonly available: true }
  | {
      readonly available: false;
      readonly reason: string;
      readonly diagnostics?: WindowsTrashProbeDiagnostics;
    };

export function clearTrashRuntimeCache(
  dataDir?: string,
  platform: NodeJS.Platform = process.platform,
): void {
  trashRuntimeCacheGeneration += 1;
  if (dataDir === undefined) trashRuntimeCache.clear();
  else trashRuntimeCache.delete(`${platform}:${dataDir}`);
}

/**
 * Check this runtime's exact Git Bash launcher bytes on every deletion; never
 * trust PATH, mtime, or the shared launcher another runtime may have written.
 */
export function isGitBashTrashLauncherTrusted(dataDir: string): boolean {
  const launcher = WINDOWS_TRASH_RUNTIME_FILES.bashLauncher;
  try {
    return readFileSync(path.join(dataDir, 'bin', launcher.name), 'utf8') === launcher.content;
  } catch {
    return false;
  }
}

const BASH_LAUNCHER_EXECUTABLE = /^ELECTRON_RUN_AS_NODE=1 exec '((?:[^']|'\\'')*)' /m;

/**
 * Remove launcher sets whose runtime executable no longer exists, such as an
 * uninstalled Node.js version. A running runtime's executable always exists,
 * so its files are never removed. Best effort: failures never block startup.
 */
function pruneUninstalledRuntimeTrashFiles(binDir: string, ownBashLauncher: string): void {
  let entries: string[];
  try {
    entries = readdirSync(binDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === ownBashLauncher || !isRuntimeMavisTrashProgramName(entry)) continue;
    const executable = readBashLauncherExecutable(path.join(binDir, entry));
    if (executable === undefined || existsSync(executable)) continue;
    for (const name of [`${entry}.cmd`, `${entry}.js`, entry]) {
      try {
        unlinkSync(path.join(binDir, name));
      } catch {
        // Already gone or locked; the next startup retries.
      }
    }
  }
}

const CMD_LAUNCHER_EXECUTABLE = /^"((?:[^"]|"")*)" "%~dp0mavis-trash\.js" %\*\r?$/m;

/**
 * Seed the shared `mavis-trash` names for manual use on PATH without taking
 * them over from another runtime. A runtime released before per-runtime
 * launchers still trusts these exact files, so a shared launcher is only
 * written when it is missing, unreadable, or its executable is gone. Once both
 * shared launchers belong to this runtime, no other runtime trusts the shared
 * script either, so it is refreshed to the current version.
 */
function seedSharedWindowsTrashFiles(binDir: string, runtimeExecutable: string): void {
  const ownsCmd = seedLauncherIfAbandoned(
    path.join(binDir, 'mavis-trash.cmd'),
    buildTrashCmdLauncherContent(runtimeExecutable),
    readCmdLauncherExecutable,
  );
  const ownsBash = seedLauncherIfAbandoned(
    path.join(binDir, 'mavis-trash'),
    buildTrashBashLauncherContent(runtimeExecutable),
    readBashLauncherExecutable,
  );
  const scriptPath = path.join(binDir, 'mavis-trash.js');
  if (ownsCmd && ownsBash) seedFileIfChanged(scriptPath, TRASH_SCRIPT_WIN_CONTENT);
  else if (!existsSync(scriptPath)) writeFileSync(scriptPath, TRASH_SCRIPT_WIN_CONTENT);
}

/** Returns whether the launcher now holds this runtime's content. */
function seedLauncherIfAbandoned(
  launcherPath: string,
  content: string,
  readExecutable: (launcherPath: string) => string | undefined,
): boolean {
  if (existsSync(launcherPath)) {
    let current: string | undefined;
    try {
      current = readFileSync(launcherPath, 'utf8');
    } catch {
      current = undefined;
    }
    if (current === content) return true;
    const executable = readExecutable(launcherPath);
    if (executable !== undefined && existsSync(executable)) return false;
  }
  writeFileSync(launcherPath, content);
  return true;
}

function readCmdLauncherExecutable(launcherPath: string): string | undefined {
  try {
    const match = CMD_LAUNCHER_EXECUTABLE.exec(readFileSync(launcherPath, 'utf8'));
    return match?.[1]?.replaceAll('""', '"').replaceAll('%%', '%');
  } catch {
    return undefined;
  }
}

function readBashLauncherExecutable(launcherPath: string): string | undefined {
  try {
    const match = BASH_LAUNCHER_EXECUTABLE.exec(readFileSync(launcherPath, 'utf8'));
    return match?.[1]?.replaceAll("'\\''", "'");
  } catch {
    return undefined;
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function inspectTrashRuntime(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  probe?: (scriptPath: string, launcherPath: string) => boolean,
): TrashRuntimeStatus {
  if (platform === 'darwin' || platform === 'linux') {
    return inspectPosixTrashRuntime(dataDir, platform);
  }
  if (platform !== 'win32') return { available: true };
  return inspectWindowsTrashRuntime(dataDir, probe);
}

export async function inspectTrashRuntimeAsync(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  probe?: (scriptPath: string, launcherPath: string) => boolean,
  options?: WindowsTrashProbeWorkerOptions,
): Promise<TrashRuntimeStatus> {
  if (platform === 'darwin' || platform === 'linux') {
    return inspectPosixTrashRuntime(dataDir, platform);
  }
  if (platform !== 'win32') return { available: true };
  const outcome = await inspectWindowsTrashRuntimeAsync(dataDir, probe, options);
  return outcome.status;
}

/**
 * Non-blocking startup health check. On Windows, runs the launcher probe on a
 * worker thread so slow AV / CreateProcessW hooks cannot stall Host startup;
 * cancelled probes during host teardown stay silent.
 */
export function observeStartupTrashRuntimeHealth(
  dataDir: string,
  onUnavailable: (status: Extract<TrashRuntimeStatus, { available: false }>) => void,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32') {
    const status = inspectTrashRuntime(dataDir, platform);
    if (!status.available) onUnavailable(status);
    return;
  }
  scheduleWindowsStartupTrashProbe(
    dataDir,
    () => inspectWindowsTrashRuntimeAsync(dataDir, undefined, { unref: true }),
    onUnavailable,
  );
}

function inspectPosixTrashRuntime(dataDir: string, platform: NodeJS.Platform): TrashRuntimeStatus {
  const scriptPath = path.join(dataDir, 'bin', 'mavis-trash');
  const cacheKey = `${platform}:${dataDir}`;
  try {
    const scriptContent = readFileSync(scriptPath, 'utf8');
    const scriptHash = sha256(scriptContent);
    const launcherHash = 'posix-no-launcher';
    if (scriptContent !== TRASH_SCRIPT_CONTENT) {
      const verdict = { available: false, reason: 'mavis-trash files are stale' } as const;
      trashRuntimeCache.set(cacheKey, { scriptHash, launcherHash, verdict });
      return verdict;
    }
    if ((statSync(scriptPath).mode & 0o111) === 0) {
      return { available: false, reason: 'mavis-trash is not executable' };
    }
    const cached = trashRuntimeCache.get(cacheKey);
    if (cached && cached.scriptHash === scriptHash && cached.launcherHash === launcherHash) {
      return cached.verdict;
    }
    const verdict = { available: true } as const;
    trashRuntimeCache.set(cacheKey, { scriptHash, launcherHash, verdict });
    return verdict;
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

type VerifiedWindowsTrashFiles =
  | { readonly kind: 'decided'; readonly verdict: TrashRuntimeStatus }
  | {
      readonly kind: 'needs-probe';
      readonly cacheKey: string;
      readonly scriptPath: string;
      readonly launcherPath: string;
      readonly scriptHash: string;
      readonly launcherHash: string;
    };

function verifyWindowsTrashFiles(dataDir: string): VerifiedWindowsTrashFiles {
  const { script, cmdLauncher } = WINDOWS_TRASH_RUNTIME_FILES;
  const scriptPath = path.join(dataDir, 'bin', script.name);
  const launcherPath = path.join(dataDir, 'bin', cmdLauncher.name);
  const cacheKey = `win32:${dataDir}`;
  let phase: WindowsTrashProbeDiagnostics['phase'] = 'read-script';
  try {
    // Always re-read both files. If a caller restored the mtime after
    // rewriting the launcher, the mtime would still lie about staleness;
    // hashing the actual bytes is the only tamper-resistant cache key.
    const scriptContent = readFileSync(scriptPath, 'utf8');
    phase = 'read-launcher';
    const launcherContent = readFileSync(launcherPath, 'utf8');
    phase = 'verify-content';
    const scriptHash = sha256(scriptContent);
    const launcherHash = sha256(launcherContent);
    const cached = trashRuntimeCache.get(cacheKey);
    if (cached && cached.scriptHash === scriptHash && cached.launcherHash === launcherHash) {
      return { kind: 'decided', verdict: cached.verdict };
    }
    const scriptMatchesBundled = scriptContent === script.content;
    const launcherMatchesBundled = launcherContent === cmdLauncher.content;
    if (!scriptMatchesBundled || !launcherMatchesBundled) {
      const verdict: TrashRuntimeStatus = {
        available: false,
        reason: 'mavis-trash files are stale',
        diagnostics: {
          phase: 'verify-content',
          failure: 'content-mismatch',
          script_matches_bundled: scriptMatchesBundled,
          launcher_matches_bundled: launcherMatchesBundled,
          script_sha256: scriptHash,
          launcher_sha256: launcherHash,
        },
      };
      trashRuntimeCache.set(cacheKey, { scriptHash, launcherHash, verdict });
      return { kind: 'decided', verdict };
    }
    return { kind: 'needs-probe', cacheKey, scriptPath, launcherPath, scriptHash, launcherHash };
  } catch (error) {
    // Never cache a filesystem-error verdict — the missing file may reappear
    // on the next tick after ensureTrashScript re-seeds.
    return {
      kind: 'decided',
      verdict: {
        available: false,
        reason: error instanceof Error ? error.message : String(error),
        diagnostics: {
          phase,
          failure: 'read-failed',
          component: phase === 'read-script' ? 'script' : 'launcher',
          ...readNodeErrorDiagnostics(error),
        },
      },
    };
  }
}

function inspectWindowsTrashRuntime(
  dataDir: string,
  probe?: (scriptPath: string, launcherPath: string) => boolean,
): TrashRuntimeStatus {
  const verified = verifyWindowsTrashFiles(dataDir);
  if (verified.kind === 'decided') return verified.verdict;
  const probeResult = resolveTrashProbe(probe, verified.scriptPath, verified.launcherPath);
  return finalizeWindowsTrashProbeVerdict({
    cacheKey: verified.cacheKey,
    scriptHash: verified.scriptHash,
    launcherHash: verified.launcherHash,
    probeResult,
  });
}

function finalizeWindowsTrashProbeVerdict(input: {
  readonly cacheKey: string;
  readonly scriptHash: string;
  readonly launcherHash: string;
  readonly probeResult: WindowsTrashProbeResult;
  readonly expectedGeneration?: number;
}): TrashRuntimeStatus {
  const expectedGeneration = input.expectedGeneration ?? trashRuntimeCacheGeneration;
  if (input.probeResult.callable) {
    const verdict: TrashRuntimeStatus = { available: true };
    if (expectedGeneration === trashRuntimeCacheGeneration) {
      trashRuntimeCache.set(input.cacheKey, {
        scriptHash: input.scriptHash,
        launcherHash: input.launcherHash,
        verdict,
      });
    }
    return verdict;
  }
  // Transient probe failures (AV scan stall, ComSpec contention) do not alter
  // launcher hashes; caching them would permanently disable recoverable
  // deletion for the rest of the runtime's lifetime.
  if (expectedGeneration === trashRuntimeCacheGeneration) {
    trashRuntimeCache.delete(input.cacheKey);
  }
  return {
    available: false,
    reason: 'mavis-trash is not callable',
    diagnostics: input.probeResult.diagnostics,
  };
}

function toUnavailableTrashStatus(result: WindowsTrashProbeResult): TrashRuntimeStatus {
  return result.callable
    ? { available: true }
    : {
        available: false,
        reason: 'mavis-trash is not callable',
        diagnostics: result.diagnostics,
      };
}

async function inspectWindowsTrashRuntimeAsync(
  dataDir: string,
  probe?: (scriptPath: string, launcherPath: string) => boolean,
  options?: WindowsTrashProbeWorkerOptions,
): Promise<{ readonly cancelled: boolean; readonly status: TrashRuntimeStatus }> {
  if (options?.isCancelled?.()) {
    return {
      cancelled: true,
      status: { available: false, reason: 'mavis-trash probe cancelled during shutdown' },
    };
  }
  const verified = verifyWindowsTrashFiles(dataDir);
  if (verified.kind === 'decided') return { cancelled: false, status: verified.verdict };

  const generation = trashRuntimeCacheGeneration;
  if (probe) {
    const probeResult = resolveTrashProbe(probe, verified.scriptPath, verified.launcherPath);
    return {
      cancelled: false,
      status: finalizeWindowsTrashProbeVerdict({
        cacheKey: verified.cacheKey,
        scriptHash: verified.scriptHash,
        launcherHash: verified.launcherHash,
        probeResult,
        expectedGeneration: generation,
      }),
    };
  }
  if (options?.isCancelled?.()) {
    return {
      cancelled: true,
      status: { available: false, reason: 'mavis-trash probe cancelled during shutdown' },
    };
  }
  const flightKey = `${normalizeTrashDataDirKey(dataDir)}\u0000${verified.scriptHash}\u0000${verified.launcherHash}`;
  const outcome = await runSingleFlightWindowsTrashProbe(
    { dataDir, flightKey, launcherPath: verified.launcherPath },
    options,
  );
  if (outcome.cancelled) {
    return { cancelled: true, status: toUnavailableTrashStatus(outcome.result) };
  }
  return {
    cancelled: false,
    status: finalizeWindowsTrashProbeVerdict({
      cacheKey: verified.cacheKey,
      scriptHash: verified.scriptHash,
      launcherHash: verified.launcherHash,
      probeResult: outcome.result,
      expectedGeneration: generation,
    }),
  };
}

function resolveTrashProbe(
  probe: ((scriptPath: string, launcherPath: string) => boolean) | undefined,
  scriptPath: string,
  launcherPath: string,
): WindowsTrashProbeResult {
  if (!probe) return probeTrashScript(launcherPath);
  if (probe(scriptPath, launcherPath)) return { callable: true };
  return { callable: false, diagnostics: { phase: 'probe', failure: 'probe-rejected' } };
}

function probeTrashScript(launcherPath: string): WindowsTrashProbeResult {
  const commandInterpreter = process.env.ComSpec || 'cmd.exe';
  const startedAt = Date.now();
  const result = spawnSync(
    commandInterpreter,
    ['/d', '/s', '/c', `call "${launcherPath.replaceAll('"', '""')}" --`],
    {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      // The final argv entry is already a complete cmd.exe `/c` payload.
      // Node's default Windows quoting escapes its embedded quotes as `\"`,
      // which cmd.exe treats as literal characters instead of launcher quotes.
      windowsVerbatimArguments: true,
    },
  );
  const durationMs = Date.now() - startedAt;
  const stderr = result.stderr ?? '';
  const stderrMarkerFound = stderr.includes('no files specified');
  if (!result.error && result.status === 1 && stderrMarkerFound) return { callable: true };

  const errorCode = readErrorString(result.error, 'code');
  const failure = classifyTrashProbeFailure(result.error, errorCode, result.status);
  return {
    callable: false,
    diagnostics: {
      phase: 'probe',
      failure,
      command_interpreter_source: process.env.ComSpec ? 'ComSpec' : 'default',
      command_interpreter_basename: path.win32.basename(commandInterpreter),
      runtime_kind: process.versions.electron ? 'electron' : 'node',
      runtime_executable_basename: path.win32.basename(process.execPath),
      duration_ms: durationMs,
      exit_status: result.status,
      signal: result.signal,
      expected_stderr_marker_found: stderrMarkerFound,
      ...(errorCode ? { error_code: errorCode } : {}),
      ...readNodeErrorDiagnostics(result.error),
      ...probeOutputDiagnostics(stderr, launcherPath),
    },
  };
}

/** Write `content` to `filePath` only when the file is missing or stale. */
function seedFileIfChanged(filePath: string, content: string, mode?: number): void {
  let needsWrite = true;
  if (existsSync(filePath)) {
    try {
      if (readFileSync(filePath, 'utf-8') === content) needsWrite = false;
    } catch {
      // Can't read — overwrite.
    }
  }
  if (!needsWrite) {
    if (mode !== undefined && (statSync(filePath).mode & 0o111) === 0) {
      chmodSync(filePath, mode);
    }
    return;
  }
  writeFileSync(filePath, content, mode !== undefined ? { mode } : undefined);
}
