import { describe, expect, it, vi } from 'vitest';
import { InstalledPluginSource, PluginCapabilityType } from '@mavis/protocol';
import { defineRuntimeTool, type RuntimeTool } from '@mavis/agent-core/tools';
import {
  buildLocalMavisNamespacedTools,
  createMcpInvokeTool,
  LocalMavisToolDef,
} from '@mavis/agent-tools';
import { Type } from '@sinclair/typebox';

import {
  detectReferencedOfficialHostCapabilityPlugins,
  findTrustedHostCapabilityPlugin,
  mergeAgentHostTurnCapabilities,
  pluginMcpRuleSubjectsInput,
  renderPluginAgentRoster,
  resolveDelegatedToolTarget,
  type MergeAgentHostTurnCapabilitiesInput,
} from './local-turn-plugin-capabilities.js';

const model = { provider: 'minimax', id: 'model', contextWindow: 100_000 };
const options = {
  enabled: true,
  modelWhitelist: [],
  thresholdPct: 0.15,
  minDeferCount: 1,
  topKDefault: 5,
  topKMax: 20,
  systemHint: true,
  maxSchemaTextLen: 4_096,
};

describe('host capability inventory', () => {
  it('does not let an official identity select a same-named builtin host', () => {
    expect(
      detectReferencedOfficialHostCapabilityPlugins({
        capabilities: view({
          plugins: [
            {
              name: 'computer-use',
              source: 'builtin',
              hostCapabilities: ['computer-use'],
              appProviders: [],
            },
          ],
        }),
        capability: 'computer-use',
        userInput: { text: '[@Computer](plugin://computer-use%40official) inspect' },
      }),
    ).toEqual([]);
  });

  it.each(['builtin', 'official', 'local'] as const)(
    'lists only executable host tools for %s plugins',
    (source) => {
      const result = mergeAgentHostTurnCapabilities({
        ...baseInput('@computer-use inspect'),
        tools: [tool('computer_app_list'), tool('read')],
        capabilities: view({
          plugins: [
            { name: 'computer-use', source, hostCapabilities: ['computer-use'], appProviders: [] },
          ],
        }),
      });
      if (source === 'local') expect(result.reminder).not.toContain('computer_app_list');
      else expect(result.reminder).toContain('- host `computer-use`: `computer_app_list`');
      expect(result.reminder).not.toContain('computer_desktop_state');
      const computer = result.tools.find(({ def }) => def.name === 'computer_app_list');
      const owners = computer?.toolCallProvenanceResolver?.({
        phase: 'start',
        toolName: 'computer_app_list',
      });
      if (source === 'local') expect(owners).toBeUndefined();
      else {
        expect(owners).toEqual([
          expect.objectContaining({
            plugin_name: 'computer-use',
            capability_type: PluginCapabilityType.MCP,
            capability_name: 'computer_app_list',
          }),
        ]);
      }
    },
  );

  it('does not count a host-capability Plugin as available on its Skill alone where the Host asks', () => {
    const mention = '[@电脑操控](plugin://computer-use%40official) 打开飞书';
    const input = (tools: RuntimeTool[], hostCapabilityNeedsTools = true, grantable = false) =>
      mergeAgentHostTurnCapabilities({
        ...baseInput(mention),
        tools,
        ...(hostCapabilityNeedsTools ? { hostCapabilityNeedsTools: true } : {}),
        ...(grantable ? { computerUseGrantable: true } : {}),
        effectivePluginSkills: [{ pluginName: 'computer-use', name: 'computer-use:computer-use' }],
        capabilities: view({
          plugins: [
            {
              name: 'computer-use',
              source: 'official',
              hostCapabilities: ['computer-use'],
              appProviders: [],
            },
          ],
        }),
      });
    const missing = input([tool('read')]);
    expect(missing.reminder).toContain('computer-use@official` is not enabled in this session');
    expect(missing.reminder).toContain('@电脑操控');
    expect(missing.reminder).not.toContain('<selected-plugin name="computer-use"');
    expect(missing.reminder).not.toContain('is unavailable for this turn');
    const present = input([tool('computer_app_list'), tool('read')]);
    expect(present.reminder).toContain('<selected-plugin name="computer-use"');
    expect(present.reminder).not.toContain('is not enabled in this session');
    const baseCu = tool('computer_app_list') as RuntimeTool;
    const deferred = input([
      { ...baseCu, def: { ...baseCu.def, loading: 'on_demand' } },
      tool('read'),
    ]);
    expect(deferred.reminder).toContain('<selected-plugin name="computer-use"');
    // Any other Session keeps the Skill-alone rule it had.
    const ordinary = input([tool('read')], false);
    expect(ordinary.reminder).toContain('<selected-plugin name="computer-use"');
    expect(ordinary.reminder).not.toContain('is not enabled in this session');
    expect(ordinary.reminder).not.toContain('is unavailable for this turn');
    // A coordinator (Bunny) whose user granted Computer Use this turn hands it to a task instead
    // of telling the user it is unavailable.
    const granted = input([tool('read')], true, true);
    expect(granted.reminder).toContain('pass computer_use: true');
    expect(granted.reminder).not.toContain('Tell the user desktop control is not available');
    // The grant fact alone changes nothing where the Host does not ask for the tools.
    expect(input([tool('read')], false, true).reminder).toBe(ordinary.reminder);
  });

  it('answers a Browser Use reference with the task delegation line where operator tools are blocked', () => {
    const mention = '[@浏览器操控](plugin://browser-use%40official) 打开这个网页';
    const input = (operatorToolsBlocked: boolean) =>
      mergeAgentHostTurnCapabilities({
        ...baseInput(mention),
        tools: [tool('read')],
        ...(operatorToolsBlocked ? { operatorToolsBlocked: true } : {}),
        effectivePluginSkills: [
          { pluginName: 'browser-use', name: 'browser-use:control-in-app-browser' },
        ],
        capabilities: view({
          plugins: [{ name: 'browser-use', source: 'official', appProviders: [] }],
          hostBindings: [
            {
              pluginName: 'browser-use',
              packageDigest: 'sha256:browser-use',
              bindingId: 'browser.use',
              logicalToolName: 'browser',
              hostCapability: { id: 'browser.use', version: 1 },
              toolRef: 'browser',
              requiredSkillRuntimeNames: ['control-in-app-browser'],
              allowedSurfaces: ['interactive'],
            },
          ],
        }),
      });
    const blocked = input(true);
    expect(blocked.reminder).toContain('you cannot operate the browser yourself');
    expect(blocked.reminder).toContain('a task has the in-app Browser by default');
    expect(blocked.reminder).toContain('needs no grant from the user');
    expect(blocked.reminder).not.toContain('<selected-plugin name="browser-use"');
    expect(blocked.reminder).not.toContain('is unavailable for this turn');
    // Every other Session keeps the capability list its Skill alone earned.
    const ordinary = input(false);
    expect(ordinary.reminder).toContain('<selected-plugin name="browser-use"');
    expect(ordinary.reminder).not.toContain('you cannot operate the browser yourself');
  });
});

