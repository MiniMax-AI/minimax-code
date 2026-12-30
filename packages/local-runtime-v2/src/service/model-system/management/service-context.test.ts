import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LocalModelCache } from '../catalog/model-cache.js';
import { ModelConnectionTester } from '../connectivity/test-connection.js';
import type {
  LocalByokConfigDraft,
  LocalRuntimeConfig,
  ModelConnectionTestResult,
  ModelConnectionTestTarget,
} from '../contracts.js';
import type { ModelProviderServiceContext } from './service-context.js';
import { LocalModelProviderService } from './service.js';

const MINIMAX_KEY = 'sk-user-minimax-key-12345678';
const CUSTOM_KEY = 'sk-custom-key-abcdefgh';

let dataDir: string;

interface Harness {
  readonly config: LocalRuntimeConfig;
  readonly cache: LocalModelCache;
  readonly service: LocalModelProviderService;
  readonly selectModel: ReturnType<typeof vi.fn>;
  readonly testCalls: Array<{ key: string; target: ModelConnectionTestTarget }>;
  setTestResult(result: ModelConnectionTestResult): void;
}

function createHarness(
  initial: Partial<LocalRuntimeConfig> = {},
  options: Partial<
    Pick<ModelProviderServiceContext['deps'], 'implicitCustomProviderThinking' | 'tester'>
  > = {},
): Harness {
  const config: LocalRuntimeConfig = {
    dataDir,
    provider: {
      minimax: {
        models: {
          'MiniMax-M3': {
            name: 'MiniMax M3',
            limit: { context: 200_000, output: 32_000 },
          },
        },
      },
    },
    defaultModel: 'minimax/MiniMax-M3',
    ...initial,
  };
  const cache = new LocalModelCache(() => dataDir);
  const testCalls: Array<{ key: string; target: ModelConnectionTestTarget }> = [];
  const selectModel = vi.fn(async (modelKey: string) => {
    config.defaultModel = modelKey;
  });
  let testResult: ModelConnectionTestResult = { ok: true };

  const service = new LocalModelProviderService({
    configGetter: () => config,
    updateByokConfig: async (mutate) => {
      const draft: LocalByokConfigDraft = {
        minimax_api: config.minimax_api
          ? (structuredClone(config.minimax_api) as Record<string, unknown>)
          : undefined,
        custom_provider: config.custom_provider
          ? structuredClone(config.custom_provider)
          : undefined,
        minimaxModelSource: config.minimaxModelSource,
        defaultModel: config.defaultModel,
      };
      await mutate(draft, config);
      config.minimax_api = draft.minimax_api as LocalRuntimeConfig['minimax_api'];
      config.custom_provider = draft.custom_provider as LocalRuntimeConfig['custom_provider'];
      config.minimaxModelSource = draft.minimaxModelSource;
      config.defaultModel = draft.defaultModel;
      return { config };
    },
    cache,
    tester: {
      test: async (key, target) => {
        testCalls.push({ key, target });
        return testResult;
      },
    },
    selectModel,
    now: () => 1_750_000_000_000,
    randomHex: () => 'a1b2c3',
    ...options,
  });

  return {
    config,
    cache,
    service,
    selectModel,
    testCalls,
    setTestResult: (result) => {
      testResult = result;
    },
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'model-system-management-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('LocalModelProviderService context', () => {
  it('stores MiniMax credentials while exposing only their masked view', async () => {
    const harness = createHarness();

    await harness.service.upsertMinimaxApiKey({ apiKey: MINIMAX_KEY, saveAndUse: true });

    expect(harness.config.minimax_api?.apiKey).toBe(MINIMAX_KEY);
    expect(harness.config.minimaxModelSource).toBe('minimax_api_key');
    expect(harness.service.getMinimaxApiKeyStatus()).toEqual({
      hasApiKey: true,
      maskedApiKey: `${MINIMAX_KEY.slice(0, 4)}****${MINIMAX_KEY.slice(-4)}`,
    });
    expect(JSON.stringify(harness.service.listEffectiveProviders())).not.toContain(MINIMAX_KEY);
    expect(harness.selectModel).not.toHaveBeenCalled();
  });

  it('creates and updates a custom Provider through the same Model System owner', async () => {
    const harness = createHarness({}, { implicitCustomProviderThinking: true });

    const created = await harness.service.createUserProvider({
      name: 'OpenAI Work',
      baseUrl: 'https://api.example.com/v1',
      apiKey: CUSTOM_KEY,
      apiFormat: 'openai-responses',
      headers: { 'X-Tenant': 'one', 'X-Trace': 'keep' },
      models: [
        {
          modelId: 'gpt-5',
          displayName: 'GPT 5',
          limit: { context: 128_000, output: 16_000 },
        },
      ],
    });
    const updated = await harness.service.updateUserProvider({
      providerId: created.providerId,
      headers: { 'x-tenant': 'two' },
      removeHeaders: ['x-trace'],
    });

    expect(created.providerId).toBe('custom_provider:openai-work');
    expect(updated.headerNames).toEqual(['x-tenant']);
    expect(JSON.stringify(updated)).not.toContain(CUSTOM_KEY);
    expect(JSON.stringify(updated)).not.toContain('two');
    expect(harness.config.custom_provider?.['openai-work']).toMatchObject({
      api: 'openai-responses',
      options: {
        apiKey: CUSTOM_KEY,
        baseURL: 'https://api.example.com/v1',
        headers: { 'x-tenant': 'two' },
      },
      models: {
        'gpt-5': {
          reasoning: true,
          thinking_config: { mode: 'switchable', default_value: 'true' },
          limit: { context: 128_000, output: 16_000 },
        },
      },
    });
  });

  it('uses shared request rules for tests and records the result in the model cache', async () => {
    const harness = createHarness();
    const provider = await harness.service.createUserProvider({
      name: 'Work',
      baseUrl: 'https://api.example.com/v1/responses',
      apiKey: CUSTOM_KEY,
      apiFormat: 'openai-responses',
      headers: { Authorization: 'Api-Key custom', 'X-Tenant': 'tenant-a' },
      models: [{ modelId: 'gpt-5' }],
    });

    await expect(harness.service.testModel(provider.providerId, 'gpt-5')).resolves.toMatchObject({
      ok: true,
      status: { state: 'available', lastTestedAt: 1_750_000_000_000 },
    });
    expect(harness.testCalls).toHaveLength(1);
    expect(harness.testCalls[0]?.target).toMatchObject({
      api: 'openai-responses',
      baseUrl: 'https://api.example.com/v1',
      apiKey: CUSTOM_KEY,
      modelId: 'gpt-5',
      headers: { Authorization: 'Api-Key custom', 'X-Tenant': 'tenant-a' },
    });
    expect(harness.cache.load().model_status['custom_provider:work/gpt-5']).toMatchObject({
      state: 'available',
      last_tested_at: 1_750_000_000_000,
    });
  });

  it('keeps a failed connectivity result as diagnostic state rather than a selection gate', async () => {
    const harness = createHarness();
    const provider = await harness.service.createUserProvider({
      name: 'Work',
      baseUrl: 'https://api.example.com/v1',
      apiKey: CUSTOM_KEY,
      models: [{ modelId: 'model-a' }],
    });
    harness.setTestResult({
      ok: false,
      errorCode: 'unauthorized',
      errorMessage: 'Authentication failed',
    });

    await expect(harness.service.testModel(provider.providerId, 'model-a')).resolves.toMatchObject({
      ok: false,
      status: { state: 'failed', lastErrorCode: 'unauthorized' },
    });
    expect(() =>
      harness.service.assertModelSelectable(provider.providerId, 'model-a'),
    ).not.toThrow();
  });
});

