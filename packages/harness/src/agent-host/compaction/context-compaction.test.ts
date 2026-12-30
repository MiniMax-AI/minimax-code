import type { LLMModelConfig, PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../test/helpers/deferred.js';

import type { AgentEventContext } from '../events/contracts.js';
import {
  SEGMENT_COMPACTION_TIMEOUT,
  type AutomaticContextCompactionInput,
  type CheckpointRequestShape,
  type ContextCompactionHooks,
  type ContextCompactionLifecycle,
  type ManualContextCompactionInput,
  type SegmentCompactionTurn,
} from './contracts.js';
import {
  ContextCompactionResultValidationError,
  captureContextCompactionResult,
  createCompactionTokenUsageAccumulator,
  createCompactionReplaceMetadata,
  createAutomaticContextCompactionHook,
  logCompactionFailureBestEffort,
  readCompactionLifecycleMetadata,
  readCompactionTokenUsage,
  recordHistoryRepairBestEffort,
} from './context-compaction.js';
import { readCompactionCommitMetadata } from './compaction-commit-metadata.js';
import { createManualCompactionChange } from './compaction-history.js';
import { ContextCompactionError } from '../../compaction/contracts.js';
import { createSessionHistoryCompactionBarrier } from '../../../test/helpers/session-history-coordination.js';
import { AgentHostCommittedHistoryWriter } from '../history/committed-history-writer.js';

const context: AgentEventContext = {
  sessionId: 'session-compaction-hook',
  turnId: 'turn-compaction-hook',
  turnSequence: 1,
};

describe('compaction Provider token usage', () => {
  it('sums physical requests and preserves partial usage as incomplete', () => {
    const usage = createCompactionTokenUsageAccumulator();

    expect(usage.snapshot()).toBeUndefined();
    usage.observe({
      requestAttempt: 1,
      outcome: 'error',
      usage: { input: 11, output: 2, cacheRead: 0, cacheWrite: 4 },
      usageComplete: false,
    });
    usage.observe({
      requestAttempt: 2,
      outcome: 'success',
      usage: { input: 17, output: 3, cacheRead: 5, cacheWrite: 7 },
      usageComplete: true,
    });

    expect(usage.snapshot()).toEqual({
      inputTokens: 28,
      outputTokens: 5,
      cacheReadTokens: 5,
      cacheWriteTokens: 11,
      totalTokens: 49,
      incomplete: true,
      modelRole: 'turn',
    });
  });

  it('marks a request without usage incomplete and rejects invalid snapshots', () => {
    const usage = createCompactionTokenUsageAccumulator();

    usage.observe({ requestAttempt: 1, outcome: 'abort', usageComplete: false });

    expect(usage.snapshot()).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      incomplete: true,
      modelRole: 'turn',
    });
    expect(readCompactionTokenUsage(undefined)).toBeUndefined();
    expect(
      readCompactionTokenUsage({
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        totalTokens: 0,
        incomplete: false,
      }),
    ).toBeUndefined();
  });

  it('ignores invalid Provider buckets and protects accumulator overflow', () => {
    const usage = createCompactionTokenUsageAccumulator();
    const completeUsage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };

    for (const input of ['invalid' as unknown as number, Infinity, -1]) {
      usage.observe({
        requestAttempt: 1,
        outcome: 'success',
        usage: { ...completeUsage, input },
        usageComplete: true,
      });
    }
    usage.observe({
      requestAttempt: 4,
      outcome: 'success',
      usage: { ...completeUsage, input: Number.MAX_VALUE },
      usageComplete: true,
    });
    usage.observe({
      requestAttempt: 5,
      outcome: 'success',
      usage: { ...completeUsage, input: Number.MAX_VALUE },
      usageComplete: true,
    });

    expect(usage.snapshot()).toEqual({
      inputTokens: Number.MAX_VALUE,
      outputTokens: 10,
      cacheReadTokens: 15,
      cacheWriteTokens: 20,
      totalTokens: Number.MAX_VALUE,
      incomplete: true,
      modelRole: 'turn',
    });
  });

  it('rejects non-finite and negative usage snapshots', () => {
    const snapshot = {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      totalTokens: 10,
      incomplete: false,
    };

    expect(readCompactionTokenUsage({ ...snapshot, inputTokens: '1' })).toBeUndefined();
    expect(readCompactionTokenUsage({ ...snapshot, outputTokens: Infinity })).toBeUndefined();
    expect(readCompactionTokenUsage({ ...snapshot, cacheReadTokens: -1 })).toBeUndefined();
  });
});

function rejectWithoutError(value: unknown): Promise<never> {
  return Reflect.apply(Promise.reject, Promise, [value]) as Promise<never>;
}

function model(): LLMModelConfig['model'] {
  return {
    id: 'model',
    name: 'Model',
    api: 'openai-completions',
    provider: 'test',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 4_096,
    maxTokens: 1_024,
  };
}

function hookInput(overrides: Partial<PiBeforeLlmCallHookInput> = {}): PiBeforeLlmCallHookInput {
  const messages = overrides.messages ?? [
    { role: 'user' as const, content: 'long context', timestamp: 1 },
  ];
  return {
    sessionId: context.sessionId,
    turnId: context.turnId,
    phase: 'initial',
    messages,
    canonicalMessages: overrides.canonicalMessages ?? messages,
    model: model(),
    thinkingLevel: 'off',
    ...overrides,
  };
}

describe('automatic ContextCompactor snapshot barrier', () => {
  it('SC-06 holds the snapshot barrier from automatic generation through committed projection', async () => {
    const barrier = createSessionHistoryCompactionBarrier();
    const started = deferred<void>();
    const generated = deferred<void>();
    const projected = deferred<void>();
    const projectionStarted = deferred<void>();
    const replacement = [{ role: 'user' as const, content: 'summary', timestamp: 2 }];
    const lifecycle = {
      completeCommittedHistory: vi.fn(async () => undefined),
      failCommittedHistory: vi.fn(async () => undefined),
    };
    const hook = createAutomaticContextCompactionHook(
      {
        barrier,
        lifecycle,
        automatic: {
          compactBeforeLlm: async (_input, hooks) => {
            await hooks?.onStarted();
            started.resolve();
            await generated.promise;
            return {
              status: 'completed',
              compactionId: 'sidechat-compact',
              strategyVersion: 'test-v1',
              method: 'llm_checkpoint',
              summary: 'summary',
              replacementMessages: replacement,
              messagesBefore: 1,
              messagesAfter: 1,
              tokensBefore: 100,
              tokensAfter: 20,
              serializedBytesBefore: 400,
              serializedBytesAfter: 80,
            };
          },
        },
      },
      context,
      'lease-sidechat',
    );
    const result = hook(hookInput());
    await started.promise;
    const capture = vi.fn(async () => 'frozen');
    const frozen = barrier.run(context.sessionId, capture);
    await new Promise((resolve) => setImmediate(resolve));
    expect(capture).not.toHaveBeenCalled();
    generated.resolve();
    const decision = await result;
    expect(decision?.type).toBe('replaceMessages');
    if (decision?.type !== 'replaceMessages') throw new Error('Expected history replacement');
    expect(capture).not.toHaveBeenCalled();
    const writer = new AgentHostCommittedHistoryWriter({
      compaction: { barrier, lifecycle },
      history: {
        read: vi.fn(),
        append: vi.fn(),
        replace: vi.fn(),
        compact: async () => ({ revision: 'after-compaction', messages: replacement }),
      },
      events: {
        handleRuntimeEvent: vi.fn(),
        handleHistoryCommitted: async () => {
          projectionStarted.resolve();
          await projected.promise;
        },
      },
    });
    const committed = writer.commit(context, {
      sessionId: context.sessionId,
      turnId: context.turnId,
      reason: 'replaceMessages',
      messages: decision.messages,
      previousMessages: hookInput().messages,
      metadata: decision.metadata,
      operation: { id: 'sidechat-compaction', kind: 'compaction' },
    });
    await projectionStarted.promise;
    expect(capture).not.toHaveBeenCalled();
    projected.resolve();
    await committed;
    expect(await frozen).toBe('frozen');
    expect(lifecycle.completeCommittedHistory).toHaveBeenCalledOnce();
  });
});

describe('automatic ContextCompactor trigger probe', () => {
  it('returns unchanged history without taking a semantic snapshot', async () => {
    const probeBeforeLlm = vi.fn(() => ({ shouldStart: false }));
    const compactBeforeLlm = vi.fn();
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { probeBeforeLlm, compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-trigger-probe',
    );
    const input = hookInput();
    const structuredCloneSpy = vi.spyOn(globalThis, 'structuredClone');

    try {
      await expect(hook(input)).resolves.toEqual({ type: 'continue' });
      expect(probeBeforeLlm).toHaveBeenCalledWith(
        expect.objectContaining({ messages: input.messages }),
      );
      expect(compactBeforeLlm).not.toHaveBeenCalled();
      expect(structuredCloneSpy).not.toHaveBeenCalled();
    } finally {
      structuredCloneSpy.mockRestore();
    }
  });

  it('passes the recovery of a repeated request to the compactor', async () => {
    const probeBeforeLlm = vi.fn(() => ({ shouldStart: false }));
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { probeBeforeLlm, compactBeforeLlm: vi.fn() },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-recovery-probe',
    );
    const recovery = {
      reason: 'request_media',
      errorMessage: '413 request_too_large',
      requestMessages: [],
    };

    await hook(hookInput({ recovery }));

    expect(probeBeforeLlm).toHaveBeenCalledWith(expect.objectContaining({ recovery }));
  });

  it('detaches triggered compaction from the borrowed History before any await', async () => {
    const probeBeforeLlm = vi.fn((_input: AutomaticContextCompactionInput) => ({
      shouldStart: true,
    }));
    let releaseCompactor: (() => void) | undefined;
    const compactorGate = new Promise<void>((resolve) => {
      releaseCompactor = resolve;
    });
    let capturedMessages: PiBeforeLlmCallHookInput['messages'] | undefined;
    const compactBeforeLlm = vi.fn(async (compactionInput: AutomaticContextCompactionInput) => {
      capturedMessages = compactionInput.messages;
      await compactorGate;
      return { status: 'unchanged' as const, reason: 'nothing-to-compact' as const };
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { probeBeforeLlm, compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-triggered-snapshot',
    );
    const input = hookInput({
      messages: [{ role: 'user', content: 'stable content', timestamp: 1 }],
    });

    const pending = hook(input);
    try {
      expect(probeBeforeLlm.mock.calls[0]?.[0].messages).toBe(input.messages);
      expect(capturedMessages).not.toBe(input.messages);
      expect(capturedMessages).toEqual(input.messages);
      expect(Object.isFrozen(capturedMessages)).toBe(true);
      expect(Object.isFrozen(capturedMessages?.[0])).toBe(true);
      Reflect.set(input.messages[0] as object, 'content', 'caller mutation');
      expect(capturedMessages?.[0]).toEqual(expect.objectContaining({ content: 'stable content' }));
    } finally {
      releaseCompactor?.();
    }
    await expect(pending).resolves.toEqual({ type: 'continue' });
  });

  it('isolates a probe failure through the existing automatic failure path', async () => {
    const root = new Error('probe measurement failed');
    const compactBeforeLlm = vi.fn();
    const failCommittedHistory = vi.fn(async () => undefined);
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          probeBeforeLlm: () => {
            throw root;
          },
          compactBeforeLlm,
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
      },
      context,
      'lease-probe-failure',
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });
    expect(compactBeforeLlm).not.toHaveBeenCalled();
    expect(failCommittedHistory).toHaveBeenCalledWith({
      context,
      attemptId: expect.any(String),
      error: root,
    });
  });
});