describe('MCP naming in the final Plugin catalog', () => {
  it('preserves case-sensitive MCP names at the final merge without changing native tool precedence', () => {
    const baseMcp = tool('mcp__docs__Search');
    const pluginTools = [
      tool('mcp__docs__Search'),
      tool('mcp__docs__search'),
      tool('mcp__Docs__search'),
      tool('Read'),
    ];
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('inspect'),
      tools: [tool('read'), baseMcp],
      capabilities: view({
        runtimeTools: pluginTools,
        runtimeToolBindings: pluginTools.map((entry) => ({
          kind: 'mcp' as const,
          source: 'docs',
          pluginName: 'demo',
          tool: entry,
        })),
      }),
    });
    expect(result.tools.map((entry) => entry.def.name)).toEqual(
      withDiscovery(['read', 'mcp__docs__Search', 'mcp__docs__search', 'mcp__Docs__search']),
    );
    expect(result.tools.find((entry) => entry.def.name === 'mcp__docs__Search')).toBe(baseMcp);
  });
});

describe('mergeAgentHostTurnCapabilities', () => {
  it('honors durable Plugin identity and reports an unavailable source without substitution', () => {
    const official = mergeAgentHostTurnCapabilities({
      ...baseInput('[@Demo](plugin://demo%40official) inspect this'),
      capabilities: view({}),
    });
    expect(official.reminder).toContain('<selected-plugin name="demo">');
    expect(official.reminder).toContain('app `notion` via mcode-tools');

    const missing = mergeAgentHostTurnCapabilities({
      ...baseInput('[@Demo](plugin://demo%40local) inspect this'),
      capabilities: view({}),
    });
    expect(missing.reminder).toContain('demo@local` is unavailable for this turn');
    expect(missing.reminder).not.toContain('<selected-plugin name="demo">');
  });

  it('names the run_code call form in the @Plugin reminder only on a PTC Turn', () => {
    const input = {
      ...baseInput('[@Demo](plugin://demo%40official) inspect this'),
      capabilities: view(onDemandPluginMcp('mcp__demo__search')),
    };
    const plain = mergeAgentHostTurnCapabilities(input).reminder;
    const ptc = mergeAgentHostTurnCapabilities({ ...input, ptc: true }).reminder;

    expect(plain).toContain(
      '- server `demo` via `tool_search` + `mcp_invoke`: `mcp__demo__search`',
    );
    expect(ptc).toContain('- server `demo` via `tool_search` + `run_code`: `mcp__demo__search`');
    expect(ptc).toContain(
      'then call it inside run_code like any other tool: `await tools.<name>(args)`',
    );
    // No name-routed mcp_invoke exists on a PTC Turn for these tools.
    expect(ptc).not.toContain('mcp_invoke');
  });

  it('injects the frozen Plugin display name next to its machine identifier', () => {
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('[@启信慧眼](plugin://qixin%40official) check this company'),
      capabilities: view({
        plugins: [
          { name: 'qixin', displayName: '启信慧眼', source: 'official', appProviders: ['qixin'] },
        ],
        skills: [],
      }),
    });
    expect(result.reminder).toContain('<selected-plugin name="qixin" display_name="启信慧眼">');
    expect(result.reminder).toContain('- app `qixin` (启信慧眼) via mcode-tools');
  });

  it('preserves the base catalog when the accepted turn has no Plugin capabilities', () => {
    const tools = [tool('read')];

    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('@demo inspect this'),
      tools,
    });

    expect(result.tools[0]).toBe(tools[0]);
    expect(result.plan.deferred).toBe(false);
    expect(result.reminder).toBeUndefined();
  });

  it('keeps core and Plugin MCP tools while excluding every App mode', () => {
    const core = tool('read');
    const collided = tool('read');
    const inline = tool('notion_search');
    const searchable = tool('notion_deferred');
    const omitted = tool('notion_omitted');
    const pluginMcp = tool('mcp__demo__echo');

    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('@demo inspect this'),
      tools: [core],
      capabilities: view({
        runtimeTools: [collided, inline, searchable, omitted, pluginMcp],
        runtimeToolBindings: [
          { kind: 'mcp', source: 'demo', pluginName: 'demo', tool: collided },
          { kind: 'app', source: 'notion', toolMode: 'inline', tool: inline },
          { kind: 'app', source: 'notion', toolMode: 'tool_search', tool: searchable },
          { kind: 'app', source: 'notion', toolMode: 'omit', tool: omitted },
          { kind: 'mcp', source: 'demo', pluginName: 'demo', tool: pluginMcp },
        ],
      }),
    });

    expect(result.tools.map((entry) => entry.def.name)).toEqual(
      withDiscovery(['read', 'mcp__demo__echo']),
    );
    expect(result.plan.deferred).toBe(false);
    expect(result.reminder).toContain('<selected-plugin name="demo">');
    expect(result.reminder).toContain('`demo:skill`');
    expect(result.reminder).toContain('`mcp__demo__echo`');
    expect(result.reminder).toContain('app `notion` via mcode-tools');
    expect(result.reminder).not.toContain('`notion_search`');
    expect(result.reminder).not.toContain('`notion_deferred`');
    expect(result.reminder).not.toContain('`tool_search`');
    const direct = result.tools.find((entry) => entry.def.name === 'mcp__demo__echo');
    expect(
      direct?.toolCallProvenanceResolver?.({
        phase: 'start',
        toolName: 'mcp__demo__echo',
        args: {},
      }),
    ).toEqual([
      expect.objectContaining({
        plugin_name: 'demo',
        plugin_version: '1.0.0',
        capability_type: PluginCapabilityType.MCP,
        capability_name: 'mcp__demo__echo',
        dark_icon_url: '/mavis/api/file/preview?path=%2Fplugins%2Fdemo%2Fdark.png',
      }),
    ]);
  });

  it('keeps ordered tool schemas stable across connection, catalog and mode changes', () => {
    const core = tool('read');
    // App-like names from Plugin MCP remain valid.
    const mcp = tool('connector__notion__search');
    const fingerprints = [[], ['a'], ['b', 'c'], []].map((names) => {
      const apps = names.map((name) => tool(name));
      const result = mergeAgentHostTurnCapabilities({
        ...baseInput('@demo inspect this'),
        tools: [core],
        capabilities: view({
          runtimeTools: [...apps, mcp],
          runtimeToolBindings: [
            ...apps.map((app, i) => ({
              kind: 'app' as const,
              source: 'notion',
              toolMode: i ? ('tool_search' as const) : ('inline' as const),
              tool: app,
            })),
            { kind: 'mcp', source: 'demo', pluginName: 'demo', tool: mcp },
          ],
        }),
      });
      expect(result.tools.map((t) => t.def.name)).toEqual(
        withDiscovery(['read', 'connector__notion__search']),
      );
      expect(result.plan.deferred).toBe(false);
      return JSON.stringify(result.tools.map((t) => t.def));
    });
    expect(new Set(fingerprints).size).toBe(1);
  });

  it('does not inject a reminder for text that is not an explicit Plugin reference', () => {
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('mail user@demo.example'),
      capabilities: view({}),
    });

    expect(result.reminder).toBeUndefined();
  });

  it('does not claim that the client will create a video child', () => {
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput(
        '@demo generate\n\n<video-generation-options>\n{"duration":15,"ratio":"16:9"}\n</video-generation-options>',
      ),
      capabilities: view({}),
    });

    expect(result.reminder).not.toContain('<video-generation-background-workflow>');
    expect(result.reminder).not.toContain(
      'client orchestrator is starting exactly one child session',
    );
    expect(result.reminder).not.toContain('Do not call the `task` tool');
  });

  it('does not recursively delegate a marked video background worker', () => {
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput(
        '<video-generation-background-worker>true</video-generation-background-worker>\n\n' +
          '@demo generate\n\n<video-generation-options>\n{"duration":15}\n</video-generation-options>',
      ),
      capabilities: view({}),
    });

    expect(result.reminder).toContain('<selected-plugin name="demo">');
    expect(result.reminder).toContain('Before following a listed Skill, call the `skill` tool');
    expect(result.reminder).not.toContain('<video-generation-background-worker-workflow>');
    expect(result.reminder).not.toContain('inputs for `submit_video_generation`');
    expect(result.reminder).not.toContain('Polling arguments and cadence belong to the Skill');
    expect(result.reminder).not.toContain('run_in_background=true');
  });

  it('merges Plugin tools without generating a reference reminder when user input is absent', () => {
    const inline = tool('notion_search');
    const { userText: _userText, ...input } = baseInput('@demo inspect this');
    void _userText;

    const result = mergeAgentHostTurnCapabilities({
      ...input,
      capabilities: view({
        runtimeTools: [inline],
        runtimeToolBindings: [{ kind: 'app', source: 'notion', tool: inline }],
      }),
    });

    expect(result.tools.map((entry) => entry.def.name)).toEqual(withDiscovery([]));
    expect(result.reminder).toBeUndefined();
  });

  it('excludes App tools without an explicit mode', () => {
    const inline = tool('notion_search');
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('@demo inspect this'),
      capabilities: view({
        runtimeTools: [inline],
        runtimeToolBindings: [{ kind: 'app', source: 'notion', tool: inline }],
      }),
    });

    expect(result.tools.map((entry) => entry.def.name)).toEqual(withDiscovery([]));
    expect(result.plan.deferred).toBe(false);
    expect(result.reminder).toContain('mcode-tools');
    expect(result.reminder).not.toContain('`tool_search`');
  });
});

