import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DatabaseClient } from '../../infra/db/client.js';
import { initializeDatabase } from '../../infra/db/initialize.js';
import { isUnmanagedCatalogModel } from '@mavis/shared/byok-model-policy';
import {
  ContentSafetyService,
  type SafetyCheckResult,
} from '../../service/content-safety/index.js';
import {
  buildCustomProviderView,
  emptyModelCacheData,
  listLocalRuntimeModels,
  type LocalRuntimeConfig,
} from '../../service/model-system/index.js';
import { createSessionRepository } from '../../service/session-system/sessions/repo/drizzle.js';
import { SessionRecordService } from '../../service/session-system/sessions/lifecycle/record-service.js';
import type { SessionAgentDefinition, SessionRecord } from '../../service/session-system/index.js';
import {
  createByokSessionChecker,
  createSessionSystemByokChecker,
  createSessionTitlePolicy,
  isUnmanagedModelSelection,
} from './session-title-policy.js';

const session: SessionRecord = {
  sessionId: 'rename-test',
  agentName: 'test-agent',
  workspaceDir: '/synthetic',
  runtime: 'pi-agent',
  sessionType: 'branch',
  sessionKind: 'conversation',
  status: 'idle',
  archived: false,
  createdAtMs: 1,
  updatedAtMs: 1,
  title: 'Original',
  effectiveModel: 'custom_provider:byok/test-model',
};
const config: LocalRuntimeConfig = {
  dataDir: '/synthetic',
  defaultModel: 'minimax/MiniMax-M3',
  provider: { minimax: { options: { authMode: 'managed-login' } } },
  custom_provider: { byok: { options: { baseURL: 'https://example.com/v1' } } },
};
function fixture(
  options: {
    config?: LocalRuntimeConfig;
    definition?: SessionAgentDefinition;
  } = {},
) {
  // Signed-out managed gateway. The BYOK path must never send the title here.
  const review = vi.fn(async (): Promise<SafetyCheckResult> => ({
    pass: false,
    errorKind: 'auth_error',
  }));
  const readDefinition = vi.fn(async () => options.definition);
  const policy = createSessionTitlePolicy({
    config: () => options.config ?? config,
    safety: new ContentSafetyService({ review }),
    readDefinition,
  });
  return { policy, review, readDefinition };
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('session title review', () => {
  it('persists a signed-out BYOK rename through the real record service and SQLite', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'session-title-review-'));
    cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
    const database = new DatabaseClient({ dataDir });
    cleanup.push(() => database.close());
    await initializeDatabase({ database, dataDir });
    const sessions = createSessionRepository({
      db: database.db,
      nowMs: () => 2,
    });
    await sessions.create(session);
    const { policy, review } = fixture();
    const records = new SessionRecordService({
      sessions,
      metadata: sessions,
      agents: { getDefaults: async () => undefined },
      runLocation: { resolve: async () => undefined },
      titlePolicy: policy,
      facts: { handle: vi.fn() },
    });
    await records.mutateSession(session.sessionId, {
      title: 'Renamed locally',
    });
    expect((await sessions.get(session.sessionId))?.title).toBe('Renamed locally');
    expect(review).not.toHaveBeenCalled();

    await sessions.update(session.sessionId, {
      effectiveModel: 'minimax/MiniMax-M3',
    });
    await expect(
      records.mutateSession(session.sessionId, { title: 'Must not persist' }),
    ).rejects.toMatchObject({ reason: 'content-policy-rejected' });
    expect((await sessions.get(session.sessionId))?.title).toBe('Renamed locally');
    expect(review).toHaveBeenCalledWith('Must not persist', 205);
  });

  it('uses the Session selection ahead of the runtime default', async () => {
    const { policy, review } = fixture();
    await expect(policy.blocks('BYOK title', session)).resolves.toBe(false);
    expect(review).not.toHaveBeenCalled();
    await expect(
      policy.blocks('Managed title', {
        ...session,
        effectiveModel: 'minimax/MiniMax-M3',
      }),
    ).resolves.toBe(true);
  });

  it('reads the current default for an unselected Session without caching the route', async () => {
    const current = {
      ...config,
      defaultModel: 'custom_provider:byok/test-model',
    };
    const { policy, review } = fixture({ config: current });
    await expect(policy.blocks('Local', { ...session, effectiveModel: null })).resolves.toBe(false);
    current.defaultModel = 'minimax/MiniMax-M3';
    await expect(policy.blocks('Managed', { ...session, effectiveModel: null })).resolves.toBe(
      true,
    );
    expect(review).toHaveBeenCalledTimes(1);
  });

  it.each([
    { pass: true },
    { pass: false, errorKind: 'rejected' },
    { pass: false, errorKind: 'auth_error' },
    { pass: false, errorKind: 'local_error' },
    { pass: false, errorKind: 'api_error' },
    { pass: false },
  ] satisfies SafetyCheckResult[])(
    'preserves managed verdict semantics for %j',
    async (verdict) => {
      const { policy, review } = fixture();
      review.mockResolvedValue(verdict);
      await expect(
        policy.blocks('Managed title', {
          ...session,
          effectiveModel: 'minimax/MiniMax-M3',
        }),
      ).resolves.toBe(
        !verdict.pass && ('errorKind' in verdict ? verdict.errorKind !== 'api_error' : true),
      );
      expect(review).toHaveBeenCalledWith('Managed title', 205);
    },
  );

  it('blocks unexpected review exceptions for managed providers', async () => {
    const { policy, review } = fixture();
    review.mockRejectedValue(new Error('local checker failure'));
    await expect(
      policy.blocks('Managed title', {
        ...session,
        effectiveModel: 'minimax/MiniMax-M3',
      }),
    ).resolves.toBe(true);
    await expect(policy.blocks('Local title', session)).resolves.toBe(false);
    expect(review).toHaveBeenCalledTimes(1);
  });

  it.each(['minimax_api/test-model', 'minimax/test-model', 'external/test-model'])(
    'allows non-managed credentials on %s',
    async (effectiveModel) => {
      const { policy, review } = fixture({
        config: {
          ...config,
          minimaxModelSource: 'minimax_api_key',
          provider: {
            ...config.provider,
            external: { options: { authMode: 'oauth' } },
          },
        },
      });
      await expect(policy.blocks('Local title', { ...session, effectiveModel })).resolves.toBe(
        false,
      );
      expect(review).not.toHaveBeenCalled();
    },
  );

  it.each([
    'missing/test',
    'custom_provider:missing/test',
    'custom_provider:minimax-legacy/test',
    'malformed',
  ])('retains review for unknown or legacy context %s', async (effectiveModel) => {
    const { policy } = fixture();
    await expect(policy.blocks('Title', { ...session, effectiveModel })).resolves.toBe(true);
  });

  it('retains review for configured managed aliases and inferred managed URLs', async () => {
    const { policy } = fixture({
      config: {
        ...config,
        provider: {
          alias: { options: { authMode: 'managed-login' } },
          inferred: { options: { baseURL: 'https://agent.minimax.cn/v1' } },
        },
      },
    });
    for (const provider of ['alias', 'inferred']) {
      await expect(
        policy.blocks('Title', {
          ...session,
          effectiveModel: `${provider}/test`,
        }),
      ).resolves.toBe(true);
    }
  });

  it.each(['minimax', 'custom_provider:byok'])(
    'uses the frozen Task provider %s',
    async (providerId) => {
      const { policy, review } = fixture({
        definition: {
          sessionId: session.sessionId,
          definition: {
            definitionVersion: 2,
            exactOwnerName: 'test-agent',
            systemPrompt: '',
            capabilities: {
              tools: [],
              mcpServers: [],
              skills: [],
              extensionSkills: [],
            },
            model: { providerId, modelId: 'test-model' },
            project: { workspaceDir: '/synthetic', isDefaultWorkspace: false },
          },
        },
      });
      await expect(
        policy.blocks('Task title', {
          ...session,
          sessionKind: 'task',
          effectiveModel: 'minimax/MiniMax-M3',
        }),
      ).resolves.toBe(providerId === 'minimax');
      expect(review).toHaveBeenCalledTimes(providerId === 'minimax' ? 1 : 0);
    },
  );

  it('retains review when a Task definition is missing and propagates storage errors', async () => {
    const { policy, readDefinition } = fixture();
    const task = { ...session, sessionKind: 'task' as const };
    await expect(policy.blocks('Task title', task)).resolves.toBe(true);
    readDefinition.mockRejectedValue(new Error('storage unavailable'));
    await expect(policy.blocks('Task title', task)).rejects.toThrow('storage unavailable');
  });

  it('skips blank titles before any lookup', async () => {
    const { policy, review, readDefinition } = fixture();
    await expect(policy.blocks('   ', { ...session, sessionKind: 'task' })).resolves.toBe(false);
    expect(review).not.toHaveBeenCalled();
    expect(readDefinition).not.toHaveBeenCalled();
  });
});

