import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
} from '@earendil-works/pi-ai';
import { resolveCompactionTokenBudget } from '@mavis/context-manager';
import { wrapInternalContext } from '@mavis/goal';
import { describe, expect, it, vi } from 'vitest';

import {
  createSideChatModeMessage,
  isSideChatModeMessage,
} from '../../test/helpers/sidechat-mode.js';
import { buildLocalRequestPayloadTransform } from '../agent-host/assembly/payload/local-turn-payload-transform.js';
import { createAutomaticContextCompactionHook } from '../agent-host/compaction/context-compaction.js';
import { readCompactionCompatibility } from './compat.js';
import { AutomaticContextCompactor } from './automatic-context-compactor.js';
import { CheckpointImageFileWriter } from './algorithm/checkpoint-image-file-writer.js';
import {
  buildCheckpointControl,
  buildSharedPrefixCheckpointControl,
  CHECKPOINT_SYSTEM_PROMPT,
  checkpointMaxOutputTokens,
} from './execution/checkpoint-prompt.js';
import { createLocalContextFootprintMeasurer } from './execution/local-context-footprint.js';
import { createMainRequestProjection } from './execution/request-projection/request-projection.js';
import { ContextUsageAnchorState } from './execution/usage-anchor.js';

const BACKGROUND_TASK_FINISHED_NOTICE = `<background-task-finished task_id="task-1">
The following local background tasks reached a terminal state. Use task_output with each task_id to read the result before reporting to the user.
</background-task-finished>`;

type AutomaticCompactorConstructorArgs = ConstructorParameters<typeof AutomaticContextCompactor>;

function automaticCompactor(
  usageAnchor: AutomaticCompactorConstructorArgs[0] = undefined,
  checkpointState: AutomaticCompactorConstructorArgs[1] = undefined,
  logger: AutomaticCompactorConstructorArgs[2] = undefined,
  dependencies: AutomaticCompactorConstructorArgs[3] = {},
) {
  return new AutomaticContextCompactor(usageAnchor, checkpointState, logger, dependencies);
}

/** The main request's Session message filter hook. */
const requestFilterHook = (filter?: Parameters<typeof createMainRequestProjection>[0]) =>
  createMainRequestProjection(filter).hooks[0]!;
const requestMediaGuardHook = () => createMainRequestProjection().hooks[1]!;

describe('AutomaticContextCompactor usage anchor', () => {
  it('uses only an exact request binding for the process-local usage anchor', async () => {
    const model: Model<'anthropic-messages'> = {
      id: 'model-1',
      name: 'Model 1',
      api: 'anthropic-messages' as const,
      provider: 'test',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 4_096,
    };
    const systemPrompt = 'stable system';
    const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object' } }];
    const anchored: AgentMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      responseId: 'response-1',
      usage: {
        input: 89_000,
        output: 1_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 90_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 1,
    };
    const exactState = new ContextUsageAnchorState();
    exactState.bind({
      scope: 'session-1',
      provider: model.provider,
      api: model.api,
      model: model.id,
      systemPrompt,
      tools,
    });
    exactState.recordBound('session-1', [anchored]);

    await expect(
      automaticCompactor(exactState).compactBeforeLlm({
        sessionId: 'session-1',
        phase: 'initial',
        messages: [anchored],
        model,
        thinkingLevel: 'off',
        systemPrompt,
        tools,
      }),
    ).rejects.toThrow(/streamFn/i);

    const staleState = new ContextUsageAnchorState();
    staleState.bind({
      scope: 'session-1',
      provider: model.provider,
      api: model.api,
      model: model.id,
      systemPrompt,
      tools,
    });
    staleState.recordBound('session-1', [anchored]);
    await expect(
      automaticCompactor(staleState).compactBeforeLlm({
        sessionId: 'session-1',
        phase: 'initial',
        messages: [anchored],
        model,
        thinkingLevel: 'off',
        systemPrompt: 'changed system',
        tools,
      }),
    ).resolves.toEqual({ status: 'unchanged', reason: 'nothing-to-compact' });
  });
});

describe('AutomaticContextCompactor', () => {
  it('exposes the caller-shaped compactBeforeLlm method', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'context' }], timestamp: 1 },
    ];
    const captureSubagents = vi.fn(async () => undefined);
    const compactor = automaticCompactor(undefined, { captureSubagents });

    await expect(
      compactor.compactBeforeLlm({
        sessionId: 'session-1',
        phase: 'initial',
        messages,
        thinkingLevel: 'off',
        model: {
          id: 'model-1',
          name: 'Model 1',
          api: 'anthropic-messages',
          provider: 'test',
          baseUrl: 'https://example.invalid',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 4_096,
        },
      }),
    ).resolves.toBeDefined();
    expect(captureSubagents).not.toHaveBeenCalled();
  });

  it('uses the full provider footprint with a strict greater-than trigger boundary', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'old request' }], timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'old response' }],
        timestamp: 2,
        provider: 'test',
        api: 'anthropic-messages',
        model: 'model-1',
        stopReason: 'stop',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      { role: 'user', content: [{ type: 'text', text: 'latest request' }], timestamp: 3 },
    ];
    const systemPrompt = 'Follow the system instructions.';
    const tools = [
      {
        name: 'search',
        description: 'Search',
        parameters: { type: 'object', properties: {} },
      },
    ];
    const model: Model<'anthropic-messages'> = {
      id: 'model-1',
      name: 'Model 1',
      api: 'anthropic-messages' as const,
      provider: 'test',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 0,
      maxTokens: 4_096,
    };
    const inputTokens = createLocalContextFootprintMeasurer({
      model,
      systemPrompt,
      tools,
    }).measure(messages).inputTokens;
    const compactor = automaticCompactor();
    const input = {
      sessionId: 'session-1',
      phase: 'initial' as const,
      messages,
      model,
      thinkingLevel: 'off' as const,
      systemPrompt,
      tools,
    };
    const belowTriggerInput = {
      ...input,
      model: { ...model, contextWindow: inputTokens + 16_384 },
    };
    const aboveTriggerInput = {
      ...input,
      model: { ...model, contextWindow: inputTokens + 16_383 },
    };

    expect(compactor.probeBeforeLlm(belowTriggerInput).shouldStart).toBe(false);
    await expect(compactor.compactBeforeLlm(belowTriggerInput)).resolves.toEqual({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    });
    const aboveTriggerProbe = compactor.probeBeforeLlm(aboveTriggerInput);
    expect(aboveTriggerProbe.shouldStart).toBe(true);
    await expect(compactor.compactBeforeLlm(aboveTriggerInput)).rejects.toThrow(/streamFn/i);
  });
});