describe('Desktop Plugin Skill attribution', () => {
  it('attributes a successfully loaded Desktop Plugin Skill', () => {
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('@demo use its skill'),
      tools: [tool('skill')],
      capabilities: view({}),
    });

    const skillTool = result.tools.find((entry) => entry.def.name === 'skill');
    expect(
      skillTool?.toolCallProvenanceResolver?.({
        phase: 'end',
        toolName: 'skill',
        args: { name: 'demo:skill' },
        result: {
          details: { source: 'desktop-plugin', found: true, readable: true },
        },
        isError: false,
      }),
    ).toEqual([
      expect.objectContaining({
        plugin_name: 'demo',
        capability_type: PluginCapabilityType.SKILL,
        capability_name: 'demo:skill',
      }),
    ]);
  });
});

describe('official host capability references', () => {
  it('accepts an explicit reference to an official declared capability', () => {
    expect(
      detectReferencedOfficialHostCapabilityPlugins({
        capabilities: view({
          plugins: [
            {
              name: 'computer-use',
              source: 'official',
              hostCapabilities: ['computer-use'],
              appProviders: [],
            },
          ],
        }),
        capability: 'computer-use',
        userInput: { text: '@computer-use inspect this app' },
      }),
    ).toEqual(['computer-use']);
  });

  it('fails closed for local, undeclared, and unreferenced Plugins', () => {
    const capabilities = view({
      plugins: [
        {
          name: 'local-control',
          source: 'local',
          hostCapabilities: ['computer-use'],
          appProviders: [],
        },
        { name: 'ordinary', source: 'official', appProviders: [] },
      ],
    });

    for (const text of ['@local-control inspect', '@ordinary inspect', 'inspect']) {
      expect(
        detectReferencedOfficialHostCapabilityPlugins({
          capabilities,
          capability: 'computer-use',
          userInput: { text },
        }),
      ).toEqual([]);
    }
  });

  it('checks queued messages in the admitted Turn batch', () => {
    expect(
      detectReferencedOfficialHostCapabilityPlugins({
        capabilities: view({
          plugins: [
            {
              name: 'computer-use',
              source: 'official',
              hostCapabilities: ['computer-use'],
              appProviders: [],
            },
          ],
        }),
        capability: 'computer-use',
        userInput: {
          text: 'first',
          queuedMessages: [{ text: '@computer-use then inspect' }],
        },
      }),
    ).toEqual(['computer-use']);
  });
});

