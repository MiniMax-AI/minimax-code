import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Windows recoverable-delete files are named per runtime executable.
 *
 * Desktop (`MiniMax Code.exe`) and the npm `mcode` CLI (`node.exe`) share one
 * data directory. Their launchers embed `process.execPath`, so a single shared
 * launcher name made each runtime overwrite the other's launcher at startup and
 * then reject its own deletes as untrusted. Each runtime seeds, verifies and
 * executes only the files named after its own executable.
 */
const RUNTIME_ID_LENGTH = 12;
const MAVIS_TRASH_PROGRAM_NAME = new RegExp(`^mavis-trash(?:-[0-9a-f]{${RUNTIME_ID_LENGTH}})?$`);
const RUNTIME_MAVIS_TRASH_PROGRAM_NAME = new RegExp(`^mavis-trash-[0-9a-f]{${RUNTIME_ID_LENGTH}}$`);

export interface WindowsTrashRuntimeFileNames {
  /** Node.js trash script run by both launchers. */
  readonly script: string;
  /** CMD/PowerShell launcher. */
  readonly cmdLauncher: string;
  /** Git Bash launcher; avoids CMD percent expansion of filenames. */
  readonly bashLauncher: string;
}

export function windowsTrashRuntimeId(runtimeExecutable: string = process.execPath): string {
  return createHash('sha256')
    .update(path.win32.normalize(runtimeExecutable).toLowerCase())
    .digest('hex')
    .slice(0, RUNTIME_ID_LENGTH);
}

export function windowsTrashRuntimeFileNames(
  runtimeExecutable: string = process.execPath,
): WindowsTrashRuntimeFileNames {
  const base = `mavis-trash-${windowsTrashRuntimeId(runtimeExecutable)}`;
  return { script: `${base}.js`, cmdLauncher: `${base}.cmd`, bashLauncher: base };
}

/** Absolute launcher the recoverable-delete rewrite emits for this runtime. */
export function windowsTrashLauncherPath(
  dataDir: string,
  posixShell: boolean,
  runtimeExecutable: string = process.execPath,
): string {
  const names = windowsTrashRuntimeFileNames(runtimeExecutable);
  return path.win32.join(dataDir, 'bin', posixShell ? names.bashLauncher : names.cmdLauncher);
}

/**
 * Lowercase program name without a Windows executable extension that names a
 * shared or per-runtime mavis-trash launcher. Identity only; callers still
 * require the exact trusted launcher path before treating it as safe.
 */
export function isMavisTrashProgramName(name: string): boolean {
  return MAVIS_TRASH_PROGRAM_NAME.test(name);
}

/** A per-runtime launcher name (with a runtime id), excluding the shared `mavis-trash`. */
export function isRuntimeMavisTrashProgramName(name: string): boolean {
  return RUNTIME_MAVIS_TRASH_PROGRAM_NAME.test(name);
}

/** Collapse a per-runtime launcher name to `mavis-trash` so command rules apply to every launcher. */
export function canonicalMavisTrashProgramName(name: string): string {
  return isMavisTrashProgramName(name) ? 'mavis-trash' : name;
}
