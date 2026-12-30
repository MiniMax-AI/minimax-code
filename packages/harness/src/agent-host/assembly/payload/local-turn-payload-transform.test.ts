import {
  isContextOverflow,
  streamSimple,
  type Api,
  type Context,
  type Model,
} from '@earendil-works/pi-ai';
import {
  createRequestBodyByteLimitFetch,
  withStreamSimpleBodyAdmission,
} from '@mavis/agent-core/pi-turn-runner';
import { isRequestMediaRejection } from '@mavis/context-manager';
import { ThinkingLevel, ThinkingMode } from '@mavis/protocol';
import { describe, expect, it, vi } from 'vitest';

import {
  buildLocalRequestPayloadTransform,
  buildPromptSuggestionPayloadTransform,
  buildLocalTurnPayloadTransform,
  buildTurnPayloadTransforms,
  resolveCoordinatorGenuineUserQueryText,
} from './local-turn-payload-transform.js';

const MESSAGES_API = 'anthropic-messages';
const MESSAGES_SUFFIX = MESSAGES_API.slice(0, -'-messages'.length);
const messagesApiModel = {
  api: MESSAGES_API,
} as Model<Api>;
const completionsApiModel = { api: 'openai-completions' } as Model<Api>;
const responsesApiModel = { api: 'openai-responses' } as Model<Api>;

class PayloadCaptured extends Error {
  constructor() {
    super('payload captured');
    this.name = 'PayloadCaptured';
  }
}

const payloadCaptureContext: Context = {
  messages: [{ role: 'user', content: 'Hello', timestamp: 1 }],
};

function customModel(api: Api): Model<Api> {
  return {
    id: 'custom-model',
    name: 'Custom Model',
    api,
    provider: 'custom_provider:work',
    baseUrl: 'http://127.0.0.1:9',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
    ...(api === 'openai-completions'
      ? { compat: { thinkingFormat: 'openai', supportsReasoningEffort: true } }
      : {}),
  };
}

async function captureProviderPayload(
  api: Api,
  thinkingRequestPatch: Readonly<Record<string, unknown>>,
  outputSchema?: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const model = customModel(api);
  const transform = buildLocalRequestPayloadTransform(
    {
      agentConfig: { model: {} },
      llm: {
        model,
        apiKey: 'fake-key',
        maxTokens: model.maxTokens,
        thinkingRequestPatch,
      },
      sessionId: 'session-thinking-off-boundary',
      signal: new AbortController().signal,
      ...(outputSchema
        ? { outputContract: { type: 'json_schema' as const, schema: outputSchema } }
        : {}),
    },
    {},
  );
  let captured: Record<string, unknown> | undefined;
  const stream = streamSimple(model, payloadCaptureContext, {
    apiKey: 'fake-key',
    onPayload: async (payload, calledModel) => {
      const transformed = (await transform(payload, calledModel)) ?? payload;
      captured = transformed as Record<string, unknown>;
      throw new PayloadCaptured();
    },
  });

  await stream.result();
  if (!captured) throw new Error('Expected Provider payload to be captured before request');
  return captured;
}