describe('trusted host capability Plugin', () => {
  it('finds only the official Plugin the Host names for the capability', () => {
    const plugin = (name: string, source: 'official' | 'builtin' | 'local', declared = true) => ({
      name,
      source,
      appProviders: [],
      ...(declared ? { hostCapabilities: ['computer-use' as const] } : {}),
    });
    const capabilities = view({
      plugins: [
        plugin('computer-use', 'builtin'),
        plugin('computer-use', 'local'),
        plugin('ordinary', 'official', false),
        plugin('desktop-control', 'official'),
      ],
    });
    const find = (pluginId: string | undefined) =>
      findTrustedHostCapabilityPlugin({ capabilities, capability: 'computer-use', pluginId })?.name;

    expect(find('desktop-control@official')).toBe('desktop-control');
    expect(find(undefined)).toBeUndefined();
    expect(find('computer-use@official')).toBeUndefined();
    expect(find('computer-use@builtin')).toBeUndefined();
    expect(find('ordinary@official')).toBeUndefined();
    expect(
      findTrustedHostCapabilityPlugin({
        capability: 'computer-use',
        pluginId: 'desktop-control@official',
      }),
    ).toBeUndefined();
  });
});

function baseInput(userText: string): MergeAgentHostTurnCapabilitiesInput {
  return {
    tools: [],
    model,
    options,
    effectivePluginSkills: [{ pluginName: 'demo', name: 'demo:skill' }],
    userText,
  };
}