describe('connectivity check request identity', () => {
  const OPENCODE_GO_URL = 'https://opencode.ai/inference/go/openai/v1';
  const EFFORTS = ['low', 'high', 'max'];

  function createProbeHarness() {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }),
    );
    const harness = createHarness({}, { tester: new ModelConnectionTester({ fetchImpl }) });
    const sent = () =>
      fetchImpl.mock.calls.map(([, init]) => ({
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      }));
    return { harness, fetchImpl, sent };
  }

  function providerInput(baseUrl: string, headers?: Record<string, string>) {
    return {
      name: 'Probe',
      baseUrl,
      apiKey: CUSTOM_KEY,
      apiFormat: 'openai-completions',
      ...(headers ? { headers } : {}),
      models: [{ modelId: 'kimi-k2.6', effortOptions: EFFORTS }],
    };
  }

  function sessionsOf(requests: ReadonlyArray<{ headers: Headers }>) {
    return requests.map(({ headers }) => headers.get('x-opencode-session'));
  }

  it('sends one OpenCode Go session across the Think Effort cases of a saved model', async () => {
    const { harness, fetchImpl, sent } = createProbeHarness();
    const provider = await harness.service.createUserProvider(
      providerInput(OPENCODE_GO_URL, {
        'X-OpenCode-Session': 'stale-static-id',
        'User-Agent': 'generic-sdk',
        'X-Tenant': 'tenant-a',
      }),
    );
    fetchImpl.mockClear();

    const outcome = await harness.service.testModel(provider.providerId, 'kimi-k2.6');

    expect(outcome).toMatchObject({ ok: true });
    const requests = sent();
    expect(requests.map(({ body }) => body.reasoning_effort)).toEqual(EFFORTS);
    expect(new Set(sessionsOf(requests)).size).toBe(1);
    expect(requests[0]?.headers.get('x-opencode-session')).toMatch(/^[0-9a-f-]{36}$/u);
    for (const { headers } of requests) {
      expect(headers.get('user-agent')).toBe('MiniMaxCode');
      expect(headers.get('authorization')).toBe(`Bearer ${CUSTOM_KEY}`);
      expect(headers.get('x-tenant')).toBe('tenant-a');
    }
  });

  it('gives each separate check its own session', async () => {
    const { harness, fetchImpl, sent } = createProbeHarness();
    const provider = await harness.service.createUserProvider(providerInput(OPENCODE_GO_URL));
    fetchImpl.mockClear();

    await harness.service.testModel(provider.providerId, 'kimi-k2.6');
    await harness.service.testModel(provider.providerId, 'kimi-k2.6');

    const sessions = sessionsOf(sent());
    expect(new Set(sessions.slice(0, 3)).size).toBe(1);
    expect(new Set(sessions.slice(3)).size).toBe(1);
    expect(sessions[0]).not.toBe(sessions[3]);
  });

  it('sends one OpenCode Go session for a draft provider check', async () => {
    const { harness, sent } = createProbeHarness();

    const outcome = await harness.service.testUserModelCandidate(
      providerInput(OPENCODE_GO_URL),
      'kimi-k2.6',
    );

    expect(outcome).toMatchObject({ ok: true });
    const requests = sent();
    expect(requests).toHaveLength(EFFORTS.length);
    expect(new Set(sessionsOf(requests)).size).toBe(1);
    expect(requests[0]?.headers.get('x-opencode-session')).toBeTruthy();
  });

  it('sends no OpenCode Go identity to other providers and keeps their User-Agent', async () => {
    const { harness, sent } = createProbeHarness();

    await harness.service.testUserModelCandidate(
      providerInput('https://api.example.com/v1', { 'User-Agent': 'relay-client/1.0' }),
      'kimi-k2.6',
    );

    const requests = sent();
    expect(requests).toHaveLength(EFFORTS.length);
    for (const { headers } of requests) {
      expect(headers.has('x-opencode-session')).toBe(false);
      expect(headers.get('user-agent')).toBe('relay-client/1.0');
    }
  });
});

