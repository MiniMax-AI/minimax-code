import type { RuntimeTool } from '@mavis/agent-core/tools';

import type {
  HostCapabilityAdapter,
  HostCapabilityReferenceTarget,
} from '../../src/agent-host/assembly/host-capability/contracts.js';

/**
 * Test doubles mirroring the desktop Host adapters (owned by local-runtime-v2) so kernel
 * catalog, registry and Plugin Hook tests keep exercising a renamed and an unchanged target.
 */
function exposeAsMcpBrowser(binding: HostCapabilityReferenceTarget): RuntimeTool {
  return {
    ...binding.tool,
    def: { ...binding.tool.def, name: 'mcp_browser' },
    impl: {
      async execute(ctx, input, signal, onUpdate) {
        const result = await binding.tool.impl.execute(ctx, input, signal, onUpdate);
        return { ...result, tool_name: 'mcp_browser' };
      },
    },
  } as RuntimeTool;
}

export function createBrowserHostCapabilityAdapter(
  describeInput: NonNullable<HostCapabilityAdapter['describeInput']>,
): HostCapabilityAdapter {
  return {
    capability: { id: 'browser.use', version: 1 },
    selectTarget: (tools) => tools.find((tool) => tool.def.name === 'browser'),
    describeInput,
    exposeTool: exposeAsMcpBrowser,
  };
}

/**
 * A capability that declares no `exposeTool`, which is the shape a PTC Turn
 * publishes under the target's own name instead of behind a tool_ref. Neither
 * Desktop adapter looks like this, so the path needs a test double.
 */
export function createReferenceOnlyHostCapabilityAdapter(): HostCapabilityAdapter {
  return {
    capability: { id: 'render.use', version: 1 },
    selectTarget: (tools) => tools.find((tool) => tool.def.name === 'pdf_render'),
  };
}

export function createComputerUseHostCapabilityAdapter(): HostCapabilityAdapter {
  return {
    capability: { id: 'computer.use', version: 1 },
    resolveBindingSurface: (surface) => (surface === 'cli' ? 'interactive' : surface),
    selectTargets: (tools) => tools.filter((tool) => tool.def.name.startsWith('computer_')),
    exposeTool: ({ tool }) => tool,
  };
}