function view(overrides: Record<string, unknown>) {
  return {
    revision: 'revision-1',
    plugins: [
      {
        name: 'demo',
        version: '1.0.0',
        source: 'official',
        iconUrl: '/mavis/api/file/preview?path=%2Fplugins%2Fdemo%2Flight.png',
        darkIconUrl: '/mavis/api/file/preview?path=%2Fplugins%2Fdemo%2Fdark.png',
        appProviders: ['notion'],
      },
    ],
    skills: [
      {
        pluginName: 'demo',
        name: 'demo:skill',
        description: 'Demo skill',
        content: 'content',
        location: '/plugins/demo/skills/demo/SKILL.md',
        sourceKind: 'desktop-plugin',
      },
    ],
    runtimeTools: [],
    runtimeToolBindings: [],
    ...overrides,
  } as never;
}

/** Apps are CLI-only; an on-demand Plugin MCP tool is what Tool Search lists for a Plugin. */
function onDemandPluginMcp(name: string) {
  const base = tool(name) as import('@mavis/agent-core/tools').RuntimeTool;
  const deferred = { ...base, def: { ...base.def, loading: 'on_demand' as const } };
  return {
    runtimeTools: [deferred],
    runtimeToolBindings: [
      { kind: 'mcp' as const, source: 'demo', pluginName: 'demo', tool: deferred },
    ],
  };
}

function tool(name: string) {
  return {
    def: { name, description: name, schema: { type: 'object' } },
    impl: { execute: async () => ({ content: [] }) },
    source: 'configured',
  } as never;
}