const ALLOWED_MINIMAX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function openPlatformMessagesFetch(
  options: {
    rejectedModels?: ReadonlySet<string>;
    rejectedEfforts?: ReadonlySet<string>;
    rejectOmittedEffortOn?: ReadonlySet<string>;
    statusOverride?: number;
  } = {},
) {
  const requests: Array<{ model: string; body: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const model = String(body.model ?? '');
    requests.push({ model, body });
    if (options.statusOverride === 401) {
      return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
        status: 401,
      });
    }
    if (options.rejectedModels?.has(model)) {
      return new Response(
        JSON.stringify({ error: { message: `unknown model: ${model} (2013)` } }),
        { status: 400 },
      );
    }
    const effort = (body.output_config as { effort?: string } | undefined)?.effort;
    if (effort !== undefined) {
      if (
        !(ALLOWED_MINIMAX_EFFORTS as readonly string[]).includes(effort) ||
        options.rejectedEfforts?.has(effort)
      ) {
        return new Response(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              message: `invalid params, invalid reasoning_effort: "${effort}" (allowed: low, medium, high, xhigh, max) (2013)`,
            },
          }),
          { status: 400 },
        );
      }
    } else if (options.rejectOmittedEffortOn?.has(model)) {
      return new Response(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: 'default effort temporarily rejected',
          },
        }),
        { status: 400 },
      );
    }
    return new Response(
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'pong' }],
      }),
      { status: 200 },
    );
  });
  return { fetchImpl, requests };
}