describe('AutomaticContextCompactor request filtering', () => {
  it('projects out only owned hidden mode after promotion while keeping durable history and lookalikes', () => {
    let active = true;
    const hook = requestFilterHook((sessionId, messages) =>
      sessionId === 'side' && active
        ? messages
        : messages.filter((message) => !isSideChatModeMessage(message)),
    );
    const mode = {
      role: 'custom' as const,
      customType: 'sidechat_mode',
      display: false,
      content: 'SideChat mode',
      timestamp: 1,
    };
    const user = {
      role: 'user' as const,
      content: 'SideChat mode <system-reminder>sidechat_mode</system-reminder>',
      timestamp: 2,
    };
    const visibleCustom = { ...mode, display: true };
    const messages = [mode, user, visibleCustom];
    const durable = structuredClone(messages);
    expect(hook({ sessionId: 'side', messages } as never)).toEqual({ type: 'continue' });
    active = false;
    expect(hook({ sessionId: 'side', messages } as never)).toEqual({
      type: 'replaceRequestMessages',
      messages: [user, visibleCustom],
      reason: 'internal-context-filter',
    });
    expect(hook({ sessionId: 'main', messages } as never)).toEqual({
      type: 'replaceRequestMessages',
      messages: [user, visibleCustom],
      reason: 'internal-context-filter',
    });
    expect(messages).toEqual(durable);
  });

  it('preserves append-only Goal context and identical user Background XML', async () => {
    const oldWrapper: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: wrapInternalContext('goal', 'past') }],
      timestamp: 1,
    };
    const userMessage: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: `real request\n${BACKGROUND_TASK_FINISHED_NOTICE}` }],
      timestamp: 2,
    };
    const latestWrapper: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: wrapInternalContext('goal', 'current') }],
      timestamp: 3,
    };
    const messages = [oldWrapper, userMessage, latestWrapper];
    const snapshot = structuredClone(messages);

    const result = await requestFilterHook()({ messages } as never);

    expect(result).toEqual({ type: 'continue' });
    expect(messages).toEqual(snapshot);
  });

  it('keeps provider requests prefix-stable across pure Goal continuation messages', async () => {
    const kickoff: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: wrapInternalContext('goal', 'kickoff') }],
      timestamp: 1,
    };
    const firstReply: AgentMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'first reply' }],
      api: 'anthropic-messages',
      provider: 'test',
      model: 'model-1',
      stopReason: 'stop',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 2,
    };
    const continuation: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: wrapInternalContext('goal', 'continue') }],
      timestamp: 3,
    };
    const previousRequest = [kickoff, firstReply, continuation];
    const nextRequest = [
      ...previousRequest,
      { ...firstReply, content: [{ type: 'text' as const, text: 'second reply' }], timestamp: 4 },
      {
        ...continuation,
        content: [{ type: 'text' as const, text: wrapInternalContext('goal', 'continue again') }],
        timestamp: 5,
      },
    ];

    expect(requestFilterHook()({ messages: previousRequest } as never)).toEqual({
      type: 'continue',
    });
    expect(requestFilterHook()({ messages: nextRequest } as never)).toEqual({
      type: 'continue',
    });
    expect(nextRequest.slice(0, previousRequest.length)).toEqual(previousRequest);
  });

  it('starts byte-pressure policy from raw H0 before transient filtering', async () => {
    const oldWrapper: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: wrapInternalContext('goal', 'past '.repeat(1_000)) }],
      timestamp: 1,
    };
    const userMessage: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'real request' }],
      timestamp: 2,
    };
    const latestWrapper: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: wrapInternalContext('goal', 'current') }],
      timestamp: 3,
    };
    const messages = [oldWrapper, userMessage, latestWrapper];
    const model: Model<'anthropic-messages'> = {
      id: 'model-1',
      name: 'Model 1',
      api: 'anthropic-messages',
      provider: 'test',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 4_096,
    };
    const measurer = createLocalContextFootprintMeasurer({ model });
    const maxSerializedInputBytes = measurer.measure([userMessage, latestWrapper]).serializedBytes;
    expect(measurer.measure(messages).serializedBytes).toBeGreaterThan(maxSerializedInputBytes);

    await expect(
      automaticCompactor().compactBeforeLlm({
        sessionId: 'session-1',
        phase: 'initial',
        messages,
        model,
        thinkingLevel: 'off',
        maxSerializedInputBytes,
      }),
    ).rejects.toThrow(/streamFn/i);
  });
});

const mediaModel: Model<'anthropic-messages'> = {
  id: 'model-1',
  name: 'Model 1',
  api: 'anthropic-messages',
  provider: 'test',
  baseUrl: 'https://example.invalid',
  reasoning: false,
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 4_096,
};

const mediaInput = {
  sessionId: 'session-1',
  phase: 'initial' as const,
  model: mediaModel,
  thinkingLevel: 'off' as const,
  tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
};

function screenshots(count: number): AgentMessage[] {
  return Array.from({ length: count }, (_, index): AgentMessage[] => {
    const id = `shot-${index}`;
    return [
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id, name: 'screenshot', arguments: {} }],
        provider: 'test',
        api: 'anthropic-messages',
        model: 'model-1',
        stopReason: 'toolUse',
        timestamp: index * 2 + 1,
      } as unknown as AgentMessage,
      {
        role: 'toolResult',
        toolCallId: id,
        toolName: 'screenshot',
        content: [{ type: 'image', data: 'a'.repeat(4_000), mimeType: 'image/png' }],
        isError: false,
        timestamp: index * 2 + 2,
      } as AgentMessage,
    ];
  }).flat();
}

function compactorWithImageDump() {
  const writeImageArtifact = vi.fn(async (input: { readonly toolCallId: string }) => ({
    reference: `/session/reports/tool-outputs/${input.toolCallId}.png`,
  }));
  const imageFileWriter = new CheckpointImageFileWriter({ writeImageArtifact });
  return {
    compactor: automaticCompactor(undefined, undefined, undefined, {
      imageFileWriter,
    }),
    writeImageArtifact,
  };
}

