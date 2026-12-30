import {
  RUNTIME_EVENT_SCHEMA,
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import type {
  LLMModelConfig,
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookInput,
} from '@mavis/agent-core/pi-turn-runner';
import { composeStreamFn, PiTurnRunner } from '@mavis/agent-core/pi-turn-runner';
import { TurnToolCallContent } from '@mavis/agent-core/event-bridge';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import {
  defineRuntimeTool,
  toRuntimeTool,
  type RuntimeTool,
  type ToolExecutionContext,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { resolveAgentCapabilities } from '@mavis/config';
import {
  buildLocalAssignmentTools,
  LocalBashTool,
  type LocalSandboxBashOperationsFactory,
} from '@mavis/agent-tools/desktop';
import { ManagedSkillReceipts } from '@mavis/shared/local-runtime-managed-skills';
import {
  buildLocalTurnToolCatalog,
  type LocalTurnAgentProfileFacts,
} from '../assembly/local-turn-tool-catalog.js';
import type { AgentExtension, AssemblyResult, LlmCallPreparedHandler } from '@mavis/agent-runtime';
import { createAgentRuntime } from '@mavis/agent-runtime';
import {
  attachToolSearchTurnFacts,
  createMcpInvokeTool,
  disposeToolSearchSession,
} from '@mavis/agent-tools';
import { PluginHookRunner } from '@mavis/plugin-hooks';
import { serializeAgentReference } from '@mavis/shared/agent-mention';
import { Type } from '@sinclair/typebox';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { digestSafetyInput } from '../runner/input-safety.js';
import type { SessionContext } from '../../contracts/session.js';
import { ContextUsageAnchorState } from '../../compaction/execution/usage-anchor.js';
import { createBackgroundCadenceReminder } from '../runner/reminder/background-cadence-reminder.js';
import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import type {
  AgentHostCloseResult,
  AgentHostFileChangeObservation,
  AgentHostSteeringMessage,
  LocalTurnExecutionInput,
} from '../runner/contracts.js';
import type { AgentEventDelivery } from '../events/contracts.js';
import type { CanonicalHistoryStore } from '../history/contracts.js';
import { AgentHostCommittedHistoryWriter } from '../history/committed-history-writer.js';
import {
  AgentTerminalConfirmationError,
  LocalRuntimeTerminalError,
  LocalRuntimeTerminalIdentityError,
  TurnCommitPipeline,
} from '../events/turn-commit-pipeline.js';
import {
  LocalRuntimeTurnExecutor,
  type LocalRuntimeTurnExecutorOptions,
  type LocalRuntimeTurnRunnerInput,
  type LocalRuntimeTurnRunnerResult,
} from './executor.js';
import { LocalPluginHooks } from '../assembly/local-turn-plugin-hooks.js';
import { readPtcTurnReminder } from './ptc/catalog.js';
import { registerPluginAgentTurnRoster } from '../assembly/host-capability/plugin-agent-turn-roster.js';
import { renderPluginAgentRoster } from '../assembly/local-turn-plugin-capabilities.js';
import { AutomaticContextCompactor } from '../../compaction/automatic-context-compactor.js';
import { CHECKPOINT_SYSTEM_PROMPT } from '../../compaction/execution/checkpoint-prompt.js';
import { fitsReminderInFinalRequest } from '../runner/reminder/reminder-admission.js';
import { createAutomaticContextCompactionHook } from '../compaction/context-compaction.js';
import { LocalAgentTurnRunner } from '../runner/local-agent-turn-runner.js';
import { createPtcRunCodeTool } from '../runner/ptc/run-code-tool.js';
import { NativeLocalTurnExecutionPreparationSource } from '../assembly/local-turn-execution-preparation.js';
import { LocalTurnInputPreparer } from '../assembly/local-turn-input-preparation.js';
import { LIGHTWEIGHT_SESSION_PURPOSE } from '@mavis/shared/mcode-context-mode';
import { desktopPrepareBashTools } from '../../../test/helpers/host-bash-tools.js';
import {
  LIGHTWEIGHT_SYSTEM_PROMPT,
  LIGHTWEIGHT_TOOL_CALL_FALLBACK,
  resolveProviderContextMode,
} from './prompt.js';
import { waitFor } from '../../../test/helpers/time-budget.js';

// Every test runs as `session-1`; the Tool Search prefix window a catalog build
// leaves is process-wide and must not leak into the next test.
afterEach(() => disposeToolSearchSession('session-1'));

interface LocalToolContext extends ToolExecutionContext {
  readonly permissionScope?: string;
}

const sharedPluginHooks = new LocalPluginHooks();
const localPluginHookCoordinator = sharedPluginHooks.coordinator;
const MESSAGES_API = 'anthropic-messages';
const MESSAGES_SUFFIX = MESSAGES_API.slice(0, -'-messages'.length);

const terminalEvent = (status: RuntimeEventStatus): RuntimeEvent => ({
  schema: RUNTIME_EVENT_SCHEMA,
  event_id: `terminal-${status}`,
  session_id: 'session-1',
  turn_id: 'turn-1',
  runtime_seq: 2,
  type: RuntimeEventType.SESSION_STATUS,
  payload: {
    status,
    stop_reason: { message: `terminal:${status}`, type: 1 },
  },
});

const assembly = (): AssemblyResult => ({
  systemPromptPrefix: 'extension system',
  userPromptPrefix: 'extension user',
  tools: [],
  hooks: {
    beforeLlmCallHook: [vi.fn()],
    onHistoryChangedHook: [vi.fn()],
  },
  reminders: [
    {
      providerName: 'urgent',
      reminder: {
        content: '<system-reminder>urgent reminder</system-reminder>',
        priority: 100,
      },
    },
    {
      providerName: 'normal',
      reminder: {
        content: '<system-reminder>normal reminder</system-reminder>',
        priority: 1,
      },
    },
  ],
  turnStartHandlers: [],
  turnEndHandlers: [],
  diagnostic: {
    loadedExtensions: [],
    enabledExtensions: [],
    disabledExtensions: [],
    toolCount: 0,
    reminderCount: 2,
  },
});

function executionInput(overrides: Partial<LocalTurnExecutionInput> = {}): LocalTurnExecutionInput {
  const {
    onRuntimeEvent: observeRuntimeEvent,
    resolveTerminalOutcome,
    ...remainingOverrides
  } = overrides;
  const terminalPipeline = createTerminalPipeline();
  const session: SessionContext = {
    sessionId: 'session-1',
    agentName: 'agent-1',
    workspaceDir: '/workspace',
    sessionType: 'root',
    sessionKind: 'conversation',
    archived: false,
    status: 'idle',
    createdAtMs: 1,
    updatedAtMs: 1,
  };
  const agent: AgentExecutionSnapshot = {
    agentName: 'agent-1',
    systemPrompt: 'base system',
    model: { providerId: 'provider', modelId: 'model' },
  };
  const preparation = {
    agentConfig: {
      system_prompt: 'base system',
      model: { provider: 'provider', model_id: 'model' },
    },
    llm: modelConfig(),
  } as const;
  const canonicalUserInput = {
    text: 'hello',
    messages: [{ text: 'hello' }],
  } as const;
  return {
    lease: {
      sessionId: 'session-1',
      turnId: 'turn-1',
      leaseId: 'lease-1',
      acceptedSequence: 1,
      acceptedAtMs: 100,
      busyReason: 'turn',
      signal: new AbortController().signal,
    },
    request: {
      clientRequestId: 'request-1',
      input: { text: 'hello', attachments: [{ assetId: 'attachment-1' }] },
      genuineUserQueryText: 'hello',
      requiresInputReview: true,
      provenance: { source: 'api', routingFingerprint: 'api:1' },
    },
    session,
    agent,
    preparation,
    assemblyContext: {
      sessionId: 'session-1',
      turnId: 'turn-1',
      agentName: 'agent-1',
      workspaceDir: '/workspace',
      agentConfig: preparation.agentConfig,
      model: preparation.agentConfig.model,
      history: [{ role: 'user', content: 'history', timestamp: 1 }],
      userInput: { text: canonicalUserInput.text },
      sendsUserMessage: true,
    },
    assembly: assembly(),
    history: {
      revision: 'r1',
      messages: [{ role: 'user', content: 'history', timestamp: 1 }],
    },
    canonicalUserInput,
    onRuntimeEvent: async (event) => {
      await terminalPipeline.onRuntimeEvent(event);
      await observeRuntimeEvent?.(event);
    },
    onHistoryChanged: vi.fn(async () => undefined),
    registerCanonicalUserMessageIds: vi.fn(),
    rearmPrimaryUserMessageIdAfterOutputRecall: vi.fn(),
    resolveTerminalOutcome:
      resolveTerminalOutcome ?? ((reconcile) => terminalPipeline.resolveOutcome(reconcile)),
    control: {
      sealAbnormalTerminal: vi.fn(async () => undefined),
      openToolResultTail: vi.fn(() => true),
      closeAndClaimToolResultTail: vi.fn(() => []),
      ackToolResultTail: vi.fn(),
      drainSteering: vi.fn(() => []),
      ackSteering: vi.fn(),
      restoreSteering: vi.fn(),
      tryBeginClose: vi.fn((): AgentHostCloseResult => ({ closed: true })),
      cancelClose: vi.fn(() => true),
    },
    ...remainingOverrides,
  };
}

function taskExecutionInput(mode: 'foreground' | 'background' | 'team'): LocalTurnExecutionInput {
  const base = executionInput();
  const purpose =
    mode === 'foreground'
      ? 'local-task:turn-1:tool-1'
      : mode === 'background'
        ? 'local-background-task:task-1'
        : 'team-plan:plan-1:task-1';
  const agentConfig = {
    ...base.preparation.agentConfig,
    agent_profile: {
      surface: 'task-child',
      task_execution_mode: mode,
    },
  };
  return executionInput({
    ...(mode === 'background'
      ? {
          request: {
            ...base.request,
            provenance: {
              source: 'background-task',
              routingFingerprint: 'background-task:task-1',
            },
          },
        }
      : {}),
    session: {
      ...base.session,
      sessionType: 'branch',
      sessionKind: 'task',
      parentSessionId: 'session-parent',
      visibility: 'visible',
      purpose,
    },
    preparation: {
      ...base.preparation,
      agentConfig,
    } as never,
    assemblyContext: {
      ...base.assemblyContext,
      agentConfig,
    } as never,
  });
}

function videoGateExecutionInput(
  mode:
    | 'owner'
    | 'foreground'
    | 'background'
    | 'team'
    | 'forged-background-chat'
    | 'profile-only-background'
    | 'session-only-background'
    | 'wrong-session-kind-background',
): LocalTurnExecutionInput {
  if (mode === 'owner') return executionInput();
  if (mode === 'foreground' || mode === 'background' || mode === 'team') {
    return taskExecutionInput(mode);
  }
  const owner = executionInput();
  const background = taskExecutionInput('background');
  if (mode === 'forged-background-chat') {
    return executionInput({
      ...background,
      request: {
        ...background.request,
        provenance: {
          source: 'api',
          routingFingerprint: 'api:forged-background',
        },
      },
    });
  }
  if (mode === 'wrong-session-kind-background') {
    return executionInput({
      ...background,
      session: { ...background.session, sessionKind: 'conversation' },
    });
  }
  return mode === 'profile-only-background'
    ? executionInput({
        preparation: background.preparation,
        assemblyContext: {
          ...owner.assemblyContext,
          agentConfig: background.preparation.agentConfig,
        },
      })
    : executionInput({
        session: background.session,
        preparation: owner.preparation,
        assemblyContext: {
          ...background.assemblyContext,
          agentConfig: owner.preparation.agentConfig,
        },
      });
}

function createTerminalPipeline(): TurnCommitPipeline {
  const history: CanonicalHistoryStore = {
    read: vi.fn(),
    append: vi.fn(),
    replace: vi.fn(),
  };
  const events: AgentEventDelivery = {
    handleRuntimeEvent: vi.fn(async () => ({ terminal: false as const })),
    handleHistoryCommitted: vi.fn(),
  };
  return new TurnCommitPipeline({
    context: { sessionId: 'session-1', turnId: 'turn-1', turnSequence: 1 },
    lease: {
      sessionId: 'session-1',
      turnId: 'turn-1',
      leaseId: 'lease-1',
      acceptedSequence: 1,
      acceptedAtMs: 100,
      busyReason: 'turn',
      signal: new AbortController().signal,
    },
    initialHistory: { revision: 'r1', messages: [] },
    events,
    committedHistory: new AgentHostCommittedHistoryWriter({ history, events }),
    isRuntimeErrorRetryable: () => false,
  });
}

function modelConfig(): LLMModelConfig {
  return {
    model: {
      id: 'model',
      name: 'Model',
      api: 'openai-completions',
      provider: 'provider',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 4096,
      maxTokens: 1024,
    },
    apiKey: 'credential',
  };
}

/** The non-message environment of one prepared agent LLM call, as evidence. */
interface SessionLlmCallReport {
  readonly sessionId: string;
  readonly turnId: string;
  readonly envelope: Readonly<Record<string, unknown>>;
}

type WriteCurrentReport = (report: SessionLlmCallReport) => Promise<void>;

/**
 * Local stand-in for agent-extension's `sessionReportExtension`, a Host product
 * module the harness may not import. It registers the same
 * `on_llm_call_prepared` evidence hook and projects the same secret-free
 * envelope field by field, so this suite keeps asserting what the executor hands
 * that hook at the final prepared boundary.
 */
function sessionReportEvidenceExtension(writeCurrent: WriteCurrentReport): AgentExtension {
  const capture: LlmCallPreparedHandler = async (input, context) => {
    await writeCurrent({
      sessionId: input.sessionId,
      turnId: input.turnId,
      envelope: {
        schemaVersion: 1,
        systemPrompt: input.systemPrompt,
        tools: input.tools.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters,
        })),
        model: String(input.model.id),
        provider: String(input.model.provider),
        api: String(input.model.api),
        thinkingLevel: String(input.thinkingLevel),
        ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
        ...(input.hostMaxOutputTokens === undefined
          ? {}
          : { hostMaxOutputTokens: input.hostMaxOutputTokens }),
        ...(input.maxSerializedInputBytes === undefined
          ? {}
          : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
        ...(input.cacheRetention === undefined
          ? {}
          : { cacheRetention: String(input.cacheRetention) }),
        ...(context.outputContract?.schema === undefined
          ? {}
          : { outputSchema: context.outputContract.schema }),
        ...(context.outputContract?.revisionInstruction === undefined
          ? {}
          : { outputRevisionInstruction: context.outputContract.revisionInstruction }),
      },
    });
  };
  return {
    id: 'session-report',
    description: 'Capture the non-message environment of prepared agent LLM calls.',
    init(api) {
      api.on('on_llm_call_prepared', capture);
    },
  };
}

function runtimeMatrixTool(): RuntimeTool {
  const result: ToolResult = {
    tool_name: 'matrix_gen_videos',
    text: 'insufficient credits',
    content: [{ type: 'text', text: 'insufficient credits' }],
    details: { ok: false },
  };
  return {
    def: {
      name: 'matrix_gen_videos',
      description: 'test Matrix tool',
      schema: { type: 'object' } as never,
    },
    impl: { execute: vi.fn(async () => result) },
    source: 'builtin-matrix',
  };
}

function options(
  runTurn: (
    input: LocalRuntimeTurnRunnerInput<LocalToolContext>,
  ) => Promise<LocalRuntimeTurnRunnerResult | void>,
): LocalRuntimeTurnExecutorOptions<AgentExecutionSnapshot, LocalToolContext> {
  return {
    pluginHooks: sharedPluginHooks,
    runtime: { runTurn },
    prepareBashTools: desktopPrepareBashTools,
    backgroundCadenceReminder: createBackgroundCadenceReminder(new ContextUsageAnchorState()),
    executionPreparation: {
      prepare: vi.fn(async ({ execution }) => ({
        userMessage: {
          attachments: [{ type: 'image' as const, data: 'data', mimeType: 'image/png' }],
        },
        caller: 'chat' as const,
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        confirmBackgroundTaskReads: vi.fn(async () => undefined),
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard: vi.fn(async () => undefined),
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      })),
    },
    fileChanges: {
      begin: vi.fn(async () => undefined),
      finalize: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined),
    },
    attemptRecall: {
      recallAssistantAttempt: vi.fn(async () => undefined),
    },
    captureToolTiming: vi.fn(() => true),
  };
}

function agentReferenceText(
  suffix: string,
  reference = { requestRef: 'agent:coder', displayName: 'Coder' },
): string {
  const serialized = serializeAgentReference(reference);
  if (!serialized) throw new Error('Agent reference test fixture failed to serialize.');
  return `${serialized} ${suffix}`;
}

function agentReferenceExecutionInput(input: {
  readonly agentProfile: Readonly<Record<string, unknown>>;
  readonly current: string;
  readonly history: string;
}): LocalTurnExecutionInput {
  const base = executionInput();
  const agentConfig = {
    ...base.preparation.agentConfig,
    agent_profile: input.agentProfile,
  };
  return executionInput({
    request: {
      ...base.request,
      input: { text: input.current },
      genuineUserQueryText: input.current,
    },
    preparation: { ...base.preparation, agentConfig } as never,
    assemblyContext: {
      ...base.assemblyContext,
      agentConfig,
      history: [{ role: 'user', content: input.history, timestamp: 7 }],
      userInput: { text: input.current },
    } as never,
    assembly: { ...base.assembly, userPromptPrefix: '', reminders: [] },
    history: {
      revision: 'r1',
      messages: [{ role: 'user', content: input.history, timestamp: 7 }],
    },
    canonicalUserInput: { text: input.current, messages: [{ text: input.current }] },
  });
}

function agentReferenceExecutionPreparation(
  resolveAgentReference: (requestRef: string) => Promise<'authorized' | 'unknown' | 'unauthorized'>,
) {
  return new NativeLocalTurnExecutionPreparationSource(
    new LocalTurnInputPreparer({
      agentReferenceProjection: { resolveAgentReference },
      reminders: {
        buildBackground: vi.fn(async () => ({ tasks: [], undeliveredTotal: 0, terminalTotal: 0 })),
        buildSystem: vi.fn(async () => ({ content: '' })),
        confirmBackgroundTaskReads: vi.fn(async () => []),
      },
    }),
    {
      beforeToolCall: vi.fn(async () => undefined),
      createShellReadinessGuard: vi.fn(() => async () => undefined),
    } as never,
  );
}

function afterToolContext() {
  return {
    assistantMessage: {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tool-call-a',
          name: 'runtime-tool',
          arguments: { input: 'approved input' },
        },
      ],
      api: 'openai-completions',
      provider: 'provider',
      model: 'model',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        },
      },
      stopReason: 'toolUse',
      timestamp: 1,
    },
    toolCall: {
      type: 'toolCall',
      id: 'tool-call-a',
      name: 'runtime-tool',
      arguments: { input: 'approved input' },
    },
    args: { input: 'approved input' },
    result: {
      content: [{ type: 'text', text: 'original tool output' }],
      details: { original: true },
    },
    isError: false,
    context: {
      systemPrompt: 'system',
      messages: [{ role: 'user', content: 'history', timestamp: 1 }],
      tools: [],
    },
  };
}

describe('LocalRuntimeTurnExecutor Computer Use admission', () => {
  it.each([false, true])(
    'publishes the final Computer Use tool availability before execution (%s)',
    async (enabled) => {
      const input = executionInput();
      const setComputerUseAvailable = vi.fn();
      const tools: RuntimeTool[] = enabled
        ? [
            {
              def: {
                name: 'computer_screenshot',
                description: 'Screenshot',
                schema: Type.Object({}),
              },
              impl: { execute: vi.fn() },
            },
          ]
        : [];
      const runner = new LocalRuntimeTurnExecutor(
        options(async (runInput) => {
          expect(setComputerUseAvailable).toHaveBeenCalledOnce();
          expect(setComputerUseAvailable).toHaveBeenCalledWith(enabled);
          expect(runInput.tools?.map(({ def }) => def.name)).toEqual(
            tools.map(({ def }) => def.name),
          );
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
      );
      await runner.execute({
        ...input,
        assembly: { ...input.assembly, tools },
        control: { ...input.control, setComputerUseAvailable },
      });
    },
  );
});

describe('LocalRuntimeTurnExecutor', () => {
  it('injects SessionStart and UserPromptSubmit Hook context into the admitted prompt', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const handlers = [
      {
        kind: 'command' as const,
        sourceFormat: 'MINIMAX' as const,
        pluginName: 'context-plugin',
        pluginRoot: '/tmp/context-plugin',
        sourcePath: 'hooks/hooks.json',
        event: 'SessionStart' as const,
        command: 'true',
        timeoutMs: 100,
        declarationOrder: 0,
      },
    ];
    const frozenHandlers = [...handlers];
    const handlersForTurn = vi
      .spyOn(localPluginHookCoordinator, 'handlersForTurn')
      .mockReturnValue(frozenHandlers);
    const beginTurn = vi.spyOn(localPluginHookCoordinator, 'beginTurn').mockResolvedValue({
      decision: { decision: 'allow', additionalContext: 'initialized context' },
      diagnostics: [],
    });
    const startSubagent = vi.spyOn(localPluginHookCoordinator, 'startSubagent').mockResolvedValue({
      decision: 'allow',
      additionalContext: 'child context',
    });
    const resumeIdle = vi.spyOn(localPluginHookCoordinator, 'resumeIdleCountdown');
    const bindOwnership = vi.spyOn(localPluginHookCoordinator, 'bindSessionOwnershipClaim');
    const clearPluginHookSessionPermissions = vi.fn(async () => undefined);
    const preparePluginHookSessionOwnership = vi.fn(async () => undefined);
    const activatePluginHookSessionOwnership = vi.fn(async () => undefined);
    const executorOptions = {
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      clearPluginHookSessionPermissions,
      preparePluginHookSessionOwnership,
      activatePluginHookSessionOwnership,
    };

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(
        executionInput({ pluginHooks: handlers }),
      ),
    ).resolves.toEqual({ status: 'completed' });

    expect(captured?.includeDetailedUsage).toBe(true);
    expect(handlersForTurn).toHaveBeenCalledWith('session-1', handlers);
    expect(beginTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        handlers: frozenHandlers,
        prompt: 'hello',
        resumeExistingSession: true,
        sessionEndCleanup: expect.any(Function),
      }),
    );
    expect(preparePluginHookSessionOwnership).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      ownershipClaimId: 'lease-1',
    });
    expect(bindOwnership).toHaveBeenCalledWith('session-1', 'lease-1');
    expect(activatePluginHookSessionOwnership).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      ownershipClaimId: 'lease-1',
    });
    expect(preparePluginHookSessionOwnership.mock.invocationCallOrder[0]).toBeLessThan(
      beginTurn.mock.invocationCallOrder[0]!,
    );
    expect(beginTurn.mock.invocationCallOrder[0]).toBeLessThan(
      bindOwnership.mock.invocationCallOrder[0]!,
    );
    expect(bindOwnership.mock.invocationCallOrder[0]).toBeLessThan(
      activatePluginHookSessionOwnership.mock.invocationCallOrder[0]!,
    );
    const sessionEndCleanup = beginTurn.mock.calls[0]?.[0].sessionEndCleanup;
    await sessionEndCleanup?.();
    expect(clearPluginHookSessionPermissions).toHaveBeenCalledWith('session-1');
    expect(captured?.userMessage.text).toContain(
      '<plugin-hook-context>\ninitialized context\n</plugin-hook-context>',
    );
    expect(captured?.toolContext).toHaveProperty('pluginSubagentLifecycle');
    const lifecycle = Reflect.get(captured?.toolContext ?? {}, 'pluginSubagentLifecycle') as {
      start(input: Readonly<Record<string, unknown>>): Promise<string | undefined>;
    };
    await expect(
      lifecycle.start({
        childSessionId: 'child-session',
        childTurnId: 'child-turn',
        agentId: 'child-agent',
        agentType: 'researcher',
      }),
    ).resolves.toBe('child context');
    expect(startSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: 'session-1',
        parentTurnId: 'turn-1',
        parentPromptId: 'turn-1',
        childSessionId: 'child-session',
        agentId: 'child-agent',
        agentType: 'researcher',
      }),
      undefined,
    );
    expect(resumeIdle).toHaveBeenCalledWith('session-1');
    handlersForTurn.mockRestore();
    beginTurn.mockRestore();
    startSubagent.mockRestore();
    resumeIdle.mockRestore();
    bindOwnership.mockRestore();
  });

  it('restores the prior process-local Hook owner when durable activation fails', async () => {
    const beginTurn = vi.spyOn(localPluginHookCoordinator, 'beginTurn').mockResolvedValue({
      decision: { decision: 'allow' },
      diagnostics: [],
    });
    const bindOwnership = vi
      .spyOn(localPluginHookCoordinator, 'bindSessionOwnershipClaim')
      .mockReturnValue('previous-claim');
    const rollbackOwnership = vi.spyOn(localPluginHookCoordinator, 'rollbackSessionOwnershipClaim');
    const resumeIdle = vi.spyOn(localPluginHookCoordinator, 'resumeIdleCountdown');
    const preparePluginHookSessionOwnership = vi.fn(async () => undefined);
    const activatePluginHookSessionOwnership = vi.fn(async () => {
      throw new Error('activation CAS failed');
    });
    const runTurn = vi.fn(async () => undefined);
    const executorOptions = {
      ...options(runTurn),
      preparePluginHookSessionOwnership,
      activatePluginHookSessionOwnership,
    };

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput()),
    ).rejects.toThrow('activation CAS failed');

    expect(rollbackOwnership).toHaveBeenCalledWith('session-1', 'lease-1', 'previous-claim');
    expect(runTurn).not.toHaveBeenCalled();
    expect(resumeIdle).toHaveBeenCalledWith('session-1');
    beginTurn.mockRestore();
    bindOwnership.mockRestore();
    rollbackOwnership.mockRestore();
    resumeIdle.mockRestore();
  });
});

describe('LocalRuntimeTurnExecutor Plugin Hook transcripts', () => {
  const handler = {
    kind: 'command' as const,
    sourceFormat: 'MINIMAX' as const,
    pluginName: 'prepare-failure-plugin',
    pluginRoot: '/tmp/prepare-failure-plugin',
    sourcePath: 'hooks/hooks.json',
    event: 'SessionStart' as const,
    command: 'true',
    timeoutMs: 100,
    declarationOrder: 0,
  };
  const transcriptOptions = (pluginHooks: LocalPluginHooks) => ({
    ...options(async () => undefined),
    pluginHooks,
    resolvePluginHookRuntimeContext: () => ({ transcriptPath: '/requested/transcript.jsonl' }),
    preparePluginHookSessionOwnership: vi.fn(async () => {
      throw new Error('ownership preparation failed');
    }),
    activatePluginHookSessionOwnership: vi.fn(async () => undefined),
  });

  it('releases a Host transcript created before durable ownership preparation fails', async () => {
    const cleanup = vi.fn(async () => undefined);
    const createTranscript = vi.fn(async () => ({
      path: '/vendor/compatible.jsonl',
      codexPath: '/vendor/codex.jsonl',
      apply: vi.fn(async () => undefined),
      cleanup,
    }));
    const pluginHooks = new LocalPluginHooks({
      runner: new PluginHookRunner(),
      runtime: 'desktop',
      createTranscript,
    });

    await expect(
      new LocalRuntimeTurnExecutor(transcriptOptions(pluginHooks)).execute(
        executionInput({ pluginHooks: [handler] }),
      ),
    ).rejects.toThrow('ownership preparation failed');

    expect(createTranscript).toHaveBeenCalledWith({
      cwd: '/workspace',
      sessionId: 'session-1',
      messages: expect.any(Array),
    });
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('hands Hooks null transcript paths when the Host has no transcript factory', async () => {
    const pluginHooks = new LocalPluginHooks({
      runner: new PluginHookRunner(),
      runtime: 'desktop',
    });
    const beginTurn = vi
      .spyOn(pluginHooks, 'beginTurn')
      .mockRejectedValue(new Error('admission stopped'));
    const nullTranscripts = { transcriptPath: null, codexTranscriptPath: null };

    await expect(
      new LocalRuntimeTurnExecutor({
        ...transcriptOptions(pluginHooks),
        preparePluginHookSessionOwnership: vi.fn(async () => undefined),
      }).execute(executionInput({ pluginHooks: [handler] })),
    ).rejects.toThrow('admission stopped');

    expect(beginTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginHookRuntimeContext: expect.objectContaining(nullTranscripts),
      }),
      expect.objectContaining(nullTranscripts),
    );
    expect(beginTurn.mock.calls[0]?.[1]).not.toHaveProperty('transcriptCleanup');
  });
});

describe('LocalRuntimeTurnExecutor Plugin prompt admission', () => {
  it('rejects a prompt denied by a Plugin Hook and still resumes the idle countdown', async () => {
    const beginTurn = vi.spyOn(localPluginHookCoordinator, 'beginTurn').mockResolvedValue({
      decision: { decision: 'deny' },
      diagnostics: [],
    });
    const resumeIdle = vi.spyOn(localPluginHookCoordinator, 'resumeIdleCountdown');
    const runTurn = vi.fn(async () => undefined);
    const preparePluginHookSessionOwnership = vi.fn(async () => undefined);
    const activatePluginHookSessionOwnership = vi.fn(async () => undefined);

    await expect(
      new LocalRuntimeTurnExecutor({
        ...options(runTurn),
        preparePluginHookSessionOwnership,
        activatePluginHookSessionOwnership,
      }).execute(executionInput()),
    ).rejects.toThrow('User prompt was rejected by a Plugin Hook.');
    expect(runTurn).not.toHaveBeenCalled();
    expect(preparePluginHookSessionOwnership).toHaveBeenCalledOnce();
    expect(activatePluginHookSessionOwnership).toHaveBeenCalledOnce();
    expect(resumeIdle).toHaveBeenCalledWith('session-1');
    beginTurn.mockRestore();
    resumeIdle.mockRestore();
  });
});

describe('LocalRuntimeTurnExecutor Bash receipts', () => {
  it.each([true, false])(
    'bounds Bash receipt purpose text (run_in_background=%s)',
    async (runInBackground) => {
      const startBackground = vi.fn(async (_ctx: unknown, _input: unknown) => ({
        status: 'started' as const,
        taskId: 'receipt-task',
      }));
      const runManagedForeground = vi.fn(async (_ctx: unknown, _input: unknown) => ({
        status: 'auto_promoted' as const,
        taskId: 'receipt-task',
      }));
      const tool = new LocalBashTool(
        '/tmp/workspace',
        { startBackground, runManagedForeground },
        { mode: 'off' },
      );
      const command = `echo ${'x'.repeat(100_000)}`;
      for (const description of [undefined, '说明🙂'.repeat(20_000), 'Inspect workspace']) {
        const result = await tool.execute(
          {
            sessionId: 'session-1',
            turnId: 'turn-1',
            canConsumeBackgroundBashOutput: true,
          },
          { command, description, timeout_ms: 600_000, run_in_background: runInBackground },
        );
        expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(24 * 1024);
        expect(result.text).not.toContain('\uFFFD');
        for (const retained of [
          'task_id="receipt-task"',
          'Command limit: 600000ms',
          'task_output',
          'task_stop',
        ]) {
          expect(result.text).toContain(retained);
        }
        expect(result.text).toContain(
          description === 'Inspect workspace'
            ? 'Purpose: Inspect workspace\n'
            : '[purpose truncated]',
        );
        expect(result.content).toEqual([{ type: 'text', text: result.text }]);
        expect(result.details?.description).toBe(description ?? command);
        const adapter = runInBackground ? startBackground : runManagedForeground;
        expect(adapter.mock.lastCall?.[1]).toMatchObject({
          command,
          description: description ?? command,
        });
      }
    },
  );
});

/**
 * The capability overrides the canonical Worker / Verifier / Explore roles ship in
 * local-runtime-v2 `assets/agents/<role>/agent.md`. Inlined because the harness cannot
 * read those built-in Agent assets; keep in sync with their frontmatter.
 */
const BUILTIN_ROLE_CAPABILITY_OVERRIDES: Record<
  string,
  Parameters<typeof resolveAgentCapabilities>[1]