describe('automatic checkpoint request shape', () => {
  it('hands the shared shape to the compactor and records each isolated fallback', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const compactBeforeLlm = vi.fn(
      async (_input: AutomaticContextCompactionInput, hooks?: ContextCompactionHooks) => {
        await hooks?.onStarted();
        hooks?.onCheckpointGenerated?.({
          responseContentKinds: ['toolCall'],
          stopReason: 'toolUse',
          outputTokens: 4,
          requestShape: 'shared_prefix',
        });
        hooks?.onCheckpointSharedPrefixFallback?.('tool_call');
        hooks?.onCheckpointGenerated?.({
          responseContentKinds: ['text'],
          stopReason: 'stop',
          outputTokens: 9,
          requestShape: 'isolated',
        });
        return { status: 'unchanged' as const, reason: 'nothing-to-compact' as const };
      },
    );
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        metricsClient: { counter, histogram: vi.fn() },
      },
      context,
      'lease-shared-prefix',
      { logger, checkpointRequestShape: 'shared_prefix' },
    );

    await hook(hookInput({ systemPrompt: 'main prompt', tools: [] }));

    expect(compactBeforeLlm.mock.calls[0]?.[0]).toMatchObject({
      checkpointRequestShape: 'shared_prefix',
      systemPrompt: 'main prompt',
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'context_compaction_checkpoint_shared_prefix_fallback',
        session_id: context.sessionId,
        api: 'openai-completions',
        fallback_reason: 'tool_call',
      }),
      expect.any(String),
    );
    expect(counter).toHaveBeenCalledWith('compact_checkpoint_shared_prefix_fallback_total', 1, {
      api: 'openai-completions',
      reason: 'tool_call',
    });
    const generatedShapes = logger.info.mock.calls
      .map(([fields]) => fields as Record<string, unknown>)
      .filter((fields) => fields.event === 'context_compaction_checkpoint_generated')
      .map((fields) => fields.request_shape);
    expect(generatedShapes).toEqual(['shared_prefix', 'isolated']);
  });

  it('keeps the isolated compactor input unchanged', async () => {
    const compactBeforeLlm = vi.fn(async (_input: AutomaticContextCompactionInput) => ({
      status: 'unchanged' as const,
      reason: 'nothing-to-compact' as const,
    }));
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-isolated',
      { checkpointRequestShape: 'isolated' },
    );

    await hook(hookInput());

    expect(compactBeforeLlm.mock.calls[0]?.[0]).not.toHaveProperty('checkpointRequestShape');
  });
});

describe('automatic compaction history repair diagnostics', () => {
  const repair = {
    violation: 'Context compaction history contains an orphan tool result.',
    droppedToolCalls: 1,
    droppedToolResults: 2,
    droppedAssistantMessages: 1,
  };

  it('warns with counts and Host correlation and counts the repair by phase', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const compactBeforeLlm = vi.fn(
      async (_input: AutomaticContextCompactionInput, hooks?: ContextCompactionHooks) => {
        hooks?.onHistoryRepaired?.(repair);
        return { status: 'unchanged' as const, reason: 'nothing-to-compact' as const };
      },
    );
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        metricsClient: { counter, histogram: vi.fn() },
      },
      context,
      'lease-history-repair',
      { logger },
    );
    const input = hookInput();

    await hook(input);

    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      {
        event: 'context_compaction_history_repaired',
        session_id: context.sessionId,
        turn_id: context.turnId,
        turn_sequence: context.turnSequence,
        attempt_id: expect.any(String),
        phase: input.phase,
        violation: repair.violation,
        dropped_tool_calls: 1,
        dropped_tool_results: 2,
        dropped_assistant_messages: 1,
      },
      '[local-runtime-v2] context compaction left unpaired tool calls out of the checkpoint',
    );
    expect(counter).toHaveBeenCalledWith('compact_history_repaired_total', 1, {
      phase: input.phase,
    });
  });

  it('falls back to info and keeps failing loggers and metrics best-effort', () => {
    const info = vi.fn();
    recordHistoryRepairBestEffort({ info }, undefined, {
      context,
      attemptId: 'attempt-info',
      phase: 'manual',
      repair,
    });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'context_compaction_history_repaired', phase: 'manual' }),
      expect.any(String),
    );

    expect(() =>
      recordHistoryRepairBestEffort(
        {
          warn: () => {
            throw new Error('logger down');
          },
        },
        {
          counter: () => {
            throw new Error('metrics down');
          },
          histogram: vi.fn(),
        },
        { context, attemptId: 'attempt-throwing', phase: 'manual', repair },
      ),
    ).not.toThrow();
  });
});

describe('automatic ContextCompactor diagnostics', () => {
  it('logs only bounded checkpoint metadata with Host correlation', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const histogram = vi.fn();
    const compactBeforeLlm = vi.fn(async (_input: unknown, hooks?: ContextCompactionHooks) => {
      hooks?.onStarted();
      hooks?.onCheckpointGenerated?.({
        responseContentKinds: ['thinking', 'text', 'thinking'],
        stopReason: 'stop',
        outputTokens: 17,
      });
      hooks?.onCheckpointAttemptSettled?.({
        candidate: 'hmin',
        attemptNumber: 6,
        outcome: 'generated',
        durationMs: 23,
        inputMessageCount: 1,
      });
      return {
        status: 'completed' as const,
        compactionId: 'automatic-diagnostics',
        strategyVersion: 'test-v1',
        method: 'llm_checkpoint' as const,
        summary: 'private checkpoint text',
        replacementMessages: [{ role: 'user' as const, content: 'summary', timestamp: 2 }],
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBefore: 100,
        tokensAfter: 20,
        serializedBytesBefore: 400,
        serializedBytesAfter: 80,
      };
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        metricsClient: { counter, histogram },
      },
      context,
      'lease-diagnostics',
      { logger },
    );

    await expect(
      hook(
        hookInput({
          thinkingLevel: 'medium',
          apiKey: 'private-provider-key',
          systemPrompt: 'private prompt',
        }),
      ),
    ).resolves.toMatchObject({ type: 'replaceMessages' });

    expect(logger.info).toHaveBeenCalledWith(
      {
        event: 'context_compaction_checkpoint_generated',
        session_id: context.sessionId,
        turn_id: context.turnId,
        turn_sequence: context.turnSequence,
        attempt_id: expect.any(String),
        phase: 'initial',
        thinking_level: 'medium',
        response_content_kinds: ['thinking', 'text'],
        stop_reason: 'stop',
        output_tokens: 17,
        model: 'test/model',
      },
      '[local-runtime-v2] context compaction checkpoint generated',
    );
    expect(logger.info).toHaveBeenCalledWith(
      {
        event: 'context_compaction_checkpoint_attempt_settled',
        session_id: context.sessionId,
        turn_id: context.turnId,
        turn_sequence: context.turnSequence,
        attempt_id: expect.any(String),
        phase: 'initial',
        thinking_level: 'medium',
        checkpoint_candidate: 'hmin',
        checkpoint_attempt: 6,
        model: 'test/model',
        input_message_count: 1,
        outcome: 'generated',
        duration_ms: 23,
      },
      '[local-runtime-v2] context compaction checkpoint attempt settled',
    );
    expect(counter).toHaveBeenCalledWith('compact_checkpoint_candidate_total', 1, {
      candidate: 'hmin',
      outcome: 'generated',
    });
    expect(histogram).toHaveBeenCalledWith('compact_checkpoint_candidate_duration_ms', 23, {
      candidate: 'hmin',
    });
    expect(counter).not.toHaveBeenCalledWith(
      'compact_hmid_overflow_recovery_total',
      expect.anything(),
      expect.anything(),
    );
    expect(logger.error).not.toHaveBeenCalled();
    const diagnostic = JSON.stringify(logger.info.mock.calls);
    for (const secret of [
      'private-provider-key',
      'private prompt',
      'private checkpoint text',
      'private reasoning',
      'payload',
    ]) {
      expect(diagnostic).not.toContain(secret);
    }
  });

  it('keeps hostile checkpoint metadata inside best-effort diagnostics', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const compactBeforeLlm = vi.fn(async (_input: unknown, hooks?: ContextCompactionHooks) => {
      hooks?.onStarted();
      hooks?.onCheckpointGenerated?.({
        get responseContentKinds(): readonly ['text'] {
          throw new Error('private getter detail');
        },
        stopReason: 'stop',
        outputTokens: 17,
      });
      return {
        status: 'completed' as const,
        compactionId: 'automatic-hostile-metadata',
        strategyVersion: 'test-v1',
        method: 'llm_checkpoint' as const,
        summary: 'checkpoint',
        replacementMessages: [{ role: 'user' as const, content: 'summary', timestamp: 2 }],
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBefore: 100,
        tokensAfter: 20,
        serializedBytesBefore: 400,
        serializedBytesAfter: 80,
      };
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-hostile-metadata',
      { logger },
    );

    await expect(hook(hookInput())).resolves.toMatchObject({ type: 'replaceMessages' });
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('automatic ContextCompactor failure diagnostics', () => {
  it('logs a stable checkpoint rejection without sensitive error text', async () => {
    const logger = {
      info: vi.fn(),
      error: vi.fn(() => {
        throw new Error('diagnostic logger unavailable');
      }),
    };
    const rejection = new ContextCompactionError(
      'INVALID_CHECKPOINT',
      'llm_checkpoint',
      'private Provider response detail',
    );
    const compactBeforeLlm = vi.fn(async (_input: unknown, hooks?: ContextCompactionHooks) => {
      hooks?.onStarted();
      hooks?.onCheckpointGenerated?.({
        responseContentKinds: ['thinking', 'toolCall'],
        stopReason: 'toolUse',
        outputTokens: 9,
      });
      throw rejection;
    });
    const observe = vi.fn(async () => undefined);
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        observer: { observe },
      },
      context,
      'lease-diagnostics-failure',
      { logger },
    );

    await expect(hook(hookInput({ thinkingLevel: 'high' }))).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });

    const generatedFields = logger.info.mock.calls[0]?.[0];
    expect(logger.error).toHaveBeenCalledWith(
      {
        event: 'context_compaction_failed',
        session_id: context.sessionId,
        turn_id: context.turnId,
        turn_sequence: context.turnSequence,
        attempt_id: Reflect.get(generatedFields ?? {}, 'attempt_id'),
        phase: 'initial',
        thinking_level: 'high',
        response_content_kinds: ['thinking', 'toolCall'],
        stop_reason: 'toolUse',
        output_tokens: 9,
        model: 'test/model',
        error_code: 'INVALID_CHECKPOINT',
        error_stage: 'llm_checkpoint',
      },
      '[local-runtime-v2] context compaction failed',
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
      'private Provider response detail',
    );
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorCode: 'INVALID_CHECKPOINT' }),
    );
  });

  it('fails open with a skip when the Provider admission rejects the checkpoint', async () => {
    const failCommittedHistory = vi.fn(async () => undefined);
    const rejection = new ContextCompactionError(
      'POST_ADMISSION_FAILED',
      'post_admission',
      'hard Provider limit',
    );
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async () => {
            throw rejection;
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
      },
      context,
      'lease-provider-admission-failure',
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });
    expect(failCommittedHistory).toHaveBeenCalledWith({
      context,
      attemptId: expect.any(String),
      error: rejection,
    });
  });

  it('fails open with a skip when local estimates reject every checkpoint candidate', async () => {
    const failCommittedHistory = vi.fn(async () => undefined);
    const rejection = new ContextCompactionError(
      'COMPACTION_INPUT_TOO_LARGE',
      'llm_checkpoint',
      'Context is too large for bounded checkpoint generation.',
    );
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async () => {
            throw rejection;
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
      },
      context,
      'lease-local-estimate-rejection',
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });
    expect(failCommittedHistory).toHaveBeenCalledWith({
      context,
      attemptId: expect.any(String),
      error: rejection,
    });
  });
});

