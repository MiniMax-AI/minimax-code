import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { logger } from '../logging/logger.js';
import {
  clearTrashRuntimeCache,
  inspectTrashRuntimeAsync,
  runWithTrashShutdownTracking,
  type TrashRuntimeStatus,
} from './ensure-trash-script.js';
import { WINDOWS_TRASH_RUNTIME_FILES } from './trash-script-win.js';

const REPAIR_COOLDOWN_MS = 60_000;
const lastRepairAttempts = new Map<string, number>();

const CANCELLED_TRASH_STATUS: TrashRuntimeStatus = {
  available: false,
  reason: 'mavis-trash probe cancelled during shutdown',
};

/**
 * Repair only a verified content mismatch, using trusted bundled bytes.
 * Serialized per dataDir without blocking the Runtime event loop so a slow
 * Windows launcher probe never starves health heartbeats during an active Turn.
 * A second process can still replace either file: never treat writing as proof of health.
 */
const inflightWindowsTrashRepairs = new Map<string, Promise<void>>();

export async function inspectAndRepairWindowsTrashRuntimeAsync(
  dataDir: string,
  probe?: (scriptPath: string, launcherPath: string) => boolean,
  options?: {
    readonly isShuttingDown?: () => boolean;
    readonly timeoutMs?: number;
    readonly guardGraceMs?: number;
    readonly workerSource?: string;
    readonly treeKillWorkerSource?: string;
    readonly createWorker?: Parameters<typeof inspectTrashRuntimeAsync>[3] extends infer O
      ? O extends { readonly createWorker?: infer C }
        ? C
        : never
      : never;
  },
): Promise<TrashRuntimeStatus> {
  return runWithTrashShutdownTracking(dataDir, options?.isShuttingDown, async (isCancelled) => {
    if (isCancelled()) return CANCELLED_TRASH_STATUS;
    const key = path.resolve(dataDir).toLowerCase();
    const previous = inflightWindowsTrashRepairs.get(key);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    inflightWindowsTrashRepairs.set(key, gate);
    try {
      if (previous) await previous;
      if (isCancelled()) return CANCELLED_TRASH_STATUS;
      return await runInspectAndRepairWindowsTrashRuntimeAsync({
        dataDir,
        key,
        probe,
        probeOptions: buildTrashProbeOptions(isCancelled, options),
        isCancelled,
      });
    } finally {
      if (inflightWindowsTrashRepairs.get(key) === gate) {
        inflightWindowsTrashRepairs.delete(key);
      }
      release();
    }
  });
}

function buildTrashProbeOptions(
  isCancelled: () => boolean,
  options?: Parameters<typeof inspectTrashRuntimeAsync>[3],
): Parameters<typeof inspectTrashRuntimeAsync>[3] {
  return { ...options, isCancelled };
}

function isRepairCoolingDown(key: string, now: number): boolean {
  for (const [directory, attemptedAt] of lastRepairAttempts) {
    if (now - attemptedAt >= REPAIR_COOLDOWN_MS) lastRepairAttempts.delete(directory);
  }
  return lastRepairAttempts.has(key);
}

async function runInspectAndRepairWindowsTrashRuntimeAsync(input: {
  readonly dataDir: string;
  readonly key: string;
  readonly probe: ((scriptPath: string, launcherPath: string) => boolean) | undefined;
  readonly probeOptions: ReturnType<typeof buildTrashProbeOptions>;
  readonly isCancelled: () => boolean;
}): Promise<TrashRuntimeStatus> {
  const { dataDir, key, probe, probeOptions, isCancelled } = input;
  const status = await inspectTrashRuntimeAsync(dataDir, 'win32', probe, probeOptions);
  if (isCancelled()) return CANCELLED_TRASH_STATUS;
  if (status.available || status.diagnostics?.failure !== 'content-mismatch') return status;

  const now = Date.now();
  if (isRepairCoolingDown(key, now)) {
    return {
      ...status,
      reason:
        'mavis-trash files are stale; automatic repair is cooling down. Close other app versions sharing this data directory and restart the app.',
    };
  }
  // Record before writing, including failed attempts. Repeated deletes must not
  // hammer an unwritable directory or fight another version sharing the profile.
  lastRepairAttempts.set(key, now);
  let repaired: TrashRuntimeStatus;
  try {
    replaceWindowsTrashFiles(dataDir);
    clearTrashRuntimeCache(dataDir, 'win32');
    if (isCancelled()) return CANCELLED_TRASH_STATUS;
    repaired = await inspectTrashRuntimeAsync(dataDir, 'win32', probe, probeOptions);
  } catch (error) {
    clearTrashRuntimeCache(dataDir, 'win32');
    logger.warn(
      { ...status.diagnostics, error_code: (error as NodeJS.ErrnoException)?.code },
      'local_runtime.trash_repair_failed',
    );
    return {
      ...status,
      reason:
        'mavis-trash files are stale and automatic repair failed. Check that the runtime data directory is writable, close other app versions and restart the app.',
    };
  }
  logger.info(
    {
      ...status.diagnostics,
      repaired: repaired.available,
      ...(repaired.available ? {} : { repair_diagnostics: repaired.diagnostics }),
    },
    'local_runtime.trash_repair',
  );
  return repaired;
}

function replaceWindowsTrashFiles(dataDir: string): void {
  const binDir = path.join(dataDir, 'bin');
  // Do not repair through a redirected bin directory or non-regular targets.
  const binStat = lstatSync(binDir);
  if (!binStat.isDirectory() || binStat.isSymbolicLink()) {
    throw new Error('Refusing to repair a redirected trash directory');
  }
  // Only this runtime's own files: another runtime sharing the data
  // directory owns differently named launchers and is never rewritten here.
  const files = [WINDOWS_TRASH_RUNTIME_FILES.script, WINDOWS_TRASH_RUNTIME_FILES.cmdLauncher];
  for (const file of files) {
    if (!lstatSync(path.join(binDir, file.name)).isFile()) {
      throw new Error('Refusing to repair a non-regular trash file');
    }
  }
  const staged: { temporary: string; target: string }[] = [];
  try {
    // Stage both complete files before publishing either. Each rename is atomic;
    // the pair is not a transaction, so the caller must verify and probe again.
    for (const file of files) {
      const target = path.join(binDir, file.name);
      const temporary = `${target}.${randomUUID()}.tmp`;
      const descriptor = openSync(temporary, 'wx');
      staged.push({ temporary, target });
      try {
        writeFileSync(descriptor, file.content, 'utf8');
      } finally {
        closeSync(descriptor);
      }
    }
    for (const file of staged) renameSync(file.temporary, file.target);
  } finally {
    for (const file of staged) {
      try {
        unlinkSync(file.temporary);
      } catch {
        // Already renamed or cleanup denied. Neither permits a delete fallback.
      }
    }
  }
}