describe('buildLocalRequestPayloadTransform structured output', () => {
  const outputSchema = {
    type: 'object',
    properties: { status: { type: 'string' } },
    required: ['status'],
    additionalProperties: false,
  };

  it('maps json_object onto an OpenAI-compatible Completions request', async () => {
    const model = customModel('openai-completions');
    const transform = buildLocalRequestPayloadTransform(
      {
        agentConfig: {
          model: { capabilities: { support_json_object_output: false } },
        },
        llm: {
          model,
          apiKey: 'fake-key',
          maxTokens: model.maxTokens,
          supportsJsonObjectOutput: true,
        },
        sessionId: 'session-json-object',
        signal: new AbortController().signal,
        outputContract: { type: 'json_object' },
      },
      {},
    );
    const payload = { messages: [] };

    await expect(transform(payload, model)).resolves.toBe(payload);
    expect(payload).toEqual({
      messages: [],
      response_format: { type: 'json_object' },
    });
  });

  it('rejects json_object before calling a Provider API that cannot enforce it', async () => {
    const model = customModel('anthropic-messages');
    const transform = buildLocalRequestPayloadTransform(
      {
        agentConfig: { model: {} },
        llm: { model, apiKey: 'fake-key', maxTokens: model.maxTokens },
        sessionId: 'session-json-object',
        signal: new AbortController().signal,
        outputContract: { type: 'json_object' },
      },
      {},
    );

    await expect(transform({}, model)).rejects.toMatchObject({
      category: 'config',
      code: 'MODEL_CAPABILITY_UNAVAILABLE',
      message: expect.stringContaining('Provider API anthropic-messages'),
      retryable: false,
    });
  });

  it('rejects an OpenAI-compatible model without an explicit json_object capability', async () => {
    const model = customModel('openai-completions');
    const transform = buildLocalRequestPayloadTransform(
      {
        agentConfig: {
          model: {
            provider: 'minimax',
            model_id: 'MiniMax-M3',
            capabilities: { support_json_object_output: true },
          },
        },
        llm: {
          model,
          apiKey: 'fake-key',
          maxTokens: model.maxTokens,
          supportsJsonObjectOutput: false,
        },
        sessionId: 'session-m3-json-object',
        signal: new AbortController().signal,
        outputContract: { type: 'json_object' },
      },
      {},
    );

    await expect(transform({}, model)).rejects.toMatchObject({
      category: 'config',
      code: 'MODEL_CAPABILITY_UNAVAILABLE',
      message: expect.stringContaining('support_json_object_output'),
      retryable: false,
    });
  });

  it('patches the actual Anthropic Messages payload and preserves output_config fields', async () => {
    const payload = await captureProviderPayload(
      'anthropic-messages',
      { output_config: { effort: 'high' } },
      outputSchema,
    );

    expect(payload.output_config).toEqual({
      effort: 'high',
      format: { type: 'json_schema', schema: outputSchema },
    });
  });

  it.each([
    [
      'openai-responses',
      { text: { verbosity: 'low' } },
      {
        text: {
          verbosity: 'low',
          format: {
            type: 'json_schema',
            name: 'mcode_output',
            strict: true,
            schema: outputSchema,
          },
        },
      },
    ],
    [
      'openai-completions',
      {},
      {
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'mcode_output',
            strict: true,
            schema: outputSchema,
          },
        },
      },
    ],
    [
      'anthropic-messages',
      { output_config: { effort: 'high' } },
      {
        output_config: {
          effort: 'high',
          format: {
            type: 'json_schema',
            schema: outputSchema,
          },
        },
      },
    ],
  ] as const)(
    'maps the contract onto %s without changing the caller schema',
    async (api, initialPayload, expected) => {
      const model = customModel(api);
      const schemaSnapshot = structuredClone(outputSchema);
      const transform = buildLocalRequestPayloadTransform(
        {
          agentConfig: { model: {} },
          llm: { model, apiKey: 'fake-key', maxTokens: model.maxTokens },
          sessionId: 'session-output-schema',
          signal: new AbortController().signal,
          outputContract: { type: 'json_schema', schema: outputSchema },
        },
        {},
      );
      const payload: Record<string, unknown> = structuredClone(initialPayload);

      await expect(transform(payload, model)).resolves.toBe(payload);
      expect(payload).toEqual(expected);
      expect(outputSchema).toEqual(schemaSnapshot);
    },
  );

  it('fails explicitly when the selected Provider API cannot enforce the contract', async () => {
    const model = customModel('openai-codex-responses');
    const transform = buildLocalRequestPayloadTransform(
      {
        agentConfig: { model: {} },
        llm: { model, apiKey: 'fake-key', maxTokens: model.maxTokens },
        sessionId: 'session-output-schema',
        signal: new AbortController().signal,
        outputContract: { type: 'json_schema', schema: outputSchema },
      },
      {},
    );

    await expect(transform({}, model)).rejects.toMatchObject({
      category: 'config',
      code: 'MODEL_CAPABILITY_UNAVAILABLE',
      message: '--output-schema is unsupported for Provider API openai-codex-responses.',
      retryable: false,
    });
  });
});

describe('buildLocalRequestPayloadTransform nested request patches', () => {
  it('merges nested provider fields and removes undefined leaves', async () => {
    const model = customModel(MESSAGES_API);
    const transform = buildLocalRequestPayloadTransform(
      {
        agentConfig: { model: {} },
        llm: {
          model,
          apiKey: 'fake-key',
          maxTokens: model.maxTokens,
          thinkingRequestPatch: {
            output_config: { effort: 'high', stale: undefined },
          },
        },
        sessionId: 'session-nested-request-patch',
        signal: new AbortController().signal,
      },
      {},
    );
    const payload = {
      messages: [],
      output_config: { verbosity: 'low', stale: true },
    };

    await expect(transform(payload, model)).resolves.toBe(payload);
    expect(payload).toEqual({
      messages: [],
      output_config: { verbosity: 'low', effort: 'high' },
    });
  });
});

describe('buildLocalTurnPayloadTransform', () => {
  it('projects v2-owned video and thinking capabilities into the provider payload', async () => {
    const transform = buildLocalTurnPayloadTransform(
      {
        model: {
          thinking_level: ThinkingLevel.HIGH,
          capabilities: {
            support_video: true,
            openplatform_thinking_variants: {
              thinking: { type: 'enabled', budget_tokens: 2048 },
            },
          },
        },
      },
      { thinkingLevel: 'high' },
    );
    const payload = {
      output_config: { effort: 'high' },
      messages: [
        {
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'video/mp4', data: 'payload' },
            },
          ],
        },
      ],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBe(payload);
    expect(payload).toEqual({
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [
        {
          content: [
            {
              type: 'video',
              source: { type: 'base64', media_type: 'video/mp4', data: 'payload' },
            },
          ],
        },
      ],
    });
  });

  it('patches video blocks in every history message without short-circuiting', async () => {
    const transform = buildLocalTurnPayloadTransform({
      model: { capabilities: { support_video: true } },
    });
    const payload = {
      messages: ['first', 'second', 'third'].map((data) => ({
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'video/mp4', data },
          },
        ],
      })),
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBe(payload);

    expect(payload.messages.map((message) => message.content[0]?.type)).toEqual([
      'video',
      'video',
      'video',
    ]);
  });

  it('does not mutate unsupported provider payloads', async () => {
    const transform = buildLocalTurnPayloadTransform({
      model: { capabilities: { support_video: true } },
    });
    const payload = { messages: [] };

    await expect(
      transform(payload, { api: 'google-generative-ai' } as Model<Api>),
    ).resolves.toBeUndefined();
    expect(payload).toEqual({ messages: [] });
  });

  it('uses the none-thinking variant without requiring video support', async () => {
    const transform = buildLocalTurnPayloadTransform({
      model: {
        thinking_level: ThinkingLevel.OFF,
        capabilities: {
          openplatform_thinking_variants: {
            'none-thinking': { type: 'disabled' },
          },
        },
      },
    });
    const payload = {
      output_config: { effort: 'none' },
      messages: [],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBe(payload);
    expect(payload).toEqual({
      thinking: { type: 'disabled' },
      messages: [],
    });
  });

  it('walks nested content and ignores malformed or non-video blocks', async () => {
    const transform = buildLocalTurnPayloadTransform({
      model: {
        capabilities: {
          support_video: true,
          openplatform_thinking_variants: {},
        },
      },
    });
    const payload = {
      messages: [
        null,
        { content: 'not-an-array' },
        {
          content: [
            null,
            {
              type: 'container',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'image' },
                },
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'video/webm', data: 'video' },
                },
              ],
            },
          ],
        },
      ],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBe(payload);
    expect(payload.messages[2]).toEqual({
      content: [
        null,
        {
          type: 'container',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'image' },
            },
            {
              type: 'video',
              source: { type: 'base64', media_type: 'video/webm', data: 'video' },
            },
          ],
        },
      ],
    });
  });

  it('returns undefined when a Messages API payload needs no mutation', async () => {
    const transform = buildLocalTurnPayloadTransform({
      model: {
        capabilities: {
          support_video: true,
          openplatform_thinking_variants: {
            thinking: { type: 'enabled' },
          },
        },
      },
    });
    const payload = {
      messages: [{ content: [{ type: 'text', text: 'hello' }] }],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBeUndefined();
    await expect(transform('not-an-object', messagesApiModel)).resolves.toBeUndefined();
  });
});

