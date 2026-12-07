import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { LLMModelConfig } from '@mavis/agent-core/pi-turn-runner';
import {
  RUNTIME_EVENT_SCHEMA,
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import { ManagedSkillReceipts } from '@mavis/shared/local-runtime-managed-skills';
import { vi } from 'vitest';

import { UNBOUNDED_HARNESS_LIMITS } from '../../src/index.js';
import type {
  AcceptedTurnLease,
  AgentEventResult,
  AgentHostExecutionRequest,
  ArtifactStore,
  CanonicalHistoryChange,
  CanonicalHistorySnapshot,
  HarnessCompactionScope,
  HarnessDependencies,
  HarnessProductPolicy,
  HarnessTurnControl,
  HostEventPorts,
  RunScope,
  SessionContext,
  TurnDiffRecorder,
} from '../../src/index.js';

export const ENGINE_SESSION_ID = 'session-1';
export const ENGINE_TURN_ID = 'turn-1';

type StreamFn = NonNullable<LLMModelConfig['streamFn']>;

export function engineLease(overrides: Partial<AcceptedTurnLease> = {}): AcceptedTurnLease {
  return {
    sessionId: ENGINE_SESSION_ID,
    turnId: ENGINE_TURN_ID,
    leaseId: 'lease-1',
    busyReason: 'turn',
    acceptedSequence: 1,
    acceptedAtMs: 100,
    signal: new AbortController().signal,
    ...overrides,
  };
}

export function engineRequest(
  overrides: Partial<AgentHostExecutionRequest> = {},
): AgentHostExecutionRequest {
  return {
    input: { text: 'hello' },
    genuineUserQueryText: 'hello',
    provenance: { source: 'api', routingFingerprint: 'api:1' },
    ...overrides,
  };
}

export function engineSession(overrides: Partial<SessionContext> = {}): SessionContext {
  return {
    sessionId: ENGINE_SESSION_ID,
    agentName: 'mavis',
    workspaceDir: '/workspace',
    sessionType: 'root',
    sessionKind: 'conversation',
    archived: false,
    status: 'idle',
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

export function engineTerminalEvent(
  status: RuntimeEventStatus.COMPLETED | RuntimeEventStatus.FAILED | RuntimeEventStatus.ABORTED,
  turnId = ENGINE_TURN_ID,
): RuntimeEvent {
  return {
    schema: RUNTIME_EVENT_SCHEMA,
    event_id: `terminal:${turnId}:${status}`,
    session_id: ENGINE_SESSION_ID,
    turn_id: turnId,
    type: RuntimeEventType.SESSION_STATUS,
    payload: { status },
  };
}

export function engineEventResult(event: RuntimeEvent): AgentEventResult {
  if (event.type !== RuntimeEventType.SESSION_STATUS) return { terminal: false };
  switch (event.payload.status) {
    case RuntimeEventStatus.COMPLETED:
      return { terminal: true, outcome: 'completed' };
    case RuntimeEventStatus.FAILED:
      return { terminal: true, outcome: 'failed' };
    case RuntimeEventStatus.ABORTED:
      return { terminal: true, outcome: 'aborted' };
    default:
      return { terminal: false };
  }
}

const ENGINE_MODEL: LLMModelConfig['model'] = {
  id: 'model',
  name: 'Model',
  api: 'openai-completions',
  provider: 'provider',
  baseUrl: 'https://example.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 1_024,
};

/** Provider stream answering every request with one final text message. */
export function engineStream(text = 'done'): StreamFn {
  return vi.fn<StreamFn>((model) => {
    const message: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 1,
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
    return stream;
  });
}

export function engineTurnControl(overrides: Partial<HarnessTurnControl> = {}): HarnessTurnControl {
  return {
    drainSteering: vi.fn(async () => []),
    ackSteering: vi.fn(async () => undefined),
    restoreSteering: vi.fn(async () => undefined),
    tryBeginClose: vi.fn(async () => ({ closed: true as const })),
    cancelClose: vi.fn(async () => true),
    sealAbnormalTerminal: vi.fn(async () => undefined),
    toolResultTail: {
      open: vi.fn(async () => false),
      closeAndClaim: vi.fn(async () => []),
      ack: vi.fn(async () => undefined),
    },
    ...overrides,
  };
}

export type EngineDependencyOverrides = Omit<Partial<HarnessDependencies>, 'policy'> & {
  /** Merged over the fixture's own policy, which already carries a receipt store. */
  readonly policy?: Partial<HarnessProductPolicy>;
};

export function engineDependencies(overrides: EngineDependencyOverrides = {}): HarnessDependencies {
  // The one managed-Skill receipt store a Runtime shares; a test that asserts on
  // receipts passes its own through `policy.toolCatalog`.
  const { policy, ...rest } = overrides;
  return {
    policy: { toolCatalog: { skillReceipts: new ManagedSkillReceipts() }, ...policy },
    compaction: {
      compactionTriggerAt: () => undefined,
      toolResults: () => undefined,
      checkpointRequestMessages: (messages) => messages,
    },
    pools: { disposeSession: vi.fn(async () => undefined) },
    limits: UNBOUNDED_HARNESS_LIMITS,
    ...rest,
  };
}

/** Durable history kept in memory; writes request a reread. */
export function engineHistory() {
  let snapshot: CanonicalHistorySnapshot = { revision: 'r0', messages: [], identityVector: [] };
  let revision = 0;
  let identity = 0;
  const write = (messages: CanonicalHistorySnapshot['messages'], kept: readonly string[]) => {
    revision += 1;
    snapshot = {
      revision: `r${String(revision)}`,
      messages,
      identityVector: [...kept, ...messages.slice(kept.length).map(() => `msg-${String(identity++)}`)],
    };
  };
  return {
    read: vi.fn(async () => snapshot),
    readActive: vi.fn(async () => snapshot),
    append: vi.fn(async (change: CanonicalHistoryChange) => {
      write([...snapshot.messages, ...change.messages], snapshot.identityVector ?? []);
    }),
    replace: vi.fn(async (change: CanonicalHistoryChange) => write([...change.messages], [])),
  };
}

/** Required projectors; the session projector is authoritative and `calls` records their order. */
export function engineEvents(calls: string[] = []): HostEventPorts {
  const projector = (name: string) => ({
    projectRuntimeEvent: vi.fn(async ({ event }: { readonly event: RuntimeEvent }) => {
      if (event.type === RuntimeEventType.SESSION_STATUS) {
        calls.push(`${name}:${String(event.payload.status)}`);
      }
      return name === 'session' ? engineEventResult(event) : undefined;
    }),
    projectHistoryCommitted: vi.fn(async () => {
      calls.push(`${name}:history`);
    }),
  });
  return {
    projectors: {
      session: projector('session'),
      messages: projector('messages'),
      stream: projector('stream'),
      turnFacts: projector('turn-facts'),
    },
    historyFailures: { projectHistoryFailure: vi.fn(async () => undefined) },
  };
}

function engineArtifacts(): ArtifactStore {
  return {
    write: vi.fn(async (input) => ({ reference: `/artifacts/${input.toolCallId}` })),
    writeImage: vi.fn(async (input) => ({ reference: `/artifacts/${input.toolCallId}.png` })),
    resolveEarlierFiles: vi.fn(async () => ({ snapshots: '/snapshots', toolOutputs: '/tools' })),
  };
}

function engineTurnDiff(): TurnDiffRecorder {
  return {
    begin: vi.fn(async () => undefined),
    finalize: vi.fn(async () => undefined),
    markFailed: vi.fn(async () => undefined),
  };
}

function enginePreparation(streamFn: StreamFn) {
  const prepared = async () => ({
    agentConfig: {
      system_prompt: 'base system',
      model: { provider: 'provider', model_id: 'model' },
    },
    llm: { model: ENGINE_MODEL, streamFn },
  });
  return { prepare: vi.fn(prepared), prepareCompaction: vi.fn(prepared) };
}

function engineAgent(streamFn: StreamFn): RunScope['agent'] {
  return {
    source: {
      getExecutionSnapshot: vi.fn(async () => ({
        agentName: 'mavis',
        systemPrompt: 'base system',
        model: { provider: 'provider', model_id: 'model' },
      })),
    },
    preparation: enginePreparation(streamFn),
  };
}

function engineCompactionHost(): HarnessCompactionScope['host'] {
  return {
    events: engineEvents(),
    history: engineHistory(),
    session: { get: vi.fn(async () => engineSession()) },
    compaction: {
      control: { beginClose: vi.fn(() => ({ closed: true as const })) },
      lifecycle: {
        completeCommittedHistory: vi.fn(async () => undefined),
        failCommittedHistory: vi.fn(async () => undefined),
      },
    },
    permissions: {
      decisions: { check: vi.fn(async () => ({ behavior: 'allow' as const, reason: 'test' })) },
    },
    input: {
      reminders: {
        buildBackground: vi.fn(async () => ({ tasks: [], undeliveredTotal: 0, terminalTotal: 0 })),
        buildSystem: vi.fn(async () => ({ content: '' })),
        confirmBackgroundTaskReads: vi.fn(async () => []),
      },
    },
    tools: {
      contribute: vi.fn(async () => ({
        tools: { nativeTools: [], mcpEntries: [], threadGoalTools: [], cuRuntimeAvailable: false },
      })),
    },
    safety: {
      reviewContent: vi.fn(async () => ({ pass: true as const })),
      check: vi.fn(async () => ({ kind: 'pass' as const })),
    },
    projection: { attemptRecall: { recallAssistantAttempt: vi.fn(async () => undefined) } },
  };
}

interface EngineScopeOptions {
  readonly host?: Partial<RunScope['host']>;
  readonly streamFn?: StreamFn;
  readonly compute?: RunScope['compute'];
  readonly model?: RunScope['model'];
}

/** Compaction scope: the run scope without a lease-bound Turn control. */
export function engineCompactionScope(options: EngineScopeOptions = {}): HarnessCompactionScope {
  return {
    agent: engineAgent(options.streamFn ?? engineStream()),
    host: { ...engineCompactionHost(), ...options.host },
    model: options.model ?? { credential: vi.fn(async () => ({ apiKey: 'credential' })) },
    artifacts: engineArtifacts(),
    turnDiff: engineTurnDiff(),
    compute: options.compute ?? engineNoCompute(),
  };
}

/** A run without compute: no file system, process or transfer. */
function engineNoCompute(): RunScope['compute'] {
  return {
    kind: 'none',
    id: 'engine-test',
    capabilities: {
      fileSystem: false,
      shell: false,
      backgroundProcess: false,
      streamingOutput: false,
      transfer: false,
      network: 'none',
      gui: false,
      separatesOutputStreams: false,
    },
    workspace: { root: '/work', stateDir: '/work/.mavis' },
    onInvocationEnd: vi.fn(async () => undefined),
  };
}

/** A run scope whose fake ports drive one real Turn through a scripted provider stream. */
export function engineScope(options: EngineScopeOptions = {}): RunScope {
  const scope = engineCompactionScope(options);
  return { ...scope, host: { control: engineTurnControl(), ...scope.host } };
}
