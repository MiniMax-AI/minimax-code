import path from 'node:path';
import { splitCommand } from '@mavis/permission';

import {
  isRecursiveWindowsWriteCommand,
  isWindowsWriteOrDeleteCommand,
  parseWindowsDeleteTargets,
  readPowerShellPathVariables,
  readWindowsCopyOrMoveOperands,
  type WindowsCopyOrMoveOperands,
  readWindowsWriteTargets,
  resolveWindowsTargets,
} from '../decision/windows/write-targets.js';
import { readWindowsRedirectionTargets } from '../decision/windows/command-surfaces.js';
import {
  deriveCopySourceLeaf,
  directoryHoldsProtectedPolicy,
  isExistingDirectory,
  isExistingRegularFile,
  isXcopyDirectoryContentSource,
} from './bash-write-targets.js';
import { canonicalPath, type Protects } from './canonical-paths.js';

interface PowerShellDirectoryNames {
  readonly spellings: readonly string[];
  readonly root: string;
  readonly homeDir: string;
  readonly protects: Protects;
  readonly workingDirectories?: readonly string[];
}

export const WINDOWS_ROOTED = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/** Statements that change the current directory, in PowerShell and cmd (lower case). */
const LOCATION_COMMANDS: ReadonlySet<string> = new Set([
  'cd',
  'chdir',
  'sl',
  'set-location',
  'pushd',
  'push-location',
]);

/** The home directory at the start of a location, as PowerShell writes it. */
const HOME_LOCATION = /^(?:~|\$env:USERPROFILE|\$\{env:USERPROFILE\}|\$HOME)(?=$|[\\/])/i;

interface PowerShellLocation {
  location: string | undefined;
  /** The current directory names protected state but is not a literal path. */
  protectedLocation: boolean;
}

interface PowerShellState extends PowerShellLocation {
  readonly variables: Map<string, string>;
  /** Locations Push-Location left, which Pop-Location returns to. */
  readonly pushed: PowerShellLocation[];
}

export function powerShellWritesInsideWithNames(
  text: string,
  scope: {
    readonly root: string;
    readonly workspaceDir?: string;
    readonly protects: Protects;
    /** Enables the fallbacks for targets that cannot be resolved. */
    readonly names?: PowerShellDirectoryNames;
    readonly namesProtectedPath: (candidate: string, names: PowerShellDirectoryNames) => boolean;
  },
): boolean {
  const state: PowerShellState = {
    location: scope.workspaceDir,
    protectedLocation: false,
    variables: new Map(),
    pushed: [],
  };
  return splitCommand(text).some((segment) =>
    powerShellStatementWritesInside(segment.trim(), state, scope),
  );
}

/**
 * Applies a statement that only changes state (an assignment, a location
 * change) and returns the command left to judge, with known variables read.
 */
function followStatement(
  statement: string,
  state: PowerShellState,
  scope: Pick<
    Parameters<typeof powerShellWritesInsideWithNames>[1],
    'names' | 'namesProtectedPath'
  >,
): string | undefined {
  // An assignment replaces what the variable held; recordAssignment keeps it only when literal.
  const assigned = /^\$([A-Za-z_]\w*)\s*=(?!=)/.exec(statement)?.[1];
  if (assigned) state.variables.delete(assigned.toLowerCase());
  const command = substituteVariables(statement, state.variables);
  if (!command || recordAssignment(command, state.variables)) return undefined;
  return moveLocation(command, state, scope) ? undefined : command;
}

function powerShellStatementWritesInside(
  statement: string,
  state: PowerShellState,
  scope: Parameters<typeof powerShellWritesInsideWithNames>[1],
): boolean {
  const command = followStatement(statement, state, scope);
  if (!command) return false;
  const raw = readWindowsWriteTargets(command, 'powershell', false);
  const operands = readWindowsCopyOrMoveOperands(command, 'powershell');
  // A move takes its sources away, so they are written as much as its destination.
  const moved = operands?.move ? operands.sources : [];
  const targets = [...(raw ?? []), ...readWindowsRedirectionTargets(command), ...moved];
  if (state.protectedLocation && targets.some((target) => !WINDOWS_ROOTED.test(target))) {
    return true;
  }
  return powerShellTargetsReach({ command, raw, operands, targets, moved }, state, scope);
}

