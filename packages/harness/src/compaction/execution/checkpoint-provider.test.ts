import { Buffer } from 'node:buffer';

import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import { ThinkingLevel } from '@mavis/protocol';
import {
  projectAgentMessagesForModel,
  type LLMRequestSettledEvent,
} from '@mavis/agent-core/pi-turn-runner';
import { createDefaultTokenEstimator } from '@mavis/context-manager';
import type { PromptReadSnapshot } from '@mavis/agent-runtime';
import { describe, expect, it, vi } from 'vitest';

import { buildLocalRequestPayloadTransform } from '../../agent-host/assembly/payload/local-turn-payload-transform.js';
import { validateCheckpointGeneration } from '../algorithm/checkpoint-format.js';
import {
  CheckpointCandidateMediaRejectedError,
  CheckpointCandidateTooLargeError,
} from '../contracts.js';
import { buildCheckpointControl, CHECKPOINT_SYSTEM_PROMPT } from './checkpoint-prompt.js';
import { createCheckpointSession } from './checkpoint-provider.js';
import {
  createSideChatModeMessage,
  isSideChatModeMessage,
} from '../../../test/helpers/sidechat-mode.js';
import { tinyH264Mp4 } from '../../../test/helpers/video-fixtures.js';

describe('checkpoint Provider thinking request', () => {
  it('omits semantic reasoning for off while the M3 wire uses the disabled variant', async () => {
    const selectedModel = { ...model(), reasoning: true };
    const wirePayloads: unknown[] = [];
    const streamFn: StreamFn = vi.fn(async (calledModel, _context, options) => {
      const payload = { messages: [], output_config: { effort: 'medium' } };
      wirePayloads.push((await options?.onPayload?.(payload, calledModel)) ?? payload);
      return completedStream(
        assistant({
          content: [{ type: 'text', text: 'off handoff' }],
          usage: usage({ output: 5 }),
        }),
      );
    });
    const signal = new AbortController().signal;
    const payloadTransform = buildLocalRequestPayloadTransform(
      {
        agentConfig: {
          model: {
            thinking_level: ThinkingLevel.HIGH,
            capabilities: {
              openplatform_thinking_variants: {
                thinking: { type: 'adaptive' },
                'none-thinking': { type: 'disabled' },
              },
            },
          },
        },
        llm: { model: selectedModel, thinkingLevel: 'off' },
        sessionId: 'session-thinking-off',
        signal,
      },
      {},
    );
    const session = await createCheckpointSession({
      model: selectedModel,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 321,
      providerInputLimit: selectedModel.contextWindow,
      payloadTransform,
    });

    await expect(session.generate({ messages: [user('context', 1)], signal })).resolves.toEqual({
      text: 'off handoff',
      stopReason: 'stop',
      outputTokens: 5,
      responseContentKinds: ['text'],
    });
    expect(vi.mocked(streamFn).mock.calls[0]?.[2]?.reasoning).toBeUndefined();
    expect(wirePayloads).toEqual([{ messages: [], thinking: { type: 'disabled' } }]);
  });

  it('uses resolved M3 thinking through the production payload transform and keeps only checkpoint text', async () => {
    const selectedModel = { ...model(), reasoning: true };
    const final = assistant({
      content: [
        { type: 'thinking', thinking: 'private checkpoint reasoning' },
        { type: 'text', text: 'durable handoff' },
      ],
      usage: usage({ output: 17 }),
    });
    const wirePayloads: unknown[] = [];
    const streamFn: StreamFn = vi.fn(async (calledModel, context, options) => {
      const payload = {
        model: calledModel.id,
        messages: context.messages,
        output_config: { effort: 'medium' },
      };
      wirePayloads.push((await options?.onPayload?.(payload, calledModel)) ?? payload);
      return completedStream(final);
    });
    const signal = new AbortController().signal;
    const payloadTransform = buildLocalRequestPayloadTransform(
      {
        agentConfig: {
          model: {
            thinking_level: ThinkingLevel.OFF,
            capabilities: {
              openplatform_thinking_variants: {
                thinking: { type: 'adaptive' },
                'none-thinking': { type: 'disabled' },
              },
            },
          },
        },
        llm: { model: selectedModel, thinkingLevel: 'medium' },
        sessionId: 'session-thinking',
        signal,
      },
      {},
    );
    const session = await createCheckpointSession({
      model: selectedModel,
      streamFn,
      thinkingLevel: 'medium',
      maxOutputTokens: 321,
      providerInputLimit: selectedModel.contextWindow,
      payloadTransform,
    });

    const generation = await session.generate({
      messages: [user('context', 1)],
      signal,
    });

    expect(validateCheckpointGeneration(generation, 321)).toEqual({
      summary: 'durable handoff',
      schemaStatus: 'soft_fallback',
    });
    expect(generation).toEqual({
      text: 'durable handoff',
      stopReason: 'stop',
      outputTokens: 17,
      responseContentKinds: ['thinking', 'text'],
    });
    expect(wirePayloads).toEqual([
      {
        model: 'selected-model',
        messages: expect.any(Array),
        thinking: { type: 'adaptive' },
      },
    ]);
    expect(vi.mocked(streamFn).mock.calls[0]?.[2]?.reasoning).toBe('medium');
  });
});

