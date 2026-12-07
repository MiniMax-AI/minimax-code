import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BROWSER_PROGRAM_API,
  BROWSER_PROGRAM_EXAMPLES,
  CONTROL_IN_APP_BROWSER_SKILL_NAME,
} from '@mavis/agent-tools/desktop';

import { readBuiltinMavisSkillFile } from '../../../infra/util/mavis-skill-asset.js';
import type { BrowserUseBuiltinSkillDescriptor } from '../contracts.js';

/** The Skill's part that `run_script` makes untrue on a Browser program turn. */
const SCRIPT_SECTION_HEADING = '## Scripted Input With run_script\n';
const AFTER_SCRIPT_SECTION_HEADING = '## Screenshot Visibility Boundary\n';
const PROGRAM_SECTION_BEFORE_HEADING = '## Start With Inspect\n';
const PROGRAM_LIBRARY_REFERENCE = `### Library Declarations

\`\`\`ts
${BROWSER_PROGRAM_API}
\`\`\`

### Short Examples

\`\`\`js
${BROWSER_PROGRAM_EXAMPLES}
\`\`\`
`;
const PROGRAM_JAVASCRIPT_RULE =
  '- Page JavaScript runs only through a program\'s `page.evaluate` family under "Page JavaScript"\n  above. Never simulate JavaScript execution through another tool.\n';
const PROGRAM_TEXT_REPLACEMENTS: readonly (readonly [string, string])[] = [
  [
    'Read page data with `query`, not a `run_script` that reads the DOM:\n',
    'A single step reads page data with `query`; a program reads with its locators:\n',
  ],
  [
    `- Arbitrary JavaScript execution is unavailable outside \`run_script\`: when the active provider
  exposes \`run_script\`, page JavaScript runs only through its \`page.evaluate\` under the evidence
  rules above; otherwise it is unavailable entirely. Never simulate JavaScript execution through
  another tool.\n`,
    PROGRAM_JAVASCRIPT_RULE,
  ],
  [
    `When this turn exposes Browser only inside \`run_code\`, "one at a time" means awaiting each Browser
call in order inside the program, not one model response per action. Put one whole bounded step in a
single program: fill the related fields, type a search term with \`observe.waitForText\`, click the
matching option from that observation, and read the form back. Check`,
    `Single-step Browser calls inside \`run_code\` run one at a time; Browser Programs above says what
belongs in one program. Check`,
  ],
  [
    'Use [run_script](#scripted-input-with-run_script)\nfor multi-step input or page checks.',
    'Use a `run_script` program (Browser Programs below)\nfor multi-step input or page checks.',
  ],
  [
    'including\nthe writes of a Browser program)',
    'including\nthe writes of a Browser program; a program takes control as "Pages And Control" in\nBrowser Programs says)',
  ],
  [
    'On Electron, `run_script` works on your current HTTP(S) web page or Mini App tab. It uses the same\n`page` API, real keyboard/mouse input, screenshots, timeout and input release as the headless provider.\n',
    'On Electron, a `run_script` program works on your current HTTP(S) web page or Mini App tab. A\nprogram cannot open a Mini App: open it with the single-step `open_tab` first (it becomes the\ntab you control), then use `browser.page()`.\n',
  ],
];

interface BrowserSkillCacheEntry {
  readonly skillDir: string;
  readonly base: BrowserUseBuiltinSkillDescriptor;
  short?: BrowserUseBuiltinSkillDescriptor;
  program?: BrowserUseBuiltinSkillDescriptor;
  shortProgram?: BrowserUseBuiltinSkillDescriptor;
  programSection?: string;
}

const cacheByEnv = new Map<string, BrowserSkillCacheEntry>();

function currentCacheEntry(): BrowserSkillCacheEntry {
  const envKey = process.env.MAVIS_BUILTIN_AGENTS_V2_DIR?.trim() ?? '';
  const existing = cacheByEnv.get(envKey);
  if (existing) return existing;
  const loaded = readBuiltinMavisSkillFile(CONTROL_IN_APP_BROWSER_SKILL_NAME, {
    label: 'Browser Use',
  });
  const entry: BrowserSkillCacheEntry = {
    skillDir: loaded.skillDir,
    base: Object.freeze({
      name: CONTROL_IN_APP_BROWSER_SKILL_NAME,
      description: loaded.description,
      content: loaded.content,
      location: loaded.locationUri,
      sourceKind: 'builtin',
    }),
  };
  cacheByEnv.set(envKey, entry);
  return entry;
}

/** Reads the package-owned Browser Skill and fails closed when packaging is incomplete. */
export function readBrowserUseBuiltinSkillAsset(): BrowserUseBuiltinSkillDescriptor {
  return currentCacheEntry().base;
}

