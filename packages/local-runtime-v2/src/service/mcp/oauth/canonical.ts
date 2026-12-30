/**
 * Credential identity (plan §6.3) and URL / address classification helpers.
 * Pure functions — no I/O.
 */
import { scryptSync } from 'node:crypto';
import type { McpOAuthBinding } from './contracts.js';

function sha256Hex(value: string): string {
  return scryptSync(value, 'mcode-mcp-oauth-v1', 32, { N: 1024 }).toString('hex');
}

/** Scheme/host lowercased, default port and fragment dropped, trailing `/` removed. */
export function canonicalResourceUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  const href = parsed.href;
  if (parsed.search) return href;
  return href.endsWith('/') ? href.slice(0, -1) : href;
}

export interface PreRegisteredRedirect {
  host: string;
  /** Undefined → ephemeral listen port. */
  port?: number;
  path: string;
  /** Codex compat: explicit callbackUrl kept verbatim (with the port inserted when absent). */
  template?: URL;
}

/**
 * Pre-registered redirect_uri shape by source format (plan §5.5.1). 'unsupported' when a Codex
 * package declares a client without `callbackUrl` (its callback id derivation is not public);
 * 'invalid' when that callbackUrl is not a loopback http URL.
 */
export function preRegisteredRedirect(
  binding: McpOAuthBinding,
): PreRegisteredRedirect | 'unsupported' | 'invalid' {
  const port = binding.oauth?.callbackPort;
  const withPort = port ? { port } : {};
  switch (binding.redirectFormat) {
    case 'localhost-callback':
      return { host: 'localhost', ...withPort, path: '/callback' };
    case 'codex':
      return codexRedirect(binding.codexCallbackUrl, port);
    case 'default':
      return { host: binding.oauth?.callbackHost ?? 'localhost', ...withPort, path: '/callback' };
  }
}

/**
 * Codex `callbackUrl`: http on `localhost` / `127.0.0.1` only (the hosts the callback listener
 * accepts), used verbatim; listen port = callbackPort ?? URL port.
 */
function codexRedirect(
  callbackUrl: string | undefined,
  callbackPort: number | undefined,
): PreRegisteredRedirect | 'unsupported' | 'invalid' {
  if (!callbackUrl) return 'unsupported';
  let template: URL;
  try {
    template = new URL(callbackUrl);
  } catch {
    return 'invalid';
  }
  const acceptedHost = template.hostname === 'localhost' || template.hostname === '127.0.0.1';
  if (template.protocol !== 'http:' || !acceptedHost) return 'invalid';
  const listenPort = codexListenPort(template, callbackPort);
  if (listenPort === 'invalid') return 'invalid';
  return {
    host: template.hostname,
    ...(listenPort ? { port: listenPort } : {}),
    path: template.pathname,
    template,
  };
}

/** The listener must serve the exact port the browser is redirected to. */
function codexListenPort(
  template: URL,
  callbackPort: number | undefined,
): number | undefined | 'invalid' {
  const urlPort = template.port ? Number(template.port) : undefined;
  if (urlPort !== undefined && callbackPort !== undefined && urlPort !== callbackPort) {
    return 'invalid';
  }
  return callbackPort ?? urlPort;
}

/** clientId, pre-registered redirect host/port/path, fixed scopes, authServerMetadataUrl. */
export function clientFingerprint(binding: McpOAuthBinding): string {
  const oauth = binding.oauth;
  const redirect = oauth?.clientId ? preRegisteredRedirect(binding) : undefined;
  const redirectIdentity =
    redirect && typeof redirect === 'object'
      ? [redirect.host, redirect.port ?? null, redirect.path, redirect.template?.href ?? null]
      : (redirect ?? null);
  return sha256Hex(
    JSON.stringify([
      oauth?.clientId ?? null,
      redirectIdentity,
      oauth?.scopes ? [...oauth.scopes] : null,
      oauth?.authServerMetadataUrl ?? null,
    ]),
  );
}

export function credentialKeyFor(binding: McpOAuthBinding): string {
  return sha256Hex(
    JSON.stringify([
      binding.namespace,
      canonicalResourceUrl(binding.serverUrl),
      clientFingerprint(binding),
    ]),
  );
}

/**
 * Digest of what a connection sends (URL + resolved headers, names case-insensitive). Only the
 * hash is kept, so header secrets never reach memory-held observations or logs.
 */
export function mcpConnectionFingerprint(input: {
  url: string;
  headers?: Readonly<Record<string, string>>;
}): string {
  const headers = Object.entries(input.headers ?? {})
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([a], [b]) => a.localeCompare(b, 'en-US'));
  return sha256Hex(JSON.stringify([input.url, headers]));
}

/** Short issuer digest used in the DCR redirect path. */
export function issuerHash(issuer: string): string {
  return sha256Hex(issuer).slice(0, 16);
}

/** Space-separated scope union preserving first-seen order. */
export function unionScopes(
  ...scopes: ReadonlyArray<string | readonly string[] | undefined>
): string | undefined {
  const seen = new Set<string>();
  for (const entry of scopes) {
    if (!entry) continue;
    const parts = typeof entry === 'string' ? entry.split(/\s+/) : entry;
    for (const part of parts) if (part) seen.add(part);
  }
  return seen.size > 0 ? [...seen].join(' ') : undefined;
}
