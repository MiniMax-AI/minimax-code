import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractBashPathIntents,
  gitBashCommandName,
  readBashCommand,
  resolvePermissionPath,
  splitCommand,
  stripDataHeredocBodies,
  unwrapBashCommandWrappers,
} from '@mavis/permission';

import { canonicalPath, isInside, type Protects } from './canonical-paths.js';
import { isRemoteCopyOperand, stripRemoteSshSubcommands } from './remote-and-export-filter.js';

/**
 * Write and delete targets the shared bash path model recognizes: redirects,
 * `tee`, `cp`/`mv` destinations, `mv` and `rm` operands, and `sed -i` files,
 * including commands wrapped in `bash -c`. Reads and remote SSH commands are
 * never local write targets here. Relative targets resolve from the session
 * directories and from every literal `cd` in the command.
 */
export function bashWritesInside(
  root: string,
  sessionBases: readonly string[],
  toolInput: Readonly<Record<string, unknown>>,
  protects: Protects,
): boolean {
  const command = [toolInput.command, toolInput.cmd].find(
    (value): value is string => typeof value === 'string',
  );
  if (!command?.trim()) return false;
  const windowsPosix = process.platform === 'win32';
  const home = os.homedir();
  for (const rawScript of unwrapBashCommandWrappers(command)) {
    const script = stripRemoteSshSubcommands(rawScript);
    if (!script.trim() || script.trim() === ':') continue;
    const bases = [...sessionBases, ...literalCdTargets(script, sessionBases, home)];
    const scope = { root, bases, home, protects };
    const targets = extractBashPathIntents(script, windowsPosix, {
      retainDynamicTargets: true,
    }).filter((intent) => intent.action === 'write' || intent.action === 'delete');
    for (const target of targets) {
      if (bashTargetReaches(scope, target)) return true;
    }
    if (bashCopyOrMoveWritesInside(script, scope)) return true;
  }
  return false;
}

/**
 * Whether `canonical` is a container directory inside `root` that directly holds
 * a protected `permission.json` (`<dataDir>`, `<dataDir>/agents`, `<dataDir>/agents/<name>`,
 * or `<dataDir>/sessions/<id>`).
 */
export function directoryHoldsProtectedPolicy(
  root: string,
  canonical: string,
  protects: Protects,
): boolean {
  const paths = /^[A-Za-z]:[\\/]/.test(root) ? path.win32 : path;
  const relative = paths.relative(root, canonical);
  if (relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) {
    return false;
  }
  return (
    protects(root, paths.join(canonical, 'permission.json')) ||
    protects(root, paths.join(canonical, 'agent', 'permission.json'))
  );
}

/**
 * Normalized leaf segment a copy/move places inside a destination directory.
 * Dynamic expansions, trailing-slash content copies (`rsync a/ b/`) and `..`
 * conservatively evaluate as `*` so they fail closed on directories holding
 * protected files without walking out of `destCanonical`.
 */
export function deriveCopySourceLeaf(source: string, contentsWhenTrailingSlash = false): string {
  if (source === '*' || (contentsWhenTrailingSlash && hasTrailingDirectorySlash(source))) {
    return '*';
  }
  const trimmed = source.replace(/[\\/]+$/, '');
  if (!trimmed) return '*';
  return normalizeCopyLeafSegment(trimmed, contentsWhenTrailingSlash);
}

function hasTrailingDirectorySlash(source: string): boolean {
  return source.length > 1 && /[\\/]$/.test(source);
}