describe('automatic ContextCompactor diagnostic error normalization', () => {
  it.each([
    ['INVALID_HISTORY', 'history'],
    ['INVALID_CHECKPOINT', 'llm_checkpoint'],
    ['CHECKPOINT_PROVIDER_FAILED', 'llm_checkpoint'],
    ['COMPACTION_INPUT_TOO_LARGE', 'llm_checkpoint'],
    ['POST_ADMISSION_FAILED', 'post_admission'],
  ] as const)('preserves the stable %s/%s pair', (code, stage) => {
    const logger = { error: vi.fn() };

    logCompactionFailureBestEffort(logger, {
      context,
      attemptId: 'attempt-stable-error',
      phase: 'initial',
      thinkingLevel: 'medium',
      error: new ContextCompactionError(code, stage, 'private failure detail'),
    });

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ error_code: code, error_stage: stage }),
      '[local-runtime-v2] context compaction failed',
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private failure detail');
  });

  it('logs content-free sizing diagnostics attached to an input-too-large failure', () => {
    const logger = { error: vi.fn() };

    logCompactionFailureBestEffort(logger, {
      context,
      attemptId: 'attempt-size-diagnostics',
      phase: 'initial',
      thinkingLevel: 'medium',
      error: new ContextCompactionError(
        'COMPACTION_INPUT_TOO_LARGE',
        'llm_checkpoint',
        'Context is too large for bounded checkpoint generation.',
        {
          diagnostics: {
            historyMessageCount: 818,
            protectedMessageCount: 412,
            protectedInputTokens: 400_123,
            protectedSerializedBytes: 1_204_000,
            providerInputLimit: 381_952,
            maxSerializedInputBytes: 67_108_864,
            hminAvailable: true,
          },
        },
      ),
    });

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        error_code: 'COMPACTION_INPUT_TOO_LARGE',
        history_message_count: 818,
        protected_message_count: 412,
        protected_input_tokens: 400_123,
        protected_serialized_bytes: 1_204_000,
        provider_input_limit: 381_952,
        max_serialized_input_bytes: 67_108_864,
        hmin_available: true,
      }),
      '[local-runtime-v2] context compaction failed',
    );
  });

  it('logs content-free before/after sizing attached to a post-admission failure', () => {
    const logger = { error: vi.fn() };

    logCompactionFailureBestEffort(logger, {
      context,
      attemptId: 'attempt-post-admission-diagnostics',
      phase: 'initial',
      thinkingLevel: 'medium',
      error: new ContextCompactionError(
        'POST_ADMISSION_FAILED',
        'post_admission',
        'Generated checkpoint does not fit the next Provider request.',
        {
          diagnostics: {
            historyMessageCount: 42,
            providerInputLimit: 167_232,
            maxSerializedInputBytes: 67_108_864,
            beforeInputTokens: 180_000,
            beforeSerializedBytes: 720_000,
            afterInputTokens: 170_001,
            afterSerializedBytes: 91_000,
          },
        },
      ),
    });

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        error_code: 'POST_ADMISSION_FAILED',
        history_message_count: 42,
        provider_input_limit: 167_232,
        max_serialized_input_bytes: 67_108_864,
        before_input_tokens: 180_000,
        before_serialized_bytes: 720_000,
        after_input_tokens: 170_001,
        after_serialized_bytes: 91_000,
      }),
      '[local-runtime-v2] context compaction failed',
    );
  });

  it('drops malformed sizing diagnostics without failing the log', () => {
    const logger = { error: vi.fn() };
    const error = new ContextCompactionError(
      'COMPACTION_INPUT_TOO_LARGE',
      'llm_checkpoint',
      'Context is too large for bounded checkpoint generation.',
    );
    Reflect.set(error, 'diagnostics', {
      historyMessageCount: Number.NaN,
      protectedMessageCount: -1,
      providerInputLimit: 'private text' as unknown as number,
      hminAvailable: 'yes' as unknown as boolean,
    });

    expect(() =>
      logCompactionFailureBestEffort(logger, {
        context,
        attemptId: 'attempt-malformed-diagnostics',
        phase: 'initial',
        thinkingLevel: 'off',
        error,
      }),
    ).not.toThrow();
    const fields = logger.error.mock.calls[0]?.[0] ?? {};
    expect(fields).not.toHaveProperty('history_message_count');
    expect(fields).not.toHaveProperty('protected_message_count');
    expect(fields).not.toHaveProperty('provider_input_limit');
    expect(fields).not.toHaveProperty('hmin_available');
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private text');
  });

  it('keeps a throwing error getter inside the best-effort boundary', () => {
    const logger = { error: vi.fn() };
    const error = Object.defineProperty({}, 'code', {
      get: () => {
        throw new Error('private getter detail');
      },
    });

    expect(() =>
      logCompactionFailureBestEffort(logger, {
        context,
        attemptId: 'attempt-hostile-error',
        phase: 'initial',
        thinkingLevel: 'off',
        error,
      }),
    ).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ error_code: 'UNKNOWN_ERROR', error_stage: 'unknown' }),
      '[local-runtime-v2] context compaction failed',
    );
  });

  it('classifies an aborted checkpoint without exposing the abort error', () => {
    const logger = { error: vi.fn() };

    logCompactionFailureBestEffort(logger, {
      context,
      attemptId: 'attempt-aborted',
      phase: 'iteration',
      thinkingLevel: 'off',
      checkpoint: {
        responseContentKinds: [],
        stopReason: 'aborted',
        outputTokens: 0,
      },
      error: new Error('private cancellation detail'),
    });

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        error_code: 'COMPACTION_ABORTED',
        error_stage: 'llm_checkpoint',
      }),
      '[local-runtime-v2] context compaction failed',
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private cancellation detail');
  });
});

describe('automatic ContextCompactor adapter', () => {
  it('returns a bounded skip when the Plugin Hook defers an admitted compaction', async () => {
    const beforeCompaction = vi.fn(async () => false);
    const compactBeforeLlm = vi.fn(async (_input: unknown, hooks?: ContextCompactionHooks) => {
      await hooks?.onStarted();
      throw new Error('compaction must not continue after defer');
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-plugin-defer',
      { beforeCompaction },
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_deferred_by_plugin_hook',
    });
    expect(beforeCompaction).toHaveBeenCalledOnce();
  });

  it('aborts before compaction when a Plugin Hook stops the turn', async () => {
    const failCommittedHistory = vi.fn(async () => undefined);
    const beforeCompaction = vi.fn(async () => ({
      abort: true as const,
      reason: 'context_compaction_stopped_by_plugin_hook',
    }));
    const compactBeforeLlm = vi.fn(async (_input: unknown, hooks?: ContextCompactionHooks) => {
      await hooks?.onStarted();
      throw new Error('compaction must not continue after a Hook stop');
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
      },
      context,
      'lease-plugin-stop',
      { beforeCompaction },
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'abort',
      reason: 'context_compaction_stopped_by_plugin_hook',
    });
    expect(failCommittedHistory).not.toHaveBeenCalled();
  });

  it('forwards detached history and every optional transport fact into a replacement', async () => {
    const signal = new AbortController().signal;
    const streamFn = vi.fn();
    const payloadTransform = vi.fn((payload: unknown) => payload);
    const auxiliaryPayloadTransform = vi.fn((payload: unknown) => payload);
    const tools: PiBeforeLlmCallHookInput['tools'] = [
      {
        name: 'search',
        description: 'Search',
        parameters: { type: 'object', properties: {} },
      },
    ];
    const compactBeforeLlm = vi.fn(async (_input: unknown, hooks?: ContextCompactionHooks) => {
      hooks?.onStarted();
      return {
        status: 'completed' as const,
        compactionId: 'automatic-1',
        strategyVersion: 'test-v1',
        method: 'llm_checkpoint' as const,
        summary: 'summary',
        replacementMessages: [{ role: 'user' as const, content: 'summary', timestamp: 2 }],
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBefore: 100,
        tokensAfter: 20,
        serializedBytesBefore: 400,
        serializedBytesAfter: 80,
        contextUsage: {
          contextWindowTokens: 4_096,
          usedTokens: 20.4,
          totalCountSource: 'LOCAL_ESTIMATE' as const,
          components: [
            { kind: 'SYSTEM_PROMPT' as const, tokens: 1.4 },
            { kind: 'MEMORY' as const, tokens: 1.4 },
            { kind: 'TOOLS' as const, tokens: 2.4 },
            { kind: 'SKILLS' as const, tokens: 1.4 },
            { kind: 'MESSAGES' as const, tokens: 13.4 },
            { kind: 'OTHER' as const, tokens: 0.4 },
          ],
        },
      };
    });
    const manualCompact = vi.fn(async (_input: ManualContextCompactionInput) => ({
      status: 'unchanged' as const,
      reason: 'nothing-to-compact' as const,
    }));
    const observe = vi.fn(async () => undefined);
    const dependencies = {
      automatic: { compactBeforeLlm },
      manual: { compactManual: manualCompact },
      lifecycle: {
        completeCommittedHistory: vi.fn(async () => undefined),
        failCommittedHistory: vi.fn(async () => undefined),
      },
      observer: { observe },
    };
    const hook = createAutomaticContextCompactionHook(dependencies, context, 'lease-automatic');

    const input = hookInput({
      apiKey: 'credential',
      headers: { authorization: 'runner-only' },
      streamFn,
      maxTokens: 512,
      cacheRetention: 'short',
      payloadTransform,
      auxiliaryPayloadTransform,
      systemPrompt: 'system prompt',
      tools,
      thinkingLevel: 'medium',
      signal,
    });
    const decision = await hook(input);
    expect(decision).toMatchObject({
      type: 'replaceMessages',
      metadata: {
        replacementId: 'automatic-1',
        compactionPhase: 'initial',
        contextUsage: expect.objectContaining({ usedTokens: 20.4 }),
      },
    });
    if (!decision || decision.type !== 'replaceMessages') {
      throw new Error('Expected replacement metadata.');
    }
    expect(Object.isFrozen(decision.metadata)).toBe(true);
    expect(Object.isFrozen(decision.metadata?.compactedMessages)).toBe(true);
    expect(Object.isFrozen(decision.metadata?.keptMessages)).toBe(true);
    expect(readCompactionLifecycleMetadata(decision.metadata)?.contextUsage).toEqual(
      expect.objectContaining({ usedTokens: 20.4 }),
    );
    expect(compactBeforeLlm).toHaveBeenCalledWith(
      {
        sessionId: context.sessionId,
        phase: 'initial',
        messages: input.messages,
        model: input.model,
        streamFn,
        apiKey: 'credential',
        headers: { authorization: 'runner-only' },
        maxTokens: 512,
        cacheRetention: 'short',
        payloadTransform: auxiliaryPayloadTransform,
        systemPrompt: 'system prompt',
        tools,
        thinkingLevel: 'medium',
        signal,
      },
      expect.objectContaining({ onStarted: expect.any(Function) }),
    );
    expect(manualCompact).not.toHaveBeenCalled();
    const captured = compactBeforeLlm.mock.calls[0]?.[0] as
      | { readonly messages: readonly object[] }
      | undefined;
    expect(Object.isFrozen(captured?.messages)).toBe(true);
    expect(Object.isFrozen(captured?.messages[0])).toBe(true);
    expect(observe).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ status: 'started', reason: 'automatic' }),
    );
  });
});

describe('automatic ContextCompactor after a Bunny hand-over', () => {
  it('fails a Bunny Turn whose compaction wait already used up its time', async () => {
    const compactBeforeLlm = vi.fn();
    const segmentTurn = {
      beforeLlm: vi.fn(async () => ({ kind: 'default', reason: 'wait_timeout', timeLimitMs: 0 })),
    } as unknown as SegmentCompactionTurn;
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-segment-spent',
      { segmentTurn },
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'abort',
      reason: SEGMENT_COMPACTION_TIMEOUT,
    });
    expect(compactBeforeLlm).not.toHaveBeenCalled();
  });

  it('fails a Bunny Turn when the default ladder runs past what is left of the wait', async () => {
    const compactBeforeLlm = vi.fn(
      (input: AutomaticContextCompactionInput) =>
        new Promise<never>((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {
            once: true,
          });
        }),
    );
    const segmentTurn = {
      beforeLlm: vi.fn(async () => ({ kind: 'default', reason: 'wait_timeout', timeLimitMs: 20 })),
    } as unknown as SegmentCompactionTurn;
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-segment-deadline',
      { segmentTurn },
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'abort',
      reason: SEGMENT_COMPACTION_TIMEOUT,
    });
    expect(compactBeforeLlm).toHaveBeenCalledOnce();
  });

  it('keeps failing open when a Bunny Turn is stopped during the default ladder', async () => {
    const controller = new AbortController();
    const compactBeforeLlm = vi.fn(async (input: AutomaticContextCompactionInput) => {
      controller.abort();
      throw input.signal?.reason ?? new Error('aborted');
    });
    const segmentTurn = {
      beforeLlm: vi.fn(async () => ({
        kind: 'default',
        reason: 'wait_timeout',
        timeLimitMs: 60_000,
      })),
    } as unknown as SegmentCompactionTurn;
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-segment-stop',
      { segmentTurn },
    );

    const decision = await hook(hookInput({ signal: controller.signal }));

    expect(decision).not.toEqual({ type: 'abort', reason: SEGMENT_COMPACTION_TIMEOUT });
  });
});