describe('buildLocalTurnPayloadTransform Chat Completions video', () => {
  it('sends inline videos as video_url parts on Chat Completions', async () => {
    const transform = buildLocalTurnPayloadTransform({
      model: { capabilities: { support_video: true } },
    });
    const payload = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What happens here?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } },
            { type: 'image_url', image_url: { url: 'data:video/mp4;base64,dmlk' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call-1', content: '(see attached image)' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Attached image(s) from tool result:' },
            { type: 'image_url', image_url: { url: 'data:video/mkv;base64,bWt2' } },
          ],
        },
      ],
    };

    await expect(transform(payload, completionsApiModel)).resolves.toBe(payload);

    expect(payload.messages[0]?.content).toEqual([
      { type: 'text', text: 'What happens here?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } },
      { type: 'video_url', video_url: { url: 'data:video/mp4;base64,dmlk' } },
    ]);
    expect(payload.messages[2]?.content).toEqual([
      { type: 'text', text: 'Attached image(s) from tool result:' },
      { type: 'video_url', video_url: { url: 'data:video/x-matroska;base64,bWt2' } },
    ]);
  });

  it('leaves Chat Completions videos untouched when the model declares no video', async () => {
    const transform = buildLocalTurnPayloadTransform({ model: { capabilities: {} } });
    const payload = {
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:video/mp4;base64,dmlk' } }],
        },
      ],
    };

    await expect(transform(payload, completionsApiModel)).resolves.toBeUndefined();
    expect(payload.messages[0]?.content).toEqual([
      { type: 'image_url', image_url: { url: 'data:video/mp4;base64,dmlk' } },
    ]);
  });
});

describe('buildLocalTurnPayloadTransform Responses video', () => {
  it('sends inline videos as input_video parts in messages and tool results', async () => {
    const transform = buildLocalTurnPayloadTransform({
      model: { capabilities: { support_video: true } },
    });
    const payload = {
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'What happens here?' },
            { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,aW1n' },
            { type: 'input_image', detail: 'auto', image_url: 'data:video/mp4;base64,dmlk' },
          ],
        },
        { type: 'function_call', call_id: 'call-1', name: 'read', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'call-1',
          output: [
            { type: 'input_text', text: 'Read video file [video/mkv]' },
            { type: 'input_image', detail: 'auto', image_url: 'data:video/mkv;base64,bWt2' },
          ],
        },
      ],
    };

    await expect(transform(payload, responsesApiModel)).resolves.toBe(payload);

    expect(payload.input[0]?.content).toEqual([
      { type: 'input_text', text: 'What happens here?' },
      { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,aW1n' },
      { type: 'input_video', video_url: 'data:video/mp4;base64,dmlk' },
    ]);
    expect(payload.input[2]?.output).toEqual([
      { type: 'input_text', text: 'Read video file [video/mkv]' },
      { type: 'input_video', video_url: 'data:video/x-matroska;base64,bWt2' },
    ]);
  });

  it('leaves Responses videos untouched when the model declares no video', async () => {
    const transform = buildLocalTurnPayloadTransform({ model: { capabilities: {} } });
    const part = { type: 'input_image', detail: 'auto', image_url: 'data:video/mp4;base64,dmlk' };
    const payload = { input: [{ role: 'user', content: [part] }] };

    await expect(transform(payload, responsesApiModel)).resolves.toBeUndefined();
    expect(payload.input[0]?.content).toEqual([
      { type: 'input_image', detail: 'auto', image_url: 'data:video/mp4;base64,dmlk' },
    ]);
  });
});

