import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { withLLMRetry } from '@mavis/agent-core/pi-turn-runner';
import { isRequestMediaRejection } from '@mavis/context-manager';
import {
  formatByokErrorAttribution,
  parseByokErrorAttribution,
} from '@mavis/shared/byok-error-attribution';
import {
  isLLMDeterministicRequestRejection,
  LLM_ERROR_CODES,
  normalizeLLMError,
  toLLMMetricErrorKind,
} from '@mavis/shared/llm-error-classifier';
import { describe, expect, it } from 'vitest';

import { MINIMAX_API_DEFAULT_BASE_URL, MINIMAX_API_FORMAT } from '../catalog/minimax-api.js';
import { withByokErrorAttribution } from './byok-error-attribution.js';

const JSON_BODY_413 =
  '413 {"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum allowed number of bytes."}}';

function failedWith(errorMessage: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'custom',
    model: 'm',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage,
    timestamp: 0,
  };
}

async function attributed(
  errorMessage: string,
  input: {
    readonly providerId?: string;
    readonly api?: string;
    readonly baseUrl?: string;
    readonly apiKeyRoute?: boolean;
    readonly providerError?: unknown;
    readonly onProviderError?: (error: unknown) => void;
  } = {},
): Promise<AssistantMessage> {
  const base: StreamFn = (model, _context, options) => {
    if (input.providerError !== undefined) options?.onProviderError?.(input.providerError, model);
    const stream = createAssistantMessageEventStream();
    const final = failedWith(errorMessage);
    stream.push({ type: 'error', reason: 'error', error: final });
    stream.end();
    return stream;
  };
  const streamFn = withByokErrorAttribution({
    streamFn: base,
    providerId: input.providerId ?? 'custom_provider:p',
    apiKeyRoute: input.apiKeyRoute ?? true,
  });
  const stream = await streamFn(
    {
      api: input.api ?? MINIMAX_API_FORMAT,
      baseUrl: input.baseUrl ?? 'https://example.invalid',
    } as never,
    { messages: [] },
    input.onProviderError ? { onProviderError: input.onProviderError } : {},
  );
  return stream.result();
}

const BUDGET_BODY =
  '{"error":{"code":"budget_exceeded","message":"预算不足，请申请或调整预算后重试。","type":"budget_exceeded"}}';

function payloadOf(message: AssistantMessage): Record<string, unknown> {
  const text = message.errorMessage ?? '';
  return JSON.parse(text.slice(text.indexOf('{'))) as Record<string, unknown>;
}