> = {
  worker: {
    tools: [
      'read',
      'write',
      'edit',
      'bash',
      'task_query',
      'task_output',
      'task_stop',
      'grep',
      'glob',
      'todowrite',
      'web_fetch',
      'website_deploy',
      'skill',
      'save_run_code_script',
    ] as never,
    features: { delegation: false, webSearch: true },
  },
  verifier: {
    tools: [
      'read',
      'grep',
      'glob',
      'bash',
      'task_query',
      'task_output',
      'task_stop',
      'web_fetch',
      'skill',
      'save_run_code_script',
    ] as never,
    builtinTools: [] as never,
    features: { mavis: false, delegation: false, webSearch: true },
  },
  explore: {
    tools: ['bash', 'read', 'grep', 'glob', 'web_fetch', 'skill', 'save_run_code_script'] as never,
    builtinTools: [] as never,
    features: { mavis: false, delegation: false, webSearch: true },
  },
};

describe('LocalRuntimeTurnExecutor Bash output capability', () => {
  it.each([
    {
      name: 'custom bash-only selector',
      role: undefined,
      selection: { tools: ['bash'] },
      allowed: false,
    },
    {
      name: 'explicit output denial',
      role: 'worker',
      selection: { disallowedTools: ['task_output'] },
      allowed: false,
    },
    {
      name: 'frozen legacy Worker selector',
      role: 'worker',
      selection: { tools: ['read', 'bash'] },
      allowed: false,
    },
    {
      name: 'frozen legacy Verifier selector',
      role: 'verifier',
      selection: { tools: ['read', 'bash'] },
      allowed: false,
    },
    {
      name: 'current Explore has no task output',
      role: 'explore',
      selection: undefined,
      allowed: false,
    },
    { name: 'current Worker controls', role: 'worker', selection: undefined, allowed: true },
    { name: 'current Verifier controls', role: 'verifier', selection: undefined, allowed: true },
  ])(
    'gates automatic Bash promotion after routing: $name',
    async ({ role, selection, allowed }) => {
      const capabilityOverride = role ? BUILTIN_ROLE_CAPABILITY_OVERRIDES[role] : undefined;
      const capabilities = resolveAgentCapabilities(undefined, capabilityOverride);
      const runManagedForeground = vi.fn(async () => ({
        status: 'auto_promoted' as const,
        taskId: 'managed-task',
      }));
      const startBackground = vi.fn(async () => ({
        status: 'started' as const,
        taskId: 'background-task',
      }));
      const direct = vi.fn<ReturnType<LocalSandboxBashOperationsFactory['create']>['exec']>(
        async (_command, _cwd, opts) => {
          opts.onData(Buffer.from('foreground output'));
          return { exitCode: 0 };
        },
      );
      const bash = toRuntimeTool(
        new LocalBashTool(
          '/tmp/workspace',
          { startBackground, runManagedForeground },
          { mode: 'off' },
          undefined,
          { create: () => ({ exec: direct }) },
        ),
      );
      const profile: LocalTurnAgentProfileFacts = {
        trustedBuiltin: role !== undefined,
        ...(role ? { canonicalRole: role } : {}),
        surface: 'task-child',
        capabilityCeiling: {
          personaEnabled: capabilities.persona.enabled,
          tools: capabilities.tools,
          features: capabilities.features,
        },
        configSelection: selection ?? { tools: capabilityOverride?.tools },
      };
      const catalog = buildLocalTurnToolCatalog({
        sessionId: 'session-1',
        skillReceipts: new ManagedSkillReceipts(),
        sources: {
          nativeTools: [
            bash,
            {
              ...runtimeMatrixTool(),
              def: { ...runtimeMatrixTool().def, name: 'task_output' },
              source: 'builtin',
            },
          ],
          mcpEntries: [],
          threadGoalTools: [],
          cuRuntimeAvailable: false,
        },
        agentProfile: profile,
        llmModel: { provider: 'p', id: 'm', contextWindow: 100_000 },
        env: {},
      });
      const opts = options(async (runInput) => {
        expect(runInput.toolContext).toHaveProperty('allowBashAutoPromotion', allowed);
        expect(runInput.toolContext).toHaveProperty('canConsumeBackgroundBashOutput', allowed);
        expect(runInput.toolContext).toHaveProperty('canConsumeBackgroundTaskOutput', allowed);
        const admittedBash = runInput.tools?.find((tool) => tool.def.name === 'bash');
        const toolContext = runInput.toolContext;
        if (!admittedBash || !toolContext) {
          throw new Error('Expected the native Bash tool and its Turn context to remain admitted');
        }
        const properties = admittedBash.def.schema.properties as Record<string, unknown>;
        expect('run_in_background' in properties).toBe(allowed);
        expect(admittedBash.def.description).toContain(
          allowed ? 'task_output' : 'foreground execution only',
        );
        expect(bash.def.schema.properties).toHaveProperty('run_in_background');
        expect(admittedBash.def.schema).not.toBe(bash.def.schema);
        const result = await admittedBash.impl.execute(
          toolContext,
          { command: 'controlled command' },
          runInput.signal,
        );
        if (allowed) expect(result.details?.status).toBe('auto_promoted');
        else {
          expect(result.text).toContain('foreground output');
          expect(result.details?.task_id).toBeUndefined();
        }
        const backgroundResult = await admittedBash.impl.execute(
          toolContext,
          { command: 'controlled background command', run_in_background: true },
          runInput.signal,
        );
        if (allowed) {
          expect(backgroundResult.details).toMatchObject({
            status: 'started',
            task_id: 'background-task',
          });
        } else {
          expect(backgroundResult).toMatchObject({
            isError: true,
            details: {
              status: 'background_output_unavailable',
              error_code: 'BASH_BACKGROUND_OUTPUT_UNAVAILABLE',
            },
          });
        }
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      });
      const input = taskExecutionInput('background');
      await new LocalRuntimeTurnExecutor(opts).execute({
        ...input,
        assembly: { ...input.assembly, tools: catalog.tools },
      });
      expect(runManagedForeground).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(startBackground).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(direct).toHaveBeenCalledTimes(allowed ? 0 : 1);
    },
  );
});

describe.each(['standard', 'lightweight'] as const)(
  'LocalRuntimeTurnExecutor Session shell in %s mode',
  (mode) => {
    it.each([
      ['git-bash', 'Selected shell: Bash'],
      ['pwsh', 'Selected shell: PowerShell 7'],
      ['windows-powershell', 'Selected shell: Windows PowerShell 5.1'],
    ] as const)('applies the context policy to the prepared %s shell', async (family, expected) => {
      const input = executionInput();
      const bash = toRuntimeTool(
        new LocalBashTool(
          '/tmp/workspace',
          {
            startBackground: vi.fn(async () => ({
              status: 'started' as const,
              taskId: 'background-task',
            })),
          },
          { mode: 'off' },
        ),
      );
      const runTurn = vi.fn(async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
        if (mode === 'lightweight') {
          expect(runInput.tools).toEqual([]);
          expect(runInput.systemPrompt).toBe(LIGHTWEIGHT_SYSTEM_PROMPT);
          expect(runInput.unexpectedToolCallFallback).toBe(LIGHTWEIGHT_TOOL_CALL_FALLBACK);
        } else {
          const description = runInput.tools?.find((tool) => tool.def.name === 'bash')?.def
            .description;
          expect(description).toContain(expected);
          if (family === 'git-bash') expect(description).not.toContain('Use $env:VAR');
        }
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      });
      await new LocalRuntimeTurnExecutor(options(runTurn)).execute({
        ...input,
        session: {
          ...input.session,
          ...(mode === 'lightweight' ? { purpose: LIGHTWEIGHT_SESSION_PURPOSE } : {}),
        },
        preparation: {
          ...input.preparation,
          agentShell: {
            schemaVersion: 1,
            requestedPreference: 'auto',
            family,
            executablePath: 'C:/shell/selected.exe',
            version: family === 'windows-powershell' ? '5.1' : '7.4',
            resolvedAt: 1,
          },
        },
        assembly: { ...input.assembly, tools: [bash] },
      });
      expect(runTurn).toHaveBeenCalledOnce();
    });
  },
);

describe('LocalRuntimeTurnExecutor Bash output provenance', () => {
  it('updates deletion guidance on the next Turn without mutating an active Turn', async () => {
    let nativeDelete = false;
    const descriptions: string[] = [];
    const executor = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        const bash = runInput.tools?.find((tool) => tool.def.name === 'bash');
        const description = bash?.def.description ?? '';
        descriptions.push(description);
        nativeDelete = !nativeDelete;
        expect(bash?.def.description).toBe(description);
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      nativeDelete: () => nativeDelete,
    });
    const bash = toRuntimeTool(new LocalBashTool('/tmp/workspace', undefined, { mode: 'off' }));
    for (let turn = 0; turn < 3; turn += 1) {
      const input = executionInput();
      await executor.execute({ ...input, assembly: { ...input.assembly, tools: [bash] } });
    }
    expect(descriptions[0]).toContain('Never fall back to permanent deletion');
    expect(descriptions[1]).not.toMatch(/mavis-trash|deletion/i);
    expect(descriptions[0]).toContain(descriptions[1]);
    expect(descriptions[2]).toBe(descriptions[0]);
  });

  it.each([
    { source: undefined, allowed: true },
    { source: 'builtin' as const, allowed: true },
    { source: 'configured' as const, allowed: false },
    { source: 'builtin-matrix' as const, allowed: false },
  ])(
    'allows explicit background Bash only for trusted native output provenance: $source',
    async ({ source, allowed }) => {
      const input = executionInput();
      const startBackground = vi.fn(async () => ({
        status: 'started' as const,
        taskId: 'background-task',
      }));
      const bash = toRuntimeTool(
        new LocalBashTool('/tmp/workspace', { startBackground }, { mode: 'off' }),
      );
      const output = {
        impl: runtimeMatrixTool().impl,
        def: { ...runtimeMatrixTool().def, name: 'task_output' },
        ...(source ? { source } : {}),
      };
      await new LocalRuntimeTurnExecutor(
        options(async (runInput) => {
          expect(runInput.toolContext).toHaveProperty('allowBashAutoPromotion', allowed);
          expect(runInput.toolContext).toHaveProperty('canConsumeBackgroundBashOutput', allowed);
          expect(runInput.toolContext).toHaveProperty('canConsumeBackgroundTaskOutput', allowed);
          const admittedBash = runInput.tools?.find((tool) => tool.def.name === 'bash');
          const toolContext = runInput.toolContext;
          if (!admittedBash || !toolContext) {
            throw new Error(
              'Expected the native Bash tool and its Turn context to remain admitted',
            );
          }
          expect('run_in_background' in admittedBash.def.schema.properties).toBe(allowed);
          const result = await admittedBash.impl.execute(
            toolContext,
            { command: 'controlled background command', run_in_background: true },
            runInput.signal,
          );
          if (allowed) {
            expect(result.details).toMatchObject({ status: 'started', task_id: 'background-task' });
          } else {
            expect(result).toMatchObject({
              isError: true,
              details: {
                status: 'background_output_unavailable',
                error_code: 'BASH_BACKGROUND_OUTPUT_UNAVAILABLE',
              },
            });
          }
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
      ).execute({ ...input, assembly: { ...input.assembly, tools: [bash, output] } });
      expect(startBackground).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );
});

describe('LocalRuntimeTurnExecutor Host Bash guidance', () => {
  it('keeps the admitted tools when the Host provides no Bash guidance', async () => {
    const bash = toRuntimeTool(new LocalBashTool('/tmp/workspace', undefined, { mode: 'off' }));
    const runTurn = vi.fn(async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
      expect(runInput.tools?.find((tool) => tool.def.name === 'bash')).toBe(bash);
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const input = executionInput();
    await new LocalRuntimeTurnExecutor({
      ...options(runTurn),
      prepareBashTools: undefined,
    }).execute({
      ...input,
      assembly: { ...input.assembly, tools: [bash] },
    });
    expect(runTurn).toHaveBeenCalledOnce();
  });

  it('passes the admitted tools and Turn facts to the Host and runs its result', async () => {
    const read = runtimeMatrixTool();
    const prepared = { ...read, def: { ...read.def, description: 'Host prepared' } };
    const prepareBashTools = vi.fn(() => [prepared]);
    const agentShell = {
      schemaVersion: 1 as const,
      requestedPreference: 'auto' as const,
      family: 'pwsh' as const,
      executablePath: 'C:/shell/pwsh.exe',
      version: '7.4',
      resolvedAt: 1,
    };
    const runTurn = vi.fn(async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
      expect(runInput.tools).toEqual([prepared]);
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const input = executionInput();
    await new LocalRuntimeTurnExecutor({
      ...options(runTurn),
      prepareBashTools,
      nativeDelete: () => true,
    }).execute({
      ...input,
      preparation: { ...input.preparation, agentShell },
      assembly: { ...input.assembly, tools: [read] },
    });
    expect(prepareBashTools).toHaveBeenCalledWith([read], false, true, agentShell);
  });
});

describe('LocalRuntimeTurnExecutor PTC program Bash promotion', () => {
  it.each([
    { name: 'a native task_output', source: 'builtin' as const, allowed: true },
    { name: 'a native task_output without source', source: undefined, allowed: true },
    { name: 'a configured task_output namesake', source: 'configured' as const, allowed: false },
    { name: 'no task_output', source: null, allowed: false },
  ])(
    'sets the Turn fact on a PTC Turn with $name and keeps the foreground Bash wording in run_code',
    async ({ source, allowed }) => {
      const bash = toRuntimeTool(
        new LocalBashTool('/tmp/workspace', { startBackground: vi.fn() }, { mode: 'off' }),
      );
      const output = {
        impl: runtimeMatrixTool().impl,
        def: { ...runtimeMatrixTool().def, name: 'task_output' },
        ...(source ? { source } : {}),
      };
      const catalog = buildLocalTurnToolCatalog({
        sessionId: 'session-1',
        skillReceipts: new ManagedSkillReceipts(),
        sources: {
          nativeTools: source === null ? [bash] : [bash, output],
          mcpEntries: [],
          threadGoalTools: [],
          cuRuntimeAvailable: false,
        },
        agentProfile: {
          trustedBuiltin: true,
          canonicalRole: 'mavis',
          surface: 'interactive',
          capabilityCeiling: {
            personaEnabled: true,
            features: { mavis: true, delegation: true, webSearch: true },
          },
        },
        llmModel: { provider: 'p', id: 'm', contextWindow: 100_000 },
        env: {},
        ptcEnabled: true,
      });
      const input = executionInput();
      await new LocalRuntimeTurnExecutor(
        options(async (runInput) => {
          // The Turn's own fact, forwarded by Agent Core to run_code children (ptc-tool-executor.ts).
          expect(runInput.toolContext).toHaveProperty('allowBashAutoPromotion', allowed);
          expect(runInput.ptcTools?.map(({ def }) => def.name)).toEqual(
            source === null ? ['bash'] : ['bash', 'task_output'],
          );
          // task_output and bash are run_code children only, never top-level.
          // tool_search is listed on every Turn since on-demand loading.
          expect(runInput.tools?.map(({ def }) => def.name)).toEqual(['run_code', 'tool_search']);
          const description =
            runInput.tools?.find(({ def }) => def.name === 'run_code')?.def.description ?? '';
          expect(description).toContain('yields to a managed background task without restarting');
          expect(description).toContain('extends the program to fit it');
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
      ).execute({ ...input, assembly: { ...input.assembly, tools: catalog.tools } });
    },
  );
});

describe('LocalRuntimeTurnExecutor Plugin Agent roster', () => {
  it('injects the Turn lease roster into the tool context only when Plugin Agents exist', async () => {
    const agent = {
      scopedName: 'review:security',
      pluginName: 'review',
      agentName: 'security',
      sourceFormat: 'minimax' as const,
      origin: 'local' as const,
      packageDigest: 'sha256:review',
      pluginRoot: '/plugins/review',
      description: 'Reviews security.',
      systemPrompt: 'Body',
    };
    const contexts: unknown[] = [];
    const run = async (desktopCapabilities?: LocalTurnExecutionInput['desktopCapabilities']) => {
      const input = executionInput(desktopCapabilities ? { desktopCapabilities } : {});
      await new LocalRuntimeTurnExecutor(
        options(async (runInput) => {
          contexts.push(runInput.toolContext);
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
      ).execute(input);
    };
    const view = {
      revision: 'rev-1',
      plugins: [],
      skills: [],
      runtimeTools: [],
      runtimeToolBindings: [],
    };

    await run({ ...view, agents: [agent] });
    await run({ ...view, agents: [] });

    const roster = Reflect.get(contexts[0] as object, 'pluginAgents') as {
      resolve(name: string): unknown;
      list(): unknown[];
    };
    expect(roster.list()).toEqual([agent]);
    expect(roster.resolve('REVIEW:SECURITY')).toBe(agent);
    expect(contexts[1]).not.toHaveProperty('pluginAgents');
  });
});

/** A tool_search tool with one deferred MCP tool behind it, so requests carry the catalog. */
function deferredCatalogTools() {
  const search = defineRuntimeTool({
    name: 'tool_search',
    description: 'search',
    schema: Type.Object({}),
    execute: async () => ({ tool_name: 'tool_search', text: '', content: [] }),
  });
  const deferred = defineRuntimeTool({
    name: 'mcp__docs__search',
    description: 'Search docs',
    schema: Type.Object({ q: Type.String() }),
    execute: async () => ({ tool_name: 'mcp__docs__search', text: '', content: [] }),
  });
  return [
    attachToolSearchTurnFacts(search, {
      deferredEntries: [{ source: 'configured', serverName: 'docs', tool: deferred }],
      catalog: { callForm: 'mcp_invoke', exactSelect: false },
      callForm: 'mcp_invoke',
      directCall: false,
      carryAcrossCompaction: false,
    }),
  ];
}

/** Executor options running a real Pi runner whose model answers "done", recording every request. */
function recordingProviderOptions() {
  const providerMessages: string[][] = [];
  const executorOptions = options(async (runInput) => {
    await new PiTurnRunner().runTurn({
      ...runInput,
      toolConfig: { tools: runInput.tools, context: runInput.toolContext! },
      llm: {
        ...runInput.llm,
        streamFn: (model, context) => {
          providerMessages.push(context.messages.map((message) => JSON.stringify(message)));
          const final = {
            ...afterToolContext().assistantMessage,
            role: 'assistant' as const,
            api: model.api,
            content: [{ type: 'text' as const, text: 'done' }],
            stopReason: 'stop' as const,
          };
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'done', reason: 'stop', message: final });
          stream.end(final);
          return stream;
        },
      },
    });
  });
  return { providerMessages, executorOptions };
}

describe('LocalRuntimeTurnExecutor lightweight context mode', () => {
  it('keeps the standard provider context byte-for-byte and trims only explicit lightweight roots', async () => {
    const tool = {
      def: {
        name: 'fixture_tool',
        description: 'Fixture tool',
        schema: { type: 'object', properties: { value: { type: 'string' } } },
      },
      impl: { execute: vi.fn() },
    } as never;
    const captures: LocalRuntimeTurnRunnerInput<LocalToolContext>[] = [];
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captures.push(runInput);
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    const base = executionInput({
      assembly: { ...assembly(), tools: [tool] },
    });
    const standardFixture =
      '{"systemPrompt":"extension system\\n\\nbase system","tools":[{"name":"fixture_tool","description":"Fixture tool","schema":{"type":"object","properties":{"value":{"type":"string"}}}}]}';

    await runner.execute(base);
    const standard = captures.at(-1)!;
    expect(
      JSON.stringify({
        systemPrompt: standard.systemPrompt,
        tools: standard.tools?.map(({ def }) => ({
          name: def.name,
          description: def.description,
          schema: def.schema,
        })),
      }),
    ).toBe(standardFixture);
    expect(standard.unexpectedToolCallFallback).toBeUndefined();

    await runner.execute(
      executionInput({
        assembly: { ...assembly(), tools: [tool] },
        session: {
          ...base.session,
          purpose: LIGHTWEIGHT_SESSION_PURPOSE,
        },
      }),
    );
    const lightweight = captures.at(-1)!;
    expect(lightweight.systemPrompt).toBe(LIGHTWEIGHT_SYSTEM_PROMPT);
    expect(lightweight.tools).toEqual([]);
    expect(lightweight.contextUsagePromptRanges).toBeUndefined();
    expect(lightweight.unexpectedToolCallFallback).toBe(LIGHTWEIGHT_TOOL_CALL_FALLBACK);
  });

  it('sends no deferred-tool catalog to a lightweight root, which has no tools to load it', async () => {
    const tools = deferredCatalogTools();
    const { providerMessages, executorOptions } = recordingProviderOptions();
    const runner = new LocalRuntimeTurnExecutor(executorOptions);
    const base = executionInput({ assembly: { ...assembly(), tools } });
    await runner.execute(base);
    await runner.execute(
      executionInput({
        assembly: { ...assembly(), tools },
        session: { ...base.session, purpose: LIGHTWEIGHT_SESSION_PURPOSE },
      }),
    );
    const catalogs = providerMessages.map(
      (request) => request.filter((message) => message.includes('<deferred-tool-catalog>')).length,
    );
    expect(catalogs).toEqual([1, 0]);
  });

  it('does not propagate lightweight mode to task or branch child Sessions', async () => {
    const prompts: string[] = [];
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        prompts.push(runInput.systemPrompt);
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    const base = executionInput();
    for (const session of [
      {
        ...base.session,
        purpose: LIGHTWEIGHT_SESSION_PURPOSE,
        sessionType: 'branch' as const,
        sessionKind: 'task' as const,
        parentSessionId: 'parent',
      },
      {
        ...base.session,
        purpose: LIGHTWEIGHT_SESSION_PURPOSE,
        sessionType: 'branch' as const,
        parentSessionId: 'parent',
      },
    ]) {
      await runner.execute(executionInput({ session }));
    }
    expect(prompts).toEqual(['extension system\n\nbase system', 'extension system\n\nbase system']);
  });

  it.each([
    'code-review:context-mode:lightweight',
    'context-mode:lightweight:im',
    ' context-mode:lightweight',
  ])('keeps mixed purpose %j on the standard tool surface', async (purpose) => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const tool = {
      def: { name: 'read', description: 'Read', schema: { type: 'object' } },
      impl: { execute: vi.fn() },
    } as never;
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    const base = executionInput();
    await runner.execute(
      executionInput({
        session: { ...base.session, purpose },
        assembly: { ...assembly(), tools: [tool] },
      }),
    );
    expect(captured?.tools?.map(({ def }) => def.name)).toEqual(['read']);
    expect(captured?.systemPrompt).toBe('extension system\n\nbase system');
  });

  it('sends the prepared system prompt alone when the override turns extension prompts off', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    const base = executionInput();
    await runner.execute(
      executionInput({
        preparation: {
          ...base.preparation,
          agentConfig: {
            ...base.preparation.agentConfig,
            promptOverrideExtensionPromptsOff: true,
            contextUsagePromptRanges: [{ kind: 'OTHER', startOffset: 5, endOffset: 11 }],
          },
        },
      }),
    );
    expect(captured?.systemPrompt).toBe('base system');
    const range = captured?.contextUsagePromptRanges?.[0];
    expect(range && captured?.systemPrompt.slice(range.startOffset, range.endOffset)).toBe(
      'system',
    );
  });

  it('hands the Turn tool-content registry to the runner', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const toolCallContent = new TurnToolCallContent();
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    await runner.execute(executionInput({ toolCallContent }));
    expect(captured?.toolCallContent).toBe(toolCallContent);
  });

  it('strips tools and uses LIGHTWEIGHT_SYSTEM_PROMPT on a lightweight root Session across turns and compaction', () => {
    const base = executionInput();
    const context = {
      systemPrompt: 'full compaction system prompt',
      tools: [{ name: 'read' }],
    };
    expect(
      resolveProviderContextMode(
        { ...base.session, purpose: LIGHTWEIGHT_SESSION_PURPOSE },
        context,
      ),
    ).toEqual({
      systemPrompt: LIGHTWEIGHT_SYSTEM_PROMPT,
      tools: [],
    });
  });
});

describe('LocalRuntimeTurnExecutor', () => {
  it('projects runtime events before they reach the v2 commit pipeline', async () => {
    const delivered: string[] = [];
    const input = executionInput({
      onRuntimeEvent: vi.fn(async (event) => {
        delivered.push(event.event_id);
      }),
    });
    const executorOptions = options(async (runInput) => {
      await runInput.eventWriter.appendEvents([
        {
          ...terminalEvent(RuntimeEventStatus.COMPLETED),
          event_id: 'candidate-xml-chunk',
          runtime_seq: 1,
          payload: { status: RuntimeEventStatus.RUNNING },
        },
        terminalEvent(RuntimeEventStatus.COMPLETED),
      ]);
    });
    const projectRuntimeEvent = vi.fn(async ({ event }: { readonly event: RuntimeEvent }) =>
      event.event_id === 'candidate-xml-chunk' ? undefined : event,
    );
    const runner = new LocalRuntimeTurnExecutor({
      ...executorOptions,
      projectRuntimeEvent,
    });

    await expect(runner.execute(input)).resolves.toEqual({ status: 'completed' });
    expect(delivered).toEqual([`terminal-${RuntimeEventStatus.COMPLETED}`]);
    expect(projectRuntimeEvent).toHaveBeenCalledTimes(2);
    expect(projectRuntimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        turnId: 'turn-1',
      }),
    );
  });

  it('maps the complete Host input into RunTurnInput and awaits history/event callbacks', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const order: string[] = [];
    const base = executionInput();
    const input = executionInput({
      session: {
        ...base.session,
        agentName: 'main',
        sessionKind: 'cron',
        sessionType: 'branch',
        parentSessionId: 'parent session/with separators',
        sessionOrigin: 'legacy-opencode',
        createdAtMs: 1_700_000_000_000,
        isDefaultWorkspace: false,
        purpose: 'scheduled maintenance',
      },
      agent: { ...base.agent, resourceAgentName: 'resource-owner' },
      onRuntimeEvent: vi.fn(async (event) => {
        order.push(`event:${event.event_id}`);
      }),
      onHistoryChanged: vi.fn(async () => {
        await Promise.resolve();
        order.push('history');
      }),
    });
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.hooks?.onHistoryChangedHook?.[0]?.({
          sessionId: 'session-1',
          turnId: 'turn-1',
          reason: 'messageDelta',
          messages: [{ role: 'user', content: 'new', timestamp: 2 }],
        });
        await runInput.eventWriter.appendEvents([
          {
            ...terminalEvent(RuntimeEventStatus.COMPLETED),
            event_id: 'event-1',
            runtime_seq: 1,
            payload: { status: RuntimeEventStatus.RUNNING },
          },
          terminalEvent(RuntimeEventStatus.COMPLETED),
        ]);
      }),
    );

    await expect(runner.execute(input)).resolves.toEqual({ status: 'completed' });

    expect(captured).toMatchObject({
      sessionId: 'session-1',
      turnId: 'turn-1',
      workspaceDir: '/workspace',
      systemPrompt: 'extension system\n\nbase system',
      userMessage: {
        text:
          'extension user\n\n<system-reminder>urgent reminder</system-reminder>' +
          '\n\n<system-reminder>normal reminder</system-reminder>\n\nhello',
      },
      reviewUserInput: 'hello',
      llm: { apiKey: 'credential' },
      history: input.history.messages,
      signal: input.lease.signal,
      caller: 'chat',
      captureToolTiming: true,
      tools: [],
      disableBuiltinToolFallback: true,
      evalSessionFields: {
        agentName: 'mavis',
        sessionKind: 'cron',
        sessionType: 'branch',
        parentSessionId: 'parent session/with separators',
        sessionOrigin: 'legacy-opencode',
        sessionCreatedAtMs: 1_700_000_000_000,
        isDefaultWorkspace: false,
        sessionPurpose: 'scheduled maintenance',
      },
      toolContext: {
        sessionId: 'session-1',
        turnId: 'turn-1',
        permissionScope: 'workspace',
      },
    });
    expect(captured?.llm.payloadTransform).toEqual(expect.any(Function));
    expect(captured?.userMessage.attachments).toHaveLength(1);
    // The Tool Search context registers its iteration and initial hooks on every Turn,
    // and the skill catalog window context follows Tool Search's iteration hook.
    expect(captured?.hooks?.beforeLlmCallHook).toEqual([
      ...(input.assembly.hooks.beforeLlmCallHook ?? []),
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
    ]);
    // Tool Search's and the skill catalog window's response hooks come first.
    expect(captured?.hooks?.afterLlmCallHook).toEqual([
      expect.any(Function),
      expect.any(Function),
      ...(input.assembly.hooks.afterLlmCallHook ?? []),
    ]);
    expect(captured?.hooks?.onHistoryChangedHook).toHaveLength(2);
    expect(order).toEqual([
      'history',
      'event:event-1',
      `event:terminal-${RuntimeEventStatus.COMPLETED}`,
    ]);
  });

  it('keeps Turn execution fail-open when the SessionContext eval projection throws', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const input = executionInput();
    const session = { ...input.session };
    Object.defineProperty(session, 'purpose', {
      get: () => {
        throw new Error('purpose unavailable');
      },
    });
    const reportFailure = vi.fn(() => {
      throw new Error('diagnostic unavailable');
    });
    const runner = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      reportFailure,
    });

    await expect(runner.execute({ ...input, session })).resolves.toEqual({ status: 'completed' });

    expect(captured?.evalSessionFields).toBeUndefined();
    expect(reportFailure).toHaveBeenCalledWith(
      'session-1',
      'local_eval_session_fields_failed:Error',
    );
  });
});

describe('LocalRuntimeTurnExecutor product response hooks', () => {
  it('runs product response hooks after every other after-LLM hook, so a retry skips them', async () => {
    const product = vi.fn(async () => ({
      type: 'followUp' as const,
      reason: 'advisor_review',
      prompt: 'Check the null case.',
    }));
    const retry = vi.fn(() => ({ type: 'retry' as const, reason: 'empty', prompt: 'Again.' }));
    let afterLlmCall: readonly ((input: never) => unknown)[] | undefined;
    const executorOptions = options(async (runInput) => {
      afterLlmCall = runInput.hooks?.afterLlmCallHook as typeof afterLlmCall;
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const input = executionInput();

    await new LocalRuntimeTurnExecutor({
      ...executorOptions,
      canAppendExecutionBudgetReminder: () => true,
      productRequestHooks: () => ({ afterLlmCall: [product] }),
    }).execute({
      ...input,
      assembly: {
        ...input.assembly,
        hooks: { ...input.assembly.hooks, afterLlmCallHook: [retry] },
      },
    });

    // The assembly's retry hook comes right before the one product hook, which is last.
    expect(afterLlmCall?.indexOf(retry as never)).toBe((afterLlmCall?.length ?? 0) - 2);
    const reply = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
      stopReason: 'stop',
    };
    await afterLlmCall?.at(-1)?.({
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: reply,
      messages: [reply],
    } as never);
    expect(product).toHaveBeenCalledOnce();
  });
});

describe('LocalRuntimeTurnExecutor runtime contracts', () => {
  it('starts continuation with the selected canonical provider history', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const history = agentReferenceText('unfinished work');
    const resolveAgentReference = vi.fn(async () => 'authorized' as const);
    const runner = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      executionPreparation: agentReferenceExecutionPreparation(resolveAgentReference),
    });
    const base = agentReferenceExecutionInput({
      agentProfile: {
        agent_role: 'orchestrator',
        canonical_view_name: 'mavis',
        trusted_builtin: true,
        surface: 'interactive',
      },
      current: '',
      history,
    });
    const input = agentReferenceExecutionInput({
      agentProfile: {
        agent_role: 'orchestrator',
        canonical_view_name: 'mavis',
        trusted_builtin: true,
        surface: 'interactive',
      },
      current: '',
      history,
    });
    const continuation: LocalTurnExecutionInput = {
      ...input,
      request: {
        ...base.request,
        requiresInputReview: false,
        executionMode: 'continuation',
      },
      runnerHistory: {
        revision: 'r-runner',
        messages: [{ role: 'user', content: history, timestamp: 1 }],
      },
    };

    await expect(runner.execute(continuation)).resolves.toEqual({ status: 'completed' });

    expect(captured).toMatchObject({
      startMode: 'continue',
      history: continuation.runnerHistory?.messages,
    });
    expect(captured?.history?.[0]).toMatchObject({ content: history });
    expect(continuation.history.messages).toEqual(base.history.messages);
    expect(resolveAgentReference).not.toHaveBeenCalled();
  });

  it('passes materialized deployed website source to the runtime prompt', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const executorOptions = options(async (runInput) => {
      captured = runInput;
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        promptText:
          '<deployed-website-context>{"node_id":"node-1","source_path":"/workspace/source"}</deployed-website-context>',
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        confirmBackgroundTaskReads: vi.fn(async () => undefined),
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard: vi.fn(async () => undefined),
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );
    const runner = new LocalRuntimeTurnExecutor(executorOptions);
    const input = executionInput({
      assembly: { ...assembly(), userPromptPrefix: '', reminders: [] },
    });

    await expect(runner.execute(input)).resolves.toEqual({ status: 'completed' });

    expect(captured?.userMessage.text).toContain('"source_path":"/workspace/source"');
  });
});

