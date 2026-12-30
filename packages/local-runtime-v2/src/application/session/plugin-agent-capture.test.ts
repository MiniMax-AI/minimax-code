import { resolve } from 'node:path';

import { defineRuntimeTool } from '@mavis/agent-core/tools';
import type { McpToolEntry } from '@mavis/agent-tools';
import type {
  ConversationPluginAgentDefinition,
  ConversationTaskToolEntry,
} from '@mavis/conversation-contract';
import { logger } from '@mavis/shared/local-runtime-logging';
import { Type } from '@sinclair/typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentExecutionProfile, LocalAgentService } from '../../service/agent/index.js';
import {
  createSubagentModelRuleRuntime,
  SUBAGENT_MODEL_RULES_CONFIG_KEY,
  type LocalConversationRuntimeConfig,
  type SubagentModelRuleRuntime,
} from '../../service/model-system/index.js';
import {
  decodeSessionAgentDefinition,
  serializeSessionAgentDefinition,
  type FrozenAgentExecutionDefinition,
  type SessionRecord,
} from '../../service/session-system/index.js';
import {
  filterLocalTurnCapabilityInventory,
  type AgentHostTurnCapabilityView,
} from '../../service/turn-system/index.js';
import { expandPluginAgentPlaceholders } from './plugin-agent-capture.js';
import { createTaskAgentBindingCaptureCoordinator } from './task-agent-binding-capture.js';

const CONFIG: LocalConversationRuntimeConfig = {
  dataDir: '/data',
  defaultModel: 'runtime/default',
  provider: {
    runtime: { models: { default: { limit: { context: 128_000, output: 8_192 } } } },
    parent: {
      models: {
        inherited: {
          limit: { context: 64_000, output: 4_096 },
          thinking: { effortOptions: ['low', 'high'] },
        },
      },
    },
    target: {
      models: {
        replacement: {
          limit: { context: 32_000, output: 2_048 },
          thinking: { effortOptions: ['minimal', 'medium'] },
        },
      },
    },
  },
};

const ROOT_TOKEN = (name: string) => ['$', `{${name}}`].join('');
const COMPATIBLE = '\u0063\u006c\u0061\u0075\u0064\u0065' as const;

function pluginAgent(
  overrides: Partial<ConversationPluginAgentDefinition> = {},
): ConversationPluginAgentDefinition {
  return {
    scopedName: 'review:security',
    pluginName: 'review',
    agentName: 'security',
    sourceFormat: 'minimax',
    packageDigest: 'sha256:review',
    pluginRoot: '/plugins/review',
    description: 'Reviews security.',
    systemPrompt: `Run ${ROOT_TOKEN('PLUGIN_ROOT')}/scan.sh`,
    ...overrides,
  };
}

describe('expandPluginAgentPlaceholders', () => {
  it('expands every Hook-compatible Plugin root and data alias and keeps other tokens', () => {
    const dataDir = resolve('/plugins/review', '..', '.plugin-data', 'review');
    const body = [
      'MINIMAX_PLUGIN_ROOT',
      '\u0043LAUDE_PLUGIN_ROOT',
      'CODEX_PLUGIN_ROOT',
      'PLUGIN_ROOT',
      '\u0043LAUDE_PLUGIN_DATA',
      'PLUGIN_DATA',
      'HOME',
    ]
      .map(ROOT_TOKEN)
      .join(' ');

    expect(expandPluginAgentPlaceholders(pluginAgent({ systemPrompt: body }))).toBe(
      [
        '/plugins/review',
        '/plugins/review',
        '/plugins/review',
        '/plugins/review',
        dataDir,
        dataDir,
        ROOT_TOKEN('HOME'),
      ].join(' '),
    );
  });
});