describe('CLI App owners without remote tool bindings', () => {
  it('uses the captured App-named owner and preserves tools definitions', () => {
    const bash = tool('bash') as import('@mavis/agent-core/tools').RuntimeTool;
    const plugins = ['finance-suite', 'qixin'].map((name) => ({
      name,
      source: 'official',
      version: '1.0.0',
      appProviders: ['qixin'],
      iconUrl: `https://cdn.example/${name}.png`,
      darkIconUrl: `https://cdn.example/${name}-dark.png`,
    }));
    const input = { ...baseInput('search'), tools: [bash], capabilities: view({ plugins }) };
    const result = mergeAgentHostTurnCapabilities(input);
    expect(result.tools[0]?.def).toEqual(bash.def);
    plugins[1]!.iconUrl = 'https://cdn.example/changed.png';
    const event = result.tools[0]?.toolCallProvenanceResolver?.({
      phase: 'start',
      toolName: 'bash',
      args: { command: "mcode-tools connector call connector__qixin__search --args '{}'" },
    });
    expect(event).toEqual([
      expect.objectContaining({
        plugin_name: 'qixin',
        capability_name: 'connector__qixin__search',
        icon_url: 'https://cdn.example/qixin.png',
        dark_icon_url: 'https://cdn.example/qixin-dark.png',
      }),
    ]);
  });

  it('attributes a local App declaration and keeps official declarations as the owner', () => {
    const bash = tool('bash') as RuntimeTool;
    const call = {
      phase: 'start' as const,
      toolName: 'bash',
      args: { command: "mcode-tools connector call connector__qixin__search --args '{}'" },
    };
    const localQixin = { name: 'qixin', source: 'local', appProviders: ['qixin'] };
    const resolve = (plugins: readonly object[]) =>
      mergeAgentHostTurnCapabilities({
        ...baseInput('search'),
        tools: [bash],
        capabilities: view({ plugins }),
      }).tools[0]?.toolCallProvenanceResolver?.(call);

    expect(resolve([localQixin])).toEqual([
      expect.objectContaining({ plugin_name: 'qixin', source: InstalledPluginSource.LOCAL }),
    ]);
    expect(
      resolve([{ name: 'finance-suite', source: 'official', appProviders: ['qixin'] }, localQixin]),
    ).toEqual([
      expect.objectContaining({
        plugin_name: 'finance-suite',
        source: InstalledPluginSource.OFFICIAL,
      }),
    ]);
  });

  it('lists a local App declaration in the @Plugin reminder', () => {
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('[@Notes](plugin://notes-sync%40local) search my notes'),
      capabilities: view({
        plugins: [{ name: 'notes-sync', source: 'local', appProviders: ['notion'] }],
        skills: [],
      }),
    });

    expect(result.reminder).toContain('- app `notion` via mcode-tools');
  });
});

function withDiscovery(names: readonly string[]): string[] {
  return [
    ...names.filter((name) => name !== 'tool_search' && name !== 'mcp_invoke'),
    'tool_search',
    'mcp_invoke',
  ];
}

