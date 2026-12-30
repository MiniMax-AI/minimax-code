import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { ISLAND_LIMITS, SURFACE_RUNTIME_VERSION } from '@mavis/shared/plugin-extension';
import type { Plugin } from 'esbuild';

import { createExtensionDiagnostic, type ExtensionDiagnostic } from '../../sdk/diagnostics.js';
import { EXTENSION_SDK_SPECIFIERS, EXTENSION_TESTING_SPECIFIER } from '../../contracts.js';
import type { CompiledSurfaceBundle } from '../../contracts.js';
import {
  EXTENSION_SOURCE_OPTIONS,
  forbidden,
  isBuildFailure,
  resolveInPackage,
  sourceLoader,
  toDiagnostic,
} from '../compile.js';
import { loadEsbuild } from '../esbuild-binary.js';
import { loadTypeScript } from '../syntax.js';
import type { TypeScript } from '../syntax.js';
import { checkSurfaceSource, relativeInside } from './scan.js';
import { surfaceRuntime, SURFACE_BRIDGES, SURFACE_RUNTIME_GLOBAL } from './runtime.js';

/**
 * The surface bundle (Island design §5.2): one `mcode:surface-runtime` and, per surface entry, a
 * factory that evaluates the entry's own esbuild IIFE (its own copy of every module it imports)
 * each time it is called. A shared module table would let an entry whose module (or a helper it
 * shares) threw at load answer half-initialised exports on the next call; separate factories
 * evaluate from scratch and share no module state.
 *
 * The script ends by booting itself from `globalThis.__MCODE_SURFACE_BOOT__`
 * (`{ host: { send }, limits, registerDriver? }`): it creates the driver, hands it to
 * `registerDriver` when given and leaves it on `globalThis.__MCODE_SURFACE_DRIVER__`, so the Desktop
 * sandbox frame and the `/testing` VM run the same text the same way.
 */

const [SDK_ROOT] = EXTENSION_SDK_SPECIFIERS;
const BRIDGE_NAMESPACE = 'mcode-surface-sdk';
const ENTRY_GLOBAL = '__mcodeEntry';

/**
 * The last statements of every bundle: `loaders` is the entry table, `__rt` the runtime.
 * @internal Exported for the bundle test, which swaps it to reach the factories directly.
 */
export const SURFACE_BOOT_TAIL = `const boot = globalThis.__MCODE_SURFACE_BOOT__;
const driver = ${SURFACE_RUNTIME_GLOBAL}.createSurfaceDriver(boot.host, boot.limits, loaders);
if (typeof boot.registerDriver === 'function') boot.registerDriver(driver);
globalThis.__MCODE_SURFACE_DRIVER__ = driver;`;

interface SurfaceBundleLimits {
  readonly maxSourceFileBytes: number;
  readonly maxBundleBytes: number;
}

export type SurfaceBundleResult =
  | { readonly ok: true; readonly bundle: CompiledSurfaceBundle }
  | { readonly ok: false; readonly diagnostics: readonly ExtensionDiagnostic[] };

interface SurfaceBundleInput {
  readonly root: string;
  /** Plugin-root relative surface entries (`CompileResult.modulePaths`). */
  readonly modulePaths: readonly string[];
  /** @internal Test seam; production uses `ISLAND_LIMITS`. */
  readonly limits?: SurfaceBundleLimits;
}

