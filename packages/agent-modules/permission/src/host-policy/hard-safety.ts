import { homedir } from 'node:os';
import path from 'node:path';

import { resolvePermissionPath } from '../path-resolver.js';
import { stripDataHeredocBodies } from '../tools/bash-safety-scan.js';
import { splitShellSourceSegments } from '../tools/bash-split.js';
import { TEMPLATE_SUFFIXES } from '../tools/fs-permission.js';
import { sensitivePathScanSurface } from './sensitive-command-surface.js';

export type HostHardCheckResult = {
  behavior: 'deny';
  reason: string;
  denyKind: 'bypass-immune' | 'policy';
};

const FS_PERMISSION_TOOLS = new Set(['edit', 'write', 'read', 'glob', 'grep', 'list']);

export function readHostPermissionCommand(
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  if (typeof input.command === 'string') return input.command;
  return typeof input.cmd === 'string' ? input.cmd : undefined;
}

export function buildLocalBypassImmuneDenyReason(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  workspaceDir?: string,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): string | undefined {
  const networkShare = findNetworkShareAccess(toolName, input, workspaceDir);
  if (networkShare) {
    return (
      `Local hard safety policy blocked ${toolName}: direct access to the network share ` +
      `"${networkShare}" is not supported from built-in or bash tools. Copy the file into a local workspace first.`
    );
  }
  if (toolName === 'bash') {
    const command = readHostPermissionCommand(input);
    if (
      command &&
      isRootRecursiveDelete(stripDataHeredocBodies(command), workspaceDir, 0, options)
    ) {
      return (
        `Local hard safety policy blocked ${toolName}: recursive deletion targets a root or home ` +
        `directory, which is unrecoverable. Target a specific sub-path instead of "/", a drive ` +
        `root, or the home directory.`
      );
    }
  }
  return undefined;
}

export function buildLocalPolicyDenyReason(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  if (toolName === 'web_fetch' || toolName === 'website_deploy') {
    if (toolName === 'web_fetch') {
      const url = typeof input.url === 'string' ? input.url.trim() : '';
      return (
        `Local permission check requires approval: web_fetch will request ` +
        `${url || 'a URL'} from this device's local network context.`
      );
    }
    return (
      'Local permission check requires approval: website_deploy publishes files to a public endpoint ' +
      'on this device network context.'
    );
  }
  // Deleting a site is permanent and cannot be undone, so it asks the same way
  // publishing does. Unpublish and republish stay reversible and do not.
  if (toolName === 'website_lifecycle' && input.action === 'delete') {
    return (
      'Local permission check requires approval: website_lifecycle delete removes a published ' +
      'website permanently.'
    );
  }
  const values = collectPermissionPathOrCommandStrings(toolName, input);
  const sensitive = values.find(containsSensitiveLocalPath);
  if (sensitive) {
    return `Local hard safety policy blocked ${toolName}: sensitive credential path in ${sensitive}`;
  }
  return undefined;
}

function readFsToolPath(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  const direct = input.path ?? input.filePath ?? input.file_path;
  if (typeof direct === 'string' && direct.trim()) return direct;
  if (toolName === 'glob' || toolName === 'grep' || toolName === 'list') {
    const pattern = input.pattern;
    if (typeof pattern === 'string' && pattern.trim()) return pattern;
  }
  return undefined;
}

function findNetworkShareAccess(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  workspaceDir: string | undefined,
): string | undefined {
  if (toolName === 'bash') {
    return findCommandNetworkShare(readHostPermissionCommand(input), workspaceDir);
  }
  if (!FS_PERMISSION_TOOLS.has(toolName)) return undefined;
  const target = readFsToolPath(toolName, input);
  if (!target) return undefined;
  if (isNetworkSharePath(target)) return target;
  if (workspaceDir && !isAbsolutePathLike(target) && isNetworkSharePath(workspaceDir)) {
    let end = workspaceDir.length;
    while (end > 0 && (workspaceDir[end - 1] === '/' || workspaceDir[end - 1] === '\\')) end -= 1;
    return `${workspaceDir.slice(0, end)}/${target}`;
  }
  return undefined;
}

function findCommandNetworkShare(
  command: string | undefined,
  workspaceDir: string | undefined,
): string | undefined {
  if (!command) return undefined;
  const commandShare = findNetworkShareToken(command);
  if (commandShare) return commandShare;
  return workspaceDir && isNetworkSharePath(workspaceDir) ? workspaceDir : undefined;
}