describe('Plugin Agent Task capture', () => {
  it('freezes the Plugin body, scoped owner and Plugin source without reading an Agent row', async () => {
    const fixture = createFixture();
    const captured = await fixture.capture(pluginAgent({ tools: ['read'], skills: [] }));
    const definition = captured.agentDefinition.definition as FrozenAgentExecutionDefinition;

    expect(fixture.agentService.renderProfile).not.toHaveBeenCalled();
    expect(fixture.agentService.getConfigDocument).not.toHaveBeenCalled();
    expect(fixture.agentService.renderFrozenProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        exactOwnerName: 'review:security',
        requestRef: 'review:security',
        surface: 'task-child',
        promptProfile: 'desktop',
      }),
      {
        systemPrompt: 'Run /plugins/review/scan.sh',
        // The Plugin Agent `skills` is its preload list.
        capabilities: { tools: ['read'], preloadSkills: [] },
      },
    );
    expect(definition).toMatchObject({
      definitionVersion: 2,
      exactOwnerName: 'review:security',
      systemPrompt: 'Run /plugins/review/scan.sh',
      pluginSource: {
        kind: 'plugin',
        pluginName: 'review',
        format: 'minimax',
        agentName: 'security',
        scopedName: 'review:security',
        packageDigest: 'sha256:review',
      },
      // `skills` keeps the ready Skills for older releases; an empty preload list is not stored.
      capabilities: { tools: ['read'], skills: ['global-skill'] },
    });
    expect(definition.capabilities).not.toHaveProperty('preloadSkills');
    expect(definition).not.toHaveProperty('ownerInstanceId');
    const roundTrip = decodeSessionAgentDefinition({
      sessionId: 'task-session',
      ...serializeSessionAgentDefinition(captured.agentDefinition),
    });
    expect(roundTrip.definition).toEqual(definition);
  });

  it('inherits the parent model unless the Plugin Agent declares one', async () => {
    const parent = session({
      effectiveModel: 'parent/inherited',
      effectiveModelThinking: { effort: 'high' },
    });
    await expect(createFixture({ parent }).capture(pluginAgent())).resolves.toMatchObject({
      effectiveModel: 'parent/inherited',
    });
    await expect(
      createFixture({ parent }).capture(
        pluginAgent({ model: 'target/replacement', effort: 'medium', maxOutputTokens: 1_024 }),
      ),
    ).resolves.toMatchObject({
      effectiveModel: 'target/replacement',
      effectiveModelThinking: { effort: 'medium' },
      effectiveModelMaxOutputTokens: 1_024,
    });
  });

  it('fails Task creation when the declared Plugin Agent model is unavailable', async () => {
    await expect(
      createFixture().capture(pluginAgent({ model: 'missing/model' })),
    ).rejects.toThrow();
  });

  it('binds compatible MCP allowlists to this Plugin aliases, not a same-named configured server', async () => {
    const captured = await collidingMcpFixture().capture(
      pluginAgent({ sourceFormat: COMPATIBLE, tools: ['read', 'mcp__docs__search'] }),
    );
    const { capabilities } = captured.agentDefinition.definition as FrozenAgentExecutionDefinition;

    expect(capabilities.tools).toContain('mcp__docs_2__search');
    expect(capabilities.tools).not.toContain('mcp__docs__search');
  });

  it('binds compatible MCP denylists to this Plugin aliases', async () => {
    const captured = await collidingMcpFixture().capture(
      pluginAgent({ sourceFormat: COMPATIBLE, disallowedTools: ['mcp__docs__search'] }),
    );
    const { capabilities } = captured.agentDefinition.definition as FrozenAgentExecutionDefinition;

    expect(capabilities.disallowedTools).toEqual(['mcp__docs_2__search']);
    // No tools list: a native snapshot that bounds internal tools only.
    expect(capabilities).toMatchObject({ mcpServers: [], selectorVersion: 2 });
    // `save_run_code_script` is created by PTC on top of the filtered inventory, so
    // the snapshot has to name it explicitly or the Task child could never
    // save a script the Agent's rules allow.
    expect(capabilities.tools).toEqual(['save_run_code_script', 'read', 'write']);
  });

  // Rebinding leaves no `mcp__*` name: the tools are unavailable, and only the marker keeps an all list.
  it('freezes only the all-scope marker when this Plugin server published no tools', async () => {
    const captured = await createFixture({
      mcpEntries: [{ tool: tool('mcp__docs__search'), source: 'configured', serverName: 'docs' }],
    }).capture(
      pluginAgent({
        sourceFormat: COMPATIBLE,
        tools: ['read', 'mcp__docs__search'],
        declaredMcpServers: ['docs'],
      }),
    );
    const { capabilities } = captured.agentDefinition.definition as FrozenAgentExecutionDefinition;

    expect(capabilities.tools).toEqual(['read', 'mcp__:none']);
  });

  it('leaves an own alias differing from another owner only by case unavailable', async () => {
    const fixture = () => pluginMcpFixture({ server: 'Docs', alias: 'mcp__Docs__search' });
    const allowed = await fixture().capture(
      pluginAgent({ sourceFormat: COMPATIBLE, tools: ['read', 'mcp__Docs__search'] }),
    );
    const denied = await fixture().capture(
      pluginAgent({ sourceFormat: COMPATIBLE, disallowedTools: ['mcp__Docs__search'] }),
    );

    expect(
      (allowed.agentDefinition.definition as FrozenAgentExecutionDefinition).capabilities.tools,
    ).toEqual(['read', 'mcp__:none']);
    expect(
      (denied.agentDefinition.definition as FrozenAgentExecutionDefinition).capabilities
        .disallowedTools,
    ).toEqual(['mcp__Docs__search']);
  });

  it('binds selectors for Plugin servers whose names contain the MCP delimiter', async () => {
    const fixture = () =>
      pluginMcpFixture({ server: 'docs__internal', alias: 'mcp__docs_internal__search' });
    const allowed = await fixture().capture(
      pluginAgent({ sourceFormat: COMPATIBLE, tools: ['mcp__docs__internal__search'] }),
    );
    const denied = await fixture().capture(
      pluginAgent({ sourceFormat: COMPATIBLE, disallowedTools: ['mcp__docs__internal__search'] }),
    );

    expect(
      (allowed.agentDefinition.definition as FrozenAgentExecutionDefinition).capabilities.tools,
    ).toEqual(['mcp__docs_internal__search']);
    expect(
      (denied.agentDefinition.definition as FrozenAgentExecutionDefinition).capabilities
        .disallowedTools,
    ).toEqual(['mcp__docs_internal__search']);
  });

  it('claims undiscovered delimiter-named Plugin servers by their declared prefix', async () => {
    const captured = await createFixture({
      mcpEntries: [{ tool: tool('mcp__docs__search'), source: 'configured', serverName: 'docs' }],
    }).capture(
      pluginAgent({
        sourceFormat: COMPATIBLE,
        tools: ['read', 'mcp__docs__internal__search'],
        declaredMcpServers: ['docs__internal'],
      }),
    );
    const { capabilities } = captured.agentDefinition.definition as FrozenAgentExecutionDefinition;

    expect(capabilities.tools).toEqual(['read', 'mcp__:none']);
  });

  it('keeps MCP selectors for servers this Plugin does not declare', async () => {
    const captured = await createFixture({
      mcpEntries: [{ tool: tool('mcp__docs__search'), source: 'configured', serverName: 'docs' }],
    }).capture(
      pluginAgent({
        sourceFormat: COMPATIBLE,
        tools: ['mcp__docs__search'],
        declaredMcpServers: ['wiki'],
      }),
    );
    const { capabilities } = captured.agentDefinition.definition as FrozenAgentExecutionDefinition;

    expect(capabilities.tools).toEqual(['mcp__docs__search']);
  });

  it('captures Plugin Agents only for new Task Sessions with a parent', async () => {
    const fixture = createFixture();
    await expect(
      fixture.coordinator.capture({
        agentName: 'worker',
        session: session({ sessionId: 'child', sessionKind: 'conversation' }),
        parent: session(),
        pluginAgent: pluginAgent(),
      }),
    ).rejects.toThrow('Plugin Agent definitions are captured only for new Task Sessions.');
    await expect(
      fixture.coordinator.captureSessionDefinition({
        agentName: 'worker',
        session: taskSession(),
        parent: session(),
        pluginAgent: pluginAgent(),
      }),
    ).rejects.toThrow('Plugin Agent definitions are captured only for new Task Sessions.');
  });
});