function normalizeCopyLeafSegment(trimmed: string, stripRemoteHost: boolean): string {
  const rawLast = trimmed.split(/[\\/]/).at(-1) ?? '';
  const last =
    stripRemoteHost && !/^[A-Za-z]:$/.test(trimmed) && rawLast.includes(':')
      ? rawLast.slice(rawLast.lastIndexOf(':') + 1)
      : rawLast;
  return !last || last === '..' || /[$%`{}]/.test(last) ? '*' : last;
}

export function isExistingRegularFile(target: string): boolean {
  if (/^[\\/]{2}/.test(target)) return false;
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

export function isExistingDirectory(target: string): boolean {
  if (/^[\\/]{2}/.test(target)) return false;
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

type BashPathIntent = ReturnType<typeof extractBashPathIntents>[number];
type BashArgumentToken = NonNullable<
  NonNullable<ReturnType<typeof readBashCommand>>['argTokens']
>[number];

interface BashTargetScope {
  readonly root: string;
  readonly bases: readonly string[];
  readonly home: string;
  readonly protects: Protects;
}

function bashTargetReaches(scope: BashTargetScope, target: BashPathIntent): boolean {
  const glob = firstGlobIndex(target.path);
  const raw = glob === undefined ? target.path : staticGlobDirectory(target.path, glob);
  const pathSyntax =
    glob === undefined || !target.pathSyntax
      ? target.pathSyntax
      : { ...target.pathSyntax, glob: false };
  const resolved = resolveBashPath(raw, scope.bases, scope.home, pathSyntax);
  // Variables and other expansions cannot be resolved here; a target that
  // still names the protected directory by its last segments is treated as it.
  if (resolved === undefined) return namesDirectory(scope.root, target.path, scope.protects);
  return resolved.some((candidate) =>
    resolvedBashTargetReaches(scope, {
      candidate,
      targetPath: target.path,
      action: target.action,
      glob,
    }),
  );
}

function resolvedBashTargetReaches(
  { root, protects }: Pick<BashTargetScope, 'root' | 'protects'>,
  input: {
    readonly candidate: string;
    readonly targetPath: string;
    readonly action: BashPathIntent['action'];
    readonly glob: number | undefined;
  },
): boolean {
  const canonical = canonicalPath(input.candidate);
  if (protects(root, canonical)) return true;
  // A glob may match a protected entry of the directory it expands in.
  if (
    input.glob !== undefined &&
    protects(root, path.join(canonical, globSegment(input.targetPath, input.glob)))
  ) {
    return true;
  }
  // Deleting or moving away a literal parent or a policy-holding directory removes its policy file too.
  if (input.action !== 'delete' || input.glob !== undefined) return false;
  return isInside(canonical, root) || directoryHoldsProtectedPolicy(root, canonical, protects);
}

interface ParsedBashCopyCommand {
  readonly leaves: readonly string[];
  readonly destination: BashArgumentToken;
  readonly explicitTargetDir: boolean;
  readonly noTargetDir: boolean;
  readonly recursiveOrMove: boolean;
  readonly checkDirectDestination: boolean;
}

const REDIRECT_OPERATOR = /^(?:\d*>>?|\d*<<?<?|&>>?|\d*>&\d*|\d*<&\d*)$/;
const ATTACHED_REDIRECT = /^(?:\d*>>?|\d*<<?<?|&>>?).+/;
const RSYNC_VALUE_OPTION =
  /^-(?:e|f|-rsh|-exclude|-include|-exclude-from|-include-from|-files-from|-filter|-chmod|-chown|-port|-temp-dir|-backup-dir|-suffix|-max-size|-min-size|-bwlimit|-timeout|-contimeout|-protocol|-iconv)$/i;

export function isXcopyDirectoryContentSource(
  rawSource: string,
  resolvedSources: readonly string[],
): boolean {
  if (resolvedSources.some(isExistingDirectory)) return true;
  if (resolvedSources.length > 0 && resolvedSources.every(isExistingRegularFile)) return false;
  return /[\\/]$/.test(rawSource) || !/\.[A-Za-z0-9_-]+$/.test(deriveCopySourceLeaf(rawSource));
}

function bashCopyOrMoveWritesInside(script: string, scope: BashTargetScope): boolean {
  return splitCommand(stripDataHeredocBodies(script)).some((segment) => {
    const parsed = parseBashCopySegment(segment.trim(), scope);
    return parsed !== undefined && copyDestinationReaches(scope, parsed);
  });
}

function parseBashCopySegment(
  segment: string,
  scope: BashTargetScope,
): ParsedBashCopyCommand | undefined {
  const command = readBashCommand(segment, true);
  if (!command?.argTokens) return undefined;
  const head = gitBashCommandName(command.executable);
  const tokens = stripRedirectTokens(command.argTokens);
  if (head === 'robocopy' || head === 'xcopy') {
    return parseRobocopyOrXcopy(head, tokens, scope);
  }
  if (head === 'rsync') return parseRsyncCopy(tokens, scope.home);
  if (head === 'scp') return parseScpCopy(tokens, scope.home);
  if (['cp', 'mv', 'ln', 'install'].includes(head)) {
    return parseCoreutilsCopy(head, tokens, scope.home);
  }
  return undefined;
}

const SCP_VALUED_SHORT = /^-[cFiJloPS]$/;

function parseScpCopy(
  tokens: readonly BashArgumentToken[],
  homeDir: string,
): ParsedBashCopyCommand | undefined {
  const { positional, recursive } = collectScpArguments(tokens);
  return buildPositionalCopy(positional, {
    recursiveOrMove: recursive,
    checkDirectDestination: true,
    contentsWhenTrailingSlash: false,
    rsyncRelative: true,
    homeDir,
  });
}

function collectScpArguments(tokens: readonly BashArgumentToken[]): {
  readonly positional: BashArgumentToken[];
  readonly recursive: boolean;
} {
  const positional: BashArgumentToken[] = [];
  let pastFlags = false;
  let recursive = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (!pastFlags && token.value === '--') {
      pastFlags = true;
      continue;
    }
    if (!pastFlags && isScpFlagToken(token.value)) {
      recursive ||= token.value === '-r' || token.value === '-R';
      if (SCP_VALUED_SHORT.test(token.value)) i += 1;
      continue;
    }
    positional.push(token);
  }
  return { positional, recursive };
}

function isScpFlagToken(value: string): boolean {
  return value.startsWith('-') && value !== '-';
}

function stripRedirectTokens(tokens: readonly BashArgumentToken[]): BashArgumentToken[] {
  const kept: BashArgumentToken[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (REDIRECT_OPERATOR.test(token.value)) {
      if (!/[>&]\d+$/.test(token.value)) i += 1;
      continue;
    }
    if (ATTACHED_REDIRECT.test(token.value)) continue;
    kept.push(token);
  }
  return kept;
}

function parseRobocopyOrXcopy(
  head: 'robocopy' | 'xcopy',
  tokens: readonly BashArgumentToken[],
  scope: BashTargetScope,
): ParsedBashCopyCommand | undefined {
  const switches = tokens.map((t) => t.value).filter((v) => /^\/[a-z]+(?::.*)?$/i.test(v));
  const operands = tokens.filter((t) => !/^\/[a-z]+(?::.*)?$/i.test(t.value));
  const firstOperand = operands[0];
  const destination = operands[1];
  if (!firstOperand || !destination) return undefined;
  return {
    leaves: robocopyOrXcopyLeaves({ head, firstOperand, operands, switches }, scope),
    destination,
    explicitTargetDir: true,
    noTargetDir: false,
    recursiveOrMove: true,
    checkDirectDestination: false,
  };
}

function robocopyOrXcopyLeaves(
  input: {
    readonly head: 'robocopy' | 'xcopy';
    readonly firstOperand: BashArgumentToken;
    readonly operands: readonly BashArgumentToken[];
    readonly switches: readonly string[];
  },
  scope: BashTargetScope,
): string[] {
  const { head, firstOperand, operands, switches } = input;
  if (head === 'robocopy') {
    return operands.length > 2
      ? operands.slice(2).map((t) => deriveCopySourceLeaf(t.value))
      : ['*'];
  }
  const resolvedSources =
    resolveBashPath(firstOperand.value, scope.bases, scope.home, firstOperand.pathSyntax) ?? [];
  return switches.some((s) => /^\/(?:e|s|t)$/i.test(s)) ||
    isXcopyDirectoryContentSource(firstOperand.value, resolvedSources)
    ? ['*']
    : [deriveCopySourceLeaf(firstOperand.value)];
}

function parseRsyncCopy(
  tokens: readonly BashArgumentToken[],
  homeDir: string,
): ParsedBashCopyCommand | undefined {
  const positional: BashArgumentToken[] = [];
  let pastFlags = false;
  let relative = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (!pastFlags && token.value === '--') {
      pastFlags = true;
      continue;
    }
    if (!pastFlags && token.value.startsWith('-') && token.value !== '-') {
      const scanned = scanRsyncOption(token.value, relative);
      relative = scanned.relative;
      if (scanned.consumesNext) i += 1;
      continue;
    }
    positional.push(token);
  }
  return buildPositionalCopy(positional, {
    recursiveOrMove: true,
    checkDirectDestination: true,
    contentsWhenTrailingSlash: true,
    preserveParents: relative,
    rsyncRelative: relative,
    homeDir,
  });
}

function scanRsyncOption(
  value: string,
  currentRelative: boolean,
): { readonly relative: boolean; readonly consumesNext: boolean } {
  if (value === '--relative') return { relative: true, consumesNext: false };
  if (value === '--no-relative' || value === '--no-R') {
    return { relative: false, consumesNext: false };
  }
  if (RSYNC_VALUE_OPTION.test(value)) return { relative: currentRelative, consumesNext: true };
  if (value.startsWith('--')) return { relative: currentRelative, consumesNext: false };
  return scanRsyncShortCluster(value, currentRelative);
}

function scanRsyncShortCluster(
  flag: string,
  currentRelative: boolean,
): { readonly relative: boolean; readonly consumesNext: boolean } {
  let relative = currentRelative;
  for (let cursor = 1; cursor < flag.length; cursor += 1) {
    const ch = flag[cursor];
    if (ch === 'e' || ch === 'f') {
      return { relative, consumesNext: cursor === flag.length - 1 };
    }
    if (ch === 'R') relative = true;
  }
  return { relative, consumesNext: false };
}

interface CoreutilsScanState {
  readonly positional: BashArgumentToken[];
  targetDir: BashArgumentToken | undefined;
  noTargetDir: boolean;
  recursive: boolean;
  preserveParents: boolean;
  directoryMode: boolean;
  pastFlags: boolean;
}

function parseCoreutilsCopy(
  head: string,
  tokens: readonly BashArgumentToken[],
  homeDir: string,
): ParsedBashCopyCommand | undefined {
  const state: CoreutilsScanState = {
    positional: [],
    targetDir: undefined,
    noTargetDir: false,
    recursive: false,
    preserveParents: false,
    directoryMode: false,
    pastFlags: false,
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    i += scanCoreutilsToken(head, state, token, tokens[i + 1]);
  }
  if (state.directoryMode) return undefined;
  const recursiveOrMove = head === 'mv' || state.recursive;
  const checkDirectDestination = head === 'ln' || head === 'install';
  if (state.targetDir) {
    if (state.positional.length === 0) return undefined;
    return {
      leaves: state.positional.flatMap((t) =>
        deriveCopySourceSubpaths(t.value, { preserveParents: state.preserveParents, homeDir }),
      ),
      destination: state.targetDir,
      explicitTargetDir: true,
      noTargetDir: state.noTargetDir,
      recursiveOrMove,
      checkDirectDestination,
    };
  }
  return buildPositionalCopy(state.positional, {
    recursiveOrMove,
    checkDirectDestination,
    noTargetDir: state.noTargetDir,
    preserveParents: state.preserveParents,
    homeDir,
  });
}

function scanCoreutilsToken(
  head: string,
  state: CoreutilsScanState,
  token: BashArgumentToken,
  next: BashArgumentToken | undefined,
): number {
  const value = token.value;
  if (!state.pastFlags && value === '--') {
    state.pastFlags = true;
    return 0;
  }
  if (state.pastFlags || !value.startsWith('-') || value === '-') {
    state.positional.push(token);
    return 0;
  }
  return applyCoreutilsOption(head, state, token, next);
}

function applyCoreutilsOption(
  head: string,
  state: CoreutilsScanState,
  token: BashArgumentToken,
  next: BashArgumentToken | undefined,
): number {
  const value = token.value;
  if (value.startsWith('--')) {
    return applyCoreutilsLongOption(head, state, token, next);
  }
  return scanCoreutilsShortCluster(head, state, token, next);
}

function applyCoreutilsLongOption(
  head: string,
  state: CoreutilsScanState,
  token: BashArgumentToken,
  next: BashArgumentToken | undefined,
): number {
  const value = token.value;
  if (value === '--target-directory') {
    state.targetDir = next;
    return next ? 1 : 0;
  }
  if (value.startsWith('--target-directory=')) {
    state.targetDir = { ...token, value: value.slice('--target-directory='.length) };
    return 0;
  }
  updateCoreutilsLongFlags(head, state, value);
  return consumesCoreutilsLongValue(head, value) ? 1 : 0;
}

function updateCoreutilsLongFlags(head: string, state: CoreutilsScanState, value: string): void {
  if (value === '--no-target-directory') state.noTargetDir = true;
  if (head === 'install' && value === '--directory') state.directoryMode = true;
  if (head !== 'cp') return;
  if (value === '--parents' || value.startsWith('--parents=')) {
    state.preserveParents = value !== '--parents=no';
  }
  if (value === '--recursive' || value === '--archive') state.recursive = true;
}

function consumesCoreutilsLongValue(head: string, value: string): boolean {
  if (value === '--suffix') return true;
  return head === 'install' && /^--(?:mode|owner|group)$/.test(value);
}

function scanCoreutilsShortCluster(
  head: string,
  state: CoreutilsScanState,
  token: BashArgumentToken,
  next: BashArgumentToken | undefined,
): number {
  const value = token.value;
  for (let cursor = 1; cursor < value.length; cursor += 1) {
    const ch = value[cursor] ?? '';
    if (ch === 't') {
      return applyShortTargetDirOption(state, token, next, cursor);
    }
    if (consumesCoreutilsShortValue(head, ch)) {
      return cursor === value.length - 1 ? 1 : 0;
    }
    applyCoreutilsShortFlag(head, state, ch);
  }
  return 0;
}

function applyShortTargetDirOption(
  state: CoreutilsScanState,
  token: BashArgumentToken,
  next: BashArgumentToken | undefined,
  cursor: number,
): number {
  if (cursor === token.value.length - 1) {
    state.targetDir = next;
    return next ? 1 : 0;
  }
  state.targetDir = { ...token, value: token.value.slice(cursor + 1) };
  return 0;
}

function consumesCoreutilsShortValue(head: string, ch: string): boolean {
  if (ch === 'S') return true;
  return head === 'install' && (ch === 'm' || ch === 'o' || ch === 'g' || ch === 'B');
}

function applyCoreutilsShortFlag(head: string, state: CoreutilsScanState, ch: string): void {
  if (ch === 'T') state.noTargetDir = true;
  if (head === 'install' && ch === 'd') state.directoryMode = true;
  if (head === 'cp' && (ch === 'r' || ch === 'R' || ch === 'a')) state.recursive = true;
}

interface CopySourceSubpathOptions {
  readonly contentsWhenTrailingSlash?: boolean;
  readonly preserveParents?: boolean;
  readonly rsyncRelative?: boolean;
  readonly homeDir?: string;
}

function deriveCopySourceSubpaths(
  source: string,
  options: CopySourceSubpathOptions = {},
): string[] {
  if (!options.preserveParents) {
    return [deriveCopySourceLeaf(source, options.contentsWhenTrailingSlash)];
  }
  const localSource = stripRsyncHostIfNeeded(source, Boolean(options.rsyncRelative));
  const expanded = expandCopyTilde(localSource, options.homeDir);
  const trailingWildcard =
    Boolean(options.contentsWhenTrailingSlash) && hasTrailingDirectorySlash(expanded);
  const candidates = collectRelativeSourceCandidates(expanded, Boolean(options.rsyncRelative));
  return [...new Set(candidates.map((item) => sanitizeRelativeSubpath(item, trailingWildcard)))];
}

function stripRsyncHostIfNeeded(source: string, stripHost: boolean): string {
  if (!stripHost || /^[A-Za-z]:(?:[\\/]|$)/.test(source)) return source;
  const slash = source.search(/[\\/]/);
  const colon = source.indexOf(':');
  if (colon <= 0 || (slash >= 0 && colon > slash)) return source;
  return source.slice(source[colon + 1] === ':' ? colon + 2 : colon + 1);
}

function expandCopyTilde(source: string, homeDir: string | undefined): string {
  if (!homeDir) return source;
  if (source === '~') return homeDir;
  return /^~[\\/]/.test(source) ? path.join(homeDir, source.slice(2)) : source;
}

function collectRelativeSourceCandidates(expanded: string, rsyncRelative: boolean): string[] {
  const normalized = expanded.replaceAll('\\', '/').replace(/\/+$/, '');
  if (rsyncRelative && normalized.includes('/./')) {
    const firstAnchor = normalized.slice(normalized.indexOf('/./') + 3);
    const lastAnchor = normalized.slice(normalized.lastIndexOf('/./') + 3);
    return firstAnchor === lastAnchor ? [firstAnchor] : [firstAnchor, lastAnchor];
  }
  return [normalized.replace(/^(?:[A-Za-z]:)?\/+/, '')];
}

function sanitizeRelativeSubpath(rawSubpath: string, trailingWildcard: boolean): string {
  const segments = rawSubpath
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .map((segment) => (/[$%`{}]/.test(segment) ? '*' : segment));
  if (segments.length === 0) return '*';
  return trailingWildcard ? `${segments.join('/')}/*` : segments.join('/');
}

