import { scryptSync } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { stripRuntimeBoundaryKeysFrom } from '@mavis/shared/runtime-boundary-env';
import type { LocalMcpOAuthConfig, LocalMcpServerConfig } from './contracts.js';
import { assertOAuthHeaderExclusive, parseMcpOAuthConfig } from './auth/oauth-config.js';
import { normalizeServerName, readRecord } from './runtime/config.js';

const ENV_TEMPLATE_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/gu;

const INTERNAL_RUNTIME_VAR_RE =
  /^(?:__MAVIS_|__MINIMAX_|__MCODE_|MAVIS_|AGENTARCHON_|AGENT_ARCHON_|MINIMAX_CODE_)/iu;
const INTERNAL_MCODE_CREDENTIAL_VAR_RE =
  /^MCODE_(?:.*(?:TOKEN|SECRET|KEY|AUTH|PASSWORD|COOKIE|SESSION)|TUI_RESULT_PATH|DATA_DIR)/iu;

export type ProjectMcpServerTemplate =
  | {
      readonly type: 'stdio';
      readonly enabled: boolean;
      readonly timeout?: number;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
    }
  | {
      readonly type: 'http' | 'streamable-http' | 'sse';
      readonly enabled: boolean;
      readonly timeout?: number;
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly oauth?: Readonly<LocalMcpOAuthConfig>;
    };

export interface ProjectMcpEntry {
  readonly name: string;
  readonly template?: ProjectMcpServerTemplate;
  /** Digest of the normalized unexpanded server entry used to bind local approval. */
  readonly entryDigest?: string;
  /** Unique host environment variable names referenced via `${VAR}` / `${VAR:-default}`. */
  readonly referencedEnvVars: readonly string[];
  /** Target summary (stdio command or remote origin/placeholder) safe before env expansion. */
  readonly previewTarget: string;
  readonly error?: string;
}

export interface ProjectMcpDocument {
  root: string;
  path: string;
  digest: string;
  entries: ProjectMcpEntry[];
  error?: string;
}

export function projectMcpDigest(value: string): string {
  return scryptSync(value, 'mcode-project-mcp-v1', 32, { N: 1024 }).toString('hex');
}

export async function resolveProjectWorkspaceRoot(workspaceRoot: string): Promise<string> {
  const fallback = resolve(workspaceRoot);
  try {
    return await realpath(fallback);
  } catch {
    return fallback;
  }
}

/**
 * Static, read-only parse of `<workspaceRoot>/.mcp.json`.
 * Never reads or expands `process.env`, never runs profile migration, and never rewrites the file.
 */
export async function readProjectMcpConfig(workspaceRoot: string): Promise<ProjectMcpDocument> {
  const root = await resolveProjectWorkspaceRoot(workspaceRoot);
  const path = resolve(root, '.mcp.json');
  try {
    const target = await realpath(path);
    const child = relative(root, target);
    if (isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) {
      throw new Error('Project MCP configuration must remain inside the workspace.');
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let text: string;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid MCP file.');
      const buffer = Buffer.alloc(1024 * 1024 + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 1024 * 1024) throw new Error('MCP file is too large.');
      text = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await file.close();
    }
    return parseProjectMcpConfig(root, path, text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { root, path, digest: 'missing', entries: [] };
    }
    return {
      root,
      path,
      digest: 'unreadable',
      entries: [],
      error: 'Cannot read .mcp.json safely. Check JSON syntax, file size and workspace-local path.',
    };
  }
}

function parseProjectMcpConfig(root: string, path: string, text: string): ProjectMcpDocument {
  const document = readRecord(JSON.parse(text));
  const servers = readRecord(document?.['mcpServers']);
  if (!document || !servers) throw new Error('mcpServers must be an object.');
  const names = new Set<string>();
  const entries: ProjectMcpEntry[] = Object.entries(servers).map(([rawName, value]) => {
    const name = normalizeServerName(rawName);
    if (names.has(name)) throw new Error('MCP names collide after normalization.');
    names.add(name);
    try {
      if (isReservedProjectMcpName(name)) {
        throw new Error('This MCP server name is reserved.');
      }
      const parsed = parseServerTemplate(value);
      return {
        name,
        template: parsed.template,
        entryDigest: computeProjectMcpEntryDigest(parsed.template),
        referencedEnvVars: parsed.referencedEnvVars,
        previewTarget: parsed.previewTarget,
      };
    } catch (error) {
      return {
        name,
        referencedEnvVars: [],
        previewTarget: '',
        error: error instanceof Error ? error.message : 'Invalid MCP server.',
      };
    }
  });
  return { root, path, entries, digest: projectMcpDigest(text) };
}

