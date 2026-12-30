import { RuntimeEventType, type RuntimeEvent } from '@mavis/agent-core/protocol';
import { RespDataType, Role } from '@mavis/agent-core/protocol/agent-message';
import type { PiEventWriter } from '@mavis/agent-core/pi-turn-runner';

import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';

export interface LocalTurnEventWriter extends PiEventWriter {
  readonly events: readonly RuntimeEvent[];
}

export type RuntimeEventProjector = (input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly event: RuntimeEvent;
}) => RuntimeEvent | undefined | Promise<RuntimeEvent | undefined>;

interface PureChunkClassification {
  readonly msgId: string;
  readonly hasOutput: boolean;
  readonly hasVisibleText: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAgentMessageChunkRecord(event: RuntimeEvent): Record<string, unknown> | undefined {
  if (event.type !== RuntimeEventType.STREAM_RESP) return undefined;
  const raw = event.payload?.stream_resp;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || parsed.type !== RespDataType.AgentMessageChunk) return undefined;
    return isPlainRecord(parsed.agent_message_chunk) ? parsed.agent_message_chunk : undefined;
  } catch {
    return undefined;
  }
}

function hasNonEmptyVisibleText(chunk: Record<string, unknown>): boolean {
  const content = chunk.msg_content;
  return typeof content === 'string' && content.trim().length > 0;
}

function hasNonEmptyThinkingText(chunk: Record<string, unknown>): boolean {
  const thinking = chunk.thinking_content;
  return typeof thinking === 'string' && thinking.trim().length > 0;
}

function hasChunkSideMetadata(chunk: Record<string, unknown>): boolean {
  if (chunk.role === Role.User) return true;
  if (Array.isArray(chunk.tool_calls) && chunk.tool_calls.length > 0) return true;
  return chunk.reply_message_id !== undefined || chunk.replyMessageId !== undefined;
}

/**
 * Identifies an intermediate assistant text/thinking `AgentMessageChunk` that carries
 * no `tool_calls` or reply metadata, so repeated deltas of the same `msg_id` can be
 * coalesced in `recorded` without changing `deriveLocalTurnRuntimeOutcome` while
 * `onRuntimeEvent` still receives every streaming frame verbatim.
 */
function classifyPureAssistantChunk(event: RuntimeEvent): PureChunkClassification | undefined {
  const chunk = readAgentMessageChunkRecord(event);
  if (!chunk || hasChunkSideMetadata(chunk)) return undefined;
  const msgId =
    typeof chunk.msg_id === 'string' && chunk.msg_id.length > 0 ? chunk.msg_id : undefined;
  if (!msgId) return undefined;
  const hasVisibleText = hasNonEmptyVisibleText(chunk);
  return {
    msgId,
    hasOutput: hasVisibleText || hasNonEmptyThinkingText(chunk),
    hasVisibleText,
  };
}

export function createLocalTurnEventWriter<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  projectRuntimeEvent?: RuntimeEventProjector,
): LocalTurnEventWriter {
  const { sessionId, turnId } = input.lease;
  const { onRuntimeEvent } = input;
  const recorded: RuntimeEvent[] = [];
  let activePureChunk:
    | { msgId: string; index: number; hasOutput: boolean; hasVisibleText: boolean }
    | undefined;

  const project = async (event: RuntimeEvent): Promise<RuntimeEvent | undefined> =>
    projectRuntimeEvent
      ? projectRuntimeEvent({
          sessionId,
          turnId,
          event,
        })
      : event;

  const recordForTurnOutcome = (event: RuntimeEvent): void => {
    const pure = classifyPureAssistantChunk(event);
    if (!pure) {
      activePureChunk = undefined;
      recorded.push(event);
      return;
    }
    if (activePureChunk && activePureChunk.msgId === pure.msgId) {
      if (
        (!activePureChunk.hasOutput && pure.hasOutput) ||
        (!activePureChunk.hasVisibleText && pure.hasVisibleText)
      ) {
        recorded[activePureChunk.index] = event;
        activePureChunk.hasOutput ||= pure.hasOutput;
        activePureChunk.hasVisibleText ||= pure.hasVisibleText;
      }
      return;
    }
    recorded.push(event);
    activePureChunk = {
      msgId: pure.msgId,
      index: recorded.length - 1,
      hasOutput: pure.hasOutput,
      hasVisibleText: pure.hasVisibleText,
    };
  };

  const push = async (event: RuntimeEvent): Promise<void> => {
    const projected = await project(event);
    if (!projected) return;
    recordForTurnOutcome(projected);
    await onRuntimeEvent(projected);
  };

  return {
    events: recorded,
    pushRuntime: push,
    appendEvents: async (events) => {
      for (const event of events) await push(event);
    },
  };
}