describe('channel session title review', () => {
  it('retains review for a channel Session whose model follows its bound Agent', async () => {
    // The global default is BYOK, but a channel Session actually uses its bound Agent's
    // model, which this policy cannot read, so the title still goes to review.
    const { policy, review } = fixture({
      config: { ...config, defaultModel: 'custom_provider:byok/test-model' },
    });
    await expect(
      policy.blocks('Channel title', {
        ...session,
        sessionKind: 'channel',
        effectiveModel: null,
      }),
    ).resolves.toBe(true);
    expect(review).toHaveBeenCalledWith('Channel title', 205);
  });
});

describe('createByokSessionChecker & isUnmanagedSessionModel', () => {
  it('resolves explicit sessionId, defaults missing sessionId to fail-closed, and opts into root fallback only when requested', async () => {
    const records = new Map<string, SessionRecord>([
      [
        'byok-main',
        { ...session, sessionId: 'byok-main', effectiveModel: 'custom_provider:byok/gpt-4o' },
      ],
      [
        'managed-main',
        { ...session, sessionId: 'managed-main', effectiveModel: 'minimax/MiniMax-M3' },
      ],
    ]);
    let fallback: string | undefined = 'byok-main';
    const isByok = createByokSessionChecker({
      config: () => config,
      getSession: async (id) => records.get(id),
      readDefinition: async () => undefined,
      fallbackSessionId: () => fallback,
    });

    await expect(isByok('byok-main')).resolves.toBe(true);
    await expect(isByok('managed-main')).resolves.toBe(false);
    await expect(isByok('unknown')).resolves.toBe(false);
    await expect(isByok()).resolves.toBe(false);
    await expect(isByok(undefined, { allowRootFallback: true })).resolves.toBe(true);
    fallback = 'managed-main';
    await expect(isByok(undefined, { allowRootFallback: true })).resolves.toBe(false);
    fallback = undefined;
    await expect(isByok(undefined, { allowRootFallback: true })).resolves.toBe(false);
  });

  it('evaluates explicit and default model selections via isUnmanagedModelSelection and fails closed when disabled or unknown', () => {
    expect(
      isUnmanagedModelSelection(config, {
        providerId: 'custom_provider:byok',
        modelId: 'gpt-4o',
      }),
    ).toBe(true);
    expect(
      isUnmanagedModelSelection(config, {
        providerId: 'minimax',
        modelId: 'MiniMax-M3',
      }),
    ).toBe(false);
    expect(
      isUnmanagedModelSelection(
        {
          ...config,
          custom_provider: {
            byok: { enabled: false, options: { baseURL: 'https://example.com/v1' } },
          },
        },
        { providerId: 'custom_provider:byok', modelId: 'gpt-4o' },
      ),
    ).toBe(false);
    expect(isUnmanagedModelSelection(config)).toBe(false);
    expect(
      isUnmanagedModelSelection({
        ...config,
        defaultModel: 'custom_provider:byok/gpt-4o',
      }),
    ).toBe(true);
  });

  it('shares SessionSystem BYOK lookup and fails closed when root, session, or task definition lookup throws', async () => {
    const records = new Map<string, SessionRecord>([
      [
        'byok-root',
        { ...session, sessionId: 'byok-root', effectiveModel: 'custom_provider:byok/gpt-4o' },
      ],
      [
        'byok-task',
        { ...session, sessionId: 'byok-task', sessionKind: 'task', effectiveModel: null },
      ],
    ]);
    const failure = { root: false, get: false, definition: false };
    const isByok = createSessionSystemByokChecker({
      config: () => config,
      getSessionSystem: () => ({
        repositories: {
          sessions: {
            get: async (id) => {
              if (failure.get) throw new Error('session read failed');
              return records.get(id);
            },
            getSessionAgentDefinition: async (id) => {
              if (failure.definition) throw new Error('definition read failed');
              if (id !== 'byok-task') return undefined;
              return {
                sessionId: id,
                definition: {
                  definitionVersion: 2,
                  agentName: 'general',
                  model: { providerId: 'custom_provider:byok', modelId: 'gpt-4o' },
                  tools: [],
                },
              } as unknown as SessionAgentDefinition;
            },
          },
        },
        sessions: {
          root: {
            getRootSessionByAgent: async () => {
              if (failure.root) throw new Error('root unavailable');
              return { sessionId: 'byok-root' };
            },
          },
        },
      }),
      rootAgents: ['coordinator-root'],
    });

    await expect(isByok('byok-root')).resolves.toBe(true);
    await expect(isByok('byok-task')).resolves.toBe(true);
    await expect(isByok()).resolves.toBe(false);
    await expect(isByok(undefined, { allowRootFallback: true })).resolves.toBe(true);
    failure.root = true;
    await expect(isByok(undefined, { allowRootFallback: true })).resolves.toBe(false);
    failure.root = false;
    failure.get = true;
    await expect(isByok('byok-root')).resolves.toBe(false);
    failure.get = false;
    failure.definition = true;
    await expect(isByok('byok-task')).resolves.toBe(false);
  });
});

