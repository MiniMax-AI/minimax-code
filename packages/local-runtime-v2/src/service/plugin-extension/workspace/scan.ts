import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type ts from 'typescript';

import { commandNameKey, ELEMENT_CATALOG } from '@mavis/shared/plugin-extension';
import type { SiteTable } from '@mavis/shared/plugin-extension';

import { createExtensionDiagnostic, type ExtensionDiagnostic } from '../sdk/diagnostics.js';
import type {
  ExtensionScan,
  ScannedCall,
  ScannedCommand,
  ScannedStateField,
} from '../contracts.js';
import type { StateLimits } from '../sdk/prompt-suggestion.js';
import { isRelativeSpecifier } from './compile.js';
import { analyzeCtxUsage } from './scan/ctx-usage.js';
import type { CtxUsageInput, RecordedCall, RecordedCommand } from './scan/ctx-usage.js';
import { analyzeRegistration, unregisteredCommandHooks } from './scan/registration.js';
import type { Registration } from './scan/registration.js';
import { StateCollector } from './scan/state.js';
import { diagnosticAt, findJsxPragmaDiagnostics, loadTypeScript, parseSource } from './syntax.js';
import type { TypeScript } from './syntax.js';

const CALLBACK_PROPS: ReadonlySet<string> = new Set(
  Object.values(ELEMENT_CATALOG).flatMap((spec) => spec.callbacks),
);

export interface ScanInput {
  readonly root: string;
  /** Root-relative entry module. */
  readonly entry: string;
  /** Root-relative modules bundled into the artifact; must include `entry`. */
  readonly files: readonly string[];
  /** Modules searched for `defineState`; defaults to `files`. State is package-wide. */
  readonly stateFiles?: readonly string[];
  readonly siteTable: SiteTable;
  /** @internal Test seam; production uses `STATE_LIMITS`. */
  readonly stateLimits?: Partial<StateLimits>;
}

/**
 * preview ② syntax-level scan (three.md §2.2): entries, `hooks:`, `calls:`, slash commands and
 * `state:` from the source, without a type checker and without running plugin code.
 */
export async function scanExtensionSources(input: ScanInput): Promise<ExtensionScan> {
  const typescript = await loadTypeScript();
  const sources = new Map<string, ts.SourceFile>();
  const parse = async (file: string) => {
    const cached = sources.get(file);
    if (cached) return cached;
    const sourceFile = parseSource(typescript, file, await readSource(input.root, file));
    sources.set(file, sourceFile);
    return sourceFile;
  };

  const entrySource = await parse(input.entry);
  const registration = analyzeRegistration(typescript, entrySource, input.siteTable);
  const diagnostics: ExtensionDiagnostic[] = [...registration.diagnostics];
  const calls: RecordedCall[] = [];
  const registered: RecordedCommand[] = [];
  for (const file of input.files) {
    const sourceFile = await parse(file);
    const usage = analyzeCtxUsage(
      usageInput(typescript, sourceFile, file === input.entry, registration),
    );
    calls.push(...usage.calls);
    registered.push(...usage.commands);
    diagnostics.push(...usage.diagnostics);
  }
  const state = await collectScannedState({
    t: typescript,
    input,
    entrySource,
    usesCtxState: calls.some((call) => call.domain === 'state'),
    parse,
  });
  const commands = summarizeCommands(registered);
  diagnostics.push(
    ...state.diagnostics,
    ...shadowingWarnings(registration),
    ...unregisteredCommandHooks(registration, commands),
  );
  return {
    entries: registration.entries,
    bindings: registration.bindings,
    hooks: registration.hooks,
    calls: summarizeCalls(calls),
    commands,
    state: state.fields,
    diagnostics: sortDiagnostics(diagnostics),
  };
}

/** Rejects `@jsx*` pragmas that would override the host JSX settings. */
export async function scanJsxPragmas(
  root: string,
  files: readonly string[],
): Promise<ExtensionDiagnostic[]> {
  const typescript = await loadTypeScript();
  const diagnostics: ExtensionDiagnostic[] = [];
  for (const file of files) {
    const sourceFile = parseSource(typescript, file, await readSource(root, file));
    diagnostics.push(...findJsxPragmaDiagnostics(typescript, sourceFile));
  }
  return sortDiagnostics(diagnostics);
}

export function sortDiagnostics(
  diagnostics: readonly ExtensionDiagnostic[],
): ExtensionDiagnostic[] {
  return [...diagnostics].sort(
    (left, right) =>
      (left.file ?? '').localeCompare(right.file ?? '') ||
      (left.line ?? 0) - (right.line ?? 0) ||
      (left.column ?? 0) - (right.column ?? 0),
  );
}

async function readSource(root: string, file: string): Promise<string> {
  return readFile(path.join(root, ...file.split('/')), 'utf8');
}

