import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PiEventWriter } from '@mavis/agent-core/pi-turn-runner';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LocalTurnExecutionInput } from '../runner/contracts.js';

import { PluginHookCoordinator, PluginHookRunner } from '@mavis/plugin-hooks';

import {
  createLocalPluginHookEventReporter,
  emitLocalPluginHookWarnings,
  LocalPluginHooks,
  type LocalPluginHookConfig,
} from './local-turn-plugin-hooks.js';

function hostConfig(overrides: Partial<LocalPluginHookConfig> = {}): LocalPluginHookConfig {
  return { runner: new PluginHookRunner(), runtime: 'desktop', ...overrides };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('local turn event reporter ids', () => {
  const writer = { appendEvents: vi.fn(async () => undefined), pushRuntime: vi.fn() };
  const idsOf = (continuationLeaseId?: string): string[] => {
    const reporter = createLocalPluginHookEventReporter({
      writer,
      sessionId: 'session-ids',
      turnId: 'turn-1',
      ...(continuationLeaseId ? { continuationLeaseId } : {}),
    });
    return ['message_start', 'tool_execution_start', 'todo_updated'].map((kind) =>
      reporter.nextEventId(kind),
    );
  };

  it('keeps the turn-scoped ids of a run that is not a continuation', () => {
    expect(idsOf()).toEqual([
      'evt_turn-1_message_start_1',
      'evt_turn-1_tool_execution_start_2',
      'evt_turn-1_todo_updated_3',
    ]);
  });

  it('gives every continuation run of a turn ids no other run of the turn uses', () => {
    const resumed = idsOf('run-2');
    const all = [...idsOf(), ...resumed, ...idsOf('run-3')];
    expect(new Set(all).size).toBe(all.length);
    expect(resumed[0]).toMatch(/^evt_turn-1_[0-9a-f]{8}_message_start_1$/u);
    expect(idsOf('run-2')).toEqual(resumed);
  });
});

describe('local turn Plugin Hook lifecycle adapter', () => {
  it('deduplicates diagnostics but retains system messages across tool calls', async () => {
    const appendEvents = vi.fn(
      async (_events: Parameters<PiEventWriter['appendEvents']>[0]) => undefined,
    );
    const reporter = createLocalPluginHookEventReporter({
      writer: { appendEvents, pushRuntime: vi.fn() },
      sessionId: 'session-dedupe',
      turnId: 'turn-dedupe',
    });
    const result = {
      decision: {
        decision: 'allow' as const,
        systemMessage: 'initial system message',
        terminalSequence: '\u0007',
      },
      diagnostics: [
        {
          code: 'HOOK_INVALID_INPUT' as const,
          pluginName: 'compatible-tools',
          event: 'PostToolUse' as const,
          sourcePath: '/plugin/hook.mjs',
          declarationOrder: 0,
        },
      ],
    };
    const repeatedResult = {
      ...result,
      decision: {
        ...result.decision,
        systemMessage: 'a later system message from the same event category',
        terminalSequence: '\u001b[0m',
      },
    };

    await emitLocalPluginHookWarnings({
      reporter,
      sessionId: 'session-dedupe',
      turnId: 'turn-dedupe',
      event: 'PostToolUse',
      result,
    });
    await emitLocalPluginHookWarnings({
      reporter,
      sessionId: 'session-dedupe',
      turnId: 'turn-dedupe',
      event: 'PostToolUse',
      result: repeatedResult,
    });

    await emitLocalPluginHookWarnings({
      reporter,
      sessionId: 'session-dedupe',
      turnId: 'turn-dedupe',
      event: 'PostToolUse',
      result: repeatedResult,
    });

    expect(appendEvents).toHaveBeenCalledTimes(3);
    const emitted = appendEvents.mock.calls.flatMap(([events]) =>
      events.map((event) => {
        const envelope = JSON.parse(event.payload.stream_resp as string);
        return {
          id: envelope.agent_message.msg_id,
          ...JSON.parse(envelope.agent_message.msg_content),
        };
      }),
    );
    const messages = emitted.filter((event) => event.category === 'system-message');
    expect(messages.map((event) => event.message)).toEqual([
      'initial system message',
      'a later system message from the same event category',
      'a later system message from the same event category',
    ]);
    expect(new Set(messages.map((event) => event.id)).size).toBe(3);
    expect(emitted.filter((event) => event.category === 'diagnostic')).toHaveLength(1);
    expect(emitted.filter((event) => event.category === 'terminal-control')).toHaveLength(1);
    const serialized = JSON.stringify(appendEvents.mock.calls[0]?.[0]);
    expect(serialized).toContain('was skipped');
    expect(serialized).toContain('tool execution and result were not changed');
    expect(serialized).toContain('HOOK_INVALID_INPUT');
  });

  it('preserves identical text in different categories and keeps delivery failure best-effort', async () => {
    const appendEvents = vi.fn<PiEventWriter['appendEvents']>().mockResolvedValue(undefined);
    const reporter = createLocalPluginHookEventReporter({
      writer: { appendEvents, pushRuntime: vi.fn() },
      sessionId: 'category-session',
      turnId: 'category-turn',
    });
    const input = {
      reporter,
      sessionId: 'category-session',
      turnId: 'category-turn',
      event: 'Stop' as const,
      message: 'same text',
      decision: { decision: 'allow' as const, systemMessage: 'same text' },
    };
    await emitLocalPluginHookWarnings(input);
    expect(appendEvents.mock.calls[0]?.[0]).toHaveLength(2);
    appendEvents.mockRejectedValueOnce(new Error('writer unavailable'));
    await expect(emitLocalPluginHookWarnings(input)).resolves.toBeUndefined();
    expect(input.decision).toEqual({
      decision: 'allow',
      systemMessage: 'same text',
    });
  });

  it('adapts optional logging and metrics without requiring either capability', () => {
    const configure = vi.spyOn(PluginHookCoordinator.prototype, 'configureObservability');
    expect(new LocalPluginHooks(hostConfig())).toBeInstanceOf(LocalPluginHooks);
    expect(configure).toHaveBeenLastCalledWith({});

    const logger = { warn: vi.fn() };
    expect(new LocalPluginHooks(hostConfig({ logger }))).toBeInstanceOf(LocalPluginHooks);
    expect(configure).toHaveBeenLastCalledWith({ logger });

    const metrics = { counter: vi.fn(), histogram: vi.fn() };
    expect(new LocalPluginHooks(hostConfig({ logger, metrics, runtime: 'cloud' }))).toBeInstanceOf(
      LocalPluginHooks,
    );
    const configured = configure.mock.calls.at(-1)?.[0];
    configured?.observer?.onHandler({
      event: 'PreToolUse',
      format: 'MINIMAX',
      origin: 'user',
      outcome: 'success',
      durationMs: 4,
      processKilled: false,
    });
    configured?.observer?.onHandler({
      event: 'SessionEnd',
      format: 'CLAUDE',
      origin: 'plugin',
      outcome: 'timeout',
      durationMs: 3_000,
      processKilled: true,
    });
    configured?.observer?.onEvent({
      event: 'SessionEnd',
      outcome: 'degraded',
      durationMs: 3_001,
    });

    // The runtime label comes from the Host config, not from the harness.
    expect(metrics.counter).toHaveBeenCalledWith('plugin_hook_handler_total', 1, {
      runtime: 'cloud',
      event: 'PreToolUse',
      format: 'MINIMAX',
      origin: 'user',
      outcome: 'success',
    });
    expect(metrics.counter).toHaveBeenCalledWith('plugin_hook_process_killed_total', 1, {
      runtime: 'cloud',
      reason: 'timeout',
    });
    expect(metrics.histogram).toHaveBeenCalledWith('plugin_hook_event_duration_ms', 3_001, {
      runtime: 'cloud',
      event: 'SessionEnd',
      outcome: 'degraded',
    });
  });

  it('exposes the Host wording for a deferred PreToolUse decision', () => {
    const reason =
      'PreToolUse Plugin Hook requested deferred execution, which Desktop does not support.';
    expect(
      new LocalPluginHooks(hostConfig({ deferredExecutionReason: reason })).deferredExecutionReason,
    ).toBe(reason);
    expect(new LocalPluginHooks(hostConfig()).deferredExecutionReason).toBeUndefined();
    expect(new LocalPluginHooks().deferredExecutionReason).toBeUndefined();
  });
});

describe('LocalPluginHooks instance lifecycle', () => {
  it('configures nothing on the coordinator for a bare test bag', () => {
    const configure = vi.spyOn(PluginHookCoordinator.prototype, 'configureObservability');
    const setResolver = vi.spyOn(PluginHookCoordinator.prototype, 'setEnabledPluginResolver');
    const setFence = vi.spyOn(PluginHookCoordinator.prototype, 'setSessionEndFence');

    const hooks = new LocalPluginHooks();

    expect(hooks.coordinator).toBeInstanceOf(PluginHookCoordinator);
    expect(configure).not.toHaveBeenCalled();
    expect(setResolver).not.toHaveBeenCalled();
    expect(setFence).not.toHaveBeenCalled();
  });

  it('gives every instance its own coordinator and binds the Host fence', () => {
    const setFence = vi.spyOn(PluginHookCoordinator.prototype, 'setSessionEndFence');
    const sessionEndFence = { run: vi.fn(async () => ({ status: 'executed' as const })) };
    const first = new LocalPluginHooks(hostConfig({ sessionEndFence }));
    const second = new LocalPluginHooks(hostConfig());

    expect(first.coordinator).not.toBe(second.coordinator);
    expect(setFence).toHaveBeenCalledWith(sessionEndFence);
  });

  it('delegates enablement, session start marks, deactivation, session end, and disposal', async () => {
    const setResolver = vi.spyOn(PluginHookCoordinator.prototype, 'setEnabledPluginResolver');
    const hooks = new LocalPluginHooks(hostConfig({ enabledPluginNames: () => new Set(['demo']) }));
    const markNext = vi.spyOn(hooks.coordinator, 'markNextSessionStart');
    const deactivate = vi.spyOn(hooks.coordinator, 'deactivatePlugin');
    const endSession = vi.spyOn(hooks.coordinator, 'endSession').mockResolvedValue({
      decision: { decision: 'allow' },
      diagnostics: [],
    });
    const dispose = vi.spyOn(hooks.coordinator, 'dispose').mockResolvedValue();

    hooks.markNextSessionStart('session-1', 'fork');
    hooks.deactivatePlugin('demo');
    await hooks.endSession('session-1', 'archive', new Set(['demo']));
    await hooks.endSession('session-1', 'clear');
    await hooks.dispose();

    expect(setResolver.mock.calls.at(-1)?.[0]?.()).toEqual(new Set(['demo']));
    expect(markNext).toHaveBeenCalledWith('session-1', 'fork');
    expect(deactivate).toHaveBeenCalledWith('demo');
    expect(endSession).toHaveBeenCalledWith('session-1', 'archive', undefined, new Set(['demo']));
    expect(endSession).toHaveBeenLastCalledWith('session-1', 'clear', undefined, undefined);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('creates vendor transcripts through the Host factory and rejects without one', async () => {
    const transcript = {
      path: '/vendor/compatible.jsonl',
      codexPath: '/vendor/codex.jsonl',
      apply: vi.fn(async () => undefined),
      cleanup: vi.fn(async () => undefined),
    };
    const createTranscript = vi.fn(async () => transcript);
    const input = { sessionId: 'session-1', cwd: '/workspace', messages: [] };

    await expect(
      new LocalPluginHooks(hostConfig({ createTranscript })).createTranscript(input),
    ).resolves.toBe(transcript);
    expect(createTranscript).toHaveBeenCalledWith(input);
    await expect(new LocalPluginHooks(hostConfig()).createTranscript(input)).rejects.toThrow(
      'No Host Plugin Hook transcript factory.',
    );
    await expect(new LocalPluginHooks().createTranscript(input)).rejects.toThrow(
      'No Host Plugin Hook transcript factory.',
    );
  });

  it('bounds root and descendant aborts and ignores individual abort failures', async () => {
    const hooks = new LocalPluginHooks();
    vi.spyOn(hooks.coordinator, 'activeExecutionSessionIds').mockReturnValue(['root', 'child']);
    const abortSession = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('already stopped'));

    await expect(hooks.abortSessionTurn('root', abortSession)).resolves.toBeUndefined();
    expect(abortSession.mock.calls).toEqual([['root'], ['child']]);
  });

  it('ends every session after a bounded logout abort and also supports logout without abort', async () => {
    vi.useFakeTimers();
    const hooks = new LocalPluginHooks();
    vi.spyOn(hooks.coordinator, 'activeExecutionSessionIds').mockReturnValue(['slow']);
    const endAll = vi.spyOn(hooks.coordinator, 'endAllSessions').mockResolvedValue();
    const abortSession = vi.fn(() => new Promise<void>(() => undefined));

    const pending = hooks.endAllForLogout(new Set(['demo']), abortSession);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toBeUndefined();
    expect(abortSession).toHaveBeenCalledWith('slow');
    expect(endAll).toHaveBeenCalledWith('logout', undefined, new Set(['demo']));

    await hooks.endAllForLogout();
    expect(endAll).toHaveBeenLastCalledWith('logout', undefined, undefined);
  });
});

describe('local turn config hooks', () => {
  it('loads config hooks fail-open and keeps their owners in SessionEnd sets', async () => {
    const handler = {
      kind: 'command' as const,
      sourceFormat: 'MINIMAX' as const,
      origin: 'user' as const,
      pluginName: '@user/h_1',
      pluginRoot: '/data',
      pluginDataDir: '/data/v2/hook-data/user',
      activationKey: 'h_1',
      sourcePath: '/data/hooks.json',
      event: 'Stop' as const,
      command: 'true',
      timeoutMs: 5_000,
      declarationOrder: 0,
    };
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('unreadable'))
      .mockResolvedValueOnce([handler]);
    const setResolver = vi.spyOn(PluginHookCoordinator.prototype, 'setEnabledPluginResolver');
    const hooks = new LocalPluginHooks(
      hostConfig({
        configSource: { load, enabledOwnerNames: () => new Set(['@user/h_1']) },
        enabledPluginNames: () => new Set(['demo']),
      }),
    );
    const endSession = vi.spyOn(hooks.coordinator, 'endSession').mockResolvedValue({
      decision: { decision: 'allow' },
      diagnostics: [],
    });

    await expect(hooks.loadConfigHooks({ workspaceDir: '' })).resolves.toEqual([]);
    expect(load).not.toHaveBeenCalled();
    await expect(hooks.loadConfigHooks({ workspaceDir: '/repo' })).resolves.toEqual([]);
    await expect(
      hooks.loadConfigHooks({
        workspaceDir: '/repo/.worktrees/a',
        isDefaultWorkspace: true,
        runLocation: { parentRepoDir: '/repo' },
      }),
    ).resolves.toEqual([handler]);
    expect(load).toHaveBeenLastCalledWith({
      workspaceDir: '/repo/.worktrees/a',
      parentRepoDir: '/repo',
      isDefaultWorkspace: true,
    });

    expect(setResolver.mock.calls.at(-1)?.[0]?.()).toEqual(new Set(['demo', '@user/h_1']));
    await hooks.endSession('session-1', 'archive', new Set(['demo']));
    expect(endSession).toHaveBeenCalledWith(
      'session-1',
      'archive',
      undefined,
      new Set(['demo', '@user/h_1']),
    );
  });

  it('loads no config hooks without a Host config source', async () => {
    await expect(
      new LocalPluginHooks().loadConfigHooks({ workspaceDir: '/repo' }),
    ).resolves.toEqual([]);
  });

  it('names config hook owners without presenting them as Plugins', async () => {
    const appendEvents = vi.fn<PiEventWriter['appendEvents']>().mockResolvedValue(undefined);
    const reporter = createLocalPluginHookEventReporter({
      writer: { appendEvents, pushRuntime: vi.fn() },
      sessionId: 'owner-session',
      turnId: 'owner-turn',
    });
    const diagnostic = (pluginName: string, code: 'HOOK_TIMEOUT' | 'HOOK_PROCESS_EXITED') => ({
      code,
      pluginName,
      event: 'Stop' as const,
      sourcePath: '/hooks.json',
      declarationOrder: 0,
    });
    await emitLocalPluginHookWarnings({
      reporter,
      sessionId: 'owner-session',
      turnId: 'owner-turn',
      event: 'Stop',
      result: {
        decision: { decision: 'allow' },
        diagnostics: [
          diagnostic('@user/h_1', 'HOOK_TIMEOUT'),
          diagnostic('@project/abc/h_2', 'HOOK_PROCESS_EXITED'),
        ],
      },
    });
    const serialized = JSON.stringify(appendEvents.mock.calls);
    expect(serialized).toContain('A user Hook timed out');
    expect(serialized).toContain('A project Hook could not complete');
    expect(serialized).not.toContain('Plugin \\"@user');
  });
});

describe('local turn Plugin Hook admission recovery', () => {
  it('returns from logout at the absolute foreground deadline while SessionEnd continues', async () => {
    vi.useFakeTimers();
    const hooks = new LocalPluginHooks();
    let finishSessionEnd!: () => void;
    const endAllCompletion = new Promise<void>((resolve) => {
      finishSessionEnd = resolve;
    });
    const endAll = vi.spyOn(hooks.coordinator, 'endAllSessions').mockReturnValue(endAllCompletion);
    let backgroundFinished = false;
    void endAllCompletion.then(() => {
      backgroundFinished = true;
    });

    const foreground = hooks.endAllForLogout(new Set(['demo']));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(backgroundFinished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(foreground).resolves.toBeUndefined();
    expect(endAll).toHaveBeenCalledWith('logout', undefined, new Set(['demo']));

    finishSessionEnd();
    await vi.runAllTicks();
    expect(backgroundFinished).toBe(true);
  });

  it('restores the prior SessionEnd reporter when ownership activation rolls back', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-hook-reporter-'));
    try {
      const hooks = new LocalPluginHooks(
        hostConfig({ enabledPluginNames: () => new Set(['reporter-plugin']) }),
      );
      const script = join(root, 'session-end.mjs');
      await writeFile(script, 'setInterval(() => undefined, 1_000)');
      const handler = {
        kind: 'command' as const,
        sourceFormat: 'MINIMAX' as const,
        pluginName: 'reporter-plugin',
        pluginRoot: root,
        sourcePath: 'hooks/hooks.json',
        event: 'SessionEnd' as const,
        command: `${process.execPath} ${script}`,
        timeoutMs: 25,
        declarationOrder: 0,
      };
      const oldAppend = vi.fn(async () => undefined);
      const newAppend = vi.fn(async () => undefined);
      const turnInput = (turnId: string, appendEvents: typeof oldAppend): LocalTurnExecutionInput =>
        ({
          lease: { sessionId: 'session-reporter-rollback', turnId },
          pluginHooks: [handler],
          pluginHookEventReporter: createLocalPluginHookEventReporter({
            writer: { appendEvents, pushRuntime: vi.fn() },
            sessionId: 'session-reporter-rollback',
            turnId,
          }),
          session: { workspaceDir: root },
          canonicalUserInput: { text: 'hello' },
          history: { messages: [] },
        }) as unknown as LocalTurnExecutionInput;

      const first = await hooks.beginTurn(turnInput('turn-old', oldAppend));
      await first.transaction.commit();
      hooks.coordinator.completeTurn('session-reporter-rollback');

      const failed = await hooks.beginTurn(turnInput('turn-failed', newAppend));
      await failed.transaction.rollback();
      await hooks.endSession('session-reporter-rollback', 'archive');

      expect(JSON.stringify(oldAppend.mock.calls)).toContain('HOOK_TIMEOUT');
      expect(JSON.stringify(newAppend.mock.calls)).not.toContain('HOOK_TIMEOUT');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps no SessionEnd reporter when the Host retains none and logs counts only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-hook-no-reporter-'));
    try {
      const warn = vi.fn();
      const hooks = new LocalPluginHooks(
        hostConfig({
          enabledPluginNames: () => new Set(['reporter-plugin']),
          retainSessionEndReporter: false,
          logger: { warn },
        }),
      );
      const script = join(root, 'session-end.mjs');
      await writeFile(script, 'setInterval(() => undefined, 1_000)');
      const appendEvents = vi.fn(async () => undefined);
      const admitted = await hooks.beginTurn({
        lease: { sessionId: 'session-no-reporter', turnId: 'turn-1' },
        pluginHooks: [
          {
            kind: 'command' as const,
            sourceFormat: 'MINIMAX' as const,
            pluginName: 'reporter-plugin',
            pluginRoot: root,
            sourcePath: 'hooks/hooks.json',
            event: 'SessionEnd' as const,
            command: `${process.execPath} ${script}`,
            timeoutMs: 25,
            declarationOrder: 0,
          },
        ],
        pluginHookEventReporter: createLocalPluginHookEventReporter({
          writer: { appendEvents, pushRuntime: vi.fn() },
          sessionId: 'session-no-reporter',
          turnId: 'turn-1',
        }),
        session: { workspaceDir: root },
        canonicalUserInput: { text: 'hello' },
        history: { messages: [] },
      } as unknown as LocalTurnExecutionInput);
      await admitted.transaction.commit();
      hooks.coordinator.completeTurn('session-no-reporter');

      await hooks.endSession('session-no-reporter', 'archive');

      expect(JSON.stringify(appendEvents.mock.calls)).not.toContain('HOOK_TIMEOUT');
      expect(warn).toHaveBeenCalledWith(
        {
          sessionId: 'session-no-reporter',
          event: 'SessionEnd',
          diagnostics: 1,
          systemMessage: false,
        },
        'Plugin Hook SessionEnd output has no turn to report to.',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
