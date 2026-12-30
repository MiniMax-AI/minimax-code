/**
 * Artifact roles: which files and links a task hands over (deliverables), which only back
 * them up (evidence), and which are working material (process).
 *
 * The role of one artifact is taken from the strongest source that speaks about it:
 * the user's correction, then Bunny's conclusion, then the task's own declaration, then
 * the system fallback. The fallback never makes a deliverable: an artifact nobody declared
 * is evidence, or process when it is code, a log or configuration.
 */
import { type DeliverAssetRole, isHttpUrl } from './deliver-assets.js';
import { normalizeAssetPathKey, workspaceAssetPathKey } from './message-assets.js';

export type ArtifactRole = DeliverAssetRole | 'process';
export type ArtifactRoleSource = 'user' | 'bunny' | 'task' | 'system';

export interface ResolvedArtifactRole {
  readonly role: ArtifactRole;
  readonly source: ArtifactRoleSource;
}

/**
 * Code, styles and build files, logs and diffs, and configuration: working material rather
 * than a result. The one table every surface falls back on.
 */
const PROCESS_EXTENSIONS = new Set(
  [
    'c cc cpp cxx cs go h hh hpp java js jsx kt kts mjs cjs php py ipynb rb rs scala groovy swift ts tsx vue svelte',
    'm mm pl lua r dart ex exs erl hs clj sh bash zsh fish ps1 bat cmd sql',
    'css scss sass less map gradle cmake proto thrift graphql gql',
    'diff patch',
    'cfg conf env ini lock properties toml yaml yml',
  ].flatMap((group) => group.split(' ')),
);

/**
 * Known execution records, whatever their format (`generation-request-1.json`): a structured
 * result such as `spec.json` stays evidence, these do not.
 */
const PROCESS_FILE_NAME =
  /^(?:generation[-_](?:request|receipt)|tool[-_](?:trace|calls)|runtime[-_](?:events|trace))(?=[-_.]|$)/i;

/** 代码本身可以是开发任务的产出，只有运行记录不能证明交付。传入文件名。 */
export function isExecutionRecord(name: string): boolean {
  return PROCESS_FILE_NAME.test(name) || /^.+\.(?:log|out|err|trace)$/iu.test(name);
}

/** The role an artifact gets when nobody declared one: never a deliverable. */
export function fallbackArtifactRole(path: string): Exclude<ArtifactRole, 'deliverable'> {
  if (isHttpUrl(path)) return 'evidence';
  const name = (path.trim().split(/[?#]/)[0] ?? '').split(/[\\/]/).pop() ?? '';
  if (isExecutionRecord(name)) return 'process';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return 'evidence';
  return PROCESS_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()) ? 'process' : 'evidence';
}

/**
 * The role a stored asset record (the JSON of one delivered item) declares, if any. A deployed
 * website (`type="website"` at an `http(s)://` URL) is a deliverable in its own right even when
 * `website_deploy`'s standard markup omits `role`.
 */
export function declaredArtifactRole(
  dataJson: string | null | undefined,
): DeliverAssetRole | undefined {
  if (!dataJson) return undefined;
  try {
    const value: unknown = JSON.parse(dataJson);
    if (typeof value !== 'object' || value === null) return undefined;
    const role: unknown = Reflect.get(value, 'role');
    if (role === 'deliverable' || role === 'evidence') return role;
    const type: unknown = Reflect.get(value, 'type');
    const path: unknown = Reflect.get(value, 'path');
    if (
      typeof type === 'string' &&
      type.trim().toLowerCase() === 'website' &&
      typeof path === 'string' &&
      isHttpUrl(path)
    ) {
      return 'deliverable';
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function collapseSlashes(value: string): string {
  let out = '';
  let previousSlash = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    const isSlash = char === '/' || char === '\\';
    if (isSlash) {
      if (!previousSlash) out += '/';
      previousSlash = true;
    } else {
      out += char;
      previousSlash = false;
    }
  }
  return out;
}

function trimLeadingDotSlashes(value: string): string {
  let start = 0;
  while (value.startsWith('./', start)) start += 2;
  return value.slice(start);
}

function normalizedArtifactPath(path: string): string {
  const trimmed = path.trim();
  if (isHttpUrl(trimmed)) return workspaceAssetPathKey(trimmed);
  const withoutScheme =
    trimmed.length >= 7 && trimmed.slice(0, 7).toLowerCase() === 'file://'
      ? trimmed.slice(7)
      : trimmed;
  const localPath = trimTrailingSlashes(trimLeadingDotSlashes(collapseSlashes(withoutScheme)));
  return /^[A-Za-z]:\//u.test(localPath) ? normalizeAssetPathKey(localPath) : localPath;
}

/**
 * Whether two references name the same artifact: equal once normalized, or one is a path
 * relative to the other's workspace (`out/report.html` names `/ws/out/report.html`).
 * Links only match links.
 */
export function sameArtifactPath(a: string, b: string): boolean {
  const left = normalizedArtifactPath(a);
  const right = normalizedArtifactPath(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (isHttpUrl(left) || isHttpUrl(right)) return false;
  const [longer, shorter] = left.length >= right.length ? [left, right] : [right, left];
  return !shorter.startsWith('/') && longer.endsWith(`/${shorter}`);
}

function listed(list: readonly string[] | undefined, path: string): boolean {
  return list?.some((entry) => sameArtifactPath(entry, path)) === true;
}

export interface ArtifactRoleFacts {
  readonly path: string;
  /** The user's own correction. */
  readonly user?: ArtifactRole;
  /** The role the task declared on its latest delivery of this artifact. */
  readonly declared?: DeliverAssetRole;
  /**
   * Bunny attached this artifact to the user in its own conversation without calling it
   * evidence. Only an old closure that recorded no roles falls back to it (C1).
   */
  readonly attachedByBunny?: boolean;
  /**
   * The artifact is in Bunny's own conversation: a role it declared is Bunny's word, and what
   * it attached undeclared is for the user.
   */
  readonly inCoordinator?: boolean;
  /** The roles the task's closure recorded. */
  readonly completion?: {
    readonly deliverables?: readonly string[];
    /** Bunny named the deliverables itself in its conclusion. */
    readonly namedByBunny?: boolean;
  };
}

/** Resolve one artifact's role: user, then Bunny, then the task's declaration, then the fallback. */
export function resolveArtifactRole(facts: ArtifactRoleFacts): ResolvedArtifactRole {
  if (facts.user) return { role: facts.user, source: 'user' };
  if (facts.inCoordinator) return { role: facts.declared ?? 'deliverable', source: 'bunny' };
  const completion = facts.completion;
  const recorded = completion?.deliverables !== undefined;
  if (recorded && completion?.namedByBunny) {
    if (listed(completion.deliverables, facts.path))
      return { role: 'deliverable', source: 'bunny' };
    if (facts.declared === 'deliverable') return { role: 'evidence', source: 'bunny' };
  }
  if (!recorded && facts.attachedByBunny) return { role: 'deliverable', source: 'bunny' };
  if (facts.declared) return { role: facts.declared, source: 'task' };
  if (recorded && listed(completion?.deliverables, facts.path))
    return { role: 'deliverable', source: 'task' };
  return { role: fallbackArtifactRole(facts.path), source: 'system' };
}