function findNetworkShareToken(value: string): string | undefined {
  for (const token of tokenizeShellLike(value)) {
    if (isNetworkSharePath(token)) return token;
  }
  const unc = value.match(
    /(?:^|[\s"'=])((?:\\\\\?\\UNC\\|\\\\(?!\?\\))[^\\/\s"';&|()<>]+[\\/][^\\/\s"';&|()<>]+(?:[\\/][^\s"';&|()<>]+)*)/i,
  );
  if (unc?.[1]) return unc[1];
  const slashUnc = value.match(
    /(?:^|[\s"'=])(\/\/[^/\s"';&|()<>]+\/[^/\s"';&|()<>]+(?:\/[^\s"';&|()<>]+)*)/,
  );
  return slashUnc?.[1];
}

function isNetworkSharePath(value: string): boolean {
  const trimmed = trimWrappingQuotes(value.trim());
  return (
    /^\\\\\?\\UNC\\[^\\/]+[\\/][^\\/]+/i.test(trimmed) ||
    /^\\\\(?!\?\\)[^\\/\s]+[\\/][^\\/\s]+/.test(trimmed) ||
    /^\/\/[^/\s]+\/[^/\s]+/.test(trimmed)
  );
}

function trimWrappingQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  return (first === '"' && last === '"') || (first === "'" && last === "'")
    ? value.slice(1, -1)
    : value;
}

function isAbsolutePathLike(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^[A-Za-z]:$/.test(value)
  );
}

function unwrapCommand(tokens: string[]): string[] {
  let cursor = 0;
  while (cursor < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cursor] ?? '')) {
    cursor += 1;
  }
  while (cursor < tokens.length) {
    const name = commandBasename(tokens[cursor] ?? '');
    if (name === 'sudo' || name === 'env' || name === 'command' || name === 'exec') {
      cursor += 1;
      continue;
    }
    break;
  }
  return tokens.slice(cursor);
}

function sendImMsgAttachmentPaths(input: Readonly<Record<string, unknown>>): string[] {
  const files = input.files;
  if (!Array.isArray(files)) return [];
  const paths: string[] = [];
  for (const entry of files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const entryPath = (entry as Record<string, unknown>).path;
    if (typeof entryPath === 'string' && entryPath.trim().length > 0) paths.push(entryPath);
  }
  return paths;
}

function collectPermissionPathOrCommandStrings(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): string[] {
  const values = [
    input.path,
    input.filePath,
    input.file_path,
    toolName === 'grep' ? undefined : input.pattern,
    toolName.startsWith('space_') ? input.local_path : undefined,
    ...(toolName === 'sendIMMsg' ? sendImMsgAttachmentPaths(input) : []),
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (toolName === 'bash') {
    const command = readHostPermissionCommand(input);
    if (command && !values.includes(command)) values.push(sensitivePathScanSurface(command));
  }
  return values;
}

const SENSITIVE_LOCAL_PATHS = [
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.ssh(\/|$|[\s"';&|)])/i,
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.aws(\/|$|[\s"';&|)])/i,
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.config\/gcloud(\/|$|[\s"';&|)])/i,
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.kube\/config(?=$|[\s"';&|)])/i,
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.docker\/config\.json(?=$|[\s"';&|)])/i,
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.gnupg(\/|$|[\s"';&|)])/i,
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.npmrc(?=$|[\s"';&|)])/i,
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.netrc(?=$|[\s"';&|)])/i,
  /(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.git-credentials(?=$|[\s"';&|)])/i,
  new RegExp(
    String.raw`(^|[/\s"'=:$])(?:~\/|\$home\/|\$\{home\}\/)?\.env(?!\.(?:${TEMPLATE_SUFFIXES.join('|')})(?=$|[\s"';&|)]))(\.|$|[\s"';&|)])`,
    'i',
  ),
  /(^|[/\s"'=:$])(?:id_(?:rsa|dsa|ecdsa|ed25519)|[^/\s"';&|)]+\.(?:key|pem|p12|pfx))(?=$|[\s"';&|)])/i,
];

function containsSensitiveLocalPath(value: string): boolean {
  return sensitivePathVariants(value).some((normalized) =>
    SENSITIVE_LOCAL_PATHS.some((pattern) => pattern.test(normalized)),
  );
}

function sensitivePathVariants(value: string): string[] {
  const variants = new Set<string>();
  for (const candidate of [value, value.replace(/\\(.)/g, '$1')]) {
    variants.add(candidate.replaceAll('\\', '/').replace(/['"]/g, '').toLowerCase());
  }
  return [...variants];
}

interface ShellDeleteStage {
  readonly command: string;
  readonly directory: string | undefined;
}

function shellSourceStagesInline(
  command: string,
  initialDirectory: string | undefined,
  resolve: (p: string, directory: string | undefined) => string | undefined,
): Array<{ command: string; directory: string | undefined }> {
  const parts: Array<{ command: string; separator: string }> = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i < command.length; i += 1) {
    const char = command.charAt(i);
    if (char === '`' || (char === '$' && quote !== "'")) return [];
    if (quote) {
      if (char === quote) quote = '';
      else if (char === '\\' && quote === '"' && command[i + 1] === '"') i += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '\\' && /[\s;&|()'"`]/u.test(command[i + 1] ?? '')) return [];
    if ('(){}#'.includes(char) || command.slice(i, i + 2) === '<<') return [];
    if (char === '&' && /[<>]/u.test(command[i - 1] ?? '') && /[\d-]/u.test(command[i + 1] ?? ''))
      continue;
    if (char === ';' || char === '\n' || char === '&' || char === '|') {
      let separator = char;
      if (command[i + 1] === char && (char === '&' || char === '|')) separator += command[++i];
      if (separator === '&' || separator === '||') return [];
      parts.push({ command: command.slice(start, i + 1 - separator.length).trim(), separator });
      start = i + 1;
    }
  }
  if (quote) return [];
  parts.push({ command: command.slice(start).trim(), separator: '' });
  if (
    parts.some((part) =>
      /^(?:if|then|else|fi|for|while|until|case|function|pushd|popd)\b/u.test(part.command),
    )
  )
    return [];
  if (
    parts.some((part) => part.separator === '|') &&
    parts.some((part) => /^cd\b/u.test(part.command))
  )
    return [];
  let directory = initialDirectory;
  const stages: Array<{ command: string; directory: string | undefined }> = [];
  for (const part of parts) {
    if (/^cd\b/u.test(part.command)) {
      const match = /^cd\s+(?:--\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|]+))\s*$/u.exec(
        part.command,
      );
      const target = match?.[1] ?? match?.[2] ?? match?.[3];
      directory =
        target && !/^[~-]/u.test(target) && part.separator === '&&'
          ? resolve(target, directory)
          : undefined;
    } else if (part.command) {
      stages.push({ command: part.command, directory });
    }
  }
  return stages;
}

function isRootRecursiveDelete(
  command: string,
  workspaceDir: string | undefined,
  depth: number,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): boolean {
  return shellDeleteStages(command, workspaceDir, options).some((stage) =>
    isRootRecursiveDeleteStage(stage, depth, options),
  );
}

function shellDeleteStages(
  command: string,
  workspaceDir: string | undefined,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): ShellDeleteStage[] {
  const stages = shellSourceStagesInline(command, workspaceDir, (target, dir) =>
    resolveLiteralDeletePath(target, dir, options),
  );
  if (stages.length > 0) return stages;
  return splitShellSourceSegments(command).map((segment) => ({
    command: segment,
    directory: undefined,
  }));
}

function isRootRecursiveDeleteStage(
  stage: ShellDeleteStage,
  depth: number,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): boolean {
  const tokens = tokenizeShellLike(stage.command);
  const commandIndex = tokens.length - unwrapCommand(tokens).length;
  if (depth < 4 && hasNestedRootDelete(tokens, { ...stage, commandIndex, depth }, options))
    return true;
  return tokens.some(
    (token, index) =>
      commandBasename(token).toLowerCase() === 'rm' &&
      hasRecursiveRootTarget(
        tokens.slice(index + 1),
        index === commandIndex ? stage.directory : undefined,
        options,
      ),
  );
}

function hasNestedRootDelete(
  tokens: string[],
  stage: ShellDeleteStage & { readonly commandIndex: number; readonly depth: number },
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): boolean {
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (!isShellEvalCommand(tokens[i]!)) continue;
    if (!isShellEvalOption(tokens[i + 1]!)) continue;
    const directory =
      i === stage.commandIndex && tokens[i + 1] === '-c' ? stage.directory : undefined;
    if (isRootRecursiveDelete(tokens[i + 2]!, directory, stage.depth + 1, options)) return true;
  }
  return false;
}

function hasRecursiveRootTarget(
  args: string[],
  directory: string | undefined,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): boolean {
  const operands = readRmOperands(args);
  return (
    operands.recursive &&
    (operands.hasWhitespaceExpansion ||
      operands.targets.some((target) => isRootOrHomeDeleteTarget(target, directory, options)))
  );
}

function readRmOperands(args: string[]): {
  recursive: boolean;
  hasWhitespaceExpansion: boolean;
  targets: string[];
} {
  let recursive = false;
  let pastDoubleDash = false;
  let hasWhitespaceExpansion = false;
  const targets: string[] = [];
  for (const token of args) {
    if (!pastDoubleDash && token === '--') {
      pastDoubleDash = true;
      continue;
    }
    hasWhitespaceExpansion ||= containsShellWhitespaceExpansion(token);
    if (!pastDoubleDash && isShellOption(token)) {
      recursive ||= /[rR]/.test(token);
      continue;
    }
    targets.push(token);
  }
  return { recursive, hasWhitespaceExpansion, targets };
}

function resolveLiteralDeletePath(
  target: string,
  workspaceDir: string | undefined,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): string | undefined {
  if (
    /[{}\\]/.test(target) ||
    (target.startsWith('~') && target !== '~' && !target.startsWith('~/'))
  ) {
    return undefined;
  }
  const effectivePlatform = options?.platform ?? process.platform;
  const effectiveHome = options && 'homeDir' in options ? options.homeDir : homedir();
  const pathImpl = effectivePlatform === 'win32' ? path.win32 : path;
  return resolvePermissionPath(target, {
    workingDirectory: workspaceDir && pathImpl.isAbsolute(workspaceDir) ? workspaceDir : undefined,
    homeDir: effectiveHome,
    platform: effectivePlatform,
  }).resolved;
}

function isShellOption(token: string): boolean {
  return token.startsWith('-') && token.length > 1;
}

function containsShellWhitespaceExpansion(token: string): boolean {
  return /\$\{?ifs(?:\b|[:}])/i.test(token);
}

function isShellEvalCommand(token: string): boolean {
  return ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'].includes(commandBasename(token));
}

function isShellEvalOption(token: string): boolean {
  return token.startsWith('-') && token.includes('c');
}

function tokenizeShellLike(command: string): string[] {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((token) =>
    token.replace(/^['"]|['"]$/g, ''),
  );
}

function commandBasename(token: string): string {
  return token.replaceAll('\\', '/').split('/').pop() || token;
}

function resolvesToRootOrHome(
  target: string,
  workspaceDir: string | undefined,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): boolean {
  const globIndex = /[$`\\]/.test(target) ? -1 : target.search(/[*?[{]/);
  const literalTarget =
    globIndex < 0 ? target : target.slice(0, target.lastIndexOf('/', globIndex) + 1) || '.';
  const resolved = resolveLiteralDeletePath(literalTarget, workspaceDir, options);
  const effectivePlatform = options?.platform ?? process.platform;
  const pathImpl = effectivePlatform === 'win32' ? path.win32 : path;
  if (!resolved || !pathImpl.isAbsolute(resolved)) return false;
  const normalized = pathImpl.resolve(resolved);
  if (normalized === pathImpl.parse(normalized).root) return true;
  const effectiveHome = options && 'homeDir' in options ? options.homeDir : homedir();
  if (!effectiveHome) return false;
  const home = pathImpl.resolve(effectiveHome);
  return effectivePlatform === 'win32'
    ? normalized.toLowerCase() === home.toLowerCase()
    : normalized === home;
}

function isRootOrHomeDeleteTarget(
  target: string,
  workspaceDir: string | undefined,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): boolean {
  if (resolvesToRootOrHome(target, workspaceDir, options)) return true;
  const bracedHome = ['$', '{home}'].join('');
  const bracedHomeOpen = ['$', '{home'].join('');
  const raw = target.toLowerCase().replaceAll('\\', '/');
  if (raw === '/' || raw.startsWith('/*') || raw.startsWith('/.*')) return true;
  if (/^[a-z]:(?:\/?$|\/(?:\*|\.))/.test(raw)) return true;
  if (/^\/\/[^/]+\/[^/]+(?:\/?$|\/(?:\*|\.))/.test(raw)) return true;
  const normalized = raw.replace(/\/+$/, '');
  const isBareHome = (form: string): boolean => normalized === form;
  const hasTopLevelHomeGlob = (form: string): boolean => {
    const prefix = `${form}/`;
    if (!normalized.startsWith(prefix)) return false;
    const remainder = normalized.slice(prefix.length);
    const firstSegment = remainder.split('/')[0] ?? '';
    return /[*?[{]/.test(firstSegment);
  };
  if (['~', '$home', bracedHome].some((form) => isBareHome(form) || hasTopLevelHomeGlob(form))) {
    return true;
  }
  if (normalized.startsWith(bracedHomeOpen) && !normalized.startsWith(bracedHome)) {
    return true;
  }
  return false;
}