describe('MiniMax API key quota attribution', () => {
  const messagesPath = new URL(MINIMAX_API_DEFAULT_BASE_URL).pathname;
  const official = `https://api.minimax.cn${messagesPath}`;
  const balance = '402 insufficient balance (1008)';
  const limit = '429 Token Plan usage limit exceeded (2056)';
  const providerId = 'custom_provider:minimax-2';

  it.each([
    [official, MINIMAX_API_FORMAT, balance, 50110, '1008'],
    [
      official,
      MINIMAX_API_FORMAT,
      '[Error] 402 {"error":{"code":1008,"message":"insufficient balance"}}',
      50110,
      '1008',
    ],
    [
      `https://api.minimaxi.com${messagesPath}`,
      MINIMAX_API_FORMAT,
      '402 余额不足（1008）',
      50110,
      '1008',
    ],
    [
      'https://api.minimax.io/v1',
      'openai-completions',
      '402 {"error":{"code":1008,"message":"insufficient balance"}}',
      50110,
      '1008',
    ],
    [
      'https://api-us.minimax.io/v1',
      'openai-responses',
      '402 {"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}',
      50110,
      '1008',
    ],
    [
      official,
      MINIMAX_API_FORMAT,
      '429 {"status_code":2056,"status_msg":"No allowance left"}',
      42212,
      '2056',
    ],
    [official, MINIMAX_API_FORMAT, limit, 42212, '2056'],
  ] as const)(
    'attributes %s %s %s before flattening',
    async (baseUrl, api, raw, errorCode, code) => {
      const { errorMessage } = await attributed(raw, { providerId, api, baseUrl });
      expect(parseByokErrorAttribution(errorMessage)).toMatchObject({
        errorCode,
        errorProviderId: providerId,
        viaMiniMaxApi: true,
        errorDetail: expect.stringContaining(code),
      });
      expect(errorMessage).not.toContain(baseUrl);
    },
  );

  it('preserves the original built-in plan limit payload on a direct connection', async () => {
    const input = { providerId: 'minimax_api', baseUrl: official };
    const { errorMessage } = await attributed(limit, input);
    expect(errorMessage).toBe(
      formatByokErrorAttribution({
        providerId: input.providerId,
        errorCode: 42212,
        detail: limit,
      }),
    );
  });

  it.each([
    [1008, 'insufficient balance', true],
    [1009, 'insufficient balance (1008)', undefined],
  ] as const)('checks SDK fields before accepting %s / %s', async (code, message, expected) => {
    const error = { code, message };
    for (const providerError of [
      { error: { code: String(code), message } },
      { responseBody: JSON.stringify({ error }) },
    ]) {
      const result = await attributed(`402 ${message}`, {
        providerId,
        api: 'openai-completions',
        baseUrl: 'https://api.minimax.io/v1',
        providerError,
      });
      expect(parseByokErrorAttribution(result.errorMessage)?.viaMiniMaxApi).toBe(expected);
    }
  });

  it.each([
    `https://api.minimax.cn.example.org${messagesPath}`,
    `https://api.minimax.cn@relay.example.org${messagesPath}`,
    `https://relay.example.org@api.minimax.cn${messagesPath}`,
    `http://api.minimax.cn${messagesPath}`,
    `https://api.minimax.cn:8080${messagesPath}`,
    `${official}?relay=1`,
    'https://api.minimax.cn/v1',
    `https://api.deepseek.com${messagesPath}`,
    'not a URL',
  ])('leaves other endpoints unchanged for both quota codes (%s)', async (baseUrl) => {
    for (const raw of [balance, limit]) {
      const { errorMessage } = await attributed(raw, { providerId, baseUrl });
      expect(errorMessage).toBe((await attributed(raw, { providerId })).errorMessage);
    }
  });

  it.each([
    'HTTP 402 Payment Required',
    '402 API key overdue',
    '402 insufficient balance',
    '402 request_id=1008',
    '402 insufficient balance (10081)',
    '429 request_id=2056',
    '429 (2067)',
    '429 {"status_code":2067,"status_msg":"limit (2056)"}',
    '402 {"error":{"code":1009,"message":"insufficient balance (1008)"}}',
    '[Error] 402 {"error":{"code":1009,"message":"insufficient balance (1008)"}}',
    '402 {"code":1009,"message":"insufficient balance (1008)"}',
    '402 {"code":1009,"error":{"code":1008,"message":"insufficient balance"}}',
    '402 {"base_resp":{"status_code":1008,"status_msg":"insufficient balance (1009)"}}',
  ])('requires a matching explicit business code for %s', async (raw) => {
    const { errorMessage } = await attributed(raw, { providerId, baseUrl: official });
    expect(parseByokErrorAttribution(errorMessage)?.viaMiniMaxApi).toBeUndefined();
  });

  it('does not infer the route for OAuth or trust a provider-supplied MiniMax label', async () => {
    const oauth = await attributed(balance, { baseUrl: official, apiKeyRoute: false });
    expect(parseByokErrorAttribution(oauth.errorMessage)?.viaMiniMaxApi).toBeUndefined();
    const fake = formatByokErrorAttribution({
      providerId,
      errorCode: 50110,
      detail: balance,
      viaMiniMaxApi: true,
    });
    const relay = await attributed(fake, { providerId });
    expect(parseByokErrorAttribution(relay.errorMessage)?.viaMiniMaxApi).toBeUndefined();
  });
});

