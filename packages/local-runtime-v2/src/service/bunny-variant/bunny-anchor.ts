/**
 * The Bunny system prompt as an anchor. A request carries the prompt the bundled
 * `system-prompt.md` renders to under the Turn's switches (helper agents, memory, verdict gate),
 * so the anchor is found by rendering the bundled file every way and looking for each result in
 * the request. A replacement file is rendered under the switches that matched, through the same
 * renderer Bunny itself uses, so the swapped-in text is what that build would have sent.
 *
 * A recording made by another build that shares the data directory (an older package, the Chinese
 * and the English test packages) carries a prompt no local rendering produces, and a package has no
 * git history to look it up in. The recording's own Bunny span is the anchor then, and the
 * replacement is rendered under the switches the runtime config sets now.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { type BunnyPromptSwitches, resolveAgentCapabilities } from '@mavis/config';

import { BUNNY_AGENT_RENDERER_ENTRY } from '../agent/index.js';
import type { BunnyPromptFile, BunnyPromptMismatch } from './contracts.js';
import { countOccurrences, forEachString, replaceEverywhere } from './request-edit.js';

const run = promisify(execFile);
/** How far back a recording's prompt is looked for once the working copy has been edited. */
const REVISION_LIMIT = 40;
const GIT_TIMEOUT_MS = 5_000;
/** How much of the first differing line a mismatch shows from each side. */
const EXCERPT_LENGTH = 80;

const BUNNY_OPEN = '<bunny>';
const BUNNY_CLOSE = '</bunny>';
const RUNTIME_OPEN = '<runtime>';
const RUNTIME_CLOSE = '</runtime>';

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) =>
      typeof part === 'string' ? part : String((part as { text?: unknown } | null)?.text ?? ''),
    )
    .join('');
}

/** The system prompt text of a request body (Messages API `system`, a system message, instructions). */
export function systemTextOf(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const fields = body as Readonly<Record<string, unknown>>;
  if (fields.system !== undefined) return contentText(fields.system);
  const messages = Array.isArray(fields.messages)
    ? (fields.messages as Readonly<Record<string, unknown>>[])
    : [];
  const first = messages.find((m) => m?.role === 'system' || m?.role === 'developer');
  if (first) return contentText(first.content);
  return typeof fields.instructions === 'string' ? fields.instructions : '';
}

/**
 * Bunny's own part of a system prompt, <bunny>…</bunny> plus the <runtime>…</runtime> right after
 * it: exactly what a `prompt` version replaces (the shadow baseline reads the same span, see
 * scripts/bunny-shadow/launcher/fixtures/bunny-span-cases.json).
 */
export function bunnyPartOf(systemText: string): string | undefined {
  const start = systemText.indexOf(BUNNY_OPEN);
  if (start < 0) return undefined;
  const bunnyEnd = systemText.indexOf(BUNNY_CLOSE, start);
  if (bunnyEnd < 0) return undefined;
  const afterBunny = bunnyEnd + BUNNY_CLOSE.length;
  const runtimeStart = systemText.indexOf(RUNTIME_OPEN, afterBunny);
  if (runtimeStart < 0 || systemText.slice(afterBunny, runtimeStart).trim() !== '')
    return undefined;
  const runtimeEnd = systemText.indexOf(RUNTIME_CLOSE, runtimeStart);
  if (runtimeEnd < 0) return undefined;
  return systemText.slice(start, runtimeEnd + RUNTIME_CLOSE.length);
}

const renderer = BUNNY_AGENT_RENDERER_ENTRY[1];
type RenderInput = Parameters<typeof renderer.renderParts>[0]['input'];

/** The files beside `system-prompt.md` that the renderer reads. */
const COMPANION_FILES = ['memory-policy.md', 'runtime-facts.md', 'verdict-discipline.md'] as const;

/** @internal Exported only for focused tests. */
export const BUNNY_PROMPT_SWITCHES: readonly BunnyPromptSwitches[] = Array.from(
  { length: 16 },
  (_, mask) => ({
    bunnyHelperAgents: Boolean(mask & 8),
    bunnyMemory: Boolean(mask & 4),
    bunnyVerdictGate: Boolean(mask & 2),
    bunnyNonZhLocale: Boolean(mask & 1),
  }),
);

