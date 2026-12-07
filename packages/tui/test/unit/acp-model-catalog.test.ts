import * as acp from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import type { TuiModel, TuiModelSelection, TuiSession } from '../../src/runtime/port.js';

function createCatalogRuntime(initialModels: readonly TuiModel[]) {
  let sessionSeq = 0;
  const persistedSessions = new Map<string, TuiSession>();
  const listModels = vi.fn(async (sessionId?: string) => {
    const session = sessionId ? persistedSessions.get(sessionId) : undefined;
    if (!session?.model?.providerId || !session.model.modelId) {
      return initialModels.map((model) => ({ ...model }));
    }
    return initialModels.map((model) => {
      const selected =
        model.providerId === session.model?.providerId && model.modelId === session.model.modelId;
      return {
        ...model,
        selected,
        ...(selected && session.model?.variant !== undefined
          ? { variant: session.model.variant }
          : {}),
        ...(selected && session.model?.thinking ? { thinking: session.model.thinking } : {}),
      };
    });
  });
  const selectSessionModel = vi.fn(async (selection: TuiModelSelection, sessionId: string) => {
    const existing = persistedSessions.get(sessionId) ?? {
      sessionId,
      workspaceDir: '/workspace',
    };
    const sameModel =
      existing.model?.providerId === selection.providerId &&
      existing.model.modelId === selection.modelId;
    const thinkingOff = selection.variant === '' || selection.variant === 'none-thinking';
    const preservedThinking =
      !thinkingOff && selection.thinking === undefined && sameModel
        ? existing.model?.thinking
        : selection.thinking;
    persistedSessions.set(sessionId, {
      ...existing,
      model: {
        providerId: selection.providerId,
        modelId: selection.modelId,
        ...(selection.variant !== undefined ? { variant: selection.variant } : {}),
        ...(preservedThinking ? { thinking: preservedThinking } : {}),
      },
    });
    return true;
  });
  const runtime = {
    newSessionId: vi.fn(() => `session-${String(++sessionSeq)}`),
    createSession: vi.fn(
      async ({ workspaceDir, sessionId }: { workspaceDir: string; sessionId?: string }) => {
        const created: TuiSession = { sessionId: sessionId ?? 'session-1', workspaceDir };
        persistedSessions.set(created.sessionId, created);
        return created;
      },
    ),
    configureSessionMcpServers: vi.fn(async () => undefined),
    clearSessionMcpServers: vi.fn(async () => undefined),
    deleteSession: vi.fn(async (sessionId: string) => {
      persistedSessions.delete(sessionId);
    }),
    listSessionPage: vi.fn(async () => ({ sessions: [], hasMore: false })),
    getSession: vi.fn(async (sessionId: string) => {
      return persistedSessions.get(sessionId) ?? { sessionId, workspaceDir: '/workspace' };
    }),
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    getAccountStatus: vi.fn(async () => ({ status: 'ready' as const, warnings: [] })),
    getRuntimeDiagnostics: vi.fn(async () => ({ warnings: [] })),
    getContextSnapshot: vi.fn(async () => ({ status: 'empty' as const })),
    getSessionUsage: vi.fn(async () => ({})),
    listSkills: vi.fn(async () => ({})),
    listMcpServers: vi.fn(async () => []),
    requestCompaction: vi.fn(async () => ({ success: true })),
    getPlanModeCapabilities: vi.fn(async () => ({ entryEnabled: true })),
    getPermissionMode: vi.fn(async () => 'auto' as const),
    setPermissionMode: vi.fn(async (mode) => mode),
    listModels,
    selectModel: vi.fn(async () => true),
    selectSessionModel,
    upsertMiniMaxApiKey: vi.fn(async () => undefined),
    sendMessage: vi.fn(async function* sendMessageStream() {
      yield { type: 'session-status', status: 'finished' } as const;
    }),
    abortSession: vi.fn(async () => true),
    watchSessionTurn: vi.fn(() => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true as const, value: undefined }),
      }),
    })),
    steer: vi.fn(async () => ({ turnId: 'turn-1', mode: 'steered' as const })),
    listQueuedMessages: vi.fn(async () => []),
    enqueueMessage: vi.fn(async () => ({ itemId: 'q-1', position: 1 })),
    updateQueuedMessageContent: vi.fn(async () => undefined),
    deleteQueuedMessage: vi.fn(async () => undefined),
    steerQueuedMessage: vi.fn(async () => ({ queueItemId: 'q-1', turnId: 'turn-1' })),
    isGoalEnabled: vi.fn(() => false),
    getGoal: vi.fn(async () => undefined),
    createGoal: vi.fn(),
    patchGoal: vi.fn(),
    clearGoal: vi.fn(async () => true),
    getDelegationSnapshot: vi.fn(async (rootSessionId: string) => ({
      schemaVersion: 1 as const,
      rootSessionId,
      members: [],
    })),
    stopDelegation: vi.fn(),
    getActiveRun: vi.fn(async (sessionId: string) => ({
      schemaVersion: 1 as const,
      sessionId,
      state: 'idle' as const,
      actions: { steer: false },
    })),
    getSessionForkOptions: vi.fn(async () => ({
      canFork: true,
      worktreeVisible: false,
      worktreeEligible: false,
    })),
    forkSession: vi.fn(async () => ({
      session: { sessionId: 'session-fork', workspaceDir: '/workspace' },
    })),
    replyPermission: vi.fn(async () => true),
    replyQuestionnaire: vi.fn(async () => true),
    dismissQuestionnaire: vi.fn(async () => true),
    watchEvents: vi.fn((signal?: AbortSignal) => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await new Promise<void>((resolve) => {
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { done: true as const, value: undefined };
        },
      }),
    })),
  } as unknown as TuiAcpRuntime;
  return { runtime: runtime as TuiAcpRuntime, listModels, selectSessionModel, persistedSessions };
}

