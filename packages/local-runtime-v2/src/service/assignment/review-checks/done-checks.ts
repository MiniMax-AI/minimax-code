/**
 * Typed completion criteria (S3): a criterion may carry a check the runtime can run by itself,
 * so Bunny spends its reading on what needs judgement and never re-derives what a machine knows.
 *
 * Prototype storage: the check rides inside the criterion string as a trailing
 * `⟦check:{json}⟧` mark, so `done_when_json` keeps its `string[]` shape and nothing migrates.
 * A production version stores checks in a column of their own.
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';

/** A check the runtime runs against the delivered files, without a model. */
type DoneCheck =
  | { readonly kind: 'file_exists'; readonly file: string }
  | { readonly kind: 'contains'; readonly file: string; readonly all: readonly string[] }
  | { readonly kind: 'not_contains'; readonly file: string; readonly any: readonly string[] }
  | { readonly kind: 'heading'; readonly file: string; readonly all: readonly string[] };

/** One criterion as written, with its check when it has one. */
export interface DoneCriterion {
  readonly text: string;
  readonly check?: DoneCheck;
}

/** What running one check found. */
export interface DoneCheckResult {
  readonly criterion: string;
  readonly check: DoneCheck;
  readonly passed: boolean;
  /**
   * The check could not run: no delivered file matches its `file`, or the file cannot be read.
   * Not a failure — the criterion is left for judgement instead.
   */
  readonly unchecked?: true;
  /** Why it failed or could not run, in the user's language; '' when it passed. */
  readonly detail: string;
}

/** Why a delivered file could not be read for a check; undefined from a reader means it is gone. */
interface UnreadableDeliverable {
  readonly unreadable: 'too_large' | 'failed';
  /** The file's size, when it is known. */
  readonly bytes?: number;
  /** The system's error code or message for a failed read. */
  readonly error?: string;
}

/**
 * Reads one delivered file by its recorded path: its text, undefined when no file is there, or
 * why it could not be read.
 */
export type ReadDeliverable = (path: string) => Promise<string | UnreadableDeliverable | undefined>;

/** The size in bytes of one delivered file; undefined when it cannot be found. */
export type SizeDeliverable = (path: string) => Promise<number | undefined>;

const MARK = /\s*⟦check:(\{.*\})⟧\s*$/u;
/**
 * The largest file a check reads, 32 MiB. Every text deliverable seen so far is far below it; a
 * larger file is not read into memory and its check is reported as not run, with its size,
 * so its criterion goes to judgement instead of failing.
 */
const MAX_CHECK_BYTES = 32 * 1024 * 1024;

function texts(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && item.trim().length > 0)
  );
}

/** Whether a value is a well-formed check; anything else is treated as no check at all. */
function isDoneCheck(value: unknown): value is DoneCheck {
  if (typeof value !== 'object' || value === null) return false;
  const check = value as Record<string, unknown>;
  if (typeof check.file !== 'string' || !check.file.trim()) return false;
  switch (check.kind) {
    case 'file_exists':
      return true;
    case 'contains':
    case 'heading':
      return texts(check.all);
    case 'not_contains':
      return texts(check.any);
    default:
      return false;
  }
}

/**
 * The stored form of a criterion: its text, then its check mark when it has one. The tool layer
 * writes the same form (agent-tools local-assignment-tools.ts `storedCriterion`).
 * @internal Exported only for focused tests.
 */
export function encodeCriterion(text: string, check?: DoneCheck): string {
  const trimmed = text.trim();
  return check ? `${trimmed} ⟦check:${JSON.stringify(check)}⟧` : trimmed;
}

/** A stored criterion read back; a malformed mark leaves the whole string as plain text. */
export function parseCriterion(raw: string): DoneCriterion {
  const match = MARK.exec(raw);
  if (!match?.[1]) return { text: raw.trim() };
  try {
    const check: unknown = JSON.parse(match[1]);
    if (isDoneCheck(check)) return { text: raw.slice(0, match.index).trim(), check };
  } catch {
    // Not a mark this runtime wrote: keep the text as the user's own words.
  }
  return { text: raw.trim() };
}

/** The criterion as people read it, without its check mark. */
export function criterionText(raw: string): string {
  return parseCriterion(raw).text;
}