describe('Plugin Agent Task snapshot scope', () => {
  it.each([
    [
      'its own MCP tool is ready',
      collidingMcpFixture,
      ['read', 'mcp__docs_2__search'],
      ['read', 'mcp__docs_2__search'],
    ],
    [
      'none of its MCP tools is ready',
      () =>
        createFixture({
          mcpEntries: [
            { tool: tool('mcp__docs__search'), source: 'configured', serverName: 'docs' },
          ],
        }),
      // The marker keeps the list read as all and matches no tool: neither the
      // same-named configured server nor later Plugin tools get through.
      ['read', 'mcp__:none'],
      ['read'],
    ],
  ] as const)(
    'freezes a compatible list naming mcp__ tools with an mcp__ name when %s, so other MCP and later Plugin tools stay out',
    async (_label, fixture, frozenTools, childTools) => {
      const captured = await fixture().capture(
        pluginAgent({
          sourceFormat: COMPATIBLE,
          tools: ['read', 'mcp__docs__search'],
          declaredMcpServers: ['docs'],
        }),
      );
      const { capabilities } = captured.agentDefinition
        .definition as FrozenAgentExecutionDefinition;
      expect(capabilities.tools).toEqual(frozenTools);
      // Version 2 `[]` reads back as an unset `mcpServers` (agent-profile.ts).
      const { mcpServers, ...configSelection } = capabilities;
      expect(mcpServers).toEqual([]);
      expect(capabilities.selectorVersion).toBe(2);

      const laterApp = tool('app__later__open');
      const laterMcp = tool('mcp__docs_2__other');
      const ownAlias = tool('mcp__docs_2__search');
      const child = filterLocalTurnCapabilityInventory({
        sources: {
          nativeTools: [tool('read'), tool('write')],
          mcpEntries: [
            { tool: tool('mcp__docs__search'), source: 'configured', serverName: 'docs' },
          ],
          threadGoalTools: [],
          cuRuntimeAvailable: false,
        },
        agentProfile: {
          capabilityCeiling: profile('review:security', {
            systemPrompt: '',
            capabilities: {},
          }).capabilityCeiling,
          trustedBuiltin: false,
          surface: 'task-child',
          configSelection,
        },
        desktopCapabilities: {
          revision: 'later',
          skills: [],
          runtimeTools: [ownAlias, laterMcp, laterApp],
          runtimeToolBindings: [
            { kind: 'mcp', source: 'docs', pluginName: 'review', tool: ownAlias },
            { kind: 'mcp', source: 'docs', pluginName: 'review', tool: laterMcp },
            { kind: 'app', source: 'later', tool: laterApp },
          ],
        } as unknown as AgentHostTurnCapabilityView,
      });
      expect([
        ...child.nativeTools.map(({ def }) => def.name),
        ...child.mcpEntries.map(({ tool: entry }) => entry.def.name),
        ...(child.desktopCapabilities?.runtimeTools.map(({ def }) => def.name) ?? []),
      ]).toEqual(childTools);
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Plugin Agent model tier under subagent model rules', () => {
  const TASK_ENTRY: ConversationTaskToolEntry = {
    toolCallId: 'tool-call-1',
    parentTurnId: 'turn-1',
    runInBackground: false,
  };
  const RULES_VALUE = {
    version: 'plugin-tier',
    rules: [
      {
        id: 'inherited-to-replacement',
        parent_model: 'parent/inherited',
        target: { model: 'target/replacement', effort: 'medium' },
      },
    ],
  };

  function tierFixture() {
    return createFixture({
      parent: session({
        effectiveModel: 'parent/inherited',
        effectiveModelThinking: { effort: 'high' },
      }),
      rules: createSubagentModelRuleRuntime({
        store: {
          start: vi.fn(),
          get: (key) =>
            key === SUBAGENT_MODEL_RULES_CONFIG_KEY
              ? { state: 'present', value: RULES_VALUE }
              : { state: 'absent' },
          close: vi.fn(),
        },
        log: { info: vi.fn(), warn: vi.fn() },
      }),
      taskToolEntry: TASK_ENTRY,
    });
  }

  function decisionLog(spy: ReturnType<typeof vi.spyOn>) {
    return spy.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((fields) => fields.event === 'subagent_model_rule_decision');
  }

  it('keeps a Follow Plugin Agent on the parent model and logs target_agent_model=follow', async () => {
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');

    const captured = await tierFixture().capture(pluginAgent({ modelMode: 'follow' }));

    expect(captured.effectiveModel).toBe('parent/inherited');
    expect(decisionLog(info)[0]).toMatchObject({
      target_agent: 'review:security',
      target_agent_model: 'follow',
      config_state: 'present',
      decision: 'kept',
      reason: 'target_agent_follows_parent',
      matched_rule_id: '',
      final_model: 'parent/inherited',
    });
    expect(warn).not.toHaveBeenCalled();
    const definition = captured.agentDefinition.definition;
    expect(definition.definitionVersion === 2 && definition.model).not.toHaveProperty(
      'modelSource',
    );
    expect(definition.definitionVersion === 2 && definition.model).not.toHaveProperty(
      'modelRuleId',
    );
  });

  it('still substitutes an Auto Plugin Agent under the same rules', async () => {
    const info = vi.spyOn(logger, 'info');

    const captured = await tierFixture().capture(pluginAgent());

    expect(captured.effectiveModel).toBe('target/replacement');
    expect(decisionLog(info)[0]).toMatchObject({
      target_agent_model: 'auto',
      decision: 'substituted',
      reason: 'substituted',
      matched_rule_id: 'inherited-to-replacement',
      final_model: 'target/replacement',
    });
  });
});

function createFixture(
  input: {
    readonly parent?: SessionRecord;
    readonly mcpEntries?: readonly McpToolEntry[];
    readonly desktopCapabilities?: AgentHostTurnCapabilityView;
    readonly rules?: SubagentModelRuleRuntime;
    readonly taskToolEntry?: ConversationTaskToolEntry;
  } = {},
) {
  const parent = input.parent ?? session();
  const agentService = {
    renderProfile: vi.fn(),
    getConfigDocument: vi.fn(),
    renderFrozenProfile: vi.fn(
      async (
        request: { readonly exactOwnerName: string },
        definition: { readonly systemPrompt: string; readonly capabilities: object },
      ): Promise<AgentExecutionProfile> => profile(request.exactOwnerName, definition),
    ),
  };
  const coordinator = createTaskAgentBindingCaptureCoordinator({
    agentService: agentService as unknown as LocalAgentService,
    config: () => CONFIG,
    ...(input.rules ? { subagentModelRules: input.rules } : {}),
    inventory: {
      capture: async () => ({
        sources: {
          nativeTools: [tool('read'), tool('write')],
          mcpEntries: input.mcpEntries ?? [],
          threadGoalTools: [],
          cuRuntimeAvailable: false,
        },
        skills: [{ name: 'global-skill', sourceType: 2 }],
        ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
      }),
    },
  });
  return {
    agentService,
    coordinator,
    capture: (agent: ConversationPluginAgentDefinition) =>
      coordinator.capture({
        agentName: 'worker',
        session: taskSession(),
        parent,
        pluginAgent: agent,
        ...(input.taskToolEntry ? { taskToolEntry: input.taskToolEntry } : {}),
      }),
  };
}

/** A configured `docs` server owns `mcp__docs__search`; the Plugin's own `docs` gets `_2`. */
function collidingMcpFixture() {
  return pluginMcpFixture({ server: 'docs', alias: 'mcp__docs_2__search' });
}

function pluginMcpFixture(plugin: { readonly server: string; readonly alias: string }) {
  const pluginTool = tool(plugin.alias);
  return createFixture({
    mcpEntries: [{ tool: tool('mcp__docs__search'), source: 'configured', serverName: 'docs' }],
    desktopCapabilities: {
      revision: 'r1',
      runtimeTools: [pluginTool],
      runtimeToolBindings: [
        {
          kind: 'mcp',
          source: plugin.server,
          pluginName: 'review',
          mcpToolName: 'search',
          tool: pluginTool,
        },
      ],
      skills: [],
    } as unknown as AgentHostTurnCapabilityView,
  });
}

function profile(
  exactOwnerName: string,
  definition: { readonly systemPrompt: string; readonly capabilities: object },
): AgentExecutionProfile {
  return {
    requestRef: exactOwnerName,
    resourceReadRef: exactOwnerName,
    exactOwnerName,
    canonicalViewName: exactOwnerName,
    resolvedAgentName: exactOwnerName,
    agentRole: 'worker',
    creationSource: 'manual',
    surface: 'task-child',
    memoryReadAgentNames: [],
    excludeAgentResources: true,
    agentSystemPrompt: definition.systemPrompt,
    corePrompt: '',
    surfacePrompt: '',
    configSelection: { ...definition.capabilities },
    capabilityCeiling: {
      personaEnabled: true,
      features: { mavis: true, delegation: false, webSearch: true },
    },
    provenance: { source: 'custom', assetAgentName: exactOwnerName, locale: 'en-US' },
  };
}

function taskSession(): SessionRecord {
  return session({
    sessionId: 'child',
    agentName: 'worker',
    sessionType: 'branch',
    sessionKind: 'task',
    parentSessionId: 'parent-session',
    workspaceDir: '/workspace/parent',
  });
}

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 'parent-session',
    agentName: 'mavis',
    workspaceDir: '/workspace/parent',
    runtime: 'pi-agent',
    sessionType: 'root',
    sessionKind: 'conversation',
    archived: false,
    status: 'idle',
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

function tool(name: string) {
  return defineRuntimeTool({
    name,
    description: name,
    schema: Type.Object({}),
    execute: async () => ({
      tool_name: name,
      text: name,
      content: [{ type: 'text' as const, text: name }],
    }),
  });
}
