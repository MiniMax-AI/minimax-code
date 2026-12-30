import { describe, expect, it, vi } from 'vitest';

import {
  planCustomProviderResolution,
  planMinimaxApiResolution,
  readStringRecord,
  resolveRuntimeModelKey,
} from './model-resolver-byok.js';

const FALLBACK_CATALOG = {
  contextWindow: 1,
  maxTokens: 2,
  fromCatalog: false,
} as const;
const MESSAGES_API_COMPAT_PATH = String.fromCodePoint(
  0x61,
  0x6e,
  0x74,
  0x68,
  0x72,
  0x6f,
  0x70,
  0x69,
  0x63,
);

describe('MiniMax API BYOK planning', () => {
  it('returns absent when the source is not configured and fails closed without a key', () => {
    expect(
      planMinimaxApiResolution({
        byok: undefined,
        providerConfig: undefined,
        modelId: 'model',
        catalog: FALLBACK_CATALOG,
      }),
    ).toBeUndefined();
    expect(() =>
      planMinimaxApiResolution({
        byok: { minimax_api: { apiKey: '   ' } },
        providerConfig: undefined,
        modelId: 'model',
        catalog: FALLBACK_CATALOG,
      }),
    ).toThrow('apiKey is not configured');
  });

  it('uses configured catalog limits and valid user-owned context overrides', () => {
    const fallback = planMinimaxApiResolution({
      byok: { minimax_api: { apiKey: ' key ' } },
      providerConfig: undefined,
      modelId: 'model',
      catalog: FALLBACK_CATALOG,
    });
    expect(fallback).toMatchObject({
      apiKey: 'key',
      contextWindow: 512_000,
      maxTokens: 16_384,
    });
    expect([
      `https://api.minimaxi.com/${MESSAGES_API_COMPAT_PATH}`,
      `https://api.minimax.io/${MESSAGES_API_COMPAT_PATH}`,
    ]).toContain(fallback?.baseUrl);

    expect(
      planMinimaxApiResolution({
        byok: { minimax_api: { apiKey: 'key', baseURL: ' https://byok.example ' } },
        providerConfig: undefined,
        modelId: 'model',
        catalog: { contextWindow: 10, maxTokens: 20, fromCatalog: true },
      }),
    ).toMatchObject({
      baseUrl: 'https://byok.example',
      contextWindow: 10,
      maxTokens: 20,
    });

    expect(
      planMinimaxApiResolution({
        byok: {
          minimax_api: {
            apiKey: 'key',
            modelContextLimits: { 'MiniMax-M3': 1_000_000 },
          },
        },
        providerConfig: {
          minimax: {
            models: {
              'MiniMax-M3': {
                limit: { context: 30, output: 40 },
                contextWindowOptions: [30, 1_000_000],
              },
            },
          },
        },
        modelId: 'MiniMax-M3',
        catalog: { contextWindow: 10, maxTokens: 20, fromCatalog: true },
      }),
    ).toMatchObject({ contextWindow: 1_000_000, maxTokens: 40 });
  });
});

describe('custom BYOK planning', () => {
  const planningBase = { provider: 'custom_provider:work', providerKey: 'work', modelId: 'model' };

  it('resolves an environment-variable credential reference without the file holding the key', () => {
    // Stub the variable instead of depending on the shell: a clean CI worker has
    // none of these set, and an inherited value from a developer would make the
    // assertion pass for the wrong reason.
    vi.stubEnv('WORK_API_KEY', 'sk-from-env');
    const apiKeyReference = ['$', '{WORK_API_KEY}'].join('');
    const plan = planCustomProviderResolution({
      ...planningBase,
      byok: {
        custom_provider: {
          work: {
            options: { apiKey: apiKeyReference, baseURL: 'https://api.example.com/v1' },
            models: { model: {} },
          },
        },
      },
    });
    expect(plan?.apiKey).toBe('sk-from-env');
  });

  it('names the provider and field when a nested map reaches the credential reader', () => {
    // An unquoted `apiKey: {env: VAR}` is valid YAML, so it reaches the reader as an object.
    // The cast is the point: the declared type says string, the file can still say otherwise.
    const nestedEnvForm = { env: 'WORK_API_KEY' } as unknown as string;
    expect(() =>
      planCustomProviderResolution({
        ...planningBase,
        byok: {
          custom_provider: {
            work: {
              options: { apiKey: nestedEnvForm, baseURL: 'https://api.example.com/v1' },
              models: { model: {} },
            },
          },
        },
      }),
    ).toThrow('custom_provider:work');
  });

  it('returns absent for missing, disabled, and unknown model configurations', () => {
    const base = { provider: 'custom_provider:work', providerKey: 'work', modelId: 'model' };
    expect(planCustomProviderResolution({ ...base, byok: undefined })).toBeUndefined();
    expect(
      planCustomProviderResolution({
        ...base,
        byok: { custom_provider: { work: { enabled: false } } },
      }),
    ).toBeUndefined();
    expect(
      planCustomProviderResolution({
        ...base,
        byok: { custom_provider: { work: { models: {} } } },
      }),
    ).toBeUndefined();
  });

  it('returns absent for a switched-off model while its enabled sibling still plans', () => {
    const byok = {
      custom_provider: {
        work: {
          options: { apiKey: 'key', baseURL: 'https://work.example/v1' },
          models: { model: { enabled: false }, other: { enabled: true } },
        },
      },
    };

    expect(planCustomProviderResolution({ ...planningBase, byok })).toBeUndefined();
    expect(planCustomProviderResolution({ ...planningBase, modelId: 'other', byok })).toMatchObject(
      { apiKey: 'key', baseUrl: 'https://work.example/v1' },
    );
  });

  it('fails closed when custom provider credentials are incomplete', () => {
    const base = {
      provider: 'custom_provider:work',
      providerKey: 'work',
      modelId: 'model',
    };
    expect(() =>
      planCustomProviderResolution({
        ...base,
        byok: { custom_provider: { work: { models: { model: {} } } } },
      }),
    ).toThrow('api_key not configured');
    expect(() =>
      planCustomProviderResolution({
        ...base,
        byok: {
          custom_provider: {
            work: {
              options: { apiKey: 'key' },
              models: { model: {} },
            },
          },
        },
      }),
    ).toThrow('base_url not configured');
  });
});