function usageInput(
  typescript: TypeScript,
  sourceFile: ts.SourceFile,
  isEntry: boolean,
  registration: Registration,
): CtxUsageInput {
  const base = { typescript, sourceFile, callbackProps: CALLBACK_PROPS };
  if (!isEntry) return base;
  return {
    ...base,
    hooks: registration.hookRoles,
    acceptedOnCallees: registration.acceptedOnCallees,
    ...(registration.register ? { register: registration.register } : {}),
  };
}

/** A layered render hook that never references `next` hides inner layers and the host default. */
function shadowingWarnings(registration: Registration): ExtensionDiagnostic[] {
  return [...registration.hookRoles.values()]
    .filter((role) => role.layered && !role.nextUsed)
    .map((role) =>
      diagnosticAt('EXTENSION_SHADOWING', role.sourceFile, role.node, 'hook never calls `next`'),
    );
}

/** `calls:` lists `mcp.call` per server; the tool is kept only when every call names it. */
function summarizeCalls(calls: readonly RecordedCall[]): ScannedCall[] {
  const serverWide = new Set(
    calls
      .filter((call) => call.server !== undefined && call.tool === undefined)
      .map((call) => call.server),
  );
  const byLabel = new Map<string, ScannedCall>();
  for (const call of calls) {
    const scanned = toScannedCall(call, serverWide);
    byLabel.set(scanned.label, scanned);
  }
  return [...byLabel.values()].sort((left, right) => left.label.localeCompare(right.label));
}

function toScannedCall(call: RecordedCall, serverWide: ReadonlySet<string | undefined>) {
  const name = `${call.domain}.${call.method}`;
  if (call.server === undefined) return { domain: call.domain, method: call.method, label: name };
  const tool = serverWide.has(call.server) ? undefined : call.tool;
  return {
    domain: call.domain,
    method: call.method,
    server: call.server,
    ...(tool === undefined ? {} : { tool }),
    label: tool === undefined ? `${name}(${call.server})` : `${name}(${call.server}, ${tool})`,
  };
}

/** One line per command, by its key, in the order first registered; the first one describes it. */
function summarizeCommands(registered: readonly RecordedCommand[]): ScannedCommand[] {
  const byKey = new Map<string, ScannedCommand>();
  for (const command of registered) {
    const key = commandNameKey(command.name);
    if (byKey.has(key)) continue;
    const hint = command.argumentHint === undefined ? '' : ` ${command.argumentHint}`;
    byKey.set(key, { ...command, label: `/${command.name}${hint}` });
  }
  return [...byKey.values()];
}

const FILE_SUFFIXES = ['', '.tsx', '.ts', '.jsx', '.js', '.mts', '.cts', '.mjs', '.cjs'] as const;

const INDEX_FILES = [
  'index.tsx',
  'index.ts',
  'index.jsx',
  'index.js',
  'index.mts',
  'index.cts',
  'index.mjs',
  'index.cjs',
] as const;

const DIRECTORY_SPECIFIER = /(?:^|\/)\.\.?\/?$|\/$/u;

interface StateScanContext {
  readonly t: TypeScript;
  readonly parse: (file: string) => Promise<ts.SourceFile>;
  readonly availableFiles: ReadonlySet<string>;
  readonly visited: Set<string>;
}

async function collectFromFiles(
  t: TypeScript,
  files: Iterable<string>,
  parse: (file: string) => Promise<ts.SourceFile>,
  limits?: Partial<StateLimits>,
): Promise<StateCollector> {
  const collector = new StateCollector(t, limits);
  for (const file of files) collector.collect(await parse(file));
  return collector;
}

function missingStateExportDiagnostic(entrySource: ts.SourceFile): ExtensionDiagnostic {
  return createExtensionDiagnostic('EXTENSION_STATE_SHAPE_INVALID', {
    file: entrySource.fileName,
    line: 1,
    column: 1,
    detail: 'entry module must re-export `state` when `defineState` is used',
  });
}

function unexportedStateResult(
  collector: StateCollector,
  entrySource: ts.SourceFile,
):
  | {
      readonly fields: readonly ScannedStateField[];
      readonly diagnostics: readonly ExtensionDiagnostic[];
    }
  | undefined {
  if (collector.diagnostics.length > 0) return { fields: [], diagnostics: collector.diagnostics };
  if (collector.fields.length > 0) {
    return { fields: [], diagnostics: [missingStateExportDiagnostic(entrySource)] };
  }
  return undefined;
}