describe('checkpoint Provider request', () => {
  it('SC-63 uses the same control-free projection for fitting, measuring and sending without rewriting history', async () => {
    const mode = createSideChatModeMessage(1);
    const messages = [
      { ...mode, content: 'host-only-mode '.repeat(10_000) },
      user(mode.content, 2),
      { ...mode, display: true },
    ];
    const original = structuredClone(messages);
    const streamFn: StreamFn = vi.fn(() => completedStream(assistant()));
    const session = await createCheckpointSession({
      model: model(),
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 321,
      // Both caps sit far above the projected request (system prompt included),
      // and the byte cap alone rejects the ~150KB host-only mode message, so
      // fitting still proves projection without tracking the prompt length.
      providerInputLimit: 10_000,
      maxSerializedInputBytes: 50_000,
      projectRequestMessages: (input) => input.filter((message) => !isSideChatModeMessage(message)),
    });
    expect(session.fits({ messages })).toBe(true);
    await session.generate({ messages });
    const sent = vi.mocked(streamFn).mock.calls[0]?.[1];
    expect(sent?.messages).toEqual([
      user(mode.content, 2),
      { role: 'user', content: [{ type: 'text', text: mode.content }], timestamp: 1 },
      user(buildCheckpointControl(), 1),
    ]);
    expect(session.measure?.({ messages })).toMatchObject({
      serializedBytes: Buffer.byteLength(JSON.stringify(sent), 'utf8'),
    });
    expect(messages).toEqual(original);
  });

  it('reports the raw Provider usage when no retry wrapper is present', async () => {
    const settled: LLMRequestSettledEvent[] = [];
    const final = assistant({
      usage: usage({ input: 17, output: 3, cacheRead: 5, cacheWrite: 7 }),
    });
    const session = await createCheckpointSession({
      model: model(),
      streamFn: vi.fn(() => completedStream(final)),
      thinkingLevel: 'off',
      maxOutputTokens: 321,
      providerInputLimit: 128_000,
      onRequestSettled: (event) => settled.push(event),
    });

    await session.generate({ messages: [user('context', 1)] });

    expect(settled).toEqual([
      {
        requestAttempt: 1,
        outcome: 'success',
        usage: { input: 17, output: 3, cacheRead: 5, cacheWrite: 7 },
        usageComplete: true,
        route: { api: final.api, provider: final.provider },
      },
    ]);
  });

  it('fits the complete projected checkpoint request against the explicit input limit and byte cap', async () => {
    const messages = [user('Preserve the request.', 1)];
    const instructions = 'Preserve exact identifiers.';
    const projected = projectAgentMessagesForModel(messages, model()).messages;
    const control = user(buildCheckpointControl(instructions), 1);
    const requestContext = {
      systemPrompt: CHECKPOINT_SYSTEM_PROMPT,
      messages: [...projected, control],
    };
    const estimator = createDefaultTokenEstimator();
    const estimatedTokens =
      estimator.estimateTextTokens(CHECKPOINT_SYSTEM_PROMPT) +
      estimator.estimateMessages(requestContext.messages);
    const serializedBytes = Buffer.byteLength(JSON.stringify(requestContext), 'utf8');
    const contextWindow = estimatedTokens + 1_000;
    const selectedModel = model(contextWindow);

    expect(
      (
        await createCheckpointSession({
          model: selectedModel,
          streamFn: vi.fn(),
          thinkingLevel: 'off',
          maxOutputTokens: 0,
          providerInputLimit: estimatedTokens,
          maxSerializedInputBytes: serializedBytes,
        })
      ).fits({ messages, instructions }),
    ).toBe(true);
    expect(
      (
        await createCheckpointSession({
          model: selectedModel,
          streamFn: vi.fn(),
          thinkingLevel: 'off',
          maxOutputTokens: 0,
          providerInputLimit: estimatedTokens - 1,
          maxSerializedInputBytes: serializedBytes,
        })
      ).fits({ messages, instructions }),
    ).toBe(false);
    expect(
      (
        await createCheckpointSession({
          model: selectedModel,
          streamFn: vi.fn(),
          thinkingLevel: 'off',
          maxOutputTokens: contextWindow - estimatedTokens + 1,
          providerInputLimit: estimatedTokens,
          maxSerializedInputBytes: serializedBytes,
        })
      ).fits({ messages, instructions }),
    ).toBe(true);
    expect(
      (
        await createCheckpointSession({
          model: selectedModel,
          streamFn: vi.fn(),
          thinkingLevel: 'off',
          maxOutputTokens: 0,
          providerInputLimit: estimatedTokens,
          maxSerializedInputBytes: serializedBytes - 1,
        })
      ).fits({ messages, instructions }),
    ).toBe(false);
  });
});