const OFFICIAL_MODELS: readonly TuiModel[] = [
  {
    providerId: 'minimax',
    providerName: 'MiniMax',
    modelId: 'MiniMax-M4',
    displayName: 'M4',
    selected: false,
    variant: 'thinking',
    supportedVariants: ['', 'thinking'],
    thinkingConfig: { mode: 'forced_on' },
    effortOptions: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'default',
  },
  {
    providerId: 'minimax',
    providerName: 'MiniMax',
    modelId: 'MiniMax-M3.1-Flash',
    displayName: 'M3.1-Flash',
    selected: true,
    variant: 'thinking',
    supportedVariants: ['', 'thinking'],
    thinkingConfig: { mode: 'forced_on' },
    effortOptions: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'default',
  },
  {
    providerId: 'minimax',
    providerName: 'MiniMax',
    modelId: 'MiniMax-M3',
    displayName: 'M3',
    selected: false,
    variant: 'thinking',
    supportedVariants: ['', 'thinking'],
    thinkingConfig: { mode: 'switchable', defaultValue: 'true' },
  },
];

describe('ACP model catalog and per-model effort levels', () => {
  it('declares canonical models catalog and single forced_on M4 entry in session/new, load, resume, and fork', async () => {
    const { runtime, persistedSessions } = createCatalogRuntime(OFFICIAL_MODELS);
    persistedSessions.set('session-existing', {
      sessionId: 'session-existing',
      workspaceDir: '/workspace',
      model: {
        providerId: 'minimax',
        modelId: 'MiniMax-M4',
        variant: 'thinking',
        thinking: { effort: 'xhigh' },
      },
    });
    const agent = createTuiAcpAgent({ runtime, version: '0.8.2' });
    const client = acp.client({ name: 'multica' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = (await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      })) as acp.NewSessionResponse & {
        models?: {
          currentModelId: string;
          availableModels: Array<{
            modelId: string;
            name: string;
            _meta?: Record<string, unknown>;
          }>;
        };
      };

      expect(created.models).toEqual({
        currentModelId: 'minimax/MiniMax-M3.1-Flash',
        availableModels: [
          expect.objectContaining({
            modelId: 'minimax/MiniMax-M4',
            name: 'M4',
            _meta: {
              'minimax-code/model': expect.objectContaining({
                providerId: 'minimax',
                modelId: 'MiniMax-M4',
                thinking: {
                  mode: 'forced_on',
                  defaultEffort: 'default',
                  effortOptions: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
                },
              }),
            },
          }),
          expect.objectContaining({
            modelId: 'minimax/MiniMax-M3.1-Flash',
            name: 'M3.1-Flash',
          }),
          expect.objectContaining({
            modelId: 'minimax/MiniMax-M3#none-thinking',
            name: 'M3',
          }),
          expect.objectContaining({
            modelId: 'minimax/MiniMax-M3#thinking',
            name: 'M3 · thinking',
          }),
        ],
      });

      const modelOption = created.configOptions?.find((opt) => opt.id === 'model');
      expect(modelOption).toMatchObject({
        type: 'select',
        id: 'model',
        category: 'model',
        currentValue: 'minimax/MiniMax-M3.1-Flash',
        options: [
          expect.objectContaining({ value: 'minimax/MiniMax-M4', name: 'M4' }),
          expect.objectContaining({ value: 'minimax/MiniMax-M3.1-Flash', name: 'M3.1-Flash' }),
          expect.objectContaining({ value: 'minimax/MiniMax-M3#none-thinking', name: 'M3' }),
          expect.objectContaining({ value: 'minimax/MiniMax-M3#thinking', name: 'M3 · thinking' }),
        ],
      });

      const loaded = (await connection.request(acp.methods.agent.session.load, {
        sessionId: 'session-existing',
        cwd: '/workspace',
        mcpServers: [],
      })) as acp.LoadSessionResponse & { models?: { currentModelId: string } };
      expect(loaded.models?.currentModelId).toBe('minimax/MiniMax-M4');
      expect(loaded.configOptions).toContainEqual(
        expect.objectContaining({ id: 'thinkingEffort', currentValue: 'xhigh' }),
      );

      const resumed = (await connection.request(acp.methods.agent.session.resume, {
        sessionId: 'session-existing',
        cwd: '/workspace',
        mcpServers: [],
      })) as acp.ResumeSessionResponse & { models?: { currentModelId: string } };
      expect(resumed.models?.currentModelId).toBe('minimax/MiniMax-M4');
    });
  });

  it('supports session/set_model for per-model effort probing and execution on M4', async () => {
    const { runtime, selectSessionModel } = createCatalogRuntime(OFFICIAL_MODELS);
    const updates: acp.SessionNotification[] = [];
    const agent = createTuiAcpAgent({ runtime, version: '0.8.2', createTurnId: () => 'turn-m4' });
    const client = acp
      .client({ name: 'multica-discovery' })
      .onNotification(acp.methods.client.session.update, ({ params }) => updates.push(params));

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });

      const switchedToM4 = await connection.request<{
        models?: { currentModelId: string };
        configOptions: acp.SessionConfigOption[];
      }>('session/set_model', {
        sessionId: session.sessionId,
        modelId: 'minimax/MiniMax-M4',
      });
      expect(switchedToM4.models?.currentModelId).toBe('minimax/MiniMax-M4');
      expect(switchedToM4.configOptions).toContainEqual(
        expect.objectContaining({
          id: 'thinkingEffort',
          category: 'thought_level',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Xhigh' },
            { value: 'max', name: 'Max' },
          ],
        }),
      );

      const effortApplied = await connection.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: 'thinkingEffort',
        value: 'high',
      });
      expect(effortApplied.configOptions).toContainEqual(
        expect.objectContaining({ id: 'thinkingEffort', currentValue: 'high' }),
      );

      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Run on M4' }],
      });
    });

    expect(selectSessionModel).toHaveBeenCalledWith(
      {
        providerId: 'minimax',
        modelId: 'MiniMax-M4',
        variant: 'thinking',
        thinking: { effort: 'high' },
      },
      'session-1',
    );
    expect(updates).toContainEqual(
      expect.objectContaining({
        sessionId: 'session-1',
        update: expect.objectContaining({ sessionUpdate: 'config_option_update' }),
      }),
    );
  });

  it('accepts bare unambiguous modelId in session/set_model, avoids guessing effort before model selection, and drops incompatible effort across variants', async () => {
    const unselectedModels: readonly TuiModel[] = [
      ...OFFICIAL_MODELS.map((m) => ({ ...m, selected: false })),
      {
        providerId: 'custom_provider:lab',
        providerName: 'Lab',
        modelId: 'dual-variant',
        displayName: 'Dual Variant',
        selected: false,
        supportedVariants: ['fast', 'slow'],
        effortOptions: ['low'],
        defaultEffort: 'low',
      },
    ];
    const { runtime, selectSessionModel } = createCatalogRuntime(unselectedModels);
    const agent = createTuiAcpAgent({ runtime, version: '0.8.2' });
    const client = acp.client({ name: 'host' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      expect(session.configOptions).toContainEqual(
        expect.objectContaining({ id: 'model', currentValue: 'minimax/MiniMax-M4' }),
      );
      expect(session.configOptions?.some((opt) => opt.id === 'thinkingEffort')).toBe(false);
      await expect(
        connection.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: 'thinkingEffort',
          value: 'high',
        }),
      ).rejects.toThrow('Select a Session model before changing thinking effort');

      const bareM4 = await connection.request<{
        models?: { currentModelId: string };
        configOptions: acp.SessionConfigOption[];
      }>('session/set_model', {
        sessionId: session.sessionId,
        modelId: 'MiniMax-M4',
      });
      expect(bareM4.models?.currentModelId).toBe('minimax/MiniMax-M4');
      expect(bareM4.configOptions).toContainEqual(
        expect.objectContaining({ id: 'thinkingEffort', currentValue: 'default' }),
      );

      await connection.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: 'thinkingEffort',
        value: 'max',
      });
      // Switch to a model variant whose allowed efforts (['low']) do not include 'max'
      const switchedVariant = await connection.request<{
        configOptions: acp.SessionConfigOption[];
      }>('session/set_model', {
        sessionId: session.sessionId,
        modelId: 'custom_provider:lab/dual-variant#slow',
      });
      expect(switchedVariant.configOptions).toContainEqual(
        expect.objectContaining({ id: 'thinkingEffort', currentValue: 'low' }),
      );

      const switchedM3Off = await connection.request<{
        configOptions: acp.SessionConfigOption[];
      }>('session/set_model', {
        sessionId: session.sessionId,
        modelId: 'minimax/MiniMax-M3#none-thinking',
      });
      expect(switchedM3Off.configOptions.some((opt) => opt.id === 'thinkingEffort')).toBe(false);

      await expect(
        connection.request('session/set_model', {
          sessionId: session.sessionId,
          modelId: 'minimax/unknown-model',
        }),
      ).rejects.toThrow('Model selection is not advertised');

      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Materialize' }],
      });
    });

    expect(selectSessionModel).toHaveBeenCalledWith(
      {
        providerId: 'minimax',
        modelId: 'MiniMax-M3',
        variant: '',
      },
      'session-1',
    );
  });
});