describe('AutomaticContextCompactor request media', () => {
  const model = mediaModel;
  const baseInput = mediaInput;

  it('leaves images in history while the request is within its limits', () => {
    const { compactor } = compactorWithImageDump();
    expect(compactor.probeBeforeLlm({ ...baseInput, messages: screenshots(40) }).shouldStart).toBe(
      false,
    );
  });

  it('checkpoints a repeated request, naming every image by its file in the summary request', async () => {
    const { compactor, writeImageArtifact } = compactorWithImageDump();
    const attachment = {
      role: 'user',
      content: [{ type: 'image', data: 'b'.repeat(4_000), mimeType: 'image/png' }],
      timestamp: 0,
    } as AgentMessage;
    const messages = [attachment, ...screenshots(3)];
    const recovery = {
      reason: 'request_media',
      errorMessage: '413 request_too_large',
      requestMessages: messages,
    };
    const streamFn: StreamFn = vi.fn(() => completedStream(summaryMessage(model)));

    expect(compactor.probeBeforeLlm({ ...baseInput, messages }).shouldStart).toBe(false);
    const result = await compactor.compactBeforeLlm({
      ...baseInput,
      recovery,
      messages,
      streamFn,
    });

    // A rejection always ends in a summary, which replaces every image in history.
    expect(result).toMatchObject({ status: 'completed', method: 'llm_checkpoint' });
    if (result.status !== 'completed') throw new Error('Expected a recovery checkpoint.');
    expect(JSON.stringify(result.replacementMessages)).not.toContain('"type":"image"');
    const summaryRequest = JSON.stringify(vi.mocked(streamFn).mock.calls[0]?.[1]?.messages);
    expect(summaryRequest).not.toContain('"type":"image"');
    expect(summaryRequest).toContain('/session/reports/tool-outputs/user-0.png');
    expect(summaryRequest).toContain('/session/reports/tool-outputs/shot-0.png');
    expect(writeImageArtifact).toHaveBeenCalled();
  });

  it('never compacts below the trigger however large the tool outputs are', async () => {
    const writeImageArtifact = vi.fn();
    const compactor = automaticCompactor(undefined, undefined, undefined, {
      imageFileWriter: new CheckpointImageFileWriter({ writeImageArtifact }),
    });
    const textRounds = Array.from({ length: 10 }, (_, index): AgentMessage[] => {
      const id = `text-${index}`;
      return [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `/${id}` } }],
          provider: 'test',
          api: 'anthropic-messages',
          model: 'model-1',
          stopReason: 'toolUse',
          timestamp: 100 + index * 2,
        } as unknown as AgentMessage,
        {
          role: 'toolResult',
          toolCallId: id,
          toolName: 'read',
          content: [{ type: 'text', text: 'x'.repeat(64 * 1_024) }],
          isError: false,
          timestamp: 101 + index * 2,
        } as AgentMessage,
      ];
    }).flat();
    const messages = [...screenshots(2), ...textRounds];

    expect(compactor.probeBeforeLlm({ ...baseInput, messages }).shouldStart).toBe(false);
    await expect(compactor.compactBeforeLlm({ ...baseInput, messages })).resolves.toEqual({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    });
    expect(writeImageArtifact).not.toHaveBeenCalled();
  });
});

describe('AutomaticContextCompactor projected request media footprint', () => {
  const model = mediaModel;
  const baseInput = mediaInput;

  it('does not start byte compaction on historical images that request-media-guard omits', async () => {
    const png1080p = `iVBORw0KGgoAAAANSUhEUgAAB4AAAAQ4CAYAAAAAAAAAAAAA${'A'.repeat(3_450_000)}`;
    const maxSerializedInputBytes = 67_108_864; // 64 MiB
    const largeWindowModel: Model<'anthropic-messages'> = {
      ...model,
      id: 'MiniMax-M4',
      provider: 'minimax',
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    };
    const messages: AgentMessage[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Inspect rendered MV frames' }],
        timestamp: 1,
      },
      ...Array.from({ length: 24 }, (_, index): AgentMessage[] => {
        const id = `frame-${String(index)}`;
        const isAnchored = index === 22;
        return [
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `/${id}.png` } }],
            provider: largeWindowModel.provider,
            api: largeWindowModel.api,
            model: largeWindowModel.id,
            ...(isAnchored
              ? {
                  responseId: 'resp-m4-anchor',
                  usage: {
                    input: 5_000,
                    cacheRead: 326_683,
                    cacheWrite: 0,
                    output: 300,
                    totalTokens: 331_983,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                }
              : {}),
            stopReason: 'toolUse',
            timestamp: index * 2 + 2,
          } as unknown as AgentMessage,
          {
            role: 'toolResult',
            toolCallId: id,
            toolName: 'read',
            content: [{ type: 'image', data: png1080p, mimeType: 'image/png' }],
            isError: false,
            timestamp: index * 2 + 3,
          } as AgentMessage,
        ];
      }).flat(),
    ];

    // Precondition: unguarded 20-image model projection exceeds 64 MiB (> 69 MB),
    // while request-media-guard keeps images within 2/3 of 64 MiB (dropping to ~24 MB).
    expect(
      createLocalContextFootprintMeasurer({ model: largeWindowModel }).measure(messages)
        .serializedBytes,
    ).toBeGreaterThan(maxSerializedInputBytes);

    const anchorState = new ContextUsageAnchorState();
    anchorState.bind({
      scope: 'session-1m',
      provider: largeWindowModel.provider,
      api: largeWindowModel.api,
      model: largeWindowModel.id,
      tools: baseInput.tools,
    });
    expect(anchorState.recordBound('session-1m', messages)).toBe(true);

    const debug = vi.fn();
    const anchoredCompactor = automaticCompactor(
      anchorState,
      undefined,
      { debug },
      {
        mainRequestMessages: createMainRequestProjection().project,
      },
    );
    const anchoredInput = {
      ...baseInput,
      sessionId: 'session-1m',
      model: largeWindowModel,
      messages,
      maxSerializedInputBytes,
    };

    expect(anchoredCompactor.probeBeforeLlm(anchoredInput)).toEqual({ shouldStart: false });
    await expect(anchoredCompactor.compactBeforeLlm(anchoredInput)).resolves.toEqual({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    });
    const logged = debug.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(logged.should_start).toBe(false);
    expect(logged.serialized_bytes as number).toBeLessThanOrEqual(maxSerializedInputBytes);

    // Unanchored fallback (e.g. after abort or restart) also measures the media-guarded request.
    const unanchoredCompactor = automaticCompactor();
    expect(unanchoredCompactor.probeBeforeLlm(anchoredInput)).toEqual({ shouldStart: false });
  });

  it('still starts token compaction on a cross-model downsize switch when mainRequestMessages trims pre-switch bloat', () => {
    const downsizedModel: Model<'anthropic-messages'> = {
      ...model,
      id: 'MiniMax-M4',
      provider: 'minimax',
      contextWindow: 100_000,
      maxTokens: 8_192,
    };
    const foreignRounds = Array.from({ length: 12 }, (_, index): AgentMessage[] => {
      const id = `foreign-${String(index)}`;
      return [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `/${id}.ts` } }],
          provider: 'custom_provider:external-large',
          api: 'openai-completions',
          model: 'external-1m-model',
          stopReason: 'toolUse',
          timestamp: index * 2 + 2,
        } as unknown as AgentMessage,
        {
          role: 'toolResult',
          toolCallId: id,
          toolName: 'read',
          content: [{ type: 'text', text: 'code line '.repeat(4_500) }],
          isError: false,
          timestamp: index * 2 + 3,
        } as AgentMessage,
      ];
    }).flat();
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'start on 1M model' }], timestamp: 1 },
      ...foreignRounds,
      { role: 'user', content: [{ type: 'text', text: 'continue on 100K model' }], timestamp: 99 },
    ];
    const compactor = automaticCompactor(undefined, undefined, undefined, {
      mainRequestMessages: createMainRequestProjection().project,
    });

    expect(
      compactor.probeBeforeLlm({
        ...baseInput,
        model: downsizedModel,
        messages,
        maxSerializedInputBytes: 67_108_864,
      }),
    ).toEqual({ shouldStart: true });
  });

  it('starts byte compaction when mainRequestMessages turnContext pushes the request past maxSerializedInputBytes', () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 },
    ];
    const baseBytes = createLocalContextFootprintMeasurer({
      model,
      tools: baseInput.tools,
    }).measure(messages).serializedBytes;
    const catalogMarker: AgentMessage = {
      role: 'user',
      content: `<deferred-tool-catalog>${'t'.repeat(2_000)}</deferred-tool-catalog>`,
      timestamp: 0,
    };
    const withTurnContext = createMainRequestProjection(undefined, (_sessionId, current) => [
      catalogMarker,
      ...current,
    ]).project;
    const compactor = automaticCompactor(undefined, undefined, undefined, {
      mainRequestMessages: withTurnContext,
    });

    expect(
      compactor.probeBeforeLlm({
        ...baseInput,
        messages,
        maxSerializedInputBytes: baseBytes + 100,
      }),
    ).toEqual({ shouldStart: true });
  });
});

