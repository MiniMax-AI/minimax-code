import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ThinkingLevel, type IModelRef } from '@mavis/protocol';

import {
  freezeManagedQueueModel,
  readSelectedThinkingEffort,
  resolveLegacyMinimaxModel,
  resolveOfficialTitleModelRef,
  resolveRequestedSessionModel,
  savedSessionModel,
} from './model-selection.js';
import {
  readLocalModelOverride,
  readLocalModelThinkingSelection,
  readPersistedLocalModelThinkingSelection,
} from '../../../infra/conversation/model-selection.js';
import type { LocalConversationRuntimeConfig, LocalRuntimeConfig } from '../contracts.js';

it('uses historical model values only for missing columns and preserves explicit clears', () => {
  const historical = {
    providerId: 'minimax',
    modelId: 'MiniMax-M3.1',
    variant: 'thinking',
    thinking: { effort: 'high' },
    contextWindow: 450_000,
    maxOutputTokens: 8192,
  };
  const session = { effectiveModel: 'minimax/MiniMax-M3.1' };
  expect(savedSessionModel({}, historical)).toBeUndefined();
  expect(savedSessionModel({ effectiveModel: 'minimax/MiniMax-M3' }, historical)).toMatchObject({
    modelId: 'MiniMax-M3',
    thinking: undefined,
    contextWindow: undefined,
    parameterSnapshot: { context: 'selection', effort: 'selection' },
  });
  expect(savedSessionModel(session, historical)).toMatchObject(historical);
  expect(
    savedSessionModel(
      {
        ...session,
        effectiveModelVariant: null,
        effectiveModelThinking: null,
        effectiveModelContextWindow: null,
        effectiveModelMaxOutputTokens: null,
      },
      historical,
    ),
  ).toMatchObject({
    variant: undefined,
    thinking: undefined,
    contextWindow: undefined,
    maxOutputTokens: undefined,
  });
});

it.each(['minimax', 'custom_provider:work'])(
  'preserves explicit BYOK parameters through ordinary create for %s',
  (providerId) => {
    const configuredModel = {
      limit: { context: 512_000 },
      contextWindowOptions: [512_000],
      thinking: { effortOptions: ['high'], defaultEffort: 'high' },
    };
    const config: LocalRuntimeConfig = {
      dataDir: '/isolated-byok-selection',
      ...(providerId === 'minimax' ? { minimaxModelSource: 'minimax_api_key' as const } : {}),
      provider: { minimax: { models: { 'MiniMax-M3': configuredModel } } },
      custom_provider: { work: { models: { 'MiniMax-M3': configuredModel } } },
    };
    const requested = {
      providerId,
      modelId: 'MiniMax-M3',
      variant: 'thinking',
      contextLimit: 450_000,
      thinking: { effort: 'provider-effort' },
    };
    expect(resolveRequestedSessionModel(config, requested)).toEqual(requested);
  },
);