describe('checkpoint Provider prompt selection and delivery', () => {
  it('uses the builtin checkpoint template for the whole request after a remote read fails', async () => {
    const remote = {} as PromptReadSnapshot;
    const builtin = {} as PromptReadSnapshot;
    const streamFn: StreamFn = vi.fn(() => completedStream(assistant({ content: [] })));
    const promptSnapshots = {
      capture: vi.fn(async () => remote),
      captureBuiltin: vi.fn(async () => builtin),
      read: vi.fn(async (snapshot: PromptReadSnapshot) =>
        snapshot === remote
          ? { kind: 'invalid' as const }
          : { kind: 'found' as const, content: 'builtin checkpoint prompt' },
      ),
    };
    const session = await createCheckpointSession({
      model: model(),
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 321,
      providerInputLimit: 128_000,
      promptSnapshots,
    });

    await session.generate({ messages: [user('context', 1)] });

    expect(vi.mocked(streamFn).mock.calls[0]?.[1]?.systemPrompt).toBe('builtin checkpoint prompt');
    expect(promptSnapshots.capture).toHaveBeenCalledOnce();
    expect(promptSnapshots.captureBuiltin).toHaveBeenCalledOnce();
  });

  it('uses one captured managed template for both fits and generate', async () => {
    const snapshot = {} as PromptReadSnapshot;
    const systemPrompt = `${CHECKPOINT_SYSTEM_PROMPT}\nmanaged extension`;
    const messages = [user('Preserve the request.', 1)];
    const requestContext = {
      systemPrompt,
      messages: [
        ...projectAgentMessagesForModel(messages, model()).messages,
        user(buildCheckpointControl(), 1),
      ],
    };
    const streamFn: StreamFn = vi.fn(() => completedStream(assistant({ content: [] })));
    const promptSnapshots = {
      capture: vi.fn(async () => snapshot),
      captureBuiltin: vi.fn(async () => snapshot),
      read: vi.fn(async () => ({ kind: 'found' as const, content: systemPrompt })),
    };
    const session = await createCheckpointSession({
      model: model(),
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 0,
      providerInputLimit: 128_000,
      maxSerializedInputBytes: Buffer.byteLength(JSON.stringify(requestContext), 'utf8'),
      promptSnapshots,
    });

    expect(session.fits({ messages })).toBe(true);
    await session.generate({ messages });

    expect(vi.mocked(streamFn).mock.calls[0]?.[1]?.systemPrompt).toBe(systemPrompt);
    expect(promptSnapshots.capture).toHaveBeenCalledOnce();
    expect(promptSnapshots.read).toHaveBeenCalledOnce();
  });

  it('uses the selected model and shared target projection in an isolated request', async () => {
    const selectedModel = model();
    const controller = new AbortController();
    const final = assistant({
      content: [
        { type: 'text', text: '## Goal\none' },
        { type: 'text', text: '\n## Constraints & Preferences\ntwo' },
      ],
      usage: usage({ output: 87 }),
    });
    const streamFn: StreamFn = vi.fn(() => completedStream(final));
    const payloadTransform = vi.fn((payload: unknown) => payload);
    const session = await createCheckpointSession({
      model: selectedModel,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 321,
      providerInputLimit: selectedModel.contextWindow,
      apiKey: 'provider-key',
      headers: { 'x-provider-route': 'route-a' },
      payloadTransform,
    });
    const h0 = [
      Object.assign(user('Preserve this request.', 1), {
        genuineUserQueryText: 'display-only provenance',
        canonicalTextRange: { startOffset: 0, endOffset: 8 },
      }),
      assistant({
        provider: 'source-provider',
        model: 'source-model',
        timestamp: 2,
        content: [{ type: 'thinking', thinking: 'visible old reasoning' }],
      }),
    ] as AgentMessage[];
    const originalH0 = structuredClone(h0);

    await expect(
      session.generate({
        messages: h0,
        instructions: ' Preserve identifiers. ',
        signal: controller.signal,
      }),
    ).resolves.toEqual({
      text: '## Goal\none\n## Constraints & Preferences\ntwo',
      stopReason: 'stop',
      outputTokens: 87,
      responseContentKinds: ['text'],
    });

    expect(h0).toEqual(originalH0);
    expect(streamFn).toHaveBeenCalledOnce();
    const [calledModel, context, options] = vi.mocked(streamFn).mock.calls[0] ?? [];
    expect(calledModel).toBe(selectedModel);
    expect(context).toMatchObject({
      systemPrompt: CHECKPOINT_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Preserve this request.' }],
          timestamp: 1,
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: '<|prior-thinking|>\nvisible old reasoning\n<|/prior-thinking|>',
            },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'text', text: buildCheckpointControl(' Preserve identifiers. ') }],
          timestamp: 2,
        },
      ],
    });
    expect(context).not.toHaveProperty('tools');
    expect(context?.messages[0]).not.toHaveProperty('genuineUserQueryText');
    expect(context?.messages[0]).not.toHaveProperty('canonicalTextRange');
    expect(options).toEqual({
      apiKey: 'provider-key',
      headers: { 'x-provider-route': 'route-a' },
      reasoning: undefined,
      maxTokens: 321,
      signal: controller.signal,
      onPayload: payloadTransform,
    });
  });

  it('returns bounded deduplicated kinds for thinking, tool-call, and unknown output', async () => {
    const final = assistant({
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'new private reasoning' },
        { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: '/tmp' } },
        { type: 'thinking', thinking: 'more private reasoning' },
        { type: 'future-block' } as never,
        { type: 'toolCall', id: 'read-2', name: 'read', arguments: { path: '/var' } },
      ],
    });
    const session = await createCheckpointSession({
      model: model(),
      streamFn: vi.fn(() => completedStream(final)),
      thinkingLevel: 'off',
      maxOutputTokens: 321,
      providerInputLimit: 128_000,
    });

    await expect(session.generate({ messages: [user('context', 1)] })).resolves.toEqual({
      text: '',
      stopReason: 'toolUse',
      outputTokens: 0,
      responseContentKinds: ['thinking', 'toolCall', 'unknown'],
    });
  });
});