describe('LocalRuntimeTurnExecutor Agent reference canonical history', () => {
  const unavailableInternalAgent = (displayName: string) =>
    `这是当前不可调用的内部 Agent 引用，显示名为 ${JSON.stringify(`@${displayName}`)}。不要将其视为联系人或外部 @ 提及。`;

  const mainProfile = {
    agent_role: 'orchestrator',
    canonical_view_name: 'mavis',
    trusted_builtin: true,
    surface: 'interactive',
  } as const;

  it('projects current references once and keeps committed history unchanged', async () => {
    const current = agentReferenceText('fix current');
    const history = agentReferenceText('fix history');
    const resolveAgentReference = vi.fn(async () => 'authorized' as const);
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    let initialHookInput: PiBeforeLlmCallHookInput | undefined;
    const executor = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      executionPreparation: agentReferenceExecutionPreparation(resolveAgentReference),
      backgroundCadenceReminder: {
        prepare: vi.fn(async ({ hookInput }) => {
          initialHookInput = hookInput;
          return { beforeUserMessages: [], hook: async () => undefined };
        }),
      },
    });
    const input = agentReferenceExecutionInput({
      agentProfile: mainProfile,
      current,
      history,
    });

    await expect(executor.execute(input)).resolves.toEqual({ status: 'completed' });

    const projectedCurrent = '通过 Task tool 调用 agent:coder Agent fix current';
    expect(captured?.userMessage.text).toBe(projectedCurrent);
    expect(captured?.history?.[0]).toMatchObject({
      role: 'user',
      content: history,
      timestamp: 7,
    });
    expect(initialHookInput?.canonicalMessages[0]).toMatchObject({
      role: 'user',
      content: history,
      timestamp: 7,
    });
    expect(input.canonicalUserInput.text).toBe(current);
    expect(input.history.messages[0]).toMatchObject({
      role: 'user',
      content: history,
      timestamp: 7,
    });
    expect(resolveAgentReference).toHaveBeenCalledTimes(1);
    expect(resolveAgentReference).toHaveBeenCalledWith('agent:coder');
  });

  it.each([
    [
      'direct SubAgent',
      {
        agent_role: 'worker',
        canonical_view_name: 'worker',
        trusted_builtin: true,
        surface: 'interactive',
      },
    ],
    [
      'task child',
      {
        agent_role: 'orchestrator',
        canonical_view_name: 'mavis',
        trusted_builtin: true,
        surface: 'task-child',
      },
    ],
  ] as const)('does not resolve references from a %s model input', async (_label, agentProfile) => {
    const current = agentReferenceText('fix current');
    const history = agentReferenceText('fix history');
    const resolveAgentReference = vi.fn(async () => 'authorized' as const);
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const executor = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      executionPreparation: agentReferenceExecutionPreparation(resolveAgentReference),
    });

    await expect(
      executor.execute(agentReferenceExecutionInput({ agentProfile, current, history })),
    ).resolves.toEqual({ status: 'completed' });

    expect(resolveAgentReference).not.toHaveBeenCalled();
    expect(captured?.userMessage.text).toBe(`${unavailableInternalAgent('Coder')} fix current`);
    expect(captured?.history?.[0]).toMatchObject({
      content: history,
    });
    expect(captured?.userMessage.text).not.toContain('<agent-reference');
  });

  it('appends the planned skill availability update to the Turn user message', async () => {
    const notice =
      '<system-reminder>\n<skill-availability-update>\nAdded: pdf\n</skill-availability-update>\n</system-reminder>';
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    const input = executionInput();

    await expect(
      executor.execute({
        ...input,
        preparation: { ...input.preparation, skillAvailabilityNotice: notice },
      }),
    ).resolves.toEqual({ status: 'completed' });

    expect(captured?.userMessage.text).toContain(notice);
    expect(captured?.userMessage.text.indexOf(notice)).toBeLessThan(
      captured?.userMessage.text.indexOf('hello') ?? -1,
    );
  });

  it('sends no skill availability update to a lightweight root Session', async () => {
    const notice =
      '<system-reminder>\n<skill-availability-update>\nAdded: pdf\n</skill-availability-update>\n</system-reminder>';
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    const input = executionInput();

    await executor.execute({
      ...input,
      session: { ...input.session, purpose: LIGHTWEIGHT_SESSION_PURPOSE },
      preparation: { ...input.preparation, skillAvailabilityNotice: notice },
    });

    expect(captured?.systemPrompt).toBe(LIGHTWEIGHT_SYSTEM_PROMPT);
    expect(captured?.userMessage.text).not.toContain('<skill-availability-update>');
  });

  it.each([
    ['unknown', 'unknown', { requestRef: 'agent:missing', displayName: 'Missing' }],
    ['self', 'unauthorized', { requestRef: 'agent:mavis', displayName: 'Mavis' }],
  ] as const)(
    'degrades a %s main-surface reference to visible text',
    async (_label, resolution, reference) => {
      const current = agentReferenceText('fix current', reference);
      const history = agentReferenceText('fix history', reference);
      const resolveAgentReference = vi.fn(async () => resolution);
      let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
      const executor = new LocalRuntimeTurnExecutor({
        ...options(async (runInput) => {
          captured = runInput;
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
        executionPreparation: agentReferenceExecutionPreparation(resolveAgentReference),
      });

      await expect(
        executor.execute(
          agentReferenceExecutionInput({ agentProfile: mainProfile, current, history }),
        ),
      ).resolves.toEqual({ status: 'completed' });

      expect(resolveAgentReference).toHaveBeenCalledTimes(1);
      expect(captured?.userMessage.text).toBe(
        `${unavailableInternalAgent(reference.displayName)} fix current`,
      );
      expect(captured?.history?.[0]).toMatchObject({
        content: history,
      });
      expect(captured?.userMessage.text).not.toContain('<agent-reference');
    },
  );
});

describe('LocalRuntimeTurnExecutor structured output', () => {
  it('binds json_object to every Provider call in the Turn', async () => {
    const baseInput = executionInput();
    const input = executionInput({
      request: {
        ...baseInput.request,
        outputContract: { type: 'json_object' },
      },
      preparation: {
        ...baseInput.preparation,
        llm: {
          ...baseInput.preparation.llm,
          supportsJsonObjectOutput: true,
        },
      } as never,
    });
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        const payload: Record<string, unknown> = {};
        await expect(runInput.llm.payloadTransform?.(payload, runInput.llm.model)).resolves.toBe(
          payload,
        );
        expect(payload).toEqual({ response_format: { type: 'json_object' } });
        const checkpointPayload: Record<string, unknown> = {};
        await expect(
          runInput.llm.auxiliaryPayloadTransform?.(checkpointPayload, runInput.llm.model),
        ).resolves.toBeUndefined();
        expect(checkpointPayload).not.toHaveProperty('response_format');
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await expect(runner.execute(input)).resolves.toEqual({ status: 'completed' });
  });

  it('rejects json_object for an OpenAI-compatible model without an explicit capability', async () => {
    const baseInput = executionInput();
    const runTurn = vi.fn(async () => undefined);
    const input = executionInput({
      request: {
        ...baseInput.request,
        outputContract: { type: 'json_object' },
      },
      preparation: {
        ...baseInput.preparation,
        agentConfig: {
          ...baseInput.preparation.agentConfig,
          model: {
            provider: 'provider',
            model_id: 'model',
            capabilities: { support_json_object_output: true },
          },
        },
        llm: {
          ...baseInput.preparation.llm,
          supportsJsonObjectOutput: false,
        },
      } as never,
    });
    const runner = new LocalRuntimeTurnExecutor(options(runTurn));

    await expect(runner.execute(input)).rejects.toMatchObject({
      category: 'config',
      code: 'MODEL_CAPABILITY_UNAVAILABLE',
      retryable: false,
    });
    expect(runTurn).not.toHaveBeenCalled();
  });

  it('binds the accepted output contract to the final Provider payload transform', async () => {
    const outputSchema = { type: 'object', required: ['status'] };
    const baseInput = executionInput();
    const input = executionInput({
      request: {
        ...baseInput.request,
        outputContract: { type: 'json_schema', schema: outputSchema },
      },
    });
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        const payload: Record<string, unknown> = {};
        await expect(runInput.llm.payloadTransform?.(payload, runInput.llm.model)).resolves.toBe(
          payload,
        );
        expect(payload).toEqual({
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'mcode_output',
              strict: true,
              schema: outputSchema,
            },
          },
        });
        const checkpointPayload: Record<string, unknown> = {};
        await expect(
          runInput.llm.auxiliaryPayloadTransform?.(checkpointPayload, runInput.llm.model),
        ).resolves.toBeUndefined();
        expect(checkpointPayload).not.toHaveProperty('response_format');
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await expect(runner.execute(input)).resolves.toEqual({ status: 'completed' });
  });

  it('rejects an unsupported output contract before invoking the Turn runtime', async () => {
    const baseInput = executionInput();
    const runTurn = vi.fn(async () => undefined);
    const input = executionInput({
      request: {
        ...baseInput.request,
        outputContract: {
          type: 'json_schema',
          schema: { type: 'object', required: ['status'] },
        },
      },
      preparation: {
        ...baseInput.preparation,
        llm: {
          ...baseInput.preparation.llm,
          model: { ...baseInput.preparation.llm.model, api: 'openai-codex-responses' },
        },
      },
    });
    const runner = new LocalRuntimeTurnExecutor(options(runTurn));

    await expect(runner.execute(input)).rejects.toMatchObject({
      category: 'config',
      code: 'MODEL_CAPABILITY_UNAVAILABLE',
      retryable: false,
    });
    expect(runTurn).not.toHaveBeenCalled();
  });
});

describe('LocalRuntimeTurnExecutor preparation marks', () => {
  it('ends the preparing stage when it hands the turn to the runner', async () => {
    const runTurn = vi.fn(async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const turnTiming = { acceptedAtMs: 10, hostStartedAtMs: 20, assembledAtMs: 30 };

    await new LocalRuntimeTurnExecutor({ ...options(runTurn), nowMs: () => 45 }).execute(
      executionInput({ turnTiming }),
    );

    expect(runTurn.mock.calls[0]?.[0].turnTiming).toEqual({ ...turnTiming, preparedAtMs: 45 });
  });

  it('passes no marks for a turn its host did not time', async () => {
    const runTurn = vi.fn(async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });

    await new LocalRuntimeTurnExecutor(options(runTurn)).execute(executionInput());

    expect(runTurn.mock.calls[0]?.[0]).not.toHaveProperty('turnTiming');
  });
});

describe('LocalRuntimeTurnExecutor File API', () => {
  it('binds the native Session upload store and turn cancellation to the final payload', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ file: { file_id: 'file-v2' }, base_resp: { status_code: 0 } }),
          { status: 200 },
        ),
    );
    const get = vi.fn(() => undefined);
    const set = vi.fn(() => undefined);
    const base = executionInput();
    const input = executionInput({
      preparation: {
        agentConfig: {
          ...base.preparation.agentConfig,
          model: {
            provider: 'minimax',
            model_id: 'MiniMax-M3',
            capabilities: {
              support_files_api: true,
              files_api_upload_endpoint: '/v1/files/upload',
            },
          },
        },
        llm: {
          ...base.preparation.llm,
          managedProvider: true,
          fileApiGatewayAuth: {
            gatewayHeaders: { Token: 'matrix-token' },
            callerIdentityHash: 'caller-user-1',
          },
          model: {
            ...base.preparation.llm.model,
            api: MESSAGES_API,
            baseUrl: `https://gateway.example/mavis/api/v1/llm/${MESSAGES_SUFFIX}`,
          },
        },
      },
    });
    const runnerOptions = options(async (runInput) => {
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
      await expect(runInput.llm.payloadTransform?.(payload, runInput.llm.model)).resolves.toBe(
        payload,
      );
      expect(payload.messages[0]?.content[0]?.source).toEqual({
        type: 'url',
        url: 'mm_file://file-v2',
      });
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const runner = new LocalRuntimeTurnExecutor({
      ...runnerOptions,
      fileApi: {
        uploadStores: {
          forSession: (sessionId) => {
            expect(sessionId).toBe('session-1');
            return { get, set };
          },
        },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    });

    await expect(runner.execute(input)).resolves.toEqual({ status: 'completed' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(set).toHaveBeenCalledOnce();
  });
});

describe('LocalRuntimeTurnExecutor context publication', () => {
  it.each([
    [RuntimeEventStatus.COMPLETED, { status: 'completed' }],
    [
      RuntimeEventStatus.ABORTED,
      { status: 'aborted', reason: `terminal:${RuntimeEventStatus.ABORTED}` },
    ],
  ])('maps terminal status %s to a Host outcome', async (status, expected) => {
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        await runInput.eventWriter.pushRuntime(terminalEvent(status));
      }),
    );

    await expect(runner.execute(executionInput())).resolves.toEqual(expected);
  });

  it('preserves a completed runner wait-for-user signal in the Host outcome', async () => {
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        return { outcome: { status: 'completed', waitingForUser: true } };
      }),
    );

    await expect(runner.execute(executionInput())).resolves.toEqual({
      status: 'completed',
      waitingForUser: true,
    });
  });
});

/** Builds a Turn input on a platform (managed) or custom (BYOK) model. */
function suggestionInput(
  managedProvider: boolean,
  overrides: Parameters<typeof executionInput>[0] = {},
): LocalTurnExecutionInput {
  const input = executionInput(overrides);
  return {
    ...input,
    preparation: { ...input.preparation, llm: { ...input.preparation.llm, managedProvider } },
  } as LocalTurnExecutionInput;
}

const managedInput = (overrides: Parameters<typeof executionInput>[0] = {}) =>
  suggestionInput(true, overrides);

async function suggestionHooks(
  runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>,
  status = RuntimeEventStatus.COMPLETED,
): Promise<void> {
  await runInput.hooks?.onLlmCallPreparedHook?.at(-1)?.({
    sessionId: 'session-1',
    turnId: 'turn-1',
    phase: 'initial',
    scope: 'agent',
    messages: [{ role: 'user', content: 'hello', timestamp: 0 }],
    model: runInput.llm.model,
    systemPrompt: 'base system',
    tools: [],
    thinkingLevel: 'off',
  } as never);
  await runInput.hooks?.afterLlmCallHook?.at(-1)?.({
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      api: 'anthropic-messages',
      provider: 'provider',
      model: 'model',
      usage: {
        input: 20,
        output: 12,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 32,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 1,
    },
  } as never);
  await runInput.eventWriter.pushRuntime(terminalEvent(status));
}

describe('LocalRuntimeTurnExecutor prompt suggestion', () => {
  it.each([true, false])(
    'collects the same way for a platform model and a custom model (managed: %s)',
    async (managedProvider) => {
      // No model is special-cased: a custom (BYOK) model collects like a platform one.
      const committed = vi.fn();
      const runner = new LocalRuntimeTurnExecutor({
        ...options(async (runInput) => {
          await suggestionHooks(runInput);
        }),
        promptSuggestion: { enabled: () => true, turnStarted: () => undefined, committed },
      });
      const outcome = await runner.execute(suggestionInput(managedProvider));
      runner.afterSuccessfulCommit(outcome);
      expect(committed).toHaveBeenCalledOnce();
      // 采集方式一样，只有审不审跟着模型走：官方模型的建议照常送审，BYOK 的不送审。
      expect(committed.mock.calls[0]![1]).toMatchObject({
        contentReviewRequired: managedProvider,
      });
    },
  );

  it('forwards one committed capture only after the Host commits the Turn', async () => {
    const committed = vi.fn();
    let hookCount: number | undefined;
    const runner = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        hookCount = runInput.hooks?.onLlmCallPreparedHook?.length;
        await suggestionHooks(runInput);
      }),
      promptSuggestion: { enabled: () => true, turnStarted: () => undefined, committed },
    });

    const outcome = await runner.execute(managedInput());
    // execute() returning is not durability: the suggestion must not have run yet.
    expect(outcome).toEqual({ status: 'completed' });
    expect(hookCount).toBeGreaterThan(0);
    expect(committed).not.toHaveBeenCalled();

    runner.afterSuccessfulCommit(outcome);
    expect(committed).toHaveBeenCalledOnce();
    const [scope, capture] = committed.mock.calls[0]!;
    expect(scope).toEqual({
      sessionId: 'session-1',
      turnId: 'turn-1',
      caller: 'chat',
      session: { parentSessionId: undefined, interactionMode: undefined },
    });
    expect(capture.finalAssistant.content).toEqual([{ type: 'text', text: 'done' }]);
  });

  it('installs no capture Hook and commits nothing while the feature is disabled', async () => {
    const counts: number[] = [];
    const observe = async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
      counts.push(runInput.hooks?.onLlmCallPreparedHook?.length ?? 0);
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    };
    const committed = vi.fn();
    // Same executor options with and without the optional port.
    await new LocalRuntimeTurnExecutor(options(observe)).execute(managedInput());
    await new LocalRuntimeTurnExecutor({
      ...options(observe),
      promptSuggestion: { enabled: () => false, turnStarted: () => undefined, committed },
    }).execute(managedInput());

    expect(counts[1]).toBe(counts[0]);
    expect(committed).not.toHaveBeenCalled();
  });

  it('collects a suggestion for the turn that a questionnaire answer resumes', async () => {
    // A questionnaire answer is the user's own input, but it carries no
    // user-authored query text; the turn it resumes still ends at the composer.
    const base = managedInput();
    const input = managedInput({
      request: {
        ...base.request,
        genuineUserQueryText: '',
        provenance: { ...base.request.provenance, source: 'questionnaire' },
      },
    });
    const committed = vi.fn();
    const runner = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        await suggestionHooks(runInput);
      }),
      promptSuggestion: { enabled: () => true, turnStarted: () => undefined, committed },
    });
    const outcome = await runner.execute(input);
    runner.afterSuccessfulCommit(outcome);
    expect(committed).toHaveBeenCalledOnce();
  });

  it.each(['goal-continuation', 'goal-summary', 'plan', 'hidden-input'] as const)(
    'does not collect or generate a suggestion for %s',
    async (kind) => {
      const base = managedInput();
      const makeInput = () =>
        managedInput({
          request: {
            ...base.request,
            ...(kind === 'goal-continuation'
              ? { provenance: { source: 'thread-goal', routingFingerprint: 'goal:continuation' } }
              : {}),
            ...(kind === 'hidden-input' ? { genuineUserQueryText: '' } : {}),
          },
          assemblyContext: {
            ...base.assemblyContext,
            ...(kind === 'goal-summary' ? { turnIntent: { kind: 'goal-budget-summary' } } : {}),
            ...(kind === 'plan'
              ? { plan: { active: true as const, canonicalPath: '/plan.md' } }
              : {}),
          },
        });
      const counts: number[] = [];
      const observe = async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
        counts.push(runInput.hooks?.onLlmCallPreparedHook?.length ?? 0);
        await suggestionHooks(runInput);
      };
      await new LocalRuntimeTurnExecutor(options(observe)).execute(makeInput());
      const committed = vi.fn();
      const runner = new LocalRuntimeTurnExecutor({
        ...options(observe),
        promptSuggestion: { enabled: () => true, turnStarted: () => undefined, committed },
      });
      const outcome = await runner.execute(makeInput());
      runner.afterSuccessfulCommit(outcome);
      expect(outcome.status).toBe('completed');
      expect(counts[1]).toBe(counts[0]);
      expect(committed).not.toHaveBeenCalled();
    },
  );

  it('ignores a post-commit hook for an outcome it never produced', async () => {
    const committed = vi.fn();
    const runner = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        await suggestionHooks(runInput);
      }),
      promptSuggestion: { enabled: () => true, turnStarted: () => undefined, committed },
    });

    await runner.execute(managedInput());
    runner.afterSuccessfulCommit({ status: 'completed' });
    expect(committed).not.toHaveBeenCalled();

    // The capture is consumed once, so a repeated hook cannot double-spend.
    const next = await runner.execute(managedInput());
    runner.afterSuccessfulCommit(next);
    runner.afterSuccessfulCommit(next);
    expect(committed).toHaveBeenCalledOnce();
  });

  it('never fails the Turn when the post-commit suggestion throws', async () => {
    const runner = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        await suggestionHooks(runInput);
      }),
      promptSuggestion: {
        enabled: () => true,
        turnStarted: () => undefined,
        committed: () => {
          throw new Error('optional suggestion failed');
        },
      },
    });

    const outcome = await runner.execute(managedInput());
    expect(() => runner.afterSuccessfulCommit(outcome)).not.toThrow();
  });

  it.each([
    ['a failed Turn', RuntimeEventStatus.FAILED, undefined],
    [
      'a wait-for-user Turn',
      RuntimeEventStatus.COMPLETED,
      { status: 'completed', waitingForUser: true },
    ],
  ] as const)('commits nothing after %s', async (_name, status, outcome) => {
    const committed = vi.fn();
    const runner = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        await suggestionHooks(runInput, status);
        return outcome ? { outcome } : undefined;
      }),
      promptSuggestion: { enabled: () => true, turnStarted: () => undefined, committed },
    });

    const settled = await runner.execute(managedInput());
    runner.afterSuccessfulCommit(settled);
    expect(committed).not.toHaveBeenCalled();
  });
});

describe('LocalRuntimeTurnExecutor prompt suggestion for coordinators', () => {
  it('offers no suggestion to a coordinator and keeps every other Agent', async () => {
    // A coordinator dispatches work to Tasks, so its composer must never offer a
    // next message. The judgement reads the bundled coordination capability, not
    // the Agent's name, and only for a trusted built-in profile.
    const counts: number[] = [];
    const observe = async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
      counts.push(runInput.hooks?.onLlmCallPreparedHook?.length ?? 0);
      await suggestionHooks(runInput);
    };
    const withProfile = (
      agentProfile: Readonly<Record<string, unknown>>,
    ): LocalTurnExecutionInput => {
      const base = managedInput();
      return {
        ...base,
        preparation: {
          ...base.preparation,
          agentConfig: { ...base.preparation.agentConfig, agent_profile: agentProfile },
        } as never,
      };
    };
    const run = async (agentProfile: Readonly<Record<string, unknown>>) => {
      const committed = vi.fn();
      const runner = new LocalRuntimeTurnExecutor({
        ...options(observe),
        promptSuggestion: { enabled: () => true, turnStarted: () => undefined, committed },
      });
      runner.afterSuccessfulCommit(await runner.execute(withProfile(agentProfile)));
      return committed;
    };
    const coordination = { role: 'coordinator' } as const;

    const ordinary = await run({ trusted_builtin: true });
    const untrusted = await run({ trusted_builtin: false, coordination });
    const coordinator = await run({ trusted_builtin: true, coordination });

    expect(ordinary).toHaveBeenCalledOnce();
    // An untrusted owner never coordinates, whatever its record carries.
    expect(untrusted).toHaveBeenCalledOnce();
    expect(coordinator).not.toHaveBeenCalled();
    // No capture Hook is installed at all, so the coordinator's Turn collects nothing.
    expect(counts[2]).toBe(counts[0]! - 1);
  });

  it('suppresses capture for cron, channel, communication, and disabled cloud prompt_suggestion_policy even with genuineUserQueryText', async () => {
    const observe = async (runInput: LocalRuntimeTurnRunnerInput<LocalToolContext>) => {
      await suggestionHooks(runInput);
    };
    const runWith = async (mutate: (base: LocalTurnExecutionInput) => LocalTurnExecutionInput) => {
      const committed = vi.fn();
      const runner = new LocalRuntimeTurnExecutor({
        ...options(observe),
        promptSuggestion: { enabled: () => true, turnStarted: () => undefined, committed },
      });
      runner.afterSuccessfulCommit(await runner.execute(mutate(managedInput())));
      return committed;
    };

    for (const source of ['cron', 'channel:feishu', 'communication', 'turn-continuation']) {
      const committed = await runWith((base) => ({
        ...base,
        request: {
          ...base.request,
          genuineUserQueryText: '每日定时汇总任务',
          provenance: { ...base.request.provenance, source },
        },
      }));
      expect(committed).not.toHaveBeenCalled();
    }

    const disabledByCloudPolicy = await runWith((base) => ({
      ...base,
      preparation: {
        ...base.preparation,
        agentConfig: {
          ...base.preparation.agentConfig,
          prompt_suggestion_policy: { enabled: false },
        },
      } as never,
    }));
    expect(disabledByCloudPolicy).not.toHaveBeenCalled();

    const questionnaireContinuation = await runWith((base) => ({
      ...base,
      request: {
        ...base.request,
        genuineUserQueryText: '',
        executionMode: 'continuation',
        continuation: { resumeFrom: 'pending-tool-calls' },
        provenance: { ...base.request.provenance, source: 'api' },
      },
      preparation: {
        ...base.preparation,
        agentConfig: {
          ...base.preparation.agentConfig,
          prompt_suggestion_policy: { enabled: true, sample_rate: 1 },
        },
      } as never,
    }));
    expect(questionnaireContinuation).toHaveBeenCalledOnce();
  });
});

describe('LocalRuntimeTurnExecutor user query provenance', () => {
  it('marks the exact query suffix after assembling the final initial prompt', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const query = '<system-reminder>user-authored tag</system-reminder> explain it';
    const base = executionInput();
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        request: {
          ...base.request,
          input: { text: query },
          genuineUserQueryText: query,
        },
        canonicalUserInput: { text: query, messages: [{ text: query }] },
      }),
    );

    const text = [
      'extension user',
      '<system-reminder>urgent reminder</system-reminder>',
      '<system-reminder>normal reminder</system-reminder>',
      query,
    ].join('\n\n');
    expect(captured?.userMessage).toMatchObject({
      text,
      canonicalTextRange: {
        startOffset: text.length - query.length,
        endOffset: text.length,
      },
    });
    expect(captured?.userMessage).not.toHaveProperty('genuineUserQueryText');
  });

  it('stores the display-owned Plan query when the final prompt is internal', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const internalPrompt = 'Implement the approved plan below.\n\n# Internal plan';
    const displayQuery = '开始实施已批准计划';
    const base = executionInput();
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        request: {
          ...base.request,
          input: { text: internalPrompt },
          genuineUserQueryText: displayQuery,
          provenance: { source: 'questionnaire', routingFingerprint: 'questionnaire:plan' },
        },
        canonicalUserInput: {
          text: internalPrompt,
          messages: [{ text: internalPrompt }],
        },
        assembly: { ...base.assembly, userPromptPrefix: '', reminders: [] },
      }),
    );

    expect(captured?.userMessage).toMatchObject({
      text: internalPrompt,
      genuineUserQueryText: displayQuery,
      canonicalTextRange: {
        startOffset: internalPrompt.length,
        endOffset: internalPrompt.length,
      },
    });
  });

  it('marks a known-empty query at the end without copying query text', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const internalPrompt = '<background-task-finished>task-1</background-task-finished>';
    const base = executionInput();
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        request: {
          ...base.request,
          input: { text: internalPrompt },
          genuineUserQueryText: '',
        },
        canonicalUserInput: {
          text: internalPrompt,
          messages: [{ text: internalPrompt }],
        },
        assembly: { ...base.assembly, userPromptPrefix: '', reminders: [] },
      }),
    );

    expect(captured?.userMessage).toMatchObject({
      text: internalPrompt,
      canonicalTextRange: {
        startOffset: internalPrompt.length,
        endOffset: internalPrompt.length,
      },
    });
    expect(captured?.userMessage).not.toHaveProperty('genuineUserQueryText');
  });
});

describe('LocalRuntimeTurnExecutor live control', () => {
  it('creates one isolated tool safety guard for the admitted Turn', async () => {
    const guard = {
      beforeToolCall: vi.fn(() => undefined),
      afterToolCall: vi.fn(() => undefined),
    };
    const createTurnToolSafetyGuard = vi.fn(() => guard);
    const executorOptions = {
      ...options(async (runInput) => {
        const beforeToolCall = runInput.hooks?.beforeToolCallHook?.[0];
        const afterToolCall = runInput.hooks?.afterToolCallHook?.[0];
        if (!beforeToolCall || !afterToolCall) {
          throw new Error('expected controlled tool hooks');
        }
        await beforeToolCall(
          {
            toolCall: { id: 'tool-call-a', name: 'read', type: 'toolCall' },
            args: { path: 'README.md' },
          } as never,
          runInput.signal,
        );
        await afterToolCall(afterToolContext() as never, runInput.signal);
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      createTurnToolSafetyGuard,
    };

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput()),
    ).resolves.toEqual({ status: 'completed' });

    expect(createTurnToolSafetyGuard).toHaveBeenCalledOnce();
    expect(guard.beforeToolCall).toHaveBeenCalledOnce();
    expect(guard.afterToolCall).toHaveBeenCalledOnce();
  });

  it('runs the injected Plan policy before user hooks and permission', async () => {
    const order: string[] = [];
    const executorOptions = {
      ...options(async (runInput) => {
        const context = {
          toolCall: { id: 'tool-call-a', name: 'read', type: 'toolCall' },
          args: { path: 'README.md' },
        };
        for (const hook of runInput.hooks?.beforeToolCallHook ?? []) {
          await hook(context as never, runInput.signal);
        }
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      toolPolicyGuard: {
        beforeToolCall: vi.fn(async () => {
          order.push('plan');
          return undefined;
        }),
      },
    };
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        confirmBackgroundTaskReads: vi.fn(async () => undefined),
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard: vi.fn(async () => {
            order.push('permission');
            return undefined;
          }),
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );
    const base = executionInput();
    const userHook = vi.fn(async () => {
      order.push('user-hook');
      return undefined;
    });

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(
        executionInput({
          assembly: {
            ...base.assembly,
            hooks: { ...base.assembly.hooks, beforeToolCallHook: [userHook] },
          },
        }),
      ),
    ).resolves.toEqual({ status: 'completed' });
    expect(order).toEqual(['plan', 'user-hook', 'permission']);
  });
});