describe('AutomaticContextCompactor prefix-bound compaction', () => {
  const model = mediaModel;
  const baseInput = mediaInput;

  it('checkpoints every model past the token trigger without rewriting tool results first', async () => {
    const messages = Array.from({ length: 10 }, (_, index): AgentMessage[] => {
      const id = `text-${index}`;
      return [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `/${id}` } }],
          provider: 'test',
          api: 'anthropic-messages',
          model: 'model-1',
          stopReason: 'toolUse',
          timestamp: index * 2 + 1,
        } as unknown as AgentMessage,
        {
          role: 'toolResult',
          toolCallId: id,
          toolName: 'read',
          content: [{ type: 'text', text: `${index} `.repeat(32 * 1_024) }],
          isError: false,
          timestamp: index * 2 + 2,
        } as AgentMessage,
      ];
    }).flat();
    const measured = createLocalContextFootprintMeasurer({ model }).measure(messages).inputTokens;
    // The token trigger fires on the whole history; dropping older outputs alone would fit.
    const tightModel = { ...model, contextWindow: Math.floor(measured * 0.9) };
    const compact = (id: string) =>
      automaticCompactor().compactBeforeLlm({
        ...baseInput,
        model: { ...tightModel, id },
        messages,
      });

    // No streamFn: only an LLM checkpoint needs one, and it is the only method.
    await expect(compact('model-1')).rejects.toThrow(/streamFn/i);
    await expect(compact('\x63\x6c\x61\x75\x64\x65-5-5')).rejects.toThrow(/streamFn/i);
  });

  it('drops thinking from the isolated summary request of a prefix-bound model while keeping self-owned thinking', async () => {
    const buildHistory = (id: string, signed: boolean): AgentMessage[] => [
      { role: 'user', content: [{ type: 'text', text: 'start' }], timestamp: 1 },
      {
        role: 'assistant',
        content: signed
          ? [
              { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
              { type: 'thinking', thinking: '', thinkingSignature: 'opaque', redacted: true },
              { type: 'text', text: 'done' },
            ]
          : [
              { type: 'thinking', thinking: 'plan '.repeat(40) },
              { type: 'text', text: 'done' },
            ],
        provider: 'test',
        api: model.api,
        model: id,
        stopReason: 'stop',
        timestamp: 2,
      } as unknown as AgentMessage,
    ];
    const summaryRequest = async (id: string, signed: boolean) => {
      const messages = buildHistory(id, signed);
      const recovery = { reason: 'request_media', errorMessage: '413', requestMessages: messages };
      const streamFn: StreamFn = vi.fn(() => completedStream(summaryMessage(model)));
      const result = await automaticCompactor().compactBeforeLlm({
        ...baseInput,
        model: { ...model, reasoning: true, id },
        thinkingLevel: 'high',
        recovery,
        messages,
        streamFn,
      });
      expect(result).toMatchObject({ status: 'completed', method: 'llm_checkpoint' });
      return JSON.stringify(vi.mocked(streamFn).mock.calls[0]?.[1]?.messages);
    };

    const prefixCached = await summaryRequest('\x63\x6c\x61\x75\x64\x65-5-5', true);
    expect(prefixCached).not.toContain('"type":"thinking"');
    expect(prefixCached).toContain('done');
    const signedNonBound = await summaryRequest('model-1', true);
    expect(signedNonBound.match(/"type":"thinking"/gu)).toHaveLength(2);
    expect(signedNonBound).toContain('"thinkingSignature":"sig"');
    expect(signedNonBound).toContain('done');
    const unsignedPrefixBound = await summaryRequest('\x63\x6c\x61\x75\x64\x65-5-5', false);
    expect(unsignedPrefixBound).not.toContain('"type":"thinking"');
    expect((await summaryRequest('model-1', false)).match(/"type":"thinking"/gu)).toHaveLength(1);
  });

  it('never starts a prefix-bound model compaction on request bytes alone', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'byte boundary' }], timestamp: 1 },
    ];
    const prefixCached: Model<'anthropic-messages'> = {
      ...model,
      id: '\x63\x6c\x61\x75\x64\x65-5-5',
      input: ['text'],
      contextWindow: 100_000,
    };
    const input = {
      sessionId: 'session-1',
      phase: 'initial' as const,
      messages,
      model: prefixCached,
      thinkingLevel: 'off' as const,
      maxSerializedInputBytes: 1,
    };

    expect(automaticCompactor().probeBeforeLlm(input)).toMatchObject({ shouldStart: false });
    await expect(automaticCompactor().compactBeforeLlm(input)).resolves.toEqual({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    });
  });

  it('still checkpoints a context that exceeds the trigger without its images', async () => {
    const { compactor } = compactorWithImageDump();
    const textModel = { ...model, contextWindow: 60_000 };
    const { automaticTriggerAt } = resolveCompactionTokenBudget({
      contextWindow: textModel.contextWindow,
      configuredMaxOutputTokens: textModel.maxTokens,
    });
    const text = 'context '.repeat(automaticTriggerAt);
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text }], timestamp: 0 },
      ...screenshots(4),
    ];

    // No streamFn: only an LLM checkpoint needs one.
    await expect(
      compactor.compactBeforeLlm({ ...baseInput, model: textModel, messages }),
    ).rejects.toThrow(/streamFn/i);
  });
});

