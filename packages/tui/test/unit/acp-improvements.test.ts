import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import * as acp from '@agentclientprotocol/sdk';
import { SessionActivityKind, SessionActivityState } from '@mavis/local-runtime-v2/cli-service';
import { describe, expect, it, vi } from 'vitest';

import { createTuiAcpAgent } from '../../src/acp/agent.js';
import { TUI_ACP_AVAILABLE_COMMANDS } from '../../src/acp/commands.js';
import type { TuiAcpRuntime } from '../../src/acp/runtime.js';
import { configureTuiRuntimeEnvironment } from '../../src/cli/environment.js';
import { runTuiCli } from '../../src/cli/main.js';
import { createTuiProgram } from '../../src/cli/program.js';
import { runTuiAcpCommand } from '../../src/cli/run-acp-command.js';
import { getTuiDataDirPath, prepareTuiDataDir, resolveDefaultTuiDataDir } from '../../src/runtime/data-dir.js';
import { projectTuiContextSnapshot } from '../../src/runtime/projections/context-snapshot.js';
import type { TuiStreamEvent } from '../../src/runtime/stream-events.js';
import type { TuiRuntimeEvent } from '../../src/types/runtime-events.js';
import type { TuiModel } from '../../src/types/runtime-models.js';

type AcpTestConnection = Parameters<Parameters<ReturnType<typeof acp.client>['connectWith']>[1]>[0];

function createHarness(
  options: {
    models?: readonly TuiModel[];
    canFork?: boolean;
    sideAnswer?: string;
    emitSidePermissionAsk?: boolean;
  } = {},
) {
  const runtimeListeners = new Set<(event: TuiRuntimeEvent) => void>();
  const emitRuntimeEvent = (event: TuiRuntimeEvent) => {
    for (const listener of runtimeListeners) listener(event);
  };

  let sessionSeq = 0;
  const currentModels: TuiModel[] = [
    ...(options.models ?? [
      {
        providerId: 'minimax',
        modelId: 'MiniMax-M4',
        displayName: 'MiniMax M4',
        selected: true,
        variant: 'thinking',
        supportedVariants: ['thinking'],
        thinkingConfig: { mode: 'forced_on', defaultValue: 'high' },
        effortOptions: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
        thinking: { effort: 'high' },
        contextLimit: 400_000,
        contextWindowOptions: [400_000, 1_000_000],
        contextWindowOptionHints: { '1000000': 'higher_usage' },
      },
      {
        providerId: 'minimax',
        modelId: 'MiniMax-M2.7',
        displayName: 'MiniMax M2.7',
        selected: false,
        contextLimit: 200_000,
        contextWindowOptions: [200_000],
      },
    ]),
  ];

  const sessionModels = new Map<
    string,
    {
      providerId: string;
      modelId: string;
      variant?: string;
      contextLimit?: number;
      thinking?: { effort?: string };
    }
  >();
  const runGates = new Map<string, { promise: Promise<void>; release: () => void }>();
  const holdTurn = (turnKey: string) => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    runGates.set(turnKey, { promise, release });
    return () => release();
  };

  const createSession = vi.fn(
    async (input: {
      workspaceDir: string;
      sessionId?: string;
      parentSessionId?: string;
      visibility?: 'visible' | 'hidden';
      purpose?: string;
      title?: string;
    }) => {
      const sessionId = input.sessionId ?? `session-${String(++sessionSeq)}`;
      if (input.parentSessionId) {
        emitRuntimeEvent({
          type: 'session.created',
          timestampMs: Date.now(),
          source: 'runtime',
          sessionId,
          parentSessionId: input.parentSessionId,
        });
      }
      return {
        sessionId,
        workspaceDir: input.workspaceDir,
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        ...(input.visibility ? { visibility: input.visibility } : {}),
        ...(input.purpose ? { purpose: input.purpose } : {}),
        ...(input.title ? { title: input.title } : {}),
      };
    },
  );

  const deleteSession = vi.fn(async (sessionId: string) => {
    emitRuntimeEvent({
      type: 'session.deleted',
      timestampMs: Date.now(),
      source: 'runtime',
      sessionId,
    });
  });

  const selectModel = vi.fn(async () => true);
  const selectSessionModel = vi.fn(async (selection, sessionId: string) => {
    const prev = sessionModels.get(sessionId);
    const sameModel =
      prev?.providerId === selection.providerId && prev?.modelId === selection.modelId;
    const catalog = currentModels.find(
      (m) => m.providerId === selection.providerId && m.modelId === selection.modelId,
    );
    if (!catalog) return false;
    if (
      selection.contextLimit !== undefined &&
      catalog.contextWindowOptions &&
      !catalog.contextWindowOptions.includes(selection.contextLimit)
    ) {
      return false;
    }
    sessionModels.set(sessionId, {
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(selection.variant !== undefined
        ? { variant: selection.variant }
        : sameModel && prev?.variant !== undefined
          ? { variant: prev.variant }
          : {}),
      contextLimit:
        selection.contextLimit ??
        (sameModel ? prev?.contextLimit : undefined) ??
        catalog.contextLimit,
      thinking: selection.thinking ?? (sameModel ? prev?.thinking : catalog.thinking),
    });
    return true;
  });

  const listModels = vi.fn(async (sessionId?: string) => {
    const stored = sessionId ? sessionModels.get(sessionId) : undefined;
    if (!stored) return currentModels.map((m) => ({ ...m }));
    return currentModels.map((m) => {
      const selected = m.providerId === stored.providerId && m.modelId === stored.modelId;
      return {
        ...m,
        selected,
        ...(selected && stored.contextLimit !== undefined
          ? { contextLimit: stored.contextLimit }
          : {}),
        ...(selected && stored.thinking ? { thinking: stored.thinking } : {}),
      };
    });
  });

  const getSession = vi.fn(async (sessionId: string) => {
    const stored = sessionModels.get(sessionId);
    return {
      sessionId,
      workspaceDir: '/workspace',
      ...(stored ? { model: stored } : {}),
    };
  });

  const sendCalls: Array<{ sessionId: string; content: string; turnId: string }> = [];
  const replyPermission = vi.fn(async () => true);
  const replyQuestionnaire = vi.fn(async () => true);
  const dismissQuestionnaire = vi.fn(async () => true);

  const runtime = {
    newSessionId: vi.fn(() => `reserved-${String(++sessionSeq)}`),
    createSession,
    configureSessionMcpServers: vi.fn(async () => undefined),
    clearSessionMcpServers: vi.fn(async () => undefined),
    deleteSession,
    listSessionPage: vi.fn(async () => ({ sessions: [], hasMore: false })),
    getSession,
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    getAccountStatus: vi.fn(async () => ({ status: 'ready' as const, warnings: [] })),
    getRuntimeDiagnostics: vi.fn(async () => ({ warnings: [] })),
    getContextSnapshot: vi.fn(async () =>
      projectTuiContextSnapshot({
        active: false,
        model: { providerId: 'minimax', modelId: 'MiniMax-M4', contextLimit: 400_000 },
        messages: [
          {
            rawJson: JSON.stringify({
              context_usage: {
                context_window_tokens: 400_000,
                used_tokens: 20_000,
                total_count_source: 'PROVIDER_USAGE_ANCHORED',
                components: [{ kind: 'MESSAGES', tokens: 20_000 }],
              },
            }),
          },
        ],
      }),
    ),
    getSessionUsage: vi.fn(async () => ({ summary: { totalTokens: 20_000, costUsd: 0.05 } })),
    listSkills: vi.fn(async () => ({ skills: [] })),
    listMcpServers: vi.fn(async () => []),
    requestCompaction: vi.fn(async () => ({ success: true })),
    getPlanModeCapabilities: vi.fn(async () => ({ entryEnabled: true })),
    getPermissionMode: vi.fn(async () => 'default' as const),
    setPermissionMode: vi.fn(async (mode) => mode),
    steer: vi.fn(),
    listQueuedMessages: vi.fn(async () => []),
    enqueueMessage: vi.fn(async () => ({ itemId: 'q-1', position: 1 })),
    updateQueuedMessageContent: vi.fn(async () => undefined),
    deleteQueuedMessage: vi.fn(async () => undefined),
    steerQueuedMessage: vi.fn(async () => ({ queueItemId: 'q-1', turnId: 't-1' })),
    isGoalEnabled: vi.fn(() => true),
    getGoal: vi.fn(async () => undefined),
    createGoal: vi.fn(),
    patchGoal: vi.fn(),
    clearGoal: vi.fn(async () => true),
    getDelegationSnapshot: vi.fn(async (rootSessionId: string) => ({
      schemaVersion: 1 as const,
      rootSessionId,
      members: [],
    })),
    stopDelegation: vi.fn(),
    getActiveRun: vi.fn(async (sessionId: string) => ({
      schemaVersion: 1 as const,
      sessionId,
      state: 'idle' as const,
      actions: { steer: false },
    })),
    getSessionForkOptions: vi.fn(async () => ({
      canFork: options.canFork ?? true,
      worktreeVisible: false,
      worktreeEligible: false,
    })),
    forkSession: vi.fn(),
    getSessionActivity: vi.fn(async () => ({
      state: SessionActivityState.Idle,
      items: [],
    })),
    sendMessage: vi.fn(async function* (req, signal?: AbortSignal): AsyncGenerator<TuiStreamEvent> {
      const targetSessionId = String(req.id ?? '');
      const text = String(req.message ?? req.content ?? '');
      const turnId = String(req.turnId ?? 'turn-1');
      sendCalls.push({ sessionId: targetSessionId, content: text, turnId });
      const gate = runGates.get(text) ?? runGates.get(targetSessionId);
      if (gate) {
        await Promise.race([
          gate.promise,
          new Promise<void>((resolve) =>
            signal?.addEventListener('abort', () => resolve(), { once: true }),
          ),
        ]);
        if (signal?.aborted) {
          yield { type: 'session-status', status: 'aborted', turnId };
          return;
        }
      }
      if (targetSessionId.startsWith('session-') && options.emitSidePermissionAsk) {
        emitRuntimeEvent({
          type: 'permission.ask',
          timestampMs: Date.now(),
          source: 'runtime',
          sessionId: targetSessionId,
          request: {
            requestId: 'side-perm-1',
            sessionId: targetSessionId,
            agentName: 'mavis',
            toolName: 'write',
            allowAlwaysSupported: false,
          },
        });
      }
      const replyText = targetSessionId.startsWith('session-')
        ? (options.sideAnswer ?? `Side answer: ${text}`)
        : `Main answer: ${text}`;
      yield {
        type: 'delta',
        messageId: `msg-${turnId}`,
        role: 'assistant',
        content: replyText,
        turnId,
      };
      yield { type: 'session-status', status: 'finished', turnId };
    }),
    abortSession: vi.fn(async (req: { id?: string } | string) => {
      const targetId = typeof req === 'string' ? req : String(req.id ?? '');
      runGates.get(targetId)?.release();
      return true;
    }),
    listModels,
    selectModel,
    selectSessionModel,
    upsertMiniMaxApiKey: vi.fn(async () => undefined),
    replyPermission,
    replyQuestionnaire,
    dismissQuestionnaire,
    watchEvents: vi.fn((signal: AbortSignal) =>
      (async function* () {
        const queue: TuiRuntimeEvent[] = [];
        let wake: (() => void) | undefined;
        const onEvent = (e: TuiRuntimeEvent) => {
          queue.push(e);
          wake?.();
          wake = undefined;
        };
        runtimeListeners.add(onEvent);
        signal.addEventListener(
          'abort',
          () => {
            runtimeListeners.delete(onEvent);
            wake?.();
          },
          { once: true },
        );
        try {
          while (!signal.aborted) {
            const next = queue.shift();
            if (next) {
              yield next;
              continue;
            }
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        } finally {
          runtimeListeners.delete(onEvent);
        }
      })(),
    ),
    watchSessionTurn: vi.fn(() =>
      (async function* () {
        yield { type: 'session-status', status: 'finished' } as const;
      })(),
    ),
  };

  return {
    runtime: runtime as unknown as TuiAcpRuntime,
    emitRuntimeEvent,
    holdTurn,
    sendCalls,
    createSession,
    deleteSession,
    selectModel,
    selectSessionModel,
    replyPermission,
    replyQuestionnaire,
    dismissQuestionnaire,
  };
}

