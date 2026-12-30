import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { ISLAND_LIMITS, SURFACE_RUNTIME_VERSION } from '@mavis/shared/plugin-extension';
import type {
  BuildOptions,
  Loader,
  Message,
  OnResolveArgs,
  OnResolveResult,
  Plugin,
  PluginBuild,
} from 'esbuild';

import {
  createExtensionDiagnostic,
  isExtensionErrorCode,
  type ExtensionDiagnostic,
} from '../sdk/diagnostics.js';

import {
  EXTENSION_JSX_IMPORT_SOURCE,
  EXTENSION_SDK_SPECIFIERS,
  EXTENSION_TESTING_SPECIFIER,
} from '../contracts.js';
import type { CompiledExtension } from '../contracts.js';
import { isDigestExcludedPath } from './candidate.js';
import { loadEsbuild } from './esbuild-binary.js';
import { relativeInside, rewriteIslandModules } from './island/scan.js';
import { loadTypeScript } from './syntax.js';
import type { TypeScript } from './syntax.js';

const SDK_SPECIFIERS: ReadonlySet<string> = new Set(EXTENSION_SDK_SPECIFIERS);
const NESTED_RESOLVE = Symbol('extension-nested-resolve');
const OUTPUT_FILE = 'extension.cjs';
const COMPILE_BACKEND = 'esbuild-native';

/** The source language settings every extension build shares: hooks and surface modules alike. */
export const EXTENSION_SOURCE_OPTIONS = Object.freeze({
  bundle: true,
  write: false,
  platform: 'neutral',
  target: 'es2022',
  jsx: 'automatic',
  jsxDev: false,
  jsxImportSource: EXTENSION_JSX_IMPORT_SOURCE,
  tsconfigRaw: {
    compilerOptions: { jsx: 'react-jsx', jsxImportSource: EXTENSION_JSX_IMPORT_SOURCE },
  },
  // vm.Script runs without importModuleDynamically; external dynamic imports become require().
  supported: { 'dynamic-import': false },
  legalComments: 'none',
  logLevel: 'silent',
} satisfies BuildOptions);

/**
 * Host-owned build options (one.md §5). The plugin's own tsconfig is never read: `tsconfigRaw`
 * replaces it and every bare specifier is rejected before esbuild's resolver could apply `paths`.
 */
const EXTENSION_BUILD_OPTIONS = Object.freeze({
  ...EXTENSION_SOURCE_OPTIONS,
  format: 'cjs',
  charset: 'utf8',
  sourcemap: 'external',
  metafile: true,
} satisfies BuildOptions);

export type CompileResult =
  | {
      readonly ok: true;
      readonly compiled: CompiledExtension;
      /** Root-relative source files bundled into the output. */
      readonly inputs: readonly string[];
      /** Plugin-root paths of the surface modules the hooks' Islands name, sorted. */
      readonly modulePaths: readonly string[];
    }
  | { readonly ok: false; readonly diagnostics: readonly ExtensionDiagnostic[] };

export async function compileExtensionModule(input: {
  readonly root: string;
  readonly entry: string;
}): Promise<CompileResult> {
  return compile(input.root, input.entry, {});
}

/** Specifier the test realm serves for the package entry module (the module under test). */
export const MODULE_UNDER_TEST_SPECIFIER = 'mcode-test:module-under-test';

/**
 * Bundles one `*.test.tsx` with the same guard as the module, plus `/testing`. Imports of the
 * package entry become {@link MODULE_UNDER_TEST_SPECIFIER}: tests drive the validated artifact,
 * not a second copy of it.
 */
export async function compileExtensionTest(input: {
  readonly root: string;
  readonly file: string;
  readonly moduleEntry: string;
}): Promise<CompileResult> {
  const root = await realpath(input.root);
  return compile(input.root, input.file, {
    external: new Set([EXTENSION_TESTING_SPECIFIER]),
    redirect: {
      from: await realpath(path.join(root, ...input.moduleEntry.split('/'))),
      to: MODULE_UNDER_TEST_SPECIFIER,
    },
  });
}

