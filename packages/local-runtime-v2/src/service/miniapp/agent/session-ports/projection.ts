import {
  MsgType,
  RespDataType,
  Role,
  RuntimeEventStatus,
  RuntimeEventType,
  ToolCallStatus,
} from '@mavis/agent-core/protocol';

import type { DisplayMessageRecord, SessionFrame } from '../../../session-system/index.js';
import type {
  MiniAppAgentModelSelection,
  MiniAppAgentObservedEvent,
  MiniAppAgentRunEvent,
} from '../contracts.js';

export interface MiniAppAgentFrameProjector<Event = MiniAppAgentRunEvent> {
  /** Never throws; frames that carry nothing a Mini App needs project to `[]`. */
  project(frame: SessionFrame): Event[];
}

interface ProjectorState {
  readonly sessionId: string;
  readonly turnId: string;
  readonly model: MiniAppAgentModelSelection | undefined;
  started: boolean;
  /** Tool calls reported as started, by `tool_call_id`; results may omit the name. */
  readonly tools: Map<string, { readonly name: string; finished: boolean }>;
  /** Calls this run saw the runtime start, by `tool_call_id`. */
  readonly startedTools: Set<string>;
}

/**
 * Projects one turn's post-policy session frames onto the Mini App event vocabulary.
 * `turn.finished` is not produced here: the run emits it from its settled result. A run always
 * knows its model; an observer passes the one it could read, if any.
 */
export function createFrameProjector(
  sessionId: string,
  turnId: string,
  model: MiniAppAgentModelSelection,
): MiniAppAgentFrameProjector;
export function createFrameProjector(
  sessionId: string,
  turnId: string,
  model: MiniAppAgentModelSelection | undefined,
): MiniAppAgentFrameProjector<MiniAppAgentObservedEvent>;
export function createFrameProjector(
  sessionId: string,
  turnId: string,
  model: MiniAppAgentModelSelection | undefined,
): MiniAppAgentFrameProjector<MiniAppAgentObservedEvent | MiniAppAgentRunEvent> {
  const state: ProjectorState = {
    sessionId,
    turnId,
    model,
    started: false,
    tools: new Map(),
    startedTools: new Set(),
  };
  return {
    project(frame) {
      if (frame.kind !== 'runtime-event' || frame.turnId !== turnId) return [];
      try {
        return projectData(state, frame.data);
      } catch {
        return [];
      }
    },
  };
}

function projectData(state: ProjectorState, data: unknown): MiniAppAgentObservedEvent[] {
  if (isRecord(data)) {
    if (state.started || !isRunningStatus(data)) return [];
    state.started = true;
    return [
      {
        type: 'turn.started',
        sessionId: state.sessionId,
        turnId: state.turnId,
        ...(state.model ? { model: state.model } : {}),
      },
    ];
  }
  const response = parseStreamResponse(data);
  if (response?.type === RespDataType.AgentMessageChunk) {
    return projectMessage(state, response.agent_message_chunk, 'text.delta');
  }
  if (response?.type === RespDataType.AgentMessage) {
    return projectMessage(state, response.agent_message, 'message.committed');
  }
  return [];
}

/** Chunks stream text deltas; completed messages commit their text. Both carry tool calls. */
function projectMessage(
  state: ProjectorState,
  value: unknown,
  textType: 'text.delta' | 'message.committed',
): MiniAppAgentObservedEvent[] {
  const message = assistantMessage(value);
  if (!message) return [];
  const text = typeof message.msg_content === 'string' ? message.msg_content : '';
  // Whitespace deltas are part of the reply; a whitespace-only message is not worth committing.
  const hasText = textType === 'text.delta' ? text.length > 0 : text.trim().length > 0;
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  return [
    ...(hasText
      ? [{ type: textType, sessionId: state.sessionId, turnId: state.turnId, text }]
      : []),
    ...toolCalls.flatMap((call) => projectToolCall(state, call)),
  ];
}

/** Reports each call once as started and once as finished, whichever frame shows it first. */
function projectToolCall(state: ProjectorState, value: unknown): MiniAppAgentObservedEvent[] {
  const call = readToolCall(value);
  if (!call) return [];
  const known = state.tools.get(call.id);
  const name = call.name ?? known?.name;
  if (!name) return [];
  if (call.started) state.startedTools.add(call.id);
  if (isDisplayOnlyToolCall(call, state.startedTools)) return [];
  const events: MiniAppAgentObservedEvent[] = [];
  const tool = known ?? { name, finished: false };
  if (!known) {
    state.tools.set(call.id, tool);
    events.push({ type: 'tool.started', sessionId: state.sessionId, turnId: state.turnId, name });
  }
  if (call.done && !tool.finished) {
    tool.finished = true;
    events.push({
      type: 'tool.finished',
      sessionId: state.sessionId,
      turnId: state.turnId,
      name: tool.name,
      ok: call.ok,
    });
  }
  return events;
}