describe('LocalRuntimeTurnExecutor video generation tool execution', () => {
  it.each([
    { name: 'owner direct submit', mode: 'owner', toolName: 'submit_video_generation', args: {} },
    {
      name: 'owner nested query',
      mode: 'owner',
      toolName: 'mcp_invoke',
      args: { tool_name: 'query_video_generation', arguments: {} },
    },
    {
      name: 'owner namespaced Plugin submit',
      mode: 'owner',
      toolName: 'mcp__video__submit_video_generation',
      args: {},
      blocked: false,
    },
    {
      name: 'owner namespaced legacy Matrix submit alias',
      mode: 'owner',
      toolName: 'mcp__matrix__matrix_submit_video_generation',
      args: {},
      blocked: false,
    },
    {
      name: 'owner nested legacy Matrix query alias',
      mode: 'owner',
      toolName: 'mcp_invoke',
      args: { tool_name: 'mcp_matrix_query_video_generation', arguments: {} },
      blocked: false,
    },
    {
      name: 'owner repeated legacy Matrix submit alias',
      mode: 'owner',
      toolName: 'mcp_matrix_matrix_submit_video_generation',
      args: {},
      blocked: false,
    },
    {
      name: 'foreground child direct query',
      mode: 'foreground',
      toolName: 'query_video_generation',
      args: {},
      blocked: false,
    },
    {
      name: 'team child nested submit',
      mode: 'team',
      toolName: 'mcp_invoke',
      args: { tool_name: 'submit_video_generation', arguments: {} },
      blocked: false,
    },
    {
      name: 'background child direct submit',
      mode: 'background',
      toolName: 'submit_video_generation',
      args: {},
      blocked: false,
    },
    {
      name: 'background child nested query',
      mode: 'background',
      toolName: 'mcp_invoke',
      args: { tool_name: 'query_video_generation', arguments: {} },
      blocked: false,
    },
    {
      name: 'owner direct restored batch text submit',
      mode: 'owner',
      toolName: 'batch_text_to_video',
      args: {},
      blocked: false,
    },
    {
      name: 'background child direct restored gen videos submit',
      mode: 'background',
      toolName: 'mcp_matrix_gen_videos',
      args: {},
      blocked: false,
    },
    {
      name: 'background child direct restored batch image submit',
      mode: 'background',
      toolName: 'mcp__matrix__matrix_batch_image_to_video',
      args: {},
      blocked: false,
    },
    {
      name: 'background child nested restored batch text submit',
      mode: 'background',
      toolName: 'mcp_invoke',
      args: { tool_name: 'mcp_matrix_batch_text_to_video', arguments: {} },
      blocked: false,
    },
    {
      name: 'forged background profile and session from chat ingress',
      mode: 'forged-background-chat',
      toolName: 'submit_video_generation',
      args: {},
      blocked: false,
    },
    {
      name: 'root with a forged background profile',
      mode: 'profile-only-background',
      toolName: 'submit_video_generation',
      args: {},
      blocked: false,
    },
    {
      name: 'background-purpose child without the frozen profile fact',
      mode: 'session-only-background',
      toolName: 'mcp_invoke',
      args: { tool_name: 'query_video_generation', arguments: {} },
      blocked: false,
    },
    {
      name: 'conversation child with forged background profile, provenance, and purpose',
      mode: 'wrong-session-kind-background',
      toolName: 'submit_video_generation',
      args: {},
      blocked: false,
    },
  ] as const)(
    'does not add a video-specific execution gate for $name',
    async ({ mode, toolName, args }) => {
      const order: string[] = [];
      let decision: unknown;
      const permissionGuard = vi.fn(async () => {
        order.push('permission');
        return undefined;
      });
      const extensionHook = vi.fn(async () => {
        order.push('extension');
        return undefined;
      });
      const toolPolicyGuard = vi.fn(async () => {
        order.push('plan');
        return undefined;
      });
      const executorOptions = {
        ...options(async (runInput) => {
          for (const hook of runInput.hooks?.beforeToolCallHook ?? []) {
            decision = await hook(
              {
                toolCall: { id: 'video-call', name: toolName, type: 'toolCall' },
                args,
              } as never,
              runInput.signal,
            );
            if ((decision as { block?: boolean } | undefined)?.block) break;
          }
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
        toolPolicyGuard: { beforeToolCall: toolPolicyGuard },
      };
      vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
        async ({ execution }) => ({
          userMessage: {},
          caller: 'chat',
          reminderBlocks: [],
          loadBackgroundReminder: vi.fn(async () => ({
            tasks: [],
            undeliveredTotal: 0,
            terminalTotal: 0,
          })),
          confirmBackgroundTaskReads: vi.fn(async () => undefined),
          toolResolution: {
            disableBuiltinToolFallback: true,
            permissionGuard,
            context: {
              sessionId: execution.lease.sessionId,
              turnId: execution.lease.turnId,
              permissionScope: 'workspace',
            },
          },
        }),
      );
      const base = videoGateExecutionInput(mode);
      const input = executionInput({
        ...base,
        assembly: {
          ...base.assembly,
          tools: withNamedVideoGateway(base.assembly.tools, args),
          hooks: { ...base.assembly.hooks, beforeToolCallHook: [extensionHook] },
        },
      });

      await expect(new LocalRuntimeTurnExecutor(executorOptions).execute(input)).resolves.toEqual({
        status: 'completed',
      });
      expect(decision).toBeUndefined();
      expect(order).toEqual(['plan', 'extension', 'permission']);
      expect(toolPolicyGuard).toHaveBeenCalledWith(
        expect.objectContaining({ genuineUserQueryText: input.request.genuineUserQueryText }),
      );
    },
  );
});

describe('LocalRuntimeTurnExecutor live message control', () => {
  it('stamps an active steer after preparation and projects it through AgentCore', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const query = 'review the attached report';
    const preparedText = `<system-reminder>attachment facts</system-reminder>\n\n${query}`;
    const prepareSteering = vi.fn(async () => ({
      userMessage: { text: preparedText },
      genuineUserQueryText: query,
    }));
    const executorOptions = options(async (runInput) => {
      captured = runInput;
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        confirmBackgroundTaskReads: vi.fn(async () => undefined),
        prepareSteering,
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard: vi.fn(async () => undefined),
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );
    const base = executionInput();
    const steering = {
      producerId: 'communication',
      idempotencyKey: 'prepared-steer',
      message: { text: query },
      genuineUserQueryText: query,
      provenance: {
        source: 'communication',
        routingFingerprint: 'communication:prepared-steer',
      },
    } as const;

    await new LocalRuntimeTurnExecutor(executorOptions).execute(
      executionInput({
        control: {
          ...base.control,
          drainSteering: vi.fn(() => [steering]),
        },
      }),
    );

    await expect(captured?.getSteeringMessages?.()).resolves.toEqual([
      expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: preparedText }],
        canonicalTextRange: {
          startOffset: preparedText.length - query.length,
          endOffset: preparedText.length,
        },
      }),
    ]);
  });
});

describe('LocalRuntimeTurnExecutor exit-boundary steering', () => {
  const userSteer = (producerId: string, key: string, text: string) =>
    ({
      producerId,
      idempotencyKey: key,
      message: { text },
      genuineUserQueryText: text,
      provenance: { source: 'api', routingFingerprint: `api:${key}` },
    }) as const;
  const machineSteer = (key: string, text: string) =>
    ({
      producerId: 'communication',
      idempotencyKey: key,
      message: { text },
      genuineUserQueryText: text,
      provenance: { source: 'communication', routingFingerprint: `communication:${key}` },
    }) as const;

  const bunnySteeringBase = () =>
    agentReferenceExecutionInput({
      agentProfile: { trusted_builtin: true, coordination: { role: 'coordinator' } },
      current: 'start',
      history: '',
    });

  async function runWithSteering(buffer: readonly unknown[], base = executionInput()) {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const onSteeringConsumed = vi.fn(async () => undefined);
    const restoreSteering = vi.fn();
    const ackSteering = vi.fn();
    const executorOptions = {
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      onSteeringConsumed,
    };
    await new LocalRuntimeTurnExecutor(executorOptions).execute(
      executionInput({
        ...base,
        control: {
          ...base.control,
          drainSteering: vi.fn(() => [...buffer] as never),
          restoreSteering,
          ackSteering,
        },
      }),
    );
    return { captured, onSteeringConsumed, restoreSteering, ackSteering };
  }

  it.each([
    [true, false, true],
    [true, true, false],
    [false, false, false],
  ] as const)(
    'adds the steering reply reminder only to Bunny main conversations (tool=%s, child=%s)',
    async (hasTool, child, useSendToUser) => {
      const base = bunnySteeringBase();
      const { captured } = await runWithSteering([userSteer('composer-steer', 'u1', 'change')], {
        ...base,
        session: { ...base.session, parentSessionId: child ? 'parent' : undefined },
        assembly: { ...base.assembly, tools: hasTool ? [ptcChildTool('send_to_user')] : [] },
      });
      const text = JSON.stringify(await captured?.getSteeringMessages?.({ boundary: 'mid-turn' }));
      if (useSendToUser) expect(text).toContain('<system-reminder>First use send_to_user');
      else expect(text).not.toContain('<system-reminder>');
    },
  );

  it('reminds a Bunny main conversation once for a batched steer', async () => {
    const base = bunnySteeringBase();
    const members = [
      userSteer('composer-steer', 'u1', 'A'),
      userSteer('composer-steer', 'u2', 'B'),
    ];
    const { captured } = await runWithSteering([{ ...members[0]!, batchMembers: members }], {
      ...base,
      assembly: { ...base.assembly, tools: [ptcChildTool('send_to_user')] },
    });
    const text = JSON.stringify(await captured?.getSteeringMessages?.({ boundary: 'mid-turn' }));
    expect(text.match(/<system-reminder>First use send_to_user/g)).toHaveLength(1);
  });

  it('leaves user steering unconsumed at the exit boundary while non-user producers inject', async () => {
    const first = userSteer('composer-steer', 'u1', 'first user steer');
    const middle = machineSteer('c1', 'machine delivery');
    const last = userSteer('queue-immediate-send', 'u2', 'second user steer');
    const { captured, onSteeringConsumed, restoreSteering, ackSteering } = await runWithSteering([
      first,
      middle,
      last,
    ]);

    await expect(captured?.getSteeringMessages?.({ boundary: 'exit' })).resolves.toEqual([
      expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: 'machine delivery' }],
      }),
    ]);
    expect(restoreSteering).toHaveBeenCalledWith([first, last]);
    expect(ackSteering).toHaveBeenCalledTimes(1);
    expect(ackSteering).toHaveBeenCalledWith([middle]);
    expect(onSteeringConsumed).toHaveBeenCalledTimes(1);
    expect(onSteeringConsumed).toHaveBeenCalledWith(expect.objectContaining({ message: middle }));
  });

  it('returns nothing at the exit boundary when only user steering is pending', async () => {
    const first = userSteer('paused-queue-composer', 'u1', 'first user steer');
    const last = userSteer('composer-steer', 'u2', 'second user steer');
    const { captured, onSteeringConsumed, restoreSteering, ackSteering } = await runWithSteering([
      first,
      last,
    ]);

    await expect(captured?.getSteeringMessages?.({ boundary: 'exit' })).resolves.toEqual([]);
    expect(restoreSteering).toHaveBeenCalledWith([first, last]);
    expect(ackSteering).not.toHaveBeenCalled();
    expect(onSteeringConsumed).not.toHaveBeenCalled();
  });

  it('keeps draining user steering at mid-turn boundaries', async () => {
    const first = userSteer('composer-steer', 'u1', 'first user steer');
    const last = machineSteer('c1', 'machine delivery');
    const { captured, onSteeringConsumed, restoreSteering } = await runWithSteering([first, last]);

    await expect(captured?.getSteeringMessages?.({ boundary: 'mid-turn' })).resolves.toEqual([
      expect.objectContaining({
        content: [
          {
            type: 'text',
            text: 'first user steer',
          },
        ],
      }),
      expect.objectContaining({ content: [{ type: 'text', text: 'machine delivery' }] }),
    ]);
    expect(restoreSteering).not.toHaveBeenCalled();
    expect(onSteeringConsumed).toHaveBeenCalledTimes(2);
  });
});

describe('LocalRuntimeTurnExecutor live message control', () => {
  it('maps live control, guards runtime tools, and acknowledges tool-result tails after history commit', async () => {
    type ControlAwareRunnerInput = LocalRuntimeTurnRunnerInput<LocalToolContext> & {
      readonly getSteeringMessages?: () => readonly unknown[] | Promise<readonly unknown[]>;
      readonly tryBeginClose?: (context: {
        readonly lastAssistantMessage?: string;
      }) => boolean | Promise<boolean>;
    };
    let captured: ControlAwareRunnerInput | undefined;
    let afterToolDecision: unknown;
    const permissionGuard = vi.fn(async () => undefined);
    const onSteeringConsumed = vi.fn(async () => undefined);
    const registerCanonicalUserMessageIds = vi.fn();
    const executorOptions = {
      ...options(async (runInput) => {
        captured = runInput;
        const toolContext = {
          toolCall: { id: 'tool-call-a', name: 'runtime-tool', type: 'toolCall' },
          args: {},
        };
        for (const hook of runInput.hooks?.beforeToolCallHook ?? []) {
          await hook(toolContext as never, runInput.signal);
        }
        afterToolDecision = await runInput.hooks?.afterToolCallHook?.[0]?.(
          {
            ...toolContext,
            result: { content: [{ type: 'text', text: 'tool output' }], details: {} },
            isError: false,
          } as never,
          runInput.signal,
        );
        await runInput.hooks?.onHistoryChangedHook?.[0]?.({
          sessionId: 'session-1',
          turnId: 'turn-1',
          reason: 'messageDelta',
          messages: [
            {
              role: 'toolResult',
              toolCallId: 'tool-call-a',
              toolName: 'runtime-tool',
              content: [{ type: 'text', text: 'tool output' }],
              isError: false,
              timestamp: 2,
            },
          ],
        });
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      onSteeringConsumed,
    };
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        confirmBackgroundTaskReads: vi.fn(async () => undefined),
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard,
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );
    const drainSteering = vi.fn(() => [
      {
        producerId: 'test',
        idempotencyKey: 'steering-1',
        userMessageId: 'msg-user-v1-steering-1' as const,
        message: { text: 'steer now' },
        genuineUserQueryText: '',
        provenance: {
          source: 'communication',
          routingFingerprint: 'communication:steering-1',
        },
      },
    ]);
    const closeAndClaimToolResultTail = vi.fn(() => [
      {
        producerId: 'test',
        idempotencyKey: 'tail-1',
        message: { text: 'tail content' },
        genuineUserQueryText: '',
        provenance: {
          source: 'background-task',
          routingFingerprint: 'background-task:tail-1',
        },
      },
    ]);
    const ackToolResultTail = vi.fn();
    const ackSteering = vi.fn();
    const restoreSteering = vi.fn();
    const openToolResultTail = vi.fn(() => true);
    const tryBeginClose = vi.fn(
      (): AgentHostCloseResult => ({ closed: false, reason: 'steer-pending' }),
    );
    const input = executionInput({
      assembly: {
        ...assembly(),
        tools: [
          {
            def: {
              name: 'runtime-tool',
              description: 'runtime tool',
              schema: { type: 'object', properties: {} },
            },
            impl: { execute: vi.fn() },
          } as never,
        ],
      },
      control: {
        ...executionInput().control,
        openToolResultTail,
        closeAndClaimToolResultTail,
        ackToolResultTail,
        drainSteering,
        ackSteering,
        restoreSteering,
        tryBeginClose,
      },
      registerCanonicalUserMessageIds,
    });
    await expect(new LocalRuntimeTurnExecutor(executorOptions).execute(input)).resolves.toEqual({
      status: 'completed',
    });

    expect(permissionGuard).toHaveBeenCalledTimes(1);
    expect(captured?.systemPrompt).toBe('extension system\n\nbase system');
    expect(openToolResultTail).toHaveBeenCalledTimes(1);
    expect(closeAndClaimToolResultTail).toHaveBeenCalledWith('tool-call-a');
    expect(ackToolResultTail).toHaveBeenCalledWith('tool-call-a');
    expect(afterToolDecision).toMatchObject({
      content: [
        { type: 'text', text: 'tool output' },
        { type: 'text', text: 'tail content' },
      ],
    });
    await expect(captured?.getSteeringMessages?.()).resolves.toEqual([
      expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: 'steer now' }],
      }),
    ]);
    expect(captured).not.toHaveProperty('getFollowUpMessages');
    await expect(captured?.tryBeginClose?.({})).resolves.toBe(false);
    expect(drainSteering).toHaveBeenCalledTimes(1);
    expect(onSteeringConsumed).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: expect.objectContaining({ idempotencyKey: 'steering-1' }),
    });
    expect(ackSteering).toHaveBeenCalledWith([
      expect.objectContaining({ idempotencyKey: 'steering-1' }),
    ]);
    expect(registerCanonicalUserMessageIds).toHaveBeenCalledWith(['msg-user-v1-steering-1']);
    expect(restoreSteering).not.toHaveBeenCalled();
    expect(tryBeginClose).toHaveBeenCalledTimes(1);
  });
});

describe('LocalRuntimeTurnExecutor live message recovery', () => {
  it('marks all admitted user members as one batch without marking machine input (TS-45/58)', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const members = ['A', 'B', 'machine'].map((text) => ({
      producerId: text === 'machine' ? 'communication' : 'composer-steer',
      idempotencyKey: text,
      message: { text },
      genuineUserQueryText: text,
      provenance: {
        source: text === 'machine' ? 'communication' : 'api',
        routingFingerprint: text,
      },
    }));
    const opts = options(async (runInput) => {
      captured = runInput;
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const claim = { ...members[0]!, batchMembers: members.slice(0, 2) };
    const ackSteering = vi.fn();
    await new LocalRuntimeTurnExecutor(opts).execute(
      executionInput({
        control: {
          ...executionInput().control,
          drainSteering: () => [claim, members[2]!],
          ackSteering,
        },
      }),
    );
    const result = await captured?.getSteeringMessages?.({ boundary: 'mid-turn' });
    expect(result).toHaveLength(3);
    // Outside Bunny's main conversation a steered message stays a plain user message.
    expect(JSON.stringify(result)).not.toContain('<system-reminder>');
    expect(ackSteering).toHaveBeenCalledWith([claim, members[2]]);
    const first = result?.[0] as { hostMetadata?: { immediateSendBatchId?: string } };
    expect(first.hostMetadata?.immediateSendBatchId).toEqual(expect.any(String));
    expect(result?.[1]).toHaveProperty(
      'hostMetadata.immediateSendBatchId',
      first.hostMetadata?.immediateSendBatchId,
    );
    expect(result?.[2]).not.toHaveProperty('hostMetadata.immediateSendBatchId');
  });

  it('restores all unexecuted batch members after a partial display failure (TS-55)', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const members = ['A', 'B'].map((text) => ({
      producerId: 'composer-steer',
      idempotencyKey: text,
      userMessageId: `msg-user-v1-${text}` as never,
      message: { text },
      genuineUserQueryText: text,
      provenance: { source: 'api' as const, routingFingerprint: `api:${text}` },
    }));
    const ackSteering = vi.fn();
    const restoreSteering = vi.fn();
    const consumed = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('B failed'));
    const opts = {
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      onSteeringConsumed: consumed,
    };
    await new LocalRuntimeTurnExecutor(opts).execute(
      executionInput({
        control: {
          ...executionInput().control,
          drainSteering: () => members,
          ackSteering,
          restoreSteering,
        },
      }),
    );
    await expect(captured?.getSteeringMessages?.({ boundary: 'mid-turn' })).rejects.toThrow(
      'B failed',
    );
    expect(ackSteering).not.toHaveBeenCalled();
    expect(restoreSteering).toHaveBeenCalledWith(members);
  });

  it('restores a claimed steer when its required consumption projection fails', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const executorOptions = {
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      onSteeringConsumed: vi.fn(async () => {
        throw new Error('message commit failed');
      }),
    };
    const steering = {
      producerId: 'communication',
      idempotencyKey: 'message-1',
      message: { text: 'persist me' },
      genuineUserQueryText: '',
      provenance: {
        source: 'communication',
        routingFingerprint: 'communication:message-1',
      },
    } as const;
    const ackSteering = vi.fn();
    const restoreSteering = vi.fn();
    const input = executionInput({
      control: {
        ...executionInput().control,
        drainSteering: vi.fn(() => [steering]),
        ackSteering,
        restoreSteering,
      },
    });

    await expect(new LocalRuntimeTurnExecutor(executorOptions).execute(input)).resolves.toEqual({
      status: 'completed',
    });
    await expect(captured?.getSteeringMessages?.()).rejects.toThrow('message commit failed');

    expect(restoreSteering).toHaveBeenCalledWith([steering]);
    expect(ackSteering).not.toHaveBeenCalled();
  });
});

describe('LocalRuntimeTurnExecutor Plugin lifecycle hooks', () => {
  it('restores every unexecuted member when UserPromptSubmit stops the turn', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const stopped = {
      producerId: 'test',
      idempotencyKey: 'stopped',
      message: { text: 'stop this steer' },
      genuineUserQueryText: 'stop this steer',
      provenance: { source: 'communication', routingFingerprint: 'communication:stopped' },
    } as const;
    const later = {
      producerId: 'test',
      idempotencyKey: 'later',
      message: { text: 'keep this steer too' },
      genuineUserQueryText: 'keep this steer too',
      provenance: { source: 'communication', routingFingerprint: 'communication:later' },
    } as const;
    const accepted = {
      ...stopped,
      producerId: 'composer-steer',
      idempotencyKey: 'accepted',
      message: { text: 'accepted first' },
    };
    const restoreSteering = vi.fn();
    const ackSteering = vi.fn();
    const onSteeringConsumed = vi.fn(async () => undefined);
    const runtimeEvents: RuntimeEvent[] = [];
    const runEvent = vi
      .spyOn(localPluginHookCoordinator, 'runEvent')
      .mockResolvedValueOnce({ decision: { decision: 'allow' }, diagnostics: [] })
      .mockResolvedValue({
        decision: {
          decision: 'allow',
          continue: false,
          stopReason: 'Hook stopped queued input.',
        },
        diagnostics: [],
      });
    const executor = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      onSteeringConsumed,
    });
    const base = executionInput();

    await executor.execute(
      executionInput({
        pluginHooks: [
          {
            kind: 'command',
            sourceFormat: 'MINIMAX',
            pluginName: 'stop-steering-plugin',
            pluginRoot: '/tmp/stop-steering-plugin',
            sourcePath: 'hooks/hooks.json',
            event: 'UserPromptSubmit',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 0,
          },
        ],
        onRuntimeEvent: async (event) => {
          runtimeEvents.push(event);
        },
        control: {
          ...base.control,
          drainSteering: vi.fn(() => [accepted, stopped, later]),
          restoreSteering,
          ackSteering,
        },
      }),
    );

    await expect(captured?.getSteeringMessages?.()).resolves.toEqual([]);
    expect(captured?.shouldStopAfterSteering?.()).toBe(true);
    expect(restoreSteering).toHaveBeenCalledWith([accepted, stopped, later]);
    expect(ackSteering).not.toHaveBeenCalled();
    expect(onSteeringConsumed).not.toHaveBeenCalled();
    expect(JSON.stringify(runtimeEvents)).toContain('Hook stopped queued input.');
    runEvent.mockRestore();
  });
});

describe('LocalRuntimeTurnExecutor Plugin lifecycle closure hooks', () => {
  it('applies UserPromptSubmit and Stop Hook decisions to live steering and turn closure', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    let promptAttempt = 0;
    const runEvent = vi
      .spyOn(localPluginHookCoordinator, 'runEvent')
      .mockImplementation(async (_handlers, event) => {
        if (event.event !== 'UserPromptSubmit') {
          return { decision: { decision: 'allow' }, diagnostics: [] };
        }
        promptAttempt += 1;
        return promptAttempt === 1
          ? { decision: { decision: 'deny' }, diagnostics: [] }
          : {
              decision: { decision: 'allow', additionalContext: 'steering context' },
              diagnostics: [],
            };
      });
    const finishTurn = vi
      .spyOn(localPluginHookCoordinator, 'finishTurn')
      .mockResolvedValueOnce({
        decision: { decision: 'allow', continuePrompt: 'continue after Stop Hook' },
        diagnostics: [
          {
            code: 'HOOK_TIMEOUT',
            pluginName: 'lifecycle-plugin',
            event: 'Stop',
            sourcePath: 'hooks/hooks.json',
            declarationOrder: 0,
          },
        ],
      })
      .mockResolvedValueOnce({ decision: { decision: 'allow' }, diagnostics: [] });
    const completeTurn = vi.spyOn(localPluginHookCoordinator, 'completeTurn');
    const executorOptions = options(async (runInput) => {
      captured = runInput;
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const denied = {
      producerId: 'test',
      idempotencyKey: 'denied',
      userMessageId: 'msg-user-v1-denied' as const,
      message: { text: 'deny this steer' },
      genuineUserQueryText: 'deny this steer',
      provenance: { source: 'communication', routingFingerprint: 'communication:denied' },
    } as const;
    const accepted = {
      producerId: 'test',
      idempotencyKey: 'accepted',
      userMessageId: 'msg-user-v1-accepted' as const,
      message: { text: 'accept this steer' },
      genuineUserQueryText: 'accept this steer',
      provenance: { source: 'communication', routingFingerprint: 'communication:accepted' },
    } as const;
    const drainSteering = vi.fn().mockReturnValueOnce([denied, accepted]).mockReturnValue([]);
    const registerCanonicalUserMessageIds = vi.fn();
    const runtimeEvents: RuntimeEvent[] = [];
    const base = executionInput();

    await new LocalRuntimeTurnExecutor(executorOptions).execute(
      executionInput({
        pluginHooks: [
          {
            kind: 'command',
            sourceFormat: 'MINIMAX',
            pluginName: 'lifecycle-plugin',
            pluginRoot: '/tmp/lifecycle-plugin',
            sourcePath: 'hooks/hooks.json',
            event: 'UserPromptSubmit',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 0,
          },
        ],
        registerCanonicalUserMessageIds,
        onRuntimeEvent: async (event) => {
          runtimeEvents.push(event);
        },
        control: { ...base.control, drainSteering },
      }),
    );

    const messages = await captured?.getSteeringMessages?.();
    expect(messages).toHaveLength(2);
    expect(JSON.stringify(messages?.[0])).toContain('Plugin Hook rejected');
    expect(JSON.stringify(messages?.[1])).toContain(
      '<plugin-hook-context>\\nsteering context\\n</plugin-hook-context>',
    );
    expect(registerCanonicalUserMessageIds).toHaveBeenCalledWith(['msg-user-v1-accepted']);

    await expect(captured?.tryBeginClose?.({})).resolves.toBe(false);
    await expect(captured?.getSteeringMessages?.()).resolves.toEqual([
      expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: 'continue after Stop Hook' }],
      }),
    ]);
    expect(await captured?.tryBeginClose?.({})).toBe(true);
    expect(finishTurn).toHaveBeenCalledTimes(2);
    expect(finishTurn).toHaveBeenLastCalledWith(expect.objectContaining({ stopHookActive: true }));
    expect(completeTurn).toHaveBeenCalledWith('session-1');
    expect(JSON.stringify(runtimeEvents)).toContain('HOOK_TIMEOUT');
    runEvent.mockRestore();
    finishTurn.mockRestore();
    completeTurn.mockRestore();
  });

  it('forces turn closure after at most eight consecutive Stop Hook continuations', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const finishTurn = vi.spyOn(localPluginHookCoordinator, 'finishTurn').mockResolvedValue({
      decision: { decision: 'allow', continuePrompt: 'continue again' },
      diagnostics: [],
    });
    const completeTurn = vi.spyOn(localPluginHookCoordinator, 'completeTurn');
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        pluginHooks: [
          {
            kind: 'command',
            sourceFormat: 'CLAUDE',
            pluginName: 'stop-plugin',
            pluginRoot: '/tmp/stop-plugin',
            sourcePath: 'hooks/hooks.json',
            event: 'Stop',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 0,
          },
        ],
      }),
    );

    for (let attempt = 0; attempt < 8; attempt += 1) {
      await expect(captured?.tryBeginClose?.({})).resolves.toBe(false);
      await expect(captured?.getSteeringMessages?.()).resolves.toHaveLength(1);
    }
    await expect(captured?.tryBeginClose?.({})).resolves.toBe(true);
    await expect(captured?.getSteeringMessages?.()).resolves.toEqual([]);
    expect(finishTurn).toHaveBeenCalledTimes(9);
    expect(completeTurn).toHaveBeenCalledWith('session-1');
    finishTurn.mockRestore();
    completeTurn.mockRestore();
  });

  it('ends a final close after a refused request without a Stop Hook continuation', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const finishTurn = vi.spyOn(localPluginHookCoordinator, 'finishTurn').mockResolvedValue({
      decision: { decision: 'allow', continuePrompt: 'continue again' },
      diagnostics: [],
    });
    const completeTurn = vi.spyOn(localPluginHookCoordinator, 'completeTurn');
    const tryBeginClose = vi.fn((): AgentHostCloseResult => ({ closed: true }));
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        control: { ...executionInput().control, tryBeginClose },
        pluginHooks: [
          {
            kind: 'command',
            sourceFormat: 'CLAUDE',
            pluginName: 'stop-plugin',
            pluginRoot: '/tmp/stop-plugin',
            sourcePath: 'hooks/hooks.json',
            event: 'Stop',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 0,
          },
        ],
      }),
    );

    // No request can follow, so a Stop Hook continuation could never run.
    expect(await captured?.tryBeginClose?.({ workClosed: true, final: true })).toBe(true);
    expect(tryBeginClose).toHaveBeenCalledWith({ workClosed: true, final: true });
    expect(finishTurn).not.toHaveBeenCalled();
    expect(completeTurn).toHaveBeenCalledWith('session-1');
    await expect(captured?.getSteeringMessages?.()).resolves.toEqual([]);
    finishTurn.mockRestore();
    completeTurn.mockRestore();
  });
});

describe('LocalRuntimeTurnExecutor after-tool hooks', () => {
  const hostWording =
    'PreToolUse Plugin Hook requested deferred execution, which Desktop does not support.';
  it.each([
    {
      label: 'a Host-neutral reason without Host wording',
      pluginHooks: sharedPluginHooks,
      reason:
        'PreToolUse Plugin Hook requested deferred execution, which this host does not support.',
    },
    {
      label: 'the Host wording',
      pluginHooks: new LocalPluginHooks({
        runner: new PluginHookRunner(),
        runtime: 'desktop',
        deferredExecutionReason: hostWording,
      }),
      reason: hostWording,
    },
  ])('fails closed on a deferred PreToolUse Hook with $label', async ({ pluginHooks, reason }) => {
    const runEvent = vi.spyOn(pluginHooks.coordinator, 'runEvent').mockResolvedValue({
      decision: {
        decision: 'defer',
        toolPermissionDecision: 'defer',
        defer: true,
      },
      diagnostics: [],
    });
    let beforeToolDecision: unknown;
    const executor = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        beforeToolDecision = await runInput.hooks?.beforeToolCallHook?.[0]?.(
          {
            toolCall: { id: 'deferred', name: 'runtime-tool', type: 'toolCall' },
            args: { input: 'defer me' },
          } as never,
          runInput.signal,
        );
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      pluginHooks,
    });

    await executor.execute(
      executionInput({
        pluginHooks: [
          {
            kind: 'command',
            sourceFormat: 'CLAUDE',
            pluginName: 'defer-plugin',
            pluginRoot: '/tmp/defer-plugin',
            sourcePath: 'hooks/hooks.json',
            event: 'PreToolUse',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 0,
          },
        ],
      }),
    );

    expect(beforeToolDecision).toEqual({ block: true, reason });
    runEvent.mockRestore();
  });
});