interface GuardOptions {
  readonly external?: ReadonlySet<string>;
  readonly redirect?: { readonly from: string; readonly to: string };
}

async function compile(
  sourceRoot: string,
  entry: string,
  guard: GuardOptions,
): Promise<CompileResult> {
  const loaded = loadEsbuild();
  if (!loaded.ok) {
    return failure([
      createExtensionDiagnostic('EXTENSION_COMPILE_FAILED', { detail: loaded.detail }),
    ]);
  }
  const { esbuild, binaryPath } = loaded;
  const root = await realpath(sourceRoot);
  const islands = {
    typescript: await loadTypeScript(),
    modulePaths: new Set<string>(),
    diagnostics: [] as ExtensionDiagnostic[],
  };
  try {
    const result = await esbuild.build({
      ...EXTENSION_BUILD_OPTIONS,
      absWorkingDir: root,
      entryPoints: [path.join(root, ...entry.split('/'))],
      outfile: path.join(root, OUTPUT_FILE),
      plugins: [importGuard(root, guard), islandRewrite(root, islands)],
    });
    if (islands.diagnostics.length > 0) return failure(islands.diagnostics);
    const code = result.outputFiles.find((file) => file.path.endsWith(OUTPUT_FILE))?.text;
    const map = result.outputFiles.find((file) => file.path.endsWith(`${OUTPUT_FILE}.map`))?.text;
    if (code === undefined) {
      return failure([
        createExtensionDiagnostic('EXTENSION_COMPILE_FAILED', { detail: 'no output produced' }),
      ]);
    }
    return {
      ok: true,
      compiled: map === undefined ? { code } : { code, map },
      inputs: Object.keys(result.metafile.inputs).sort(),
      modulePaths: [...islands.modulePaths].sort(),
    };
  } catch (error) {
    if (isBuildFailure(error)) return failure(error.errors.map(toDiagnostic));
    // Anything else means the esbuild service itself could not run (missing or blocked binary).
    const reason = error instanceof Error ? error.message : String(error);
    return failure([
      createExtensionDiagnostic('EXTENSION_COMPILE_FAILED', {
        detail: `esbuild failed to run (binary: ${binaryPath ?? 'default'}): ${reason}`,
      }),
    ]);
  }
}

/** Identifies the compiler and its fixed options; a mismatch means cached output is stale. */
export async function extensionCompilerFingerprint(sdkVersion: string): Promise<string> {
  const loaded = loadEsbuild();
  const version = loaded.ok ? loaded.esbuild.version : 'unavailable';
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        backend: COMPILE_BACKEND,
        esbuild: version,
        options: EXTENSION_BUILD_OPTIONS,
        sdkVersion,
        surfaceRuntime: SURFACE_RUNTIME_VERSION,
        islandLimits: ISLAND_LIMITS,
      }),
    )
    .digest('hex');
  return `esbuild-${version}:${hash.slice(0, 16)}`;
}

function importGuard(root: string, guard: GuardOptions): Plugin {
  return {
    name: 'extension-import-guard',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData === NESTED_RESOLVE || args.kind === 'entry-point') return undefined;
        if (SDK_SPECIFIERS.has(args.path) || guard.external?.has(args.path)) {
          return { path: args.path, external: true };
        }
        const checked = await resolveInPackage(build, root, args);
        if (guard.redirect && 'path' in checked && checked.path === guard.redirect.from) {
          return { path: guard.redirect.to, external: true };
        }
        return checked;
      });
    },
  };
}

/**
 * A package-relative import, resolved by esbuild and checked against the package root realpath;
 * every other specifier is refused (`EXTENSION_IMPORT_FORBIDDEN`).
 */