describe('custom BYOK limits and headers', () => {
  it('normalizes API selection, merged string headers, and fallback limits', () => {
    const providerHeaders: Record<string, string> = {
      'X-Shared': 'provider',
      'X-Provider': 'yes',
    };
    Reflect.set(providerHeaders, 'Ignored', 1);
    const base = {
      provider: 'custom_provider:work',
      providerKey: 'work',
      modelId: 'model',
    };
    const plan = planCustomProviderResolution({
      ...base,
      byok: {
        custom_provider: {
          work: {
            api: 'openai-completions',
            options: {
              apiKey: ' key ',
              baseURL: ' https://custom.example ',
              headers: providerHeaders,
            },
            models: {
              model: {
                headers: { 'x-shared': 'model', 'X-Model': 'yes' },
              },
            },
          },
        },
      },
    });
    expect(plan).toMatchObject({
      api: 'openai-completions',
      apiKey: 'key',
      baseUrl: 'https://custom.example',
      contextWindow: 512_000,
      maxTokens: 16_384,
      configHeaders: {
        'X-Provider': 'yes',
        'x-shared': 'model',
        'X-Model': 'yes',
      },
    });

    expect(
      planCustomProviderResolution({
        ...base,
        byok: {
          custom_provider: {
            work: {
              api: 'other',
              options: { apiKey: 'key', baseURL: 'https://custom.example' },
              models: { model: { limit: { context: 5, output: 6 } } },
            },
          },
        },
      }),
    ).toMatchObject({
      api: 'anthropic-messages',
      contextWindow: 5,
      maxTokens: 6,
    });
  });

  it.each([
    [
      'api=openai-codex-responses',
      {
        api: 'openai-codex-responses',
        options: { apiKey: 'key', baseURL: 'https://chatgpt.com/backend-api/codex' },
      },
    ],
    [
      'kind=oauth',
      {
        kind: 'oauth',
        api: 'openai-responses',
        options: { baseURL: 'https://chatgpt.com/backend-api/codex' },
      },
    ],
    [
      'options.authMode=oauth',
      {
        api: 'openai-responses',
        options: { authMode: 'oauth' as const, baseURL: 'https://chatgpt.com/backend-api/codex' },
      },
    ],
  ])('falls back to 282k context window for Codex OAuth providers (%s)', (_label, providerSpec) => {
    const plan = planCustomProviderResolution({
      provider: 'custom_provider:openai-codex',
      providerKey: 'openai-codex',
      modelId: 'gpt-5.4',
      byok: {
        custom_provider: {
          'openai-codex': {
            ...providerSpec,
            models: { 'gpt-5.4': {} },
          },
        },
      },
    });
    expect(plan).toMatchObject({ contextWindow: 282_000, maxTokens: 16_384 });

    const explicitPlan = planCustomProviderResolution({
      provider: 'custom_provider:openai-codex',
      providerKey: 'openai-codex',
      modelId: 'gpt-5.4',
      byok: {
        custom_provider: {
          'openai-codex': {
            ...providerSpec,
            models: { 'gpt-5.4': { limit: { context: 400_000, output: 32_000 } } },
          },
        },
      },
    });
    expect(explicitPlan).toMatchObject({ contextWindow: 400_000, maxTokens: 32_000 });
  });
});

describe('BYOK config helpers', () => {
  it.each([undefined, null, [], 'invalid', {}, { Invalid: 1 }])(
    'rejects a non-string header record %j',
    (value) => {
      expect(readStringRecord(value)).toBeUndefined();
    },
  );

  it('keeps only string header values', () => {
    expect(readStringRecord({ Keep: 'yes', Drop: 1 })).toEqual({ Keep: 'yes' });
  });
});

