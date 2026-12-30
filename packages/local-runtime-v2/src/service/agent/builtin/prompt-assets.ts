import { access, readFile, readdir } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN_ROSTER_FILE } from './definitions.js';

/** Resolves the packaged built-in Agent prompt asset directory. */
export async function resolveBuiltinPromptAssetsDir(override?: string): Promise<string> {
  const configured = process.env.MAVIS_BUILTIN_AGENTS_V2_DIR?.trim() || override?.trim();
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = configured
    ? [configured]
    : [
        resolve(here, '../../../../assets/agents'),
        resolve(here, '../../../assets/agents'),
        resolve(here, '../../assets/agents'),
        resolve(here, 'assets/agents'),
        resolve(process.cwd(), 'packages/local-runtime-v2/assets/agents'),
        resolve(process.cwd(), 'assets/agents'),
        resolve(process.cwd(), 'assets/local-runtime-v2/agents'),
      ];
  for (const candidate of candidates) {
    if (await hasRoster(candidate)) return candidate;
  }
  throw new Error('Local Runtime V2 built-in Agent assets are missing.');
}

async function hasRoster(directory: string): Promise<boolean> {
  try {
    await access(join(directory, BUILTIN_ROSTER_FILE));
    return true;
  } catch {
    return false;
  }
}

/** Eagerly captures the complete package before any template in the run is rendered. */
export async function captureLocalPromptAssets(root: string): Promise<ReadonlyMap<string, string>> {
  const contents = new Map<string, string>();
  async function visit(relativeDir: string): Promise<void> {
    for (const entry of await readdir(join(root, relativeDir), { withFileTypes: true })) {
      const relativePath = posix.join(relativeDir, entry.name);
      if (entry.isDirectory()) await visit(relativePath);
      else if (entry.isFile() && /(?:\.md(?:\.hbs)?|\.json)$/u.test(entry.name)) {
        contents.set(relativePath, await readFile(join(root, relativePath), 'utf8'));
      }
    }
  }
  await visit('');
  return contents;
}
