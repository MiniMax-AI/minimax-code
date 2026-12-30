import { readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * Resolves the deepest existing ancestor, following dangling symlinks as well,
 * so a link to a protected file or directory is followed even before its target exists.
 */
export function canonicalPath(target: string, remainingLinks = 16): string {
  try {
    return realpathSync.native(target);
  } catch {
    if (remainingLinks > 0) {
      const linked = readDanglingLinkTarget(target);
      if (linked !== undefined) return canonicalPath(linked, remainingLinks - 1);
    }
    const parent = path.dirname(target);
    return parent === target
      ? target
      : path.join(canonicalPath(parent, remainingLinks), path.basename(target));
  }
}

function readDanglingLinkTarget(target: string): string | undefined {
  try {
    return path.resolve(path.dirname(target), readlinkSync(target));
  } catch {
    return undefined;
  }
}

export function isInside(root: string, target: string): boolean {
  // `path.relative` compares Windows paths case-insensitively.
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** Whether `root` protects a canonical write target; `root` is canonical too. */
export type Protects = (root: string, canonicalTarget: string) => boolean;