describe('catalog and backend unmanaged model classification parity', () => {
  it('agrees 100% between shared isUnmanagedCatalogModel and backend isUnmanagedModelSelection across managed, BYOK, and minimax-legacy aliases', () => {
    const variants: LocalRuntimeConfig[] = [
      {
        dataDir: '/synthetic',
        defaultModel: 'minimax/MiniMax-M3',
        provider: {
          minimax: {
            options: { authMode: 'managed-login' },
            models: { 'MiniMax-M3': { name: 'MiniMax-M3' } },
          },
          oauthProvider: {
            options: { authMode: 'oauth' },
            models: { 'oauth-model': { name: 'OAuth Model' } },
          },
          ownKeyBuiltin: {
            options: { authMode: 'api-key' },
            models: { 'own-key-model': { name: 'Own Key Model' } },
          },
        },
        custom_provider: {
          byokEnabled: {
            options: { baseURL: 'https://example.com/v1' },
            models: { 'gpt-4o': { name: 'GPT-4o' } },
          },
          byokOauth: {
            kind: 'oauth',
            options: { baseURL: 'https://oauth.example.com/v1' },
            models: { 'custom-oauth-model': { name: 'Custom OAuth Model' } },
          },
          byokDisabled: {
            enabled: false,
            options: { baseURL: 'https://disabled.example.com/v1' },
            models: { 'disabled-model': { name: 'Disabled Model' } },
          },
          'minimax-legacy': {
            options: { baseURL: 'https://agent.minimax.cn/mavis/api/v1/llm/v1' },
            models: { 'MiniMax-M3': { name: 'Legacy Managed CN' } },
          },
          'minimax-legacy-global': {
            options: { baseURL: 'https://agent.minimaxi.com/mavis/api/v1/llm/v1' },
            models: { 'MiniMax-M3': { name: 'Legacy Managed Global' } },
          },
          'minimax-legacy-empty': {
            models: { 'MiniMax-M3': { name: 'Legacy Managed Default' } },
          },
          'minimax-legacy-custom': {
            options: { baseURL: 'https://proxy.example/v1' },
            models: { 'proxy-model': { name: 'Legacy Named Custom Proxy' } },
          },
        },
      },
      {
        dataDir: '/synthetic',
        minimaxModelSource: 'minimax_api_key',
        minimax_api: {
          apiKey: 'sk-user-own-minimax-key',
        },
        provider: {
          minimax: {
            options: { authMode: 'managed-login' },
            models: { 'MiniMax-M3': { name: 'MiniMax-M3' } },
          },
        },
      },
    ];

    for (const cfg of variants) {
      const catalog = listLocalRuntimeModels(cfg);
      expect(catalog.length).toBeGreaterThan(0);
      for (const entry of catalog) {
        expect(isUnmanagedCatalogModel(entry)).toBe(
          isUnmanagedModelSelection(cfg, {
            providerId: entry.providerId,
            modelId: entry.modelId,
          }),
        );
      }
      expect(catalog.some((entry) => entry.providerId === 'custom_provider:byokDisabled')).toBe(
        false,
      );
      expect(
        isUnmanagedModelSelection(cfg, {
          providerId: 'custom_provider:byokDisabled',
          modelId: 'disabled-model',
        }),
      ).toBe(false);
    }

    const firstCatalog = listLocalRuntimeModels(variants[0]!);
    const managedLegacy = firstCatalog.find(
      (entry) => entry.providerId === 'custom_provider:minimax-legacy',
    );
    const customLegacy = firstCatalog.find(
      (entry) => entry.providerId === 'custom_provider:minimax-legacy-custom',
    );
    expect(managedLegacy && isUnmanagedCatalogModel(managedLegacy)).toBe(false);
    expect(customLegacy && isUnmanagedCatalogModel(customLegacy)).toBe(true);

    // Provider management views agree with catalog list-models on minimax-legacy providerKind.
    const firstCfg = variants[0]!;
    for (const [providerKey, provider] of Object.entries(firstCfg.custom_provider ?? {})) {
      if (provider.enabled === false) continue;
      const view = buildCustomProviderView(firstCfg, emptyModelCacheData(), {
        providerKey,
        provider,
      });
      const catalogEntry = firstCatalog.find(
        (entry) => entry.providerId === `custom_provider:${providerKey}`,
      );
      expect(view.kind).toBe(catalogEntry?.providerKind);
    }
  });
});