function syncedOfficialCatalog() {
  return {
    minimax: {
      name: 'MiniMax',
      model_order: ['MiniMax-M4', 'DeepSeek-Flash', 'MiniMax-M3.1-Flash', 'MiniMax-M3'],
      models: {
        'DeepSeek-Flash': {
          name: 'DeepSeek-Flash-1214',
          limit: { context: 400_000, output: 128_000 },
          thinking_config: { mode: 'forced_on' as const },
          thinking: {
            effortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'default'],
            defaultEffort: 'default',
          },
        },
        'MiniMax-M3': {
          name: 'M3',
          limit: { context: 512_000, output: 128_000 },
          thinking_config: { mode: 'switchable' as const, default_value: 'true' as const },
        },
        'MiniMax-M3.1-Flash': {
          name: 'M3.1-Flash',
          limit: { context: 512_000, output: 128_000 },
          thinking_config: { mode: 'forced_on' as const },
          thinking: {
            effortOptions: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
            defaultEffort: 'default',
          },
        },
        'MiniMax-M4': {
          name: 'M4',
          limit: { context: 400_000, output: 128_000 },
          thinking_config: { mode: 'forced_on' as const },
          thinking: {
            effortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'default'],
            defaultEffort: 'default',
          },
        },
      },
    },
  };
}

