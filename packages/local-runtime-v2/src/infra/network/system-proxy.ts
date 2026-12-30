import { execFile } from 'node:child_process';

const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const;
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'];
const LOOPBACK = ['localhost', '127.0.0.1', '::1'];
const TOOL_TIMEOUT_MS = 5_000;

/**
 * Set by the Electron utility when its *_PROXY came from Chromium's one-time system proxy
 * resolution rather than from the user; such a proxy is re-read like the system's.
 */
const SYSTEM_PROXY_INJECTED_ENV = 'MCODE_SYSTEM_PROXY_INJECTED';

export interface SystemProxy {
  readonly url?: string;
  /** Per-protocol proxy URLs when HTTP and HTTPS do not share a single unified proxy. */
  readonly protocols?: {
    readonly http?: string;
    readonly https?: string;
  };
  readonly bypass: readonly string[];
  /** A PAC script decides; only Chromium can read it, so an injected proxy stands. */
  readonly pac?: boolean;
}

export interface HostNetworkSeams {
  readonly platform?: NodeJS.Platform;
  /** Runs a system tool; tests stub it. Resolves stdout, rejects on failure or timeout. */
  readonly run?: (file: string, args: readonly string[]) => Promise<string>;
  readonly readText?: (file: string) => Promise<string>;
  readonly home?: string;
}

export function runSystemNetworkTool(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: TOOL_TIMEOUT_MS, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });
}

function scutilPair(line: string): [string, string] | undefined {
  const at = line.indexOf(' : ');
  return at > 0 ? [line.slice(0, at).trim(), line.slice(at + 3).trim()] : undefined;
}

function scutilValues(out: string): { values: Map<string, string>; bypass: string[] } {
  const values = new Map<string, string>();
  const bypass: string[] = [];
  let inList = false;
  for (const raw of out.split('\n')) {
    const line = raw.trim();
    const pair = scutilPair(line);
    if (inList) {
      inList = line !== '}';
      if (inList && pair) bypass.push(pair[1]);
    } else if (pair?.[0] === 'ExceptionsList') inList = true;
    else if (pair) values.set(pair[0], pair[1]);
  }
  return { values, bypass };
}

function buildProtocolSystemProxy(
  http: string | undefined,
  https: string | undefined,
  socks: string | undefined,
  bypass: readonly string[],
): SystemProxy | undefined {
  const url = https ?? http ?? socks;
  if (!url) return undefined;
  const httpProxy = http ?? socks;
  const httpsProxy = https ?? socks;
  if (httpProxy === httpsProxy) {
    return { url, bypass };
  }
  return {
    url,
    protocols: {
      ...(httpProxy ? { http: httpProxy } : {}),
      ...(httpsProxy ? { https: httpsProxy } : {}),
    },
    bypass,
  };
}

/** `scutil --proxy`: preserves independent HTTP/HTTPS entries while falling back to SOCKS. @internal */
export function parseScutilProxy(out: string): SystemProxy {
  const { values, bypass } = scutilValues(out);
  const entry = (name: string, scheme: string) => {
    const host = values.get(`${name}Proxy`);
    if (values.get(`${name}Enable`) !== '1' || !host) return undefined;
    const port = values.get(`${name}Port`);
    return `${scheme}://${host.includes(':') ? `[${host}]` : host}${port ? `:${port}` : ''}`;
  };
  const resolved = buildProtocolSystemProxy(
    entry('HTTP', 'http'),
    entry('HTTPS', 'http'),
    entry('SOCKS', 'socks5'),
    bypass,
  );
  if (resolved) return resolved;
  return values.get('ProxyAutoConfigEnable') === '1' ? { bypass: [], pac: true } : { bypass: [] };
}