function powerShellTargetsReach(
  parsed: {
    readonly command: string;
    readonly raw: string[] | undefined;
    readonly operands: WindowsCopyOrMoveOperands | undefined;
    readonly targets: readonly string[];
    readonly moved: readonly string[];
  },
  state: PowerShellState,
  scope: Parameters<typeof powerShellWritesInsideWithNames>[1],
): boolean {
  const { command, raw, operands, targets, moved } = parsed;
  const variables = readPowerShellPathVariables(command);
  const reaches = (target: string) => targetWritesInside(target, state.location, variables, scope);
  if (
    powerShellCopyDestinationReaches(
      { command, operands, location: state.location, variables },
      scope,
    )
  ) {
    return true;
  }
  if (!raw && unreadableWriteInside(command, operands, reaches, scope)) return true;
  const deleted = [...(parseWindowsDeleteTargets(command, 'powershell')?.targets ?? []), ...moved];
  return (
    targets.some(reaches) ||
    deleted.some((source) => holdsRootOrPolicy(source, state.location, variables, scope))
  );
}

function powerShellCopyDestinationReaches(
  input: {
    readonly command: string;
    readonly operands: WindowsCopyOrMoveOperands | undefined;
    readonly location: string | undefined;
    readonly variables: ReturnType<typeof readPowerShellPathVariables>;
  },
  scope: Parameters<typeof powerShellWritesInsideWithNames>[1],
): boolean {
  const { command, operands, location, variables } = input;
  if (!operands?.destination || operands.sources.length === 0) return false;
  const recursiveOrMove = operands.move || isRecursiveWindowsWriteCommand(command, 'powershell');
  const leaves = derivePowerShellCopyLeaves({
    command,
    sources: operands.sources,
    recursiveOrMove,
    location,
    variables,
  });
  const [resolvedDest] = resolveWindowsTargets(
    [operands.destination],
    location,
    variables,
  ).resolved;
  if (resolvedDest === undefined) {
    return dynamicPowerShellCopyDestinationReaches(operands.destination, leaves, scope);
  }
  return resolvedPowerShellCopyDestinationReaches(
    { resolvedDest, operands, leaves, recursiveOrMove },
    scope,
  );
}

