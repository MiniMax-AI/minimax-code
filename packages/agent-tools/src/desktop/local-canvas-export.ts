import { randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { resolveWithinWorkspace } from './path-guard.js';

/** Longest file name kept from a layer name; `-N.png` still fits the 255-byte limit. */
const MAX_FILE_NAME_BYTES = 200;
const MAX_NAME_ATTEMPTS = 10_000;
const FALLBACK_FILE_NAME = 'canvas-export';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

/** The requested directory is outside the workspace or cannot be resolved. */
export class CanvasExportPathError extends Error {}

/** Checked before the canvas renders anything, so a bad directory costs no export work. */
export async function resolveCanvasExportDirectory(
  workspaceRoot: string,
  directory: string,
): Promise<string> {
  try {
    return await resolveWithinWorkspace(directory, workspaceRoot);
  } catch {
    throw new CanvasExportPathError(
      `canvas_export directory must stay inside the workspace: ${directory}`,
    );
  }
}

export interface CanvasExportFile {
  /** Layer name; cleaned into a file name here. */
  readonly name: string;
  /** Used when nothing of the name survives cleaning. */
  readonly fallbackName: string;
  readonly bytes: Buffer;
}

/**
 * Writes every file or none: a failure removes what this call already wrote, so
 * a retry gets the same names instead of `-2` copies. Returns workspace-relative
 * paths with forward slashes, in input order.
 */
export async function writeCanvasExportFiles(
  workspaceRoot: string,
  directory: string,
  files: readonly CanvasExportFile[],
): Promise<readonly string[]> {
  const written: string[] = [];
  try {
    await mkdir(directory, { recursive: true });
    const [root, target] = await Promise.all([realpath(workspaceRoot), realpath(directory)]);
    // The directory may be new, or a link may have replaced it since the first check.
    await resolveCanvasExportDirectory(workspaceRoot, target);
    for (const file of files) {
      const baseName = sanitizeCanvasExportName(file.name, file.fallbackName);
      written.push(await writePngWithoutOverwriting(target, baseName, file.bytes));
    }
    return written.map((path) => relative(root, path).split(sep).join('/'));
  } catch (error) {
    await Promise.all(written.map((path) => rm(path, { force: true }).catch(() => undefined)));
    throw error;
  }
}

/** Throws when the data is not a PNG, so a bad host answer never lands as a broken file. */
export function decodeCanvasPng(base64: string): Buffer {
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error('the canvas did not return a PNG image');
  }
  return bytes;
}

/**
 * One path segment on every platform: layer names are user text and can hold
 * separators, control characters, a leading dot or a Windows device name.
 */
export function sanitizeCanvasExportName(name: string, fallbackName: string): string {
  const cleaned = cleanFileNamePart(name) || cleanFileNamePart(fallbackName) || FALLBACK_FILE_NAME;
  return WINDOWS_RESERVED_NAME.test(cleaned) ? `${cleaned}-export` : cleaned;
}

function cleanFileNamePart(value: string): string {
  const cleaned = value
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/[\\/:*?"<>|]/gu, '-')
    .replace(/\.png\s*$/iu, '');
  return trimFileNameEdges(truncateUtf8(trimFileNameEdges(cleaned), MAX_FILE_NAME_BYTES));
}

function trimFileNameEdges(value: string): string {
  return value.replace(/^[.\s]+/u, '').replace(/[.\s]+$/u, '');
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let bytes = 0;
  let kept = '';
  for (const character of value) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    kept += character;
  }
  return kept;
}

/**
 * Claims the final name first (exclusive create, which also refuses a link left
 * there), then writes a temporary file and renames it over the claim. Readers
 * never see a partial PNG, and concurrent exports can never take the same name.
 */
async function writePngWithoutOverwriting(
  directory: string,
  baseName: string,
  bytes: Buffer,
): Promise<string> {
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
    const target = join(
      directory,
      attempt === 1 ? `${baseName}.png` : `${baseName}-${attempt}.png`,
    );
    if (!(await claimFileName(target))) continue;
    const temporary = join(directory, `.canvas-export-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: 'wx' });
      await rename(temporary, target);
      return target;
    } catch (error) {
      await Promise.all([
        rm(temporary, { force: true }).catch(() => undefined),
        rm(target, { force: true }).catch(() => undefined),
      ]);
      throw error;
    }
  }
  throw new Error(`no free file name for ${baseName}.png`);
}

async function claimFileName(path: string): Promise<boolean> {
  try {
    await (await open(path, 'wx')).close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}