describe('Bunny compaction wait metric', () => {
  function waitHook(beforeLlm: SegmentCompactionTurn['beforeLlm']) {
    const histogram = vi.fn();
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm: vi.fn() },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        metricsClient: { counter: vi.fn(), histogram },
      },
      context,
      'lease-segment-wait',
      { segmentTurn: { beforeLlm } as unknown as SegmentCompactionTurn },
    );
    const waits = () =>
      histogram.mock.calls.filter(([name]) => name === 'bunny_turn_compaction_wait_ms');
    return { hook, waits };
  }

  it('measures a request held for a foreground compaction, by phase and what followed', async () => {
    const f = waitHook(async (_input, hooks) => {
      await hooks.onRebuildStarted();
      return { kind: 'default', reason: 'wait_timeout', timeLimitMs: 0 };
    });
    await f.hook(hookInput());
    await f.hook(hookInput({ phase: 'iteration' }));
    expect(f.waits()).toEqual([
      [
        'bunny_turn_compaction_wait_ms',
        expect.any(Number),
        { phase: 'initial', result: 'aborted' },
      ],
      [
        'bunny_turn_compaction_wait_ms',
        expect.any(Number),
        { phase: 'iteration', result: 'aborted' },
      ],
    ]);
  });

  it('does not count a request sent while the segment is rebuilt in the background', async () => {
    const f = waitHook(async () => ({ kind: 'continue' }));
    await expect(f.hook(hookInput())).resolves.toEqual({ type: 'continue' });
    expect(f.waits()).toEqual([]);
  });
});

describe('automatic ContextCompactor continuation', () => {
  it('returns continue for an unchanged result and keeps observation best-effort', async () => {
    const observe = vi.fn(async () => {
      throw new Error('live observer unavailable');
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async () => ({
            status: 'unchanged' as const,
            reason: 'nothing-to-compact' as const,
          })),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        observer: { observe },
      },
      context,
      'lease-automatic',
    );

    await expect(hook(hookInput())).resolves.toEqual({ type: 'continue' });
    expect(observe).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'unchanged', reason: 'nothing-to-compact' }),
    );
  });

  it('maps filter-only replacement without retaining message bodies in metadata', async () => {
    const lifecycle = {
      completeCommittedHistory: vi.fn(async () => undefined),
      failCommittedHistory: vi.fn(async () => undefined),
    };
    const inputMessages = [
      {
        role: 'user' as const,
        content: '<html>SENTINEL_HTML</html> base64-SENTINEL_BASE64',
        timestamp: 1,
      },
      {
        role: 'toolResult' as const,
        toolCallId: 'tool-sentinel',
        toolName: 'test-tool',
        content: [{ type: 'text' as const, text: 'SENTINEL_TOOL_RESULT' }],
        isError: false,
        timestamp: 2,
      },
    ];
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async (input) => ({
            status: 'replaced' as const,
            reason: 'internal-context-filter' as const,
            replacementId: 'filter-1',
            strategyVersion: 'filter-v1',
            replacementMessages: input.messages.slice(1),
            messagesBefore: input.messages.length,
            messagesAfter: input.messages.length - 1,
          })),
        },
        lifecycle,
      },
      context,
      'lease-automatic',
    );

    const decision = await hook(hookInput({ messages: inputMessages }));

    expect(decision).toMatchObject({
      type: 'replaceRequestMessages',
      reason: 'internal-context-filter',
    });
    if (!decision || decision.type !== 'replaceRequestMessages') {
      throw new Error('Expected filter-only replacement.');
    }
    expect(decision.messages).toEqual(inputMessages.slice(1));
    expect(decision.messages).not.toEqual(inputMessages);
    expect(Reflect.has(decision, 'metadata')).toBe(false);
    expect(lifecycle.completeCommittedHistory).not.toHaveBeenCalled();
    expect(lifecycle.failCommittedHistory).not.toHaveBeenCalled();
  });
});

describe('automatic ContextCompactor observer and failure isolation', () => {
  it('does not let a never-settling observer gate automatic compaction', async () => {
    const observe = vi.fn(() => new Promise<void>(() => undefined));
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async () => ({
            status: 'unchanged' as const,
            reason: 'nothing-to-compact' as const,
          })),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        observer: { observe },
      },
      context,
      'lease-automatic',
    );

    await expect(hook(hookInput())).resolves.toEqual({ type: 'continue' });
    expect(observe).toHaveBeenCalled();
  });

  it('isolates retained observer context from required automatic failure lifecycle', async () => {
    const root = new Error('summary transport failed');
    const mutableContext = { ...context };
    const failCommittedHistory = vi.fn(async () => undefined);
    const observed: AgentEventContext[] = [];
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async () => {
            throw root;
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
        observer: {
          observe: (fact) => {
            observed.push(fact.context);
            Reflect.set(fact.context, 'sessionId', 'observer-mutation');
            Reflect.set(fact.context, 'turnSequence', 99);
          },
        },
      },
      mutableContext,
      'lease-automatic',
    );
    Reflect.set(mutableContext, 'sessionId', 'caller-mutation');

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });
    expect(observed.every((entry) => Object.isFrozen(entry))).toBe(true);
    expect(failCommittedHistory).toHaveBeenCalledWith({
      context: expect.objectContaining({
        sessionId: context.sessionId,
        turnSequence: context.turnSequence,
      }),
      attemptId: expect.any(String),
      error: root,
    });
  });

  it('keeps a required failure lifecycle rejection isolated from the parent Turn', async () => {
    const root = new Error('summary transport failed');
    const lifecycle = new Error('failure fact failed');
    const failCommittedHistory = vi.fn(async () => {
      throw lifecycle;
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async () => {
            throw root;
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
      },
      context,
      'lease-automatic',
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failure_record_failed',
    });
    expect(failCommittedHistory).toHaveBeenCalledWith({
      context,
      attemptId: expect.any(String),
      error: root,
    });
  });

  it('does not project a compaction failure when the parent Turn aborts before start', async () => {
    const controller = new AbortController();
    controller.abort('user-stop');
    const root = new Error('Local context compaction was aborted.');
    const failCommittedHistory = vi.fn(async () => undefined);
    const observe = vi.fn(async () => undefined);
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async () => {
            throw root;
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
        observer: { observe },
      },
      context,
      'lease-automatic',
    );

    await expect(hook(hookInput({ signal: controller.signal }))).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_aborted_before_start',
    });
    expect(failCommittedHistory).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
  });

  it('projects a terminal abort when the parent Turn aborts after start', async () => {
    const controller = new AbortController();
    const root = new Error('Local context compaction was aborted.');
    const logger = { info: vi.fn(), error: vi.fn() };
    const failCommittedHistory = vi.fn(async () => undefined);
    const observe = vi.fn(async () => undefined);
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async (_input, hooks) => {
            hooks?.onStarted();
            controller.abort('user-stop');
            throw root;
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
        observer: { observe },
      },
      context,
      'lease-automatic',
      { logger },
    );

    await expect(hook(hookInput({ signal: controller.signal }))).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });
    expect(failCommittedHistory).toHaveBeenCalledWith({
      context,
      attemptId: expect.any(String),
      error: root,
    });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ error_code: 'COMPACTION_ABORTED', error_stage: 'llm_checkpoint' }),
      '[local-runtime-v2] context compaction failed',
    );
    expect(observe).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ status: 'started', reason: 'automatic' }),
    );
    expect(observe).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        status: 'aborted',
        reason: 'Local context compaction was aborted.',
        errorCode: 'COMPACTION_ABORTED',
      }),
    );
  });

});

describe('automatic ContextCompactor abort classification consistency', () => {
  it('classifies log and observation identically when the Turn aborts after checkpoint generation', async () => {
    const controller = new AbortController();
    const logger = { info: vi.fn(), error: vi.fn() };
    const observe = vi.fn(async () => undefined);
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async (_input, hooks) => {
            hooks?.onStarted();
            hooks?.onCheckpointGenerated?.({
              responseContentKinds: ['text'],
              stopReason: 'stop',
              outputTokens: 12,
            });
            controller.abort('user-stop');
            throw new Error('aborted while capturing subagents');
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        observer: { observe },
      },
      context,
      'lease-post-checkpoint-abort',
      { logger },
    );

    await expect(hook(hookInput({ signal: controller.signal }))).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        stop_reason: 'stop',
        error_code: 'COMPACTION_ABORTED',
        error_stage: 'llm_checkpoint',
      }),
      '[local-runtime-v2] context compaction failed',
    );
    expect(observe).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ status: 'aborted', errorCode: 'COMPACTION_ABORTED' }),
    );
  });
});

describe('automatic ContextCompactor attempt settlement', () => {
  it('isolates an undefined failure-lifecycle rejection from the parent Turn', async () => {
    const root = new Error('summary transport failed');
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async () => {
            throw root;
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(() => rejectWithoutError(undefined)),
        },
      },
      context,
      'lease-automatic',
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failure_record_failed',
    });
  });

  it('settles a malformed completed attempt with its pre-result lifecycle identity', async () => {
    let automaticInput: unknown;
    const failCommittedHistory = vi.fn<ContextCompactionLifecycle['failCommittedHistory']>(
      async () => undefined,
    );
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: {
          compactBeforeLlm: vi.fn(async (input) => {
            automaticInput = input;
            return {
              status: 'completed' as const,
              compactionId: 'malformed-automatic',
              strategyVersion: 'test-v1',
              method: 'llm_checkpoint' as const,
              summary: 'summary',
              replacementMessages: [{ role: 'bogus', content: 'bad', timestamp: 2 }],
              messagesBefore: 1,
              messagesAfter: 1,
              tokensBefore: 100,
              tokensAfter: 20,
              serializedBytesBefore: 400,
              serializedBytesAfter: 80,
            } as never;
          }),
        },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
      },
      context,
      'lease-automatic',
    );

    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });
    expect(Reflect.has(automaticInput as object, 'attemptId')).toBe(false);
    expect(failCommittedHistory).toHaveBeenCalledOnce();
    const attemptedId = failCommittedHistory.mock.calls[0]?.[0].attemptId;
    expect(attemptedId).toEqual(expect.any(String));
    expect(failCommittedHistory).toHaveBeenCalledWith({
      context,
      attemptId: attemptedId,
      error: expect.objectContaining({ name: 'CanonicalHistoryValidationError' }),
    });
  });
});

