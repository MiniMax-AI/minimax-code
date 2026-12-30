import { readdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function resolveBuiltinSkillsDir(): Promise<string | undefined> {
  for (const candidate of getBuiltinSkillsDirCandidates()) {
    if (await isDirectory(candidate)) return candidate;
  }
  return undefined;
}

export async function resolveBuiltinAgentsDir(): Promise<string | undefined> {
  for (const candidate of getBuiltinAgentsDirCandidates()) {
    if (await isDirectory(candidate)) return candidate;
  }
  return undefined;
}

export function getBuiltinSkillsDirCandidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return dedupePaths([
    process.env.MAVIS_BUILTIN_SKILLS_DIR,
    resolve(here, '../../../../assets/skills'),
    resolve(here, 'assets/skills'),
    resolve(process.cwd(), 'packages/local-runtime-v2/assets/skills'),
    resolve(process.cwd(), 'node_modules/@mavis/local-runtime-v2/assets/skills'),
  ]);
}

export function getBuiltinAgentsDirCandidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return dedupePaths([
    process.env.MAVIS_BUILTIN_AGENTS_DIR,
    resolve(here, '../../../../assets/agents'),
    resolve(here, 'assets/agents'),
    resolve(process.cwd(), 'packages/local-runtime-v2/assets/agents'),
    resolve(process.cwd(), 'assets/agents'),
  ]);
}

function dedupePaths(paths: Array<string | undefined>): string[] {
  return [...new Set(paths.filter((path): path is string => Boolean(path)))];
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    // `stat` rather than `access`: Electron's asar fs shim misreports directories to `access`.
    if (!(await stat(path)).isDirectory()) return false;
    const entries = await readdir(path, { withFileTypes: true });
    return entries.some((entry) => entry.isDirectory());
  } catch {
    return false;
  }
}
