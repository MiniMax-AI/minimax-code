/**
 * Transport written in the source. Loopback `http` exists only behind the
 * explicit test option; the user's git configuration may still rewrite the
 * URL (`url.<base>.insteadOf`) before git connects.
 */
export type GitTransport = 'https' | 'ssh' | 'http';

export interface GitRemoteParseOptions {
  /** Test seam for a loopback smart-HTTP server; production never enables it. */
  readonly allowLoopbackHttp?: boolean;
}

/** Browser pages whose path continues with `<ref>/<path>`; a blob path ends in a file. */
type GitWebRouteKind = 'tree' | 'blob';

export interface GitWebRoute {
  readonly kind: GitWebRouteKind;
  /** Decoded segments after the page name: a ref (which may contain `/`), then a path. */
  readonly tail: readonly string[];
}

/** Ref and repository directory read from a browser route. */
export interface GitRouteTarget {
  readonly ref: string;
  readonly path?: string;
}

export interface ParsedGitSource {
  readonly remote: GitRemote;
  /** Ref from the GitHub `owner/repo@ref` shorthand or a commit page. */
  readonly ref?: string;
  /** `<ref>/<path>` from a GitHub or GitLab tree / blob page; see `splitRouteTail`. */
  readonly route?: GitWebRoute;
}

interface RemoteParts {
  readonly url: string;
  readonly transport: GitTransport;
  readonly host: string;
  readonly segments: readonly string[];
  readonly port?: string;
}

/** What the path of an HTTP(S) URL names: the repository and, on a browser page, a route. */
interface BrowserPage {
  readonly repository: readonly string[];
  /** A browser page (not a clone URL): the clone URL gets the conventional `.git`. */
  readonly page: boolean;
  readonly ref?: string;
  readonly route?: GitWebRoute;
}