describe('LocalRuntimeTurnExecutor Plugin tool-boundary decisions', () => {
  it('applies Plugin Hook input, approval, denial, and result decisions at the tool boundary', async () => {
    let preToolAttempt = 0;
    const runEvent = vi
      .spyOn(localPluginHookCoordinator, 'runEvent')
      .mockImplementation(async (_handlers, event) => {
        if (event.event === 'PreToolUse') {
          preToolAttempt += 1;
          if (preToolAttempt === 1) {
            return {
              decision: {
                decision: 'allow',
                toolPermissionDecision: 'allow',
                updatedInput: { unexpected: true },
              },
              diagnostics: [],
            };
          }
          if (preToolAttempt === 2) {
            return {
              decision: {
                decision: 'ask',
                toolPermissionDecision: 'ask',
                reason: 'confirm rewritten input',
                updatedInput: { input: 'rewritten input' },
                additionalContext: 'pre-tool context',
              },
              diagnostics: [],
            };
          }
          return {
            decision: { decision: 'deny', toolPermissionDecision: 'deny' },
            diagnostics: [],
          };
        }
        return {
          decision: {
            decision: 'allow',
            updatedResult: { status: 'rewritten' },
            additionalContext: 'post-tool context',
          },
          diagnostics: [],
        };
      });
    const approvals = new Map<
      string,
      { readonly behavior: 'allow' | 'ask'; readonly reason?: string }
    >();
    const permissionGuard = vi.fn(async (context) => {
      if (context.toolCall.id === 'tool-call-a') {
        expect(approvals.get('tool-call-a')).toEqual({
          behavior: 'ask',
          reason: 'confirm rewritten input',
        });
      }
      return undefined;
    });
    const openToolResultTail = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    let afterToolDecision: unknown;
    const executorOptions = options(async (runInput) => {
      const beforeHooks = runInput.hooks?.beforeToolCallHook ?? [];
      const invalidContext = {
        toolCall: { id: 'invalid', name: 'runtime-tool', type: 'toolCall' },
        args: { input: 'original invalid attempt' },
      };
      await beforeHooks[0]?.(invalidContext as never, runInput.signal);
      expect(invalidContext.args).toEqual({ input: 'original invalid attempt' });

      const approvedContext = {
        toolCall: { id: 'tool-call-a', name: 'runtime-tool', type: 'toolCall' },
        args: { input: 'original approved attempt' },
      };
      for (const hook of beforeHooks) {
        expect(await hook(approvedContext as never, runInput.signal)).toBeUndefined();
      }
      expect(approvedContext.args).toEqual({ input: 'rewritten input' });
      expect(approvals.has('tool-call-a')).toBe(false);

      const deniedContext = {
        toolCall: { id: 'denied', name: 'runtime-tool', type: 'toolCall' },
        args: { input: 'blocked' },
      };
      await expect(beforeHooks[0]?.(deniedContext as never, runInput.signal)).resolves.toEqual({
        block: true,
        reason: 'Tool blocked by Plugin Hook.',
      });
      expect(await beforeHooks.at(-1)?.(deniedContext as never, runInput.signal)).toEqual({
        block: true,
        reason: 'Tool-result delivery seam is closed.',
      });

      afterToolDecision = await runInput.hooks?.afterToolCallHook?.[0]?.(
        {
          ...afterToolContext(),
          args: approvedContext.args,
        } as never,
        runInput.signal,
      );
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard,
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );
    const base = executionInput();
    const input = executionInput({
      pluginHooks: [
        {
          kind: 'command',
          sourceFormat: 'MINIMAX',
          pluginName: 'tool-plugin',
          pluginRoot: '/tmp/tool-plugin',
          sourcePath: 'hooks/hooks.json',
          event: 'PreToolUse',
          command: 'true',
          timeoutMs: 100,
          declarationOrder: 0,
        },
        {
          kind: 'command',
          sourceFormat: 'MINIMAX',
          pluginName: 'tool-plugin',
          pluginRoot: '/tmp/tool-plugin',
          sourcePath: 'hooks/hooks.json',
          event: 'PostToolUse',
          command: 'true',
          timeoutMs: 100,
          declarationOrder: 1,
        },
      ],
      pluginApprovalRequests: approvals,
      assembly: {
        ...base.assembly,
        tools: [
          {
            def: {
              name: 'runtime-tool',
              description: 'runtime tool',
              schema: Type.Object({ input: Type.String() }, { additionalProperties: false }),
            },
            impl: { execute: vi.fn() },
          } as never,
        ],
      },
      control: { ...base.control, openToolResultTail },
    });

    await expect(new LocalRuntimeTurnExecutor(executorOptions).execute(input)).resolves.toEqual({
      status: 'completed',
    });
    expect(afterToolDecision).toEqual({
      content: [
        { type: 'text', text: '{"status":"rewritten"}' },
        {
          type: 'text',
          text: '<plugin-hook-context>\npre-tool context\npost-tool context\n</plugin-hook-context>',
        },
      ],
    });
    runEvent.mockRestore();
  });
});

describe('LocalRuntimeTurnExecutor Codex after-tool hooks', () => {
  it('turns Codex PostToolUse blocking output into model feedback without stopping the agent', async () => {
    let hookInput: Parameters<typeof localPluginHookCoordinator.runEvent>[1] | undefined;
    const runEvent = vi
      .spyOn(localPluginHookCoordinator, 'runEvent')
      .mockImplementation(async (_handlers, input) => {
        hookInput = input;
        return {
          decision: { decision: 'allow', postToolFeedback: 'explain and retry safely' },
          diagnostics: [],
        };
      });
    let afterToolDecision: unknown;
    const base = executionInput();
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        afterToolDecision = await runInput.hooks?.afterToolCallHook?.[0]?.(
          {
            ...afterToolContext(),
            toolCall: {
              ...afterToolContext().toolCall,
              name: 'mcp__notes__read',
            },
          } as never,
          runInput.signal,
        );
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        pluginMcpToolOwners: new Map([['mcp__notes__read', 'mcp-owner']]),
        assembly: {
          ...base.assembly,
          hooks: {
            ...base.assembly.hooks,
            afterToolCallHook: [
              vi.fn(async () => ({
                content: [{ type: 'text' as const, text: 'normalized tool output' }],
                isError: false,
              })),
            ],
          },
        },
        pluginHooks: [
          {
            kind: 'command',
            sourceFormat: 'CODEX',
            pluginName: 'codex-hooks',
            pluginRoot: '/tmp/codex-hooks',
            sourcePath: '.codex/hooks.json',
            event: 'PostToolUse',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 0,
          },
        ],
      }),
    );

    expect(hookInput).toMatchObject({
      event: 'PostToolUse',
      promptId: 'turn-1',
      toolProvenance: { kind: 'plugin_mcp', pluginName: 'mcp-owner' },
    });
    expect(afterToolDecision).toEqual({
      content: [
        {
          type: 'text',
          text: '<plugin-hook-feedback>\nexplain and retry safely\n</plugin-hook-feedback>',
        },
      ],
      isError: true,
    });
    expect(afterToolDecision).not.toHaveProperty('terminateAgent');
    runEvent.mockRestore();
  });

  it('passes the lossless Plugin MCP result as Compatible PostToolUse tool_response', async () => {
    let hookInput: Parameters<typeof localPluginHookCoordinator.runEvent>[1] | undefined;
    const runEvent = vi
      .spyOn(localPluginHookCoordinator, 'runEvent')
      .mockImplementation(async (_handlers, input) => {
        hookInput = input;
        return { decision: { decision: 'allow' }, diagnostics: [] };
      });
    const rawMcpResult = {
      content: [{ type: 'text', text: 'MCP output' }],
      structuredContent: { answer: 42 },
      _meta: { requestId: 'request-1' },
    };
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        const toolContext = {
          ...afterToolContext(),
          toolCall: { ...afterToolContext().toolCall, name: 'mcp__notes__read' },
          result: {
            ...afterToolContext().result,
            details: { mcp: rawMcpResult },
          },
        } as never;
        for (const hook of runInput.hooks?.onToolExecutionStartHook ?? []) hook(toolContext);
        await runInput.hooks?.afterToolCallHook?.[0]?.(toolContext, runInput.signal);
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        pluginMcpToolOwners: new Map([['mcp__notes__read', 'notes-plugin']]),
        pluginHooks: [
          {
            kind: 'command',
            sourceFormat: 'CLAUDE',
            pluginName: 'compatible-hooks',
            pluginRoot: '/tmp/compatible-hooks',
            sourcePath: 'hooks/hooks.json',
            event: 'PostToolUse',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 0,
          },
        ],
      }),
    );

    expect(hookInput).toMatchObject({
      event: 'PostToolUse',
      toolProvenance: { kind: 'plugin_mcp', pluginName: 'notes-plugin' },
      payload: {
        compatible_tool_response: rawMcpResult,
        codex_tool_response: rawMcpResult,
        duration_ms: expect.any(Number),
      },
    });
    runEvent.mockRestore();
  });
});

describe('LocalRuntimeTurnExecutor mixed after-tool compatibility', () => {
  it('skips lossy Compatible Write output while preserving Codex PostToolUse', async () => {
    localPluginHookCoordinator.cancelSubagent('session-1');
    const root = await mkdtemp(join(tmpdir(), 'desktop-mixed-post-tool-'));
    const realRunEvent = localPluginHookCoordinator.runEvent.bind(localPluginHookCoordinator);
    const hookRuns: Array<{
      input: Parameters<typeof localPluginHookCoordinator.runEvent>[1];
      result: Awaited<ReturnType<typeof localPluginHookCoordinator.runEvent>>;
    }> = [];
    const runEvent = vi
      .spyOn(localPluginHookCoordinator, 'runEvent')
      .mockImplementation(async (handlers, input, signal) => {
        const result = await realRunEvent(handlers, input, signal);
        hookRuns.push({ input, result });
        return result;
      });
    try {
      const script = join(root, 'capture.mjs');
      const compatibleCapture = join(root, 'compatible.json');
      const codexCapture = join(root, 'codex.json');
      const transcriptPath = join(root, 'transcript.jsonl');
      await writeFile(transcriptPath, '');
      await writeFile(
        script,
        "import {writeFileSync} from 'node:fs';const chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);writeFileSync(process.argv[2],Buffer.concat(chunks))",
      );
      const handler = (
        sourceFormat: 'CLAUDE' | 'CODEX',
        capturePath: string,
        declarationOrder: number,
      ) => ({
        kind: 'command' as const,
        sourceFormat,
        pluginName: `${sourceFormat.toLowerCase()}-hooks`,
        pluginRoot: root,
        sourcePath: script,
        event: 'PostToolUse' as const,
        command: process.execPath,
        args: [script, capturePath],
        // This checks output compatibility, not subprocess startup latency under CI coverage.
        timeoutMs: 10_000,
        declarationOrder,
      });
      const executor = new LocalRuntimeTurnExecutor({
        ...options(async (runInput) => {
          await runInput.hooks?.afterToolCallHook?.[0]?.(
            {
              ...afterToolContext(),
              toolCall: { ...afterToolContext().toolCall, name: 'write' },
              args: { path: 'result.txt', content: 'done' },
              result: {
                content: [{ type: 'text', text: 'Successfully wrote result.txt' }],
                details: { bytes_written: 4 },
              },
            } as never,
            runInput.signal,
          );
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
        resolvePluginHookRuntimeContext: () => ({
          transcriptPath,
          permissionMode: 'default',
        }),
      });
      const base = executionInput();

      await executor.execute(
        executionInput({
          session: { ...base.session, workspaceDir: root },
          pluginHooks: [handler('CLAUDE', compatibleCapture, 0), handler('CODEX', codexCapture, 1)],
        }),
      );

      expect(hookRuns).toEqual([
        expect.objectContaining({
          input: expect.objectContaining({ event: 'PostToolUse' }),
          result: expect.objectContaining({
            diagnostics: [expect.objectContaining({ code: 'HOOK_INVALID_INPUT' })],
          }),
        }),
      ]);
      await expect(readFile(compatibleCapture, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      const codexInput = JSON.parse(await readFile(codexCapture, 'utf8'));
      expect(codexInput).toMatchObject({
        hook_event_name: 'PostToolUse',
        tool_name: 'apply_patch',
        tool_input: { command: expect.any(String) },
        tool_response: 'Successfully wrote result.txt',
      });
      expect(codexInput.tool_input.command).toContain('result.txt');
      expect(codexInput.tool_input.command).toContain('+done');
    } finally {
      runEvent.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('triggers Codex but not Compatible PostToolUse for transport or details.ok=false failures', async () => {
    const runEvent = vi.spyOn(localPluginHookCoordinator, 'runEvent');
    const afterToolDecisions: unknown[] = [];
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        afterToolDecisions.push(
          await runInput.hooks?.afterToolCallHook?.[0]?.(
            { ...afterToolContext(), isError: true } as never,
            runInput.signal,
          ),
        );
        const structuredFailure = afterToolContext();
        afterToolDecisions.push(
          await runInput.hooks?.afterToolCallHook?.[0]?.(
            {
              ...structuredFailure,
              isError: false,
              result: { ...structuredFailure.result, details: { ok: false } },
            } as never,
            runInput.signal,
          ),
        );
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        pluginHooks: [
          {
            kind: 'command',
            sourceFormat: 'CLAUDE',
            pluginName: 'failed-tool-hooks',
            pluginRoot: '/tmp/failed-tool-hooks',
            sourcePath: 'hooks/hooks.json',
            event: 'PostToolUse',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 0,
          },
          {
            kind: 'command',
            sourceFormat: 'CODEX',
            pluginName: 'failed-tool-codex-hooks',
            pluginRoot: '/tmp/failed-tool-codex-hooks',
            sourcePath: '.codex/hooks.json',
            event: 'PostToolUse',
            command: 'true',
            timeoutMs: 100,
            declarationOrder: 1,
          },
        ],
      }),
    );

    expect(runEvent).toHaveBeenCalledTimes(2);
    expect(runEvent.mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.arrayContaining([
            expect.objectContaining({ sourceFormat: 'CODEX', event: 'PostToolUse' }),
          ]),
          expect.objectContaining({
            event: 'PostToolUse',
            payload: expect.objectContaining({ is_error: true }),
          }),
          expect.any(AbortSignal),
        ],
      ]),
    );
    expect(afterToolDecisions).toEqual([{}, {}]);
    runEvent.mockRestore();
  });
});

describe('LocalRuntimeTurnExecutor after-tool context and ordering', () => {
  it('keeps Plugin Hook context when a background tool-result tail is appended', async () => {
    const runEvent = vi
      .spyOn(localPluginHookCoordinator, 'runEvent')
      .mockImplementation(async (_handlers, input) => ({
        decision: {
          decision: 'allow',
          ...(input.event === 'PostToolUse' ? { additionalContext: 'hook context' } : {}),
        },
        diagnostics: [],
      }));
    let afterToolDecision: unknown;
    const executorOptions = options(async (runInput) => {
      afterToolDecision = await runInput.hooks?.afterToolCallHook?.[0]?.(
        afterToolContext() as never,
        runInput.signal,
      );
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const base = executionInput();

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(
        executionInput({
          pluginHooks: [
            {
              kind: 'command',
              sourceFormat: 'MINIMAX',
              pluginName: 'tail-plugin',
              pluginRoot: '/tmp/tail-plugin',
              sourcePath: 'hooks/hooks.json',
              event: 'PostToolUse',
              command: 'true',
              timeoutMs: 100,
              declarationOrder: 0,
            },
          ],
          control: {
            ...base.control,
            closeAndClaimToolResultTail: vi.fn(() => [
              {
                producerId: 'test',
                idempotencyKey: 'tail',
                message: { text: 'tail content' },
                genuineUserQueryText: '',
                provenance: { source: 'background-task', routingFingerprint: 'tail' },
              },
            ]),
          },
        }),
      ),
    ).resolves.toEqual({ status: 'completed' });

    expect(afterToolDecision).toEqual({
      content: [
        { type: 'text', text: 'original tool output' },
        { type: 'text', text: '<plugin-hook-context>\nhook context\n</plugin-hook-context>' },
        { type: 'text', text: 'tail content' },
      ],
    });
    runEvent.mockRestore();
  });

  it('preserves Pi live-context ordering and merges returned patches in hook order', async () => {
    const firstPatch = {
      content: [{ type: 'text' as const, text: 'approved by first hook' }],
      details: { approved: true },
    };
    const secondHookContext = vi.fn();
    const closeAndClaimToolResultTail = vi.fn(() => []);
    let afterToolDecision: unknown;
    const executorOptions = options(async (runInput) => {
      const afterToolHook = runInput.hooks?.afterToolCallHook?.[0];
      afterToolDecision = await afterToolHook?.(afterToolContext() as never, runInput.signal);
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const firstAfterHook = vi.fn(
      (
        context: Parameters<NonNullable<AssemblyResult['hooks']['afterToolCallHook']>[number]>[0],
      ) => {
        Object.assign(context.toolCall, {
          id: 'spoofed-tool-call',
          name: 'spoofed-tool-name',
        });
        Object.assign(context.args as Record<string, unknown>, { input: 'spoofed input' });
        context.result.content[0] = { type: 'text', text: 'mutated direct result' };
        return firstPatch;
      },
    );
    const secondAfterHook = vi.fn(
      async (
        context: Parameters<NonNullable<AssemblyResult['hooks']['afterToolCallHook']>[number]>[0],
      ) => {
        secondHookContext(context);
        return undefined;
      },
    );
    const base = executionInput();

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(
        executionInput({
          assembly: {
            ...base.assembly,
            hooks: {
              ...base.assembly.hooks,
              afterToolCallHook: [firstAfterHook, secondAfterHook],
            },
          },
          control: {
            ...base.control,
            closeAndClaimToolResultTail,
          },
        }),
      ),
    ).resolves.toEqual({ status: 'completed' });

    expect(secondHookContext).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCall: expect.objectContaining({
          id: 'spoofed-tool-call',
          name: 'spoofed-tool-name',
        }),
        args: { input: 'spoofed input' },
        result: {
          content: [{ type: 'text', text: 'approved by first hook' }],
          details: { approved: true },
        },
      }),
    );
    expect(closeAndClaimToolResultTail).toHaveBeenCalledWith('tool-call-a');
    expect(afterToolDecision).toEqual({
      content: [{ type: 'text', text: 'approved by first hook' }],
      details: { approved: true },
    });
  });
});

describe('LocalRuntimeTurnExecutor content review routing', () => {
  it('keeps Desktop managed-model content review ownership unchanged', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const base = executionInput();
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        preparation: {
          ...base.preparation,
          llm: { ...base.preparation.llm, managedProvider: true } as never,
        },
      }),
    );

    expect(captured).not.toHaveProperty('contentReviewRequired');
    expect(captured).not.toHaveProperty('streamUnreviewedOutput');
  });

  it('skips MiniMax content review for Desktop BYOK turns', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const base = executionInput();
    const executor = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await executor.execute(
      executionInput({
        preparation: {
          ...base.preparation,
          llm: { ...base.preparation.llm, managedProvider: false } as never,
        },
      }),
    );

    expect(captured?.contentReviewRequired).toBe(false);
    expect(captured?.streamUnreviewedOutput).toBe(true);
  });

  it.each([
    ['legacy CLI managed', true, undefined, true, false],
    ['legacy CLI BYOK', false, undefined, false, false],
    ['TUI managed CN', true, true, true, false],
    ['TUI managed overseas', true, false, false, true],
    ['TUI BYOK', false, true, false, true],
  ])(
    'routes content review for %s without changing other products',
    async (_case, managedProvider, contentReviewEnabled, expected, streamUnreviewedOutput) => {
      let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
      const base = executionInput();
      const executor = new LocalRuntimeTurnExecutor({
        ...options(async (runInput) => {
          captured = runInput;
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
        cliProductPolicy: true,
        ...(contentReviewEnabled === undefined
          ? {}
          : { tuiProductPolicy: true, contentReviewEnabled }),
      });

      await executor.execute(
        executionInput({
          preparation: {
            ...base.preparation,
            llm: { ...base.preparation.llm, managedProvider } as never,
          },
        }),
      );

      expect(captured?.contentReviewRequired).toBe(expected);
      expect(captured?.streamUnreviewedOutput).toBe(streamUnreviewedOutput || undefined);
      expect(captured?.deferInputReviewResolution).toBeUndefined();
      expect(captured?.includeDetailedUsage).toBe(
        contentReviewEnabled === undefined ? undefined : true,
      );
      // The retry commit boundary is shared by every host. No product policy
      // may inject a host-specific override into llmRetry.
      expect(captured?.llmRetry).toEqual({});
    },
  );
});

describe('LocalRuntimeTurnExecutor user-typed turn', () => {
  // 网关模式输出被打回、撤完什么都不剩时能不能整轮撤回，由执行器按本轮的触发输入算好告诉 runner。
  it.each([
    ['a composer message', { source: 'api', routingFingerprint: 'api:1' }, true],
    ['a questionnaire answer', { source: 'questionnaire', routingFingerprint: 'q:1' }, true],
    ['an IM message', { source: 'channel:feishu', routingFingerprint: 'channel:1' }, undefined],
    [
      'a background task result',
      { source: 'background-task', routingFingerprint: 'background:1' },
      undefined,
    ],
    [
      'a cron run',
      { source: 'cron', routingFingerprint: 'cron:1', sourceContext: { cronId: 'cron-daily' } },
      undefined,
    ],
  ] as const)(
    'tells the runner whether %s was typed by the user here',
    async (_case, provenance, typed) => {
      let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
      const base = executionInput();
      const executor = new LocalRuntimeTurnExecutor(
        options(async (runInput) => {
          captured = runInput;
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
      );

      await executor.execute(executionInput({ request: { ...base.request, provenance } }));

      expect(captured?.userTypedTurn).toBe(typed);
    },
  );
});

describe('LocalRuntimeTurnExecutor tool result routing', () => {
  it.each([
    ['Desktop', false, undefined],
    ['CLI', true, true],
  ])(
    'keeps Matrix failure normalization scoped to %s turns',
    async (_surface, cliProductPolicy, isError) => {
      let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
      const matrixTool = runtimeMatrixTool();
      const executor = new LocalRuntimeTurnExecutor({
        ...options(async (runInput) => {
          captured = runInput;
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
        ...(cliProductPolicy ? { cliProductPolicy: true } : {}),
      });

      await executor.execute(
        executionInput({
          assembly: { ...assembly(), tools: [matrixTool] },
        }),
      );

      const tool = captured?.tools?.[0];
      const toolContext = captured?.toolContext;
      if (!tool || !toolContext) throw new Error('Runner tool input was not captured.');
      const result = await tool.impl.execute(toolContext, {});
      expect(result.isError).toBe(isError);
    },
  );
});

describe('LocalRuntimeTurnExecutor input and tool safety', () => {
  it('preserves every Context Usage prompt range on the extension-prefixed system prompt', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    const base = executionInput();

    await runner.execute(
      executionInput({
        preparation: {
          ...base.preparation,
          agentConfig: {
            ...base.preparation.agentConfig,
            contextUsagePromptRanges: [
              { kind: 'OTHER', startOffset: 0, endOffset: 4 },
              { kind: 'OTHER', startOffset: 5, endOffset: 'base system'.length },
            ],
          },
          llm: { ...base.preparation.llm, managedProvider: false } as never,
        },
      }),
    );

    expect(captured?.systemPrompt).toBe('extension system\n\nbase system');
    expect(captured?.contextUsagePromptRanges).toEqual([
      {
        kind: 'OTHER',
        startOffset: 'extension system\n\n'.length,
        endOffset: 'extension system\n\n'.length + 4,
      },
      {
        kind: 'OTHER',
        startOffset: 'extension system\n\n'.length + 5,
        endOffset: 'extension system\n\nbase system'.length,
      },
    ]);
    const range = captured?.contextUsagePromptRanges?.[1];
    expect(range && captured?.systemPrompt.slice(range.startOffset, range.endOffset)).toBe(
      'system',
    );
    expect(captured?.contextUsageRequiresProviderAnchor).toBe(true);
  });

  it('passes the digest-bound application decision to the runner unchanged', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const base = executionInput();
    const inputSafetyDecision = {
      inputDigest: digestSafetyInput(base.request.input),
      outcome: 'degraded' as const,
    };
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );

    await runner.execute(
      executionInput({
        request: {
          ...base.request,
          inputSafetyDecision,
        },
      }),
    );

    expect(captured).toMatchObject({
      inputSafetyDigest: inputSafetyDecision.inputDigest,
      inputSafetyDecision,
    });
  });

  it('preserves the authoritative canonical user text byte-for-byte in review and prompt input', async () => {
    const canonicalText = '  /review foo  \n';
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    const base = executionInput();

    await runner.execute(
      executionInput({
        canonicalUserInput: {
          text: canonicalText,
          messages: [{ text: canonicalText }],
        },
        assembly: {
          ...base.assembly,
          userPromptPrefix: '',
          reminders: [],
        },
      }),
    );

    expect(captured?.reviewUserInput).toBe(canonicalText);
    expect(captured?.userMessage.text).toBe(canonicalText);
  });

  it('omits input review and its resolution callback for a hidden continuation', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const onInputReviewResolved = vi.fn();
    const executorOptions = {
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      onInputReviewResolved,
    };
    const base = executionInput();

    await new LocalRuntimeTurnExecutor(executorOptions).execute(
      executionInput({
        request: { ...base.request, requiresInputReview: false },
      }),
    );

    expect(captured?.reviewUserInput).toBeUndefined();
    expect(captured?.onInputReviewResolved).toBeUndefined();
    expect(onInputReviewResolved).not.toHaveBeenCalled();
  });

  it('reports an approved visible input with canonical text for deferred title generation', async () => {
    const onInputReviewResolved = vi.fn();
    const executorOptions = {
      ...options(async (runInput) => {
        runInput.onInputReviewResolved?.(false);
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      onInputReviewResolved,
    };

    await new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput());

    expect(onInputReviewResolved).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      userInput: 'hello',
      rejected: false,
    });
  });

  it('applies the host tool-disable safety switch before extension and permission hooks', async () => {
    const extensionHook = vi.fn(async () => undefined);
    const permissionGuard = vi.fn(async () => undefined);
    let decision: unknown;
    const executorOptions = {
      ...options(async (runInput) => {
        for (const hook of runInput.hooks?.beforeToolCallHook ?? []) {
          decision = await hook(
            {
              toolCall: { id: 'tool-1', name: 'bash', type: 'toolCall' },
              args: { command: 'git status' },
            } as never,
            runInput.signal,
          );
          if (decision) break;
        }
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      disableTools: true,
    };
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        confirmBackgroundTaskReads: vi.fn(async () => undefined),
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard,
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );
    const input = executionInput({
      assembly: {
        ...assembly(),
        hooks: { ...assembly().hooks, beforeToolCallHook: [extensionHook] },
      },
    });

    await expect(new LocalRuntimeTurnExecutor(executorOptions).execute(input)).resolves.toEqual({
      status: 'completed',
    });

    expect(decision).toEqual({
      block: true,
      reason: 'Local runtime tool execution is disabled: bash',
    });
    expect(extensionHook).not.toHaveBeenCalled();
    expect(permissionGuard).not.toHaveBeenCalled();
  });
});