describe('request media guard', () => {
  const image = { type: 'image' as const, data: 'aaaa', mimeType: 'image/png' };
  const input = (
    count: number,
    model: {
      readonly id: string;
      readonly maxImagesPerRequest?: number;
      readonly thinkingPrefixBinding?: boolean;
    },
  ) =>
    ({
      sessionId: 'session-1',
      turnId: 'turn-1',
      phase: 'initial',
      messages: Array.from(
        { length: count },
        (_, index) => ({ role: 'user', content: [image], timestamp: index }) as AgentMessage,
      ),
      canonicalMessages: [],
      model,
      systemPrompt: '',
      tools: [],
      thinkingLevel: 'off',
    }) as never;

  it('limits the request copy to the model image limit and leaves fitting requests alone', async () => {
    const hook = requestMediaGuardHook();
    const model = { id: 'model', maxImagesPerRequest: 4 };

    expect(await hook(input(4, model))).toEqual({ type: 'continue' });
    const limited = await hook(input(5, model));
    expect(limited).toMatchObject({
      type: 'replaceRequestMessages',
      reason: 'request-media-guard',
    });
    const messages = (limited as { messages: AgentMessage[] }).messages;
    expect(JSON.stringify(messages).match(/"type":"image"/gu)).toHaveLength(2);
  });

  it('leaves requests to prefix-bound models untouched', async () => {
    const hook = requestMediaGuardHook();
    const family = '\x63\x6c\x61\x75\x64\x65';
    for (const id of [
      `${family}-5-5`,
      `us.vendor.${family}-5`,
      `vendor/${family.toUpperCase()}-5-5`,
    ]) {
      expect(await hook(input(50, { id, maxImagesPerRequest: 4 }))).toEqual({ type: 'continue' });
    }
  });

  it('follows the declared thinking prefix binding over the model id', async () => {
    const hook = requestMediaGuardHook();
    const family = '\x63\x6c\x61\x75\x64\x65';

    // A gateway model named outside the family but declared prefix-bound keeps every image…
    expect(
      await hook(
        input(50, { id: 'gateway-model', maxImagesPerRequest: 4, thinkingPrefixBinding: true }),
      ),
    ).toEqual({ type: 'continue' });
    // …and a family model declared unbound gets the ordinary request limit.
    expect(
      await hook(
        input(50, { id: `${family}-4`, maxImagesPerRequest: 4, thinkingPrefixBinding: false }),
      ),
    ).toMatchObject({ type: 'replaceRequestMessages', reason: 'request-media-guard' });
  });
});

const CHECKPOINT_TRANSPORT_SUMMARY = `## Goal
Preserve the request.

## Constraints & Preferences
Keep exact context.

## Completed Work
(none)

## Current State
Checkpoint requested.

## Blockers
(none)

## Key Decisions
Use native checkpoint.

## Pending User Asks
Continue.

## Critical Context & Relevant Files
(none)`;

describe('AutomaticContextCompactor checkpoint transport', () => {
  it('creates a native checkpoint through the selected Provider transport', async () => {
    const messages: AgentMessage[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: wrapInternalContext('goal', 'past '.repeat(80_000)) }],
        timestamp: 1,
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Preserve this request. '.repeat(300) }],
        timestamp: 2,
      },
      {
        role: 'user',
        content: [{ type: 'text', text: wrapInternalContext('goal', 'current') }],
        timestamp: 3,
      },
    ];
    const systemPrompt = 'System context.';
    const tools = [
      {
        name: 'search',
        description: 'Search',
        parameters: { type: 'object', properties: {} },
      },
    ];
    const headers = { 'x-provider-route': 'route-a' };
    const payloadTransform = vi.fn((payload: unknown) => payload);
    const controller = new AbortController();
    const baseModel: Model<'anthropic-messages'> = {
      id: 'model-1',
      name: 'Model 1',
      api: 'anthropic-messages' as const,
      provider: 'test',
      baseUrl: 'https://example.invalid',
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 0,
      // Reserving a quarter-window output keeps the H0 fixture above the
      // automatic trigger while the checkpoint request still fits the hard limit.
      maxTokens: 32_000,
    };
    const rawTokens = createLocalContextFootprintMeasurer({
      model: baseModel,
      systemPrompt,
      tools,
    }).measure(messages).inputTokens;
    const model = { ...baseModel, contextWindow: rawTokens + 24_000 };
    const summary = CHECKPOINT_TRANSPORT_SUMMARY;
    const final: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: summary }],
      api: 'anthropic-messages',
      provider: 'test',
      model: model.id,
      usage: {
        input: 0,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 2,
    };
    const streamFn: StreamFn = vi.fn(() => completedStream(final));
    const onStarted = vi.fn();
    const captureSubagents = vi.fn(async () => ({
      capturedAtMs: 4,
      total: 1,
      counts: {
        queued: 0,
        running: 1,
        stopping: 0,
        succeeded: 0,
        failed: 0,
        canceled: 0,
        lost: 0,
      },
      omitted: 0,
      textFieldsAreUntrusted: true as const,
      detailsHint:
        'Call task_query for the live task list, then task_output(task_id) for progress or results.' as const,
      items: [
        {
          taskId: 'bg-live',
          status: 'running' as const,
          updatedAtMs: 3,
          delivered: false,
          description: 'live work',
        },
      ],
    }));
    const onCheckpointAttemptSettled = vi.fn();
    const onCheckpointGenerated = vi.fn();
    const snapshot = structuredClone({ messages, systemPrompt, tools, headers });

    const result = await automaticCompactor(undefined, { captureSubagents }, undefined, {
      checkpointReminder: (sessionId, timestamp) =>
        sessionId === 'session-1' ? createSideChatModeMessage(timestamp) : undefined,
    }).compactBeforeLlm(
      {
        sessionId: 'session-1',
        phase: 'initial',
        messages,
        model,
        streamFn,
        apiKey: 'provider-key',
        headers,
        payloadTransform,
        maxSerializedInputBytes: Number.MAX_SAFE_INTEGER,
        systemPrompt,
        tools,
        thinkingLevel: 'medium',
        signal: controller.signal,
      },
      { onStarted, onCheckpointAttemptSettled, onCheckpointGenerated },
    );

    expect(result).toMatchObject({ status: 'completed', method: 'llm_checkpoint', summary });
    if (result.status !== 'completed') throw new Error('Expected completed checkpoint.');
    expect(result.replacementMessages[0]?.role).toBe('compactionSummary');
    expect(result.replacementMessages[1]).toMatchObject({
      role: 'custom',
      customType: 'sidechat_mode',
      display: false,
    });
    expect(
      readCompactionCompatibility(result.replacementMessages[0] as AgentMessage | undefined)
        ?.subagents,
    ).toMatchObject({
      capturedAtMs: 4,
      items: [{ taskId: 'bg-live' }],
    });
    expect(captureSubagents).toHaveBeenCalledWith({ sessionId: 'session-1' });
    expect(onStarted).toHaveBeenCalledOnce();
    expect(onCheckpointAttemptSettled).toHaveBeenCalledWith(
      expect.objectContaining({ candidate: 'h0', attemptNumber: 1, outcome: 'generated' }),
    );
    expect(onCheckpointGenerated).toHaveBeenCalledOnce();
    expect(streamFn).toHaveBeenCalledOnce();
    const [calledModel, context, options] = vi.mocked(streamFn).mock.calls[0] ?? [];
    expect(calledModel).toBe(model);
    expect(context).toEqual({
      systemPrompt: CHECKPOINT_SYSTEM_PROMPT,
      messages: [
        messages[0],
        messages[1],
        messages[2],
        {
          role: 'user',
          content: [{ type: 'text', text: buildCheckpointControl() }],
          timestamp: 3,
        },
      ],
    });
    expect(JSON.stringify(context)).toContain('past');
    expect(options).toEqual({
      apiKey: 'provider-key',
      headers,
      reasoning: 'medium',
      maxTokens: checkpointMaxOutputTokens(16_384, model.maxTokens, model.contextWindow),
      onPayload: payloadTransform,
      signal: controller.signal,
    });
    expect({ messages, systemPrompt, tools, headers }).toEqual(snapshot);

    await expectBuiltinCheckpointPrompt(
      { sessionId: 'session-builtin', phase: 'initial', messages, model, systemPrompt, tools },
      final,
    );
  });
});