describe('ContextCompactor result identity', () => {
  it.each([
    ['expands', 1_081, 1_279],
    ['does not reduce', 1_081, 1_081],
  ])('accepts a completed result that %s the token count', (_label, tokensBefore, tokensAfter) => {
    expect(
      captureContextCompactionResult(
        {
          status: 'completed',
          compactionId: 'compaction-expanded',
          strategyVersion: 'test-v1',
          method: 'llm_checkpoint',
          summary: 'larger summary',
          replacementMessages: [],
          messagesBefore: 1,
          messagesAfter: 0,
          tokensBefore,
          tokensAfter,
          serializedBytesBefore: 4_000,
          serializedBytesAfter: 1_600,
        },
        1,
      ),
    ).toMatchObject({ status: 'completed', tokensBefore, tokensAfter });
  });

  it.each([
    [
      'unknown status',
      {
        status: 'unexpected',
        compactionId: 'compaction-1',
        strategyVersion: 'test-v1',
        summary: 'summary',
        replacementMessages: [],
        messagesBefore: 0,
        messagesAfter: 0,
        tokensBefore: 0,
        tokensAfter: 0,
      },
    ],
    [
      'mismatched input count',
      {
        status: 'completed',
        compactionId: 'compaction-1',
        strategyVersion: 'test-v1',
        summary: 'summary',
        replacementMessages: [],
        messagesBefore: 2,
        messagesAfter: 0,
        tokensBefore: 0,
        tokensAfter: 0,
      },
    ],
    [
      'mismatched replacement count',
      {
        status: 'completed',
        compactionId: 'compaction-1',
        strategyVersion: 'test-v1',
        summary: 'summary',
        replacementMessages: [],
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBefore: 0,
        tokensAfter: 0,
      },
    ],
  ])('rejects a %s result', (_label, result) => {
    expect(() => captureContextCompactionResult(result as never, 1)).toThrow(
      ContextCompactionResultValidationError,
    );
  });

  it('rejects malformed identity and only reads complete lifecycle metadata', () => {
    expect(() =>
      captureContextCompactionResult(
        {
          status: 'completed',
          compactionId: '',
          strategyVersion: 'test-v1',
          method: 'llm_checkpoint',
          summary: 'summary',
          replacementMessages: [],
          messagesBefore: 0,
          messagesAfter: 0,
          tokensBefore: 0,
          tokensAfter: 0,
          serializedBytesBefore: 0,
          serializedBytesAfter: 0,
        },
        0,
      ),
    ).toThrow(ContextCompactionResultValidationError);
    expect(readCompactionLifecycleMetadata(null)).toBeUndefined();
    expect(
      readCompactionLifecycleMetadata({
        replacementId: 'compaction-1',
        strategyVersion: 'test-v1',
        compactionPhase: 'manual',
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBefore: 100,
      }),
    ).toBeUndefined();
  });

  it.each([
    ['missing', undefined],
    ['unknown', 'recursive_reduce'],
    ['removed tool_archive', 'tool_archive'],
    ['removed tool_trim', 'tool_trim'],
  ])('rejects a completed result with a %s method', (_label, method) => {
    expect(() =>
      captureContextCompactionResult(
        {
          status: 'completed',
          compactionId: 'compaction-1',
          strategyVersion: 'test-v2',
          method,
          summary: 'checkpoint',
          replacementMessages: [],
          messagesBefore: 0,
          messagesAfter: 0,
          tokensBefore: 100,
          tokensAfter: 20,
          serializedBytesBefore: 400,
          serializedBytesAfter: 80,
        } as never,
        0,
      ),
    ).toThrow(ContextCompactionResultValidationError);
  });

  it('requires a checkpoint summary and validates serialized measurements', () => {
    const checkpoint = {
      status: 'completed' as const,
      compactionId: 'checkpoint-1',
      strategyVersion: 'test-v3',
      method: 'llm_checkpoint' as const,
      summary: 'checkpoint',
      replacementMessages: [],
      messagesBefore: 0,
      messagesAfter: 0,
      tokensBefore: 100,
      tokensAfter: 20,
      serializedBytesBefore: 400,
      serializedBytesAfter: 80,
    };
    expect(captureContextCompactionResult(checkpoint as never, 0)).toEqual(checkpoint);
    const { summary: _summary, ...withoutSummary } = checkpoint;
    expect(() => captureContextCompactionResult(withoutSummary as never, 0)).toThrow(
      ContextCompactionResultValidationError,
    );
    expect(() =>
      captureContextCompactionResult(
        { ...checkpoint, serializedBytesAfter: Number.NaN } as never,
        0,
      ),
    ).toThrow(ContextCompactionResultValidationError);
  });
});

const rawHistory = [{ role: 'user' as const, content: 'SENTINEL_RAW_H0', timestamp: 1 }];
const replacement = [{ role: 'user' as const, content: 'SENTINEL_REPLACEMENT_BODY', timestamp: 2 }];

function completed() {
  return {
    status: 'completed' as const,
    compactionId: 'llm_checkpoint-1',
    strategyVersion: 'context-compaction-v2',
    method: 'llm_checkpoint' as const,
    summary: 'checkpoint正文',
    replacementMessages: replacement,
    messagesBefore: 1,
    messagesAfter: 1,
    tokensBefore: 1_000,
    tokensAfter: 400,
    serializedBytesBefore: 4_000,
    serializedBytesAfter: 1_600,
  };
}

describe('bounded compaction replacement metadata', () => {
  it('maps an automatic checkpoint through Pi-compatible but body-free metadata', async () => {
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm: vi.fn(async () => completed() as never) },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-automatic',
    );

    const decision = await hook(hookInput({ messages: rawHistory }));

    expect(decision).toMatchObject({
      type: 'replaceMessages',
      metadata: {
        compactionMethod: 'llm_checkpoint',
        summary: '',
        compactedMessages: [],
        keptMessages: [],
        tokensBefore: 1_000,
        tokensAfter: 400,
        serializedBytesBefore: 4_000,
        serializedBytesAfter: 1_600,
      },
    });
    if (!decision || decision.type !== 'replaceMessages') {
      throw new Error('Expected a durable replacement.');
    }
    expect(JSON.stringify(decision.metadata)).not.toContain('SENTINEL_RAW_H0');
    expect(JSON.stringify(decision.metadata)).not.toContain('SENTINEL_REPLACEMENT_BODY');
    expect(JSON.stringify(decision.metadata)).not.toContain('checkpoint正文');
  });

  it('maps a manual checkpoint through the same bounded metadata contract', () => {
    const change = createManualCompactionChange(
      {
        lease: { sessionId: 'session-manual', turnId: 'turn-manual' },
      } as never,
      rawHistory,
      completed() as never,
      'attempt-manual',
    );

    expect(change.metadata).toMatchObject({
      compactionMethod: 'llm_checkpoint',
      summary: '',
      compactedMessages: [],
      keptMessages: [],
      serializedBytesBefore: 4_000,
      serializedBytesAfter: 1_600,
    });
    expect(JSON.stringify(change.metadata)).not.toContain('SENTINEL_RAW_H0');
    expect(JSON.stringify(change.metadata)).not.toContain('SENTINEL_REPLACEMENT_BODY');
    expect(JSON.stringify(change.metadata)).not.toContain('checkpoint正文');
  });

  it('reads only the bounded Host lifecycle fields', () => {
    const piMetadata = createCompactionReplaceMetadata(
      completed() as never,
      'iteration',
      'attempt-1',
    );

    expect(readCompactionLifecycleMetadata(piMetadata)).toEqual({
      attemptId: 'attempt-1',
      compactionId: 'llm_checkpoint-1',
      method: 'llm_checkpoint',
      strategyVersion: 'context-compaction-v2',
      phase: 'iteration',
      messagesBefore: 1,
      messagesAfter: 1,
      tokensBefore: 1_000,
      tokensAfter: 400,
      serializedBytesBefore: 4_000,
      serializedBytesAfter: 1_600,
    });
    expect(JSON.stringify(readCompactionLifecycleMetadata(piMetadata))).not.toContain(
      'checkpoint正文',
    );
  });

  it('carries an Hmid overflow recovery marker into durable lifecycle metadata', () => {
    const piMetadata = createCompactionReplaceMetadata(
      { ...completed(), hmidOverflowRecovered: true } as never,
      'iteration',
      'attempt-recovered',
    );

    expect(readCompactionLifecycleMetadata(piMetadata)).toMatchObject({
      attemptId: 'attempt-recovered',
      method: 'llm_checkpoint',
      hmidOverflowRecovered: true,
    });
    expect(JSON.stringify(piMetadata)).not.toContain('checkpoint正文');
  });
});

describe('bounded compaction current-user tail metadata', () => {
  it('reads an exact current-user tail source for a checkpoint', () => {
    const piMetadata = {
      ...createCompactionReplaceMetadata(completed() as never, 'initial', 'attempt-1'),
      messagesBefore: 2,
      messagesAfter: 3,
      currentUserSourceIndex: 1,
    };

    expect(readCompactionCommitMetadata(piMetadata)).toMatchObject({
      method: 'llm_checkpoint',
      currentUserSourceIndex: 1,
    });
    expect(
      readCompactionCommitMetadata({ ...piMetadata, currentUserSourceIndex: 2 }),
    ).toBeUndefined();
  });

  it('accepts exactly one extra hidden-mode slot before the current-user tail', () => {
    const metadata = {
      ...createCompactionReplaceMetadata(completed() as never, 'initial', 'attempt-side'),
      messagesBefore: 2,
      messagesAfter: 4,
      currentUserSourceIndex: 1,
    };
    expect(readCompactionCommitMetadata(metadata)).toMatchObject({
      method: 'llm_checkpoint',
      currentUserSourceIndex: 1,
    });
    expect(readCompactionCommitMetadata({ ...metadata, messagesAfter: 5 })).toBeUndefined();
  });

  it.each([
    ['without owned mode', 4],
    ['with owned mode', 5],
  ])('accepts an llm_checkpoint commit with two placed markers %s', (_label, messagesAfter) => {
    const metadata = {
      ...createCompactionReplaceMetadata(completed() as never, 'initial', 'attempt-2m'),
      messagesBefore: 2,
      messagesAfter,
      currentUserSourceIndex: 1,
      placedMarkerCount: 2,
    };

    expect(readCompactionCommitMetadata(metadata)).toMatchObject({
      method: 'llm_checkpoint',
      currentUserSourceIndex: 1,
      placedMarkerCount: 2,
    });
    expect(
      readCompactionCommitMetadata({ ...metadata, messagesAfter: messagesAfter + 2 }),
    ).toBeUndefined();
    expect(readCompactionCommitMetadata({ ...metadata, placedMarkerCount: 4 })).toBeUndefined();
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['non-numeric', '2'],
    ['unsafe', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects a %s placedMarkerCount', (_label, placedMarkerCount) => {
    const metadata = {
      ...createCompactionReplaceMetadata(completed() as never, 'initial', 'attempt-bad'),
      messagesBefore: 2,
      messagesAfter: 3,
      currentUserSourceIndex: 1,
      placedMarkerCount,
    };
    expect(readCompactionCommitMetadata(metadata)).toBeUndefined();
  });

  it('rejects placedMarkerCount without a current-user tail source', () => {
    const metadata = {
      ...createCompactionReplaceMetadata(completed() as never, 'initial', 'attempt-x'),
      placedMarkerCount: 1,
    };
    expect(readCompactionCommitMetadata(metadata)).toBeUndefined();
  });
});

describe('segment checkpoint commit metadata', () => {
  const header = { role: 'compactionSummary', summary: 'handoff', tokensBefore: 1, timestamp: 3 };
  const segmentResult = {
    status: 'completed' as const,
    compactionId: 'segment-1',
    strategyVersion: 'bunny-segment-v1',
    method: 'llm_segment_checkpoint' as const,
    summary: '',
    replacementMessages: [header, ...replacement, ...replacement],
    messagesBefore: 4,
    messagesAfter: 3,
    tokensBefore: 1_000,
    tokensAfter: 400,
    serializedBytesBefore: 4_000,
    serializedBytesAfter: 1_600,
    segment: {
      sourceIndexes: [null, 2, 3],
      coveredCount: 3,
      prefixDigest: `sha256:${'a'.repeat(64)}`,
      expectedSegmentId: null,
      background: true,
    },
  };

  it('round-trips the plan with -1 marking the new host header', () => {
    const metadata = createCompactionReplaceMetadata(
      segmentResult as never,
      'initial',
      'attempt-s',
    );
    expect(metadata).toMatchObject({ replacementSourceIndexes: [-1, 2, 3] });
    expect(readCompactionCommitMetadata(metadata)).toEqual({
      compactionId: 'segment-1',
      method: 'llm_segment_checkpoint',
      summary: '',
      segment: segmentResult.segment,
    });
    expect(readCompactionLifecycleMetadata(metadata)).toMatchObject({ background: true });
  });

  it('rebuilds the full plan after runner placement moved the current user behind a marker', () => {
    const placed = {
      ...createCompactionReplaceMetadata(segmentResult as never, 'initial', 'attempt-s'),
      // Runner placement: the current user (source 3) leaves the base indexes
      // and returns at the tail after one marker.
      replacementSourceIndexes: [-1, 2],
      messagesAfter: 4,
      currentUserSourceIndex: 3,
      placedMarkerCount: 1,
    };
    expect(readCompactionCommitMetadata(placed)).toMatchObject({
      segment: { sourceIndexes: [null, 2, null, 3] },
    });
    expect(
      readCompactionCommitMetadata({ ...placed, replacementSourceIndexes: [-1, 3] }),
    ).toBeUndefined();
    expect(readCompactionCommitMetadata({ ...placed, messagesAfter: 5 })).toBeUndefined();
  });

  it('rejects a plan whose first record is not a new header', () => {
    const metadata = createCompactionReplaceMetadata(
      segmentResult as never,
      'initial',
      'attempt-s',
    );
    expect(
      readCompactionCommitMetadata({ ...metadata, replacementSourceIndexes: [0, 2, 3] }),
    ).toBeUndefined();
  });
});

describe('bounded compaction lifecycle metadata guards', () => {
  it.each([
    ['missing method', { compactionMethod: undefined }],
    ['unknown method', { compactionMethod: 'recursive_reduce' }],
    ['removed tool_trim method', { compactionMethod: 'tool_trim' }],
    ['missing bytes', { serializedBytesAfter: undefined }],
    ['invalid bytes', { serializedBytesAfter: Number.POSITIVE_INFINITY }],
  ])('rejects lifecycle metadata with %s', (_label, override) => {
    expect(
      readCompactionLifecycleMetadata({
        compactionAttemptId: 'attempt-1',
        replacementId: 'compaction-1',
        strategyVersion: 'context-compaction-v2',
        compactionMethod: 'llm_checkpoint',
        compactionPhase: 'initial',
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBefore: 1_000,
        tokensAfter: 400,
        serializedBytesBefore: 4_000,
        serializedBytesAfter: 1_600,
        ...override,
      }),
    ).toBeUndefined();
  });
});

describe('automatic ContextCompactor recovery probe', () => {
  it('passes the recovery of a repeated request to the compactor', async () => {
    const probeBeforeLlm = vi.fn(() => ({ shouldStart: false }));
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { probeBeforeLlm, compactBeforeLlm: vi.fn() },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-recovery-probe',
    );
    const recovery = {
      reason: 'request_media',
      errorMessage: '413 request_too_large',
      requestMessages: [],
    };

    await hook(hookInput({ recovery }));

    expect(probeBeforeLlm).toHaveBeenCalledWith(expect.objectContaining({ recovery }));
  });
});