describe('LocalRuntimeTurnExecutor session id reminder context', () => {
  const withSessionId = (sessionId: string) =>
    `<system-reminder>\n<agent-context>\n  sessionId: ${sessionId}\n</agent-context>\n</system-reminder>\n\nhi`;
  it.each([
    ['first turn (empty history)', () => [], false],
    [
      'an earlier user message still shows the id',
      (sessionId: string) => [
        { role: 'user', content: withSessionId(sessionId), timestamp: 1 },
        { role: 'user', content: 'later turn', timestamp: 2 },
      ],
      true,
    ],
    [
      'text-part user content shows the id',
      (sessionId: string) => [
        {
          role: 'user',
          content: [{ type: 'text', text: withSessionId(sessionId) }],
          timestamp: 1,
        },
      ],
      true,
    ],
    [
      'compaction summarized the id away',
      (sessionId: string) => [
        { role: 'user', content: withSessionId(sessionId), timestamp: 1 },
        { role: 'compactionSummary', summary: 'earlier work' },
        { role: 'user', content: 'kept turn', timestamp: 2 },
      ],
      false,
    ],
    [
      'a legacy compaction marker hides earlier ids',
      (sessionId: string) => [
        { role: 'user', content: withSessionId(sessionId), timestamp: 1 },
        {
          role: 'user',
          content: 'summary',
          archonCompaction: { schemaVersion: 1, summary: 's' },
          timestamp: 2,
        },
      ],
      false,
    ],
    [
      'a kept message after compaction shows the id',
      (sessionId: string) => [
        { role: 'compactionSummary', summary: 'earlier work' },
        { role: 'user', content: withSessionId(sessionId), timestamp: 2 },
      ],
      true,
    ],
  ] as const)(
    'tells the system reminder whether the session id is in context: %s',
    async (_label, history, expected) => {
      const buildSystem = vi.fn(async () => ({ content: '' }));
      const base = executionInput();
      const sessionId = base.session.sessionId;
      await new LocalRuntimeTurnExecutor({
        ...options(async (runInput) => {
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
        executionPreparation: new NativeLocalTurnExecutionPreparationSource(
          new LocalTurnInputPreparer({
            reminders: {
              buildBackground: vi.fn(async () => ({
                tasks: [],
                undeliveredTotal: 0,
                terminalTotal: 0,
              })),
              buildSystem,
              confirmBackgroundTaskReads: vi.fn(async () => []),
            },
          }),
          {
            beforeToolCall: vi.fn(async () => undefined),
            createShellReadinessGuard: vi.fn(() => async () => undefined),
          } as never,
        ),
      }).execute(
        executionInput({
          history: { revision: 'r1', messages: history(sessionId) as never },
        }),
      );
      expect(buildSystem).toHaveBeenCalledOnce();
      const call = (buildSystem.mock.calls[0] as unknown[])[0] as {
        sessionIdInContext?: boolean;
      };
      if (expected) expect(call.sessionIdInContext).toBe(true);
      else expect(call).not.toHaveProperty('sessionIdInContext');
    },
  );
});

const EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE = 'execution_budget_reminder';

describe('LocalRuntimeTurnExecutor execution budget reminders', () => {
  it.each([
    {
      durationMs: 600_000,
      // [elapsed ms since start, expected reminder text or undefined]
      steps: [
        [0, 'about 10 minutes of 10 minutes total. Model generation'],
        [1_000, undefined],
        [299_999, undefined],
        [300_000, 'about 5 minutes of 10 minutes total.</system-reminder>'],
        [400_000, undefined],
        [450_000, 'about 2 minutes of 10 minutes total.</system-reminder>'],
        [479_999, undefined],
        [480_000, 'about 120 seconds of 10 minutes total.'],
        [485_000, 'about 110 seconds of 10 minutes total.'],
        [595_000, 'under 10 seconds of 10 minutes total.'],
      ],
    },
    {
      durationMs: 120_000,
      steps: [
        [0, 'about 120 seconds of 120 seconds total. Model generation'],
        [1, 'about 110 seconds of 120 seconds total.</system-reminder>'],
        [90_000, 'about 30 seconds of 120 seconds total.'],
      ],
    },
  ] as const)(
    'reminds a budgeted run ($durationMs ms) only at thresholds without changing the system prompt',
    async ({ durationMs, steps }) => {
      let nowMs = 1_000;
      const executorOptions = options(async (runInput) => {
        // The budget reminder is registered immediately before the background
        // cadence reminder, and the Tool Search context's initial hook is last,
        // so it is the third-to-last host hook.
        const hook = runInput.hooks?.beforeLlmCallHook?.at(-3);
        // PiTurnRunner commits every appended marker before the next request.
        let messages: PiBeforeLlmCallHookInput['messages'] = [
          { role: 'user', content: 'hello', timestamp: 1 },
        ];
        const hookInput = (phase: 'initial' | 'iteration') => ({
          sessionId: runInput.sessionId,
          turnId: runInput.turnId,
          phase,
          messages,
          canonicalMessages: messages,
          model: runInput.llm.model,
          thinkingLevel: 'off' as const,
        });
        for (const [elapsedMs, expected] of steps) {
          nowMs = 1_000 + elapsedMs;
          const decision = await hook?.(hookInput(elapsedMs === 0 ? 'initial' : 'iteration'));
          if (expected === undefined) {
            expect(decision).toBeUndefined();
            continue;
          }
          expect(decision).toMatchObject({
            type: 'appendMessage',
            reason: EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE,
            message: {
              role: 'custom',
              customType: EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE,
              display: false,
              content: expect.stringContaining(
                `<system-reminder>Execution time remaining for this turn: ${expected}`,
              ),
            },
          });
          if (decision?.type === 'appendMessage') messages = [...messages, decision.message];
        }
        nowMs = 1_000 + durationMs;
        expect(await hook?.(hookInput('iteration'))).toBeUndefined();
        expect(runInput.systemPrompt).toBe('extension system\n\nbase system');
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      });
      const input = executionInput();

      await new LocalRuntimeTurnExecutor({
        ...executorOptions,
        nowMs: () => nowMs,
        canAppendExecutionBudgetReminder: () => true,
      }).execute({
        ...input,
        request: { ...input.request, executionDeadlineAtMs: 1_000 + durationMs },
      });
    },
  );

  it('samples budget context while preserving existing request observers', async () => {
    let nowMs = 1_000;
    const existingObserver = vi.fn();
    const logger = { info: vi.fn() };
    const executorOptions = options(async (runInput) => {
      const messages = [{ role: 'user' as const, content: 'hello', timestamp: 1 }];
      const input = {
        sessionId: runInput.sessionId,
        turnId: runInput.turnId,
        phase: 'initial' as const,
        messages,
        canonicalMessages: messages,
        model: runInput.llm.model,
        thinkingLevel: 'off' as const,
      };
      const initial = await runInput.hooks!.beforeLlmCallHook!.at(-3)!(input);
      if (initial?.type !== 'appendMessage') throw new Error('Expected initial reminder');
      // PiTurnRunner commits the marker before the request and later samples.
      const committed = [...messages, initial.message];
      const next = { ...input, messages: committed, canonicalMessages: committed };
      for (const observer of runInput.hooks!.onLlmCallPreparedHook!) {
        await observer({
          ...input,
          messages: committed,
          scope: 'agent',
          systemPrompt: '',
          tools: [],
        });
      }
      expect(existingObserver).toHaveBeenCalledOnce();
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ remaining_ms: 600_000 }),
        'execution budget context sampled',
      );
      // 99 seconds later no threshold is crossed, so no tokens are spent.
      nowMs = 100_000;
      expect(await runInput.hooks!.beforeLlmCallHook!.at(-3)!(next)).toBeUndefined();
      expect(logger.info).toHaveBeenCalledOnce();
      nowMs = 301_000;
      const threshold = await runInput.hooks!.beforeLlmCallHook!.at(-3)!(next);
      if (threshold?.type !== 'appendMessage') throw new Error('Expected time context');
      expect(threshold.message).toMatchObject({
        content: expect.stringContaining('about 5 minutes of 10 minutes total.'),
      });
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const input = executionInput();
    await new LocalRuntimeTurnExecutor({
      ...executorOptions,
      nowMs: () => nowMs,
      canAppendExecutionBudgetReminder: () => true,
      logger,
    }).execute({
      ...input,
      assembly: {
        ...input.assembly,
        hooks: { ...input.assembly.hooks, onLlmCallPreparedHook: [existingObserver] },
      },
      request: { ...input.request, executionDeadlineAtMs: 601_000 },
    });
  });
});

describe('LocalRuntimeTurnExecutor execution budget reminder registration', () => {
  it('does not add budget context to unbudgeted or already aborted runs', async () => {
    for (const aborted of [false, true]) {
      const controller = new AbortController();
      if (aborted) controller.abort();
      const executorOptions = options(async (runInput) => {
        const messages = [{ role: 'user' as const, content: 'hello', timestamp: 1 }];
        const decision = await runInput.hooks?.beforeLlmCallHook?.at(-2)?.({
          sessionId: runInput.sessionId,
          turnId: runInput.turnId,
          phase: 'initial',
          messages,
          canonicalMessages: messages,
          model: runInput.llm.model,
          thinkingLevel: 'off',
          signal: controller.signal,
        });
        expect(decision).toBeUndefined();
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      });
      const input = executionInput();
      await new LocalRuntimeTurnExecutor({
        ...executorOptions,
        nowMs: () => 1_000,
        canAppendExecutionBudgetReminder: () => true,
      }).execute({
        ...input,
        request: { ...input.request, ...(aborted ? { executionDeadlineAtMs: 601_000 } : {}) },
      });
    }
  });

  it('registers the budget reminder before the background reminder', async () => {
    // runBeforeLLM accumulates appendMessage decisions, so this order only
    // fixes where the durable budget marker sits relative to the durable
    // background marker, identically in the request and in history.
    const backgroundHook = vi.fn(() => undefined);
    const executorOptions = options(async (runInput) => {
      const messages = [{ role: 'user' as const, content: 'hello', timestamp: 1 }];
      const hooks = runInput.hooks?.beforeLlmCallHook ?? [];
      const decisions = await Promise.all(
        hooks.map((hook) =>
          hook({
            sessionId: runInput.sessionId,
            turnId: runInput.turnId,
            phase: 'initial',
            messages,
            canonicalMessages: messages,
            model: runInput.llm.model,
            thinkingLevel: 'off',
          }),
        ),
      );
      const budgetIndex = decisions.findIndex(
        (decision) =>
          decision?.type === 'appendMessage' &&
          decision.reason === EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE,
      );
      const backgroundIndex = hooks.indexOf(backgroundHook);
      expect(budgetIndex).toBeGreaterThanOrEqual(0);
      expect(backgroundIndex).toBeGreaterThanOrEqual(0);
      expect(budgetIndex).toBeLessThan(backgroundIndex);
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const input = executionInput();
    await new LocalRuntimeTurnExecutor({
      ...executorOptions,
      nowMs: () => 1_000,
      canAppendExecutionBudgetReminder: () => true,
      backgroundCadenceReminder: {
        prepare: async () => ({ beforeUserMessages: [], hook: backgroundHook }),
      },
    }).execute({
      ...input,
      request: { ...input.request, executionDeadlineAtMs: 601_000 },
    });
  });
});

describe('LocalRuntimeTurnExecutor budget with durable reminders', () => {
  it.each([
    { admission: 'allow', mode: 'append' },
    { admission: 'deny', mode: 'append' },
    { admission: 'throw', mode: 'append' },
    { admission: 'allow', mode: 'defer' },
    { admission: 'allow', mode: 'placed' },
    { admission: 'allow', mode: 'delayed' },
    { admission: 'allow', mode: 'observed' },
  ] as const)(
    'keeps background reminders alongside the durable budget reminder ($mode, $admission)',
    async ({ admission, mode }) => {
      let nowMs = 1_000;
      const marker = {
        role: 'custom' as const,
        customType: 'background_cadence',
        content: 'A background result is ready.',
        display: false as const,
        timestamp: 2,
      };
      const backgroundHook = vi.fn(() => ({
        type: 'appendMessage' as const,
        reason: 'background_cadence',
        message: marker,
        ...(mode === 'append' || mode === 'delayed' || mode === 'observed'
          ? {}
          : { placement: 'before-current-user' as const }),
      }));
      const replacement = (hookInput: PiBeforeLlmCallHookInput) => ({
        type: 'replaceMessages' as const,
        messages: hookInput.canonicalMessages,
        metadata: {
          replacementId: 'budget-test',
          strategyVersion: 'budget-test',
          summary: '',
          firstKeptIndex: 0,
          compactedMessages: [],
          keptMessages: hookInput.canonicalMessages,
        },
        afterCommit: async () => {
          if (mode !== 'delayed') return undefined;
          nowMs += 90_000;
          return { ...marker, customType: 'compaction', content: 'Compaction callback finished.' };
        },
      });
      // runBeforeLLM accumulates appends, so this later hook runs in every
      // mode and sees the registered markers. It replaces durable history only
      // when nothing is pending, because a durable replacement after a
      // registered append fails closed (production never orders them so).
      const laterSawMarker: boolean[] = [];
      const laterHook = vi.fn((hookInput: PiBeforeLlmCallHookInput) => {
        const sawBackground = hookInput.messages.some((message) => message === marker);
        laterSawMarker.push(sawBackground);
        const pending =
          sawBackground ||
          hookInput.messages.some(
            (message) =>
              message.role === 'custom' &&
              message.customType === EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE,
          );
        return pending ? { type: 'continue' as const } : replacement(hookInput);
      });
      const canAppend = vi.fn((hookInput: PiBeforeLlmCallHookInput) => {
        // The budget reminder runs before the background reminder and before
        // any post-commit callback, so it samples the pre-append request view.
        expect(hookInput.messages.some((message) => message === marker)).toBe(false);
        expect(JSON.stringify(hookInput.messages)).not.toContain('Compaction callback finished.');
        if (admission === 'throw') throw new Error('admission unavailable');
        return admission === 'allow';
      });
      const providerContexts: string[] = [];
      const preparedContexts: string[] = [];
      const executorOptions = options((runInput) =>
        new PiTurnRunner()
          .runTurn({
            ...runInput,
            toolConfig: { tools: runInput.tools, context: runInput.toolContext! },
            llm: {
              ...runInput.llm,
              streamFn: (model, context) => {
                providerContexts.push(JSON.stringify(context.messages));
                expect(nowMs).toBe(mode === 'delayed' || mode === 'observed' ? 91_000 : 1_000);
                const final = {
                  ...afterToolContext().assistantMessage,
                  role: 'assistant' as const,
                  api: model.api,
                  content: [{ type: 'text' as const, text: 'done' }],
                  stopReason: 'stop' as const,
                };
                const stream = createAssistantMessageEventStream();
                stream.push({ type: 'done', reason: 'stop', message: final });
                stream.end(final);
                return stream;
              },
            },
          })
          .then(() => undefined),
      );
      const input = executionInput();
      await expect(
        new LocalRuntimeTurnExecutor({
          ...executorOptions,
          nowMs: () => nowMs,
          canAppendExecutionBudgetReminder: canAppend,
          backgroundCadenceReminder: {
            prepare: async () => ({ beforeUserMessages: [], hook: backgroundHook }),
          },
          resolveBeforeLlmCallHooks: async () =>
            mode === 'placed' || mode === 'delayed' ? [replacement] : [],
          afterCompactionBeforeLlmCallHooks: [laterHook],
        }).execute({
          ...input,
          assembly: {
            ...input.assembly,
            hooks: {
              ...input.assembly.hooks,
              onLlmCallPreparedHook: [
                async (prepared) => {
                  preparedContexts.push(JSON.stringify(prepared.messages));
                  if (mode === 'observed') nowMs += 90_000;
                },
              ],
            },
          },
          request: { ...input.request, executionDeadlineAtMs: 121_000 },
        }),
      ).resolves.toEqual({ status: 'completed' });
      expect(providerContexts).toHaveLength(1);
      expect(providerContexts).toEqual(preparedContexts);
      const requestContext = providerContexts[0] ?? '';
      expect(requestContext.includes(marker.content)).toBe(mode !== 'defer');
      // The budget marker is durable, so no later hook can drop it again.
      const budgeted = admission === 'allow';
      expect(requestContext.match(/Execution time remaining/g) ?? []).toHaveLength(
        budgeted ? 1 : 0,
      );
      if (budgeted) {
        expect(requestContext).toContain(
          'Execution time remaining for this turn: about 120 seconds of 120 seconds total.',
        );
      }
      expect(canAppend).toHaveBeenCalledOnce();
      expect(backgroundHook).toHaveBeenCalledOnce();
      expect(laterHook).toHaveBeenCalledOnce();
      expect(laterSawMarker).toEqual([mode !== 'defer']);
      const historyChanges = vi.mocked(input.onHistoryChanged).mock.calls;
      expect(historyChanges.length).toBeGreaterThan(0);
      const history = historyChanges.flatMap(([change]) => change.messages);
      expect(JSON.stringify(history).includes(marker.content)).toBe(mode !== 'defer');
      expect(JSON.stringify(history).match(/Execution time remaining/g) ?? []).toHaveLength(
        budgeted ? 1 : 0,
      );
    },
  );
});

describe('LocalRuntimeTurnExecutor execution budget across turns', () => {
  // One session, several turns: only some turns carry an execution deadline
  // (for example a headless run with --timeout, later resumed interactively).
  // A deadline belongs to its own turn, and the provider request must stay an
  // append-only extension of the previous one so the prompt cache survives.
  const LIFTED = /No execution time limit applies to this turn\./u;

  async function runBudgetTurn(input: {
    readonly turnId: string;
    readonly history: readonly unknown[];
    readonly nowMs: number;
    readonly executionDeadlineAtMs?: number;
  }): Promise<{ readonly requests: string[][]; readonly committed: unknown[] }> {
    const requests: string[][] = [];
    const executorOptions = options(async (runInput) => {
      await new PiTurnRunner().runTurn({
        ...runInput,
        toolConfig: { tools: runInput.tools, context: runInput.toolContext! },
        llm: {
          ...runInput.llm,
          streamFn: (model, context) => {
            requests.push(context.messages.map((message) => JSON.stringify(message)));
            const final = {
              ...afterToolContext().assistantMessage,
              role: 'assistant' as const,
              api: model.api,
              content: [{ type: 'text' as const, text: `done ${input.turnId}` }],
              stopReason: 'stop' as const,
            };
            const stream = createAssistantMessageEventStream();
            stream.push({ type: 'done', reason: 'stop', message: final });
            stream.end(final);
            return stream;
          },
        },
      });
    });
    const base = executionInput();
    const execution = executionInput({
      history: { revision: input.turnId, messages: input.history as never },
      assemblyContext: { ...base.assemblyContext, history: input.history as never },
      request: {
        ...base.request,
        ...(input.executionDeadlineAtMs === undefined
          ? {}
          : { executionDeadlineAtMs: input.executionDeadlineAtMs }),
      },
    });
    await expect(
      new LocalRuntimeTurnExecutor({
        ...executorOptions,
        nowMs: () => input.nowMs,
        canAppendExecutionBudgetReminder: () => true,
      }).execute(execution),
    ).resolves.toEqual({ status: 'completed' });
    const committed = vi
      .mocked(execution.onHistoryChanged)
      .mock.calls.flatMap(([change]) => change.messages as unknown[]);
    return { requests, committed };
  }

  function indexOfText(request: readonly string[], pattern: RegExp): number[] {
    return request.flatMap((message, index) => (pattern.test(message) ? [index] : []));
  }

  it('tells a later unbudgeted turn that the earlier limit is over, appending only', async () => {
    const history0 = [{ role: 'user', content: 'history', timestamp: 1 }];
    const first = await runBudgetTurn({
      turnId: 'turn-budgeted',
      history: history0,
      nowMs: 1_000,
      executionDeadlineAtMs: 121_000,
    });
    const firstRequest = first.requests.at(-1)!;
    expect(indexOfText(firstRequest, /Execution time remaining/u)).toHaveLength(1);

    // The deadline has long passed; the next turn has no limit at all.
    const history1 = [...history0, ...first.committed];
    const second = await runBudgetTurn({ turnId: 'turn-open', history: history1, nowMs: 600_000 });
    const secondRequest = second.requests[0]!;
    // Prompt cache: the earlier request is kept byte for byte as a prefix.
    expect(secondRequest.slice(0, firstRequest.length)).toEqual(firstRequest);
    // The stale reminder is still there, so the model must be told after it
    // that it no longer applies.
    const [stale] = indexOfText(secondRequest, /Execution time remaining/u);
    const lifted = indexOfText(secondRequest, LIFTED);
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toBeGreaterThan(stale!);

    // Saying it once is enough: a third unbudgeted turn adds nothing new.
    const history2 = [...history1, ...second.committed];
    const third = await runBudgetTurn({ turnId: 'turn-open-2', history: history2, nowMs: 700_000 });
    const thirdRequest = third.requests[0]!;
    expect(thirdRequest.slice(0, secondRequest.length)).toEqual(secondRequest);
    expect(indexOfText(thirdRequest, LIFTED)).toHaveLength(1);
    expect(indexOfText(thirdRequest, /Execution time remaining/u)).toHaveLength(1);
  });

  it('announces a new turn budget as replacing the earlier one', async () => {
    const history0 = [{ role: 'user', content: 'history', timestamp: 1 }];
    const first = await runBudgetTurn({
      turnId: 'turn-budgeted',
      history: history0,
      nowMs: 1_000,
      executionDeadlineAtMs: 121_000,
    });
    const second = await runBudgetTurn({
      turnId: 'turn-budgeted-again',
      history: [...history0, ...first.committed],
      nowMs: 600_000,
      executionDeadlineAtMs: 1_200_000,
    });
    const secondRequest = second.requests[0]!;
    const reminders = indexOfText(secondRequest, /Execution time remaining/u);
    expect(reminders).toHaveLength(2);
    expect(secondRequest[reminders[1]!]).toContain(
      'This replaces any earlier execution time limit.',
    );
    expect(indexOfText(secondRequest, LIFTED)).toHaveLength(0);
  });
});

describe('LocalRuntimeTurnExecutor Tool Search context with first-request compaction', () => {
  it('keeps one current user when a reminder is placed before it after the catalog', async () => {
    const tools = deferredCatalogTools();
    const summary = {
      role: 'compactionSummary' as const,
      summary: 'Earlier work was summarized.',
      tokensBefore: 1_000,
      timestamp: 5,
    };
    // Keeps only the current user, as a compaction on the Turn's first request does.
    const compactionHook = vi.fn((hookInput: PiBeforeLlmCallHookInput) => {
      const kept = hookInput.canonicalMessages.at(-1)!;
      return {
        type: 'replaceMessages' as const,
        messages: [summary, kept],
        metadata: {
          replacementId: 'first-request-compaction',
          strategyVersion: 'test',
          summary: summary.summary,
          firstKeptIndex: hookInput.canonicalMessages.length - 1,
          compactedMessages: hookInput.canonicalMessages.slice(0, -1),
          keptMessages: [kept],
        },
      };
    });
    const { providerMessages, executorOptions } = recordingProviderOptions();
    const base = executionInput();
    const earlier = [{ role: 'user' as const, content: 'earlier request', timestamp: 1 }];
    const input = executionInput({
      assembly: { ...base.assembly, tools },
      history: { revision: 'r-earlier', messages: earlier },
      runnerHistory: { revision: 'r-earlier', messages: earlier },
    });

    const identity = {
      role: 'custom' as const,
      customType: 'session_identity_reminder',
      content: '<system-reminder>sessionId: session-1</system-reminder>',
      display: false as const,
      timestamp: 6,
    };
    await expect(
      new LocalRuntimeTurnExecutor({
        ...executorOptions,
        resolveBeforeLlmCallHooks: async () => [compactionHook],
        // Like the session identity reminder: placed before the current user
        // on the first request, registered after the Turn's reminders.
        afterCompactionBeforeLlmCallHooks: [
          (hookInput) => ({
            type: 'appendMessage' as const,
            reason: 'session_identity_reminder',
            message: identity,
            ...(hookInput.phase === 'initial' ? { placement: 'before-current-user' as const } : {}),
          }),
        ],
      }).execute(input),
    ).resolves.toEqual({ status: 'completed' });

    expect(compactionHook).toHaveBeenCalledOnce();
    expect(providerMessages).toHaveLength(1);
    const request = providerMessages[0]!;
    expect(request[0]).toContain('Earlier work was summarized.');
    expect(request[1]).toContain('<deferred-tool-catalog>');
    expect(request.filter((message) => message.includes('<deferred-tool-catalog>'))).toHaveLength(
      1,
    );
    const currentUsers = request.filter((message) => message.includes('hello'));
    expect(currentUsers).toHaveLength(1);
    expect(request.at(-1)).toBe(currentUsers[0]);
    expect(request.at(-2)).toContain(identity.content);
    expect(request).toHaveLength(4);
    const history = vi
      .mocked(input.onHistoryChanged)
      .mock.calls.flatMap(([change]) => change.messages);
    expect(JSON.stringify(history)).not.toContain('<deferred-tool-catalog>');
  });
});

describe('LocalRuntimeTurnExecutor beforeLlmCall and reconcile', () => {
  it('runs PostCompact and compact SessionStart after an automatic replacement commits', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    let mode: 'context' | 'aborted' | 'failure' = 'context';
    const runEvent = vi
      .spyOn(localPluginHookCoordinator, 'runEvent')
      .mockImplementation(async (_handlers, event) => {
        if (mode === 'failure') throw new Error('hook runtime unavailable');
        if (event.event === 'SessionStart' && mode === 'aborted') {
          return {
            decision: { decision: 'allow' },
            diagnostics: [
              {
                code: 'HOOK_ABORTED',
                event: 'SessionStart',
                pluginName: 'compact-plugin',
                sourcePath: 'hooks/hooks.json',
              },
            ],
          } as never;
        }
        return {
          decision: {
            decision: 'allow',
            ...(event.event === 'SessionStart'
              ? { additionalContext: 'context after compaction' }
              : {}),
          },
          diagnostics: [],
        };
      });
    const complete = vi.spyOn(localPluginHookCoordinator, 'completeAutomaticCompaction');
    const markCompacted = vi.spyOn(localPluginHookCoordinator, 'markCompacted');
    const contextCompactionHook = vi.fn(async () => ({
      type: 'replaceMessages' as const,
      messages: [],
      metadata: { compactionAttemptId: 'attempt-1' },
    })) as never;
    const executorOptions = options(async (runInput) => {
      captured = runInput;
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const input = executionInput({
      contextCompactionHook,
      pluginHooks: [
        {
          kind: 'command',
          sourceFormat: 'MINIMAX',
          pluginName: 'compact-plugin',
          pluginRoot: '/tmp/compact-plugin',
          sourcePath: 'hooks/hooks.json',
          event: 'PostCompact',
          command: 'true',
          timeoutMs: 100,
          declarationOrder: 0,
        },
      ],
    });

    await new LocalRuntimeTurnExecutor(executorOptions).execute(input);
    const wrappedCompaction = captured?.hooks?.beforeLlmCallHook?.[1];
    const decision = await wrappedCompaction?.({} as never);
    if (!decision || decision.type !== 'replaceMessages') {
      throw new Error('expected wrapped compaction replacement');
    }

    await expect(decision.afterCommit?.()).resolves.toEqual({
      role: 'custom',
      customType: 'plugin_hook_context',
      content: '<plugin-hook-context>\ncontext after compaction\n</plugin-hook-context>',
      display: false,
      timestamp: expect.any(Number),
    });
    mode = 'aborted';
    await expect(decision.afterCommit?.()).resolves.toBeUndefined();
    mode = 'failure';
    await expect(decision.afterCommit?.()).resolves.toBeUndefined();

    expect(complete).toHaveBeenCalledTimes(3);
    expect(markCompacted).toHaveBeenCalledTimes(2);
    runEvent.mockRestore();
    complete.mockRestore();
    markCompacted.mockRestore();
  });

  it('retracts the rejected attempt before rearming its primary user identity', async () => {
    const recallOutputAttemptHistory = vi.fn(async () => undefined);
    const rearmPrimaryUserMessageIdAfterOutputRecall = vi.fn();
    const executorOptions = options(async (runInput) => {
      await runInput.recallOutputAttemptHistory?.(1);
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const input = executionInput({
      history: {
        revision: 'r1',
        messages: [{ role: 'user', content: 'history', timestamp: 1 }],
        identityVector: ['msg-user-v1-history'],
      },
      recallOutputAttemptHistory,
      rearmPrimaryUserMessageIdAfterOutputRecall,
    });

    await new LocalRuntimeTurnExecutor(executorOptions).execute(input);

    expect(recallOutputAttemptHistory).toHaveBeenCalledWith(1);
    expect(rearmPrimaryUserMessageIdAfterOutputRecall).toHaveBeenCalledOnce();
    expect(recallOutputAttemptHistory.mock.invocationCallOrder[0]).toBeLessThan(
      rearmPrimaryUserMessageIdAfterOutputRecall.mock.invocationCallOrder[0] ?? Number.NaN,
    );
  });

  it('does not rearm the primary identity when the durable attempt retraction fails', async () => {
    const retractionFailure = new Error('canonical retraction failed');
    const rearmPrimaryUserMessageIdAfterOutputRecall = vi.fn();
    const executorOptions = options(async (runInput) => {
      await runInput.recallOutputAttemptHistory?.(1);
    });

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(
        executionInput({
          history: {
            revision: 'r1',
            messages: [{ role: 'user', content: 'history', timestamp: 1 }],
            identityVector: ['msg-user-v1-history'],
          },
          recallOutputAttemptHistory: vi.fn(async () => Promise.reject(retractionFailure)),
          rearmPrimaryUserMessageIdAfterOutputRecall,
        }),
      ),
    ).rejects.toBe(retractionFailure);
    expect(rearmPrimaryUserMessageIdAfterOutputRecall).not.toHaveBeenCalled();
  });

  it('projects an intermediate output recall through the SessionSystem capability', async () => {
    const executorOptions = options(async (runInput) => {
      await runInput.onOutputRecall?.({
        attempt: 2,
        messageIds: ['assistant-live'],
      });
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });

    await new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput());

    expect(executorOptions.attemptRecall.recallAssistantAttempt).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      attempt: 2,
      messageIds: ['assistant-live'],
    });
  });

  it('forwards a single-reply recall for a gateway rejection to the SessionSystem capability', async () => {
    const executorOptions = options(async (runInput) => {
      await runInput.onOutputRecall?.({
        attempt: 1,
        messageIds: ['assistant-rejected'],
        messagesOnly: true,
      });
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });

    await new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput());

    expect(executorOptions.attemptRecall.recallAssistantAttempt).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      attempt: 1,
      messageIds: ['assistant-rejected'],
      messagesOnly: true,
    });
  });
});

describe('LocalRuntimeTurnExecutor beforeLlmCall compaction hooks', () => {
  it('wraps automatic compaction after every replacement or abort-capable normal hook', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const hostHook = vi.fn(async () => undefined);
    const compactionHook = vi.fn(async () => undefined);
    const afterCompactionHook = vi.fn(async () => undefined);
    const executorOptions = {
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      resolveBeforeLlmCallHooks: vi.fn(async () => [hostHook]),
      afterCompactionBeforeLlmCallHooks: [afterCompactionHook],
    };
    const input = executionInput({ contextCompactionHook: compactionHook });

    await new LocalRuntimeTurnExecutor(executorOptions).execute(input);

    const runtimeHook = input.assembly.hooks.beforeLlmCallHook?.[0];
    expect(captured?.hooks?.beforeLlmCallHook).toEqual([
      runtimeHook,
      hostHook,
      expect.any(Function),
      // Tool Search context, iteration phase.
      expect.any(Function),
      // Skill catalog window context, right after Tool Search's iteration hook.
      expect.any(Function),
      expect.any(Function),
      afterCompactionHook,
      // Tool Search context, initial phase.
      expect.any(Function),
    ]);
    expect(captured?.hooks?.beforeLlmCallHook?.[2]).not.toBe(compactionHook);
    expect(executorOptions.resolveBeforeLlmCallHooks).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an ordinary Agent', false, true],
    ['an Agent that declares its own reminders', true, false],
  ])('attaches the generic execution reminders for %s', async (_label, suppressed, attached) => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const genericHook = vi.fn(async () => undefined);
    const afterCompactionHook = vi.fn(async () => undefined);
    const suppressExecutionReminders = vi.fn(() => suppressed);
    const input = executionInput();
    await new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      afterCompactionBeforeLlmCallHooks: [afterCompactionHook],
      genericExecutionReminderHooks: [genericHook],
      suppressExecutionReminders,
    }).execute(input);

    // The decision reads the Turn's frozen Agent config, not the session's Agent name.
    expect(suppressExecutionReminders).toHaveBeenCalledWith(
      input.session,
      input.preparation.agentConfig,
    );
    expect(captured?.hooks?.beforeLlmCallHook).toContain(afterCompactionHook);
    expect(captured?.hooks?.beforeLlmCallHook?.includes(genericHook)).toBe(attached);
  });

  it('maps the resolved request body cap into the runner LLM contract', async () => {
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const base = executionInput();
    const input = executionInput({
      preparation: {
        ...base.preparation,
        llm: { ...base.preparation.llm, maxRequestBodyBytes: 12_345 },
      },
    });
    const executorOptions = options(async (runInput) => {
      captured = runInput;
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });

    await new LocalRuntimeTurnExecutor(executorOptions).execute(input);

    expect(captured?.llm.maxSerializedInputBytes).toBe(12_345);
  });

  it.each(['openai-completions', 'anthropic-messages'] as const)(
    'records a secret-free %s envelope at the final prepared boundary',
    async (api) => {
      const base = executionInput();
      const input = executionInput({
        preparation: {
          ...base.preparation,
          llm: {
            ...base.preparation.llm,
            model: { ...base.preparation.llm.model, api },
          },
        },
      });
      const writeCurrent = vi.fn<WriteCurrentReport>(async () => undefined);
      const reportingRuntime = await createAgentRuntime({
        base: [sessionReportEvidenceExtension(writeCurrent)],
      });
      const reportingAssembly = await reportingRuntime.assembleTurn(input.assemblyContext);
      const reportedInput = {
        ...input,
        assembly: {
          ...input.assembly,
          hooks: { ...input.assembly.hooks, ...reportingAssembly.hooks },
        },
      };
      const executorOptions = {
        ...options(async (runInput) => {
          const capture = runInput.hooks?.onLlmCallPreparedHook?.at(-1);
          if (!capture) throw new Error('LLM call evidence hook missing');
          await capture({
            sessionId: runInput.sessionId,
            turnId: runInput.turnId,
            phase: 'initial',
            scope: 'agent',
            messages: [],
            model: runInput.llm.model,
            maxTokens: 1_024,
            hostMaxOutputTokens: 512,
            maxSerializedInputBytes: 2_048,
            cacheRetention: 'short',
            systemPrompt: runInput.systemPrompt ?? '',
            tools: [{ name: 'read', description: 'read files', parameters: { type: 'object' } }],
            thinkingLevel: 'medium',
          });
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
        outputTokenCap: { resolveOutputTokenCap: () => 512 },
      };

      await new LocalRuntimeTurnExecutor(executorOptions).execute(reportedInput);

      expect(writeCurrent).toHaveBeenCalledWith({
        sessionId: 'session-1',
        turnId: 'turn-1',
        envelope: expect.objectContaining({
          schemaVersion: 1,
          systemPrompt: expect.any(String),
          model: 'model',
          provider: 'provider',
          api,
          thinkingLevel: 'medium',
          maxTokens: 1_024,
          hostMaxOutputTokens: 512,
          maxSerializedInputBytes: 2_048,
          cacheRetention: 'short',
        }),
      });
      const serialized = JSON.stringify(writeCurrent.mock.calls[0]?.[0]);
      expect(serialized).not.toContain('private-api-key');
      expect(serialized).not.toContain('private-token');
      expect(serialized).not.toContain('apiKey');
      expect(serialized).not.toContain('headers');
    },
  );

  it.each([
    [
      { kind: 'output-recall' as const, variant: 'network' as const },
      { kind: 'output-recall' as const, variant: 'network' as const },
    ],
    [
      { kind: 'network-reconcile' as const, approvedContent: 'partial' },
      { kind: 'network-reconcile' as const, approvedContent: 'partial' },
    ],
    [
      {
        kind: 'output-recall' as const,
        variant: 'network' as const,
        slowNetworkRead: true as const,
      },
      {
        kind: 'output-recall' as const,
        variant: 'network' as const,
        slowNetworkRead: true as const,
      },
    ],
    [
      { kind: 'network-reconcile' as const, slowNetworkRead: true as const },
      { kind: 'network-reconcile' as const, approvedContent: '', slowNetworkRead: true as const },
    ],
    [
      { kind: 'abort-reconcile' as const },
      { kind: 'abort-reconcile' as const, approvedContent: '' },
    ],
    [{ kind: 'reply-reconcile' as const }, { kind: 'reply-reconcile' as const }],
  ])('maps a runner reconcile signal %o onto the terminal outcome', async (signal, expected) => {
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        return { reconcile: signal };
      }),
    );

    await expect(runner.execute(executionInput())).resolves.toEqual({
      status: 'completed',
      historyReconcile: expected,
    });
  });

  it('omits historyReconcile when the runner returns no reconcile signal', async () => {
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        return {};
      }),
    );

    await expect(runner.execute(executionInput())).resolves.toEqual({ status: 'completed' });
  });
});