/** Internet Options' ProxyServer ("host:port" or "http=h:p;https=h:p") and ProxyOverride. @internal */
export function parseWindowsProxy(server: string, override: string): SystemProxy {
  const value = server.trim();
  if (!value) return { bypass: [] };
  const bypass = override.split(';').map((item) => item.trim());
  if (!value.includes('='))
    return { url: value.includes('://') ? value : `http://${value}`, bypass };
  const byScheme = new Map<string, string>();
  for (const part of value.split(';')) {
    const at = part.indexOf('=');
    if (at > 0) byScheme.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  const entry = (key: string, scheme: string) => {
    const item = byScheme.get(key);
    if (!item) return undefined;
    return item.includes('://') ? item : `${scheme}://${item}`;
  };
  return (
    buildProtocolSystemProxy(
      entry('http', 'http'),
      entry('https', 'http'),
      entry('socks', 'socks5'),
      bypass,
    ) ?? { bypass: [] }
  );
}

function registryValue(out: string, name: string): string | undefined {
  for (const line of out.split(/\r?\n/u)) {
    const match = line.match(/^\s*(\S+)\s+REG_\w+\s+(.*)$/u);
    if (match?.[1] === name && match[2] !== undefined) return match[2].trim();
  }
  return undefined;
}

async function readWindowsProxy(run: (file: string, args: readonly string[]) => Promise<string>) {
  const out = await run('reg', [
    'query',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  ]);
  const pac = Boolean(registryValue(out, 'AutoConfigURL'));
  if (!/^0x0*1$/iu.test(registryValue(out, 'ProxyEnable') ?? ''))
    return pac ? { bypass: [], pac } : { bypass: [] };
  return parseWindowsProxy(
    registryValue(out, 'ProxyServer') ?? '',
    registryValue(out, 'ProxyOverride') ?? '',
  );
}

/** The system proxy, or none when it can't be read; only macOS and Windows keep one apart. @internal */
export async function readSystemProxy(seams: HostNetworkSeams = {}): Promise<SystemProxy> {
  const platform = seams.platform ?? process.platform;
  const run = seams.run ?? runSystemNetworkTool;
  try {
    if (platform === 'darwin') return parseScutilProxy(await run('/usr/sbin/scutil', ['--proxy']));
    if (platform === 'win32') return await readWindowsProxy(run);
  } catch {
    /* An unreadable system proxy is none; the env still applies. */
  }
  return { bypass: [] };
}

function namesAnyProxy(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(
    ([key, value]) =>
      ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'].includes(key.toUpperCase()) &&
      Boolean(value?.trim()),
  );
}

/** Whether `env` carries the user's own *_PROXY (not Chromium's one-time injected one). */
export function namesUserProxy(env: NodeJS.ProcessEnv): boolean {
  return !env[SYSTEM_PROXY_INJECTED_ENV] && namesAnyProxy(env);
}

function withNodeProxy(value: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return namesAnyProxy(value)
    ? { ...value, NODE_USE_ENV_PROXY: value.NODE_USE_ENV_PROXY ?? '1' }
    : value;
}

function withoutKeys(env: NodeJS.ProcessEnv, drop: (upper: string) => boolean): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!drop(key.toUpperCase())) result[key] = value;
  return result;
}

function existingNoProxyEntries(env: NodeJS.ProcessEnv): string[] {
  const raw =
    env.NO_PROXY ??
    env.no_proxy ??
    Object.entries(env).find(([key]) => key.toUpperCase() === 'NO_PROXY')?.[1];
  if (!raw) return [];
  const entries: string[] = [];
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (item && !entries.includes(item)) entries.push(item);
  }
  return entries;
}

function noProxyList(existing: readonly string[], bypass: readonly string[]): string {
  const noProxy: string[] = [];
  for (const item of existing) {
    if (item && !noProxy.includes(item)) noProxy.push(item);
  }
  for (const item of LOOPBACK) {
    if (!noProxy.includes(item)) noProxy.push(item);
  }
  for (const raw of bypass) {
    const item = raw.trim().replace(/^\*(?=.+)/u, '');
    if (item && item !== '<local>' && !noProxy.includes(item)) noProxy.push(item);
  }
  return noProxy.join(',');
}

/**
 * The user's own *_PROXY wins; otherwise the system proxy is used, merging any user NO_PROXY
 * entries with loopback and the system's bypass list. A proxy Chromium injected is replaced by
 * the system's, dropped when the system names none, and kept when a PAC script decides.
 */
function resolveSystemProxyUrls(system: SystemProxy): {
  readonly httpUrl?: string;
  readonly httpsUrl?: string;
  readonly active: boolean;
} {
  const httpUrl = system.protocols ? system.protocols.http : system.url;
  const httpsUrl = system.protocols ? system.protocols.https : system.url;
  return { httpUrl, httpsUrl, active: Boolean(httpUrl ?? httpsUrl) };
}

export function proxyEnvironment(env: NodeJS.ProcessEnv, system: SystemProxy): NodeJS.ProcessEnv {
  const { httpUrl, httpsUrl, active } = resolveSystemProxyUrls(system);
  if (namesUserProxy(env) || (system.pac && !active)) return withNodeProxy(env);
  if (!active && !env[SYSTEM_PROXY_INJECTED_ENV]) return env;
  const result = withoutKeys(env, (key) => PROXY_ENV_KEYS.includes(key));
  if (!active) return result;
  const joined = noProxyList(existingNoProxyEntries(env), system.bypass);
  const next: NodeJS.ProcessEnv = {
    ...withoutKeys(result, (key) => key === 'NO_PROXY'),
    NO_PROXY: joined,
    no_proxy: joined,
    NODE_USE_ENV_PROXY: '1',
  };
  if (httpsUrl) next.HTTPS_PROXY = httpsUrl;
  if (httpUrl) next.HTTP_PROXY = httpUrl;
  return next;
}

export function fingerprintProxied(fingerprint: string): boolean {
  return /(?:^|\0)(?:HTTPS|HTTP|ALL)_PROXY=/u.test(fingerprint);
}

export function proxyFingerprint(env: NodeJS.ProcessEnv): string {
  return Object.entries(env)
    .filter(
      ([key, value]) => (PROXY_KEYS as readonly string[]).includes(key.toUpperCase()) && value,
    )
    .map(([key, value]) => `${key.toUpperCase()}=${value}`)
    .sort()
    .join('\0');
}
