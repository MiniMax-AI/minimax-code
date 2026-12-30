import { describe, expect, it, vi } from 'vitest';
import { TuiRuntimeAdapter } from '../../src/runtime/adapter.js';
import { LIGHTWEIGHT_SESSION_PURPOSE } from '@mavis/shared/mcode-context-mode';

describe('TuiRuntimeAdapter process-local facades', () => {
  it('marks only newly created root Sessions as lightweight', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created' }));
    const adapter = new TuiRuntimeAdapter(
      {
        listModels: vi.fn(async () => []),
        createSession,
      } as never,
      { contextMode: 'lightweight' },
    );

    await adapter.createSession({ workspaceDir: '/workspace' });
    await adapter.createSession({
      workspaceDir: '/workspace',
      parentSessionId: 'parent',
      purpose: 'local-task:child',
    });

    expect(createSession).toHaveBeenNthCalledWith(1, {
      name: 'mavis',
      workspaceDir: '/workspace',
      purpose: LIGHTWEIGHT_SESSION_PURPOSE,
    });
    expect(createSession).toHaveBeenNthCalledWith(2, {
      name: 'mavis',
      workspaceDir: '/workspace',
      parentSessionId: 'parent',
      purpose: 'local-task:child',
    });
  });

  it('leaves the standard Session creation request byte-for-byte unchanged', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created' }));
    const adapter = new TuiRuntimeAdapter({
      listModels: vi.fn(async () => []),
      createSession,
    } as never);

    await adapter.createSession({ workspaceDir: '/workspace', title: 'hello' });

    expect(JSON.stringify(createSession.mock.calls[0]?.[0])).toBe(
      '{"name":"mavis","workspaceDir":"/workspace","title":"hello"}',
    );
  });

  it('preserves the persisted mode when reopening Sessions regardless of launch mode', async () => {
    const reopenedLightweight = new TuiRuntimeAdapter({
      getSession: vi.fn(async () => ({
        session: {
          sessionId: 'lightweight',
          purpose: LIGHTWEIGHT_SESSION_PURPOSE,
        },
      })),
    } as never);
    const reopenedStandardFromLightweightLaunch = new TuiRuntimeAdapter(
      {
        getSession: vi.fn(async () => ({
          session: { sessionId: 'standard' },
        })),
      } as never,
      { contextMode: 'lightweight' },
    );

    await expect(reopenedLightweight.getSession('lightweight')).resolves.toMatchObject({
      purpose: LIGHTWEIGHT_SESSION_PURPOSE,
    });
    await expect(
      reopenedStandardFromLightweightLaunch.getSession('standard'),
    ).resolves.not.toHaveProperty('purpose');
  });

  it('projects active and recent terminal Runtime background work for the [V] machine status', async () => {
    const listBackgroundTasks = vi.fn(async (input: { statuses?: readonly string[] }) =>
      input.statuses?.includes('succeeded')
        ? [
            {
              taskId: 'bg-failed',
              kind: 'bash' as const,
              status: 'failed' as const,
              ownerSessionId: 'session-1',
              description: 'build docs',
              metadata: { command: 'pnpm build\necho complete' },
              createdAt: 100,
              updatedAt: 300,
              startedAt: 120,
              endedAt: 280,
              lastError: { message: 'exit code 1' },
              notification: { state: 'pending' as const },
            },
            {
              taskId: 'agent-finished',
              kind: 'subagent' as const,
              status: 'succeeded' as const,
              ownerSessionId: 'session-1',
              description: 'review changes',
              metadata: { childSessionId: 'child-1', subTurnId: 'turn-child' },
              createdAt: 95,
              updatedAt: 260,
              endedAt: 260,
              notification: { state: 'settled' as const, turnId: 'turn-delivery' },
            },
            {
              taskId: 'bg-delivered',
              kind: 'bash' as const,
              status: 'succeeded' as const,
              ownerSessionId: 'session-1',
              description: 'build docs successfully',
              createdAt: 90,
              updatedAt: 250,
              startedAt: 100,
              endedAt: 220,
              deliveredAt: 250,
            },
          ]
        : [
            {
              taskId: 'bg-running',
              kind: 'bash' as const,
              status: 'running' as const,
              ownerSessionId: 'session-1',
              description: 'pnpm test',
              metadata: { command: 'pnpm test', executionMode: 'managed_foreground' },
              createdAt: 100,
              updatedAt: 200,
              startedAt: 110,
            },
          ],
    );
    const adapter = new TuiRuntimeAdapter({ listBackgroundTasks } as never);

    await expect(
      adapter.listBackgroundTasks('session-1', { machineStatus: true }),
    ).resolves.toEqual([
      {
        taskId: 'bg-failed',
        kind: 'bash',
        status: 'failed',
        ownerSessionId: 'session-1',
        description: 'build docs',
        command: 'pnpm build\necho complete',
        createdAtMs: 100,
        updatedAtMs: 300,
        startedAtMs: 120,
        endedAtMs: 280,
        lastError: 'exit code 1',
        notification: { state: 'pending' },
      },
      {
        taskId: 'agent-finished',
        kind: 'subagent',
        status: 'succeeded',
        ownerSessionId: 'session-1',
        description: 'review changes',
        createdAtMs: 95,
        updatedAtMs: 260,
        endedAtMs: 260,
        childSessionId: 'child-1',
        notification: { state: 'settled', turnId: 'turn-delivery' },
      },
      {
        taskId: 'bg-delivered',
        kind: 'bash',
        status: 'succeeded',
        ownerSessionId: 'session-1',
        description: 'build docs successfully',
        createdAtMs: 90,
        updatedAtMs: 250,
        startedAtMs: 100,
        endedAtMs: 220,
        deliveredAtMs: 250,
      },
      {
        taskId: 'bg-running',
        kind: 'bash',
        status: 'running',
        ownerSessionId: 'session-1',
        description: 'pnpm test',
        command: 'pnpm test',
        createdAtMs: 100,
        updatedAtMs: 200,
        startedAtMs: 110,
        foreground: true,
      },
    ]);
    expect(listBackgroundTasks).toHaveBeenNthCalledWith(1, {
      ownerSessionId: 'session-1',
      statuses: ['queued', 'running', 'stopping'],
      kinds: ['bash', 'subagent', 'workflow', 'custom'],
      includeNotification: true,
      limit: 100,
    });
    expect(listBackgroundTasks).toHaveBeenNthCalledWith(2, {
      ownerSessionId: 'session-1',
      statuses: ['succeeded', 'failed', 'canceled', 'lost'],
      kinds: ['bash', 'subagent', 'workflow', 'custom'],
      includeNotification: true,
      limit: 100,
    });
  });

  it('lists only bash/workflow/custom Tasks without notification receipts outside the [V] machine status', async () => {
    const listBackgroundTasks = vi.fn(async () => []);
    const adapter = new TuiRuntimeAdapter({ listBackgroundTasks } as never);

    await adapter.listBackgroundTasks('session-1');

    for (const [query] of listBackgroundTasks.mock.calls as unknown as [
      Record<string, unknown>,
    ][]) {
      expect(query).toMatchObject({ kinds: ['bash', 'workflow', 'custom'] });
      expect(query).not.toHaveProperty('includeNotification');
    }
    expect(listBackgroundTasks).toHaveBeenCalledTimes(2);
  });

  it.each([42, { source: 'echo hidden' }])(
    'does not treat non-string command metadata as Bash source: %s',
    async (command) => {
      const adapter = new TuiRuntimeAdapter({
        listBackgroundTasks: vi.fn(async () => [
          {
            taskId: 'legacy',
            kind: 'bash',
            status: 'succeeded',
            ownerSessionId: 'root',
            description: 'legacy command...',
            createdAt: 1,
            updatedAt: 2,
            metadata: { command },
          },
        ]),
      } as never);
      expect(await adapter.listBackgroundTasks('root')).toEqual([
        expect.objectContaining({ description: 'legacy command...' }),
      ]);
      expect((await adapter.listBackgroundTasks('root'))[0]).not.toHaveProperty('command');
    },
  );

  it('reattaches a foreground Turn without asking resumeSession to drain the Queue', async () => {
    const cliService = {
      resumeSession: vi.fn(async () => ({
        ok: true as const,
        source: [{ dataJson: '[DONE]' }],
      })),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);
    const events = [];

    for await (const event of adapter.watchSessionTurn(
      'session-1',
      'turn-queued',
      new AbortController().signal,
      { afterMsgId: 'message-1' },
    )) {
      events.push(event);
    }

    expect(cliService.resumeSession).toHaveBeenCalledWith(
      {
        id: 'session-1',
        afterMsgId: 'message-1',
      },
      { signal: expect.any(AbortSignal) },
    );
    expect(events).toEqual([{ type: 'done', turnId: 'turn-queued' }]);
  });

  it('uses the process-local Goal facade with TUI attachment snapshots', async () => {
    const goal = {
      goalId: 'goal-1',
      sessionId: 'session-1',
      objective: 'Ship TUI Goal support',
      status: 'active' as const,
      createdAt: 10,
      updatedAt: 20,
      tokensUsed: 0,
      turnsUsed: 0,
      timeUsedSeconds: 0,
      tokenBudget: null,
      statusReason: null,
      hasKickoffAttachments: true,
    };
    const cliService = {
      isGoalEnabled: vi.fn(() => true),
      getGoal: vi.fn(async () => goal),
      createGoal: vi.fn(async () => goal),
      patchGoal: vi.fn(async () => ({ ...goal, status: 'paused' as const })),
      clearGoal: vi.fn(async () => true),
      getRunningGoalTurnId: vi.fn(() => 'turn-goal'),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);

    expect(adapter.isGoalEnabled()).toBe(true);
    await expect(adapter.getGoal('session-1')).resolves.toBe(goal);
    await expect(
      adapter.createGoal({
        sessionId: 'session-1',
        objective: goal.objective,
        tokenBudget: 50_000,
        attachments: [
          {
            type: 'file',
            filePath: '/repo/spec.md',
            fileName: 'spec.md',
            mimeType: 'text/markdown',
            sizeBytes: 100,
          },
        ],
      }),
    ).resolves.toBe(goal);
    await expect(
      adapter.patchGoal('session-1', {
        status: 'paused',
        tokenBudget: null,
      }),
    ).resolves.toMatchObject({ status: 'paused' });
    await expect(adapter.clearGoal('session-1')).resolves.toBe(true);
    expect(adapter.runningGoalTurnId('session-1')).toBe('turn-goal');
    expect(cliService.getRunningGoalTurnId).toHaveBeenCalledWith('session-1');
    expect(cliService.createGoal).toHaveBeenCalledWith({
      sessionId: 'session-1',
      objective: goal.objective,
      tokenBudget: 50_000,
      kickoffAttachments: [
        {
          type: 'file',
          filePath: '/repo/spec.md',
          fileName: 'spec.md',
          mimeType: 'text/markdown',
        },
      ],
    });
    expect(cliService.patchGoal).toHaveBeenCalledWith('session-1', {
      status: 'paused',
      tokenBudget: null,
    });
  });

  it('uses process-local questionnaire and permission facades', async () => {
    const cliService = {
      getPendingQuestionnaire: vi.fn(async () => ({
        request: {
          id: 'question-1',
          schemaVersion: 2,
          presentation: {
            replaceComposer: true,
            showProgress: true,
            allowBackNavigation: true,
          },
          steps: [],
        },
      })),
      replyQuestionnaire: vi.fn(async () => ({ ok: true })),
      dismissQuestionnaire: vi.fn(async () => ({ ok: true })),
      listPendingPermissions: vi.fn(async () => ({
        requests: [
          {
            requestId: 'permission-1',
            sessionId: 'session-1',
            agentName: 'mavis',
            toolName: 'bash',
            ruleContents: ['pnpm test'],
            reason: 'Run the relevant tests',
            allowAlwaysSupported: true,
            createdAt: 1,
          },
        ],
      })),
      replyPermission: vi.fn(async () => ({ success: true })),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);

    await expect(adapter.getPendingQuestionnaire('mavis', 'session-1')).resolves.toMatchObject({
      id: 'question-1',
    });
    await expect(adapter.replyQuestionnaire('mavis', 'question-1', [])).resolves.toBe(true);
    await expect(adapter.dismissQuestionnaire('mavis', 'question-1')).resolves.toBe(true);
    await expect(adapter.listPendingPermissions()).resolves.toEqual([
      expect.objectContaining({ requestId: 'permission-1' }),
    ]);
    await expect(adapter.replyPermission('mavis', 'permission-1', 'allowAlways')).resolves.toBe(
      true,
    );
    expect(cliService.getPendingQuestionnaire).toHaveBeenCalledWith({
      name: 'mavis',
      sessionId: 'session-1',
    });
    expect(cliService.replyQuestionnaire).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'mavis',
        requestId: 'question-1',
        answers: [],
        submittedAt: expect.any(Number),
      }),
    );
    expect(cliService.dismissQuestionnaire).toHaveBeenCalledWith({
      name: 'mavis',
      requestId: 'question-1',
    });
    expect(cliService.replyPermission).toHaveBeenCalledWith({
      name: 'mavis',
      requestId: 'permission-1',
      reply: 1,
    });
  });

  it('uses process-local product capability facades', async () => {
    const cliService = {
      listSkills: vi.fn(async () => ({
        skills: [{ name: 'code-review', enabled: false, sourceKind: 'builtin-global' }],
        hasMore: false,
      })),
      listRuntimeSkills: vi.fn(async () => ({
        skills: [{ name: 'docs', enabled: true }],
        refreshedAt: 123,
      })),
      setSkillEnabled: vi.fn(async () => ({
        ok: true as const,
        name: 'code-review',
        enabled: false,
      })),
      listMcpServers: vi.fn(async () => ({
        servers: [{ name: 'browser', enabled: true }],
      })),
      getSessionUsage: vi.fn(async () => ({
        summary: { totalTokens: 120, turns: 1 },
        rows: [],
      })),
      requestCompaction: vi.fn(async () => ({
        success: true,
        sessionId: 'session-1',
        compactionId: 'compact-1',
      })),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never, { workspaceDir: '/workspace' });

    await expect(adapter.getSessionUsage('session-1')).resolves.toMatchObject({
      summary: { totalTokens: 120 },
    });
    await expect(
      adapter.requestCompaction('session-1', 'mavis', 'keep evidence'),
    ).resolves.toMatchObject({ success: true, compactionId: 'compact-1' });
    await expect(adapter.listSkills('mavis', 'docs')).resolves.toMatchObject({
      skills: [expect.objectContaining({ name: 'docs' })],
      hasMore: false,
    });
    await expect(adapter.listManageableSkills('mavis')).resolves.toMatchObject({
      skills: [
        expect.objectContaining({ name: 'code-review', enabled: false }),
      ],
      hasMore: false,
    });
    await expect(
      adapter.setSkillEnabled({ skillName: 'code-review', enabled: false }),
    ).resolves.toEqual({ ok: true, name: 'code-review', enabled: false });
    await expect(adapter.listMcpServers('browser')).resolves.toEqual([
      expect.objectContaining({ name: 'browser' }),
    ]);

    expect(cliService.getSessionUsage).toHaveBeenCalledWith({ id: 'session-1' });
    expect(cliService.requestCompaction).toHaveBeenCalledWith({
      name: 'mavis',
      id: 'session-1',
      reason: 'ui_request',
      customInstructions: 'keep evidence',
    });
    expect(cliService.listRuntimeSkills).toHaveBeenCalledWith({
      agentName: 'mavis',
      workspaceDir: '/workspace',
      includePluginSkills: true,
    });
    expect(cliService.listMcpServers).toHaveBeenCalledWith({ keyword: 'browser' });
  });

  it('projects Runtime-owned Plugin catalogs without exposing generated DTOs', async () => {
    const cliService = {
      listInstalledPlugins: vi.fn(async () => ({
        plugins: [
          {
            name: 'docs',
            displayName: 'Documents',
            source: 1,
            enabled: true,
            capabilities: { appCount: 0, mcpServerCount: 0, skillCount: 1 },
          },
          {
            name: 'notes',
            source: 2,
            enabled: false,
            capabilities: { appCount: 0, mcpServerCount: 1, skillCount: 0 },
          },
          {
            name: 'unknown',
            source: 999,
            enabled: true,
            capabilities: { appCount: 0, mcpServerCount: 0, skillCount: 0 },
          },
        ],
        hasMore: false,
      })),
      listMarketplacePlugins: vi.fn(async () => ({
        plugins: [
          {
            name: 'calendar',
            displayName: 'Calendar',
            installExists: false,
            enabled: false,
            capabilities: { appCount: 1, mcpServerCount: 0, skillCount: 0, agentCount: 2 },
          },
        ],
        hasMore: false,
      })),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);

    await expect(adapter.listInstalledPlugins({ marketplace: 'official' })).resolves.toEqual([
      {
        pluginId: 'docs@official',
        name: 'docs',
        displayName: 'Documents',
        marketplace: 'official',
        installed: true,
        enabled: true,
        capabilities: { appCount: 0, mcpServerCount: 0, skillCount: 1 },
      },
    ]);
    await expect(adapter.listMarketplacePlugins({ marketplace: 'local' })).resolves.toEqual([
      {
        pluginId: 'calendar@local',
        name: 'calendar',
        displayName: 'Calendar',
        marketplace: 'local',
        installed: false,
        enabled: false,
        capabilities: { appCount: 1, mcpServerCount: 0, skillCount: 0, agentCount: 2 },
      },
    ]);
    expect(cliService.listInstalledPlugins).toHaveBeenCalledWith({ limit: 200 });
    expect(cliService.listMarketplacePlugins).toHaveBeenCalledWith({ source: 2, limit: 200 });
  });

  it.each(['FORBIDDEN_BY_CONFIG', 'NOT_AVAILABLE'])(
    'preserves %s without changing saved Plugin state',
    async (unavailableReason) => {
      const plugin = {
        name: 'docs',
        source: 1,
        enabled: true,
        unavailableReason,
        capabilities: { appCount: 0, mcpServerCount: 0, skillCount: 1 },
      };
      const adapter = new TuiRuntimeAdapter({
        listInstalledPlugins: vi.fn(async () => ({ plugins: [plugin] })),
        listMarketplacePlugins: vi.fn(async () => ({
          plugins: [{ ...plugin, installExists: true }],
        })),
      } as never);
      const expected = [
        expect.objectContaining({
          pluginId: 'docs@official',
          installed: true,
          enabled: true,
          unavailableReason,
        }),
      ];

      await expect(adapter.listInstalledPlugins()).resolves.toEqual(expected);
      await expect(adapter.listMarketplacePlugins({ marketplace: 'official' })).resolves.toEqual(
        expected,
      );
    },
  );

  it('routes Plugin mutations and refresh through CliService', async () => {
    const cliService = {
      installPlugin: vi.fn(async () => ({ installExists: true, enabled: true })),
      disablePlugin: vi.fn(async () => ({ installExists: true, enabled: false })),
      uninstallPlugin: vi.fn(async () => ({ installExists: false, enabled: false })),
      refreshPlugins: vi.fn(async () => undefined),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);

    await expect(
      adapter.mutatePlugin({
        action: 'install',
        plugin: { name: 'docs', marketplace: 'official' },
      }),
    ).resolves.toEqual({ installed: true, enabled: true });
    await expect(
      adapter.mutatePlugin({
        action: 'disable',
        plugin: { name: 'notes', marketplace: 'local' },
      }),
    ).resolves.toEqual({ installed: true, enabled: false });
    await expect(
      adapter.mutatePlugin({
        action: 'remove',
        plugin: { name: 'notes', marketplace: 'local' },
      }),
    ).resolves.toEqual({ installed: false, enabled: false });
    await expect(adapter.refreshPlugins()).resolves.toBeUndefined();

    expect(cliService.installPlugin).toHaveBeenCalledWith({
      pluginName: 'docs',
      source: 1,
      marketplace: 'official',
    });
    expect(cliService.disablePlugin).toHaveBeenCalledWith({
      pluginName: 'notes',
      source: 2,
      marketplace: 'local',
    });
    expect(cliService.uninstallPlugin).toHaveBeenCalledWith({
      pluginName: 'notes',
      source: 2,
      marketplace: 'local',
    });
    expect(cliService.refreshPlugins).toHaveBeenCalledOnce();
  });

  it('addresses added-marketplace Plugins by marketplace name', async () => {
    const cliService = {
      listInstalledPlugins: vi.fn(async () => ({
        plugins: [
          {
            name: 'docs',
            source: 2,
            marketplace: 'acme',
            enabled: true,
            capabilities: { appCount: 0, mcpServerCount: 0, skillCount: 1 },
          },
          {
            name: 'notes',
            source: 2,
            enabled: true,
            capabilities: { appCount: 0, mcpServerCount: 0, skillCount: 1 },
          },
        ],
        hasMore: false,
      })),
      listMarketplacePlugins: vi.fn(async () => ({
        plugins: [
          {
            name: 'lint',
            installExists: false,
            enabled: false,
            capabilities: { appCount: 0, mcpServerCount: 0, skillCount: 2 },
          },
        ],
        hasMore: false,
      })),
      enablePlugin: vi.fn(async () => ({ installExists: true, enabled: true })),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);

    await expect(adapter.listInstalledPlugins({ marketplace: 'acme' })).resolves.toEqual([
      expect.objectContaining({ pluginId: 'docs@acme', marketplace: 'acme' }),
    ]);
    await expect(adapter.listInstalledPlugins({ marketplace: 'local' })).resolves.toEqual([
      expect.objectContaining({ pluginId: 'notes@local' }),
    ]);
    await expect(adapter.listMarketplacePlugins({ marketplace: 'acme' })).resolves.toEqual([
      expect.objectContaining({ pluginId: 'lint@acme', marketplace: 'acme', installed: false }),
    ]);
    await adapter.mutatePlugin({
      action: 'enable',
      plugin: { name: 'docs', marketplace: 'acme' },
    });

    expect(cliService.listMarketplacePlugins).toHaveBeenCalledWith({
      marketplace: 'acme',
      limit: 200,
    });
    expect(cliService.enablePlugin).toHaveBeenCalledWith({
      pluginName: 'docs',
      source: 2,
      marketplace: 'acme',
    });
  });

  it('projects Plugin marketplaces and their mutations through CliService', async () => {
    const acme = {
      name: 'acme',
      displayName: 'Acme Plugins',
      source: {
        kind: 3,
        url: 'git@git.example.com:acme/plugins.git',
        ref: 'main',
        sparsePaths: [],
      },
      builtIn: false,
      autoUpdate: true,
      pluginCount: 2,
      installedPlugins: ['docs@acme'],
      lastSyncedAtMs: 1_700_000_000_000,
    };
    const cliService = {
      listPluginMarketplaces: vi.fn(async () => ({
        marketplaces: [
          {
            name: 'official',
            source: { kind: 1 },
            builtIn: true,
            autoUpdate: false,
            installedPlugins: [],
          },
          acme,
          {
            name: 'future',
            source: { kind: 99 },
            builtIn: false,
            autoUpdate: false,
            installedPlugins: [],
          },
        ],
      })),
      addPluginMarketplace: vi.fn(async () => ({ marketplace: acme, alreadyAdded: true })),
      refreshPluginMarketplaces: vi.fn(async () => ({
        marketplaces: [{ ...acme, lastErrorCode: 'PLUGIN_MARKETPLACE_UNREACHABLE' }],
        updatedPlugins: ['lint@acme'],
        failedPlugins: [{ pluginId: 'docs@acme', errorCode: 'PLUGIN_CACHE_BUSY' }],
      })),
      removePluginMarketplace: vi.fn(async () => ({
        removed: false,
        uninstalledPlugins: [],
        failedPlugins: [{ pluginId: 'docs@acme', errorCode: 'PLUGIN_UNINSTALL_FAILED' }],
      })),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);

    await expect(adapter.listPluginMarketplaces()).resolves.toEqual([
      {
        name: 'official',
        builtIn: true,
        source: { kind: 'official' },
        autoUpdate: false,
        installedPlugins: [],
      },
      {
        name: 'acme',
        displayName: 'Acme Plugins',
        builtIn: false,
        source: { kind: 'git', url: 'git@git.example.com:acme/plugins.git', ref: 'main' },
        autoUpdate: true,
        pluginCount: 2,
        installedPlugins: ['docs@acme'],
        lastSyncedAtMs: 1_700_000_000_000,
      },
    ]);
    await expect(
      adapter.addPluginMarketplace({ source: 'acme/plugins', sparsePaths: ['plugins/codex'] }),
    ).resolves.toMatchObject({ alreadyAdded: true, marketplace: { name: 'acme' } });
    await expect(adapter.refreshPluginMarketplaces({ name: 'acme' })).resolves.toEqual({
      marketplaces: [
        expect.objectContaining({ name: 'acme', lastErrorCode: 'PLUGIN_MARKETPLACE_UNREACHABLE' }),
      ],
      updatedPlugins: ['lint@acme'],
      failedPlugins: [{ pluginId: 'docs@acme', errorCode: 'PLUGIN_CACHE_BUSY' }],
    });
    await adapter.refreshPluginMarketplaces();
    await expect(adapter.removePluginMarketplace({ name: 'acme' })).resolves.toEqual({
      removed: false,
      uninstalledPlugins: [],
      failedPlugins: [{ pluginId: 'docs@acme', errorCode: 'PLUGIN_UNINSTALL_FAILED' }],
    });

    expect(cliService.addPluginMarketplace).toHaveBeenCalledWith({
      source: 'acme/plugins',
      sparsePaths: ['plugins/codex'],
    });
    expect(cliService.refreshPluginMarketplaces).toHaveBeenNthCalledWith(1, {
      marketplaceName: 'acme',
    });
    expect(cliService.refreshPluginMarketplaces).toHaveBeenNthCalledWith(2, {});
    expect(cliService.removePluginMarketplace).toHaveBeenCalledWith({ marketplaceName: 'acme' });
  });

  it('reads Runtime events through CliService', async () => {
    const cliService = {
      watchEvents: vi.fn(async function* watchEvents() {
        yield {
          type: 'permission.ask',
          timestamp: 123,
          source: 'local-runtime',
          payload: { requestId: 'permission-1', sessionId: 'session-1' },
        };
      }),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);

    const events = [];
    for await (const event of adapter.watchEvents(new AbortController().signal)) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        type: 'permission.ask',
        timestampMs: 123,
        source: 'local-runtime',
        sessionId: 'session-1',
        request: { requestId: 'permission-1', sessionId: 'session-1' },
      },
    ]);
    expect(cliService.watchEvents).toHaveBeenCalledOnce();
  });

  it('exposes the session-mutation Runtime facade through the adapter', async () => {
    const cliService = {
      listSessionInputSummaries: vi
        .fn()
        .mockResolvedValueOnce({
          summaries: [
            {
              userInput: { msgId: 'msg-user-v1-2', timestamp: 1700000000456 },
            },
          ],
          hasMore: true,
          nextCursor: 'cursor-older',
        })
        .mockResolvedValueOnce({
          summaries: [
            {
              userInput: {
                msgId: 'msg-user-v1-1',
                contentHead: 'first line',
                timestamp: 1700000000000,
              },
              assistantResponse: {
                msgId: 'msg-assistant-v1-1',
                timestamp: 1700000000123,
              },
              fileChangeCount: 2,
            },
          ],
          hasMore: false,
        }),
      getSessionForkOptions: vi.fn(async () => ({
        canFork: true,
        suggestedTitle: 'Fork of: hi',
        nextForkOrdinal: 2,
        sourceTitle: 'hi',
        worktreeVisible: true,
        worktreeEligible: true,
      })),
      forkSession: vi.fn(async () => ({
        session: {
          sessionId: 'child-1',
          agentName: 'mavis',
          title: 'Fork of: hi',
          workspaceDir: '/repo',
        },
        forkOriginMessageId: 'msg-assistant-v1-1',
        sourceDisplayMessageId: 'msg-assistant-v1-1',
        displayRevision: 'rev-1',
        historyRevision: 'hist-1',
      })),
      getSessionRewindPreview: vi.fn(async () => ({
        turns: [
          {
            turnId: 'turn-1',
            files: [{ filePath: '/repo/a.ts', action: 'modify', skipped: false }],
          },
        ],
      })),
      rewindSession: vi.fn(async () => ({
        rewound: true,
        displayRevision: 'disp-1',
        historyRevision: 'hist-1',
        deletedMessageIds: ['msg-user-v1-1'],
        turnDiffRewind: {
          status: 'partial',
          revertedTurnIds: ['turn-1'],
        },
      })),
      editSessionMessage: vi.fn(async () => ({
        rewound: true,
        turnId: 'turn-edit-1',
        userMessageId: 'msg-user-v1-edited',
        displayRevision: 'disp-2',
        historyRevision: 'hist-2',
        deletedMessageIds: ['msg-user-v1-1', 'msg-assistant-v1-1'],
      })),
    };
    const adapter = new TuiRuntimeAdapter(cliService as never);

    await expect(adapter.listSessionInputSummaries('session-1', { limit: 50 })).resolves.toEqual([
      {
        userMessageId: 'msg-user-v1-1',
        assistantMessageId: 'msg-assistant-v1-1',
        contentHead: 'first line',
        timestamp: 1700000000000,
        fileChangeCount: 2,
      },
      {
        userMessageId: 'msg-user-v1-2',
        timestamp: 1700000000456,
        fileChangeCount: 0,
      },
    ]);
    expect(cliService.listSessionInputSummaries).toHaveBeenNthCalledWith(1, {
      id: 'session-1',
      limit: 50,
    });
    expect(cliService.listSessionInputSummaries).toHaveBeenNthCalledWith(2, {
      id: 'session-1',
      limit: 50,
      before: 'cursor-older',
    });

    await expect(adapter.getSessionForkOptions('session-1', 'msg-1')).resolves.toEqual({
      canFork: true,
      suggestedTitle: 'Fork of: hi',
      nextForkOrdinal: 2,
      sourceTitle: 'hi',
      worktreeVisible: true,
      worktreeEligible: true,
    });
    expect(cliService.getSessionForkOptions).toHaveBeenCalledWith({
      id: 'session-1',
      assistantMessageId: 'msg-1',
    });

    await expect(
      adapter.forkSession({
        sessionId: 'session-1',
        assistantMessageId: 'msg-assistant-v1-1',
        clientRequestId: 'fork-req-1',
        title: 'Fork of: hi',
        useSuggestedTitle: false,
        createIsolatedWorktree: true,
      }),
    ).resolves.toEqual({
      session: {
        sessionId: 'child-1',
        agentName: 'mavis',
        title: 'Fork of: hi',
        workspaceDir: '/repo',
      },
      forkOriginMessageId: 'msg-assistant-v1-1',
      sourceDisplayMessageId: 'msg-assistant-v1-1',
      displayRevision: 'rev-1',
      historyRevision: 'hist-1',
    });
    expect(cliService.forkSession).toHaveBeenCalledWith({
      id: 'session-1',
      assistantMessageId: 'msg-assistant-v1-1',
      clientRequestId: 'fork-req-1',
      title: 'Fork of: hi',
      useSuggestedTitle: false,
      createIsolatedWorktree: true,
    });

    await expect(
      adapter.getSessionRewindPreview({
        sessionId: 'session-1',
        userMessageId: 'msg-user-v1-1',
      }),
    ).resolves.toEqual({
      turns: [
        {
          turnId: 'turn-1',
          files: [{ filePath: '/repo/a.ts', action: 'modify', skipped: false }],
        },
      ],
    });
    expect(cliService.getSessionRewindPreview).toHaveBeenCalledWith({
      id: 'session-1',
      userMessageId: 'msg-user-v1-1',
    });

    await expect(
      adapter.rewindSession({
        sessionId: 'session-1',
        userMessageId: 'msg-user-v1-1',
        clientRequestId: 'rewind-1',
        rewindTurnDiff: true,
      }),
    ).resolves.toEqual({
      rewound: true,
      displayRevision: 'disp-1',
      historyRevision: 'hist-1',
      deletedMessageIds: ['msg-user-v1-1'],
      turnDiffRewind: {
        status: 'partial',
        revertedTurnIds: ['turn-1'],
      },
    });
    expect(cliService.rewindSession).toHaveBeenCalledWith({
      id: 'session-1',
      userMessageId: 'msg-user-v1-1',
      clientRequestId: 'rewind-1',
      rewindTurnDiff: true,
    });

    await expect(
      adapter.editSessionMessage({
        sessionId: 'session-1',
        userMessageId: 'msg-user-v1-1',
        clientRequestId: 'edit-1',
        content: 'updated prompt',
        attachments: [
          {
            type: 'file',
            filePath: '/repo/spec.md',
            fileName: 'spec.md',
            mimeType: 'text/markdown',
            sizeBytes: 42,
          },
        ],
        rewindTurnDiff: true,
      }),
    ).resolves.toEqual({
      rewound: true,
      turnId: 'turn-edit-1',
      userMessageId: 'msg-user-v1-edited',
      displayRevision: 'disp-2',
      historyRevision: 'hist-2',
      deletedMessageIds: ['msg-user-v1-1', 'msg-assistant-v1-1'],
    });
    expect(cliService.editSessionMessage).toHaveBeenCalledWith({
      id: 'session-1',
      userMessageId: 'msg-user-v1-1',
      clientRequestId: 'edit-1',
      content: 'updated prompt',
      attachments: [
        {
          meta: {
            attachmentType: 'file',
            fileName: 'spec.md',
            mimeType: 'text/markdown',
            sizeBytes: 42,
          },
          local: { filePath: '/repo/spec.md' },
        },
      ],
      rewindTurnDiff: true,
    });
  });

  it('fails closed when the Runtime omits the forked Session', async () => {
    const adapter = new TuiRuntimeAdapter({
      forkSession: vi.fn(async () => ({})),
    } as never);

    await expect(
      adapter.forkSession({
        sessionId: 'session-1',
        assistantMessageId: 'msg-assistant-v1-1',
        clientRequestId: 'fork-req-1',
      }),
    ).rejects.toThrow('Runtime did not return the created Session.');
  });

  it.each([false, true] as const)(
    'forwards rewindTurnDiff=%s without generating an operation id',
    async (rewindTurnDiff) => {
      const cliService = {
        rewindSession: vi.fn(async (input: { rewindTurnDiff?: boolean }) => ({
          rewound: true,
          turnDiffRewind: { status: 'rewound' },
          rewindTurnDiff: input.rewindTurnDiff,
        })),
      };
      const adapter = new TuiRuntimeAdapter(cliService as never);

      const result = await adapter.rewindSession({
        sessionId: 'session-1',
        userMessageId: 'msg-user-v1-target',
        clientRequestId: 'caller-supplied-op-id',
        ...(rewindTurnDiff ? { rewindTurnDiff: true } : {}),
      });

      expect(result.rewound).toBe(true);
      expect(cliService.rewindSession).toHaveBeenCalledWith({
        id: 'session-1',
        userMessageId: 'msg-user-v1-target',
        clientRequestId: 'caller-supplied-op-id',
        ...(rewindTurnDiff ? { rewindTurnDiff: true } : {}),
      });
    },
  );
});