describe('automatic ContextCompactor non-plain message payload normalization', () => {
  it('detaches Error subclass instances inside toolResult.details before semantic snapshotting', async () => {
    class NonPlainSubError extends Error {
      readonly issues = [{ code: 'invalid_type', path: ['session_id'], message: 'Required' }];
    }
    const poisonedMessages = [
      { role: 'user' as const, content: 'list peer sessions', timestamp: 1 },
      {
        role: 'toolResult' as const,
        toolCallId: 'call-1',
        toolName: 'mcp_invoke',
        content: [{ type: 'text' as const, text: '{"ok":false}' }],
        details: {
          command: 'session list',
          unionErrors: [new NonPlainSubError('invalid union')],
        },
        isError: true,
        timestamp: 2,
      },
    ];
    let observedStarted = false;
    const compactBeforeLlm = vi.fn(async (input, hooks?: ContextCompactionHooks) => {
      hooks?.onStarted?.();
      observedStarted = true;
      const details = (input.messages[1] as { details?: { unionErrors?: unknown[] } }).details;
      expect(Object.getPrototypeOf(details?.unionErrors?.[0] ?? {})).toBe(Object.prototype);
      return { ...completed(), messagesBefore: poisonedMessages.length } as never;
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-non-plain',
    );

    const decision = await hook(hookInput({ messages: poisonedMessages as never }));

    expect(observedStarted).toBe(true);
    expect(compactBeforeLlm).toHaveBeenCalledTimes(1);
    expect(decision).toMatchObject({ type: 'replaceMessages' });
  });

  it('preserves fast-path object sharing on plain messages without JSON round-tripping', async () => {
    const plainMessages = [
      { role: 'user' as const, content: 'hello', timestamp: 1 },
      {
        role: 'toolResult' as const,
        toolCallId: 'call-plain',
        toolName: 'read',
        content: [{ type: 'text' as const, text: 'ok' }],
        details: { optionalField: undefined },
        timestamp: 2,
      },
    ];
    let seenDetails: Record<string, unknown> | undefined;
    const compactBeforeLlm = vi.fn(async (input, hooks?: ContextCompactionHooks) => {
      hooks?.onStarted?.();
      seenDetails = (input.messages[1] as { details?: Record<string, unknown> }).details;
      return { ...completed(), messagesBefore: plainMessages.length } as never;
    });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
      },
      context,
      'lease-plain-fastpath',
    );
    await hook(hookInput({ messages: plainMessages as never }));
    expect(seenDetails && Object.hasOwn(seenDetails, 'optionalField')).toBe(true);
  });
});

const COMPACTION_KEY = 'custom_provider:innerTest/compaction';

function binding() {
  return {
    model: { ...model(), id: 'compaction', provider: 'innerTest', contextWindow: 2_048 },
    streamFn: vi.fn() as never,
    thinkingLevel: 'medium' as const,
    maxTokens: 512,
    maxRequestBodyBytes: 1_000,
    apiKey: 'compaction-key',
    headers: { 'x-compaction': '1' },
    payloadTransform: vi.fn() as never,
    managedProvider: false,
  };
}

function source(
  overrides: {
    readonly mode?: 'off' | 'cache_expired' | 'always';
    readonly modelKey?: string;
    readonly runtimeModelKey?: string;
    readonly prepare?: ReturnType<typeof vi.fn>;
  } = {},
) {
  return {
    settings: () => ({
      mode: overrides.mode ?? 'always',
      ...(overrides.modelKey === undefined
        ? { modelKey: COMPACTION_KEY }
        : { modelKey: overrides.modelKey }),
      ...(overrides.runtimeModelKey === undefined
        ? {}
        : { runtimeModelKey: overrides.runtimeModelKey }),
      defaultCacheTtlMs: 3_600_000,
    }),
    prepare: overrides.prepare ?? vi.fn(async () => binding()),
  };
}

/** The dedicated-model suite's own completed compaction; the file's `completed` is elsewhere. */
function completedCompaction() {
  return {
    status: 'completed' as const,
    compactionId: 'dedicated-compaction',
    strategyVersion: 'test-v1',
    method: 'llm_checkpoint' as const,
    summary: 'summary',
    replacementMessages: [{ role: 'user' as const, content: 'summary', timestamp: 2 }],
    messagesBefore: 1,
    messagesAfter: 1,
    tokensBefore: 100,
    tokensAfter: 20,
    serializedBytesBefore: 400,
    serializedBytesAfter: 80,
  };
}

function hookWith(
  compactionModel: ReturnType<typeof source> | undefined,
  compactBeforeLlm: ReturnType<typeof vi.fn>,
  logger: { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> },
  requestShape: CheckpointRequestShape = 'shared_prefix',
) {
  return createAutomaticContextCompactionHook(
    {
      automatic: { compactBeforeLlm },
      lifecycle: {
        completeCommittedHistory: vi.fn(async () => undefined),
        failCommittedHistory: vi.fn(async () => undefined),
      },
      metricsClient: { counter: vi.fn(), histogram: vi.fn() },
      ...(compactionModel ? { compactionModel } : {}),
    },
    context,
    'lease-dedicated',
    { logger, checkpointRequestShape: requestShape },
  );
}

function failureEvents(logger: { error: ReturnType<typeof vi.fn> }) {
  return logger.error.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .filter((payload) => payload.event === 'context_compaction_failed');
}

describe('a dedicated model that cannot be resolved', () => {
  it('fails this compaction, without a request, when the model cannot be resolved', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const failCommittedHistory = vi.fn(
      async (_input: {
        readonly error: unknown;
        readonly attemptId: string;
        readonly failure?: unknown;
      }) => undefined,
    );
    const compactBeforeLlm = vi.fn(async (_input: AutomaticContextCompactionInput) =>
      completedCompaction(),
    );
    const compactionModel = source({ prepare: vi.fn(async () => undefined) });
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
        metricsClient: { counter: vi.fn(), histogram: vi.fn() },
        compactionModel,
      },
      context,
      'lease-dedicated',
      { logger, checkpointRequestShape: 'shared_prefix' },
    );

    // Automatic compaction fails open: the Turn continues with the history it had.
    await expect(hook(hookInput())).resolves.toEqual({
      type: 'skip',
      reason: 'context_compaction_failed',
    });

    expect(compactBeforeLlm).not.toHaveBeenCalled();
    const failure = failCommittedHistory.mock.calls[0]?.[0]?.error as
      | { code?: string; message?: string }
      | undefined;
    expect(failure?.code).toBe('COMPACTION_MODEL_UNAVAILABLE');
    // The message names the configured key so the user can change it in settings.
    expect(failure?.message).toContain(COMPACTION_KEY);
    expect(failureEvents(logger)).toEqual([
      expect.objectContaining({
        error_code: 'COMPACTION_MODEL_UNAVAILABLE',
        model: COMPACTION_KEY,
      }),
    ]);
    // The failure card names the model the user has to change in settings.
    expect(failCommittedHistory.mock.calls[0]?.[0]?.failure).toEqual({
      reason: 'model_unavailable',
      model: COMPACTION_KEY,
    });
  });

  it('records the failure under the dedicated role, not the conversation one', async () => {
    const observe = vi.fn(async () => undefined);
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm: vi.fn(async () => completedCompaction()) },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        observer: { observe },
        compactionModel: source({ prepare: vi.fn(async () => undefined) }),
      },
      context,
      'lease-dedicated',
      { logger: { info: vi.fn(), error: vi.fn() }, checkpointRequestShape: 'shared_prefix' },
    );

    await expect(hook(hookInput())).resolves.toMatchObject({ type: 'skip' });

    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', modelRole: 'dedicated' }),
    );
  });
});

describe('the failure a compaction card explains', () => {
  function failingHook(error: unknown) {
    const failCommittedHistory = vi.fn(
      async (_input: { readonly attemptId: string; readonly failure?: unknown }) => undefined,
    );
    const compactBeforeLlm = vi.fn(
      async (_input: AutomaticContextCompactionInput, hooks: ContextCompactionHooks) => {
        await hooks.onStarted();
        throw error;
      },
    );
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory,
        },
        metricsClient: { counter: vi.fn(), histogram: vi.fn() },
      },
      context,
      'lease-failure-reason',
      { logger: { info: vi.fn(), error: vi.fn() }, checkpointRequestShape: 'shared_prefix' },
    );
    return { hook, failCommittedHistory };
  }

  it('names the conversation model when its request failed or wrote no checkpoint', async () => {
    for (const code of ['CHECKPOINT_PROVIDER_FAILED', 'INVALID_CHECKPOINT'] as const) {
      const { hook, failCommittedHistory } = failingHook(
        new ContextCompactionError(code, 'llm_checkpoint', 'checkpoint failed'),
      );

      await expect(hook(hookInput())).resolves.toMatchObject({ type: 'skip' });

      expect(failCommittedHistory.mock.calls[0]?.[0]).toMatchObject({
        failure: { reason: 'model_error', model: 'test/model' },
      });
    }
  });

  it('leaves a failure no model caused without a reason', async () => {
    const others = [
      ['INVALID_HISTORY', 'history'],
      ['COMPACTION_INPUT_TOO_LARGE', 'llm_checkpoint'],
      ['POST_ADMISSION_FAILED', 'post_admission'],
    ] as const;
    for (const [code, stage] of others) {
      const { hook, failCommittedHistory } = failingHook(
        new ContextCompactionError(code, stage, 'not a model failure'),
      );

      await expect(hook(hookInput())).resolves.toMatchObject({ type: 'skip' });

      expect(failCommittedHistory.mock.calls[0]?.[0]).not.toHaveProperty('failure');
    }
  });
});

