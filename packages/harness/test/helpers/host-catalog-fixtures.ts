import type { RuntimeTool } from '@mavis/agent-core/tools';

import type {
  HostPromptBlocks,
  HostToolCatalogRules,
} from '../../src/agent-host/assembly/local-turn-tool-catalog.js';

/**
 * Test doubles mirroring the desktop catalog rules and prompt block (owned by
 * local-runtime-v2 product-tools/desktop-catalog-rules.ts), so kernel catalog
 * tests keep exercising the selector alias, the Computer Use runtime gate and
 * the Computer Use hint. Browser declares observe in its own definition and
 * loads on demand, so the desktop rules give it no run_code variant or
 * paragraph. The run_code paragraph is a short stand-in; its wording is tested
 * where it lives.
 */
const isComputerUse = (tool: RuntimeTool) => tool.def.name.startsWith('computer_');

export const desktopCatalogRules: HostToolCatalogRules = {
  selectorAlias: (tool, { surface, desktopCapabilities }) =>
    tool.def.name === 'browser' &&
    surface === 'interactive' &&
    desktopCapabilities?.hostBindings?.some(
      (binding) =>
        binding.hostCapability.id === 'browser.use' &&
        binding.hostCapability.version === 1 &&
        binding.allowedSurfaces.includes('interactive'),
    )
      ? 'mcp_browser'
      : undefined,
  requiresComputerUseRuntime: isComputerUse,
  runCodeParagraphs: (childTools) =>
    childTools.some(isComputerUse)
      ? ['Computer Use: await computer_* calls one by one (stand-in).']
      : [],
};

export const desktopPromptBlocks: HostPromptBlocks = ({ tools, childTools }) => {
  const topLevel = tools.some(isComputerUse);
  if (!topLevel && !childTools.some(isComputerUse)) return [];
  return [
    [
      '<system-reminder>',
      topLevel
        ? 'Computer Use is enabled for this task. Use only the current computer_* tool schemas.'
        : 'Computer Use is enabled for this task. Call computer_* tools inside run_code with await tools.computer_<action>(args); use only the current computer_* tool schemas.',
      ...(tools.some((tool) => tool.def.name === 'skill')
        ? [
            'Before desktop operations, load the computer-use:computer-use plugin skill with the skill tool.',
          ]
        : []),
      'Inspect the actual application and window before acting; do not guess app identifiers or shortcuts.',
      'Verify the resulting UI before claiming success. Report actual tool failures without inventing tool aliases.',
      '</system-reminder>',
    ].join('\n'),
  ];
};
