/**
 * Stdio MCP transport for Mavis runtimes.
 *
 * Ported from the retired `packages/daemon/src/mcp/runtime/transport/stdio.ts`,
 * narrowed to the surface Mavis runtimes need:
 *
 *   * `cwd: homedir()` — never inherit launchd / Electron / systemd CWD (which
 *     can be `/`), so MCP children that write workspace-relative dirs
 *     (such as Playwright's `.playwright-mcp/`) don't
 *     ENOENT against `/`.
 *   * `stderr: 'pipe'` — the SDK creates a PassThrough but no consumer
 *     attaches by default. The connection pool's `attachStderrLogging` reads
 *     this stream and emits per-line log records; without `'pipe'` here that
 *     hook would silently no-op. We also attach an error handler to the raw
 *     child stderr pipe because Node does not forward source stream errors
 *     through `.pipe()`.
 *   * `env` starts from either a sanitized copy of `process.env` (`envPolicy: 'inherit'`)
 *     or a strict OS/runtime allowlist (`envPolicy: 'minimal'`, enforced for repository
 *     `.mcp.json` servers), then overlays `config.env` and `injected.env`
 *     (case-insensitively on Windows; see `buildProcessEnv`).
 *   * `maxBufferSize: MCP_STDIO_MAX_MESSAGE_BYTES` — the SDK default (10 MiB)
 *     closes the connection when one JSON-RPC message is larger, which a single
 *     full-resolution image result easily exceeds. Oversized images are
 *     re-encoded later, before they reach a model request.
 */
import { homedir } from 'node:os';
import {
  SHARED_HOST_CREDENTIAL_SCRUB_KEYS,
  expandWithGitHubActionInputAliases,
  stripRuntimeBoundaryKeysFrom,
} from '@mavis/shared/runtime-boundary-env';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { StdioEnvPolicy, StdioTransportConfig } from '../types.js';

import { MCP_MAX_MESSAGE_BYTES } from './message-limits.js';

export const MCP_STDIO_MAX_MESSAGE_BYTES = MCP_MAX_MESSAGE_BYTES;

export interface McpStdioTransportOptions {
  env?: Record<string, string>;
}

export function createStdioTransport(
  config: StdioTransportConfig,
  options?: McpStdioTransportOptions,
): Transport {
  return new SafeStdioClientTransport({
    command: config.command,
    args: config.args,
    env: buildProcessEnv(config.env, options?.env, process.env, process.platform, config.envPolicy),
    cwd: config.cwd ?? homedir(),
    stderr: 'pipe',
    maxBufferSize: MCP_STDIO_MAX_MESSAGE_BYTES,
  });
}

class SafeStdioClientTransport extends StdioClientTransport {
  override async start(): Promise<void> {
    await super.start();
    const childProcess = (
      this as unknown as {
        _process?: { stderr?: NodeJS.ReadableStream | null };
      }
    )._process;
    childProcess?.stderr?.on?.('error', (error: Error) => {
      this.onerror?.(error);
    });
  }
}

/**
 * Host-level LLM, cloud, telemetry, and CI credentials that may exist in the
 * parent process / user login shell for the host's own use, but must not leak
 * implicitly to arbitrary stdio MCP children unless explicitly configured on
 * the MCP server (`configEnv`) or injected by the host (`injectedEnv`).
 */
const HOST_CREDENTIAL_PATTERN_RE =
  /(?:^|_)(?:API_?KEY|API_?TOKEN|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|ACCESS_KEY(?:_ID)?|SECRET_ACCESS_KEY|SESSION_TOKEN|CLIENT_SECRET|PRIVATE_?KEY|CUSTOM_HEADERS)S?(?:_|$)/i;

const HOST_CREDENTIAL_SCRUB_NAMES = new Set<string>(
  expandWithGitHubActionInputAliases(SHARED_HOST_CREDENTIAL_SCRUB_KEYS).map((key) =>
    key.toUpperCase(),
  ),
);

/**
 * Minimal host environment allowlist for repository-defined `.mcp.json` stdio processes:
 * only basic OS/process lookup, locale, terminal, temp directory, XDG directories,
 * TLS/CA certificates, and proxy variables may be inherited implicitly from the host.
 * Any business or service variable must be declared in `.mcp.json` `env` and approved.
 */
const MINIMAL_HOST_ENV_EXACT_NAMES = new Set<string>([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
]);

const MINIMAL_HOST_ENV_PREFIX_RE = /^(?:LC_|XDG_|SSL_CERT_)[A-Z0-9_]+$/iu;

function isAllowedMinimalHostEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return MINIMAL_HOST_ENV_EXACT_NAMES.has(upper) || MINIMAL_HOST_ENV_PREFIX_RE.test(upper);
}

function stripHostCredentialKeys(env: Record<string, string>): void {
  for (const key of Object.keys(env)) {
    if (
      HOST_CREDENTIAL_PATTERN_RE.test(key) ||
      HOST_CREDENTIAL_SCRUB_NAMES.has(key.toUpperCase())
    ) {
      delete env[key];
    }
  }
}

/**
 * Environment of a stdio MCP child: sanitized `base` (either inherited host env with
 * runtime-boundary keys and host-only credentials stripped, or the minimal OS/proxy/CA
 * allowlist when `envPolicy === 'minimal'`), then the server's config env, then the
 * injected env; later layers win. Windows names are case-insensitive, so there a layer's
 * `PATH` replaces the Host's `Path` instead of sitting next to it.
 */
export function buildProcessEnv(
  configEnv?: Readonly<Record<string, string>>,
  injectedEnv?: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  envPolicy: StdioEnvPolicy = 'inherit',
): Record<string, string> {
  let env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string') continue;
    if (envPolicy === 'minimal' && !isAllowedMinimalHostEnvKey(key)) continue;
    env[key] = value;
  }
  stripRuntimeBoundaryKeysFrom(env, 'agent-runtime');
  stripHostCredentialKeys(env);
  for (const layer of [configEnv, injectedEnv]) {
    if (layer) env = overlayEnv(env, layer, platform);
  }
  return env;
}

function overlayEnv(
  base: Record<string, string>,
  overrides: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): Record<string, string> {
  if (platform !== 'win32') return { ...base, ...overrides };
  const replaced = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!replaced.has(key.toUpperCase())) merged[key] = value;
  }
  return { ...merged, ...overrides };
}
