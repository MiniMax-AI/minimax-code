import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { ISLAND_INNER_ELEMENTS } from '@mavis/shared/plugin-extension';

import { EXTENSION_SDK_SPECIFIERS } from '../../contracts.js';
import { EXTENSION_SOURCE_OPTIONS } from '../compile.js';
import { loadEsbuild } from '../esbuild-binary.js';

const [, SDK_UI, SDK_JSX_RUNTIME, SDK_JSX_DEV_RUNTIME] = EXTENSION_SDK_SPECIFIERS;
const SHARED_NAMESPACE = 'mcode-shared';
export const SURFACE_RUNTIME_GLOBAL = '__rt';
export const SURFACE_BRIDGES: Readonly<Record<string, readonly string[]>> = {
  [SDK_UI]: [...ISLAND_INNER_ELEMENTS, 'Icon', 'ICON_NAMES', 'createPortal'],
  [SDK_JSX_RUNTIME]: ['jsx', 'jsxs', 'Fragment'],
  [SDK_JSX_DEV_RUNTIME]: ['jsx', 'jsxs', 'Fragment', 'jsxDEV'],
};
const RUNTIME_EXPORTS = ['createSurfaceDriver', ...new Set(Object.values(SURFACE_BRIDGES).flat())];

let runtime: Promise<string> | undefined;

/** Build once from the shared package. Node's fs can read the files inside an Electron archive. */
export async function surfaceRuntime(): Promise<string> {
  runtime ??= buildSurfaceRuntime();
  try {
    return await runtime;
  } catch (error) {
    runtime = undefined;
    throw error;
  }
}

async function buildSurfaceRuntime(): Promise<string> {
  const loaded = loadEsbuild();
  if (!loaded.ok) throw new Error(loaded.detail);
  const shared = path.dirname(
    createRequire(import.meta.url).resolve('@mavis/shared/plugin-extension'),
  );
  const result = await loaded.esbuild.build({
    ...EXTENSION_SOURCE_OPTIONS,
    format: 'iife',
    globalName: SURFACE_RUNTIME_GLOBAL,
    stdin: {
      contents: `export { ${RUNTIME_EXPORTS.join(', ')} } from './surface-runtime.js';`,
      resolveDir: shared,
      sourcefile: 'mcode:surface-runtime',
      loader: 'js',
    },
    plugins: [
      {
        name: 'mcode-shared-files',
        setup(build) {
          build.onResolve({ filter: /^\.\.?\// }, (args) => ({
            path: path.resolve(args.resolveDir, args.path),
            namespace: SHARED_NAMESPACE,
          }));
          build.onResolve({ filter: /.*/ }, (args) => ({
            errors: [{ text: `mcode:surface-runtime imports ${args.path}` }],
          }));
          build.onLoad({ filter: /.*/, namespace: SHARED_NAMESPACE }, async (args) => ({
            contents: await readFile(args.path, 'utf8'),
            loader: 'js',
            resolveDir: path.dirname(args.path),
          }));
        },
      },
    ],
  });
  const code = result.outputFiles[0]?.text;
  if (code === undefined) throw new Error('mcode:surface-runtime produced no output');
  return code;
}