describe('AutomaticContextCompactor shared-prefix checkpoint', () => {
  it('sends the Host-selected shared prefix with the checkpoint protocol in the control message', async () => {
    const messages: AgentMessage[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: 'past '.repeat(80_000) }],
        timestamp: 1,
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Preserve this request.' }],
        timestamp: 2,
      },
    ];
    const systemPrompt = 'Main agent system prompt.';
    const tools = [
      { name: 'search', description: 'Search', parameters: { type: 'object', properties: {} } },
    ];
    const baseModel: Model<'anthropic-messages'> = {
      id: 'byok-model',
      name: 'BYOK Model',
      api: 'anthropic-messages',
      provider: 'custom_provider:test',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 0,
      maxTokens: 32_000,
    };
    const rawTokens = createLocalContextFootprintMeasurer({
      model: baseModel,
      systemPrompt,
      tools,
    }).measure(messages).inputTokens;
    const model = { ...baseModel, contextWindow: rawTokens + 24_000 };
    const streamFn: StreamFn = vi.fn(() =>
      completedStream({
        role: 'assistant',
        content: [{ type: 'text', text: CHECKPOINT_TRANSPORT_SUMMARY }],
        api: 'anthropic-messages',
        provider: 'custom_provider:test',
        model: model.id,
        usage: {
          input: 0,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 100,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: 3,
      }),
    );
    const onCheckpointGenerated = vi.fn();

    const result = await automaticCompactor().compactBeforeLlm(
      {
        sessionId: 'session-shared',
        phase: 'initial',
        messages,
        model,
        streamFn,
        systemPrompt,
        tools,
        thinkingLevel: 'off',
        checkpointRequestShape: 'shared_prefix',
      },
      { onStarted: vi.fn(), onCheckpointGenerated },
    );

    expect(result).toMatchObject({ status: 'completed', method: 'llm_checkpoint' });
    expect(streamFn).toHaveBeenCalledOnce();
    const [, context, options] = vi.mocked(streamFn).mock.calls[0] ?? [];
    expect(context?.systemPrompt).toBe(systemPrompt);
    expect(context?.tools).toEqual(tools);
    expect(context?.messages.slice(0, messages.length)).toEqual(messages);
    expect(context?.messages.at(-1)).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: buildSharedPrefixCheckpointControl(CHECKPOINT_SYSTEM_PROMPT),
        },
      ],
      timestamp: 2,
    });
    expect(options?.sessionId).toBe('session-shared');
    expect(onCheckpointGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ requestShape: 'shared_prefix' }),
    );
  });
});

describe('AutomaticContextCompactor request boundaries', () => {
  it('does not start Spark compaction for a low-pressure turn', async () => {
    await expect(
      automaticCompactor(undefined, undefined, undefined, {
        checkpointReminder: (_sessionId, timestamp) => createSideChatModeMessage(timestamp),
      }).compactBeforeLlm({
        sessionId: 'session-1',
        phase: 'initial',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'small context' }], timestamp: 1 },
        ],
        thinkingLevel: 'off',
        model: {
          id: 'gpt-5.3-codex-spark',
          name: 'GPT-5.3 Codex Spark',
          api: 'openai-codex-responses',
          provider: 'openai-codex',
          baseUrl: 'https://example.invalid',
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 128_000,
        },
      }),
    ).resolves.toEqual({ status: 'unchanged', reason: 'nothing-to-compact' });
  });

  it('starts only when the raw serialized footprint strictly exceeds the byte cap', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'byte boundary' }], timestamp: 1 },
    ];
    const model: Model<'anthropic-messages'> = {
      id: 'model-1',
      name: 'Model 1',
      api: 'anthropic-messages',
      provider: 'test',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 4_096,
    };
    const serializedBytes = createLocalContextFootprintMeasurer({ model }).measure(
      messages,
    ).serializedBytes;
    const input = {
      sessionId: 'session-1',
      phase: 'initial' as const,
      messages,
      model,
      thinkingLevel: 'off' as const,
    };

    expect(
      automaticCompactor().probeBeforeLlm({ ...input, maxSerializedInputBytes: serializedBytes }),
    ).toMatchObject({ shouldStart: false });
    await expect(
      automaticCompactor().compactBeforeLlm({
        ...input,
        maxSerializedInputBytes: serializedBytes,
      }),
    ).resolves.toEqual({ status: 'unchanged', reason: 'nothing-to-compact' });
    await expect(
      automaticCompactor().compactBeforeLlm({
        ...input,
        maxSerializedInputBytes: serializedBytes - 1,
      }),
    ).rejects.toThrow(/streamFn/i);
  });

  it('uses the requested Messages API maxTokens at the trigger boundary', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'small context' }], timestamp: 1 },
    ];
    const baseModel: Model<'anthropic-messages'> = {
      id: 'model-1',
      name: 'Model 1',
      api: 'anthropic-messages' as const,
      provider: 'test',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 0,
      maxTokens: 32_768,
    };
    const rawTokens = createLocalContextFootprintMeasurer({ model: baseModel }).measure(
      messages,
    ).inputTokens;

    await expect(
      automaticCompactor().compactBeforeLlm({
        sessionId: 'session-1',
        phase: 'initial',
        messages,
        thinkingLevel: 'off',
        model: { ...baseModel, contextWindow: rawTokens + 34_816 },
        maxTokens: 32_768,
      }),
    ).resolves.toEqual({ status: 'unchanged', reason: 'nothing-to-compact' });
  });

  it('uses the same conservative input limit for checkpoint candidate fit', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'x'.repeat(20_000) }], timestamp: 1 },
    ];
    const streamFn = vi.fn<StreamFn>();

    await expect(
      automaticCompactor().compactBeforeLlm({
        sessionId: 'session-1',
        phase: 'initial',
        messages,
        thinkingLevel: 'off',
        model: {
          id: 'model-1',
          name: 'Model 1',
          api: 'anthropic-messages',
          provider: 'test',
          baseUrl: 'https://example.invalid',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 20_000,
          maxTokens: 4_096,
        },
        streamFn,
      }),
    ).rejects.toMatchObject({ code: 'COMPACTION_INPUT_TOO_LARGE' });
    expect(streamFn).not.toHaveBeenCalled();
  });

  it('starts Spark compaction before one large tool round can strand checkpoint generation', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'x'.repeat(100_000) }], timestamp: 1 },
    ];
    const model: Model<'openai-codex-responses'> = {
      id: 'gpt-5.3-codex-spark',
      name: 'GPT-5.3 Codex Spark',
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      baseUrl: 'https://example.invalid',
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 128_000,
    };
    const input = {
      sessionId: 'session-1',
      phase: 'initial' as const,
      messages,
      thinkingLevel: 'off' as const,
      model,
    };
    const footprint = createLocalContextFootprintMeasurer({ model }).measure(messages);

    expect(footprint.inputTokens).toBeGreaterThan(91_200);
    expect(footprint.inputTokens).toBeLessThan(109_568);
    expect(automaticCompactor().probeBeforeLlm(input).shouldStart).toBe(true);

    await expect(automaticCompactor().compactBeforeLlm(input)).rejects.toThrow(/streamFn/i);
  });

  it('rejects a pre-aborted request before hooks or Provider transport', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'short context' }], timestamp: 1 },
    ];
    const snapshot = structuredClone(messages);
    const reason = new Error('cancelled before compaction');
    const controller = new AbortController();
    controller.abort(reason);
    const streamFn = vi.fn<StreamFn>();
    const onStarted = vi.fn();

    await expect(
      automaticCompactor().compactBeforeLlm(
        {
          sessionId: 'session-1',
          phase: 'initial',
          messages,
          thinkingLevel: 'off',
          model: {
            id: 'model-1',
            name: 'Model 1',
            api: 'anthropic-messages',
            provider: 'test',
            baseUrl: 'https://example.invalid',
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100_000,
            maxTokens: 4_096,
          },
          streamFn,
          signal: controller.signal,
        },
        { onStarted },
      ),
    ).rejects.toBe(reason);
    expect(streamFn).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
    expect(messages).toEqual(snapshot);
  });
});