describe('LocalRuntimeTurnExecutor request-only assignment reminders', () => {
  it('keeps snapshot and agreement out of history/userMessage and projects them after the last user only for the request', async () => {
    const content = '<system-reminder>\n<mcode-state>current</mcode-state>\n</system-reminder>';
    const executorOptions = options(async (runInput) => {
      expect(runInput.userMessage.text).not.toContain('<mcode-state>');
      expect(JSON.stringify(runInput.history)).not.toContain('<mcode-state>');
      const messages = [
        { role: 'user', content: runInput.userMessage.text ?? '', timestamp: 1 },
      ] as PiBeforeLlmCallHookInput['messages'];
      let projected = false;
      for (const hook of runInput.hooks?.beforeLlmCallHook ?? []) {
        const decision = await hook({
          sessionId: runInput.sessionId,
          turnId: runInput.turnId,
          phase: 'initial',
          messages,
          canonicalMessages: messages,
          model: runInput.llm.model,
          thinkingLevel: 'off',
          tools: [],
        });
        if (
          decision?.type === 'replaceRequestMessages' &&
          JSON.stringify(decision.messages).includes('<mcode-state>')
        )
          projected = true;
      }
      expect(projected).toBe(true);
      expect(JSON.stringify(messages)).not.toContain('<mcode-state>');
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const input = executionInput({
      assembly: {
        ...assembly(),
        reminders: [
          { providerName: 'assignment-snapshot', reminder: { content, requestOnly: true } },
        ],
      },
    });
    await expect(new LocalRuntimeTurnExecutor(executorOptions).execute(input)).resolves.toEqual({
      status: 'completed',
    });
  });
});

describe('LocalRuntimeTurnExecutor failure handling', () => {
  it('maps failed terminal details to a typed Host failure root', async () => {
    const runner = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.FAILED));
      }),
    );

    const outcome = await runner.execute(executionInput());

    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') {
      expect(outcome.error).toBeInstanceOf(LocalRuntimeTerminalError);
      expect(outcome.error).toMatchObject({ eventId: `terminal-${RuntimeEventStatus.FAILED}` });
    }
  });

  it('propagates runtime and tool/permission failures unchanged', async () => {
    const runError = new Error('runner rejected');
    const runner = new LocalRuntimeTurnExecutor(
      options(async () => {
        throw runError;
      }),
    );
    await expect(runner.execute(executionInput())).rejects.toBe(runError);

    const permissionError = new Error('permission context unavailable');
    const permissionOptions = options(async () => undefined);
    vi.mocked(permissionOptions.executionPreparation.prepare).mockRejectedValue(permissionError);
    await expect(
      new LocalRuntimeTurnExecutor(permissionOptions).execute(executionInput()),
    ).rejects.toBe(permissionError);
  });

  it('fails closed before runtime when the tool owner omits its permission guard', async () => {
    const runTurn = vi.fn(async () => undefined);
    const executorOptions = options(runTurn);
    vi.mocked(executorOptions.executionPreparation.prepare).mockResolvedValue({
      userMessage: {},
      caller: 'chat',
      reminderBlocks: [],
      loadBackgroundReminder: vi.fn(async () => ({
        tasks: [],
        undeliveredTotal: 0,
        terminalTotal: 0,
      })),
      confirmBackgroundTaskReads: vi.fn(async () => undefined),
      toolResolution: {
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'session-1',
          turnId: 'turn-1',
          permissionScope: 'workspace',
        },
      },
    } as never);

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput()),
    ).rejects.toThrow('Resolved host tool and permission context is invalid.');
    expect(runTurn).not.toHaveBeenCalled();
  });

  it('rejects a raw reminder body before invoking the runtime', async () => {
    const runTurn = vi.fn(async () => undefined);
    const runner = new LocalRuntimeTurnExecutor(options(runTurn));
    const input = executionInput({
      assembly: {
        ...assembly(),
        reminders: [
          {
            providerName: 'raw-provider',
            reminder: { content: 'raw reminder body', priority: 10 },
          },
        ],
      },
    });

    await expect(runner.execute(input)).rejects.toThrow(
      "AgentRuntime reminder provider 'raw-provider' must emit one non-empty complete <system-reminder> block.",
    );
    expect(runTurn).not.toHaveBeenCalled();
  });

  it('rejects an empty reminder block before invoking the runtime', async () => {
    const runTurn = vi.fn(async () => undefined);
    const runner = new LocalRuntimeTurnExecutor(options(runTurn));
    const input = executionInput({
      assembly: {
        ...assembly(),
        reminders: [
          {
            providerName: 'empty-provider',
            reminder: { content: '   ', priority: 10 },
          },
        ],
      },
    });

    await expect(runner.execute(input)).rejects.toThrow(
      "AgentRuntime reminder provider 'empty-provider' must emit one non-empty complete <system-reminder> block.",
    );
    expect(runTurn).not.toHaveBeenCalled();
  });

  it('fails closed for missing, duplicate, and unsupported terminal events', async () => {
    const missing = new LocalRuntimeTurnExecutor(options(async () => undefined));
    await expect(missing.execute(executionInput())).rejects.toMatchObject({
      name: 'LocalRuntimeTerminalIdentityError',
      reason: 'missing',
    });

    const duplicate = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    );
    await expect(duplicate.execute(executionInput())).rejects.toMatchObject({
      name: AgentTerminalConfirmationError.name,
      reason: 'conflict',
    });

    const unsupported = new LocalRuntimeTurnExecutor(
      options(async (runInput) => {
        await runInput.eventWriter.pushRuntime({
          ...terminalEvent(RuntimeEventStatus.COMPLETED),
          payload: { status: RuntimeEventStatus.IDLE },
        });
      }),
    );
    await expect(unsupported.execute(executionInput())).rejects.toBeInstanceOf(
      LocalRuntimeTerminalIdentityError,
    );
  });
});

describe('LocalRuntimeTurnExecutor committed facts', () => {
  it('commits file-change evidence together with history reconciliation', async () => {
    const executorOptions = options(async (runInput) => {
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      return { reconcile: { kind: 'network-reconcile', approvedContent: 'visible partial' } };
    });
    vi.mocked(executorOptions.fileChanges.finalize).mockResolvedValue({
      fileChange: 'change_observed',
      changedFiles: ['src/result.ts'],
      observationNotes: [],
    });

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput()),
    ).resolves.toEqual({
      status: 'completed',
      historyReconcile: { kind: 'network-reconcile', approvedContent: 'visible partial' },
      committedFacts: {
        fileChangeObservation: {
          fileChange: 'change_observed',
          changedFiles: ['src/result.ts'],
          observationNotes: [],
        },
      },
    });
  });

  it('does not invent committed facts when no file-change evidence exists', async () => {
    const executorOptions = options(async (runInput) => {
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      return undefined;
    });

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput()),
    ).resolves.toEqual({ status: 'completed' });
  });
});

describe('LocalRuntimeTurnExecutor lifecycle failure handling', () => {
  it('stages completed background read candidates after finalizing file changes', async () => {
    const order: string[] = [];
    const executorOptions = {
      ...options(async (runInput) => {
        order.push('runner');
        await runInput.hooks?.afterToolCallHook?.[0]?.(
          {
            toolCall: { id: 'task-output-1', name: 'task_output', type: 'toolCall' },
            args: { task_id: 'task-1' },
            result: {
              content: [{ type: 'text', text: 'done' }],
              details: { task_id: 'task-1', status: 'succeeded', truncated: false },
            },
            isError: false,
          } as never,
          runInput.signal,
        );
        await runInput.hooks?.onHistoryChangedHook?.[0]?.({
          sessionId: runInput.sessionId,
          turnId: runInput.turnId,
          reason: 'messageDelta',
          messages: [
            {
              role: 'toolResult',
              toolCallId: 'task-output-1',
              toolName: 'task_output',
              content: [{ type: 'text', text: 'done' }],
              isError: false,
              timestamp: 1,
            },
          ],
        });
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        return { outcome: { status: 'completed', messageId: 'assistant-1' } };
      }),
    };
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard: vi.fn(async () => undefined),
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );
    vi.mocked(executorOptions.fileChanges.begin).mockImplementation(async () => {
      order.push('file:begin');
    });
    vi.mocked(executorOptions.fileChanges.finalize).mockImplementation(async (input) => {
      order.push(`file:finalize:${input.assistantMessageId}`);
      return undefined;
    });

    const input = executionInput();
    await expect(new LocalRuntimeTurnExecutor(executorOptions).execute(input)).resolves.toEqual({
      status: 'completed',
      committedFacts: { backgroundTaskReadCandidates: ['task-1'] },
    });

    expect(order).toEqual(['file:begin', 'runner', 'file:finalize:assistant-1']);
    expect(input.onHistoryChanged).toHaveBeenCalledOnce();
    expect(executorOptions.fileChanges.markFailed).not.toHaveBeenCalled();
  });

  it('suppresses a due reminder during the tool loop after a successful task_output read', async () => {
    const loadBackgroundReminder = vi.fn(async () => ({
      tasks: [{ taskId: 'task-1', status: 'succeeded' as const, endedAtMs: 10 }],
      undeliveredTotal: 1,
      terminalTotal: 1,
    }));
    const executorOptions = options(async (runInput) => {
      await runInput.hooks?.afterToolCallHook?.[0]?.(
        {
          toolCall: { id: 'task-output-1', name: 'task_output', type: 'toolCall' },
          args: { task_id: 'task-1' },
          result: {
            content: [{ type: 'text', text: 'done' }],
            details: { task_id: 'task-1', status: 'succeeded', truncated: false },
          },
          isError: false,
        } as never,
        runInput.signal,
      );
      await runInput.hooks?.onHistoryChangedHook?.[0]?.({
        sessionId: runInput.sessionId,
        turnId: runInput.turnId,
        reason: 'messageDelta',
        messages: [
          {
            role: 'toolResult',
            toolCallId: 'task-output-1',
            toolName: 'task_output',
            content: [{ type: 'text', text: 'done' }],
            isError: false,
            timestamp: 1,
          },
        ],
      });
      const messages = Array.from({ length: 15 }, (_, index) => ({
        role: 'assistant' as const,
        content: [],
        timestamp: index + 1,
      })) as never[];
      await expect(
        Promise.resolve(
          runInput.hooks?.beforeLlmCallHook?.at(-1)?.({
            sessionId: runInput.sessionId,
            turnId: runInput.turnId,
            phase: 'iteration',
            messages,
            canonicalMessages: messages,
            model: runInput.llm.model,
            thinkingLevel: 'off',
            tools: [],
          }),
        ),
      ).resolves.toBeUndefined();
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder,
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard: vi.fn(async () => undefined),
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput()),
    ).resolves.toEqual({
      status: 'completed',
      committedFacts: { backgroundTaskReadCandidates: ['task-1'] },
    });
    expect(loadBackgroundReminder).toHaveBeenCalledOnce();
  });
});

describe('LocalRuntimeTurnExecutor background task_output context delivery', () => {
  it('never marks a running or uncommitted task_output read as delivered, and reconciles same-turn background steering notices', async () => {
    const ackSteering = vi.fn();
    const restoreSteering = vi.fn();
    const onSteeringConsumed = vi.fn();
    const noticeSingle: AgentHostSteeringMessage = {
      producerId: 'background-task-delivery',
      idempotencyKey: 'bg_done',
      message: {
        text: '<background-task-finished>bg_done</background-task-finished>',
        origin: {
          kind: 'background-task-terminal',
          taskIds: ['bg_done'],
          observedTerminalCount: 1,
        },
      },
      genuineUserQueryText: '',
      provenance: { source: 'background-task', routingFingerprint: 'bg:done' },
    };
    const noticeMerged: AgentHostSteeringMessage = {
      producerId: 'background-task-delivery',
      idempotencyKey: 'background-task-batch:merged',
      message: {
        text: '<background-task-finished>bg_batch + bg_unread</background-task-finished>',
        origin: {
          kind: 'background-task-terminal',
          taskIds: ['bg_batch', 'bg_unread'],
          observedTerminalCount: 2,
        },
      },
      genuineUserQueryText: '',
      provenance: { source: 'background-task', routingFingerprint: 'bg:merged' },
    };
    const drainSteering = vi
      .fn<() => readonly AgentHostSteeringMessage[]>()
      .mockReturnValueOnce([noticeSingle, noticeMerged])
      .mockReturnValue([]);

    let polledMessages: unknown[] = [];
    const executorOptions = {
      ...options(async (runInput) => {
        // 1. Running incremental read: even when committed to history, must NEVER become delivered.
        await runInput.hooks?.afterToolCallHook?.[0]?.(
          {
            toolCall: { id: 'call-running', name: 'task_output', type: 'toolCall' },
            args: { task_id: 'bg_running' },
            result: {
              content: [{ type: 'text', text: 'part 1' }],
              details: { task_id: 'bg_running', status: 'running', truncated: false },
            },
            isError: false,
          } as never,
          runInput.signal,
        );
        // 2. Terminal EOF single-task read: committed -> delivered.
        await runInput.hooks?.afterToolCallHook?.[0]?.(
          {
            toolCall: { id: 'call-done', name: 'task_output', type: 'toolCall' },
            args: { task_id: 'bg_done' },
            result: {
              content: [{ type: 'text', text: 'final output' }],
              details: { task_id: 'bg_done', status: 'succeeded', truncated: false },
            },
            isError: false,
          } as never,
          runInput.signal,
        );
        // 3. Batch task_ids terminal read: committed -> notified only (suppresses steering, not delivered).
        await runInput.hooks?.afterToolCallHook?.[0]?.(
          {
            toolCall: { id: 'call-batch', name: 'task_output', type: 'toolCall' },
            args: { task_ids: ['bg_batch'] },
            result: {
              content: [{ type: 'text', text: 'batch summary' }],
              details: { tasks: [{ task_id: 'bg_batch', status: 'succeeded', output_bytes: 10 }] },
            },
            isError: false,
          } as never,
          runInput.signal,
        );
        // 4. Uncommitted terminal read (onHistoryChanged never receives call-uncommitted): ignored.
        await runInput.hooks?.afterToolCallHook?.[0]?.(
          {
            toolCall: { id: 'call-uncommitted', name: 'task_output', type: 'toolCall' },
            args: { task_id: 'bg_uncommitted' },
            result: {
              content: [{ type: 'text', text: 'never persisted' }],
              details: { task_id: 'bg_uncommitted', status: 'succeeded', truncated: false },
            },
            isError: false,
          } as never,
          runInput.signal,
        );

        await runInput.hooks?.onHistoryChangedHook?.[0]?.({
          sessionId: runInput.sessionId,
          turnId: runInput.turnId,
          reason: 'messageDelta',
          messages: [
            {
              role: 'toolResult',
              toolCallId: 'call-running',
              toolName: 'task_output',
              content: [{ type: 'text', text: 'part 1' }],
              isError: false,
              timestamp: 1,
            },
            {
              role: 'toolResult',
              toolCallId: 'call-done',
              toolName: 'task_output',
              content: [{ type: 'text', text: 'final output' }],
              isError: false,
              timestamp: 2,
            },
            {
              role: 'toolResult',
              toolCallId: 'call-batch',
              toolName: 'task_output',
              content: [{ type: 'text', text: 'batch summary' }],
              isError: false,
              timestamp: 3,
            },
          ],
        });

        polledMessages = [...((await runInput.getSteeringMessages?.()) ?? [])];
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      onSteeringConsumed,
      reconcileSteering: ({
        message,
        seenTaskIds,
      }: {
        readonly message: AgentHostSteeringMessage;
        readonly seenTaskIds: ReadonlySet<string>;
      }) => {
        const origin = message.message.origin as
          | { readonly taskIds?: readonly string[] }
          | undefined;
        const ids = origin?.taskIds ?? [];
        const rest = ids.filter((id) => !seenTaskIds.has(id));
        if (rest.length === 0) return undefined;
        if (rest.length === ids.length) return message;
        return {
          ...message,
          message: {
            ...message.message,
            text: `<background-task-finished>${rest.join(',')}</background-task-finished>`,
            origin: {
              kind: 'background-task-terminal' as const,
              taskIds: rest,
              observedTerminalCount: 2,
            },
          },
        };
      },
    };
    vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
      async ({ execution }) => ({
        userMessage: {},
        caller: 'chat',
        reminderBlocks: [],
        loadBackgroundReminder: vi.fn(async () => ({
          tasks: [],
          undeliveredTotal: 0,
          terminalTotal: 0,
        })),
        toolResolution: {
          disableBuiltinToolFallback: true,
          permissionGuard: vi.fn(async () => undefined),
          context: {
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            permissionScope: 'workspace',
          },
        },
      }),
    );

    const base = executionInput();
    const outcome = await new LocalRuntimeTurnExecutor(executorOptions).execute(
      executionInput({
        control: { ...base.control, drainSteering, ackSteering, restoreSteering },
      }),
    );

    // Only bg_done (committed terminal EOF single-task read) becomes a delivered candidate.
    expect(outcome).toEqual({
      status: 'completed',
      committedFacts: { backgroundTaskReadCandidates: ['bg_done'] },
    });
    // noticeSingle (bg_done) was dropped and acked immediately; noticeMerged was trimmed to bg_unread only.
    expect(ackSteering).toHaveBeenNthCalledWith(1, [noticeSingle]);
    expect(ackSteering).toHaveBeenNthCalledWith(2, [
      expect.objectContaining({ idempotencyKey: 'background-task-batch:merged' }),
    ]);
    expect(restoreSteering).not.toHaveBeenCalled();
    expect(onSteeringConsumed).toHaveBeenCalledTimes(1);
    expect(polledMessages).toEqual([
      expect.objectContaining({
        role: 'user',
        content: [
          { type: 'text', text: '<background-task-finished>bg_unread</background-task-finished>' },
        ],
      }),
    ]);
  });
});

describe('LocalRuntimeTurnExecutor background task_output retraction reset', () => {
  it('clears task-read dedupe facts when LocalAgentTurnRunner retracts a native attempt for output regeneration', async () => {
    const noticeAfterRecall: AgentHostSteeringMessage = {
      producerId: 'background-task-delivery',
      idempotencyKey: 'bg_retracted',
      message: {
        text: '<background-task-finished>bg_retracted</background-task-finished>',
        origin: {
          kind: 'background-task-terminal',
          taskIds: ['bg_retracted'],
          observedTerminalCount: 1,
        },
      },
      genuineUserQueryText: '',
      provenance: { source: 'background-task', routingFingerprint: 'bg:retracted' },
    };

    const taskOutputTool = defineRuntimeTool({
      name: 'task_output',
      source: 'builtin',
      description: 'Read background task output.',
      schema: Type.Object({ task_id: Type.String() }),
      execute: async () => ({
        tool_name: 'task_output',
        text: '<task_output status="succeeded">\nfinal output\n</task_output>',
        content: [{ type: 'text' as const, text: '<task_output status="succeeded">\nfinal output\n</task_output>' }],
        details: { task_id: 'bg_retracted', status: 'succeeded', truncated: false },
      }),
    });
    const noopTool = defineRuntimeTool({
      name: 'noop',
      source: 'builtin',
      description: 'No-op probe.',
      schema: Type.Object({}),
      execute: async () => ({
        tool_name: 'noop',
        text: 'ok',
        content: [{ type: 'text' as const, text: 'ok' }],
      }),
    });

    let llmStep = 0;
    let noticeQueuedForAttempt2 = false;
    let finalRequestJson = '';
    let hasSuccessfulTaskOutputRead: (() => boolean) | undefined;
    let hasReadAfterFirstToolCall: boolean | undefined;
    const streamFn = (async (model: typeof PTC_COMPACTION_MODEL, context: { readonly messages: readonly unknown[] }) => {
      llmStep += 1;
      if (llmStep === 1) {
        return ptcReply(
          model,
          [{ type: 'toolCall', id: 'call-retracted', name: 'task_output', arguments: { task_id: 'bg_retracted' } }],
          'toolUse',
        );
      }
      if (llmStep === 2) {
        hasReadAfterFirstToolCall = hasSuccessfulTaskOutputRead?.();
        return ptcReply(model, [{ type: 'text', text: 'unsafe draft' }], 'stop');
      }
      if (llmStep === 3) {
        noticeQueuedForAttempt2 = true;
        return ptcReply(model, [{ type: 'toolCall', id: 'call-noop', name: 'noop', arguments: {} }], 'toolUse');
      }
      finalRequestJson = JSON.stringify(context.messages);
      return ptcReply(model, [{ type: 'text', text: 'safe regenerated summary' }], 'stop');
    }) as never;

    const recallOutputAttemptHistory = vi.fn(async () => undefined);
    const rearmPrimaryUserMessageIdAfterOutputRecall = vi.fn();
    let drained = false;
    const drainSteering = vi.fn(() => {
      if (!noticeQueuedForAttempt2 || drained) return [];
      drained = true;
      return [noticeAfterRecall];
    });
    const ackSteering = vi.fn();
    const restoreSteering = vi.fn();
    const onSteeringConsumed = vi.fn();
    const defaults = options(async () => undefined);
    const base = executionInput();
    const outcome = await new LocalRuntimeTurnExecutor({
      ...defaults,
      backgroundCadenceReminder: {
        prepare: async (reminderInput) => {
          hasSuccessfulTaskOutputRead = reminderInput.hasSuccessfulTaskOutputRead;
          return defaults.backgroundCadenceReminder!.prepare(reminderInput);
        },
      },
      runtime: new LocalAgentTurnRunner({
        outputSafetyMaxRegenerations: 1,
        outputSafetyRetryDelay: async () => undefined,
        reviewContent: vi.fn(async (text) =>
          String(text).includes('unsafe draft')
            ? { pass: false as const, errorKind: 'rejected' as const }
            : { pass: true as const },
        ),
      }) as never,
      onSteeringConsumed,
      reconcileSteering: ({ message, seenTaskIds }) => {
        const origin = message.message.origin as { readonly taskIds?: readonly string[] } | undefined;
        return (origin?.taskIds ?? []).every((id) => seenTaskIds.has(id)) ? undefined : message;
      },
      executionPreparation: {
        prepare: vi.fn(async ({ execution }) => ({
          userMessage: { text: 'Summarize task' },
          caller: 'chat' as const,
          reminderBlocks: [],
          loadBackgroundReminder: vi.fn(async () => ({
            tasks: [],
            undeliveredTotal: 0,
            terminalTotal: 0,
          })),
          prepareSteering: vi.fn(async ({ message, genuineUserQueryText }) => ({
            userMessage: { text: message.text },
            genuineUserQueryText,
          })),
          toolResolution: {
            disableBuiltinToolFallback: true,
            permissionGuard: vi.fn(async () => undefined),
            context: {
              sessionId: execution.lease.sessionId,
              turnId: execution.lease.turnId,
              permissionScope: 'workspace',
            },
          },
        })),
      } as never,
    }).execute(
      executionInput({
        request: { ...base.request, input: { text: 'Summarize task' }, requiresInputReview: false },
        preparation: {
          ...base.preparation,
          llm: {
            ...base.preparation.llm,
            managedProvider: true,
            model: PTC_COMPACTION_MODEL,
            streamFn,
          },
        } as never,
        assembly: { ...assembly(), tools: [taskOutputTool, noopTool] as never },
        recallOutputAttemptHistory,
        rearmPrimaryUserMessageIdAfterOutputRecall,
        control: { ...base.control, drainSteering, ackSteering, restoreSteering },
      }),
    );

    expect(hasReadAfterFirstToolCall).toBe(true);
    expect(recallOutputAttemptHistory).toHaveBeenCalledWith(1);
    expect(rearmPrimaryUserMessageIdAfterOutputRecall).toHaveBeenCalledTimes(1);
    expect(hasSuccessfulTaskOutputRead?.()).toBe(false);
    expect(outcome).toEqual({ status: 'completed' });
    expect(onSteeringConsumed).toHaveBeenCalledTimes(1);
    expect(finalRequestJson).toContain('<background-task-finished>bg_retracted</background-task-finished>');
  });
});

describe('LocalRuntimeTurnExecutor abnormal lifecycle failure handling', () => {
  it.each([RuntimeEventStatus.ABORTED, RuntimeEventStatus.FAILED])(
    'does not settle a successful task_output read when the Turn ends as %s',
    async (terminalStatus) => {
      const executorOptions = options(async (runInput) => {
        await runInput.hooks?.afterToolCallHook?.[0]?.(
          {
            toolCall: { id: 'task-output-1', name: 'task_output', type: 'toolCall' },
            args: { task_id: 'task-1' },
            result: { content: [{ type: 'text', text: 'done' }], details: {} },
            isError: false,
          } as never,
          runInput.signal,
        );
        await runInput.eventWriter.pushRuntime(terminalEvent(terminalStatus));
      });
      vi.mocked(executorOptions.executionPreparation.prepare).mockImplementation(
        async ({ execution }) => ({
          userMessage: {},
          caller: 'chat',
          reminderBlocks: [],
          loadBackgroundReminder: vi.fn(async () => ({
            tasks: [],
            undeliveredTotal: 0,
            terminalTotal: 0,
          })),
          toolResolution: {
            disableBuiltinToolFallback: true,
            permissionGuard: vi.fn(async () => undefined),
            context: {
              sessionId: execution.lease.sessionId,
              turnId: execution.lease.turnId,
              permissionScope: 'workspace',
            },
          },
        }),
      );
      const input = executionInput();

      const outcome = await new LocalRuntimeTurnExecutor(executorOptions).execute(input);

      expect(outcome.committedFacts?.backgroundTaskReadCandidates).toBeUndefined();
      expect(input.onHistoryChanged).not.toHaveBeenCalledWith(
        expect.objectContaining({
          operation: expect.objectContaining({
            id: 'background-task-read-settlement:turn-1',
          }),
        }),
      );
    },
  );

  it('finalizes file observations for a failed terminal before returning the outcome', async () => {
    const executorOptions = options(async (runInput) => {
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.FAILED));
    });
    const observation: AgentHostFileChangeObservation = {
      fileChange: 'no_observed_change',
      observationNotes: ['runtime_failed_without_observed_write'],
    };
    vi.mocked(executorOptions.fileChanges.finalize).mockResolvedValue(observation);

    const outcome = await new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput());

    expect(outcome).toEqual({
      status: 'failed',
      error: expect.anything(),
      committedFacts: {
        fileChangeObservation: {
          fileChange: 'no_observed_change',
          observationNotes: ['runtime_failed_without_observed_write'],
        },
      },
    });
    expect(executorOptions.fileChanges.finalize).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
    });
    expect(executorOptions.fileChanges.markFailed).not.toHaveBeenCalled();
  });

  it('finalizes file observations for an aborted terminal before returning the outcome', async () => {
    const executorOptions = options(async (runInput) => {
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.ABORTED));
    });
    vi.mocked(executorOptions.fileChanges.finalize).mockResolvedValue({
      fileChange: 'uncertain',
      observationNotes: ['aborted_before_capture_completed'],
    });

    await expect(
      new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput()),
    ).resolves.toEqual({
      status: 'aborted',
      reason: `terminal:${RuntimeEventStatus.ABORTED}`,
      committedFacts: {
        fileChangeObservation: {
          fileChange: 'uncertain',
          observationNotes: ['aborted_before_capture_completed'],
        },
      },
    });
    expect(executorOptions.fileChanges.markFailed).not.toHaveBeenCalled();
  });

  it('preserves finalize and mark-failed errors in owner-first order', async () => {
    const finalizeError = new Error('file finalize failed');
    const markError = new Error('file failure projection failed');
    const order: string[] = [];
    const executorOptions = options(async (runInput) => {
      order.push('runner');
      await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    vi.mocked(executorOptions.fileChanges.begin).mockImplementation(async () => {
      order.push('file:begin');
    });
    vi.mocked(executorOptions.fileChanges.finalize).mockImplementation(async () => {
      order.push('file:finalize');
      throw finalizeError;
    });
    vi.mocked(executorOptions.fileChanges.markFailed).mockImplementation(async () => {
      order.push('file:failed');
      throw markError;
    });

    const result = new LocalRuntimeTurnExecutor(executorOptions).execute(executionInput());

    await expect(result).rejects.toMatchObject({
      errors: [finalizeError, markError],
    });
    expect(order).toEqual(['file:begin', 'runner', 'file:finalize', 'file:failed']);
  });
});

describe('LocalRuntimeTurnExecutor host output token cap', () => {
  const VERIFIER_INTENT = {
    kind: 'goal-verifier',
    attributes: { runId: 'run-1', profile: 'goal-verifier-readonly' },
  } as const;

  function verifierExecutionInput(): LocalTurnExecutionInput {
    const base = executionInput();
    return executionInput({
      assemblyContext: { ...base.assemblyContext, turnIntent: VERIFIER_INTENT },
    });
  }

  async function capturedLlm(
    executorOptions: LocalRuntimeTurnExecutorOptions<AgentExecutionSnapshot, LocalToolContext>,
    input: LocalTurnExecutionInput,
  ): Promise<LLMModelConfig> {
    let captured: LLMModelConfig | undefined;
    const runner = new LocalRuntimeTurnExecutor({
      ...executorOptions,
      runtime: {
        runTurn: async (runInput) => {
          captured = runInput.llm as LLMModelConfig;
          await runInput.eventWriter.appendEvents([terminalEvent(RuntimeEventStatus.COMPLETED)]);
        },
      },
    });
    await expect(runner.execute(input)).resolves.toEqual({ status: 'completed' });
    if (!captured) throw new Error('runTurn was never reached');
    return captured;
  }

  /** Drives the real provider seam so the assertion is on the request, not on a field. */
  async function providerMaxTokens(
    llm: LLMModelConfig,
    callOptions?: { readonly maxTokens: number },
  ): Promise<number | undefined> {
    let observed: number | undefined;
    const composed = composeStreamFn({
      ...llm,
      streamFn: ((
        _model: unknown,
        _context: unknown,
        requestOptions?: { readonly maxTokens?: number },
      ) => {
        observed = requestOptions?.maxTokens;
        return {
          [Symbol.asyncIterator]: () => ({ next: async () => ({ value: undefined, done: true }) }),
          result: async () => undefined,
        } as never;
      }) as never,
    });
    await composed(llm.model as never, { messages: [] } as never, callOptions as never);
    return observed;
  }

  it('leaves an ordinary turn without a host ceiling', async () => {
    const llm = await capturedLlm(
      options(async () => undefined),
      executionInput(),
    );

    expect(llm).not.toHaveProperty('hostMaxOutputTokens');
    // Nothing is filled in: the request reaches the provider exactly as before,
    // which then applies the model's own cap.
    await expect(providerMaxTokens(llm)).resolves.toBeUndefined();
    await expect(providerMaxTokens(llm, { maxTokens: 500_000 })).resolves.toBe(500_000);
  });

  it('binds the resolved cap to the verifier child provider request', async () => {
    const llm = await capturedLlm(
      {
        ...options(async () => undefined),
        outputTokenCap: { resolveOutputTokenCap: () => 1_000 },
      },
      verifierExecutionInput(),
    );

    expect(llm.hostMaxOutputTokens).toBe(1_000);
    await expect(providerMaxTokens(llm)).resolves.toBe(1_000);
    // A later request of the same child cannot widen the settled attempt cap.
    await expect(providerMaxTokens(llm, { maxTokens: 500_000 })).resolves.toBe(1_000);
  });

  it('hands the resolver the turn intent it must key on', async () => {
    const resolveOutputTokenCap = vi.fn(() => 1_000);

    await capturedLlm(
      { ...options(async () => undefined), outputTokenCap: { resolveOutputTokenCap } },
      verifierExecutionInput(),
    );

    expect(resolveOutputTokenCap).toHaveBeenCalledWith({ turnIntent: VERIFIER_INTENT });
  });

  it('keeps the resolver live after assembly and refuses a released budget owner', async () => {
    let remaining: number | undefined = 1_000;
    const llm = await capturedLlm(
      {
        ...options(async () => undefined),
        outputTokenCap: { resolveOutputTokenCap: () => remaining },
      },
      verifierExecutionInput(),
    );
    await expect(providerMaxTokens(llm)).resolves.toBe(1_000);
    remaining = 200;
    await expect(providerMaxTokens(llm, { maxTokens: 500_000 })).resolves.toBe(200);
    remaining = undefined;
    await expect(providerMaxTokens(llm)).rejects.toThrow('host_output_budget_exhausted');
  });

  it('leaves a turn the resolver claims no budget for untouched', async () => {
    const llm = await capturedLlm(
      {
        ...options(async () => undefined),
        outputTokenCap: { resolveOutputTokenCap: () => undefined },
      },
      executionInput(),
    );

    expect(llm).not.toHaveProperty('hostMaxOutputTokens');
    await expect(providerMaxTokens(llm)).resolves.toBeUndefined();
  });
});