describe('checkpoint Provider overflow normalization', () => {
  it.each([
    [
      'explicit error message',
      assistant({
        stopReason: 'error',
        errorMessage:
          "Requested token count exceeds the model's maximum context length of 100 tokens",
      }),
    ],
    [
      'silent usage overflow',
      assistant({ stopReason: 'stop', usage: usage({ input: 101, totalTokens: 101 }) }),
    ],
    [
      'zero-output length overflow',
      assistant({ stopReason: 'length', usage: usage({ input: 99, output: 0, totalTokens: 99 }) }),
    ],
  ])('maps %s using the target model context window', async (_case, final) => {
    const session = await createCheckpointSession({
      model: model(100),
      streamFn: vi.fn(() => completedStream(final)),
      thinkingLevel: 'off',
      maxOutputTokens: 20,
      providerInputLimit: 100,
    });

    await expect(
      session.generate({ messages: [user('oversized context', 1)] }),
    ).rejects.toMatchObject({ name: 'CheckpointCandidateTooLargeError', reason: 'input_overflow' });
  });

  // Gateway rewrites that Pi's overflow patterns miss: the summary request must
  // still move to a smaller candidate instead of resending the same one.
  it.each([
    '{"type":"error","error":{"type":"api_error","message":"Input is too long."}}',
    '{"type":"error","error":{"type":"api_error","message":"413 Request too large (request id: 99e6cc4a)"}}',
    '400 Failed to buffer the request body: length limit exceeded',
    '400 Request payload size exceeds the limit: 20971520 bytes.',
    '400 <400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 202745]',
  ])('maps a gateway size rejection result to an oversized candidate: %s', async (errorMessage) => {
    const session = await createCheckpointSession({
      model: model(),
      streamFn: vi.fn(() => completedStream(assistant({ stopReason: 'error', errorMessage }))),
      thinkingLevel: 'off',
      maxOutputTokens: 20,
      providerInputLimit: 128_000,
    });

    await expect(session.generate({ messages: [user('context', 1)] })).rejects.toBeInstanceOf(
      CheckpointCandidateTooLargeError,
    );
  });

  it('maps a thrown gateway size rejection to an oversized candidate', async () => {
    const session = await createCheckpointSession({
      model: model(),
      streamFn: vi.fn(() => {
        throw new Error('Input is too long.');
      }),
      thinkingLevel: 'off',
      maxOutputTokens: 20,
      providerInputLimit: 128_000,
    });

    await expect(session.generate({ messages: [user('context', 1)] })).rejects.toBeInstanceOf(
      CheckpointCandidateTooLargeError,
    );
  });

  it('maps explicit thrown overflow codes and preserves auth, cancel, and ordinary errors', async () => {
    const overflows = [
      Object.assign(new Error('request rejected'), { code: 'context_length_exceeded' }),
      Object.assign(new Error('payload too large'), { status: 413 }),
      Object.assign(new Error('payload too large'), { statusCode: 413 }),
    ];
    const preserved = [
      Object.assign(new Error('invalid API key'), { code: 'invalid_api_key' }),
      Object.assign(new Error('rate limited'), { status: 429 }),
      new DOMException('cancelled', 'AbortError'),
      new Error('ordinary provider failure'),
    ];
    const input = { messages: [user('context', 1)] };

    for (const overflow of overflows) {
      await expect(
        (
          await createCheckpointSession({
            model: model(),
            thinkingLevel: 'off',
            maxOutputTokens: 20,
            providerInputLimit: 128_000,
            streamFn: vi.fn(() => {
              throw overflow;
            }),
          })
        ).generate(input),
      ).rejects.toBeInstanceOf(CheckpointCandidateTooLargeError);
    }

    for (const error of preserved) {
      await expect(
        (
          await createCheckpointSession({
            model: model(),
            thinkingLevel: 'off',
            maxOutputTokens: 20,
            providerInputLimit: 128_000,
            streamFn: vi.fn(() => {
              throw error;
            }),
          })
        ).generate(input),
      ).rejects.toBe(error);
    }
  });

  it('does not misclassify a rate-limit error that mentions tokens', async () => {
    const final = assistant({
      stopReason: 'error',
      errorMessage: 'Rate limit: too many tokens; retry later',
    });
    const session = await createCheckpointSession({
      model: model(100),
      streamFn: vi.fn(() => completedStream(final)),
      thinkingLevel: 'off',
      maxOutputTokens: 20,
      providerInputLimit: 100,
    });

    await expect(session.generate({ messages: [user('context', 1)] })).resolves.toMatchObject({
      stopReason: 'error',
    });
  });
});

describe('checkpoint Provider image limits (#425)', () => {
  const PNG_16X16 =
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAABzklEQVR4nAXB2wFAIABAUQsUkVT83qk8QkXafwDnNKyCTbALDkEQnIJLcAuiIAmy4BG8giL4BFU0rJJNsksOSZCckktyS6IkSbLkkbySIvkkVTasLVvL3nK0hJaz5Wq5W2JLasktT8vbUlq+lto2rB1bx95xdISOs+PquDtiR+rIHU/H21E6vo7aNayKTbErDkVQnIpLcSuiIimy4lG8iqL4FFU1rD1bz95z9ISes+fquXtiT+rJPU/P21N6vp7aN6wD28A+cAyEgXPgGrgH4kAayAPPwDtQBr6BOjSsmk2zaw5N0JyaS3NroiZpsubRvJqi+TRVN6wj28g+coyEkXPkGrlH4kgaySPPyDtSRr6ROjashs2wGw5DMJyGy3AboiEZsuExvIZi+AzVNKwT28Q+cUyEiXPimrgn4kSayBPPxDtRJr6JOjWsls2yWw5LsJyWy3JboiVZsuWxvJZi+SzVNqyOzbE7DkdwnI7LcTuiIzmy43G8juL4HNU1rJ7Ns3sOT/Ccnstze6InebLn8bye4vk81TesM9vMPnPMhJlz5pq5Z+JMmskzz8w7U2a+mTo3rAvbwr5wLISFc+FauBfiQlrIC8/Cu1AWvoW6/LBGnAFkC4sVAAAAAElFTkSuQmCC';
  const IMAGE_LIMIT = '400 Upstream [invalid_request_error] Too many images in request: 31 > 30';

  function imageModel(): Parameters<StreamFn>[0] {
    return { ...model(), input: ['text', 'image'] };
  }

  function session(streamFn: StreamFn) {
    return createCheckpointSession({
      model: imageModel(),
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 20,
      providerInputLimit: 128_000,
    });
  }

  it('normalizes an image-count error result to a media rejection', async () => {
    const final = assistant({
      stopReason: 'error',
      errorMessage: `BYOK upstream error: ${JSON.stringify({ message: `BYOK provider custom_provider:x upstream error: ${IMAGE_LIMIT}` })}`,
    });
    const rejection = await (await session(vi.fn(() => completedStream(final))))
      .generate({ messages: [user('context', 1)] })
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(CheckpointCandidateMediaRejectedError);
    expect(rejection).toMatchObject({ cause: final });
  });

  it('normalizes a thrown image-count error to a media rejection', async () => {
    const error = new Error(IMAGE_LIMIT);
    const rejection = await (
      await session(
        vi.fn(() => {
          throw error;
        }),
      )
    )
      .generate({ messages: [user('context', 1)] })
      .catch((caught: unknown) => caught);

    expect(rejection).toBeInstanceOf(CheckpointCandidateMediaRejectedError);
    expect(rejection).toMatchObject({ cause: error });
  });

  it('caps the images sent in the checkpoint request with the shared target projection', async () => {
    const streamFn: StreamFn = vi.fn(() => completedStream(assistant({ content: [] })));
    const messages: AgentMessage[] = Array.from({ length: 31 }, (_, index) => ({
      role: 'user',
      content: [
        { type: 'text', text: `screenshot ${index + 1}` },
        { type: 'image', data: PNG_16X16, mimeType: 'image/png' },
      ],
      timestamp: index,
    }));

    await (await session(streamFn)).generate({ messages });

    const sent = vi.mocked(streamFn).mock.calls[0]?.[1]?.messages ?? [];
    const images = sent.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((block) => block.type === 'image')
        : [],
    );
    expect(images).toHaveLength(20);
    expect(JSON.stringify(sent)).toContain('Earlier image omitted');
    // The caller's history is untouched.
    expect(messages.every((message) => JSON.stringify(message).includes('"type":"image"'))).toBe(
      true,
    );
  });
});

