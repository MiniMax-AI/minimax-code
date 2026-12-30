import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';

import {
  PLUGIN_APPEARANCE_DECLARATION_PATH,
  type PluginAppearanceContribution,
} from '@mavis/shared/plugin-appearance';
import { pluginAppearancePageDirectory } from '@mavis/shared/plugin-appearance-validation';

/**
 * Lowercase hex sha256 over the declaration, the font files, the wallpaper files and every file
 * of each page directory, in path order (path, size, then content per file). Hex only, so the main process can
 * use it as a cache directory name on every platform.
 */
export async function computePluginAppearanceDigest(
  rootPath: string,
  contribution: PluginAppearanceContribution,
): Promise<string> {
  const files = new Set<string>([PLUGIN_APPEARANCE_DECLARATION_PATH]);
  for (const font of contribution.fonts) {
    for (const file of font.files ?? []) files.add(file.path);
  }
  for (const wallpaper of contribution.wallpapers) {
    if ('image' in wallpaper) files.add(wallpaper.image);
    else {
      files.add(wallpaper.video);
      files.add(wallpaper.poster);
    }
  }
  for (const page of contribution.pages) {
    const directory = pluginAppearancePageDirectory(page.entry);
    for (const file of await listDirectoryFiles(rootPath, directory)) files.add(file);
  }
  const hash = createHash('sha256');
  for (const relativePath of [...files].sort()) {
    await hashFile(hash, rootPath, relativePath);
  }
  return hash.digest('hex');
}

async function listDirectoryFiles(rootPath: string, relativeDirectory: string): Promise<string[]> {
  const files: string[] = [];
  const directory = path.join(rootPath, ...relativeDirectory.split('/'));
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relativePath = `${relativeDirectory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await listDirectoryFiles(rootPath, relativePath)));
    else if (entry.isFile()) files.push(relativePath);
    else throw new Error(`${relativePath} is not a regular file`);
  }
  return files;
}

async function hashFile(
  hash: ReturnType<typeof createHash>,
  rootPath: string,
  relativePath: string,
): Promise<void> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(path.join(rootPath, ...relativePath.split('/')), flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${relativePath} is not a regular file`);
    hash.update(`${relativePath}\0${String(stat.size)}\0`);
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, stat.size - offset),
        offset,
      );
      if (bytesRead === 0) throw new Error(`${relativePath} changed while hashed`);
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
}
