import {
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import { RespDataType, Role, ToolCallStatus } from '@mavis/agent-core/protocol/agent-message';
import { describe, expect, it } from 'vitest';

import { deriveLocalTurnRuntimeOutcome } from '../runner/turn-outcome.js';
import { createLocalTurnEventWriter } from './runtime-event-writer.js';

function makeChunkEvent(seq: number, chunk: Record<string, unknown>): RuntimeEvent {
  return {
    schema: 'mavis.runtime_event.v1',
    event_id: `evt-${seq}`,
    session_id: 'session-1',
    turn_id: 'turn-1',
    runtime_seq: seq,
    type: RuntimeEventType.STREAM_RESP,
    payload: {
      stream_resp: JSON.stringify({
        type: RespDataType.AgentMessageChunk,
        agent_message_chunk: chunk,
      }),
    },
  };
}

function makeFinalMessageEvent(seq: number, msgId: string, text: string): RuntimeEvent {
  return {
    schema: 'mavis.runtime_event.v1',
    event_id: `evt-${seq}`,
    session_id: 'session-1',
    turn_id: 'turn-1',
    runtime_seq: seq,
    type: RuntimeEventType.STREAM_RESP,
    payload: {
      stream_resp: JSON.stringify({
        type: RespDataType.AgentMessage,
        agent_message: {
          msg_id: msgId,
          role: Role.Assistant,
          msg_content: text,
        },
      }),
    },
  };
}

function makeTerminalEvent(seq: number, status: RuntimeEventStatus): RuntimeEvent {
  return {
    schema: 'mavis.runtime_event.v1',
    event_id: `evt-${seq}`,
    session_id: 'session-1',
    turn_id: 'turn-1',
    runtime_seq: seq,
    type: RuntimeEventType.SESSION_STATUS,
    payload: { status },
  };
}

describe('createLocalTurnEventWriter', () => {
  it('delivers every streaming delta while bounding retained turn events across long multi-step turns', async () => {
    const delivered: RuntimeEvent[] = [];
    const writer = createLocalTurnEventWriter({
      lease: { sessionId: 'session-1', turnId: 'turn-1' },
      onRuntimeEvent: async (event: RuntimeEvent) => {
        delivered.push(event);
      },
    } as never);

    let seq = 0;
    for (let step = 1; step <= 5; step += 1) {
      const msgId = `msg-${step}`;
      for (let delta = 0; delta < 250; delta += 1) {
        seq += 1;
        await writer.pushRuntime(
          makeChunkEvent(seq, {
            msg_id: msgId,
            role: Role.Assistant,
            ...(delta < 125
              ? { thinking_content: `step-${step}-think-${delta}` }
              : { msg_content: `step-${step}-text-${delta}` }),
          }),
        );
      }
      seq += 1;
      await writer.pushRuntime(makeFinalMessageEvent(seq, msgId, `done-${step}`));
    }
    seq += 1;
    await writer.pushRuntime(makeTerminalEvent(seq, RuntimeEventStatus.COMPLETED));

    expect(delivered).toHaveLength(5 * 250 + 5 + 1);
    expect(deriveLocalTurnRuntimeOutcome(writer.events)).toEqual(
      deriveLocalTurnRuntimeOutcome(delivered),
    );
    expect(writer.events.length).toBeLessThanOrEqual(25);
  });

  it('preserves waitingForUser and mid-stream abort outcome parity when coalescing streaming chunks', async () => {
    const delivered: RuntimeEvent[] = [];
    const writer = createLocalTurnEventWriter({
      lease: { sessionId: 'session-1', turnId: 'turn-1' },
      onRuntimeEvent: async (event: RuntimeEvent) => {
        delivered.push(event);
      },
    } as never);

    await writer.pushRuntime(
      makeChunkEvent(1, {
        msg_id: 'msg-ask',
        role: 'assistant',
        tool_calls: [
          {
            tool_name: 'ask_user',
            tool_call_id: 'ask-1',
            tool_call_status: ToolCallStatus.Finished,
            tool_call_result_data: JSON.stringify({ details: { waitingForUser: true } }),
          },
        ],
      }),
    );
    for (let i = 0; i < 50; i += 1) {
      await writer.pushRuntime(
        makeChunkEvent(2 + i, {
          msg_id: 'msg-followup',
          role: Role.Assistant,
          ...(i < 25 ? { thinking_content: `think-${i}` } : { msg_content: `reply-${i}` }),
        }),
      );
    }
    await writer.pushRuntime(makeTerminalEvent(100, RuntimeEventStatus.ABORTED));

    const coalescedOutcome = deriveLocalTurnRuntimeOutcome(writer.events);
    expect(coalescedOutcome).toEqual(deriveLocalTurnRuntimeOutcome(delivered));
    expect(coalescedOutcome.replyMessageId).toBe('msg-followup');
    expect(writer.events.length).toBeLessThanOrEqual(10);
  });
});
