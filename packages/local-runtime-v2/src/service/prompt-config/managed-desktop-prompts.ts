import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Resolves the packaged built-in Agent prompt asset directory used by BuiltinAgentCatalog. */
export async function resolveBuiltinPromptAssetsDir(): Promise<string> {
  const configured = process.env.MAVIS_BUILTIN_AGENTS_V2_DIR?.trim();
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = configured
    ? [configured]
    : [
        resolve(here, '../../../assets/agents'),
        resolve(here, '../../assets/agents'),
        resolve(here, '../assets/agents'),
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
    await access(join(directory, 'builtin-agents.json'));
    return true;
  } catch {
    return false;
  }
}
