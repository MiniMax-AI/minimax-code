import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { splitCommand, splitShellSourceSegments } from '@mavis/permission';

import {
  bashWritesInside,
  directoryHoldsProtectedPolicy,
  literalCdTargets,
} from './bash-write-targets.js';
import { canonicalPath, isInside, type Protects } from './canonical-paths.js';
import {
  type DirectoryNames,
  extractProtectedReferences,
  isPlainFileSegment,
  literalSegments,
} from './permission-code-references.js';
import {
  powerShellLocations,
  powerShellWritesInsideWithNames,
  WINDOWS_ROOTED,
} from './powershell-write-targets.js';
import {
  maskNonProtectedWritesInCode,
  stripRemoteSshSubcommands,
  unwrapLocalFileUris,
} from './remote-and-export-filter.js';
import type { ProtectedRootRequest, ProtectedRootSession } from './write-targets.js';

/** @internal Exported only for focused tests. */
export { powerShellLocations };

/** @internal Exported only for focused tests. */
export function powerShellWritesInside(
  text: string,
  scope: {
    readonly root: string;
    readonly workspaceDir?: string;
    readonly protects: Protects;
    readonly names?: DirectoryNames;
  },
): boolean {
  return powerShellWritesInsideWithNames(text, {
    ...scope,
    namesProtectedPath: (candidate, names) =>
      namesProtectedPath(candidate, names, { powershell: true }),
  });
}

const MAX_SCRIPT_FILES = 8;
/** Agent-written scripts are small; large tools are not read. */
const MAX_SCRIPT_BYTES = 64 * 1024;
const SCRIPT_EXTENSION =
  /\.(?:py|pyw|js|mjs|cjs|ts|mts|cts|ps1|psm1|sh|bash|zsh|rb|pl|php|lua|bat|cmd|vbs|vbe|wsf|jse)$/i;
/**
 * Programs that run the script file named after them, without a version
 * suffix (python3.12 reads as python). Each language here has its write calls
 * in WRITE_API; shell scripts go through the shell parser and cmd scripts
 * through BATCH_WRITE.
 */