describe('checkpoint Provider videos and MiniMax media rejections', () => {
  const READABLE_VIDEO = tinyH264Mp4().toString('base64');
  /** An HTML error page saved under a video name. */
  const HTML_AS_VIDEO = Buffer.from(
    '<!doctype html><html><head><title>404 Not Found</title></head><body>gone</body></html>'.repeat(
      4,
    ),
  ).toString('base64');
  // Verbatim MiniMax gateway wording (open-platform test gateway).
  const UNDECODABLE = `400 ${JSON.stringify({
    type: 'error',
    error: { type: 'invalid_request_error', message: 'invalid params, 400 (2013)' },
  })}`;
  const VIDEO_COUNT = 'invalid params, the num of video is larger than the limit:  20 (2013)';

  function mediaModel(): Parameters<StreamFn>[0] {
    return { ...model(), input: ['text', 'image'] };
  }

  function session(streamFn: StreamFn, onRequestSettled?: (event: LLMRequestSettledEvent) => void) {
    return createCheckpointSession({
      model: mediaModel(),
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 20,
      providerInputLimit: 128_000,
      ...(onRequestSettled ? { onRequestSettled } : {}),
    });
  }

  function userWithVideo(data: string, timestamp: number): AgentMessage {
    return {
      role: 'user',
      content: [
        { type: 'text', text: `clip ${timestamp}` },
        { type: 'image', data, mimeType: 'video/mp4' },
      ],
      timestamp,
    };
  }

  async function rejectionOf(
    streamFn: StreamFn,
    messages: AgentMessage[] = [userWithVideo(READABLE_VIDEO, 1)],
  ): Promise<unknown> {
    return (await session(streamFn)).generate({ messages }).catch((error: unknown) => error);
  }

  it('replaces a broken video in the request copy and keeps a readable one', async () => {
    const streamFn: StreamFn = vi.fn(() =>
      completedStream(assistant({ content: [{ type: 'text', text: 'handoff' }] })),
    );
    const messages = [userWithVideo(HTML_AS_VIDEO, 1), userWithVideo(READABLE_VIDEO, 2)];

    await (await session(streamFn)).generate({ messages });

    const sent = JSON.stringify(vi.mocked(streamFn).mock.calls[0]?.[1]?.messages);
    expect(sent).toContain('[video omitted: ');
    expect(sent).not.toContain(HTML_AS_VIDEO);
    expect(sent).toContain(READABLE_VIDEO);
    // The caller's history is untouched.
    expect(JSON.stringify(messages)).toContain(HTML_AS_VIDEO);
  });

  it('normalizes an undecodable-media error result to a media content rejection', async () => {
    const final = assistant({ stopReason: 'error', errorMessage: UNDECODABLE });

    const rejection = await rejectionOf(vi.fn(() => completedStream(final)));

    expect(rejection).toBeInstanceOf(CheckpointCandidateMediaRejectedError);
    expect(rejection).toMatchObject({ reason: 'media_content', cause: final });
  });

  it('normalizes a thrown undecodable-media error to a media content rejection', async () => {
    const error = new Error(UNDECODABLE);

    const rejection = await rejectionOf(
      vi.fn(() => {
        throw error;
      }),
    );

    expect(rejection).toBeInstanceOf(CheckpointCandidateMediaRejectedError);
    expect(rejection).toMatchObject({ reason: 'media_content', cause: error });
  });

  it('normalizes the video count limit to a media count rejection', async () => {
    const final = assistant({ stopReason: 'error', errorMessage: VIDEO_COUNT });

    const rejection = await rejectionOf(vi.fn(() => completedStream(final)));

    expect(rejection).toBeInstanceOf(CheckpointCandidateMediaRejectedError);
    expect(rejection).toMatchObject({ reason: 'media_count' });
  });

  it('leaves the same wording alone when the request carries no media', async () => {
    const final = assistant({ stopReason: 'error', errorMessage: UNDECODABLE });
    const error = new Error(UNDECODABLE);
    const textOnly = [user('context', 1)];

    await expect(
      (await session(vi.fn(() => completedStream(final)))).generate({ messages: textOnly }),
    ).resolves.toMatchObject({ stopReason: 'error' });
    await expect(
      rejectionOf(
        vi.fn(() => {
          throw error;
        }),
        textOnly,
      ),
    ).resolves.toBe(error);
  });

  it('reports the rejected request once', async () => {
    const onRequestSettled = vi.fn();
    const final = assistant({ stopReason: 'error', errorMessage: UNDECODABLE });

    await (
      await session(
        vi.fn(() => completedStream(final)),
        onRequestSettled,
      )
    )
      .generate({ messages: [userWithVideo(READABLE_VIDEO, 1)] })
      .catch(() => undefined);

    expect(onRequestSettled).toHaveBeenCalledTimes(1);
  });
});