describe('buildLocalTurnPayloadTransform custom-provider top efforts', () => {
  it.each(['xhigh', 'max'] as const)(
    'preserves matching custom-provider %s output config',
    async (effort) => {
      const transform = buildLocalTurnPayloadTransform(
        {
          model: {
            thinking_level: ThinkingLevel.XHIGH,
            capabilities: {
              openplatform_thinking_variants: {
                thinking: { type: 'adaptive' },
              },
            },
          },
        },
        { thinkingLevel: effort },
      );
      const payload = {
        messages: [],
        output_config: { effort },
      };
      const model = {
        ...messagesApiModel,
        provider: 'custom_provider:work',
        thinkingLevelMap: { [effort]: effort },
      } as Model<Api>;

      await expect(transform(payload, model)).resolves.toBe(payload);
      expect(payload).toEqual({
        thinking: { type: 'adaptive' },
        messages: [],
        output_config: { effort },
      });
    },
  );

  it.each([
    {
      label: 'non-custom provider',
      provider: 'minimax',
      thinkingLevelMap: { xhigh: 'xhigh' },
    },
    {
      label: 'mismatched custom-provider map',
      provider: 'custom_provider:work',
      thinkingLevelMap: { xhigh: 'max' },
    },
  ])('removes top-effort output config for $label', async ({ provider, thinkingLevelMap }) => {
    const transform = buildLocalTurnPayloadTransform(
      {
        model: {
          thinking_level: ThinkingLevel.XHIGH,
          capabilities: {
            openplatform_thinking_variants: {
              thinking: { type: 'adaptive' },
            },
          },
        },
      },
      { thinkingLevel: 'xhigh' },
    );
    const payload = {
      messages: [],
      output_config: { effort: 'xhigh' },
    };

    await expect(
      transform(payload, {
        ...messagesApiModel,
        provider,
        thinkingLevelMap,
      } as Model<Api>),
    ).resolves.toBe(payload);
    expect(payload).toEqual({
      thinking: { type: 'adaptive' },
      messages: [],
    });
  });
});

