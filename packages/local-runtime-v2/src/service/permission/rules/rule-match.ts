/**
 * Pure matching logic for local permission rules: given the persisted rules
 * and a tool call, pick the winning rule (deny > ask > allow). Extracted from
 * `rules.ts`, which owns storage; this module has no I/O.
 */
import path from 'node:path';

import type {
  LocalPermissionAction,
  LocalPermissionMatcher,
  LocalPermissionRuleValue,
} from './rule-model.js';

type MatchableLocalPermissionRule = {
  readonly ruleBehavior: 'allow' | 'deny' | 'ask';
  readonly ruleValue: LocalPermissionRuleValue;
};

const FS_UMBRELLA_TOOL_NAME = 'fs';
const FS_PERMISSION_TOOLS = new Set(['edit', 'write', 'read', 'glob', 'grep', 'list']);

export function selectMatchingRule<T extends MatchableLocalPermissionRule>(
  rules: readonly T[],
  toolName: string,
  input: Record<string, unknown>,
): T | undefined {
  const matches = rules.filter((rule) => ruleMatches(rule, toolName, input));
  return (
    matches.find((rule) => rule.ruleBehavior === 'deny') ??
    matches.find((rule) => rule.ruleBehavior === 'ask') ??
    matches.find((rule) => rule.ruleBehavior === 'allow')
  );
}

function ruleMatches(
  rule: MatchableLocalPermissionRule,
  toolName: string,
  input: Record<string, unknown>,
): boolean {
  if (!permissionToolMatches(rule.ruleValue.toolName, toolName)) return false;
  const matcher = rule.ruleValue.matcher;
  if (matcher) return structuredMatcherMatches(matcher, toolName, input);
  const rawContent = rule.ruleValue.ruleContent;
  if (!rawContent) return true;
  const content = normalizeRulePatternForInput(input, rawContent);
  const target = permissionInputTarget(toolName, input);
  if (!target) return false;
  if (target === content) return true;
  if (matchesPathGlob(target, content)) return true;
  if (isPathLikeWildcard(content)) return false;
  if (content.endsWith(':*')) return matchesCommandPrefix(target, content.slice(0, -2));
  if (content.endsWith('*')) return matchesPlainWildcard(target, content.slice(0, -1), toolName);
  return target === content;
}

function structuredMatcherMatches(
  matcher: LocalPermissionMatcher,
  toolName: string,
  input: Record<string, unknown>,
): boolean {
  if (matcher.kind === 'tool') return true;
  const target = permissionInputTarget(toolName, input);
  if (!target) return false;
  const pattern = normalizeRulePatternForInput(input, matcher.pattern);
  if (matcher.kind === 'path') {
    if (!matchesPathAction(matcher.actions, toolName)) return false;
    return target === pattern || matchesPathGlob(target, pattern);
  }
  if (target === pattern) return true;
  if (pattern.endsWith(':*')) {
    return matchesCommandPrefix(target, pattern.slice(0, -2));
  }
  if (pattern.endsWith('*')) {
    return matchesPlainWildcard(target, pattern.slice(0, -1), toolName);
  }
  return false;
}

function matchesPathAction(
  actions: readonly LocalPermissionAction[] | undefined,
  toolName: string,
): boolean {
  if (!actions) return true;
  const action = permissionInputAction(toolName);
  return action !== undefined && actions.includes(action);
}

function permissionInputAction(toolName: string): LocalPermissionAction | undefined {
  if (toolName === 'read' || toolName === 'glob' || toolName === 'grep' || toolName === 'list') {
    return 'read';
  }
  if (toolName === 'write' || toolName === 'edit' || toolName === 'apply_patch') return 'write';
  if (toolName === 'web_fetch' || toolName === 'web_search') return 'network';
  return undefined;
}

function permissionToolMatches(ruleToolName: string, toolName: string): boolean {
  return (
    ruleToolName === toolName ||
    (ruleToolName === FS_UMBRELLA_TOOL_NAME && FS_PERMISSION_TOOLS.has(toolName))
  );
}

