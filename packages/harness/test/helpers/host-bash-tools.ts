import type { RuntimeTool } from '@mavis/agent-core/tools';
import { createLocalBashToolDefinition, resolveLocalBashShell } from '@mavis/agent-tools/desktop';

import type { LocalTurnBashToolsPreparer } from '../../src/agent-host/execution/contracts.js';

const SHELL_BY_FAMILY = {
  'git-bash': 'bash',
  'windows-powershell': 'powershell',
  pwsh: 'pwsh',
} as const;

const isNativeBash = (tool: RuntimeTool) =>
  tool.def.name === 'bash' && (tool.source === undefined || tool.source === 'builtin');

/**
 * Test double mirroring the desktop Bash guidance (owned by local-runtime-v2
 * product-tools/desktop-bash-tools.ts), so executor tests keep exercising the
 * Session shell, background output and deletion guidance on the native bash tool.
 */
export const desktopPrepareBashTools: LocalTurnBashToolsPreparer = (
  admittedTools,
  background,
  nativeDelete,
  agentShell,
) => {
  const unboundShell = process.platform === 'win32' ? ('pending' as const) : undefined;
  const sessionShell = agentShell ? SHELL_BY_FAMILY[agentShell.family] : unboundShell;
  const definition = createLocalBashToolDefinition({
    background,
    shell: admittedTools.some(isNativeBash)
      ? (sessionShell ?? resolveLocalBashShell())
      : 'unavailable',
    nativeDelete,
  });
  return admittedTools.map((tool) =>
    isNativeBash(tool)
      ? {
          ...tool,
          def: { ...tool.def, schema: definition.schema, description: definition.description },
        }
      : tool,
  );
};