describe('withByokErrorAttribution', () => {
  it.each([
    ['minimax_api', 'No allowance left', '429 No allowance left (2056)'],
    ['minimax_api', '上限（2056）', '429 上限（2056）'],
    ['custom_provider:p', 'No allowance left', '429 No allowance left'],
  ])(
    'preserves the MiniMax quota code when flattening %s / %s',
    async (providerId, text, detail) => {
      const raw = `429 ${JSON.stringify({ status_code: 2056, status_msg: text })}`;
      const message = await attributed(raw, { providerId });
      expect(payloadOf(message)).toMatchObject({
        errorCode: LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED,
        errorProviderId: providerId,
        errorDetail: detail,
      });
    },
  );

  it('keeps the actual upstream code when the localized detail is truncated', async () => {
    const raw = JSON.stringify({ status_code: 2067, status_msg: 'x'.repeat(1500) });
    const message = await attributed(raw, { providerId: 'minimax_api' });
    const detail = payloadOf(message).errorDetail;
    expect(detail).toHaveLength(1200);
    expect(detail).toMatch(/\(2067\)$/u);
  });

  it('does not wrap the legacy attribution sentence again', async () => {
    const legacy = 'BYOK provider custom_provider:inner upstream error: 429 rate limited';

    const message = await attributed(legacy);

    expect(message.errorMessage).toBe(legacy);
  });

  it('does not wrap an attribution again when it arrives behind an [Error] prefix', async () => {
    const inner = `[Error] ${formatByokErrorAttribution({
      errorCode: LLM_ERROR_CODES.LLM_RATE_LIMITED,
      providerId: 'custom_provider:inner',
      detail: '429 rate limited',
    })}`;

    const message = await attributed(inner);

    expect(message.errorMessage).toBe(inner);
    expect(payloadOf(message)).toMatchObject({
      errorProviderId: 'custom_provider:inner',
      errorDetail: '429 rate limited',
    });
  });

  it('keeps the HTTP status of a JSON error body so a 413 stays a request-size rejection', async () => {
    const message = await attributed(JSON_BODY_413);

    expect(payloadOf(message)).toMatchObject({
      errorDetail: '413 Request exceeds the maximum allowed number of bytes.',
      errorProviderId: 'custom_provider:p',
      errorSource: 'byok_upstream',
    });
    expect(isRequestMediaRejection(message)).toBe(true);
    expect(
      isLLMDeterministicRequestRejection(
        normalizeLLMError({ finishReason: 'error', errorMessage: message.errorMessage }),
      ),
    ).toBe(true);
  });

  it('keeps the error code and only prefixes the status of other JSON error bodies', async () => {
    const message = await attributed(
      '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    );

    expect(payloadOf(message)).toMatchObject({
      errorCode: LLM_ERROR_CODES.LLM_AUTH_ERROR,
      errorDetail: '401 invalid x-api-key',
    });
  });

  it('leaves a message that already starts with its status unchanged', async () => {
    const message = await attributed('413 Request exceeds the maximum allowed number of bytes.');

    expect(payloadOf(message).errorDetail).toBe(
      '413 Request exceeds the maximum allowed number of bytes.',
    );
  });

  it('adds nothing to a message without a status', async () => {
    const message = await attributed('Connection error.');

    expect(payloadOf(message).errorDetail).toBe('Connection error.');
  });

  it('puts the status a Gemini error carries in front of its bare JSON body', async () => {
    const reported: unknown[] = [];
    const providerError = Object.assign(new Error(BUDGET_BODY), { status: 403 });

    const message = await attributed(BUDGET_BODY, {
      api: 'google-generative-ai',
      providerError,
      onProviderError: (error) => reported.push(error),
    });

    expect(payloadOf(message)).toMatchObject({
      errorCode: LLM_ERROR_CODES.LLM_AUTH_ERROR,
      errorDetail: '403 预算不足，请申请或调整预算后重试。',
    });
    // The caller's own observer still sees the typed error.
    expect(reported).toEqual([providerError]);
  });

  it('does not add a status twice to a Gemini error that already starts with it', async () => {
    const message = await attributed('403 Forbidden', {
      api: 'google-generative-ai',
      providerError: { status: 403 },
    });

    expect(payloadOf(message).errorDetail).toBe('403 Forbidden');
  });

  it('reads the provider error only for Gemini', async () => {
    const message = await attributed(BUDGET_BODY, {
      api: 'openai-completions',
      providerError: { status: 403 },
    });

    expect(String(payloadOf(message).errorDetail)).not.toMatch(/^403 /u);
  });

  it('adds nothing to a Gemini error whose provider error has no HTTP status', async () => {
    const message = await attributed('Connection error.', {
      api: 'google-generative-ai',
      providerError: new Error('fetch failed'),
    });

    expect(payloadOf(message).errorDetail).toBe('Connection error.');
  });

  it.each([
    '{"status":400,"status_code":2013,"message":"invalid param; net::ERR_INCOMPLETE_CHUNKED_ENCODING"}',
    '500 {"status":400,"status_code":2013,"message":"invalid param; net::ERR_INCOMPLETE_CHUNKED_ENCODING"}',
  ])('preserves embedded JSON 4xx status when flattening %s', async (rawError) => {
    const message = await attributed(rawError);
    expect(payloadOf(message).errorDetail).toBe(
      '400 invalid param; net::ERR_INCOMPLETE_CHUNKED_ENCODING',
    );
    const normalized = normalizeLLMError({
      finishReason: 'error',
      errorMessage: message.errorMessage,
    });
    expect(normalized.facts.structuredHttpStatus).toBe(400);
    expect(normalized.facts.signals.has('network')).toBe(false);
  });

  it('does not turn incomplete-stream timing diagnostics (lastEventAtMs=429 / 401) into an HTTP status prefix', async () => {
    for (const diagnostic of [
      'Provider stream ended without message_start (rawEventCount=1; messageEventCount=0; lastEventAtMs=429; eofAtMs=430)',
      'Provider stream ended without stop_reason (rawEventCount=401; messageEventCount=12; lastEventAtMs=529; eofAtMs=600)',
    ]) {
      const message = await attributed(diagnostic);
      expect(payloadOf(message).errorDetail).toBe(diagnostic);
      expect(String(payloadOf(message).errorDetail)).not.toMatch(/^(?:401|429|529) /u);
    }
  });

  it('preserves invalid_request_error deterministic marker on 50113 4xx without altering 50112/50111 details, and keeps frame-429 disconnects on 50113', async () => {
    const invalidParamMsg = await attributed(
      '400 {"type":"invalid_request_error","message":"bad param; net::ERR_INCOMPLETE_CHUNKED_ENCODING"}',
    );
    expect(payloadOf(invalidParamMsg).errorDetail).toBe(
      '400 [invalid_request_error] bad param; net::ERR_INCOMPLETE_CHUNKED_ENCODING',
    );
    expect(
      isLLMDeterministicRequestRejection(
        normalizeLLMError({ finishReason: 'error', errorMessage: invalidParamMsg.errorMessage }),
      ),
    ).toBe(true);

    const authWithInvalidType = await attributed(
      '401 {"error":{"type":"invalid_request_error","message":"invalid api key"}}',
    );
    expect(payloadOf(authWithInvalidType)).toMatchObject({
      errorCode: LLM_ERROR_CODES.LLM_AUTH_ERROR,
      errorDetail: '401 invalid api key',
    });

    const rateLimitWithInvalidType = await attributed(
      '429 {"error":{"type":"invalid_request_error","message":"Too many requests"}}',
    );
    expect(payloadOf(rateLimitWithInvalidType)).toMatchObject({
      errorCode: LLM_ERROR_CODES.LLM_RATE_LIMITED,
      errorDetail: '429 Too many requests',
    });

    for (const disconnectText of [
      'socket hang up on frame 429',
      'socket hang up on frame 429: connection closed',
    ]) {
      const frame429Disconnect = await attributed(disconnectText);
      expect(payloadOf(frame429Disconnect)).toMatchObject({
        errorCode: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
        errorDetail: disconnectText,
      });
    }
  });
});

describe('withByokErrorAttribution + withLLMRetry', () => {
  it('preserves inner 413 without extra responseBody, stops on 401 Token auth errors, and probes network on frame-429 disconnects', async () => {
    for (const [raw413, expectedDetail] of [
      ['400 {"status_code":413,"status_msg":"Bad Request"}', '413 Bad Request'],
      ['{"status":500,"error":{"message":"413 Request too large"}}', '413 Request too large'],
    ] as const) {
      const flattened = await attributed(raw413);
      expect(payloadOf(flattened)).toMatchObject({
        errorCode: LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
        errorDetail: expectedDetail,
      });

      let attempts = 0;
      const composed = withLLMRetry(
        withByokErrorAttribution({
          providerId: 'custom_provider:p',
          streamFn: () => {
            attempts += 1;
            const stream = createAssistantMessageEventStream();
            stream.push({ type: 'error', reason: 'error', error: failedWith(raw413) });
            stream.end();
            return stream;
          },
        }),
        {
          sessionId: 's-413',
          turnId: 't-413',
          scope: 'agent',
          sleep: async () => undefined,
          random: () => 0,
        },
      );
      const stream = await composed(
        { id: 'm', provider: 'custom_provider:p', api: 'openai-completions' } as never,
        { messages: [] },
        {},
      );
      const result = await stream.result();
      expect(result.stopReason).toBe('error');
      expect(attempts).toBe(1);
    }

    for (const authMsg of ['401 token is required', '[Error] 401 Token expired']) {
      let authAttempts = 0;
      const composedAuth = withLLMRetry(
        withByokErrorAttribution({
          providerId: 'custom_provider:p',
          streamFn: () => {
            authAttempts += 1;
            const stream = createAssistantMessageEventStream();
            stream.push({ type: 'error', reason: 'error', error: failedWith(authMsg) });
            stream.end();
            return stream;
          },
        }),
        {
          sessionId: 's-401',
          turnId: 't-401',
          scope: 'agent',
          sleep: async () => undefined,
          random: () => 0,
        },
      );
      const authStream = await composedAuth(
        { id: 'm', provider: 'custom_provider:p', api: 'openai-completions' } as never,
        { messages: [] },
        {},
      );
      expect((await authStream.result()).stopReason).toBe('error');
      expect(authAttempts).toBe(1);
    }

    for (const disconnectMsg of [
      'socket hang up on frame 429',
      'socket hang up on frame 429: connection closed',
    ]) {
      let netAttempts = 0;
      let offlineChecks = 0;
      const composedNet = withLLMRetry(
        withByokErrorAttribution({
          providerId: 'custom_provider:p',
          streamFn: (_model, _ctx, options) => {
            netAttempts += 1;
            void options?.onResponse?.(
              { status: 200, headers: { 'x-should-retry': 'false' } },
              _model,
            );
            const stream = createAssistantMessageEventStream();
            if (netAttempts === 1) {
              stream.push({ type: 'error', reason: 'error', error: failedWith(disconnectMsg) });
            } else {
              stream.push({
                type: 'done',
                reason: 'stop',
                message: {
                  ...failedWith(''),
                  content: [{ type: 'text', text: 'recovered' }],
                  stopReason: 'stop',
                  errorMessage: undefined,
                },
              });
            }
            stream.end();
            return stream;
          },
        }),
        {
          sessionId: 's-net',
          turnId: 't-net',
          scope: 'agent',
          sleep: async () => undefined,
          random: () => 0,
          networkRecovery: {
            maxOfflineWaitMs: 60_000,
            markReachable: () => undefined,
            isOffline: async () => {
              offlineChecks += 1;
              return false;
            },
            onResume: () => () => undefined,
            onOnline: () => () => undefined,
          },
        },
      );
      const netStream = await composedNet(
        {
          id: 'm',
          provider: 'custom_provider:p',
          api: 'openai-completions',
          baseUrl: 'https://example.invalid/v1',
        } as never,
        { messages: [] },
        {},
      );
      expect((await netStream.result()).stopReason).toBe('stop');
      expect(netAttempts).toBe(2);
      expect(offlineChecks).toBe(1);
    }
  });
});

describe('withByokErrorAttribution + withLLMRetry edge boundaries', () => {
  it('keeps explicit 400 safety refusals intact (no double 400 prefix) and single-shot on BYOK', async () => {
    for (const refusalMsg of [
      '400 invalid_prompt: Request rejected',
      '400 content_policy_violation: Request blocked by safety policy',
    ]) {
      let attempts = 0;
      const composed = withLLMRetry(
        withByokErrorAttribution({
          providerId: 'custom_provider:p',
          streamFn: () => {
            attempts += 1;
            const stream = createAssistantMessageEventStream();
            stream.push({ type: 'error', reason: 'error', error: failedWith(refusalMsg) });
            stream.end();
            return stream;
          },
        }),
        {
          sessionId: 's-refusal',
          turnId: 't-refusal',
          scope: 'agent',
          sleep: async () => undefined,
          random: () => 0,
        },
      );
      const stream = await composed(
        { id: 'm', provider: 'custom_provider:p', api: 'openai-completions' } as never,
        { messages: [] },
        {},
      );
      const result = await stream.result();
      expect(result.stopReason).toBe('error');
      expect(attempts).toBe(1);
      expect(payloadOf(result).errorDetail).toBe(refusalMsg);
      expect(
        toLLMMetricErrorKind(
          normalizeLLMError({ finishReason: 'error', errorMessage: result.errorMessage }).facts,
        ),
      ).toBe('content_filter');
    }
  });

  it('preserves inner 413 and size rejections when streamFn throws structured APICallError directly', async () => {
    for (const [thrownError, expectedDetail] of [
      [
        Object.assign(new Error('500 upstream error'), {
          name: 'APICallError',
          statusCode: 500,
          responseBody: JSON.stringify({ status_code: 413, status_msg: 'Bad Request' }),
        }),
        '413 Bad Request',
      ],
      [
        Object.assign(new Error('400 upstream error'), {
          name: 'APICallError',
          statusCode: 400,
          responseBody: JSON.stringify({ status_code: 413, status_msg: 'Bad Request' }),
        }),
        '413 Bad Request',
      ],
      [
        Object.assign(new Error('HTTP 500 upstream error'), {
          name: 'APICallError',
          statusCode: 500,
          responseBody: JSON.stringify({ error: { message: 'Request too large' } }),
        }),
        'Request too large',
      ],
    ] as const) {
      let attempts = 0;
      const composed = withLLMRetry(
        withByokErrorAttribution({
          providerId: 'custom_provider:p',
          streamFn: async () => {
            attempts += 1;
            throw thrownError;
          },
        }),
        {
          sessionId: 's-throw-413',
          turnId: 't-throw-413',
          scope: 'agent',
          sleep: async () => undefined,
          random: () => 0,
        },
      );
      let caught: unknown;
      try {
        await composed(
          { id: 'm', provider: 'custom_provider:p', api: 'openai-completions' } as never,
          { messages: [] },
          {},
        );
      } catch (err) {
        caught = err;
      }
      expect(attempts).toBe(1);
      const errText = caught instanceof Error ? caught.message : String(caught);
      const parsed = JSON.parse(errText.slice(errText.indexOf('{'))) as Record<string, unknown>;
      expect(parsed.errorDetail).toBe(expectedDetail);
    }
  });

  it('never lets generic BYOK 50113 envelope shadow raw providerError auth/quota/credits errorCode during post-output 715 stream recovery', async () => {
    for (const terminalCode of [
      LLM_ERROR_CODES.LLM_AUTH_ERROR,
      LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED,
      LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED,
    ] as const) {
      const rawTerminal715 = Object.assign(new Error('1000 unknown error,715'), {
        errorCode: terminalCode,
      });
      let attempts = 0;
      const composed = withLLMRetry(
        withByokErrorAttribution({
          providerId: 'custom_provider:p',
          streamFn: (model, _ctx, options) => {
            attempts += 1;
            const s = createAssistantMessageEventStream();
            const baseMsg = {
              ...failedWith(''),
              stopReason: 'stop' as const,
              errorMessage: undefined,
            };
            const partial = {
              ...baseMsg,
              content: [{ type: 'text' as const, text: 'Partial output before 715' }],
            };
            queueMicrotask(() => {
              s.push({ type: 'start', partial: baseMsg });
              s.push({ type: 'text_start', contentIndex: 0, partial: baseMsg });
              s.push({
                type: 'text_delta',
                contentIndex: 0,
                delta: 'Partial output before 715',
                partial,
              });
              options?.onProviderError?.(rawTerminal715, model);
              s.push({
                type: 'error',
                reason: 'error',
                error: { ...partial, stopReason: 'error', errorMessage: '1000 unknown error,715' },
              });
              s.end();
            });
            return s;
          },
        }),
        {
          sessionId: 's-post-715',
          turnId: 't-post-715',
          scope: 'agent',
          recoverPartialStream: true,
          sleep: async () => undefined,
          random: () => 0,
        },
      );
      const stream = await composed(
        { id: 'm', provider: 'custom_provider:p', api: 'openai-completions' } as never,
        { messages: [] },
        {},
      );
      const seen: unknown[] = [];
      for await (const ev of stream) seen.push(ev);
      expect(seen.length).toBeGreaterThan(0);
      expect((await stream.result()).stopReason).toBe('error');
      expect(attempts).toBe(1);
    }
  });
});

describe('withByokErrorAttribution review boundary convergence', () => {
  it('preserves numeric providerError.code auth/quota/credits veto during post-output 715 stream recovery', async () => {
    for (const terminalCode of [
      LLM_ERROR_CODES.LLM_AUTH_ERROR,
      LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED,
      LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED,
    ] as const) {
      const rawNumericCode715 = Object.assign(new Error('1000 unknown error,715'), {
        code: terminalCode,
      });
      let attempts = 0;
      const composed = withLLMRetry(
        withByokErrorAttribution({
          providerId: 'custom_provider:p',
          streamFn: (model, _ctx, options) => {
            attempts += 1;
            const s = createAssistantMessageEventStream();
            const baseMsg = {
              ...failedWith(''),
              stopReason: 'stop' as const,
              errorMessage: undefined,
            };
            const partial = {
              ...baseMsg,
              content: [{ type: 'text' as const, text: 'Partial output before numeric code 715' }],
            };
            queueMicrotask(() => {
              s.push({ type: 'start', partial: baseMsg });
              s.push({ type: 'text_start', contentIndex: 0, partial: baseMsg });
              s.push({
                type: 'text_delta',
                contentIndex: 0,
                delta: 'Partial output before numeric code 715',
                partial,
              });
              options?.onProviderError?.(rawNumericCode715, model);
              s.push({
                type: 'error',
                reason: 'error',
                error: { ...partial, stopReason: 'error', errorMessage: '1000 unknown error,715' },
              });
              s.end();
            });
            return s;
          },
        }),
        {
          sessionId: 's-num-code-715',
          turnId: 't-num-code-715',
          scope: 'agent',
          recoverPartialStream: true,
          sleep: async () => undefined,
          random: () => 0,
        },
      );
      const stream = await composed(
        { id: 'm', provider: 'custom_provider:p', api: 'openai-completions' } as never,
        { messages: [] },
        {},
      );
      const seen: unknown[] = [];
      for await (const ev of stream) seen.push(ev);
      expect(seen.length).toBeGreaterThan(0);
      expect((await stream.result()).stopReason).toBe('error');
      expect(attempts).toBe(1);
    }
  });

  it('does not retry thrown Error with 413 prefix over JSON 400 or 401/403 Secret/Security auth messages', async () => {
    for (const [thrown, expectedCode, expectedDetail] of [
      [
        new Error('413 {"status":400,"error":{"message":"Bad Request"}}'),
        LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
        '413 Bad Request',
      ],
      [
        new Error('413 {"status":422,"error":{"message":"Unprocessable"}}'),
        LLM_ERROR_CODES.LLM_UPSTREAM_ERROR,
        '413 Unprocessable',
      ],
      [
        new Error('401 Secret key is invalid'),
        LLM_ERROR_CODES.LLM_AUTH_ERROR,
        '401 Secret key is invalid',
      ],
      [
        new Error('403 Security policy denied'),
        LLM_ERROR_CODES.LLM_AUTH_ERROR,
        '403 Security policy denied',
      ],
      [
        new Error('403 Requests from this IP are blocked'),
        LLM_ERROR_CODES.LLM_AUTH_ERROR,
        '403 Requests from this IP are blocked',
      ],
    ] as const) {
      let attempts = 0;
      const composed = withLLMRetry(
        withByokErrorAttribution({
          providerId: 'custom_provider:p',
          streamFn: async () => {
            attempts += 1;
            throw thrown;
          },
        }),
        {
          sessionId: 's-conv',
          turnId: 't-conv',
          scope: 'agent',
          sleep: async () => undefined,
          random: () => 0,
        },
      );
      let caught: unknown;
      try {
        await composed(
          { id: 'm', provider: 'custom_provider:p', api: 'openai-completions' } as never,
          { messages: [] },
          {},
        );
      } catch (err) {
        caught = err;
      }
      expect(attempts).toBe(1);
      const errText = caught instanceof Error ? caught.message : String(caught);
      const parsed = JSON.parse(errText.slice(errText.indexOf('{'))) as Record<string, unknown>;
      expect(parsed.errorCode).toBe(expectedCode);
      expect(parsed.errorDetail).toBe(expectedDetail);
    }
  });
});