function derivePowerShellCopyLeaves(input: {
  readonly command: string;
  readonly sources: readonly string[];
  readonly recursiveOrMove: boolean;
  readonly location: string | undefined;
  readonly variables: ReturnType<typeof readPowerShellPathVariables>;
}): string[] {
  const { command, sources, recursiveOrMove, location, variables } = input;
  const first = /^\s*(?:&\s*)?['"]?([^\s'"]+)/.exec(command)?.[1] ?? '';
  const program = path.win32
    .basename(first)
    .replace(/\.exe$/i, '')
    .toLowerCase();
  if (program === 'robocopy') return ['*'];
  if (program === 'xcopy') {
    const resolvedSources = resolveWindowsTargets(sources, location, variables).resolved;
    const rawSource = sources[0] ?? '';
    return recursiveOrMove || isXcopyDirectoryContentSource(rawSource, resolvedSources)
      ? ['*']
      : [deriveCopySourceLeaf(rawSource, false)];
  }
  return sources.map((source) => deriveCopySourceLeaf(source, false));
}

function dynamicPowerShellCopyDestinationReaches(
  destination: string,
  leaves: readonly string[],
  scope: Pick<
    Parameters<typeof powerShellWritesInsideWithNames>[1],
    'names' | 'namesProtectedPath'
  >,
): boolean {
  if (!scope.names) return false;
  const { names } = scope;
  const base = destination.replace(/[\\/]+$/, '');
  return leaves.some((leaf) => scope.namesProtectedPath(`${base}\\${leaf}`, names));
}

function resolvedPowerShellCopyDestinationReaches(
  input: {
    readonly resolvedDest: string;
    readonly operands: WindowsCopyOrMoveOperands;
    readonly leaves: readonly string[];
    readonly recursiveOrMove: boolean;
  },
  { root, protects }: Parameters<typeof powerShellWritesInsideWithNames>[1],
): boolean {
  const { resolvedDest, operands, leaves, recursiveOrMove } = input;
  const paths = WINDOWS_ROOTED.test(root) ? path.win32 : path;
  const destCanonical = path.isAbsolute(resolvedDest) ? canonicalPath(resolvedDest) : resolvedDest;
  if (
    !isExistingRegularFile(destCanonical) &&
    leaves.some((leaf) =>
      powerShellCopyChildReaches({ paths, root, destCanonical, leaf, recursiveOrMove, protects }),
    )
  ) {
    return true;
  }
  return (
    recursiveOrMove &&
    !/[\\/]$/.test(operands.destination ?? '') &&
    !isExistingDirectory(destCanonical) &&
    directoryHoldsProtectedPolicy(root, destCanonical, protects)
  );
}

function powerShellCopyChildReaches(input: {
  readonly paths: typeof path.posix | typeof path.win32;
  readonly root: string;
  readonly destCanonical: string;
  readonly leaf: string;
  readonly recursiveOrMove: boolean;
  readonly protects: Protects;
}): boolean {
  const { paths, root, destCanonical, leaf, recursiveOrMove, protects } = input;
  const rawChild = paths.join(destCanonical, leaf);
  const child = path.isAbsolute(rawChild) ? canonicalPath(rawChild) : rawChild;
  if (protects(root, child)) return true;
  return recursiveOrMove && directoryHoldsProtectedPolicy(root, child, protects);
}

/**
 * A write command whose targets the shared reader cannot read (a wildcard
 * source, a path it takes for a switch): a copy or move is judged by its
 * destination (a move's sources are judged with the other targets); any other
 * write counts when the statement names protected state.
 */
function unreadableWriteInside(
  command: string,
  operands: WindowsCopyOrMoveOperands | undefined,
  reaches: (target: string) => boolean,
  scope: Pick<
    Parameters<typeof powerShellWritesInsideWithNames>[1],
    'names' | 'namesProtectedPath'
  >,
): boolean {
  if (!scope.names || !isWindowsWriteOrDeleteCommand(command, 'powershell')) return false;
  if (operands?.destination === undefined) return scope.namesProtectedPath(command, scope.names);
  return reaches(operands.destination);
}

/**
 * Moving or deleting the data directory itself, a directory that holds it, or a
 * container directory that directly holds `permission.json` removes protected state.
 */
function holdsRootOrPolicy(
  source: string,
  location: string | undefined,
  variables: ReturnType<typeof readPowerShellPathVariables>,
  { root, protects }: Parameters<typeof powerShellWritesInsideWithNames>[1],
): boolean {
  const [resolved] = resolveWindowsTargets([source], location, variables).resolved;
  if (resolved === undefined) return false;
  const canonical = path.isAbsolute(resolved) ? canonicalPath(resolved) : resolved;
  if (directoryHoldsProtectedPolicy(root, canonical, protects)) return true;
  const paths = WINDOWS_ROOTED.test(root) ? path.win32 : path;
  const relative = paths.relative(canonical, root);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative))
  );
}

/**
 * One write target, resolved from the current location. A target that cannot
 * be resolved (an expression, no known location) counts when it names
 * protected state itself; a source argument naming it does not make a copy
 * out a write in.
 */
function targetWritesInside(
  target: string,
  location: string | undefined,
  variables: ReturnType<typeof readPowerShellPathVariables>,
  {
    root,
    protects,
    names,
    namesProtectedPath,
  }: Parameters<typeof powerShellWritesInsideWithNames>[1],
): boolean {
  const [resolved] = resolveWindowsTargets([target], location, variables).resolved;
  if (resolved === undefined) return names !== undefined && namesProtectedPath(target, names);
  return protects(root, path.isAbsolute(resolved) ? canonicalPath(resolved) : resolved);
}

