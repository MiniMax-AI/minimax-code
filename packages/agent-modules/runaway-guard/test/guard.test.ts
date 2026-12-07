import { describe, expect, it } from 'vitest';
import {
  createProductionRunawayGuardToolPolicies,
  createRunawayGuard,
  replayRunawayGuardTrajectory,
  type RunawayGuardObservation,
  type RunawayGuardReplayStep,
  type RunawayGuardRunIdentity,
  type RunawayGuardToolPolicy,
} from '../src/index.js';

const ctx: RunawayGuardRunIdentity = {
  sessionId: 'session-a',
  turnId: 'turn-a',
  agentName: 'mavis',
};

function step(index: number, kind: 'action' | 'error' | 'progress' = 'action'): RunawayGuardReplayStep {
  const toolCallId = `call-${index}`;
  return {
    message: {
      role: 'assistant',
      content: [{
        type: 'toolCall',
        id: toolCallId,
        name: 'write',
        arguments: { attempt: kind === 'progress' ? index : 'same' },
      }],
      api: 'openai-completions',
      provider: 'test',
      model: 'test',
      stopReason: 'toolUse',
      timestamp: 0,
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
    toolResults: [{
      role: 'toolResult',
      toolCallId,
      toolName: 'write',
      content: [{ type: 'text', text: `result-${index}` }],
      isError: kind === 'error',
      ...(kind === 'error' ? { details: { errorCode: 'EACCES' } } : {}),
      timestamp: 0,
    }],
    ...(kind === 'progress' ? {
      verifiedProgress: [{
        toolCallId,
        loopKey: ['target.txt'],
        progressKey: 'same-content',
        artifactChanged: false,
      }],
    } : {}),
  };
}

interface TaskOutputCall {
  readonly id: string;
  readonly taskId: string;
  readonly status?: string;
  readonly nextOffset?: unknown;
  readonly resultTaskId?: string;
  readonly trusted?: boolean;
  readonly source?: 'builtin' | 'captured-compatibility';
  readonly isError?: boolean;
  readonly omitResult?: boolean;
  readonly omitDetails?: boolean;
}

function taskOutputStep(
  calls: readonly TaskOutputCall[],
  options: {
    readonly blockedToolCallIds?: readonly string[];
    readonly reverseResults?: boolean;
    readonly verifiedProgressCallIds?: readonly string[];
    readonly otherCalls?: readonly { readonly id: string; readonly name: string; readonly arguments?: unknown }[];
  } = {},
): RunawayGuardReplayStep {
  const results = calls.flatMap((call) => {
    if (call.omitResult) return [];
    return [{
      role: 'toolResult' as const,
      toolCallId: call.id,
      toolName: 'task_output',
      content: [],
      isError: call.isError ?? false,
      ...(call.omitDetails
        ? {}
        : {
            details: {
              task_id: call.resultTaskId ?? call.taskId,
              status: call.status ?? 'running',
              next_offset: call.nextOffset ?? 0,
            },
          }),
      timestamp: 0,
    }];
  });
  return {
    message: {
      role: 'assistant',
      content: [
        ...calls.map((call) => ({
          type: 'toolCall' as const,
          id: call.id,
          name: 'task_output',
          arguments: { task_id: call.taskId },
        })),
        ...(options.otherCalls ?? []).map((call) => ({
          type: 'toolCall' as const,
          id: call.id,
          name: call.name,
          arguments: call.arguments ?? {},
        })),
      ],
      api: 'openai-completions',
      provider: 'test',
      model: 'test',
      stopReason: 'toolUse',
      timestamp: 0,
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as never,
    toolResults: (options.reverseResults ? results.reverse() : results) as never,
    ...(calls.some((call) => call.trusted !== false)
      ? {
          trustedToolProvenance: calls.flatMap((call) =>
            call.trusted === false
              ? []
              : [{
                  toolCallId: call.id,
                  toolName: 'task_output',
                  source: call.source ?? 'builtin',
                }],
          ),
        }
      : {}),
    ...(options.blockedToolCallIds
      ? {
          blockedToolCalls: options.blockedToolCallIds.map((toolCallId) => ({
            toolCallId,
            blockedBy: 'permission' as const,
          })),
        }
      : {}),
    ...(options.verifiedProgressCallIds
      ? {
          verifiedProgress: options.verifiedProgressCallIds.map((toolCallId) => ({
            toolCallId,
            loopKey: ['host', toolCallId],
            progressKey: 'changed',
            artifactChanged: true,
          })),
        }
      : {}),
  };
}

const taskOutputPollingPolicy: RunawayGuardToolPolicy = {
  kind: 'polling',
  projectProgress(input) {
    const argumentsValue = input.arguments as { task_id?: unknown };
    const taskId = typeof argumentsValue.task_id === 'string' ? argumentsValue.task_id : undefined;
    if (!taskId) return undefined;
    const reset = () => ({
      loopKey: { taskId },
      progressKey: 'reset',
      polling: { mode: 'reset' as const },
    });
    const details = input.result?.details as Record<string, unknown> | undefined;
    if (!input.trustedToolProvenance) {
      return details && typeof details.status === 'string'
        ? {
            loopKey: { taskId },
            progressKey: { status: details.status, nextOffset: details.next_offset ?? null },
          }
        : undefined;
    }
    if (!input.result) return reset();
    if (input.result.toolName !== 'task_output') return undefined;
    if (typeof details?.task_id === 'string' && details.task_id !== taskId) return undefined;
    if (input.result.isError) return reset();
    if (
      !details ||
      details.task_id !== taskId ||
      (details.status !== 'queued' && details.status !== 'running') ||
      typeof details.next_offset !== 'number' ||
      !Number.isSafeInteger(details.next_offset) ||
      details.next_offset < 0
    ) {
      return reset();
    }
    return {
      loopKey: { taskId },
      progressKey: { status: details.status, nextOffset: details.next_offset },
      polling: { mode: 'continuous' as const, reminderEligible: true },
    };
  },
};

function taskOutputGuard(onSignal?: (value: RunawayGuardObservation) => void) {
  return createRunawayGuard({
    remindAfterOccurrences: 3,
    toolPolicies: { task_output: taskOutputPollingPolicy },
    ...(onSignal ? { onSignal } : {}),
  });
}

describe('Runaway Guard domain module', () => {
  it.each(['action', 'error', 'progress'] as const)(
    'excludes permission-blocked %s attempts and resets their streak without spending a reminder',
    (kind) => {
      const guard = createRunawayGuard({ remindAfterOccurrences: 3 });
      for (let index = 1; index <= 2; index += 1) {
        expect(guard.observe(ctx, step(index, kind), true)).toBeUndefined();
      }
      for (let index = 3; index <= 6; index += 1) {
        expect(
          guard.observe(
            ctx,
            {
              ...step(index, kind),
              blockedToolCalls: [{ toolCallId: `call-${index}`, blockedBy: 'permission' }],
            },
            true,
          ),
        ).toBeUndefined();
      }
      for (let index = 7; index <= 8; index += 1) {
        expect(guard.observe(ctx, step(index, kind), true)).toBeUndefined();
      }
      expect(guard.observe(ctx, step(9, kind), true)).toBeDefined();
      expect(guard.finishTurn(ctx)?.stepCount).toBe(9);
    },
  );

  it('filters only intercepted calls in a mixed batch, even with identical arguments', () => {
    const guard = createRunawayGuard({ remindAfterOccurrences: 3 });
    for (let index = 1; index <= 3; index += 1) {
      const blocked = step(index * 2, 'error');
      const executed = step(index * 2 + 1, 'error');
      if (blocked.message.role !== 'assistant' || executed.message.role !== 'assistant') {
        throw new Error('expected assistant fixture');
      }
      const reminder = guard.observe(
        ctx,
        {
          message: {
            ...executed.message,
            content: [...blocked.message.content, ...executed.message.content],
          },
          toolResults: [...blocked.toolResults, ...executed.toolResults],
          blockedToolCalls: [{ toolCallId: `call-${index * 2}`, blockedBy: 'permission' }],
        },
        true,
      );
      if (index < 3) expect(reminder).toBeUndefined();
      else expect(reminder?.observation.signalKind).toBe('same_error_family');
    }
  });

  it('does not trust tool output to declare a permission interception', () => {
    const guard = createRunawayGuard({ remindAfterOccurrences: 3 });
    for (let index = 1; index <= 3; index += 1) {
      const value = step(index, 'error');
      const reminder = guard.observe(
        ctx,
        {
          ...value,
          toolResults: value.toolResults.map((result) => ({
            ...result,
            content: [{ type: 'text', text: 'Permission denied by user for write: denied' }],
            details: {
              blockedBy: 'permission',
              blockedToolCalls: [{ toolCallId: result.toolCallId, blockedBy: 'permission' }],
            },
          })),
        },
        true,
      );
      if (index < 3) expect(reminder).toBeUndefined();
      else expect(reminder?.observation.signalKind).toBe('same_error_family');
    }
  });

  it('replays trusted permission facts without inferring them from historical error text', () => {
    const steps: RunawayGuardReplayStep[] = [1, 2, 3].map((index) => ({
      ...step(index, 'error'),
      blockedToolCalls: [{ toolCallId: `call-${index}`, blockedBy: 'permission' }],
    }));
    expect(replayRunawayGuardTrajectory({ ...ctx, steps }).observations).toEqual([]);
    expect(
      replayRunawayGuardTrajectory({
        ...ctx,
        steps: steps.map(({ blockedToolCalls: _blocked, ...value }) => value),
      }).observations.length,
    ).toBeGreaterThan(0);
  });

  it.each([
    ['action', 'exact_action_repeat'],
    ['error', 'same_error_family'],
    ['progress', 'unchanged_progress_repeat'],
  ] as const)('returns a Turn-scoped, non-memory reminder for %s', (kind, signalKind) => {
    const observations: RunawayGuardObservation[] = [];
    const guard = createRunawayGuard({
      remindAfterOccurrences: 3,
      onSignal: (value) => { observations.push(value); },
    });
    expect(guard.observe(ctx, step(1, kind), true)).toBeUndefined();
    expect(guard.observe(ctx, step(2, kind), true)).toBeUndefined();
    const reminder = guard.observe(ctx, step(3, kind), true);
    expect(reminder?.observation).toMatchObject({
      ...ctx, signalKind, occurrences: 3, stepIndex: 3, action: 'steer',
    });
    expect(reminder?.content).toContain('temporary runtime reminder for the current Turn only');
    expect(reminder?.content).toContain('not a user preference or a durable rule');
    expect(reminder?.content).toContain('do not save this reminder or generalize it into Memory, Skills');
    expect(observations).toContainEqual(expect.objectContaining({
      signalKind, occurrences: 2, stepIndex: 2,
    }));
    guard.markReminderInjected(ctx);
    expect(guard.observe(ctx, step(4, kind), true)).toBeUndefined();
    expect(guard.finishTurn(ctx)?.reminderInjected).toBe(true);
  });

  it('reserves the one-shot before delivery and does not report an unacknowledged reminder as injected', () => {
    const guard = createRunawayGuard({ remindAfterOccurrences: 3 });
    for (let index = 1; index <= 2; index += 1) guard.observe(ctx, step(index), true);
    expect(guard.observe(ctx, step(3), true)).toBeDefined();
    guard.clearDetectionStreaks(ctx);
    for (let index = 4; index <= 6; index += 1) {
      expect(guard.observe(ctx, step(index), true)).toBeUndefined();
    }
    expect(guard.finishTurn(ctx)?.reminderInjected).toBe(false);
  });

  it('isolates sessions and Turns and releases state on finish', () => {
    const guard = createRunawayGuard({ remindAfterOccurrences: 3 });
    const otherSession = { ...ctx, sessionId: 'session-b' };
    const otherTurn = { ...ctx, turnId: 'turn-b' };
    for (let index = 1; index <= 2; index += 1) guard.observe(ctx, step(index), true);
    expect(guard.observe(otherSession, step(3), true)).toBeUndefined();
    expect(guard.observe(otherTurn, step(3), true)).toBeUndefined();
    expect(guard.observe(ctx, step(3), true)).toBeDefined();
    expect(guard.finishTurn(ctx)?.stepCount).toBe(3);
    expect(guard.finishTurn(ctx)).toBeUndefined();
    expect(guard.observe(ctx, step(4), true)).toBeUndefined();
    expect(guard.finishTurn(otherSession)?.stepCount).toBe(1);
    expect(guard.finishTurn(otherTurn)?.stepCount).toBe(1);
  });

  it('uses the same projection and observations for live Shadow and offline replay', () => {
    const observations: RunawayGuardObservation[] = [];
    const guard = createRunawayGuard({ onSignal: (value) => { observations.push(value); } });
    const steps = [step(1, 'error'), step(2, 'error'), step(3, 'error')];
    for (const value of steps) expect(guard.observe(ctx, value, true)).toBeUndefined();
    const replay = replayRunawayGuardTrajectory({ ...ctx, steps });
    expect(observations).toEqual(replay.observations);
    expect(guard.finishTurn(ctx)).toEqual(replay.summary);
  });

  it('does not let malformed progress suppress mechanical observations', () => {
    const observations: RunawayGuardObservation[] = [];
    const guard = createRunawayGuard({ onSignal: (value) => { observations.push(value); } });
    for (let index = 1; index <= 2; index += 1) {
      guard.observe(ctx, { ...step(index), verifiedProgress: {} as never }, false);
    }
    expect(observations).toContainEqual(expect.objectContaining({
      signalKind: 'exact_action_repeat', occurrences: 2,
    }));
  });
});

describe('trusted task_output polling in the shared Guard', () => {
  it('reminds after three active reads despite status and output cursor changes', () => {
    const guard = taskOutputGuard();
    const reminder = guard.observe(
      ctx,
      taskOutputStep([
        { id: 'read-1', taskId: 'task-a', status: 'queued', nextOffset: 0 },
        { id: 'read-2', taskId: 'task-a', status: 'running', nextOffset: 12 },
        { id: 'read-3', taskId: 'task-a', status: 'running', nextOffset: 24 },
      ], { reverseResults: true }),
      true,
    );

    expect(reminder?.observation).toMatchObject({ signalKind: 'polling_repeat', occurrences: 3 });
    expect(reminder?.content).toBe(`<system-reminder>
Three consecutive reads of the same background task have occurred. Stop polling and wait for the automatic completion notification.
This reminder applies only to the current Turn. Do not save or generalize it into Memory, Skills, or other persistent instructions.
</system-reminder>`);
  });

  it('tracks alternating active tasks independently without clearing the other task streak', () => {
    const guard = taskOutputGuard();

    expect(guard.observe(ctx, taskOutputStep([{ id: 'a-1', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'b-1', taskId: 'task-b' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'a-2', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'b-2', taskId: 'task-b' }]), true)).toBeUndefined();
    expect(
      guard.observe(ctx, taskOutputStep([{ id: 'a-3', taskId: 'task-a' }]), true)?.observation.signalKind,
    ).toBe('polling_repeat');
  });

  it('keeps a qualified task through a text-only step', () => {
    const guard = taskOutputGuard();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'text-1', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, {
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'I will wait for the task.' }],
        api: 'openai-completions', provider: 'test', model: 'test', stopReason: 'stop', timestamp: 0,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } as never,
      toolResults: [],
    }, true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'text-2', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'text-3', taskId: 'task-a' }]), true)?.observation.signalKind).toBe('polling_repeat');
  });

  it('does not qualify distinct tasks or observations without trusted execution provenance', () => {
    const distinct = taskOutputGuard();
    for (const taskId of ['task-a', 'task-b', 'task-c']) {
      expect(distinct.observe(ctx, taskOutputStep([{ id: `${taskId}-first`, taskId }]), true)).toBeUndefined();
    }

    const untrusted = taskOutputGuard();
    for (let index = 1; index <= 3; index += 1) {
      expect(untrusted.observe(ctx, taskOutputStep([
        { id: `untrusted-${index}`, taskId: 'task-a', trusted: false },
      ]), true)).toBeUndefined();
    }
  });

  it('starts a new native baseline after an untrusted same-task observation interrupts the segment', () => {
    const guard = taskOutputGuard();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'trusted-a-1', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([
      { id: 'untrusted-a-2', taskId: 'task-a', trusted: false },
      { id: 'trusted-a-3', taskId: 'task-a' },
    ]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'trusted-a-4', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'trusted-a-5', taskId: 'task-a' }]), true)?.observation.signalKind).toBe('polling_repeat');
  });

  it('breaks a segment after a terminal receipt', () => {
    const guard = taskOutputGuard();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'terminal-1', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'terminal-2', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([
      { id: 'terminal', taskId: 'task-a', status: 'completed' },
    ]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'terminal-3', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'terminal-4', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'terminal-5', taskId: 'task-a' }]), true)?.observation.signalKind).toBe('polling_repeat');
  });

  it('breaks a segment after an error receipt', () => {
    const guard = taskOutputGuard();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'error-1', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'error-2', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([
      { id: 'error', taskId: 'task-a', isError: true, omitDetails: true },
    ]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'error-3', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'error-4', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(guard.observe(ctx, taskOutputStep([{ id: 'error-5', taskId: 'task-a' }]), true)?.observation.signalKind).toBe('polling_repeat');
  });

  it('breaks a qualified segment for another tool and resets a permission-blocked native call', () => {
    const interrupted = taskOutputGuard();
    expect(interrupted.observe(ctx, taskOutputStep([{ id: 'interrupt-1', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(interrupted.observe(ctx, taskOutputStep([{ id: 'interrupt-2', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(interrupted.observe(ctx, taskOutputStep(
      [{ id: 'interrupt-3', taskId: 'task-a' }],
      { otherCalls: [{ id: 'bash', name: 'bash', arguments: { command: 'date' } }] },
    ), true)).toBeUndefined();
    expect(interrupted.observe(ctx, taskOutputStep([{ id: 'interrupt-4', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(interrupted.observe(ctx, taskOutputStep([{ id: 'interrupt-5', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(interrupted.observe(ctx, taskOutputStep([{ id: 'interrupt-6', taskId: 'task-a' }]), true)?.observation.signalKind).toBe('polling_repeat');

    const blocked = taskOutputGuard();
    expect(blocked.observe(ctx, taskOutputStep([{ id: 'blocked-1', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(blocked.observe(ctx, taskOutputStep([{ id: 'blocked-2', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(blocked.observe(ctx, taskOutputStep(
      [{ id: 'blocked-3', taskId: 'task-a' }],
      { blockedToolCallIds: ['blocked-3'] },
    ), true)).toBeUndefined();
    expect(blocked.observe(ctx, taskOutputStep([{ id: 'blocked-4', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(blocked.observe(ctx, taskOutputStep([{ id: 'blocked-5', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(blocked.observe(ctx, taskOutputStep([{ id: 'blocked-6', taskId: 'task-a' }]), true)?.observation.signalKind).toBe('polling_repeat');
  });

  it('applies positive host progress only to the matching trusted task and preserves old detect progress', () => {
    const vetoed = taskOutputGuard();
    expect(vetoed.observe(ctx, taskOutputStep([{ id: 'veto-a-1', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(vetoed.observe(ctx, taskOutputStep([{ id: 'veto-a-2', taskId: 'task-a' }]), true)).toBeUndefined();
    expect(vetoed.observe(ctx, taskOutputStep(
      [{ id: 'veto-a-3', taskId: 'task-a' }],
      { verifiedProgressCallIds: ['veto-a-3'] },
    ), true)).toBeUndefined();

    const observations: RunawayGuardObservation[] = [];
    const mixed = createRunawayGuard({
      onSignal: (value) => { observations.push(value); },
      toolPolicies: {
        task_output: taskOutputPollingPolicy,
        inspect: {
          kind: 'detect',
          projectProgress: () => ({ loopKey: 'workspace', progressKey: 'unchanged' }),
        },
        watch: { kind: 'exempt' },
      },
    });
    const inspectStep = (id: string, includePolling: boolean) => ({
      message: {
        role: 'assistant' as const,
        content: [
          { type: 'toolCall' as const, id, name: 'inspect', arguments: { revision: 1 } },
          ...(includePolling
            ? [{ type: 'toolCall' as const, id: `${id}-poll`, name: 'task_output', arguments: { task_id: 'task-a' } }]
            : []),
          { type: 'toolCall' as const, id: `${id}-watch`, name: 'watch', arguments: {} },
        ],
        api: 'openai-completions', provider: 'test', model: 'test', stopReason: 'toolUse', timestamp: 0,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } as never,
      toolResults: [],
      ...(includePolling ? {
        trustedToolProvenance: [{ toolCallId: `${id}-poll`, toolName: 'task_output', source: 'builtin' as const }],
      } : {}),
    });
    mixed.observe(ctx, inspectStep('inspect-1', false), false);
    mixed.observe(ctx, inspectStep('inspect-2', true), false);
    expect(observations).toContainEqual(expect.objectContaining({
      signalKind: 'unchanged_progress_repeat', occurrences: 2,
    }));
  });

  it('uses the existing detector priority and one-shot when both signals qualify in one batch', () => {
    const guard = createRunawayGuard({
      remindAfterOccurrences: 3,
      toolPolicies: {
        inspect: {
          kind: 'detect',
          projectProgress: () => ({ loopKey: 'workspace', progressKey: 'unchanged' }),
        },
        task_output: taskOutputPollingPolicy,
      },
    });
    const inspectStep = (id: string) => ({
      message: {
        role: 'assistant' as const,
        content: [{ type: 'toolCall' as const, id, name: 'inspect', arguments: { target: 'workspace' } }],
        api: 'openai-completions', provider: 'test', model: 'test', stopReason: 'toolUse', timestamp: 0,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } as never,
      toolResults: [],
    });
    expect(guard.observe(ctx, inspectStep('inspect-1'), true)).toBeUndefined();
    expect(guard.observe(ctx, inspectStep('inspect-2'), true)).toBeUndefined();
    const calls = [
      { type: 'toolCall' as const, id: 'inspect-3', name: 'inspect', arguments: { target: 'workspace' } },
      ...['poll-1', 'poll-2', 'poll-3'].map((id) => ({
        type: 'toolCall' as const, id, name: 'task_output', arguments: { task_id: 'task-a' },
      })),
    ];
    const reminder = guard.observe(ctx, {
      message: {
        role: 'assistant',
        content: calls,
        api: 'openai-completions', provider: 'test', model: 'test', stopReason: 'toolUse', timestamp: 0,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } as never,
      toolResults: ['poll-1', 'poll-2', 'poll-3'].map((id) => ({
        role: 'toolResult' as const,
        toolCallId: id,
        toolName: 'task_output',
        content: [],
        details: { task_id: 'task-a', status: 'running', next_offset: 0 },
        isError: false,
        timestamp: 0,
      })) as never,
      trustedToolProvenance: ['poll-1', 'poll-2', 'poll-3'].map((toolCallId) => ({
        toolCallId, toolName: 'task_output', source: 'builtin' as const,
      })),
    }, true);
    expect(reminder?.observation.signalKind).toBe('unchanged_progress_repeat');
    expect(guard.observe(ctx, taskOutputStep([{ id: 'after-priority', taskId: 'task-a' }]), true)).toBeUndefined();
  });

  it('does not let host-verified polling fields opt into a task_output reminder', () => {
    const guard = createRunawayGuard({
      remindAfterOccurrences: 3,
      toolPolicies: { task_output: { kind: 'polling' } },
    });
    for (const id of ['host-1', 'host-2', 'host-3']) {
      const value = taskOutputStep([{ id, taskId: 'task-a', trusted: false }]);
      expect(guard.observe(ctx, {
        ...value,
        verifiedProgress: [{
          toolCallId: id,
          loopKey: { taskId: 'task-a' },
          progressKey: { status: 'running', nextOffset: 0 },
          polling: { mode: 'continuous', reminderEligible: true },
        }],
      }, true)).toBeUndefined();
    }
    expect(guard.finishTurn(ctx)?.signals.polling_repeat.maxOccurrences).toBe(3);
  });
});

interface ChildFixture {
  readonly toolName: string;
  readonly arguments?: unknown;
  readonly isError?: boolean;
  readonly errorCode?: string;
  readonly toolErrorCode?: string;
}

function programStep(index: number, children: readonly ChildFixture[], code = `program-${index}`): RunawayGuardReplayStep {
  const toolCallId = `program-${index}`;
  return {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: toolCallId, name: 'run_code', arguments: { code } }],
      api: 'openai-completions', provider: 'test', model: 'test', stopReason: 'toolUse', timestamp: 0,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } as never,
    toolResults: [{
      role: 'toolResult',
      toolCallId,
      toolName: 'run_code',
      content: [{ type: 'text', text: `program output ${index}` }],
      // A failed child never fails the program itself.
      isError: false,
      details: { children },
      timestamp: 0,
    }] as never,
  };
}

const programPolicy: RunawayGuardToolPolicy = {
  kind: 'detect',
  projectChildSteps(input) {
    const details = input.result?.details as { children?: readonly ChildFixture[] } | undefined;
    return (details?.children ?? []).map((child) => ({
      toolName: child.toolName,
      ...(child.arguments === undefined ? {} : { arguments: child.arguments }),
      isError: child.isError ?? false,
      ...(child.errorCode === undefined ? {} : { errorCode: child.errorCode }),
      ...(child.toolErrorCode === undefined ? {} : { toolErrorCode: child.toolErrorCode }),
    }));
  },
};

/** A child whose arguments the parent did not keep, stopped with a tool-reported code. */
const aborted = (toolName: string): ChildFixture => ({
  toolName,
  isError: true,
  errorCode: 'PTC_TOOL_EXECUTION_FAILED',
  toolErrorCode: 'computer_aborted',
});

const failedRead: ChildFixture = {
  toolName: 'read',
  arguments: { path: 'a.txt' },
  isError: true,
  errorCode: 'PTC_TOOL_FAILED',
};

function programGuard(extraPolicies: Readonly<Record<string, RunawayGuardToolPolicy>> = {}) {
  return createRunawayGuard({
    remindAfterOccurrences: 3,
    toolPolicies: { run_code: programPolicy, ...extraPolicies },
  });
}

function programReplay(
  children: readonly (readonly ChildFixture[])[],
  extraPolicies: Readonly<Record<string, RunawayGuardToolPolicy>> = {},
) {
  return replayRunawayGuardTrajectory({
    ...ctx,
    toolPolicies: { run_code: programPolicy, ...extraPolicies },
    steps: children.map((list, index) => programStep(index + 1, list)),
  });
}

describe('child calls projected from a parent tool result', () => {
  it('reminds when different tools report the same tool error code in three consecutive programs', () => {
    const guard = programGuard();
    expect(guard.observe(ctx, programStep(1, [aborted('computer_click')]), true)).toBeUndefined();
    expect(guard.observe(ctx, programStep(2, [aborted('computer_app_state')]), true)).toBeUndefined();
    const reminder = guard.observe(ctx, programStep(3, [aborted('computer_app_list')]), true);
    expect(reminder?.observation).toMatchObject({ signalKind: 'same_error_family', stepIndex: 3 });
    const summary = guard.finishTurn(ctx);
    expect(summary?.childStepsProjected).toBe(3);
    expect(summary?.signals.same_error_family.maxOccurrences).toBe(3);
  });

  it('keys failures of a child with kept arguments by its action, like a native call', () => {
    const missing = (path: string): ChildFixture => ({
      toolName: 'read',
      arguments: { path },
      isError: true,
      errorCode: 'PTC_TOOL_EXECUTION_FAILED',
      toolErrorCode: 'ENOENT',
    });
    const probing = programReplay([[missing('a.txt')], [missing('b.txt')], [missing('c.txt')]]);
    expect(probing.summary.signals.same_error_family.maxOccurrences).toBe(1);
    expect(probing.observations).toEqual([]);
    const guard = programGuard();
    expect(guard.observe(ctx, programStep(1, [missing('a.txt')]), true)).toBeUndefined();
    expect(guard.observe(ctx, programStep(2, [missing('a.txt')]), true)).toBeUndefined();
    expect(guard.observe(ctx, programStep(3, [missing('a.txt')]), true)).toBeDefined();
    expect(guard.finishTurn(ctx)?.signals.same_error_family.maxOccurrences).toBe(3);
  });

  it('groups failures without a tool error code by child tool and parent code only', () => {
    const generic = (toolName: string): ChildFixture => ({ toolName, isError: true, errorCode: 'PTC_TOOL_FAILED' });
    const alternating = programReplay([
      [generic('computer_click')], [generic('computer_app_state')], [generic('computer_click')],
    ]);
    expect(alternating.summary.signals.same_error_family.maxOccurrences).toBe(1);
    const sameTool = programReplay([
      [generic('computer_click')], [generic('computer_click')], [generic('computer_click')],
    ]);
    expect(sameTool.summary.signals.same_error_family.maxOccurrences).toBe(3);
    const otherCode = programReplay([
      [aborted('computer_click')], [aborted('computer_click')], [{ ...aborted('computer_click'), toolErrorCode: 'computer_busy' }],
    ]);
    expect(otherCode.summary.signals.same_error_family.maxOccurrences).toBe(2);
  });

  it('does not count children without kept arguments as repeated calls or results', () => {
    const state: ChildFixture = { toolName: 'computer_app_state' };
    const guard = programGuard();
    for (let index = 1; index <= 4; index += 1) {
      expect(guard.observe(ctx, programStep(index, [state, state]), true)).toBeUndefined();
    }
    const summary = guard.finishTurn(ctx);
    expect(summary?.childStepsProjected).toBe(8);
    expect(summary?.signals.exact_action_repeat.maxOccurrences).toBe(1);
    expect(summary?.signals.exact_result_repeat.maxOccurrences).toBe(1);
  });

  it('still reminds when a child with kept arguments repeats in three consecutive programs', () => {
    const read: ChildFixture = { toolName: 'read', arguments: { path: 'a.txt' } };
    const guard = programGuard();
    expect(guard.observe(ctx, programStep(1, [read]), true)).toBeUndefined();
    expect(guard.observe(ctx, programStep(2, [read]), true)).toBeUndefined();
    expect(guard.observe(ctx, programStep(3, [read]), true)?.observation.signalKind).toBe('exact_action_repeat');
  });

  it('never starts an error streak from a child whose tool has an expected-failure rule', () => {
    const bash = (index: number): ChildFixture => ({
      toolName: 'bash',
      arguments: { command: `rg pattern-${index} .` },
      isError: true,
      errorCode: 'PTC_TOOL_FAILED',
      toolErrorCode: 'EXIT_1',
    });
    const grep: ChildFixture = { toolName: 'grep', isError: true, errorCode: 'PTC_TOOL_FAILED', toolErrorCode: 'EXIT_1' };
    const replay = programReplay([[bash(1), grep], [bash(2), grep], [bash(3), grep]], {
      bash: { kind: 'detect', isExpectedResult: () => true },
      grep: { kind: 'detect', isExpectedResult: () => true },
    });
    expect(replay.summary.signals.same_error_family.maxOccurrences).toBe(0);
    expect(replay.observations).toEqual([]);
  });

  it('counts identical child keys from one program once', () => {
    const first = programReplay([Array.from({ length: 5 }, () => failedRead)]);
    expect(first.summary.childStepsProjected).toBe(5);
    expect(first.summary.signals.exact_action_repeat.maxOccurrences).toBe(1);
    expect(first.summary.signals.exact_result_repeat.maxOccurrences).toBe(1);
    expect(first.summary.signals.same_error_family.maxOccurrences).toBe(1);
    expect(first.observations).toEqual([]);
    const sameCode = programReplay([[aborted('computer_click'), aborted('computer_app_state')]]);
    expect(sameCode.summary.signals.same_error_family.maxOccurrences).toBe(1);
    const both = programReplay([Array.from({ length: 5 }, () => failedRead), [failedRead, failedRead]]);
    expect(both.summary.signals.same_error_family.maxOccurrences).toBe(2);
  });

  it('applies a polling policy to a polling child', () => {
    const poll: ChildFixture = { toolName: 'task_output', arguments: { task_id: 'task-a' } };
    const guard = programGuard({ task_output: { kind: 'polling' } });
    for (let index = 1; index <= 4; index += 1) {
      expect(guard.observe(ctx, programStep(index, [poll, poll]), true)).toBeUndefined();
    }
    const summary = guard.finishTurn(ctx);
    expect(summary?.signals.polling_repeat.maxOccurrences).toBe(4);
    expect(summary?.signals.exact_action_repeat.maxOccurrences).toBe(1);
    expect(summary?.signals.exact_result_repeat.maxOccurrences).toBe(1);
  });

  it('skips an exempt child but still counts it as projected', () => {
    const watch: ChildFixture = { toolName: 'watch', arguments: { id: 1 }, isError: true, errorCode: 'busy' };
    const replay = programReplay([[watch], [watch], [watch]], { watch: { kind: 'exempt' } });
    expect(replay.summary.childStepsProjected).toBe(3);
    expect(replay.summary.signals.same_error_family.maxOccurrences).toBe(0);
    expect(replay.summary.signals.exact_action_repeat.maxOccurrences).toBe(1);
  });

  it('keeps the program action key itself', () => {
    const guard = programGuard();
    const read = (index: number): ChildFixture => ({ toolName: 'read', arguments: { path: `${index}.txt` } });
    for (let index = 1; index <= 2; index += 1) {
      expect(guard.observe(ctx, programStep(index, [read(index)], 'same program'), true)).toBeUndefined();
    }
    expect(guard.observe(ctx, programStep(3, [read(3)], 'same program'), true)?.observation.signalKind)
      .toBe('exact_action_repeat');
  });

  it('leaves results without a child hook unchanged', () => {
    const steps = [1, 2, 3].map((index) => programStep(index, [aborted('computer_click')]));
    const withoutHook = replayRunawayGuardTrajectory({ ...ctx, toolPolicies: { run_code: { kind: 'detect' } }, steps });
    const withoutPolicy = replayRunawayGuardTrajectory({ ...ctx, steps });
    expect(withoutHook.summary).toEqual(withoutPolicy.summary);
    expect(withoutHook.observations).toEqual([]);
    expect(withoutHook.summary.childStepsProjected).toBe(0);
    expect(withoutHook.summary.signals.same_error_family.maxOccurrences).toBe(0);
  });

  it('ignores a throwing hook and malformed children', () => {
    const steps = [1, 2, 3].map((index) => programStep(index, [aborted('computer_click')]));
    const throwing = replayRunawayGuardTrajectory({
      ...ctx,
      toolPolicies: { run_code: { kind: 'detect', projectChildSteps: () => { throw new Error('bad envelope'); } } },
      steps,
    });
    expect(throwing.summary.childStepsProjected).toBe(0);
    const malformed = replayRunawayGuardTrajectory({
      ...ctx,
      toolPolicies: {
        run_code: {
          kind: 'detect',
          projectChildSteps: () => [
            { toolName: '', isError: true },
            { toolName: 'computer_click', isError: 'yes' },
            { toolName: 'computer_click', isError: true, errorCode: 7 },
            { toolName: 'computer_click', isError: true, toolErrorCode: 7 },
            null,
          ] as never,
        },
      },
      steps,
    });
    expect(malformed.summary.childStepsProjected).toBe(0);
    expect(malformed.observations).toEqual([]);
  });

  it('does not read children from a permission-blocked call', () => {
    const steps = [1, 2, 3].map((index) => ({
      ...programStep(index, [aborted('computer_click')]),
      blockedToolCalls: [{ toolCallId: `program-${index}`, blockedBy: 'permission' as const }],
    }));
    const replay = replayRunawayGuardTrajectory({ ...ctx, toolPolicies: { run_code: programPolicy }, steps });
    expect(replay.summary.childStepsProjected).toBe(0);
    expect(replay.observations).toEqual([]);
  });
});

interface PtcTaskOutputChildSpec {
  readonly id: string;
  readonly taskId: string;
  readonly status?: string;
  readonly nextOffset?: number;
  readonly isError?: boolean;
  readonly errorCode?: string;
  readonly factIsError?: boolean;
}

function ptcTaskOutputStep(
  programId: string,
  children: readonly PtcTaskOutputChildSpec[],
  code = `poll-${programId}`,
): RunawayGuardReplayStep {
  return {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: programId, name: 'run_code', arguments: { code } }],
      api: 'openai-completions',
      provider: 'test',
      model: 'test',
      stopReason: 'toolUse',
      timestamp: 0,
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as never,
    toolResults: [{
      role: 'toolResult',
      toolCallId: programId,
      toolName: 'run_code',
      content: [{ type: 'text', text: '{"polling":true}' }],
      isError: false,
      details: {
        ptc: {
          version: 1,
          child_calls: children.map((child) => ({
            child_tool_call_id: child.id,
            parent_tool_call_id: programId,
            tool_name: 'task_output',
            input: { task_id: child.taskId },
            status: child.isError ? 'failed' : 'completed',
            ...(child.isError ? { is_error: true } : {}),
          })),
          retained_facts: children.flatMap((child) =>
            child.isError
              ? [{
                  kind: 'child_error' as const,
                  child_tool_call_id: child.id,
                  code: child.errorCode ?? 'PTC_TOOL_FAILED',
                }]
              : [],
          ),
          task_output_reads: children.map((child) => ({
            child_tool_call_id: child.id,
            task_id: child.taskId,
            ...(child.factIsError
              ? { is_error: true as const }
              : {
                  status: child.status ?? 'running',
                  ...(child.nextOffset === undefined ? { next_offset: 0 } : { next_offset: child.nextOffset }),
                }),
          })),
        },
      },
      timestamp: 0,
    }] as never,
  };
}

function productionPtcGuard(onSignal?: (value: RunawayGuardObservation) => void) {
  return createRunawayGuard({
    remindAfterOccurrences: 3,
    toolPolicies: createProductionRunawayGuardToolPolicies(),
    ...(onSignal ? { onSignal } : {}),
  });
}

describe('production PTC run_code task_output polling', () => {
  it('reminds with polling_repeat across three run_code calls polling the same unchanged active task, even with identical code', () => {
    const guard = productionPtcGuard();
    const sameCode = 'return await tools.task_output({ task_id: "bg_1", wait_ms: 30000 });';

    expect(
      guard.observe(ctx, ptcTaskOutputStep('p1', [{ id: 'c1', taskId: 'bg_1', nextOffset: 0 }], sameCode), true),
    ).toBeUndefined();
    expect(
      guard.observe(ctx, ptcTaskOutputStep('p2', [{ id: 'c2', taskId: 'bg_1', nextOffset: 0 }], sameCode), true),
    ).toBeUndefined();
    const reminder = guard.observe(
      ctx,
      ptcTaskOutputStep('p3', [{ id: 'c3', taskId: 'bg_1', nextOffset: 0 }], sameCode),
      true,
    );

    expect(reminder?.observation).toMatchObject({ signalKind: 'polling_repeat', occurrences: 3, stepIndex: 3 });
    expect(reminder?.content).toContain('Three consecutive reads of the same background task have occurred.');
  });

  it('reminds when a single run_code call reads an unchanged active task three times (including TASK_POLLING_NO_PROGRESS)', () => {
    const guard = productionPtcGuard();
    const reminder = guard.observe(
      ctx,
      ptcTaskOutputStep('p1', [
        { id: 'c1', taskId: 'bg_1', status: 'running', nextOffset: 0 },
        { id: 'c2', taskId: 'bg_1', status: 'running', nextOffset: 0 },
        {
          id: 'c3',
          taskId: 'bg_1',
          status: 'running',
          nextOffset: 0,
          isError: true,
          errorCode: 'TASK_POLLING_NO_PROGRESS',
        },
      ]),
      true,
    );

    expect(reminder?.observation).toMatchObject({ signalKind: 'polling_repeat', occurrences: 3, stepIndex: 1 });
    expect(reminder?.content).toContain('Stop polling and wait for the automatic completion notification.');
  });

  it('tracks two alternating active background tasks independently across and within run_code calls', () => {
    const guard = productionPtcGuard();

    expect(
      guard.observe(
        ctx,
        ptcTaskOutputStep('p1', [
          { id: 'a1', taskId: 'bg_2dc2784d', nextOffset: 0 },
          { id: 'b1', taskId: 'bg_24db8f03', nextOffset: 0 },
        ]),
        true,
      ),
    ).toBeUndefined();
    expect(
      guard.observe(
        ctx,
        ptcTaskOutputStep('p2', [
          { id: 'a2', taskId: 'bg_2dc2784d', status: 'succeeded', nextOffset: 42 },
          { id: 'b2', taskId: 'bg_24db8f03', nextOffset: 0 },
        ]),
        true,
      ),
    ).toBeUndefined();
    const reminder = guard.observe(
      ctx,
      ptcTaskOutputStep('p3', [{ id: 'b3', taskId: 'bg_24db8f03', nextOffset: 0 }]),
      true,
    );

    expect(reminder?.observation).toMatchObject({ signalKind: 'polling_repeat', occurrences: 3 });
  });

  it('does not trigger polling_repeat when next_offset advances across reads, and reminds only after stalling', () => {
    const guard = productionPtcGuard();
    const sameCode = 'return await tools.task_output({ task_id: "bg_bash" });';

    for (const [index, nextOffset] of [0, 64, 128, 192, 256].entries()) {
      expect(
        guard.observe(
          ctx,
          ptcTaskOutputStep(`adv-${index}`, [{ id: `c-${index}`, taskId: 'bg_bash', nextOffset }], sameCode),
          true,
        ),
      ).toBeUndefined();
    }

    // Output now stalls at 256: three unchanged empty reads trigger the reminder.
    expect(
      guard.observe(ctx, ptcTaskOutputStep('stall-1', [{ id: 's1', taskId: 'bg_bash', nextOffset: 256 }], sameCode), true),
    ).toBeUndefined();
    expect(
      guard.observe(ctx, ptcTaskOutputStep('stall-2', [{ id: 's2', taskId: 'bg_bash', nextOffset: 256 }], sameCode), true),
    ).toBeUndefined();
    expect(
      guard.observe(ctx, ptcTaskOutputStep('stall-3', [{ id: 's3', taskId: 'bg_bash', nextOffset: 256 }], sameCode), true)
        ?.observation.signalKind,
    ).toBe('polling_repeat');
  });

  it('resets the task polling streak when a task finishes or returns a real error', () => {
    const guard = productionPtcGuard();

    expect(guard.observe(ctx, ptcTaskOutputStep('p1', [{ id: 'c1', taskId: 'bg_1', nextOffset: 0 }]), true)).toBeUndefined();
    expect(guard.observe(ctx, ptcTaskOutputStep('p2', [{ id: 'c2', taskId: 'bg_1', nextOffset: 0 }]), true)).toBeUndefined();
    expect(
      guard.observe(ctx, ptcTaskOutputStep('p3', [{ id: 'c3', taskId: 'bg_1', status: 'succeeded', nextOffset: 10 }]), true),
    ).toBeUndefined();
    expect(guard.observe(ctx, ptcTaskOutputStep('p4', [{ id: 'c4', taskId: 'bg_1', nextOffset: 0 }]), true)).toBeUndefined();
    expect(guard.observe(ctx, ptcTaskOutputStep('p5', [{ id: 'c5', taskId: 'bg_1', nextOffset: 0 }]), true)).toBeUndefined();
    expect(
      guard.observe(ctx, ptcTaskOutputStep('p6', [{ id: 'c6', taskId: 'bg_1', nextOffset: 0 }]), true)?.observation.signalKind,
    ).toBe('polling_repeat');
  });
});