describe('buildLocalTurnPayloadTransform File API', () => {
  it('uses the resolved managed transport for File API uploads', async () => {
    const managedFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer managed-token-v1');
      return new Response(
        JSON.stringify({ file: { file_id: 42 }, base_resp: { status_code: 0 } }),
        { status: 200 },
      );
    });
    const rawFetch = vi.fn<typeof fetch>();
    const storeSet = vi.fn();
    const model = {
      ...customModel(MESSAGES_API),
      baseUrl: `https://gateway.example/mavis/api/v1/llm/${MESSAGES_SUFFIX}`,
    };
    const transform = buildLocalRequestPayloadTransform(
      {
        agentConfig: {
          model: {
            capabilities: {
              support_files_api: true,
              files_api_upload_endpoint: '/v1/files/upload',
              files_api_file_id_ttl_sec: 0,
            },
          },
        },
        llm: {
          model,
          apiKey: 'sk-xxx',
          maxTokens: model.maxTokens,
          managedProvider: true,
          fetch: managedFetch as unknown as typeof fetch,
          fileApiGatewayAuth: {
            gatewayHeaders: { Authorization: 'Bearer managed-token-v1' },
            callerIdentityHash: 'caller-user-1',
          },
        },
        sessionId: 'session-managed-file-api',
        signal: new AbortController().signal,
      },
      {
        fileApi: {
          uploadStores: {
            forSession: (sessionId) => {
              expect(sessionId).toBe('session-managed-file-api');
              return { get: () => undefined, set: storeSet };
            },
          },
          fetchImpl: rawFetch,
        },
      },
    );
    const payload = {
      messages: [
        {
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
            },
          ],
        },
      ],
    };

    await expect(transform(payload, model)).resolves.toBe(payload);
    expect(payload.messages[0]?.content[0]?.source).toEqual({
      type: 'url',
      url: 'mm_file://42',
    });
    expect(managedFetch).toHaveBeenCalledOnce();
    expect(rawFetch).not.toHaveBeenCalled();
    expect(storeSet).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({ ttlSec: 0 }),
    );
  });

  it('runs video, File API, then thinking in v1 wire order', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.body as FormData).get('purpose')).toBe('video_understanding');
      return new Response(
        JSON.stringify({ file: { file_id: 42 }, base_resp: { status_code: 0 } }),
        { status: 200 },
      );
    });
    const transform = buildLocalTurnPayloadTransform(
      {
        model: {
          thinking_level: ThinkingLevel.HIGH,
          capabilities: {
            support_video: true,
            support_files_api: true,
            files_api_upload_endpoint: '/v1/files/upload',
            files_api_ref_scheme: 'mm_file://',
            openplatform_thinking_variants: {
              thinking: { type: 'enabled', budget_tokens: 2048 },
            },
          },
        },
      },
      {
        thinkingLevel: 'high',
        managedProvider: true,
        modelBaseUrl: `https://gateway.example/mavis/api/v1/llm/${MESSAGES_SUFFIX}`,
        gatewayAuth: {
          gatewayHeaders: { Token: 'matrix-token' },
          callerIdentityHash: 'caller-user-1',
        },
        fileApiUploadStore: { get: () => undefined, set: () => undefined },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    const payload = {
      output_config: { effort: 'high' },
      messages: [
        {
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'video/mp4',
                data: Buffer.from('video').toString('base64'),
              },
            },
          ],
        },
      ],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBe(payload);
    expect(payload).toEqual({
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [
        {
          content: [
            {
              type: 'video',
              source: { type: 'url', url: 'mm_file://42' },
            },
          ],
        },
      ],
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('fails closed for BYOK and missing managed-login auth', async () => {
    const fetchImpl = vi.fn();
    const agentConfig = {
      model: {
        capabilities: {
          support_files_api: true,
          files_api_upload_endpoint: '/v1/files/upload',
        },
      },
    };
    const payload = {
      messages: [
        {
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
            },
          ],
        },
      ],
    };
    const store = { get: () => undefined, set: () => undefined };

    const byok = buildLocalTurnPayloadTransform(agentConfig, {
      managedProvider: false,
      modelBaseUrl: `https://custom.example/${MESSAGES_SUFFIX}`,
      gatewayAuth: {
        gatewayHeaders: { Token: 'must-not-leak' },
        callerIdentityHash: 'caller-user-1',
      },
      fileApiUploadStore: store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const unauthenticated = buildLocalTurnPayloadTransform(agentConfig, {
      managedProvider: true,
      modelBaseUrl: `https://gateway.example/${MESSAGES_SUFFIX}`,
      fileApiUploadStore: store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(byok(structuredClone(payload), messagesApiModel)).resolves.toBeUndefined();
    await expect(
      unauthenticated(structuredClone(payload), messagesApiModel),
    ).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('buildLocalTurnPayloadTransform Matroska video', () => {
  it('renames the video/mkv spelling the gateway rejects to video/x-matroska', async () => {
    const transform = buildLocalTurnPayloadTransform({
      model: { capabilities: { support_video: true } },
    });
    const block = (type: string, mediaType: string) => ({
      type,
      source: { type: 'base64', media_type: mediaType, data: 'video' },
    });
    const payload = {
      messages: [
        {
          content: [
            block('image', 'video/mkv'),
            block('video', ' VIDEO/MKV '),
            block('video', 'video/x-matroska'),
            block('image', 'video/mp4'),
            { type: 'container', content: [block('image', 'video/mkv')] },
          ],
        },
      ],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBe(payload);
    expect(payload.messages[0]?.content).toEqual([
      block('video', 'video/x-matroska'),
      block('video', 'video/x-matroska'),
      block('video', 'video/x-matroska'),
      block('video', 'video/mp4'),
      { type: 'container', content: [block('video', 'video/x-matroska')] },
    ]);
  });

  it('keeps the video/mkv spelling when the model has no video support', async () => {
    const transform = buildLocalTurnPayloadTransform({ model: { capabilities: {} } });
    const payload = {
      messages: [
        {
          content: [
            { type: 'video', source: { type: 'base64', media_type: 'video/mkv', data: 'video' } },
          ],
        },
      ],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBeUndefined();
    expect(payload.messages[0]?.content[0]?.source.media_type).toBe('video/mkv');
  });

  it('uploads a renamed mkv video under the extension the File API accepts', async () => {
    const uploads: Array<{ readonly name: string; readonly type: string }> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File;
      uploads.push({ name: file.name, type: file.type });
      return new Response(JSON.stringify({ file: { file_id: 7 }, base_resp: { status_code: 0 } }), {
        status: 200,
      });
    });
    const transform = buildLocalTurnPayloadTransform(
      {
        model: {
          capabilities: {
            support_video: true,
            support_files_api: true,
            files_api_upload_endpoint: '/v1/files/upload',
          },
        },
      },
      {
        managedProvider: true,
        modelBaseUrl: `https://gateway.example/mavis/api/v1/llm/${MESSAGES_SUFFIX}`,
        gatewayAuth: {
          gatewayHeaders: { Token: 'matrix-token' },
          callerIdentityHash: 'caller-user-1',
        },
        fileApiUploadStore: { get: () => undefined, set: () => undefined },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    const payload = {
      messages: [
        {
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'video/mkv',
                data: Buffer.from('video').toString('base64'),
              },
            },
          ],
        },
      ],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBe(payload);
    expect(uploads).toEqual([{ name: 'mavis-media.mkv', type: 'video/x-matroska' }]);
    expect(payload.messages[0]?.content[0]).toEqual({
      type: 'video',
      source: { type: 'url', url: 'mm_file://7' },
    });
  });
});

describe('buildLocalTurnPayloadTransform File API final payload scope', () => {
  it('does not call the gateway for an oversized attachment already demoted to a path', async () => {
    const fetchImpl = vi.fn();
    const transform = buildLocalTurnPayloadTransform(
      {
        model: {
          capabilities: {
            support_video: true,
            support_files_api: true,
            files_api_upload_endpoint: '/v1/files/upload',
          },
        },
      },
      {
        managedProvider: true,
        modelBaseUrl: `https://gateway.example/mavis/api/v1/llm/${MESSAGES_SUFFIX}`,
        gatewayAuth: {
          gatewayHeaders: { Token: 'runtime-user-token' },
          callerIdentityHash: 'caller-user-1',
        },
        fileApiUploadStore: { get: () => undefined, set: () => undefined },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    const payload = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '[video attachment demoted: /workspace/oversized.mp4]',
            },
          ],
        },
      ],
    };

    await expect(transform(payload, messagesApiModel)).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not upload media removed by context trimming before request preparation', async () => {
    const fetchImpl = vi.fn();
    const transform = buildLocalTurnPayloadTransform(
      {
        model: {
          capabilities: {
            support_files_api: true,
            files_api_upload_endpoint: '/v1/files/upload',
          },
        },
      },
      {
        managedProvider: true,
        modelBaseUrl: `https://gateway.example/mavis/api/v1/llm/${MESSAGES_SUFFIX}`,
        gatewayAuth: {
          gatewayHeaders: { Token: 'runtime-user-token' },
          callerIdentityHash: 'caller-user-1',
        },
        fileApiUploadStore: { get: () => undefined, set: () => undefined },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    const preTrimPayload = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'TRIMMED_MEDIA' },
            },
          ],
        },
      ],
    };
    const finalPayload = {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'retained context' }] }],
    };

    expect(JSON.stringify(preTrimPayload)).toContain('TRIMMED_MEDIA');
    await expect(transform(finalPayload, messagesApiModel)).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('final Provider payload byte admission', () => {
  it.each(['cached', 'uploaded', 'upload-failed', 'byok'] as const)(
    'checks actual Messages payload after Files API: %s',
    async (mode) => {
      const model = {
        ...customModel(MESSAGES_API),
        input: ['text', 'image'] as ('text' | 'image')[],
        baseUrl: `https://gateway.example/${MESSAGES_SUFFIX}/v1`,
      };
      const maxRequestBodyBytes = 2_048;
      const context: Context = {
        messages: [
          {
            role: 'user',
            timestamp: 1,
            content: [
              { type: 'text', text: 'Inspect /assets/video.mp4' },
              { type: 'image', mimeType: 'video/mp4', data: 'YWFh'.repeat(2_048) },
            ],
          },
        ],
      };
      const original = structuredClone(context);
      const upload = vi.fn<typeof fetch>(async () =>
        mode === 'upload-failed'
          ? new Response('unavailable', { status: 503 })
          : new Response(JSON.stringify({ file: { file_id: 42 }, base_resp: { status_code: 0 } })),
      );
      const transport = vi.fn<typeof fetch>(async (_url, init) => {
        const body = String(init?.body);
        expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(maxRequestBodyBytes);
        expect(body).toContain('mm_file://42');
        throw new PayloadCaptured();
      });
      const transform = buildLocalRequestPayloadTransform(
        {
          agentConfig: {
            model: {
              capabilities: {
                support_video: true,
                support_files_api: true,
                files_api_upload_endpoint: '/v1/files/upload',
              },
            },
          },
          llm: {
            model,
            managedProvider: mode !== 'byok',
            maxRequestBodyBytes,
            fileApiGatewayAuth: {
              gatewayHeaders: { Token: 'offline' },
              callerIdentityHash: 'offline',
            },
          },
          sessionId: 'byte-admission',
          signal: new AbortController().signal,
        },
        {
          fileApi: {
            uploadStores: {
              forSession: () => ({
                get: () =>
                  mode === 'cached'
                    ? { fileId: '42', expiresAtMs: Date.now() + 60_000 }
                    : undefined,
                set: () => undefined,
              }),
            },
            fetchImpl: upload,
          },
        },
      );
      const result = await streamSimple(model, context, {
        apiKey: 'fake-key',
        onPayload: transform,
        fetch: transport,
        maxRetries: 0,
      }).result();
      if (mode === 'cached' || mode === 'uploaded') {
        expect(transport).toHaveBeenCalledOnce();
      } else {
        expect(transport).not.toHaveBeenCalled();
        expect(result.errorMessage).toContain('Request body too large');
        expect(isContextOverflow(result)).toBe(true);
        // The request-media extension recovers this exactly like a provider 413.
        expect(isRequestMediaRejection(result)).toBe(true);
        expect(result.errorMessage).not.toContain('YWFh');
      }
      expect(upload).toHaveBeenCalledTimes(mode === 'uploaded' || mode === 'upload-failed' ? 1 : 0);
      expect(context).toEqual(original);
    },
  );

  it.each(['anthropic-messages', 'openai-completions', 'openai-responses'] as const)(
    'accepts exact UTF-8 budget and rejects one byte less for %s',
    async (api) => {
      const model = customModel(api);
      const payload = { model: model.id, messages: [{ role: 'user', content: '你好😀' }] };
      const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      const transform = (maxRequestBodyBytes: number) =>
        buildLocalRequestPayloadTransform(
          {
            agentConfig: { model: {} },
            llm: { model, maxRequestBodyBytes },
            sessionId: 'byte-boundary',
            signal: new AbortController().signal,
          },
          {},
        );
      await expect(transform(bytes)(structuredClone(payload), model)).resolves.toBeUndefined();
      await expect(transform(bytes - 1)(structuredClone(payload), model)).rejects.toMatchObject({
        code: 'REQUEST_BODY_TOO_LARGE',
        retryable: false,
      });
    },
  );

  it('includes output format and request patches in final admission', async () => {
    const model = customModel('openai-completions');
    const transform = buildLocalRequestPayloadTransform(
      {
        agentConfig: { model: {} },
        llm: {
          model,
          maxRequestBodyBytes: 512,
          thinkingRequestPatch: { metadata: { note: 'x'.repeat(256) } },
        },
        sessionId: 'byte-output',
        signal: new AbortController().signal,
        outputContract: {
          type: 'json_schema',
          schema: { type: 'object', description: 'y'.repeat(256) },
        },
      },
      {},
    );
    await expect(transform({ messages: [] }, model)).rejects.toMatchObject({
      code: 'REQUEST_BODY_TOO_LARGE',
    });
  });
});

