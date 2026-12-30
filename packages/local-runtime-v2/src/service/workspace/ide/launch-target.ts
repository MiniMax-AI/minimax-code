import fs from 'node:fs/promises';

import { homedir } from 'node:os';

import path from 'node:path';

import { toNativeWindowsDrivePath } from '../files/path-utils.js';

export class IdeLauncherError extends Error {
  readonly status: number;

  readonly code: string;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = 'IdeLauncherError';
    this.code = code;
    this.status = status;
  }
}

export function expandTilde(input: string): string {
  return input.startsWith('~') ? path.join(homedir(), input.slice(1)) : input;
}

export function resolvePath(input: string): string {
  return path.resolve(toNativeWindowsDrivePath(expandTilde(input)));
}

function isPathInsideOrEqual(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function assertWithinWorkspace(workspaceRoot: string, filePath: string): void {
  const target = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(workspaceRoot, filePath);
  if (!isPathInsideOrEqual(workspaceRoot, target)) {
    throw new IdeLauncherError('Path traversal denied', 'PATH_TRAVERSAL', 400);
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function assertRegularFileExists(absolutePath: string): Promise<void> {
  try {
    const info = await fs.stat(absolutePath);
    if (!info.isFile()) {
      throw new IdeLauncherError('File not found', 'NOT_FOUND', 404);
    }
  } catch (error) {
    if (error instanceof IdeLauncherError) throw error;
    throw new IdeLauncherError('File not found', 'NOT_FOUND', 404);
  }
}