describe('checkpoint Provider output exhaustion', () => {
  it.each([
    ['thinking only', [{ type: 'thinking' as const, thinking: 'private reasoning' }]],
    [
      'thinking plus blank text',
      [
        { type: 'thinking' as const, thinking: 'private reasoning' },
        { type: 'text' as const, text: ' \n\t ' },
      ],
    ],
  ])(
    'normalizes a length stop with %s to a candidate-too-large advance',
    async (_case, content) => {
      const final = assistant({
        stopReason: 'length',
        content,
        usage: usage({ input: 50, output: 20, totalTokens: 70 }),
      });
      const onGenerated = vi.fn();
      const session = await createCheckpointSession({
        model: model(),
        streamFn: vi.fn(() => completedStream(final)),
        thinkingLevel: 'off',
        maxOutputTokens: 20,
        providerInputLimit: 128_000,
        onGenerated,
      });

      const rejection = await session
        .generate({ messages: [user('context', 1)] })
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(CheckpointCandidateTooLargeError);
      expect(rejection).toMatchObject({ reason: 'output_exhausted', cause: final });
      expect(onGenerated).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: 'length', outputTokens: 20 }),
      );
    },
  );

  it.each([
    [
      'length with checkpoint text',
      assistant({
        stopReason: 'length',
        content: [
          { type: 'thinking', thinking: 'private reasoning' },
          { type: 'text', text: '## Goal\npartial' },
        ],
        usage: usage({ input: 50, output: 20, totalTokens: 70 }),
      }),
    ],
    [
      'stop with thinking only',
      assistant({
        stopReason: 'stop',
        content: [{ type: 'thinking', thinking: 'private reasoning' }],
        usage: usage({ input: 50, output: 5, totalTokens: 55 }),
      }),
    ],
    ['Provider error', assistant({ stopReason: 'error', errorMessage: 'upstream unavailable' })],
  ])('returns %s unchanged for the existing validation', async (_case, final) => {
    const session = await createCheckpointSession({
      model: model(),
      streamFn: vi.fn(() => completedStream(final)),
      thinkingLevel: 'off',
      maxOutputTokens: 20,
      providerInputLimit: 128_000,
    });

    await expect(session.generate({ messages: [user('context', 1)] })).resolves.toMatchObject({
      stopReason: final.stopReason,
    });
  });
});

describe('checkpoint candidate sizing shares the visual token pricer', () => {
  const PNG_16X16 =
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAABzklEQVR4nAXB2wFAIABAUQsUkVT83qk8QkXafwDnNKyCTbALDkEQnIJLcAuiIAmy4BG8giL4BFU0rJJNsksOSZCckktyS6IkSbLkkbySIvkkVTasLVvL3nK0hJaz5Wq5W2JLasktT8vbUlq+lto2rB1bx95xdISOs+PquDtiR+rIHU/H21E6vo7aNayKTbErDkVQnIpLcSuiIimy4lG8iqL4FFU1rD1bz95z9ISes+fquXtiT+rJPU/P21N6vp7aN6wD28A+cAyEgXPgGrgH4kAayAPPwDtQBr6BOjSsmk2zaw5N0JyaS3NroiZpsubRvJqi+TRVN6wj28g+coyEkXPkGrlH4kgaySPPyDtSRr6ROjashs2wGw5DMJyGy3AboiEZsuExvIZi+AzVNKwT28Q+cUyEiXPimrgn4kSayBPPxDtRJr6JOjWsls2yWw5LsJyWy3JboiVZsuWxvJZi+SzVNqyOzbE7DkdwnI7LcTuiIzmy43G8juL4HNU1rJ7Ns3sOT/Ccnstze6InebLn8bye4vk81TesM9vMPnPMhJlz5pq5Z+JMmskzz8w7U2a+mTo3rAvbwr5wLISFc+FauBfiQlrIC8/Cu1AWvoW6/LBGnAFkC4sVAAAAAElFTkSuQmCC';
  const VISUAL_BLOCK_COUNT = 12;
  /** What the shared estimator charges per visual block when nothing re-prices it. */
  const FLAT_VISUAL_STAND_IN = 4_800;

  function imageModel(): Parameters<StreamFn>[0] {
    return { ...model(), input: ['text', 'image'] };
  }

  /**
   * Reachability, measured over the captured session corpus: compactContext replaces every
   * image block with a line naming its file BEFORE it builds candidates, so a summary
   * candidate never carries one - 1_039 of the 1_044 visual blocks on disk are images that
   * take exactly that path. The five that survive are video/mp4 blocks, and none of them
   * carry dimensions, so they price at the 4_784 fallback rather than the 4_800 stand-in.
   *
   * The pricer still has to agree on both. This sizing feeds fits(), which decides whether
   * the ladder degrades, and the automatic trigger prices the same blocks through the same
   * function; a second copy of the arithmetic here is how the two drifted apart.
   */
  function historyWith(block: Record<string, unknown>): AgentMessage[] {
    return Array.from({ length: VISUAL_BLOCK_COUNT }, (_, index) => ({
      role: 'user',
      content: [{ type: 'text', text: `screenshot ${index + 1}` }, { ...block }],
      timestamp: index,
    })) as unknown as AgentMessage[];
  }

  const IMAGE_BLOCK = { type: 'image', data: PNG_16X16, mimeType: 'image/png' };
  const VIDEO_BLOCK = { type: 'image', data: 'not-base64', mimeType: 'video/mp4' };

  /** AgentMessage is a union, so read content through one narrow accessor. */
  function withoutVisualBlocks(messages: readonly AgentMessage[]): AgentMessage[] {
    return messages.map((message) => {
      const content = (message as { content?: unknown }).content;
      return {
        ...message,
        content: (Array.isArray(content) ? content : []).filter((block: unknown) => {
          const type = (block as { type?: unknown } | null)?.type;
          return type !== 'image' && type !== 'video';
        }),
      } as unknown as AgentMessage;
    });
  }

  function session(providerInputLimit: number) {
    return createCheckpointSession({
      model: imageModel(),
      streamFn: vi.fn(() => completedStream(assistant({ content: [] }))),
      thinkingLevel: 'off',
      maxOutputTokens: 20,
      providerInputLimit,
    });
  }

  async function sizes(block: Record<string, unknown>) {
    const probe = await session(1_000_000);
    const measure = probe.measure;
    if (!measure) throw new TypeError('a checkpoint session must expose measure');
    const messages = historyWith(block);
    const real = measure({ messages }).inputTokens;
    const textOnly = measure({ messages: withoutVisualBlocks(messages) }).inputTokens;
    return { real, textOnly, flat: textOnly + VISUAL_BLOCK_COUNT * FLAT_VISUAL_STAND_IN };
  }

  it('prices a 16x16 image as the single 28px patch the provider resize leaves', async () => {
    const { real, textOnly } = await sizes(IMAGE_BLOCK);

    expect(real - textOnly).toBe(VISUAL_BLOCK_COUNT);
  });

  it('prices an undimensioned video at the pricer fallback rather than the flat stand-in', async () => {
    const { real, textOnly } = await sizes(VIDEO_BLOCK);

    // No parseable header and no width/height, so the pricer returns FALLBACK_IMAGE_TOKENS.
    // Equality with the flat stand-in here would mean candidate sizing kept its own copy.
    expect(real - textOnly).toBe(VISUAL_BLOCK_COUNT * 4_784);
  });

  it('admits a visual candidate that the flat stand-in would have rejected', async () => {
    const { flat, real } = await sizes(IMAGE_BLOCK);
    const limit = Math.floor((real + flat) / 2);
    expect(real).toBeLessThan(limit);
    expect(flat).toBeGreaterThan(limit);

    const candidate = await session(limit);

    expect(candidate.fits({ messages: historyWith(IMAGE_BLOCK) })).toBe(true);
  });
});