describe('legacy MiniMax compatibility', () => {
  beforeEach(() => {
    vi.stubEnv('MAVIS_REGION', 'cn');
    vi.stubEnv('MAVIS_BUILD_ENV', 'prod');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['minimax-legacy', 'minimax-legacy-2'])(
    'recovers %s from an old official endpoint while preserving its configuration',
    (key) => {
      const config: LocalRuntimeConfig = {
        dataDir: '/tmp/legacy-model-selection',
        defaultModel: `custom_provider:${key}/retired`,
        provider: { minimax: { models: { 'MiniMax-M3.1-Flash': {}, 'MiniMax-M3': {} } } },
        custom_provider: {
          [key]: {
            options: {
              baseURL: 'https://agent.minimaxi.com/mavis/api/v1/llm/v1',
              apiKey: 'sk-xxx',
            },
            models: { retired: {} },
          },
        },
      };
      const before = structuredClone(config);
      expect(
        resolveLegacyMinimaxModel(config, {
          providerId: `custom_provider:${key}`,
          modelId: 'retired',
        }),
      ).toEqual({
        providerId: 'minimax',
        modelId: 'MiniMax-M3.1-Flash',
      });
      expect(config).toEqual(before);
      config.custom_provider![key]!.options!.baseURL = 'https://proxy.example/v1';
      expect(
        resolveLegacyMinimaxModel(config, {
          providerId: `custom_provider:${key}`,
          modelId: 'retired',
        }),
      ).toBeUndefined();
    },
  );
});

describe('model selection input', () => {
  it('rejects non-record selections and normalizes supported fields', () => {
    expect(readLocalModelThinkingSelection(null)).toBeUndefined();
    expect(readLocalModelThinkingSelection([])).toBeUndefined();
    expect(
      readLocalModelThinkingSelection({
        effort: ' high ',
        offBehavior: ' disable ',
        budgets: { minimal: 0, low: '1024', medium: false, high: 4096 },
      }),
    ).toEqual({
      effort: 'high',
      off_behavior: 'disable',
      budgets: { minimal: 0, low: '1024', high: 4096 },
    });
    expect(readLocalModelThinkingSelection({ budgets: { medium: false } })).toEqual({});
  });

  it('preserves explicit thinking clears and normalizes model overrides', () => {
    expect(readPersistedLocalModelThinkingSelection({})).toBeNull();
    expect(readPersistedLocalModelThinkingSelection({ effort: 'low' })).toEqual({ effort: 'low' });
    expect(readLocalModelOverride('model')).toBeUndefined();
    expect(readLocalModelOverride({})).toBeUndefined();
    expect(
      readLocalModelOverride({
        providerId: ' custom_provider:work ',
        modelId: ' model-1 ',
        variant: '',
        reasoning: false,
        thinking: {},
      }),
    ).toEqual({
      provider_id: 'custom_provider:work',
      model_id: 'model-1',
      variant: '',
      reasoning: false,
      thinking: {},
    });
  });

  it('reads selected effort from optional capabilities', () => {
    expect(readSelectedThinkingEffort(undefined)).toBeUndefined();
    expect(readSelectedThinkingEffort({ selected_thinking_effort: ' max ' })).toBe('max');
  });
});

it('creates an API-only session before a shared MiniMax catalog exists', () => {
  const config: LocalRuntimeConfig = {
    dataDir: '/tmp/api-only-session-create',
    defaultModel: 'minimax_api/MiniMax-M3',
    provider: {},
    minimax_api: { apiKey: 'api-only-placeholder' },
  };
  expect(
    resolveRequestedSessionModel(config, {
      providerId: 'minimax_api',
      modelId: 'MiniMax-M3',
    }),
  ).toMatchObject({ providerId: 'minimax_api', modelId: 'MiniMax-M3' });
});

describe('ordinary session inherits the selected global effort', () => {
  const model = {
    limit: { context: 512_000, output: 16_000 },
    contextWindowOptions: [512_000, 1_000_000],
    thinking_config: { mode: 'forced_on' as const },
    thinking: { effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  };
  const config: LocalRuntimeConfig = {
    dataDir: '/tmp/global-effort-create',
    defaultModel: 'minimax/MiniMax-M3.1',
    defaultModelThinking: { effort: 'xhigh' },
    provider: { minimax: { models: { 'MiniMax-M3.1': model, 'MiniMax-M3': model } } },
  };

  it('freezes the global effort when creation supplies only the selected model', () => {
    expect(
      resolveRequestedSessionModel(config, {
        providerId: 'minimax',
        modelId: 'MiniMax-M3.1',
        reasoning: true,
      }).thinking,
    ).toEqual({ effort: 'xhigh' });
  });

  it('preserves an explicit per-session effort', () => {
    expect(
      resolveRequestedSessionModel(config, {
        providerId: 'minimax',
        modelId: 'MiniMax-M3.1',
        thinking: { effort: 'low' },
      }).thinking,
    ).toEqual({ effort: 'low' });
  });

  it('does not inherit effort from a different global model', () => {
    const otherDefault = { ...config, defaultModel: 'minimax/MiniMax-M3' };
    expect(
      resolveRequestedSessionModel(otherDefault, {
        providerId: 'minimax',
        modelId: 'MiniMax-M3.1',
      }).thinking,
    ).toEqual({ effort: 'high' });
  });
});

describe('resolveOfficialTitleModelRef', () => {
  const flagshipModelConfig = {
    limit: { context: 400_000, output: 128_000 },
    thinking_config: { mode: 'forced_on' as const },
    thinking: { effortOptions: ['default', 'low', 'medium', 'high', 'max'], defaultEffort: 'high' },
  };
  const flashModelConfig = {
    limit: { context: 512_000, output: 128_000 },
    thinking_config: { mode: 'forced_on' as const },
    thinking: {
      effortOptions: ['default', 'low', 'medium', 'high', 'max'],
      defaultEffort: 'default',
    },
  };

  function managedConfig(
    models: NonNullable<LocalRuntimeConfig['provider']>['minimax']['models'],
    extra: Partial<LocalConversationRuntimeConfig> = {},
    providerExtra: Partial<NonNullable<LocalRuntimeConfig['provider']>['minimax']> = {},
  ): LocalConversationRuntimeConfig {
    return {
      dataDir: '/tmp/title-model-selection',
      provider: {
        minimax: {
          options: {
            authMode: 'managed-login',
            baseURL: 'https://agent.minimax.cn/mavis/api/v1/llm/v1',
          },
          models,
          ...providerExtra,
        },
      },
      ...extra,
    };
  }

  function modelRef(provider = 'minimax', model_id = 'MiniMax-M4'): IModelRef {
    return {
      provider,
      model_id,
      context_window: 400_000,
      max_tokens: 128_000,
      thinking_level: ThinkingLevel.HIGH,
      thinking_effort: 'high',
    };
  }

  it('uses cloud-delivered defaultFlashModel + low effort for any managed official model, and stays off when cloud omits it', () => {
    const withoutCloudFlash = managedConfig({
      'MiniMax-M4': flagshipModelConfig,
      'MiniMax-M3.1-Flash': flashModelConfig,
    });
    expect(
      resolveOfficialTitleModelRef(withoutCloudFlash, modelRef('minimax', 'MiniMax-M4')),
    ).toBeUndefined();

    const withCloudFlash = managedConfig(
      {
        'MiniMax-M4': flagshipModelConfig,
        'MiniMax-M5': flagshipModelConfig,
        'MiniMax-M3.1-Flash': flashModelConfig,
      },
      {},
      { defaultFlashModel: 'MiniMax-M3.1-Flash' },
    );
    for (const activeModel of ['MiniMax-M4', 'MiniMax-M5']) {
      const resolved = resolveOfficialTitleModelRef(
        withCloudFlash,
        modelRef('minimax', activeModel),
      );
      expect(resolved).toMatchObject({
        provider: 'minimax',
        model_id: 'MiniMax-M3.1-Flash',
        context_window: 512_000,
        max_tokens: 128_000,
        thinking_effort: 'low',
      });
      expect(readSelectedThinkingEffort({ ...resolved?.capabilities })).toBe('low');
    }
  });

  it('matches sessionTitle.effort case-insensitively', () => {
    const config = managedConfig(
      {
        'MiniMax-M4': flagshipModelConfig,
        'MiniMax-M3.1-Flash': flashModelConfig,
      },
      { sessionTitle: { enabled: true, effort: 'Medium' } },
      { defaultFlashModel: 'MiniMax-M3.1-Flash' },
    );
    const resolved = resolveOfficialTitleModelRef(config, modelRef());
    expect(resolved).toMatchObject({
      model_id: 'MiniMax-M3.1-Flash',
      thinking_effort: 'medium',
    });
  });

  it('prefers sessionTitle.model and sessionTitle.effort over provider.minimax.defaultFlashModel', () => {
    const config = managedConfig(
      {
        'MiniMax-M4': flagshipModelConfig,
        'MiniMax-M3.1-Flash': flashModelConfig,
        'MiniMax-Flash-Next': flashModelConfig,
        'MiniMax-Custom-Title': flashModelConfig,
      },
      {
        sessionTitle: {
          enabled: true,
          model: 'minimax/MiniMax-Custom-Title',
          effort: 'medium',
        },
      },
      { defaultFlashModel: 'MiniMax-Flash-Next' },
    );
    const resolved = resolveOfficialTitleModelRef(config, modelRef());
    expect(resolved).toMatchObject({
      provider: 'minimax',
      model_id: 'MiniMax-Custom-Title',
      thinking_effort: 'medium',
    });
    expect(readSelectedThinkingEffort({ ...resolved?.capabilities })).toBe('medium');
  });

  it('reuses defaultLightModel on the official route before falling back to provider.minimax.defaultFlashModel', () => {
    const config = managedConfig(
      {
        'MiniMax-M4': flagshipModelConfig,
        'MiniMax-Light-User': flashModelConfig,
        'MiniMax-Flash-Next': flashModelConfig,
      },
      { defaultLightModel: 'minimax/MiniMax-Light-User' },
      { defaultFlashModel: 'MiniMax-Flash-Next' },
    );
    const resolved = resolveOfficialTitleModelRef(config, modelRef());
    expect(resolved).toMatchObject({
      provider: 'minimax',
      model_id: 'MiniMax-Light-User',
      thinking_effort: 'low',
    });
  });

  it('uses provider.minimax.defaultFlashModel from the official catalog when sessionTitle.model is unset', () => {
    const config = managedConfig(
      {
        'MiniMax-M4': flagshipModelConfig,
        'MiniMax-Flash-Next': flashModelConfig,
      },
      {},
      { defaultFlashModel: 'MiniMax-Flash-Next' },
    );
    const resolved = resolveOfficialTitleModelRef(config, modelRef());
    expect(resolved).toMatchObject({
      provider: 'minimax',
      model_id: 'MiniMax-Flash-Next',
      thinking_effort: 'low',
    });
  });

  it('disables the official title override when sessionTitle.model is null even if cloud delivers defaultFlashModel', () => {
    const config = managedConfig(
      {
        'MiniMax-M4': flagshipModelConfig,
        'MiniMax-M3.1-Flash': flashModelConfig,
      },
      { sessionTitle: { enabled: true, model: null } },
      { defaultFlashModel: 'MiniMax-M3.1-Flash' },
    );
    expect(resolveOfficialTitleModelRef(config, modelRef())).toBeUndefined();
  });

  it('returns undefined when the cloud-delivered Flash model is absent or disabled in the official catalog', () => {
    const config = managedConfig(
      {
        'MiniMax-M4': flagshipModelConfig,
        'MiniMax-M3.1-Flash': { ...flashModelConfig, enabled: false },
        'MiniMax-M3.1-Pro': flagshipModelConfig,
      },
      {},
      { defaultFlashModel: 'MiniMax-M3.1-Flash' },
    );
    expect(resolveOfficialTitleModelRef(config, modelRef())).toBeUndefined();
  });

  it('returns undefined for BYOK and non-official routes', () => {
    const models = {
      'MiniMax-M4': flagshipModelConfig,
      'MiniMax-M3.1-Flash': flashModelConfig,
    };
    const minimaxApiKeyConfig = managedConfig(models, { minimaxModelSource: 'minimax_api_key' });
    expect(resolveOfficialTitleModelRef(minimaxApiKeyConfig, modelRef('minimax'))).toBeUndefined();
    expect(
      resolveOfficialTitleModelRef(managedConfig(models), modelRef('minimax_api')),
    ).toBeUndefined();

    const customConfig = managedConfig(models, {
      custom_provider: { work: { enabled: true, models } },
    });
    expect(
      resolveOfficialTitleModelRef(customConfig, modelRef('custom_provider:work')),
    ).toBeUndefined();

    const configuredNonManaged: LocalConversationRuntimeConfig = {
      dataDir: '/tmp/title-model-non-managed',
      provider: {
        minimax: {
          options: { authMode: 'api-key', baseURL: 'https://proxy.example.invalid/v1' },
          models,
        },
      },
    };
    expect(resolveOfficialTitleModelRef(configuredNonManaged, modelRef('minimax'))).toBeUndefined();
  });
});

describe('runtime default read-boundary parameter normalization', () => {
  const m4Model = {
    limit: { context: 400_000, output: 128_000 },
    contextWindowOptions: [400_000, 1_000_000],
    thinking_config: { mode: 'forced_on' as const },
    thinking: { effortOptions: ['default', 'low', 'high'], defaultEffort: 'default' },
  };

  it('replaces a retired minimax-legacy defaultModel and drops its 512k window on createSession and queue admission', () => {
    const config: LocalRuntimeConfig = {
      dataDir: '/tmp/legacy-flash-preview-create',
      defaultModel: 'custom_provider:minimax-legacy/MiniMax-M3.1-Flash-Preview',
      defaultModelContextWindow: 512_000,
      defaultModelThinking: { effort: 'removed' },
      provider: {
        minimax: {
          options: { authMode: 'managed-login' },
          models: { 'MiniMax-M4': m4Model },
          model_order: ['MiniMax-M4'],
        },
      },
      custom_provider: {
        'minimax-legacy': {
          options: { baseURL: 'https://agent.minimax.cn/mavis/api/v1/llm/v1' },
          models: { 'MiniMax-M3.1-Flash': {} },
        },
      },
    };
    expect(resolveRequestedSessionModel(config, {})).toEqual({
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      variant: 'thinking',
      contextLimit: 400_000,
      thinking: { effort: 'default' },
    });
    expect(freezeManagedQueueModel(config, {})).toMatchObject({
      provider_id: 'minimax',
      model_id: 'MiniMax-M4',
      context_limit: 400_000,
      thinking: { effort: 'default' },
    });
  });

  it('drops unsupported defaultModelContextWindow and defaultModelThinking on a listed defaultModel', () => {
    const config: LocalRuntimeConfig = {
      dataDir: '/tmp/stale-default-window',
      defaultModel: 'minimax/MiniMax-M4',
      defaultModelContextWindow: 512_000,
      defaultModelThinking: { effort: 'removed-gear' },
      provider: {
        minimax: {
          options: { authMode: 'managed-login' },
          models: { 'MiniMax-M4': m4Model },
        },
      },
    };
    expect(resolveRequestedSessionModel(config, {})).toEqual({
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      variant: 'thinking',
      contextLimit: 400_000,
      thinking: { effort: 'default' },
    });
    expect(freezeManagedQueueModel(config, {})).toMatchObject({
      provider_id: 'minimax',
      model_id: 'MiniMax-M4',
      context_limit: 400_000,
      thinking: { effort: 'default' },
    });
  });

  it('does not conflict with an explicit reasoning switch when creating a session from the runtime default', () => {
    const switchableM3 = {
      limit: { context: 512_000, output: 128_000 },
      contextWindowOptions: [512_000, 1_000_000],
      thinking_config: { mode: 'switchable' as const, default_value: 'true' as const },
      variants: {
        'none-thinking': { thinking: { type: 'disabled' as const } },
        thinking: { thinking: { type: 'adaptive' as const } },
      },
    };
    const thinkingDefault: LocalRuntimeConfig = {
      dataDir: '/tmp/m3-switch-conflict',
      defaultModel: 'minimax/MiniMax-M3',
      defaultModelVariant: 'thinking',
      provider: {
        minimax: { options: { authMode: 'managed-login' }, models: { 'MiniMax-M3': switchableM3 } },
      },
    };
    expect(resolveRequestedSessionModel(thinkingDefault, { reasoning: false })).toMatchObject({
      providerId: 'minimax',
      modelId: 'MiniMax-M3',
      variant: '',
    });
    expect(
      resolveRequestedSessionModel(
        { ...thinkingDefault, defaultModelVariant: '' },
        { reasoning: true },
      ),
    ).toMatchObject({
      providerId: 'minimax',
      modelId: 'MiniMax-M3',
      variant: 'thinking',
    });
  });

  it('preserves a BYOK smaller custom context window and disabled thinking effort', () => {
    const byokConfig: LocalRuntimeConfig = {
      dataDir: '/tmp/byok-smaller-window-and-off',
      defaultModel: 'custom_provider:work/custom-thinker',
      defaultModelContextWindow: 450_000,
      defaultModelThinking: { effort: 'off' },
      provider: {},
      custom_provider: {
        work: {
          models: {
            'custom-thinker': {
              limit: { context: 512_000, output: 16_000 },
              contextWindowOptions: [512_000],
              thinking: { effortOptions: ['low', 'medium', 'high'] },
            },
          },
        },
      },
    };
    expect(resolveRequestedSessionModel(byokConfig, {})).toEqual({
      providerId: 'custom_provider:work',
      modelId: 'custom-thinker',
      variant: undefined,
      contextLimit: 450_000,
      thinking: { effort: 'off' },
    });
    expect(resolveRequestedSessionModel(byokConfig, { reasoning: true }).thinking).toBeUndefined();
    expect(
      resolveRequestedSessionModel(byokConfig, { variant: 'thinking' }).thinking,
    ).toBeUndefined();
  });
});