describe('custom BYOK compat overrides', () => {
  // Provider config is restored from on-disk JSON, so compat reaches planning untyped.
  const planWithCompat = (rawConfig: string) =>
    planCustomProviderResolution({
      provider: 'custom_provider:gateway',
      providerKey: 'gateway',
      modelId: 'kimi-k2-thinking',
      byok: {
        custom_provider: {
          gateway: {
            api: 'openai-completions',
            options: { apiKey: 'gateway-key', baseURL: 'https://gateway.example/v1' },
            models: { 'kimi-k2-thinking': JSON.parse(rawConfig) },
          },
        },
      },
    })?.modelCompat;

  it.each(['null', '"compat"', '7', '[]', '[{"supportsDeveloperRole":false}]'])(
    'ignores non-record compat value %s',
    (compat) => {
      expect(planWithCompat(`{"compat":${compat}}`)).toBeUndefined();
    },
  );

  it('is absent when the model declares no compat', () => {
    expect(planWithCompat('{}')).toBeUndefined();
  });

  it('keeps declared boolean and enum fields', () => {
    expect(
      planWithCompat(
        '{"compat":{"supportsDeveloperRole":false,"supportsStrictMode":false,"supportsReasoningEffort":false,"maxTokensField":"max_tokens","thinkingFormat":"deepseek","cacheControlFormat":"anthropic"}}',
      ),
    ).toEqual({
      supportsDeveloperRole: false,
      supportsStrictMode: false,
      supportsReasoningEffort: false,
      maxTokensField: 'max_tokens',
      thinkingFormat: 'deepseek',
      cacheControlFormat: 'anthropic',
    });
  });

  it('preserves an explicit true so a permissive upstream stays declarable', () => {
    expect(planWithCompat('{"compat":{"supportsDeveloperRole":true}}')).toEqual({
      supportsDeveloperRole: true,
    });
  });

  it('drops a boolean field carrying a truthy string instead of a boolean', () => {
    expect(planWithCompat('{"compat":{"supportsDeveloperRole":"false"}}')).toBeUndefined();
  });

  it('drops enum fields outside the supported set', () => {
    expect(
      planWithCompat('{"compat":{"maxTokensField":"max_output_tokens","thinkingFormat":"kimi"}}'),
    ).toBeUndefined();
  });

  it('ignores unknown keys', () => {
    expect(planWithCompat('{"compat":{"unknownFlag":true,"supportsStore":false}}')).toEqual({
      supportsStore: false,
    });
  });

  it('keeps a valid field when a sibling field is malformed', () => {
    expect(
      planWithCompat('{"compat":{"supportsDeveloperRole":false,"supportsStrictMode":"no"}}'),
    ).toEqual({ supportsDeveloperRole: false });
  });

  it('does not inherit prototype pollution from the config record', () => {
    expect(
      planWithCompat('{"compat":{"__proto__":{"supportsDeveloperRole":false}}}'),
    ).toBeUndefined();
  });
});

describe('the runtime key a configured model key resolves to', () => {
  const providerTree = { work: { models: { m: {} } } };

  it('translates an OAuth custom provider to the bare key it runs under', () => {
    expect(
      resolveRuntimeModelKey({
        modelKey: 'custom_provider:openai-codex/gpt-5.1',
        customProviders: {
          'openai-codex': {
            kind: 'oauth',
            options: { authMode: 'oauth', baseURL: 'https://chatgpt.com/backend-api' },
            models: { 'gpt-5.1': {} },
          },
        },
        providers: undefined,
      }),
    ).toBe('openai-codex/gpt-5.1');
    // `options.authMode` alone selects the same route.
    expect(
      resolveRuntimeModelKey({
        modelKey: 'custom_provider:openai-codex/gpt-5.1',
        customProviders: { 'openai-codex': { options: { authMode: 'oauth' } } },
        providers: undefined,
      }),
    ).toBe('openai-codex/gpt-5.1');
  });

  it('leaves every key that already is its runtime key alone', () => {
    const customProviders = { work: { options: { authMode: 'api-key' as const } } };
    expect(
      resolveRuntimeModelKey({
        modelKey: 'custom_provider:work/m',
        customProviders,
        providers: undefined,
      }),
    ).toBeUndefined();
    expect(
      resolveRuntimeModelKey({ modelKey: 'work/m', customProviders, providers: providerTree }),
    ).toBeUndefined();
    // A custom provider the configuration no longer has cannot be translated either.
    expect(
      resolveRuntimeModelKey({
        modelKey: 'custom_provider:gone/m',
        customProviders,
        providers: undefined,
      }),
    ).toBeUndefined();
  });

  it('refuses when a provider-tree entry shares the name', () => {
    // Both routes would resolve to `work/m` from different endpoints and credentials.
    expect(
      resolveRuntimeModelKey({
        modelKey: 'custom_provider:work/m',
        customProviders: { work: { kind: 'oauth' } },
        providers: providerTree,
      }),
    ).toBeUndefined();
  });
});