function model(contextWindow = 128_000): Parameters<StreamFn>[0] {
  return {
    id: 'selected-model',
    name: 'Selected Model',
    api: 'anthropic-messages',
    provider: 'test',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 4_096,
  };
}

function user(text: string, timestamp: number): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp };
}

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'anthropic-messages',
    provider: 'test',
    model: 'selected-model',
    usage: usage(),
    stopReason: 'stop',
    timestamp: 2,
    ...overrides,
  };
}

function usage(overrides: Partial<AssistantMessage['usage']> = {}): AssistantMessage['usage'] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...overrides,
  };
}

function completedStream(final: AssistantMessage): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'done', reason: 'stop', message: final });
  return stream;
}

describe('checkpoint Provider cross-provider projection', () => {
  /** A compaction model of another provider whose signed thinking is prefix-bound. */
  function compactionModel(): Parameters<StreamFn>[0] {
    return {
      ...model(),
      id: 'compaction-model',
      name: 'Compaction Model',
      api: 'anthropic-messages',
      provider: 'other-provider',
      reasoning: true,
      thinkingPrefixBinding: true,
    } as Parameters<StreamFn>[0];
  }

  function signedThinkingHistory(origin: {
    readonly provider: string;
    readonly model: string;
  }): AgentMessage[] {
    return [
      user('what did we decide?', 1),
      {
        ...assistant({
          content: [
            {
              type: 'thinking',
              thinking: 'private reasoning',
              thinkingSignature: 'foreign-signature',
            },
            { type: 'text', text: 'we decided X' },
          ],
        }),
        provider: origin.provider,
        model: origin.model,
      },
      user('and next?', 3),
    ];
  }

  function captureStream() {
    const captured: { current?: unknown } = {};
    const streamFn: StreamFn = vi.fn(async (_calledModel, context) => {
      captured.current = context;
      return completedStream(
        assistant({ content: [{ type: 'text', text: 'handoff' }], usage: usage({ output: 4 }) }),
      );
    });
    return { captured, streamFn };
  }

  it('never leaks a foreign thinking signature into the compaction request', async () => {
    const { captured, streamFn } = captureStream();
    const selected = compactionModel();
    const session = await createCheckpointSession({
      model: selected,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 128,
      providerInputLimit: selected.contextWindow,
    });

    const generation = await session.generate({
      messages: signedThinkingHistory({ provider: 'foreign-provider', model: 'foreign-source' }),
    });

    expect(generation.text).toBe('handoff');
    const wire = JSON.stringify(captured.current ?? {});
    // The isolated request has its own system prompt, so a signature from another
    // conversation could never verify against it.
    expect(wire).not.toContain('foreign-signature');
    // The turn's own text is what the summary is built from.
    expect(wire).toContain('we decided X');
    expect(wire).toContain('and next?');
  });

  it('drops the thinking block outright when the compaction model shares the prefix binding', async () => {
    const { captured, streamFn } = captureStream();
    const selected = compactionModel();
    const session = await createCheckpointSession({
      model: selected,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 128,
      providerInputLimit: selected.contextWindow,
    });

    await session.generate({
      messages: signedThinkingHistory({ provider: selected.provider, model: selected.id }),
    });

    const wire = JSON.stringify(captured.current ?? {});
    expect(wire).not.toContain('foreign-signature');
    expect(wire).not.toContain('private reasoning');
    expect(wire).toContain('we decided X');
  });

  it('never leaks a foreign thinking signature into a shared-prefix compaction request', async () => {
    const { captured, streamFn } = captureStream();
    const selected = compactionModel();
    const session = await createCheckpointSession({
      model: selected,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 128,
      providerInputLimit: selected.contextWindow,
      sharedPrefix: {
        sessionId: 'session-shared',
        systemPrompt: 'Main conversation prompt.',
        tools: [],
        projectRequestMessages: (messages) => messages,
      },
    });

    const generation = await session.generate({
      messages: signedThinkingHistory({ provider: 'foreign-provider', model: 'foreign-source' }),
    });

    expect(generation.text).toBe('handoff');
    const wire = JSON.stringify(captured.current ?? {});
    expect(wire).not.toContain('foreign-signature');
    expect(wire).toContain('we decided X');
    expect(wire).toContain('and next?');
  });

  it('keeps the request legal for a compaction model that is not prefix-bound', async () => {
    const { captured, streamFn } = captureStream();
    const selected = {
      ...compactionModel(),
      thinkingPrefixBinding: false,
    } as Parameters<StreamFn>[0];
    const session = await createCheckpointSession({
      model: selected,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 128,
      providerInputLimit: selected.contextWindow,
    });

    await expect(
      session.generate({
        messages: signedThinkingHistory({ provider: 'foreign-provider', model: 'foreign-source' }),
      }),
    ).resolves.toMatchObject({ text: 'handoff' });
    expect(vi.mocked(streamFn)).toHaveBeenCalledOnce();
    const wire = JSON.stringify(captured.current ?? {});
    expect(wire).not.toContain('foreign-signature');
    expect(wire).toContain('we decided X');
  });

  it('strips signed thinking on isolated fallback when a same-provider compaction model is not prefix-bound', async () => {
    const requests: unknown[] = [];
    const streamFn: StreamFn = vi.fn(async (_calledModel, context) => {
      requests.push(context);
      if (requests.length === 1) {
        return completedStream(
          assistant({
            stopReason: 'toolUse',
            content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: {} }],
            usage: usage({ output: 4 }),
          }),
        );
      }
      return completedStream(
        assistant({ content: [{ type: 'text', text: 'handoff' }], usage: usage({ output: 4 }) }),
      );
    });
    const selected = {
      ...compactionModel(),
      thinkingPrefixBinding: false,
    } as Parameters<StreamFn>[0];
    const fallbackReasons: string[] = [];
    const session = await createCheckpointSession({
      model: selected,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 128,
      providerInputLimit: selected.contextWindow,
      onSharedPrefixFallback: (reason) => fallbackReasons.push(reason),
      sharedPrefix: {
        sessionId: 'session-shared',
        systemPrompt: 'Main conversation prompt.',
        tools: [],
        projectRequestMessages: (messages) => messages,
      },
    });

    const generation = await session.generate({
      messages: signedThinkingHistory({ provider: selected.provider, model: 'turn-source' }),
    });

    expect(generation.text).toBe('handoff');
    expect(fallbackReasons).toEqual(['tool_call']);
    expect(requests).toHaveLength(2);
    const isolatedWire = JSON.stringify(requests[1] ?? {});
    expect(isolatedWire).not.toContain('foreign-signature');
    expect(isolatedWire).toContain('we decided X');
    expect(isolatedWire).toContain('and next?');
  });
});