export function readBrowserUseShortSkillAsset(): BrowserUseBuiltinSkillDescriptor {
  const entry = currentCacheEntry();
  entry.short ??= loadBrowserUseShortSkillAsset(entry.base, entry.skillDir);
  return entry.short;
}

export function readBrowserUseProgramSkillAsset(short = false): BrowserUseBuiltinSkillDescriptor {
  const entry = currentCacheEntry();
  if (short) {
    entry.shortProgram ??= loadBrowserUseProgramSkillAsset(
      readBrowserUseShortSkillAsset(),
      readBrowserProgramSection(entry),
    );
    return entry.shortProgram;
  }
  entry.program ??= loadBrowserUseProgramSkillAsset(entry.base, readBrowserProgramSection(entry));
  return entry.program;
}

/**
 * Maps the built-in Browser Skill's tool-call references from `browser` to `toolName`
 * (for example `mcp_browser` on Desktop Host Binding turns), while keeping guest
 * program library globals such as `browser.page()` unchanged.
 */
export function withBrowserToolName(content: string, toolName: string): string {
  if (toolName === 'browser') return content;
  return content
    .replaceAll('native `browser` tool', `\`${toolName}\` tool`)
    .replaceAll(
      'When `browser` is not in your tool list',
      `When \`${toolName}\` is not in your tool list`,
    )
    .replaceAll('directly as\n`browser`,', `directly as\n\`${toolName}\`,`)
    .replaceAll('Call `browser` with', `Call \`${toolName}\` with`)
    .replaceAll('"query": "browser"', `"query": "${toolName}"`)
    .replaceAll('"select:browser"', `"select:${toolName}"`)
    .replaceAll('tool_name: "browser"', `tool_name: "${toolName}"`)
    .replaceAll('tools.browser(', `tools.${toolName}(`)
    .replaceAll('`browser({', `\`${toolName}({`)
    .replace(/(^|\n)( *?)browser\(\{/gu, `$1$2${toolName}({`)
    .replaceAll(
      'Read that file when a task needs a part named below; do not read it up front.',
      `Read that file when a task needs a part named below (examples written as \`browser({ ... })\` in that reference call \`${toolName}({ ... })\` in this session); do not read it up front.`,
    );
}

function readBrowserProgramSection(entry: BrowserSkillCacheEntry): string {
  entry.programSection ??= `${readFileSync(
    join(entry.skillDir, 'references', 'browser-programs.md'),
    'utf8',
  ).trimEnd()}\n\n${PROGRAM_LIBRARY_REFERENCE}`;
  return entry.programSection;
}

function loadBrowserUseShortSkillAsset(
  skill: BrowserUseBuiltinSkillDescriptor,
  skillDir: string,
): BrowserUseBuiltinSkillDescriptor {
  const shortSections = readFileSync(join(skillDir, 'references', 'skill-short.md'), 'utf8')
    .split(/^(?=## )/mu)
    .filter((section) => section.startsWith('## '));
  const content = shortSections.reduce((text, section) => {
    const heading = section.slice(0, section.indexOf('\n') + 1);
    const start = requiredIndex(text, `\n${heading}`) + 1;
    const end = requiredIndex(text.slice(start), '\n## ') + start;
    return `${text.slice(0, start)}${section.trimEnd()}\n${text.slice(end)}`;
  }, skill.content);
  return Object.freeze({ ...skill, content });
}

function loadBrowserUseProgramSkillAsset(
  skill: BrowserUseBuiltinSkillDescriptor,
  programSection: string,
): BrowserUseBuiltinSkillDescriptor {
  const scriptStart = requiredIndex(skill.content, SCRIPT_SECTION_HEADING);
  const scriptEnd = requiredIndex(skill.content, AFTER_SCRIPT_SECTION_HEADING);
  const withoutScript = skill.content.slice(0, scriptStart) + skill.content.slice(scriptEnd);
  const insertAt = requiredIndex(withoutScript, PROGRAM_SECTION_BEFORE_HEADING);
  const withProgram = `${withoutScript.slice(0, insertAt)}${programSection}\n${withoutScript.slice(insertAt)}`;
  const content = PROGRAM_TEXT_REPLACEMENTS.reduce((text, [from, to]) => {
    requiredIndex(text, from);
    return text.replace(from, to);
  }, withProgram);
  return Object.freeze({ ...skill, content });
}

function requiredIndex(content: string, text: string): number {
  const index = content.indexOf(text);
  if (index < 0) throw new Error(`Browser Use built-in Skill has no "${text.trim()}".`);
  return index;
}