describe('dedicated compaction model', () => {
  it('runs the checkpoint on the dedicated model, in the resolved shape, with its own call', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const compactBeforeLlm = vi.fn(async (_input: AutomaticContextCompactionInput) =>
      completedCompaction(),
    );
    const compactionModel = source();
    const hook = hookWith(compactionModel, compactBeforeLlm, logger);

    await expect(hook(hookInput())).resolves.toMatchObject({ type: 'replaceMessages' });

    expect(compactionModel.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ modelKey: COMPACTION_KEY, sessionId: context.sessionId }),
    );
    const input = compactBeforeLlm.mock.calls[0]?.[0] as AutomaticContextCompactionInput;
    // A dedicated model follows the same shared-prefix switch the Turn's model does.
    expect(input.checkpointRequestShape).toBe('shared_prefix');
    expect(input.checkpointModel?.model.id).toBe('compaction');
    expect(input.checkpointModel?.maxTokens).toBe(512);
    expect(input.checkpointModel?.maxSerializedInputBytes).toBe(1_000);
    expect(input.thinkingLevel).toBe('medium');
    expect(input.apiKey).toBe('compaction-key');
    expect(input.headers).toEqual({ 'x-compaction': '1' });
    // The trigger, the measurement and the admission stay on the conversation model.
    expect(input.model.id).toBe('model');
    const selected = logger.info.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((payload) => payload.event === 'context_compaction_model_selected');
    expect(selected).toMatchObject({
      use: 'dedicated',
      reason: 'always',
      turn_model: 'test/model',
      compaction_model: COMPACTION_KEY,
      request_shape: 'shared_prefix',
      ttl_source: 'default',
    });
  });

  it('isolates the dedicated checkpoint when the Turn resolved the isolated shape', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const compactBeforeLlm = vi.fn(async (_input: AutomaticContextCompactionInput) =>
      completedCompaction(),
    );

    await expect(
      hookWith(source(), compactBeforeLlm, logger, 'isolated')(hookInput()),
    ).resolves.toMatchObject({ type: 'replaceMessages' });

    const input = compactBeforeLlm.mock.calls[0]?.[0] as AutomaticContextCompactionInput;
    expect(input.checkpointModel?.model.id).toBe('compaction');
    // Absent is the isolated shape, exactly the request an install without a dedicated model sends.
    expect(input.checkpointRequestShape).toBeUndefined();
    const selected = logger.info.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((payload) => payload.event === 'context_compaction_model_selected');
    expect(selected).toMatchObject({
      use: 'dedicated',
      reason: 'always',
      request_shape: 'isolated',
    });
  });

  it('treats a throwing prepare as the same unavailable failure', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const compactBeforeLlm = vi.fn(async (_input: AutomaticContextCompactionInput) =>
      completedCompaction(),
    );
    const compactionModel = source({
      prepare: vi.fn(async () => {
        throw new Error('provider is not configured');
      }),
    });

    await expect(
      hookWith(compactionModel, compactBeforeLlm, logger)(hookInput()),
    ).resolves.toMatchObject({ type: 'skip' });

    expect(compactBeforeLlm).not.toHaveBeenCalled();
    expect(failureEvents(logger)).toEqual([
      expect.objectContaining({ error_code: 'COMPACTION_MODEL_UNAVAILABLE' }),
    ]);
  });

  it('fails the compaction once, without a second attempt, when the dedicated request fails', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const failure = new ContextCompactionError(
      'INVALID_CHECKPOINT',
      'llm_checkpoint',
      'checkpoint rejected',
    );
    const compactBeforeLlm = vi.fn(
      async (input: AutomaticContextCompactionInput, hooks: ContextCompactionHooks) => {
        await hooks.onStarted();
        // The dedicated request reached the wire and the provider rejected the checkpoint.
        expect(input.checkpointModel).toBeDefined();
        hooks.onCheckpointAttemptSettled?.({
          candidate: 'h0',
          attemptNumber: 1,
          outcome: 'failed',
          durationMs: 1,
        });
        throw failure;
      },
    );

    await expect(hookWith(source(), compactBeforeLlm, logger)(hookInput())).resolves.toMatchObject({
      type: 'skip',
    });

    // One attempt: the conversation model never takes this compaction over.
    expect(compactBeforeLlm).toHaveBeenCalledOnce();
    expect(failureEvents(logger)).toEqual([
      expect.objectContaining({ error_code: 'INVALID_CHECKPOINT' }),
    ]);
  });

  it('never sends a second request after the user stopped the Turn', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const controller = new AbortController();
    const compactBeforeLlm = vi.fn(async () => {
      controller.abort();
      throw new Error('aborted');
    });

    await expect(
      hookWith(source(), compactBeforeLlm, logger)(hookInput({ signal: controller.signal })),
    ).resolves.toMatchObject({ type: 'skip' });

    expect(compactBeforeLlm).toHaveBeenCalledOnce();
  });

  it('adds no selection log or metric while the mode is off', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const compactBeforeLlm = vi.fn(async (_input: AutomaticContextCompactionInput) =>
      completedCompaction(),
    );
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        metricsClient: { counter, histogram: vi.fn() },
        compactionModel: source({ mode: 'off' }),
      },
      context,
      'lease-off',
      { logger, checkpointRequestShape: 'shared_prefix' },
    );

    await expect(hook(hookInput())).resolves.toMatchObject({ type: 'replaceMessages' });

    expect(
      logger.info.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .some((payload) => String(payload.event).startsWith('context_compaction_model_')),
    ).toBe(false);
    expect(counter.mock.calls.some((call) => call[0] === 'compact_model_selection_total')).toBe(
      false,
    );
    const input = compactBeforeLlm.mock.calls[0]?.[0] as AutomaticContextCompactionInput;
    expect(input.checkpointRequestShape).toBe('shared_prefix');
  });

  it('keeps the conversation model while the cache is warm and swaps once it expires', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const source_ = source({ mode: 'cache_expired' });
    const now = Date.now();
    const messages = (lastAnswerAtMs: number): PiBeforeLlmCallHookInput['messages'] => [
      { role: 'user', content: 'question', timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'answer' }],
        api: model().api,
        provider: model().provider,
        model: model().id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: lastAnswerAtMs,
      },
    ];

    const warm = vi.fn(async (_input: AutomaticContextCompactionInput) => completedCompaction());
    await hookWith(source_, warm, logger)(hookInput({ messages: messages(now - 1_000) }));
    expect(
      (warm.mock.calls[0]?.[0] as AutomaticContextCompactionInput).checkpointModel,
    ).toBeUndefined();

    // The route has no measured lifetime, so the configured one (1 h) decides.
    const cold = vi.fn(async (_input: AutomaticContextCompactionInput) => completedCompaction());
    await hookWith(source_, cold, logger)(hookInput({ messages: messages(now - 2 * 3_600_000) }));
    expect(
      (cold.mock.calls[0]?.[0] as AutomaticContextCompactionInput).checkpointModel,
    ).toBeDefined();

    const selected = logger.info.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((payload) => payload.event === 'context_compaction_model_selected');
    expect(selected.map((payload) => payload.reason)).toEqual(['cache_warm', 'cache_expired']);
    expect(selected[0]).toMatchObject({ use: 'turn', ttl_source: 'default', ttl_ms: 3_600_000 });
    expect(selected[1]).toMatchObject({ use: 'dedicated' });
  });
});

describe('dedicated compaction model request facts', () => {
  it('labels a shared-prefix fallback with the protocol of the dedicated model', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const compactBeforeLlm = vi.fn(
      async (_input: AutomaticContextCompactionInput, hooks?: ContextCompactionHooks) => {
        await hooks?.onStarted();
        hooks?.onCheckpointSharedPrefixFallback?.('tool_call');
        return completedCompaction();
      },
    );
    const hook = createAutomaticContextCompactionHook(
      {
        automatic: { compactBeforeLlm },
        lifecycle: {
          completeCommittedHistory: vi.fn(async () => undefined),
          failCommittedHistory: vi.fn(async () => undefined),
        },
        metricsClient: { counter, histogram: vi.fn() },
        compactionModel: source({
          prepare: vi.fn(async () => ({
            ...binding(),
            model: { ...binding().model, api: 'openai-responses' },
          })),
        }),
      },
      context,
      'lease-dedicated',
      { logger, checkpointRequestShape: 'shared_prefix' },
    );

    await expect(hook(hookInput())).resolves.toMatchObject({ type: 'replaceMessages' });

    // The conversation model speaks openai-completions; the fallback names the request's own.
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'context_compaction_checkpoint_shared_prefix_fallback',
        api: 'openai-responses',
        fallback_reason: 'tool_call',
      }),
      expect.any(String),
    );
    expect(counter).toHaveBeenCalledWith('compact_checkpoint_shared_prefix_fallback_total', 1, {
      api: 'openai-responses',
      reason: 'tool_call',
    });
  });

  it('keeps the conversation maxTokens while the checkpoint carries the dedicated one', async () => {
    const compactBeforeLlm = vi.fn(async (_input: AutomaticContextCompactionInput) =>
      completedCompaction(),
    );

    await expect(
      hookWith(source(), compactBeforeLlm, { info: vi.fn(), error: vi.fn() })(
        hookInput({ maxTokens: 12_288 }),
      ),
    ).resolves.toMatchObject({ type: 'replaceMessages' });

    const input = compactBeforeLlm.mock.calls[0]?.[0] as AutomaticContextCompactionInput;
    expect(input.maxTokens).toBe(12_288);
    expect(input.checkpointModel?.maxTokens).toBe(512);
  });
});
/**
 * A dedicated model must never widen what one compaction does: a hook that deferred or stopped
 * it, a failure before admission, and a Bunny hand-over all keep exactly the behaviour an
 * install without a dedicated model has. Everything after admission is the dedicated model's
 * own failure, and the conversation model retries it once.
 */