function buildPositionalCopy(
  positional: readonly BashArgumentToken[],
  options: {
    readonly recursiveOrMove: boolean;
    readonly checkDirectDestination: boolean;
    readonly noTargetDir?: boolean;
    readonly contentsWhenTrailingSlash?: boolean;
    readonly preserveParents?: boolean;
    readonly rsyncRelative?: boolean;
    readonly homeDir?: string;
  },
): ParsedBashCopyCommand | undefined {
  const destination = positional.at(-1);
  if (positional.length < 2 || !destination) return undefined;
  return {
    leaves:
      options.noTargetDir && options.recursiveOrMove
        ? ['*']
        : positional.slice(0, -1).flatMap((t) => deriveCopySourceSubpaths(t.value, options)),
    destination,
    explicitTargetDir: false,
    noTargetDir: options.noTargetDir ?? false,
    recursiveOrMove: options.recursiveOrMove,
    checkDirectDestination: options.checkDirectDestination,
  };
}

function copyDestinationReaches(scope: BashTargetScope, parsed: ParsedBashCopyCommand): boolean {
  const destPath = parsed.destination.value;
  if (isRemoteCopyOperand(destPath)) return false;
  if (directCopyDestinationReaches(scope, parsed)) return true;
  const glob = firstGlobIndex(destPath);
  const resolved = resolveCopyDestinationPaths(scope, parsed.destination, glob);
  if (resolved === undefined) return dynamicCopyDestinationReaches(scope, destPath, parsed.leaves);
  if (isWindowsRootSlashDestination(destPath, scope, parsed.leaves)) return true;
  return resolved.some((candidate) =>
    resolvedCopyDestinationReaches(scope, candidate, glob, parsed),
  );
}

