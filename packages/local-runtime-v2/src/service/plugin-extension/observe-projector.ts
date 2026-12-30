import {
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import {
  RespDataType,
  ToolCallStatus,
  type AgentMessageChunk,
  type RespData,
  type TokenUsage,
  type ToolCall,
} from '@mavis/agent-core/protocol/agent-message';
import type { Json } from '@mavis/shared/plugin-extension';

import type { ObservedTurnContent, SpawnedAgentFields } from './contracts.js';
import { asJson } from './json-value.js';
import { nonNegativeCount, optionalNonNegativeCount } from './sdk/model-usage.js';
import { DENIED_PREFIX } from './sdk/observe-answer.js';
import type { ModelUsage } from './sdk/contracts/context.js';
import type { ObserveEventName } from './sdk/contracts/events.js';

/**
 * Projects committed turn-system frames to observe events (two.md §1.2). Every event carries
 * metadata: ids, names, status, times and token counts. Content comes from the turn's in-process
 * handle (`ObservedTurnContent`), never from the display frame, and only when `listens` says a
 * hook of the session receives that event: `turn.start.prompt` (text plus attachment metadata),
 * `tool.call.input` (the raw arguments) and `tool.result.output` (the agent-loop result). With
 * no handle or no listener the event stays metadata-only and the handle is never called. Answer
 * and thinking never leave this file; the display result is read only to tell a refusal from an
 * error. The answer of an agent a plugin spawned comes from its task row, see `turn-observer.ts`.
 */

export interface ProjectedObserveEvent {
  readonly event: ObserveEventName;
  readonly payload: Readonly<Record<string, Json>>;
  /** Fields a `{ tool?, server? }` matcher compares. */
  readonly match: Readonly<Record<string, string>>;
  /** Only `turn.complete` of an agent a plugin spawned: fields only that plugin receives. */
  readonly spawner?: SpawnedAgentFields;
}

export interface ProjectorFrame {
  readonly onError?: (error: unknown) => void;
  /** The session that ran the turn; keys per-turn bookkeeping. */
  readonly frameSessionId: string;
  /** The plugin's session the events are delivered in. */
  readonly sessionId: string;
  readonly agentId?: string;
  readonly turnId: string;
  readonly event: RuntimeEvent;
  /** The turn's in-process content; read only for an event `listens` admits. */
  readonly content?: ObservedTurnContent;
  /** Some hook of the session would receive this event with this match. */
  readonly listens?: (event: ObserveEventName, match: Readonly<Record<string, string>>) => boolean;
}

interface TurnTrack {
  startedAt?: number;
  readonly tools: Map<string, number>;
  readonly settled: Set<string>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reportedUsage: boolean;
}

const MAX_TRACKED_TURNS = 256;
const MCP_PREFIX = 'mcp__';

export class TurnFrameProjector {
  private readonly turns = new Map<string, TurnTrack>();

  constructor(private readonly nowMs: () => number) {}

  project(frame: ProjectorFrame): ProjectedObserveEvent[] {
    const { type } = frame.event;
    if (type === RuntimeEventType.SESSION_STATUS || type === RuntimeEventType.TURN_TERMINAL) {
      return this.status(frame);
    }
    return type === RuntimeEventType.STREAM_RESP ? this.message(frame) : [];
  }

  private message(frame: ProjectorFrame): ProjectedObserveEvent[] {
    const raw = frame.event.payload.stream_resp;
    if (!raw || (!raw.includes('"tool_calls"') && !raw.includes('"usage"'))) return [];
    const data = parseRespData(raw);
    const message = data?.type === RespDataType.AgentMessage ? data.agent_message : undefined;
    const body = message ?? chunkOf(data);
    if (!body) return [];
    const track = this.track(frame);
    addUsage(track, message?.usage);
    const calls = body.tool_calls ?? [];
    if (calls.length === 0) return [];
    const at = body.timestamp ?? this.nowMs();
    return calls.flatMap((call) => this.toolCall(frame, track, call, at) ?? []);
  }

  private status(frame: ProjectorFrame): ProjectedObserveEvent[] {
    const status = frame.event.payload.status;
    if (status === RuntimeEventStatus.RUNNING) {
      const track = this.track(frame);
      if (track.startedAt !== undefined) return [];
      track.startedAt = this.nowMs();
      const prompt = withContent(frame, 'turn.start', { match: {} }, promptOf);
      return [
        observed('turn.start', frame, {
          startedAt: track.startedAt,
          ...(prompt === undefined ? {} : { prompt }),
        }),
      ];
    }
    const outcome = terminalStatus(status);
    if (!outcome) return [];
    const key = turnKey(frame);
    const track = this.turns.get(key);
    this.turns.delete(key);
    const usage = terminalUsage(frame.event, track) ?? (track?.reportedUsage ? track : undefined);
    return [
      observed('turn.complete', frame, {
        status: outcome,
        durationMs:
          track?.startedAt === undefined ? 0 : Math.max(0, this.nowMs() - track.startedAt),
        ...(usage
          ? {
              usage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cacheReadTokens: usage.cacheReadTokens,
                cacheWriteTokens: usage.cacheWriteTokens,
              },
            }
          : {}),
      }),
    ];
  }

  private toolCall(
    frame: ProjectorFrame,
    track: TurnTrack,
    call: ToolCall,
    at: number,
  ): ProjectedObserveEvent | undefined {
    const id = call.tool_call_id;
    if (!id || track.settled.has(id)) return undefined;
    if (call.tool_call_status === ToolCallStatus.Start) {
      if (track.tools.has(id)) return undefined;
      track.tools.set(id, at);
      return toolStarted(frame, call, at);
    }
    if (
      call.tool_call_status !== ToolCallStatus.Finished &&
      call.tool_call_status !== ToolCallStatus.Failed
    ) {
      return undefined;
    }
    track.settled.add(id);
    const startedAt = track.tools.get(id);
    track.tools.delete(id);
    return toolSettled(
      frame,
      call,
      startedAt === undefined ? (call.tool_call_duration_ms ?? 0) : Math.max(0, at - startedAt),
    );
  }

  private track(frame: ProjectorFrame): TurnTrack {
    const key = turnKey(frame);
    let track = this.turns.get(key);
    if (!track) {
      track = {
        tools: new Map(),
        settled: new Set(),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reportedUsage: false,
      };
      this.turns.set(key, track);
      // A turn whose terminal frame never came (crash, no observer left) ages out.
      if (this.turns.size > MAX_TRACKED_TURNS) {
        const oldest = this.turns.keys().next().value;
        if (oldest !== undefined) this.turns.delete(oldest);
      }
    }
    return track;
  }
}