describe('AutomaticContextCompactor checkpoint output budget', () => {
  it('scales the checkpoint output cap with the context window', async () => {
    const messages: AgentMessage[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: 'long session history '.repeat(60_000) }],
        timestamp: 1,
      },
      { role: 'user', content: [{ type: 'text', text: 'continue' }], timestamp: 2 },
    ];
    const baseModel: Model<'anthropic-messages'> = {
      id: 'model-1',
      name: 'Model 1',
      api: 'anthropic-messages',
      provider: 'test',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 0,
      maxTokens: 128_000,
    };
    const rawTokens = createLocalContextFootprintMeasurer({ model: baseModel }).measure(
      messages,
    ).inputTokens;
    const model = { ...baseModel, contextWindow: rawTokens + 24_000 };
    const windowShare = Math.floor(model.contextWindow / 8);
    expect(windowShare).toBeGreaterThan(13_107);
    const streamFn: StreamFn = vi.fn(() =>
      completedStream({
        role: 'assistant',
        content: [{ type: 'text', text: '## Goal\nContinue.' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 10,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: 3,
      }),
    );

    await expect(
      automaticCompactor().compactBeforeLlm({
        sessionId: 'session-window-share',
        phase: 'initial',
        messages,
        model,
        streamFn,
        thinkingLevel: 'off',
      }),
    ).resolves.toMatchObject({ status: 'completed', method: 'llm_checkpoint' });
    expect(vi.mocked(streamFn).mock.calls[0]?.[2]?.maxTokens).toBe(windowShare);
  });
});

function completedStream(final: AssistantMessage): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'done', reason: 'stop', message: final });
  return stream;
}

function summaryMessage(model: Model<'anthropic-messages'>): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: '## Goal\nContinue.' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 3,
  };
}

async function expectBuiltinCheckpointPrompt(
  input: Omit<
    Parameters<AutomaticContextCompactor['compactBeforeLlm']>[0],
    'streamFn' | 'thinkingLevel'
  >,
  final: AssistantMessage,
): Promise<void> {
  const streamFn: StreamFn = vi.fn(() => completedStream(final));
  await expect(
    automaticCompactor().compactBeforeLlm({
      ...input,
      streamFn,
      thinkingLevel: 'off',
    }),
  ).resolves.toMatchObject({ status: 'completed', method: 'llm_checkpoint' });
  expect(vi.mocked(streamFn).mock.calls[0]?.[1]?.systemPrompt).toBe(CHECKPOINT_SYSTEM_PROMPT);
}

describe('AutomaticContextCompactor byte failure protection', () => {
  it.each(['initial', 'iteration'] as const)(
    'defers byte admission to the final payload after failed compaction in %s',
    async (phase) => {
      const messages: AgentMessage[] = [
        {
          role: 'user',
          timestamp: 1,
          content: [
            { type: 'text', text: 'Inspect /assets/recording.mov' },
            { type: 'image', mimeType: 'video/quicktime', data: 'x'.repeat(8_192) },
          ],
        },
      ];
      const original = structuredClone(messages);
      const model: Model<'anthropic-messages'> = {
        id: 'byok-video',
        name: 'BYOK video',
        api: 'anthropic-messages',
        provider: 'custom_provider:legacy',
        baseUrl: 'https://example.invalid',
        reasoning: false,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      };
      const input = {
        sessionId: 'session-byte-failure',
        turnId: 'turn-byte-failure',
        phase,
        messages,
        model,
        thinkingLevel: 'off' as const,
      };
      const compactor = automaticCompactor();
      expect(compactor.probeBeforeLlm(input).shouldStart).toBe(false);
      expect(compactor.probeBeforeLlm({ ...input, maxSerializedInputBytes: 4_096 })).toMatchObject({
        shouldStart: true,
      });
      const lifecycle = {
        completeCommittedHistory: vi.fn(async () => undefined),
        failCommittedHistory: vi.fn(async () => undefined),
      };
      const hook = createAutomaticContextCompactionHook(
        { automatic: compactor, lifecycle },
        { sessionId: input.sessionId, turnId: input.turnId, turnSequence: 1 },
        'lease-byte-failure',
        { maxSerializedInputBytes: 4_096 },
      );
      // No stream is configured: checkpoint generation fails before any upstream call.
      await expect(hook({ ...input, canonicalMessages: messages })).resolves.toEqual({
        type: 'skip',
        reason: 'context_compaction_failed',
      });
      const transform = buildLocalRequestPayloadTransform(
        {
          agentConfig: { model: {} },
          llm: { model, maxRequestBodyBytes: 4_096 },
          sessionId: input.sessionId,
          signal: new AbortController().signal,
        },
        {},
      );
      await expect(transform({ messages: structuredClone(messages) }, model)).rejects.toMatchObject(
        { code: 'REQUEST_BODY_TOO_LARGE' },
      );
      expect(lifecycle.failCommittedHistory).toHaveBeenCalledOnce();
      expect(lifecycle.completeCommittedHistory).not.toHaveBeenCalled();
      expect(messages).toEqual(original);
    },
  );
});