function directCopyDestinationReaches(
  scope: BashTargetScope,
  parsed: ParsedBashCopyCommand,
): boolean {
  return (
    parsed.checkDirectDestination &&
    bashTargetReaches(scope, {
      path: parsed.destination.value,
      action: 'write',
      pathSyntax: parsed.destination.pathSyntax,
    })
  );
}

function resolveCopyDestinationPaths(
  scope: BashTargetScope,
  destination: BashArgumentToken,
  glob: number | undefined,
): string[] | undefined {
  const raw = glob === undefined ? destination.value : staticGlobDirectory(destination.value, glob);
  const pathSyntax =
    glob === undefined || !destination.pathSyntax
      ? destination.pathSyntax
      : { ...destination.pathSyntax, glob: false };
  return resolveBashPath(raw, scope.bases, scope.home, pathSyntax);
}

function isWindowsRootSlashDestination(
  destPath: string,
  scope: BashTargetScope,
  leaves: readonly string[],
): boolean {
  return (
    process.platform === 'win32' &&
    /^\/+$/.test(destPath) &&
    dynamicCopyDestinationReaches(scope, '', leaves)
  );
}

function dynamicCopyDestinationReaches(
  scope: BashTargetScope,
  destPath: string,
  leaves: readonly string[],
): boolean {
  const base = destPath.replace(/[\\/]+$/, '');
  return leaves.some((leaf) => namesDirectory(scope.root, `${base}/${leaf}`, scope.protects));
}