describe('checkpoint Provider isolated self-thinking retention and empty-turn elision', () => {
  function nonPrefixBoundCompactionModel(): Parameters<StreamFn>[0] {
    return {
      ...model(),
      id: 'compaction-model',
      name: 'Compaction Model',
      provider: 'other-provider',
      reasoning: true,
      thinkingPrefixBinding: false,
    } as Parameters<StreamFn>[0];
  }

  it('retains a non-prefix-bound model own thinking blocks in an isolated request', async () => {
    const selected = nonPrefixBoundCompactionModel();
    const streamFn: StreamFn = vi.fn(() =>
      completedStream(
        assistant({ content: [{ type: 'text', text: 'handoff' }], usage: usage({ output: 4 }) }),
      ),
    );
    const session = await createCheckpointSession({
      model: selected,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 128,
      providerInputLimit: selected.contextWindow,
    });
    const messages: AgentMessage[] = [
      user('what did we decide?', 1),
      {
        ...assistant({
          content: [
            {
              type: 'thinking',
              thinking: 'own reasoning',
              thinkingSignature: 'own-signature',
            },
            { type: 'text', text: 'we decided X' },
          ],
        }),
        provider: selected.provider,
        model: selected.id,
      },
      user('and next?', 3),
    ];

    await session.generate({ messages });

    const sent = vi.mocked(streamFn).mock.calls[0]?.[1];
    expect(sent?.messages).toMatchObject([
      { role: 'user', content: [{ type: 'text', text: 'what did we decide?' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'own reasoning',
            thinkingSignature: 'own-signature',
          },
          { type: 'text', text: 'we decided X' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'and next?' }] },
      { role: 'user' },
    ]);
  });

  it('omits thinking-only assistant turns emptied by isolated thinking stripping', async () => {
    const nonBound = nonPrefixBoundCompactionModel();
    const prefixBound = { ...nonBound, thinkingPrefixBinding: true } as Parameters<StreamFn>[0];

    for (const [selected, originModel] of [
      [nonBound, 'turn-source'],
      [prefixBound, prefixBound.id],
    ] as const) {
      const streamFn: StreamFn = vi.fn(() =>
        completedStream(
          assistant({ content: [{ type: 'text', text: 'handoff' }], usage: usage({ output: 4 }) }),
        ),
      );
      const session = await createCheckpointSession({
        model: selected,
        streamFn,
        thinkingLevel: 'off',
        maxOutputTokens: 128,
        providerInputLimit: selected.contextWindow,
      });
      const messages: AgentMessage[] = [
        user('what did we decide?', 1),
        {
          ...assistant({
            stopReason: 'aborted',
            content: [
              {
                type: 'thinking',
                thinking: 'interrupted reasoning',
                thinkingSignature: 'sig-interrupted',
              },
            ],
          }),
          provider: selected.provider,
          model: originModel,
        },
        user('and next?', 3),
      ];

      await session.generate({ messages });

      const sent = vi.mocked(streamFn).mock.calls[0]?.[1];
      expect(sent?.messages.some((message) => message.role === 'assistant')).toBe(false);
      expect(
        sent?.messages.some(
          (message) => Array.isArray(message.content) && message.content.length === 0,
        ),
      ).toBe(false);
      expect(sent?.messages).toEqual([
        user('what did we decide?', 1),
        user('and next?', 3),
        user(buildCheckpointControl(), 3),
      ]);
    }
  });

  it('keeps an already-empty assistant turn untouched when no thinking was stripped', async () => {
    const selected = {
      ...nonPrefixBoundCompactionModel(),
      thinkingPrefixBinding: true,
    } as Parameters<StreamFn>[0];
    const streamFn: StreamFn = vi.fn(() =>
      completedStream(
        assistant({ content: [{ type: 'text', text: 'handoff' }], usage: usage({ output: 4 }) }),
      ),
    );
    const session = await createCheckpointSession({
      model: selected,
      streamFn,
      thinkingLevel: 'off',
      maxOutputTokens: 128,
      providerInputLimit: selected.contextWindow,
    });

    await session.generate({
      messages: [
        user('what did we decide?', 1),
        { ...assistant({ content: [] }), provider: selected.provider, model: selected.id },
      ],
    });

    expect(vi.mocked(streamFn).mock.calls[0]?.[1]?.messages).toMatchObject([
      { role: 'user', content: [{ type: 'text', text: 'what did we decide?' }] },
      { role: 'assistant', content: [] },
      { role: 'user' },
    ]);
  });
});
