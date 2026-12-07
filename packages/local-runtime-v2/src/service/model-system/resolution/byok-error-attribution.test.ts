import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { isRequestMediaRejection } from '@mavis/context-manager';
import { formatByokErrorAttribution } from '@mavis/shared/byok-error-attribution';
import {
  isLLMDeterministicRequestRejection,
  LLM_ERROR_CODES,
  normalizeLLMError,
} from '@mavis/shared/llm-error-classifier';
import { describe, expect, it } from 'vitest';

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
    readonly api?: string;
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
  const streamFn = withByokErrorAttribution({ streamFn: base, providerId: 'custom_provider:p' });
  const stream = await streamFn(
    (input.api ? { api: input.api } : {}) as never,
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

describe('withByokErrorAttribution', () => {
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
});