function resolvedCopyDestinationReaches(
  scope: BashTargetScope,
  candidate: string,
  glob: number | undefined,
  parsed: ParsedBashCopyCommand,
): boolean {
  const destCanonical = canonicalPath(candidate);
  if (glob !== undefined) {
    const globDir = path.join(destCanonical, globSegment(parsed.destination.value, glob));
    return parsed.leaves.some((leaf) =>
      scope.protects(scope.root, canonicalPath(path.resolve(globDir, leaf))),
    );
  }
  if (parsed.noTargetDir) {
    return noTargetDirCopyReaches(scope, destCanonical, parsed.recursiveOrMove);
  }
  if (
    !isExistingRegularFile(destCanonical) &&
    parsed.leaves.some((leaf) => copyChildReaches(scope, destCanonical, leaf, parsed))
  ) {
    return true;
  }
  return (
    parsed.recursiveOrMove &&
    !parsed.explicitTargetDir &&
    !/[\\/]$/.test(parsed.destination.value) &&
    !isExistingDirectory(destCanonical) &&
    directoryHoldsProtectedPolicy(scope.root, destCanonical, scope.protects)
  );
}

function noTargetDirCopyReaches(
  scope: BashTargetScope,
  destCanonical: string,
  recursiveOrMove: boolean,
): boolean {
  if (scope.protects(scope.root, destCanonical)) return true;
  if (!recursiveOrMove) return false;
  return (
    scope.protects(scope.root, path.join(destCanonical, '*')) ||
    directoryHoldsProtectedPolicy(scope.root, destCanonical, scope.protects)
  );
}