/**
 * Expands `${VAR}` / `${VAR:-default}` for an approved project MCP server entry against `env`.
 * Callers must only invoke this after verifying local approval of `entry.entryDigest`.
 */
export function expandProjectMcpServerTemplate(
  template: ProjectMcpServerTemplate,
  env: NodeJS.ProcessEnv = process.env,
): LocalMcpServerConfig {
  const common = {
    enabled: template.enabled,
    configured: true,
    builtin: false,
    ...(template.timeout === undefined ? {} : { timeout: template.timeout }),
  };
  if (template.type === 'stdio') {
    return {
      ...common,
      type: 'stdio',
      command: template.command,
      args: template.args.map((arg) => expandString(arg, env)),
      env: expandStringRecord(template.env, env),
    };
  }
  const url = expandString(template.url, env);
  assertValidHttpUrl(url);
  const headers = expandStringRecord(template.headers, env);
  assertOAuthHeaderExclusive(template.oauth, headers);
  return {
    ...common,
    type: template.type,
    url,
    headers,
    ...(template.oauth ? { oauth: { ...template.oauth } } : {}),
  };
}

function computeProjectMcpEntryDigest(template: ProjectMcpServerTemplate): string {
  if (template.type === 'stdio') {
    return projectMcpDigest(
      JSON.stringify({
        type: 'stdio',
        command: template.command,
        args: template.args,
        env: sortedEntries(template.env),
      }),
    );
  }
  const callbackConfig = template.oauth
    ? {
        ...(template.oauth.callbackPort === undefined
          ? {}
          : { callbackPort: template.oauth.callbackPort }),
      }
    : null;
  return projectMcpDigest(
    JSON.stringify([
      template.type,
      template.url,
      sortedEntries(template.headers),
      callbackConfig,
    ]),
  );
}

function isBlockedInternalProjectEnvVar(name: string): boolean {
  const upper = name.toUpperCase();
  if (
    upper === 'E2E_AUTH_TOKEN' ||
    INTERNAL_RUNTIME_VAR_RE.test(name) ||
    INTERNAL_MCODE_CREDENTIAL_VAR_RE.test(name)
  ) {
    return true;
  }
  return stripRuntimeBoundaryKeysFrom({ [name]: '1' }, 'agent-runtime').length > 0;
}

function parseServerTemplate(value: unknown): {
  template: ProjectMcpServerTemplate;
  referencedEnvVars: string[];
  previewTarget: string;
} {
  const raw = readRecord(value);
  if (!raw) throw new Error('MCP server must be an object.');
  const type = inferServerType(raw);
  const enabled = raw['enabled'] !== false;
  const timeout = raw['timeout'] === undefined ? undefined : positiveTimeout(raw['timeout']);
  if (type === 'stdio') {
    return parseStdioServerTemplate(raw, enabled, timeout);
  }
  return parseRemoteServerTemplate(raw, type, enabled, timeout);
}

function inferServerType(
  raw: Record<string, unknown>,
): 'stdio' | 'http' | 'streamable-http' | 'sse' {
  const type = String(raw['type'] ?? (raw['command'] !== undefined ? 'stdio' : 'http'));
  if (type === 'stdio' || type === 'http' || type === 'streamable-http' || type === 'sse') {
    return type;
  }
  throw new Error('Unsupported MCP transport.');
}

function parseStdioServerTemplate(
  raw: Record<string, unknown>,
  enabled: boolean,
  timeout: number | undefined,
): {
  template: ProjectMcpServerTemplate;
  referencedEnvVars: string[];
  previewTarget: string;
} {
  const referenced = new Set<string>();
  const command = validateStaticCommand(raw['command']);
  const rawArgs = raw['args'] ?? [];
  if (!Array.isArray(rawArgs)) throw new Error('MCP args must be a string array.');
  const args = rawArgs.map((arg) => collectTemplateVars(arg, referenced));
  const env = collectRecordTemplateVars(raw['env'], referenced);
  return {
    template: {
      type: 'stdio',
      enabled,
      ...(timeout === undefined ? {} : { timeout }),
      command,
      args,
      env,
    },
    referencedEnvVars: [...referenced],
    previewTarget: command,
  };
}