describe('TuiRuntimeAdapter Plugin Hook Sessions', () => {
  it('drives the Runtime harness Plugin Hook Session lifecycle through CliService', async () => {
    const pluginHookSessions = {
      markNextSessionStart: vi.fn(),
      abortSessionTurn: vi.fn(async () => undefined),
      endSession: vi.fn(async () => undefined),
    };
    const adapter = new TuiRuntimeAdapter({ pluginHookSessions } as never);
    const abortSession = vi.fn(async () => true);

    adapter.markNextPluginHookSessionStart('session-new', 'clear');
    await adapter.abortPluginHookSessionTurn('session-old', abortSession);
    await adapter.endPluginHookSession('session-old', 'resume_other');

    expect(pluginHookSessions.markNextSessionStart).toHaveBeenCalledWith('session-new', 'clear');
    expect(pluginHookSessions.abortSessionTurn).toHaveBeenCalledWith('session-old', abortSession);
    expect(pluginHookSessions.endSession).toHaveBeenCalledWith('session-old', 'resume_other');
  });

  it('is a no-op when the Runtime has no harness Plugin Hook lifecycle', async () => {
    const adapter = new TuiRuntimeAdapter({} as never);

    expect(() => adapter.markNextPluginHookSessionStart('session', 'clear')).not.toThrow();
    await expect(
      adapter.abortPluginHookSessionTurn(
        'session',
        vi.fn(async () => true),
      ),
    ).resolves.toBeUndefined();
    await expect(adapter.endPluginHookSession('session', 'clear')).resolves.toBeUndefined();
  });
});