describe('single-pass fetch byte admission', () => {
  it.each([
    'anthropic-messages',
    'openai-completions',
    'openai-responses',
    'google-generative-ai',
  ] as const)(
    'serializes the outbound JSON body once at the fetch boundary and preserves overflow contract for %s',
    async (api) => {
      const model = customModel(api);
      const marker = `你好😀-single-pass-${api}`;
      const context: Context = {
        messages: [
          {
            role: 'user',
            timestamp: 1,
            content: [{ type: 'text', text: marker }],
          },
        ],
      };

      const originalStringify = JSON.stringify;
      let payloadStringifyCalls = 0;
      const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation(((
        value: unknown,
        replacer?: unknown,
        space?: unknown,
      ) => {
        const serialized = originalStringify(
          value,
          replacer as Parameters<typeof JSON.stringify>[1],
          space as Parameters<typeof JSON.stringify>[2],
        );
        if (
          typeof serialized === 'string' &&
          serialized.includes(marker) &&
          value !== null &&
          typeof value === 'object' &&
          ('messages' in value || 'input' in value || 'contents' in value)
        ) {
          payloadStringifyCalls += 1;
        }
        return serialized;
      }) as typeof JSON.stringify);

      try {
        let observedWireBytes = 0;
        const probeTransport = vi.fn<typeof fetch>(async (_url, init) => {
          observedWireBytes = Buffer.byteLength(String(init?.body), 'utf8');
          throw new PayloadCaptured();
        });

        const makeTransform = (maxRequestBodyBytes: number) =>
          buildLocalRequestPayloadTransform(
            {
              agentConfig: { model: {} },
              llm: {
                model,
                maxRequestBodyBytes,
                thinkingRequestPatch: { metadata: { note: 'single-pass' } },
              },
              sessionId: 'single-stringify',
              signal: new AbortController().signal,
            },
            {},
          );

        // Measure exact wire byte length and verify JSON.stringify ran only once (SDK only, not onPayload)
        await (
          await withStreamSimpleBodyAdmission(1_000_000)(model, context, {
            apiKey: 'fake-key',
            onPayload: makeTransform(1_000_000),
            fetch: probeTransport,
            maxRetries: 0,
          })
        ).result();
        expect(probeTransport).toHaveBeenCalledOnce();
        expect(payloadStringifyCalls).toBe(1);
        expect(observedWireBytes).toBeGreaterThan(0);

        // Exact byte budget passes with single serialization
        payloadStringifyCalls = 0;
        const acceptedTransport = vi.fn<typeof fetch>(async () => {
          throw new PayloadCaptured();
        });
        await (
          await withStreamSimpleBodyAdmission(observedWireBytes)(model, context, {
            apiKey: 'fake-key',
            onPayload: makeTransform(observedWireBytes),
            fetch: acceptedTransport,
            maxRetries: 0,
          })
        ).result();
        expect(acceptedTransport).toHaveBeenCalledOnce();
        expect(payloadStringifyCalls).toBe(1);

        // One byte below budget stops at fetch boundary before transport, with 1 serialization and overflow classification
        payloadStringifyCalls = 0;
        const rejectedTransport = vi.fn<typeof fetch>(async () => {
          throw new Error('must not dispatch oversized body');
        });
        const rejected = await (
          await withStreamSimpleBodyAdmission(observedWireBytes - 1)(model, context, {
            apiKey: 'fake-key',
            onPayload: makeTransform(observedWireBytes - 1),
            fetch: rejectedTransport,
            maxRetries: 0,
          })
        ).result();
        expect(rejectedTransport).not.toHaveBeenCalled();
        expect(payloadStringifyCalls).toBe(1);
        expect(rejected.stopReason).toBe('error');
        expect(rejected.errorMessage).toContain('Request body too large (request_too_large)');
        expect(isContextOverflow(rejected)).toBe(true);
        expect(isRequestMediaRejection(rejected)).toBe(true);
      } finally {
        stringifySpy.mockRestore();
      }
    },
  );

  it('enforces the byte cap on Request-object bodies and ReadableStream fallback payloads without leaving an unguarded window', async () => {
    const baseFetch = vi.fn<typeof fetch>(async () => new Response('{"ok":true}', { status: 200 }));
    const requestPayload = JSON.stringify({
      messages: [{ role: 'user', content: 'x'.repeat(256) }],
    });
    const guardedRequestFetch = createRequestBodyByteLimitFetch(baseFetch, 128);
    expect(guardedRequestFetch).toBeDefined();
    if (!guardedRequestFetch) return;

    // 1. Body carried inside a Request instance without init.body
    const reqResponse = await guardedRequestFetch(
      new Request('https://example.test/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: requestPayload,
      }),
    );
    expect(reqResponse.status).toBe(413);
    expect(await reqResponse.text()).toContain('REQUEST_BODY_TOO_LARGE');
    expect(baseFetch).not.toHaveBeenCalled();

    // 2. Non-buffer ReadableStream init.body falls back to admitted payload size
    const fallbackObj = { messages: [{ role: 'user', content: 'y'.repeat(256) }] };
    const guardedStreamFetch = createRequestBodyByteLimitFetch(baseFetch, 128, () => fallbackObj);
    expect(guardedStreamFetch).toBeDefined();
    if (!guardedStreamFetch) return;
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(JSON.stringify(fallbackObj), 'utf8'));
        controller.close();
      },
    });
    const streamResponse = await guardedStreamFetch('https://example.test/v1/messages', {
      method: 'POST',
      body: streamBody,
      duplex: 'half',
    } as RequestInit);
    expect(streamResponse.status).toBe(413);
    expect(await streamResponse.text()).toContain('REQUEST_BODY_TOO_LARGE');
    expect(baseFetch).not.toHaveBeenCalled();
  });
});