async function openMaterializedSession(connection: AcpTestConnection) {
  const session = await connection.request(acp.methods.agent.session.new, {
    cwd: '/workspace',
    mcpServers: [],
  });
  await connection.request(acp.methods.agent.session.prompt, {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: '/help' }],
  });
  return session;
}

describe('ACP improvements reproduction & regression suite', () => {
  it('1. renders /context and emits usage_update from persisted wire snake_case context_usage', async () => {
    const { runtime } = createHarness();
    const updates: acp.SessionNotification[] = [];
    const agent = createTuiAcpAgent({ runtime, version: '1.2.3' });
    const client = acp
      .client({ name: 'test-client' })
      .onNotification(acp.methods.client.session.update, ({ params }) => updates.push(params));

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Run one turn' }],
      });
      updates.length = 0;
      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: '/context' }],
      });
    });

    const contextText = updates
      .flatMap((u) =>
        u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.type === 'text'
          ? [u.update.content.text]
          : [],
      )
      .join('');
    expect(contextText).toContain('Budget: 20,000 / 400,000 tokens (5%)');
  });

  it('2. falls back to session/request_permission for ask_user steps with allowOther: true (#645)', async () => {
    const { runtime, emitRuntimeEvent, replyQuestionnaire, dismissQuestionnaire } = createHarness();
    const permissionRequests: acp.RequestPermissionRequest[] = [];
    const agent = createTuiAcpAgent({ runtime, version: '1.2.3' });
    const client = acp
      .client({ name: 'paseo-like-client' })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        permissionRequests.push(params);
        const firstOption = params.options[0];
        return {
          outcome: {
            outcome: 'selected',
            optionId: firstOption!.optionId,
          },
        };
      });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await openMaterializedSession(connection);

      emitRuntimeEvent({
        type: 'questionnaire.ask',
        timestampMs: 1,
        source: 'runtime',
        sessionId: session.sessionId,
        agentName: 'mavis',
        request: {
          schemaVersion: 1,
          id: 'ask-allow-other-1',
          requester: { sessionId: session.sessionId, agentName: 'mavis' },
          presentation: { replaceComposer: false, showProgress: false, allowBackNavigation: false },
          steps: [
            {
              id: 'direction',
              question: 'Pick deployment direction',
              selectionMode: 'single',
              options: [
                { id: 'inplace', label: 'Update in place' },
                { id: 'newsite', label: 'Create new site' },
              ],
              allowOther: true,
              otherPlaceholder: 'Custom option',
              required: true,
            },
            {
              id: 'visibility',
              question: 'Pick visibility',
              selectionMode: 'single',
              options: [
                { id: 'public', label: 'Public' },
                { id: 'private', label: 'Private' },
              ],
              allowOther: true,
              otherPlaceholder: 'Custom visibility',
              required: true,
            },
          ],
        },
      });

      await vi.waitFor(() => expect(replyQuestionnaire).toHaveBeenCalledOnce());
      expect(permissionRequests).toHaveLength(2);
      expect(replyQuestionnaire).toHaveBeenCalledWith('mavis', 'ask-allow-other-1', [
        { stepId: 'direction', selectedOptionIds: ['inplace'] },
        { stepId: 'visibility', selectedOptionIds: ['public'] },
      ]);
      expect(dismissQuestionnaire).not.toHaveBeenCalled();
    });
  });

  it('3. enables PTC by default in runTuiAcpCommand and supports --no-ptc / --ptc on mcode acp', async () => {
    const createRuntime = vi.fn(async () => ({ adapter: {} }));
    const serve = vi.fn(async (opts: { switchRegion: (r: 'cn' | 'en') => Promise<unknown> }) => {
      await opts.switchRegion('en');
    });
    const prevRegion = process.env.MAVIS_REGION;
    process.env.MAVIS_REGION = 'cn';
    try {
      await runTuiAcpCommand(
        '1.2.3',
        {
          processRef: {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            once: vi.fn(),
            off: vi.fn(),
          },
          workspaceDir: () => '/workspace',
          prepareDataDir: async () => '/data',
          createRuntime: createRuntime as never,
          shutdownRuntime: vi.fn(async () => false) as never,
          serve: serve as never,
        },
        undefined,
        undefined,
        false,
      );

      expect(createRuntime).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          surface: 'acp',
          ptcDefaultOn: true,
          ptcLaunchOverride: false,
        }),
      );
      expect(createRuntime).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          surface: 'acp',
          ptcDefaultOn: true,
          ptcLaunchOverride: false,
        }),
      );
    } finally {
      if (prevRegion === undefined) delete process.env.MAVIS_REGION;
      else process.env.MAVIS_REGION = prevRegion;
    }

    const runAcp = vi.fn(async () => undefined);
    const program = createTuiProgram({
      version: '1.2.3',
      launchTui: async () => undefined,
      runExec: async () => undefined,
      runAcp,
      runLogin: async () => undefined,
      runLogout: async () => undefined,
      runUpdate: async () => undefined,
    });
    await program.parseAsync(['node', 'mcode', 'acp', '--no-ptc'], { from: 'node' });
    expect(runAcp).toHaveBeenCalledWith(undefined, undefined, false);
  });

  it('4. exposes session-scoped contextWindow in configOptions and updates it without touching global config (#384)', async () => {
    const { runtime, selectModel, selectSessionModel } = createHarness();
    const updates: acp.SessionNotification[] = [];
    const agent = createTuiAcpAgent({ runtime, version: '1.2.3' });
    const client = acp
      .client({ name: 'zed-client' })
      .onNotification(acp.methods.client.session.update, ({ params }) => updates.push(params));

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [],
      });
      expect(created.configOptions.map((o) => o.id)).toEqual([
        'permissionMode',
        'model',
        'thinkingEffort',
        'contextWindow',
      ]);
      const ctxOpt = created.configOptions.find((o) => o.id === 'contextWindow');
      expect(ctxOpt).toEqual({
        type: 'select',
        id: 'contextWindow',
        name: 'Context window',
        description: 'Sets the context window for the selected model in this Session.',
        category: 'model_config',
        currentValue: '400000',
        options: [
          { value: '400000', name: '400K' },
          {
            value: '1000000',
            name: '1M',
            description: 'Higher usage with this context window.',
          },
        ],
      });

      const updated = await connection.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: 'contextWindow',
        value: '1000000',
      });
      expect(updated.configOptions.find((o) => o.id === 'contextWindow')).toMatchObject({
        currentValue: '1000000',
      });
      expect(updated.configOptions.find((o) => o.id === 'thinkingEffort')).toMatchObject({
        currentValue: 'high',
      });

      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: '/help' }],
      });
      expect(selectSessionModel).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'minimax',
          modelId: 'MiniMax-M4',
          contextLimit: 1_000_000,
        }),
        created.sessionId,
      );
      expect(selectModel).not.toHaveBeenCalled();

      await expect(
        connection.request(acp.methods.agent.session.setConfigOption, {
          sessionId: created.sessionId,
          configId: 'contextWindow',
          value: '2000000',
        }),
      ).rejects.toThrow('Context window is not advertised');
      await expect(
        connection.request(acp.methods.agent.session.setConfigOption, {
          sessionId: created.sessionId,
          configId: 'contextWindow',
          value: '1M',
        }),
      ).rejects.toThrow('Invalid context window');

      const afterSwitch = await connection.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: 'model',
        value: 'minimax/MiniMax-M2.7',
      });
      expect(afterSwitch.configOptions.find((o) => o.id === 'contextWindow')).toBeUndefined();
    });
  });

  it('5. answers _session/side_question and mcode/session/btw mid-turn and /btw when idle without polluting main transcript', async () => {
    const { runtime, holdTurn, createSession, deleteSession, replyPermission, sendCalls } =
      createHarness({
        sideAnswer: 'Port 5321 is the local default.',
        emitSidePermissionAsk: true,
      });
    const releaseMain = holdTurn('Long main task');
    const mainUpdates: acp.SessionNotification[] = [];
    const clientPermissionCalls: unknown[] = [];
    const agent = createTuiAcpAgent({ runtime, version: '1.2.3' });
    const client = acp
      .client({ name: 'zed-client' })
      .onNotification(acp.methods.client.session.update, ({ params }) => mainUpdates.push(params))
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        clientPermissionCalls.push(params);
        return { outcome: { outcome: 'cancelled' } };
      });

    expect(TUI_ACP_AVAILABLE_COMMANDS.some((c) => c.name === 'side')).toBe(true);
    expect(TUI_ACP_AVAILABLE_COMMANDS.some((c) => c.name === 'btw')).toBe(false);

    await client.connectWith(agent, async (connection) => {
      const init = await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      expect(init._meta).toMatchObject({
        sideQuestion: { supported: true },
      });
      const ext = init._meta?.['minimax-code/extensions'] as { methods: string[] };
      expect(ext.methods).toContain('mcode/session/btw');

      const session = await openMaterializedSession(connection);
      mainUpdates.length = 0;

      const runningMain = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Long main task' }],
      });
      await vi.waitFor(() =>
        expect(sendCalls.some((c) => c.content === 'Long main task')).toBe(true),
      );

      const sideResp = await connection.request('_session/side_question', {
        sessionId: session.sessionId,
        question: 'Why port 5321?',
      });
      expect(sideResp).toEqual({ answer: 'Port 5321 is the local default.' });
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          parentSessionId: session.sessionId,
          visibility: 'hidden',
          purpose: 'peek_btw_session',
        }),
      );
      expect(clientPermissionCalls).toHaveLength(0);
      expect(replyPermission).toHaveBeenCalledWith('mavis', 'side-perm-1', 'deny');
      expect(deleteSession).toHaveBeenCalledWith('session-2');
      expect(
        mainUpdates.filter((u) => u.update.sessionUpdate !== 'available_commands_update'),
      ).toHaveLength(0);

      releaseMain();
      await expect(runningMain).resolves.toMatchObject({ stopReason: 'end_turn' });

      const mainSendCountBeforeBtw = sendCalls.filter(
        (c) => c.sessionId === session.sessionId,
      ).length;
      mainUpdates.length = 0;
      const sideSlashResp = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: '/side check primary' }],
      });
      expect(sideSlashResp).toMatchObject({ stopReason: 'end_turn' });
      mainUpdates.length = 0;
      const slashResp = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: '/btw check again' }],
      });
      expect(slashResp).toMatchObject({ stopReason: 'end_turn' });
      expect(sendCalls.filter((c) => c.sessionId === session.sessionId)).toHaveLength(
        mainSendCountBeforeBtw,
      );
      const slashChunks = mainUpdates
        .flatMap((u) =>
          u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.type === 'text'
            ? [u.update.content.text]
            : [],
        )
        .join('');
      expect(slashChunks).toContain('Port 5321 is the local default.');
      expect(deleteSession).toHaveBeenCalledWith('session-3');
    });
  });

  it('6. queues concurrent session/prompt requests in FIFO memory order and supports per-request abort (#574)', async () => {
    const { runtime, holdTurn, sendCalls } = createHarness();
    const releaseFirst = holdTurn('First turn');
    const updates: string[] = [];
    const agent = createTuiAcpAgent({ runtime, version: '1.2.3' });
    const client = acp
      .client({ name: 'orchestrator-client' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        if (
          params.update.sessionUpdate === 'agent_message_chunk' &&
          params.update.content.type === 'text'
        ) {
          updates.push(params.update.content.text);
        }
      });

    await client.connectWith(agent, async (connection) => {
      const init = await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      expect(init._meta).toMatchObject({
        promptQueueing: { supported: true },
      });

      const session = await openMaterializedSession(connection);
      updates.length = 0;

      const p1 = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'First turn' }],
      });
      await vi.waitFor(() => expect(sendCalls.some((c) => c.content === 'First turn')).toBe(true));

      const abortSecond = new AbortController();
      const p2 = connection.request(
        acp.methods.agent.session.prompt,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'Second cancelled turn' }],
        },
        { cancellationSignal: abortSecond.signal },
      );
      const p3 = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Third queued turn' }],
      });

      abortSecond.abort();
      await expect(p2).resolves.toEqual({ stopReason: 'cancelled' });

      releaseFirst();
      await expect(p1).resolves.toMatchObject({ stopReason: 'end_turn' });
      await expect(p3).resolves.toMatchObject({ stopReason: 'end_turn' });

      expect(updates).toEqual(['Main answer: First turn', 'Main answer: Third queued turn']);
    });

    const releaseImgMain = holdTurn('Hold for image budget');
    await client.connectWith(createTuiAcpAgent({ runtime, version: '1.2.3' }), async (conn2) => {
      await conn2.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const s2 = await openMaterializedSession(conn2);
      const active = conn2.request(acp.methods.agent.session.prompt, {
        sessionId: s2.sessionId,
        prompt: [{ type: 'text', text: 'Hold for image budget' }],
      });
      await vi.waitFor(() =>
        expect(sendCalls.some((c) => c.content === 'Hold for image budget')).toBe(true),
      );
      const sixtyMbBase64 = 'A'.repeat(80 * 1024 * 1024);
      const abortImg1 = new AbortController();
      const qImg1 = conn2.request(
        acp.methods.agent.session.prompt,
        {
          sessionId: s2.sessionId,
          prompt: [{ type: 'image', mimeType: 'image/png', data: sixtyMbBase64 }],
        },
        { cancellationSignal: abortImg1.signal },
      );
      await expect(
        conn2.request(acp.methods.agent.session.prompt, {
          sessionId: s2.sessionId,
          prompt: [{ type: 'image', mimeType: 'image/png', data: sixtyMbBase64 }],
        }),
      ).rejects.toThrow(/image attachment bytes/iu);
      abortImg1.abort();
      await expect(qImg1).resolves.toEqual({ stopReason: 'cancelled' });
      releaseImgMain();
      await expect(active).resolves.toMatchObject({ stopReason: 'end_turn' });
    });
  });

  it('7. supports --profile isolation across CLI/ACP, reserves default, rejects traversal, and advertises profile in ACP initialize (#391)', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'mcode-profile-home-'));
    try {
      const workEnv: Record<string, string | undefined> = {};
      const workDir = await prepareTuiDataDir({
        profile: 'work',
        homeDir: fakeHome,
        environment: workEnv,
        configureRuntimeEnvironment: ({ dataDir }) => {
          workEnv.MINIMAX_DATA_DIR = dataDir;
          return { region: 'cn', buildEnv: 'prod' };
        },
      } as never);
      expect(workDir).toBe(join(fakeHome, '.minimax-work'));

      const defaultEnv: Record<string, string | undefined> = {};
      const defaultDir = await prepareTuiDataDir({
        profile: 'default',
        homeDir: fakeHome,
        environment: defaultEnv,
        configureRuntimeEnvironment: ({ dataDir }) => {
          defaultEnv.MINIMAX_DATA_DIR = dataDir;
          return { region: 'cn', buildEnv: 'prod' };
        },
      } as never);
      expect(defaultDir).toBe(join(fakeHome, '.minimax'));

      await expect(
        prepareTuiDataDir({
          profile: '../escape',
          homeDir: fakeHome,
          environment: {},
        } as never),
      ).rejects.toThrow(/profile/iu);

      const explicitDir = await prepareTuiDataDir({
        profile: 'work',
        homeDir: fakeHome,
        environment: { MINIMAX_DATA_DIR: join(fakeHome, 'custom-dir') },
        configureRuntimeEnvironment: () => ({ region: 'cn', buildEnv: 'prod' }),
      } as never);
      expect(explicitDir).toBe(join(fakeHome, 'custom-dir'));

      const nestedDir = await prepareTuiDataDir({
        profile: 'work',
        homeDir: fakeHome,
        environment: {
          MINIMAX_DATA_DIR: join(fakeHome, '.minimax'),
          __MAVIS_RUNTIME_MANAGED: '1',
        },
        configureRuntimeEnvironment: () => ({ region: 'cn', buildEnv: 'prod' }),
      });
      expect(nestedDir).toBe(join(fakeHome, '.minimax-work'));
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }

    const { runtime } = createHarness();
    const agent = createTuiAcpAgent({ runtime, version: '1.2.3', profile: 'work' } as never);
    const client = acp.client({ name: 'editor-client' });
    await client.connectWith(agent, async (connection) => {
      const init = await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { auth: { terminal: true } },
      });
      expect(init._meta).toMatchObject({ 'minimax-code/profile': 'work' });
      const cnLogin = init.authMethods?.find((m) => m.id === 'minimax-code-login');
      expect(cnLogin).toMatchObject({
        args: ['login', '--region', 'cn', '--profile', 'work'],
      });
    });

    const seenEnvMavisProfiles: Array<string | undefined> = [];
    const seenResolvedDirs: string[] = [];
    const seenAcpProfiles: Array<string | undefined> = [];
    const makeProgram = () =>
      createTuiProgram({
        version: '1.2.3',
        launchTui: async () => undefined,
        runExec: async () => undefined,
        runAcp: async (_lane, _overrides, _ptc, profile) => {
          seenEnvMavisProfiles.push(process.env.MAVIS_PROFILE);
          seenAcpProfiles.push(profile);
          seenResolvedDirs.push(
            await prepareTuiDataDir({
              homeDir: join('/Users', 'example'),
              environment: {
                MINIMAX_PROFILE: 'personal',
                MAVIS_PROFILE: 'legacy-ignored',
              } as never,
              configureRuntimeEnvironment: () => ({ region: 'cn', buildEnv: 'prod' }),
            }),
          );
        },
        runLogin: async () => undefined,
        runLogout: async () => undefined,
        runUpdate: async () => undefined,
      });
    const prevMavisProfile = process.env.MAVIS_PROFILE;
    try {
      delete process.env.MAVIS_PROFILE;
      await makeProgram().parseAsync(['node', 'mcode', 'acp', '--profile', 'work'], {
        from: 'node',
      });
      await makeProgram().parseAsync(['node', 'mcode', '--profile', 'team-2', 'acp'], {
        from: 'node',
      });
      expect(seenEnvMavisProfiles).toEqual([undefined, undefined]);
      expect(seenAcpProfiles).toEqual(['work', 'team-2']);
      expect(seenResolvedDirs).toEqual([
        join('/Users', 'example', '.minimax-work'),
        join('/Users', 'example', '.minimax-team-2'),
      ]);
    } finally {
      if (prevMavisProfile === undefined) delete process.env.MAVIS_PROFILE;
      else process.env.MAVIS_PROFILE = prevMavisProfile;
    }
  });

  it('8. aborts /btw slash execution on session/cancel, aborts _session/side_question on parent session/close, forwards client MCP overlay, and excludes side sessions from main prompt settlement', async () => {
    const { runtime, holdTurn, deleteSession, sendCalls } = createHarness({
      sideAnswer: 'Side answer ok',
    });
    const configureMcp = runtime.configureSessionMcpServers as ReturnType<typeof vi.fn>;
    const abortSession = runtime.abortSession as ReturnType<typeof vi.fn>;
    const getSessionActivity = runtime.getSessionActivity as ReturnType<typeof vi.fn>;

    const agent = createTuiAcpAgent({
      runtime,
      version: '1.2.3',
      settle: { maxWaitMs: 250, pollMs: 30 },
    });
    const client = acp.client({ name: 'cancel-side-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await connection.request(acp.methods.agent.session.new, {
        cwd: '/workspace',
        mcpServers: [{ name: 'editor-mcp', command: 'node', args: ['mcp.js'], env: [] }],
      });
      await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Warmup main turn' }],
      });

      // (a) Slash /btw cancelled via session/cancel aborts immediately without waiting for model release
      holdTurn('slow slash btw');
      const slashBtw = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: '/btw slow slash btw' }],
      });
      await vi.waitFor(() =>
        expect(sendCalls.some((c) => c.content === 'slow slash btw')).toBe(true),
      );
      await connection.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
      await expect(slashBtw).resolves.toEqual({ stopReason: 'cancelled' });
      expect(abortSession).toHaveBeenCalled();
      expect(deleteSession).toHaveBeenCalledWith('session-2');

      // (b) Main prompt finishes while concurrent _session/side_question child is still Running in GetSessionActivity
      const releaseSide = holdTurn('concurrent side while main settles');
      const sideInFlight = connection.request('_session/side_question', {
        sessionId: session.sessionId,
        question: 'concurrent side while main settles',
      });
      await vi.waitFor(() =>
        expect(
          sendCalls.some((c) => c.content === 'concurrent side while main settles'),
        ).toBe(true),
      );
      const sideChildId = sendCalls.find(
        (c) => c.content === 'concurrent side while main settles',
      )!.sessionId;
      expect(configureMcp).toHaveBeenCalledWith(
        sideChildId,
        expect.arrayContaining([expect.objectContaining({ name: 'editor-mcp' })]),
      );

      getSessionActivity.mockImplementation(async () => ({
        state: SessionActivityState.Running,
        items: [
          {
            kind: SessionActivityKind.Turn,
            sessionId: sideChildId,
            refId: 'side-turn-1',
            status: 'running',
          },
        ],
      }));

      getSessionActivity.mockClear();
      const quickMain = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Quick main turn' }],
      });
      expect(quickMain.stopReason).toBe('end_turn');
      expect(getSessionActivity).toHaveBeenCalledTimes(1);
      getSessionActivity.mockImplementation(async () => ({
        state: SessionActivityState.Idle,
        items: [],
      }));

      // (c) Closing parent session aborts the in-flight _session/side_question and deletes side child
      void sideInFlight.catch(() => undefined);
      await connection.request(acp.methods.agent.session.close, {
        sessionId: session.sessionId,
      });
      await expect(sideInFlight).rejects.toThrow(/cancel/iu);
      expect(deleteSession).toHaveBeenCalledWith(sideChildId);
      releaseSide();
    });
  });

  it('9. cancels queued session/prompt waiters on session/cancel while allowing prompts sent after cancel to run', async () => {
    const { runtime, holdTurn, sendCalls } = createHarness();
    holdTurn('Turn A');
    const agent = createTuiAcpAgent({ runtime, version: '1.2.3' });
    const client = acp.client({ name: 'queue-cancel-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await openMaterializedSession(connection);

      const pA = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Turn A' }],
      });
      await vi.waitFor(() => expect(sendCalls.some((c) => c.content === 'Turn A')).toBe(true));

      const pB = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Queued B' }],
      });
      const pC = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Queued C' }],
      });

      await connection.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });

      await expect(pA).resolves.toMatchObject({ stopReason: 'cancelled' });
      await expect(pB).resolves.toEqual({ stopReason: 'cancelled' });
      await expect(pC).resolves.toEqual({ stopReason: 'cancelled' });
      expect(sendCalls.some((c) => c.content === 'Queued B')).toBe(false);
      expect(sendCalls.some((c) => c.content === 'Queued C')).toBe(false);

      // A new prompt submitted AFTER session/cancel runs normally
      const pD = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Fresh D after cancel' }],
      });
      expect(pD).toMatchObject({ stopReason: 'end_turn' });
      expect(sendCalls.some((c) => c.content === 'Fresh D after cancel')).toBe(true);
    });
  });

  it('10. does not leak promptCancelLatches across admission cancel and allows healthy sessions when other sessions exhaust detached lifecycles', async () => {
    const { runtime, sendCalls } = createHarness();
    const requestCompaction = runtime.requestCompaction as ReturnType<typeof vi.fn>;
    const listMessagePage = runtime.listMessagePage as ReturnType<typeof vi.fn>;
    let releaseCompact!: () => void;
    requestCompaction.mockImplementationOnce(
      () =>
        new Promise<{ success: boolean }>((resolve) => {
          releaseCompact = () => resolve({ success: true });
        }),
    );

    const agent = createTuiAcpAgent({ runtime, version: '1.2.3' });
    const client = acp.client({ name: 'latch-and-quota-client' });

    await client.connectWith(agent, async (connection) => {
      await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await openMaterializedSession(connection);

      // Start /compact (runs in admission before active.activePrompt is set)
      const compactPrompt = connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: '/compact' }],
      });
      await vi.waitFor(() => expect(requestCompaction).toHaveBeenCalledOnce());

      // Cancel while activePrompt is undefined; once the notification lands, resolve /compact and send a new prompt in the same tick
      await connection.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
      await new Promise((r) => setTimeout(r, 15));
      releaseCompact();
      await expect(compactPrompt).resolves.toEqual({ stopReason: 'cancelled' });

      const immediateFollowup = await connection.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Same-tick followup' }],
      });
      expect(immediateFollowup).toMatchObject({ stopReason: 'end_turn' });
      expect(sendCalls.some((c) => c.content === 'Same-tick followup')).toBe(true);

      // Exhaust per-session detached lifecycles across 16 stalled sessions (16 * 2 = 32), then verify session 17 still loads
      listMessagePage.mockImplementation((id: string) =>
        id === 'healthy-session-17'
          ? Promise.resolve({ messages: [], hasMore: false })
          : new Promise(() => undefined),
      );
      for (let i = 1; i <= 16; i += 1) {
        const sid = `stalled-session-${String(i)}`;
        for (let g = 0; g < 2; g += 1) {
          const load = connection.request(acp.methods.agent.session.load, {
            sessionId: sid,
            cwd: '/workspace',
            mcpServers: [],
          });
          void load.catch(() => undefined);
          await vi.waitFor(() =>
            expect(listMessagePage.mock.calls.filter((c) => c[0] === sid)).toHaveLength(g + 1),
          );
          await connection.request(acp.methods.agent.session.close, { sessionId: sid });
        }
      }

      await expect(
        connection.request(acp.methods.agent.session.load, {
          sessionId: 'healthy-session-17',
          cwd: '/workspace',
          mcpServers: [],
        }),
      ).resolves.toMatchObject({ modes: expect.any(Object) });
    });
  });

  it('11. preserves git auto-detected branch profile across startup configureTuiRuntimeEnvironment + prepareTuiDataDir and forwards profile through runTuiCli', async () => {
    const prevMinimaxDir = process.env.MINIMAX_DATA_DIR;
    const prevMavisDir = process.env.MAVIS_DATA_DIR;
    const prevMinimaxProfile = process.env.MINIMAX_PROFILE;
    const prevRegion = process.env.MAVIS_REGION;
    try {
      delete process.env.MINIMAX_DATA_DIR;
      delete process.env.MAVIS_DATA_DIR;
      delete process.env.MINIMAX_PROFILE;

      const devHome = join(tmpdir(), 'mcode-dev-home');
      const longAutoBranch =
        'fix-rc-ask-user-questionnaire-recovery-after-desktop-runtime-restart-extra-long';
      expect(longAutoBranch.length).toBeGreaterThan(64);

      // Simulate @mavis/config getProfile(): returns >64-char git branch profile only while MINIMAX_DATA_DIR is unset
      const simulatedGetProfile = () =>
        process.env.MINIMAX_DATA_DIR?.trim() ? null : longAutoBranch;
      const startupDir = getTuiDataDirPath(
        process.env,
        () => resolveDefaultTuiDataDir('dev', undefined, simulatedGetProfile, devHome),
        ['acp'],
      );
      expect(startupDir).toBe(join(devHome, `.minimax-${longAutoBranch}`));
      configureTuiRuntimeEnvironment({ dataDir: startupDir });

      // Subsequent prepareTuiDataDir() with no explicit profile must keep the startup branch dir
      const preparedAutoDir = await prepareTuiDataDir({
        getBuildEnv: () => 'dev',
        getDefaultDataDir: () =>
          resolveDefaultTuiDataDir('dev', undefined, simulatedGetProfile, devHome),
        configureRuntimeEnvironment: () => ({ region: 'cn', buildEnv: 'dev' }),
      });
      expect(preparedAutoDir).toBe(join(devHome, `.minimax-${longAutoBranch}`));

      // Explicit --profile work still overrides the managed startup dir
      const preparedWorkDir = await prepareTuiDataDir({
        profile: 'work',
        homeDir: devHome,
        getBuildEnv: () => 'dev',
        configureRuntimeEnvironment: () => ({ region: 'cn', buildEnv: 'dev' }),
      });
      expect(preparedWorkDir).toBe(join(devHome, '.minimax-work'));
    } finally {
      if (prevMinimaxDir === undefined) delete process.env.MINIMAX_DATA_DIR;
      else process.env.MINIMAX_DATA_DIR = prevMinimaxDir;
      if (prevMavisDir === undefined) delete process.env.MAVIS_DATA_DIR;
      else process.env.MAVIS_DATA_DIR = prevMavisDir;
      if (prevMinimaxProfile === undefined) delete process.env.MINIMAX_PROFILE;
      else process.env.MINIMAX_PROFILE = prevMinimaxProfile;
      if (prevRegion === undefined) delete process.env.MAVIS_REGION;
      else process.env.MAVIS_REGION = prevRegion;
    }

    const runAcpSpy = vi.fn(async () => undefined);
    const outStream = {
      destroyed: false,
      writableEnded: false,
      write: (_v: string, cb?: (err?: Error | null) => void) => {
        cb?.(null);
        return true;
      },
    };
    await runTuiCli({
      processRef: {
        title: 'node',
        argv: ['node', 'mcode', 'acp', '--profile', 'work'],
        env: {},
        versions: { node: process.versions.node },
        stdout: outStream,
        stderr: outStream,
        exit: () => undefined,
      },
      runAcp: runAcpSpy,
    });
    expect(runAcpSpy).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      undefined,
      undefined,
      'work',
    );
  });

  it('forwards MCODE_EXECUTION_DEADLINE_AT_MS through the main ACP session/prompt entry point', async () => {
    const prevDeadline = process.env.MCODE_EXECUTION_DEADLINE_AT_MS;
    const futureDeadline = Date.now() + 900_000;
    process.env.MCODE_EXECUTION_DEADLINE_AT_MS = String(futureDeadline);
    try {
      const { runtime } = createHarness();
      const agent = createTuiAcpAgent({ runtime, version: '1.2.3' });
      const client = acp
        .client({ name: 'test-client' })
        .onNotification(acp.methods.client.session.update, () => undefined);

      await client.connectWith(agent, async (connection) => {
        await connection.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const session = await connection.request(acp.methods.agent.session.new, {
          cwd: '/workspace',
          mcpServers: [],
        });
        await connection.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'Run with ambient deadline' }],
        });
      });

      const sendMock = runtime.sendMessage as ReturnType<typeof vi.fn>;
      expect(sendMock).toHaveBeenCalledOnce();
      expect(sendMock.mock.calls[0]?.[0]).toMatchObject({
        content: 'Run with ambient deadline',
        executionDeadlineAtMs: futureDeadline,
      });
    } finally {
      if (prevDeadline === undefined) delete process.env.MCODE_EXECUTION_DEADLINE_AT_MS;
      else process.env.MCODE_EXECUTION_DEADLINE_AT_MS = prevDeadline;
    }
  });

  it('includes plan markdown in approval across form, permission fallback, and form-error fallback when client lacks plan capability (#704)', async () => {
    const planRequest = (sessionId: string, id: string, marker: string) => ({
      schemaVersion: 2,
      id,
      title: 'Review implementation plan',
      mode: 'plan' as const,
      modePayload: {
        planReview: {
          markdown: `# ${marker}\n\n1. Inspect baseline\n2. Apply minimal patch`,
          path: '/workspace/.plan.md',
        },
      },
      requester: { sessionId, agentName: 'mavis' },
      presentation: { replaceComposer: true, showProgress: true, allowBackNavigation: true },
      steps: [
        {
          id: 'plan-review',
          question: 'Approve this plan and start implementation?',
          description: 'Showing first 200 lines of plan.',
          selectionMode: 'single' as const,
          options: [{ id: 'approve', label: 'Approve' }],
          allowOther: true,
          required: true,
        },
      ],
    });

    // 1. Form elicitation enabled, no `plan` capability -> message embeds plan markdown
    {
      const { runtime, emitRuntimeEvent, replyQuestionnaire } = createHarness();
      const elicitations: acp.CreateElicitationRequest[] = [];
      const client = acp
        .client({ name: 'form-without-plan' })
        .onRequest(acp.methods.client.elicitation.create, async ({ params }) => {
          elicitations.push(params);
          return { action: 'accept', content: { 'plan-review': 'approve' } };
        });

      await client.connectWith(createTuiAcpAgent({ runtime, version: '1.2.3' }), async (conn) => {
        await conn.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { elicitation: { form: {} } },
        });
        const session = await openMaterializedSession(conn);
        emitRuntimeEvent({
          type: 'questionnaire.ask',
          timestampMs: 1,
          source: 'runtime',
          sessionId: session.sessionId,
          agentName: 'mavis',
          request: planRequest(session.sessionId, 'plan-form-1', 'PLAN_FORM_MARKER'),
        });
        await vi.waitFor(() => expect(replyQuestionnaire).toHaveBeenCalledOnce());
      });
      expect(elicitations[0]?.message).toContain('PLAN_FORM_MARKER');
    }

    // 2. No form elicitation, no `plan` capability -> requestPermission carries plan markdown & description
    {
      const { runtime, emitRuntimeEvent, replyQuestionnaire } = createHarness();
      const permissionRequests: acp.RequestPermissionRequest[] = [];
      const client = acp
        .client({ name: 'perm-without-plan' })
        .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
          permissionRequests.push(params);
          return {
            outcome: { outcome: 'selected', optionId: params.options[0]!.optionId },
          };
        });

      await client.connectWith(createTuiAcpAgent({ runtime, version: '1.2.3' }), async (conn) => {
        await conn.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const session = await openMaterializedSession(conn);
        emitRuntimeEvent({
          type: 'questionnaire.ask',
          timestampMs: 1,
          source: 'runtime',
          sessionId: session.sessionId,
          agentName: 'mavis',
          request: planRequest(session.sessionId, 'plan-perm-1', 'PLAN_PERM_MARKER'),
        });
        await vi.waitFor(() => expect(replyQuestionnaire).toHaveBeenCalledOnce());
      });
      const contentJson = JSON.stringify(permissionRequests[0]?.toolCall.content);
      expect(contentJson).toContain('PLAN_PERM_MARKER');
      expect(contentJson).toContain('Showing first 200 lines of plan.');
      expect(permissionRequests[0]?.toolCall.locations).toEqual([{ path: '/workspace/.plan.md' }]);
    }

    // 3. Form elicitation throws -> fallback requestPermission still carries plan markdown
    {
      const { runtime, emitRuntimeEvent, replyQuestionnaire } = createHarness();
      const permissionRequests: acp.RequestPermissionRequest[] = [];
      const client = acp
        .client({ name: 'throwing-form-without-plan' })
        .onRequest(acp.methods.client.elicitation.create, async () => {
          throw new Error('elicitation form rejected');
        })
        .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
          permissionRequests.push(params);
          return {
            outcome: { outcome: 'selected', optionId: params.options[0]!.optionId },
          };
        });

      await client.connectWith(createTuiAcpAgent({ runtime, version: '1.2.3' }), async (conn) => {
        await conn.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { elicitation: { form: {} } },
        });
        const session = await openMaterializedSession(conn);
        emitRuntimeEvent({
          type: 'questionnaire.ask',
          timestampMs: 1,
          source: 'runtime',
          sessionId: session.sessionId,
          agentName: 'mavis',
          request: planRequest(session.sessionId, 'plan-throw-1', 'PLAN_THROW_MARKER'),
        });
        await vi.waitFor(() => expect(replyQuestionnaire).toHaveBeenCalledOnce());
      });
      expect(JSON.stringify(permissionRequests[0]?.toolCall.content)).toContain(
        'PLAN_THROW_MARKER',
      );
    }
  });

  it('supports multi-select ask_user steps over session/request_permission when form elicitation is absent (#645)', async () => {
    const { runtime, emitRuntimeEvent, replyQuestionnaire, dismissQuestionnaire } = createHarness();
    const permissionRequests: acp.RequestPermissionRequest[] = [];
    const client = acp
      .client({ name: 'no-form-multi-select' })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        permissionRequests.push(params);
        if (permissionRequests.length === 1) {
          const optA = params.options.find((o) => o.optionId.endsWith(':tui'))!;
          return { outcome: { outcome: 'selected', optionId: optA.optionId } };
        }
        if (permissionRequests.length === 2) {
          const optC = params.options.find((o) => o.optionId.endsWith(':acp'))!;
          return { outcome: { outcome: 'selected', optionId: optC.optionId } };
        }
        const submit = params.options.find((o) => o.optionId.endsWith(':done'))!;
        return { outcome: { outcome: 'selected', optionId: submit.optionId } };
      });

    await client.connectWith(createTuiAcpAgent({ runtime, version: '1.2.3' }), async (conn) => {
      await conn.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await openMaterializedSession(conn);
      emitRuntimeEvent({
        type: 'questionnaire.ask',
        timestampMs: 1,
        source: 'runtime',
        sessionId: session.sessionId,
        agentName: 'mavis',
        request: {
          schemaVersion: 1,
          id: 'ask-multi-1',
          requester: { sessionId: session.sessionId, agentName: 'mavis' },
          presentation: { replaceComposer: false, showProgress: false, allowBackNavigation: false },
          steps: [
            {
              id: 'surfaces',
              question: 'Which CLI surfaces should be verified?',
              description: 'Pick one or more targets.',
              selectionMode: 'multiple',
              options: [
                { id: 'tui', label: 'Interactive TUI', description: 'Terminal UI' },
                { id: 'exec', label: 'Headless exec', description: 'Single-shot CLI' },
                { id: 'acp', label: 'ACP stdio', description: 'Editor protocol' },
              ],
              allowOther: true,
              required: true,
            },
          ],
        },
      });
      await vi.waitFor(() => expect(replyQuestionnaire).toHaveBeenCalledOnce());
    });

    expect(replyQuestionnaire).toHaveBeenCalledWith('mavis', 'ask-multi-1', [
      { stepId: 'surfaces', selectedOptionIds: ['tui', 'acp'] },
    ]);
    expect(dismissQuestionnaire).not.toHaveBeenCalled();
  });

  it('avoids optionId collisions when multi-select or single-select options use done, skip, or cancel IDs (#645)', async () => {
    const { runtime, emitRuntimeEvent, replyQuestionnaire, dismissQuestionnaire } = createHarness();
    const permissionRequests: acp.RequestPermissionRequest[] = [];
    const client = acp
      .client({ name: 'colliding-option-ids' })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        permissionRequests.push(params);
        if (permissionRequests.length === 1) {
          // Pick real option id "cancel" first (must NOT reject the questionnaire!)
          const realCancel = params.options.find((o) => o.name.startsWith('Cancel hook'))!;
          return { outcome: { outcome: 'selected', optionId: realCancel.optionId } };
        }
        if (permissionRequests.length === 2) {
          // Pick real option id "done" second (must NOT submit early without "done"!)
          const realDone = params.options.find((o) => o.name.startsWith('Done callback'))!;
          const submitControl = params.options.find((o) => o.name.startsWith('Submit ('))!;
          expect(realDone.optionId).not.toBe(submitControl.optionId);
          return { outcome: { outcome: 'selected', optionId: realDone.optionId } };
        }
        const submitControl = params.options.find((o) => o.name.startsWith('Submit ('))!;
        return { outcome: { outcome: 'selected', optionId: submitControl.optionId } };
      });

    await client.connectWith(createTuiAcpAgent({ runtime, version: '1.2.3' }), async (conn) => {
      await conn.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await openMaterializedSession(conn);
      emitRuntimeEvent({
        type: 'questionnaire.ask',
        timestampMs: 1,
        source: 'runtime',
        sessionId: session.sessionId,
        agentName: 'mavis',
        request: {
          schemaVersion: 1,
          id: 'ask-collision-1',
          requester: { sessionId: session.sessionId, agentName: 'mavis' },
          presentation: { replaceComposer: false, showProgress: false, allowBackNavigation: false },
          steps: [
            {
              id: 'hooks',
              question: 'Which lifecycle hooks should run?',
              selectionMode: 'multiple',
              options: [
                { id: 'done', label: 'Done callback' },
                { id: 'skip', label: 'Skip guard' },
                { id: 'cancel', label: 'Cancel hook' },
              ],
              allowOther: false,
              required: false,
            },
          ],
        },
      });
      await vi.waitFor(() => expect(replyQuestionnaire).toHaveBeenCalledOnce());
    });

    expect(replyQuestionnaire).toHaveBeenCalledWith('mavis', 'ask-collision-1', [
      { stepId: 'hooks', selectedOptionIds: ['cancel', 'done'] },
    ]);
    expect(dismissQuestionnaire).not.toHaveBeenCalled();
  });

  it('dismisses mixed questionnaires with a required optionless free-text step before prompting earlier steps (#645)', async () => {
    const { runtime, emitRuntimeEvent, replyQuestionnaire, dismissQuestionnaire } = createHarness();
    const permissionRequests: acp.RequestPermissionRequest[] = [];
    const client = acp
      .client({ name: 'mixed-free-text-client' })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        permissionRequests.push(params);
        return { outcome: { outcome: 'selected', optionId: params.options[0]!.optionId } };
      });

    await client.connectWith(createTuiAcpAgent({ runtime, version: '1.2.3' }), async (conn) => {
      await conn.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await openMaterializedSession(conn);
      emitRuntimeEvent({
        type: 'questionnaire.ask',
        timestampMs: 1,
        source: 'runtime',
        sessionId: session.sessionId,
        agentName: 'mavis',
        request: {
          schemaVersion: 1,
          id: 'ask-mixed-free-text',
          requester: { sessionId: session.sessionId, agentName: 'mavis' },
          presentation: { replaceComposer: false, showProgress: false, allowBackNavigation: false },
          steps: [
            {
              id: 'choice',
              question: 'Pick environment',
              selectionMode: 'single',
              options: [{ id: 'prod', label: 'Production' }],
              allowOther: false,
              required: true,
            },
            {
              id: 'custom_note',
              question: 'Enter deployment justification',
              selectionMode: 'single',
              options: [],
              allowOther: true,
              required: true,
            },
          ],
        },
      });
      await vi.waitFor(() => expect(dismissQuestionnaire).toHaveBeenCalledOnce());
    });

    expect(permissionRequests).toHaveLength(0);
    expect(replyQuestionnaire).not.toHaveBeenCalled();
  });

  it('offers Skip on optional single-select steps so earlier answers in a mixed questionnaire are preserved (#645)', async () => {
    const { runtime, emitRuntimeEvent, replyQuestionnaire, dismissQuestionnaire } = createHarness();
    const permissionRequests: acp.RequestPermissionRequest[] = [];
    const client = acp
      .client({ name: 'optional-single-select-skip' })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        permissionRequests.push(params);
        if (permissionRequests.length === 1) {
          const optA = params.options.find((o) => o.optionId.endsWith(':tui'))!;
          return { outcome: { outcome: 'selected', optionId: optA.optionId } };
        }
        if (permissionRequests.length === 2) {
          const submit = params.options.find((o) => o.name.startsWith('Submit ('))!;
          return { outcome: { outcome: 'selected', optionId: submit.optionId } };
        }
        const skipOption = params.options.find((o) => o.name === 'Skip')!;
        expect(skipOption).toBeDefined();
        return { outcome: { outcome: 'selected', optionId: skipOption.optionId } };
      });

    await client.connectWith(createTuiAcpAgent({ runtime, version: '1.2.3' }), async (conn) => {
      await conn.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await openMaterializedSession(conn);
      emitRuntimeEvent({
        type: 'questionnaire.ask',
        timestampMs: 1,
        source: 'runtime',
        sessionId: session.sessionId,
        agentName: 'mavis',
        request: {
          schemaVersion: 1,
          id: 'ask-mixed-optional-single',
          requester: { sessionId: session.sessionId, agentName: 'mavis' },
          presentation: { replaceComposer: false, showProgress: false, allowBackNavigation: false },
          steps: [
            {
              id: 'targets',
              question: 'Select required targets',
              selectionMode: 'multiple',
              options: [
                { id: 'tui', label: 'TUI' },
                { id: 'acp', label: 'ACP' },
              ],
              allowOther: false,
              required: true,
            },
            {
              id: 'optional_tier',
              question: 'Optional priority tier',
              selectionMode: 'single',
              options: [
                { id: 'p1', label: 'P1' },
                { id: 'skip', label: 'Literal skip tier' },
              ],
              allowOther: false,
              required: false,
            },
          ],
        },
      });
      await vi.waitFor(() => expect(replyQuestionnaire).toHaveBeenCalledOnce());
    });

    expect(replyQuestionnaire).toHaveBeenCalledWith('mavis', 'ask-mixed-optional-single', [
      { stepId: 'targets', selectedOptionIds: ['tui'] },
      { stepId: 'optional_tier', skipped: true },
    ]);
    expect(dismissQuestionnaire).not.toHaveBeenCalled();
  });
});