function permissionInputTarget(
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  const direct = input.command ?? input.path ?? input.filePath ?? input.file_path ?? input.pattern;
  if (typeof direct === 'string') return direct;
  if (typeof input.url === 'string') return extractUrlTarget(input.url);
  if (toolName === 'bash' && typeof input.cmd === 'string') return input.cmd;
  return safeJsonStringify(input);
}

/** Extract host (preserving non-default port, stripping FQDN trailing dot) for domain rules. */
function extractUrlTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return normalizeHostAuthority(parsed.host);
  } catch {
    return url;
  }
}

function normalizeRulePatternForInput(input: Record<string, unknown>, pattern: string): string {
  if (!hasParseableUrlInput(input)) return pattern;
  return normalizeHostAuthority(pattern.trim());
}

function hasParseableUrlInput(input: Record<string, unknown>): boolean {
  const direct = input.command ?? input.path ?? input.filePath ?? input.file_path ?? input.pattern;
  if (typeof direct === 'string' || typeof input.url !== 'string') return false;
  try {
    return Boolean(new URL(input.url));
  } catch {
    return false;
  }
}

function normalizeHostAuthority(authority: string): string {
  const withPort = /^(.*?)(:\d+)$/u.exec(authority);
  if (withPort?.[1] && withPort[2]) {
    return `${withPort[1].replace(/\.$/u, '').toLowerCase()}${withPort[2]}`;
  }
  return authority.replace(/\.$/u, '').toLowerCase();
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function isPathLikeWildcard(pattern: string): boolean {
  return pattern.includes('*') && (pattern.includes('/') || pattern.includes('\\'));
}

export function matchesPermissionPathPattern(
  target: string,
  pattern: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === '*') return true;
  if (resolvePathForCompare(target, platform) === resolvePathForCompare(trimmed, platform)) {
    return true;
  }
  return matchesPathGlob(target, trimmed, platform);
}

function matchesPathGlob(
  target: string,
  pattern: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const globPattern = normalizeGlobPattern(pattern);
  if (globPattern.endsWith('/**/*')) {
    return isPathAtOrBelow(target, globPattern.slice(0, -5), platform);
  }
  if (globPattern.endsWith('/**')) {
    return isPathAtOrBelow(target, globPattern.slice(0, -3), platform);
  }
  if (globPattern.endsWith('/*') && !globPattern.endsWith('/**/*')) {
    const base = resolvePathForCompare(globPattern.slice(0, -2), platform);
    const resolvedTarget = resolvePathForCompare(target, platform);
    if (!resolvedTarget.startsWith(`${base}/`)) return false;
    return !resolvedTarget.slice(base.length + 1).includes('/');
  }
  return false;
}

function matchesCommandPrefix(target: string, prefix: string): boolean {
  if (!prefix) return false;
  const trimmed = target.trim();
  if (hasShellCommandSeparator(trimmed)) return false;
  if (trimmed === prefix) return true;
  const next = trimmed[prefix.length];
  return trimmed.startsWith(prefix) && typeof next === 'string' && /\s/.test(next);
}

function matchesPlainWildcard(target: string, prefix: string, toolName: string): boolean {
  const trimmed = toolName === 'bash' ? target.trim() : target;
  if (toolName === 'bash' && hasShellCommandSeparator(trimmed)) return false;
  return trimmed.startsWith(prefix);
}

function hasShellCommandSeparator(value: string): boolean {
  return /&&|\|\||[;&|<>`\n\r]|\$\(|\$\{?ifs(?:\b|[:}])/i.test(value);
}

function normalizeGlobPattern(value: string): string {
  return value.replaceAll('\\', '/').replace(/\/+$/, '') || '/';
}

function isPathAtOrBelow(
  target: string,
  base: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const resolvedTarget = resolvePathForCompare(target, platform);
  const resolvedBase = resolvePathForCompare(base, platform);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(`${resolvedBase}/`);
}

function resolvePathForCompare(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32' || /^[A-Za-z]:[\\/]/.test(value)) {
    return path.win32.resolve(value).replaceAll('\\', '/').toLowerCase();
  }
  const resolved = path.resolve(value.replaceAll('\\', path.sep));
  return resolved.split(path.sep).join('/');
}