describe('MiniMax API connectivity probe with stripped default effort and model/effort fallback', () => {
  it('probes the delivered default model once with its resolved concrete effort and never probes "default" on per-model checks', async () => {
    const { fetchImpl, requests } = openPlatformMessagesFetch();
    const harness = createHarness(
      {
        minimax_api: { apiKey: MINIMAX_KEY },
        provider: syncedOfficialCatalog(),
      },
      { tester: new ModelConnectionTester({ fetchImpl }) },
    );

    const outcome = await harness.service.testProvider('minimax_api', {
      apiKeyOverride: MINIMAX_KEY,
    });

    expect(outcome).toMatchObject({ ok: true, status: { state: 'available' } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      model: 'MiniMax-M4',
      body: {
        model: 'MiniMax-M4',
        max_tokens: 128_000,
        stream: false,
        messages: [{ role: 'user', content: 'ping' }],
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
      },
    });

    requests.length = 0;
    const strictOutcome = await harness.service.testModel('minimax_api', 'MiniMax-M4');
    expect(strictOutcome).toMatchObject({ ok: true, status: { state: 'available' } });
    expect(
      requests.map((r) => (r.body.output_config as { effort?: string } | undefined)?.effort),
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('passes when the first catalog model or first effort is rejected and another model or effort succeeds', async () => {
    const { fetchImpl, requests } = openPlatformMessagesFetch({
      rejectedModels: new Set(['MiniMax-M4', 'DeepSeek-Flash']),
      rejectedEfforts: new Set(['high']),
    });
    const harness = createHarness(
      {
        minimax_api: { apiKey: MINIMAX_KEY },
        provider: syncedOfficialCatalog(),
      },
      { tester: new ModelConnectionTester({ fetchImpl }) },
    );

    const outcome = await harness.service.testProvider('minimax_api');

    expect(outcome).toMatchObject({ ok: true, status: { state: 'available' } });
    // Pass 1 tried M4, DeepSeek-Flash, M3.1-Flash (`high` rejected), then M3 (`on` passed)
    expect(requests.map((r) => r.model)).toEqual([
      'MiniMax-M4',
      'DeepSeek-Flash',
      'MiniMax-M3.1-Flash',
      'MiniMax-M3',
    ]);
    expect(harness.service.getMinimaxApiKeyStatus().cachedStatus).toMatchObject({
      state: 'available',
    });
  });

  it('falls back to another concrete effort of the same model when every model rejects the primary effort', async () => {
    const { fetchImpl, requests } = openPlatformMessagesFetch({
      rejectedEfforts: new Set(['high']),
    });
    const harness = createHarness(
      {
        minimax_api: { apiKey: MINIMAX_KEY },
        provider: {
          minimax: {
            model_order: ['MiniMax-M4'],
            models: {
              'MiniMax-M4': syncedOfficialCatalog().minimax.models['MiniMax-M4'],
            },
          },
        },
      },
      { tester: new ModelConnectionTester({ fetchImpl }) },
    );

    const outcome = await harness.service.testProvider('minimax_api');

    expect(outcome).toMatchObject({ ok: true, status: { state: 'available' } });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.body.output_config).toEqual({ effort: 'high' });
    expect(requests[1]?.body.output_config).toEqual({ effort: 'low' });
  });

  it('fails immediately on HTTP 401 without hammering remaining models or efforts', async () => {
    const { fetchImpl, requests } = openPlatformMessagesFetch({ statusOverride: 401 });
    const harness = createHarness(
      { provider: syncedOfficialCatalog() },
      { tester: new ModelConnectionTester({ fetchImpl }) },
    );

    const outcome = await harness.service.testProvider('minimax_api', {
      apiKeyOverride: MINIMAX_KEY,
    });

    expect(outcome).toMatchObject({
      ok: false,
      status: { state: 'failed', lastErrorCode: 'unauthorized' },
    });
    expect(requests).toHaveLength(1);
  });

  it('omits effort on the wire when a custom BYOK model configures the "default" Think Effort option', async () => {
    const { fetchImpl, requests } = openPlatformMessagesFetch();
    const harness = createHarness({}, { tester: new ModelConnectionTester({ fetchImpl }) });

    const outcome = await harness.service.testUserModelCandidate(
      {
        name: 'MiniMax Custom',
        baseUrl: 'https://api.example.com/v1',
        apiKey: CUSTOM_KEY,
        apiFormat: 'anthropic-messages',
        models: [
          {
            modelId: 'MiniMax-M3.1-Flash',
            effortOptions: ['default', 'low', 'high'],
          },
        ],
      },
      'MiniMax-M3.1-Flash',
    );

    expect(outcome).toMatchObject({ ok: true, status: { state: 'available' } });
    expect(
      requests.map((r) => (r.body.output_config as { effort?: string } | undefined)?.effort),
    ).toEqual([undefined, 'low', 'high']);
  });
});

describe('MiniMax API connectivity probe error precedence and cache isolation', () => {
  it.each([
    [
      'HTTP 401',
      async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 }),
      'unauthorized',
    ],
    [
      'network error',
      async () => {
        throw new TypeError('socket hang up');
      },
      'network',
    ],
  ] as const)(
    'returns the endpoint-wide %s instead of an earlier model HTTP 400 during fallback',
    async (_label, secondResponse, expectedCode) => {
      let calls = 0;
      const fetchImpl = vi.fn<typeof fetch>(async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { message: 'unknown model: MiniMax-M4' } }), {
            status: 400,
          });
        }
        return secondResponse();
      });
      const harness = createHarness(
        { provider: syncedOfficialCatalog() },
        { tester: new ModelConnectionTester({ fetchImpl }) },
      );

      const outcome = await harness.service.testProvider('minimax_api', {
        apiKeyOverride: MINIMAX_KEY,
      });

      expect(calls).toBe(2);
      expect(outcome).toMatchObject({
        ok: false,
        status: { state: 'failed', lastErrorCode: expectedCode },
      });
    },
  );

  it('does not let a failed strict single-model cache entry shadow a passing provider check, and invalidates when a fallback model disappears', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model?: string;
        thinking?: { type?: string };
      };
      if (body.model === 'MiniMax-M3' && body.thinking?.type === 'disabled') {
        return new Response(JSON.stringify({ error: { message: 'off rejected' } }), {
          status: 400,
        });
      }
      if (body.model === 'MiniMax-M4') {
        return new Response(JSON.stringify({ error: { message: 'M4 unavailable' } }), {
          status: 400,
        });
      }
      return new Response(
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'pong' }],
        }),
        { status: 200 },
      );
    });
    const harness = createHarness(
      {
        minimax_api: { apiKey: MINIMAX_KEY },
        provider: {
          minimax: {
            model_order: ['MiniMax-M3'],
            models: {
              'MiniMax-M3': {
                name: 'M3',
                limit: { context: 512_000, output: 128_000 },
                thinking_config: { mode: 'switchable', default_value: 'true' },
              },
            },
          },
        },
      },
      { tester: new ModelConnectionTester({ fetchImpl }) },
    );

    // Strict per-model test fails because `off` fails, writing model_status['minimax_api/MiniMax-M3']=failed
    await expect(harness.service.testModel('minimax_api', 'MiniMax-M3')).resolves.toMatchObject({
      ok: false,
    });
    // Provider-level check passes on `on`, and getMinimaxApiKeyStatus must read provider_status=available
    await expect(harness.service.testProvider('minimax_api')).resolves.toMatchObject({
      ok: true,
    });
    expect(harness.service.getMinimaxApiKeyStatus().cachedStatus).toMatchObject({
      state: 'available',
    });

    // Now test fallback-model removal invalidating the provider fingerprint
    harness.config.provider.minimax = {
      model_order: ['MiniMax-M4', 'MiniMax-M3'],
      models: {
        'MiniMax-M4': { name: 'M4', limit: { context: 400_000, output: 128_000 } },
        'MiniMax-M3': {
          name: 'M3',
          limit: { context: 512_000, output: 128_000 },
          thinking_config: { mode: 'switchable', default_value: 'true' },
        },
      },
    };
    await expect(harness.service.testProvider('minimax_api')).resolves.toMatchObject({
      ok: true,
    });
    expect(harness.service.getMinimaxApiKeyStatus().cachedStatus).toMatchObject({
      state: 'available',
    });

    delete harness.config.provider.minimax.models?.['MiniMax-M3'];
    expect(harness.service.getMinimaxApiKeyStatus().cachedStatus).toBeUndefined();
  });
});
