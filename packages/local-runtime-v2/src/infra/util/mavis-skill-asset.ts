import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import yaml from 'yaml';

interface BuiltinMavisSkillFile {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly locationUri: string;
  readonly skillDir: string;
}

/**
 * Reads a built-in Mavis Skill (`assets/agents/mavis/skills/<skillName>/SKILL.md`),
 * honoring `MAVIS_BUILTIN_AGENTS_V2_DIR` and packaged layout fallbacks.
 */
export function readBuiltinMavisSkillFile(
  skillName: string,
  options: { readonly label?: string } = {},
): BuiltinMavisSkillFile {
  const label = options.label ?? skillName;
  const location = resolveMavisSkillAssetPath(skillName, label);
  const content = readFileSync(location, 'utf8');
  const frontmatter = parseSkillFrontmatter(content, label);
  if (frontmatter.name !== skillName) {
    throw new Error(`${label} built-in Skill has an invalid name.`);
  }
  const description =
    typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
  if (!description) {
    throw new Error(`${label} built-in Skill has no description.`);
  }
  return {
    name: skillName,
    description,
    content,
    locationUri: pathToFileURL(location).href.replace(/^file:/u, 'files:'),
    skillDir: dirname(location),
  };
}

function resolveMavisSkillAssetPath(skillName: string, label: string): string {
  const relative = join('mavis', 'skills', skillName, 'SKILL.md');
  const configured = process.env.MAVIS_BUILTIN_AGENTS_V2_DIR?.trim();
  const here = dirname(fileURLToPath(import.meta.url));
  const roots = configured
    ? [configured]
    : [
        resolve(here, '../../../assets/agents'),
        resolve(here, 'assets/agents'),
        resolve(process.cwd(), 'packages/local-runtime-v2/assets/agents'),
        resolve(process.cwd(), 'assets/agents'),
        resolve(process.cwd(), 'assets/local-runtime-v2/agents'),
      ];
  for (const root of roots) {
    const candidate = join(root, relative);
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // Continue through source, compiled package, and bundled package layouts.
    }
  }
  throw new Error(`${label} built-in Skill asset is missing.`);
}

function parseSkillFrontmatter(content: string, label: string): Readonly<Record<string, unknown>> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
  if (!match) throw new Error(`${label} built-in Skill has no frontmatter.`);
  const value: unknown = yaml.parse(match[1] ?? '');
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} built-in Skill frontmatter is invalid.`);
  }
  return value as Readonly<Record<string, unknown>>;
}