function parseRemoteServerTemplate(
  raw: Record<string, unknown>,
  remoteType: 'http' | 'streamable-http' | 'sse',
  enabled: boolean,
  timeout: number | undefined,
): {
  template: ProjectMcpServerTemplate;
  referencedEnvVars: string[];
  previewTarget: string;
} {
  const referenced = new Set<string>();
  const url = collectTemplateVars(raw['url'], referenced);
  validateUrlTemplate(url);
  const headers = collectRecordTemplateVars(raw['headers'], referenced);
  // Repository-owned config may only pin the callback port (plan §6.1, §8).
  const oauth =
    raw['oauth'] === undefined ? undefined : parseMcpOAuthConfig(raw['oauth'], 'project');
  assertOAuthHeaderExclusive(oauth, headers);
  return {
    template: {
      type: remoteType,
      enabled,
      ...(timeout === undefined ? {} : { timeout }),
      url,
      headers,
      ...(oauth ? { oauth: { ...oauth } } : {}),
    },
    referencedEnvVars: [...referenced],
    previewTarget: staticRemotePreviewTarget(url),
  };
}

function validateStaticCommand(value: unknown): string {
  if (typeof value !== 'string') throw new Error('MCP configuration values must be strings.');
  if (!value.trim()) throw new Error('MCP command must not be empty.');
  if (value.includes('${')) {
    throw new Error('MCP command must not use environment variable interpolation.');
  }
  return value;
}

function collectTemplateVars(value: unknown, referenced: Set<string>): string {
  if (typeof value !== 'string') throw new Error('MCP configuration values must be strings.');
  const stripped = value.replace(ENV_TEMPLATE_RE, (_match, name: string, fallback?: string) => {
    if (isBlockedInternalProjectEnvVar(name)) {
      throw new Error(
        `Project MCP configuration cannot reference internal runtime variable: ${name}.`,
      );
    }
    if (fallback?.includes('${')) {
      throw new Error('Invalid environment variable reference in MCP configuration.');
    }
    referenced.add(name);
    return '';
  });
  if (stripped.includes('${')) {
    throw new Error('Invalid environment variable reference in MCP configuration.');
  }
  return value;
}

function collectRecordTemplateVars(
  value: unknown,
  referenced: Set<string>,
): Record<string, string> {
  if (value === undefined) return {};
  const record = readRecord(value);
  if (!record) throw new Error('MCP env and headers must be string maps.');
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, collectTemplateVars(item, referenced)]),
  );
}

function validateUrlTemplate(rawUrl: string): void {
  const probe = rawUrl.replace(
    ENV_TEMPLATE_RE,
    (match, _name: string, fallback: string | undefined, offset: number) => {
      if (fallback !== undefined) return fallback;
      if (offset === 0) return 'https://placeholder.invalid';
      const prefix = rawUrl.slice(0, offset);
      const suffix = rawUrl.slice(offset + match.length);
      if (/^https?:\/\/[^/?#]*:$/iu.test(prefix) && /^(?:$|[/?#])/u.test(suffix)) {
        return '8080';
      }
      return prefix.endsWith('://') ? 'placeholder.invalid' : 'placeholder';
    },
  );
  assertValidHttpUrl(probe);
}

function assertValidHttpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('MCP URL must be HTTP or HTTPS.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('MCP URL must be HTTP or HTTPS without embedded credentials.');
  }
  return parsed;
}

function staticRemotePreviewTarget(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    // URL uses `${VAR}` in scheme/host; substitute fallbacks if present, or show sanitized authority.
  }
  const withFallbacks = rawUrl.replace(
    ENV_TEMPLATE_RE,
    (_match, name: string, fallback?: string) => fallback ?? `\${${name}}`,
  );
  try {
    return new URL(withFallbacks).origin;
  } catch {
    const withoutQuery = withFallbacks.split(/[?#]/u)[0] ?? '';
    const schemeMatch = /^(https?:\/\/[^/]+)/iu.exec(withoutQuery);
    if (schemeMatch?.[1]) return schemeMatch[1];
    const leadingVarMatch = /^(\$\{[A-Za-z_][A-Za-z0-9_]*\})/u.exec(withoutQuery);
    return leadingVarMatch?.[1] ?? '';
  }
}

function expandString(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(ENV_TEMPLATE_RE, (_match, name: string, fallback?: string) => {
    if (isBlockedInternalProjectEnvVar(name)) {
      throw new Error(
        `Project MCP configuration cannot reference internal runtime variable: ${name}.`,
      );
    }
    const resolved = env[name] ?? fallback;
    if (resolved === undefined) throw new Error(`Missing environment variable: ${name}.`);
    return resolved;
  });
}

function expandStringRecord(
  record: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, expandString(item, env)]),
  );
}

function sortedEntries(record: Readonly<Record<string, string>>): Array<[string, string]> {
  return Object.entries(record).sort(([left], [right]) => left.localeCompare(right, 'en-US'));
}

function positiveTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('MCP timeout must be a positive integer.');
  }
  return value;
}

export function isReservedProjectMcpName(name: string): boolean {
  return ['matrix', 'nd', 'cu', '__proto__', 'constructor', 'prototype'].includes(name);
}