const INTERPRETERS: ReadonlySet<string> = new Set([
  'python',
  'python2',
  'python3',
  'py',
  'pythonw',
  'node',
  'nodejs',
  'bun',
  'deno',
  'tsx',
  'ts-node',
  'pwsh',
  'powershell',
  'bash',
  'sh',
  'zsh',
  'ruby',
  'perl',
  'php',
  'lua',
  'cscript',
  'wscript',
  'cmd',
  'uv',
]);
/** PowerShell here-strings, shell heredocs and inline -c (also -lc) / -e / -Command code. */
const CODE_BODIES: readonly RegExp[] = [
  /@(['"])[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1@/g,
  /<<(?!<)-?[ \t]*(['"]?)([A-Za-z_][\w.-]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g,
  /\s-(?:[a-z]*c|e|Command|command|-eval)\s+(['"])((?:\\.|(?!\1)[\s\S])*)\1/g,
];
/** SQL that changes a database, which names the database it changes. */
const SQL_WRITE =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE|UPDATE\s+[\w."\x60[\]]+\s+SET|VACUUM(?!\s+INTO))\b/i;

/**
 * Calls that write, copy over, move or delete files in the languages the
 * interpreters above run (Node.js, Deno, Bun, Python, PowerShell, .NET, Ruby,
 * PHP, Perl and Windows Script Host), and SQL that changes a database. Shell builtins and cp/mv/rm
 * are left out: bashWritesInside parses their targets exactly.
 */
const FILE_WRITE_API = new RegExp(
  [
    /\b(?:writeFile|appendFile|copyFile|cp|rename|unlink|rm|rmdir|truncate)Sync\b/.source,
    /\b(?:writeFile|appendFile|copyFile|createWriteStream)\s*\(/.source,
    /\bfs(?:\.promises)?\.(?:rm|cp|rename|unlink|rmdir|truncate|write)\s*\(/.source,
    /\b(?:writeSync|writevSync)\s*\(/.source,
    /\bopenSync\s*\((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*?,\s*['"][^'"\n]*[wax+]/.source,
    /\bDeno\.(?:writeTextFile|writeFile|remove|rename|copyFile|truncate)(?:Sync)?\s*\(/.source,
    /\bBun\.write\s*\(/.source,
    // copy(), rename() and unlink() as functions: PHP, Perl's File::Copy, destructured fs/promises.
    /(?<![.\w$])(?:copy|move|rename|unlink|rmtree|remove_tree)\s*\(/.source,
    /(?<![.\w$])(?:unlink|rename)\s+[$'"]/.source,
    /\bfile_put_contents\s*\(/.source,
    /\bfopen\s*\((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*?,\s*['"][^'"\n]*[waxc+]/.source,
    /\b(?:File|IO)\.(?:write|binwrite|delete|unlink|rename)\b/.source,
    /\bFileUtils\.(?:cp|mv|rm|copy|move|remove|touch|install|ln|mkdir|rmdir)\w*/.source,
    // Perl's open with a write mode: open(my $fh, '>', $path) or open(FH, ">$path").
    /\bopen\s*\(?\s*(?:my\s+)?[$\w]+\s*,\s*['"]\s*\+?>/.source,
    // Windows Script Host (cscript, wscript): FileSystemObject and ADODB.Stream.
    /\.(?:CreateTextFile|CopyFile|CopyFolder|MoveFile|MoveFolder|DeleteFile|DeleteFolder|SaveToFile)\b/
      .source,
    /\.OpenTextFile\s*\((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*?,\s*[28]\b/.source,
    /\bshutil\.(?:copy\w*|move|rmtree)\s*\(/.source,
    /\bos\.(?:remove|unlink|replace|renames?|truncate|rmdir|removedirs)\s*\(/.source,
    /\.(?:write_text|write_bytes|unlink|rmdir|touch)\s*\(/.source,
    /\bopen\s*\((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*?,\s*(?:mode\s*=\s*)?[rbu]?['"][^'"\n]*[wax+]/
      .source,
    /\b(?:Set-Content|Add-Content|Out-File|Clear-Content|Copy-Item|Move-Item|Rename-Item|Remove-Item)\b/
      .source,
    /\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Write\w*|Append\w*|Copy|Move|Delete|Replace|Create\w*|OpenWrite)\b/
      .source,
  ].join('|'),
  'i',
);

const SQL_WRITE_IN_CODE = new RegExp(
  [
    /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE)\b/
      .source,
    /\bUPDATE\s+[\w."\x60[\]]+\s+SET\b/.source,
    /\bVACUUM\b(?!\s+INTO)/.source,
    /\bPRAGMA\s+(?:\w+\.)?(?:wal_checkpoint|journal_mode\s*=)/.source,
  ].join('|'),
  'i',
);

/**
 * Whether program text calls an API that writes, moves or deletes files or changes a database.
 * @internal Exported only for focused tests.
 */
export function writesFiles(text: string): boolean {
  return FILE_WRITE_API.test(text) || SQL_WRITE_IN_CODE.test(text);
}

function codeWritesProtectedPath(
  code: string,
  names: DirectoryNames,
  options?: {
    readonly joinedDirectory?: boolean;
    readonly batchWrite?: boolean;
    readonly powershell?: boolean;
  },
): boolean {
  const sanitizedCode = maskNonProtectedWritesInCode(code, {
    root: names.root,
    homeDir: names.homeDir,
    workingDirectories: names.workingDirectories,
    isProtectedTarget: (target) =>
      names.protects(names.root, target) ||
      directoryHoldsProtectedPolicy(names.root, target, names.protects),
  });
  const hasWrite =
    FILE_WRITE_API.test(sanitizedCode) ||
    SQL_WRITE_IN_CODE.test(sanitizedCode) ||
    options?.batchWrite === true;
  if (!hasWrite) return false;
  return (
    namesProtectedPath(sanitizedCode, names, {
      ...(options?.joinedDirectory !== undefined
        ? { joinedDirectory: options.joinedDirectory }
        : {}),
      ...(options?.powershell !== undefined ? { powershell: options.powershell } : {}),
    }) || namesRelativeLiteral(sanitizedCode, names)
  );
}

/** cmd commands that write, move or delete files, at the start of a batch script statement. */
const BATCH_WRITE =
  /(?:^|[&|(])[ \t]*@?(?:copy|xcopy|robocopy|move|del|erase|ren|rename|rd|rmdir)\b/im;

/**
 * Shell commands that rewrite or delete whatever files a sweep hands them
 * (sed -i, perl -i, find -delete, find -exec rm, xargs rm), whose targets the
 * shell parser cannot see. Copies are left out: their destination is literal.
 */
const SHELL_IN_PLACE = new RegExp(
  [
    /\bsed\b[^|;&\n]*?\s(?:-[a-zA-Z]*i|--in-place)/.source,
    /\bperl\s+-[a-zA-Z]*i/.source,
    /\s-delete\b/.source,
    /\s-exec(?:dir)?\s+(?:rm|mv|truncate|shred)\b/.source,
    /\bxargs\b[^|;&\n]*?\b(?:rm|mv|truncate|shred)\b/.source,
  ].join('|'),
);
/** A shell loop, also one a pipeline, a group, a subshell or an if branch holds. */
const SHELL_LOOP = /(?:^|[|{(]\s*|\b(?:then|do|else)\s+)(?:for|while|until|select)\b/;
/** A delete or move of a variable, as a loop body does with each file the loop walks. */
const VARIABLE_DELETE = /\b(?:rm|mv|unlink|truncate|shred)\s[^|;&\n]*\$/;

/**
 * Whether a bash command writes inside the protected directory in a way the
 * shell parser does not see:
 * - Interpreter code (heredocs, here-strings, -c/-e/-Command, and executed
 *   script files): naming a protected path next to a file-writing call after
 *   masking literal external-destination writes/copies and remote SSH calls.
 * - Surrounding shell text: parsed PowerShell targets, sweeps over a protected
 *   directory, or SQL mutations naming a protected database.
 */
export async function scriptWritesInside(
  directory: string,
  session: ProtectedRootSession | undefined,
  request: ProtectedRootRequest,
  protects: Protects,
): Promise<boolean> {
  if (request.toolName !== 'bash') return false;
  const rawCommand = [request.toolInput.command, request.toolInput.cmd].find(
    (value): value is string => typeof value === 'string',
  );
  if (!rawCommand?.trim()) return false;
  const command = stripRemoteSshSubcommands(rawCommand);
  if (!command.trim() || command.trim() === ':') return false;
  const home = os.homedir();
  const resolved = path.resolve(directory);
  const root = canonicalPath(resolved);
  const names: DirectoryNames = {
    spellings: resolved === root ? [root] : [resolved, root],
    root,
    homeDir: home,
    protects,
  };
  const sessionBases = [session?.workspaceDir, session?.runLocation?.resolvedDir].filter(
    (base): base is string => Boolean(base),
  );
  const { outer, bodies } = splitCodeBodies(command);
  // A cd inside wrapped code (bash -c "cd X && ...") moves that code too.
  // On Windows the shell is PowerShell, where a backslash is a path separator, not an escape.
  const cdTargets = [
    ...new Set(
      [command, ...bodies].flatMap((code) => [
        ...literalCdTargets(code, sessionBases, home),
        ...powerShellLocations(code, sessionBases, home),
      ]),
    ),
  ];
  // A script named relative to the Session workspace or a directory the command cd's into resolves from there.
  const bases = [...new Set([...sessionBases, ...cdTargets])];
  const scoped = withWorkingDirectories(names, bases);
  if (outerWritesInside(outer, scoped, sessionBases)) return true;
  // Code run through a wrapper (bash -c, pwsh -Command) can run a script too.
  const scripts = await executedScriptTexts([command, ...bodies], bases, home);
  return (
    bodies.some((code) => inlineBodyWritesInside(code, scoped)) ||
    scripts.some((script) => scriptFileWritesInside(script, scoped, bases))
  );
}

function inlineBodyWritesInside(code: string, scoped: DirectoryNames): boolean {
  if (codeWritesProtectedPath(code, scoped)) return true;
  const sanitizedCode = maskNonProtectedWritesInCode(code, {
    root: scoped.root,
    homeDir: scoped.homeDir,
    workingDirectories: scoped.workingDirectories,
    isProtectedTarget: (target) =>
      scoped.protects(scoped.root, target) ||
      directoryHoldsProtectedPolicy(scoped.root, target, scoped.protects),
  });
  return sweeps(sanitizedCode, scoped);
}

/** The names, with the Session and `cd` working directories relative paths resolve from. */
function withWorkingDirectories(
  names: DirectoryNames,
  workingDirs: readonly string[],
): DirectoryNames {
  const canonicalDirs = [...new Set(workingDirs.map(canonicalPath))];
  return canonicalDirs.length > 0 ? { ...names, workingDirectories: canonicalDirs } : names;
}

/**
 * A script an interpreter runs: shell scripts are parsed like the command
 * itself; other languages count when they name protected state and call a
 * file-writing API.
 */
function scriptFileWritesInside(
  { text, file }: { readonly text: string; readonly file: string },
  names: DirectoryNames,
  bases: readonly string[],
): boolean {
  if (/\.(?:sh|bash|zsh)$/i.test(file)) {
    const localText = stripRemoteSshSubcommands(text);
    const { outer, bodies } = splitCodeBodies(localText);
    const shellBases = [
      ...new Set([
        ...bases,
        ...[localText, ...bodies].flatMap((code) => literalCdTargets(code, bases, os.homedir())),
      ]),
    ];
    const shellScoped = withWorkingDirectories(names, [
      ...(names.workingDirectories ?? []),
      ...shellBases,
    ]);
    return (
      bashWritesInside(names.root, shellBases, { command: localText }, names.protects) ||
      outerWritesInside(outer, shellScoped, shellBases) ||
      bodies.some((code) => inlineBodyWritesInside(code, shellScoped)) ||
      codeWritesProtectedPath(outer, shellScoped, { joinedDirectory: false })
    );
  }
  const batchWrite = /\.(?:bat|cmd)$/i.test(file) && BATCH_WRITE.test(text);
  const powershell = /\.psm?1$/i.test(file);
  return codeWritesProtectedPath(text, names, { joinedDirectory: false, batchWrite, powershell });
}

/** The shell text around interpreter code: parsed PowerShell targets, a sweep of the directory, or SQL. */
function outerWritesInside(
  outer: string,
  names: DirectoryNames,
  bases: readonly string[],
): boolean {
  const { root, protects } = names;
  // PowerShell syntax is the Windows host's shell; elsewhere cp and rm are not its aliases.
  // Relative targets resolve from each directory the Session may run in, as the other layers do.
  if (
    process.platform === 'win32' &&
    (bases.length > 0 ? bases : [undefined]).some((workspaceDir) =>
      powerShellWritesInside(outer, {
        root,
        ...(workspaceDir ? { workspaceDir } : {}),
        protects,
        names,
      }),
    )
  ) {
    return true;
  }
  if (sweeps(outer, names)) return true;
  return SQL_WRITE.test(outer) && namesProtectedPath(outer, names);
}

/**
 * A statement that names a protected directory or glob and writes in it, as a
 * pipeline or loop does: PowerShell statements across lines, and shell
 * pipelines or loops. Shell in-place edits count only within one pipeline or
 * loop, so editing a copy made earlier in the command does not.
 */
function sweeps(text: string, names: DirectoryNames): boolean {
  const named = (part: string, policyContainers: boolean) =>
    namesProtectedPath(part, names, { directories: true, policyContainers });
  return (
    shellStatements(text).some((statement) => {
      const compound = isCompoundSweepStatement(statement);
      return writesFiles(statement) && named(statement, compound);
    }) ||
    shellPipelines(text).some((pipeline) => {
      const compound = isCompoundSweepStatement(pipeline);
      return (
        (writesFiles(pipeline) && named(pipeline, compound)) ||
        (shellSweep(pipeline) && (named(pipeline, true) || namesRelativePath(pipeline, names)))
      );
    })
  );
}

function isCompoundSweepStatement(text: string): boolean {
  return /[|{}]|\b(?:foreach|for|while)\b/i.test(text);
}

/** An in-place edit, or a loop that deletes or moves each file it walks. */
function shellSweep(pipeline: string): boolean {
  return (
    SHELL_IN_PLACE.test(pipeline) || (SHELL_LOOP.test(pipeline) && VARIABLE_DELETE.test(pipeline))
  );
}

/**
 * A relative path in a shell pipeline that reaches the protected directory or a
 * protected part of it from a directory the command cd's into. sed expressions
 * and single files are not what a sweep walks.
 */
function namesRelativePath(pipeline: string, names: DirectoryNames): boolean {
  const tokens = [...pipeline.matchAll(/'([^']*)'|"([^"]*)"|([^\s;|&]+)/g)].map(
    (match) => match[1] ?? match[2] ?? match[3] ?? '',
  );
  return tokens.some((token) => relativeReaches(token, names, false));
}

/** A quoted relative path in interpreter code, as in open('../permission.json', 'w'). */
function namesRelativeLiteral(code: string, names: DirectoryNames): boolean {
  const unwrapped = unwrapLocalFileUris(code);
  return [...unwrapped.matchAll(/(['"])([^'"\n]+)\1/g)].some((match) =>
    relativeReaches(match[2] ?? '', names, true, unwrapped),
  );
}

/**
 * Whether a relative path, read from each directory the Session or command runs in,
 * reaches the protected directory or a protected part of it. A bare word
 * (find sqlite) counts only when it names an entry that exists there, so
 * command names, shell keywords and option values are not taken as paths; in
 * program code a file name (runtime-state.sqlite-wal) counts before it exists.
 */
function relativeReaches(
  token: string,
  names: DirectoryNames,
  files: boolean,
  codeText?: string,
): boolean {
  const directories = names.workingDirectories ?? [];
  if (directories.length === 0 || !token) return false;
  if (/^[-/\\~$%]|^[A-Za-z]:(?:[\\/]|$)|^[sy][^\w\s\\]|[=<>|;&(){}]/.test(token)) return false;
  const segments = literalSegments(token);
  const last = segments.at(-1) ?? '';
  if (!files && isPlainFileSegment(last)) return false;
  const pathLike = looksLikePath(token, files);
  return directories.some((directory) =>
    resolvedRelativeReaches(path.join(directory, ...segments), pathLike, names, {
      files,
      codeText,
    }),
  );
}

function resolvedRelativeReaches(
  target: string,
  pathLike: boolean,
  names: DirectoryNames,
  context: { readonly files: boolean; readonly codeText?: string },
): boolean {
  if (!pathLike && !existsSync(target)) return false;
  if (target === names.root) return true;
  if (!isInside(names.root, target)) return false;
  if (names.protects(names.root, target)) return true;
  if (!directoryHoldsProtectedPolicy(names.root, target, names.protects)) return false;
  return !context.files || policyContainerMutatedInCode(context.codeText);
}

function policyContainerMutatedInCode(codeText: string | undefined): boolean {
  return (
    codeText !== undefined &&
    (/permission\.json/i.test(codeText) || DIRECTORY_MUTATION_API.test(codeText))
  );
}

/** A relative path written as one: ./x, a separator or a glob, or in code a file name. */
function looksLikePath(token: string, files: boolean): boolean {
  return (
    !/^[a-z][a-z0-9+.-]*:\/\//i.test(token) &&
    (/^\.\.?(?:[\\/]|$)|[*?[\\/]/.test(token) ||
      (files && /^[\w.:-]+\.[A-Za-z][\w-]*$/.test(token)))
  );
}

/** Pipelines between ;, && and newlines, with a for / while / until loop kept whole. */
function shellPipelines(text: string): string[] {
  const pipelines: string[] = [];
  let loop: string[] = [];
  let depth = 0;
  for (const segment of splitShellSourceSegments(text, true)) {
    const opens = SHELL_LOOP.test(segment);
    if (depth === 0 && !opens) {
      pipelines.push(segment);
      continue;
    }
    loop.push(segment);
    depth += (opens ? 1 : 0) - (/^done\b/.test(segment) ? 1 : 0);
    if (depth <= 0) {
      pipelines.push(loop.join('; '));
      loop = [];
      depth = 0;
    }
  }
  // A loop without done is not a shell loop (PowerShell's while closes with a brace): keep its parts apart.
  pipelines.push(...loop);
  return pipelines;
}

/**
 * Lines joined into the statements they continue: a line inside an open
 * bracket (a ForEach-Object or foreach block), after a trailing pipe, backtick
 * or backslash, or starting with a pipe belongs to the statement before it.
 */
function shellStatements(text: string): string[] {
  const statements: string[] = [];
  let open = 0;
  for (const line of text.split(/\r?\n/)) {
    const last = statements.at(-1);
    if (last !== undefined && (open > 0 || /[|\x60\\]\s*$/.test(last) || /^\s*\|/.test(line))) {
      statements[statements.length - 1] = `${last}\n${line}`;
    } else {
      statements.push(line);
    }
    open = Math.max(0, open + bracketBalance(line));
  }
  return statements;
}

/** Brackets a line opens, less those it closes, outside quoted strings. */
function bracketBalance(line: string): number {
  let balance = 0;
  for (const character of line.replace(/'[^']*'|"(?:[^"\x60]|\x60.)*"/g, '')) {
    if (character === '{' || character === '(') balance += 1;
    else if (character === '}' || character === ')') balance -= 1;
  }
  return balance;
}

const DIRECTORY_MUTATION_API =
  /\b(?:(?:rm|rmdir|rename|cp)Sync|fs(?:\.promises)?\.(?:rm|rmdir|rename|cp)\s*\(|(?<![.\w$])cp\s*\(|Deno\.(?:remove|rename)(?:Sync)?|rmtree|remove_tree|dircopy|rcopy|shutil\.(?:rmtree|move|copytree)|os\.(?:rename|renames|replace|rmdir|removedirs)|FileUtils\.(?:cp_r|copy_entry|rm|mv|move|remove)\w*|\.(?:DeleteFolder|MoveFolder|CopyFolder)|(?:IO\.Directory\]::(?:Delete|Move))|(?:Remove-Item|Move-Item|Rename-Item))\b/i;

/**
 * Whether program text names the directory itself or a protected part of it.
 * With directories, a protected part counts only when it is a directory (its
 * last segment has no extension) or a glob: naming one file says nothing about
 * where a command writes. With policyContainers, a sweep over a literal
 * directory that directly holds `permission.json` (`agents/` or `agents/<name>`)
 * counts too. Without joinedDirectory, building the directory itself from the
 * home directory (as tools do to find its config) does not count; a join that
 * reaches a protected part still does.
 * @internal Exported only for focused tests.
 */
export function namesProtectedPath(
  text: string,
  names: DirectoryNames,
  options: {
    readonly directories?: boolean;
    readonly joinedDirectory?: boolean;
    readonly policyContainers?: boolean;
    readonly powershell?: boolean;
  } = {},
): boolean {
  const paths = WINDOWS_ROOTED.test(names.root) ? path.win32 : path;
  return extractProtectedReferences(
    text,
    names,
    options.powershell !== undefined ? { powershell: options.powershell } : undefined,
  ).some((reference) => referenceReachesProtectedPath({ text, names, paths, reference, options }));
}

function referenceReachesProtectedPath(input: {
  readonly text: string;
  readonly names: DirectoryNames;
  readonly paths: typeof path.posix | typeof path.win32;
  readonly reference: { readonly segments: readonly string[]; readonly joined: boolean };
  readonly options: {
    readonly directories?: boolean;
    readonly joinedDirectory?: boolean;
    readonly policyContainers?: boolean;
  };
}): boolean {
  const { text, names, paths, reference, options } = input;
  if (reference.segments.length === 0) {
    return !reference.joined || options.joinedDirectory !== false;
  }
  if (options.directories && isPlainFileSegment(reference.segments.at(-1) ?? '')) return false;
  const target = paths.join(names.root, ...reference.segments);
  if (names.protects(names.root, target)) return true;
  if (!directoryHoldsProtectedPolicy(names.root, target, names.protects)) return false;
  return options.directories
    ? options.policyContainers === true
    : policyContainerMutatedInCode(text);
}

interface ExtractedCodeBody {
  readonly text: string;
  readonly posixShell: boolean;
}

/** The command with interpreter-fed code cut out, and that code, wrappers in wrappers included. */
function splitCodeBodies(command: string): { outer: string; bodies: string[] } {
  const first = cutCodeBodies(command, process.platform !== 'win32');
  const all = first.entries.map((entry) => entry.text);
  let level = first.entries;
  for (let depth = 0; depth < 2 && level.length > 0; depth += 1) {
    level = level.flatMap((entry) => cutCodeBodies(entry.text, entry.posixShell).entries);
    all.push(...level.map((entry) => entry.text));
  }
  return { outer: first.outer, bodies: all };
}

function cutCodeBodies(
  command: string,
  posixShellOuter: boolean,
): { outer: string; entries: ExtractedCodeBody[] } {
  const entries: ExtractedCodeBody[] = [];
  let outer = foldUnquotedShellLineContinuations(command);
  for (const pattern of CODE_BODIES) {
    outer = outer.replace(pattern, (...groups: unknown[]) => {
      entries.push(...extractMatchedCodeBodies(groups, posixShellOuter));
      return ' ';
    });
  }
  return { outer, entries };
}

function extractMatchedCodeBodies(
  groups: readonly unknown[],
  posixShellOuter: boolean,
): ExtractedCodeBody[] {
  const fullMatch = typeof groups[0] === 'string' ? groups[0] : '';
  const matchIndex = typeof groups.at(-2) === 'number' ? (groups.at(-2) as number) : 0;
  const source = typeof groups.at(-1) === 'string' ? (groups.at(-1) as string) : '';
  const captures = groups
    .slice(1, -2)
    .filter((value): value is string => typeof value === 'string');
  const quote = captures[0] ?? '';
  const rawBody = captures.at(-1) ?? '';
  const prefix = source.slice(Math.max(0, matchIndex - 32), matchIndex).trim();
  const childPosixShell = /\b(?:ba|z)?sh$/i.test(prefix);
  if (
    shouldUnescapePosixDoubleQuotedBody(
      fullMatch,
      quote,
      rawBody,
      posixShellOuter || childPosixShell,
    )
  ) {
    return [{ text: unescapePosixDoubleQuotes(rawBody), posixShell: childPosixShell }];
  }
  return [{ text: rawBody, posixShell: childPosixShell }];
}

function shouldUnescapePosixDoubleQuotedBody(
  fullMatch: string,
  quote: string,
  rawBody: string,
  isPosixShell: boolean,
): boolean {
  if (!isPosixShell || !rawBody.includes('\\')) return false;
  return quote === '"' || (quote === '' && fullMatch.startsWith('<<'));
}

function unescapePosixDoubleQuotes(raw: string): string {
  return raw.replace(/\\([$"`\\\n]|\r\n)/g, (_whole, ch: string) =>
    ch === '\n' || ch === '\r\n' ? '' : ch,
  );
}

function foldUnquotedShellLineContinuations(command: string): string {
  if (!command.includes('\\\n') && !command.includes('\\\r\n')) return command;
  return command.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\\(?:\r?\n)/g, (token) =>
    token.startsWith('\\') ? ' ' : token,
  );
}

/** The text of each local script an interpreter in these commands runs (the first one each names). */
async function executedScriptTexts(
  commands: readonly string[],
  bases: readonly string[],
  home: string,
): Promise<{ readonly text: string; readonly file: string }[]> {
  const texts: { text: string; file: string }[] = [];
  const named = [...new Set(commands.flatMap(executedScripts))];
  for (const raw of named.slice(0, MAX_SCRIPT_FILES)) {
    const expanded = /^~[\\/]/.test(raw) ? path.join(home, raw.slice(2)) : raw;
    const candidates = path.isAbsolute(expanded)
      ? [expanded]
      : bases.map((base) => path.resolve(base, expanded));
    for (const candidate of candidates) {
      const text = await readScript(candidate);
      if (text === undefined) continue;
      texts.push({ text: withoutComments(text, candidate), file: candidate });
      break;
    }
  }
  return texts;
}

/** Script paths a segment runs: the first script argument after an interpreter, or the program itself. */
function executedScripts(command: string): string[] {
  const scripts: string[] = [];
  for (const segment of splitCommand(command)) {
    const tokens = [...segment.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map(
      (match) => match[1] ?? match[2] ?? match[3] ?? '',
    );
    let interpreter = false;
    for (const [index, token] of tokens.entries()) {
      const program = programName(token);
      if (
        SCRIPT_EXTENSION.test(token) &&
        !isWholeCommand(token) &&
        (interpreter || index === 0 || /^[&.]$/.test(tokens[index - 1] ?? ''))
      ) {
        scripts.push(token);
        break;
      }
      if (INTERPRETERS.has(program)) interpreter = true;
    }
  }
  return scripts;
}

/** A quoted command such as "python3 restore.py", which a wrapper runs, is not a script path. */
function isWholeCommand(token: string): boolean {
  const [first, ...rest] = token.trim().split(/\s+/);
  return rest.length > 0 && INTERPRETERS.has(programName(first ?? ''));
}

/** A program as INTERPRETERS lists it: no directory, .exe or version suffix (python3.12 is python). */
function programName(token: string): string {
  return path
    .basename(token.replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.exe$/, '')
    .replace(/(?<=[a-z])\d+(?:\.\d+)*$/, '');
}

/**
 * Quoted strings first, so comment markers inside one (glob patterns often
 * hold them) are kept, then the comment forms a language may use.
 */
const STRING_OR_COMMENT =
  /(?<string>'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\x60(?:\\.|[^\x60\\])*\x60)|(?<block>\/\*[\s\S]*?\*\/)|(?<powershell><#[\s\S]*?#>)|(?<slashes>\/\/[^\n]*)|(?<=^|[ \t])(?<hash>#[^\n]*)/gm;
/** Languages with block and double-slash comments, where # is not a comment. */
const C_STYLE = /\.(?:[cm]?js|[cm]?ts|jse|php)$/i;

/**
 * Comments say where a tool looks, not what it does: drop the comments the
 * script's language has, outside quoted strings. JavaScript's # is a private
 * field, Python's // divides and PowerShell's // is plain text.
 */
function withoutComments(text: string, file: string): string {
  const cStyle = C_STYLE.test(file);
  const hash = !/\.(?:[cm]?js|[cm]?ts|jse)$/i.test(file);
  const powershell = /\.psm?1$/i.test(file);
  return text.replace(STRING_OR_COMMENT, (match, ...rest: unknown[]) => {
    const groups = rest.at(-1) as Record<string, string | undefined>;
    if (groups.block !== undefined) return cStyle ? ' ' : match;
    if (groups.slashes !== undefined) return cStyle ? '' : match;
    if (groups.powershell !== undefined) return powershell ? ' ' : match;
    if (groups.hash !== undefined) return hash ? '' : match;
    return match;
  });
}

async function readScript(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_SCRIPT_BYTES) return undefined;
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}