async function collectScannedState(options: {
  readonly t: TypeScript;
  readonly input: ScanInput;
  readonly entrySource: ts.SourceFile;
  readonly usesCtxState: boolean;
  readonly parse: (file: string) => Promise<ts.SourceFile>;
}): Promise<{
  readonly fields: readonly ScannedStateField[];
  readonly diagnostics: readonly ExtensionDiagnostic[];
}> {
  const { t, input, entrySource, usesCtxState, parse } = options;
  const bundledFiles = new Set(input.files);
  const availableFiles = new Set([...bundledFiles, ...(input.stateFiles ?? [])]);
  const extraFiles = [...availableFiles].filter((file) => !bundledFiles.has(file));
  const exported = await exportsState(
    { t, parse, availableFiles, visited: new Set() },
    input.entry,
  );
  const bundled = await collectFromFiles(t, bundledFiles, parse, input.stateLimits);
  if (exported) {
    const hasBundledState = bundled.fields.length > 0 || bundled.diagnostics.length > 0;
    return hasBundledState || extraFiles.length === 0
      ? bundled
      : collectFromFiles(t, extraFiles, parse, input.stateLimits);
  }
  const bundledError = unexportedStateResult(bundled, entrySource);
  if (bundledError) return bundledError;
  if (!usesCtxState || extraFiles.length === 0) return { fields: [], diagnostics: [] };
  const extra = await collectFromFiles(t, extraFiles, parse, input.stateLimits);
  return unexportedStateResult(extra, entrySource) ?? { fields: [], diagnostics: [] };
}

/** Whether `file` exports a value named `state` (directly, via named re-export, or resolved `export *`). */
async function exportsState(ctx: StateScanContext, file: string): Promise<boolean> {
  if (ctx.visited.has(file)) return false;
  ctx.visited.add(file);
  const sourceFile = await ctx.parse(file);
  for (const statement of sourceFile.statements) {
    if (statementDirectlyExportsState(ctx.t, statement)) return true;
    const wildcard = wildcardExportTarget(ctx.t, statement);
    const nextFile =
      wildcard === undefined
        ? undefined
        : resolveRelativeModule(file, wildcard, ctx.availableFiles);
    if (nextFile !== undefined && (await exportsState(ctx, nextFile))) return true;
  }
  return false;
}

function wildcardExportTarget(t: TypeScript, statement: ts.Statement): string | undefined {
  if (!t.isExportDeclaration(statement) || statement.isTypeOnly || statement.exportClause) {
    return undefined;
  }
  const spec = statement.moduleSpecifier;
  return spec && t.isStringLiteral(spec) ? spec.text : undefined;
}

function resolveDirectoryIndex(
  dirBase: string,
  availableFiles: ReadonlySet<string>,
): string | undefined {
  for (const indexFile of INDEX_FILES) {
    const candidate = dirBase === '.' ? indexFile : `${dirBase}/${indexFile}`;
    if (availableFiles.has(candidate)) return candidate;
  }
  return undefined;
}

function resolveFileOrDirectory(
  stem: string,
  availableFiles: ReadonlySet<string>,
): string | undefined {
  for (const suffix of FILE_SUFFIXES) {
    const candidate = `${stem}${suffix}`;
    if (availableFiles.has(candidate)) return candidate;
  }
  return resolveDirectoryIndex(stem, availableFiles);
}

function resolveRelativeModule(
  currentFile: string,
  specifier: string,
  availableFiles: ReadonlySet<string>,
): string | undefined {
  if (!isRelativeSpecifier(specifier)) return undefined;
  const dir = path.posix.dirname(currentFile);
  const base = path.posix.normalize(dir === '.' ? specifier : path.posix.join(dir, specifier));
  if (base === '..' || base.startsWith('../')) return undefined;
  if (DIRECTORY_SPECIFIER.test(specifier)) return resolveDirectoryIndex(base, availableFiles);
  const stripped = base.replace(/\.(?:[cm]?js|jsx)$/u, '');
  const stems = stripped === base ? [base] : [base, stripped];
  for (const stem of stems) {
    const found = resolveFileOrDirectory(stem, availableFiles);
    if (found !== undefined) return found;
  }
  return undefined;
}

function statementDirectlyExportsState(t: TypeScript, statement: ts.Statement): boolean {
  if (t.isExportDeclaration(statement)) {
    if (statement.isTypeOnly || !statement.exportClause) return false;
    const clause = statement.exportClause;
    if (t.isNamespaceExport(clause)) return clause.name.text === 'state';
    return clause.elements.some((element) => !element.isTypeOnly && element.name.text === 'state');
  }
  if (!hasExportModifier(t, statement)) return false;
  if (t.isVariableStatement(statement)) {
    return statement.declarationList.declarations.some((declaration) =>
      bindsIdentifier(t, declaration.name, 'state'),
    );
  }
  if (t.isFunctionDeclaration(statement)) return statement.name?.text === 'state';
  return false;
}

function hasExportModifier(t: TypeScript, node: ts.Node): boolean {
  if (!t.canHaveModifiers(node)) return false;
  return t.getModifiers(node)?.some((item) => item.kind === t.SyntaxKind.ExportKeyword) ?? false;
}

function bindsIdentifier(t: TypeScript, name: ts.BindingName, target: string): boolean {
  if (t.isIdentifier(name)) return name.text === target;
  return name.elements.some(
    (element) => t.isBindingElement(element) && bindsIdentifier(t, element.name, target),
  );
}