/** Argument-streaming stages (`Preparing` / `Prepared`) are not tool execution and are skipped. */
function readToolCall(value: unknown):
  | {
      readonly id: string;
      readonly name?: string;
      readonly started: boolean;
      readonly done: boolean;
      readonly ok: boolean;
      /** A terminal failure that carries no result: it may never have run. */
      readonly unexecuted: boolean;
    }
  | undefined {
  if (!isRecord(value) || typeof value.tool_call_id !== 'string') return undefined;
  const status = value.tool_call_status;
  if (
    status !== ToolCallStatus.Start &&
    status !== ToolCallStatus.Finished &&
    status !== ToolCallStatus.Failed
  ) {
    return undefined;
  }
  const name = typeof value.tool_name === 'string' && value.tool_name ? value.tool_name : undefined;
  return {
    id: value.tool_call_id,
    ...(name ? { name } : {}),
    started: status === ToolCallStatus.Start,
    done: status !== ToolCallStatus.Start,
    ok: status === ToolCallStatus.Finished,
    unexecuted: status === ToolCallStatus.Failed && !hasToolCallResult(value),
  };
}

/**
 * A terminal failure that carries no result and that this run never saw start is
 * not an execution result.
 *
 * When a mid-stream retry closes an abandoned attempt it marks the half-written
 * call `Failed` so the card stops showing "preparing". Reporting that here would
 * pin the call to failed even after the resend runs it for real, because a Mini
 * App reports each call once — and providers may reuse the same call id across
 * physical requests.
 */
function isDisplayOnlyToolCall(
  call: { readonly id: string; readonly unexecuted: boolean },
  startedTools: ReadonlySet<string>,
): boolean {
  return call.unexecuted && !startedTools.has(call.id);
}

/** A real tool failure always reports its result or error payload. */
function hasToolCallResult(value: Record<string, unknown>): boolean {
  const result = value.tool_call_result_data;
  return typeof result === 'string' && result.length > 0;
}

function isRunningStatus(event: Record<string, unknown>): boolean {
  return (
    event.type === RuntimeEventType.SESSION_STATUS &&
    isRecord(event.payload) &&
    event.payload.status === RuntimeEventStatus.RUNNING
  );
}

/** Stream responses reach the frame as the JSON `RespData` string written by the agent projection. */
function parseStreamResponse(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== 'string') return undefined;
  try {
    const response: unknown = JSON.parse(data);
    return isRecord(response) ? response : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Only the Agent's own reply counts: user echoes, system events, compaction/review cards and
 * terminal error bubbles (reported through `turn.finished`) are skipped.
 */
function assistantMessage(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || value.role !== Role.Assistant || value.kind !== undefined) {
    return undefined;
  }
  return value.msg_type === MsgType.SystemEvent || value.finish_reason === 'error'
    ? undefined
    : value;
}

/** How a turn ended, as its terminal frame or global event reports it. */
export type MiniAppAgentTurnTerminal =
  | { readonly status: 'finished' | 'aborted' }
  | {
      readonly status: 'error';
      readonly error: { readonly code: string; readonly message: string };
    };

/** Runtime error sources are forwarded only when they are short identifiers, never free text. */
const TURN_ERROR_CODE_PATTERN = /^[A-Za-z][\w.-]{0,63}$/;

/** Undefined when the terminal data carries no known status. */
export function readTurnTerminal(data: unknown): MiniAppAgentTurnTerminal | undefined {
  if (!isRecord(data)) return undefined;
  if (data.status === 'completed') return { status: 'finished' };
  if (data.status === 'aborted') return { status: 'aborted' };
  if (data.status !== 'failed') return undefined;
  const code = data.errorSource;
  return {
    status: 'error',
    error: {
      code: typeof code === 'string' && TURN_ERROR_CODE_PATTERN.test(code) ? code : 'TURN_FAILED',
      message: 'The Agent turn failed.',
    },
  };
}

/** The final reply of a turn (or session): the last assistant message with non-blank text. */
export function finalAssistantText(messages: readonly DisplayMessageRecord[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const body = message.msg_content ?? message.msgContent ?? message.content;
    if (typeof body === 'string' && body.trim()) return body;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