export async function compileSurfaceBundle(
  input: SurfaceBundleInput,
): Promise<SurfaceBundleResult> {
  const limits = input.limits ?? ISLAND_LIMITS;
  const loaded = loadEsbuild();
  if (!loaded.ok) {
    return failed([
      createExtensionDiagnostic('EXTENSION_COMPILE_FAILED', { detail: loaded.detail }),
    ]);
  }
  const { esbuild } = loaded;
  const root = await realpath(input.root);
  const modulePaths = [...new Set(input.modulePaths)].sort();
  const state: SurfaceState = {
    root,
    limits,
    typescript: await loadTypeScript(),
    sizes: new Map(),
    entryPaths: new Set(modulePaths),
    diagnostics: [],
  };
  const entries: string[] = [];
  try {
    for (const modulePath of modulePaths) {
      const entry = path.join(root, ...modulePath.split('/'));
      const result = await esbuild.build({
        ...EXTENSION_SOURCE_OPTIONS,
        format: 'iife',
        globalName: ENTRY_GLOBAL,
        absWorkingDir: root,
        entryPoints: [entry],
        plugins: [surfaceGuard(state)],
      });
      const code = result.outputFiles[0]?.text;
      if (code === undefined) {
        return failed([
          createExtensionDiagnostic('EXTENSION_COMPILE_FAILED', { detail: 'no output produced' }),
        ]);
      }
      entries.push(`${JSON.stringify(modulePath)}: () => {\n${code}\nreturn ${ENTRY_GLOBAL};\n}`);
    }
  } catch (error) {
    if (!isBuildFailure(error)) throw error;
    // A surface check explains what esbuild then failed on (a top-level `await` in an IIFE, say).
    return failed(
      state.diagnostics.length > 0 ? state.diagnostics : error.errors.map(toDiagnostic),
    );
  }
  if (state.diagnostics.length > 0) return failed(state.diagnostics);
  const total = [...state.sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
  const code = [
    '(() => {',
    '"use strict";',
    await surfaceRuntime(),
    `const loaders = Object.assign(Object.create(null), {\n${entries.join(',\n')}\n});`,
    SURFACE_BOOT_TAIL,
    '})();',
    '',
  ].join('\n');
  const bytes = Math.max(total, Buffer.byteLength(code, 'utf8'));
  if (bytes > limits.maxBundleBytes) {
    return failed([
      createExtensionDiagnostic('EXTENSION_ISLAND_BUNDLE_TOO_LARGE', {
        detail: `${bytes} bytes`,
      }),
    ]);
  }
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        code,
        modulePaths,
        runtime: SURFACE_RUNTIME_VERSION,
        limits: ISLAND_LIMITS,
      }),
    )
    .digest('hex');
  return { ok: true, bundle: { hash: `sha256-${hash}`, modulePaths, code } };
}

interface SurfaceState {
  readonly root: string;
  readonly limits: SurfaceBundleLimits;
  readonly typescript: TypeScript;
  readonly entryPaths: ReadonlySet<string>;
  /** UTF-8 bytes of every surface source file read, once per file. */
  readonly sizes: Map<string, number>;
  readonly diagnostics: ExtensionDiagnostic[];
}

/**
 * Resolves a surface's imports like the hooks' (package-relative only), serves `/ui` and the JSX
 * runtimes as bridges onto the runtime, refuses the SDK root and `/testing`, and checks every
 * script it loads. JSON imports count toward the same source byte limits.
 */
function surfaceGuard(state: SurfaceState): Plugin {
  return {
    name: 'extension-surface-guard',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === 'entry-point' || args.namespace === BRIDGE_NAMESPACE) return undefined;
        if (args.pluginData !== undefined) return undefined;
        if (Object.hasOwn(SURFACE_BRIDGES, args.path))
          return { path: args.path, namespace: BRIDGE_NAMESPACE };
        if (args.path === SDK_ROOT || args.path === EXTENSION_TESTING_SPECIFIER) {
          return forbidden(
            `${args.path} is not available in a surface`,
            'EXTENSION_ISLAND_FORBIDDEN_IMPORT',
          );
        }
        return resolveInPackage(build, state.root, args);
      });
      build.onLoad({ filter: /.*/, namespace: BRIDGE_NAMESPACE }, (args) => ({
        contents: `export const { ${(SURFACE_BRIDGES[args.path] ?? []).join(', ')} } = ${SURFACE_RUNTIME_GLOBAL};`,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'file' }, async (args) => {
        const file = relativeInside(state.root, args.path) ?? args.path;
        const bytes = await readFile(args.path);
        const firstVisit = !state.sizes.has(file);
        if (firstVisit) state.sizes.set(file, bytes.byteLength);
        if (bytes.byteLength > state.limits.maxSourceFileBytes) {
          if (firstVisit) {
            state.diagnostics.push(
              createExtensionDiagnostic('EXTENSION_ISLAND_FILE_TOO_LARGE', {
                file,
                detail: `${bytes.byteLength} bytes`,
              }),
            );
          }
          return { contents: '', loader: 'js' };
        }
        const total = [...state.sizes.values()].reduce((sum, size) => sum + size, 0);
        if (total > state.limits.maxBundleBytes) {
          state.diagnostics.push(
            createExtensionDiagnostic('EXTENSION_ISLAND_BUNDLE_TOO_LARGE', {
              file,
              detail: `${total} bytes of surface sources`,
            }),
          );
          return { contents: '', loader: 'js' };
        }
        const text = bytes.toString('utf8');
        if (firstVisit && !args.path.endsWith('.json')) {
          state.diagnostics.push(
            ...checkSurfaceSource({
              typescript: state.typescript,
              file,
              text,
              entry: state.entryPaths.has(file),
            }),
          );
        }
        return { contents: text, loader: sourceLoader(args.path) };
      });
    },
  };
}

function failed(diagnostics: readonly ExtensionDiagnostic[]): SurfaceBundleResult {
  return { ok: false, diagnostics };
}