function observed(
  event: ObserveEventName,
  frame: ProjectorFrame,
  fields: Readonly<Record<string, Json>>,
): ProjectedObserveEvent {
  return {
    event,
    payload: {
      sessionId: frame.sessionId,
      turnId: frame.turnId,
      ...(frame.agentId ? { agentId: frame.agentId } : {}),
      ...fields,
    },
    match: {},
  };
}

function toolEvent(
  event: 'tool.call' | 'tool.result',
  frame: ProjectorFrame,
  call: ToolCall,
  fields: Readonly<Record<string, Json>>,
): ProjectedObserveEvent {
  return {
    ...observed(event, frame, {
      toolCallId: call.tool_call_id,
      toolName: call.tool_name,
      ...fields,
    }),
    match: matchOf(call),
  };
}

function toolStarted(frame: ProjectorFrame, call: ToolCall, at: number): ProjectedObserveEvent {
  const server = serverOf(call.tool_name);
  const input = withContent(
    frame,
    'tool.call',
    { match: matchOf(call), toolCallId: call.tool_call_id },
    (content) => asJson(content.toolCall(call.tool_call_id)?.input()),
  );
  return toolEvent('tool.call', frame, call, {
    ...(server ? { server } : {}),
    startedAt: at,
    ...(input === undefined ? {} : { input }),
  });
}

function toolSettled(
  frame: ProjectorFrame,
  call: ToolCall,
  durationMs: number,
): ProjectedObserveEvent {
  const output = withContent(
    frame,
    'tool.result',
    { match: matchOf(call), toolCallId: call.tool_call_id },
    (content) => outputOf(content.toolCall(call.tool_call_id)?.output()),
  );
  frame.content?.release?.(call.tool_call_id);
  return toolEvent('tool.result', frame, call, {
    status: toolStatus(call),
    durationMs,
    ...(output === undefined ? {} : { output }),
  });
}

function matchOf(call: ToolCall): Readonly<Record<string, string>> {
  const server = serverOf(call.tool_name);
  return { tool: call.tool_name, ...(server ? { server } : {}) };
}

/**
 * Reads content only when the frame has a handle and a hook receives this event; a read that
 * fails costs the content, never the event.
 */
