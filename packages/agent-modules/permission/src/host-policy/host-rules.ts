const FS_UMBRELLA_TOOL_NAME = 'fs';
const FS_PERMISSION_TOOLS = new Set(['edit', 'write', 'read', 'glob', 'grep', 'list']);
const FS_WRITE_ASK_TOOLS = new Set(['edit', 'write']);

export function localPermissionRuleToolName(toolName: string): string {
  return FS_WRITE_ASK_TOOLS.has(toolName) ? FS_UMBRELLA_TOOL_NAME : toolName;
}

export function buildPermissionToolDescription(
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  const desc = input.description;
  return typeof desc === 'string' ? desc : undefined;
}

function resolveToolInputIdentifier(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  const direct = [
    input.command,
    input.path,
    input.filePath,
    input.file_path,
    input.url,
    toolName === 'grep' ? undefined : input.pattern,
  ].find((value) => value !== null && value !== undefined);
  if (typeof direct === 'string' && direct.trim()) {
    const trimmed = direct.trim();
    if (looksLikeUrl(trimmed)) return normalizeUrlForMatching(trimmed);
    return trimmed;
  }
  if (toolName === 'bash' && typeof input.cmd === 'string' && input.cmd.trim())
    return input.cmd.trim();
  return undefined;
}

export function buildLocalPermissionRuleContents(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): string[] {
  const identifier = resolveToolInputIdentifier(toolName, input);
  if (identifier) return [normalizeLocalPermissionRuleContent(toolName, identifier)];
  return [];
}

function normalizeLocalPermissionRuleContent(toolName: string, content: string): string {
  const trimmed = content.trim();
  if (!FS_PERMISSION_TOOLS.has(toolName)) {
    if (looksLikeUrl(trimmed)) {
      return normalizeUrlToHost(trimmed);
    }
    return trimmed;
  }
  const normalized = trimmed.replaceAll('\\', '/');
  if (toolName === 'glob' && hasGlobMeta(normalized) && !startsWithPathRoot(normalized))
    return trimmed;
  if (!looksPathLikePermissionContent(normalized)) return trimmed;
  const directoryTools = new Set(['glob', 'grep', 'list']);
  const rawBase = directoryTools.has(toolName)
    ? normalized.replace(/\/+$/, '')
    : dirnameLike(normalized).replaceAll('\\', '/');
  const base = rawBase.replace(/\/+$/, '');
  if (['', '.', '..'].includes(base)) return trimmed;
  return `${base}/**`;
}

function looksLikeUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function extractUrlHost(url: string): string {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.replace(/\.$/u, '');
    // Keep non-default port (e.g. "localhost:3000") while canonicalising FQDN trailing dots.
    return parsed.port ? `${hostname}:${parsed.port}` : hostname;
  } catch {
    const protoEnd = url.indexOf('://');
    const rest = protoEnd >= 0 ? url.slice(protoEnd + 3) : url;
    const sep = rest.search(/[/?#]/);
    return sep > 0 ? rest.slice(0, sep) : rest;
  }
}

function normalizeUrlForMatching(url: string): string {
  return extractUrlHost(url);
}

function normalizeUrlToHost(url: string): string {
  return extractUrlHost(url);
}

function dirnameLike(value: string): string {
  const idx = value.lastIndexOf('/');
  return idx >= 0 ? value.slice(0, idx) || '/' : '.';
}

function hasGlobMeta(value: string): boolean {
  return /[*?[\]{}]/.test(value);
}

function startsWithPathRoot(value: string): boolean {
  return value.startsWith('/') || value.startsWith('~/') || value.startsWith('./');
}

function looksPathLikePermissionContent(value: string): boolean {
  return startsWithPathRoot(value) || value.includes('/');
}