describe('AutomaticContextCompactor configured trigger', () => {
  it('lowers the trigger from the configured compactionTriggerAt only', () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'small context' }], timestamp: 1 },
    ];
    const model: Model<'anthropic-messages'> = {
      id: 'model-1',
      name: 'Model 1',
      api: 'anthropic-messages',
      provider: 'test',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_000,
    };
    const rawTokens = createLocalContextFootprintMeasurer({ model }).measure(messages).inputTokens;
    const input = {
      sessionId: 'session-1',
      phase: 'initial' as const,
      messages,
      model,
      thinkingLevel: 'off' as const,
    };
    const probe = (getCompactionTriggerAt?: () => number | undefined) =>
      automaticCompactor(undefined, undefined, undefined, {
        ...(getCompactionTriggerAt ? { getCompactionTriggerAt } : {}),
      }).probeBeforeLlm(input).shouldStart;

    expect(probe()).toBe(false);
    // Absolute token count: strict greater-than, like the built-in trigger.
    expect(probe(() => rawTokens)).toBe(false);
    expect(probe(() => rawTokens - 1)).toBe(true);
    // Window ratio.
    expect(probe(() => (rawTokens - 1) / 200_000)).toBe(true);
    // Above the built-in line, invalid, or unreadable: built-in trigger stays.
    expect(probe(() => 0.99)).toBe(false);
    expect(probe(() => 1.5)).toBe(false);
    expect(probe(() => undefined)).toBe(false);
    expect(
      probe(() => {
        throw new Error('config unavailable');
      }),
    ).toBe(false);
  });
});

describe('AutomaticContextCompactor provider-anchored trigger source', () => {
  const model: Model<'anthropic-messages'> = {
    id: 'model-anchored',
    name: 'Model Anchored',
    api: 'anthropic-messages' as const,
    provider: 'test',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 20_000,
    maxTokens: 1_024,
  };
  const systemPrompt = 'stable system';
  const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object' } }];

  function user(text: string, timestamp: number): AgentMessage {
    return { role: 'user', content: [{ type: 'text', text }], timestamp };
  }

  function anchoredAssistant(totalTokens: number): AgentMessage {
    return {
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      responseId: 'response-anchored',
      usage: {
        input: totalTokens - 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 2,
    };
  }

  it('follows provider usage instead of an inflated local estimate', () => {
    const { automaticTriggerAt } = resolveCompactionTokenBudget({
      contextWindow: model.contextWindow,
      configuredMaxOutputTokens: model.maxTokens,
    });
    const anchored = anchoredAssistant(1_000);
    const messages = [
      user('inflated local history '.repeat(6_000), 1),
      anchored,
      user('next query', 3),
    ];

    // Precondition: on its own the local estimate sits above the trigger line.
    const localOnly = createLocalContextFootprintMeasurer({ model, systemPrompt, tools });
    expect(localOnly.measure(messages).inputTokens).toBeGreaterThan(automaticTriggerAt);

    const input = {
      sessionId: 'session-anchored',
      phase: 'initial' as const,
      messages,
      model,
      thinkingLevel: 'off' as const,
      systemPrompt,
      tools,
    };

    // No provider usage covers this history yet, so the local estimate is the
    // fallback source and it starts compaction.
    expect(automaticCompactor().probeBeforeLlm(input).shouldStart).toBe(true);

    // With provider usage recorded for the same request binding, the trigger
    // follows the measured value and leaves the history alone.
    const state = new ContextUsageAnchorState();
    state.bind({
      scope: 'session-anchored',
      provider: model.provider,
      api: model.api,
      model: model.id,
      systemPrompt,
      tools,
    });
    state.recordBound('session-anchored', [anchored]);

    expect(automaticCompactor(state).probeBeforeLlm(input).shouldStart).toBe(false);
  });
});

describe('AutomaticContextCompactor footprint debug trace', () => {
  const model: Model<'anthropic-messages'> = {
    id: 'model-1',
    name: 'Model 1',
    api: 'anthropic-messages' as const,
    provider: 'test',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 4_096,
  };
  const systemPrompt = 'stable system';
  const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object' } }];
  const TRAILING_TEXT = 'trailing-secret-marker';

  function anchoredAssistant(): AgentMessage {
    return {
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      responseId: 'response-1',
      usage: {
        input: 89_000,
        output: 1_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 90_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 1,
    };
  }

  function probeInput(sessionId: string, anchored: AgentMessage) {
    return {
      sessionId,
      phase: 'initial' as const,
      messages: [
        anchored,
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: TRAILING_TEXT }],
          timestamp: 2,
        },
      ],
      model,
      thinkingLevel: 'off' as const,
      systemPrompt,
      tools,
    };
  }

  function debugPayload(
    usageAnchor: ContextUsageAnchorState | undefined,
    anchored = anchoredAssistant(),
  ): Record<string, unknown> {
    const debug = vi.fn();
    automaticCompactor(usageAnchor, undefined, { debug }).probeBeforeLlm(
      probeInput('session-1', anchored),
    );
    expect(debug).toHaveBeenCalledTimes(1);
    return debug.mock.calls[0]![0] as Record<string, unknown>;
  }

  function boundState(anchored: AgentMessage): ContextUsageAnchorState {
    const state = new ContextUsageAnchorState();
    state.bind({
      scope: 'session-1',
      provider: model.provider,
      api: model.api,
      model: model.id,
      systemPrompt,
      tools,
    });
    state.recordBound('session-1', [anchored]);
    return state;
  }

  it.each([undefined, 0, 50_000])(
    'reports a measured prompt and estimated suffix regardless of output=%s',
    (output) => {
      const anchored = anchoredAssistant();
      Reflect.set(anchored, 'usage', { input: 89_000, cacheRead: 0, cacheWrite: 0, output });
      const payload = debugPayload(boundState(anchored), anchored);

      expect(payload.event).toBe('context_compaction_footprint_measured');
      expect(payload.token_source).toBe('provider_anchor');
      expect(payload.anchored_prompt_tokens).toBe(89_000);
      expect(payload.estimated_suffix_tokens).toBeGreaterThan(0);
      expect(payload.estimated_suffix_tokens).toBeLessThan(1_000);
      expect(payload.input_tokens).toBe(89_000 + (payload.estimated_suffix_tokens as number));
      expect(payload).not.toHaveProperty('anchored_output_tokens');
    },
  );

  it('reports a local estimate with no split when no anchor covers the history', () => {
    const payload = debugPayload(undefined);

    expect(payload.token_source).toBe('local_estimate');
    expect(payload).not.toHaveProperty('anchored_prompt_tokens');
    expect(payload).not.toHaveProperty('anchored_output_tokens');
    expect(payload).not.toHaveProperty('estimated_suffix_tokens');
  });

  it('carries counts and token numbers only, never message content', () => {
    const anchored = anchoredAssistant();
    const payload = debugPayload(boundState(anchored));

    expect(JSON.stringify(payload)).not.toContain(TRAILING_TEXT);
    expect(JSON.stringify(payload)).not.toContain(systemPrompt);
    expect(JSON.stringify(payload)).not.toContain('answer');
  });
});
