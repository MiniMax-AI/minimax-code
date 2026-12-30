import type { PluginHookDiagnostic } from '@mavis/plugin-hooks';

import type { PluginReaderDiagnostic } from '../types.js';

export function projectPluginHookDiagnostics(
  diagnostics: readonly PluginHookDiagnostic[],
): PluginReaderDiagnostic[] {
  return diagnostics.map((diagnostic) => ({
    code: diagnostic.code,
    capability: diagnostic.code === 'HOOK_MODULES_INVALID' ? 'EXTENSION' : 'HOOK',
    name: diagnostic.event ?? diagnostic.sourcePath,
    ...(diagnostic.fix ? { fix: diagnostic.fix } : {}),
  }));
}