describe('prompt suggestion thinking policy', () => {
  // The suggestion follows whatever thinking the user selected for the main
  // Turn: same transform, only the main Turn's output contract is dropped.
  const input = (thinkingLevel: ThinkingLevel, thinking_mode: number, effort?: string) => ({
    agentConfig: {
      model: {
        thinking_level: thinkingLevel,
        ...(effort ? { thinking_effort: effort } : {}),
        capabilities: { thinking_mode },
      },
    },
    llm: {
      model: messagesApiModel,
      managedProvider: true,
      thinkingLevel: thinkingLevel === ThinkingLevel.OFF ? ('off' as const) : ('high' as const),
    },
    sessionId: 'suggestion',
    signal: new AbortController().signal,
  });
  it.each([
    ['switchable model, thinking on with effort', ThinkingLevel.HIGH, 1, 'high'],
    ['switchable model, thinking off', ThinkingLevel.OFF, 1, undefined],
    ['forced-on model with the user effort', ThinkingLevel.HIGH, 2, 'low'],
  ] as const)(
    'produces the same thinking payload as the main request: %s',
    async (_, level, mode, effort) => {
      const main = buildLocalRequestPayloadTransform(input(level, mode, effort) as never, {});
      const suggestion = buildPromptSuggestionPayloadTransform(
        input(level, mode, effort) as never,
        {},
      );
      const mainPayload: Record<string, unknown> = { messages: [], thinking: { type: 'disabled' } };
      const suggestionPayload: Record<string, unknown> = {
        messages: [],
        thinking: { type: 'disabled' },
      };
      await main(mainPayload, messagesApiModel);
      await suggestion(suggestionPayload, messagesApiModel);
      expect(suggestionPayload).toEqual(mainPayload);
    },
  );
  it('drops the main Turn output contract', async () => {
    const contracted = { ...input(ThinkingLevel.OFF, 1), outputContract: { type: 'json_object' } };
    const main = buildLocalRequestPayloadTransform(contracted as never, {});
    const suggestion = buildPromptSuggestionPayloadTransform(contracted as never, {});
    // This Provider API cannot enforce json_object, so the main request refuses;
    // the suggestion never carries the contract and is unaffected.
    await expect(main({ messages: [] }, messagesApiModel)).rejects.toMatchObject({
      code: 'MODEL_CAPABILITY_UNAVAILABLE',
    });
    const payload: Record<string, unknown> = { messages: [] };
    await suggestion(payload, messagesApiModel);
    expect(payload).not.toHaveProperty('response_format');
  });
});