function withContent(
  frame: ProjectorFrame,
  event: ObserveEventName,
  scope: { readonly match: Readonly<Record<string, string>>; readonly toolCallId?: string },
  read: (content: ObservedTurnContent) => Json | undefined,
): Json | undefined {
  const { content, listens } = frame;
  if (!content || !listens?.(event, scope.match)) return undefined;
  try {
    return read(content);
  } catch {
    frame.onError?.(
      new Error(
        `Content read failed: ${event}${scope.toolCallId ? ` toolCallId=${scope.toolCallId}` : ''}`,
      ),
    );
    return undefined;
  }
}

/** The prompt text; attachments are metadata only, the key omitted when there are none. */
function promptOf(content: ObservedTurnContent): Json {
  const input = content.userInput();
  const attachments = input.messages.flatMap((message) =>
    (message.attachments ?? []).map((attachment) => ({
      kind: attachment.type ?? 'file',
      ...(attachment.fileName ? { name: attachment.fileName } : {}),
    })),
  );
  return { text: input.text, ...(attachments.length > 0 ? { attachments } : {}) };
}

function outputOf(
  output: ReturnType<NonNullable<ReturnType<ObservedTurnContent['toolCall']>>['output']>,
): Json | undefined {
  if (!output) return undefined;
  const result = output.result === undefined ? undefined : asJson(output.result);
  return {
    ...(output.text === undefined ? {} : { text: output.text }),
    ...(result === undefined ? {} : { result }),
  };
}

function addUsage(track: TurnTrack, usage: TokenUsage | undefined): void {
  const inputTokens = optionalNonNegativeCount(usage?.input_tokens);
  const outputTokens = optionalNonNegativeCount(usage?.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return;
  track.inputTokens += inputTokens;
  track.outputTokens += outputTokens;
  track.cacheReadTokens += nonNegativeCount(usage?.cache_read);
  track.cacheWriteTokens += nonNegativeCount(usage?.cache_write);
  track.reportedUsage = true;
}

function turnKey(frame: ProjectorFrame): string {
  return `${frame.frameSessionId}\u0000${frame.turnId}`;
}

function terminalStatus(
  status: RuntimeEventStatus | undefined,
): 'completed' | 'aborted' | 'error' | undefined {
  if (status === RuntimeEventStatus.COMPLETED) return 'completed';
  if (status === RuntimeEventStatus.ABORTED) return 'aborted';
  if (status === RuntimeEventStatus.FAILED) return 'error';
  return undefined;
}

function terminalUsage(event: RuntimeEvent, track: TurnTrack | undefined): ModelUsage | undefined {
  const usage = event.payload.usage;
  const inputTokens = optionalNonNegativeCount(usage?.input_tokens);
  const outputTokens = optionalNonNegativeCount(usage?.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: optionalNonNegativeCount(usage?.cache_read) ?? track?.cacheReadTokens ?? 0,
    cacheWriteTokens: optionalNonNegativeCount(usage?.cache_write) ?? track?.cacheWriteTokens ?? 0,
  };
}

/** The server segment of an MCP tool name (`mcp__<server>__<tool>`); none for built-ins. */
function serverOf(toolName: string): string | undefined {
  if (!toolName.startsWith(MCP_PREFIX)) return undefined;
  const rest = toolName.slice(MCP_PREFIX.length);
  const end = rest.indexOf('__');
  return end > 0 ? rest.slice(0, end) : undefined;
}

function toolStatus(call: ToolCall): 'ok' | 'error' | 'denied' {
  if (call.tool_call_status === ToolCallStatus.Finished) return 'ok';
  return refusalText(call.tool_call_result_data)?.startsWith(DENIED_PREFIX) ? 'denied' : 'error';
}

/** First text of a failed result: `{ error }`, `{ error: { message } }` or `{ content: [text] }`. */
function refusalText(raw: string | undefined): string | undefined {
  const value = parseObject(raw);
  if (!value) return undefined;
  const { error, content } = value as { error?: unknown; content?: unknown };
  if (typeof error === 'string') return error;
  return (
    textOf(error, 'message') ?? textOf(Array.isArray(content) ? content[0] : undefined, 'text')
  );
}

function textOf(value: unknown, field: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const text: unknown = Reflect.get(value, field);
  return typeof text === 'string' ? text : undefined;
}

function parseObject(raw: string | undefined): object | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function chunkOf(data: RespData | undefined): AgentMessageChunk | undefined {
  return data?.type === RespDataType.AgentMessageChunk ? data.agent_message_chunk : undefined;
}

function parseRespData(raw: string): RespData | undefined {
  return parseObject(raw) as RespData | undefined;
}