/** A location with the home directory written out, when the home is drive-rooted. */
function expandHome(location: string | undefined, home: string | undefined): string | undefined {
  if (!location || !home || !WINDOWS_ROOTED.test(home)) return location;
  return location.replace(HOME_LOCATION, () => home);
}

/** Follows a Set-Location, Push-Location or Pop-Location statement; false for anything else. */
function moveLocation(
  command: string,
  state: PowerShellState,
  {
    names,
    namesProtectedPath,
  }: Pick<Parameters<typeof powerShellWritesInsideWithNames>[1], 'names' | 'namesProtectedPath'>,
): boolean {
  const program = /^\S+/.exec(command)?.[0].toLowerCase() ?? '';
  if (program === 'pop-location' || program === 'popd') {
    // With nothing pushed, Pop-Location fails and the location stays.
    const previous = state.pushed.pop();
    if (previous) Object.assign(state, previous);
    return true;
  }
  const moved = readLocation(command, state.location, names?.homeDir);
  if (!moved) return false;
  if (program === 'push-location' || program === 'pushd') {
    state.pushed.push({ location: state.location, protectedLocation: state.protectedLocation });
  }
  state.location = moved.literal;
  state.protectedLocation =
    moved.literal === undefined && names !== undefined && namesProtectedPath(command, names);
  return true;
}

/** $name = 'literal path' (or "..."), remembered so later statements read the path. */
function recordAssignment(command: string, variables: Map<string, string>): boolean {
  const match = /^\$([A-Za-z_]\w*)\s*=\s*(['"])([^'"\n]*)\2$/.exec(command);
  if (!match?.[1] || match[3] === undefined) return false;
  variables.set(match[1].toLowerCase(), match[3]);
  return true;
}

function substituteVariables(command: string, variables: ReadonlyMap<string, string>): string {
  if (variables.size === 0) return command;
  return command.replace(
    /\$([A-Za-z_]\w*)(?![\w:])/g,
    (whole, name: string) => variables.get(name.toLowerCase()) ?? whole,
  );
}

/**
 * A Set-Location / cd / Push-Location statement: the drive-rooted directory it
 * moves to, resolved from the current one when relative, or no literal path.
 * The home directory (~, $env:USERPROFILE, $HOME) reads as the drive-rooted home.
 */
function readLocation(
  command: string,
  current: string | undefined,
  home: string | undefined,
): { readonly literal?: string } | undefined {
  const tokens = [...command.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map(
    (match) => match[1] ?? match[2] ?? match[3] ?? '',
  );
  const [program, ...args] = tokens;
  if (!program || !LOCATION_COMMANDS.has(program.toLowerCase())) return undefined;
  const operand = expandHome(
    args.find((arg) => !/^-(?:path|literalpath)$/i.test(arg)),
    home,
  );
  if (!operand || /[$*?(\x60]/.test(operand) || operand.startsWith('~')) return {};
  if (/^[A-Za-z]:[\\/]/.test(operand)) return { literal: operand };
  return current && WINDOWS_ROOTED.test(current)
    ? { literal: path.win32.resolve(current, operand) }
    : {};
}

/**
 * The directories a command moves to with cd, Set-Location or Push-Location,
 * read as PowerShell does: Windows paths keep their backslashes, and a
 * relative location resolves from the one before it, starting at each base.
 * @internal Exported only for focused tests.
 */
export function powerShellLocations(
  command: string,
  bases: readonly string[],
  home: string,
): string[] {
  const found = new Set<string>();
  for (const base of bases) {
    let current: string | undefined = base;
    for (const segment of splitCommand(command)) {
      const moved = readLocation(segment.trim(), current, home);
      if (!moved) continue;
      current = moved.literal;
      if (current) found.add(current);
    }
  }
  return [...found];
}