export async function resolveInPackage(
  build: PluginBuild,
  root: string,
  args: OnResolveArgs,
): Promise<OnResolveResult> {
  const rejected = rejectSpecifier(root, args.path, args.resolveDir);
  if (rejected) return forbidden(rejected);
  const resolved = await build.resolve(args.path, {
    kind: args.kind,
    importer: args.importer,
    resolveDir: args.resolveDir,
    pluginData: NESTED_RESOLVE,
  });
  if (resolved.errors.length > 0) return { errors: resolved.errors };
  return checkResolved(root, args.path, resolved);
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** The esbuild loader of a source file by its suffix. */
export function sourceLoader(file: string): Loader {
  if (file.endsWith('.json')) return 'json';
  if (file.endsWith('.tsx')) return 'tsx';
  if (file.endsWith('.jsx')) return 'jsx';
  return /\.[cm]?ts$/u.test(file) ? 'ts' : 'js';
}

/**
 * Reads each hooks source file esbuild loads and rewrites its `<Island module>` literals to
 * plugin-root paths (`rewriteIslandModules`), collecting the surface modules they name.
 */
function islandRewrite(
  root: string,
  state: {
    readonly typescript: TypeScript;
    readonly modulePaths: Set<string>;
    readonly diagnostics: ExtensionDiagnostic[];
  },
): Plugin {
  return {
    name: 'extension-island-rewrite',
    setup(build) {
      build.onLoad({ filter: SOURCE_FILE, namespace: 'file' }, async (args) => {
        const file = relativeInside(root, args.path);
        if (file === undefined) return undefined;
        const text = await readFile(args.path, 'utf8');
        const rewrite = await rewriteIslandModules({
          typescript: state.typescript,
          root,
          file,
          text,
        });
        for (const modulePath of rewrite.modulePaths) state.modulePaths.add(modulePath);
        state.diagnostics.push(...rewrite.diagnostics);
        return { contents: rewrite.text, loader: sourceLoader(args.path) };
      });
    },
  };
}

/** Re-checks esbuild's answer against the package root realpath (directory index, `.js` → `.ts`). */
async function checkResolved(
  root: string,
  specifier: string,
  resolved: { readonly path: string; readonly external: boolean },
) {
  const real = resolved.external ? undefined : await realpathOrUndefined(resolved.path);
  if (real === undefined) return forbidden(`${specifier} is not a package file`);
  const rejected = rejectPath(root, specifier, real);
  return rejected ? forbidden(rejected) : { path: real };
}

/** Only package-relative specifiers may reach esbuild's resolver; returns why one is refused. */
function rejectSpecifier(root: string, specifier: string, resolveDir: string): string | undefined {
  if (!isRelativeSpecifier(specifier)) {
    return `${specifier} is not an SDK specifier or a package-relative path`;
  }
  return rejectPath(root, specifier, path.resolve(resolveDir, specifier));
}

function rejectPath(root: string, specifier: string, target: string): string | undefined {
  const relative = relativeInside(root, target);
  if (relative === undefined) return `${specifier} resolves outside the package`;
  if (isDigestExcludedPath(relative)) {
    return `${specifier} is a digest-excluded path; use \`import type\``;
  }
  return undefined;
}

async function realpathOrUndefined(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch {
    return undefined;
  }
}

export function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  );
}

export function forbidden(text: string, code = 'EXTENSION_IMPORT_FORBIDDEN') {
  return { errors: [{ text, detail: { code } }] };
}

/** An esbuild message as a diagnostic: the code a plugin tagged it with, else a compile failure. */
export function toDiagnostic(message: Message): ExtensionDiagnostic {
  const detail: unknown = message.detail;
  const tagged = detail && typeof detail === 'object' && 'code' in detail ? detail.code : undefined;
  const code = isExtensionErrorCode(tagged) ? tagged : 'EXTENSION_COMPILE_FAILED';
  const location = message.location;
  return createExtensionDiagnostic(code, {
    ...(location ? { file: location.file, line: location.line, column: location.column + 1 } : {}),
    detail: message.text,
  });
}

function failure(diagnostics: readonly ExtensionDiagnostic[]): CompileResult {
  return { ok: false, diagnostics };
}

export function isBuildFailure(error: unknown): error is { errors: Message[] } {
  return (
    error instanceof Error &&
    'errors' in error &&
    Array.isArray((error as { errors: unknown }).errors)
  );
}
