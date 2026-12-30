import { mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { writeFileAtomically } from '../../../infra/file/atomic-write.js';
import { ExtensionServiceError } from '../errors.js';

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative));
}

/**
 * Real path of `dir` once it is confirmed to stay under `allowedRoot` (itself resolved through
 * `root`). `undefined` when `dir` does not exist and `create` is false.
 */
export async function resolveContainedDir(input: {
  readonly root: string;
  readonly namespace: string;
  readonly dir: string;
  readonly create: boolean;
}): Promise<string | undefined> {
  await mkdir(input.root, { recursive: true });
  if (input.create) await mkdir(input.dir, { recursive: true });
  const realRoot = await realpath(input.root);
  let realDir: string;
  try {
    realDir = await realpath(input.dir);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (!isWithin(path.join(realRoot, input.namespace), realDir)) {
    throw new ExtensionServiceError('STORE_KEY_INVALID', 'store path escapes the plugin namespace');
  }
  return realDir;
}

export async function readTextIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function sizeIfExists(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** Store writes are flushed before the rename. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  await writeFileAtomically(file, text, { sync: true });
}

export async function listFileNames(dir: string | undefined): Promise<string[]> {
  if (!dir) return [];
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

export async function listDirNames(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Sum of `.json` file sizes under `dir`, any depth. */
export async function jsonBytesUnder(dir: string): Promise<number> {
  let total = 0;
  for (const name of await listFileNames(dir)) {
    if (name.endsWith('.json')) total += (await sizeIfExists(path.join(dir, name))) ?? 0;
  }
  for (const child of await listDirNames(dir)) total += await jsonBytesUnder(path.join(dir, child));
  return total;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}