function copyChildReaches(
  scope: BashTargetScope,
  destCanonical: string,
  leaf: string,
  parsed: ParsedBashCopyCommand,
): boolean {
  const child = canonicalPath(path.resolve(destCanonical, leaf));
  if (scope.protects(scope.root, child)) return true;
  return parsed.recursiveOrMove && directoryHoldsProtectedPolicy(scope.root, child, scope.protects);
}

function resolveBashPath(
  raw: string,
  bases: readonly string[],
  home: string,
  pathSyntax: BashPathIntent['pathSyntax'],
): string[] | undefined {
  const context = {
    homeDir: home,
    platform: process.platform,
    ...(pathSyntax ? { pathSyntax } : {}),
  };
  const first = resolvePermissionPath(raw, context, 'posix');
  if (first.dynamic) return undefined;
  if (first.resolution !== 'relative') return first.resolved ? [first.resolved] : undefined;
  return bases.flatMap((workingDirectory) => {
    const value = resolvePermissionPath(raw, { ...context, workingDirectory }, 'posix');
    return value.resolved ? [value.resolved] : [];
  });
}

/** Every `cd`/`pushd` to a literal directory, resolved from the session directories. */
export function literalCdTargets(script: string, bases: readonly string[], home: string): string[] {
  return splitCommand(script).flatMap((segment) => {
    const parsed = readBashCommand(segment.trim());
    if (!parsed || !['cd', 'pushd'].includes(parsed.executable)) return [];
    const operand = parsed.args.find((arg) => !arg.startsWith('-'));
    if (!operand) return [];
    return resolveBashPath(operand, bases, home, undefined) ?? [];
  });
}