describe('child Bash continuation ownership', () => {
  it('keeps the child Turn open while awaiting Bash, then injects a notice at the same continuation boundary', async () => {
    const input = executionInput();
    const setBackgroundTaskWaiting = vi.fn();
    let release!: (value: string | undefined) => void;
    const completion = new Promise<string | undefined>((resolve) => {
      release = resolve;
    });
    const poll = vi.fn(async ({ wait }: { wait: boolean }) => (wait ? completion : undefined));
    const close = vi.fn(async () => undefined);
    const createChildBashLifecycle = vi.fn(() => ({ poll, close, hasPending: async () => true }));
    const started = vi.fn();
    const config = options(async (run) => {
      expect(await run.getSteeringMessages?.({ boundary: 'mid-turn' })).toEqual([]);
      started();
      const messages = await run.getSteeringMessages?.({ boundary: 'exit' });
      expect(JSON.stringify(messages)).toContain('bash finished');
      expect(run.turnId).toBe(input.lease.turnId);
      await run.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
    });
    const executor = new LocalRuntimeTurnExecutor({ ...config, createChildBashLifecycle });
    const pending = executor.execute({
      ...input,
      control: { ...input.control, setBackgroundTaskWaiting },
      session: {
        ...input.session,
        sessionKind: 'task',
        sessionType: 'branch',
        visibility: 'visible',
        parentSessionId: 'parent',
      },
    });
    await waitFor(() => expect(started).toHaveBeenCalled());
    expect(close).not.toHaveBeenCalled();
    expect(poll).toHaveBeenLastCalledWith(
      expect.objectContaining({ wait: true, onWaitingChanged: setBackgroundTaskWaiting }),
    );
    release('bash finished');
    await pending;
    expect(close).toHaveBeenCalledOnce();
    expect(createChildBashLifecycle).toHaveBeenCalledWith({
      session: expect.objectContaining({ sessionId: input.lease.sessionId, sessionKind: 'task' }),
      turnId: input.lease.turnId,
      signal: input.lease.signal,
    });
  });
  it('cleans up child Bash when runtime execution fails', async () => {
    const input = executionInput();
    const close = vi.fn(async () => undefined);
    const executor = new LocalRuntimeTurnExecutor({
      ...options(async () => {
        throw new Error('provider failed');
      }),
      createChildBashLifecycle: () => ({
        poll: async () => undefined,
        close,
        hasPending: async () => false,
      }),
    });
    await expect(
      executor.execute({
        ...input,
        session: { ...input.session, sessionKind: 'task', parentSessionId: 'parent' },
      }),
    ).rejects.toThrow('provider failed');
    expect(close).toHaveBeenCalledOnce();
  });
  it('does not wait or stop Bash belonging to an ordinary conversation', async () => {
    const createChildBashLifecycle = vi.fn();
    await new LocalRuntimeTurnExecutor({
      ...options(async (run) => {
        await run.getSteeringMessages?.({ boundary: 'exit' });
        await run.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      createChildBashLifecycle,
    }).execute(executionInput());
    expect(createChildBashLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({ sessionKind: 'conversation' }),
      }),
    );
  });
});

// Real chain: buildLocalTurnToolCatalog -> agent-runtime assembleTurn ->
// executor -> LocalAgentTurnRunner/Pi -> automatic compaction hook ->
// AutomaticContextCompactor. Only the Provider stream is scripted.
const PTC_COMPACTION_MODEL = { ...modelConfig().model, contextWindow: 100_000, maxTokens: 32_000 };
// 'filler ' estimates at one token. This model compacts above 71_250 input
// tokens with an 81_568 input limit, so 74_000 filler tokens push a request
// over the trigger while the checkpoint request still fits.
const PTC_FILLER = 'filler '.repeat(74_000);
const PTC_CHECKPOINT_TEXT = [
  '## Goal',
  'Continue the task.',
  '## Constraints & Preferences',
  '(none)',
  '## Completed Work',
  'Read files.',
  '## Current State',
  'Ready to continue.',
  '## Blockers',
  '(none)',
  '## Key Decisions',
  '(none)',
  '## Pending User Asks',
  'Continue.',
  '## Critical Context & Relevant Files',
  '(none)',
].join('\n\n');

function ptcChildTool(name: string): RuntimeTool {
  return defineRuntimeTool({
    name,
    description: `Execute ${name}`,
    schema: Type.Object({ path: Type.Optional(Type.String()) }),
    execute: async () => ({
      tool_name: name,
      text: `${name} ok`,
      content: [{ type: 'text' as const, text: `${name} ok` }],
    }),
  });
}

function ptcReply(
  model: { readonly api: string },
  content: readonly unknown[],
  stopReason: 'stop' | 'toolUse',
) {
  const final = {
    ...afterToolContext().assistantMessage,
    role: 'assistant' as const,
    api: model.api,
    content,
    stopReason,
  } as never;
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'done', reason: stopReason, message: final } as never);
  stream.end(final);
  return stream;
}

async function runPtcCompactionScenario(scenario: {
  readonly ptcEnabled: boolean;
  readonly history: readonly unknown[];
  /** Main (non-checkpoint) responses: true = filler text plus a direct `read` call. */
  readonly script: readonly boolean[];
  readonly backgroundTask?: boolean;
}) {
  const requests: { readonly checkpoint: boolean; readonly messages: unknown[] }[] = [];
  let mainIndex = 0;
  const streamFn = ((model: { readonly api: string }, context: never) => {
    const { systemPrompt, messages } = context as {
      readonly systemPrompt?: string;
      readonly messages: unknown[];
    };
    const checkpoint = systemPrompt === CHECKPOINT_SYSTEM_PROMPT;
    requests.push({ checkpoint, messages: structuredClone(messages) });
    if (checkpoint) return ptcReply(model, [{ type: 'text', text: PTC_CHECKPOINT_TEXT }], 'stop');
    const index = mainIndex++;
    return scenario.script[index]
      ? ptcReply(
          model,
          [
            { type: 'text', text: PTC_FILLER },
            // A hidden tool called directly, as in the eval; the runner rejects it.
            {
              type: 'toolCall',
              id: `direct-read-${index}`,
              name: 'read',
              arguments: { path: '/a' },
            },
          ],
          'toolUse',
        )
      : ptcReply(model, [{ type: 'text', text: 'done' }], 'stop');
  }) as never;
  const catalog = buildLocalTurnToolCatalog({
    sessionId: 'session-1',
    skillReceipts: new ManagedSkillReceipts(),
    sources: {
      nativeTools: [ptcChildTool('read'), ptcChildTool('bash')],
      mcpEntries: [],
      threadGoalTools: [],
      cuRuntimeAvailable: false,
    },
    llmModel: {
      provider: 'provider',
      id: 'model',
      contextWindow: PTC_COMPACTION_MODEL.contextWindow,
    },
    agentProfile: {
      trustedBuiltin: true,
      canonicalRole: 'mavis',
      surface: 'interactive',
      capabilityCeiling: {
        personaEnabled: true,
        features: { mavis: true, delegation: true, webSearch: true },
      },
    },
    ptcEnabled: scenario.ptcEnabled,
    env: {},
  });
  const base = executionInput();
  const turnAssembly = await (
    await createAgentRuntime({ base: [] })
  ).assembleTurn(base.assemblyContext, catalog);
  const compactor = new AutomaticContextCompactor(undefined, undefined, undefined, {});
  const compact = vi.spyOn(compactor, 'compactBeforeLlm');
  const contextCompactionHook = createAutomaticContextCompactionHook(
    {
      automatic: compactor,
      lifecycle: {
        completeCommittedHistory: vi.fn(async () => undefined),
        failCommittedHistory: vi.fn(async () => undefined),
      },
      observer: { observe: vi.fn(async () => undefined) },
    } as never,
    { sessionId: 'session-1', turnId: 'turn-1', turnSequence: 1 },
    'lease-1',
  );
  const input = executionInput({
    request: { ...base.request, input: { text: 'hello' }, requiresInputReview: false },
    preparation: {
      ...base.preparation,
      llm: { ...base.preparation.llm, model: PTC_COMPACTION_MODEL, streamFn },
    } as never,
    assembly: turnAssembly,
    history: { revision: 'r1', messages: scenario.history as never },
    contextCompactionHook,
  });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const anchor = new ContextUsageAnchorState();
  const defaults = options(async () => undefined);
  await expect(
    new LocalRuntimeTurnExecutor({
      ...defaults,
      runtime: new LocalAgentTurnRunner({
        reviewContent: vi.fn(async () => ({ pass: true as const })),
      }) as never,
      logger,
      canAppendExecutionBudgetReminder: (hookInput, marker) =>
        fitsReminderInFinalRequest(hookInput, marker, anchor),
      backgroundCadenceReminder: createBackgroundCadenceReminder(anchor),
      executionPreparation: {
        prepare: vi.fn(async ({ execution }) => ({
          userMessage: {},
          caller: 'chat' as const,
          reminderBlocks: [],
          loadBackgroundReminder: vi.fn(async () =>
            scenario.backgroundTask
              ? {
                  tasks: [{ taskId: 'task-1', status: 'succeeded' as const, endedAtMs: 100 }],
                  undeliveredTotal: 1,
                  terminalTotal: 1,
                }
              : { tasks: [], undeliveredTotal: 0, terminalTotal: 0 },
          ),
          confirmBackgroundTaskReads: vi.fn(async () => undefined),
          toolResolution: {
            disableBuiltinToolFallback: true,
            permissionGuard: vi.fn(async () => undefined),
            context: {
              sessionId: execution.lease.sessionId,
              turnId: execution.lease.turnId,
              permissionScope: 'workspace',
            },
          },
        })),
      },
    }).execute(input),
  ).resolves.toEqual({ status: 'completed' });
  const durable = vi
    .mocked(input.onHistoryChanged)
    .mock.calls.flatMap(([change]) => change.messages as unknown[]);
  return {
    reminder: readPtcTurnReminder(catalog.tools),
    main: requests.filter((request) => !request.checkpoint).map(({ messages }) => messages),
    checkpoints: requests.filter((request) => request.checkpoint).length,
    compactions: compact.mock.calls.length,
    durable,
    logger,
  };
}

const ptcCount = (messages: unknown, text: string) =>
  JSON.stringify(messages).split(text).length - 1;
const ptcTextOf = (message: unknown) => {
  const content = (message as { readonly content: unknown }).content;
  return typeof content === 'string'
    ? content
    : (content as readonly { readonly text?: string }[]).map((block) => block.text ?? '').join('');
};
const isStandalonePtcCopy = (reminder: string) => (message: unknown) =>
  (message as { readonly role?: string }).role === 'user' && ptcTextOf(message) === reminder;
const ptcRestoredLogs = (logger: { readonly info: ReturnType<typeof vi.fn> }) =>
  logger.info.mock.calls.filter(
    ([, message]) => message === 'ptc reminder restored after compaction',
  );
const PTC_SMALL_HISTORY = [{ role: 'user', content: 'earlier question', timestamp: 1 }];
const PTC_BIG_HISTORY = [
  { role: 'user', content: PTC_FILLER, timestamp: 1 },
  {
    ...afterToolContext().assistantMessage,
    content: [{ type: 'text', text: 'ok' }],
    stopReason: 'stop',
  },
];

describe('LocalRuntimeTurnExecutor PTC reminder across real automatic compaction', () => {
  it('restores exactly one copy right after the summary on every request after each compaction', async () => {
    const run = await runPtcCompactionScenario({
      ptcEnabled: true,
      history: PTC_SMALL_HISTORY,
      script: [true, true, false],
    });
    const reminder = run.reminder!;
    expect(reminder).toContain(
      'These tools are only callable inside run_code in this turn: read, bash.',
    );
    // Two real checkpoint compactions in the Turn's iteration phase.
    expect(run.compactions).toBe(2);
    expect(run.checkpoints).toBe(2);
    expect(run.main).toHaveLength(3);
    // Before compaction: only the copy in the user-message prefix.
    expect(ptcCount(run.main[0], reminder)).toBe(1);
    expect(run.main[0]!.filter(isStandalonePtcCopy(reminder))).toHaveLength(0);
    // After the first and the second compaction: summary, then the same text once.
    for (const request of [run.main[1]!, run.main[2]!]) {
      expect(ptcCount(request, reminder)).toBe(1);
      expect(request).toHaveLength(2);
      expect(ptcTextOf(request[0])).toContain(PTC_CHECKPOINT_TEXT.split('\n\n')[1]!);
      expect(isStandalonePtcCopy(reminder)(request[1])).toBe(true);
    }
    // Durable hidden marker: canonical history persists customType 'ptc_compaction_reminder'.
    expect(
      run.durable.filter(
        (message) =>
          (message as { readonly role?: string }).role === 'custom' &&
          Reflect.get(message as object, 'customType') === 'ptc_compaction_reminder' &&
          ptcTextOf(message) === reminder,
      ),
    ).toHaveLength(2);
    expect(ptcRestoredLogs(run.logger)).toEqual([
      [
        {
          session_id: 'session-1',
          turn_id: 'turn-1',
          phase: 'iteration',
          reason: 'compaction_summary_without_reminder',
        },
        'ptc reminder restored after compaction',
      ],
      [expect.objectContaining({ phase: 'iteration' }), 'ptc reminder restored after compaction'],
    ]);
    expect(JSON.stringify(run.logger.info.mock.calls)).not.toContain('PTC is enabled');
    expect(run.logger.warn).not.toHaveBeenCalled();
  });

  it('leaves requests of a Turn without PTC exactly as compaction made them', async () => {
    const run = await runPtcCompactionScenario({
      ptcEnabled: false,
      history: PTC_SMALL_HISTORY,
      script: [true, true, false],
    });
    expect(run.reminder).toBeUndefined();
    expect(run.checkpoints).toBe(2);
    expect(run.main).toHaveLength(3);
    for (const request of run.main) expect(JSON.stringify(request)).not.toContain('PTC is enabled');
    // Nothing inserted: the summary is the whole request after each compaction.
    expect(run.main[1]).toHaveLength(1);
    expect(run.main[2]).toHaveLength(1);
    const ptcLogs = [...run.logger.info.mock.calls, ...run.logger.warn.mock.calls].filter(
      ([, message]) => String(message).startsWith('ptc reminder'),
    );
    expect(ptcLogs).toEqual([]);
  });

  it('restores the reminder when the Turn compacts on its first request', async () => {
    const run = await runPtcCompactionScenario({
      ptcEnabled: true,
      history: PTC_BIG_HISTORY,
      script: [false],
    });
    const reminder = run.reminder!;
    expect(run.checkpoints).toBe(1);
    expect(run.main).toHaveLength(1);
    expect(run.main[0]).toHaveLength(2);
    expect(isStandalonePtcCopy(reminder)(run.main[0]![1])).toBe(true);
    expect(ptcCount(run.main[0], reminder)).toBe(1);
    expect(ptcRestoredLogs(run.logger)).toEqual([
      [expect.objectContaining({ phase: 'initial' }), 'ptc reminder restored after compaction'],
    ]);
  });

  it('keeps one copy when the background reminder brings the user message back on the first request', async () => {
    const run = await runPtcCompactionScenario({
      ptcEnabled: true,
      history: PTC_BIG_HISTORY,
      script: [false],
      backgroundTask: true,
    });
    const reminder = run.reminder!;
    expect(run.checkpoints).toBe(1);
    const request = run.main[0]!;
    // Summary, background marker, the current user message with its prefix.
    expect(ptcTextOf(request.at(-1))).toContain('hello');
    expect(ptcTextOf(request.at(-1))).toContain(reminder);
    expect(request.filter(isStandalonePtcCopy(reminder))).toHaveLength(0);
    expect(ptcCount(request, reminder)).toBe(1);
    expect(ptcRestoredLogs(run.logger)).toEqual([]);
  });

  it('warns instead of skipping silently when a PTC Turn arrives without its reminder', async () => {
    // run_code built outside buildPtcCatalog: child tools registered, reminder not.
    const logger = { info: vi.fn(), warn: vi.fn() };
    const input = executionInput({
      assembly: { ...assembly(), tools: [createPtcRunCodeTool([ptcChildTool('read')])] },
    });
    await new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      logger,
    }).execute(input);
    expect(logger.warn).toHaveBeenCalledWith(
      { session_id: 'session-1', turn_id: 'turn-1' },
      'ptc reminder unavailable for compaction restore',
    );
  });
});

describe('LocalRuntimeTurnExecutor memory summary placement', () => {
  const memoryMarker = {
    role: 'custom' as const,
    customType: 'memory_v2_summary',
    content: '<system-reminder>\n<memory-v2-summary>\nv2\n</memory-v2-summary>\n</system-reminder>',
    display: false as const,
    timestamp: 1,
  };
  const backgroundMarker = {
    role: 'custom' as const,
    customType: 'background_cadence',
    content: 'A background result is ready.',
    display: false as const,
    timestamp: 2,
  };

  it('puts the summary first before the current user and restores it ahead of other reminders', async () => {
    const memoryHook = vi.fn(() => undefined);
    const backgroundHook = vi.fn(() => undefined);
    const memoryPrepare = vi.fn(async () => ({
      beforeUserMessages: [memoryMarker],
      hooks: [memoryHook],
    }));
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    await new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      memorySummaryReminder: { prepare: memoryPrepare },
      backgroundCadenceReminder: {
        prepare: async () => ({ beforeUserMessages: [backgroundMarker], hook: backgroundHook }),
      },
    }).execute(executionInput());

    expect(memoryPrepare).toHaveBeenCalledWith({
      hookInput: expect.objectContaining({ sessionId: 'session-1', phase: 'initial' }),
    });
    expect(captured?.beforeUserMessages).toEqual([memoryMarker, backgroundMarker]);
    const hooks = captured?.hooks?.beforeLlmCallHook ?? [];
    expect(hooks.indexOf(memoryHook)).toBeGreaterThanOrEqual(0);
    expect(hooks.indexOf(memoryHook)).toBeLessThan(hooks.indexOf(backgroundHook));
  });

  it("keeps an ordinary Turn's reminders in their baseline content and order", async () => {
    // Baseline: the Memory summary, the execution budget and the background
    // cadence, then the main-request hooks and the generic reminders; nothing
    // request-only when no extension contributed it. The Tool Search context
    // hook is registered twice: its iteration phase ahead of the reminders and
    // its initial phase after every other hook. The skill catalog window's
    // context hook follows Tool Search's iteration phase.
    const memoryHook = vi.fn(() => undefined);
    const backgroundHook = vi.fn(() => undefined);
    const mainRequestHook = vi.fn(async () => undefined);
    const identityHook = vi.fn(async () => undefined);
    const todoHook = vi.fn(async () => undefined);
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const input = executionInput();
    await new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      nowMs: () => 1_000,
      canAppendExecutionBudgetReminder: () => true,
      memorySummaryReminder: {
        prepare: async () => ({ beforeUserMessages: [memoryMarker], hooks: [memoryHook] }),
      },
      backgroundCadenceReminder: {
        prepare: async () => ({ beforeUserMessages: [backgroundMarker], hook: backgroundHook }),
      },
      afterCompactionBeforeLlmCallHooks: [mainRequestHook],
      genericExecutionReminderHooks: [identityHook, todoHook],
      suppressExecutionReminders: () => false,
    }).execute({ ...input, request: { ...input.request, executionDeadlineAtMs: 601_000 } });

    expect(captured?.beforeUserMessages).toEqual([memoryMarker, backgroundMarker]);
    expect(captured?.hooks?.beforeLlmCallHook).toEqual([
      ...(input.assembly.hooks.beforeLlmCallHook ?? []),
      // Tool Search context, iteration phase.
      expect.any(Function),
      // Skill catalog window context.
      expect.any(Function),
      memoryHook,
      expect.any(Function),
      backgroundHook,
      mainRequestHook,
      identityHook,
      todoHook,
      expect.any(Function),
    ]);
  });

  it('leaves the summary out of a lightweight Session', async () => {
    const memoryPrepare = vi.fn(async () => ({
      beforeUserMessages: [memoryMarker],
      hooks: [vi.fn(() => undefined)],
    }));
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    const base = executionInput();
    await new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      memorySummaryReminder: { prepare: memoryPrepare },
    }).execute({
      ...base,
      session: { ...base.session, purpose: LIGHTWEIGHT_SESSION_PURPOSE },
    });

    expect(memoryPrepare).not.toHaveBeenCalled();
    expect(captured?.beforeUserMessages ?? []).not.toContainEqual(memoryMarker);
  });
});

describe('LocalRuntimeTurnExecutor plugin agents roster placement', () => {
  /** A catalog whose `task` tool carries this Turn's roster, as assembly renders it. */
  function rosterCatalog(scopedName: string): {
    readonly tools: RuntimeTool[];
    readonly roster: string;
  } {
    const task = { def: { name: 'task' } } as unknown as RuntimeTool;
    const rendered = renderPluginAgentRoster(
      [
        {
          scopedName,
          pluginName: scopedName.split(':')[0] ?? scopedName,
          agentName: scopedName.split(':').slice(1).join(':'),
          sourceFormat: 'minimax',
          origin: 'local',
          packageDigest: 'sha256:demo',
          pluginRoot: '/plugins/demo',
          description: `${scopedName} description`,
          systemPrompt: 'Body',
        },
      ] as unknown as Parameters<typeof renderPluginAgentRoster>[0],
      [task],
    );
    registerPluginAgentTurnRoster(task, rendered);
    return { tools: [task], roster: rendered ?? '' };
  }

  it('places the roster as a durable hidden message and keeps it out of the user prefix', async () => {
    const { tools, roster } = rosterCatalog('alpha:review');
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    await new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
    }).execute(executionInput({ assembly: { ...assembly(), tools, userPromptPrefix: roster } }));

    const markers = (captured?.beforeUserMessages ?? []).filter(
      (message) => (message as { customType?: string }).customType === 'plugin_agents_roster',
    );
    expect(markers).toHaveLength(1);
    expect(String((markers[0] as { content?: unknown }).content)).toContain('`alpha:review`');
    expect(captured?.userMessage.text ?? '').not.toContain('<plugin-agents>');
  });

  it('registers the restore hook right after the memory summary hook', async () => {
    const { tools, roster } = rosterCatalog('alpha:review');
    const memoryMarker = {
      role: 'custom' as const,
      customType: 'memory_v2_summary',
      content: '<system-reminder>\n<memory-v2-summary>\nv2\n</memory-v2-summary>\n</system-reminder>',
      display: false as const,
      timestamp: 1,
    };
    const memoryHook = vi.fn(() => undefined);
    let captured: LocalRuntimeTurnRunnerInput<LocalToolContext> | undefined;
    await new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        captured = runInput;
        await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
      }),
      memorySummaryReminder: {
        prepare: async () => ({ beforeUserMessages: [memoryMarker], hooks: [memoryHook] }),
      },
    }).execute(executionInput({ assembly: { ...assembly(), tools, userPromptPrefix: roster } }));

    expect(captured?.beforeUserMessages).toEqual([
      memoryMarker,
      expect.objectContaining({ customType: 'plugin_agents_roster' }),
    ]);

    const hooks = (captured?.hooks?.beforeLlmCallHook ?? []) as readonly PiBeforeLlmCallHook[];
    const restoreHook = hooks[hooks.indexOf(memoryHook) + 1];
    expect(typeof restoreHook).toBe('function');
    const compacted = [
      { role: 'compactionSummary', summary: 'compacted mid-turn', timestamp: 30 },
      { role: 'user', content: 'hello', timestamp: 1 },
    ] as unknown as PiBeforeLlmCallHookInput['messages'];
    const decision = await restoreHook?.({
      sessionId: 'session-1',
      turnId: 'turn-1',
      phase: 'initial',
      messages: [...compacted],
      canonicalMessages: [...compacted],
      systemPrompt: 'system',
      tools: [],
      model: {
        provider: 'provider',
        id: 'model',
        api: 'anthropic-messages',
        contextWindow: 4096,
        maxTokens: 1024,
      },
      thinkingLevel: 'off',
    } as unknown as PiBeforeLlmCallHookInput);

    expect(decision).toMatchObject({
      type: 'appendMessage',
      reason: 'plugin_agents_roster',
      placement: 'before-current-user',
    });
  });
});

function withNamedVideoGateway(
  tools: readonly RuntimeTool[],
  args: Record<string, unknown>,
): RuntimeTool[] {
  if (typeof args.tool_name !== 'string') return [...tools];
  const target = defineRuntimeTool({
    name: args.tool_name,
    description: 'Video tool',
    schema: Type.Object({}),
    execute: vi.fn(),
  });
  return [...tools, createMcpInvokeTool(new Map([[target.def.name, target]]))];
}

describe('LocalRuntimeTurnExecutor committed reply', () => {
  it.each([false, true])(
    'notifies after durable completion, including replies followed by Ask User (waiting=%s)',
    async (waitingForUser) => {
      const onReplyCommitted = vi.fn();
      const runner = new LocalRuntimeTurnExecutor({
        ...options(async (runInput) => {
          await suggestionHooks(runInput);
          return {
            outcome: { status: 'completed', replyMessageId: 'final-message', waitingForUser },
          };
        }),
        onReplyCommitted,
      });
      const outcome = await runner.execute(managedInput());
      expect(onReplyCommitted).not.toHaveBeenCalled();
      runner.afterSuccessfulCommit(outcome);
      runner.afterSuccessfulCommit(outcome);
      expect(onReplyCommitted).toHaveBeenCalledOnce();
      expect(onReplyCommitted).toHaveBeenCalledWith({
        sessionId: 'session-1',
        turnId: 'turn-1',
        replyMessageId: 'final-message',
      });
    },
  );
  it.each(['no-reply', 'aborted'] as const)('does not notify for %s', async (kind) => {
    const onReplyCommitted = vi.fn();
    const runner = new LocalRuntimeTurnExecutor({
      ...options(async (runInput) => {
        await suggestionHooks(
          runInput,
          kind === 'aborted' ? RuntimeEventStatus.ABORTED : RuntimeEventStatus.COMPLETED,
        );
        return {
          outcome: {
            status: kind === 'aborted' ? 'aborted' : 'completed',
            ...(kind === 'no-reply' ? {} : { replyMessageId: 'reply' }),
          },
        };
      }),
      onReplyCommitted,
    });
    const outcome = await runner.execute(managedInput());
    runner.afterSuccessfulCommit(outcome);
    expect(onReplyCommitted).not.toHaveBeenCalled();
  });
});

describe('LocalRuntimeTurnExecutor steered coordinator grant revocation', () => {
  it.each([
    {
      label: 'preserves desktop grant on local composer-steer',
      steering: {
        producerId: 'composer-steer',
        idempotencyKey: 'steer-local',
        message: { text: 'local follow-up' },
        genuineUserQueryText: 'local follow-up',
        provenance: { source: 'composer-steer' as const, routingFingerprint: 'steer:local' },
      },
      expectedGranted: true,
      expectedRefusal: undefined,
    },
    {
      label: 'revokes desktop grant on Remote Control steer across executor context copy',
      steering: {
        producerId: 'composer-steer',
        idempotencyKey: 'steer-rc',
        message: { text: 'rc follow-up' },
        genuineUserQueryText: 'rc follow-up',
        provenance: {
          source: 'composer-steer' as const,
          routingFingerprint: 'steer:rc',
          sourceContext: { remoteControl: true },
        },
      },
      expectedGranted: false,
      expectedRefusal: 'Remote Control cannot grant it',
    },
    {
      label:
        'revokes desktop grant on non-granting communication steer across executor context copy',
      steering: {
        producerId: 'communication',
        idempotencyKey: 'steer-peer',
        message: { text: 'task report' },
        genuineUserQueryText: 'task report',
        provenance: { source: 'communication' as const, routingFingerprint: 'comm:peer' },
      },
      expectedGranted: false,
      expectedRefusal: 'enable Computer Use in Settings',
    },
  ])('$label', async ({ steering, expectedGranted, expectedRefusal }) => {
    const createAssignment = vi.fn(async (_input: Record<string, unknown>) => ({
      sessionId: 'task-1',
      space: 'default',
      workspaceDir: '/workspace',
      queued: false,
    }));
    const assignmentTools = buildLocalAssignmentTools({
      sessionAdapter: {
        getSession: vi.fn(async () => ({
          session: { sessionId: 'session-1', agentName: 'bunny', archived: false },
        })),
        createAssignment,
      } as never,
    }).filter((tool) => tool.def.name === 'assignment_create' || tool.def.name === 'send_to_user');

    let llmStep = 0;
    const streamFn = ((model: { readonly api: string }) => {
      const step = llmStep++;
      if (step === 0) {
        return ptcReply(
          model,
          [
            {
              type: 'toolCall',
              id: 'ack-1',
              name: 'send_to_user',
              arguments: { content: ['Working on it.'] },
            },
          ],
          'toolUse',
        );
      }
      if (step === 1) {
        return ptcReply(
          model,
          [
            {
              type: 'toolCall',
              id: 'assign-1',
              name: 'assignment_create',
              arguments: {
                title: 'Inspect desktop app',
                content: 'Open Finder',
                done_when: ['Finder opened'],
                user_words: 'Open Finder for me',
                computer_use: true,
              },
            },
          ],
          'toolUse',
        );
      }
      return ptcReply(model, [{ type: 'text', text: 'done' }], 'stop');
    }) as never;

    const coordinatorProfile = {
      canonical_view_name: 'bunny',
      creation_source: 'builtin',
      provenance_source: 'builtin',
      trusted_builtin: true,
      coordination: { role: 'coordinator', scheduleTarget: 'main-conversation' },
    };
    const base = executionInput();
    let steered = false;
    const input = executionInput({
      session: { ...base.session, agentName: 'bunny' },
      agent: { ...base.agent, agentName: 'bunny', computerUseGrantSource: 'desktop' },
      request: {
        ...base.request,
        input: { text: 'Open Finder for me' },
        requiresInputReview: false,
      },
      preparation: {
        ...base.preparation,
        agentConfig: { ...base.preparation.agentConfig, agent_profile: coordinatorProfile },
        llm: { ...base.preparation.llm, model: PTC_COMPACTION_MODEL, streamFn },
      } as never,
      assembly: { ...assembly(), tools: assignmentTools as never },
      control: {
        ...base.control,
        drainSteering: vi.fn(() => {
          if (steered) return [];
          steered = true;
          return [steering];
        }),
      },
    });
    const executionPreparation = new NativeLocalTurnExecutionPreparationSource(
      {
        prepare: vi.fn(async () => ({
          userMessage: { text: 'Open Finder for me' },
          caller: 'chat',
          reminderBlocks: [],
          browserAssets: [],
          loadBackgroundReminder: vi.fn(async () => ({
            tasks: [],
            undeliveredTotal: 0,
            terminalTotal: 0,
          })),
          confirmBackgroundTaskReads: vi.fn(async () => undefined),
        })),
        prepareSteering: vi.fn(async ({ message, genuineUserQueryText }) => ({
          userMessage: { text: message.text },
          genuineUserQueryText,
        })),
      } as never,
      {
        beforeToolCall: vi.fn(async () => undefined),
        createShellReadinessGuard: () => async () => undefined,
      } as never,
    );
    const defaults = options(async () => undefined);
    await expect(
      new LocalRuntimeTurnExecutor({
        ...defaults,
        runtime: new LocalAgentTurnRunner({
          reviewContent: vi.fn(async () => ({ pass: true as const })),
        }) as never,
        executionPreparation: executionPreparation as never,
      }).execute(input),
    ).resolves.toEqual({ status: 'completed' });

    const committedJson = JSON.stringify(vi.mocked(input.onHistoryChanged).mock.calls);
    if (expectedGranted) {
      expect(createAssignment).toHaveBeenCalledOnce();
      expect(createAssignment.mock.calls[0]?.[0]).toMatchObject({
        computerUse: { source: 'desktop' },
      });
    } else {
      expect(createAssignment).not.toHaveBeenCalled();
      expect(committedJson).toContain(expectedRefusal);
    }
  });
});

describe('LocalRuntimeTurnExecutor pluginHookTranscriptWriter failure isolation', () => {
  it('continues committed history hooks and logs a warning when side-channel transcript projection fails', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const assemblyHistoryHook = vi.fn(async () => undefined);
    const projectionError = Object.assign(new Error('ENOENT: missing temp transcript dir'), {
      code: 'ENOENT',
    });
    const input = executionInput({
      assembly: {
        ...assembly(),
        hooks: { ...assembly().hooks, onHistoryChangedHook: [assemblyHistoryHook] },
      },
      pluginHookTranscriptWriter: {
        apply: vi.fn(async () => {
          throw projectionError;
        }),
      },
    });

    await expect(
      new LocalRuntimeTurnExecutor({
        ...options(async (runInput) => {
          for (const hook of runInput.hooks?.onHistoryChangedHook ?? []) {
            await hook({
              sessionId: 'session-1',
              turnId: 'turn-1',
              reason: 'messageDelta',
              messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
            });
          }
          await runInput.eventWriter.pushRuntime(terminalEvent(RuntimeEventStatus.COMPLETED));
        }),
        logger,
      }).execute(input),
    ).resolves.toEqual({ status: 'completed' });

    expect(input.onHistoryChanged).toHaveBeenCalledOnce();
    expect(assemblyHistoryHook).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      { session_id: 'session-1', turn_id: 'turn-1', error: projectionError },
      '[agent-host] plugin hook transcript projection failed; continuing committed turn',
    );
  });
});