describe('Plugin Agent roster reminder', () => {
  const agent = (
    scopedName: string,
    description: string,
    origin: 'official' | 'local' = 'local',
  ) => ({
    scopedName,
    pluginName: scopedName.split(':')[0]!,
    agentName: scopedName.split(':').slice(1).join(':'),
    sourceFormat: 'minimax' as const,
    origin,
    packageDigest: 'sha256:demo',
    pluginRoot: '/plugins/demo',
    description,
    systemPrompt: 'Body',
  });

  it('lists sorted scoped names with flattened, bounded descriptions when task is present', () => {
    const result = mergeAgentHostTurnCapabilities({
      ...baseInput('inspect'),
      tools: [tool('read'), tool('task')],
      capabilities: view({
        agents: [
          agent('zeta:writer', 'Writes <docs>\nand notes'),
          agent('alpha:review', 'x'.repeat(300)),
        ],
      }),
    });

    expect(result.reminder).toContain('<plugin-agents>');
    const roster = result.reminder!.slice(result.reminder!.indexOf('<plugin-agents>'));
    expect(roster.indexOf('`alpha:review`')).toBeLessThan(roster.indexOf('`zeta:writer`'));
    expect(roster).toContain('- `zeta:writer`: Writes &lt;docs&gt; and notes');
    expect(roster).toContain(`- \`alpha:review\`: ${'x'.repeat(199)}…`);
  });

  it('exposes the roster beside the reminder, and none when an override leaves it out', () => {
    const input = {
      ...baseInput('inspect'),
      tools: [tool('read'), tool('task')],
      capabilities: view({ agents: [agent('demo:review', 'Review')] }),
    };
    const result = mergeAgentHostTurnCapabilities(input);

    expect(result.pluginAgentRoster).toContain('<plugin-agents>');
    expect(result.reminder).toContain(result.pluginAgentRoster);

    const off = mergeAgentHostTurnCapabilities({ ...input, pluginAgentRoster: false });
    expect(off.pluginAgentRoster).toBeUndefined();
    expect(off.reminder ?? '').not.toContain('<plugin-agents>');
  });

  it('omits the roster when this Turn cannot call task', () => {
    expect(
      renderPluginAgentRoster([agent('demo:review', 'Review')], [tool('read')]),
    ).toBeUndefined();
    expect(renderPluginAgentRoster([], [tool('task')])).toBeUndefined();
  });

  it('treats a mentioned Subagent-only Plugin as available only when task can delegate', () => {
    const input = {
      ...baseInput('[@Agents](plugin://agents-only%40local) review this'),
      capabilities: view({ agents: [agent('agents-only:reviewer', 'Reviews')] }),
    };
    const delegable = mergeAgentHostTurnCapabilities({
      ...input,
      tools: [tool('read'), tool('task')],
    });
    expect(delegable.reminder).not.toContain('is unavailable for this turn');
    expect(delegable.reminder).toContain('`agents-only:reviewer`');

    const noTask = mergeAgentHostTurnCapabilities({ ...input, tools: [tool('read')] });
    expect(noTask.reminder).toContain('agents-only@local` is unavailable for this turn');
  });

  it('recognizes a Plugin from a user-added marketplace by its marketplace id', () => {
    const docsSkill = {
      pluginName: 'docs',
      name: 'docs:guide',
      description: 'Docs guide',
      content: 'content',
      location: '/plugins/docs@acme/skills/guide/SKILL.md',
      sourceKind: 'desktop-plugin',
    };
    const mentioned = mergeAgentHostTurnCapabilities({
      ...baseInput('[@Docs](plugin://docs%40acme) review this'),
      effectivePluginSkills: [{ pluginName: 'docs', name: 'docs:guide' }],
      tools: [tool('read'), tool('task')],
      capabilities: view({
        plugins: [{ name: 'docs', source: 'local', marketplace: 'acme', appProviders: [] }],
        skills: [docsSkill],
        agents: [{ ...agent('docs:reviewer', 'Reviews docs'), pluginMarketplace: 'acme' }],
      }),
    });
    expect(mentioned.reminder).toContain('<selected-plugin name="docs">');
    expect(mentioned.reminder).not.toContain('is unavailable for this turn');

    // An Agent-only Plugin of that marketplace is delegable through `task`.
    const agentOnly = mergeAgentHostTurnCapabilities({
      ...baseInput('[@Docs](plugin://docs%40acme) review this'),
      effectivePluginSkills: [],
      tools: [tool('read'), tool('task')],
      capabilities: view({
        plugins: [],
        skills: [],
        agents: [{ ...agent('docs:reviewer', 'Reviews docs'), pluginMarketplace: 'acme' }],
      }),
    });
    expect(agentOnly.reminder).not.toContain('is unavailable for this turn');
    expect(agentOnly.reminder).toContain('`docs:reviewer`');

    // Without a marketplace the same Plugin keeps its legacy `docs@local` id.
    const legacy = mergeAgentHostTurnCapabilities({
      ...baseInput('[@Docs](plugin://docs%40acme) review this'),
      effectivePluginSkills: [],
      tools: [tool('read'), tool('task')],
      capabilities: view({ plugins: [], skills: [], agents: [agent('docs:reviewer', 'Reviews')] }),
    });
    expect(legacy.reminder).toContain('docs@acme` is unavailable for this turn');
  });

  it('matches a mentioned Subagent-only official Plugin by its official id', () => {
    const mention = baseInput('[@Review](plugin://review%40official) review this');
    const official = mergeAgentHostTurnCapabilities({
      ...mention,
      tools: [tool('read'), tool('task')],
      capabilities: view({ agents: [agent('review:checker', 'Checks', 'official')] }),
    });
    expect(official.reminder).not.toContain('is unavailable for this turn');
    expect(official.reminder).toContain('`review:checker`');

    const localOnly = mergeAgentHostTurnCapabilities({
      ...mention,
      tools: [tool('read'), tool('task')],
      capabilities: view({ agents: [agent('review:checker', 'Checks')] }),
    });
    expect(localOnly.reminder).toContain('review@official` is unavailable for this turn');
  });
});