function firstGlobIndex(raw: string): number | undefined {
  const index = raw.search(/[*?[]/);
  return index < 0 ? undefined : index;
}
/** The literal directory a glob expands inside, e.g. `memory` for `memory/*.md`. */
function staticGlobDirectory(raw: string, globIndex: number): string {
  const slash = raw.lastIndexOf('/', globIndex);
  if (slash < 0) return '.';
  return slash === 0 ? '/' : raw.slice(0, slash);
}

/** The path segment that holds the first glob character, e.g. `*.md` for `memory/*.md`. */
function globSegment(raw: string, globIndex: number): string {
  const start = Math.max(raw.lastIndexOf('/', globIndex), raw.lastIndexOf('\\', globIndex)) + 1;
  const end = raw.slice(globIndex).search(/[\\/]/);
  return end < 0 ? raw.slice(start) : raw.slice(start, globIndex + end);
}

/**
 * A target only the shell can expand that names the protected directory by its
 * last two segments. The literal segments after the directory decide, as far
 * as they go; with none, the whole directory is named.
 */
function namesDirectory(root: string, raw: string, protects: Protects): boolean {
  const tail = `${path.basename(path.dirname(root))}/${path.basename(root)}`;
  const normalized = `/${raw.replaceAll('\\', '/')}/`;
  const index = normalized.indexOf(`/${tail}/`);
  if (index < 0) return false;
  const literal: string[] = [];
  for (const segment of normalized.slice(index + tail.length + 2).split('/')) {
    if (!segment) continue;
    if (/[$%`{]/.test(segment)) break;
    literal.push(segment);
    if (/[*?[]/.test(segment)) break;
  }
  return literal.length === 0 || protects(root, path.join(root, ...literal));
}
