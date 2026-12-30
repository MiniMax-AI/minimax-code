import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { EXTENSION_DEV_SESSION_SEGMENT } from '@mavis/permission';

import { writeFileAtomic } from '../storage/store-files.js';
import { pluginDirectoryName } from './candidate.js';

const POINTERS = '.pointers';

export type PhysicalDirectoryStatus = 'ok' | 'missing' | 'symlink' | 'not-directory';

/** Checks whether `target` is an existing physical (non-symlink) directory. */
export async function inspectPhysicalDirectory(target: string): Promise<PhysicalDirectoryStatus> {
  try {
    const info = await lstat(path.resolve(target));
    if (info.isSymbolicLink()) return 'symlink';
    return info.isDirectory() ? 'ok' : 'not-directory';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    return 'not-directory';
  }
}

/**
 * `<dataDir>/v2/plugin-dev/extensions/<sessionId>/<pluginId>/`: the directory is the preview
 * intent (four.md #11). A preview of a workspace path keeps a pointer file instead.
 */
export class ExtensionDevDirectories {
  constructor(readonly root: string) {}

  directory(sessionId: string, pluginId: string): string {
    return path.join(this.root, segment(sessionId), pluginDirectoryName(pluginId));
  }

  /** `preview({ sourcePath })`: records where the source of this intent lives. */
  async pointTo(sessionId: string, pluginId: string, sourcePath: string): Promise<void> {
    const file = this.pointerFile(sessionId, pluginId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, JSON.stringify({ pluginId, sourcePath: path.resolve(sourcePath) }));
  }

  /** Pointer target recorded by `preview({ sourcePath })`, if any. */
  async pointer(sessionId: string, pluginId: string): Promise<string | undefined> {
    return (await readPointer(this.pointerFile(sessionId, pluginId)))?.sourcePath;
  }

  /** Reads the committed pointer target, propagating unexpected filesystem errors other than ENOENT. */
  async readCommittedPointer(sessionId: string, pluginId: string): Promise<string | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.pointerFile(sessionId, pluginId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    return parsePointerSourcePath(raw);
  }

  /** Removes any remembered workspace pointer for `(sessionId, pluginId)`. */
  async clearPointer(sessionId: string, pluginId: string): Promise<void> {
    await rm(this.pointerFile(sessionId, pluginId), { force: true });
  }

  /** Source directory of the intent: the pointer target, else the dev directory if it exists. */
  async source(sessionId: string, pluginId: string): Promise<string | undefined> {
    const pointer = await this.pointer(sessionId, pluginId);
    if (pointer) return pointer;
    const directory = this.directory(sessionId, pluginId);
    return (await inspectPhysicalDirectory(directory)) === 'ok' ? directory : undefined;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await rm(path.join(this.root, segment(sessionId)), { recursive: true, force: true });
  }

  async listSessions(): Promise<string[]> {
    try {
      return (await readdir(this.root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private pointerFile(sessionId: string, pluginId: string): string {
    return path.join(
      this.root,
      segment(sessionId),
      POINTERS,
      `${pluginDirectoryName(pluginId)}.json`,
    );
  }
}

function segment(sessionId: string): string {
  if (!EXTENSION_DEV_SESSION_SEGMENT.test(sessionId)) {
    throw new TypeError(`Invalid session id for an extension dev directory: ${sessionId}`);
  }
  return sessionId;
}

function parsePointerSourcePath(raw: string): string | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    const sourcePath = (value as { readonly sourcePath?: unknown }).sourcePath;
    return typeof sourcePath === 'string' ? sourcePath : undefined;
  } catch {
    return undefined;
  }
}

async function readPointer(file: string): Promise<{ readonly sourcePath: string } | undefined> {
  try {
    const sourcePath = parsePointerSourcePath(await readFile(file, 'utf8'));
    return sourcePath === undefined ? undefined : { sourcePath };
  } catch {
    return undefined;
  }
}