/**
 * The delivered path a check's `file` names: the same path, a path ending in it, or the only
 * delivered file with that base name. Undefined when none or more than one matches.
 * @internal Exported only for focused tests.
 */
export function matchDeliverable(file: string, delivered: readonly string[]): string | undefined {
  const name = file.trim().replace(/\\/g, '/');
  const exact = delivered.find((path) => path.replace(/\\/g, '/') === name);
  if (exact) return exact;
  const suffix = delivered.filter((path) => path.replace(/\\/g, '/').endsWith(`/${name}`));
  if (suffix.length === 1) return suffix[0];
  const named = delivered.filter((path) => basename(path) === basename(name));
  return named.length === 1 ? named[0] : undefined;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/** A reader for one task's deliveries: relative paths resolve against its workspace. */
export function deliverableReader(workspaceDir: string): ReadDeliverable {
  return async (path) => {
    const file = isAbsolute(path) ? path : resolve(workspaceDir, path);
    try {
      const info = await stat(file);
      if (!info.isFile()) return { unreadable: 'failed', error: 'not a regular file' };
      if (info.size > MAX_CHECK_BYTES) return { unreadable: 'too_large', bytes: info.size };
      return (await readFile(file)).toString('utf8');
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      return { unreadable: 'failed', error: code ?? String(error) };
    }
  };
}

/** File sizes for one task's deliveries, without reading them. */
export function deliverableSize(workspaceDir: string): SizeDeliverable {
  return async (path) => {
    try {
      const info = await stat(isAbsolute(path) ? path : resolve(workspaceDir, path));
      return info.isFile() ? info.size : undefined;
    } catch {
      return undefined;
    }
  };
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Why a check could not run, in the user's language: the file was never delivered, is no longer
 * on disk, is too large to read, or failed to read. Each names its file.
 */
function uncheckedDetail(
  file: string,
  path: string | undefined,
  result: UnreadableDeliverable | undefined,
): string {
  if (path === undefined) return `交付文件里没有 ${file}，无法机器检查`;
  if (!result) return `交付文件 ${path} 已不在磁盘上，无法机器检查`;
  if (result.unreadable === 'too_large')
    return `交付文件 ${path} 有 ${megabytes(result.bytes ?? 0)}，超过机器检查上限 ${megabytes(MAX_CHECK_BYTES)}，未做机器检查`;
  return `读取交付文件 ${path} 失败（${result.error ?? '未知错误'}），无法机器检查`;
}

function headings(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line)?.[1])
    .filter((line): line is string => line !== undefined);
}

function outcome(check: DoneCheck, content: string): string {
  switch (check.kind) {
    case 'file_exists':
      return '';
    case 'contains': {
      const missing = check.all.filter((needle) => !content.includes(needle));
      return missing.length ? `缺少：${missing.join('、')}` : '';
    }
    case 'not_contains': {
      const found = check.any.filter((needle) => content.includes(needle));
      return found.length ? `不应出现：${found.join('、')}` : '';
    }
    case 'heading': {
      const titles = headings(content);
      const missing = check.all.filter((needle) => !titles.some((title) => title.includes(needle)));
      return missing.length ? `缺少标题：${missing.join('、')}` : '';
    }
  }
}

/** A check that ran and found the files short of the criterion. */
export function failedCheck(result: DoneCheckResult): boolean {
  return !result.passed && !result.unchecked;
}

/** Runs every typed criterion against the delivered files; plain criteria are skipped. */
export async function runDoneChecks(
  criteria: readonly string[],
  delivered: readonly string[],
  read: ReadDeliverable,
): Promise<DoneCheckResult[]> {
  const results: DoneCheckResult[] = [];
  for (const raw of criteria) {
    const { text, check } = parseCriterion(raw);
    if (!check) continue;
    const path = matchDeliverable(check.file, delivered);
    const content = path === undefined ? undefined : await read(path);
    // A file too large to read still exists: that is all `file_exists` asks.
    if (check.kind === 'file_exists' && content !== undefined) {
      results.push({ criterion: text, check, passed: true, detail: '' });
      continue;
    }
    if (typeof content !== 'string') {
      const detail = uncheckedDetail(check.file, path, content);
      results.push({ criterion: text, check, passed: false, unchecked: true, detail });
      continue;
    }
    const detail = outcome(check, content);
    results.push({ criterion: text, check, passed: detail === '', detail });
  }
  return results;
}