/** A companion file the bundle may not ship is simply left out. */
async function copyIfPresent(from: string, to: string, name: string): Promise<void> {
  try {
    await copyFile(join(from, name), join(to, name));
  } catch {
    // absent in this bundle
  }
}

/**
 * The prompt `agentDir` renders to; `template` stands in for its `system-prompt.md`.
 * @internal Exported only for focused tests.
 */
export async function renderBunnyPrompt(
  agentDir: string,
  switches: BunnyPromptSwitches,
  template?: string,
): Promise<string> {
  // Bunny's renderer only reads the switches; the other fields are fixed placeholders.
  const input: RenderInput = {
    agentName: 'bunny',
    surface: 'interactive',
    appMode: 'coding',
    locale: 'zh',
    promptChannel: 'online',
    capabilities: resolveAgentCapabilities(undefined),
    ...switches,
  };
  if (template === undefined) return (await renderer.renderParts({ agentDir, input })).agentPrompt;
  const scratch = await mkdtemp(join(tmpdir(), 'bunny-variant-'));
  try {
    await Promise.all(COMPANION_FILES.map((name) => copyIfPresent(agentDir, scratch, name)));
    await writeFile(join(scratch, 'system-prompt.md'), template, 'utf8');
    return (await renderer.renderParts({ agentDir: scratch, input })).agentPrompt;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export interface LocatedBunnyPrompt {
  readonly switches: BunnyPromptSwitches;
  readonly text: string;
  /** Set when no local version matched and the recording's own Bunny span is the anchor. */
  readonly source?: 'recorded';
}

/** Earlier versions of a prompt file, newest first; at most `limit` of them when given. */
export type PromptRevisions = (path: string, limit?: number) => Promise<readonly string[]>;

/**
 * The committed versions of `path`, newest first; empty outside a git checkout, as in a package.
 * Editing the working copy must not lose the anchor: the recording still holds the old text.
 */
export const gitPromptRevisions: PromptRevisions = async (path, limit = REVISION_LIMIT) => {
  const cwd = dirname(path);
  const name = basename(path);
  const git = async (...args: string[]) =>
    (await run('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 })).stdout;
  try {
    const hashes = (
      await git('log', `-n${Math.min(limit, REVISION_LIMIT)}`, '--format=%H', '--', name)
    )
      .split('\n')
      .filter(Boolean);
    const versions: string[] = [];
    for (const hash of hashes) versions.push(await git('show', `${hash}:./${name}`));
    return [...new Set(versions)];
  } catch {
    return [];
  }
};

/** Where the prompt file stands now; `modified` compares it with the last committed version. */
export async function readBunnyPromptFile(
  agentDir: string,
  revisions: PromptRevisions,
): Promise<BunnyPromptFile> {
  const path = join(agentDir, 'system-prompt.md');
  const [info, content] = await Promise.all([stat(path), readFile(path, 'utf8')]);
  // Only the last commit is compared; the page polls this, so do not read the whole history.
  const committed = (await revisions(path, 1))[0];
  return {
    path,
    mtimeMs: info.mtimeMs,
    contentHash: createHash('sha256').update(content).digest('hex'),
    modified: committed !== undefined && committed !== content,
  };
}

async function findRendering(
  body: unknown,
  agentDir: string,
  template?: string,
): Promise<LocatedBunnyPrompt | undefined> {
  for (const switches of BUNNY_PROMPT_SWITCHES) {
    const text = await renderBunnyPrompt(agentDir, switches, template);
    if (text && countOccurrences(body, text) > 0) return { switches, text };
  }
  return undefined;
}

/**
 * The recording's own <bunny>…</bunny> plus <runtime>…</runtime> span, cut from its system prompt
 * by the same rule as the first-step preview, with `switches` to render a replacement under.
 */
function recordedBunnyPrompt(
  body: unknown,
  switches: BunnyPromptSwitches,
): LocatedBunnyPrompt | undefined {
  const span = bunnyPartOf(systemTextOf(body));
  return span ? { switches, text: span, source: 'recorded' } : undefined;
}

/**
 * The prompt as this request carries it: the file as it is now, then its earlier versions, then,
 * with `fallbackSwitches`, the recording's own Bunny span. Undefined when none is in the request.
 */
export async function locateBunnyPrompt(
  body: unknown,
  agentDir: string,
  revisions?: PromptRevisions,
  fallbackSwitches?: BunnyPromptSwitches,
): Promise<LocatedBunnyPrompt | undefined> {
  const current = await findRendering(body, agentDir);
  if (current) return current;
  for (const template of revisions ? await revisions(join(agentDir, 'system-prompt.md')) : []) {
    const located = await findRendering(body, agentDir, template);
    if (located) return located;
  }
  return fallbackSwitches ? recordedBunnyPrompt(body, fallbackSwitches) : undefined;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
  return index;
}

/** The line of `text` starting at `start`, cut to a readable length. */
function excerpt(text: string, start: number): string {
  const end = text.indexOf('\n', start);
  const line = text.slice(start, end === -1 ? undefined : end);
  return line.length > EXCERPT_LENGTH ? `${line.slice(0, EXCERPT_LENGTH)}…` : line;
}

interface PromptMatch {
  readonly length: number;
  readonly local: string;
  readonly recorded: string;
  readonly at: number;
}

/** The place in `texts` where `local` (starting with `head`) agrees the longest, if longer than `best`. */
function longestMatch(
  texts: readonly string[],
  local: string,
  head: string,
  best: PromptMatch | undefined,
): PromptMatch | undefined {
  let found = best;
  for (const text of texts) {
    for (let at = text.indexOf(head); at !== -1; at = text.indexOf(head, at + 1)) {
      const length = commonPrefixLength(local, at === 0 ? text : text.slice(at));
      if (!found || length > found.length) found = { length, local, recorded: text, at };
    }
  }
  return found;
}

/**
 * Why the local prompt was not found in a request, for a reader to act on. The rendering that
 * agrees with the request the longest (from where its first line sits) gives the first line that
 * differs and both versions of it. A recording made by another build that shares this data
 * directory (a Chinese and an English test package, an older package) carries that build's
 * prompt, so it usually differs within the first lines; `absent` means no Bunny prompt at all.
 */
export async function describeBunnyPromptMismatch(
  body: unknown,
  agentDir: string,
): Promise<BunnyPromptMismatch> {
  const promptPath = join(agentDir, 'system-prompt.md');
  const texts: string[] = [];
  forEachString(body, (text) => texts.push(text));
  let best: PromptMatch | undefined;
  for (const switches of BUNNY_PROMPT_SWITCHES) {
    const local = await renderBunnyPrompt(agentDir, switches);
    const head = local.split('\n', 1)[0] ?? '';
    if (head) best = longestMatch(texts, local, head, best);
  }
  if (!best) return { reason: 'absent', promptPath };
  const lineStart = best.local.lastIndexOf('\n', best.length - 1) + 1;
  return {
    reason: 'differs',
    promptPath,
    line: best.local.slice(0, lineStart).split('\n').length,
    recorded: excerpt(best.recorded, best.at + lineStart),
    local: excerpt(best.local, lineStart),
  };
}

/**
 * The body with the bundled prompt replaced by `path` rendered the same way. The file is read on
 * every call, so an edit saved between runs is what the next run sends. Undefined: no anchor.
 */
export async function swapBunnyPrompt<T>(
  body: T,
  agentDir: string,
  path: string,
  known?: LocatedBunnyPrompt,
): Promise<T | undefined> {
  const located = known ?? (await locateBunnyPrompt(body, agentDir));
  if (!located) return undefined;
  const replacement = await renderBunnyPrompt(
    agentDir,
    located.switches,
    await readFile(path, 'utf8'),
  );
  return replaceEverywhere(body, located.text, replacement);
}