interface AdmissionHookInput {
  readonly compactionModel: ReturnType<typeof source> | undefined;
  readonly compactBeforeLlm: ReturnType<typeof vi.fn>;
  readonly logger: { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  readonly counter: ReturnType<typeof vi.fn>;
  readonly beforeCompaction: ReturnType<typeof vi.fn>;
  readonly barrier: ReturnType<typeof createSessionHistoryCompactionBarrier>;
  readonly segmentTurn?: SegmentCompactionTurn;
}

function admissionHook(input: AdmissionHookInput) {
  return createAutomaticContextCompactionHook(
    {
      automatic: { compactBeforeLlm: input.compactBeforeLlm },
      lifecycle: {
        completeCommittedHistory: vi.fn(async () => undefined),
        failCommittedHistory: vi.fn(async () => undefined),
      },
      metricsClient: { counter: input.counter, histogram: vi.fn() },
      barrier: input.barrier,
      ...(input.compactionModel ? { compactionModel: input.compactionModel } : {}),
    },
    context,
    'lease-admission',
    {
      logger: input.logger,
      checkpointRequestShape: 'shared_prefix',
      beforeCompaction: input.beforeCompaction,
      ...(input.segmentTurn ? { segmentTurn: input.segmentTurn } : {}),
    },
  );
}

/** A compactor that admits through the hook, exactly as the production one does. */
function admittingCompactor(): ReturnType<typeof vi.fn> {
  return vi.fn(async (_input: AutomaticContextCompactionInput, hooks: ContextCompactionHooks) => {
    await hooks.onStarted();
    return completedCompaction();
  });
}

function selectionCounters(counter: ReturnType<typeof vi.fn>): Record<string, unknown>[] {
  return counter.mock.calls
    .filter((call) => call[0] === 'compact_model_selection_total')
    .map((call) => call[2] as Record<string, unknown>);
}

describe('dedicated compaction model admission', () => {
  it('defers once, like an install without a dedicated model, when a PreCompact hook defers', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const barrier = createSessionHistoryCompactionBarrier();
    const begin = vi.spyOn(barrier, 'begin');
    const beforeCompaction = vi.fn(async () => false);
    const compactBeforeLlm = admittingCompactor();

    const decision = await admissionHook({
      compactionModel: source(),
      compactBeforeLlm,
      logger,
      counter,
      beforeCompaction,
      barrier,
    })(hookInput());

    const baseline = await admissionHook({
      compactionModel: source({ mode: 'off' }),
      compactBeforeLlm: admittingCompactor(),
      logger: { info: vi.fn(), error: vi.fn() },
      counter: vi.fn(),
      beforeCompaction: vi.fn(async () => false),
      barrier: createSessionHistoryCompactionBarrier(),
    })(hookInput());

    expect(decision).toEqual({
      type: 'skip',
      reason: 'context_compaction_deferred_by_plugin_hook',
    });
    expect(decision).toEqual(baseline);
    expect(compactBeforeLlm).toHaveBeenCalledOnce();
    expect(beforeCompaction).toHaveBeenCalledOnce();
    expect(begin).toHaveBeenCalledOnce();
    // The deferral is the user's own decision, so no compaction ran on any model.
    expect(failureEvents(logger)).toEqual([]);
  });

  it('aborts once, without a retry, when a PreCompact hook stops the compaction', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const barrier = createSessionHistoryCompactionBarrier();
    const begin = vi.spyOn(barrier, 'begin');
    const beforeCompaction = vi.fn(async () => ({ abort: true as const, reason: 'hook stop' }));
    const compactBeforeLlm = admittingCompactor();

    const decision = await admissionHook({
      compactionModel: source(),
      compactBeforeLlm,
      logger,
      counter,
      beforeCompaction,
      barrier,
    })(hookInput());

    expect(decision).toEqual({ type: 'abort', reason: 'hook stop' });
    expect(compactBeforeLlm).toHaveBeenCalledOnce();
    expect(beforeCompaction).toHaveBeenCalledOnce();
    expect(begin).toHaveBeenCalledOnce();
    expect(failureEvents(logger)).toEqual([]);
  });

  it('fails the compaction when the dedicated window cannot hold the checkpoint', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    // The dedicated model's effective window is too small even at the smallest candidate, so
    // the failure arrives before any request could be sent.
    const tooLarge = new ContextCompactionError(
      'COMPACTION_INPUT_TOO_LARGE',
      'llm_checkpoint',
      'Context is too large for bounded checkpoint generation.',
    );
    const compactBeforeLlm = vi.fn(
      async (input: AutomaticContextCompactionInput, hooks: ContextCompactionHooks) => {
        await hooks.onStarted();
        if (input.checkpointModel) throw tooLarge;
        return completedCompaction();
      },
    );
    const beforeCompaction = vi.fn(async () => true);
    const barrier = createSessionHistoryCompactionBarrier();
    const begin = vi.spyOn(barrier, 'begin');

    const decision = await admissionHook({
      compactionModel: source(),
      compactBeforeLlm,
      logger,
      counter,
      beforeCompaction,
      barrier,
    })(hookInput());

    // Automatic compaction fails open; the conversation model never takes this one over.
    expect(decision).toMatchObject({ type: 'skip' });
    expect(compactBeforeLlm).toHaveBeenCalledOnce();
    expect(
      (compactBeforeLlm.mock.calls[0]?.[0] as AutomaticContextCompactionInput).checkpointModel,
    ).toBeDefined();
    expect(beforeCompaction).toHaveBeenCalledOnce();
    expect(begin).toHaveBeenCalledOnce();
    expect(failureEvents(logger)).toEqual([
      expect.objectContaining({ error_code: 'COMPACTION_INPUT_TOO_LARGE' }),
    ]);
  });

  it('fails a dedicated attempt that failed before admission, without a second attempt', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const compactBeforeLlm = vi.fn(async () => {
      throw new Error('checkpoint input is not valid');
    });

    const decision = await admissionHook({
      compactionModel: source(),
      compactBeforeLlm,
      logger,
      counter,
      beforeCompaction: vi.fn(async () => true),
      barrier: createSessionHistoryCompactionBarrier(),
    })(hookInput());

    expect(decision).toMatchObject({ type: 'skip' });
    expect(compactBeforeLlm).toHaveBeenCalledOnce();
    expect(failureEvents(logger)).toHaveLength(1);
  });
});

describe('dedicated compaction model windows and records', () => {
  it('keeps a Bunny segment Turn on the conversation model', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const counter = vi.fn();
    const compactBeforeLlm = admittingCompactor();
    const segmentTurn = {
      beforeLlm: vi.fn(async () => ({ kind: 'default', reason: 'rebuild_failed' })),
    } as unknown as SegmentCompactionTurn;

    await admissionHook({
      compactionModel: source(),
      compactBeforeLlm,
      logger,
      counter,
      beforeCompaction: vi.fn(async () => true),
      barrier: createSessionHistoryCompactionBarrier(),
      segmentTurn,
    })(hookInput());

    const input = compactBeforeLlm.mock.calls[0]?.[0] as AutomaticContextCompactionInput;
    expect(input.checkpointModel).toBeUndefined();
    expect(input.checkpointRequestShape).toBe('shared_prefix');
    expect(
      logger.info.mock.calls.some((call) =>
        String((call[0] as Record<string, unknown>).event).startsWith('context_compaction_model_'),
      ),
    ).toBe(false);
    expect(selectionCounters(counter)).toEqual([]);
  });

  it('gives the checkpoint the smaller of the two context windows', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };

    const wider = vi.fn(async (_input: AutomaticContextCompactionInput) => completedCompaction());
    await hookWith(
      source({
        prepare: vi.fn(async () => ({
          ...binding(),
          model: { ...binding().model, contextWindow: 8_192 },
        })),
      }),
      wider,
      logger,
    )(hookInput());
    // The conversation model's 4 096 window is the smaller one.
    expect(
      (wider.mock.calls[0]?.[0] as AutomaticContextCompactionInput).checkpointModel?.model
        .contextWindow,
    ).toBe(4_096);

    const narrower = vi.fn(async (_input: AutomaticContextCompactionInput) =>
      completedCompaction(),
    );
    await hookWith(source(), narrower, logger)(hookInput());
    // `binding()` is 2 048, which is smaller than the conversation model's window.
    expect(
      (narrower.mock.calls[0]?.[0] as AutomaticContextCompactionInput).checkpointModel?.model
        .contextWindow,
    ).toBe(2_048);
  });

  it('treats a warm cache written by another model as cold', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const now = Date.now();
    const messages: PiBeforeLlmCallHookInput['messages'] = [
      { role: 'user', content: 'question', timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'answer' }],
        api: model().api,
        provider: 'other-provider',
        model: 'other-model',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        // Recent enough that the route's own lifetime would still call the cache warm.
        timestamp: now - 1_000,
      },
    ];
    const compactBeforeLlm = vi.fn(async (_input: AutomaticContextCompactionInput) =>
      completedCompaction(),
    );

    await hookWith(
      source({ mode: 'cache_expired' }),
      compactBeforeLlm,
      logger,
    )(hookInput({ messages }));

    expect(
      (compactBeforeLlm.mock.calls[0]?.[0] as AutomaticContextCompactionInput).checkpointModel,
    ).toBeDefined();
    const selected = logger.info.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((payload) => payload.event === 'context_compaction_model_selected');
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({ use: 'dedicated', reason: 'model_changed' });
  });

  it('counts the decision when it is made, whatever the attempt then does', async () => {
    // The resolved case: the dedicated model ran the checkpoint.
    const resolvedCounter = vi.fn();
    await admissionHook({
      compactionModel: source(),
      compactBeforeLlm: admittingCompactor(),
      logger: { info: vi.fn(), error: vi.fn() },
      counter: resolvedCounter,
      beforeCompaction: vi.fn(async () => true),
      barrier: createSessionHistoryCompactionBarrier(),
    })(hookInput());
    expect(selectionCounters(resolvedCounter)).toEqual([{ use: 'dedicated', reason: 'always' }]);

    // The unavailable case: the decision still counts; the compaction then fails on its own.
    const unavailableCounter = vi.fn();
    await admissionHook({
      compactionModel: source({ prepare: vi.fn(async () => undefined) }),
      compactBeforeLlm: admittingCompactor(),
      logger: { info: vi.fn(), error: vi.fn() },
      counter: unavailableCounter,
      beforeCompaction: vi.fn(async () => true),
      barrier: createSessionHistoryCompactionBarrier(),
    })(hookInput());
    expect(selectionCounters(unavailableCounter)).toEqual([{ use: 'dedicated', reason: 'always' }]);

    // The failed-request case: the decision counted, and the failure is the compaction's own.
    const failedCounter = vi.fn();
    const failedLogger = { info: vi.fn(), error: vi.fn() };
    await admissionHook({
      compactionModel: source(),
      compactBeforeLlm: vi.fn(
        async (_input: AutomaticContextCompactionInput, hooks: ContextCompactionHooks) => {
          await hooks.onStarted();
          hooks.onCheckpointAttemptSettled?.({
            candidate: 'h0',
            attemptNumber: 1,
            outcome: 'failed',
            durationMs: 1,
          });
          throw new Error('provider is down');
        },
      ),
      logger: failedLogger,
      counter: failedCounter,
      beforeCompaction: vi.fn(async () => true),
      barrier: createSessionHistoryCompactionBarrier(),
    })(hookInput());
    expect(selectionCounters(failedCounter)).toEqual([{ use: 'dedicated', reason: 'always' }]);
    expect(failureEvents(failedLogger)).toHaveLength(1);
  });
});

describe('dedicated compaction model post-attempt failure attribution', () => {
  it('keeps the configured dedicated model key when failing at post-admission or after compactBeforeLlm returns', async () => {
    const configuredKey = 'custom_provider:oauth-demo/m1';
    const runtimeKey = 'oauth-demo/m1';
    const oauthModel = source({
      modelKey: configuredKey,
      runtimeModelKey: runtimeKey,
      prepare: vi.fn(async () => ({
        ...binding(),
        model: { ...model(), id: 'm1', provider: 'oauth-demo', contextWindow: 2_048 },
      })),
    });

    const postAdmissionLogger = { info: vi.fn(), error: vi.fn() };
    await expect(
      hookWith(
        oauthModel,
        vi.fn(async (_input: AutomaticContextCompactionInput, hooks: ContextCompactionHooks) => {
          await hooks.onStarted();
          throw new ContextCompactionError(
            'POST_ADMISSION_FAILED',
            'post_admission',
            'Generated checkpoint does not fit the next Provider request.',
          );
        }),
        postAdmissionLogger,
      )(hookInput()),
    ).resolves.toMatchObject({ type: 'skip' });
    expect(failureEvents(postAdmissionLogger)).toEqual([
      expect.objectContaining({
        error_code: 'POST_ADMISSION_FAILED',
        model: configuredKey,
      }),
    ]);

    const postReturnLogger = { info: vi.fn(), error: vi.fn() };
    let throwOnNextPhaseRead = false;
    const baseInput = hookInput();
    const failingAfterReturnInput = new Proxy(baseInput, {
      get(target, property, receiver) {
        if (property === 'phase' && throwOnNextPhaseRead) {
          throwOnNextPhaseRead = false;
          throw new Error('history commit preparation failed');
        }
        return Reflect.get(target, property, receiver);
      },
    });
    await expect(
      hookWith(
        oauthModel,
        vi.fn(async (_input: AutomaticContextCompactionInput, hooks: ContextCompactionHooks) => {
          await hooks.onStarted();
          const result = completedCompaction();
          throwOnNextPhaseRead = true;
          return result;
        }),
        postReturnLogger,
      )(failingAfterReturnInput),
    ).resolves.toMatchObject({ type: 'skip' });
    expect(failureEvents(postReturnLogger)).toEqual([
      expect.objectContaining({
        model: configuredKey,
      }),
    ]);
  });
});