const MAX_INPUT_LENGTH = 2_048;
const PATH_SEGMENT = /^[A-Za-z0-9_.~-]+$/u;
const SSH_USER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/u;
const DNS_HOST =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const IPV6_HOST = /^\[[0-9a-f:.]+\]$/u;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
// `[user@]host:path` with no slash before the colon, as git defines it.
const SCP_LIKE = /^(?:([^@/:]+)@)?([^@/:]+):(.+)$/u;
const GITHUB_SHORTHAND = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})(?:@(.+))?$/u;
const BARE_HTTPS_HOST_PATH = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?\/(.+)$/u;
const GIT_CLONE_PREFIX = /^git\s+clone\s+([^\s-]+)$/iu;
const WRAPPING_QUOTES = /^(['"])(.+)\1$/u;
const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const HEX_HASH_VERSION = /^(?=.*[0-9])(?=.*[a-f])[0-9a-f]{7,64}$/iu;
const UNSAFE_PATH_CHARACTER = /[\\:*?"<>|\p{Cc}]/u;
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
// GitLab separates a repository from its pages with `/-/`; GitHub pages follow `owner/repo`.
const GITLAB_PAGE_MARKER = '-';
const ROUTE_KINDS: ReadonlyMap<string, GitWebRouteKind> = new Map([
  ['tree', 'tree'],
  ['commits', 'tree'],
  ['blob', 'blob'],
  ['raw', 'blob'],
  ['blame', 'blob'],
]);
const MAX_ROUTE_SEGMENTS = 32;
// Refs that are taken without asking the remote, as the GitHub import does.
const COMMON_REFS = new Set(['main', 'master', 'dev', 'develop', 'trunk']);
// A leading `-` would read as an option; the rest mirrors `git check-ref-format`.
const UNSAFE_REF_PATTERNS = [
  /^[-/.]/u,
  /[/.]$/u,
  /\.lock$/u,
  /\.\./u,
  /\/\//u,
  /@\{/u,
  /^@$/u,
  /[\s~^:?*[\\\p{Cc}]/u,
];

/** Cleans common copy-paste wrappers (`"..."`, `'...'`, `git clone <url>`). */
export function sanitizeGitSourceInput(raw: string): string {
  let value = raw.trim();
  const unwrapped = WRAPPING_QUOTES.exec(value);
  if (unwrapped?.[2]) value = unwrapped[2].trim();
  const cloned = GIT_CLONE_PREFIX.exec(value);
  if (cloned?.[1]) value = cloned[1].trim();
  return value;
}

/** A Git repository location that is safe to hand to git as one argument. */
export class GitRemote {
  /** Value passed to git. */
  readonly url: string;
  readonly transport: GitTransport;
  /** Lower-case host name without port. */
  readonly host: string;
  /** Repository path without a leading slash or trailing `.git`. */
  readonly repositoryPath: string;
  private readonly port: string;

  private constructor(parts: RemoteParts) {
    this.url = parts.url;
    this.transport = parts.transport;
    this.host = parts.host;
    this.repositoryPath = parts.segments.join('/').replace(/\.git$/iu, '');
    this.port = parts.port ?? '';
  }

  /**
   * Accepts `https://…` clone URLs and GitHub / GitLab browser pages (tree,
   * blob, commit and other repository pages, with their query and fragment
   * dropped), scheme-less `host.tld/owner/repo` URLs, `ssh://…`, scp-like
   * `git@host:path`, and GitHub `owner/repo[@ref]`. Credentials, other schemes,
   * ssh queries, and option-like hosts or users yield undefined.
   */
  static parse(input: string, options: GitRemoteParseOptions = {}): ParsedGitSource | undefined {
    const value = sanitizeGitSourceInput(input);
    if (!value || value.length > MAX_INPUT_LENGTH || /[\s\p{Cc}]/u.test(value)) return undefined;
    if (value.includes('://')) {
      return GitRemote.toParsedGitSource(parseUrlSource(value, options));
    }
    const bareHttps = expandBareHttpsUrl(value);
    if (bareHttps) {
      return GitRemote.toParsedGitSource(parseUrlSource(bareHttps, options));
    }
    const parts = parseScpParts(value);
    return parts ? { remote: new GitRemote(parts) } : parseGithubShorthand(value);
  }

  private static toParsedGitSource(
    source: { parts: RemoteParts; ref?: string; route?: GitWebRoute } | undefined,
  ): ParsedGitSource | undefined {
    if (!source) return undefined;
    return {
      remote: new GitRemote(source.parts),
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.route ? { route: source.route } : {}),
    };
  }

  static github(owner: string, repo: string): GitRemote | undefined {
    const name = repo.replace(/\.git$/iu, '');
    if (!GITHUB_OWNER.test(owner) || !isPathSegment(name)) return undefined;
    return new GitRemote({
      url: `https://github.com/${owner}/${name}.git`,
      transport: 'https',
      host: 'github.com',
      segments: [owner, name],
    });
  }

  /** Host and explicit port for logs; never the repository path. */
  displayHost(): string {
    return this.port ? `${this.host}:${this.port}` : this.host;
  }

  /** Same value for one repository written with or without `.git` or as a shorthand. */
  identity(): string {
    return `${this.transport}://${this.displayHost()}/${this.repositoryPath}`;
  }

  /** First repository path segment, lower-cased (GitHub owner, GitLab group). */
  owner(): string {
    return (this.repositoryPath.split('/')[0] ?? '').toLowerCase();
  }
}

function expandBareHttpsUrl(value: string): string | undefined {
  const match = BARE_HTTPS_HOST_PATH.exec(value);
  const rawHost = match?.[1]?.toLowerCase();
  const rest = match?.[3];
  if (!rawHost || !rest || !isBareDomainHost(rawHost) || !isBareRepositoryPath(rest)) {
    return undefined;
  }
  return `https://${rawHost}${match?.[2] ? `:${match[2]}` : ''}/${rest}`;
}

function isBareDomainHost(host: string): boolean {
  return host.includes('.') && DNS_HOST.test(host);
}

function isBareRepositoryPath(rest: string): boolean {
  const pathOnly = (rest.split(/[?#]/u)[0] ?? '').split('/').filter(Boolean);
  return pathOnly.length >= 2 || (pathOnly.length === 1 && /\.git$/iu.test(pathOnly[0] ?? ''));
}

/**
 * Splits a browser route without asking the remote: after a common branch or a
 * full commit SHA, or when the route names only a ref. A ref that may contain
 * `/` (`release/v2/plugins`) yields undefined; `resolveRoute` asks the remote.
 */
export function splitRouteTail(route: GitWebRoute): GitRouteTarget | undefined {
  const [first] = route.tail;
  if (!first) return undefined;
  const settled = route.tail.length === 1 || COMMON_REFS.has(first) || isFullCommitSha(first);
  return settled ? routeTarget(route, 1) : undefined;
}

/** Ref made of the first `split` segments; a blob path names a file, so its directory is kept. */
export function routeTarget(route: GitWebRoute, split: number): GitRouteTarget {
  const ref = route.tail.slice(0, split).join('/');
  const rest = route.tail.slice(split);
  const directory = route.kind === 'blob' ? rest.slice(0, -1) : rest;
  return directory.length > 0 ? { ref, path: directory.join('/') } : { ref };
}

export function isFullCommitSha(value: string): boolean {
  return FULL_COMMIT_SHA.test(value.toLowerCase());
}

/**
 * Returns an authored release version, or undefined when the value is blank or
 * a raw Git commit / tree / SHA-256 hash rather than a human version label.
 */
export function authoredPluginVersion(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (isFullCommitSha(trimmed) || HEX_HASH_VERSION.test(trimmed)) return undefined;
  return trimmed;
}

/** Branch or tag names accepted as a single git argument (subset of `check-ref-format`). */
export function isSafeGitRef(ref: string): boolean {
  return (
    ref.length > 0 && ref.length <= 255 && !UNSAFE_REF_PATTERNS.some((pattern) => pattern.test(ref))
  );
}

/**
 * Normalizes a repository-relative directory written by a catalog or a user
 * (`./a//b` → `a/b`, `.` → ``). Absolute, parent-relative, and non-portable
 * paths yield undefined.
 */
export function normalizeRepositoryPath(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.startsWith('/') || /^[A-Za-z]:/u.test(trimmed)) return undefined;
  if (UNSAFE_PATH_CHARACTER.test(trimmed)) return undefined;
  const segments = trimmed.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => segment === '..')) return undefined;
  return segments.join('/');
}

function parseUrlSource(
  value: string,
  options: GitRemoteParseOptions,
): { parts: RemoteParts; ref?: string; route?: GitWebRoute } | undefined {
  const url = parseUrl(value);
  const transport = url ? urlTransport(url, options) : undefined;
  if (!url || !transport || hasForbiddenUrlParts(url, value, transport)) return undefined;
  const page = isValidHost(url.hostname) ? readUrlPage(url, transport) : undefined;
  const segments = page ? validSegments(page.repository) : undefined;
  if (!page || !segments) return undefined;
  return { parts: urlRemoteParts(url, transport, segments, page.page), ...pageTarget(page) };
}

function readUrlPage(url: URL, transport: GitTransport): BrowserPage | undefined {
  if (transport !== 'ssh') return readBrowserPage(url);
  return { repository: url.pathname.split('/').filter(Boolean), page: false };
}

function pageTarget(page: BrowserPage): { ref?: string; route?: GitWebRoute } {
  return {
    ...(page.ref ? { ref: page.ref } : {}),
    ...(page.route ? { route: page.route } : {}),
  };
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Clone URL rebuilt from the URL parts git needs; a browser page gets the conventional `.git`. */
function urlRemoteParts(
  url: URL,
  transport: GitTransport,
  segments: readonly string[],
  page: boolean,
): RemoteParts {
  const hostname = url.hostname === 'www.github.com' ? 'github.com' : url.hostname;
  const host = url.port ? `${hostname}:${url.port}` : hostname;
  const user = url.username ? `${url.username}@` : '';
  const suffix = page && !/\.git$/iu.test(segments.at(-1) ?? '') ? '.git' : '';
  return {
    url: `${url.protocol}//${user}${host}/${segments.join('/')}${suffix}`,
    transport,
    host: hostname,
    segments,
    port: url.port,
  };
}

/** Repository and route named by an HTTP(S) path; the query and fragment are never read. */
function readBrowserPage(url: URL): BrowserPage | undefined {
  const segments = url.pathname.split('/').filter(Boolean);
  const marker = segments.indexOf(GITLAB_PAGE_MARKER);
  if (marker === 0) return undefined;
  if (marker > 0) return pageOf(segments.slice(0, marker), segments.slice(marker + 1));
  if (GITHUB_HOSTS.has(url.hostname) && segments.length > 2) {
    return pageOf(segments.slice(0, 2), segments.slice(2));
  }
  return { repository: segments, page: false };
}

function pageOf(repository: readonly string[], rest: readonly string[]): BrowserPage {
  const [name = '', ...encoded] = rest;
  const tail = encoded.map(safeDecode);
  if (tail.some((segment) => segment === undefined)) return { repository, page: true };
  const decoded = tail as string[];
  const first = decoded[0];
  if (name === 'commit' && first && isFullCommitSha(first)) {
    return { repository, page: true, ref: first.toLowerCase() };
  }
  const kind = ROUTE_KINDS.get(name);
  if (!kind || decoded.length === 0 || decoded.length > MAX_ROUTE_SEGMENTS) {
    return { repository, page: true };
  }
  return { repository, page: true, route: { kind, tail: decoded } };
}

function safeDecode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function urlTransport(url: URL, options: GitRemoteParseOptions): GitTransport | undefined {
  if (url.protocol === 'https:') return 'https';
  if (url.protocol === 'ssh:') return 'ssh';
  if (url.protocol === 'http:' && options.allowLoopbackHttp && LOOPBACK_HOSTS.has(url.hostname)) {
    return 'http';
  }
  return undefined;
}

function hasForbiddenUrlParts(url: URL, raw: string, transport: GitTransport): boolean {
  // URL parsing silently resolves dot segments; refuse them before it does.
  const [beforeQuery = ''] = raw.split(/[?#]/u);
  const dotSegment = beforeQuery.split('/').some((segment) => segment === '.' || segment === '..');
  if (dotSegment || url.password) return true;
  // A browser page carries a query or fragment that git never needs; ssh URLs have none.
  if (transport === 'ssh' && (raw.includes('?') || raw.includes('#'))) return true;
  // An HTTP(S) user name is a credential; an SSH user name is the login account.
  if (url.username && transport !== 'ssh') return true;
  return Boolean(url.username) && !SSH_USER.test(url.username);
}

function parseScpParts(value: string): RemoteParts | undefined {
  const match = SCP_LIKE.exec(value);
  const user = match?.[1];
  const host = match?.[2]?.toLowerCase();
  const rawPath = match?.[3];
  // A one-letter host is a Windows drive (`C:/…`), never a remote.
  if (!host || !rawPath || host.length < 2 || !isValidHost(host)) return undefined;
  if (user !== undefined && !SSH_USER.test(user)) return undefined;
  const segments = repositorySegments(rawPath);
  if (!segments) return undefined;
  const path = `${rawPath.startsWith('/') ? '/' : ''}${segments.join('/')}`;
  return { url: `${user ? `${user}@` : ''}${host}:${path}`, transport: 'ssh', host, segments };
}

function parseGithubShorthand(value: string): ParsedGitSource | undefined {
  const match = GITHUB_SHORTHAND.exec(value);
  const ref = match?.[3];
  const remote = match?.[1] && match[2] ? GitRemote.github(match[1], match[2]) : undefined;
  if (!remote || (ref !== undefined && !isSafeGitRef(ref))) return undefined;
  return { remote, ...(ref ? { ref } : {}) };
}

function repositorySegments(pathname: string): string[] | undefined {
  return validSegments(pathname.split('/').filter(Boolean));
}

function validSegments(segments: readonly string[]): string[] | undefined {
  if (segments.length === 0 || !segments.every(isPathSegment)) return undefined;
  return [...segments];
}

function isPathSegment(segment: string): boolean {
  return (
    PATH_SEGMENT.test(segment) && segment !== '.' && segment !== '..' && !segment.startsWith('-')
  );
}

function isValidHost(host: string): boolean {
  return DNS_HOST.test(host) || IPV6_HOST.test(host);
}