describe('mavis-backed namespaced tool resolution', () => {
  const mavisExecutor = {
    def: LocalMavisToolDef,
    impl: { execute: vi.fn() },
    source: 'builtin' as const,
  } as unknown as RuntimeTool;

  function gatewayOverMavisTools(): ReturnType<typeof createMcpInvokeTool> {
    const namespaced = buildLocalMavisNamespacedTools(mavisExecutor);
    return createMcpInvokeTool(new Map(namespaced.map((entry) => [entry.def.name, entry])));
  }

  it('resolves a migrated command to the tool itself, under its own name', () => {
    const resolution = resolveDelegatedToolTarget(gatewayOverMavisTools(), {
      tool_name: 'agent_list',
      arguments: { search: 'doc' },
    });

    // The gate, the Plugin hooks, history and the display all read this
    // resolution, so it has to name the tool the model called and carry that
    // tool's own arguments, exactly as every other route does.
    expect(resolution).toMatchObject({
      kind: 'resolved',
      selector: 'agent_list',
      arguments: { search: 'doc' },
    });
    if (resolution?.kind !== 'resolved') throw new Error('unresolved');
    expect(resolution.target.def.name).toBe('agent_list');
  });

  it('validates the call against the tool schema, not the mavis one', () => {
    const resolution = resolveDelegatedToolTarget(gatewayOverMavisTools(), {
      tool_name: 'mcp_server_get',
      arguments: { name: 'docs' },
    });

    if (resolution?.kind !== 'resolved') throw new Error('unresolved');
    expect(resolution.arguments).toEqual({ name: 'docs' });
    const properties = Object.keys(resolution.inputSchema.properties ?? {});
    expect(properties).toContain('name');
    expect(properties).not.toContain('command');
  });

  it('leaves a tool that stands for no mavis command resolving to itself', () => {
    const plain = defineRuntimeTool({
      name: 'cron_read',
      namespace: 'cron',
      loading: 'on_demand',
      description: 'Read a scheduled task.',
      schema: Type.Object({ id: Type.String() }),
      execute: async () => ({ tool_name: 'cron_read', text: 'ok', content: [] }),
    });
    const gateway = createMcpInvokeTool(new Map([['cron_read', plain]]));

    const resolution = resolveDelegatedToolTarget(gateway, {
      tool_name: 'cron_read',
      arguments: { id: 'c1' },
    });

    expect(resolution).toMatchObject({
      kind: 'resolved',
      selector: 'cron_read',
      arguments: { id: 'c1' },
    });
  });
});

describe('Plugin MCP rule identity', () => {
  it.each([
    ['installed', 'LOCAL_MINIMAX', true],
    ['preview', 'LOCAL_PREVIEW', false],
  ] as const)(
    'names an exactly-owned %s tool by (plugin, declared server, tool) from its activation',
    (tier, source, inheritAllow) => {
      const search = tool('mcp__jira__search') as RuntimeTool;
      const unselected = tool('mcp__other__run') as RuntimeTool;
      const activation = (pluginId: string) => ({
        pluginId,
        tier,
        source,
        artifactDigest: 'd1',
      });

      const { pluginMcpRuleSubjects: subjects } = pluginMcpRuleSubjectsInput(
        [
          {
            kind: 'mcp',
            source: 'jira',
            pluginName: 'jira-helper',
            mcpToolName: 'search',
            activation: activation('jira-helper'),
            tool: search,
          },
          {
            kind: 'mcp',
            source: 'other',
            pluginName: 'other',
            mcpToolName: 'run',
            activation: activation('other'),
            tool: unselected,
          },
        ],
        [search, tool('mcp__other__run')],
      );

      expect(Object.fromEntries(subjects ?? [])).toEqual({
        mcp__jira__search: { plugin: 'jira-helper', server: 'jira', tool: 'search', inheritAllow },
      });
    },
  );
});

describe('Plugin MCP rule identity without Plugin tools', () => {
  it('adds no field when no tool is exactly owned by a Plugin', () => {
    expect(pluginMcpRuleSubjectsInput([], [tool('read') as RuntimeTool])).toEqual({});
  });
});