describe('buildTurnPayloadTransforms', () => {
  const input = {
    lease: { sessionId: 'bunny', signal: new AbortController().signal },
    preparation: {
      agentConfig: {
        model: {
          thinking_level: ThinkingLevel.HIGH,
          thinking_effort: 'high',
          capabilities: { thinking_mode: ThinkingMode.SWITCHABLE },
        },
      },
      llm: { model: messagesApiModel, managedProvider: true, thinkingLevel: 'high' },
    },
  };

  it('sends a fresh user request with the selected effort and no tool_choice', async () => {
    const transforms = buildTurnPayloadTransforms(input as never, undefined, {});
    expect(transforms).not.toHaveProperty('auxiliaryPayloadTransform');
    const payload: Record<string, unknown> = {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ name: 'send_to_user', input_schema: { type: 'object' } }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    };
    await transforms.payloadTransform?.(payload, messagesApiModel);
    expect(payload).not.toHaveProperty('tool_choice');
    expect(payload.output_config).toEqual({ effort: 'high' });
  });
});

describe('resolveCoordinatorGenuineUserQueryText', () => {
  const answer = {
    kind: 'questionnaire-response',
    requestId: 'ask_1',
    mode: 'questionnaire',
    purpose: 'ordinary',
  };
  const resolve = (canonical: string, origin?: unknown) =>
    resolveCoordinatorGenuineUserQueryText(
      {
        request: {
          provenance: { source: 'api', ...(origin ? { sourceContext: { origin } } : {}) },
        },
        preparation: {
          agentConfig: {
            agent_profile: {
              trusted_builtin: true,
              canonical_view_name: canonical,
              ...(canonical === 'bunny' ? { coordination: { role: 'coordinator' } } : {}),
            },
          },
        },
      } as never,
      '<questionnaire-response/>',
    );

  it("treats a requeued answer as the user's answer, not typed text, only for a coordinator", () => {
    expect(resolve('bunny', answer)).toBe('');
    expect(resolve('bunny')).toBe('<questionnaire-response/>');
    expect(resolve('mavis', answer)).toBe('<questionnaire-response/>');
  });
});

describe('buildLocalRequestPayloadTransform File API default TTL', () => {
  it('uses the default TTL when the model omits files_api_file_id_ttl_sec', async () => {
    const managedFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ file: { file_id: 7 }, base_resp: { status_code: 0 } }), {
          status: 200,
        }),
    );
    const storeSet = vi.fn();
    const model = {
      ...customModel(MESSAGES_API),
      baseUrl: `https://gateway.example/mavis/api/v1/llm/${MESSAGES_SUFFIX}`,
    };
    const transform = buildLocalRequestPayloadTransform(
      {
        agentConfig: {
          model: {
            capabilities: {
              support_files_api: true,
              files_api_upload_endpoint: '/v1/files/upload',
            },
          },
        },
        llm: {
          model,
          apiKey: 'sk-xxx',
          maxTokens: model.maxTokens,
          managedProvider: true,
          fetch: managedFetch as unknown as typeof fetch,
          fileApiGatewayAuth: {
            gatewayHeaders: { Authorization: 'Bearer managed-token-v1' },
            callerIdentityHash: 'caller-user-1',
          },
        },
        sessionId: 'session-default-file-api-ttl',
        signal: new AbortController().signal,
      },
      {
        fileApi: {
          uploadStores: { forSession: () => ({ get: () => undefined, set: storeSet }) },
        },
      },
    );
    const payload = {
      messages: [
        {
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
            },
          ],
        },
      ],
    };

    await expect(transform(payload, model)).resolves.toBe(payload);
    expect(managedFetch).toHaveBeenCalledOnce();
    expect(storeSet).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({ ttlSec: 601_200 }),
    );
  });
});
